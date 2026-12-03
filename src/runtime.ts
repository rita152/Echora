import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { z } from 'zod';
import {
  DriverExitError,
  DriverTaskInterruptedError,
  type AgentSessionDriver,
  type DriverCallbacks,
  type DriverEventPayload,
  type DriverMcpBridgeConfig,
  type InteractionResponse,
} from './agent-driver.js';
import { discoverSlashCommands, mergeSlashCommandCatalogs } from './commands.js';
import { promptWithReferences, type FileReference } from './conversation.js';
import { loadEchoraMcpServersForSession } from './custom.js';
import {
  thinkingLevelSchema,
  type AgentHarnessId,
  type EventRecord,
  type HarnessDescriptor,
  type HarnessModelCatalogGroup,
  type ModelCatalog,
  type ModelOption,
  type ModelSelection,
  type PiThinkingLevel,
  type SessionRecord,
  type SlashCommandCatalog,
  type TaskImage,
  type TaskKind,
  type TaskRecord,
  type ThinkingLevel,
} from './domain.js';
import { registerDefaultDrivers } from './drivers/index.js';
import { listCodexModels } from './drivers/codex/codex-probe.js';
import { DriverRegistry } from './drivers/registry.js';
import { HttpError, errorMessage } from './errors.js';
import { HarnessRegistry } from './harness-registry.js';
import { Store } from './store.js';
import { WorkerTaskInterruptedError } from './worker-client.js';
import { resolveExistingDirectory } from './workspace.js';
import { isSameGitRepository } from './worktree.js';

const execFileAsync = promisify(execFile);
const defaultThinkingLevel: PiThinkingLevel = 'medium';

const CURATED_CODEX_MODELS: ReadonlyArray<{ id: string; name: string; defaultEffort: ThinkingLevel; isDefault?: boolean }> = [
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', defaultEffort: 'medium', isDefault: true },
  { id: 'gpt-5.1-codex-mini', name: 'GPT-5.1 Codex Mini', defaultEffort: 'medium' },
];

const CURATED_CLAUDE_MODELS: ReadonlyArray<{ id: string; name: string; defaultEffort: ThinkingLevel; isDefault?: boolean }> = [
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', defaultEffort: 'medium', isDefault: true },
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', defaultEffort: 'high' },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', defaultEffort: 'low' },
];

