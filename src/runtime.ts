import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { z } from 'zod';
import {
  thinkingLevelSchema,
  type EventRecord,
  type ModelCatalog,
  type ModelSelection,
  type PiThinkingLevel,
  type SessionRecord,
  type SlashCommandCatalog,
  type TaskImage,
  type TaskKind,
  type TaskRecord,
} from './domain.js';
import { buildSlashCommandCatalog, discoverSlashCommands, type RuntimeCommandSnapshotInput } from './commands.js';
import { HttpError, errorMessage } from './errors.js';
import { Store } from './store.js';
import { resolveExistingDirectory } from './workspace.js';
import { isSameGitRepository } from './worktree.js';
import { WorkerClient, WorkerExitError, WorkerTaskInterruptedError } from './worker-client.js';
import { isSessionUsageEvent } from './worker-protocol.js';

const defaultThinkingLevel: PiThinkingLevel = 'medium';

type RuntimeToolRequestHandler = (
  context: {
    sessionId: string;
    sessionKind: SessionRecord['kind'];
    clientId: string;
  },
  tool: 'schedule' | 'worktree_worker',
  args: Record<string, unknown>,
) => Promise<unknown>;

export class Runtime {
  readonly events = new EventEmitter();
  readonly globalEvents = new EventEmitter();
  private readonly modelCatalog: Promise<ModelRuntime>;
  private readonly workers = new Map<string, Promise<WorkerClient>>();
  private readonly readyWorkers = new Map<string, WorkerClient>();
  private readonly processes = new Map<string, WorkerClient>();
  private readonly drains = new Map<string, Promise<void>>();
  private readonly activeTasks = new Map<string, TaskRecord>();
  private readonly taskImages = new Map<string, TaskImage[]>();
  private readonly abortRequests = new Set<string>();
  private readonly deletingSessions = new Set<string>();
  private readonly device: { id: string; name: string };
  private toolRequestHandler: RuntimeToolRequestHandler | null = null;
  private closing = false;

