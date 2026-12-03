import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  EventRecord,
  ImageAssetDetail,
  ImageAssetSummary,
  SessionImagesSnapshot,
  SessionRecord,
  TerminalRecord,
} from '../src/domain.js';
import { SERVER_API_VERSION } from '../src/server-protocol.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { createOfflineTestEnv } from './fixtures/isolated-server.js';
import { modelConfiguration, startLocalModel } from './fixtures/local-model.js';

const token = 'desktop-server-test-token-at-least-32';
const headers = { authorization: `Bearer ${token}` };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'echora-desktop-server-'));
  const cwd = join(root, 'workspace');
  const home = join(root, 'home');
  const options = {
    dataDir: join(root, 'data'),
    agentDir: join(root, 'pi'),
    token,
    homedir: home,
    env: createOfflineTestEnv(home),
  };
  await mkdir(cwd);
  await mkdir(options.agentDir);
  await mkdir(home);
  const server = await createServer(options);
  t.after(async () => { await server.app.close(); await rm(root, { recursive: true, force: true }); });
  return { root, cwd, options, ...server };
}

const nodeCommand = (code: string) => `'${process.execPath.replaceAll("'", "'\\''")}' -e '${code.replaceAll("'", "'\\''")}'`;

async function waitForTerminalPid(store: Store, sessionId: string, message: string) {
  let pid: number | undefined;
  for (let attempt = 0; attempt < 100 && !pid; attempt++) {
    const output = store.listEvents(sessionId, 0).find(event => event.type === 'terminal.output');
    if (output) pid = Number((output.data as { chunk: string }).chunk);
    if (!pid) await delay(10);
  }
  assert.ok(pid, message);
  return pid;
}

test('selecting a model during a response applies it to the next prompt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-model-selection-'));
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);
  const provider = await startLocalModel();
  let finishReply!: () => void;
  const reply = new Promise<void>(resolve => { finishReply = resolve; });
  t.after(async () => { finishReply(); await provider.close(); await rm(root, { recursive: true, force: true }); });
  const configuration = modelConfiguration(provider.baseUrl);
  const models = configuration.providers['echora-test'].models;
  models.push({ ...models[0]!, id: 'other', name: 'Other model' });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(configuration));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'echora-test', defaultModel: 'test' }));
  const home = join(root, 'home');
  await mkdir(home);
  const { app, runtime } = await createServer({
    dataDir: join(root, 'data'),
    agentDir,
    token,
    homedir: home,
    env: createOfflineTestEnv(home),
  });
  try {
    const session = await runtime.createSession(root, null);
    provider.enqueue({ type: 'text', text: 'First', waitBeforeReply: reply }, { type: 'text', text: 'Second' });
    runtime.submit(session.id, 'desktop', 'prompt', 'First');
    await provider.waitForRequests(1);
    const result = await app.inject({ method: 'PATCH', url: `/sessions/${session.id}/model`, headers,
      payload: { provider: 'echora-test', modelId: 'other', thinkingLevel: 'off', explicit: true } });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(runtime.getSession(session.id).modelOverride?.modelId, 'other');
    runtime.submit(session.id, 'desktop', 'prompt', 'Second');
    finishReply();
    await provider.waitForRequests(2);
    assert.deepEqual(provider.requests.map(request => request.model), ['test', 'other']);
  } finally {
    finishReply();
    await app.close();
  }
});

test('chat search validates its query and finds stored conversation text through the authenticated API', async t => {
  const { app, runtime, cwd, store } = await fixture(t);
  const session = await runtime.createSession(cwd, null, { title: 'Conversation', kind: 'orchestrator', parentSessionId: null });
  store.appendEvent(session.id, null, 'pi.message_end', { message: { role: 'assistant', content: [
    { type: 'text', text: 'Use arrow keys to choose a command.' },
  ] } });
  const response = await app.inject({ method: 'GET', url: '/sessions/search?q=arrow%20keys', headers });
  assert.equal(response.statusCode, 200, response.body);
  const matches = response.json<Array<{ session: SessionRecord; snippet: string | null }>>();
  assert.equal(matches[0]?.session.id, session.id);
  assert.match(matches[0]!.snippet!, /arrow keys/);
  assert.equal((await app.inject({ method: 'GET', url: '/sessions/search?q=arrow', headers: {} })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: `/sessions/search?q=${'a'.repeat(1001)}`, headers })).statusCode, 400);
});

