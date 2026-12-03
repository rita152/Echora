import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type { DriverEventPayload } from '../src/agent-driver.js';
import { ConversationProjector, promptWithReferences } from '../src/conversation.js';
import type { EventRecord, SessionRecord, TaskRecord, UsageReport } from '../src/domain.js';
import {
  ClaudeCodeSessionDriver,
  createClaudeProbe,
  registerClaudeDriver,
  resolveClaudeExecutablePath,
} from '../src/drivers/claude/index.js';
import { DriverRegistry } from '../src/drivers/registry.js';
import { HarnessRegistry } from '../src/harness-registry.js';
import { createServer } from '../src/server.js';
import { createIsolatedE2eEnv } from './fixtures/e2e-fake-clis/env.js';
import { installFakeCliBinaries } from './fixtures/e2e-fake-clis/fake-bin.js';
import { createOfflineMockProbe, createOfflineTestEnv } from './fixtures/isolated-server.js';

const MOCK_CLAUDE_CLI = fileURLToPath(new URL('./fixtures/mock-claude-cli.mjs', import.meta.url));
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TEST_TOKEN = 'claude-driver-test-token-32-chars-min';
const AUTH_HEADERS = { authorization: `Bearer ${TEST_TOKEN}` };

interface MockInvocationLog {
  pid: number;
  cwd: string;
  argv: string[];
  hasBareFlag: boolean;
  hasStrictMcpFlag: boolean;
  hasSettingSourcesFlag: boolean;
  envClaudecodePresent: boolean;
  sessionId: string;
  resumeId: string | null;
  forkSession: boolean;
  controlMethods: string[];
  maxThinkingTokensHistory?: Array<number | null>;
  initializeMcpServers: Record<string, Record<string, unknown>> | null;
  prompts: Array<{ text: string; textBlockCount?: number; imageCount: number; images: Array<{ sourceType?: string; mediaType?: string; dataLength: number }> }>;
}

async function setupTempWorkspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'echora-claude-driver-'));
  const homeDir = join(root, 'home');
  const agentDir = join(root, 'agent');
  const dataDir = join(root, 'data');
  const cwd = join(root, 'repo');
  const mockStateDir = join(root, 'mock-state');
  const logFile = join(mockStateDir, 'invocations.jsonl');

  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(mockStateDir, { recursive: true }),
  ]);

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  return { root, homeDir, agentDir, dataDir, cwd, mockStateDir, logFile };
}

async function readMockLogs(logFile: string): Promise<MockInvocationLog[]> {
  try {
    const raw = await readFile(logFile, 'utf8');
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as MockInvocationLog);
  } catch {
    return [];
  }
}

async function apiInject(
  app: Awaited<ReturnType<typeof createServer>>['app'],
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
) {
  return await app.inject({
    method,
    url,
    headers: AUTH_HEADERS,
    ...(payload !== undefined ? { payload } : {}),
  });
}

async function waitForTaskTerminal(
  app: Awaited<ReturnType<typeof createServer>>['app'],
  _sessionId: string,
  taskId: string,
  timeoutMs = 10_000,
): Promise<TaskRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await apiInject(app, 'GET', `/tasks/${taskId}`);
    assert.equal(res.statusCode, 200);
    const task = res.json() as TaskRecord;
    if (!['queued', 'running'].includes(task.status)) {
      return task;
    }
    await delay(25);
  }
  throw new Error(`Timed out waiting for task ${taskId}`);
}

async function waitForInteraction(
  app: Awaited<ReturnType<typeof createServer>>['app'],
  sessionId: string,
  timeoutMs = 10_000,
): Promise<{ interactionId: string; kind: string; toolName?: string; questions?: Array<{ id: string; prompt: string }> }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await apiInject(app, 'GET', `/sessions/${sessionId}/events?after=0`);
    assert.equal(res.statusCode, 200);
    const events = res.json() as EventRecord[];
    const requested = events.filter((e) => e.type === 'agent.interaction_requested');
    const resolvedIds = new Set(
      events
        .filter((e) => e.type === 'agent.interaction_resolved')
        .map((e) => String((e.data as { interactionId?: string }).interactionId ?? '')),
    );
    for (const evt of requested) {
      const data = evt.data as { interactionId: string; kind: string; toolName?: string; questions?: Array<{ id: string; prompt: string }> };
      if (!resolvedIds.has(data.interactionId)) {
        return data;
      }
    }
    await delay(25);
  }
  throw new Error(`Timed out waiting for pending interaction on session ${sessionId}`);
}

async function createHarnessTestServer(
  t: TestContext,
  env: {
    dataDir: string;
    agentDir: string;
    homeDir: string;
    mockStateDir: string;
    logFile: string;
  },
  extraDriverEnv: Record<string, string | undefined> = {},
) {
  const driverRegistry = new DriverRegistry();
  const driverEnv = createOfflineTestEnv(env.homeDir, {
    MOCK_CLAUDE_STATE_DIR: env.mockStateDir,
    MOCK_CLAUDE_LOG_FILE: env.logFile,
    ...extraDriverEnv,
  });
  registerClaudeDriver(driverRegistry, {
    driver: {
      executablePath: MOCK_CLAUDE_CLI,
      homedir: env.homeDir,
      env: driverEnv,
    },
    probe: {
      homedir: env.homeDir,
      env: createOfflineTestEnv(env.homeDir, extraDriverEnv),
      execPath: process.execPath,
      systemBinDirs: [],
    },
  });
  driverRegistry.registerProbe('codex', createOfflineMockProbe('codex'));
  driverRegistry.registerProbe('antigravity', createOfflineMockProbe('antigravity'));

  const harnessRegistry = new HarnessRegistry({
    agentDir: env.agentDir,
    driverRegistry,
    homedir: env.homeDir,
    env: createOfflineTestEnv(env.homeDir),
    systemBinDirs: [],
    execPath: join(env.homeDir, 'nonexistent', 'node'),
    customExecutablePaths: { 'claude-code': MOCK_CLAUDE_CLI },
  });

  const server = await createServer({
    dataDir: env.dataDir,
    agentDir: env.agentDir,
    token: TEST_TOKEN,
    homedir: env.homeDir,
    env: driverEnv,
    driverRegistry,
    harnessRegistry,
    device: { id: 'test-device', name: 'Test Mac', platform: 'darwin', mode: 'local' },
  });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.app.close().catch(() => {});
  });
  return server;
}

