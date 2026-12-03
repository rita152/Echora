import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { EventRecord, SessionRecord, TaskRecord, UsageSummary } from '../src/domain.js';
import { createServer } from '../src/server.js';
import { SERVER_API_VERSION } from '../src/server-protocol.js';
import { ConversationProjector, type ConversationHistory } from '../src/conversation.js';
import { createOfflineTestEnv } from './fixtures/isolated-server.js';
import { modelConfiguration, startLocalModel } from './fixtures/local-model.js';
import { consumeSseFrames } from './fixtures/sse.js';

const token = 'echora-server-test-token-32-characters';
const headers = { authorization: `Bearer ${token}` };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'echora-server-'));
  const cwd = join(dir, 'workspace');
  const agentDir = join(dir, 'pi');
  const dataDir = join(dir, 'data');
  const home = join(dir, 'home');
  await mkdir(cwd);
  await mkdir(agentDir);
  await mkdir(home);
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: home,
    env: createOfflineTestEnv(home),
    logger: false,
  });
  t.after(async () => {
    await server.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { ...server, dir, cwd, agentDir, dataDir, home };
}

async function waitForTask(app: Awaited<ReturnType<typeof createServer>>['app'], sessionId: string, taskId: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const response = await app.inject({ method: 'GET', url: `/sessions/${sessionId}/tasks`, headers });
    assert.equal(response.statusCode, 200, response.body);
    const task = response.json<TaskRecord[]>().find((item) => item.id === taskId);
    assert.ok(task);
    if (task.status !== 'queued' && task.status !== 'running') return task;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Task ${taskId} did not finish within 20 seconds`);
}

test('requires bearer authentication and rejects browser origins before exposing local state', async (t) => {
  const { app } = await fixture(t);
  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json<{ apiVersion: number }>().apiVersion, SERVER_API_VERSION);
  assert.equal((await app.inject({ method: 'GET', url: '/sessions' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/sessions', headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/sessions', headers: { authorization: token } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/sessions', headers: { ...headers, host: 'attacker.example' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/sessions', headers: { authorization: token } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/sessions', headers: { ...headers, host: 'attacker.example' } })).statusCode, 403);
  const browserRequest = await app.inject({
    method: 'GET', url: '/sessions', headers: { ...headers, origin: 'https://attacker.example' },
  });
  assert.equal(browserRequest.statusCode, 403, browserRequest.body);
  const response = await app.inject({ method: 'GET', url: '/sessions', headers });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), []);
  assert.equal(response.headers['access-control-allow-origin'], undefined);
});

test('validates local working directories and request boundaries without starting Pi', async (t) => {
  const { app, cwd, dir } = await fixture(t);
  const file = join(dir, 'file.txt');
  await writeFile(file, 'a file is not a workspace');
  for (const payload of [{ cwd: '' }, { cwd: 'relative/path' }, { cwd: join(dir, 'missing') }, { cwd: file }]) {
    const response = await app.inject({ method: 'POST', url: '/sessions', headers, payload });
    assert.equal(response.statusCode, 400, response.body);
  }
  const created = await app.inject({ method: 'POST', url: '/sessions', headers, payload: { cwd } });
  assert.equal(created.statusCode, 201, created.body);
  const session = created.json<SessionRecord>();
  assert.equal(session.cwd, await realpath(cwd));
  assert.equal(session.sessionFile, null);
  for (const payload of [{ text: '', clientId: 'desktop' }, { text: 'hello' }, { text: 'hello', clientId: '' }]) {
    const response = await app.inject({ method: 'POST', url: `/sessions/${session.id}/prompts`, headers, payload });
    assert.equal(response.statusCode, 400, response.body);
  }
  const invalidImage = await app.inject({
    method: 'POST', url: `/sessions/${session.id}/prompts`, headers,
    payload: {
      text: 'Inspect this image',
      clientId: 'desktop',
      images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/svg+xml' }],
    },
  });
  assert.equal(invalidImage.statusCode, 400, invalidImage.body);
  assert.equal((await app.inject({ method: 'GET', url: '/sessions/missing', headers })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/tasks/missing/abort', headers })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/sessions/${session.id}/events?after=-1`, headers })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: '/usage', headers })).statusCode, 400);
});

