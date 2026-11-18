import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WorkerClient, WorkerExitError, type WorkerClientOptions } from '../src/worker-client.js';
import type { TaskRecord } from '../src/domain.js';

async function startWorker(t: TestContext, source: string, options: WorkerClientOptions = {}, invalidLog = false) {
  const root = await mkdtemp(join(tmpdir(), 'echora-worker-client-'));
  const workerPath = join(root, 'worker.mjs');
  await writeFile(workerPath, source);
  const exits: Error[] = [];
  const client = new WorkerClient({
    sessionId: randomUUID(), hasHistory: false, cwd: root, agentDir: root,
    sessionDir: root, sessionFile: null, model: null,
  }, invalidLog ? join(root, 'missing', 'runtime.log') : join(root, 'runtime.log'), () => {}, error => exits.push(error), {
    workerModule: pathToFileURL(workerPath), initializationTimeoutMs: 2000, shutdownTimeoutMs: 50,
    ...options,
  });
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });
  return { client, exits };
}

const readyWorker = `
process.on('message', command => {
  if (command.type === 'initialize') process.send({type:'ready', sessionFile:'fixture.jsonl', model:null});
  if (command.type === 'shutdown') process.exit(0);
});
`;

function task(text: string): TaskRecord {
  return {
    id: randomUUID(), sessionId: randomUUID(), clientId: 'test', kind: 'prompt', text,
    status: 'running', error: null, createdAt: new Date().toISOString(), finishedAt: null,
  };
}

test('initialization timeout rejects ready and terminates an unresponsive worker', async t => {
  const { client, exits } = await startWorker(t, 'setInterval(() => {}, 1000);', { initializationTimeoutMs: 150 });
  await assert.rejects(client.ready, error => error instanceof WorkerExitError && /initialization timed out/.test(error.message));
  await client.close();
  assert.equal(exits.length, 1);
  assert.ok(exits[0] instanceof WorkerExitError);
});

test('close cancels initialization without waiting for ready or leaking its rejection', async t => {
  const { client } = await startWorker(t, 'setInterval(() => {}, 1000);', { initializationTimeoutMs: 10_000 });
  await client.close();
  // Intentionally attach the consumer after shutdown to exercise the early-rejection interval.
  await delay(10);
  await assert.rejects(client.ready, /closed before initialization finished/);
});

test('model failure remains a result while process exit rejects a task with WorkerExitError', async t => {
  const source = `${readyWorker}
process.on('message', command => {
  if (command.type !== 'run') return;
  if (command.text === 'model failure') process.send({type:'result', taskId:command.taskId, status:'failed', error:'Provider rejected the request'});
  else process.exit(7);
});
`;
  const { client, exits } = await startWorker(t, source);
  await client.ready;
  const result = await client.run(task('model failure'));
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'Provider rejected the request');
  await assert.rejects(client.run(task('exit')), WorkerExitError);
  await client.close();
  assert.equal(exits.length, 1);
});

test('snapshot timeout preserves the process and disconnect rejects pending snapshots', async t => {
  const source = `${readyWorker}
let snapshots = 0;
process.on('message', command => {
  if (command.type === 'snapshot' && ++snapshots === 2) process.disconnect();
});
`;
  const { client } = await startWorker(t, source, { snapshotTimeoutMs: 40 });
  await client.ready;
  await assert.rejects(client.snapshot(), error => error instanceof Error && !(error instanceof WorkerExitError) && /Timed out reading/.test(error.message));
  await assert.rejects(client.snapshot(), WorkerExitError);
  await client.close();
});

test('log creation errors retain the filesystem cause in ready and onExit', async t => {
  const { client, exits } = await startWorker(t, readyWorker, {}, true);
  await assert.rejects(client.ready, error => error instanceof WorkerExitError && /Cannot write Pi log/.test(error.message) && (error.cause as NodeJS.ErrnoException).code === 'ENOENT');
  await client.close();
  assert.equal(exits.length, 1);
  assert.match(exits[0]!.message, /Cannot write Pi log/);
});

test('forced shutdown terminates the worker process group and its child', { skip: process.platform === 'win32' }, async t => {
  const source = `
import {spawn} from 'node:child_process';
const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore'});
process.on('message', command => {
  if (command.type === 'initialize') process.send({type:'ready', sessionFile:'fixture.jsonl', model:null});
  if (command.type === 'snapshot') process.send({type:'snapshot', requestId:command.requestId, data:{pid:descendant.pid}});
});
`;
  const { client } = await startWorker(t, source);
  await client.ready;
  const { pid } = await client.snapshot() as { pid: number };
  process.kill(pid, 0);
  await client.close();
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await delay(20);
  }
  assert.fail(`Pi descendant process ${pid} is still alive after forced shutdown`);
});
