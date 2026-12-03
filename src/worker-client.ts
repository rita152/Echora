import { execFile, fork, type ChildProcess } from 'node:child_process';
import { createWriteStream, type WriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { ParentCommand, WorkerConfig, WorkerMessage } from './worker-protocol.js';
import { parseWorkerMessage } from './worker-protocol.js';
import type { ModelSelection, PiThinkingLevel, TaskImage, TaskRecord } from './domain.js';
import { errorMessage } from './errors.js';

type ReadyMessage = Extract<WorkerMessage, { type: 'ready' }>;
type ResultMessage = Extract<WorkerMessage, { type: 'result' }>;
type ModelMessage = Extract<WorkerMessage, { type: 'model' }>;

/** The Pi process became unavailable; a model/tool failure remains a normal result. */
export class WorkerExitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkerExitError';
  }
}

/** The command was sent, so an unexpected process failure leaves its outcome unknown. */
export class WorkerTaskInterruptedError extends WorkerExitError {}

export interface WorkerClientOptions {
  initializationTimeoutMs?: number;
  snapshotTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  /** Alternate worker entry point for process lifecycle integration tests. */
  workerModule?: URL;
  onUnavailable?: () => void;
  onToolRequest?: (tool: 'schedule' | 'worktree_worker', args: Record<string, unknown>) => Promise<unknown>;
}

export class WorkerClient {
  readonly ready: Promise<ReadyMessage>;
  private readonly child: ChildProcess;
  private readonly log: WriteStream;
  private readonly snapshots = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly modelChanges = new Map<string, { resolve: (value: ModelMessage) => void; reject: (error: Error) => void }>();
  private pendingRun: { taskId: string; dispatched: boolean; resolve: (result: ResultMessage) => void; reject: (error: Error) => void } | null = null;
  private failure: Error | null = null;
  private exited = false;
  private stopping = false;
  private initialized = false;
  modelSelection: { model: ModelSelection | null; thinkingLevel: PiThinkingLevel | null } = {
    model: null, thinkingLevel: null,
  };
  private readonly exitPromise: Promise<void>;
  private closePromise: Promise<void> | undefined;
  private readonly initializationTimer: NodeJS.Timeout;
  private rejectReady!: (error: Error) => void;
  private readonly snapshotTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly onUnavailable: () => void;
  private readonly onToolRequest?: (tool: 'schedule' | 'worktree_worker', args: Record<string, unknown>) => Promise<unknown>;