test('records real Pi startup failures and cancels queued work with replayable task events', async (t) => {
  const { app, cwd } = await fixture(t);
  const created = await app.inject({
    method: 'POST', url: '/sessions', headers,
    payload: { cwd, model: { provider: 'missing-test-provider', modelId: 'missing-test-model' } },
  });
  assert.equal(created.statusCode, 201, created.body);
  const session = created.json<SessionRecord>();
  const first = await app.inject({ method: 'POST', url: `/sessions/${session.id}/prompts`, headers,
    payload: {
      text: 'This request must fail before any model connection.',
      clientId: 'desktop',
      images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
    } });
  assert.equal(first.statusCode, 202, first.body);
  const firstTask = first.json<TaskRecord>();
  const second = await app.inject({ method: 'POST', url: `/sessions/${session.id}/prompts`, headers,
    payload: { text: 'Cancel this queued request.', clientId: 'desktop' } });
  assert.equal(second.statusCode, 202, second.body);
  const secondTask = second.json<TaskRecord>();
  const cancelled = await app.inject({ method: 'POST', url: `/tasks/${secondTask.id}/abort`, headers });
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(cancelled.json<TaskRecord>().status, 'aborted');
  const failed = await waitForTask(app, session.id, firstTask.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /Unknown Pi model|missing-test-provider/);
  assert.ok(failed.finishedAt);
  const eventsResponse = await app.inject({ method: 'GET', url: `/sessions/${session.id}/events`, headers });
  assert.equal(eventsResponse.statusCode, 200, eventsResponse.body);
  const events = eventsResponse.json<EventRecord[]>();
  assert.ok(events.some((event) => event.type === 'task.queued' && event.taskId === firstTask.id));
  assert.ok(events.some((event) => event.type === 'task.failed' && event.taskId === firstTask.id));
  assert.ok(events.some((event) => event.type === 'task.aborted' && event.taskId === secondTask.id));
  assert.equal(events.filter((event) => event.taskId === firstTask.id && event.type === 'task.failed').length, 1);
  const after = events[0]!.id;
  const replay = await app.inject({ method: 'GET', url: `/sessions/${session.id}/events?after=${after}&limit=2`, headers });
  assert.deepEqual(replay.json(), events.filter((event) => event.id > after).slice(0, 2));
  const usage = await app.inject({ method: 'GET', url: '/usage?clientId=desktop', headers });
  assert.deepEqual(usage.json(), []);
});

test('reopens persisted sessions and events after releasing the exclusive server lock', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-server-restart-'));
  const cwd = join(dir, 'workspace');
  const dataDir = join(dir, 'data');
  const agentDir = join(dir, 'pi');
  const home = join(dir, 'home');
  await mkdir(cwd);
  await mkdir(agentDir);
  await mkdir(home);
  const env = createOfflineTestEnv(home);
  let server = await createServer({ dataDir, agentDir, token, homedir: home, env, logger: false });
  t.after(async () => {
    await server.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const created = await server.app.inject({ method: 'POST', url: '/sessions', headers, payload: { cwd } });
  assert.equal(created.statusCode, 201, created.body);
  const session = created.json<SessionRecord>();
  const event = server.store.appendEvent(session.id, null, 'test.persisted', { text: 'kept across restart' });
  server.store.createTask({ id: 'before-crash', sessionId: session.id, clientId: 'desktop', kind: 'prompt',
    text: 'This was running when the server crashed.', status: 'queued', error: null,
    createdAt: new Date().toISOString(), finishedAt: null });
  server.store.markTaskRunning('before-crash');
  await assert.rejects(createServer({ dataDir, agentDir, token, homedir: home, env, logger: false }), /lock|already/i);
  await server.app.close();
  server = await createServer({ dataDir, agentDir, token, homedir: home, env, logger: false });
  const sessionsResponse = await server.app.inject({ method: 'GET', url: '/sessions', headers });
  assert.equal(sessionsResponse.statusCode, 200, sessionsResponse.body);
  const sessions = sessionsResponse.json<SessionRecord[]>();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.id, session.id);
  const events = await server.app.inject({ method: 'GET', url: `/sessions/${session.id}/events`, headers });
  assert.ok(events.json<EventRecord[]>().some((saved) => saved.id === event.id && saved.type === 'test.persisted'));
  const recovered = await server.app.inject({ method: 'GET', url: '/tasks/before-crash', headers });
  assert.equal(recovered.json<TaskRecord>().status, 'interrupted');
  assert.ok(events.json<EventRecord[]>().some((saved) => saved.taskId === 'before-crash' && saved.type === 'task.interrupted'));
});

