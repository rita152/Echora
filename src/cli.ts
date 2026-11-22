#!/usr/bin/env node
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import lockfile from 'proper-lockfile';
import { createServer } from './server.js';
import { errorMessage } from './errors.js';
import type { EventRecord, SessionRecord, TaskRecord } from './domain.js';

const localUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash;
}, 'Server URL must be a local HTTP address');
const endpointSchema = z.object({ url: localUrl, token: z.string().min(32), pid: z.number().int().positive() });
type Endpoint = z.infer<typeof endpointSchema>;
function parseOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' }, 'agent-dir': { type: 'string' }, port: { type: 'string', default: '0' },
      cwd: { type: 'string' }, session: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' },
      prompt: { type: 'string' }, 'client-id': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  for (const name of ['data-dir', 'agent-dir', 'cwd', 'session', 'provider', 'model', 'client-id', 'port'] as const) {
    if (values[name] !== undefined && !values[name]!.trim()) throw new Error(`--${name} must not be empty`);
  }
  if (values['client-id'] && values['client-id'].length > 200) throw new Error('--client-id must be at most 200 characters');
  const dataDir = resolve(values['data-dir'] ?? join(homedir(), '.echora'));
  const agentDir = resolve(values['agent-dir'] ?? getAgentDir());
  return { values, positionals, dataDir, agentDir, endpointPath: join(dataDir, 'server.json') };
}

type CliOptions = ReturnType<typeof parseOptions>;