test('ClaudeHarnessProbe resolves binary across PATH/NVM/local, skips 0o755 dirs, and checks auth offline', async (t) => {
  const { root, homeDir, agentDir } = await setupTempWorkspace(t);

  // 1. Directory named `claude` with 0o755 in PATH must be skipped in favor of real executable in NVM bin.
  const shadowDir = join(root, 'shadow-path');
  await mkdir(join(shadowDir, 'claude'), { recursive: true, mode: 0o755 });
  const nvmBin = join(homeDir, '.nvm', 'versions', 'node', 'v24.12.0', 'bin');
  await mkdir(nvmBin, { recursive: true });
  const claudeTarget = join(nvmBin, 'claude-real');
  await writeFile(claudeTarget, '#!/bin/sh\necho "2.1.328 (Claude Code)"\n', { mode: 0o755 });
  await chmod(claudeTarget, 0o755);
  await symlink(claudeTarget, join(nvmBin, 'claude'));

  const resolved = await resolveClaudeExecutablePath({
    homedir: homeDir,
    env: { PATH: shadowDir },
    execPath: process.execPath,
    systemBinDirs: [],
  });
  assert.equal(resolved.executablePath, join(nvmBin, 'claude'));

  // 2. Probe with mock CLI reporting loggedIn=false, falling back safely without touching ~/.claude.
  const probeUnauth = createClaudeProbe({
    homedir: homeDir,
    env: { HOME: homeDir, PATH: '' },
    execPath: process.execPath,
    systemBinDirs: [],
    execVersion: async () => ({ stdout: '2.1.328 (Claude Code)\n', stderr: '' }),
    execAuthStatus: async () => ({ stdout: JSON.stringify({ loggedIn: false }), stderr: '' }),
  });
  const unauthDesc = await probeUnauth({ customExecutablePath: MOCK_CLAUDE_CLI, agentDir });
  assert.equal(unauthDesc.id, 'claude-code');
  assert.equal(unauthDesc.installed, true);
  assert.equal(unauthDesc.version, '2.1.328');
  assert.equal(unauthDesc.authStatus, 'unauthenticated');
  assert.equal(unauthDesc.capabilities.fork, true);
  assert.equal(unauthDesc.capabilities.userInput, true);

  // 3. Probe fallback to ~/.claude/.credentials.json when auth status command fails.
  await mkdir(join(homeDir, '.claude'), { recursive: true });
  await writeFile(join(homeDir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { token: 'ok' } }));
  const probeCredsFallback = createClaudeProbe({
    homedir: homeDir,
    env: { HOME: homeDir, PATH: '' },
    execPath: process.execPath,
    systemBinDirs: [],
    execVersion: async () => ({ stdout: '2.1.328 (Claude Code)\n', stderr: '' }),
    execAuthStatus: async () => {
      throw new Error('offline error');
    },
  });
  const credsDesc = await probeCredsFallback({ customExecutablePath: MOCK_CLAUDE_CLI, agentDir });
  assert.equal(credsDesc.installed, true);
  assert.equal(credsDesc.authStatus, 'authenticated');

  // 4. Missing binary returns installed=false, authStatus='unavailable'.
  const probeMissing = createClaudeProbe({
    homedir: join(root, 'empty-home'),
    env: { HOME: join(root, 'empty-home'), PATH: '' },
    execPath: join(root, 'nonexistent-dir', 'node'),
    systemBinDirs: [],
  });
  const missingDesc = await probeMissing({ agentDir });
  assert.equal(missingDesc.installed, false);
  assert.equal(missingDesc.authStatus, 'unavailable');
  assert.equal(missingDesc.executablePath, null);
});

test('ClaudeCodeSessionDriver lifecycle, deferred externalSessionId, --resume, --fork-session, and no --bare', async (t) => {
  const env = await setupTempWorkspace(t);
  const s1 = await createHarnessTestServer(t, env, { CLAUDECODE: '1' });

  // Create session & check probe via HarnessRegistry route.
  const checkRes = await apiInject(s1.app, 'POST', '/harnesses/claude-code/check', {});
  assert.equal(checkRes.statusCode, 200);
  assert.equal((checkRes.json() as { installed: boolean; version: string }).installed, true);

  const createRes = await apiInject(s1.app, 'POST', '/sessions', {
    title: 'Claude Lifecycle',
    cwd: env.cwd,
    harness: 'claude-code',
    model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    thinkingLevel: 'high',
  });
  assert.equal(createRes.statusCode, 201);
  const createdSession = createRes.json() as SessionRecord;
  assert.equal(createdSession.externalSessionId, null);

  // Even before any task runs, verify snapshot works and does not persist a phantom externalSessionId.
  const snapBefore = await apiInject(s1.app, 'GET', `/sessions/${createdSession.id}`);
  assert.equal((snapBefore.json() as { session: SessionRecord }).session.externalSessionId, null);

  // Turn 1
  const task1Res = await apiInject(s1.app, 'POST', `/sessions/${createdSession.id}/prompts`, {
    clientId: 'test-client',
    text: 'Hello first turn',
  });
  assert.equal(task1Res.statusCode, 202);
  const task1 = await waitForTaskTerminal(s1.app, createdSession.id, (task1Res.json() as TaskRecord).id);
  assert.equal(task1.status, 'completed');

  const afterTurn1 = (await apiInject(s1.app, 'GET', `/sessions/${createdSession.id}`)).json() as {
    session: SessionRecord;
  };
  const externalId1 = afterTurn1.session.externalSessionId;
  assert.ok(externalId1 && externalId1.length > 0, 'externalSessionId should be captured after turn 1');

  const logs1 = await readMockLogs(env.logFile);
  assert.ok(logs1.length >= 1);
  const firstLog = logs1[logs1.length - 1]!;
  assert.equal(firstLog.hasBareFlag, false);
  assert.equal(firstLog.hasStrictMcpFlag, false);
  assert.equal(firstLog.hasSettingSourcesFlag, false);
  assert.equal(firstLog.envClaudecodePresent, false);
  assert.ok(!firstLog.argv.some((arg) => arg.includes('Bearer ')), 'Bearer token must stay off argv');

  await s1.app.close();

  // Restart server on same dataDir -> resume via --resume <externalId1>.
  const s2 = await createHarnessTestServer(t, env);

  const task2Res = await apiInject(s2.app, 'POST', `/sessions/${createdSession.id}/prompts`, {
    clientId: 'test-client',
    text: 'Second turn after restart',
  });
  assert.equal(task2Res.statusCode, 202);
  const task2 = await waitForTaskTerminal(s2.app, createdSession.id, (task2Res.json() as TaskRecord).id);
  assert.equal(task2.status, 'completed');

  const events2 = (await apiInject(s2.app, 'GET', `/sessions/${createdSession.id}/events?after=0`)).json() as EventRecord[];
  const view2 = new ConversationProjector();
  for (const evt of events2) view2.apply(evt);
  const assistantEntries2 = view2.view().entries.filter((e) => e.kind === 'assistant');
  assert.ok(assistantEntries2.some((e) => e.kind === 'assistant' && e.text.includes('priorTurns=1')));

  // Fork session via harnessConfig.forkSession + existing externalSessionId.
  const forkDriverEvents: DriverEventPayload[] = [];
  const forkDriver = new ClaudeCodeSessionDriver(
    {
      onEvent: (evt) => forkDriverEvents.push(evt),
      onExit: () => {},
    },
    {
      executablePath: MOCK_CLAUDE_CLI,
      homedir: env.homeDir,
      env: {
        HOME: env.homeDir,
        MOCK_CLAUDE_STATE_DIR: env.mockStateDir,
        MOCK_CLAUDE_LOG_FILE: env.logFile,
      },
    },
  );
  await forkDriver.initialize({
    sessionId: 'fork-session-local',
    sessionKind: 'orchestrator',
    harness: 'claude-code',
    hasHistory: true,
    cwd: env.cwd,
    sessionDir: env.dataDir,
    sessionFile: null,
    externalSessionId: externalId1,
    harnessConfig: { forkSession: true },
    agentDir: env.agentDir,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    thinkingLevel: 'off',
  });
  const forkResult = await forkDriver.run({
    id: 'fork-task-1',
    sessionId: 'fork-session-local',
    clientId: 'test-client',
    kind: 'prompt',
    text: 'Continue on forked branch',
    status: 'running',
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  });
  assert.equal(forkResult.status, 'completed');
  const forkedExtEvent = forkDriverEvents.find((e) => e.type === 'session_external_id');
  assert.ok(forkedExtEvent && forkedExtEvent.type === 'session_external_id');
  assert.notEqual(forkedExtEvent.externalSessionId, externalId1);
  await forkDriver.close();
  // Idempotent second close
  await forkDriver.close();
});