test('replays SSE after Last-Event-ID and releases the connection when the server closes', async (t) => {
  const { app, cwd, store } = await fixture(t);
  const created = await app.inject({ method: 'POST', url: '/sessions', headers, payload: { cwd } });
  assert.equal(created.statusCode, 201, created.body);
  const session = created.json<SessionRecord>();
  const first = store.appendEvent(session.id, null, 'test.first', { text: 'first' });
  const second = store.appendEvent(session.id, null, 'test.second', { text: '第二条' });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(`${address}/sessions/${session.id}/events/stream`, {
      headers: { ...headers, 'Last-Event-ID': String(first.id) }, signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /text\/event-stream/);
    reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let frames = '';
    while (!frames.includes(`id: ${second.id}\n`)) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, 'SSE closed before replaying the event');
      frames += decoder.decode(chunk.value, { stream: true });
    }
    assert.ok(!frames.includes(`id: ${first.id}\n`), 'Last-Event-ID must be exclusive');
    assert.match(frames, /event: test.second\n/);
    assert.match(frames, /第二条/);
    await app.close();
    assert.equal((await reader.read()).done, true);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await reader?.cancel().catch(() => undefined);
  }
});

async function sseUntil(address: string, sessionId: string, after: number, type: string): Promise<EventRecord[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(`${address}/sessions/${sessionId}/events/stream`, {
      headers: { ...headers, 'Last-Event-ID': String(after) }, signal: controller.signal,
    });
    assert.equal(response.status, 200);
    reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const events: EventRecord[] = [];
    let pending = '';
    while (true) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, `SSE ended before ${type}`);
      pending += decoder.decode(chunk.value, { stream: true });
      const drained = consumeSseFrames(pending, (event) => {
        events.push(event);
        return event.type === type;
      });
      pending = drained.pending;
      if (drained.stopped) return events;
    }
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await reader?.cancel().catch(() => undefined);
  }
}

test('conversation history resumes a partial reply and tool from its saved event cursor', async t => {
  const { app, runtime, store, cwd } = await fixture(t);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const session = await runtime.createSession(cwd, null);
  const other = await runtime.createSession(cwd, null);
  const task: TaskRecord = {
    id: 'history-task', sessionId: session.id, clientId: 'desktop', kind: 'prompt', text: 'Check status',
    status: 'running', error: null, createdAt: session.createdAt, finishedAt: null,
  };
  store.createTask(task);
  const add = (type: string, data: unknown) => store.appendEvent(session.id, task.id, type, data);
  const message = (text: string) => ({ message: { role: 'assistant', timestamp: 1, content: text } });
  const started = add('task.started', task);
  const reply = add('pi.message_start', message(''));
  add('pi.message_update', message(''));
  add('pi.message_update', message('\t\n　'));
  const firstText = add('pi.message_update', {
    message: { role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'Checking' }] },
  });
  for (let index = 0; index < 1350; index++) add('pi.message_update', message('Checking ' + index));
  const tool = add('pi.tool_execution_start', { toolCallId: 'status', toolName: 'read', args: {} });
  add('pi.tool_execution_update', { toolCallId: 'status', partialResult: 'partial output' });
  const cursor = add('pi.turn_end', {}).id;
  store.appendEvent(other.id, null, 'pi.extension_error', { error: 'Other conversation' });

  const url = `/sessions/${session.id}/conversation`;
  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
  const response = await app.inject({ method: 'GET', url, headers });
  assert.equal(response.statusCode, 200, response.body);
  const history = response.json<ConversationHistory>();
  assert.equal(history.cursor, cursor);
  assert.equal(history.lastListUpdateId, started.id);
  assert.deepEqual(history.entries.map(entry => entry.id), [`task:${task.id}`, `assistant:${reply.id}`, `tool:${tool.id}`]);
  assert.equal(history.entries[1]?.kind === 'assistant' && history.entries[1].text, 'Checking 1349');
  assert.equal(history.entries[1]?.kind === 'assistant' && history.entries[1].activityEndedAt, Date.parse(firstText.createdAt));
  const page = store.listConversationEvents(session.id, 0, history.cursor);
  assert.ok(page.events.some(event => event.id === firstText.id));
  assert.ok(page.events.length < 10);
  assert.equal(history.entries[2]?.kind === 'tool' && history.entries[2].result, 'partial output');

  const complete = { ...task, status: 'completed' as const, finishedAt: session.createdAt };
  const later = [
    add('pi.message_end', message('Status checked')),
    add('pi.tool_execution_end', { toolCallId: 'status', result: 'full output', isError: false }),
    add('task.completed', complete),
  ];
  const replayed = await sseUntil(address, session.id, history.cursor, 'task.completed');
  assert.deepEqual(replayed, later);
  const projector = new ConversationProjector(history);
  for (const event of replayed) projector.apply(event);
  const restored = projector.view();
  assert.deepEqual(restored.entries.map(entry => entry.id), history.entries.map(entry => entry.id));
  assert.equal(restored.entries[1]?.kind === 'assistant' && restored.entries[1].text, 'Status checked');
  assert.equal(restored.entries[1]?.kind === 'assistant' && restored.entries[1].streaming, false);
  assert.equal(restored.entries[2]?.kind === 'tool' && restored.entries[2].result, 'full output');
  assert.deepEqual(restored.tasks, [complete]);
  assert.deepEqual(store.getConversationCheckpoint(session.id), history);
  const updated = (await app.inject({ method: 'GET', url, headers })).json<ConversationHistory>();
  assert.deepEqual(updated.entries, restored.entries);
  assert.deepEqual(updated.tasks, restored.tasks);
  assert.equal(updated.cursor, later.at(-1)!.id);
  assert.deepEqual(store.getConversationCheckpoint(session.id), updated);
  store.saveConversationCheckpoint(session.id, history);
  assert.deepEqual(store.getConversationCheckpoint(session.id), updated);
  const deleted = await app.inject({ method: 'POST', url: `/sessions/${session.id}/delete`, headers });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(store.getConversationCheckpoint(session.id), undefined);
});

