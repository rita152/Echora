import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { EventRecord, SessionRecord, TaskRecord } from '../src/domain.js';
import { createServer } from '../src/server.js';
import { createOfflineHarnessRegistry, createOfflineTestEnv } from './fixtures/isolated-server.js';
import { modelConfiguration, startLocalModel } from './fixtures/local-model.js';

const token = 'recovery-test-token-at-least-32-characters';
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

async function fixture(t: TestContext, extension = '') {
  const dir = await mkdtemp(join(tmpdir(), 'echora-recovery-'));
  const cwd = join(dir, 'workspace');
  const agentDir = join(dir, 'pi');
  const dataDir = join(dir, 'data');
  const homedir = join(dir, 'home');
  const env = createOfflineTestEnv(homedir);
  await mkdir(cwd);
  await mkdir(homedir, { recursive: true });
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  const model = await startLocalModel();
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } }));
  await writeFile(join(agentDir, 'extensions', 'lifecycle.ts'), `
import {writeFileSync, existsSync} from 'node:fs';
export default function(pi) {
  pi.on('session_start', async () => {
    writeFileSync(${JSON.stringify(join(dir, 'worker.pid'))}, String(process.pid));
    ${extension}
  });
}
`);
  t.after(async () => {
    await model.close();
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  return { dir, cwd, agentDir, dataDir, homedir, env, model };
}

async function waitUntil<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function workerPid(dir: string): Promise<number> {
  return waitUntil(async () => {
    try { return Number(await readFile(join(dir, 'worker.pid'), 'utf8')) || undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }, 'worker initialization');
}

async function terminal(read: () => Promise<TaskRecord>): Promise<TaskRecord> {
  return waitUntil(async () => {
    const task = await read();
    return task.status === 'running' || task.status === 'queued' ? undefined : task;
  }, 'task terminal state');
}

test('model catalog reports Pi default thinking and surfaces configuration errors', async t => {
  const paths = await fixture(t);
  const server = await createServer({
    ...paths,
    token,
    harnessRegistry: createOfflineHarnessRegistry(paths.agentDir, paths.homedir),
  });
  t.after(() => server.app.close());
  assert.equal((await server.runtime.listModels()).defaultThinkingLevel, 'medium');

  await writeFile(join(paths.agentDir, 'models.json'), '{');
  const broken = await createServer({
    dataDir: join(paths.dir, 'broken-data'),
    agentDir: paths.agentDir,
    homedir: paths.homedir,
    env: paths.env,
    harnessRegistry: createOfflineHarnessRegistry(paths.agentDir, paths.homedir),
    token,
  });
  t.after(() => broken.app.close());
  await assert.rejects(broken.runtime.listModels(), /Cannot load Pi models:/);
});

test('conversation deletion commits after cleanup failures', async t => {
  const paths = await fixture(t);
  const server = await createServer({ ...paths, token });
  t.after(() => server.app.close());
  const parent = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'test' });
  const child = await server.runtime.createSession(paths.cwd, null, {
    title: 'side chat', kind: 'side_chat', parentSessionId: parent.id,
  });
  const parentDir = join(paths.dataDir, 'sessions', parent.id);
  const childDir = join(paths.dataDir, 'sessions', child.id);
  await mkdir(parentDir, { recursive: true });
  await mkdir(childDir, { recursive: true });

  assert.deepEqual(await server.runtime.deleteSession(parent.id, () => {
    throw new Error('terminal cleanup failed');
  }), [child.id, parent.id]);
  assert.equal(server.store.getSession(parent.id), undefined);
  assert.equal(server.store.getSession(child.id), undefined);
  await assert.rejects(stat(parentDir), { code: 'ENOENT' });
  await assert.rejects(stat(childDir), { code: 'ENOENT' });
});

