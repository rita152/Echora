import Fastify from 'fastify';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve, join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as yieldToServer } from 'node:timers/promises';
import { z, ZodError } from 'zod';
import { Store } from './store.js';
import { Runtime } from './runtime.js';
import { defaultContinuePrompt, thinkingLevelSchema, type EventRecord } from './domain.js';
import { HttpError, errorMessage } from './errors.js';
import { acquireServerLock } from './server-lock.js';
import { resolveExistingDirectory, workspaceDiff, workspaceFile, workspaceSearch, workspaceSummary, workspaceTree, workspaceSave } from './workspace.js';
import { Terminals } from './terminal.js';
import { Accounts } from './account.js';
import { ConversationProjector, updatesConversationList, type ConversationHistory } from './conversation.js';
import { SERVER_API_VERSION } from './server-protocol.js';

async function installedSdkVersion(): Promise<string> {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  const metadata = JSON.parse(await readFile(join(dirname(entry), '..', 'package.json'), 'utf8')) as unknown;
  return z.object({ version: z.string().min(1) }).parse(metadata).version;
}

const identifier = z.string().min(1).max(200);
const client = z.object({ clientId: identifier });
const cursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const workspaceCwdSchema = z.string().min(1).max(32_768)
  .refine(path => isAbsolute(path) && !path.includes('\0'), 'cwd must be an absolute local directory');