test('draft workspace APIs read real files without creating a conversation and reject invalid roots and traversal', async t => {
  const { app, cwd, root, store } = await fixture(t);
  await mkdir(join(cwd, 'src'));
  await writeFile(join(cwd, 'src', 'SidebarProjects.tsx'), 'draft sidebar file');
  await writeFile(join(root, 'outside.txt'), 'outside workspace');
  await symlink(cwd, join(root, 'workspace-alias'));
  await symlink(join(root, 'outside.txt'), join(cwd, 'outside-link.txt'));
  const request = (operation: string, parameters: Record<string, string>) => app.inject({ method: 'GET',
    url: `/workspace/${operation}?${new URLSearchParams(parameters)}`, headers });
  const search = await request('search', { cwd: join(root, 'workspace-alias'), q: 'SBPR' });
  assert.equal(search.statusCode, 200, search.body);
  assert.deepEqual(search.json(), [{ path: 'src/SidebarProjects.tsx', kind: 'file' }]);
  const tree = await request('tree', { cwd, path: 'src' });
  assert.equal(tree.statusCode, 200, tree.body);
  assert.equal(tree.json<{ entries: Array<{ path: string }> }>().entries[0]?.path, 'src/SidebarProjects.tsx');
  const file = await request('file', { cwd, path: 'src/SidebarProjects.tsx' });
  assert.equal(file.statusCode, 200, file.body);
  assert.equal(file.json<{ content: string }>().content, 'draft sidebar file');
  assert.equal((await request('search', { cwd: 'relative', q: 'x' })).statusCode, 400);
  assert.equal((await request('search', { cwd: join(root, 'missing'), q: 'x' })).statusCode, 404);
  assert.equal((await request('search', { cwd: join(root, 'outside.txt'), q: 'x' })).statusCode, 400);
  assert.equal((await request('file', { cwd, path: '../outside.txt' })).statusCode, 403);
  assert.equal((await request('file', { cwd, path: 'outside-link.txt' })).statusCode, 403);
  assert.equal((await request('tree', { cwd, path: join(root, 'outside.txt') })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: `/workspace/search?${new URLSearchParams({ cwd, q: 'x' })}` })).statusCode, 401);
  assert.deepEqual(store.listSessions(), []);
});

test('conversation deletion stops pending work and terminals before deleting the full conversation family', async t => {
  const { app, runtime, cwd, store } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const child = await runtime.createSession(cwd, null, { title: 'Child', kind: 'side_chat', parentSessionId: session.id });
  const taskId = 'delete-pending-task';
  store.createTask({ id: taskId, sessionId: child.id, clientId: 'desktop', kind: 'prompt', text: 'pending',
    status: 'queued', error: null, createdAt: new Date().toISOString(), finishedAt: null });
  const terminal = await app.inject({ method: 'POST', url: `/sessions/${child.id}/terminal`, headers,
    payload: { command: nodeCommand('setInterval(() => {}, 1000);') } });
  assert.equal(terminal.statusCode, 202, terminal.body);
  assert.equal(store.listTerminals(child.id)[0]?.status, 'running');
  const remove = () => app.inject({ method: 'POST', url: `/sessions/${session.id}/delete`, headers });
  const response = await remove();
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(new Set(response.json<{ deletedIds: string[] }>().deletedIds), new Set([child.id, session.id]));
  assert.deepEqual(store.listSessions(), []);
  assert.deepEqual(store.listTaskSummaries(), []);
  assert.deepEqual(store.listTerminals(child.id), []);
  assert.deepEqual(store.listEvents(child.id, 0), []);
  assert.equal((await remove()).statusCode, 404);
});

async function finished(store: Store, id: string): Promise<TerminalRecord> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const record = store.getTerminal(id)!;
    if (record.status !== 'running') return record;
    await delay(10);
  }
  assert.fail(`Terminal ${id} did not finish`);
}

