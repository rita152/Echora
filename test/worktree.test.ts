import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type {
  ParallelWorkerSummary,
  SessionRecord,
  TaskRecord,
  WorktreeCommitResult,
  WorktreeCreateResult,
  WorktreeDeviceConfig,
  WorktreeDiffResult,
  WorktreeMergeResult,
  WorktreeRefsSnapshot,
  WorktreeRemoveResult,
  WorktreeSummary,
  WorktreeSyncRecord,
} from '../src/domain.js';
import { createServer } from '../src/server.js';
import { DriverRegistry } from '../src/drivers/registry.js';
import { PiSessionDriver } from '../src/pi-driver.js';
import type { AgentSessionDriver, DriverCallbacks, DriverModelInfo, DriverReadyInfo, DriverRunResult, DriverSessionConfig } from '../src/agent-driver.js';
import { createWorktreeWorkerToolDefinition } from '../src/worktree-worker-tool.js';
import { DeviceEndpointRegistry, orchestrateCrossDeviceSync } from '../desktop/server-client.js';
import { createOfflineTestEnv } from './fixtures/isolated-server.js';
import { modelConfiguration, startLocalModel } from './fixtures/local-model.js';

const execFileAsync = promisify(execFile);
const TOKEN = 'echora-worktree-test-token-32-chars!!';
const HEADERS = { authorization: `Bearer ${TOKEN}` };

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return stdout.trim();
}

async function createSampleGitRepo(repoDir: string): Promise<{ mainBranch: string; firstCommit: string; secondCommit: string }> {
  await mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '--quiet', repoDir]);
  await git(repoDir, 'config', 'user.name', 'Echora Test');
  await git(repoDir, 'config', 'user.email', 'echora@example.test');
  await writeFile(join(repoDir, 'README.md'), '# Sample Repo\n');
  await writeFile(join(repoDir, 'app.txt'), 'v1\n');
  await git(repoDir, 'add', '.');
  await git(repoDir, 'commit', '--quiet', '-m', 'initial commit');
  const mainBranch = await git(repoDir, 'branch', '--show-current');
  const firstCommit = await git(repoDir, 'rev-parse', 'HEAD');
  await writeFile(join(repoDir, 'app.txt'), 'v2\n');
  await git(repoDir, 'add', '.');
  await git(repoDir, 'commit', '--quiet', '-m', 'second commit');
  const secondCommit = await git(repoDir, 'rev-parse', 'HEAD');
  return { mainBranch, firstCommit, secondCommit };
}