test('ClaudeCodeSessionDriver normalizes streaming deltas without duplication, images, @references, Edit patches, TodoWrite plans, and subagent parentToolCallId', async (t) => {
  const env = await setupTempWorkspace(t);
  const server = await createHarnessTestServer(t, env);

  const session = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Streaming & Subagents',
      cwd: env.cwd,
      harness: 'claude-code',
    })
  ).json() as SessionRecord;

  // 1. Streaming deduplication + images + <echora_prompt> references
  const wrappedPrompt = promptWithReferences('Analyze image and ref [mock:image]', [
    { path: 'src/demo.ts', content: 'export const x = 42;', kind: 'snippet', lineStart: 1, lineEnd: 1 },
  ]);
  const t1 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: wrappedPrompt,
      images: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, t1.id)).status, 'completed');

  // 2. Edit diff patch + TodoWrite plan + Subagent parent_tool_use_id nesting
  const t2 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Run [mock:edit] [mock:todowrite] [mock:subagent]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, t2.id)).status, 'completed');

  const events = (await apiInject(server.app, 'GET', `/sessions/${session.id}/events?after=0`)).json() as EventRecord[];

  const projector = new ConversationProjector();
  for (const evt of events) projector.apply(evt);
  const entries = projector.view().entries;

  const assistantT1 = entries.find((e) => e.kind === 'assistant' && e.taskId === t1.id);
  assert.ok(assistantT1 && assistantT1.kind === 'assistant');
  // Verify text is NOT duplicated by assistant summary frame after stream_event deltas
  const markerCount = assistantT1.text.split('images=1:base64/image/png').length - 1;
  assert.equal(markerCount, 1, `Expected single occurrence of streamed response, got: ${assistantT1.text}`);
  assert.ok(assistantT1.text.includes('export const x = 42;'));
  assert.ok(assistantT1.thinking.includes('Thinking about:'));

  const editTool = entries.find((e) => e.kind === 'tool' && e.name === 'Edit');
  assert.ok(editTool && editTool.kind === 'tool');
  assert.equal(editTool.category, 'edit');
  assert.ok(editTool.patch?.includes('--- a/src/example.ts'));

  const planEntry = entries.find((e) => e.kind === 'plan' && e.taskId === t2.id);
  assert.ok(planEntry && planEntry.kind === 'plan');
  assert.equal(planEntry.steps.length, 3);
  assert.equal(planEntry.steps[1]?.status, 'in_progress');

  const agentTool = entries.find((e) => e.kind === 'tool' && e.name === 'Agent');
  assert.ok(agentTool && agentTool.kind === 'tool');
  assert.equal(agentTool.category, 'subagent');

  const nestedReadTool = entries.find((e) => e.kind === 'tool' && e.name === 'Read' && e.parentToolCallId === agentTool.toolCallId);
  assert.ok(nestedReadTool && nestedReadTool.kind === 'tool');
  assert.equal(nestedReadTool.category, 'read');

  // Ensure subagent text did NOT clobber main assistant entry of t2
  const assistantT2 = entries.find((e) => e.kind === 'assistant' && e.taskId === t2.id);
  assert.ok(assistantT2 && assistantT2.kind === 'assistant');
  assert.ok(assistantT2.text.includes('MockClaude('));
  assert.ok(!assistantT2.text.includes('Subagent scanning files...'));
});

test('ClaudeCodeSessionDriver bridges canUseTool (allow_session, deny, ExitPlanMode) and AskUserQuestion via Runtime HTTP', async (t) => {
  const env = await setupTempWorkspace(t);
  const server = await createHarnessTestServer(t, env);

  const session = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Interactive Approvals',
      cwd: env.cwd,
      harness: 'claude-code',
    })
  ).json() as SessionRecord;

  // 1. Bash allow_session
  const tApprove = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Run [mock:approval]',
    })
  ).json() as TaskRecord;
  const req1 = await waitForInteraction(server.app, session.id);
  assert.equal(req1.kind, 'approval');
  assert.equal(req1.toolName, 'Bash');

  const resp1 = await apiInject(server.app, 'POST', `/sessions/${session.id}/interactions/${req1.interactionId}/respond`, {
    clientId: 'test',
    decision: 'allow_session',
  });
  assert.equal(resp1.statusCode, 200);
  assert.equal((await waitForTaskTerminal(server.app, session.id, tApprove.id)).status, 'completed');

  // 2. Bash deny
  const tDeny = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Deny [mock:approval]',
    })
  ).json() as TaskRecord;
  const req2 = await waitForInteraction(server.app, session.id);
  const resp2 = await apiInject(server.app, 'POST', `/sessions/${session.id}/interactions/${req2.interactionId}/respond`, {
    clientId: 'test',
    decision: 'deny',
    reason: 'Too risky',
  });
  assert.equal(resp2.statusCode, 200);
  assert.equal((await waitForTaskTerminal(server.app, session.id, tDeny.id)).status, 'completed');

  // 3. AskUserQuestion (strict prompt field + multiSelect array -> comma-separated string keyed by question text)
  const tAsk = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Ask [mock:ask]',
    })
  ).json() as TaskRecord;
  const req3 = await waitForInteraction(server.app, session.id);
  assert.equal(req3.kind, 'user_input');
  assert.equal(req3.questions?.[0]?.prompt, 'Which environment should we target?');
  const resp3 = await apiInject(server.app, 'POST', `/sessions/${session.id}/interactions/${req3.interactionId}/respond`, {
    clientId: 'test',
    answers: {
      '0': 'Staging',
      '1': ['Driver', 'Probe'],
    },
  });
  assert.equal(resp3.statusCode, 200);
  assert.equal((await waitForTaskTerminal(server.app, session.id, tAsk.id)).status, 'completed');

  // 4. ExitPlanMode
  const tPlan = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Exit plan [mock:exitplan]',
    })
  ).json() as TaskRecord;
  const req4 = await waitForInteraction(server.app, session.id);
  assert.equal(req4.kind, 'approval');
  assert.equal(req4.toolName, 'ExitPlanMode');
  await apiInject(server.app, 'POST', `/sessions/${session.id}/interactions/${req4.interactionId}/respond`, {
    clientId: 'test',
    decision: 'allow',
  });
  assert.equal((await waitForTaskTerminal(server.app, session.id, tPlan.id)).status, 'completed');

  const events = (await apiInject(server.app, 'GET', `/sessions/${session.id}/events?after=0`)).json() as EventRecord[];
  const projector = new ConversationProjector();
  for (const evt of events) projector.apply(evt);
  const assistants = projector.view().entries.filter((e) => e.kind === 'assistant');
  assert.ok(assistants.some((a) => a.kind === 'assistant' && a.text.includes('bash:allowed:user_permanent')));
  assert.ok(assistants.some((a) => a.kind === 'assistant' && a.text.includes('bash:denied:Too risky')));
  assert.ok(
    assistants.some(
      (a) =>
        a.kind === 'assistant'
        && a.text.includes('"Which environment should we target?":"Staging"')
        && a.text.includes('"Select modules to verify":"Driver, Probe"'),
    ),
  );
  assert.ok(assistants.some((a) => a.kind === 'assistant' && a.text.includes('exitplan=allow')));
});

