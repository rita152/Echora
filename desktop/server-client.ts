import { z } from 'zod';
import type {
  AccountSnapshot,
  BoardStreamEvent,
  EventRecord,
  ScheduleStreamEvent,
  UsageAgentRole,
  UsageClientBreakdown,
  UsageDeviceBreakdown,
  UsageDeviceFetchStatus,
  UsageReport,
  UsageReportQuery,
  UsageRoleBreakdown,
  UsageSessionBreakdown,
  UsageSummary,
  WorktreeSyncExportPayload,
  WorktreeSyncImportResult,
  WorktreeSyncRecord,
  WorktreeVerificationResult,
} from '../src/domain.js';
import type { ConversationHistory } from '../src/conversation.js';
import { HttpError, errorMessage } from '../src/errors.js';
import type { CrossDeviceWorktreeSyncInput, DeviceAccountSnapshotResult, RequestMethod } from './contracts.js';

export const endpointSchema = z.object({
  url: z.url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash;
  }, 'Server endpoint must be a local HTTP origin'),
  token: z.string().min(32),
  pid: z.number().int().positive(),
});

export const remoteEndpointSchema = z.object({
  url: z.url().refine(value => {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && !url.username && !url.password && !url.search && !url.hash;
  }, 'Remote device endpoint must be a valid HTTP or HTTPS origin'),
  token: z.string().min(32),
  pid: z.number().int().nonnegative().default(0),
});

export type ServerEndpoint = z.infer<typeof endpointSchema>;

export const desktopRequestSchema = z.object({
  method: z.enum(['GET', 'POST', 'PATCH', 'DELETE']),
  path: z.string().max(40_000).refine(path => {
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('#')) return false;
    const url = new URL(path, 'http://localhost');
    return /^\/(sessions(?:\/[^/]+(?:\/(?:tasks|prompts|continue|compact|handoff|delete|model|commands|environment|images|workers(?:\/(?:batch|[^/]+\/(?:stop|collect)))?|github\/links(?:\/[^/]+\/unlink)?|terminal(?:\/[^/]+\/stop)?|events|workspace\/(?:tree|summary|file|search|diff|worktrees)))?)?|board\/(?:snapshot|migrate-local|items(?:\/(?:reorder|[^/]+(?:\/dispatch)?))?)|workspace\/(?:tree|summary|file|search|worktrees|commands)|worktrees(?:\/(?:config|refs|list|inspect|diff|commit|merge|retention|remove|sync\/(?:export|import|verify|records)))?|custom\/(?:resources|skills\/(?:content|create|import|update|toggle|remove)|mcp\/servers(?:\/[^/]+(?:\/(?:toggle|remove|test))?)?|extensions\/(?:install|update|toggle|remove)|templates\/(?:content|create|remove))|images(?:\/[^/]+)?|tasks(?:\/[^/]+(?:\/abort)?)?|schedules(?:\/(?:parse|notifications(?:\/(?:read-all|[^/]+\/read))?|[^/]+(?:\/(?:pause|resume|delete|run|runs(?:\/[^/]+)?))?))?|account(?:\/(?:login(?:\/(?:cancel|respond))?|logout|api-key|default|profiles\/(?:activate|remove)))?|github\/(?:accounts(?:\/(?:token|import-gh|logout))?|preferences|inbox|pull-requests|pull-request(?:\/(?:diff|action|checkout-worktree))?|issue|comment|review\/(?:submit|reply|thread|request)|links)|models|usage(?:\/report)?|health)$/.test(url.pathname);
  }, 'Unsupported desktop API path'),
  body: z.unknown().optional(),
  deviceId: z.string().min(1).max(200).optional(),
}).strict();

export interface RegisteredDeviceEndpoint {
  deviceId: string;
  endpoint: ServerEndpoint;
  permission: 'allow' | 'deny';
  name?: string;
  platform?: string;
  mode?: 'local' | 'device';
  repoRoots?: Record<string, string>;
}

export class DeviceEndpointRegistry {
  private readonly devices = new Map<string, RegisteredDeviceEndpoint>();

  set(entry: RegisteredDeviceEndpoint): void {
    this.devices.set(entry.deviceId, entry);
  }

  get(deviceId: string): RegisteredDeviceEndpoint | undefined {
    return this.devices.get(deviceId);
  }

  list(): RegisteredDeviceEndpoint[] {
    return [...this.devices.values()];
  }