test('side chat has separate history, validates its parent, and hands a discussion to the orchestrator', async t => {
  const { app, runtime, cwd, root, store } = await fixture(t);
  const parent = await runtime.createSession(cwd, null);
  const create = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/sessions', headers, payload });
  assert.equal((await create({ cwd, kind: 'side_chat' })).statusCode, 400);
  await mkdir(join(root, 'other'));
  assert.equal((await create({ cwd: join(root, 'other'), kind: 'side_chat', parentSessionId: parent.id })).statusCode, 400);
  const response = await create({ cwd, kind: 'side_chat', title: '讨论实现', parentSessionId: parent.id });
  assert.equal(response.statusCode, 201, response.body);
  const side = response.json<SessionRecord>();
  assert.equal(side.kind, 'side_chat');
  assert.equal(side.parentSessionId, parent.id);
  assert.notEqual(side.id, parent.id);
  assert.deepEqual(store.listTasks(side.id), []);
  assert.equal((await create({ cwd, kind: 'side_chat', parentSessionId: side.id })).statusCode, 400);
  const task = runtime.handoff(side.id, 'desktop-instance', '使用事件游标恢复输出。');
  assert.equal(task.sessionId, parent.id);
  assert.equal(task.clientId, 'desktop-instance');
  assert.match(task.text, /讨论实现/);
  assert.match(task.text, /使用事件游标恢复输出/);
  assert.equal(store.listEvents(side.id, 0).at(-1)?.type, 'side_chat.handoff');
  await runtime.abort(task.id);
  assert.equal((await app.inject({ method: 'POST', url: `/sessions/${parent.id}/handoff`, headers,
    payload: { clientId: 'desktop', text: 'invalid parent' } })).statusCode, 400);
  const tasks = await app.inject({ method: 'GET', url: '/tasks', headers });
  const summary = tasks.json<Array<{ id: string; title: string; text?: string }>>()[0];
  assert.equal(summary?.id, task.id);
  assert.match(summary?.title ?? '', /使用事件游标恢复输出/);
  assert.equal(summary?.text, undefined);
});