test('a failed model change does not poison later queued prompts', { timeout: 40_000 }, async t => {
  const paths = await fixture(t);
  const configuration = modelConfiguration(paths.model.baseUrl);
  const models = configuration.providers['echora-test'].models;
  models.push({ ...models[0]!, id: 'other', name: 'Other configured model' });
  await writeFile(join(paths.agentDir, 'models.json'), JSON.stringify(configuration));
  const server = await createServer({ ...paths, token });
  t.after(() => server.app.close());
  const session = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'test' });

  paths.model.enqueue({ type: 'text', text: 'First reply.' });
  const first = server.runtime.submit(session.id, 'test', 'prompt', 'Establish history.');
  assert.equal((await terminal(async () => server.store.getTask(first.id)!)).status, 'completed');
  await server.runtime.setSessionModel(session.id, { provider: 'echora-test', modelId: 'other' }, 'medium');
  await writeFile(join(paths.agentDir, 'models.json'), JSON.stringify(modelConfiguration(paths.model.baseUrl)));
  const pid = await workerPid(paths.dir);
  process.kill(pid, 'SIGKILL');
  await waitUntil(async () => {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
      throw error;
    }
  }, 'worker exit after model configuration change');

  const failed = server.runtime.submit(session.id, 'test', 'prompt', 'This model switch cannot be applied.');
  const failedTask = await terminal(async () => server.store.getTask(failed.id)!);
  assert.equal(failedTask.status, 'failed');
  assert.match(failedTask.error!, /Pi model is not available/);
  assert.equal(server.store.pendingSessionModel(session.id), null);

  paths.model.enqueue({ type: 'text', text: 'Later reply.' });
  const later = server.runtime.submit(session.id, 'test', 'prompt', 'Continue with the worker model.');
  assert.equal((await terminal(async () => server.store.getTask(later.id)!)).status, 'completed');
  assert.deepEqual(paths.model.requests.map(request => request.model), ['test', 'test']);

  const fresh = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'test' });
  await server.runtime.setSessionModel(fresh.id, { provider: 'echora-test', modelId: 'other' }, 'medium');
  const firstPrompt = server.runtime.submit(fresh.id, 'test', 'prompt', 'First prompt with an unavailable model change.');
  assert.equal((await terminal(async () => server.store.getTask(firstPrompt.id)!)).status, 'failed');
  assert.equal(server.store.pendingSessionModel(fresh.id), null);
  assert.deepEqual(server.store.getSession(fresh.id)?.model, { provider: 'echora-test', modelId: 'test' });

  paths.model.enqueue({ type: 'text', text: 'Reply after reverting the model.' });
  const retry = server.runtime.submit(fresh.id, 'test', 'prompt', 'Retry in the default model.');
  assert.equal((await terminal(async () => server.store.getTask(retry.id)!)).status, 'completed');
});

test('aborting during real Pi initialization returns promptly and never sends the prompt', { timeout: 20_000 }, async t => {
  const paths = await fixture(t, `while (!existsSync(${JSON.stringify('REPLACE_RELEASE')})) await new Promise(r => setTimeout(r, 20));`);
  const extensionPath = join(paths.agentDir, 'extensions', 'lifecycle.ts');
  await writeFile(extensionPath, (await readFile(extensionPath, 'utf8')).replace('REPLACE_RELEASE', join(paths.dir, 'release')));
  const server = await createServer({ ...paths, token });
  t.after(() => server.app.close());
  const session = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'test' });
  const task = server.runtime.submit(session.id, 'test', 'prompt', 'This must never reach the model.');
  await workerPid(paths.dir);
  let abort: Promise<{ statusCode: number; body: string; json<T>(): T }> | undefined;
  try {
    abort = Promise.resolve(server.app.inject({ method: 'POST', url: `/tasks/${task.id}/abort`, headers: { authorization: headers.authorization } }));
    const response = await Promise.race([abort, delay(500).then(() => undefined)]);
    assert.ok(response, 'abort waited for initialization');
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(['running', 'aborted'].includes(response.json<TaskRecord>().status));
  } finally {
    await writeFile(join(paths.dir, 'release'), 'release');
    await abort;
  }
  assert.equal((await terminal(async () => server.store.getTask(task.id)!)).status, 'aborted');
  assert.equal(paths.model.requests.length, 0);
});