  delete(deviceId: string): void {
    this.devices.delete(deviceId);
  }
}

const deviceScopedPathPattern = /^\/(?:workspace\/(?:tree|summary|file|search|worktrees|commands)|worktrees(?:\/(?:config|refs|list|inspect|diff|commit|merge|retention|remove|sync\/(?:export|import|verify)))?|custom\/(?:resources|skills\/(?:content|create|import|update|toggle|remove)|mcp\/servers(?:\/[^/]+(?:\/(?:toggle|remove|test))?)?|extensions\/(?:install|update|toggle|remove)|templates\/(?:content|create|remove))|sessions(?:\/[^/]+\/(?:prompts|commands|workers(?:\/(?:batch|[^/]+\/(?:stop|collect)))?|workspace\/(?:tree|summary|file|search|worktrees)))?|images(?:\/[^/]+)?|sessions\/[^/]+\/images)$/;

export function resolveDeviceEndpoint(
  localEndpoint: ServerEndpoint,
  registry: DeviceEndpointRegistry | null,
  deviceId?: string,
): ServerEndpoint {
  if (!deviceId || deviceId === 'local') return localEndpoint;
  const remote = registry?.get(deviceId);
  if (!remote) {
    throw new HttpError(404, `Device "${deviceId}" is not connected`);
  }
  if (remote.permission !== 'allow') {
    throw new HttpError(403, `Device "${deviceId}" image/workspace access is not permitted`);
  }
  return remote.endpoint;
}

export async function orchestrateCrossDeviceSync(
  localEndpoint: ServerEndpoint,
  registry: DeviceEndpointRegistry | null,
  input: CrossDeviceWorktreeSyncInput,
): Promise<WorktreeSyncRecord> {
  const sourceEndpoint = resolveDeviceEndpoint(localEndpoint, registry, input.sourceDeviceId);
  const targetEndpoint = resolveDeviceEndpoint(localEndpoint, registry, input.targetDeviceId);
  const createdAt = new Date().toISOString();

  const exported = await serverRequest<WorktreeSyncExportPayload>(
    sourceEndpoint,
    'POST',
    '/worktrees/sync/export',
    {
      path: input.sourcePath,
      strategy: input.strategy,
      ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      ...(input.includeUntracked !== undefined ? { includeUntracked: input.includeUntracked } : {}),
      deviceId: input.sourceDeviceId,
    },
    AbortSignal.timeout(120_000),
  );

  const imported = await serverRequest<WorktreeSyncImportResult>(
    targetEndpoint,
    'POST',
    '/worktrees/sync/import',
    {
      repoPath: input.targetRepoPath,
      payload: exported,
      ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
      ...(input.targetWorktreePath ? { worktreePath: input.targetWorktreePath } : {}),
      ...(input.reuseTargetPath ? { reusePath: input.reuseTargetPath } : {}),
      deviceId: input.targetDeviceId,
    },
    AbortSignal.timeout(120_000),
  );

  let verification: WorktreeVerificationResult | null = null;
  if (input.verifyCommand?.trim()) {
    verification = await serverRequest<WorktreeVerificationResult>(
      targetEndpoint,
      'POST',
      '/worktrees/sync/verify',
      {
        path: imported.worktree.path,
        command: input.verifyCommand.trim(),
        ...(input.verifyTimeoutMs ? { timeoutMs: input.verifyTimeoutMs } : {}),
        deviceId: input.targetDeviceId,
      },
      AbortSignal.timeout((input.verifyTimeoutMs ?? 60_000) + 15_000),
    );
  }

  const finishedAt = new Date().toISOString();
  const status: WorktreeSyncRecord['status'] = verification
    ? verification.status === 'passed' ? 'verified' : 'failed'
    : 'synced';

  return serverRequest<WorktreeSyncRecord>(
    localEndpoint,
    'POST',
    '/worktrees/sync/records',
    {
      strategy: input.strategy,
      sourceDeviceId: exported.sourceDevice.id,
      sourceDeviceName: exported.sourceDevice.name,
      sourcePlatform: exported.sourceDevice.platform,
      sourcePath: exported.worktreePath,
      sourceBranch: exported.branch,
      sourceCommit: exported.headCommit,
      targetDeviceId: imported.targetDevice.id,
      targetDeviceName: imported.targetDevice.name,
      targetPlatform: imported.targetDevice.platform,
      targetRepoRoot: imported.worktree.repoRoot,
      targetPath: imported.worktree.path,
      targetBranch: imported.worktree.branch,
      targetCommit: imported.syncedCommit,
      exactCommitMatch: imported.exactCommitMatch,
      verifyCommand: verification ? verification.command : null,
      verifyStatus: verification ? verification.status : 'none',
      verifyExitCode: verification ? verification.exitCode : null,
      verifyStdout: verification ? verification.stdout : null,
      verifyStderr: verification ? verification.stderr : null,
      status,
      error: verification && verification.status !== 'passed'
        ? (verification.stderr.trim() || `Verification ${verification.status} (exit=${verification.exitCode})`)
        : null,
      createdAt,
      finishedAt,
    },
  );
}