const workspaceInput = z.object({ cwd: workspaceCwdSchema });
const workspaceTreeQuery = z.object({ path: z.string().max(32_768).default('') });
const workspaceFileQuery = z.object({ path: z.string().min(1).max(32_768) });
const workspaceSearchQuery = z.object({ q: z.string().max(200).default('') });
const workspaceSaveBody = z.object({
  path: z.string().min(1).max(32_768),
  content: z.string().max(2 * 1024 * 1024),
  expectedContent: z.string().max(2 * 1024 * 1024),
});
async function parseWorkspaceDirectory(cwd: string): Promise<string> {
  return resolveExistingDirectory(cwd, cause => {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return new HttpError(404, 'Workspace directory not found');
    if (code === 'ENOTDIR') return new HttpError(400, 'cwd must be a directory');
    if (code === 'EACCES' || code === 'EPERM') return new HttpError(403, 'Cannot read workspace directory');
    if (code === 'ELOOP') return new HttpError(400, 'Workspace directory contains a symbolic link loop');
    if (code === 'ENAMETOOLONG') return new HttpError(400, 'Workspace directory path is too long');
    return cause;
  });
}
const sessionInput = z.object({
  cwd: workspaceCwdSchema,
  model: z.object({ provider: identifier, modelId: identifier }).optional(),
  thinkingLevel: thinkingLevelSchema.optional(),
  explicitModel: z.boolean().optional(),
  title: z.string().trim().min(1).max(200).default('新会话'),
  kind: z.enum(['orchestrator', 'side_chat', 'worker']).default('orchestrator'),
  parentSessionId: z.uuid().nullable().default(null),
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
  const terminals = new Terminals(store, event => { runtime.events.emit(event.sessionId, event); });
  const accounts = new Accounts(resolve(options.agentDir));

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

  app.get('/health', async () => ({
    status: 'ok', apiVersion: SERVER_API_VERSION, mode: 'local', sdk: '@earendil-works/pi-coding-agent', sdkVersion,
  }));
  app.get('/account', async () => accounts.snapshot());
  app.post('/account/login', async () => accounts.startLogin());
  app.post('/account/login/cancel', async request => {
    const input = z.object({ id: z.uuid() }).strict().parse(request.body);
    return accounts.cancelLogin(input.id);
  });
  app.post('/account/login/respond', async request => {
    const input = z.object({ id: z.uuid(), promptId: z.uuid(), value: z.string().trim().min(1).max(16_384) }).strict().parse(request.body);
    return accounts.respond(input.id, input.promptId, input.value);
  });
  app.post('/account/logout', async () => accounts.logout());
  app.post('/shutdown', async (_request, reply) => {
    reply.send({ status: 'shutting_down' });
    setImmediate(() => { void app.close().catch((error) => app.log.error(error)); });
  });
  app.get('/models', async () => runtime.listModels());
  app.post('/sessions', async (request, reply) => {
    const input = sessionInput.parse(request.body);
    const session = await runtime.createSession(input.cwd, input.model ?? null, {
      title: input.title, kind: input.kind, parentSessionId: input.parentSessionId,
    }, {
      thinkingLevel: input.thinkingLevel,
      modelOverride: input.explicitModel === true ? input.model ?? null : null,
    });
    return reply.code(201).send(session);
  });
  app.get('/sessions', async () => store.listSessions());
  app.get('/sessions/search', async request => {
    const input = z.object({ q: z.string().max(1_000).default('') }).strict().parse(request.query);
    return store.searchSessions(input.q);
  });
  app.get('/workspace/search', async request => {
    const input = workspaceInput.extend(workspaceSearchQuery.shape).strict().parse(request.query);
    return workspaceSearch(await parseWorkspaceDirectory(input.cwd), input.q);
  });
  app.get('/workspace/tree', async request => {
    const input = workspaceInput.extend(workspaceTreeQuery.shape).strict().parse(request.query);
    return workspaceTree(await parseWorkspaceDirectory(input.cwd), input.path);
  });
  app.get('/workspace/summary', async request => {
    const input = workspaceInput.strict().parse(request.query);
    return workspaceSummary(await parseWorkspaceDirectory(input.cwd));
  });
  app.get('/workspace/file', async request => {
    const input = workspaceInput.extend(workspaceFileQuery.shape).strict().parse(request.query);
    return workspaceFile(await parseWorkspaceDirectory(input.cwd), input.path);
  });
  app.patch('/workspace/file', { bodyLimit: 12 * 1024 * 1024 }, async request => {
    const input = workspaceInput.extend(workspaceSaveBody.shape).strict().parse(request.body);
    return workspaceSave(await parseWorkspaceDirectory(input.cwd), input.path, input.content, input.expectedContent);
  });
  app.patch<{ Params: { id: string } }>('/sessions/:id/workspace/file', { bodyLimit: 12 * 1024 * 1024 }, async request => {
    const session = runtime.getSession(request.params.id);
    if (session.kind === 'worker') throw new HttpError(403, 'Worker workspace is read-only');
    const input = workspaceSaveBody.strict().parse(request.body);
    return workspaceSave(session.cwd, input.path, input.content, input.expectedContent);
  });
  app.post<{ Params: { id: string } }>('/sessions/:id/delete', async request => {
    return { deletedIds: await runtime.deleteSession(request.params.id, sessionId => terminals.stopSession(sessionId)) };
  });
  app.patch<{ Params: { id: string } }>('/sessions/:id', async request => {
    const input = z.object({ title: z.string().trim().min(1).max(200) }).strict().parse(request.body);
    return runtime.renameSession(request.params.id, input.title);
  });
  app.patch<{ Params: { id: string } }>('/sessions/:id/model', async request => {
    const input = z.object({
      provider: identifier,
      modelId: identifier,
      thinkingLevel: thinkingLevelSchema.optional(),
      explicit: z.boolean().default(true),
    }).strict().parse(request.body);
    return runtime.setSessionModel(
      request.params.id,
      { provider: input.provider, modelId: input.modelId },
      input.thinkingLevel,
      input.explicit,
    );
  });
  app.get<{ Params: { id: string } }>('/sessions/:id', async (request) => {
    const snapshot = await runtime.snapshot(request.params.id);
    return { session: runtime.getSession(request.params.id), runtime: snapshot, lastEventId: store.latestEventId(request.params.id) };
  });
  app.post<{ Params: { id: string } }>('/sessions/:id/prompts', { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const input = client.extend({
      text: z.string().trim().min(1).max(1_000_000),
      images: z.array(z.object({
        type: z.literal('image'),
        data: z.string().min(1),
        mimeType: z.string().regex(/^image\/(?:png|jpeg|webp|gif)$/),
      }).strict()).max(8).default([]),
    }).strict().parse(request.body);
    return reply.code(202).send(runtime.submit(
      request.params.id,
      input.clientId,
      'prompt',
      input.text,
      input.images,
    ));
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
  app.get('/tasks', async () => store.listTaskSummaries());
  app.post<{ Params: { id: string } }>('/sessions/:id/handoff', async (request, reply) => {
    const input = client.extend({ text: z.string().trim().min(1).max(1_000_000) }).strict().parse(request.body);
    return reply.code(202).send(runtime.handoff(request.params.id, input.clientId, input.text));
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/tree', async request => {
    const session = runtime.getSession(request.params.id);
    const input = workspaceTreeQuery.strict().parse(request.query);
    return workspaceTree(session.cwd, input.path);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/summary', async request => {
    const session = runtime.getSession(request.params.id);
    return workspaceSummary(session.cwd);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/file', async request => {
    const session = runtime.getSession(request.params.id);
    const input = workspaceFileQuery.strict().parse(request.query);
    return workspaceFile(session.cwd, input.path);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/search', async request => {
    const session = runtime.getSession(request.params.id);
    const input = workspaceSearchQuery.strict().parse(request.query);
    return workspaceSearch(session.cwd, input.q);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/diff', async request => {
    const session = runtime.getSession(request.params.id);
    const input = z.object({ scope: z.enum(['uncommitted', 'unstaged', 'staged']).default('uncommitted') }).strict().parse(request.query);
    return workspaceDiff(session.cwd, input.scope);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/terminal', async request => {
    runtime.getSession(request.params.id);
    return store.listTerminals(request.params.id);
  });
  app.post<{ Params: { id: string } }>('/sessions/:id/terminal', async (request, reply) => {
    const session = runtime.getSession(request.params.id);
    if (session.kind === 'worker') throw new HttpError(403, 'Worker sessions are read-only');
    const input = z.object({
      command: z.string().trim().min(1).max(16_000).refine(command => !command.includes('\0'), 'command cannot contain null bytes'),
    }).strict().parse(request.body);
    return reply.code(202).send(terminals.start(session.id, session.cwd, input.command));
  });
  app.post<{ Params: { id: string; terminalId: string } }>('/sessions/:id/terminal/:terminalId/stop', async request => {
    const session = runtime.getSession(request.params.id);
    if (session.kind === 'worker') throw new HttpError(403, 'Worker sessions are read-only');
    return terminals.stop(session.id, request.params.terminalId);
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

  app.get<{ Params: { id: string } }>('/sessions/:id/conversation', async (request): Promise<ConversationHistory> => {
    const sessionId = request.params.id;
    runtime.getSession(sessionId);
    // Replay a fixed prefix so a busy session cannot extend the history request.
    const cursor = store.latestEventId(sessionId);
    const checkpoint = store.getConversationCheckpoint(sessionId);
    if (checkpoint?.cursor === cursor) return checkpoint;
    const projector = new ConversationProjector(checkpoint);
    let after = checkpoint?.cursor ?? 0;
    let lastListUpdateId = checkpoint?.lastListUpdateId ?? null;
    while (after < cursor) {
      const batch = store.listConversationEvents(sessionId, after, cursor);
      for (const event of batch.events) {
        projector.apply(event);
        if (updatesConversationList(event)) lastListUpdateId = event.id;
      }
      after = batch.cursor;
      if (after < cursor) await yieldToServer();
    }
    runtime.getSession(sessionId);
    const history = { ...projector.snapshot(), cursor, lastListUpdateId };
    store.saveConversationCheckpoint(sessionId, history);
    return history;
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
    await Promise.all([accounts.close(), terminals.close(), runtime.close()]);
  });
  app.addHook('onClose', async () => {
    try { store.close(); }
    finally { await release(); }
  });
  runtime.start();
  return { app, store, runtime, token };
}
