import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { EventRecord, SessionRecord, TaskRecord, UsageSummary } from '../src/domain.js';
import { createServer } from '../src/server.js';
import { createOfflineTestEnv } from './fixtures/isolated-server.js';
import { modelConfiguration, startLocalModel } from './fixtures/local-model.js';
import { consumeSseFrames } from './fixtures/sse.js';

const token = 'echora-contract-test-token-32-characters';
const headers = { authorization: `Bearer ${token}` };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'echora-contract-'));
  const cwd = join(dir, 'workspace');
  const agentDir = join(dir, 'agent');
  const home = join(dir, 'home');
  await mkdir(cwd);
  await mkdir(agentDir);
  await mkdir(home);
  const server = await createServer({
    dataDir: join(dir, 'data'),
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
  return { ...server, dir, cwd, agentDir };
}

async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, count: number) {
  const decoder = new TextDecoder();
  const events: EventRecord[] = [];
  let pending = '';
  while (events.length < count) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, 'SSE closed before delivering the expected events');
    pending += decoder.decode(chunk.value, { stream: true });
    pending = consumeSseFrames(pending, (event) => { events.push(event); return false; }).pending;
  }
  return events;
}

test('HTTP enforces the documented field lengths and body size', async t => {
  const { app, runtime, store, cwd } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  for (const payload of [{ cwd: 'x'.repeat(32_769) },
    { cwd: `${cwd}\0suffix` },
    { cwd, model: { provider: 'x'.repeat(201), modelId: 'test' } },
    { cwd, model: { provider: 'test', modelId: 'x'.repeat(201) } }]) {
    const response = await app.inject({ method: 'POST', url: '/sessions', headers, payload });
    assert.equal(response.statusCode, 400, response.body);
  }
  for (const [route, payload] of [
    ['prompts', { clientId: 'x'.repeat(201), text: 'valid' }],
    ['prompts', { clientId: 'test', text: 'x'.repeat(1_000_001) }],
    ['continue', { clientId: 'test', text: 'x'.repeat(1_000_001) }],
    ['compact', { clientId: 'test', instructions: 'x'.repeat(100_001) }],
  ] as const) {
    const response = await app.inject({ method: 'POST', url: `/sessions/${session.id}/${route}`, headers, payload });
    assert.equal(response.statusCode, 400, response.body);
  }
  const oversized = await app.inject({ method: 'POST', url: `/sessions/${session.id}/prompts`, headers,
    payload: { clientId: 'test', text: 'x'.repeat(4 * 1024 * 1024) } });
  assert.equal(oversized.statusCode, 413, oversized.body);
  assert.deepEqual(Object.keys(oversized.json()), ['error']);
  const invalidTerminal = await app.inject({
    method: 'POST',
    url: `/sessions/${session.id}/terminal`,
    headers,
    payload: { command: 'echo\u0000invalid' },
  });
  assert.equal(invalidTerminal.statusCode, 400, invalidTerminal.body);
  assert.deepEqual(store.listTerminals(session.id), []);
});