export function mergeUsageReports(
  reports: ReadonlyArray<UsageReport>,
  deviceStatuses: UsageDeviceFetchStatus[] = [],
): UsageReport {
  const totals = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
  const modelMap = new Map<string, UsageSummary>();
  const roleMap = new Map<UsageAgentRole, UsageRoleBreakdown>();
  const deviceMap = new Map<string, UsageDeviceBreakdown>();
  const clientMap = new Map<string, UsageClientBreakdown>();
  const sessionMap = new Map<string, UsageSessionBreakdown>();
  const availableClients = new Set<string>();
  const availableDevices = new Map<string, string>();

  for (const report of reports) {
    totals.requests += report.totals.requests;
    totals.input += report.totals.input;
    totals.output += report.totals.output;
    totals.cacheRead += report.totals.cacheRead;
    totals.cacheWrite += report.totals.cacheWrite;
    totals.totalTokens += report.totals.totalTokens;
    totals.cost += report.totals.cost;

    for (const row of report.byModel) {
      const key = `${row.provider}\0${row.model}`;
      const existing = modelMap.get(key);
      if (existing) {
        existing.requests += row.requests;
        existing.input += row.input;
        existing.output += row.output;
        existing.cacheRead += row.cacheRead;
        existing.cacheWrite += row.cacheWrite;
        existing.totalTokens += row.totalTokens;
        existing.cost += row.cost;
      } else {
        modelMap.set(key, { ...row });
      }
    }

    for (const row of report.byRole) {
      const existing = roleMap.get(row.agentRole);
      if (existing) {
        existing.requests += row.requests;
        existing.input += row.input;
        existing.output += row.output;
        existing.cacheRead += row.cacheRead;
        existing.cacheWrite += row.cacheWrite;
        existing.totalTokens += row.totalTokens;
        existing.cost += row.cost;
      } else {
        roleMap.set(row.agentRole, { ...row });
      }
    }

    for (const row of report.byDevice) {
      const existing = deviceMap.get(row.deviceId);
      if (existing) {
        existing.requests += row.requests;
        existing.input += row.input;
        existing.output += row.output;
        existing.cacheRead += row.cacheRead;
        existing.cacheWrite += row.cacheWrite;
        existing.totalTokens += row.totalTokens;
        existing.cost += row.cost;
      } else {
        deviceMap.set(row.deviceId, { ...row });
      }
    }

    for (const row of report.byClient) {
      const existing = clientMap.get(row.clientId);
      if (existing) {
        existing.sessions += row.sessions;
        existing.requests += row.requests;
        existing.input += row.input;
        existing.output += row.output;
        existing.cacheRead += row.cacheRead;
        existing.cacheWrite += row.cacheWrite;
        existing.totalTokens += row.totalTokens;
        existing.cost += row.cost;
        existing.devices = [...new Set([...existing.devices, ...row.devices])].sort();
        existing.roles = [...new Set([...existing.roles, ...row.roles])].sort() as UsageAgentRole[];
        if (row.lastUsedAt && (!existing.lastUsedAt || row.lastUsedAt > existing.lastUsedAt)) {
          existing.lastUsedAt = row.lastUsedAt;
        }
      } else {
        clientMap.set(row.clientId, { ...row, devices: [...row.devices], roles: [...row.roles] });
      }
    }

    for (const row of report.bySession) {
      const existing = sessionMap.get(row.rootSessionId);
      if (existing) {
        existing.requests += row.requests;
        existing.input += row.input;
        existing.output += row.output;
        existing.cacheRead += row.cacheRead;
        existing.cacheWrite += row.cacheWrite;
        existing.totalTokens += row.totalTokens;
        existing.cost += row.cost;
        existing.clientIds = [...new Set([...existing.clientIds, ...row.clientIds])].sort();
        existing.devices = [...new Set([...existing.devices, ...row.devices])].sort();
        existing.roles = [...new Set([...existing.roles, ...row.roles])].sort() as UsageAgentRole[];
        existing.crossClient = existing.clientIds.length > 1;
        existing.multiAgent = existing.roles.length > 1 || existing.roles.some(r => r !== 'orchestrator');
        if (row.lastUsedAt && (!existing.lastUsedAt || row.lastUsedAt > existing.lastUsedAt)) {
          existing.lastUsedAt = row.lastUsedAt;
        }
      } else {
        sessionMap.set(row.rootSessionId, {
          ...row,
          clientIds: [...row.clientIds],
          devices: [...row.devices],
          roles: [...row.roles],
        });
      }
    }

    for (const clientId of report.availableClients) availableClients.add(clientId);
    for (const device of report.availableDevices) availableDevices.set(device.id, device.name);
  }

  return {
    totals,
    byModel: [...modelMap.values()].sort((a, b) =>
      b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)),
    byRole: [...roleMap.values()].sort((a, b) =>
      b.totalTokens - a.totalTokens || a.agentRole.localeCompare(b.agentRole)),
    byDevice: [...deviceMap.values()].sort((a, b) =>
      b.totalTokens - a.totalTokens || a.deviceId.localeCompare(b.deviceId)),
    byClient: [...clientMap.values()].sort((a, b) =>
      b.totalTokens - a.totalTokens || a.clientId.localeCompare(b.clientId)),
    bySession: [...sessionMap.values()]
      .sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '') || b.totalTokens - a.totalTokens)
      .slice(0, 50),
    availableClients: [...availableClients].sort(),
    availableDevices: [...availableDevices.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => (a.id === 'local' ? -1 : b.id === 'local' ? 1 : a.name.localeCompare(b.name))),
    ...(deviceStatuses.length > 0 ? { deviceStatuses } : {}),
  };
}