test('ClaudeCodeSessionDriver injects echora_host MCP via initialize (token off argv), auto-allows host MCP, and enforces role isolation', async (t) => {
  const env = await setupTempWorkspace(t);
  const server = await createHarnessTestServer(t, env);

  // Orchestrator session calls schedule(action='new_session') through real loopback McpHostBridge
  const orch = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Orch MCP',
      cwd: env.cwd,
      harness: 'claude-code',
    })
  ).json() as SessionRecord;

  const scheduleArgs = JSON.stringify({
    action: 'new_session',
    title: 'Scheduled Followup',
    cronExpression: '0 9 * * *',
    prompt: 'Run daily check',
  });
  const tOrch = (
    await apiInject(server.app, 'POST', `/sessions/${orch.id}/prompts`, {
      clientId: 'test',
      text: `Test host MCP [mock:host_mcp_perm] [mock:mcp_call:schedule:${scheduleArgs}]`,
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, orch.id, tOrch.id)).status, 'completed');

  const logs = await readMockLogs(env.logFile);
  const orchLog = logs.find((l) => l.prompts.some((p) => p.text.includes('[mock:mcp_call:schedule:')));
  assert.ok(orchLog);
  assert.ok(orchLog.initializeMcpServers?.echora_host, 'echora_host should be delivered via initialize.mcpServers');
  assert.equal(orchLog.initializeMcpServers.echora_host.type, 'http');
  assert.ok(!orchLog.argv.some((a) => a.includes('Bearer ')), 'HTTP Authorization header must not appear on argv');

  const events = (await apiInject(server.app, 'GET', `/sessions/${orch.id}/events?after=0`)).json() as EventRecord[];
  const projector = new ConversationProjector();
  for (const evt of events) projector.apply(evt);
  const orchReply = projector.view().entries.find((e) => e.kind === 'assistant' && e.taskId === tOrch.id);
  assert.ok(orchReply && orchReply.kind === 'assistant');
  assert.ok(orchReply.text.includes('host_mcp_perm=allow'));
  assert.ok(orchReply.text.includes('Scheduled Followup'));

  // Side-chat session must be denied worktree_worker by McpHostBridge
  const sideChat = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Side MCP',
      cwd: env.cwd,
      kind: 'side_chat',
      parentSessionId: orch.id,
      harness: 'claude-code',
    })
  ).json() as SessionRecord;
  const tSide = (
    await apiInject(server.app, 'POST', `/sessions/${sideChat.id}/prompts`, {
      clientId: 'test',
      text: 'Try forbidden tool [mock:mcp_call:worktree_worker:{"task":"hack"}]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, sideChat.id, tSide.id)).status, 'completed');

  const sideEvents = (await apiInject(server.app, 'GET', `/sessions/${sideChat.id}/events?after=0`)).json() as EventRecord[];
  const sideProj = new ConversationProjector();
  for (const evt of sideEvents) sideProj.apply(evt);
  const sideTool = sideProj.view().entries.find((e) => e.kind === 'tool' && e.name === 'mcp__echora_host__worktree_worker');
  assert.ok(sideTool && sideTool.kind === 'tool');
  assert.equal(sideTool.status, 'failed');

  // Verify mcpServersDelivery='argv' option also works when configured
  const argvSession = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Argv MCP',
      cwd: env.cwd,
      harness: 'claude-code',
      harnessConfig: { mcpServersDelivery: 'argv' },
    })
  ).json() as SessionRecord;
  const tArgv = (
    await apiInject(server.app, 'POST', `/sessions/${argvSession.id}/prompts`, {
      clientId: 'test',
      text: `Argv check [mock:mcp_call:schedule:${scheduleArgs}]`,
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, argvSession.id, tArgv.id)).status, 'completed');
  const argvLogs = await readMockLogs(env.logFile);
  const argvLog = argvLogs.find((l) => l.prompts.some((p) => p.text.includes('Argv check')));
  assert.ok(argvLog);
  assert.ok(argvLog.argv.includes('--mcp-config'));
  assert.equal(argvLog.initializeMcpServers, null);
});

test('ClaudeCodeSessionDriver computes per-turn deltas from cumulative result.modelUsage, handles /clear resets, and deduplicates Store usage', async (t) => {
  const env = await setupTempWorkspace(t);
  const server = await createHarnessTestServer(t, env);

  const session = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Usage Accounting',
      cwd: env.cwd,
      harness: 'claude-code',
      model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    })
  ).json() as SessionRecord;

  // Turn 1: 100 in / 50 out / 20 cacheRead / 10 cacheWrite = 180 tokens, $0.012
  const t1 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Usage turn 1',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, t1.id)).status, 'completed');

  // Turn 2: cumulative becomes 200/100/40/20 + haiku subagent 25/20 = 45 -> delta should be 180 + 45 = 225
  const t2 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Usage turn 2 [mock:subagent]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, t2.id)).status, 'completed');

  const report1 = (await apiInject(server.app, 'GET', '/usage/report?harness=claude-code')).json() as UsageReport;
  assert.equal(report1.totals.input, 225);
  assert.equal(report1.totals.output, 120);
  assert.equal(report1.totals.totalTokens, 180 + 180 + 45);
  assert.ok(report1.byModel.some((m) => m.model === 'claude-sonnet-4-6'));
  assert.ok(report1.byModel.some((m) => m.model === 'claude-haiku-4-5'));

  // /clear resets cumulative totals; Turn 3 starts fresh at 100/50/20/10 = 180
  const tClear = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: '/clear',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tClear.id)).status, 'completed');

  const t3 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Usage turn 3 after clear',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, t3.id)).status, 'completed');

  const report2 = (await apiInject(server.app, 'GET', '/usage/report?harness=claude-code')).json() as UsageReport;
  assert.equal(report2.totals.totalTokens, 180 + 180 + 45 + 180);
});

