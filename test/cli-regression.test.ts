import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCliRenderState, renderEvent } from '../src/cli.js';
import type { EventRecord, SessionRecord, TaskRecord } from '../src/domain.js';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

async function runCli(cwd: string, args: string[], timeoutMs = 10_000) {
  const child = fork(cliPath, args, { cwd, execArgv: ['--disable-warning=ExperimentalWarning', '--import', loader], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', chunk => { stdout += String(chunk); });
  child.stderr!.on('data', chunk => { stderr += String(chunk); });
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  clearTimeout(timeout);
  return { code, stdout, stderr, timedOut };
}

async function fakeDaemon(directory: string, withPending = false) {
  const dataDir = join(directory, 'data');
  await mkdir(dataDir);
  const session: SessionRecord = {
    title: '新会话', kind: 'orchestrator', parentSessionId: null,
    id: randomUUID(), cwd: directory, model: null, modelOverride: null, thinkingLevel: 'off', sessionFile: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const task = (status: TaskRecord['status']): TaskRecord => ({
    id: randomUUID(), sessionId: session.id, clientId: 'fixture', kind: 'prompt', text: 'pending', status,
    error: null, createdAt: session.createdAt, finishedAt: null,
  });
  const first = task('running');
  const second = task('queued');
  const tasks = withPending ? [first, second] : [];
  const submissions: Array<{ path: string; body: unknown }> = [];
  const terminalEvent = (id: number, value: TaskRecord): EventRecord => ({
    id, taskId: value.id, sessionId: session.id, type: `task.${value.status}`, data: value, createdAt: session.createdAt,
  });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    const json = (value: unknown) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
    if (url.pathname === '/sessions') return json([session]);
    if (url.pathname === `/sessions/${session.id}`) return json({ session, lastEventId: 0 });
    if (url.pathname === `/sessions/${session.id}/tasks`) return json(tasks.filter(value => value.status === 'running' || value.status === 'queued'));
    if (url.pathname.startsWith('/tasks/')) return json(tasks.find(value => value.id === url.pathname.split('/')[2]));
    if (url.pathname.endsWith('/events/stream')) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(': heartbeat\n\n');
      const after = Number(url.searchParams.get('after'));
      if (after === 0 && withPending) {
        second.status = 'aborted';
        first.status = 'completed';
      }
      const events = withPending
        ? [terminalEvent(1, second), terminalEvent(2, first), ...tasks.slice(2).map((value, index) => terminalEvent(index + 3, value))]
        : tasks.map((value, index) => terminalEvent(index + 3, value));
      for (const event of events) if (event.id > after) response.write(`data: ${JSON.stringify(event)}\n\n`);
      return;
    }
    if (request.method === 'POST' && /^\/sessions\/[^/]+\/(prompts|continue|compact)$/.test(url.pathname)) {
      let body = '';
      for await (const chunk of request) body += chunk;
      submissions.push({ path: url.pathname, body: JSON.parse(body) });
      const accepted = task('completed');
      tasks.push(accepted);
      return json(accepted);
    }
    response.statusCode = 404;
    json({ error: 'Unknown fixture route' });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const endpoint = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'test-token'.repeat(4), pid: process.pid };
  await writeFile(join(dataDir, 'server.json'), JSON.stringify(endpoint));
  return {
    dataDir, session, submissions,
    args: ['local', '--session', session.id, '--data-dir', dataDir],
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

test('CLI reports malformed arguments and state files as readable single-line errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-errors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const args of [['status', '--bogus'], ['local', '--cwd']]) {
    await t.test(args.join(' '), async () => {
      const result = await runCli(dir, args);
      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.stderr, /node:internal|\n\s+at |\[\n/);
      assert.equal(result.stderr.trim().split('\n').length, 1);
    });
  }
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  await writeFile(join(dataDir, 'server.json'), '{}');
  const state = await runCli(dir, ['status', '--data-dir', dataDir]);
  assert.notEqual(state.code, 0);
  assert.match(state.stderr, /Invalid server connection file/);
  assert.doesNotMatch(state.stderr, /\[\n/);
});

test('CLI rejects explicitly empty paths and identifiers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-empty-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const flag of ['--data-dir', '--agent-dir', '--client-id']) {
    await t.test(flag, async () => {
      const result = await runCli(dir, ['status', flag, '']);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, new RegExp(`${flag} must not be empty`));
    });
  }
});