async function waitForTaskTerminal(
  app: Awaited<ReturnType<typeof createServer>>['app'],
  taskId: string,
  timeoutMs = 15_000,
): Promise<TaskRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: `/tasks/${taskId}`, headers: HEADERS });
    const task = res.json<TaskRecord>();
    if (!['queued', 'running'].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for task ${taskId}`);
}

test('worktree lifecycle: device config, refs, create from commit/branch, custom path, reuse, diff, commit, merge, retain, remove', async (t: TestContext) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'echora-wt-lifecycle-')));
  const repoDir = join(tmp, 'repo');
  const customRoot = join(tmp, 'device-default-wt-root');
  const explicitDir = join(tmp, 'explicit-wt-dir');
  const agentDir = join(tmp, 'agent');
  const home = join(tmp, 'home');
  await mkdir(agentDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const { mainBranch, firstCommit } = await createSampleGitRepo(repoDir);

  const server = await createServer({
    dataDir: join(tmp, 'data'),
    agentDir,
    token: TOKEN,
    homedir: home,
    env: createOfflineTestEnv(home),
    device: { id: 'local', name: 'Test Mac', platform: 'darwin', mode: 'local', allowedRoots: [tmp] },
  });
  t.after(async () => {
    await server.app.close();
    await rm(tmp, { recursive: true, force: true });
  });

  // 1. Per-device worktree config + allowedRoots enforcement
  const initialCfg = (await server.app.inject({ method: 'GET', url: '/worktrees/config', headers: HEADERS })).json<WorktreeDeviceConfig>();
  assert.equal(initialCfg.deviceId, 'local');
  assert.equal(initialCfg.branchPrefix, 'echora/');

  const rejectedOutside = await server.app.inject({
    method: 'PATCH',
    url: '/worktrees/config',
    headers: HEADERS,
    payload: { defaultRoot: '/etc/forbidden-root' },
  });
  assert.equal(rejectedOutside.statusCode, 403);

  const updatedCfg = (await server.app.inject({
    method: 'PATCH',
    url: '/worktrees/config',
    headers: HEADERS,
    payload: { defaultRoot: customRoot, branchPrefix: 'feat' },
  })).json<WorktreeDeviceConfig>();
  assert.equal(updatedCfg.defaultRoot, customRoot);
  assert.equal(updatedCfg.configuredRoot, customRoot);
  assert.equal(updatedCfg.branchPrefix, 'feat/');

  // 2. Refs discovery returns branches and commits
  const refsRes = await server.app.inject({
    method: 'GET',
    url: `/worktrees/refs?${new URLSearchParams({ cwd: repoDir })}`,
    headers: HEADERS,
  });
  assert.equal(refsRes.statusCode, 200);
  const refs = refsRes.json<WorktreeRefsSnapshot>();
  assert.equal(refs.currentBranch, mainBranch);
  assert.ok(refs.branches.some(b => b.name === mainBranch));
  assert.ok(refs.commits.some(c => c.commit === firstCommit));

  // 3. Create worktree from specific commit SHA with custom branch and custom full directory
  const createRes = await server.app.inject({
    method: 'POST',
    url: '/worktrees',
    headers: HEADERS,
    payload: {
      repoPath: repoDir,
      mode: 'create',
      baseRef: firstCommit,
      branchName: 'custom/from-v1',
      worktreePath: explicitDir,
    },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const created = createRes.json<WorktreeCreateResult>();
  assert.equal(created.reused, false);
  assert.equal(created.worktree.path, explicitDir);
  assert.equal(created.worktree.branch, 'custom/from-v1');
  assert.equal(created.worktree.baseCommit, firstCommit);
  assert.equal(await readFile(join(explicitDir, 'app.txt'), 'utf8'), 'v1\n');

  // 4. Create another worktree using device defaultRoot & configured prefix
  const autoRes = await server.app.inject({
    method: 'POST',
    url: '/worktrees',
    headers: HEADERS,
    payload: { repoPath: repoDir, mode: 'create', baseRef: mainBranch },
  });
  assert.equal(autoRes.statusCode, 201, autoRes.body);
  const autoCreated = autoRes.json<WorktreeCreateResult>();
  assert.ok(autoCreated.worktree.path.startsWith(customRoot));
  assert.match(autoCreated.worktree.branch ?? '', /^feat\/task-[0-9a-f]{8}$/);

  // 5. Reuse existing worktree
  const reuseRes = await server.app.inject({
    method: 'POST',
    url: '/worktrees',
    headers: HEADERS,
    payload: { repoPath: repoDir, mode: 'reuse', reusePath: autoCreated.worktree.path },
  });
  assert.equal(reuseRes.statusCode, 201);
  const reused = reuseRes.json<WorktreeCreateResult>();
  assert.equal(reused.reused, true);
  assert.equal(reused.worktree.path, autoCreated.worktree.path);

  // 6. Edit file in autoCreated worktree, inspect diff, commit, and merge into mainBranch
  await writeFile(join(autoCreated.worktree.path, 'feature.txt'), 'hello from worktree\n');
  await writeFile(join(autoCreated.worktree.path, 'README.md'), '# Updated in Worktree\n');

  const diffRes = await server.app.inject({
    method: 'GET',
    url: `/worktrees/diff?${new URLSearchParams({ path: autoCreated.worktree.path, scope: 'uncommitted' })}`,
    headers: HEADERS,
  });
  assert.equal(diffRes.statusCode, 200);
  const diff = diffRes.json<WorktreeDiffResult>();
  assert.match(diff.diff, /Updated in Worktree/);
  assert.ok(diff.changes.some(c => c.path === 'feature.txt' && c.untracked));

  // Retention blocks non-forced removal
  const retainRes = await server.app.inject({
    method: 'PATCH',
    url: '/worktrees/retention',
    headers: HEADERS,
    payload: { path: autoCreated.worktree.path, retained: true },
  });
  assert.equal(retainRes.statusCode, 200);
  assert.equal(retainRes.json<WorktreeSummary>().retained, true);

  const blockedRemove = await server.app.inject({
    method: 'POST',
    url: '/worktrees/remove',
    headers: HEADERS,
    payload: { path: autoCreated.worktree.path },
  });
  assert.equal(blockedRemove.statusCode, 409);

  // Commit changes
  const commitRes = await server.app.inject({
    method: 'POST',
    url: '/worktrees/commit',
    headers: HEADERS,
    payload: { path: autoCreated.worktree.path, message: 'feat: add worktree feature', stageAll: true },
  });
  assert.equal(commitRes.statusCode, 200, commitRes.body);
  const committed = commitRes.json<WorktreeCommitResult>();
  assert.equal(committed.committedFiles, 2);
  assert.equal(committed.subject, 'feat: add worktree feature');

  // Merge into mainBranch and remove worktree + branch after merge
  const mergeRes = await server.app.inject({
    method: 'POST',
    url: '/worktrees/merge',
    headers: HEADERS,
    payload: {
      path: autoCreated.worktree.path,
      targetBranch: mainBranch,
      strategy: 'merge',
      removeAfter: true,
      deleteBranch: true,
    },
  });
  assert.equal(mergeRes.statusCode, 200, mergeRes.body);
  const merged = mergeRes.json<WorktreeMergeResult>();
  assert.equal(merged.targetBranch, mainBranch);
  assert.equal(merged.removedWorktree, true);
  assert.equal(merged.deletedBranch, true);
  assert.equal(await readFile(join(repoDir, 'feature.txt'), 'utf8'), 'hello from worktree\n');

  // Remove explicitDir with deleteBranch
  const removeRes = await server.app.inject({
    method: 'POST',
    url: '/worktrees/remove',
    headers: HEADERS,
    payload: { path: explicitDir, force: true, deleteBranch: true },
  });
  assert.equal(removeRes.statusCode, 200, removeRes.body);
  const removed = removeRes.json<WorktreeRemoveResult>();
  assert.equal(removed.removed, true);
  assert.equal(removed.deletedBranch, true);

  // Cannot remove main repo working tree
  const removeMainRes = await server.app.inject({
    method: 'POST',
    url: '/worktrees/remove',
    headers: HEADERS,
    payload: { path: repoDir, force: true },
  });
  assert.equal(removeMainRes.statusCode, 400);
});

test('parallel worker instances bind to isolated worktrees under orchestrator while preserving direct-user read-only guard', { timeout: 30_000 }, async (t: TestContext) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'echora-wt-workers-')));
  const repoDir = join(tmp, 'repo');
  const unrelatedDir = join(tmp, 'unrelated');
  const agentDir = join(tmp, 'agent');
  await mkdir(unrelatedDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await createSampleGitRepo(repoDir);

  const model = await startLocalModel();
  t.after(() => model.close());
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'echora-test',
    defaultModel: 'test',
    defaultThinkingLevel: 'off',
  }));

  const home = join(tmp, 'home');
  await mkdir(home, { recursive: true });
  const server = await createServer({
    dataDir: join(tmp, 'data'),
    agentDir,
    token: TOKEN,
    homedir: home,
    env: createOfflineTestEnv(home),
  });
  t.after(async () => {
    await server.app.close();
    await rm(tmp, { recursive: true, force: true });
  });

  const orchRes = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers: HEADERS,
    payload: { cwd: repoDir, title: 'Orchestrator', kind: 'orchestrator' },
  });
  assert.equal(orchRes.statusCode, 201);
  const orch = orchRes.json<SessionRecord>();

  // Unrelated directory is still rejected for worker child session
  const badWorker = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers: HEADERS,
    payload: { cwd: unrelatedDir, title: 'Bad Worker', kind: 'worker', parentSessionId: orch.id },
  });
  assert.equal(badWorker.statusCode, 400);

  // Enqueue two model responses for the two parallel workers
  model.enqueue(
    { type: 'text', text: 'Worker A completed analysis in worktree A.' },
    { type: 'text', text: 'Worker B completed analysis in worktree B.' },
  );

  const batchRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/workers/batch`,
    headers: HEADERS,
    payload: {
      clientId: 'test-client',
      workers: [
        { title: 'Worker A', prompt: 'Inspect repo A', branchName: 'echora/worker-a' },
        { title: 'Worker B', prompt: 'Inspect repo B', branchName: 'echora/worker-b' },
      ],
    },
  });
  assert.equal(batchRes.statusCode, 201, batchRes.body);
  const batch = batchRes.json<{ workers: Array<{ worker: ParallelWorkerSummary; task: TaskRecord }> }>();
  assert.equal(batch.workers.length, 2);
  const workerA = batch.workers[0]!;
  const workerB = batch.workers[1]!;
  assert.notEqual(workerA.worker.session.cwd, repoDir);
  assert.notEqual(workerB.worker.session.cwd, repoDir);
  assert.notEqual(workerA.worker.session.cwd, workerB.worker.session.cwd);
  assert.equal(workerA.worker.worktree?.branch, 'echora/worker-a');
  assert.equal(workerB.worker.worktree?.branch, 'echora/worker-b');

  // Direct user prompt on worker session MUST still be rejected with 403
  const directUserAttempt = await server.app.inject({
    method: 'POST',
    url: `/sessions/${workerA.worker.session.id}/prompts`,
    headers: HEADERS,
    payload: { clientId: 'test-client', text: 'direct prompt forbidden' },
  });
  assert.equal(directUserAttempt.statusCode, 403);

  // Wait for both workers to finish in parallel
  const [doneA, doneB] = await Promise.all([
    waitForTaskTerminal(server.app, workerA.task.id),
    waitForTaskTerminal(server.app, workerB.task.id),
  ]);
  assert.equal(doneA.status, 'completed');
  assert.equal(doneB.status, 'completed');

  // Orchestrator received worker.dispatched & worker.task_finished events
  const orchEvents = (await server.app.inject({
    method: 'GET',
    url: `/sessions/${orch.id}/events?after=0&limit=100`,
    headers: HEADERS,
  })).json<Array<{ type: string }>>();
  assert.equal(orchEvents.filter(e => e.type === 'worker.dispatched').length, 2);
  assert.equal(orchEvents.filter(e => e.type === 'worker.task_finished').length, 2);

  // List workers & collect result
  const workersList = (await server.app.inject({
    method: 'GET',
    url: `/sessions/${orch.id}/workers`,
    headers: HEADERS,
  })).json<ParallelWorkerSummary[]>();
  assert.equal(workersList.length, 2);
  assert.ok(workersList.every(w => !w.running));

  const collected = (await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/workers/${workerA.worker.session.id}/collect`,
    headers: HEADERS,
    payload: { handoffToOrchestrator: false },
  })).json<{ reportText: string; diffStat: { branch: string | null } }>();
  assert.equal(collected.diffStat.branch, 'echora/worker-a');
  assert.match(collected.reportText, /Worker A/);

  // Built-in worktree_worker tool enforces orchestrator-only role
  const blockedTool = createWorktreeWorkerToolDefinition({
    sessionKind: 'worker',
    invoke: async () => ({ ok: true }),
  });
  const blockedOut = await blockedTool.execute('call-1', { action: 'list' }, undefined, undefined, undefined as never);
  assert.equal(blockedOut.isError, true);
  assert.match((blockedOut.content[0] as { text: string }).text, /only available to orchestrator/);
});

test('cross-device worktree sync transfers exact Git commits and patches and runs cross-platform verification', async (t: TestContext) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'echora-wt-sync-')));
  const localRepo = join(tmp, 'mac-repo');
  const remoteRepo = join(tmp, 'linux-repo');
  const localAgentDir = join(tmp, 'agent-local');
  const remoteAgentDir = join(tmp, 'agent-remote');
  await mkdir(localAgentDir, { recursive: true });
  await mkdir(remoteAgentDir, { recursive: true });
  await createSampleGitRepo(localRepo);
  // Clone independently onto the remote device
  await execFileAsync('git', ['clone', '--quiet', localRepo, remoteRepo]);
  await git(remoteRepo, 'config', 'user.name', 'Remote Linux');
  await git(remoteRepo, 'config', 'user.email', 'linux@example.test');

  const localToken = 'local-sync-test-token-32-characters!';
  const remoteToken = 'remote-sync-test-token-32-characters';

  const localHome = join(tmp, 'home-local');
  const remoteHome = join(tmp, 'home-remote');
  await mkdir(localHome, { recursive: true });
  await mkdir(remoteHome, { recursive: true });

  const localServer = await createServer({
    dataDir: join(tmp, 'data-local'),
    agentDir: localAgentDir,
    token: localToken,
    homedir: localHome,
    env: createOfflineTestEnv(localHome),
    device: { id: 'local', name: 'MacBook Pro', platform: 'darwin', mode: 'local' },
  });
  const remoteServer = await createServer({
    dataDir: join(tmp, 'data-remote'),
    agentDir: remoteAgentDir,
    token: remoteToken,
    homedir: remoteHome,
    env: createOfflineTestEnv(remoteHome),
    device: { id: 'remote-linux', name: 'Linux CI Box', platform: 'linux', mode: 'device' },
  });

  const localUrl = await localServer.app.listen({ host: '127.0.0.1', port: 0 });
  const remoteUrl = await remoteServer.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await localServer.app.close();
    await remoteServer.app.close();
    await rm(tmp, { recursive: true, force: true });
  });

  const localEndpoint = { url: localUrl, token: localToken, pid: process.pid };
  const remoteEndpoint = { url: remoteUrl, token: remoteToken, pid: process.pid };
  const registry = new DeviceEndpointRegistry();
  registry.set({
    deviceId: 'remote-linux',
    name: 'Linux CI Box',
    platform: 'linux',
    mode: 'device',
    endpoint: remoteEndpoint,
    permission: 'allow',
  });

  // Create a worktree on local macOS device and make a new commit
  const wtRes = await localServer.app.inject({
    method: 'POST',
    url: '/worktrees',
    headers: { authorization: `Bearer ${localToken}` },
    payload: { repoPath: localRepo, branchName: 'echora/cross-platform-fix' },
  });
  assert.equal(wtRes.statusCode, 201);
  const localWt = wtRes.json<WorktreeCreateResult>().worktree;
  await writeFile(join(localWt.path, 'verified.txt'), 'exact-commit-payload-42\n');
  const commitRes = await localServer.app.inject({
    method: 'POST',
    url: '/worktrees/commit',
    headers: { authorization: `Bearer ${localToken}` },
    payload: { path: localWt.path, message: 'feat: cross-platform payload', stageAll: true },
  });
  assert.equal(commitRes.statusCode, 200);
  const expectedSha = commitRes.json<WorktreeCommitResult>().commitSha;

  // 1. Sync via Git commit bundle + run cross-platform verification on remote Linux device
  const commitSync = await orchestrateCrossDeviceSync(localEndpoint, registry, {
    sourceDeviceId: 'local',
    sourcePath: localWt.path,
    targetDeviceId: 'remote-linux',
    targetRepoPath: remoteRepo,
    strategy: 'commit',
    targetBranch: 'linux/verify-fix',
    verifyCommand: 'node -e "const fs=require(\'fs\'); if(fs.readFileSync(\'verified.txt\',\'utf8\').trim()!==\'exact-commit-payload-42\') process.exit(1); console.log(\'VERIFIED_OK\')"',
  });
  assert.equal(commitSync.strategy, 'commit');
  assert.equal(commitSync.sourceDeviceId, 'local');
  assert.equal(commitSync.targetDeviceId, 'remote-linux');
  assert.equal(commitSync.sourcePlatform, 'darwin');
  assert.equal(commitSync.targetPlatform, 'linux');
  assert.equal(commitSync.sourceCommit, expectedSha);
  assert.equal(commitSync.targetCommit, expectedSha);
  assert.equal(commitSync.exactCommitMatch, true);
  assert.equal(commitSync.verifyStatus, 'passed');
  assert.equal(commitSync.verifyExitCode, 0);
  assert.match(commitSync.verifyStdout ?? '', /VERIFIED_OK/);
  assert.equal(commitSync.status, 'verified');

  // 2. Sync uncommitted working tree changes + untracked file via Git patch strategy
  await writeFile(join(localWt.path, 'app.txt'), 'v2-patched-uncommitted\n');
  await writeFile(join(localWt.path, 'brand-new.txt'), 'untracked-sync-content\n');

  const patchSync = await orchestrateCrossDeviceSync(localEndpoint, registry, {
    sourceDeviceId: 'local',
    sourcePath: localWt.path,
    targetDeviceId: 'remote-linux',
    targetRepoPath: remoteRepo,
    strategy: 'patch',
    verifyCommand: 'node -e "const fs=require(\'fs\'); console.log(fs.readFileSync(\'app.txt\',\'utf8\').trim(), fs.readFileSync(\'brand-new.txt\',\'utf8\').trim())"',
  });
  assert.equal(patchSync.strategy, 'patch');
  assert.equal(patchSync.verifyStatus, 'passed');
  assert.match(patchSync.verifyStdout ?? '', /v2-patched-uncommitted untracked-sync-content/);

  // 3. Sync records are persisted and queryable on local server
  const recordsRes = await localServer.app.inject({
    method: 'GET',
    url: '/worktrees/sync/records',
    headers: { authorization: `Bearer ${localToken}` },
  });
  assert.equal(recordsRes.statusCode, 200);
  const records = recordsRes.json<WorktreeSyncRecord[]>();
  assert.equal(records.length, 2);
  assert.ok(records.some(r => r.strategy === 'commit' && r.exactCommitMatch && r.verifyStatus === 'passed'));
  assert.ok(records.some(r => r.strategy === 'patch' && r.verifyStatus === 'passed'));
});

test('parallel worktree workers support per-worker harness selection, heterogeneous batch, rollback on invalid harness, and deviceId checks', async (t: TestContext) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'echora-wt-harness-')));
  const repoDir = join(tmp, 'repo');
  const agentDir = join(tmp, 'agent');
  await mkdir(agentDir, { recursive: true });
  await createSampleGitRepo(repoDir);

  class FakeWorkerDriver implements AgentSessionDriver {
    available = false;
    modelSelection: DriverModelInfo = { model: null, thinkingLevel: null };
    constructor(
      readonly harness: 'codex' | 'claude-code' | 'antigravity',
      private readonly callbacks: DriverCallbacks,
    ) {}
    async initialize(config: DriverSessionConfig): Promise<DriverReadyInfo> {
      this.available = true;
      this.modelSelection = {
        model: config.model ?? { provider: 'mock', modelId: `${this.harness}-default` },
        thinkingLevel: config.thinkingLevel ?? 'medium',
      };
      return {
        sessionFile: null,
        externalSessionId: `${this.harness}-ext`,
        model: this.modelSelection.model,
        thinkingLevel: this.modelSelection.thinkingLevel,
      };
    }
    async run(task: TaskRecord): Promise<DriverRunResult> {
      this.callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.message_end',
        data: { harness: this.harness, role: 'assistant', text: `${this.harness} worker done: ${task.text}` },
      });
      return { status: 'completed', error: null };
    }
    async steer(): Promise<void> {}
    abort(): void {}
    async compact(): Promise<DriverRunResult> { return { status: 'completed', error: null }; }
    async setModel(model: NonNullable<DriverSessionConfig['model']>): Promise<DriverModelInfo> { return { model, thinkingLevel: null }; }
    async snapshot(): Promise<unknown> { return {}; }
    async respondInteraction(): Promise<void> {}
    async listCommands(): Promise<null> { return null; }
    async close(): Promise<void> { this.available = false; }
  }

  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => new FakeWorkerDriver('codex', callbacks));
  driverRegistry.registerDriver('claude-code', callbacks => new FakeWorkerDriver('claude-code', callbacks));

  const home = join(tmp, 'home');
  await mkdir(home, { recursive: true });
  const server = await createServer({
    dataDir: join(tmp, 'data'),
    agentDir,
    token: TOKEN,
    homedir: home,
    env: createOfflineTestEnv(home),
    device: { id: 'dev-local', name: 'Local Mac', platform: 'darwin', mode: 'local', allowedRoots: [tmp] },
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close();
    await rm(tmp, { recursive: true, force: true });
  });

  // Schema exposes harness, model, thinkingLevel, harnessConfig on top-level and workers.items
  const toolDef = createWorktreeWorkerToolDefinition({
    sessionKind: 'orchestrator',
    invoke: async () => ({}),
  });
  const params = toolDef.parameters as unknown as {
    properties: {
      harness?: { enum?: string[] };
      model?: unknown;
      thinkingLevel?: unknown;
      harnessConfig?: unknown;
      workers?: { items?: { properties?: { harness?: { enum?: string[] }; model?: unknown; thinkingLevel?: unknown } } };
    };
  };
  assert.deepEqual(params.properties.harness?.enum, ['pi', 'codex', 'claude-code', 'antigravity']);
  assert.ok(params.properties.model && params.properties.thinkingLevel && params.properties.harnessConfig);
  assert.deepEqual(params.properties.workers?.items?.properties?.harness?.enum, ['pi', 'codex', 'claude-code', 'antigravity']);

  // Create Pi orchestrator with Pi model (must NOT leak into Codex worker)
  const orch = await server.runtime.createSession(repoDir, { provider: 'pi-provider', modelId: 'pi-model' }, {
    title: 'Pi Orch',
    kind: 'orchestrator',
    parentSessionId: null,
    harness: 'pi',
  }, { thinkingLevel: 'high' });

  // 1. Single worker with harness='codex' & matching deviceId
  const spawnRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/workers`,
    headers: HEADERS,
    payload: {
      title: 'Codex Worker 1',
      prompt: 'Analyze module A',
      clientId: 'test-client',
      deviceId: 'dev-local',
      harness: 'codex',
      thinkingLevel: 'ultra',
    },
  });
  assert.equal(spawnRes.statusCode, 201, spawnRes.body);
  const spawned = spawnRes.json<{ worker: ParallelWorkerSummary; task: TaskRecord }>();
  assert.equal(spawned.worker.session.harness, 'codex');
  assert.equal(spawned.worker.session.thinkingLevel, 'ultra');
  assert.equal(spawned.worker.session.model, null, 'Pi orchestrator model must not leak into Codex worker');
  await waitForTaskTerminal(server.app, spawned.task.id);

  // worker.dispatched event records workerHarness
  const orchEvents = server.store.listEvents(orch.id, 0);
  const dispatched = orchEvents.find(e => e.type === 'worker.dispatched')?.data as { workerHarness?: string } | undefined;
  assert.equal(dispatched?.workerHarness, 'codex');

  // Direct prompt to worker remains 403
  assert.equal((await server.app.inject({
    method: 'POST',
    url: `/sessions/${spawned.worker.session.id}/prompts`,
    headers: HEADERS,
    payload: { clientId: 'test-client', text: 'bypass' },
  })).statusCode, 403);

  // Mismatched deviceId -> 403
  assert.equal((await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/workers`,
    headers: HEADERS,
    payload: { prompt: 'Wrong device', clientId: 'test-client', deviceId: 'dev-other', harness: 'codex' },
  })).statusCode, 403);

  // 2. Heterogeneous batch: codex + claude-code
  const batchRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/workers/batch`,
    headers: HEADERS,
    payload: {
      clientId: 'test-client',
      deviceId: 'dev-local',
      workers: [
        { title: 'Batch Codex', prompt: 'Task 1', harness: 'codex' },
        { title: 'Batch Claude', prompt: 'Task 2', harness: 'claude-code' },
      ],
    },
  });
  assert.equal(batchRes.statusCode, 201, batchRes.body);
  const batch = batchRes.json<{ workers: Array<{ worker: ParallelWorkerSummary; task: TaskRecord }> }>();
  assert.equal(batch.workers[0]!.worker.session.harness, 'codex');
  assert.equal(batch.workers[1]!.worker.session.harness, 'claude-code');
  assert.notEqual(batch.workers[0]!.worker.session.cwd, batch.workers[1]!.worker.session.cwd);
  await Promise.all(batch.workers.map(w => waitForTaskTerminal(server.app, w.task.id)));

  // Stop & collect with deviceId
  assert.equal((await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/workers/${spawned.worker.session.id}/stop`,
    headers: HEADERS,
    payload: { deviceId: 'dev-local' },
  })).statusCode, 200);
  const collectRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/workers/${spawned.worker.session.id}/collect`,
    headers: HEADERS,
    payload: { deviceId: 'dev-local' },
  });
  assert.equal(collectRes.statusCode, 200, collectRes.body);
  assert.match(collectRes.json<{ reportText: string }>().reportText, /Harness：codex/);

  // 3. Invalid harness in batch fails with 400 and leaks ZERO worktrees
  const wtCountBefore = server.store.listWorktreeRecords({ status: 'active' }).length;
  const badBatch = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/workers/batch`,
    headers: HEADERS,
    payload: {
      clientId: 'test-client',
      workers: [
        { title: 'Valid First', prompt: 'Should rollback', harness: 'codex' },
        { title: 'Invalid Second', prompt: 'Bad harness', harness: 'nonexistent' },
      ],
    },
  });
  assert.equal(badBatch.statusCode, 400);
  assert.equal(server.store.listWorktreeRecords({ status: 'active' }).length, wtCountBefore);

  // Tool handler also validates spawn_batch up front
  await assert.rejects(
    server.worktrees.handleWorkerToolCall(
      { callerSessionId: orch.id, callerSessionKind: 'orchestrator', clientId: 'test-client' },
      {
        action: 'spawn_batch',
        workers: [
          { title: 'Ok', prompt: 'Ok', harness: 'codex' },
          { title: 'Bad', prompt: 'Bad', harness: 'nonexistent' },
        ],
      },
    ),
    /Unsupported harness/,
  );
  assert.equal(server.store.listWorktreeRecords({ status: 'active' }).length, wtCountBefore);
});