test('deleting a conversation stops a Pi worker whose extension initialization never finishes', { timeout: 20_000 }, async t => {
  const paths = await fixture(t, 'await new Promise(() => {});');
  const projectFile = join(paths.cwd, 'keep-project.txt');
  await writeFile(projectFile, 'Deleting a conversation keeps its project files.');
  const server = await createServer({ ...paths, token });
  t.after(() => server.app.close());
  const session = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'test' });
  const task = server.runtime.submit(session.id, 'test', 'prompt', 'Never send this initializing conversation.');
  const pid = await workerPid(paths.dir);
  const privateDirectory = join(paths.dataDir, 'sessions', session.id);
  assert.ok((await stat(privateDirectory)).isDirectory());
  const startedAt = performance.now();
  const response = await server.app.inject({ method: 'POST', url: `/sessions/${session.id}/delete`, headers: { authorization: headers.authorization } });
  assert.equal(response.statusCode, 200, response.body);
  assert.ok(performance.now() - startedAt < 8_000, 'deletion waited for the 60-second initialization timeout');
  assert.deepEqual(response.json<{ deletedIds: string[] }>().deletedIds, [session.id]);
  assert.equal(server.store.getSession(session.id), undefined);
  assert.equal(server.store.getTask(task.id), undefined);
  assert.deepEqual(server.store.listEvents(session.id, 0), []);
  await assert.rejects(stat(privateDirectory), { code: 'ENOENT' });
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(await readFile(projectFile, 'utf8'), 'Deleting a conversation keeps its project files.');
  assert.equal(paths.model.requests.length, 0);
});

test('a conversation can be deleted after its real Pi worker fails to initialize', { timeout: 20_000 }, async t => {
  const paths = await fixture(t);
  const server = await createServer({ ...paths, token });
  t.after(() => server.app.close());
  const session = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'missing-model' });
  const task = server.runtime.submit(session.id, 'test', 'prompt', 'This model is deliberately unavailable.');
  assert.equal((await terminal(async () => server.store.getTask(task.id)!)).status, 'failed');
  const response = await server.app.inject({ method: 'POST', url: `/sessions/${session.id}/delete`, headers: { authorization: headers.authorization } });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(server.store.getSession(session.id), undefined);
  assert.equal(server.store.getTask(task.id), undefined);
  await assert.rejects(stat(join(paths.dataDir, 'sessions', session.id)), { code: 'ENOENT' });
  assert.equal(paths.model.requests.length, 0);
});

test('spawn failure before Pi receives a task is failed rather than interrupted', async t => {
  const paths = await fixture(t);
  const server = await createServer({ ...paths, token });
  t.after(() => server.app.close());
  const session = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'test' });
  await rm(paths.cwd, { recursive: true });
  const task = server.runtime.submit(session.id, 'test', 'prompt', 'Never sent.');
  const result = await terminal(async () => server.store.getTask(task.id)!);
  assert.equal(result.status, 'failed');
  assert.match(result.error!, /spawn.*ENOENT/);
});

test('killing a real running Pi worker preserves all tasks already queued for that session', { timeout: 30_000 }, async t => {
  const paths = await fixture(t);
  const server = await createServer({ ...paths, token });
  t.after(() => server.app.close());
  const session = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'test' });
  paths.model.enqueue({ type: 'hold', text: 'worker is running' }, { type: 'text', text: 'second survived' }, { type: 'text', text: 'third survived' });
  const first = server.runtime.submit(session.id, 'test', 'prompt', 'First.');
  await paths.model.waitForRequests(1);
  const second = server.runtime.submit(session.id, 'test', 'prompt', 'Second.');
  const third = server.runtime.submit(session.id, 'test', 'prompt', 'Third.');
  process.kill(await workerPid(paths.dir), 'SIGKILL');
  assert.equal((await terminal(async () => server.store.getTask(first.id)!)).status, 'interrupted');
  assert.equal((await terminal(async () => server.store.getTask(second.id)!)).status, 'completed');
  assert.equal((await terminal(async () => server.store.getTask(third.id)!)).status, 'completed');
  assert.equal(paths.model.requests.length, 3);
});

