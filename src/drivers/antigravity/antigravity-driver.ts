import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentCapabilities,
  type ClientConnection,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeRequest,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionModeState,
} from '@agentclientprotocol/sdk/unstable';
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
} from '../../agent-driver.js';
import type {
  ModelSelection,
  SlashCommandCatalog,
  SlashCommandEntry,
  TaskImage,
  TaskRecord,
  ThinkingLevel,
} from '../../domain.js';
import { errorMessage, HttpError } from '../../errors.js';
import {
  AcpTurnTracker,
  AcpUsageTracker,
  ANTIGRAVITY_HARNESS_ID,
  buildAcpMcpServers,
  buildCapabilitiesFromAgent,
  extractModelInfoFromAcp,
  findModelConfigOption,
  findThinkingConfigOption,
  mapAcpThinkingToEchora,
  mapEchoraThinkingToAcp,
  mapElicitationRequestToInteraction,
  mapInteractionResponseToElicitation,
  mapInteractionResponseToPermission,
  mapPermissionRequestToInteraction,
  mapPromptToAcpBlocks,
  mapStopReasonToRunResult,
} from './acp-mapper.js';
import {
  buildAgySearchDirectories,
  buildAugmentedPath,
  resolveAgyBinary,
} from './antigravity-probe.js';

export interface AntigravityDriverOptions {
  executablePath?: string;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
  spawnCommandOverride?: {
    command: string;
    args?: string[];
  };
  spawnArgs?: string[];
  initTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  clientInfo?: { name: string; version: string };
}

type PendingAcpInteraction =
  | {
      kind: 'permission';
      interactionId: string;
      request: RequestPermissionRequest;
      resolve: (value: RequestPermissionResponse) => void;
      reject: (error: Error) => void;
    }
  | {
      kind: 'elicitation';
      interactionId: string;
      request: CreateElicitationRequest;
      elicitationId?: string;
      resolve: (value: CreateElicitationResponse) => void;
      reject: (error: Error) => void;
    };

function isSessionMissingRpcError(error: unknown): boolean {
  if (error instanceof RequestError) {
    return error.code === -32002 || error.code === -32602;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return code === -32002 || code === -32602;
  }
  return false;
}

function isRequestCancelledRpcError(error: unknown): boolean {
  if (error instanceof RequestError) {
    return error.code === -32800;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return (error as { code?: unknown }).code === -32800;
  }
  return false;
}

function isAuthRequiredRpcError(error: unknown): boolean {
  if (error instanceof RequestError) {
    return error.code === -32000;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return (error as { code?: unknown }).code === -32000;
  }
  return false;
}

export class AntigravitySessionDriver implements AgentSessionDriver {
  readonly harness = ANTIGRAVITY_HARNESS_ID;

  private child: ChildProcess | null = null;
  private connection: ClientConnection | null = null;
  private config: DriverSessionConfig | null = null;
  private acpSessionId: string | null = null;
  private agentCapabilities: AgentCapabilities | null = null;
  private agentInfo: InitializeResponse['agentInfo'] | null = null;
  private configOptions: SessionConfigOption[] = [];
  private modes: SessionModeState | null = null;
  private cachedCommands: SlashCommandEntry[] = [];
  private currentModelSelection: DriverModelInfo = { model: null, thinkingLevel: null };

  private initialized = false;
  private stopping = false;
  private exited = false;
  private exitNotified = false;
  private unavailableNotified = false;
  private failure: Error | null = null;
  private stderrTail = '';
  private closePromise: Promise<void> | null = null;
  private exitPromise: Promise<void> | null = null;

  private activeRun: {
    taskId: string;
    dispatched: boolean;
    aborted: boolean;
    abortController: AbortController;
    rejectExit: (error: Error) => void;
  } | null = null;

  private readonly pendingInteractions = new Map<string, PendingAcpInteraction>();
  private readonly resolvedInteractionIds = new Set<string>();
  private readonly turnTracker = new AcpTurnTracker();
  private readonly usageTracker = new AcpUsageTracker();

  constructor(
    private readonly callbacks: DriverCallbacks,
    private readonly options: AntigravityDriverOptions = {},
  ) {}

  get available(): boolean {
    return this.initialized && !this.stopping && !this.exited && !this.failure;
  }

