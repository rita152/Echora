import Fastify from 'fastify';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z, ZodError } from 'zod';
import { Store } from './store.js';
import { Runtime } from './runtime.js';
import { defaultContinuePrompt, type EventRecord } from './domain.js';
import { HttpError, errorMessage } from './errors.js';
import { acquireServerLock } from './server-lock.js';

async function installedSdkVersion(): Promise<string> {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  const metadata = JSON.parse(await readFile(join(dirname(entry), '..', 'package.json'), 'utf8')) as unknown;
  return z.object({ version: z.string().min(1) }).parse(metadata).version;
}

const identifier = z.string().min(1).max(200);
const client = z.object({ clientId: identifier });
const cursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const sessionInput = z.object({
  cwd: z.string().min(1).max(32_768),
  model: z.object({ provider: identifier, modelId: identifier }).optional(),
}).strict();

export interface ServerOptions {
  dataDir: string;
  agentDir: string;
  token?: string;
  logger?: boolean;
}

export async function createServer(options: ServerOptions) {
  const dataDir = resolve(options.dataDir);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const sdkVersion = await installedSdkVersion();
  const release = acquireServerLock(dataDir);
  let store: Store;
  try { store = new Store(join(dataDir, 'server.sqlite')); }
  catch (error) { await release(); throw error; }
  const token = options.token ?? randomBytes(32).toString('hex');
  if (token.length < 32) {
    store.close();
    await release();
    throw new Error('Server token must contain at least 32 characters');
  }
  const runtime = new Runtime(store, dataDir, resolve(options.agentDir));
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 4 * 1024 * 1024, requestTimeout: 30_000 });
  const streams = new Set<() => void>();

  app.addHook('onRequest', async (request) => {
    // Local HTTP is a privileged API: browser origins and arbitrary Host values cannot invoke it.
    if (request.headers.origin) throw new HttpError(403, 'Browser origins are not allowed');
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(request.headers.host ?? '')) {
      throw new HttpError(403, 'Only localhost requests are allowed');
    }
    if (request.url === '/health') return;
    const authorization = request.headers.authorization ?? '';
    const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const actualBytes = Buffer.from(supplied);
    const expectedBytes = Buffer.from(token);
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
      throw new HttpError(401, 'A valid server bearer token is required');
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') });
    const statusCode = error instanceof HttpError ? error.statusCode : (error as { statusCode?: number }).statusCode ?? 500;
    if (statusCode >= 500) request.log.error(error);
    return reply.code(statusCode).send({ error: errorMessage(error) });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Route not found' }));

  app.get('/health', async () => ({ status: 'ok', mode: 'local', sdk: '@earendil-works/pi-coding-agent', sdkVersion }));
  app.post('/shutdown', async (_request, reply) => {
    reply.send({ status: 'shutting_down' });
    setImmediate(() => { void app.close().catch((error) => app.log.error(error)); });
  });
  app.post('/sessions', async (request, reply) => {
    const input = sessionInput.parse(request.body);
    const session = await runtime.createSession(input.cwd, input.model ?? null);
    return reply.code(201).send(session);
  });
  app.get('/sessions', async () => store.listSessions());
  app.get<{ Params: { id: string } }>('/sessions/:id', async (request) => {
    const snapshot = await runtime.snapshot(request.params.id);
    return { session: runtime.getSession(request.params.id), runtime: snapshot, lastEventId: store.latestEventId(request.params.id) };
  });
  app.post<{ Params: { id: string } }>('/sessions/:id/prompts', async (request, reply) => {
    const input = client.extend({ text: z.string().trim().min(1).max(1_000_000) }).strict().parse(request.body);
    return reply.code(202).send(runtime.submit(request.params.id, input.clientId, 'prompt', input.text));
  });
  app.post<{ Params: { id: string } }>('/sessions/:id/continue', async (request, reply) => {
    const input = client.extend({ text: z.string().trim().min(1).max(1_000_000).optional() }).strict().parse(request.body);
    return reply.code(202).send(runtime.submit(request.params.id, input.clientId, 'continue', input.text ?? defaultContinuePrompt));
  });
  app.post<{ Params: { id: string } }>('/sessions/:id/compact', async (request, reply) => {
    const input = client.extend({ instructions: z.string().max(100_000).optional() }).strict().parse(request.body);
    return reply.code(202).send(runtime.submit(request.params.id, input.clientId, 'compact', input.instructions ?? ''));
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/tasks', async (request) => {
    runtime.getSession(request.params.id);
    return store.listTasks(request.params.id);
  });
  app.get<{ Params: { id: string } }>('/tasks/:id', async (request) => {
    const task = store.getTask(request.params.id);
    if (!task) throw new HttpError(404, 'Task not found');
    return task;
  });
  app.post<{ Params: { id: string } }>('/tasks/:id/abort', async (request) => runtime.abort(request.params.id));
  app.get<{ Params: { id: string } }>('/sessions/:id/events', async (request) => {
    runtime.getSession(request.params.id);
    const input = z.object({ after: cursor.default(0), limit: z.coerce.number().int().min(1).max(1000).default(500) }).strict().parse(request.query);
    return store.listEvents(request.params.id, input.after, input.limit);
  });

  app.get<{ Params: { id: string } }>('/sessions/:id/events/stream', async (request, reply) => {
    const sessionId = request.params.id;
    runtime.getSession(sessionId);
    const query = z.object({ after: cursor.optional() }).strict().parse(request.query);
    let after = query.after ?? cursor.parse(request.headers['last-event-id'] ?? 0);
    reply.hijack();
    const output = reply.raw;
    output.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    output.write(': connected\n\n');
    let closed = false;
    let scheduled = false;
    const writeEvent = (event: EventRecord): boolean => {
      const writable = output.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      after = event.id;
      return writable;
    };
    const pump = (event?: EventRecord) => {
      if (closed || output.writableNeedDrain) return;
      // A listener receives the committed event; write it directly when it is
      // the next cursor value instead of re-reading SQLite for every token.
      if (event && event.id === after + 1) {
        writeEvent(event);
        return;
      }
      const batch = store.listEvents(sessionId, after, 100);
      for (const saved of batch) {
        if (!writeEvent(saved)) return;
      }
      if (batch.length === 100 && !scheduled) {
        scheduled = true;
        setImmediate(() => { scheduled = false; pump(); });
      }
    };
    const heartbeat = setInterval(() => {
      if (!output.writableNeedDrain) output.write(': heartbeat\n\n');
    }, 15_000);
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      runtime.events.off(sessionId, pump);
      output.off('drain', pump);
      streams.delete(close);
      output.end();
    };
    output.on('close', close);
    output.on('drain', pump);
    streams.add(close);
    runtime.events.on(sessionId, pump);
    pump();
  });

  app.get('/usage', async (request) => {
    const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
    const query = z.object({ clientId: identifier, from: date.optional(), to: date.optional() }).strict().parse(request.query);
    if (query.from && query.to && query.from > query.to) throw new HttpError(400, 'from must be before to');
    return store.usageSummary(query);
  });

  app.addHook('preClose', async () => {
    for (const close of streams) close();
    await runtime.close();
  });
  app.addHook('onClose', async () => {
    try { store.close(); }
    finally { await release(); }
  });
  runtime.start();
  return { app, store, runtime, token };
}
