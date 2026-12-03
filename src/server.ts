import Fastify, { type FastifyReply } from 'fastify';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { resolve, join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setImmediate as yieldToServer } from 'node:timers/promises';
import { z, ZodError } from 'zod';
import { Store } from './store.js';
import { Runtime } from './runtime.js';
import {
  agentHarnessIdSchema,
  agentInteractionResponseSchema,
  boardColumnSchema,
  boardGitHubSourceSchema,
  boardPrioritySchema,
  customHarnessScopeSchema,
  customMcpExposureSchema,
  customMcpTransportSchema,
  customResourceScopeSchema,
  defaultContinuePrompt,
  draftTaskConfigSchema,
  fileReferenceSchema,
  imageAnnotationSchema,
  imageCommentSchema,
  imageDeviceMetadataSchema,
  imageSourceOriginSchema,
  imageWorktreeMetadataSchema,
  scheduleRuleSchema,
  scheduledTaskModeSchema,
  scheduledTaskSourceSchema,
  scheduledTaskStatusSchema,
  thinkingLevelInputSchema,
  thinkingLevelSchema,
  usageAgentRoleSchema,
  worktreeSyncStrategySchema,
  type DeviceDescriptor,
  type EventRecord,
} from './domain.js';
import type { DriverRegistry } from './drivers/registry.js';
import type { HarnessRegistry } from './harness-registry.js';
import { BoardService } from './board.js';
import { HttpError, errorMessage } from './errors.js';
import { acquireServerLock } from './server-lock.js';
import {
  assertDeviceDirectoryAccess,
  resolveWorkspaceTargetDirectory,
  workspaceDiff,
  workspaceFile,
  workspaceFileWithMetadata,
  workspaceSearch,
  workspaceSummary,
  workspaceTree,
  workspaceSave,
  workspaceWorktrees,
  type ServerDevicePolicy,
} from './workspace.js';
import { ImageAssetService } from './image-assets.js';
import { Terminals } from './terminal.js';
import { Accounts } from './account.js';
import { ConversationProjector, updatesConversationList, type ConversationHistory } from './conversation.js';
import { GitHubClient } from './github-client.js';
import { GitHubCredentials } from './github-credentials.js';
import { GitHubSyncService } from './github-sync.js';
import { SchedulerService } from './scheduler.js';
import { WorktreeService } from './worktree.js';
import { CustomResourceService } from './custom.js';
import { McpHostBridge } from './mcp-host.js';
import { SERVER_API_VERSION } from './server-protocol.js';

function resolveMcpHostStdioLaunch(): {
  command: string;
  args: string[];
  extraEnv: Record<string, string>;
} {
  const isTs = import.meta.url.endsWith('.ts');
  const cliPath = fileURLToPath(new URL(`./cli.${isTs ? 'ts' : 'js'}`, import.meta.url));
  const args: string[] = [];
  if (isTs) {
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    args.push('--import', loader);
  }
  args.push(cliPath, 'mcp-host');
  const extraEnv: Record<string, string> = {};
  if (process.versions.electron) {
    extraEnv.ELECTRON_RUN_AS_NODE = '1';
  }
  return {
    command: process.execPath,
    args,
    extraEnv,
  };
}

async function installedSdkVersion(): Promise<string> {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  const metadata = JSON.parse(await readFile(join(dirname(entry), '..', 'package.json'), 'utf8')) as unknown;
  return z.object({ version: z.string().min(1) }).parse(metadata).version;
}

const identifier = z.string().min(1).max(200);
const client = z.object({ clientId: identifier });
const cursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const booleanQueryFlag = z.enum(['0', '1', 'true', 'false']);
const parseBooleanFlag = (value?: string): boolean => value === '1' || value === 'true';
const isoDateQuery = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
const modelSelectionSchema = z.object({ provider: identifier, modelId: identifier });
const sseHeaders = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;
const workspaceCwdSchema = z.string().min(1).max(32_768)
  .refine(path => isAbsolute(path) && !path.includes('\0'), 'cwd must be an absolute local directory');
const deviceIdSchema = z.string().min(1).max(200);
const assetIdSchema = z.string().regex(/^(?!\.\.?$)[A-Za-z0-9._-]{1,200}$/, 'Invalid image asset id');
const promptImageSchema = z.object({
  type: z.literal('image'),
  data: z.string().min(1),
  mimeType: z.string().regex(/^image\/(?:png|jpeg|webp|gif)$/),
  assetId: assetIdSchema.optional(),
}).strict();
const workspaceInput = z.object({ cwd: workspaceCwdSchema, deviceId: deviceIdSchema.optional() });
const workspaceTreeQuery = z.object({
  path: z.string().max(32_768).default(''),
  worktree: workspaceCwdSchema.optional(),
  deviceId: deviceIdSchema.optional(),
});
const workspaceFileQuery = z.object({
  path: z.string().min(1).max(32_768),
  includeMetadata: booleanQueryFlag.optional(),
  startLine: z.coerce.number().int().positive().max(1_000_000).optional(),
  endLine: z.coerce.number().int().positive().max(1_000_000).optional(),
  worktree: workspaceCwdSchema.optional(),
  deviceId: deviceIdSchema.optional(),
});
const workspaceSearchQuery = z.object({
  q: z.string().max(200).default(''),
  worktree: workspaceCwdSchema.optional(),
  deviceId: deviceIdSchema.optional(),
});
const workspaceCommandsQuery = z.object({
  worktree: workspaceCwdSchema.optional(),
  harness: agentHarnessIdSchema.optional(),
  deviceId: deviceIdSchema.optional(),
});
const workspaceSaveBody = z.object({
  path: z.string().min(1).max(32_768),
  content: z.string().max(2 * 1024 * 1024),
  expectedContent: z.string().max(2 * 1024 * 1024),
});
const partialImageMetadataSchema = z.object({
  origin: imageSourceOriginSchema.optional(),
  device: imageDeviceMetadataSchema.optional(),
  cwd: z.string().max(32_768).nullable().optional(),
  worktree: imageWorktreeMetadataSchema.nullable().optional(),
  path: z.string().max(32_768).nullable().optional(),
  sourceUrl: z.string().max(32_768).nullable().optional(),
}).strict();
const saveImageAssetBody = z.object({
  id: assetIdSchema.optional(),
  lookupKey: z.string().min(1).max(1000).nullable().optional(),
  sessionId: z.uuid().nullable().optional(),
  name: z.string().trim().min(1).max(500),
  originalDataUrl: z.string().min(1).max(64 * 1024 * 1024),
  compositeDataUrl: z.string().min(1).max(64 * 1024 * 1024).optional(),
  annotations: z.array(imageAnnotationSchema).max(5_000).default([]),
  comments: z.array(imageCommentSchema).max(1_000).default([]),
  metadata: partialImageMetadataSchema.optional(),
  deviceId: deviceIdSchema.optional(),
}).strict();
const patchImageAssetBody = z.object({
  sessionId: z.uuid().nullable().optional(),
  name: z.string().trim().min(1).max(500).optional(),
  compositeDataUrl: z.string().min(1).max(64 * 1024 * 1024).optional(),
  annotations: z.array(imageAnnotationSchema).max(5_000),
  comments: z.array(imageCommentSchema).max(1_000),
  metadata: partialImageMetadataSchema.optional(),
  deviceId: deviceIdSchema.optional(),
}).strict();