function usageReportQueryPath(query: UsageReportQuery): string {
  const params = new URLSearchParams();
  if (query.clientId) params.set('clientId', query.clientId);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.agentRole) params.set('agentRole', query.agentRole);
  const qs = params.toString();
  return qs ? `/usage/report?${qs}` : '/usage/report';
}

export async function aggregateUsageReport(
  localEndpoint: ServerEndpoint,
  registry: DeviceEndpointRegistry | null,
  query: UsageReportQuery = {},
  localDeviceName = 'local',
): Promise<UsageReport> {
  if (query.deviceId && query.deviceId !== 'all') {
    if (query.deviceId === 'local') {
      const report = await serverRequest<UsageReport>(
        localEndpoint,
        'GET',
        usageReportQueryPath(query),
      );
      return {
        ...report,
        deviceStatuses: [{ deviceId: 'local', deviceName: localDeviceName, connected: true, error: null }],
      };
    }
    const remote = registry?.get(query.deviceId);
    const endpoint = resolveDeviceEndpoint(localEndpoint, registry, query.deviceId);
    const report = await serverRequest<UsageReport>(
      endpoint,
      'GET',
      usageReportQueryPath(query),
      undefined,
      AbortSignal.timeout(10_000),
    );
    return {
      ...report,
      deviceStatuses: [{
        deviceId: query.deviceId,
        deviceName: remote?.name ?? query.deviceId,
        connected: true,
        error: null,
      }],
    };
  }

  const path = usageReportQueryPath(query);
  const localReport = await serverRequest<UsageReport>(localEndpoint, 'GET', path);
  const statuses: UsageDeviceFetchStatus[] = [
    { deviceId: 'local', deviceName: localDeviceName, connected: true, error: null },
  ];
  const reports: UsageReport[] = [localReport];

  const remotes = (registry?.list() ?? []).filter(entry => entry.permission === 'allow');
  const remoteResults = await Promise.all(remotes.map(async (entry) => {
    try {
      const report = await serverRequest<UsageReport>(
        entry.endpoint,
        'GET',
        path,
        undefined,
        AbortSignal.timeout(8_000),
      );
      return {
        status: { deviceId: entry.deviceId, deviceName: entry.name ?? entry.deviceId, connected: true, error: null },
        report,
      };
    } catch (cause) {
      return {
        status: {
          deviceId: entry.deviceId,
          deviceName: entry.name ?? entry.deviceId,
          connected: false,
          error: errorMessage(cause),
        },
        report: null,
      };
    }
  }));

  for (const item of remoteResults) {
    statuses.push(item.status);
    if (item.report) reports.push(item.report);
  }

  return mergeUsageReports(reports, statuses);
}

