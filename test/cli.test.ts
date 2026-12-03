import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SessionRecord, TaskRecord, UsageSummary } from '../src/domain.js';
import { modelConfiguration, startLocalModel } from './fixtures/local-model.js';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Endpoint {
  url: string;
  token: string;
  pid: number;
}

function cliIsolatedEnv(cwd: string): NodeJS.ProcessEnv {
  const home = join(cwd, '..', 'home');
  mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    CODEX_HOME: join(home, '.codex'),
    ECHORA_OFFLINE_PROBE_ONLY: '1',
  };
}

function runCli(cwd: string, args: string[], timeoutMs = 30_000): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = fork(cliPath, args, {
      cwd, execArgv: ['--import', loader], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: cliIsolatedEnv(cwd),
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr!.on('data', (chunk) => { stderr += String(chunk); });
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${args[0]}\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('close', (code) => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
  });
}

function interactiveCli(cwd: string, args: string[]) {
  const child = fork(cliPath, args, {
    cwd, execArgv: ['--import', loader], stdio: ['pipe', 'pipe', 'pipe', 'ipc'], env: cliIsolatedEnv(cwd),
  });
  let stdout = '';
  let stderr = '';
  let result: (CommandResult & { signal: NodeJS.Signals | null }) | undefined;
  child.stdout!.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr!.on('data', (chunk) => { stderr += String(chunk); });
  const done = new Promise<CommandResult & { signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      result = { code, signal, stdout, stderr };
      resolve(result);
    });
  });
  return {
    child,
    done,
    async waitForOutput(text: string) {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (stdout.includes(text)) return;
        if (result) assert.fail(`CLI closed before printing ${text}: ${JSON.stringify(result)}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail(`CLI did not print ${text}\n${stdout}\n${stderr}`);
    },
  };
}

async function readEndpoint(dataDir: string): Promise<Endpoint | null> {
  try { return JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as Endpoint; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function waitForServerExit(endpoint: Endpoint, dataDir: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    let alive = true;
    try { process.kill(endpoint.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
      else throw error;
    }
    if (!alive && await readEndpoint(dataDir) === null) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('CLI stop left a server process or connection file behind');
}

test('CLI starts a daemon, streams Pi output, restores a session, reports errors, and stops cleanly', { timeout: 70_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-'));
  const cwd = join(dir, 'workspace');
  const dataDir = join(dir, 'data');
  const agentDir = join(dir, 'pi');
  await mkdir(cwd);
  await mkdir(agentDir);
  const model = await startLocalModel();
  let knownEndpoint: Endpoint | null = null;
  let interactive: ReturnType<typeof interactiveCli> | undefined;
  const commonArgs = ['--data-dir', dataDir, '--agent-dir', agentDir];
  t.after(async () => {
    try {
      if (interactive) {
        if (interactive.child.exitCode === null && interactive.child.signalCode === null) interactive.child.kill('SIGKILL');
        await interactive.done;
      }
      const endpoint = await readEndpoint(dataDir) ?? knownEndpoint;
      if (endpoint) {
        try {
          await fetch(`${endpoint.url}/shutdown`, {
            method: 'POST', headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
            body: '{}', signal: AbortSignal.timeout(2_000),
          });
        } catch (error) {
          const code = (error as Error & { cause?: NodeJS.ErrnoException }).cause?.code;
          if (code !== 'ECONNREFUSED') {
            try { process.kill(endpoint.pid, 'SIGTERM'); }
            catch (signalError) { if ((signalError as NodeJS.ErrnoException).code !== 'ESRCH') throw signalError; }
          }
        }
        try { await waitForServerExit(endpoint, dataDir); }
        catch {
          // Test failures must also release the detached daemon and its handles.
          try { process.kill(endpoint.pid, 'SIGKILL'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        }
      }
    } finally {
      await model.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } }));

  model.enqueue({ type: 'text', text: 'First CLI response streamed successfully.' });
  const first = await runCli(cwd, ['local', '--cwd', cwd, '--provider', 'echora-test', '--model', 'test',
    '--prompt', 'Remember the CLI greeting.', ...commonArgs]);
  assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
  assert.match(first.stdout, /First CLI response streamed successfully/);
  assert.match(first.stdout, /\[completed\]/);
  const sessionId = first.stdout.match(/Session: ([a-f\d-]+)/)?.[1];
  assert.ok(sessionId, first.stdout);
  knownEndpoint = await readEndpoint(dataDir);
  assert.ok(knownEndpoint, 'local must create the reusable daemon connection file');
  const daemonPid = knownEndpoint.pid;
  process.kill(daemonPid, 0);

  const status = await runCli(cwd, ['status', ...commonArgs]);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).mode, 'local');
  const listed = await runCli(cwd, ['list', ...commonArgs]);
  assert.equal(listed.code, 0, listed.stderr);
  const sessions = JSON.parse(listed.stdout) as SessionRecord[];
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.id, sessionId);

  model.enqueue({ type: 'text', text: 'Second CLI response remembered the earlier greeting.' });
  const second = await runCli(cwd, ['local', '--session', sessionId, '--client-id', 'second-cli-client',
    '--prompt', 'Continue the saved greeting.', ...commonArgs]);
  assert.equal(second.code, 0, `${second.stdout}\n${second.stderr}`);
  assert.match(second.stdout, /First CLI response streamed successfully/, 'restoring a session displays its earlier messages');
  assert.match(second.stdout, /Second CLI response remembered/);
  assert.equal((await readEndpoint(dataDir))!.pid, daemonPid, 'local must reuse the daemon');
  assert.ok(JSON.stringify(model.requests[1]!.messages).includes('First CLI response streamed successfully'));
  const savedClientId = (await readFile(join(dataDir, 'client-id'), 'utf8')).trim();
  const fetchUsage = async (clientId: string) => {
    const response = await fetch(`${knownEndpoint!.url}/usage?clientId=${clientId}`, {
      headers: { authorization: `Bearer ${knownEndpoint!.token}` },
    });
    assert.equal(response.status, 200);
    return await response.json() as UsageSummary[];
  };
  assert.equal((await fetchUsage(savedClientId))[0]!.requests, 1);
  assert.equal((await fetchUsage('second-cli-client'))[0]!.requests, 1);

  model.enqueue({ type: 'error', message: 'CLI intentional provider failure' });
  const failed = await runCli(cwd, ['local', '--session', sessionId, '--prompt', 'Report the provider failure.', ...commonArgs]);
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /CLI intentional provider failure/);
  assert.match(failed.stdout, /\[failed\]/);
  assert.equal((await readEndpoint(dataDir))!.pid, daemonPid, 'a failed prompt must keep the server available');

  model.enqueue({ type: 'hold', text: 'Existing active response is visible to the restored CLI.' });
  const activeResponse = await fetch(`${knownEndpoint.url}/sessions/${sessionId}/prompts`, {
    method: 'POST', headers: { authorization: `Bearer ${knownEndpoint.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Continue without the original client connected.', clientId: 'disconnected-client' }),
  });
  assert.equal(activeResponse.status, 202);
  const active = await activeResponse.json() as TaskRecord;
  await model.waitForRequests(4);
  interactive = interactiveCli(cwd, ['local', '--session', sessionId, ...commonArgs]);
  await interactive.waitForOutput('First CLI response streamed successfully.');
  await interactive.waitForOutput('Existing active response is visible to the restored CLI.');
  await interactive.waitForOutput(`Following task: ${active.id}`);
  interactive.child.kill('SIGINT');
  await interactive.waitForOutput('[aborted]');
  await interactive.waitForOutput('\n> ');
  interactive.child.stdin!.write('/exit\n');
  const restored = await interactive.done;
  assert.equal(restored.code, 0, `${restored.stdout}\n${restored.stderr}`);
  const activeStatus = await fetch(`${knownEndpoint.url}/tasks/${active.id}`, {
    headers: { authorization: `Bearer ${knownEndpoint.token}` },
  });
  assert.equal((await activeStatus.json() as TaskRecord).status, 'aborted');
  assert.equal(model.requests.length, 4, 'restoring and interrupting must not submit another model request');
  assert.equal((await readEndpoint(dataDir))!.pid, daemonPid, 'leaving the restored CLI must keep its server running');

  interactive = interactiveCli(cwd, ['local', '--session', sessionId, ...commonArgs]);
  await interactive.waitForOutput('\n> ');
  interactive.child.kill('SIGINT');
  const idleExit = await interactive.done;
  assert.equal(idleExit.code, 0, `${idleExit.stdout}\n${idleExit.stderr}`);
  assert.equal((await readEndpoint(dataDir))!.pid, daemonPid, 'idle Ctrl+C leaves the daemon running');

  const stopped = await runCli(cwd, ['stop', ...commonArgs]);
  assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
  await waitForServerExit(knownEndpoint, dataDir);
});