test('ClaudeCodeSessionDriver supports steer(), abort(), compact(), setModel(), listCommands(), and mid-turn crash recovery', async (t) => {
  const env = await setupTempWorkspace(t);
  const server = await createHarnessTestServer(t, env);

  const session = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Controls & Recovery',
      cwd: env.cwd,
      harness: 'claude-code',
      model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    })
  ).json() as SessionRecord;

  // Compact task
  const tCompact = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/compact`, {
      clientId: 'test',
      instructions: 'Keep API decisions',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tCompact.id)).status, 'completed');

  // setModel while idle
  const setModelRes = await apiInject(server.app, 'PATCH', `/sessions/${session.id}/model`, {
    provider: 'anthropic',
    modelId: 'claude-opus-4-6',
    thinkingLevel: 'xhigh',
  });
  assert.equal(setModelRes.statusCode, 200);

  // listCommands via Runtime
  const commandsRes = await apiInject(
    server.app,
    'GET',
    `/sessions/${session.id}/commands`,
  );
  assert.equal(commandsRes.statusCode, 200);
  const catalog = commandsRes.json() as { commands: Array<{ name: string; sourceLabel: string }> };
  assert.ok(catalog.commands.some((c) => c.name === 'review' && c.sourceLabel === 'Claude Code'));

  // steer() mid-turn via direct driver test
  const steerEvents: DriverEventPayload[] = [];
  const steerDriver = new ClaudeCodeSessionDriver(
    { onEvent: (e) => steerEvents.push(e), onExit: () => {} },
    {
      executablePath: MOCK_CLAUDE_CLI,
      homedir: env.homeDir,
      env: {
        HOME: env.homeDir,
        MOCK_CLAUDE_STATE_DIR: env.mockStateDir,
        MOCK_CLAUDE_LOG_FILE: env.logFile,
      },
    },
  );
  await steerDriver.initialize({
    sessionId: 'steer-local',
    sessionKind: 'orchestrator',
    harness: 'claude-code',
    hasHistory: false,
    cwd: env.cwd,
    sessionDir: env.dataDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: env.agentDir,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
  });
  const slowPromise = steerDriver.run({
    id: 'steer-task',
    sessionId: 'steer-local',
    clientId: 'test',
    kind: 'prompt',
    text: 'Working slowly [mock:slow]',
    status: 'running',
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  });
  await delay(80);
  await steerDriver.steer({ text: 'Focus on tests first' });
  const steerRes = await slowPromise;
  assert.equal(steerRes.status, 'completed');
  const steerEnd = steerEvents.find((e) => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(steerEnd && steerEnd.type === 'normalized');
  assert.ok(String(steerEnd.data.text).includes('steered=Focus on tests first'));
  await steerDriver.close();

  // Abort mid-turn via Runtime HTTP
  const tAbort = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Abort me [mock:slow]',
    })
  ).json() as TaskRecord;
  await delay(80);
  const abortRes = await apiInject(server.app, 'POST', `/tasks/${tAbort.id}/abort`);
  assert.equal(abortRes.statusCode, 200);
  const abortedTask = await waitForTaskTerminal(server.app, session.id, tAbort.id);
  assert.equal(abortedTask.status, 'aborted');

  // Unexpected subprocess crash mid-turn -> DriverTaskInterruptedError -> task.status === 'interrupted', then clean recovery
  const tCrash = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Crash now [mock:crash]',
    })
  ).json() as TaskRecord;
  const crashedTask = await waitForTaskTerminal(server.app, session.id, tCrash.id);
  assert.equal(crashedTask.status, 'interrupted');

  const tRecover = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Recover after crash',
    })
  ).json() as TaskRecord;
  const recoveredTask = await waitForTaskTerminal(server.app, session.id, tRecover.id);
  assert.equal(recoveredTask.status, 'completed');

  // Error result subtype -> task.status === 'failed'
  const tError = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Fail cleanly [mock:error]',
    })
  ).json() as TaskRecord;
  const failedTask = await waitForTaskTerminal(server.app, session.id, tError.id);
  assert.equal(failedTask.status, 'failed');
  assert.ok(failedTask.error?.includes('Simulated execution failure'));

  // Abort while canUseTool interaction is pending -> resolves cancelled & aborts task
  const tAbortInt = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Abort interaction [mock:approval]',
    })
  ).json() as TaskRecord;
  const pendingInt = await waitForInteraction(server.app, session.id);
  await apiInject(server.app, 'POST', `/tasks/${tAbortInt.id}/abort`);
  const abortedIntTask = await waitForTaskTerminal(server.app, session.id, tAbortInt.id);
  assert.equal(abortedIntTask.status, 'aborted');
  const eventsAfterAbort = (await apiInject(server.app, 'GET', `/sessions/${session.id}/events?after=0`)).json() as EventRecord[];
  assert.ok(
    eventsAfterAbort.some(
      (e) =>
        e.type === 'agent.interaction_resolved'
        && (e.data as { interactionId?: string; resolution?: string }).interactionId === pendingInt.interactionId
        && (e.data as { resolution?: string }).resolution === 'cancelled',
    ),
  );
});

test('ClaudeHarnessProbe isolates hostile NODE_OPTIONS and CLAUDECODE when executing real mock CLI', async (t) => {
  const { homeDir, agentDir } = await setupTempWorkspace(t);

  const probe = createClaudeProbe({
    homedir: homeDir,
    env: {
      HOME: homeDir,
      PATH: '',
      NODE_OPTIONS: '--invalid-node-option-xyz',
      CLAUDECODE: '1',
    },
    execPath: process.execPath,
    systemBinDirs: [],
  });

  const desc = await probe({ customExecutablePath: MOCK_CLAUDE_CLI, agentDir });
  assert.equal(desc.installed, true);
  assert.equal(desc.version, '2.1.328');
  assert.equal(desc.authStatus, 'authenticated');
  assert.equal(desc.healthMessage, null);
});

test('ClaudeCodeSessionDriver resets /clear usage baseline for equal and higher post-/clear usage on same model', async (t) => {
  const env = await setupTempWorkspace(t);
  const server = await createHarnessTestServer(t, env);

  const session = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Clear Usage Baseline Regression',
      cwd: env.cwd,
      harness: 'claude-code',
      model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    })
  ).json() as SessionRecord;

  // Turn 1: 180 tokens
  const t1 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Turn 1 baseline',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, t1.id)).status, 'completed');

  // /clear -> modelUsage: {}
  const tClear1 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: '/clear',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tClear1.id)).status, 'completed');

  // Turn 2: equal usage (180 tokens)
  const t2 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Turn 2 equal after clear',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, t2.id)).status, 'completed');

  const reportEqual = (await apiInject(server.app, 'GET', '/usage/report?harness=claude-code')).json() as UsageReport;
  assert.equal(reportEqual.totals.totalTokens, 360);

  // /clear again -> Turn 3: higher usage (150 + 60 + 25 + 15 = 250 tokens)
  const tClear2 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: '/clear',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tClear2.id)).status, 'completed');

  const t3 = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Turn 3 higher after clear [mock:usage:150:60:25:15:0.015]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, t3.id)).status, 'completed');

  const reportHigher = (await apiInject(server.app, 'GET', '/usage/report?harness=claude-code')).json() as UsageReport;
  assert.equal(reportHigher.totals.totalTokens, 180 + 180 + 250);
});

test('ClaudeCodeSessionDriver preserves consecutive non-streamed assistant frames, avoids tool-only empty bubbles, isolates subagent TodoWrite & dedup', async (t) => {
  const env = await setupTempWorkspace(t);
  const server = await createHarnessTestServer(t, env);

  const session = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Edge Cases Streaming & Plans',
      cwd: env.cwd,
      harness: 'claude-code',
    })
  ).json() as SessionRecord;

  // 1. Consecutive non-streamed assistant frames in a single turn
  const tMulti = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Run [mock:no_stream_multi]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tMulti.id)).status, 'completed');

  // 2. Tool-only stream_event turn -> zero empty assistant bubbles
  const tToolOnly = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Run [mock:tool_only_stream]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tToolOnly.id)).status, 'completed');

  // 3. Subagent TodoWrite isolation + subagent stream_event/assistant dedup
  const tSub = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Run [mock:subagent_dedup_todo]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tSub.id)).status, 'completed');

  const events = (await apiInject(server.app, 'GET', `/sessions/${session.id}/events?after=0`)).json() as EventRecord[];
  const projector = new ConversationProjector();
  for (const evt of events) projector.apply(evt);
  const entries = projector.view().entries;

  const multiAssistants = entries.filter((e) => e.kind === 'assistant' && e.taskId === tMulti.id);
  assert.equal(multiAssistants.length, 2);
  assert.ok(multiAssistants[0]?.kind === 'assistant' && multiAssistants[0].text.includes('First step: reading file.'));
  assert.ok(multiAssistants[1]?.kind === 'assistant' && multiAssistants[1].text.includes('Second step: final answer.'));
  assert.equal(multiAssistants[0]?.streaming, false);
  assert.equal(multiAssistants[1]?.streaming, false);

  const toolOnlyAssistants = entries.filter((e) => e.kind === 'assistant' && e.taskId === tToolOnly.id);
  assert.equal(toolOnlyAssistants.length, 0, 'Tool-only stream_event must produce zero empty assistant bubbles');
  assert.equal(
    events.filter((e) => e.taskId === tToolOnly.id && (e.type === 'agent.message_start' || e.type === 'agent.message_end')).length,
    0,
  );

  // Main plan must NOT be overwritten by subagent TodoWrite
  const subPlans = entries.filter((e) => e.kind === 'plan' && e.taskId === tSub.id);
  assert.equal(subPlans.length, 1);
  assert.ok(subPlans[0]?.kind === 'plan');
  assert.equal(subPlans[0].steps[0]?.title, 'Main agent plan step');

  // Subagent stream_event + assistant with same message.id must NOT emit duplicate tool_execution_update
  const agentTool = entries.find((e) => e.kind === 'tool' && e.taskId === tSub.id && e.name === 'Agent');
  assert.ok(agentTool && agentTool.kind === 'tool');
  const subUpdates = events.filter(
    (e) =>
      e.taskId === tSub.id
      && e.type === 'agent.tool_execution_update'
      && (e.data as { toolCallId?: string }).toolCallId === agentTool.toolCallId,
  );
  assert.equal(subUpdates.length, 2, 'Expected only the 2 streamed subagent deltas, not a 3rd duplicate from assistant frame');
});

test('ClaudeCodeSessionDriver defers forkSession externalSessionId before Turn 1, clears maxThinkingTokens on off->high, omits empty text with images, and supports stdio MCP', async (t) => {
  const env = await setupTempWorkspace(t);
  const parentExternalId = 'sess_parent_fork_baseline';

  // 1. forkSession=true with MOCK_CLAUDE_EARLY_INIT=1 recycled before Turn 1 preserves parent externalSessionId
  const forkEvents: DriverEventPayload[] = [];
  const forkDriverPreTurn = new ClaudeCodeSessionDriver(
    { onEvent: (evt) => forkEvents.push(evt), onExit: () => {} },
    {
      executablePath: MOCK_CLAUDE_CLI,
      homedir: env.homeDir,
      env: {
        HOME: env.homeDir,
        MOCK_CLAUDE_STATE_DIR: env.mockStateDir,
        MOCK_CLAUDE_LOG_FILE: env.logFile,
        MOCK_CLAUDE_EARLY_INIT: '1',
      },
    },
  );
  const readyPreTurn = await forkDriverPreTurn.initialize({
    sessionId: 'fork-pre-turn-test',
    sessionKind: 'orchestrator',
    harness: 'claude-code',
    hasHistory: true,
    cwd: env.cwd,
    sessionDir: env.dataDir,
    sessionFile: null,
    externalSessionId: parentExternalId,
    harnessConfig: { forkSession: true },
    agentDir: env.agentDir,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    thinkingLevel: 'off',
  });
  assert.equal(readyPreTurn.externalSessionId, parentExternalId);
  assert.equal(
    forkEvents.some((e) => e.type === 'session_external_id'),
    false,
    'Early system/init on forkSession=true must not overwrite parent externalSessionId before Turn 1',
  );

  // Also test setModel('off' -> 'high') and empty-text image run on a live driver
  await forkDriverPreTurn.setModel({ provider: 'anthropic', modelId: 'claude-sonnet-4-6' }, 'off');
  await forkDriverPreTurn.setModel({ provider: 'anthropic', modelId: 'claude-opus-4-6' }, 'high');

  const logsBeforeRun = await readMockLogs(env.logFile);
  const forkInitLog = logsBeforeRun[logsBeforeRun.length - 1]!;
  assert.deepEqual(forkInitLog.maxThinkingTokensHistory, [0, null]);

  // Now run Turn 1 with empty text + image -> emits new fork externalSessionId and omits empty text block
  const emptyTextImageRes = await forkDriverPreTurn.run(
    {
      id: 'fork-image-task',
      sessionId: 'fork-pre-turn-test',
      clientId: 'test',
      kind: 'prompt',
      text: '',
      status: 'running',
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    },
    [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
  );
  assert.equal(emptyTextImageRes.status, 'completed');
  const forkedExtEvt = forkEvents.find((e) => e.type === 'session_external_id');
  assert.ok(forkedExtEvt && forkedExtEvt.type === 'session_external_id');
  assert.notEqual(forkedExtEvt.externalSessionId, parentExternalId);

  const logsAfterRun = await readMockLogs(env.logFile);
  const runLog = logsAfterRun[logsAfterRun.length - 1]!;
  assert.equal(runLog.prompts[0]?.imageCount, 1);
  assert.equal(runLog.prompts[0]?.textBlockCount, 0);
  assert.equal(runLog.prompts[0]?.text, '');
  await forkDriverPreTurn.close();

  // 2. stdio MCP transport (harnessConfig.mcpTransport === 'stdio') end-to-end against McpHostBridge
  const server = await createHarnessTestServer(t, env);
  const stdioSession = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Stdio MCP Session',
      cwd: env.cwd,
      harness: 'claude-code',
      harnessConfig: { mcpTransport: 'stdio' },
    })
  ).json() as SessionRecord;

  const scheduleArgs = JSON.stringify({
    action: 'new_session',
    title: 'Scheduled Stdio Followup',
    cronExpression: '0 10 * * *',
    prompt: 'Run stdio check',
  });
  const tStdio = (
    await apiInject(server.app, 'POST', `/sessions/${stdioSession.id}/prompts`, {
      clientId: 'test',
      text: `Stdio MCP test [mock:mcp_call:schedule:${scheduleArgs}]`,
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, stdioSession.id, tStdio.id)).status, 'completed');

  const stdioLogs = await readMockLogs(env.logFile);
  const stdioLog = stdioLogs.find((l) => l.prompts.some((p) => p.text.includes('Stdio MCP test')));
  assert.ok(stdioLog);
  assert.equal(stdioLog.initializeMcpServers?.echora_host?.type, 'stdio');
  assert.ok(!stdioLog.argv.some((a) => a.includes('Bearer ')));

  const stdioEvents = (await apiInject(server.app, 'GET', `/sessions/${stdioSession.id}/events?after=0`)).json() as EventRecord[];
  const stdioProj = new ConversationProjector();
  for (const evt of stdioEvents) stdioProj.apply(evt);
  const stdioReply = stdioProj.view().entries.find((e) => e.kind === 'assistant' && e.taskId === tStdio.id);
  assert.ok(stdioReply && stdioReply.kind === 'assistant');
  assert.ok(stdioReply.text.includes('Scheduled Stdio Followup'));
});

test('ClaudeCodeSessionDriver preserves distinct assistant messages with identical text in mixed streamed/non-streamed turns and deduplicates stream_event without message.id', async (t) => {
  const env = await setupTempWorkspace(t);
  const server = await createHarnessTestServer(t, env);

  const session = (
    await apiInject(server.app, 'POST', '/sessions', {
      title: 'Mixed Streamed & Non-Streamed Identical Text',
      cwd: env.cwd,
      harness: 'claude-code',
    })
  ).json() as SessionRecord;

  // 1. Mixed streamed (Step 1) + tool_use/tool_result + non-streamed (Step 2) with identical "OK." text and distinct message.ids
  const tMixed = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Run [mock:mixed_same_text]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tMixed.id)).status, 'completed');

  // 2. stream_event (message_start lacking message.id) + assistant summary pair still deduplicates to 1 assistant entry
  const tNoMsgId = (
    await apiInject(server.app, 'POST', `/sessions/${session.id}/prompts`, {
      clientId: 'test',
      text: 'Run [mock:stream_no_msgid]',
    })
  ).json() as TaskRecord;
  assert.equal((await waitForTaskTerminal(server.app, session.id, tNoMsgId.id)).status, 'completed');

  const events = (await apiInject(server.app, 'GET', `/sessions/${session.id}/events?after=0`)).json() as EventRecord[];
  const projector = new ConversationProjector();
  for (const evt of events) projector.apply(evt);
  const entries = projector.view().entries;

  const mixedAssistants = entries.filter((e) => e.kind === 'assistant' && e.taskId === tMixed.id);
  assert.equal(mixedAssistants.length, 2, `Expected 2 distinct "OK." assistant entries, got: ${JSON.stringify(mixedAssistants)}`);
  assert.ok(mixedAssistants[0]?.kind === 'assistant' && mixedAssistants[0].text === 'OK.');
  assert.ok(mixedAssistants[1]?.kind === 'assistant' && mixedAssistants[1].text === 'OK.');
  assert.equal(mixedAssistants[0]?.streaming, false);
  assert.equal(mixedAssistants[1]?.streaming, false);
  assert.notEqual(mixedAssistants[0]?.id, mixedAssistants[1]?.id);

  const noMsgIdAssistants = entries.filter((e) => e.kind === 'assistant' && e.taskId === tNoMsgId.id);
  assert.equal(noMsgIdAssistants.length, 1, 'stream_event without message.id + assistant summary must deduplicate to 1 assistant entry');
  assert.ok(noMsgIdAssistants[0]?.kind === 'assistant');
  assert.equal(noMsgIdAssistants[0].text, 'OK.');
  assert.equal(noMsgIdAssistants[0].thinking, 'Synth thinking');
});

test('ClaudeCodeSessionDriver and createClaudeProbe honor env.HOME when options.homedir is omitted', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-claude-env-home-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const fakeHome = join(root, 'fake-home');
  const fakeNvmBin = join(fakeHome, '.nvm', 'versions', 'node', 'v99.0.0', 'bin');
  const fakeClaude = join(fakeNvmBin, 'claude');
  const isolatedNodeDir = join(root, 'isolated-node');
  const isolatedNode = join(isolatedNodeDir, 'node');
  const cwd = join(root, 'repo');
  const agentDir = join(root, 'agent');
  const sessionDir = join(root, 'session');

  await Promise.all([
    mkdir(fakeNvmBin, { recursive: true }),
    mkdir(isolatedNodeDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
  ]);

  await writeFile(fakeClaude, '#!/bin/sh\necho "2.1.0 (Claude Code)"\n', 'utf8');
  await chmod(fakeClaude, 0o755);

  // 1. Direct resolveClaudeExecutablePath + createClaudeProbe with env.HOME (no homedir)
  const directRes = await resolveClaudeExecutablePath({
    env: { HOME: fakeHome, PATH: '' },
    execPath: isolatedNode,
    systemBinDirs: [],
  });
  assert.equal(directRes.executablePath, fakeClaude);

  const probe = createClaudeProbe({
    env: { HOME: fakeHome, PATH: '', ECHORA_OFFLINE_PROBE_ONLY: '1' },
    execPath: isolatedNode,
    systemBinDirs: [],
  });
  const descriptor = await probe({ agentDir });
  assert.equal(descriptor.installed, true);
  assert.equal(descriptor.executablePath, fakeClaude);
  assert.equal(descriptor.version, '2.1.0');

  // 2. Direct createClaudeProbe when context.env provides HOME
  const contextProbe = createClaudeProbe({
    execPath: isolatedNode,
    systemBinDirs: [],
  });
  const contextDescriptor = await contextProbe({
    agentDir,
    env: { HOME: fakeHome, PATH: '', ECHORA_OFFLINE_PROBE_ONLY: '1' },
  });
  assert.equal(contextDescriptor.installed, true);
  assert.equal(contextDescriptor.executablePath, fakeClaude);

  // 3. Direct ClaudeCodeSessionDriver with env.HOME (no homedir)
  let capturedExe: string | undefined;
  let capturedHome: string | undefined;
  let resolveStreamDone!: () => void;
  const streamDone = new Promise<void>((resolve) => {
    resolveStreamDone = resolve;
  });

  const driver = new ClaudeCodeSessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    {
      env: { HOME: fakeHome, PATH: '', ECHORA_OFFLINE_PROBE_ONLY: '1' },
      execPath: isolatedNode,
      systemBinDirs: [],
      queryFn: (({ options }: { options?: { pathToClaudeCodeExecutable?: string; env?: Record<string, string | undefined> } }) => {
        capturedExe = options?.pathToClaudeCodeExecutable;
        capturedHome = options?.env?.HOME;
        const mockQuery = {
          async initializationResult() {
            return {
              commands: [],
              output_style: 'default',
              available_output_styles: ['default'],
              models: [],
              account: {},
            };
          },
          close() {
            resolveStreamDone();
          },
          async *[Symbol.asyncIterator]() {
            await streamDone;
          },
        };
        return mockQuery as unknown as Query;
      }) as unknown as NonNullable<ConstructorParameters<typeof ClaudeCodeSessionDriver>[1]>['queryFn'],
    },
  );
  t.after(async () => {
    await driver.close();
  });

  await driver.initialize({
    sessionId: 'sess-claude-env-home',
    sessionKind: 'orchestrator',
    harness: 'claude-code',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: null,
  });

  assert.equal(capturedExe, fakeClaude);
  assert.equal(capturedHome, fakeHome);
});

test('ClaudeCodeSessionDriver supports harnessConfig.forkFromSessionId once and resumes without --fork-session afterward', async (t) => {
  const env = await setupTempWorkspace(t);
  const parentExternalId = 'sess_parent_fork_from_id';

  const forkEvents: DriverEventPayload[] = [];
  const driver1 = new ClaudeCodeSessionDriver(
    { onEvent: (evt) => forkEvents.push(evt), onExit: () => {} },
    {
      executablePath: MOCK_CLAUDE_CLI,
      homedir: env.homeDir,
      env: {
        HOME: env.homeDir,
        MOCK_CLAUDE_STATE_DIR: env.mockStateDir,
        MOCK_CLAUDE_LOG_FILE: env.logFile,
        MOCK_CLAUDE_EARLY_INIT: '1',
      },
    },
  );
  const ready1 = await driver1.initialize({
    sessionId: 'claude-fork-from-id',
    sessionKind: 'orchestrator',
    harness: 'claude-code',
    hasHistory: false,
    cwd: env.cwd,
    sessionDir: env.dataDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: { forkFromSessionId: parentExternalId },
    agentDir: env.agentDir,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    thinkingLevel: 'off',
  });
  assert.equal(ready1.externalSessionId, null);
  assert.equal(
    forkEvents.some((e) => e.type === 'session_external_id'),
    false,
    'Early system/init on forkFromSessionId must not persist externalSessionId before Turn 1',
  );

  const res1 = await driver1.run({
    id: 'fork-from-id-turn-1',
    sessionId: 'claude-fork-from-id',
    clientId: 'test',
    kind: 'prompt',
    text: 'Turn 1 fork',
    status: 'running',
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  });
  assert.equal(res1.status, 'completed');
  const extEvt1 = forkEvents.find((e) => e.type === 'session_external_id');
  assert.ok(extEvt1 && extEvt1.type === 'session_external_id');
  const forkedExtId = extEvt1.externalSessionId;
  assert.notEqual(forkedExtId, parentExternalId);
  await driver1.close();

  const logsAfterTurn1 = await readMockLogs(env.logFile);
  const turn1Log = logsAfterTurn1[logsAfterTurn1.length - 1]!;
  assert.equal(turn1Log.resumeId, parentExternalId);
  assert.equal(turn1Log.forkSession, true);

  // Re-initialize with persisted externalSessionId + untouched harnessConfig.forkFromSessionId -> must NOT re-fork.
  const resumeEvents: DriverEventPayload[] = [];
  const driver2 = new ClaudeCodeSessionDriver(
    { onEvent: (evt) => resumeEvents.push(evt), onExit: () => {} },
    {
      executablePath: MOCK_CLAUDE_CLI,
      homedir: env.homeDir,
      env: {
        HOME: env.homeDir,
        MOCK_CLAUDE_STATE_DIR: env.mockStateDir,
        MOCK_CLAUDE_LOG_FILE: env.logFile,
      },
    },
  );
  await driver2.initialize({
    sessionId: 'claude-fork-from-id',
    sessionKind: 'orchestrator',
    harness: 'claude-code',
    hasHistory: true,
    cwd: env.cwd,
    sessionDir: env.dataDir,
    sessionFile: null,
    externalSessionId: forkedExtId,
    harnessConfig: { forkFromSessionId: parentExternalId },
    agentDir: env.agentDir,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    thinkingLevel: 'off',
  });
  const res2 = await driver2.run({
    id: 'fork-from-id-turn-2',
    sessionId: 'claude-fork-from-id',
    clientId: 'test',
    kind: 'prompt',
    text: 'Turn 2 resume',
    status: 'running',
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  });
  assert.equal(res2.status, 'completed');
  await driver2.close();

  const logsAfterTurn2 = await readMockLogs(env.logFile);
  const turn2Log = logsAfterTurn2[logsAfterTurn2.length - 1]!;
  assert.equal(turn2Log.resumeId, forkedExtId);
  assert.equal(turn2Log.forkSession, false);
});

test('fake-claude.ts supports mid-interaction abort(), cumulative Turn 2 modelUsage, and [fake:approve-file]', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-fake-claude-t5-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const binDir = join(root, 'bin');
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
  ]);

  const { env, homeDir, fakeStateDir } = await createIsolatedE2eEnv(root, binDir);
  const installed = await installFakeCliBinaries(binDir, fakeStateDir, { include: ['claude'] });

  // 1. Mid-interaction abort() must terminate run() promptly without hanging
  const events1: DriverEventPayload[] = [];
  const d1 = new ClaudeCodeSessionDriver(
    { onEvent: evt => events1.push(evt), onExit: () => {} },
    { executablePath: installed.binaries.claude!, homedir: homeDir, env },
  );
  t.after(() => d1.close());
  await d1.initialize({
    sessionId: 'fc-abort',
    sessionKind: 'orchestrator',
    harness: 'claude-code',
    hasHistory: false,
    cwd,
    sessionDir: dataDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    thinkingLevel: 'medium',
  });
  const runPromise = d1.run({
    id: 't-abort',
    sessionId: 'fc-abort',
    clientId: 'test',
    kind: 'prompt',
    text: 'Wait on [fake:approve-cmd]',
    status: 'running',
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !events1.some(e => e.type === 'normalized' && e.eventType === 'agent.interaction_requested')) {
    await delay(15);
  }
  assert.ok(events1.some(e => e.type === 'normalized' && e.eventType === 'agent.interaction_requested'));
  await d1.abort();
  const abortRes = await Promise.race([
    runPromise,
    delay(3_000).then(() => { throw new Error('Timed out waiting for fake-claude mid-interaction abort()'); }),
  ]);
  assert.equal(abortRes.status, 'aborted');
  await d1.close();

  // 2. Turn 1 ([fake:approve-file]) + Turn 2 both emit positive session_usage deltas
  const events2: DriverEventPayload[] = [];
  const d2 = new ClaudeCodeSessionDriver(
    { onEvent: evt => events2.push(evt), onExit: () => {} },
    { executablePath: installed.binaries.claude!, homedir: homeDir, env },
  );
  t.after(() => d2.close());
  await d2.initialize({
    sessionId: 'fc-usage-file',
    sessionKind: 'orchestrator',
    harness: 'claude-code',
    hasHistory: false,
    cwd,
    sessionDir: dataDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
    thinkingLevel: 'medium',
  });

  const t1Promise = d2.run({
    id: 't-file-1',
    sessionId: 'fc-usage-file',
    clientId: 'test',
    kind: 'prompt',
    text: 'Edit file [fake:approve-file]',
    status: 'running',
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  });
  const intDeadline = Date.now() + 5_000;
  let fileInteractionId: string | undefined;
  while (Date.now() < intDeadline && !fileInteractionId) {
    const req = events2.find(e => e.type === 'normalized' && e.eventType === 'agent.interaction_requested');
    if (req && req.type === 'normalized') {
      fileInteractionId = String(req.data.interactionId);
    } else {
      await delay(15);
    }
  }
  assert.ok(fileInteractionId, '[fake:approve-file] must emit agent.interaction_requested');
  const reqData = (events2.find(e => e.type === 'normalized' && e.eventType === 'agent.interaction_requested') as Extract<DriverEventPayload, { type: 'normalized' }>).data;
  assert.equal(reqData.toolName, 'Edit');
  assert.equal(reqData.filePath, 'README.md');
  await d2.respondInteraction(fileInteractionId, { decision: 'allow' });
  const t1Res = await t1Promise;
  assert.equal(t1Res.status, 'completed');

  const t2Res = await d2.run({
    id: 't-usage-2',
    sessionId: 'fc-usage-file',
    clientId: 'test',
    kind: 'prompt',
    text: 'Turn 2 cumulative usage check',
    status: 'running',
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  });
  assert.equal(t2Res.status, 'completed');
  const usageEvents = events2.filter((e): e is Extract<DriverEventPayload, { type: 'session_usage' }> => e.type === 'session_usage');
  assert.equal(usageEvents.filter(e => e.taskId === 't-file-1').length, 1);
  const t2Usage = usageEvents.filter(e => e.taskId === 't-usage-2');
  assert.equal(t2Usage.length, 1, 'Turn 2 must emit positive session_usage delta');
  assert.ok(t2Usage[0]!.usage.totalTokens > 0);
});