test('CLI recovers a damaged client-id and concurrent clients share the complete UUID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-id-'));
  const daemon = await fakeDaemon(dir);
  t.after(async () => { await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  const path = join(daemon.dataDir, 'client-id');
  await writeFile(path, '');
  const results = await Promise.all(Array.from({ length: 3 }, () => runCli(dir, [...daemon.args, '--prompt', '/continue'])));
  for (const result of results) assert.equal(result.code, 0, JSON.stringify(result));
  const id = (await readFile(path, 'utf8')).trim();
  assert.match(id, /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/);
  assert.equal(daemon.submissions.length, 3);
  for (const submission of daemon.submissions) assert.equal((submission.body as { clientId: string }).clientId, id);
});

test('restored CLI follows a queued task cancelled while another task is active, then submits its prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-follow-'));
  const daemon = await fakeDaemon(dir, true);
  t.after(async () => { await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  const result = await runCli(dir, [...daemon.args, '--prompt', 'new prompt']);
  assert.equal(result.timedOut, false, JSON.stringify(result));
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.match(result.stdout, /\[aborted\]/);
  assert.equal(daemon.submissions.length, 1);
  assert.equal((daemon.submissions[0]!.body as { text: string }).text, 'new prompt');
});

test('CLI maps /continue and /compact to their API requests', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-commands-'));
  const daemon = await fakeDaemon(dir);
  t.after(async () => { await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  for (const prompt of ['/continue', '/continue keep going', '/compact', '/compact keep decisions']) {
    const result = await runCli(dir, [...daemon.args, '--client-id', 'commands-client', '--prompt', prompt]);
    assert.equal(result.code, 0, JSON.stringify(result));
  }
  assert.deepEqual(daemon.submissions.map(value => ({ ...value, path: value.path.split('/').at(-1) })), [
    { path: 'continue', body: { clientId: 'commands-client' } },
    { path: 'continue', body: { clientId: 'commands-client', text: 'keep going' } },
    { path: 'compact', body: { clientId: 'commands-client', instructions: '' } },
    { path: 'compact', body: { clientId: 'commands-client', instructions: 'keep decisions' } },
  ]);
});

test('status/list/stop explain and remove a stale server connection file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-stale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  const path = join(dir, 'server.json');
  for (const command of ['status', 'list', 'stop']) {
    await writeFile(path, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'test-token'.repeat(4), pid: 99999999 }));
    const result = await runCli(dir, [command, '--data-dir', dir]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Local server is not running.*stale connection file/);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  }
});

test('CLI --harness validates arguments and forwards harness on POST /sessions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-harness-'));
  const dataDir = join(dir, 'data');
  const workspace = join(dir, 'workspace');
  await mkdir(dataDir);
  await mkdir(workspace);

  const createdPayloads: Array<Record<string, unknown>> = [];
  const session: SessionRecord = {
    id: randomUUID(),
    title: 'Codex CLI',
    kind: 'orchestrator',
    parentSessionId: null,
    cwd: workspace,
    harness: 'codex',
    sessionFile: null,
    model: null,
    modelOverride: null,
    thinkingLevel: 'medium',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const task: TaskRecord = {
    id: randomUUID(),
    sessionId: session.id,
    clientId: 'harness-cli',
    kind: 'prompt',
    text: 'hello',
    status: 'completed',
    error: null,
    createdAt: session.createdAt,
    finishedAt: session.createdAt,
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    const json = (value: unknown) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
    if (request.method === 'GET' && url.pathname === '/sessions') return json([session]);
    if (request.method === 'POST' && url.pathname === '/sessions') {
      let body = '';
      for await (const chunk of request) body += chunk;
      createdPayloads.push(JSON.parse(body) as Record<string, unknown>);
      response.statusCode = 201;
      return json(session);
    }
    if (url.pathname === `/sessions/${session.id}`) return json({ session, lastEventId: 0 });
    if (request.method === 'POST' && url.pathname === `/sessions/${session.id}/prompts`) return json(task);
    if (url.pathname === `/sessions/${session.id}/events/stream`) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const msgEvent: EventRecord = {
        id: 1, sessionId: session.id, taskId: task.id, type: 'agent.message_end',
        data: { harness: 'codex', role: 'assistant', text: 'Codex CLI reply' }, createdAt: session.createdAt,
      };
      const doneEvent: EventRecord = {
        id: 2, sessionId: session.id, taskId: task.id, type: 'task.completed',
        data: task, createdAt: session.createdAt,
      };
      response.write(`data: ${JSON.stringify(msgEvent)}\n\ndata: ${JSON.stringify(doneEvent)}\n\n`);
      return;
    }
    response.statusCode = 404;
    json({ error: 'Not found' });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'test-token'.repeat(4), pid: process.pid };
  await writeFile(join(dataDir, 'server.json'), JSON.stringify(endpoint));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  // Invalid --harness & --session + --harness fail with single-line errors
  const badHarness = await runCli(dir, ['local', '--cwd', workspace, '--harness', 'invalid-agent', '--data-dir', dataDir]);
  assert.notEqual(badHarness.code, 0);
  assert.equal(badHarness.stderr.trim().split('\n').length, 1);
  assert.match(badHarness.stderr, /Invalid --harness value/);

  const sessionAndHarness = await runCli(dir, ['local', '--session', session.id, '--harness', 'codex', '--data-dir', dataDir]);
  assert.notEqual(sessionAndHarness.code, 0);
  assert.equal(sessionAndHarness.stderr.trim().split('\n').length, 1);
  assert.match(sessionAndHarness.stderr, /saved harness/);

  // Valid --harness codex forwards harness in POST /sessions and renders agent.* events
  const ok = await runCli(dir, ['local', '--cwd', workspace, '--harness', 'codex', '--prompt', 'hello', '--data-dir', dataDir]);
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0]?.harness, 'codex');
  assert.match(ok.stdout, /Codex CLI reply/);
  assert.match(ok.stdout, /\[completed\]/);
});