  constructor(
    config: WorkerConfig,
    private readonly logPath: string,
    onEvent: (event: Extract<WorkerMessage, { type: 'event' }>['event']) => void,
    onExit: (error: Error) => void,
    options: WorkerClientOptions = {},
  ) {
    this.snapshotTimeoutMs = options.snapshotTimeoutMs ?? 30_000;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
    this.onUnavailable = options.onUnavailable ?? (() => {});
    this.onToolRequest = options.onToolRequest;
    this.log = createWriteStream(logPath, { flags: 'a', mode: 0o600 });
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    this.child = fork(options.workerModule ?? new URL(`./pi-worker.${extension}`, import.meta.url), [], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'advanced',
      detached: process.platform !== 'win32',
      cwd: config.cwd,
    });
    this.child.stdout!.pipe(this.log, { end: false });
    this.child.stderr!.pipe(this.log, { end: false });
    let resolveReady!: (ready: ReadyMessage) => void;
    this.ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      this.rejectReady = reject;
    });
    // A process can fail before its owner reaches `await ready`; keep the public
    // promise rejected without leaving an unhandled rejection in that interval.
    void this.ready.catch(() => {});
    this.initializationTimer = setTimeout(() => {
      this.failAndStop(new WorkerExitError(`Pi initialization timed out. See ${logPath}`));
    }, options.initializationTimeoutMs ?? 60_000);
    this.exitPromise = new Promise((resolve) => {
      const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exited) return;
        this.exited = true;
        const error = this.failure ?? new WorkerExitError(`Pi process exited (code=${code}, signal=${signal}). See ${logPath}`);
        this.markUnavailable(error);
        this.rejectPending(error);
        this.log.end();
        try { onExit(error); }
        finally { resolve(); }
      };
      this.child.once('exit', handleExit);
      this.child.once('error', (cause) => {
        this.failAndStop(new WorkerExitError(`Pi process failed: ${cause.message}. See ${logPath}`, { cause }));
        // Spawn failures have no PID and do not emit the exit event.
        if (!this.child.pid) handleExit(null, null);
      });
    });
    this.child.on('message', (raw) => {
      if (this.failure || this.stopping) return;
      let message: WorkerMessage;
      try { message = parseWorkerMessage(raw); }
      catch (cause) {
        this.failAndStop(new WorkerExitError(`Invalid Pi worker message. See ${logPath}`, { cause }));
        return;
      }
      try {
        switch (message.type) {
          case 'ready':
            clearTimeout(this.initializationTimer);
            this.initialized = true;
            this.modelSelection = { model: message.model, thinkingLevel: message.thinkingLevel ?? null };
            resolveReady(message);
            break;
          case 'event': onEvent(message.event); break;
          case 'result':
            if (this.pendingRun?.taskId === message.taskId) {
              this.pendingRun.resolve(message);
              this.pendingRun = null;
            }
            break;
          case 'snapshot':
            this.snapshots.get(message.requestId)?.resolve(message.data);
            this.snapshots.delete(message.requestId);
            break;
          case 'model':
            if (message.error) this.modelChanges.get(message.requestId)?.reject(new Error(message.error));
            else {
              this.modelSelection = { model: message.model, thinkingLevel: message.thinkingLevel };
              this.modelChanges.get(message.requestId)?.resolve(message);
            }
            this.modelChanges.delete(message.requestId);
            break;
          case 'tool_request': {
            const { requestId, tool, args } = message;
            const respond = (payload: Extract<ParentCommand, { type: 'tool_response' }>) => {
              if (this.exited || this.stopping || !this.child.connected) return;
              try { this.send(payload); }
              catch { /* worker closed while request was in flight */ }
            };
            if (!this.onToolRequest) {
              respond({ type: 'tool_response', requestId, ok: false, error: `Tool "${tool}" is not available on this server.` });
              break;
            }
            void this.onToolRequest(tool, args).then(
              data => respond({ type: 'tool_response', requestId, ok: true, data }),
              cause => respond({ type: 'tool_response', requestId, ok: false, error: errorMessage(cause) }),
            );
            break;
          }
          case 'fatal':
            this.failAndStop(this.initialized
              ? new WorkerExitError(message.error)
              : new Error(message.error));
            break;
        }
      } catch (cause) {
        this.failAndStop(new WorkerExitError(`Cannot handle Pi worker message: ${errorMessage(cause)}. See ${logPath}`, { cause }));
      }
    });
    this.child.once('disconnect', () => {
      if (!this.stopping && !this.exited) this.failAndStop(new WorkerExitError(`Pi IPC channel disconnected. See ${logPath}`));
    });
    this.log.on('error', (cause) => {
      this.failAndStop(new WorkerExitError(`Cannot write Pi log ${logPath}: ${cause.message}`, { cause }));
    });
    try { this.send({ type: 'initialize', config }); }
    catch (error) { this.failAndStop(error as WorkerExitError); }
  }

  private rejectPending(error: Error): void {
    clearTimeout(this.initializationTimer);
    this.rejectReady(error);
    this.pendingRun?.reject(error instanceof WorkerExitError && this.pendingRun.dispatched
      ? new WorkerTaskInterruptedError(error.message, { cause: error }) : error);
    this.pendingRun = null;
    for (const pending of this.snapshots.values()) pending.reject(error);
    this.snapshots.clear();
    for (const pending of this.modelChanges.values()) pending.reject(error);
    this.modelChanges.clear();
  }

  private failAndStop(error: Error): void {
    this.markUnavailable(error);
    this.rejectPending(this.failure!);
    void this.close().catch(() => {});
  }

  private markUnavailable(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    // Notify the owner before rejecting run(): its queue may resume in the next
    // microtask, before the OS reports this process's exit.
    this.onUnavailable();
  }

  get available(): boolean {
    return this.initialized && !this.failure && !this.exited && !this.stopping;
  }

  private send(command: ParentCommand): void {
    if (!this.child.connected) throw this.failure ?? new WorkerExitError(`Pi process is disconnected. See ${this.logPath}`);
    try {
      this.child.send(command, (cause) => {
        if (cause) this.failAndStop(new WorkerExitError(`Cannot send command to Pi: ${cause.message}. See ${this.logPath}`, { cause }));
      });
    } catch (cause) {
      throw new WorkerExitError(`Cannot send command to Pi. See ${this.logPath}`, { cause });
    }
  }

  private requireAvailable(): void {
    if (this.failure) throw this.failure;
    if (this.exited || this.stopping) throw new WorkerExitError(`Pi process is closing. See ${this.logPath}`);
  }

  async run(task: TaskRecord, images: readonly TaskImage[] = []): Promise<ResultMessage> {
    await this.ready;
    this.requireAvailable();
    if (this.pendingRun) throw new Error('Pi process already has an active task');
    return new Promise((resolve, reject) => {
      const pending = { taskId: task.id, dispatched: false, resolve, reject };
      this.pendingRun = pending;
      try {
        this.send({
          type: 'run',
          taskId: task.id,
          kind: task.kind,
          text: task.text,
          ...(images.length ? { images: [...images] } : {}),
        });
        pending.dispatched = true;
      }
      catch (error) { this.failAndStop(error as WorkerExitError); }
    });
  }

  abort(): void {
    this.requireAvailable();
    try { this.send({ type: 'abort' }); }
    catch (error) {
      this.failAndStop(error as WorkerExitError);
      throw error;
    }
  }

  private async request<T>(
    pending: Map<string, { resolve: (value: T) => void; reject: (error: Error) => void }>,
    timeoutMessage: string,
    command: (requestId: string) => ParentCommand,
  ): Promise<T> {
    await this.ready;
    this.requireAvailable();
    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(timeoutMessage));
      }, this.snapshotTimeoutMs);
      pending.set(requestId, {
        resolve: (value) => { clearTimeout(timeout); resolve(value); },
        reject: (error) => { clearTimeout(timeout); reject(error); },
      });
      try { this.send(command(requestId)); }
      catch (error) { this.failAndStop(error as WorkerExitError); }
    });
  }

  async snapshot(): Promise<unknown> {
    return this.request(this.snapshots, 'Timed out reading Pi session state',
      requestId => ({ type: 'snapshot', requestId }));
  }

  async setModel(
    model: ModelSelection,
    thinkingLevel?: PiThinkingLevel,
  ): Promise<ModelMessage> {
    return this.request(this.modelChanges, 'Timed out changing the Pi model',
      requestId => ({ type: 'set_model', requestId, provider: model.provider, modelId: model.modelId, thinkingLevel }));
  }

  private async killProcessTree(): Promise<void> {
    if (this.exited || !this.child.pid) return;
    if (process.platform === 'win32') {
      await new Promise<void>((resolve, reject) => {
        execFile('taskkill', ['/pid', String(this.child.pid), '/t', '/f'], { timeout: 5_000 }, (error) => {
          if (error && !this.exited) reject(new WorkerExitError(`Cannot terminate Pi process tree: ${error.message}`, { cause: error }));
          else resolve();
        });
      });
      return;
    }
    try {
      process.kill(-this.child.pid, 'SIGKILL');
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return;
      if (code === 'EPERM') {
        try {
          process.kill(this.child.pid, 'SIGKILL');
          return;
        } catch (pidCause) {
          if ((pidCause as NodeJS.ErrnoException).code === 'ESRCH') return;
        }
        if (this.exited || this.child.exitCode !== null || this.child.signalCode !== null) return;
      }
      throw new WorkerExitError('Cannot terminate Pi process group', { cause });
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.exited) return Promise.resolve();
    this.stopping = true;
    clearTimeout(this.initializationTimer);
    if (!this.initialized) this.rejectReady(this.failure ?? new WorkerExitError('Pi process closed before initialization finished'));
    this.closePromise = (async () => {
      if (this.child.connected) {
        try { this.send({ type: 'shutdown' }); }
        catch (error) { this.failure ??= error as Error; this.rejectPending(this.failure); }
      }
      let killTimer: NodeJS.Timeout | undefined;
      let exitTimer: NodeJS.Timeout | undefined;
      const failedTermination = new Promise<void>((_resolve, reject) => {
        killTimer = setTimeout(() => {
          void this.killProcessTree().then(() => {
            if (!this.exited) exitTimer = setTimeout(() => reject(new WorkerExitError('Pi process did not exit after forced termination')), 2_000);
          }, reject);
        }, this.shutdownTimeoutMs);
      });
      try { await Promise.race([this.exitPromise, failedTermination]); }
      finally { clearTimeout(killTimer); clearTimeout(exitTimer); }
    })();
    // Automatic termination is also observed through ready/run/snapshot/onExit.
    // Explicit callers still receive any process-tree termination failure.
    void this.closePromise.catch(() => {});
    return this.closePromise;
  }
}