const CURATED_ANTIGRAVITY_MODELS: ReadonlyArray<{ id: string; name: string; defaultEffort: ThinkingLevel; isDefault?: boolean }> = [
  { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', defaultEffort: 'medium', isDefault: true },
  { id: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 Thinking', defaultEffort: 'high' },
  { id: 'gpt-oss', name: 'GPT-OSS', defaultEffort: 'medium' },
];

const PI_NATIVE_OAUTH_PROVIDER_HARNESS: Readonly<Record<string, AgentHarnessId>> = {
  'openai-codex': 'codex',
  'google-antigravity': 'antigravity',
  'google-gemini-cli': 'antigravity',
};

const NATIVE_ENGINE_PROVIDER_HARNESS: Readonly<Record<string, AgentHarnessId>> = {
  'openai-codex': 'codex',
  openai: 'codex',
  anthropic: 'claude-code',
  antigravity: 'antigravity',
  'google-antigravity': 'antigravity',
  'google-gemini-cli': 'antigravity',
};

type RuntimeToolRequestHandler = (
  context: {
    sessionId: string;
    sessionKind: SessionRecord['kind'];
    clientId: string;
  },
  tool: 'schedule' | 'worktree_worker',
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface McpBridgeProvider {
  issueBridgeConfig(sessionId: string, sessionKind: SessionRecord['kind']): DriverMcpBridgeConfig | undefined;
  revokeToken(token: string): Promise<void> | void;
  revokeSession(sessionId: string): Promise<void> | void;
}

export interface RuntimeOptions {
  driverRegistry?: DriverRegistry;
  harnessRegistry?: HarnessRegistry;
  mcpBridgeProvider?: McpBridgeProvider;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
}

interface PendingInteraction {
  interactionId: string;
  sessionId: string;
  taskId: string | null;
  harness: AgentHarnessId;
  createdAt: string;
}

function extractMessageSummaryText(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as {
    message?: { role?: unknown; content?: unknown };
    role?: unknown;
    text?: unknown;
    content?: unknown;
  };
  let role: unknown;
  let content: unknown;
  if (record.message) {
    role = record.message.role;
    content = record.message.content;
  } else {
    role = record.role;
    if (typeof record.text === 'string' && (role === 'assistant' || role === 'user')) {
      return record.text.trim() || null;
    }
    content = record.content;
  }
  if (role !== 'assistant' && role !== 'user') return null;
  if (typeof content === 'string') return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const joined = content
    .flatMap(block => {
      if (typeof block !== 'object' || block === null) return [];
      const b = block as { type?: unknown; text?: unknown };
      return b.type === 'text' && typeof b.text === 'string' ? [b.text] : [];
    })
    .join('')
    .trim();
  return joined || null;
}

export class Runtime {
  readonly events = new EventEmitter();
  readonly globalEvents = new EventEmitter();
  readonly driverRegistry: DriverRegistry;
  readonly harnessRegistry: HarnessRegistry;
  private readonly modelCatalog: Promise<ModelRuntime>;
  private readonly drivers = new Map<string, Promise<AgentSessionDriver>>();
  private readonly readyDrivers = new Map<string, AgentSessionDriver>();
  private readonly activeDrivers = new Map<string, AgentSessionDriver>();
  private readonly drains = new Map<string, Promise<void>>();
  private readonly activeTasks = new Map<string, TaskRecord>();
  private readonly taskImages = new Map<string, TaskImage[]>();
  private readonly abortRequests = new Set<string>();
  private readonly deletingSessions = new Set<string>();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();
  private readonly inFlightInteractions = new Set<string>();
  private readonly resolvedInteractions = new Set<string>();
  private readonly device: { id: string; name: string };
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly driverMcpTokens = new Map<AgentSessionDriver, string>();
  private readonly externalModelCache = new Map<AgentHarnessId, { checkedAt: string | null; group: HarnessModelCatalogGroup }>();
  private toolRequestHandler: RuntimeToolRequestHandler | null = null;
  private mcpBridgeProvider: McpBridgeProvider | null = null;
  private closing = false;

  constructor(
    readonly store: Store,
    private readonly dataDir: string,
    private readonly agentDir: string,
    device: { id: string; name: string } = { id: 'local', name: 'local' },
    options: RuntimeOptions = {},
  ) {
    this.device = device;
    const explicitHome = options.homedir ?? options.env?.HOME;
    this.home = explicitHome ?? osHomedir();
    if (options.env) {
      const cloned: NodeJS.ProcessEnv = {
        ...options.env,
        ...(options.homedir ? { HOME: options.homedir } : {}),
      };
      if (explicitHome && !options.env.CODEX_HOME) {
        delete cloned.CODEX_HOME;
      }
      this.env = cloned;
    } else if (options.homedir) {
      const cloned: NodeJS.ProcessEnv = { ...process.env, HOME: options.homedir };
      delete cloned.CODEX_HOME;
      this.env = cloned;
    } else {
      this.env = process.env;
    }
    this.mcpBridgeProvider = options.mcpBridgeProvider ?? null;
    this.events.setMaxListeners(0);
    this.globalEvents.setMaxListeners(0);
    if (options.driverRegistry) {
      this.driverRegistry = options.driverRegistry;
    } else {
      const registry = new DriverRegistry();
      registerDefaultDrivers(registry, {
        homedir: this.home,
        env: this.env,
      });
      this.driverRegistry = registry;
    }
    this.harnessRegistry = options.harnessRegistry ?? new HarnessRegistry({
      agentDir: this.agentDir,
      driverRegistry: this.driverRegistry,
      homedir: this.home,
      env: this.env,
    });
    this.modelCatalog = ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'),
      modelsPath: join(agentDir, 'models.json'),
    });
  }

  async refreshModels(providerId?: string): Promise<void> {
    const runtime = await this.modelCatalog;
    await runtime.refresh({
      allowNetwork: false,
      ...(providerId ? { providers: [providerId] } : {}),
    });
  }

  /** Gracefully recycle idle driver processes across harnesses so updated skills/extensions/MCP configs take effect. */
  async recycleIdleWorkers(affectedCwd?: string, affectedHarness?: AgentHarnessId): Promise<void> {
    const resolvedAffectedCwd = affectedCwd
      ? await realpath(affectedCwd).catch(() => resolve(affectedCwd))
      : undefined;
    const gitSameRepoCache = new Map<string, boolean>();
    const closing: Promise<void>[] = [];
    for (const [sessionId, driver] of [...this.readyDrivers.entries()]) {
      if (this.activeTasks.has(sessionId) || this.drains.has(sessionId)) continue;
      if (resolvedAffectedCwd || affectedHarness) {
        const session = this.store.getSession(sessionId);
        if (affectedHarness && (session?.harness ?? 'pi') !== affectedHarness) continue;
        if (resolvedAffectedCwd && session) {
          const resolvedSessionCwd = await realpath(session.cwd).catch(() => resolve(session.cwd));
          if (resolvedSessionCwd !== resolvedAffectedCwd) {
            let sameRepo = gitSameRepoCache.get(resolvedSessionCwd);
            if (sameRepo === undefined) {
              sameRepo = await isSameGitRepository(resolvedAffectedCwd, resolvedSessionCwd);
              gitSameRepoCache.set(resolvedSessionCwd, sameRepo);
            }
            if (!sameRepo) continue;
          }
        }
        // Re-check liveness after async path/git checks to avoid racing newly scheduled work.
        if (
          this.activeTasks.has(sessionId)
          || this.drains.has(sessionId)
          || this.readyDrivers.get(sessionId) !== driver
        ) {
          continue;
        }
      }
      this.readyDrivers.delete(sessionId);
      if (this.activeDrivers.get(sessionId) === driver) this.activeDrivers.delete(sessionId);
      this.drivers.delete(sessionId);
      this.revokeDriverMcpToken(driver);
      closing.push(driver.close().catch(() => undefined));
    }
    await Promise.allSettled(closing);
  }

  setToolRequestHandler(handler: RuntimeToolRequestHandler): void {
    this.toolRequestHandler = handler;
  }

  setMcpBridgeProvider(provider: McpBridgeProvider | null): void {
    this.mcpBridgeProvider = provider;
  }

  getActiveClientId(sessionId: string): string {
    return this.activeTasks.get(sessionId)?.clientId ?? 'agent-mcp';
  }

  private revokeDriverMcpToken(driver: AgentSessionDriver | undefined): void {
    if (!driver) return;
    const token = this.driverMcpTokens.get(driver);
    if (!token) return;
    this.driverMcpTokens.delete(driver);
    void Promise.resolve(this.mcpBridgeProvider?.revokeToken(token)).catch(() => undefined);
  }

  recoverOnBoot(): void {
    this.store.recoverRunningTasks();
  }

  scheduleQueuedTasks(): void {
    if (this.closing) return;
    for (const session of this.store.listSessions()) {
      if (this.store.nextQueuedTask(session.id)) this.schedule(session.id);
    }
  }

  start(): void {
    this.recoverOnBoot();
    this.scheduleQueuedTasks();
  }

  getSession(id: string): SessionRecord {
    if (this.deletingSessions.has(id)) throw new HttpError(409, 'Session is being deleted');
    const session = this.store.getSession(id);
    if (!session) throw new HttpError(404, 'Session not found');
    return session;
  }

  async createSession(
    cwd: string,
    model: ModelSelection | null,
    details: Pick<SessionRecord, 'title' | 'kind' | 'parentSessionId'> & {
      projectId?: string | null;
      worktreeId?: string | null;
      harness?: AgentHarnessId;
      externalSessionId?: string | null;
      harnessConfig?: Record<string, unknown> | null;
    } = {
      title: '新会话', kind: 'orchestrator', parentSessionId: null,
    },
    preferences: {
      thinkingLevel?: ThinkingLevel;
      modelOverride?: ModelSelection | null;
    } = {},
  ): Promise<SessionRecord> {
    const directory = await resolveExistingDirectory(cwd, error => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return new HttpError(400, `Cannot open cwd: ${errorMessage(error)}`);
      return error;
    });
    if (details.kind === 'orchestrator' && details.parentSessionId !== null) {
      throw new HttpError(400, 'An orchestrator cannot have a parent session');
    }
    let resolvedHarness: AgentHarnessId = details.harness ?? 'pi';
    let resolvedHarnessConfig: Record<string, unknown> | null = details.harnessConfig ?? null;
    if (details.kind !== 'orchestrator') {
      if (details.parentSessionId === null) throw new HttpError(400, 'Side chats and workers require a parent orchestrator');
      const parent = this.getSession(details.parentSessionId);
      if (parent.kind !== 'orchestrator') throw new HttpError(400, 'Parent session must be an orchestrator');
      if (parent.cwd !== directory) {
        const allowWorktreeBinding = details.kind === 'worker' && await isSameGitRepository(parent.cwd, directory);
        if (!allowWorktreeBinding) {
          throw new HttpError(400, 'Child sessions must use the parent working directory');
        }
      }
      if (details.harness === undefined) {
        resolvedHarness = parent.harness ?? 'pi';
      }
      if (details.harnessConfig === undefined && resolvedHarness === (parent.harness ?? 'pi')) {
        resolvedHarnessConfig = parent.harnessConfig ?? null;
      }
      if (resolvedHarness === (parent.harness ?? 'pi')) {
        model ??= parent.model;
        preferences.modelOverride ??= parent.modelOverride;
        preferences.thinkingLevel ??= parent.thinkingLevel ?? undefined;
      }
    }
    const matchedWorktree = this.store.getWorktreeByPath(directory);
    const worktreeId = details.worktreeId !== undefined ? details.worktreeId : (matchedWorktree?.id ?? null);
    const projectId = details.projectId !== undefined ? details.projectId : (matchedWorktree?.projectId ?? null);
    const timestamp = new Date().toISOString();
    const session = this.store.createSession({
      id: randomUUID(),
      cwd: directory,
      model,
      modelOverride: preferences.modelOverride ?? null,
      thinkingLevel: preferences.thinkingLevel ?? null,
      sessionFile: null,
      projectId,
      worktreeId,
      harness: resolvedHarness,
      externalSessionId: details.externalSessionId ?? null,
      harnessConfig: resolvedHarnessConfig,
      createdAt: timestamp,
      updatedAt: timestamp,
      title: details.title,
      kind: details.kind,
      parentSessionId: details.parentSessionId,
    });
    this.publish(session.id, null, 'session.created', session);
    return session;
  }

  submit(
    sessionId: string,
    clientId: string,
    kind: TaskKind,
    text: string,
    images: TaskImage[] = [],
    meta?: { scheduleId?: string | null },
  ): TaskRecord {
    if (this.getSession(sessionId).kind === 'worker') throw new HttpError(403, 'Worker sessions are read-only');
    return this.enqueueTask(sessionId, clientId, kind, text, images, meta);
  }

  private requireOwnedWorker(
    orchestratorSessionId: string,
    workerSessionId: string,
    nonOrchestratorMessage: string,
  ): { parent: SessionRecord; worker: SessionRecord } {
    const parent = this.getSession(orchestratorSessionId);
    if (parent.kind !== 'orchestrator') throw new HttpError(403, nonOrchestratorMessage);
    const worker = this.getSession(workerSessionId);
    if (worker.kind !== 'worker' || worker.parentSessionId !== parent.id) {
      throw new HttpError(404, 'Target worker session does not belong to this orchestrator');
    }
    return { parent, worker };
  }

  /** Orchestrator-authorized dispatch into a parallel worker bound to an isolated worktree. */
  dispatchToWorker(
    orchestratorSessionId: string,
    workerSessionId: string,
    clientId: string,
    text: string,
    images: TaskImage[] = [],
  ): TaskRecord {
    const { parent, worker } = this.requireOwnedWorker(
      orchestratorSessionId,
      workerSessionId,
      'Only orchestrator sessions can dispatch work to workers',
    );
    const task = this.enqueueTask(worker.id, clientId, 'prompt', text, images);
    this.publish(parent.id, null, 'worker.dispatched', {
      workerSessionId: worker.id,
      workerTitle: worker.title,
      workerCwd: worker.cwd,
      workerHarness: worker.harness ?? 'pi',
      taskId: task.id,
      prompt: text,
    });
    return task;
  }

  async abortWorkerTasks(orchestratorSessionId: string, workerSessionId: string): Promise<TaskRecord[]> {
    const { worker } = this.requireOwnedWorker(
      orchestratorSessionId,
      workerSessionId,
      'Only orchestrator sessions can stop workers',
    );
    const pending = this.store.listTasks(worker.id).filter(t => t.status === 'queued' || t.status === 'running');
    const results: TaskRecord[] = [];
    for (const task of pending) {
      results.push(await this.abort(task.id));
    }
    return results;
  }

  private enqueueTask(
    sessionId: string,
    clientId: string,
    kind: TaskKind,
    text: string,
    images: TaskImage[] = [],
    meta?: { scheduleId?: string | null },
  ): TaskRecord {
    if (this.closing) throw new HttpError(503, 'Server is shutting down');
    const task: TaskRecord = {
      id: randomUUID(), sessionId, clientId, kind, text, status: 'queued', error: null,
      createdAt: new Date().toISOString(), finishedAt: null,
    };
    const event = this.store.transaction(() => {
      this.store.createTask(task, meta);
      return this.store.appendEvent(sessionId, task.id, 'task.queued', task);
    });
    if (images.length) this.taskImages.set(task.id, images);
    this.events.emit(sessionId, event);
    this.schedule(sessionId);
    return task;
  }

  renameSession(sessionId: string, title: string): SessionRecord {
    this.getSession(sessionId);
    const session = this.store.renameSession(sessionId, title);
    this.publish(sessionId, null, 'session.updated', session);
    return session;
  }

  async listModels(filterHarness?: AgentHarnessId): Promise<ModelCatalog> {
    const runtime = await this.modelCatalog;
    if (!filterHarness || filterHarness === 'pi') {
      this.assertModelCatalogLoaded(runtime);
    }
    const settings = await this.readModelDefaults();
    const allDescriptors = await this.harnessRegistry.list();
    const registeredHarnesses = new Set<AgentHarnessId>(allDescriptors.map((item) => item.id));
    const descriptors = filterHarness
      ? [await this.harnessRegistry.check(filterHarness)]
      : allDescriptors;

    const byHarness: Partial<Record<AgentHarnessId, HarnessModelCatalogGroup>> = {};
    const allModels: ModelOption[] = [];

    for (const descriptor of descriptors) {
      if (!descriptor.installed) continue;
      if (descriptor.id !== 'pi' && !this.driverRegistry.hasDriver(descriptor.id)) continue;

      let group: HarnessModelCatalogGroup | null = null;
      if (descriptor.id === 'pi') {
        const isFilteredNativeOAuth = (provider: string): boolean => {
          const nativeHarness = PI_NATIVE_OAUTH_PROVIDER_HARNESS[provider];
          return Boolean(nativeHarness && registeredHarnesses.has(nativeHarness));
        };
        const piModels: ModelOption[] = runtime.getAvailableSnapshot()
          .filter((model) => !isFilteredNativeOAuth(model.provider))
          .map((model) => {
            const levels = getSupportedThinkingLevels(model);
            const isDefault = Boolean(
              settings.model
              && !isFilteredNativeOAuth(settings.model.provider)
              && model.provider === settings.model.provider
              && model.id === settings.model.modelId,
            );
            return {
              harness: 'pi',
              provider: model.provider,
              modelId: model.id,
              name: model.name,
              displayName: model.name,
              reasoning: model.reasoning,
              supportsReasoning: model.reasoning,
              thinkingLevels: levels,
              effortLevels: levels,
              defaultEffort: model.reasoning ? settings.thinkingLevel : null,
              input: model.input,
              supportsImages: model.input.includes('image'),
              isDefault,
            };
          });
        const defaultPiModel = settings.model
          ? (!isFilteredNativeOAuth(settings.model.provider)
            ? { ...settings.model, harness: 'pi' as const }
            : (piModels[0] ? { harness: 'pi' as const, provider: piModels[0].provider, modelId: piModels[0].modelId } : null))
          : null;
        group = {
          models: piModels,
          defaultModel: defaultPiModel,
          defaultThinkingLevel: settings.thinkingLevel,
        };
      } else if (descriptor.id === 'codex') {
        group = await this.buildCodexModelGroup(descriptor);
      } else if (descriptor.id === 'claude-code') {
        group = this.buildClaudeModelGroup();
      } else if (descriptor.id === 'antigravity') {
        group = await this.buildAntigravityModelGroup(descriptor);
      }

      if (group) {
        byHarness[descriptor.id] = group;
        allModels.push(...group.models);
      }
    }

    const preferredGroup = filterHarness
      ? byHarness[filterHarness]
      : (byHarness.pi ?? Object.values(byHarness)[0]);

    return {
      models: allModels,
      byHarness,
      defaultModel: preferredGroup?.defaultModel ?? (settings.model ? { ...settings.model, harness: 'pi' } : null),
      defaultThinkingLevel: preferredGroup?.defaultThinkingLevel ?? settings.thinkingLevel,
    };
  }

  private async buildCodexModelGroup(descriptor: HarnessDescriptor): Promise<HarnessModelCatalogGroup> {
    const cacheKey = `${descriptor.executablePath ?? ''}|${descriptor.checkedAt ?? ''}`;
    const cached = this.externalModelCache.get('codex');
    if (cached && cached.checkedAt === cacheKey) {
      return cached.group;
    }

    let models: ModelOption[] = [];
    if (descriptor.executablePath && this.env.ECHORA_OFFLINE_PROBE_ONLY !== '1') {
      try {
        const listed = await listCodexModels({
          executablePath: descriptor.executablePath,
          homedir: this.home,
          env: this.env,
          timeoutMs: 2_500,
        });
        models = listed.map((item) => {
          const efforts: ThinkingLevel[] = item.supportedReasoningEfforts?.length
            ? item.supportedReasoningEfforts.map((e) => e.reasoningEffort)
            : ['low', 'medium', 'high', 'xhigh'];
          const inputModalities = (item.inputModalities ?? ['text', 'image'])
            .filter((entry): entry is 'text' | 'image' => entry === 'text' || entry === 'image');
          const input: Array<'text' | 'image'> = inputModalities.length > 0 ? inputModalities : ['text'];
          const defaultEffort = item.defaultReasoningEffort ?? efforts[Math.min(1, efforts.length - 1)] ?? 'medium';
          const modelId = item.model || item.id;
          const displayName = item.displayName || modelId;
          return {
            harness: 'codex',
            provider: 'openai',
            modelId,
            name: displayName,
            displayName,
            reasoning: efforts.length > 0,
            supportsReasoning: efforts.length > 0,
            thinkingLevels: efforts,
            effortLevels: efforts,
            defaultEffort,
            input,
            supportsImages: input.includes('image'),
            isDefault: Boolean(item.isDefault),
          };
        });
      } catch {
        models = [];
      }
    }

    if (models.length === 0) {
      const efforts: ThinkingLevel[] = ['low', 'medium', 'high', 'xhigh'];
      models = CURATED_CODEX_MODELS.map((item) => ({
        harness: 'codex',
        provider: 'openai',
        modelId: item.id,
        name: item.name,
        displayName: item.name,
        reasoning: true,
        supportsReasoning: true,
        thinkingLevels: efforts,
        effortLevels: efforts,
        defaultEffort: item.defaultEffort,
        input: ['text', 'image'],
        supportsImages: true,
        isDefault: Boolean(item.isDefault),
      }));
    }

    const defaultEntry = models.find((m) => m.isDefault) ?? models[0] ?? null;
    const group: HarnessModelCatalogGroup = {
      models,
      defaultModel: defaultEntry
        ? { harness: 'codex', provider: defaultEntry.provider, modelId: defaultEntry.modelId }
        : null,
      defaultThinkingLevel: defaultEntry?.defaultEffort ?? 'medium',
    };
    this.externalModelCache.set('codex', { checkedAt: cacheKey, group });
    return group;
  }

  private buildClaudeModelGroup(): HarnessModelCatalogGroup {
    const efforts: ThinkingLevel[] = ['off', 'low', 'medium', 'high', 'max'];
    const models: ModelOption[] = CURATED_CLAUDE_MODELS.map((item) => ({
      harness: 'claude-code',
      provider: 'anthropic',
      modelId: item.id,
      name: item.name,
      displayName: item.name,
      reasoning: true,
      supportsReasoning: true,
      thinkingLevels: efforts,
      effortLevels: efforts,
      defaultEffort: item.defaultEffort,
      input: ['text', 'image'],
      supportsImages: true,
      isDefault: Boolean(item.isDefault),
    }));
    const defaultEntry = models.find((m) => m.isDefault) ?? models[0] ?? null;
    return {
      models,
      defaultModel: defaultEntry
        ? { harness: 'claude-code', provider: defaultEntry.provider, modelId: defaultEntry.modelId }
        : null,
      defaultThinkingLevel: defaultEntry?.defaultEffort ?? 'medium',
    };
  }

  private async buildAntigravityModelGroup(descriptor: HarnessDescriptor): Promise<HarnessModelCatalogGroup> {
    const cacheKey = `${descriptor.executablePath ?? ''}|${descriptor.checkedAt ?? ''}`;
    const cached = this.externalModelCache.get('antigravity');
    if (cached && cached.checkedAt === cacheKey) {
      return cached.group;
    }

    const efforts: ThinkingLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
    let models: ModelOption[] = [];
    if (descriptor.executablePath && this.env.ECHORA_OFFLINE_PROBE_ONLY !== '1') {
      try {
        const { stdout } = await execFileAsync(descriptor.executablePath, ['models'], {
          timeout: 2_500,
          env: {
            ...this.env,
            HOME: this.home,
          },
        });
        const text = typeof stdout === 'string' ? stdout.trim() : String(stdout).trim();
        if (text.startsWith('{') || text.startsWith('[')) {
          const parsed = JSON.parse(text) as { models?: Array<{ id?: unknown; name?: unknown }> } | Array<{ id?: unknown; name?: unknown }>;
          const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.models) ? parsed.models : []);
          models = list
            .filter((m): m is { id: string; name?: string } => typeof m?.id === 'string' && m.id.trim().length > 0)
            .map((m, idx) => ({
              harness: 'antigravity',
              provider: 'antigravity',
              modelId: m.id.trim(),
              name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id.trim(),
              displayName: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id.trim(),
              reasoning: true,
              supportsReasoning: true,
              thinkingLevels: efforts,
              effortLevels: efforts,
              defaultEffort: 'medium',
              input: ['text', 'image'],
              supportsImages: true,
              isDefault: idx === 0,
            }));
        }
      } catch {
        models = [];
      }
    }

    if (models.length === 0) {
      models = CURATED_ANTIGRAVITY_MODELS.map((item) => ({
        harness: 'antigravity',
        provider: 'antigravity',
        modelId: item.id,
        name: item.name,
        displayName: item.name,
        reasoning: true,
        supportsReasoning: true,
        thinkingLevels: efforts,
        effortLevels: efforts,
        defaultEffort: item.defaultEffort,
        input: ['text', 'image'],
        supportsImages: true,
        isDefault: Boolean(item.isDefault),
      }));
    }

    const defaultEntry = models.find((m) => m.isDefault) ?? models[0] ?? null;
    const group: HarnessModelCatalogGroup = {
      models,
      defaultModel: defaultEntry
        ? { harness: 'antigravity', provider: defaultEntry.provider, modelId: defaultEntry.modelId }
        : null,
      defaultThinkingLevel: defaultEntry?.defaultEffort ?? 'medium',
    };
    this.externalModelCache.set('antigravity', { checkedAt: cacheKey, group });
    return group;
  }

  async setSessionModel(
    sessionId: string,
    model: ModelSelection & { harness?: AgentHarnessId },
    thinkingLevel?: ThinkingLevel,
    explicit = true,
  ): Promise<{ session: SessionRecord; thinkingLevel: ThinkingLevel }> {
    const session = this.getSession(sessionId);
    if (session.kind === 'worker') throw new HttpError(403, 'Worker sessions are read-only');
    const harness = session.harness ?? 'pi';
    if (model.harness !== undefined && model.harness !== harness) {
      throw new HttpError(400, `Model harness "${model.harness}" conflicts with locked session harness "${harness}"`);
    }
    const selection: ModelSelection = { provider: model.provider, modelId: model.modelId };
    let level: ThinkingLevel;
    if (harness === 'pi') {
      const nativeHarness = PI_NATIVE_OAUTH_PROVIDER_HARNESS[selection.provider];
      if (nativeHarness) {
        const descriptors = await this.harnessRegistry.list();
        if (descriptors.some((item) => item.id === nativeHarness)) {
          throw new HttpError(
            400,
            `Provider "${selection.provider}" is bound to native engine "${nativeHarness}" and cannot be used in a Pi session`,
          );
        }
      }
      const catalog = await this.modelCatalog;
      this.assertModelCatalogLoaded(catalog);
      const selected = catalog.getAvailableSnapshot().find(candidate => candidate.provider === selection.provider && candidate.id === selection.modelId);
      if (!selected) throw new HttpError(400, `Pi model is not available: ${selection.provider}/${selection.modelId}`);
      const rawLevel = thinkingLevel ?? session.thinkingLevel ?? (await this.readModelDefaults()).thinkingLevel;
      const piLevel = thinkingLevelSchema.safeParse(rawLevel);
      if (!piLevel.success) {
        throw new HttpError(400, `Invalid Pi thinking level: ${rawLevel}`);
      }
      level = clampThinkingLevel(selected, piLevel.data);
    } else {
      const providerOwner = NATIVE_ENGINE_PROVIDER_HARNESS[selection.provider];
      if (providerOwner && providerOwner !== harness) {
        throw new HttpError(
          400,
          `Provider "${selection.provider}" belongs to "${providerOwner}" and conflicts with locked session harness "${harness}"`,
        );
      }
      const rawLevel = thinkingLevel ?? session.thinkingLevel ?? defaultThinkingLevel;
      const trimmed = typeof rawLevel === 'string' ? rawLevel.trim() : '';
      if (!trimmed) {
        throw new HttpError(400, 'Thinking level cannot be empty');
      }
      level = trimmed;
    }

    this.getSession(sessionId);
    let updated = this.store.updateSessionModel(
      sessionId,
      selection,
      level,
      explicit ? selection : null,
    );

    if (harness !== 'pi') {
      const driver = this.readyDrivers.get(sessionId);
      if (driver?.available && !this.activeTasks.has(sessionId) && !this.drains.has(sessionId)) {
        try {
          const applied = await driver.setModel(selection, level);
          this.store.confirmSessionModel(sessionId, selection, level);
          updated = this.store.getSession(sessionId) ?? updated;
          if (applied.thinkingLevel) level = applied.thinkingLevel;
        } catch (error) {
          const pending = this.store.pendingSessionModel(sessionId);
          if (pending) {
            const restored = this.store.cancelSessionModelChange(sessionId, pending, driver.modelSelection);
            if (restored) this.publish(sessionId, null, 'session.updated', restored);
          }
          throw error;
        }
      }
    }

    this.publish(sessionId, null, 'session.updated', updated);
    return { session: updated, thinkingLevel: level };
  }

  private async readModelDefaults(): Promise<{
    model: ModelSelection | null;
    thinkingLevel: PiThinkingLevel;
  }> {
    let content: string;
    try {
      content = await readFile(join(this.agentDir, 'settings.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { model: null, thinkingLevel: defaultThinkingLevel };
      }
      throw error;
    }
    const settings = z.object({
      defaultProvider: z.string().min(1).optional(),
      defaultModel: z.string().min(1).optional(),
      defaultThinkingLevel: thinkingLevelSchema.optional(),
    }).passthrough().parse(JSON.parse(content));
    return {
      model: settings.defaultProvider && settings.defaultModel
        ? { provider: settings.defaultProvider, modelId: settings.defaultModel }
        : null,
      thinkingLevel: settings.defaultThinkingLevel ?? defaultThinkingLevel,
    };
  }

  private assertModelCatalogLoaded(runtime: ModelRuntime): void {
    const error = runtime.getError();
    if (error) throw new Error(`Cannot load Pi models: ${error}`);
  }

  async deleteSession(sessionId: string, stopTerminals: (id: string) => Promise<void>): Promise<string[]> {
    this.getSession(sessionId);
    const ids = new Set(this.store.sessionDescendantIds(sessionId));
    for (const id of ids) this.deletingSessions.add(id);
    try {
      for (const id of ids) {
        this.clearSessionPendingInteractions(id, false);
        const aborting = this.store.listTasks(id)
          .filter(task => task.status === 'queued' || task.status === 'running')
          .map(task => this.abort(task.id));
        const stoppingTerminals = Promise.resolve().then(() => stopTerminals(id));
        await Promise.allSettled([...aborting, stoppingTerminals]);
        const loading = this.drivers.get(id);
        const activeDriver = this.activeDrivers.get(id);
        this.revokeDriverMcpToken(activeDriver);
        await activeDriver?.close().catch(() => undefined);
        void Promise.resolve(this.mcpBridgeProvider?.revokeSession(id)).catch(() => undefined);
        if (loading) {
          await loading.catch(() => undefined);
          this.drivers.delete(id);
          this.readyDrivers.delete(id);
          this.activeDrivers.delete(id);
        }
        await this.drains.get(id)?.catch(() => undefined);
      }
      const exclusiveAssetIds = this.store.listSessionExclusiveImageAssetIds(ids);
      const deletedIds = this.store.deleteSession(sessionId);
      await Promise.allSettled([
        ...deletedIds.map(id => rm(join(this.dataDir, 'sessions', id), { recursive: true, force: true })),
        ...exclusiveAssetIds.map(id => rm(join(this.dataDir, 'image-assets', id), { recursive: true, force: true })),
      ]);
      return deletedIds;
    } finally {
      for (const id of ids) this.deletingSessions.delete(id);
    }
  }

  handoff(sessionId: string, clientId: string, text: string): TaskRecord {
    const session = this.getSession(sessionId);
    if (session.kind !== 'side_chat' || session.parentSessionId === null) throw new HttpError(400, 'Only side chats can hand off a discussion');
    const task = this.submit(session.parentSessionId, clientId, 'prompt', `来自 side chat「${session.title}」的讨论结果（${session.id}）：\n\n${text}`);
    this.publish(sessionId, null, 'side_chat.handoff', { targetSessionId: session.parentSessionId, taskId: task.id, text });
    return task;
  }

  async handoffToHarness(
    sessionId: string,
    options: {
      clientId: string;
      targetHarness: AgentHarnessId;
      text?: string;
      title?: string;
      model?: ModelSelection | null;
      thinkingLevel?: ThinkingLevel;
      harnessConfig?: Record<string, unknown> | null;
      references?: FileReference[];
      submit?: boolean;
    },
  ): Promise<{ session: SessionRecord; task: TaskRecord | null }> {
    const source = this.getSession(sessionId);
    const events = this.store.latestMessageEvents(source.id, 50);
    const snippets: string[] = [];
    for (const event of events) {
      const summary = extractMessageSummaryText(event.data);
      if (summary) snippets.push(summary);
    }
    const recentSnippets = snippets.slice(-3);
    const lines: string[] = [
      `来自 ${source.harness ?? 'pi'} 会话「${source.title}」（${source.id}）的跨 Agent 交接：`,
    ];
    if (recentSnippets.length > 0) {
      lines.push('', '历史上下文摘要：', ...recentSnippets.map(item => `- ${item}`));
    }
    if (options.text?.trim()) {
      lines.push('', '交接指令：', options.text.trim());
    }
    const rawPrompt = lines.join('\n');
    const finalPrompt = options.references?.length
      ? promptWithReferences(rawPrompt, options.references)
      : rawPrompt;

    const sourceHarness = source.harness ?? 'pi';
    const isSameHarnessFork = options.targetHarness === sourceHarness && Boolean(source.externalSessionId);
    let targetExternalSessionId: string | null = null;
    let targetHarnessConfig: Record<string, unknown> | null = options.harnessConfig
      ? { ...options.harnessConfig }
      : null;

    if (isSameHarnessFork && source.externalSessionId) {
      if (options.targetHarness === 'codex') {
        if (typeof targetHarnessConfig?.forkFromSessionId !== 'string' || !targetHarnessConfig.forkFromSessionId.trim()) {
          targetHarnessConfig = {
            ...(targetHarnessConfig ?? {}),
            forkFromSessionId: source.externalSessionId,
          };
        }
      } else if (options.targetHarness === 'claude-code') {
        if (targetHarnessConfig?.forkSession === false) {
          targetExternalSessionId = source.externalSessionId;
        } else {
          if (typeof targetHarnessConfig?.forkFromSessionId !== 'string' || !targetHarnessConfig.forkFromSessionId.trim()) {
            targetHarnessConfig = {
              ...(targetHarnessConfig ?? {}),
              forkFromSessionId: source.externalSessionId,
            };
          }
          if (targetHarnessConfig?.forkSession === true) {
            const { forkSession: _omitForkSession, ...rest } = targetHarnessConfig;
            targetHarnessConfig = Object.keys(rest).length > 0 ? rest : null;
          }
        }
      }
    }

    const targetSession = await this.createSession(
      source.cwd,
      options.model ?? null,
      {
        title: options.title?.trim() || `${source.title} (${options.targetHarness})`,
        kind: 'orchestrator',
        parentSessionId: null,
        projectId: source.projectId ?? null,
        worktreeId: source.worktreeId ?? null,
        harness: options.targetHarness,
        ...(targetExternalSessionId ? { externalSessionId: targetExternalSessionId } : {}),
        harnessConfig: targetHarnessConfig,
      },
      {
        thinkingLevel: options.thinkingLevel,
        modelOverride: options.model ?? null,
      },
    );

    const payload = {
      sourceSessionId: source.id,
      sourceHarness: source.harness ?? 'pi',
      targetSessionId: targetSession.id,
      targetHarness: options.targetHarness,
      text: options.text?.trim() ?? null,
    };
    this.publish(source.id, null, 'session.handoff', payload);
    this.publish(targetSession.id, null, 'session.handoff', payload);

    const shouldSubmit = options.submit !== false && finalPrompt.trim().length > 0;
    const task = shouldSubmit
      ? this.submit(targetSession.id, options.clientId, 'prompt', finalPrompt)
      : null;

    return { session: targetSession, task };
  }

  private interactionKey(sessionId: string, interactionId: string): string {
    return `${sessionId}:${interactionId}`;
  }

  async respondInteraction(
    sessionId: string,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<{ ok: true; interactionId: string; status: 'resolved' }> {
    this.getSession(sessionId);
    const resolvedKey = this.interactionKey(sessionId, interactionId);
    const pending = this.pendingInteractions.get(resolvedKey);
    if (!pending) {
      if (this.resolvedInteractions.has(resolvedKey) || this.store.hasInteractionEvent(sessionId, interactionId)) {
        throw new HttpError(409, 'Interaction has already been resolved');
      }
      throw new HttpError(404, 'Interaction not found');
    }
    if (this.inFlightInteractions.has(resolvedKey)) {
      throw new HttpError(409, 'Interaction response is already in progress');
    }

    const driver = this.readyDrivers.get(sessionId);
    if (!driver?.available) {
      this.resolvePendingInteraction(sessionId, interactionId, 'cancelled', undefined, undefined, 'Session driver is no longer available');
      throw new HttpError(409, 'Session driver is no longer available');
    }

    this.inFlightInteractions.add(resolvedKey);
    try {
      await driver.respondInteraction(interactionId, response);
    } catch (error) {
      this.resolvePendingInteraction(
        sessionId,
        interactionId,
        'cancelled',
        undefined,
        undefined,
        errorMessage(error),
      );
      throw error;
    } finally {
      this.inFlightInteractions.delete(resolvedKey);
    }

    const resolution = response.decision === 'allow'
      ? 'allowed'
      : response.decision === 'allow_session'
        ? 'allowed_session'
        : response.decision === 'deny'
          ? 'denied'
          : response.decision === 'cancel'
            ? 'cancelled'
            : (response.answers !== undefined || response.updatedInput !== undefined ? 'answered' : 'allowed');

    this.resolvePendingInteraction(
      sessionId,
      interactionId,
      resolution,
      response.decision,
      response.answers,
      response.reason,
      response.updatedInput,
    );

    return { ok: true, interactionId, status: 'resolved' };
  }

  private resolvePendingInteraction(
    sessionId: string,
    interactionId: string,
    resolution: 'allowed' | 'allowed_session' | 'denied' | 'answered' | 'cancelled',
    decision?: InteractionResponse['decision'],
    answers?: Record<string, string | string[]>,
    reason?: string,
    updatedInput?: Record<string, unknown>,
    publishEvent = true,
  ): void {
    const resolvedKey = this.interactionKey(sessionId, interactionId);
    const pending = this.pendingInteractions.get(resolvedKey);
    if (!pending) return;
    this.pendingInteractions.delete(resolvedKey);
    if (this.resolvedInteractions.has(resolvedKey)) return;
    this.resolvedInteractions.add(resolvedKey);
    if (publishEvent && !this.deletingSessions.has(pending.sessionId) && this.store.getSession(pending.sessionId)) {
      this.publish(pending.sessionId, pending.taskId, 'agent.interaction_resolved', {
        harness: pending.harness,
        interactionId,
        resolution,
        ...(decision !== undefined ? { decision } : {}),
        ...(answers !== undefined ? { answers } : {}),
        ...(updatedInput !== undefined ? { updatedInput } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
    }
  }

  private clearSessionPendingInteractions(sessionId: string, publishEvent = true, taskId?: string): void {
    for (const pending of [...this.pendingInteractions.values()]) {
      if (pending.sessionId !== sessionId) continue;
      if (taskId !== undefined && pending.taskId !== null && pending.taskId !== taskId) continue;
      this.resolvePendingInteraction(
        pending.sessionId,
        pending.interactionId,
        'cancelled',
        undefined,
        undefined,
        undefined,
        undefined,
        publishEvent,
      );
    }
  }

  async abort(taskId: string): Promise<TaskRecord> {
    const task = this.store.getTask(taskId);
    if (!task) throw new HttpError(404, 'Task not found');
    if (task.status === 'queued') {
      this.clearSessionPendingInteractions(task.sessionId, !this.deletingSessions.has(task.sessionId), task.id);
      return this.transitionTask(task, 'aborted', null);
    }
    if (task.status === 'running') {
      this.abortRequests.add(task.id);
      this.clearSessionPendingInteractions(task.sessionId, !this.deletingSessions.has(task.sessionId), task.id);
      // drain observes abortRequests before dispatch. Initialization must not
      // block this HTTP request, and has no driver run to interrupt yet.
      await Promise.resolve(this.readyDrivers.get(task.sessionId)?.abort()).catch(() => undefined);
    }
    return task;
  }

  async snapshot(sessionId: string): Promise<unknown> {
    this.getSession(sessionId);
    const driver = await this.loadDriver(sessionId);
    return driver.snapshot();
  }

  async listCommands(
    cwd: string,
    sessionId: string | null = null,
    harnessOverride?: AgentHarnessId,
  ): Promise<SlashCommandCatalog> {
    const session = sessionId ? this.store.getSession(sessionId) : undefined;
    const harness: AgentHarnessId = harnessOverride ?? session?.harness ?? 'pi';
    const base = await discoverSlashCommands({
      cwd,
      agentDir: this.agentDir,
      sessionId,
      harness,
      homedir: this.home,
      env: this.env,
    });
    if (sessionId) {
      const driver = this.readyDrivers.get(sessionId);
      if (driver?.available) {
        try {
          const driverCatalog = await driver.listCommands(cwd);
          return mergeSlashCommandCatalogs(cwd, sessionId, harness, base, driverCatalog);
        } catch {
          // Fall back to direct resource discovery if driver catalog is unavailable.
        }
      }
    }
    return mergeSlashCommandCatalogs(cwd, sessionId, harness, base);
  }

  private schedule(sessionId: string): void {
    if (this.drains.has(sessionId) || this.closing) return;
    // Defer until the accepted task has been returned to the HTTP caller.
    const drain = Promise.resolve().then(() => this.drain(sessionId));
    this.drains.set(sessionId, drain);
    void drain.finally(() => {
      this.drains.delete(sessionId);
      if (!this.closing && this.store.nextQueuedTask(sessionId)) this.schedule(sessionId);
    });
  }

  private async drain(sessionId: string): Promise<void> {
    while (!this.closing) {
      const queued = this.store.nextQueuedTask(sessionId);
      if (!queued) return;
      const task = this.transitionTask(queued, 'running', null);
      this.activeTasks.set(sessionId, task);
      try {
        const driver = await this.loadDriver(sessionId);
        const modelChange = this.store.pendingSessionModel(sessionId);
        if (modelChange && !this.abortRequests.has(task.id)) {
          try {
            await driver.setModel(modelChange.model, modelChange.thinkingLevel ?? undefined);
            this.store.confirmSessionModel(sessionId, modelChange.model, modelChange.thinkingLevel);
          } catch (error) {
            const restored = this.store.cancelSessionModelChange(sessionId, modelChange, driver.modelSelection);
            if (restored) this.publish(sessionId, null, 'session.updated', restored);
            throw error;
          }
        }
        if (this.abortRequests.has(task.id)) this.transitionTask(task, 'aborted', null);
        else {
          const result = await driver.run(task, this.taskImages.get(task.id) ?? []);
          this.transitionTask(task, result.status, result.error);
        }
      } catch (error) {
        const interrupted = this.closing
          || error instanceof DriverTaskInterruptedError
          || error instanceof WorkerTaskInterruptedError;
        this.transitionTask(task, interrupted ? 'interrupted' : 'failed', errorMessage(error));
      }
      this.activeTasks.delete(sessionId);
    }
  }

  private transitionTask(task: TaskRecord, status: Exclude<TaskRecord['status'], 'queued'>, error: string | null): TaskRecord {
    const event = this.store.transaction(() => {
      if (status === 'running') this.store.markTaskRunning(task.id);
      else this.store.finishTask(task.id, status, error);
      const updated = this.store.getTask(task.id)!;
      return this.store.appendEvent(task.sessionId, task.id, `task.${status === 'running' ? 'started' : status}`, updated);
    });
    if (status !== 'running') {
      this.taskImages.delete(task.id);
      this.abortRequests.delete(task.id);
      this.clearSessionPendingInteractions(task.sessionId, !this.deletingSessions.has(task.sessionId), task.id);
    }
    this.events.emit(task.sessionId, event);
    this.globalEvents.emit('event', event);
    if (status !== 'running') {
      const ownerSession = this.store.getSession(task.sessionId);
      if (ownerSession?.kind === 'worker' && ownerSession.parentSessionId && this.store.getSession(ownerSession.parentSessionId)) {
        const summary = this.store.latestAssistantSummaryForTask(ownerSession.id, task.id);
        this.publish(ownerSession.parentSessionId, null, 'worker.task_finished', {
          workerSessionId: ownerSession.id,
          workerTitle: ownerSession.title,
          workerCwd: ownerSession.cwd,
          taskId: task.id,
          status,
          error,
          summary,
        });
      }
    }
    return event.data as TaskRecord;
  }

  private handleDriverEvent(
    sessionId: string,
    initialSession: SessionRecord,
    harness: AgentHarnessId,
    payload: DriverEventPayload,
  ): void {
    if (payload.type === 'session_usage') {
      const task = this.store.getTask(payload.taskId);
      if (!task || task.sessionId !== sessionId) throw new Error(`Usage references unknown task: ${payload.taskId}`);
      const latestSession = this.store.getSession(sessionId) ?? initialSession;
      const scheduleId = this.store.getTaskScheduleId(task.id);
      const agentRole = scheduleId ? 'scheduled' : latestSession.kind;
      const rootSessionId = latestSession.parentSessionId ?? latestSession.id;
      const storedRequestId = payload.requestId.startsWith(`${sessionId}:`)
        ? payload.requestId
        : `${sessionId}:${payload.requestId}`;
      const recorded = this.store.transaction(() => {
        this.store.insertUsage({
          requestId: storedRequestId,
          sessionId,
          taskId: task.id,
          clientId: task.clientId,
          provider: payload.provider,
          model: payload.model,
          input: payload.usage.input,
          output: payload.usage.output,
          cacheRead: payload.usage.cacheRead,
          cacheWrite: payload.usage.cacheWrite,
          totalTokens: payload.usage.totalTokens,
          cost: payload.usage.cost.total,
          createdAt: payload.timestamp,
          harness: latestSession.harness ?? harness,
          deviceId: this.device.id,
          deviceName: this.device.name,
          agentRole,
          rootSessionId,
          scheduleId,
        });
        // Also repair records committed by older versions without an event.
        if (this.store.hasUsageEvent(sessionId, payload.requestId)) return null;
        return this.store.appendEvent(sessionId, task.id, 'usage.recorded', payload);
      });
      if (recorded) this.events.emit(sessionId, recorded);
      return;
    }

    if (payload.type === 'session_external_id') {
      const currentSession = this.store.getSession(sessionId);
      if (currentSession) {
        if (
          currentSession.harnessConfig?.forkSession === true
          && payload.externalSessionId !== currentSession.externalSessionId
        ) {
          const { forkSession: _consumedForkSession, ...restConfig } = currentSession.harnessConfig;
          this.store.updateSessionExternalIdAndHarnessConfig(
            sessionId,
            payload.externalSessionId,
            Object.keys(restConfig).length > 0 ? restConfig : null,
          );
        } else {
          this.store.updateSessionExternalId(sessionId, payload.externalSessionId);
        }
      }
      return;
    }

    if (payload.type === 'history_persisted') {
      this.publish(sessionId, this.activeTasks.get(sessionId)?.id ?? null, 'agent.history_persisted', { harness });
      return;
    }

    if (payload.type === 'pi_raw') {
      this.publish(sessionId, this.activeTasks.get(sessionId)?.id ?? null, `pi.${payload.event.type}`, payload.event);
      return;
    }

    if (payload.type === 'normalized') {
      const activeTaskId = this.activeTasks.get(sessionId)?.id ?? null;
      if (payload.eventType === 'agent.interaction_requested') {
        const interactionId = typeof payload.data.interactionId === 'string' ? payload.data.interactionId : '';
        if (interactionId) {
          this.pendingInteractions.set(this.interactionKey(sessionId, interactionId), {
            interactionId,
            sessionId,
            taskId: activeTaskId,
            harness,
            createdAt: new Date().toISOString(),
          });
        }
      } else if (payload.eventType === 'agent.interaction_resolved') {
        const interactionId = typeof payload.data.interactionId === 'string' ? payload.data.interactionId : '';
        if (interactionId) {
          const resolvedKey = this.interactionKey(sessionId, interactionId);
          if (this.resolvedInteractions.has(resolvedKey)) return;
          this.resolvedInteractions.add(resolvedKey);
          this.pendingInteractions.delete(resolvedKey);
        }
      }
      this.publish(sessionId, activeTaskId, payload.eventType, payload.data);
    }
  }

  private async loadDriver(sessionId: string): Promise<AgentSessionDriver> {
    if (this.closing) throw new HttpError(503, 'Server is shutting down');
    const loaded = this.drivers.get(sessionId);
    if (loaded) {
      const driver = await loaded;
      if (driver.available) return driver;
      // A disconnected process can still finish aborting a tool and flush history.
      // Confirm its exit before another process opens the same conversation.
      this.revokeDriverMcpToken(driver);
      await driver.close();
      if (this.drivers.get(sessionId) === loaded) this.drivers.delete(sessionId);
      return this.loadDriver(sessionId);
    }
    const session = this.getSession(sessionId);
    const harness: AgentHarnessId = session.harness ?? 'pi';
    const pendingModel = this.store.pendingSessionModel(sessionId);
    const loading = (async () => {
      const sessionDir = join(this.dataDir, 'sessions', sessionId);
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      if (this.closing) throw new HttpError(503, 'Server is shutting down');
      if (this.deletingSessions.has(sessionId)) throw new DriverExitError('Session was deleted during initialization');

      let driver!: AgentSessionDriver;
      const callbacks: DriverCallbacks = {
        onEvent: (event) => {
          this.handleDriverEvent(sessionId, session, harness, event);
        },
        onExit: (error) => {
          this.revokeDriverMcpToken(driver);
          if (this.activeDrivers.get(sessionId) === driver) this.activeDrivers.delete(sessionId);
          if (this.drivers.get(sessionId) === loading) this.drivers.delete(sessionId);
          if (this.readyDrivers.get(sessionId) === driver) this.readyDrivers.delete(sessionId);
          this.clearSessionPendingInteractions(sessionId, !this.closing && !this.deletingSessions.has(sessionId));
          if (!this.closing && !this.deletingSessions.has(sessionId) && this.store.getSession(sessionId)) {
            this.publish(sessionId, null, 'session.process_exited', { error: error.message });
          }
        },
        onUnavailable: () => {
          if (this.readyDrivers.get(sessionId) === driver) this.readyDrivers.delete(sessionId);
        },
        onToolRequest: this.toolRequestHandler
          ? (tool, args) => {
              const latestSession = this.store.getSession(sessionId) ?? session;
              const activeClientId = this.activeTasks.get(sessionId)?.clientId ?? 'agent-scheduler';
              return this.toolRequestHandler!({
                sessionId,
                sessionKind: latestSession.kind,
                clientId: activeClientId,
              }, tool, args);
            }
          : undefined,
      };

      driver = this.driverRegistry.createDriver(harness, callbacks);
      // Register BEFORE initialize() so deleteSession() can cancel mid-initialization.
      this.activeDrivers.set(sessionId, driver);
      const mcpBridge = this.mcpBridgeProvider?.issueBridgeConfig(sessionId, session.kind);
      if (mcpBridge) {
        this.driverMcpTokens.set(driver, mcpBridge.token);
      }
      const customMcpServers = await loadEchoraMcpServersForSession(
        this.agentDir,
        session.cwd,
        this.env,
        this.home,
      ).catch(() => ({}));
      try {
        const ready = await driver.initialize({
          sessionId,
          sessionKind: session.kind,
          harness,
          hasHistory: this.store.hasSessionHistory(sessionId),
          cwd: session.cwd,
          sessionDir,
          sessionFile: session.sessionFile,
          externalSessionId: session.externalSessionId ?? null,
          harnessConfig: session.harnessConfig ?? null,
          agentDir: this.agentDir,
          browserBridgePath: join(this.dataDir, 'browser-bridge.json'),
          enableScheduleTool: this.toolRequestHandler !== null,
          enableWorktreeWorkerTool: this.toolRequestHandler !== null && session.kind === 'orchestrator',
          ...(mcpBridge ? { mcpBridge } : {}),
          ...(Object.keys(customMcpServers).length > 0 ? { customMcpServers } : {}),
          model: pendingModel ? null : session.model,
          thinkingLevel: pendingModel ? undefined : session.thinkingLevel ?? undefined,
        });
        if (driver.available) this.readyDrivers.set(sessionId, driver);
        this.store.updateSessionRuntime(
          sessionId,
          ready.sessionFile,
          ready.model,
          ready.thinkingLevel ?? session.thinkingLevel,
          ready.externalSessionId,
        );
        this.publish(sessionId, null, 'session.ready', ready);
        return driver;
      } catch (error) {
        this.revokeDriverMcpToken(driver);
        await driver.close().catch(() => undefined);
        if (this.activeDrivers.get(sessionId) === driver) this.activeDrivers.delete(sessionId);
        throw error;
      }
    })();
    this.drivers.set(sessionId, loading);
    try { return await loading; }
    catch (error) {
      if (this.drivers.get(sessionId) === loading) this.drivers.delete(sessionId);
      throw error;
    }
  }

  private publish(sessionId: string, taskId: string | null, type: string, data: unknown): EventRecord {
    const event = this.store.appendEvent(sessionId, taskId, type, data);
    this.events.emit(sessionId, event);
    return event;
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const driver of this.activeDrivers.values()) {
      this.revokeDriverMcpToken(driver);
    }
    await Promise.all([...this.activeDrivers.values()].map((driver) => driver.close().catch(() => undefined)));
    await Promise.allSettled(this.drivers.values());
    await Promise.all(this.drains.values());
    await (await this.modelCatalog).settleCredentialWrites();
    this.events.removeAllListeners();
    this.globalEvents.removeAllListeners();
  }
}