test('renderEvent handles delta and cumulative agent.* events alongside pi.* events without duplication', () => {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;

  try {
    const state = createCliRenderState();
    const base = { sessionId: 's-1', createdAt: '2026-12-02T00:00:00Z' };

    // 1. Delta streaming + message_end flush
    renderEvent({ ...base, id: 1, taskId: 't-1', type: 'agent.message_end', data: { role: 'user', text: 'hi' } }, state);
    renderEvent({ ...base, id: 2, taskId: 't-1', type: 'agent.message_start', data: { role: 'assistant', text: '' } }, state);
    renderEvent({ ...base, id: 3, taskId: 't-1', type: 'agent.message_update', data: { textDelta: 'Hel' } }, state);
    renderEvent({ ...base, id: 4, taskId: 't-1', type: 'agent.message_update', data: { textDelta: 'lo!' } }, state);
    renderEvent({ ...base, id: 5, taskId: 't-1', type: 'agent.message_end', data: { role: 'assistant', text: 'Hello!' } }, state);

    // 2. Cumulative streaming
    renderEvent({ ...base, id: 6, taskId: 't-2', type: 'agent.message_start', data: { role: 'assistant', text: '' } }, state);
    renderEvent({ ...base, id: 7, taskId: 't-2', type: 'agent.message_update', data: { text: 'Cumul' } }, state);
    renderEvent({ ...base, id: 8, taskId: 't-2', type: 'agent.message_update', data: { text: 'Cumulative' } }, state);
    renderEvent({ ...base, id: 9, taskId: 't-2', type: 'agent.message_end', data: { role: 'assistant', text: 'Cumulative' } }, state);

    // 3. Tool, plan, and interaction events
    renderEvent({ ...base, id: 10, taskId: 't-2', type: 'agent.tool_execution_start', data: { toolName: 'bash', args: { cmd: 'ls' } } }, state);
    renderEvent({ ...base, id: 11, taskId: 't-2', type: 'agent.tool_execution_update', data: { delta: 'src/\n' } }, state);
    renderEvent({ ...base, id: 12, taskId: 't-2', type: 'agent.tool_execution_end', data: { result: { content: [{ type: 'text', text: 'done' }] }, patch: '--- a/x\n+++ b/x' } }, state);
    renderEvent({ ...base, id: 13, taskId: 't-2', type: 'agent.plan_updated', data: { steps: [{ title: 'Inspect', status: 'completed' }, { title: 'Edit', status: 'in_progress' }] } }, state);
    renderEvent({ ...base, id: 14, taskId: 't-2', type: 'agent.interaction_requested', data: { interactionId: 'int-1', kind: 'approval', title: 'Run test?', command: 'npm test' } }, state);
    renderEvent({ ...base, id: 15, taskId: 't-2', type: 'agent.interaction_resolved', data: { interactionId: 'int-1', resolution: 'allowed' } }, state);
  } finally {
    process.stdout.write = origWrite;
  }

  const output = chunks.join('');
  assert.match(output, /You: hi/);
  assert.equal(output.match(/Hello!/g)?.length, 1);
  assert.equal(output.match(/Cumulative/g)?.length, 1);
  assert.match(output, /\[bash\] \{"cmd":"ls"\}/);
  assert.match(output, /src\/\ndone\n/);
  assert.match(output, /\+\+\+ b\/x/);
  assert.match(output, /\[Plan\]\n- \[completed\] Inspect\n- \[in_progress\] Edit/);
  assert.match(output, /\[interaction:approval\] Run test\? \(id=int-1\)\n  command: npm test/);
  assert.match(output, /\[interaction:resolved\] int-1 \(allowed\)/);
});