async function startProcess(t: TestContext, dataDir: string, agentDir: string, killAfterUsage = false) {
  const childHome = join(dataDir, '..', 'home');
  await mkdir(childHome, { recursive: true });
  const child = fork(new URL('./fixtures/server-process.ts', import.meta.url), [dataDir, agentDir], {
    execArgv: ['--import', import.meta.resolve('tsx')], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      HOME: childHome,
      CODEX_HOME: join(childHome, '.codex'),
      ECHORA_OFFLINE_PROBE_ONLY: '1',
      KILL_AFTER_USAGE: killAfterUsage ? '1' : '0',
    },
  });
  let output = '';
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  });
  const ready = await Promise.race([
    once(child, 'message').then(([value]) => value as { address: string; pid: number }),
    once(child, 'exit').then(([code]) => { throw new Error(`Server exited ${code}: ${output}`); }),
  ]);
  assert.equal(ready.pid, child.pid, 'kill the actual server, not a wrapper');
  const request = async <T>(path: string, payload?: unknown): Promise<T> => {
    const response = await fetch(`${ready.address}${path}`, { method: payload === undefined ? 'GET' : 'POST', headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(15_000) });
    const body = await response.json();
    assert.ok(response.ok, JSON.stringify(body));
    return body as T;
  };
  return { child, request };
}

async function killServer(child: ChildProcess): Promise<void> {
  const exited = once(child, 'exit');
  process.kill(child.pid!, 'SIGKILL');
  await exited;
}

test('real server SIGKILL releases its lock immediately, interrupts running work, and resumes queued work', { timeout: 35_000 }, async t => {
  const paths = await fixture(t);
  const first = await startProcess(t, paths.dataDir, paths.agentDir);
  const session = await first.request<SessionRecord>('/sessions', { cwd: paths.cwd, model: { provider: 'echora-test', modelId: 'test' } });
  paths.model.enqueue({ type: 'hold', text: 'active before crash' }, { type: 'text', text: 'queued after crash' });
  const active = await first.request<TaskRecord>(`/sessions/${session.id}/prompts`, { clientId: 'test', text: 'Active.' });
  await paths.model.waitForRequests(1);
  const queued = await first.request<TaskRecord>(`/sessions/${session.id}/prompts`, { clientId: 'test', text: 'Queued.' });
  await killServer(first.child);
  const started = Date.now();
  const second = await startProcess(t, paths.dataDir, paths.agentDir);
  assert.ok(Date.now() - started < 5_000, 'restart waited for stale lock expiry');
  assert.equal((await second.request<TaskRecord>(`/tasks/${active.id}`)).status, 'interrupted');
  assert.equal((await terminal(() => second.request<TaskRecord>(`/tasks/${queued.id}`))).status, 'completed');
  assert.equal(paths.model.requests.length, 2);
});

test('SIGKILL between usage insert and replay event cannot leave a permanently missing usage event', { timeout: 35_000 }, async t => {
  const paths = await fixture(t);
  const first = await startProcess(t, paths.dataDir, paths.agentDir, true);
  const session = await first.request<SessionRecord>('/sessions', { cwd: paths.cwd, model: { provider: 'echora-test', modelId: 'test' } });
  paths.model.enqueue({ type: 'text', text: 'usage survives crash' });
  const exited = once(first.child, 'exit');
  await first.request<TaskRecord>(`/sessions/${session.id}/prompts`, { clientId: 'test', text: 'Record usage.' });
  await exited;
  const second = await startProcess(t, paths.dataDir, paths.agentDir);
  await second.request(`/sessions/${session.id}`);
  const events = await second.request<EventRecord[]>(`/sessions/${session.id}/events`);
  assert.equal(events.filter(event => event.type === 'usage.recorded').length, 1);
  const usage = await second.request<Array<{ requests: number }>>('/usage?clientId=test');
  assert.equal(usage[0]?.requests, 1);
  // Repair databases left in the old implementation's split-commit state too.
  await killServer(second.child);
  const database = new DatabaseSync(join(paths.dataDir, 'server.sqlite'));
  database.prepare("DELETE FROM events WHERE session_id = ? AND type = 'usage.recorded'").run(session.id);
  database.close();
  const third = await startProcess(t, paths.dataDir, paths.agentDir);
  await third.request(`/sessions/${session.id}`);
  const repaired = await third.request<EventRecord[]>(`/sessions/${session.id}/events`);
  assert.equal(repaired.filter(event => event.type === 'usage.recorded').length, 1);
  assert.deepEqual(await third.request('/usage?clientId=test'), usage);
});