test('worker details reject user messages and terminal commands at the server boundary', async t => {
  const { app, runtime, cwd } = await fixture(t);
  const parent = await runtime.createSession(cwd, null);
  const worker = await runtime.createSession(cwd, null, { title: '只读 worker', kind: 'worker', parentSessionId: parent.id });
  assert.throws(() => runtime.submit(worker.id, 'desktop', 'prompt', 'blocked'), /read-only/);
  for (const operation of ['prompts', 'continue', 'compact']) {
    const response = await app.inject({ method: 'POST', url: `/sessions/${worker.id}/${operation}`, headers,
      payload: operation === 'prompts' ? { clientId: 'desktop', text: 'blocked' } : { clientId: 'desktop' } });
    assert.equal(response.statusCode, 403, response.body);
  }
  assert.equal((await app.inject({ method: 'POST', url: `/sessions/${worker.id}/terminal`, headers,
    payload: { command: 'echo blocked' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/sessions/${worker.id}/events`, headers })).statusCode, 200);
});

test('renames sessions and exposes workspace reads through the authenticated API', async t => {
  const { app, cwd, runtime, store } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const rename = await app.inject({ method: 'PATCH', url: `/sessions/${session.id}`, headers, payload: { title: '  桌面布局  ' } });
  assert.equal(rename.statusCode, 200);
  assert.equal(store.getSession(session.id)?.title, '桌面布局');
  assert.equal(store.listEvents(session.id, 0).at(-1)?.type, 'session.updated');
  assert.equal((await app.inject({ method: 'PATCH', url: `/sessions/${session.id}`, headers, payload: { title: '  ' } })).statusCode, 400);
  await writeFile(join(cwd, 'README.md'), '桌面工作台');
  const tree = await app.inject({ method: 'GET', url: `/sessions/${session.id}/workspace/tree`, headers });
  assert.equal(tree.json<{ entries: unknown[] }>().entries.length, 1);
  const summary = await app.inject({ method: 'GET', url: `/sessions/${session.id}/workspace/summary`, headers });
  assert.deepEqual(summary.json(), { files: 1, directories: 0, truncated: false });
  const file = await app.inject({ method: 'GET', url: `/sessions/${session.id}/workspace/file?path=README.md`, headers });
  assert.equal(file.json<{ content: string }>().content, '桌面工作台');
  assert.equal((await app.inject({ method: 'GET', url: `/sessions/${session.id}/workspace/file?path=../secret`, headers })).statusCode, 403);
  await writeFile(join(cwd, 'large.txt'), 'a'.repeat(2 * 1024 * 1024));
  const largeSave = await app.inject({ method: 'PATCH', url: `/sessions/${session.id}/workspace/file`, headers,
    payload: { path: 'large.txt', content: 'b'.repeat(2 * 1024 * 1024), expectedContent: 'a'.repeat(2 * 1024 * 1024) } });
  assert.equal(largeSave.statusCode, 200, largeSave.body.slice(0, 200));
});

test('terminal records output, cwd and nonzero exits without calling Pi', async t => {
  const { app, runtime, cwd, store } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const response = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal`, headers,
    payload: { command: nodeCommand('process.stdout.write(process.cwd()); process.stderr.write("错误"); process.exitCode=7;') } });
  assert.equal(response.statusCode, 202, response.body);
  const record = await finished(store, response.json<TerminalRecord>().id);
  assert.equal(record.status, 'failed');
  assert.equal(record.exitCode, 7);
  assert.match(record.error!, /code 7/);
  const events = store.listEvents(session.id, 0);
  const outputs = events.filter(event => event.type === 'terminal.output').map(event => event.data as { stream: string; chunk: string });
  assert.equal(outputs.filter(output => output.stream === 'stdout').map(output => output.chunk).join(''), session.cwd);
  assert.equal(outputs.filter(output => output.stream === 'stderr').map(output => output.chunk).join(''), '错误');
  assert.equal(events.filter(event => event.type === 'terminal.exited').length, 1);
  assert.ok(!events.some(event => event.type.startsWith('pi.')));
  const listed = await app.inject({ method: 'GET', url: `/sessions/${session.id}/terminal`, headers });
  assert.deepEqual(listed.json(), [record]);
});

test('terminal stop kills the running command, rejects cross-session control and permits the next command', async t => {
  const { app, runtime, cwd, store } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const other = await runtime.createSession(cwd, null);
  const response = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal`, headers,
    payload: { command: nodeCommand('process.stdout.write(String(process.pid)); setInterval(()=>{},1000);') } });
  const record = response.json<TerminalRecord>();
  const conflicting = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal`, headers, payload: { command: 'echo conflict' } });
  assert.equal(conflicting.statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: `/sessions/${other.id}/terminal/${record.id}/stop`, headers })).statusCode, 404);
  const pid = await waitForTerminalPid(store, session.id, 'command never started');
  const stopped = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal/${record.id}/stop`, headers });
  assert.equal(stopped.json<TerminalRecord>().status, 'aborted');
  assert.throws(() => process.kill(pid!, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH');
  const repeated = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal/${record.id}/stop`, headers });
  assert.equal(repeated.json<TerminalRecord>().status, 'aborted');
  const next = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal`, headers, payload: { command: nodeCommand('process.stdout.write("next");') } });
  assert.equal((await finished(store, next.json<TerminalRecord>().id)).status, 'completed');
});

test('terminal output is bounded and an unfinished terminal is recovered after server restart', async t => {
  const { app, runtime, cwd, store, options } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const started = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal`, headers,
    payload: { command: nodeCommand('process.stdout.write("x".repeat(2*1024*1024+1));') } });
  const finishedRecord = await finished(store, started.json<TerminalRecord>().id);
  assert.equal(finishedRecord.status, 'failed');
  assert.match(finishedRecord.error!, /2 MiB/);
  const events: EventRecord[] = store.listEvents(session.id, 0, 1000);
  const bytes = events.filter(event => event.type === 'terminal.output')
    .reduce((total, event) => total + Buffer.byteLength((event.data as { chunk: string }).chunk), 0);
  assert.equal(bytes, 2 * 1024 * 1024);
  store.createTerminal({ id: 'lost-command', sessionId: session.id, command: 'was running', status: 'running',
    exitCode: null, error: null, startedAt: new Date().toISOString(), finishedAt: null });
  await app.close();
  const restarted = await createServer(options);
  try {
    assert.equal(restarted.store.getTerminal('lost-command')?.status, 'aborted');
    assert.match(restarted.store.getTerminal('lost-command')!.error!, /Server restarted/);
    assert.ok(restarted.store.listEvents(session.id, 0, 1000).some(event => event.type === 'terminal.exited'
      && (event.data as { terminalId: string }).terminalId === 'lost-command'));
  } finally { await restarted.app.close(); }
});