  get modelSelection(): DriverModelInfo {
    return {
      model: this.currentModelSelection.model ? { ...this.currentModelSelection.model } : null,
      thinkingLevel: this.currentModelSelection.thinkingLevel,
    };
  }

  private markUnavailable(error: Error): void {
    if (!this.failure) {
      this.failure = error;
    }
    if (!this.unavailableNotified) {
      this.unavailableNotified = true;
      this.callbacks.onUnavailable?.();
    }
  }

  private rejectPendingInteractions(error: Error): void {
    for (const [id, pending] of this.pendingInteractions.entries()) {
      this.pendingInteractions.delete(id);
      this.resolvedInteractionIds.add(id);
      pending.reject(error);
    }
  }

  private cancelPendingInteractionsForAbort(): void {
    for (const [id, pending] of this.pendingInteractions.entries()) {
      this.pendingInteractions.delete(id);
      this.resolvedInteractionIds.add(id);
      if (pending.kind === 'permission') {
        pending.resolve({ outcome: { outcome: 'cancelled' } });
      } else {
        pending.resolve({ action: 'cancel' });
      }
    }
  }

  private handleAbnormalExit(error: Error): void {
    if (this.stopping) return;
    this.markUnavailable(error);
    if (this.activeRun) {
      const run = this.activeRun;
      const runError = run.dispatched
        ? new DriverTaskInterruptedError(error.message, { cause: error })
        : error;
      run.rejectExit(runError);
    }
    this.rejectPendingInteractions(error);
    this.connection?.close(error);
    if (!this.exitNotified) {
      this.exitNotified = true;
      this.callbacks.onExit(error);
    }
  }

