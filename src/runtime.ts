import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import type { EventRecord, ModelSelection, SessionRecord, TaskKind, TaskRecord } from './domain.js';
import { HttpError, errorMessage } from './errors.js';
import { Store } from './store.js';
import { WorkerClient, WorkerTaskInterruptedError } from './worker-client.js';
import { isSessionUsageEvent } from './worker-protocol.js';

export class Runtime {
  readonly events = new EventEmitter();
  private readonly workers = new Map<string, Promise<WorkerClient>>();
  private readonly readyWorkers = new Map<string, WorkerClient>();
  private readonly processes = new Set<WorkerClient>();
  private readonly drains = new Map<string, Promise<void>>();
  private readonly activeTasks = new Map<string, TaskRecord>();
  private readonly abortRequests = new Set<string>();
  private closing = false;

  constructor(readonly store: Store, private readonly dataDir: string, private readonly agentDir: string) {
    this.events.setMaxListeners(0);
  }

  start(): void {
    this.store.recoverRunningTasks();
    for (const session of this.store.listSessions()) {
      if (this.store.nextQueuedTask(session.id)) this.schedule(session.id);
    }
  }

  getSession(id: string): SessionRecord {
    const session = this.store.getSession(id);
    if (!session) throw new HttpError(404, 'Session not found');
    return session;
  }

  async createSession(cwd: string, model: ModelSelection | null): Promise<SessionRecord> {
    if (!isAbsolute(cwd)) throw new HttpError(400, 'cwd must be an absolute local directory');
    let directory: string;
    try {
      directory = await realpath(cwd);
      if (!(await stat(directory)).isDirectory()) throw new HttpError(400, 'cwd must be a directory');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') throw new HttpError(400, `Cannot open cwd: ${errorMessage(error)}`);
      throw error;
    }
    const timestamp = new Date().toISOString();
    const session = this.store.createSession({
      id: randomUUID(), cwd: directory, model, sessionFile: null, createdAt: timestamp, updatedAt: timestamp,
    });
    this.publish(session.id, null, 'session.created', session);
    return session;
  }

  submit(sessionId: string, clientId: string, kind: TaskKind, text: string): TaskRecord {
    this.getSession(sessionId);
    if (this.closing) throw new HttpError(503, 'Server is shutting down');
    const task: TaskRecord = {
      id: randomUUID(), sessionId, clientId, kind, text, status: 'queued', error: null,
      createdAt: new Date().toISOString(), finishedAt: null,
    };
    const event = this.store.transaction(() => {
      this.store.createTask(task);
      return this.store.appendEvent(sessionId, task.id, 'task.queued', task);
    });
    this.events.emit(sessionId, event);
    this.schedule(sessionId);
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
    return this.store.getTask(taskId)!;
  }

  async snapshot(sessionId: string): Promise<unknown> {
    this.getSession(sessionId);
    const worker = await this.loadWorker(sessionId);
    return worker.snapshot();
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
        if (this.abortRequests.has(task.id)) this.transitionTask(task, 'aborted', null);
        else {
          const result = await worker.run(task);
          this.transitionTask(task, result.status, result.error);
        }
      } catch (error) {
        this.transitionTask(task, this.closing || error instanceof WorkerTaskInterruptedError ? 'interrupted' : 'failed', errorMessage(error));
      }
      this.activeTasks.delete(sessionId);
      this.abortRequests.delete(task.id);
    }
  }

  private transitionTask(task: TaskRecord, status: Exclude<TaskRecord['status'], 'queued'>, error: string | null): TaskRecord {
    const event = this.store.transaction(() => {
      if (status === 'running') this.store.markTaskRunning(task.id);
      else this.store.finishTask(task.id, status, error);
      const updated = this.store.getTask(task.id)!;
      return this.store.appendEvent(task.sessionId, task.id, `task.${status === 'running' ? 'started' : status}`, updated);
    });
    this.events.emit(task.sessionId, event);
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
    const loading = (async () => {
      const sessionDir = join(this.dataDir, 'sessions', sessionId);
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      if (this.closing) throw new HttpError(503, 'Server is shutting down');
      const worker = new WorkerClient({
        sessionId, cwd: session.cwd, sessionDir, sessionFile: session.sessionFile,
        agentDir: this.agentDir, model: session.model, hasHistory: this.store.hasSessionHistory(sessionId),
      }, join(sessionDir, 'runtime.log'), (event) => {
        if (isSessionUsageEvent(event)) {
          const usage = event;
          const task = this.store.getTask(usage.taskId);
          if (!task || task.sessionId !== sessionId) throw new Error(`Usage references unknown task: ${usage.taskId}`);
          const recorded = this.store.transaction(() => {
            this.store.insertUsage({
              requestId: `${sessionId}:${usage.requestId}`, sessionId, taskId: task.id, clientId: task.clientId,
              provider: usage.provider, model: usage.model,
              input: usage.usage.input, output: usage.usage.output, cacheRead: usage.usage.cacheRead,
              cacheWrite: usage.usage.cacheWrite, totalTokens: usage.usage.totalTokens,
              cost: usage.usage.cost.total, createdAt: usage.timestamp,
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
        this.processes.delete(worker);
        if (this.workers.get(sessionId) === loading) this.workers.delete(sessionId);
        if (!this.closing) this.publish(sessionId, null, 'session.process_exited', { error: error.message });
      }, { onUnavailable: () => {
        if (this.readyWorkers.get(sessionId) === worker) this.readyWorkers.delete(sessionId);
      } });
      this.processes.add(worker);
      try {
        const ready = await worker.ready;
        if (worker.available) this.readyWorkers.set(sessionId, worker);
        this.store.updateSessionRuntime(sessionId, ready.sessionFile, ready.model);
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
    await Promise.all([...this.processes].map((worker) => worker.close()));
    await Promise.allSettled(this.workers.values());
    await Promise.all(this.drains.values());
    this.events.removeAllListeners();
  }
}