export async function listAllDeviceAccounts(
  localEndpoint: ServerEndpoint,
  registry: DeviceEndpointRegistry | null,
  localDevice: { name: string; platform: string },
): Promise<DeviceAccountSnapshotResult[]> {
  const results: DeviceAccountSnapshotResult[] = [];
  try {
    const snapshot = await serverRequest<AccountSnapshot>(localEndpoint, 'GET', '/account');
    results.push({
      deviceId: snapshot.device?.id ?? 'local',
      deviceName: snapshot.device?.name ?? localDevice.name,
      platform: snapshot.device?.platform ?? localDevice.platform,
      mode: 'local',
      connected: true,
      error: null,
      snapshot,
    });
  } catch (cause) {
    results.push({
      deviceId: 'local',
      deviceName: localDevice.name,
      platform: localDevice.platform,
      mode: 'local',
      connected: false,
      error: errorMessage(cause),
      snapshot: null,
    });
  }

  const remotes = (registry?.list() ?? []).filter(entry => entry.permission === 'allow');
  const remoteResults = await Promise.all(remotes.map(async (entry): Promise<DeviceAccountSnapshotResult> => {
    try {
      const snapshot = await serverRequest<AccountSnapshot>(
        entry.endpoint,
        'GET',
        '/account',
        undefined,
        AbortSignal.timeout(8_000),
      );
      return {
        deviceId: entry.deviceId,
        deviceName: snapshot.device?.name ?? entry.name ?? entry.deviceId,
        platform: snapshot.device?.platform ?? entry.platform ?? 'unknown',
        mode: 'device',
        connected: true,
        error: null,
        snapshot,
      };
    } catch (cause) {
      return {
        deviceId: entry.deviceId,
        deviceName: entry.name ?? entry.deviceId,
        platform: entry.platform ?? 'unknown',
        mode: 'device',
        connected: false,
        error: errorMessage(cause),
        snapshot: null,
      };
    }
  }));

  return [...results, ...remoteResults];
}

export async function requestForDevice<T>(
  localEndpoint: ServerEndpoint,
  registry: DeviceEndpointRegistry | null,
  request: z.infer<typeof desktopRequestSchema>,
): Promise<T> {
  const requestedDeviceId = request.deviceId;
  const targetEndpoint = resolveDeviceEndpoint(localEndpoint, registry, requestedDeviceId);
  const url = new URL(request.path, 'http://localhost');
  const isDeviceScoped = deviceScopedPathPattern.test(url.pathname);
  let targetPath = request.path;
  if (requestedDeviceId && isDeviceScoped && request.method === 'GET') {
    if (!url.searchParams.has('deviceId')) {
      url.searchParams.set('deviceId', requestedDeviceId);
    }
    targetPath = `${url.pathname}${url.search}`;
  }
  let targetBody = request.body;
  if (
    requestedDeviceId
    && isDeviceScoped
    && request.method !== 'GET'
    && typeof targetBody === 'object'
    && targetBody !== null
    && !Array.isArray(targetBody)
  ) {
    const record = targetBody as Record<string, unknown>;
    if (record.deviceId === undefined) {
      targetBody = { ...record, deviceId: requestedDeviceId };
    }
  }
  return serverRequest<T>(targetEndpoint, request.method, targetPath, targetBody);
}

