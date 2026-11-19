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
  const result = await runCli(dir, [...daemon.args, '--prompt', 'new prompt'], 6_000);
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
