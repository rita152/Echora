import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  DriverExitError,
  DriverTaskInterruptedError,
  type AgentSessionDriver,
  type DriverCallbacks,
  type DriverModelInfo,
  type DriverReadyInfo,
  type DriverRunResult,
  type DriverSessionConfig,
  type DriverSteerInput,
  type InteractionResponse,
} from './agent-driver.js';
import { buildSlashCommandCatalog, type RuntimeCommandSnapshotInput } from './commands.js';
import {
  thinkingLevelSchema,
  type ModelSelection,
  type PiThinkingLevel,
  type SlashCommandCatalog,
  type TaskImage,
  type TaskRecord,
  type ThinkingLevel,
} from './domain.js';
import { HttpError } from './errors.js';
import { WorkerClient, WorkerExitError, WorkerTaskInterruptedError, type WorkerClientOptions } from './worker-client.js';
import { isSessionUsageEvent } from './worker-protocol.js';

export type PiSessionDriverOptions = Omit<WorkerClientOptions, 'onUnavailable' | 'onToolRequest'>;

function toPiThinkingLevel(level: ThinkingLevel | undefined): PiThinkingLevel | undefined {
  if (level === undefined) return undefined;
  const parsed = thinkingLevelSchema.safeParse(level);
  if (!parsed.success) {
    throw new HttpError(400, `Invalid Pi thinking level: ${level}`);
  }
  return parsed.data;
}

export class PiSessionDriver implements AgentSessionDriver {
  readonly harness = 'pi' as const;
  private client: WorkerClient | null = null;
  private config: DriverSessionConfig | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly callbacks: DriverCallbacks,
    private readonly options: PiSessionDriverOptions = {},
  ) {}

  get available(): boolean {
    return !this.closed && (this.client?.available ?? false);
  }

  get modelSelection(): DriverModelInfo {
    return this.client?.modelSelection ?? { model: null, thinkingLevel: null };
  }

  async initialize(config: DriverSessionConfig): Promise<DriverReadyInfo> {
    if (this.closed) {
      throw new DriverExitError('Pi driver closed before initialization');
    }
    this.config = config;
    const piThinkingLevel = toPiThinkingLevel(config.thinkingLevel);
    const client = new WorkerClient(
      {
        sessionId: config.sessionId,
        sessionKind: config.sessionKind,
        hasHistory: config.hasHistory,
        cwd: config.cwd,
        sessionDir: config.sessionDir,
        sessionFile: config.sessionFile,
        agentDir: config.agentDir,
        browserBridgePath: config.browserBridgePath,
        enableScheduleTool: config.enableScheduleTool,
        enableWorktreeWorkerTool: config.enableWorktreeWorkerTool,
        model: config.model,
        thinkingLevel: piThinkingLevel,
      },
      join(config.sessionDir, 'runtime.log'),
      (event) => {
        if (isSessionUsageEvent(event)) {
          this.callbacks.onEvent({
            type: 'session_usage',
            requestId: event.requestId,
            taskId: event.taskId,
            provider: event.provider,
            model: event.model,
            timestamp: event.timestamp,
            usage: {
              input: event.usage.input,
              output: event.usage.output,
              cacheRead: event.usage.cacheRead,
              cacheWrite: event.usage.cacheWrite,
              totalTokens: event.usage.totalTokens,
              cost: event.usage.cost,
            },
          });
          return;
        }
        this.callbacks.onEvent({ type: 'pi_raw', event });
      },
      (error) => {
        this.callbacks.onExit(error);
      },
      {
        ...this.options,
        onUnavailable: this.callbacks.onUnavailable,
        onToolRequest: this.callbacks.onToolRequest,
      },
    );
    this.client = client;
    try {
      const ready = await client.ready;
      return {
        sessionFile: ready.sessionFile,
        externalSessionId: null,
        model: ready.model,
        thinkingLevel: ready.thinkingLevel ?? null,
      };
    } catch (error) {
      await client.close().catch(() => undefined);
      if (error instanceof WorkerTaskInterruptedError) {
        throw new DriverTaskInterruptedError(error.message, { cause: error });
      }
      if (error instanceof WorkerExitError) {
        throw new DriverExitError(error.message, { cause: error });
      }
      throw error;
    }
  }

  async run(task: TaskRecord, images: readonly TaskImage[] = []): Promise<DriverRunResult> {
    if (!this.client) {
      throw new DriverExitError('Pi driver is not initialized');
    }
    try {
      const result = await this.client.run(task, images);
      return { status: result.status, error: result.error };
    } catch (error) {
      if (error instanceof WorkerTaskInterruptedError) {
        throw new DriverTaskInterruptedError(error.message, { cause: error });
      }
      if (error instanceof WorkerExitError) {
        throw new DriverExitError(error.message, { cause: error });
      }
      throw error;
    }
  }

  async steer(_input: DriverSteerInput): Promise<void> {
    throw new HttpError(400, 'Pi driver does not support mid-turn steer');
  }

  abort(): void {
    this.client?.abort();
  }

  async compact(instructions = ''): Promise<DriverRunResult> {
    if (!this.client || !this.config) {
      throw new DriverExitError('Pi driver is not initialized');
    }
    return this.run({
      id: randomUUID(),
      sessionId: this.config.sessionId,
      clientId: 'runtime',
      kind: 'compact',
      text: instructions,
      status: 'running',
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    });
  }

  async setModel(model: ModelSelection, thinkingLevel?: ThinkingLevel): Promise<DriverModelInfo> {
    if (!this.client) {
      throw new DriverExitError('Pi driver is not initialized');
    }
    const piLevel = toPiThinkingLevel(thinkingLevel);
    const result = await this.client.setModel(model, piLevel);
    if (result.error) {
      throw new Error(result.error);
    }
    return {
      model: result.model,
      thinkingLevel: result.thinkingLevel,
    };
  }

  async snapshot(): Promise<unknown> {
    if (!this.client) {
      throw new DriverExitError('Pi driver is not initialized');
    }
    return this.client.snapshot();
  }

  async respondInteraction(_interactionId: string, _response: InteractionResponse): Promise<void> {
    throw new HttpError(400, 'Pi driver does not support interactive approvals');
  }

  async listCommands(cwd: string): Promise<Partial<SlashCommandCatalog> | null> {
    if (!this.client?.available) return null;
    try {
      const data = await this.client.snapshot();
      if (data && typeof data === 'object') {
        return buildSlashCommandCatalog(cwd, this.config?.sessionId ?? null, data as RuntimeCommandSnapshotInput);
      }
    } catch {
      // Fall back to direct resource discovery if worker snapshot is unavailable.
    }
    return null;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = this.client ? this.client.close() : Promise.resolve();
    return this.closePromise;
  }
}
