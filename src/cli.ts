#!/usr/bin/env node
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isInitializeRequest, isJSONRPCRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import lockfile from 'proper-lockfile';
import { createServer } from './server.js';
import { errorMessage } from './errors.js';
import { agentHarnessIdSchema, type EventRecord, type SessionRecord, type TaskRecord } from './domain.js';

const localUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash;
}, 'Server URL must be a local HTTP address');
const mcpHostUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && (url.pathname === '/mcp/host' || url.pathname === '/')
    && !url.username && !url.password && !url.search && !url.hash;
}, 'ECHORA_MCP_URL must be a local HTTP MCP endpoint URL');
const endpointSchema = z.object({ url: localUrl, token: z.string().min(32), pid: z.number().int().positive() });
type Endpoint = z.infer<typeof endpointSchema>;
function parseOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' }, 'agent-dir': { type: 'string' }, port: { type: 'string', default: '0' },
      cwd: { type: 'string' }, session: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' },
      harness: { type: 'string' }, prompt: { type: 'string' }, 'client-id': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  for (const name of ['data-dir', 'agent-dir', 'cwd', 'session', 'provider', 'model', 'harness', 'client-id', 'port'] as const) {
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
  server.app.addHook('preClose', async () => {
    if (published) {
      await removeEndpoint(endpointPath, server.token).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
  });
  server.app.addHook('onClose', async () => {
    if (published) {
      await removeEndpoint(endpointPath, server.token).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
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

export interface CliRenderState {
  printedByTask: Map<string, string>;
}

export function createCliRenderState(): CliRenderState {
  return { printedByTask: new Map() };
}

function extractCliMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap(item => {
      if (typeof item !== 'object' || item === null) return [];
      const block = item as { type?: unknown; text?: unknown };
      return block.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
    })
    .join('\n');
}

export function renderEvent(event: EventRecord, state: CliRenderState = createCliRenderState()): void {
  const data = event.data as Record<string, unknown>;
  const taskKey = event.taskId ?? event.sessionId;
  if (event.type === 'pi.message_end' && (data.message as { role: string }).role === 'user') {
    const message = data.message as { content: string | Array<{ type: string; text?: string }> };
    const text = extractCliMessageText(message.content);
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
  } else if (event.type === 'agent.message_start') {
    const role = typeof data.role === 'string' ? data.role : 'assistant';
    if (role === 'user') return;
    const text = typeof data.text === 'string'
      ? data.text
      : extractCliMessageText(data.content);
    state.printedByTask.set(taskKey, text);
    if (text) process.stdout.write(text);
  } else if (event.type === 'agent.message_update') {
    const role = typeof data.role === 'string' ? data.role : 'assistant';
    if (role === 'user') return;
    const prev = state.printedByTask.get(taskKey) ?? '';
    const cumulative = typeof data.text === 'string'
      ? data.text
      : (typeof data.content === 'string' ? data.content : null);
    const delta = typeof data.textDelta === 'string'
      ? data.textDelta
      : (typeof data.delta === 'string' ? data.delta : null);
    if (cumulative !== null) {
      if (cumulative.startsWith(prev)) {
        const suffix = cumulative.slice(prev.length);
        if (suffix) process.stdout.write(suffix);
        state.printedByTask.set(taskKey, cumulative);
      } else if (delta !== null) {
        if (delta) process.stdout.write(delta);
        state.printedByTask.set(taskKey, prev + delta);
      } else if (cumulative !== prev) {
        process.stdout.write(cumulative);
        state.printedByTask.set(taskKey, cumulative);
      }
    } else if (delta !== null && delta.length > 0) {
      process.stdout.write(delta);
      state.printedByTask.set(taskKey, prev + delta);
    }
  } else if (event.type === 'agent.message_end') {
    const nested = data.message as { role?: unknown; content?: unknown } | undefined;
    const role = typeof data.role === 'string'
      ? data.role
      : (typeof nested?.role === 'string' ? nested.role : 'assistant');
    const text = typeof data.text === 'string'
      ? data.text
      : (data.content !== undefined ? extractCliMessageText(data.content) : extractCliMessageText(nested?.content));
    if (role === 'user') {
      process.stdout.write(`\nYou: ${text}\n`);
    } else {
      const prev = state.printedByTask.get(taskKey) ?? '';
      if (text) {
        if (text.startsWith(prev)) {
          const suffix = text.slice(prev.length);
          if (suffix) process.stdout.write(suffix);
        } else if (!prev) {
          process.stdout.write(text);
        }
      }
      state.printedByTask.delete(taskKey);
    }
  } else if (event.type === 'agent.tool_execution_start') {
    const toolName = typeof data.toolName === 'string' ? data.toolName : 'tool';
    const argsText = data.args !== undefined ? JSON.stringify(data.args) : '{}';
    process.stdout.write(`\n[${toolName}] ${argsText}\n`);
  } else if (event.type === 'agent.tool_execution_update') {
    const chunk = typeof data.delta === 'string'
      ? data.delta
      : (typeof data.text === 'string'
        ? data.text
        : (typeof data.output === 'string' ? data.output : ''));
    if (chunk) process.stdout.write(chunk);
  } else if (event.type === 'agent.tool_execution_end') {
    const result = data.result;
    if (typeof result === 'string') {
      if (result) process.stdout.write(`${result}\n`);
    } else if (result && typeof result === 'object') {
      const record = result as { content?: unknown; text?: unknown; output?: unknown };
      if (Array.isArray(record.content)) {
        for (const item of record.content) {
          if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text' && typeof (item as { text?: unknown }).text === 'string') {
            process.stdout.write(`${(item as { text: string }).text}\n`);
          }
        }
      } else if (typeof record.text === 'string' && record.text) {
        process.stdout.write(`${record.text}\n`);
      } else if (typeof record.output === 'string' && record.output) {
        process.stdout.write(`${record.output}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(result)}\n`);
      }
    }
    if (typeof data.patch === 'string' && data.patch) {
      process.stdout.write(`${data.patch}\n`);
    }
  } else if (event.type === 'agent.plan_updated') {
    const steps = Array.isArray(data.steps) ? data.steps : [];
    const lines = steps.map((step) => {
      const s = (step && typeof step === 'object' ? step : {}) as { status?: unknown; title?: unknown };
      return `- [${typeof s.status === 'string' ? s.status : 'pending'}] ${typeof s.title === 'string' ? s.title : ''}`;
    });
    process.stdout.write(`\n[Plan]\n${lines.join('\n')}${lines.length ? '\n' : ''}`);
  } else if (event.type === 'agent.interaction_requested') {
    const kind = typeof data.kind === 'string' ? data.kind : 'interaction';
    const title = typeof data.title === 'string' ? data.title : 'Interaction requested';
    const interactionId = typeof data.interactionId === 'string' ? data.interactionId : '';
    process.stdout.write(`\n[interaction:${kind}] ${title}${interactionId ? ` (id=${interactionId})` : ''}\n`);
    if (typeof data.command === 'string' && data.command) {
      process.stdout.write(`  command: ${data.command}\n`);
    }
    if (typeof data.filePath === 'string' && data.filePath) {
      process.stdout.write(`  file: ${data.filePath}\n`);
    }
    if (Array.isArray(data.questions)) {
      for (const question of data.questions) {
        const q = (question && typeof question === 'object' ? question : {}) as { prompt?: unknown; header?: unknown };
        const label = typeof q.prompt === 'string' ? q.prompt : (typeof q.header === 'string' ? q.header : '');
        if (label) process.stdout.write(`  question: ${label}\n`);
      }
    }
  } else if (event.type === 'agent.interaction_resolved') {
    const interactionId = typeof data.interactionId === 'string' ? data.interactionId : '';
    const resolution = typeof data.resolution === 'string' ? data.resolution : 'resolved';
    process.stdout.write(`\n[interaction:resolved] ${interactionId} (${resolution})\n`);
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

async function replayHistory(
  endpoint: Endpoint,
  sessionId: string,
  through: number,
  cursor: EventCursor,
  renderState: CliRenderState,
): Promise<Set<string>> {
  const completed = new Set<string>();
  while (cursor.id < through) {
    const batch = await api<EventRecord[]>(endpoint, `/sessions/${sessionId}/events?after=${cursor.id}&limit=500`);
    if (batch.length === 0) throw new Error('Session event history ended before its saved cursor');
    for (const event of batch) {
      if (event.id > through) break;
      renderEvent(event, renderState);
      if (terminalTaskEvent.test(event.type)) {
        completed.add(event.taskId!);
        process.stdout.write(`\n[${(event.data as TaskRecord).status}]\n`);
      }
      cursor.id = event.id;
    }
  }
  return completed;
}

async function followTask(
  endpoint: Endpoint,
  task: TaskRecord,
  cursor: EventCursor,
  renderState: CliRenderState,
): Promise<void> {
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
          renderEvent(event, renderState);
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
  if (values.harness !== undefined) {
    const parsedHarness = agentHarnessIdSchema.safeParse(values.harness);
    if (!parsedHarness.success) {
      throw new Error(`Invalid --harness value: ${values.harness}. Expected one of pi, codex, claude-code, antigravity`);
    }
    if (values.session) {
      throw new Error('A restored session uses its saved harness');
    }
  }
  const endpoint = await ensureServer(options);
  const origin = await clientId(options);
  const session = values.session ? { id: values.session } : await api<SessionRecord>(endpoint, '/sessions', {
    cwd: resolve(values.cwd!),
    ...(values.harness ? { harness: values.harness } : {}),
    ...(values.model ? { model: { provider: values.provider, modelId: values.model } } : {}),
  });
  const snapshot = await api<{ lastEventId: number; session: SessionRecord }>(endpoint, `/sessions/${session.id}`);
  const cursor: EventCursor = { id: values.session ? 0 : snapshot.lastEventId, terminalTasks: new Map() };
  const renderState = createCliRenderState();
  console.log(`Session: ${session.id}\nDirectory: ${snapshot.session.cwd}`);
  const completed = values.session ? await replayHistory(endpoint, session.id, snapshot.lastEventId, cursor, renderState) : new Set<string>();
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
    try { await followTask(endpoint, activeTask, cursor, renderState); }
    finally { activeTask = undefined; }
  };
  const followPending = async () => {
    for (const task of pending) {
      activeTask = task;
      console.log(`\nFollowing task: ${task.id}`);
      try { await followTask(endpoint, task, cursor, renderState); }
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

async function runMcpHost(): Promise<void> {
  const rawUrl = process.env.ECHORA_MCP_URL?.trim() ?? '';
  const parsedUrl = mcpHostUrlSchema.safeParse(rawUrl);
  if (!parsedUrl.success) {
    throw new Error('ECHORA_MCP_URL must be a local HTTP MCP endpoint URL');
  }
  const token = process.env.ECHORA_MCP_TOKEN?.trim() ?? '';
  if (!token) {
    throw new Error('ECHORA_MCP_TOKEN is required');
  }

  const stdio = new StdioServerTransport(process.stdin, process.stdout);
  const http = new StreamableHTTPClientTransport(new URL(parsedUrl.data), {
    requestInit: {
      headers: {
        authorization: `Bearer ${token}`,
      },
    },
  });

  let closed = false;
  let initialized = false;
  let initPromise: Promise<void> | null = null;
  let inFlightCount = 0;
  let stdinEnded = false;
  let resolveDone!: () => void;
  const done = new Promise<void>(resolveDoneFn => { resolveDone = resolveDoneFn; });

  const closeBridge = async (immediate: boolean) => {
    if (closed) return;
    if (!immediate && inFlightCount > 0) return;
    closed = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.stdin.off('end', onStdinEnd);
    process.stdin.off('close', onStdinClose);
    await http.terminateSession().catch(() => undefined);
    await Promise.allSettled([
      http.close().catch(() => undefined),
      stdio.close().catch(() => undefined),
    ]);
    resolveDone();
  };

  const onSignal = () => {
    void closeBridge(true);
  };
  const onStdinEnd = () => {
    stdinEnded = true;
    void closeBridge(false);
  };
  const onStdinClose = () => {
    stdinEnded = true;
    void closeBridge(false);
  };

  http.onmessage = (message) => {
    if (closed) return;
    void stdio.send(message).catch((error) => {
      console.error(errorMessage(error));
    });
  };
  http.onerror = (error) => {
    if (!closed) console.error(errorMessage(error));
  };
  http.onclose = () => {
    void closeBridge(true);
  };

  stdio.onerror = (error) => {
    if (!closed) console.error(errorMessage(error));
  };
  stdio.onclose = () => {
    void closeBridge(true);
  };

  stdio.onmessage = (message) => {
    if (closed) return;
    inFlightCount += 1;
    const handle = async () => {
      try {
        if (isInitializeRequest(message)) {
          const currentInit = (async () => {
            await http.send(message);
            initialized = true;
          })();
          initPromise = currentInit;
          await currentInit;
          return;
        }
        if (initPromise && !initialized) {
          await initPromise;
        }
        await http.send(message);
      } catch (error) {
        if (isJSONRPCRequest(message) && !closed) {
          await stdio.send({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32000,
              message: errorMessage(error),
            },
          }).catch((sendErr) => console.error(errorMessage(sendErr)));
        } else if (!closed) {
          console.error(errorMessage(error));
        }
      } finally {
        inFlightCount -= 1;
        if (stdinEnded && inFlightCount === 0) {
          void closeBridge(true);
        }
      }
    };
    void handle();
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.stdin.once('end', onStdinEnd);
  process.stdin.once('close', onStdinClose);

  await http.start();
  await stdio.start();
  await done;
}

async function main(): Promise<void> {
  const options = parseOptions();
  const { values, positionals, endpointPath } = options;
  const command = positionals[0] ?? 'serve';
  if (values.help) {
    console.log([
      'echora serve [--port 0] [--data-dir PATH] [--agent-dir PATH]',
      'echora local --cwd PATH [--harness pi|codex|claude-code|antigravity] [--provider NAME --model ID] [--prompt TEXT]',
      'echora local --session ID [--prompt TEXT]',
      'echora mcp-host',
      'echora status | list | stop [--data-dir PATH]',
    ].join('\n'));
    return;
  }
  if (positionals.length > 1) throw new Error('Unexpected positional arguments');
  if (command === 'serve') return serve(options);
  if (command === 'local') return local(options);
  if (command === 'mcp-host') return runMcpHost();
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

function isCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  void main().catch((error) => {
    console.error(errorMessage(error));
    if (process.send && process.connected && (error as NodeJS.ErrnoException).code === 'ELOCKED') {
      process.send({ type: 'startup_failed', code: 'ELOCKED' });
    }
    process.exitCode = 1;
  });
}