test('terminal stop also kills a descendant that ignores SIGTERM and closes its output', { skip: process.platform === 'win32' }, async t => {
  const { app, runtime, cwd, store } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const descendantCode = 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);';
  const command = nodeCommand(`const {spawn}=require("node:child_process"); const child=spawn(process.execPath,["-e",${JSON.stringify(descendantCode)}],{stdio:"ignore"});setTimeout(()=>{process.stdout.write(String(child.pid));setInterval(()=>{},1000)},150);`);
  const response = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal`, headers, payload: { command } });
  const terminal = response.json<TerminalRecord>();
  const pid = await waitForTerminalPid(store, session.id, 'descendant did not start');
  t.after(() => {
    try { process.kill(pid!, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  });
  const stop = await app.inject({ method: 'POST', url: `/sessions/${session.id}/terminal/${terminal.id}/stop`, headers });
  assert.equal(stop.json<TerminalRecord>().status, 'aborted');
  await delay(25);
  assert.throws(() => process.kill(pid!, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH');
});

test('migrates v1 session metadata without replacing the original history index', async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-v1-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'server.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, session_file TEXT, model TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
    INSERT INTO sessions VALUES ('old-session','/workspace',NULL,NULL,'2026-11-18','2026-11-18');
    PRAGMA user_version = 1;`);
  db.close();
  const store = new Store(path);
  try {
    assert.deepEqual(store.getSession('old-session'), {
      id: 'old-session', cwd: '/workspace', title: '新会话', kind: 'orchestrator',
      parentSessionId: null, sessionFile: null, model: null, modelOverride: null,
      thinkingLevel: null, projectId: null, worktreeId: null,
      harness: 'pi', externalSessionId: null, harnessConfig: null,
      createdAt: '2026-11-18', updatedAt: '2026-11-18',
    });
    assert.deepEqual(store.listTerminals('old-session'), []);
  } finally { store.close(); }
});