test('usage referencing a missing task fails that Pi worker while the HTTP server stays available', { timeout: 20_000 }, async t => {
  const paths = await fixture(t, `process.send({type:'event', event:{type:'session_usage', taskId:'missing-task', requestId:'entry',
    provider:'echora-test', model:'test', timestamp:new Date().toISOString(),
    usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}});`);
  const server = await startProcess(t, paths.dataDir, paths.agentDir);
  const session = await server.request<SessionRecord>('/sessions', { cwd: paths.cwd, model: { provider: 'echora-test', modelId: 'test' } });
  await assert.rejects(server.request(`/sessions/${session.id}`), /Usage references unknown task/);
  assert.equal((await server.request<{ status: string }>('/health')).status, 'ok');
  assert.deepEqual(await server.request('/usage?clientId=test'), []);
});

test('a replacement worker waits for a disconnected tool to finish before opening the same history', { timeout: 25_000 }, async t => {
  const paths = await fixture(t);
  await writeFile(join(paths.agentDir, 'extensions', 'disconnect-slow.ts'), `
export default function (pi) {
  pi.registerTool({
    name: 'disconnect_slow', label: 'Disconnect slowly',
    description: 'Disconnect IPC, then finish a tool that ignores cancellation.',
    parameters: { type: 'object', properties: {} },
    async execute() {
      process.disconnect();
      await new Promise(resolve => setTimeout(resolve, 2_200));
      return { content: [{ type: 'text', text: 'The old tool finished before replacement.' }], details: {} };
    },
  });
}
`);
  const server = await createServer({ ...paths, token });
  t.after(() => server.app.close());
  const session = await server.runtime.createSession(paths.cwd, { provider: 'echora-test', modelId: 'test' });
  paths.model.enqueue(
    { type: 'tool', name: 'disconnect_slow', arguments: {} },
    { type: 'text', text: 'The replacement task remains in restored history.' },
  );
  const first = server.runtime.submit(session.id, 'test', 'prompt', 'Run disconnect_slow.');
  const second = server.runtime.submit(session.id, 'test', 'prompt', 'Complete the replacement task.');
  await paths.model.waitForRequests(1);
  const oldPid = await workerPid(paths.dir);
  assert.equal((await terminal(async () => server.store.getTask(first.id)!)).status, 'interrupted');
  assert.equal((await terminal(async () => server.store.getTask(second.id)!)).status, 'completed');
  assert.throws(() => process.kill(oldPid, 0), { code: 'ESRCH' }, 'old worker has exited before the replacement completes');

  const sessionFile = server.store.getSession(session.id)!.sessionFile;
  assert.ok(sessionFile);
  const lines = (await readFile(sessionFile, 'utf8')).trim().split('\n');
  const oldToolResult = lines.findIndex(line => line.includes('"role":"toolResult"'));
  const newAnswer = lines.findIndex(line => line.includes('The replacement task remains in restored history.'));
  assert.ok(oldToolResult >= 0 && newAnswer > oldToolResult, 'the old tool result is persisted before the new task answer');

  const replacementPid = await workerPid(paths.dir);
  assert.notEqual(replacementPid, oldPid);
  process.kill(replacementPid, 'SIGTERM');
  await waitUntil(async () => {
    try { process.kill(replacementPid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
      throw error;
    }
  }, 'replacement worker exit');
  const restored = await server.runtime.snapshot(session.id);
  assert.ok(JSON.stringify(restored).includes('The replacement task remains in restored history.'),
    'reopening the JSONL retains the replacement task on the current branch');
});