export async function serverRequest<T>(endpoint: ServerEndpoint, method: RequestMethod,
  path: string, body?: unknown, signal = AbortSignal.timeout(65_000)): Promise<T> {
  const response = await fetch(`${endpoint.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${endpoint.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const result: unknown = await response.json();
  if (!response.ok) {
    const error = z.object({ error: z.string() }).parse(result);
    throw new HttpError(response.status, error.error);
  }
  return result as T;
}

export async function loadConversation(endpoint: ServerEndpoint, sessionId: string): Promise<ConversationHistory> {
  return serverRequest<ConversationHistory>(endpoint, 'GET', `/sessions/${encodeURIComponent(sessionId)}/conversation`);
}

const eventSchema = z.object({
  id: z.number().int().nonnegative(), sessionId: z.string(), taskId: z.string().nullable(),
  type: z.string(), data: z.unknown(), createdAt: z.string(),
});

/** A frame may span chunks or share a chunk with later frames. Comments carry no cursor. */
export class EventStreamDecoder {
  private buffer = '';
  private after: number;

  constructor(private readonly sessionId: string, after: number) { this.after = after; }

  push(chunk: string): EventRecord[] {
    this.buffer += chunk;
    if (this.buffer.length > 16 * 1024 * 1024) throw new Error('Server event frame exceeds 16 MiB');
    const events: EventRecord[] = [];
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(this.buffer))) {
      const frame = this.buffer.slice(0, boundary.index);
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      const event = eventSchema.parse(JSON.parse(data));
      if (event.sessionId !== this.sessionId) throw new Error('Server event belongs to a different session');
      if (event.id <= this.after) continue;
      this.after = event.id;
      events.push(event);
    }
    return events;
  }

  get cursor(): number { return this.after; }
}

/** Reconnection is explicit in the UI: retain its cursor, then subscribe again. */
export async function followSession(endpoint: ServerEndpoint, sessionId: string, after: number,
  signal: AbortSignal, onConnected: () => void, onEvent: (event: EventRecord) => void): Promise<void> {
  const response = await fetch(`${endpoint.url}/sessions/${encodeURIComponent(sessionId)}/events/stream?after=${after}`, {
    headers: { authorization: `Bearer ${endpoint.token}` }, signal,
  });
  if (!response.ok) {
    const result = z.object({ error: z.string() }).parse(await response.json());
    throw new Error(result.error);
  }
  if (!response.body) throw new Error('Server returned an empty event stream');
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('Server returned an invalid event stream content type');
  }
  onConnected();
  const decoder = new EventStreamDecoder(sessionId, after);
  const text = new TextDecoder();
  for await (const chunk of response.body) {
    for (const event of decoder.push(text.decode(chunk, { stream: true }))) onEvent(event);
  }
  if (!signal.aborted) throw new Error('Server event stream disconnected');
}

const scheduleStreamEventSchema = z.object({
  id: z.number().int().nonnegative(),
  type: z.enum([
    'schedule.created',
    'schedule.updated',
    'schedule.deleted',
    'schedule.run_started',
    'schedule.run_updated',
    'schedule.run_completed',
    'schedule.run_failed',
    'schedule.notification',
  ]),
  data: z.unknown(),
  createdAt: z.string(),
});

export async function followSchedules(
  endpoint: ServerEndpoint,
  signal: AbortSignal,
  onConnected: () => void,
  onEvent: (event: ScheduleStreamEvent) => void,
): Promise<void> {
  const response = await fetch(`${endpoint.url}/schedules/stream`, {
    headers: { authorization: `Bearer ${endpoint.token}` },
    signal,
  });
  if (!response.ok) {
    const result = z.object({ error: z.string() }).parse(await response.json());
    throw new Error(result.error);
  }
  if (!response.body) throw new Error('Server returned an empty schedule stream');
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('Server returned an invalid schedule stream content type');
  }
  onConnected();
  let buffer = '';
  const text = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += text.decode(chunk, { stream: true });
    if (buffer.length > 16 * 1024 * 1024) throw new Error('Schedule event frame exceeds 16 MiB');
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      onEvent(scheduleStreamEventSchema.parse(JSON.parse(data)));
    }
  }
  if (!signal.aborted) throw new Error('Schedule event stream disconnected');
}

const boardStreamEventSchema = z.object({
  id: z.number().int().nonnegative(),
  type: z.enum(['board.item_updated', 'board.item_deleted']),
  data: z.unknown(),
  createdAt: z.string(),
});

export async function followBoard(
  endpoint: ServerEndpoint,
  signal: AbortSignal,
  onConnected: () => void,
  onEvent: (event: BoardStreamEvent) => void,
): Promise<void> {
  const response = await fetch(`${endpoint.url}/board/stream`, {
    headers: { authorization: `Bearer ${endpoint.token}` },
    signal,
  });
  if (!response.ok) {
    const result = z.object({ error: z.string() }).parse(await response.json());
    throw new Error(result.error);
  }
  if (!response.body) throw new Error('Server returned an empty board stream');
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('Server returned an invalid board stream content type');
  }
  onConnected();
  let buffer = '';
  const text = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += text.decode(chunk, { stream: true });
    if (buffer.length > 16 * 1024 * 1024) throw new Error('Board event frame exceeds 16 MiB');
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      onEvent(boardStreamEventSchema.parse(JSON.parse(data)));
    }
  }
  if (!signal.aborted) throw new Error('Board event stream disconnected');
}