test('SSE paginates replay, gives after priority over the header, and delivers live events', { timeout: 15_000 }, async t => {
  const { app, runtime, store, cwd } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const other = await runtime.createSession(cwd, null);
  const saved: EventRecord[] = [];
  for (let index = 0; index < 215; index++) {
    saved.push(store.appendEvent(session.id, null, 'test.page', { index }));
    if (index % 30 === 0) store.appendEvent(other.id, null, 'test.other', { index });
  }
  const after = saved[4]!.id;
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  t.after(() => { clearTimeout(timeout); controller.abort(); });
  const response = await fetch(`${address}/sessions/${session.id}/events/stream?after=${after}`, {
    headers: { ...headers, 'Last-Event-ID': 'ignored-invalid-header' }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  try {
    assert.deepEqual(await readEvents(reader, 210), saved.slice(5));
    const live = store.appendEvent(session.id, null, 'test.live', { text: 'stream is already open' });
    runtime.events.emit(session.id, live);
    assert.deepEqual(await readEvents(reader, 1), [live]);
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
});

test('SSE pauses at backpressure and resumes on drain without losing replay or live events', { timeout: 15_000 }, async t => {
  const { app, runtime, store, cwd } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const saved = Array.from({ length: 105 }, (_, index) => store.appendEvent(session.id, null, 'test.pressure', { index }));
  let output: ServerResponse | undefined;
  let eventWrites = 0;
  let releaseBlocked!: () => void;
  const blocked = new Promise<void>(resolve => { releaseBlocked = resolve; });
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.includes('/events/stream')) return;
    output = reply.raw;
    const write = output.write.bind(output);
    output.write = ((...args: Parameters<ServerResponse['write']>) => {
      const writable = write(...args);
      if (String(args[0]).startsWith('id: ')) {
        eventWrites++;
        if (eventWrites === 1) {
          // Hold a single drain boundary so the test does not depend on OS socket buffers.
          Object.defineProperty(output, 'writableNeedDrain', { configurable: true, value: true });
          releaseBlocked();
          return false;
        }
      }
      return writable;
    }) as ServerResponse['write'];
  });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  t.after(() => { clearTimeout(timeout); controller.abort(); });
  const response = await fetch(`${address}/sessions/${session.id}/events/stream?after=${saved[0]!.id - 1}`, {
    headers, signal: controller.signal,
  });
  const reader = response.body!.getReader();
  try {
    await blocked;
    const live = store.appendEvent(session.id, null, 'test.live', { text: 'arrived while output was blocked' });
    runtime.events.emit(session.id, live);
    assert.equal(eventWrites, 1, 'the live event must wait while the connection needs drain');
    Reflect.deleteProperty(output!, 'writableNeedDrain');
    output!.emit('drain');
    assert.deepEqual(await readEvents(reader, saved.length + 1), [...saved, live]);
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
});

async function waitForTask(app: Awaited<ReturnType<typeof createServer>>['app'], taskId: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const response = await app.inject({ method: 'GET', url: `/tasks/${taskId}`, headers });
    assert.equal(response.statusCode, 200, response.body);
    const task = response.json<TaskRecord>();
    if (task.status !== 'queued' && task.status !== 'running') return task;
    await delay(20);
  }
  assert.fail(`Task ${taskId} did not settle`);
}