test('CLI rejects incomplete local arguments before creating a daemon', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-input-'));
  const dataDir = join(dir, 'data');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missingDirectory = await runCli(dir, ['local', '--data-dir', dataDir]);
  assert.notEqual(missingDirectory.code, 0);
  assert.match(missingDirectory.stderr, /--cwd|--session/);
  assert.equal(await readEndpoint(dataDir), null);
  const incompleteModel = await runCli(dir, ['local', '--cwd', dir, '--provider', 'echora-test', '--data-dir', dataDir]);
  assert.notEqual(incompleteModel.code, 0);
  assert.match(incompleteModel.stderr, /--provider and --model/);
  assert.equal(await readEndpoint(dataDir), null);
});


test('concurrent local clients reuse the daemon started by the winning client', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-cli-concurrent-'));
  const dataDir = join(dir, 'data');
  const agentDir = join(dir, 'pi');
  await mkdir(agentDir);
  const model = await startLocalModel();
  const args = ['--data-dir', dataDir, '--agent-dir', agentDir];
  t.after(async () => {
    const endpoint = await readEndpoint(dataDir);
    if (endpoint) {
      await runCli(dir, ['stop', ...args]);
      await waitForServerExit(endpoint, dataDir);
    }
    await model.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } }));
  const results = await Promise.all(Array.from({ length: 2 }, () => runCli(dir, [
    'local', '--cwd', dir, '--provider', 'echora-test', '--model', 'test', ...args,
  ])));
  for (const result of results) assert.equal(result.code, 0, JSON.stringify(result));
  const listed = await runCli(dir, ['list', ...args]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal((JSON.parse(listed.stdout) as SessionRecord[]).length, 2);
});