  async initialize(config: DriverSessionConfig): Promise<DriverReadyInfo> {
    if (this.stopping || this.exited) {
      throw new DriverExitError('Antigravity driver closed before initialization');
    }
    this.config = config;

    const explicitHome =
      (this.options.homedir?.trim() ? this.options.homedir : undefined)
      ?? (this.options.env?.HOME?.trim() ? this.options.env.HOME : undefined);
    const env: NodeJS.ProcessEnv = {
      ...(this.options.env ?? process.env),
      ...(this.options.homedir?.trim() ? { HOME: this.options.homedir } : {}),
    };
    const resolvedHome = explicitHome ?? (env.HOME?.trim() ? env.HOME : undefined);
    const execPath = this.options.execPath ?? process.execPath;
    const configuredExecPath = typeof config.harnessConfig?.executablePath === 'string'
      ? config.harnessConfig.executablePath
      : undefined;

    let spawnCommand: string;
    let spawnArgs: string[];
    let augmentedPath: string;

    if (this.options.spawnCommandOverride) {
      spawnCommand = this.options.spawnCommandOverride.command;
      spawnArgs = [
        ...(this.options.spawnCommandOverride.args ?? []),
        'acp',
        '--process-per-session',
        ...(this.options.spawnArgs ?? []),
      ];
      const searchDirs = await buildAgySearchDirectories({
        homedir: resolvedHome,
        env,
        execPath,
        systemBinDirs: this.options.systemBinDirs,
      });
      augmentedPath = buildAugmentedPath(spawnCommand, searchDirs, execPath);
    } else {
      const resolved = await resolveAgyBinary({
        customExecutablePath: configuredExecPath ?? this.options.executablePath,
        homedir: resolvedHome,
        env,
        execPath,
        systemBinDirs: this.options.systemBinDirs,
      });
      if (!resolved.executablePath) {
        throw new DriverExitError(
          resolved.explicitCustomMissing
            ? `Configured Antigravity executable not found: ${configuredExecPath ?? this.options.executablePath}`
            : 'agy CLI not found in PATH or standard installation directories',
        );
      }
      spawnCommand = resolved.executablePath;
      spawnArgs = ['acp', '--process-per-session', ...(this.options.spawnArgs ?? [])];
      augmentedPath = buildAugmentedPath(spawnCommand, resolved.searchDirs, execPath);
    }

    const child = spawn(spawnCommand, spawnArgs, {
      cwd: config.cwd,
      env: {
        ...env,
        PATH: augmentedPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this.child = child;

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-4096);
    });

    this.exitPromise = new Promise<void>((resolve) => {
      const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exited) return;
        this.exited = true;
        if (!this.stopping) {
          const stderrNote = this.stderrTail.trim() ? ` (${this.stderrTail.trim()})` : '';
          const error = this.failure ?? new DriverExitError(
            `Antigravity process exited unexpectedly (code=${code}, signal=${signal})${stderrNote}`,
          );
          this.handleAbnormalExit(error);
        }
        resolve();
      };
      child.once('exit', onChildExit);
      child.once('error', (cause) => {
        const error = new DriverExitError(`Failed to spawn Antigravity CLI: ${cause.message}`, { cause });
        if (!this.stopping) {
          this.handleAbnormalExit(error);
        }
        if (!child.pid) {
          this.exited = true;
          resolve();
        }
      });
    });

    if (!child.stdin || !child.stdout) {
      throw new DriverExitError('Antigravity child process missing stdio pipes');
    }

    const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
    const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
    const stream = ndJsonStream(output, input);

    const app = client({ name: 'echora-antigravity' })
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) => {
        const interactionId = `agy_perm_${randomUUID()}`;
        const payload = mapPermissionRequestToInteraction(interactionId, params);
        return new Promise<RequestPermissionResponse>((resolve, reject) => {
          const onAbort = () => {
            const pending = this.pendingInteractions.get(interactionId);
            if (!pending) return;
            this.pendingInteractions.delete(interactionId);
            this.resolvedInteractionIds.add(interactionId);
            resolve({ outcome: { outcome: 'cancelled' } });
            this.callbacks.onEvent({
              type: 'normalized',
              eventType: 'agent.interaction_resolved',
              data: {
                harness: ANTIGRAVITY_HARNESS_ID,
                interactionId,
                resolution: 'cancelled',
                status: 'aborted',
              },
            });
          };
          const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
          };

          if (signal.aborted) {
            this.resolvedInteractionIds.add(interactionId);
            resolve({ outcome: { outcome: 'cancelled' } });
            return;
          }

          signal.addEventListener('abort', onAbort, { once: true });
          this.pendingInteractions.set(interactionId, {
            kind: 'permission',
            interactionId,
            request: params,
            resolve: (value) => {
              cleanup();
              resolve(value);
            },
            reject: (error) => {
              cleanup();
              reject(error);
            },
          });
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.interaction_requested',
            data: payload,
          });
        });
      })
      .onRequest(methods.client.elicitation.create, ({ params, signal }) => {
        const interactionId = `agy_elicit_${randomUUID()}`;
        const payload = mapElicitationRequestToInteraction(interactionId, params);
        const elicitationId = 'elicitationId' in params && typeof params.elicitationId === 'string'
          ? params.elicitationId
          : undefined;
        return new Promise<CreateElicitationResponse>((resolve, reject) => {
          const onAbort = () => {
            const pending = this.pendingInteractions.get(interactionId);
            if (!pending) return;
            this.pendingInteractions.delete(interactionId);
            this.resolvedInteractionIds.add(interactionId);
            resolve({ action: 'cancel' });
            this.callbacks.onEvent({
              type: 'normalized',
              eventType: 'agent.interaction_resolved',
              data: {
                harness: ANTIGRAVITY_HARNESS_ID,
                interactionId,
                resolution: 'cancelled',
                status: 'aborted',
              },
            });
          };
          const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
          };

          if (signal.aborted) {
            this.resolvedInteractionIds.add(interactionId);
            resolve({ action: 'cancel' });
            return;
          }

          signal.addEventListener('abort', onAbort, { once: true });
          this.pendingInteractions.set(interactionId, {
            kind: 'elicitation',
            interactionId,
            request: params,
            ...(elicitationId ? { elicitationId } : {}),
            resolve: (value) => {
              cleanup();
              resolve(value);
            },
            reject: (error) => {
              cleanup();
              reject(error);
            },
          });
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.interaction_requested',
            data: payload,
          });
        });
      })
      .onNotification(methods.client.elicitation.complete, ({ params }) => {
        for (const [id, pending] of this.pendingInteractions.entries()) {
          if (pending.kind === 'elicitation' && pending.elicitationId === params.elicitationId) {
            this.pendingInteractions.delete(id);
            this.resolvedInteractionIds.add(id);
            pending.resolve({ action: 'cancel' });
            this.callbacks.onEvent({
              type: 'normalized',
              eventType: 'agent.interaction_resolved',
              data: {
                harness: ANTIGRAVITY_HARNESS_ID,
                interactionId: id,
                resolution: 'cancelled',
                status: 'resolved',
              },
            });
          }
        }
      })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.turnTracker.handleNotification(params, {
          emit: (event) => this.callbacks.onEvent(event),
          onCommandsUpdated: (commands) => {
            this.cachedCommands = commands;
          },
          onConfigOptionsUpdated: (nextOptions) => {
            this.applyConfigOptionsSnapshot(nextOptions);
          },
          onModeUpdated: (modeId) => {
            if (this.modes) {
              this.modes = { ...this.modes, currentModeId: modeId };
            }
          },
          usageTracker: this.usageTracker,
        });
      });

    const conn = app.connect(stream);
    this.connection = conn;

    void conn.closed.then(() => {
      if (!this.stopping && !this.exited && !this.failure) {
        const stderrNote = this.stderrTail.trim() ? ` (${this.stderrTail.trim()})` : '';
        this.handleAbnormalExit(new DriverExitError(`Antigravity ACP connection closed unexpectedly${stderrNote}`));
      }
    });

    const initTimeoutMs = this.options.initTimeoutMs ?? 30_000;
    const initAbort = AbortSignal.timeout(initTimeoutMs);

    try {
      const initParams: InitializeRequest = {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {}, url: {} },
          plan: {},
          subagents: {},
        },
        clientInfo: this.options.clientInfo ?? { name: 'echora', version: '0.1.0' },
      };
      const initRes = await conn.agent.request<InitializeResponse, InitializeRequest>(
        methods.agent.initialize,
        initParams,
        { cancellationSignal: initAbort, stopWaitingOnCancel: true },
      );

      this.agentCapabilities = initRes.agentCapabilities ?? null;
      this.agentInfo = initRes.agentInfo ?? null;

      const mcpServers = buildAcpMcpServers(
        config.mcpBridge,
        this.agentCapabilities?.mcpCapabilities,
        config.customMcpServers,
      );

      let sessionPayload: {
        sessionId: string;
        configOptions?: SessionConfigOption[] | null;
        modes?: SessionModeState | null;
        models?: { currentModelId?: string | null } | null;
      };

      if (config.externalSessionId) {
        const useResumeOnly = this.agentCapabilities?.loadSession === false
          && Boolean(this.agentCapabilities?.sessionCapabilities?.resume);

        this.turnTracker.setEmitSessionUpdates(false);
        try {
          if (useResumeOnly) {
            const resumeRes = await conn.agent.request(
              methods.agent.session.resume,
              {
                sessionId: config.externalSessionId,
                cwd: config.cwd,
                mcpServers,
              },
              { cancellationSignal: initAbort, stopWaitingOnCancel: true },
            );
            sessionPayload = {
              sessionId: config.externalSessionId,
              configOptions: resumeRes.configOptions,
              modes: resumeRes.modes,
              models: (resumeRes as { models?: { currentModelId?: string | null } | null }).models,
            };
          } else {
            const loadRes = await conn.agent.request(
              methods.agent.session.load,
              {
                sessionId: config.externalSessionId,
                cwd: config.cwd,
                mcpServers,
              },
              { cancellationSignal: initAbort, stopWaitingOnCancel: true },
            );
            sessionPayload = {
              sessionId: config.externalSessionId,
              configOptions: loadRes?.configOptions,
              modes: loadRes?.modes,
              models: (loadRes as { models?: { currentModelId?: string | null } | null } | undefined)?.models,
            };
          }
        } catch (loadError) {
          const allowFallback = config.harnessConfig?.fallbackToNewSessionOnMissing === true;
          if (isSessionMissingRpcError(loadError) && allowFallback) {
            const newRes = await conn.agent.request(
              methods.agent.session.new,
              { cwd: config.cwd, mcpServers },
              { cancellationSignal: initAbort, stopWaitingOnCancel: true },
            );
            sessionPayload = {
              sessionId: newRes.sessionId,
              configOptions: newRes.configOptions,
              modes: newRes.modes,
              models: (newRes as { models?: { currentModelId?: string | null } | null }).models,
            };
          } else if (isSessionMissingRpcError(loadError)) {
            throw new DriverExitError(
              `Antigravity session "${config.externalSessionId}" was not found: ${errorMessage(loadError)}`,
              { cause: loadError },
            );
          } else if (isAuthRequiredRpcError(loadError)) {
            throw new DriverExitError(
              `Antigravity CLI is not authenticated: ${errorMessage(loadError)}`,
              { cause: loadError },
            );
          } else {
            throw loadError;
          }
        } finally {
          this.turnTracker.setEmitSessionUpdates(true);
        }
      } else {
        try {
          const newRes = await conn.agent.request(
            methods.agent.session.new,
            { cwd: config.cwd, mcpServers },
            { cancellationSignal: initAbort, stopWaitingOnCancel: true },
          );
          sessionPayload = {
            sessionId: newRes.sessionId,
            configOptions: newRes.configOptions,
            modes: newRes.modes,
            models: (newRes as { models?: { currentModelId?: string | null } | null }).models,
          };
        } catch (newError) {
          if (isAuthRequiredRpcError(newError)) {
            throw new DriverExitError(
              `Antigravity CLI is not authenticated: ${errorMessage(newError)}`,
              { cause: newError },
            );
          }
          throw newError;
        }
      }

      this.acpSessionId = sessionPayload.sessionId;
      this.modes = sessionPayload.modes ?? null;
      this.configOptions = sessionPayload.configOptions ? [...sessionPayload.configOptions] : [];

      const extractedModel = extractModelInfoFromAcp(
        {
          configOptions: this.configOptions,
          models: sessionPayload.models,
        },
        config.model?.provider || ANTIGRAVITY_HARNESS_ID,
        config.model,
      );
      this.currentModelSelection = extractedModel;

      this.initialized = true;

      this.callbacks.onEvent({
        type: 'session_external_id',
        externalSessionId: this.acpSessionId,
      });

      if (config.model) {
        await this.setModel(config.model, config.thinkingLevel);
      } else if (config.thinkingLevel !== undefined) {
        await this.applyThinkingLevelOnly(config.thinkingLevel);
      }

      return {
        sessionFile: null,
        externalSessionId: this.acpSessionId,
        model: this.currentModelSelection.model,
        thinkingLevel: this.currentModelSelection.thinkingLevel,
        capabilities: buildCapabilitiesFromAgent(this.agentCapabilities),
      };
    } catch (error) {
      await this.close().catch(() => undefined);
      if (error instanceof DriverExitError) throw error;
      throw new DriverExitError(`Antigravity initialization failed: ${errorMessage(error)}`, { cause: error });
    }
  }

  private applyConfigOptionsSnapshot(nextOptions: readonly SessionConfigOption[]): void {
    this.configOptions = [...nextOptions];
    const extracted = extractModelInfoFromAcp(
      { configOptions: this.configOptions },
      this.currentModelSelection.model?.provider || ANTIGRAVITY_HARNESS_ID,
      this.currentModelSelection.model,
    );
    this.currentModelSelection = {
      model: extracted.model ?? this.currentModelSelection.model,
      thinkingLevel: extracted.thinkingLevel ?? this.currentModelSelection.thinkingLevel,
    };
  }

  private async applyThinkingLevelOnly(thinkingLevel: ThinkingLevel): Promise<void> {
    if (!this.connection || !this.acpSessionId) return;
    const thinkingOpt = findThinkingConfigOption(this.configOptions);
    if (!thinkingOpt) return;
    const acpVal = mapEchoraThinkingToAcp(thinkingLevel, thinkingOpt);
    const res = await this.connection.agent.request(
      methods.agent.session.setConfigOption,
      {
        sessionId: this.acpSessionId,
        configId: thinkingOpt.id,
        value: acpVal,
      },
    );
    this.configOptions = [...res.configOptions];
    this.currentModelSelection = {
      model: this.currentModelSelection.model,
      thinkingLevel: mapAcpThinkingToEchora(acpVal) ?? thinkingLevel,
    };
  }

  async run(task: TaskRecord, images: readonly TaskImage[] = []): Promise<DriverRunResult> {
    if (!this.available || !this.connection || !this.acpSessionId) {
      throw this.failure ?? new DriverExitError('Antigravity driver is not available');
    }
    if (this.activeRun) {
      throw new Error('Antigravity driver already has an active task');
    }

    const abortController = new AbortController();
    let rejectExit!: (error: Error) => void;
    const exitRace = new Promise<never>((_resolve, reject) => {
      rejectExit = reject;
    });
    // Prevent unhandled rejection if prompt settles first.
    void exitRace.catch(() => {});

    const runState = {
      taskId: task.id,
      dispatched: false,
      aborted: false,
      abortController,
      rejectExit,
    };
    this.activeRun = runState;

    this.turnTracker.resetForNewTurn();
    this.usageTracker.beginTurn(task.id);

    const prompt = mapPromptToAcpBlocks(
      task,
      images,
      this.agentCapabilities?.promptCapabilities,
      this.config?.cwd,
    );

    try {
      runState.dispatched = true;
      const response = await Promise.race([
        this.connection.agent.request(
          methods.agent.session.prompt,
          {
            sessionId: this.acpSessionId,
            prompt,
          },
          { cancellationSignal: abortController.signal },
        ),
        exitRace,
      ]);

      this.turnTracker.flushOpenMessage();
      this.usageTracker.recordPromptResponseUsage(response.usage, response._meta);
      const usageEvent = this.usageTracker.finishTurn(
        this.currentModelSelection.model,
        this.config?.model?.provider || ANTIGRAVITY_HARNESS_ID,
      );
      if (usageEvent) {
        this.callbacks.onEvent(usageEvent);
      }

      return mapStopReasonToRunResult(response, runState.aborted);
    } catch (error) {
      this.turnTracker.flushOpenMessage();
      const usageEvent = this.usageTracker.finishTurn(
        this.currentModelSelection.model,
        this.config?.model?.provider || ANTIGRAVITY_HARNESS_ID,
      );
      if (usageEvent) {
        this.callbacks.onEvent(usageEvent);
      }

      if (runState.aborted && isRequestCancelledRpcError(error)) {
        return { status: 'aborted', error: null };
      }
      if (error instanceof DriverTaskInterruptedError) {
        throw error;
      }
      if (this.exited || this.failure) {
        throw new DriverTaskInterruptedError(
          errorMessage(this.failure ?? error),
          { cause: error },
        );
      }
      throw error;
    } finally {
      if (this.activeRun === runState) {
        this.activeRun = null;
      }
    }
  }

  async steer(_input: DriverSteerInput): Promise<void> {
    if (!this.available) {
      throw new HttpError(409, 'Antigravity driver is not available');
    }
    throw new HttpError(400, 'Antigravity ACP does not support mid-turn steer');
  }

  async abort(): Promise<void> {
    if (this.activeRun) {
      this.activeRun.aborted = true;
      this.activeRun.abortController.abort();
    }
    this.cancelPendingInteractionsForAbort();
    if (this.connection && this.acpSessionId && !this.stopping && !this.exited) {
      await this.connection.agent.notify(methods.agent.session.cancel, {
        sessionId: this.acpSessionId,
      }).catch(() => undefined);
    }
  }

  async compact(instructions = ''): Promise<DriverRunResult> {
    if (!this.available || !this.config) {
      throw new DriverExitError('Antigravity driver is not initialized');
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
    if (!this.available || !this.connection || !this.acpSessionId) {
      throw this.failure ?? new DriverExitError('Antigravity driver is not available');
    }

    const previousSelection = this.modelSelection;
    const previousConfigOptions = [...this.configOptions];
    const modelOpt = findModelConfigOption(this.configOptions);
    const previousAcpModelValue = modelOpt?.type === 'select' ? modelOpt.currentValue : undefined;
    let appliedModelToAcp = false;

    try {
      if (modelOpt) {
        const res = await this.connection.agent.request(
          methods.agent.session.setConfigOption,
          {
            sessionId: this.acpSessionId,
            configId: modelOpt.id,
            value: model.modelId,
          },
        );
        this.configOptions = [...res.configOptions];
        appliedModelToAcp = true;
      }

      let resolvedThinking: ThinkingLevel | null = previousSelection.thinkingLevel;
      if (thinkingLevel !== undefined) {
        const thinkingOpt = findThinkingConfigOption(this.configOptions);
        if (thinkingOpt) {
          const acpThinking = mapEchoraThinkingToAcp(thinkingLevel, thinkingOpt);
          const res = await this.connection.agent.request(
            methods.agent.session.setConfigOption,
            {
              sessionId: this.acpSessionId,
              configId: thinkingOpt.id,
              value: acpThinking,
            },
          );
          this.configOptions = [...res.configOptions];
          resolvedThinking = mapAcpThinkingToEchora(acpThinking) ?? thinkingLevel;
        } else {
          resolvedThinking = mapAcpThinkingToEchora(thinkingLevel) ?? thinkingLevel;
        }
      } else {
        const extracted = extractModelInfoFromAcp(
          { configOptions: this.configOptions },
          model.provider,
          model,
        );
        resolvedThinking = extracted.thinkingLevel ?? previousSelection.thinkingLevel;
      }

      this.currentModelSelection = {
        model: { ...model },
        thinkingLevel: resolvedThinking,
      };
      return this.modelSelection;
    } catch (error) {
      if (appliedModelToAcp && modelOpt && previousAcpModelValue) {
        await this.connection.agent.request(
          methods.agent.session.setConfigOption,
          {
            sessionId: this.acpSessionId,
            configId: modelOpt.id,
            value: previousAcpModelValue,
          },
        ).catch(() => undefined);
      }
      this.configOptions = previousConfigOptions;
      this.currentModelSelection = previousSelection;
      throw error;
    }
  }

  async snapshot(): Promise<unknown> {
    return {
      harness: this.harness,
      available: this.available,
      externalSessionId: this.acpSessionId,
      modelSelection: this.modelSelection,
      modes: this.modes,
      configOptions: this.configOptions,
      commands: this.cachedCommands,
      agentInfo: this.agentInfo,
      agentCapabilities: this.agentCapabilities,
    };
  }

  async respondInteraction(interactionId: string, response: InteractionResponse): Promise<void> {
    const pending = this.pendingInteractions.get(interactionId);
    if (!pending) {
      if (this.resolvedInteractionIds.has(interactionId)) {
        throw new HttpError(409, 'Interaction has already been resolved');
      }
      throw new HttpError(404, 'Interaction not found');
    }

    this.pendingInteractions.delete(interactionId);
    this.resolvedInteractionIds.add(interactionId);

    if (pending.kind === 'permission') {
      pending.resolve(mapInteractionResponseToPermission(response, pending.request.options));
    } else {
      pending.resolve(mapInteractionResponseToElicitation(response, pending.request));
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

    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.interaction_resolved',
      data: {
        harness: ANTIGRAVITY_HARNESS_ID,
        interactionId,
        resolution,
        ...(response.decision !== undefined ? { decision: response.decision } : {}),
        ...(response.answers !== undefined ? { answers: response.answers } : {}),
        ...(response.reason !== undefined ? { reason: response.reason } : {}),
      },
    });
  }

  async listCommands(_cwd: string): Promise<Partial<SlashCommandCatalog> | null> {
    if (!this.available) return null;
    if (this.cachedCommands.length === 0) return null;
    return {
      commands: [...this.cachedCommands],
    };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.stopping = true;
    this.initialized = false;

    this.closePromise = (async () => {
      const closeError = new DriverExitError('Antigravity driver closed');
      if (this.activeRun) {
        this.activeRun.abortController.abort();
        this.activeRun.rejectExit(closeError);
      }
      this.cancelPendingInteractionsForAbort();

      if (this.connection) {
        try {
          this.connection.close();
        } catch {
          // ignore close errors
        }
      }

      const child = this.child;
      if (child && !this.exited) {
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        const shutdownTimeoutMs = this.options.shutdownTimeoutMs ?? 5_000;
        const exitedCleanly = await Promise.race([
          this.exitPromise?.then(() => true) ?? Promise.resolve(true),
          new Promise<boolean>(resolve => setTimeout(() => resolve(false), shutdownTimeoutMs)),
        ]);

        if (!exitedCleanly && !this.exited) {
          this.signalChild(child, 'SIGTERM');
          const terminated = await Promise.race([
            this.exitPromise?.then(() => true) ?? Promise.resolve(true),
            new Promise<boolean>(resolve => setTimeout(() => resolve(false), Math.min(1_000, shutdownTimeoutMs))),
          ]);
          if (!terminated && !this.exited) {
            this.signalChild(child, 'SIGKILL');
            await this.exitPromise?.catch(() => undefined);
          }
        }
      }
    })();

    return this.closePromise;
  }

  private signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
      if (process.platform !== 'win32' && child.pid) {
        process.kill(-child.pid, signal);
        return;
      }
    } catch {
      // fall through to direct child.kill
    }
    try {
      child.kill(signal);
    } catch {
      // already dead
    }
  }
}