  constructor(
    readonly store: Store,
    private readonly dataDir: string,
    private readonly agentDir: string,
    device: { id: string; name: string } = { id: 'local', name: 'local' },
  ) {
    this.device = device;
    this.events.setMaxListeners(0);
    this.globalEvents.setMaxListeners(0);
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

  /** Gracefully recycle idle Pi worker processes so updated skills/extensions/MCP configs take effect. */
  async recycleIdleWorkers(affectedCwd?: string): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [sessionId, worker] of this.readyWorkers.entries()) {
      if (this.activeTasks.has(sessionId) || this.drains.has(sessionId)) continue;
      if (affectedCwd) {
        const session = this.store.getSession(sessionId);
        if (session && session.cwd !== affectedCwd) continue;
      }
      this.readyWorkers.delete(sessionId);
      if (this.processes.get(sessionId) === worker) this.processes.delete(sessionId);
      this.workers.delete(sessionId);
      closing.push(worker.close().catch(() => undefined));
    }
    await Promise.allSettled(closing);
  }

  setToolRequestHandler(handler: RuntimeToolRequestHandler): void {
    this.toolRequestHandler = handler;
  }

  start(): void {
    this.store.recoverRunningTasks();
    for (const session of this.store.listSessions()) {
      if (this.store.nextQueuedTask(session.id)) this.schedule(session.id);
    }
  }

  getSession(id: string): SessionRecord {
    if (this.deletingSessions.has(id)) throw new HttpError(409, 'Session is being deleted');
    const session = this.store.getSession(id);
    if (!session) throw new HttpError(404, 'Session not found');
    return session;
  }

  async createSession(cwd: string, model: ModelSelection | null, details: Pick<SessionRecord, 'title' | 'kind' | 'parentSessionId'> & {
    projectId?: string | null;
    worktreeId?: string | null;
  } = {
    title: '新会话', kind: 'orchestrator', parentSessionId: null,
  }, preferences: {
    thinkingLevel?: PiThinkingLevel;
    modelOverride?: ModelSelection | null;
  } = {}): Promise<SessionRecord> {
    const directory = await resolveExistingDirectory(cwd, error => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return new HttpError(400, `Cannot open cwd: ${errorMessage(error)}`);
      return error;
    });
    if (details.kind === 'orchestrator' && details.parentSessionId !== null) {
      throw new HttpError(400, 'An orchestrator cannot have a parent session');
    }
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
      model ??= parent.model;
      preferences.modelOverride ??= parent.modelOverride;
      preferences.thinkingLevel ??= parent.thinkingLevel ?? undefined;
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

  async listModels(): Promise<ModelCatalog> {
    const runtime = await this.modelCatalog;
    this.assertModelCatalogLoaded(runtime);
    const settings = await this.readModelDefaults();
    return {
      models: runtime.getAvailableSnapshot().map(model => ({
        provider: model.provider,
        modelId: model.id,
        name: model.name,
        reasoning: model.reasoning,
        thinkingLevels: getSupportedThinkingLevels(model),
        input: model.input,
      })),
      defaultModel: settings.model,
      defaultThinkingLevel: settings.thinkingLevel,
    };
  }

  async setSessionModel(
    sessionId: string,
    model: ModelSelection,
    thinkingLevel?: PiThinkingLevel,
    explicit = true,
  ): Promise<{ session: SessionRecord; thinkingLevel: PiThinkingLevel }> {
    const session = this.getSession(sessionId);
    if (session.kind === 'worker') throw new HttpError(403, 'Worker sessions are read-only');
    const catalog = await this.modelCatalog;
    this.assertModelCatalogLoaded(catalog);
    const selected = catalog.getAvailableSnapshot().find(candidate => candidate.provider === model.provider && candidate.id === model.modelId);
    if (!selected) throw new HttpError(400, `Pi model is not available: ${model.provider}/${model.modelId}`);
    const level = clampThinkingLevel(selected, thinkingLevel ?? session.thinkingLevel ?? (await this.readModelDefaults()).thinkingLevel);
    this.getSession(sessionId);
    const updated = this.store.updateSessionModel(
      sessionId,
      model,
      level,
      explicit ? model : null,
    );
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
        const aborting = this.store.listTasks(id)
          .filter(task => task.status === 'queued' || task.status === 'running')
          .map(task => this.abort(task.id));
        const stoppingTerminals = Promise.resolve().then(() => stopTerminals(id));
        await Promise.allSettled([...aborting, stoppingTerminals]);
        const loading = this.workers.get(id);
        await this.processes.get(id)?.close().catch(() => undefined);
        if (loading) {
          await loading.catch(() => undefined);
          this.workers.delete(id);
          this.readyWorkers.delete(id);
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

  async abort(taskId: string): Promise<TaskRecord> {
    const task = this.store.getTask(taskId);
    if (!task) throw new HttpError(404, 'Task not found');
    if (task.status === 'queued') {
      return this.transitionTask(task, 'aborted', null);
    }
    if (task.status === 'running') {
      this.abortRequests.add(task.id);
      // drain observes abortRequests before dispatch. Initialization must not
      // block this HTTP request, and has no Pi run to interrupt yet.
      this.readyWorkers.get(task.sessionId)?.abort();
    }
    return task;
  }

  async snapshot(sessionId: string): Promise<unknown> {
    this.getSession(sessionId);
    const worker = await this.loadWorker(sessionId);
    return worker.snapshot();
  }

  async listCommands(cwd: string, sessionId: string | null = null): Promise<SlashCommandCatalog> {
    if (sessionId) {
      const worker = this.readyWorkers.get(sessionId);
      if (worker?.available) {
        try {
          const data = await worker.snapshot();
          if (data && typeof data === 'object') {
            return buildSlashCommandCatalog(cwd, sessionId, data as RuntimeCommandSnapshotInput);
          }
        } catch {
          // Fall back to direct resource discovery if worker snapshot is unavailable.
        }
      }
    }
    return discoverSlashCommands({ cwd, agentDir: this.agentDir, sessionId });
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
        const worker = await this.loadWorker(sessionId);
        const modelChange = this.store.pendingSessionModel(sessionId);
        if (modelChange && !this.abortRequests.has(task.id)) {
          try {
            await worker.setModel(modelChange.model, modelChange.thinkingLevel ?? undefined);
            this.store.confirmSessionModel(sessionId, modelChange.model, modelChange.thinkingLevel);
          } catch (error) {
            const restored = this.store.cancelSessionModelChange(sessionId, modelChange, worker.modelSelection);
            if (restored) this.publish(sessionId, null, 'session.updated', restored);
            throw error;
          }
        }
        if (this.abortRequests.has(task.id)) this.transitionTask(task, 'aborted', null);
        else {
          const result = await worker.run(task, this.taskImages.get(task.id) ?? []);
          this.transitionTask(task, result.status, result.error);
        }
      } catch (error) {
        this.transitionTask(task, this.closing || error instanceof WorkerTaskInterruptedError ? 'interrupted' : 'failed', errorMessage(error));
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

  private async loadWorker(sessionId: string): Promise<WorkerClient> {
    if (this.closing) throw new HttpError(503, 'Server is shutting down');
    const loaded = this.workers.get(sessionId);
    if (loaded) {
      const worker = await loaded;
      if (worker.available) return worker;
      // A disconnected worker can still finish aborting a tool and flush JSONL.
      // Confirm its exit before another process opens the same conversation.
      await worker.close();
      if (this.workers.get(sessionId) === loaded) this.workers.delete(sessionId);
      return this.loadWorker(sessionId);
    }
    const session = this.getSession(sessionId);
    const pendingModel = this.store.pendingSessionModel(sessionId);
    const loading = (async () => {
      const sessionDir = join(this.dataDir, 'sessions', sessionId);
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      if (this.closing) throw new HttpError(503, 'Server is shutting down');
      if (this.deletingSessions.has(sessionId)) throw new WorkerExitError('Session was deleted during initialization');
      const worker = new WorkerClient({
        sessionId,
        sessionKind: session.kind,
        cwd: session.cwd,
        sessionDir,
        sessionFile: session.sessionFile,
        agentDir: this.agentDir,
        browserBridgePath: join(this.dataDir, 'browser-bridge.json'),
        enableScheduleTool: this.toolRequestHandler !== null,
        enableWorktreeWorkerTool: this.toolRequestHandler !== null && session.kind === 'orchestrator',
        model: pendingModel ? null : session.model,
        thinkingLevel: pendingModel ? undefined : session.thinkingLevel ?? undefined,
        hasHistory: this.store.hasSessionHistory(sessionId),
      }, join(sessionDir, 'runtime.log'), (event) => {
        if (isSessionUsageEvent(event)) {
          const usage = event;
          const task = this.store.getTask(usage.taskId);
          if (!task || task.sessionId !== sessionId) throw new Error(`Usage references unknown task: ${usage.taskId}`);
          const latestSession = this.store.getSession(sessionId) ?? session;
          const scheduleId = this.store.getTaskScheduleId(task.id);
          const agentRole = scheduleId ? 'scheduled' : latestSession.kind;
          const rootSessionId = latestSession.parentSessionId ?? latestSession.id;
          const recorded = this.store.transaction(() => {
            this.store.insertUsage({
              requestId: `${sessionId}:${usage.requestId}`, sessionId, taskId: task.id, clientId: task.clientId,
              provider: usage.provider, model: usage.model,
              input: usage.usage.input, output: usage.usage.output, cacheRead: usage.usage.cacheRead,
              cacheWrite: usage.usage.cacheWrite, totalTokens: usage.usage.totalTokens,
              cost: usage.usage.cost.total, createdAt: usage.timestamp,
              deviceId: this.device.id,
              deviceName: this.device.name,
              agentRole,
              rootSessionId,
              scheduleId,
            });
            // Also repair records committed by older versions without an event.
            if (this.store.hasUsageEvent(sessionId, usage.requestId)) return null;
            return this.store.appendEvent(sessionId, task.id, 'usage.recorded', usage);
          });
          if (recorded) this.events.emit(sessionId, recorded);
          return;
        }
        this.publish(sessionId, this.activeTasks.get(sessionId)?.id ?? null, `pi.${event.type}`, event);
      }, (error) => {
        if (this.processes.get(sessionId) === worker) this.processes.delete(sessionId);
        if (this.workers.get(sessionId) === loading) this.workers.delete(sessionId);
        if (!this.closing && !this.deletingSessions.has(sessionId) && this.store.getSession(sessionId)) {
          this.publish(sessionId, null, 'session.process_exited', { error: error.message });
        }
      }, {
        onUnavailable: () => {
          if (this.readyWorkers.get(sessionId) === worker) this.readyWorkers.delete(sessionId);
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
      });
      this.processes.set(sessionId, worker);
      try {
        const ready = await worker.ready;
        if (worker.available) this.readyWorkers.set(sessionId, worker);
        this.store.updateSessionRuntime(
          sessionId,
          ready.sessionFile,
          ready.model,
          ready.thinkingLevel ?? session.thinkingLevel,
        );
        this.publish(sessionId, null, 'session.ready', ready);
        return worker;
      } catch (error) {
        await worker.close();
        throw error;
      }
    })();
    this.workers.set(sessionId, loading);
    try { return await loading; }
    catch (error) {
      if (this.workers.get(sessionId) === loading) this.workers.delete(sessionId);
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
    await Promise.all([...this.processes.values()].map((worker) => worker.close()));
    await Promise.allSettled(this.workers.values());
    await Promise.all(this.drains.values());
    await (await this.modelCatalog).settleCredentialWrites();
    this.events.removeAllListeners();
    this.globalEvents.removeAllListeners();
  }
}