test('real HTTP session restores Pi history and usage, replays SSE, and resumes queued work after shutdown', { timeout: 70_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-http-pi-'));
  const cwd = join(dir, 'workspace');
  const agentDir = join(dir, 'pi');
  const dataDir = join(dir, 'data');
  const home = join(dir, 'home');
  await mkdir(cwd);
  await mkdir(agentDir);
  await mkdir(home);
  const model = await startLocalModel();
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await server?.app.close();
    await model.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    retry: { enabled: false }, compaction: { enabled: false },
  }));
  const options = { dataDir, agentDir, token, homedir: home, env: createOfflineTestEnv(home), logger: false };
  server = await createServer(options);
  let address = await server.app.listen({ host: '127.0.0.1', port: 0 });
  const request = async <T>(path: string, payload?: unknown): Promise<T> => {
    const response = await fetch(`${address}${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const data = await response.json();
    assert.ok(response.ok, `${response.status}: ${JSON.stringify(data)}`);
    return data as T;
  };
  const session = await request<SessionRecord>('/sessions', { cwd, model: { provider: 'echora-test', modelId: 'test' } });
  const firstConnection = await sseUntil(address, session.id, 0, 'session.created');
  const cursor = firstConnection.at(-1)!.id;

  model.enqueue(
    { type: 'tool', name: 'write', arguments: { path: 'http-result.txt', content: 'persisted through HTTP\n' } },
    { type: 'text', text: 'Created http-result.txt through the real Pi tool.' },
  );
  const task = await request<TaskRecord>(`/sessions/${session.id}/prompts`, { text: 'Write the result file.', clientId: 'desktop' });
  assert.equal((await waitForTask(server.app, session.id, task.id)).status, 'completed');
  assert.equal(await readFile(join(cwd, 'http-result.txt'), 'utf8'), 'persisted through HTTP\n');
  const replay = await sseUntil(address, session.id, cursor, 'task.completed');
  assert.ok(replay.every((event) => event.id > cursor));
  assert.ok(replay.some((event) => event.type === 'pi.tool_execution_start'));
  assert.ok(replay.some((event) => event.type === 'pi.tool_execution_end'));
  assert.ok(replay.some((event) => event.type === 'pi.message_update'));
  assert.equal(new Set(replay.map((event) => event.id)).size, replay.length);
  const originalUsage = await request<UsageSummary[]>('/usage?clientId=desktop');
  assert.equal(originalUsage[0]!.requests, 2);
  assert.equal(originalUsage[0]!.totalTokens, 80);

  await server.app.close();
  // Simulate a crash after Pi wrote usage but before the server committed it.
  const repairDb = new DatabaseSync(join(dataDir, 'server.sqlite'));
  repairDb.prepare('DELETE FROM usage WHERE task_id = ?').run(task.id);
  repairDb.close();
  server = await createServer(options);
  address = await server.app.listen({ host: '127.0.0.1', port: 0 });
  const restored = await request<{ session: SessionRecord; runtime: unknown }>(`/sessions/${session.id}`);
  assert.ok(JSON.stringify(restored.runtime).includes('Created http-result.txt'));
  assert.deepEqual(await request('/usage?clientId=desktop'), originalUsage, 'restoring Pi entries must not charge them twice');
  model.enqueue({ type: 'text', text: 'Continued from the persisted file-writing conversation.' });
  const continued = await request<TaskRecord>(`/sessions/${session.id}/continue`, { clientId: 'phone' });
  assert.equal((await waitForTask(server.app, session.id, continued.id)).status, 'completed');
  assert.ok(JSON.stringify(model.requests.at(-1)!.messages).includes('http-result.txt'));
  const phoneUsage = await request<UsageSummary[]>('/usage?clientId=phone');
  assert.equal(phoneUsage[0]!.requests, 1);
  assert.equal(phoneUsage[0]!.totalTokens, 40);
  assert.deepEqual(await request('/usage?clientId=desktop'), originalUsage);

  model.enqueue({ type: 'hold', text: 'Active response will be stopped by server shutdown.' },
    { type: 'text', text: 'The durable queued task resumed after server restart.' });
  const active = await request<TaskRecord>(`/sessions/${session.id}/prompts`, { text: 'Start a slow request.', clientId: 'desktop' });
  await model.waitForRequests(4);
  const queued = await request<TaskRecord>(`/sessions/${session.id}/prompts`, { text: 'Run after restart.', clientId: 'desktop' });
  assert.equal(queued.status, 'queued');
  await server.app.close();
  server = await createServer(options);
  address = await server.app.listen({ host: '127.0.0.1', port: 0 });
  assert.equal((await waitForTask(server.app, session.id, queued.id)).status, 'completed');
  const stopped = await request<TaskRecord>(`/tasks/${active.id}`);
  assert.ok(stopped.status === 'aborted' || stopped.status === 'interrupted', stopped.status);
  assert.equal(model.requests.length, 5, 'the stopped request must not run again during recovery');
  const restoredAgain = await request<{ runtime: unknown }>(`/sessions/${session.id}`);
  assert.ok(JSON.stringify(restoredAgain.runtime).includes('durable queued task resumed'));
});

test('shutdown cancels a snapshot blocked in extension initialization before waiting for HTTP requests', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-shutdown-initialize-'));
  const cwd = join(dir, 'workspace');
  const agentDir = join(dir, 'pi');
  const dataDir = join(dir, 'data');
  const home = join(dir, 'home');
  const marker = join(dir, 'initializing-worker.pid');
  await mkdir(cwd);
  await mkdir(home);
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration('http://127.0.0.1:1/v1')));
  await writeFile(join(agentDir, 'extensions', 'blocked-start.ts'), `
import {writeFileSync} from 'node:fs';
export default function (pi) {
  pi.on('session_start', async () => {
    writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    await new Promise(() => {});
  });
}
`);
  const server = await createServer({ dataDir, agentDir, token, homedir: home, env: createOfflineTestEnv(home), logger: false });
  let workerPid: number | undefined;
  const requestAbort = new AbortController();
  let snapshot: Promise<{ status: number; body: string }> | undefined;
  t.after(async () => {
    requestAbort.abort();
    if (workerPid) {
      try { process.kill(workerPid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    await snapshot?.catch(() => undefined);
    await server.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const address = await server.app.listen({ host: '127.0.0.1', port: 0 });
  const created = await server.app.inject({ method: 'POST', url: '/sessions', headers, payload: { cwd } });
  assert.equal(created.statusCode, 201, created.body);
  const session = created.json<SessionRecord>();
  snapshot = fetch(`${address}/sessions/${session.id}`, {
    headers: { ...headers, connection: 'close' }, signal: requestAbort.signal,
  }).then(async response => ({ status: response.status, body: await response.text() }));
  const startedDeadline = Date.now() + 10_000;
  while (!workerPid) {
    try { workerPid = Number(await readFile(marker, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (Date.now() >= startedDeadline) assert.fail('Pi did not reach the blocked session_start extension');
    if (!workerPid) await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  }
  let closeTimeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      server.app.close(),
      new Promise<never>((_resolve, reject) => {
        closeTimeout = setTimeout(() => reject(new Error('Shutdown waited for the blocked HTTP snapshot')), 5_000);
      }),
    ]);
  } finally { clearTimeout(closeTimeout); }
  const response = await snapshot;
  assert.equal(response.status, 500, response.body);
  assert.match(response.body, /closed before initialization|closing|disconnected|exited/i);
  assert.throws(() => process.kill(workerPid!, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH');
  workerPid = undefined;
});