async function readFileOrNull(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readEndpoint(endpointPath: string): Promise<Endpoint | null> {
  const contents = await readFileOrNull(endpointPath);
  if (contents === null) return null;
  let data: unknown;
  try { data = JSON.parse(contents); }
  catch (cause) { throw new Error(`Invalid server connection file at ${endpointPath}: expected JSON`, { cause }); }
  const parsed = endpointSchema.safeParse(data);
  if (!parsed.success) throw new Error(`Invalid server connection file at ${endpointPath}: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  return parsed.data;
}

function connectionRefused(error: unknown): boolean {
  return error instanceof Error && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED';
}

async function removeEndpoint(endpointPath: string, token: string): Promise<void> {
  if ((await readEndpoint(endpointPath))?.token === token) await unlink(endpointPath);
}

async function api<T>(endpoint: Endpoint, path: string, body?: unknown, timeoutMs = 65_000): Promise<T> {
  const response = await fetch(`${endpoint.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${endpoint.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const result = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  return result;
}

async function serve(options: CliOptions): Promise<void> {
  const { values, dataDir, agentDir, endpointPath } = options;
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be an integer from 0 to 65535');
  const server = await createServer({ dataDir, agentDir });
  let published = false;
  const close = () => { void server.app.close().catch((error) => { console.error(errorMessage(error)); process.exitCode = 1; }); };
  server.app.addHook('onClose', async () => {
    if (published) await removeEndpoint(endpointPath, server.token);
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
  });
  try {
    const url = await server.app.listen({ host: '127.0.0.1', port });
    const endpoint: Endpoint = { url, token: server.token, pid: process.pid };
    const temporaryPath = `${endpointPath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(endpoint)}\n`, { mode: 0o600 });
    await rename(temporaryPath, endpointPath);
    published = true;
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    console.log(`Echora local server: ${url}\nConnection details: ${endpointPath}`);
    if (process.send) process.send({ type: 'ready', endpoint });
  } catch (error) {
    await server.app.close();
    throw error;
  }
}

async function ensureServer(options: CliOptions): Promise<Endpoint> {
  const { values, dataDir, agentDir, endpointPath } = options;
  const existing = await readEndpoint(endpointPath);
  if (existing) {
    try {
      await api(existing, '/sessions');
      return existing;
    } catch (error) {
      if (!connectionRefused(error)) throw error;
      await removeEndpoint(endpointPath, existing.token);
    }
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const log = await open(join(dataDir, 'server.log'), 'a', 0o600);
  const child = fork(new URL(import.meta.url), ['serve', '--data-dir', dataDir, '--agent-dir', agentDir, '--port', values.port!], {
    detached: true,
    stdio: ['ignore', log.fd, log.fd, 'ipc'],
  });
  await log.close();
  return new Promise((resolveEndpoint, reject) => {
    let reported = false;
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Timed out starting the local server. See ${join(dataDir, 'server.log')}`));
    }, 65_000);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      if (!reported) reject(new Error(`Local server exited (${code}). See ${join(dataDir, 'server.log')}`));
    });
    child.once('message', (message) => {
      const parsed = z.discriminatedUnion('type', [
        z.object({ type: z.literal('ready'), endpoint: endpointSchema }),
        z.object({ type: z.literal('startup_failed'), code: z.literal('ELOCKED') }),
      ]).safeParse(message);
      reported = true;
      clearTimeout(timeout);
      child.disconnect();
      child.unref();
      if (!parsed.success) {
        reject(new Error(`Invalid startup response from local server. See ${join(dataDir, 'server.log')}`));
      } else if (parsed.data.type === 'ready') {
        resolveEndpoint(parsed.data.endpoint);
      } else {
        // A concurrent local client owns the lock and is publishing its endpoint.
        void waitForPeerServer(endpointPath).then(resolveEndpoint, reject);
      }
    });
  });
}

async function waitForPeerServer(endpointPath: string): Promise<Endpoint> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const endpoint = await readEndpoint(endpointPath);
    if (endpoint) {
      try {
        await api(endpoint, '/sessions', undefined, Math.max(1, deadline - Date.now()));
        return endpoint;
      } catch (error) {
        if (!connectionRefused(error)) throw error;
      }
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 50));
  }
  throw new Error(`Another local server owns the data directory but did not publish a usable connection at ${endpointPath}`);
}

async function clientId(options: CliOptions): Promise<string> {
  if (options.values['client-id'] !== undefined) return options.values['client-id'];
  const path = join(options.dataDir, 'client-id');
  const readId = async (): Promise<string | null> => {
    const value = await readFileOrNull(path);
    if (value === null) return null;
    const parsed = z.uuid().safeParse(value.trim());
    return parsed.success ? parsed.data : null;
  };
  const saved = await readId();
  if (saved) return saved;
  // Serialize creation and repair; rename publishes only a complete UUID.
  const release = await lockfile.lock(path, {
    realpath: false, stale: 2_000, update: 1_000,
    retries: { retries: 40, factor: 1, minTimeout: 100, maxTimeout: 100 },
  });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const current = await readId();
    if (current) return current;
    const id = randomUUID();
    await writeFile(temporaryPath, `${id}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, path);
    return id;
  } finally {
    try { await unlink(temporaryPath).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
    finally { await release(); }
  }
}

function renderEvent(event: EventRecord): void {
  const data = event.data as Record<string, unknown>;
  if (event.type === 'pi.message_end' && (data.message as { role: string }).role === 'user') {
    const message = data.message as { content: string | Array<{ type: string; text?: string }> };
    const text = typeof message.content === 'string' ? message.content
      : message.content.filter((content) => content.type === 'text').map((content) => content.text).join('\n');
    process.stdout.write(`\nYou: ${text}\n`);
  } else if (event.type === 'pi.message_update') {
    const delta = data.assistantMessageEvent as { type: string; delta?: string };
    if (delta.type === 'text_delta') process.stdout.write(delta.delta ?? '');
  } else if (event.type === 'pi.tool_execution_start') {
    process.stdout.write(`\n[${data.toolName}] ${JSON.stringify(data.args)}\n`);
  } else if (event.type === 'pi.tool_execution_end') {
    const result = data.result as { content?: Array<{ type: string; text?: string }> };
    for (const content of result.content ?? []) {
      if (content.type === 'text') process.stdout.write(`${content.text}\n`);
    }
  } else if (event.type === 'pi.extension_error' || event.type === 'pi.model_warning') {
    console.error(`\n${JSON.stringify(data)}`);
  }
}

const terminalTaskEvent = /^task\.(completed|aborted|failed|interrupted)$/;

interface EventCursor {
  id: number;
  terminalTasks: Map<string, TaskRecord>;
}

function reportTaskResult(task: TaskRecord): void {
  process.stdout.write(`\n[${task.status}]\n`);
  if (task.status === 'failed' || task.status === 'interrupted') throw new Error(task.error ?? task.status);
}

async function replayHistory(endpoint: Endpoint, sessionId: string, through: number, cursor: EventCursor): Promise<Set<string>> {
  const completed = new Set<string>();
  while (cursor.id < through) {
    const batch = await api<EventRecord[]>(endpoint, `/sessions/${sessionId}/events?after=${cursor.id}&limit=500`);
    if (batch.length === 0) throw new Error('Session event history ended before its saved cursor');
    for (const event of batch) {
      if (event.id > through) break;
      renderEvent(event);
      if (terminalTaskEvent.test(event.type)) {
        completed.add(event.taskId!);
        process.stdout.write(`\n[${(event.data as TaskRecord).status}]\n`);
      }
      cursor.id = event.id;
    }
  }
  return completed;
}

async function followTask(endpoint: Endpoint, task: TaskRecord, cursor: EventCursor): Promise<void> {
  const savedResult = cursor.terminalTasks.get(task.id);
  if (savedResult) {
    cursor.terminalTasks.delete(task.id);
    reportTaskResult(savedResult);
    return;
  }
  // A reconnect starts after the last displayed event; the server owns the durable backlog.
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(`${endpoint.url}/sessions/${task.sessionId}/events/stream?after=${cursor.id}`, {
        headers: { authorization: `Bearer ${endpoint.token}` }, signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error(`Cannot subscribe to events: HTTP ${response.status}`);
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('Server event stream disconnected');
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const line = frame.split('\n').find((part) => part.startsWith('data: '));
          if (!line) continue;
          const event = JSON.parse(line.slice(6)) as EventRecord;
          cursor.id = event.id;
          if (event.taskId !== task.id) {
            // The cursor is shared by the session's pending tasks. Preserve a
            // terminal event consumed while following an earlier task.
            if (event.taskId && terminalTaskEvent.test(event.type)) cursor.terminalTasks.set(event.taskId, event.data as TaskRecord);
            continue;
          }
          renderEvent(event);
          if (terminalTaskEvent.test(event.type)) {
            const result = event.data as TaskRecord;
            reportTaskResult(result);
            return;
          }
        }
      }
    } catch (error) {
      const latest = await api<TaskRecord>(endpoint, `/tasks/${task.id}`);
      if (latest.status === 'failed' || latest.status === 'interrupted') throw new Error(latest.error ?? latest.status);
      if (attempt === 2) throw new Error(`Cannot follow task ${task.id}: ${errorMessage(error)}`);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250 * (attempt + 1)));
    } finally {
      controller.abort();
      try { await reader?.cancel(); }
      catch (error) { if (!(error instanceof Error) || error.name !== 'AbortError') throw error; }
    }
  }
}

async function local(options: CliOptions): Promise<void> {
  const { values } = options;
  if (!values.session && !values.cwd) throw new Error('Choose a local directory with --cwd /absolute/project, or restore with --session <id>');
  if (values.session && values.cwd) throw new Error('Use either --cwd or --session');
  if (Boolean(values.provider) !== Boolean(values.model)) throw new Error('--provider and --model must be supplied together');
  if (values.session && values.model) throw new Error('A restored session uses its saved model');
  const endpoint = await ensureServer(options);
  const origin = await clientId(options);
  const session = values.session ? { id: values.session } : await api<SessionRecord>(endpoint, '/sessions', {
    cwd: resolve(values.cwd!), ...(values.model ? { model: { provider: values.provider, modelId: values.model } } : {}),
  });
  const snapshot = await api<{ lastEventId: number; session: SessionRecord }>(endpoint, `/sessions/${session.id}`);
  const cursor: EventCursor = { id: values.session ? 0 : snapshot.lastEventId, terminalTasks: new Map() };
  console.log(`Session: ${session.id}\nDirectory: ${snapshot.session.cwd}`);
  const completed = values.session ? await replayHistory(endpoint, session.id, snapshot.lastEventId, cursor) : new Set<string>();
  const pending = values.session ? (await api<TaskRecord[]>(endpoint, `/sessions/${session.id}/tasks`))
    .filter((task) => !completed.has(task.id)) : [];
  let activeTask: TaskRecord | undefined;
  const interrupt = () => {
    if (activeTask) void api(endpoint, `/tasks/${activeTask.id}/abort`, {}).catch((error) => console.error(errorMessage(error)));
  };
  const run = async (text: string) => {
    const command = /^\/(continue|compact)(?: (.*))?$/.exec(text);
    const route = command?.[1] ?? 'prompts';
    const argument = command?.[2]?.trim() ?? '';
    const body = route === 'compact' ? { clientId: origin, instructions: argument }
      : route === 'continue' ? { clientId: origin, ...(argument ? { text: argument } : {}) }
      : { clientId: origin, text };
    activeTask = await api<TaskRecord>(endpoint, `/sessions/${session.id}/${route}`, body);
    try { await followTask(endpoint, activeTask, cursor); }
    finally { activeTask = undefined; }
  };
  const followPending = async () => {
    for (const task of pending) {
      activeTask = task;
      console.log(`\nFollowing task: ${task.id}`);
      try { await followTask(endpoint, task, cursor); }
      catch (error) { console.error(errorMessage(error)); }
      finally { activeTask = undefined; }
    }
    cursor.terminalTasks.clear();
  };
  if (values.prompt !== undefined) {
    process.on('SIGINT', interrupt);
    try { await followPending(); await run(values.prompt); }
    finally { process.off('SIGINT', interrupt); }
    return;
  }
  const input = createInterface({ input: process.stdin, output: process.stdout });
  let inputClosed = false;
  const inputClosedSignal = new AbortController();
  input.once('close', () => { inputClosed = true; inputClosedSignal.abort(); });
  const interruptInteractive = () => { if (activeTask) interrupt(); else input.close(); };
  input.on('SIGINT', interruptInteractive);
  process.on('SIGINT', interruptInteractive);
  console.log('Commands: /continue [text], /compact [instructions], /exit. Ctrl+C interrupts the active task.');
  try {
    await followPending();
    while (!inputClosed) {
      let text: string;
      try { text = (await input.question('\n> ', { signal: inputClosedSignal.signal })).trim(); }
      catch (error) { if (inputClosed) break; throw error; }
      if (text === '/exit') break;
      if (!text) continue;
      try { await run(text); }
      catch (error) { console.error(errorMessage(error)); }
    }
  } finally {
    process.off('SIGINT', interruptInteractive);
    input.close();
  }
}

async function main(): Promise<void> {
  const options = parseOptions();
  const { values, positionals, endpointPath } = options;
  const command = positionals[0] ?? 'serve';
  if (values.help) {
    console.log('echora serve [--port 0] [--data-dir PATH] [--agent-dir PATH]\nechora local --cwd PATH [--provider NAME --model ID] [--prompt TEXT]\nechora local --session ID [--prompt TEXT]\nechora status | list | stop [--data-dir PATH]');
    return;
  }
  if (positionals.length > 1) throw new Error('Unexpected positional arguments');
  if (command === 'serve') return serve(options);
  if (command === 'local') return local(options);
  if (command === 'status' || command === 'list' || command === 'stop') {
    const endpoint = await readEndpoint(endpointPath);
    if (!endpoint) throw new Error(`No server connection file at ${endpointPath}`);
    let result: unknown;
    try {
      result = await api(endpoint, command === 'status' ? '/health' : command === 'list' ? '/sessions' : '/shutdown', command === 'stop' ? {} : undefined);
    } catch (error) {
      if (!connectionRefused(error)) throw error;
      await removeEndpoint(endpointPath, endpoint.token);
      throw new Error(`Local server is not running; removed stale connection file at ${endpointPath}. Start it with echora local or echora serve.`, { cause: error });
    }
    if (command === 'stop') {
      const deadline = Date.now() + 10_000;
      while ((await readEndpoint(endpointPath))?.token === endpoint.token) {
        if (Date.now() >= deadline) throw new Error('Server has not finished shutting down');
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      }
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

void main().catch((error) => {
  console.error(errorMessage(error));
  if (process.send && process.connected && (error as NodeJS.ErrnoException).code === 'ELOCKED') {
    process.send({ type: 'startup_failed', code: 'ELOCKED' });
  }
  process.exitCode = 1;
});
