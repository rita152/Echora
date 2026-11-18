import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

for (const [name, message] of [
  ['null', null],
  ['missing event payload', { type: 'event' }],
  ['unknown message type', { type: 'unexpected' }],
  ['malformed usage', { type: 'event', event: { type: 'session_usage', taskId: 't' } }],
] as const) {
  test(`malformed IPC (${name}) rejects the worker without crashing its parent`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'echora-protocol-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const workerPath = join(dir, 'worker.mjs');
    await writeFile(workerPath, `process.on('message', command => {
      if (command.type === 'initialize') process.send(${JSON.stringify(message)});
      if (command.type === 'shutdown') process.exit();
    });`);
    const parentPath = join(dir, 'parent.mjs');
    await writeFile(parentPath, `
      import { WorkerClient } from ${JSON.stringify(new URL('../src/worker-client.ts', import.meta.url).href)};
      const worker = new WorkerClient({sessionId:'test', hasHistory:false, cwd:${JSON.stringify(dir)},
        agentDir:${JSON.stringify(dir)}, sessionDir:${JSON.stringify(dir)}, sessionFile:null, model:null},
        ${JSON.stringify(join(dir, 'worker.log'))}, () => {}, () => {},
        { workerModule:new URL(${JSON.stringify(pathToFileURL(workerPath).href)}), initializationTimeoutMs:300, shutdownTimeoutMs:30 });
      try { await worker.ready; process.exitCode=2; }
      catch(error) { process.send({error:error.message}); }
      finally { await worker.close(); process.disconnect(); }
    `);
    const parent = fork(parentPath, [], { execArgv: ['--import', import.meta.resolve('tsx')], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = '';
    parent.stderr!.on('data', value => { stderr += value; });
    const replies: Array<{ error: string }> = [];
    parent.on('message', value => replies.push(value as { error: string }));
    const [code] = await once(parent, 'exit');
    assert.equal(code, 0, stderr);
    assert.equal(replies.length, 1);
    assert.match(replies[0]!.error, /Invalid Pi worker message/);
  });
}