function mapWorkspaceDirectoryError(cause: unknown): unknown {
  const code = (cause as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return new HttpError(404, 'Workspace directory not found');
  if (code === 'ENOTDIR') return new HttpError(400, 'cwd must be a directory');
  if (code === 'EACCES' || code === 'EPERM') return new HttpError(403, 'Cannot read workspace directory');
  if (code === 'ELOOP') return new HttpError(400, 'Workspace directory contains a symbolic link loop');
  if (code === 'ENAMETOOLONG') return new HttpError(400, 'Workspace directory path is too long');
  return cause;
}

function mapSessionDirectoryError(cause: unknown): unknown {
  const code = (cause as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') {
    return new HttpError(400, `Cannot open cwd: ${errorMessage(cause)}`);
  }
  if (code === 'ELOOP' || code === 'ENAMETOOLONG') return mapWorkspaceDirectoryError(cause);
  return cause;
}
const sessionInput = z.object({
  cwd: workspaceCwdSchema,
  deviceId: deviceIdSchema.optional(),
  harness: agentHarnessIdSchema.optional(),
  harnessConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  model: modelSelectionSchema.optional(),
  thinkingLevel: thinkingLevelInputSchema.optional(),
  explicitModel: z.boolean().optional(),
  title: z.string().trim().min(1).max(200).default('新会话'),
  kind: z.enum(['orchestrator', 'side_chat', 'worker']).default('orchestrator'),
  parentSessionId: z.uuid().nullable().default(null),
  projectId: z.string().max(1000).nullable().optional(),
  worktreeId: z.string().max(200).nullable().optional(),
}).strict();
const scheduleModelSchema = modelSelectionSchema.strict();
const createScheduleBody = z.object({
  title: z.string().trim().max(200).optional(),
  mode: scheduledTaskModeSchema,
  source: scheduledTaskSourceSchema.optional(),
  createdBySessionId: z.uuid().nullable().optional(),
  clientId: identifier,
  sessionId: z.uuid().nullable().optional(),
  projectId: z.string().max(1000).nullable().optional(),
  projectName: z.string().max(500).nullable().optional(),
  initialContext: z.string().max(100_000).nullable().optional(),
  deviceId: deviceIdSchema.optional(),
  deviceName: z.string().max(500).optional(),
  cwd: workspaceCwdSchema.nullable().optional(),
  workspaceMode: z.enum(['local', 'worktree']).optional(),
  worktreeBaseRef: z.string().max(500).nullable().optional(),
  harness: agentHarnessIdSchema.nullable().optional(),
  model: scheduleModelSchema.nullable().optional(),
  thinkingLevel: thinkingLevelInputSchema.nullable().optional(),
  prompt: z.string().trim().min(1).max(1_000_000),
  rule: scheduleRuleSchema.optional(),
  naturalLanguage: z.string().trim().min(1).max(500).nullable().optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  status: z.enum(['active', 'paused']).optional(),
}).strict();
const updateScheduleBody = z.object({
  title: z.string().trim().max(200).optional(),
  mode: scheduledTaskModeSchema.optional(),
  sessionId: z.uuid().nullable().optional(),
  projectId: z.string().max(1000).nullable().optional(),
  projectName: z.string().max(500).nullable().optional(),
  initialContext: z.string().max(100_000).nullable().optional(),
  deviceId: deviceIdSchema.optional(),
  deviceName: z.string().max(500).optional(),
  cwd: workspaceCwdSchema.nullable().optional(),
  workspaceMode: z.enum(['local', 'worktree']).optional(),
  worktreeBaseRef: z.string().max(500).nullable().optional(),
  harness: agentHarnessIdSchema.nullable().optional(),
  model: scheduleModelSchema.nullable().optional(),
  thinkingLevel: thinkingLevelInputSchema.nullable().optional(),
  prompt: z.string().trim().min(1).max(1_000_000).optional(),
  rule: scheduleRuleSchema.optional(),
  naturalLanguage: z.string().trim().min(1).max(500).nullable().optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  status: z.enum(['active', 'paused']).optional(),
}).strict();
const parseScheduleBody = z.object({
  naturalLanguage: z.string().trim().min(1).max(500).optional(),
  rule: scheduleRuleSchema.optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
}).strict();

export interface ServerOptions {
  dataDir: string;
  agentDir: string;
  token?: string;
  logger?: boolean;
  githubApiBaseUrl?: string;
  githubPollIntervalMs?: number;
  device?: Partial<ServerDevicePolicy>;
  driverRegistry?: DriverRegistry;
  harnessRegistry?: HarnessRegistry;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  mcpTokenTtlMs?: number;
  mcpNow?: () => number;
  mcpBaseUrl?: string;
}

export async function createServer(options: ServerOptions) {
  const dataDir = resolve(options.dataDir);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const serverDevice: ServerDevicePolicy = {
    id: options.device?.id ?? 'local',
    name: options.device?.name ?? hostname(),
    platform: options.device?.platform ?? process.platform,
    mode: options.device?.mode ?? 'local',
    ...(options.device?.allowedRoots ? { allowedRoots: options.device.allowedRoots } : {}),
  };
  const serverDeviceInfo: DeviceDescriptor = {
    id: serverDevice.id,
    name: serverDevice.name,
    platform: serverDevice.platform,
    mode: serverDevice.mode,
  };
  const parseWorkspaceDirectory = (cwd: string, requestedDeviceId?: string, worktree?: string) =>
    worktree
      ? resolveWorkspaceTargetDirectory(cwd, worktree, serverDevice, requestedDeviceId, mapWorkspaceDirectoryError)
      : assertDeviceDirectoryAccess(cwd, serverDevice, requestedDeviceId, mapWorkspaceDirectoryError);
  const readWorkspaceFileEntry = (
    directory: string,
    input: Pick<z.infer<typeof workspaceFileQuery>, 'path' | 'includeMetadata' | 'startLine' | 'endLine'>,
  ) => {
    const includeMetadata = parseBooleanFlag(input.includeMetadata);
    const hasLineRange = input.startLine !== undefined || input.endLine !== undefined;
    return includeMetadata || hasLineRange
      ? workspaceFileWithMetadata(directory, input.path, serverDevice, 'workspace', {
          startLine: input.startLine,
          endLine: input.endLine,
          includeMetadata,
        })
      : workspaceFile(directory, input.path);
  };
  const sdkVersion = await installedSdkVersion();
  const release = acquireServerLock(dataDir);
  let store: Store;
  try { store = new Store(join(dataDir, 'server.sqlite')); }
  catch (error) { release(); throw error; }
  const token = options.token ?? randomBytes(32).toString('hex');
  if (token.length < 32) {
    store.close();
    release();
    throw new Error('Server token must contain at least 32 characters');
  }
  const runtime = new Runtime(store, dataDir, resolve(options.agentDir), {
    id: serverDevice.id,
    name: serverDevice.name,
  }, {
    driverRegistry: options.driverRegistry,
    harnessRegistry: options.harnessRegistry,
    homedir: options.homedir,
    env: options.env,
  });
  const imageAssets = new ImageAssetService(store, dataDir, serverDevice);
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 4 * 1024 * 1024, requestTimeout: 30_000, forceCloseConnections: true });
  const streams = new Set<() => void>();
  const attachEventStream = (reply: FastifyReply, emitter: EventEmitter): void => {
    reply.hijack();
    const output = reply.raw;
    output.writeHead(200, sseHeaders);
    output.write(': connected\n\n');
    let closed = false;
    const onEvent = (event: { id: number; type: string }) => {
      if (closed) return;
      output.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const heartbeat = setInterval(() => {
      if (!closed && !output.writableNeedDrain) output.write(': heartbeat\n\n');
    }, 15_000);
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      emitter.off('event', onEvent);
      streams.delete(close);
      output.end();
    };
    output.on('close', close);
    streams.add(close);
    emitter.on('event', onEvent);
  };
  const terminals = new Terminals(store, event => { runtime.events.emit(event.sessionId, event); });
  const accounts = new Accounts(resolve(options.agentDir), {
    device: serverDeviceInfo,
    onCredentialsChanged: async (providerId) => {
      await runtime.refreshModels(providerId);
      await runtime.recycleIdleWorkers();
    },
  });
  const githubCredentials = new GitHubCredentials(dataDir);
  const githubClient = new GitHubClient(githubCredentials, {
    apiBaseUrlOverride: options.githubApiBaseUrl ?? process.env.ECHORA_GITHUB_API_URL ?? null,
  });
  const envPollMs = process.env.ECHORA_GITHUB_POLL_MS ? Number(process.env.ECHORA_GITHUB_POLL_MS) : undefined;
  const githubSync = new GitHubSyncService(store, runtime, githubCredentials, githubClient, {
    pollIntervalMs: options.githubPollIntervalMs
      ?? (envPollMs !== undefined && Number.isFinite(envPollMs) ? envPollMs : undefined),
    device: serverDeviceInfo,
  });
  const worktrees = new WorktreeService(store, runtime, {
    dataDir,
    device: serverDevice,
  });
  const scheduler = new SchedulerService(store, runtime, {
    device: serverDevice,
    worktreeService: worktrees,
  });
  const board = new BoardService(store, runtime, worktrees, githubSync, imageAssets, serverDevice);
  const customResources = new CustomResourceService({
    agentDir: resolve(options.agentDir),
    device: serverDevice,
    homedir: options.homedir,
    env: options.env,
    onConfigChanged: async (affectedCwd, affectedHarness) => {
      await runtime.recycleIdleWorkers(affectedCwd, affectedHarness);
    },
  });
  runtime.setToolRequestHandler((context, tool, args) => {
    if (tool === 'schedule') {
      return scheduler.handleToolCall({
        callerSessionId: context.sessionId,
        callerSessionKind: context.sessionKind,
        source: 'agent',
        clientId: context.clientId,
      }, args);
    }
    return worktrees.handleWorkerToolCall({
      callerSessionId: context.sessionId,
      callerSessionKind: context.sessionKind,
      clientId: context.clientId,
    }, args);
  });

  const mcpHost = new McpHostBridge({
    browserBridgePath: join(dataDir, 'browser-bridge.json'),
    scheduler,
    worktrees,
    hasSession: id => Boolean(store.getSession(id)),
    resolveClientId: id => runtime.getActiveClientId(id),
    tokenTtlMs: options.mcpTokenTtlMs,
    now: options.mcpNow,
  });

  const resolveMcpHttpUrl = (): string | null => {
    if (options.mcpBaseUrl) {
      return `${options.mcpBaseUrl.replace(/\/+$/, '')}/mcp/host`;
    }
    const address = app.server.address();
    if (!address || typeof address === 'string') return null;
    const host = address.address === '::' || address.address === '0.0.0.0'
      ? '127.0.0.1'
      : address.family === 'IPv6'
        ? `[${address.address}]`
        : address.address;
    return `http://${host}:${address.port}/mcp/host`;
  };

  runtime.setMcpBridgeProvider({
    issueBridgeConfig(sessionId, sessionKind) {
      const url = resolveMcpHttpUrl();
      if (!url) return undefined;
      const issued = mcpHost.issueToken(sessionId, sessionKind);
      const launch = resolveMcpHostStdioLaunch();
      return {
        url,
        token: issued.token,
        expiresAt: issued.expiresAt,
        stdioCommand: launch.command,
        stdioArgs: launch.args,
        stdioEnv: {
          ...launch.extraEnv,
          ECHORA_MCP_URL: url,
          ECHORA_MCP_TOKEN: issued.token,
        },
      };
    },
    revokeToken: (mcpToken) => mcpHost.revokeToken(mcpToken),
    revokeSession: (sessionId) => mcpHost.revokeSession(sessionId),
  });

  app.addHook('onRequest', async (request, reply) => {
    // Local HTTP is a privileged API: browser origins and arbitrary Host values cannot invoke it.
    if (request.headers.origin) throw new HttpError(403, 'Browser origins are not allowed');
    if (serverDevice.mode === 'local' && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(request.headers.host ?? '')) {
      throw new HttpError(403, 'Only localhost requests are allowed');
    }
    const pathname = request.url.split('?', 1)[0];
    if (pathname === '/health') return;
    if (pathname === '/mcp/host') {
      if (!mcpHost.authenticate(request.headers.authorization)) {
        return reply.code(401).send({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message: 'Unauthorized: invalid, expired, or revoked MCP host token',
          },
          id: null,
        });
      }
      return;
    }
    const authorization = request.headers.authorization ?? '';
    const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const actualBytes = Buffer.from(supplied);
    const expectedBytes = Buffer.from(token);
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
      throw new HttpError(401, 'A valid server bearer token is required');
    }
  });

  app.all('/mcp/host', (request, reply) => mcpHost.handleFastifyRequest(request, reply));

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') });
    const statusCode = error instanceof HttpError ? error.statusCode : (error as { statusCode?: number }).statusCode ?? 500;
    if (statusCode >= 500) request.log.error(error);
    return reply.code(statusCode).send({ error: errorMessage(error) });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Route not found' }));

  app.get('/health', async () => ({
    status: 'ok',
    apiVersion: SERVER_API_VERSION,
    mode: serverDevice.mode,
    device: serverDeviceInfo,
    sdk: '@earendil-works/pi-coding-agent',
    sdkVersion,
  }));
  app.get('/account', async () => accounts.snapshot());
  app.post('/account/login', async request => {
    const input = z.object({
      providerId: identifier.optional(),
      profileId: identifier.optional(),
      profileName: z.string().trim().max(120).optional(),
      setAsDefault: z.boolean().optional(),
    }).strict().parse(request.body ?? {});
    return accounts.startLogin(input);
  });
  app.post('/account/login/cancel', async request => {
    const input = z.object({ id: z.uuid() }).strict().parse(request.body);
    return accounts.cancelLogin(input.id);
  });
  app.post('/account/login/respond', async request => {
    const input = z.object({ id: z.uuid(), promptId: z.uuid(), value: z.string().trim().min(1).max(16_384) }).strict().parse(request.body);
    return accounts.respond(input.id, input.promptId, input.value);
  });
  app.post('/account/logout', async request => {
    const input = z.object({
      providerId: identifier.optional(),
      profileId: identifier.optional(),
    }).strict().parse(request.body ?? {});
    return accounts.logout(input);
  });
  app.post('/account/api-key', async request => {
    const input = z.object({
      providerId: identifier,
      name: z.string().trim().max(120).optional(),
      apiKey: z.string().max(16_384).optional(),
      env: z.record(z.string().trim().min(1).max(120), z.string().max(16_384)).optional(),
      profileId: identifier.optional(),
      activate: z.boolean().optional(),
      setAsDefault: z.boolean().optional(),
    }).strict().parse(request.body);
    return accounts.saveApiKey(input);
  });
  app.post('/account/profiles/activate', async request => {
    const input = z.object({
      profileId: identifier,
      setAsDefault: z.boolean().optional(),
    }).strict().parse(request.body);
    return accounts.activateProfile(input.profileId, { setAsDefault: input.setAsDefault });
  });
  app.post('/account/profiles/remove', async request => {
    const input = z.object({
      profileId: identifier.optional(),
      providerId: identifier.optional(),
    }).strict().parse(request.body);
    return accounts.removeProfile(input);
  });
  app.post('/account/default', async request => {
    const input = z.object({
      providerId: identifier.nullable(),
      modelId: identifier.nullable().optional(),
    }).strict().parse(request.body);
    return accounts.setDefaultProvider(input.providerId, input.modelId);
  });
  app.get('/github/accounts', async request => {
    const query = z.object({ host: z.string().trim().min(1).max(253).optional() }).strict().parse(request.query);
    return githubCredentials.snapshot(query.host ? [query.host] : []);
  });
  app.post('/github/accounts/token', async request => {
    const input = z.object({
      host: z.string().trim().min(1).max(253).optional(),
      token: z.string().trim().min(1).max(2048),
      label: z.string().trim().max(120).nullable().optional(),
    }).strict().parse(request.body);
    return githubCredentials.saveToken(input, (host, tokenValue) => githubClient.api.verifyViewer(host, tokenValue));
  });
  app.post('/github/accounts/import-gh', async request => {
    const input = z.object({ host: z.string().trim().min(1).max(253).optional() }).strict().parse(request.body ?? {});
    return githubCredentials.importFromGhCli(input.host, (host, tokenValue) => githubClient.api.verifyViewer(host, tokenValue));
  });
  app.post('/github/accounts/logout', async request => {
    const input = z.object({ host: z.string().trim().min(1).max(253).optional() }).strict().parse(request.body ?? {});
    return githubCredentials.removeToken(input.host);
  });
  app.patch('/github/preferences', async request => {
    const input = z.object({
      transport: z.enum(['auto', 'api', 'gh']).optional(),
      autoRefreshSeconds: z.number().int().min(0).max(3600).optional(),
    }).strict().parse(request.body);
    const snapshot = await githubCredentials.updatePreferences(input);
    githubSync.reschedulePolling();
    return snapshot;
  });
  app.get('/github/inbox', async request => {
    const input = workspaceInput.extend({
      state: z.enum(['open', 'closed', 'all']).optional(),
    }).strict().parse(request.query);
    const inbox = await githubSync.listInbox(await parseWorkspaceDirectory(input.cwd, input.deviceId));
    if (inbox.status === 'ready' && input.state && input.state !== 'all') {
      return {
        ...inbox,
        items: inbox.items.filter(item =>
          input.state === 'open' ? item.state === 'OPEN' : item.state !== 'OPEN'),
      };
    }
    return inbox;
  });
  app.get('/github/pull-request', async request => {
    const input = workspaceInput.extend({ number: z.coerce.number().int().positive() }).strict().parse(request.query);
    return githubSync.getPullRequest(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.number);
  });
  app.get('/github/pull-request/diff', async request => {
    const input = workspaceInput.extend({ number: z.coerce.number().int().positive() }).strict().parse(request.query);
    return githubSync.getPullRequestDiff(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.number);
  });
  app.post('/github/pull-request/action', async request => {
    const input = workspaceInput.extend({
      number: z.number().int().positive(),
      action: z.enum(['merge', 'ready', 'draft', 'close', 'reopen']),
      method: z.enum(['merge', 'squash', 'rebase']).optional(),
    }).strict().parse(request.body);
    await githubSync.applyPullRequestAction(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.number, input.action, input.method);
    return { ok: true };
  });
  app.get('/github/issue', async request => {
    const input = workspaceInput.extend({ number: z.coerce.number().int().positive() }).strict().parse(request.query);
    return githubSync.getIssue(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.number);
  });
  app.post('/github/comment', async request => {
    const input = workspaceInput.extend({
      kind: z.enum(['pullRequest', 'issue']),
      number: z.number().int().positive(),
      body: z.string().trim().min(1).max(100_000),
    }).strict().parse(request.body);
    await githubSync.addComment(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.kind, input.number, input.body);
    return { ok: true };
  });
  app.post('/github/review/submit', async request => {
    const input = workspaceInput.extend({
      number: z.number().int().positive(),
      event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']),
      body: z.string().trim().max(100_000).optional(),
    }).strict().parse(request.body);
    await githubSync.submitReview(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.number, input.event, input.body);
    return { ok: true };
  });
  app.post('/github/review/reply', async request => {
    const input = workspaceInput.extend({
      number: z.number().int().positive(),
      commentId: z.string().trim().min(1).max(500),
      body: z.string().trim().min(1).max(100_000),
    }).strict().parse(request.body);
    await githubSync.replyToReviewComment(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.number, input.commentId, input.body);
    return { ok: true };
  });
  app.post('/github/review/thread', async request => {
    const input = workspaceInput.extend({
      threadId: z.string().trim().min(1).max(500),
      resolved: z.boolean(),
    }).strict().parse(request.body);
    await githubSync.setReviewThreadResolved(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.threadId, input.resolved);
    return { ok: true };
  });
  app.post('/github/review/request', async request => {
    const input = workspaceInput.extend({
      number: z.number().int().positive(),
      reviewers: z.array(z.string().trim().min(1).max(100)).min(1).max(100),
    }).strict().parse(request.body);
    await githubSync.requestReviewers(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.number, input.reviewers);
    return { ok: true };
  });
  app.post('/github/pull-requests', async (request, reply) => {
    const input = workspaceInput.extend({
      title: z.string().trim().min(1).max(500),
      body: z.string().max(100_000).optional(),
      head: z.string().trim().min(1).max(500).optional(),
      base: z.string().trim().min(1).max(500),
      draft: z.boolean().optional(),
      push: z.boolean().optional(),
      sessionId: z.uuid().nullable().optional(),
      worktreeId: z.string().max(200).nullable().optional(),
      boardItemId: z.string().max(200).nullable().optional(),
      closesIssueNumber: z.number().int().positive().nullable().optional(),
      projectId: z.string().max(1000).nullable().optional(),
    }).strict().parse(request.body);
    const directory = await parseWorkspaceDirectory(input.cwd, input.deviceId);
    const created = await githubSync.createPullRequest({
      ...input,
      cwd: directory,
    });
    return reply.code(201).send(created);
  });
  app.post('/github/pull-request/checkout-worktree', async (request, reply) => {
    const input = z.object({
      repoPath: workspaceCwdSchema,
      number: z.number().int().positive(),
      branchName: z.string().trim().min(1).max(500).optional(),
      worktreePath: workspaceCwdSchema.optional(),
      projectId: z.string().max(1000).nullable().optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    const directory = await parseWorkspaceDirectory(input.repoPath, input.deviceId);
    const result = await githubSync.checkoutPullRequestToWorktree(worktrees, {
      repoPath: directory,
      number: input.number,
      branchName: input.branchName,
      worktreePath: input.worktreePath,
      projectId: input.projectId,
    });
    return reply.code(201).send(result);
  });
  app.get('/github/links', async request => {
    const input = workspaceInput.strict().parse(request.query);
    return githubSync.listRepositoryLifecycle(await parseWorkspaceDirectory(input.cwd, input.deviceId));
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/environment', async request => {
    const query = z.object({ refresh: booleanQueryFlag.optional() }).strict().parse(request.query);
    return githubSync.getSessionEnvironment(request.params.id, parseBooleanFlag(query.refresh));
  });
  app.post<{ Params: { id: string } }>('/sessions/:id/github/links', async request => {
    const input = z.object({
      kind: z.enum(['issue', 'pullRequest']).optional(),
      number: z.number().int().positive().optional(),
      urlOrRef: z.string().trim().min(1).max(2048).optional(),
      issueNumber: z.number().int().positive().nullable().optional(),
      issueTitle: z.string().max(1000).nullable().optional(),
      issueUrl: z.string().max(2048).nullable().optional(),
      prNumber: z.number().int().positive().nullable().optional(),
      prTitle: z.string().max(1000).nullable().optional(),
      prUrl: z.string().max(2048).nullable().optional(),
      prHeadRef: z.string().max(500).nullable().optional(),
      prBaseRef: z.string().max(500).nullable().optional(),
      linkSource: z.enum(['manual', 'handoff']).optional(),
    }).strict().parse(request.body);
    return githubSync.linkSessionItem(request.params.id, input);
  });
  app.post<{ Params: { id: string; linkId: string } }>('/sessions/:id/github/links/:linkId/unlink', async request => {
    return githubSync.unlinkSessionItem(request.params.id, request.params.linkId);
  });
  app.post('/shutdown', async (_request, reply) => {
    reply.header('connection', 'close');
    reply.raw.once('finish', () => {
      setImmediate(() => { void app.close().catch((error) => app.log.error(error)); });
    });
    return reply.send({ status: 'shutting_down' });
  });
  const assertMatchingDevice = (requestedDeviceId?: string) => {
    if (requestedDeviceId !== undefined && requestedDeviceId !== serverDevice.id) {
      throw new HttpError(403, `Target device "${requestedDeviceId}" does not match server device "${serverDevice.id}"`);
    }
  };
  app.get('/harnesses', async (request) => {
    const query = z.object({ deviceId: deviceIdSchema.optional() }).strict().parse(request.query);
    assertMatchingDevice(query.deviceId);
    return runtime.harnessRegistry.list();
  });
  app.post<{ Params: { id: string } }>('/harnesses/:id/check', async (request) => {
    const id = agentHarnessIdSchema.parse(request.params.id);
    const input = z.object({
      executablePath: z.string().trim().min(1).max(4096).optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body ?? {});
    assertMatchingDevice(input.deviceId);
    return runtime.harnessRegistry.check(id, { executablePath: input.executablePath });
  });
  app.post<{ Params: { id: string } }>('/harnesses/:id/login', async (request) => {
    const id = agentHarnessIdSchema.parse(request.params.id);
    const input = z.object({
      method: z.enum(['oauth', 'device_code', 'api_key', 'cli']).optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body ?? {});
    assertMatchingDevice(input.deviceId);
    const res = await runtime.harnessRegistry.loginGuide(id, input.method);
    await runtime.recycleIdleWorkers(undefined, id);
    return res;
  });
  app.post<{ Params: { id: string } }>('/harnesses/:id/logout', async (request) => {
    const id = agentHarnessIdSchema.parse(request.params.id);
    const input = z.object({
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body ?? {});
    assertMatchingDevice(input.deviceId);
    const res = await runtime.harnessRegistry.logoutGuide(id);
    await runtime.recycleIdleWorkers(undefined, id);
    return res;
  });
  app.get<{ Params: { id: string } }>('/harnesses/:id/rate-limits', async (request) => {
    const id = agentHarnessIdSchema.parse(request.params.id);
    const query = z.object({ deviceId: deviceIdSchema.optional() }).strict().parse(request.query);
    assertMatchingDevice(query.deviceId);
    const descriptor = await runtime.harnessRegistry.check(id);
    return {
      harness: id,
      rateLimits: descriptor.rateLimits ?? null,
      account: descriptor.account ?? null,
      checkedAt: descriptor.checkedAt,
    };
  });
  app.get('/models', async (request) => {
    const query = z.object({
      harness: agentHarnessIdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    assertMatchingDevice(query.deviceId);
    return runtime.listModels(query.harness);
  });
  app.post('/sessions', async (request, reply) => {
    const input = sessionInput.parse(request.body);
    if ((input.harness ?? 'pi') === 'pi' && input.thinkingLevel !== undefined) {
      thinkingLevelSchema.parse(input.thinkingLevel);
    }
    const cwd = await assertDeviceDirectoryAccess(input.cwd, serverDevice, input.deviceId, mapSessionDirectoryError);
    const session = await runtime.createSession(cwd, input.model ?? null, {
      title: input.title,
      kind: input.kind,
      parentSessionId: input.parentSessionId,
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      harness: input.harness,
      harnessConfig: input.harnessConfig,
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
    return workspaceSearch(await parseWorkspaceDirectory(input.cwd, input.deviceId, input.worktree), input.q);
  });
  app.get('/workspace/tree', async request => {
    const input = workspaceInput.extend(workspaceTreeQuery.shape).strict().parse(request.query);
    return workspaceTree(await parseWorkspaceDirectory(input.cwd, input.deviceId, input.worktree), input.path);
  });
  app.get('/workspace/summary', async request => {
    const input = workspaceInput.strict().parse(request.query);
    return workspaceSummary(await parseWorkspaceDirectory(input.cwd, input.deviceId));
  });
  app.get('/workspace/worktrees', async request => {
    const input = workspaceInput.strict().parse(request.query);
    return workspaceWorktrees(await parseWorkspaceDirectory(input.cwd, input.deviceId));
  });
  app.get('/workspace/commands', async request => {
    const input = workspaceInput.extend(workspaceCommandsQuery.shape).strict().parse(request.query);
    const directory = await parseWorkspaceDirectory(input.cwd, input.deviceId, input.worktree);
    return runtime.listCommands(directory, null, input.harness);
  });
  app.get('/workspace/file', async request => {
    const input = workspaceInput.extend(workspaceFileQuery.shape).strict().parse(request.query);
    return readWorkspaceFileEntry(await parseWorkspaceDirectory(input.cwd, input.deviceId, input.worktree), input);
  });
  app.patch('/workspace/file', { bodyLimit: 12 * 1024 * 1024 }, async request => {
    const input = workspaceInput.extend(workspaceSaveBody.shape).strict().parse(request.body);
    return workspaceSave(await parseWorkspaceDirectory(input.cwd, input.deviceId), input.path, input.content, input.expectedContent);
  });
  app.patch<{ Params: { id: string } }>('/sessions/:id/workspace/file', { bodyLimit: 12 * 1024 * 1024 }, async request => {
    const session = runtime.getSession(request.params.id);
    if (session.kind === 'worker') throw new HttpError(403, 'Worker workspace is read-only');
    const input = workspaceSaveBody.strict().parse(request.body);
    return workspaceSave(await parseWorkspaceDirectory(session.cwd), input.path, input.content, input.expectedContent);
  });
  app.post('/images', { bodyLimit: 64 * 1024 * 1024 }, async request => {
    const input = saveImageAssetBody.parse(request.body);
    return imageAssets.save(input);
  });
  app.patch<{ Params: { id: string } }>('/images/:id', { bodyLimit: 64 * 1024 * 1024 }, async request => {
    const id = assetIdSchema.parse(request.params.id);
    const input = patchImageAssetBody.parse(request.body);
    return imageAssets.patch(id, input);
  });
  app.get('/images', async request => {
    const query = z.object({
      lookupKey: z.string().min(1).max(1000),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    return imageAssets.getByLookupKey(query.lookupKey, query.deviceId);
  });
  app.get<{ Params: { id: string } }>('/images/:id', async request => {
    const id = assetIdSchema.parse(request.params.id);
    const query = z.object({
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    return imageAssets.get(id, query.deviceId);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/images', async request => {
    const query = z.object({
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    return imageAssets.listForSession(request.params.id, query.deviceId);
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
      thinkingLevel: thinkingLevelInputSchema.optional(),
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
      images: z.array(promptImageSchema).max(8).default([]),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    assertMatchingDevice(input.deviceId);
    const task = runtime.submit(
      request.params.id,
      input.clientId,
      'prompt',
      input.text,
      input.images.map(({ type, data, mimeType }) => ({ type, data, mimeType })),
    );
    const bindings = input.images.flatMap((image, ordinal) =>
      image.assetId ? [{ ordinal, assetId: image.assetId }] : []);
    if (bindings.length > 0) {
      store.bindTaskImageAssets(request.params.id, task.id, bindings);
    }
    return reply.code(202).send(task);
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
    const input = client.extend({
      text: z.string().trim().min(1).max(1_000_000).optional(),
      targetHarness: agentHarnessIdSchema.optional(),
      title: z.string().trim().min(1).max(200).optional(),
      model: modelSelectionSchema.nullable().optional(),
      thinkingLevel: thinkingLevelInputSchema.optional(),
      harnessConfig: z.record(z.string(), z.unknown()).nullable().optional(),
      references: z.array(fileReferenceSchema).max(64).optional(),
      submit: z.boolean().optional(),
    }).strict().parse(request.body);
    if (input.targetHarness === undefined) {
      if (!input.text) {
        throw new HttpError(400, 'text is required for side_chat handoff');
      }
      return reply.code(202).send(runtime.handoff(request.params.id, input.clientId, input.text));
    }
    if (input.targetHarness === 'pi' && input.thinkingLevel !== undefined) {
      thinkingLevelSchema.parse(input.thinkingLevel);
    }
    const result = await runtime.handoffToHarness(request.params.id, {
      clientId: input.clientId,
      targetHarness: input.targetHarness,
      text: input.text,
      title: input.title,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      harnessConfig: input.harnessConfig,
      references: input.references,
      submit: input.submit,
    });
    return reply.code(201).send(result);
  });
  app.post<{ Params: { id: string; interactionId: string } }>(
    '/sessions/:id/interactions/:interactionId/respond',
    async (request) => {
      const input = agentInteractionResponseSchema.parse(request.body);
      assertMatchingDevice(input.deviceId);
      return runtime.respondInteraction(request.params.id, request.params.interactionId, {
        decision: input.decision,
        answers: input.answers,
        updatedInput: input.updatedInput,
        reason: input.reason,
      });
    },
  );
  app.get<{ Params: { id: string } }>('/sessions/:id/commands', async request => {
    const session = runtime.getSession(request.params.id);
    const input = workspaceCommandsQuery.strict().parse(request.query);
    const directory = await parseWorkspaceDirectory(session.cwd, input.deviceId, input.worktree);
    return runtime.listCommands(directory, input.worktree ? null : session.id, input.harness);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/worktrees', async request => {
    const session = runtime.getSession(request.params.id);
    const input = z.object({ deviceId: deviceIdSchema.optional() }).strict().parse(request.query);
    const directory = await parseWorkspaceDirectory(session.cwd, input.deviceId);
    return workspaceWorktrees(directory);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/tree', async request => {
    const session = runtime.getSession(request.params.id);
    const input = workspaceTreeQuery.strict().parse(request.query);
    const directory = await parseWorkspaceDirectory(session.cwd, input.deviceId, input.worktree);
    return workspaceTree(directory, input.path);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/summary', async request => {
    const session = runtime.getSession(request.params.id);
    const input = z.object({ deviceId: deviceIdSchema.optional() }).strict().parse(request.query);
    await parseWorkspaceDirectory(session.cwd, input.deviceId);
    return workspaceSummary(session.cwd);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/file', async request => {
    const session = runtime.getSession(request.params.id);
    const input = workspaceFileQuery.strict().parse(request.query);
    return readWorkspaceFileEntry(await parseWorkspaceDirectory(session.cwd, input.deviceId, input.worktree), input);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/search', async request => {
    const session = runtime.getSession(request.params.id);
    const input = workspaceSearchQuery.strict().parse(request.query);
    const directory = await parseWorkspaceDirectory(session.cwd, input.deviceId, input.worktree);
    return workspaceSearch(directory, input.q);
  });
  app.get<{ Params: { id: string } }>('/sessions/:id/workspace/diff', async request => {
    const session = runtime.getSession(request.params.id);
    const input = z.object({
      scope: z.enum(['uncommitted', 'unstaged', 'staged']).default('uncommitted'),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    await parseWorkspaceDirectory(session.cwd, input.deviceId);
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
    output.writeHead(200, sseHeaders);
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
      githubSync.unregisterSessionStream(sessionId);
      runtime.events.off(sessionId, pump);
      output.off('drain', pump);
      streams.delete(close);
      output.end();
    };
    output.on('close', close);
    output.on('drain', pump);
    streams.add(close);
    githubSync.registerSessionStream(sessionId);
    runtime.events.on(sessionId, pump);
    pump();
  });

  app.get('/usage', async (request) => {
    const query = z.object({ clientId: identifier, from: isoDateQuery.optional(), to: isoDateQuery.optional() }).strict().parse(request.query);
    if (query.from && query.to && query.from > query.to) throw new HttpError(400, 'from must be before to');
    return store.usageSummary(query);
  });
  app.get('/usage/report', async (request) => {
    const query = z.object({
      clientId: identifier.optional(),
      from: isoDateQuery.optional(),
      to: isoDateQuery.optional(),
      deviceId: deviceIdSchema.optional(),
      agentRole: usageAgentRoleSchema.optional(),
      harness: agentHarnessIdSchema.optional(),
    }).strict().parse(request.query);
    if (query.from && query.to && query.from > query.to) throw new HttpError(400, 'from must be before to');
    return store.usageReport(query);
  });

  app.get('/schedules', async (request) => {
    const query = z.object({
      mode: scheduledTaskModeSchema.optional(),
      status: scheduledTaskStatusSchema.optional(),
      sessionId: z.uuid().optional(),
      projectId: z.string().max(1000).optional(),
      source: scheduledTaskSourceSchema.optional(),
    }).strict().parse(request.query);
    return scheduler.list(query);
  });
  app.post('/schedules/parse', async (request) => {
    const input = parseScheduleBody.parse(request.body);
    return scheduler.parseSchedule(input);
  });
  app.post('/schedules', async (request, reply) => {
    const input = createScheduleBody.parse(request.body);
    const created = await scheduler.create(input, {
      source: input.source ?? 'user',
      clientId: input.clientId,
      callerSessionId: input.createdBySessionId ?? undefined,
    });
    return reply.code(201).send(created);
  });
  app.get('/schedules/notifications', async (request) => {
    const query = z.object({
      unreadOnly: booleanQueryFlag.optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).strict().parse(request.query);
    return scheduler.listNotifications({
      unreadOnly: parseBooleanFlag(query.unreadOnly),
      limit: query.limit,
    });
  });
  app.post('/schedules/notifications/read-all', async () => scheduler.markAllNotificationsRead());
  app.post<{ Params: { id: string } }>('/schedules/notifications/:id/read', async (request) => {
    return scheduler.markNotificationRead(z.uuid().parse(request.params.id));
  });
  app.get('/schedules/stream', async (_request, reply) => {
    attachEventStream(reply, scheduler.streamEvents);
  });
  app.get<{ Params: { id: string } }>('/schedules/:id', async (request) => {
    return scheduler.get(z.uuid().parse(request.params.id));
  });
  app.patch<{ Params: { id: string } }>('/schedules/:id', async (request) => {
    const id = z.uuid().parse(request.params.id);
    const input = updateScheduleBody.parse(request.body);
    return scheduler.update(id, input);
  });
  app.post<{ Params: { id: string } }>('/schedules/:id/pause', async (request) => {
    return scheduler.pause(z.uuid().parse(request.params.id));
  });
  app.post<{ Params: { id: string } }>('/schedules/:id/resume', async (request) => {
    return scheduler.resume(z.uuid().parse(request.params.id));
  });
  app.post<{ Params: { id: string } }>('/schedules/:id/delete', async (request) => {
    return scheduler.delete(z.uuid().parse(request.params.id));
  });
  app.delete<{ Params: { id: string } }>('/schedules/:id', async (request) => {
    return scheduler.delete(z.uuid().parse(request.params.id));
  });
  app.post<{ Params: { id: string } }>('/schedules/:id/run', async (request, reply) => {
    const run = await scheduler.runNow(z.uuid().parse(request.params.id));
    return reply.code(202).send(run);
  });
  app.get<{ Params: { id: string } }>('/schedules/:id/runs', async (request) => {
    const id = z.uuid().parse(request.params.id);
    const query = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).strict().parse(request.query);
    return scheduler.listRuns(id, query.limit);
  });
  app.get<{ Params: { id: string; runId: string } }>('/schedules/:id/runs/:runId', async (request) => {
    return scheduler.getRun(z.uuid().parse(request.params.id), z.uuid().parse(request.params.runId));
  });

  // Worktree management, parallel worker coordination, and cross-device sync APIs
  app.get('/worktrees/config', async (request) => {
    const query = z.object({ deviceId: deviceIdSchema.optional() }).strict().parse(request.query);
    return worktrees.getConfig(query.deviceId);
  });
  app.patch('/worktrees/config', async (request) => {
    const input = z.object({
      deviceId: deviceIdSchema.optional(),
      defaultRoot: z.string().max(32_768).nullable().optional(),
      branchPrefix: z.string().trim().min(1).max(120).optional(),
    }).strict().parse(request.body);
    return worktrees.updateConfig(input);
  });
  app.get('/worktrees/refs', async (request) => {
    const input = workspaceInput.strict().parse(request.query);
    return worktrees.listRefs(input.cwd, input.deviceId);
  });
  app.get('/worktrees', async (request) => {
    const query = z.object({
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    return worktrees.listWorktrees(query.cwd ? [query.cwd] : [], query.deviceId);
  });
  app.post('/worktrees/list', async (request) => {
    const input = z.object({
      repoPaths: z.array(workspaceCwdSchema).max(200).optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body ?? {});
    return worktrees.listWorktrees(input.repoPaths ?? [], input.deviceId);
  });
  app.get('/worktrees/inspect', async (request) => {
    const query = z.object({
      path: workspaceCwdSchema,
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    return worktrees.inspectWorktree(query.path, query.deviceId);
  });
  app.post('/worktrees', async (request, reply) => {
    const input = z.object({
      repoPath: workspaceCwdSchema,
      deviceId: deviceIdSchema.optional(),
      mode: z.enum(['create', 'reuse']).default('create'),
      baseRef: z.string().trim().min(1).max(500).optional(),
      branchName: z.string().trim().min(1).max(500).optional(),
      worktreePath: workspaceCwdSchema.optional(),
      reusePath: workspaceCwdSchema.optional(),
      reuseBranch: z.string().trim().min(1).max(500).optional(),
      title: z.string().trim().max(200).nullable().optional(),
      projectId: z.string().max(1000).nullable().optional(),
      useExistingBranch: z.boolean().optional(),
    }).strict().parse(request.body);
    const created = await worktrees.createOrReuseWorktree(input);
    return reply.code(201).send(created);
  });
  app.get('/worktrees/diff', async (request) => {
    const query = z.object({
      path: workspaceCwdSchema,
      scope: z.enum(['uncommitted', 'unstaged', 'staged', 'base']).default('uncommitted'),
      baseRef: z.string().trim().min(1).max(500).optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    return worktrees.diffWorktree(query.path, query.scope, query.baseRef, query.deviceId);
  });
  app.post('/worktrees/commit', async (request) => {
    const input = z.object({
      path: workspaceCwdSchema,
      message: z.string().trim().min(1).max(20_000),
      files: z.array(z.string().min(1).max(32_768)).max(5_000).optional(),
      stageAll: z.boolean().optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return worktrees.commitWorktree(input.path, input.message, {
      files: input.files,
      stageAll: input.stageAll,
      deviceId: input.deviceId,
    });
  });
  app.post('/worktrees/merge', async (request) => {
    const input = z.object({
      path: workspaceCwdSchema,
      targetBranch: z.string().trim().min(1).max(500),
      strategy: z.enum(['merge', 'squash', 'rebase', 'ff-only']).default('merge'),
      removeAfter: z.boolean().optional(),
      deleteBranch: z.boolean().optional(),
      commitMessage: z.string().trim().max(20_000).optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return worktrees.mergeWorktree(input.path, input.targetBranch, input.strategy, {
      removeAfter: input.removeAfter,
      deleteBranch: input.deleteBranch,
      commitMessage: input.commitMessage,
      deviceId: input.deviceId,
    });
  });
  app.patch('/worktrees/retention', async (request) => {
    const input = z.object({
      path: workspaceCwdSchema,
      retained: z.boolean(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return worktrees.setRetention(input.path, input.retained, input.deviceId);
  });
  app.post('/worktrees/remove', async (request) => {
    const input = z.object({
      path: workspaceCwdSchema,
      force: z.boolean().optional(),
      deleteBranch: z.boolean().optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return worktrees.removeWorktree(input.path, {
      force: input.force,
      deleteBranch: input.deleteBranch,
      deviceId: input.deviceId,
    });
  });
  app.post('/worktrees/sync/export', async (request) => {
    const input = z.object({
      path: workspaceCwdSchema,
      strategy: worktreeSyncStrategySchema,
      baseRef: z.string().trim().min(1).max(500).optional(),
      includeUntracked: z.boolean().optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return worktrees.exportSyncPayload(input.path, {
      strategy: input.strategy,
      baseRef: input.baseRef,
      includeUntracked: input.includeUntracked,
      deviceId: input.deviceId,
    });
  });
  app.post('/worktrees/sync/import', { bodyLimit: 48 * 1024 * 1024 }, async (request) => {
    const syncPayloadSchema = z.object({
      strategy: worktreeSyncStrategySchema,
      sourceDevice: z.object({
        id: identifier,
        name: z.string().min(1).max(500),
        platform: z.string().min(1).max(100),
        mode: z.enum(['local', 'device']),
      }).strict(),
      repoRoot: z.string().min(1).max(32_768),
      repoLabel: z.string().min(1).max(500),
      worktreePath: z.string().min(1).max(32_768),
      branch: z.string().max(500).nullable(),
      baseRef: z.string().max(500).nullable(),
      baseCommit: z.string().min(4).max(128),
      headCommit: z.string().min(4).max(128),
      headSubject: z.string().max(2000).nullable(),
      dirty: z.boolean(),
      bundleBase64: z.string().max(36 * 1024 * 1024).nullable(),
      bundleRef: z.string().max(500).nullable(),
      patch: z.string().max(8 * 1024 * 1024).nullable(),
      untrackedFiles: z.array(z.object({
        path: z.string().min(1).max(32_768),
        contentBase64: z.string().max(8 * 1024 * 1024),
      }).strict()).max(200),
      createdAt: z.string().min(1).max(100),
    }).strict();
    const input = z.object({
      repoPath: workspaceCwdSchema,
      payload: syncPayloadSchema,
      targetBranch: z.string().trim().min(1).max(500).optional(),
      worktreePath: workspaceCwdSchema.optional(),
      reusePath: workspaceCwdSchema.optional(),
      projectId: z.string().max(1000).nullable().optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return worktrees.importSyncPayload(input.repoPath, input.payload, {
      targetBranch: input.targetBranch,
      worktreePath: input.worktreePath,
      reusePath: input.reusePath,
      projectId: input.projectId,
      deviceId: input.deviceId,
    });
  });
  app.post('/worktrees/sync/verify', async (request) => {
    const input = z.object({
      path: workspaceCwdSchema,
      command: z.string().trim().min(1).max(16_000),
      timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return worktrees.verifyWorktree(input.path, input.command, {
      timeoutMs: input.timeoutMs,
      deviceId: input.deviceId,
    });
  });
  app.get('/worktrees/sync/records', async (request) => {
    const query = z.object({
      sourcePath: z.string().max(32_768).optional(),
      commit: z.string().max(128).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).strict().parse(request.query);
    return worktrees.listSyncRecords(query);
  });
  app.post('/worktrees/sync/records', async (request, reply) => {
    const input = z.object({
      id: z.uuid().optional(),
      strategy: worktreeSyncStrategySchema,
      sourceDeviceId: identifier,
      sourceDeviceName: z.string().min(1).max(500),
      sourcePlatform: z.string().min(1).max(100),
      sourcePath: z.string().min(1).max(32_768),
      sourceBranch: z.string().max(500).nullable(),
      sourceCommit: z.string().min(1).max(128),
      targetDeviceId: identifier,
      targetDeviceName: z.string().min(1).max(500),
      targetPlatform: z.string().min(1).max(100),
      targetRepoRoot: z.string().min(1).max(32_768),
      targetPath: z.string().min(1).max(32_768),
      targetBranch: z.string().max(500).nullable(),
      targetCommit: z.string().min(1).max(128),
      exactCommitMatch: z.boolean(),
      verifyCommand: z.string().max(16_000).nullable(),
      verifyStatus: z.enum(['none', 'passed', 'failed', 'timed_out']),
      verifyExitCode: z.number().int().nullable(),
      verifyStdout: z.string().max(262_144).nullable(),
      verifyStderr: z.string().max(262_144).nullable(),
      status: z.enum(['synced', 'verified', 'failed']),
      error: z.string().max(10_000).nullable(),
      createdAt: z.string().min(1).max(100),
      finishedAt: z.string().max(100).nullable(),
    }).strict().parse(request.body);
    return reply.code(201).send(worktrees.recordSync(input));
  });

  // Parallel worktree worker routes on orchestrator sessions
  app.get<{ Params: { id: string } }>('/sessions/:id/workers', async (request) => {
    return worktrees.listParallelWorkers(request.params.id);
  });
  const spawnWorkerBody = z.object({
    title: z.string().trim().min(1).max(200).optional(),
    prompt: z.string().trim().min(1).max(1_000_000),
    clientId: identifier,
    deviceId: deviceIdSchema.optional(),
    worktreeMode: z.enum(['create', 'reuse']).default('create'),
    baseRef: z.string().trim().min(1).max(500).optional(),
    branchName: z.string().trim().min(1).max(500).optional(),
    worktreePath: workspaceCwdSchema.optional(),
    reusePath: workspaceCwdSchema.optional(),
    harness: agentHarnessIdSchema.optional(),
    harnessConfig: z.record(z.string(), z.unknown()).nullable().optional(),
    model: modelSelectionSchema.nullable().optional(),
    thinkingLevel: thinkingLevelInputSchema.optional(),
    projectId: z.string().max(1000).nullable().optional(),
  }).strict();
  app.post<{ Params: { id: string } }>('/sessions/:id/workers', async (request, reply) => {
    const input = spawnWorkerBody.parse(request.body);
    assertMatchingDevice(input.deviceId);
    const created = await worktrees.spawnParallelWorker(request.params.id, input);
    return reply.code(201).send(created);
  });
  app.post<{ Params: { id: string } }>('/sessions/:id/workers/batch', async (request, reply) => {
    const itemSchema = spawnWorkerBody.omit({ clientId: true, deviceId: true });
    const input = z.object({
      clientId: identifier,
      deviceId: deviceIdSchema.optional(),
      workers: z.array(itemSchema).min(1).max(16),
    }).strict().parse(request.body);
    assertMatchingDevice(input.deviceId);
    const results = await worktrees.spawnParallelWorkerBatch(
      request.params.id,
      input.workers.map(worker => ({ ...worker, clientId: input.clientId })),
    );
    return reply.code(201).send({ workers: results });
  });
  app.post<{ Params: { id: string; workerId: string } }>('/sessions/:id/workers/:workerId/stop', async (request) => {
    const input = z.object({
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body ?? {});
    assertMatchingDevice(input.deviceId);
    const abortedTasks = await runtime.abortWorkerTasks(request.params.id, request.params.workerId);
    return { workerSessionId: request.params.workerId, abortedTasks };
  });
  app.post<{ Params: { id: string; workerId: string } }>('/sessions/:id/workers/:workerId/collect', async (request) => {
    const input = z.object({
      handoffToOrchestrator: z.boolean().optional(),
      clientId: identifier.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body ?? {});
    assertMatchingDevice(input.deviceId);
    return worktrees.collectWorkerResult(request.params.id, request.params.workerId, input);
  });

  // Custom resources management (Skills, MCP, Extensions, Prompt Templates)
  const customKeyValueInputSchema = z.object({
    key: z.string().trim().min(1).max(200),
    value: z.string().max(16_384).optional(),
    keepExisting: z.boolean().optional(),
  }).strict();
  const customMcpServerBody = z.object({
    name: z.string().trim().min(1).max(120),
    scope: customResourceScopeSchema.default('global'),
    transport: customMcpTransportSchema,
    enabled: z.boolean().optional(),
    exposure: customMcpExposureSchema.optional(),
    description: z.string().max(2000).nullable().optional(),
    timeout: z.number().int().min(1).max(600).nullable().optional(),
    command: z.string().trim().min(1).max(4096).optional(),
    args: z.array(z.string().max(4096)).max(200).optional(),
    cwd: z.string().max(32_768).nullable().optional(),
    env: z.array(customKeyValueInputSchema).max(200).optional(),
    url: z.string().trim().min(1).max(4096).optional(),
    headers: z.array(customKeyValueInputSchema).max(200).optional(),
    projectCwd: workspaceCwdSchema.optional(),
    deviceId: deviceIdSchema.optional(),
  }).strict();

  const customPathQuery = z.object({
    path: z.string().min(1).max(32_768),
    cwd: workspaceCwdSchema.optional(),
    deviceId: deviceIdSchema.optional(),
  }).strict();
  const customPathSaveBody = customPathQuery.extend({
    content: z.string().max(2 * 1024 * 1024),
  }).strict();

  app.get('/custom/resources', async (request) => {
    const query = z.object({
      cwd: workspaceCwdSchema.optional(),
      harness: customHarnessScopeSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.query);
    return customResources.getSnapshot(query);
  });

  app.get('/custom/skills/content', async (request) => {
    const query = customPathQuery.parse(request.query);
    return customResources.readSkillContent({
      filePath: query.path,
      cwd: query.cwd,
      deviceId: query.deviceId,
    });
  });

  app.patch('/custom/skills/content', async (request) => {
    const input = customPathSaveBody.parse(request.body);
    return customResources.saveSkillContent({
      filePath: input.path,
      content: input.content,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post('/custom/skills/create', async (request, reply) => {
    const input = z.object({
      scope: customResourceScopeSchema.default('global'),
      name: z.string().trim().min(1).max(120),
      description: z.string().max(2000).default(''),
      content: z.string().max(2 * 1024 * 1024).default(''),
      disableModelInvocation: z.boolean().optional(),
      harness: customHarnessScopeSchema.optional(),
      syncTargets: z.array(agentHarnessIdSchema).max(10).optional(),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return reply.code(201).send(await customResources.createSkill(input));
  });

  app.post('/custom/skills/import', async (request, reply) => {
    const input = z.object({
      scope: customResourceScopeSchema.default('global'),
      source: z.string().trim().min(1).max(4096),
      sourceType: z.enum(['auto', 'local', 'git']).default('auto'),
      name: z.string().trim().min(1).max(120).optional(),
      subpath: z.string().trim().min(1).max(1000).optional(),
      harness: customHarnessScopeSchema.optional(),
      syncTargets: z.array(agentHarnessIdSchema).max(10).optional(),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return reply.code(201).send(await customResources.importSkill(input));
  });

  app.post('/custom/skills/sync', async (request) => {
    const input = customPathQuery.extend({
      targets: z.array(agentHarnessIdSchema).min(1).max(10),
      scope: customResourceScopeSchema.optional(),
    }).strict().parse(request.body);
    return customResources.syncSkill({
      filePath: input.path,
      targets: input.targets,
      scope: input.scope,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post('/custom/skills/update', async (request) => {
    const input = customPathQuery.parse(request.body);
    return customResources.updateSkill({
      filePath: input.path,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post('/custom/skills/toggle', async (request) => {
    const input = customPathQuery.extend({
      enabled: z.boolean(),
      scope: customResourceScopeSchema.optional(),
    }).strict().parse(request.body);
    return customResources.toggleSkill({
      filePath: input.path,
      enabled: input.enabled,
      scope: input.scope,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post('/custom/skills/remove', async (request) => {
    const input = customPathQuery.parse(request.body);
    return customResources.removeSkill({
      filePath: input.path,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post('/custom/mcp/servers', async (request, reply) => {
    const input = customMcpServerBody.parse(request.body);
    return reply.code(201).send(await customResources.saveMcpServer({ ...input, isUpdate: false }));
  });

  app.patch<{ Params: { name: string } }>('/custom/mcp/servers/:name', async (request) => {
    const input = customMcpServerBody.omit({ name: true }).parse(request.body);
    return customResources.saveMcpServer({
      ...input,
      name: decodeURIComponent(request.params.name),
      isUpdate: true,
    });
  });

  app.post<{ Params: { name: string } }>('/custom/mcp/servers/:name/toggle', async (request) => {
    const input = z.object({
      enabled: z.boolean(),
      scope: customResourceScopeSchema.default('global'),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return customResources.toggleMcpServer({
      name: decodeURIComponent(request.params.name),
      enabled: input.enabled,
      scope: input.scope,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post<{ Params: { name: string } }>('/custom/mcp/servers/:name/remove', async (request) => {
    const input = z.object({
      scope: customResourceScopeSchema.default('global'),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body ?? {});
    return customResources.removeMcpServer({
      name: decodeURIComponent(request.params.name),
      scope: input.scope,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post<{ Params: { name: string } }>('/custom/mcp/servers/:name/test', async (request) => {
    const input = z.object({
      scope: customResourceScopeSchema.optional(),
      harness: agentHarnessIdSchema.optional(),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body ?? {});
    return customResources.testMcpServer({
      name: decodeURIComponent(request.params.name),
      scope: input.scope,
      harness: input.harness,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post<{ Params: { name: string } }>('/custom/mcp/servers/:name/sync', async (request) => {
    const input = z.object({
      scope: customResourceScopeSchema.optional(),
      targets: z.array(agentHarnessIdSchema).min(1).max(10),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return customResources.syncMcpServer({
      name: decodeURIComponent(request.params.name),
      scope: input.scope,
      targets: input.targets,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post('/custom/extensions/install', async (request, reply) => {
    const input = z.object({
      scope: customResourceScopeSchema.default('global'),
      source: z.string().trim().min(1).max(4096),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return reply.code(201).send(await customResources.installExtension(input));
  });

  app.post('/custom/extensions/update', async (request) => {
    const input = z.object({
      id: z.string().min(1).max(32_768),
      scope: customResourceScopeSchema.optional(),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return customResources.updateExtension(input);
  });

  app.post('/custom/extensions/toggle', async (request) => {
    const input = z.object({
      id: z.string().min(1).max(32_768),
      enabled: z.boolean(),
      scope: customResourceScopeSchema.optional(),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return customResources.toggleExtension(input);
  });

  app.post('/custom/extensions/remove', async (request) => {
    const input = z.object({
      id: z.string().min(1).max(32_768),
      scope: customResourceScopeSchema.optional(),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return customResources.removeExtension(input);
  });

  app.get('/custom/templates/content', async (request) => {
    const query = customPathQuery.parse(request.query);
    return customResources.readPromptTemplateContent({
      filePath: query.path,
      cwd: query.cwd,
      deviceId: query.deviceId,
    });
  });

  app.patch('/custom/templates/content', async (request) => {
    const input = customPathSaveBody.parse(request.body);
    return customResources.savePromptTemplateContent({
      filePath: input.path,
      content: input.content,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  app.post('/custom/templates/create', async (request, reply) => {
    const input = z.object({
      scope: customResourceScopeSchema.default('global'),
      name: z.string().trim().min(1).max(120),
      description: z.string().max(2000).optional(),
      content: z.string().max(2 * 1024 * 1024).default(''),
      cwd: workspaceCwdSchema.optional(),
      deviceId: deviceIdSchema.optional(),
    }).strict().parse(request.body);
    return reply.code(201).send(await customResources.createPromptTemplate(input));
  });

  app.post('/custom/templates/remove', async (request) => {
    const input = customPathQuery.parse(request.body);
    return customResources.removePromptTemplate({
      filePath: input.path,
      cwd: input.cwd,
      deviceId: input.deviceId,
    });
  });

  // Board panel aggregation, CRUD, atomic dispatch & SSE stream
  app.get('/board/snapshot', async (request) => {
    const query = z.object({
      projectId: z.string().max(1000).optional(),
      deviceId: deviceIdSchema.optional(),
      includeArchived: booleanQueryFlag.optional(),
      repoPaths: z.string().max(32_768).optional(),
    }).strict().parse(request.query);
    const repoPaths = query.repoPaths
      ? query.repoPaths.split('\n').map(p => p.trim()).filter(Boolean)
      : undefined;
    return board.getSnapshot({
      projectId: query.projectId,
      deviceId: query.deviceId,
      includeArchived: parseBooleanFlag(query.includeArchived),
      repoPaths,
    });
  });

  app.get('/board/stream', async (_request, reply) => {
    attachEventStream(reply, board.streamEvents);
  });

  app.post('/board/sync-github', async (request) => {
    const input = z.object({
      repos: z.array(z.object({
        cwd: z.string().min(1).max(32_768),
        projectId: z.string().max(1000).nullable().optional(),
      }).strict()).max(50),
    }).strict().parse(request.body);
    const validRepos: Array<{ cwd: string; projectId: string | null }> = [];
    const preErrors: Array<{
      cwd: string;
      projectId: string | null;
      status: 'error';
      error: string;
      openIssues: 0;
      openPullRequests: 0;
    }> = [];
    for (const entry of input.repos) {
      try {
        const resolved = await parseWorkspaceDirectory(entry.cwd);
        validRepos.push({ cwd: resolved, projectId: entry.projectId ?? null });
      } catch (error) {
        if (error instanceof HttpError && error.statusCode === 403) throw error;
        preErrors.push({
          cwd: entry.cwd,
          projectId: entry.projectId ?? null,
          status: 'error',
          error: errorMessage(error),
          openIssues: 0,
          openPullRequests: 0,
        });
      }
    }
    const synced = await board.syncGitHub(validRepos);
    return {
      ...synced,
      results: [...preErrors, ...synced.results],
    };
  });

  app.post('/board/queue/run-next', async (request, reply) => {
    const input = z.object({
      projectId: z.string().max(1000).nullable().optional(),
      clientId: z.string().max(200).nullable().optional(),
      cwd: workspaceCwdSchema.optional(),
    }).strict().parse(request.body ?? {});
    const result = await board.runNextQueued({
      projectId: input.projectId,
      clientId: input.clientId,
      cwd: input.cwd ? await parseWorkspaceDirectory(input.cwd) : undefined,
    });
    return reply.code(202).send(result);
  });

  app.post('/board/items', async (request, reply) => {
    const input = z.object({
      id: z.string().min(1).max(200).optional(),
      projectId: z.string().max(1000).nullable().optional(),
      title: z.string().trim().min(1).max(500),
      notes: z.string().max(100_000).optional(),
      columnOverride: boardColumnSchema.nullable().optional(),
      sortOrder: z.number().finite().optional(),
      priority: boardPrioritySchema.optional(),
      dueDate: z.string().max(40).nullable().optional(),
      goal: z.string().max(2_000).nullable().optional(),
      pinned: z.boolean().optional(),
      sessionId: z.uuid().nullable().optional(),
      worktreeId: z.string().max(200).nullable().optional(),
      githubLinkId: z.string().max(200).nullable().optional(),
      githubSource: boardGitHubSourceSchema.nullable().optional(),
      scheduleId: z.string().max(200).nullable().optional(),
      draftConfig: draftTaskConfigSchema.nullable().optional(),
      githubImport: z.object({
        cwd: workspaceCwdSchema,
        kind: z.enum(['issue', 'pullRequest']),
        number: z.number().int().positive(),
      }).strict().optional(),
    }).strict().parse(request.body);
    const created = await board.createItem(input);
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { id: string } }>('/board/items/:id', async (request) => {
    const input = z.object({
      projectId: z.string().max(1000).nullable().optional(),
      title: z.string().trim().min(1).max(500).optional(),
      notes: z.string().max(100_000).optional(),
      columnOverride: boardColumnSchema.nullable().optional(),
      sortOrder: z.number().finite().optional(),
      priority: boardPrioritySchema.optional(),
      dueDate: z.string().max(40).nullable().optional(),
      goal: z.string().max(2_000).nullable().optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      sessionId: z.uuid().nullable().optional(),
      worktreeId: z.string().max(200).nullable().optional(),
      githubLinkId: z.string().max(200).nullable().optional(),
      draftConfig: draftTaskConfigSchema.nullable().optional(),
      reviewSeenAt: z.string().max(100).nullable().optional(),
      markReviewed: z.boolean().optional(),
      completedAt: z.string().max(100).nullable().optional(),
    }).strict().parse(request.body);
    return board.updateItem(request.params.id, input);
  });

  app.post('/board/items/reorder', async (request) => {
    const input = z.object({
      entries: z.array(z.object({
        id: z.string().min(1).max(200),
        sortOrder: z.number().finite(),
      }).strict()).max(1_000),
    }).strict().parse(request.body);
    return board.reorderItems(input.entries);
  });

  app.post<{ Params: { id: string } }>('/board/items/:id/dispatch', async (request, reply) => {
    const input = z.object({
      clientId: identifier,
      cwd: workspaceCwdSchema.optional(),
      prompt: z.string().max(1_000_000).optional(),
      projectId: z.string().max(1000).nullable().optional(),
      environment: z.enum(['local', 'worktree']).optional(),
      deviceId: deviceIdSchema.optional(),
      worktreeMode: z.enum(['create', 'reuse']).optional(),
      baseRef: z.string().max(500).optional(),
      branchName: z.string().max(500).optional(),
      worktreePath: workspaceCwdSchema.optional(),
      reusePath: workspaceCwdSchema.optional(),
      harness: agentHarnessIdSchema.nullable().optional(),
      harnessConfig: z.record(z.string(), z.unknown()).nullable().optional(),
      model: modelSelectionSchema.nullable().optional(),
      thinkingLevel: thinkingLevelInputSchema.nullable().optional(),
      mode: z.enum(['default', 'plan', 'debug']).optional(),
      permission: z.enum(['full', 'workspace', 'read-only']).optional(),
      sendAsGoal: z.boolean().optional(),
      images: z.array(promptImageSchema).max(8).optional(),
    }).strict().parse(request.body);
    const result = await board.dispatchItem(request.params.id, input);
    return reply.code(202).send(result);
  });

  app.delete<{ Params: { id: string } }>('/board/items/:id', async (request) => {
    const query = z.object({
      mode: z.enum(['archive', 'delete']).optional(),
      removeWorktree: booleanQueryFlag.optional(),
      deleteBranch: booleanQueryFlag.optional(),
      forceWorktree: booleanQueryFlag.optional(),
    }).strict().parse(request.query);
    return board.deleteItem(request.params.id, {
      mode: query.mode ?? 'delete',
      removeWorktree: parseBooleanFlag(query.removeWorktree),
      deleteBranch: parseBooleanFlag(query.deleteBranch),
      forceWorktree: parseBooleanFlag(query.forceWorktree),
    });
  });

  app.addHook('preClose', async () => {
    for (const close of streams) close();
    board.close();
    await Promise.all([mcpHost.close(), scheduler.close(), accounts.close(), terminals.close(), runtime.close(), githubSync.close()]);
  });
  app.addHook('onClose', async () => {
    try { store.close(); }
    finally { release(); }
  });
  runtime.recoverOnBoot();
  let queuedBootScheduled = false;
  const scheduleBootQueuedTasks = () => {
    if (queuedBootScheduled) return;
    queuedBootScheduled = true;
    runtime.scheduleQueuedTasks();
  };
  if (options.mcpBaseUrl) {
    scheduleBootQueuedTasks();
  } else {
    app.addHook('onListen', async () => {
      scheduleBootQueuedTasks();
    });
    app.addHook('onRequest', async () => {
      scheduleBootQueuedTasks();
    });
  }
  githubSync.start();
  scheduler.start();
  return { app, store, runtime, scheduler, worktrees, board, customResources, mcpHost, token, githubCredentials, githubClient, githubSync };
}