test('persists non-destructive image assets, enforces device/worker boundaries, binds prompts, and cleans up files on session delete', async t => {
  const { app, cwd, options, runtime, store } = await fixture(t);
  const session = await runtime.createSession(cwd, null);
  const worker = await runtime.createSession(cwd, null, { title: 'worker', kind: 'worker', parentSessionId: session.id });
  const originalPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const compositePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const originalDataUrl = `data:image/png;base64,${originalPng}`;
  const compositeDataUrl = `data:image/png;base64,${compositePng}`;

  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(health.statusCode, 200);
  const healthJson = health.json<{ apiVersion: number; device: { id: string } }>();
  assert.equal(healthJson.apiVersion, SERVER_API_VERSION);
  const deviceId = healthJson.device.id;

  const createdRes = await app.inject({
    method: 'POST',
    url: '/images',
    headers,
    payload: {
      lookupKey: `mention:${deviceId}:${cwd}:pixel.png`,
      sessionId: session.id,
      name: 'pixel.png',
      originalDataUrl,
      compositeDataUrl,
      annotations: [{
        id: 'rect-1',
        kind: 'shape',
        shape: 'rectangle',
        color: '#dc2626',
        width: 4,
        start: { x: 1, y: 1 },
        end: { x: 10, y: 10 },
      }],
      comments: [{ id: 'pin-1', x: 5, y: 5, text: '检查这里' }],
      metadata: { origin: 'mention', cwd, path: 'pixel.png' },
    },
  });
  assert.equal(createdRes.statusCode, 200, createdRes.body);
  const created = createdRes.json<ImageAssetSummary>();
  assert.equal(created.annotations.length, 1);
  assert.equal(created.comments[0]?.text, '检查这里');

  assert.equal((await app.inject({
    method: 'POST',
    url: '/images',
    headers,
    payload: {
      sessionId: worker.id,
      name: 'pixel.png',
      originalDataUrl,
      annotations: [],
      comments: [],
    },
  })).statusCode, 403);

  assert.equal((await app.inject({
    method: 'GET',
    url: `/images/${created.id}?deviceId=wrong-device`,
    headers,
  })).statusCode, 403);

  const clearedRes = await app.inject({
    method: 'PATCH',
    url: `/images/${created.id}`,
    headers,
    payload: {
      annotations: [],
      comments: [{ id: 'pin-1', x: 5, y: 5, text: '检查这里' }],
    },
  });
  assert.equal(clearedRes.statusCode, 200, clearedRes.body);

  const fetched = (await app.inject({ method: 'GET', url: `/images/${created.id}`, headers })).json<ImageAssetDetail>();
  assert.equal(fetched.originalDataUrl, originalDataUrl);
  assert.equal(fetched.compositeDataUrl, originalDataUrl);
  assert.deepEqual(fetched.annotations, []);
  assert.equal(fetched.comments.length, 1);

  const promptRes = await app.inject({
    method: 'POST',
    url: `/sessions/${session.id}/prompts`,
    headers,
    payload: {
      clientId: 'desktop',
      text: '看看标注',
      images: [{ type: 'image', mimeType: 'image/png', data: compositePng, assetId: created.id }],
    },
  });
  assert.equal(promptRes.statusCode, 202, promptRes.body);
  const promptTask = promptRes.json<{ id: string }>();

  const sessionImages = (await app.inject({ method: 'GET', url: `/sessions/${session.id}/images`, headers })).json<SessionImagesSnapshot>();
  assert.equal(sessionImages.assets.length, 1);
  assert.deepEqual(sessionImages.taskImages, [{ taskId: promptTask.id, ordinal: 0, assetId: created.id }]);

  await runtime.abort(promptTask.id);
  const assetDir = join(options.dataDir, 'image-assets', created.id);
  await access(assetDir);

  const deleteRes = await app.inject({ method: 'POST', url: `/sessions/${session.id}/delete`, headers });
  assert.equal(deleteRes.statusCode, 200);
  await assert.rejects(access(assetDir));
  assert.equal(store.getImageAssetRow(created.id), undefined);
});