test('HTTP records complete Pi usage, inclusive date boundaries, task data and compact requests', { timeout: 40_000 }, async t => {
  const { app, store, cwd, agentDir } = await fixture(t);
  const model = await startLocalModel();
  t.after(() => model.close());
  const configuration = modelConfiguration(model.baseUrl);
  configuration.providers['echora-test'].models[0]!.cost.cacheWrite = 3;
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(configuration));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    compaction: { enabled: false, keepRecentTokens: 10, reserveTokens: 512 }, retry: { enabled: false },
  }));
  const created = await app.inject({ method: 'POST', url: '/sessions', headers,
    payload: { cwd, model: { provider: 'echora-test', modelId: 'test' } } });
  assert.equal(created.statusCode, 201, created.body);
  const session = created.json<SessionRecord>();
  model.enqueue({ type: 'text', text: 'A completed answer with verified usage.',
    usage: { promptTokens: 30, completionTokens: 10, cacheRead: 5, cacheWrite: 7 } });
  const accepted = await app.inject({ method: 'POST', url: `/sessions/${session.id}/prompts`, headers,
    payload: { clientId: 'usage-contract', text: 'Explain the working directory.' } });
  assert.equal(accepted.statusCode, 202, accepted.body);
  const task = await waitForTask(app, accepted.json<TaskRecord>().id);
  assert.equal(task.status, 'completed', task.error ?? '');
  const events = store.listEvents(session.id, 0, 1000);
  assert.deepEqual(events.find(event => event.type === 'task.completed')?.data, task);
  const recorded = events.filter(event => event.type === 'usage.recorded');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.taskId, task.id);
  const usageEvent = recorded[0]!.data as { timestamp: string; provider: string; model: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } } };
  assert.equal(usageEvent.provider, 'echora-test');
  assert.equal(usageEvent.model, 'test');
  const summaryResponse = await app.inject({ method: 'GET', url: '/usage?clientId=usage-contract', headers });
  assert.equal(summaryResponse.statusCode, 200, summaryResponse.body);
  const summary = summaryResponse.json<UsageSummary[]>();
  assert.equal(summary.length, 1);
  const { cost, ...counts } = summary[0]!;
  assert.deepEqual(counts, { provider: 'echora-test', model: 'test', requests: 1, input: 18, output: 10, cacheRead: 5, cacheWrite: 7, totalTokens: 40 });
  assert.ok(Math.abs(cost - 0.0000595) < 1e-12, String(cost));
  assert.equal(cost, usageEvent.usage.cost.total);
  for (const [key, expected] of Object.entries({ input: 18, output: 10, cacheRead: 5, cacheWrite: 7, totalTokens: 40 })) {
    assert.equal(usageEvent.usage[key as keyof Omit<typeof usageEvent.usage, 'cost'>], expected);
  }
  for (const [key, expected] of Object.entries({ input: 0.000018, output: 0.00002, cacheRead: 0.0000005, cacheWrite: 0.000021 })) {
    assert.ok(Math.abs(usageEvent.usage.cost[key as keyof typeof usageEvent.usage.cost] - expected) < 1e-12);
  }
  const timestamp = usageEvent.timestamp;
  const exact = new URLSearchParams({ clientId: 'usage-contract', from: timestamp, to: timestamp });
  assert.deepEqual((await app.inject({ method: 'GET', url: `/usage?${exact}`, headers })).json(), summary);
  const before = new Date(Date.parse(timestamp) - 1).toISOString();
  const after = new Date(Date.parse(timestamp) + 1).toISOString();
  const excluded: Record<string, string>[] = [{ clientId: 'usage-contract', to: before }, { clientId: 'usage-contract', from: after }];
  for (const query of excluded) {
    assert.deepEqual((await app.inject({ method: 'GET', url: `/usage?${new URLSearchParams(query)}`, headers })).json(), []);
  }
  const backwards = await app.inject({ method: 'GET', url: `/usage?${new URLSearchParams({ clientId: 'usage-contract', from: after, to: before })}`, headers });
  assert.equal(backwards.statusCode, 400, backwards.body);
  assert.match(backwards.json<{ error: string }>().error, /from.*before.*to/);
  const snapshot = await app.inject({ method: 'GET', url: `/sessions/${session.id}`, headers });
  assert.equal(snapshot.statusCode, 200, snapshot.body);
  assert.ok(Array.isArray(snapshot.json<{ runtime: { promptTemplates: unknown[] } }>().runtime.promptTemplates));
  model.enqueue({ type: 'text', text: 'Summary of the working directory and completed answer.' },
    { type: 'text', text: 'Turn summary of the completed answer.' });
  const compact = await app.inject({ method: 'POST', url: `/sessions/${session.id}/compact`, headers,
    payload: { clientId: 'compact-contract', instructions: 'Keep the project details.' } });
  assert.equal(compact.statusCode, 202, compact.body);
  const compactTask = compact.json<TaskRecord>();
  assert.equal(compactTask.kind, 'compact');
  assert.equal(compactTask.text, 'Keep the project details.');
  const finished = await waitForTask(app, compactTask.id);
  assert.equal(finished.status, 'completed', finished.error ?? '');
  const persisted = await readFile(store.getSession(session.id)!.sessionFile!, 'utf8');
  assert.match(persisted, /"type":"compaction"/);
  assert.ok(store.listEvents(session.id, 0, 1000).some(event => event.taskId === compactTask.id && event.type === 'pi.compaction_end'));
});

test('real Pi automatic retry events precede the recovered task completion', { timeout: 40_000 }, async t => {
  const { app, store, cwd, agentDir } = await fixture(t);
  const model = await startLocalModel();
  t.after(() => model.close());
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 },
  }));
  const created = await app.inject({ method: 'POST', url: '/sessions', headers,
    payload: { cwd, model: { provider: 'echora-test', modelId: 'test' } } });
  assert.equal(created.statusCode, 201, created.body);
  const session = created.json<SessionRecord>();
  model.enqueue({ type: 'error', message: '429 rate limit exceeded' }, { type: 'text', text: 'The retry recovered successfully.' });
  const accepted = await app.inject({ method: 'POST', url: `/sessions/${session.id}/prompts`, headers,
    payload: { clientId: 'retry-contract', text: 'Retry the transient rate limit.' } });
  assert.equal(accepted.statusCode, 202, accepted.body);
  const task = await waitForTask(app, accepted.json<TaskRecord>().id);
  assert.equal(task.status, 'completed', task.error ?? '');
  assert.equal(model.requests.length, 2);
  const events = store.listEvents(session.id, 0, 1000);
  const start = events.find(event => event.type === 'pi.auto_retry_start');
  const end = events.find(event => event.type === 'pi.auto_retry_end');
  const completed = events.find(event => event.type === 'task.completed');
  assert.ok(start && end && completed);
  assert.equal((end.data as { success: boolean }).success, true);
  assert.ok(start.id < end.id && end.id < completed.id);
});