test('multi-provider account API and usage/report HTTP endpoints manage credentials and multi-agent attribution', async t => {
  const { app, runtime, store, cwd } = await fixture(t);

  // Save API key profile via HTTP API
  const savedRes = await app.inject({
    method: 'POST',
    url: '/account/api-key',
    headers,
    payload: {
      providerId: 'deepseek',
      name: 'DeepSeek 主力',
      apiKey: 'sk-deepseek-secret-abcdef123456',
      activate: true,
      setAsDefault: true,
    },
  });
  assert.equal(savedRes.statusCode, 200, savedRes.body);
  const snap = savedRes.json<{
    defaultProvider: string | null;
    profiles: Array<{ id: string; providerId: string; name: string; status: string; activeForProvider: boolean }>;
  }>();
  assert.equal(snap.defaultProvider, 'deepseek');
  assert.ok(!savedRes.body.includes('sk-deepseek-secret-abcdef123456'));
  const profile = snap.profiles.find(p => p.providerId === 'deepseek' && p.name === 'DeepSeek 主力');
  assert.ok(profile);
  assert.equal(profile.activeForProvider, true);

  // Logout & remove via HTTP
  const logoutRes = await app.inject({
    method: 'POST',
    url: '/account/logout',
    headers,
    payload: { providerId: 'deepseek', profileId: profile.id },
  });
  assert.equal(logoutRes.statusCode, 200, logoutRes.body);
  const removedRes = await app.inject({
    method: 'POST',
    url: '/account/profiles/remove',
    headers,
    payload: { profileId: profile.id },
  });
  assert.equal(removedRes.statusCode, 200, removedRes.body);

  // Multi-agent & cross-client usage report via HTTP
  const orch = await runtime.createSession(cwd, null, { title: '主会话', kind: 'orchestrator', parentSessionId: null });
  const side = await runtime.createSession(cwd, null, { title: '讨论', kind: 'side_chat', parentSessionId: orch.id });
  const worker = await runtime.createSession(cwd, null, { title: '并行Worker', kind: 'worker', parentSessionId: orch.id });
  store.createTask({ id: 'tk-1', sessionId: orch.id, clientId: 'desktop-a', kind: 'prompt', text: 'hi', status: 'completed', error: null, createdAt: '2026-11-20T10:00:00.000Z', finishedAt: '2026-11-20T10:01:00.000Z' });
  store.createTask({ id: 'tk-2', sessionId: side.id, clientId: 'mobile-b', kind: 'prompt', text: 'side', status: 'completed', error: null, createdAt: '2026-11-20T10:02:00.000Z', finishedAt: '2026-11-20T10:03:00.000Z' });
  store.createTask({ id: 'tk-3', sessionId: worker.id, clientId: 'desktop-a', kind: 'prompt', text: 'work', status: 'completed', error: null, createdAt: '2026-11-20T10:04:00.000Z', finishedAt: '2026-11-20T10:05:00.000Z' });
  store.insertUsage({ requestId: 'r1', sessionId: orch.id, taskId: 'tk-1', clientId: 'desktop-a', provider: 'anthropic', model: 'claude', input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: 0.01, createdAt: '2026-11-20T10:00:30.000Z' });
  store.insertUsage({ requestId: 'r2', sessionId: side.id, taskId: 'tk-2', clientId: 'mobile-b', provider: 'anthropic', model: 'claude', input: 20, output: 10, cacheRead: 4, cacheWrite: 2, totalTokens: 36, cost: 0.02, createdAt: '2026-11-20T10:02:30.000Z' });
  store.insertUsage({ requestId: 'r3', sessionId: worker.id, taskId: 'tk-3', clientId: 'desktop-a', provider: 'openai-codex', model: 'codex', input: 30, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 45, cost: 0.03, createdAt: '2026-11-20T10:04:30.000Z' });

  const reportRes = await app.inject({ method: 'GET', url: '/usage/report', headers });
  assert.equal(reportRes.statusCode, 200, reportRes.body);
  const report = reportRes.json<{
    totals: { requests: number; totalTokens: number };
    byRole: Array<{ agentRole: string; totalTokens: number }>;
    bySession: Array<{ rootSessionId: string; crossClient: boolean; multiAgent: boolean }>;
  }>();
  assert.equal(report.totals.requests, 3);
  assert.equal(report.totals.totalTokens, 99);
  assert.equal(report.byRole.length, 3);
  assert.equal(report.bySession[0]?.rootSessionId, orch.id);
  assert.equal(report.bySession[0]?.crossClient, true);
  assert.equal(report.bySession[0]?.multiAgent, true);

  const filteredRes = await app.inject({ method: 'GET', url: '/usage/report?clientId=desktop-a&agentRole=worker', headers });
  assert.equal(filteredRes.statusCode, 200, filteredRes.body);
  assert.equal(filteredRes.json<{ totals: { totalTokens: number } }>().totals.totalTokens, 45);

  const codexSession = await runtime.createSession(cwd, null, {
    title: 'Codex Session',
    kind: 'orchestrator',
    parentSessionId: null,
    harness: 'codex',
  });
  store.createTask({
    id: 'tk-codex',
    sessionId: codexSession.id,
    clientId: 'desktop-a',
    kind: 'prompt',
    text: 'codex',
    status: 'completed',
    error: null,
    createdAt: '2026-11-20T10:06:00.000Z',
    finishedAt: '2026-11-20T10:07:00.000Z',
  });
  store.insertUsage({
    requestId: 'r-codex',
    sessionId: codexSession.id,
    taskId: 'tk-codex',
    clientId: 'desktop-a',
    provider: 'openai',
    model: 'gpt-5-codex',
    input: 40,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 60,
    cost: 0.04,
    createdAt: '2026-11-20T10:06:30.000Z',
  });
  const harnessReportRes = await app.inject({ method: 'GET', url: '/usage/report?harness=codex', headers });
  assert.equal(harnessReportRes.statusCode, 200, harnessReportRes.body);
  const harnessReport = harnessReportRes.json<{ totals: { totalTokens: number }; byHarness?: Array<{ harness: string; totalTokens: number }> }>();
  assert.equal(harnessReport.totals.totalTokens, 60);
  assert.deepEqual(harnessReport.byHarness?.map(h => [h.harness, h.totalTokens]), [['codex', 60]]);
});
