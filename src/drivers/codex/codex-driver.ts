import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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
import type { DriverFactory } from '../registry.js';
import { BUILTIN_SLASH_COMMAND_ENTRIES } from '../../commands.js';
import { formatReferencesContext, readStoredPrompt } from '../../conversation.js';
import {
  defaultContinuePrompt,
  type AgentInteractionQuestion,
  type AgentToolCategory,
  type ModelSelection,
  type SlashCommandCatalog,
  type SlashCommandEntry,
  type SlashCommandScope,
  type SlashCommandSkill,
  type TaskImage,
  type TaskRecord,
  type ThinkingLevel,
} from '../../domain.js';
import { errorMessage, HttpError } from '../../errors.js';
import { formatTomlInlineValue } from '../../toml.js';
import { buildAugmentedCodexPath, resolveCodexExecutable } from './codex-probe.js';
import type { InitializeParams } from './generated/InitializeParams.js';
import type { InitializeResponse } from './generated/InitializeResponse.js';
import type { RequestId } from './generated/RequestId.js';
import type { ServerNotification } from './generated/ServerNotification.js';
import type { ServerRequest } from './generated/ServerRequest.js';
import type { JsonValue } from './generated/serde_json/JsonValue.js';
import type { AskForApproval } from './generated/v2/AskForApproval.js';
import type { CommandExecutionApprovalDecision } from './generated/v2/CommandExecutionApprovalDecision.js';
import type { CommandExecutionRequestApprovalParams } from './generated/v2/CommandExecutionRequestApprovalParams.js';
import type { CommandExecutionRequestApprovalResponse } from './generated/v2/CommandExecutionRequestApprovalResponse.js';
import type { FileChangeApprovalDecision } from './generated/v2/FileChangeApprovalDecision.js';
import type { FileChangeRequestApprovalParams } from './generated/v2/FileChangeRequestApprovalParams.js';
import type { FileChangeRequestApprovalResponse } from './generated/v2/FileChangeRequestApprovalResponse.js';
import type { FileUpdateChange } from './generated/v2/FileUpdateChange.js';
import type { GrantedPermissionProfile } from './generated/v2/GrantedPermissionProfile.js';
import type { McpServerElicitationRequestParams } from './generated/v2/McpServerElicitationRequestParams.js';
import type { McpServerElicitationRequestResponse } from './generated/v2/McpServerElicitationRequestResponse.js';
import type { PermissionsRequestApprovalParams } from './generated/v2/PermissionsRequestApprovalParams.js';
import type { PermissionsRequestApprovalResponse } from './generated/v2/PermissionsRequestApprovalResponse.js';
import type { SandboxMode } from './generated/v2/SandboxMode.js';
import type { SandboxPolicy } from './generated/v2/SandboxPolicy.js';
import type { SkillsListParams } from './generated/v2/SkillsListParams.js';
import type { SkillsListResponse } from './generated/v2/SkillsListResponse.js';
import type { ThreadForkParams } from './generated/v2/ThreadForkParams.js';
import type { ThreadForkResponse } from './generated/v2/ThreadForkResponse.js';
import type { ThreadItem } from './generated/v2/ThreadItem.js';
import type { ThreadResumeParams } from './generated/v2/ThreadResumeParams.js';
import type { ThreadResumeResponse } from './generated/v2/ThreadResumeResponse.js';
import type { ThreadStartParams } from './generated/v2/ThreadStartParams.js';
import type { ThreadStartResponse } from './generated/v2/ThreadStartResponse.js';
import type { ToolRequestUserInputAnswer } from './generated/v2/ToolRequestUserInputAnswer.js';
import type { ToolRequestUserInputParams } from './generated/v2/ToolRequestUserInputParams.js';
import type { ToolRequestUserInputResponse } from './generated/v2/ToolRequestUserInputResponse.js';
import type { Turn } from './generated/v2/Turn.js';
import type { TurnInterruptParams } from './generated/v2/TurnInterruptParams.js';
import type { TurnStartParams } from './generated/v2/TurnStartParams.js';
import type { TurnStartResponse } from './generated/v2/TurnStartResponse.js';
import type { TurnSteerParams } from './generated/v2/TurnSteerParams.js';
import type { TurnSteerResponse } from './generated/v2/TurnSteerResponse.js';
import type { UserInput } from './generated/v2/UserInput.js';

export interface CodexSessionDriverOptions {
  executablePath?: string;
  codexArgs?: string[];
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  initTimeoutMs?: number;
  rpcTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  approvalPolicy?: AskForApproval;
  sandbox?: SandboxMode;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onResult?: (value: unknown) => void;
  onError?: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveRunState {
  taskId: string;
  turnId: string | null;
  turnStartPending: boolean;
  dispatched: boolean;
  abortRequested: boolean;
  interruptSent: boolean;
  lastError: string | null;
  resolve: (result: DriverRunResult) => void;
  reject: (error: Error) => void;
}

interface ActiveCompactionState {
  id: number;
  turnId: string | null;
  rpcSettled: boolean;
  rpcFailed: boolean;
  abortRequested: boolean;
  staleForNextCompact?: boolean;
  resolve: (result: DriverRunResult) => void;
  reject: (error: Error) => void;
}

interface OpenMessageState {
  itemId: string;
  kind: 'reasoning' | 'agentMessage';
  text: string;
  thinking: string;
}

interface ToolExecutionState {
  toolCallId: string;
  toolName: string;
  category: AgentToolCategory;
  cumulativeOutput: string;
  patch?: string;
  itemType: ThreadItem['type'];
  open: boolean;
}

interface PendingInteractionEntry {
  interactionId: string;
  jsonRpcId: RequestId;
  method: ServerRequest['method'];
  params: ServerRequest['params'];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcIdKey(id: RequestId): string {
  return `${typeof id}:${String(id)}`;
}

function imageExtensionForMime(mimeType: string): string {
  const normalized = mimeType.trim().toLowerCase();
  if (normalized === 'image/png') return 'png';
  if (normalized === 'image/jpeg' || normalized === 'image/jpg') return 'jpg';
  if (normalized === 'image/webp') return 'webp';
  if (normalized === 'image/gif') return 'gif';
  const subtype = normalized.split('/')[1]?.replace(/[^a-z0-9]/gi, '');
  return subtype || 'png';
}

function parseApprovalPolicy(value: unknown): AskForApproval | undefined {
  if (value === 'untrusted' || value === 'on-request' || value === 'never') {
    return value;
  }
  if (typeof value === 'object' && value !== null && 'granular' in value) {
    return value as AskForApproval;
  }
  return undefined;
}

function parseSandboxMode(value: unknown): SandboxMode | undefined {
  if (value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access') {
    return value;
  }
  return undefined;
}

function toSandboxPolicy(mode: SandboxMode, cwd: string): SandboxPolicy {
  switch (mode) {
    case 'read-only':
      return { type: 'readOnly', networkAccess: false };
    case 'danger-full-access':
      return { type: 'dangerFullAccess' };
    case 'workspace-write':
    default:
      return {
        type: 'workspaceWrite',
        writableRoots: [cwd],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
  }
}

function formatFileChangesPatch(changes: readonly FileUpdateChange[]): string {
  if (!Array.isArray(changes)) return '';
  const sections: string[] = [];
  for (const change of changes) {
    if (!isPlainObject(change) || typeof change.path !== 'string') continue;
    const rawDiff = typeof change.diff === 'string' ? change.diff : '';
    const kind = isPlainObject(change.kind) ? change.kind : null;
    const kindType = typeof kind?.type === 'string' ? kind.type : 'update';
    const movePath = typeof kind?.move_path === 'string' ? kind.move_path : undefined;
    if (!rawDiff.trim()) {
      if (kindType === 'update' && movePath) {
        sections.push(
          `diff --git a/${change.path} b/${movePath}\nrename from ${change.path}\nrename to ${movePath}`,
        );
      }
      continue;
    }
    if (rawDiff.startsWith('--- ') || rawDiff.startsWith('diff --git')) {
      sections.push(rawDiff.trimEnd());
      continue;
    }
    if (kindType === 'add') {
      sections.push(`--- /dev/null\n+++ b/${change.path}\n${rawDiff.trimEnd()}`);
    } else if (kindType === 'delete') {
      sections.push(`--- a/${change.path}\n+++ /dev/null\n${rawDiff.trimEnd()}`);
    } else {
      const targetPath = movePath ?? change.path;
      sections.push(`--- a/${change.path}\n+++ b/${targetPath}\n${rawDiff.trimEnd()}`);
    }
  }
  return sections.join('\n');
}

function formatPermissionsSummary(permissions: PermissionsRequestApprovalParams['permissions'] | null | undefined): string {
  if (!isPlainObject(permissions)) {
    return 'Requested elevated permissions';
  }
  const parts: string[] = [];
  if (isPlainObject(permissions.network) && permissions.network.enabled) {
    parts.push('network access');
  }
  if (isPlainObject(permissions.fileSystem)) {
    const read = Array.isArray(permissions.fileSystem.read) ? permissions.fileSystem.read.join(', ') : '';
    const write = Array.isArray(permissions.fileSystem.write) ? permissions.fileSystem.write.join(', ') : '';
    if (read) parts.push(`read: ${read}`);
    if (write) parts.push(`write: ${write}`);
  }
  return parts.length > 0 ? `Requested permissions: ${parts.join('; ')}` : 'Requested elevated permissions';
}

function mapSkillScope(scope: string): { source: SlashCommandScope; sourceLabel: string } {
  switch (scope) {
    case 'repo':
      return { source: 'project', sourceLabel: '项目' };
    case 'user':
      return { source: 'user', sourceLabel: '个人' };
    case 'system':
    case 'admin':
      return { source: 'package', sourceLabel: '系统' };
    default:
      return { source: 'unknown', sourceLabel: '自定义' };
  }
}

export class CodexSessionDriver implements AgentSessionDriver {
  readonly harness = 'codex' as const;

  private child: ChildProcessWithoutNullStreams | null = null;
  private config: DriverSessionConfig | null = null;
  private readonly driverInstanceId = randomUUID().slice(0, 8);

  private initialized = false;
  private exited = false;
  private closing = false;
  private failure: Error | null = null;
  private closePromise: Promise<void> | null = null;
  private exitPromise: Promise<void> | null = null;

  private nextRequestId = 1;
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private stdoutBuffer = '';

  private threadId: string | null = null;
  private modelProvider = 'openai';
  private currentModelSelection: DriverModelInfo = { model: null, thinkingLevel: null };
  private approvalPolicy: AskForApproval = 'on-request';
  private sandboxMode: SandboxMode = 'workspace-write';
  private sandboxPolicy: SandboxPolicy | null = null;

  private nextCompactionId = 1;
  private activeRun: ActiveRunState | null = null;
  private activeCompaction: ActiveCompactionState | null = null;
  private readonly abortedCompactions: ActiveCompactionState[] = [];
  private readonly ambiguousStartedTurnIds = new Set<string>();
  private readonly retiredTurnIds = new Set<string>();
  private readonly earlyCompletedTurns = new Map<string, Turn>();
  private readonly earlyCompactedTurns = new Set<string>();
  private readonly earlyUsageByTurn = new Map<string, Array<Extract<ServerNotification, { method: 'thread/tokenUsage/updated' }>['params']>>();
  private openMessage: OpenMessageState | null = null;
  private readonly closedMessageItemIds = new Set<string>();
  private readonly toolStates = new Map<string, ToolExecutionState>();
  private readonly pendingInteractions = new Map<string, PendingInteractionEntry>();
  private readonly interactionIdByRpcId = new Map<string, string>();
  private readonly seenUsageSigsByTurn = new Map<string, Set<string>>();
  private readonly usageStepByTurn = new Map<string, number>();
  private readonly tempImageFiles = new Set<string>();
  private historyEmitted = false;
  private stderrTail = '';

  constructor(
    private readonly callbacks: DriverCallbacks,
    private readonly options: CodexSessionDriverOptions = {},
  ) {}

  get available(): boolean {
    return this.initialized && !this.exited && !this.closing && !this.failure;
  }

  get modelSelection(): DriverModelInfo {
    return { ...this.currentModelSelection };
  }

  async initialize(config: DriverSessionConfig): Promise<DriverReadyInfo> {
    if (this.closing || this.exited) {
      throw new DriverExitError('Codex driver closed before initialization');
    }
    if (this.initialized) {
      throw new Error('Codex driver is already initialized');
    }
    this.config = config;

    const harnessConfig = config.harnessConfig ?? {};
    const customExec = typeof harnessConfig.executablePath === 'string' && harnessConfig.executablePath.trim()
      ? harnessConfig.executablePath.trim()
      : this.options.executablePath;

    const resolved = await resolveCodexExecutable({
      customExecutablePath: customExec,
      homedir: this.options.homedir ?? this.options.env?.HOME,
      env: this.options.env,
    });
    if (this.closing || this.exited) {
      throw new DriverExitError('Codex driver closed during initialization');
    }
    const executable = resolved.executablePath ?? customExec ?? 'codex';
    const explicitHome = this.options.homedir ?? this.options.env?.HOME;
    const baseEnv: NodeJS.ProcessEnv = {
      ...(this.options.env ?? process.env),
      ...(this.options.homedir ? { HOME: this.options.homedir } : {}),
    };
    if (explicitHome && !this.options.env?.CODEX_HOME) {
      delete baseEnv.CODEX_HOME;
    }
    if (resolved.executablePath) {
      baseEnv.PATH = buildAugmentedCodexPath(resolved.executablePath, resolved.searchDirs);
    }

    const cliArgs: string[] = [
      'app-server',
      '--listen',
      'stdio://',
      ...(this.options.codexArgs ?? []),
    ];
    let threadMcpConfig: Record<string, JsonValue> | undefined;
    const mcpServersRecord: Record<string, JsonValue> = {};

    if (config.customMcpServers) {
      const customInlineServers: Record<string, Record<string, JsonValue>> = {};
      for (const [name, entry] of Object.entries(config.customMcpServers)) {
        if (!name || name === 'echora_host' || /[\x00-\x1f\x7f]/.test(name)) continue;
        const serverCfg: Record<string, JsonValue> = entry.transport === 'http'
          ? {
              url: entry.url,
              ...(entry.headers && Object.keys(entry.headers).length > 0
                ? { http_headers: { ...entry.headers } }
                : {}),
            }
          : {
              command: entry.command,
              args: [...entry.args],
              ...(entry.cwd ? { cwd: entry.cwd } : {}),
              ...(entry.env && Object.keys(entry.env).length > 0
                ? { env: { ...entry.env } }
                : {}),
            };
        mcpServersRecord[name] = serverCfg;
        customInlineServers[name] = serverCfg;
      }
      if (Object.keys(customInlineServers).length > 0) {
        // Real Codex CLI replaces earlier `-c mcp_servers*` CLI overrides when `-c mcp_servers={...}`
        // is seen and expects TOML inline table syntax (`=`), so emit all custom servers together
        // in one TOML inline map before `-c mcp_servers.echora_host.*`.
        cliArgs.push('-c', `mcp_servers=${formatTomlInlineValue(customInlineServers)}`);
      }
    }

    if (config.mcpBridge) {
      if (config.mcpBridge.url) {
        baseEnv.ECHORA_MCP_TOKEN = config.mcpBridge.token;
        cliArgs.push(
          '-c',
          `mcp_servers.echora_host.url=${JSON.stringify(config.mcpBridge.url)}`,
          '-c',
          'mcp_servers.echora_host.bearer_token_env_var="ECHORA_MCP_TOKEN"',
        );
        mcpServersRecord.echora_host = {
          url: config.mcpBridge.url,
          bearer_token_env_var: 'ECHORA_MCP_TOKEN',
        };
      } else if (config.mcpBridge.stdioCommand) {
        Object.assign(baseEnv, config.mcpBridge.stdioEnv);
        cliArgs.push(
          '-c',
          `mcp_servers.echora_host.command=${JSON.stringify(config.mcpBridge.stdioCommand)}`,
          '-c',
          `mcp_servers.echora_host.args=${JSON.stringify(config.mcpBridge.stdioArgs)}`,
        );
        mcpServersRecord.echora_host = {
          command: config.mcpBridge.stdioCommand,
          args: config.mcpBridge.stdioArgs,
          env: config.mcpBridge.stdioEnv,
        };
      }
    }

    if (Object.keys(mcpServersRecord).length > 0) {
      threadMcpConfig = { mcp_servers: mcpServersRecord };
    }

    const child = spawn(executable, cliArgs, {
      cwd: config.cwd,
      env: baseEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this.child = child;

    this.exitPromise = new Promise<void>((resolveExit) => {
      const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exited) return;
        this.exited = true;
        const tail = this.stdoutDecoder.end();
        if (tail) {
          this.handleStdoutChunk(tail);
        }
        if (this.stdoutBuffer.trim()) {
          this.handleStdoutLine(this.stdoutBuffer.trim());
          this.stdoutBuffer = '';
        }
        const suffix = this.stderrTail.trim() ? ` (${this.stderrTail.trim()})` : '';
        const err = this.failure ?? new DriverExitError(
          `Codex app-server exited (code=${code}, signal=${signal})${suffix}`,
        );
        this.markUnavailable(err);
        this.cleanupTempImagesSync();
        this.rejectPendingOnExit(err);
        try {
          this.callbacks.onExit(err);
        } finally {
          resolveExit();
        }
      };

      child.once('exit', handleExit);
      child.once('error', (cause) => {
        const err = new DriverExitError(`Failed to spawn codex app-server: ${cause.message}`, { cause });
        this.failAndStop(err);
        if (!child.pid) {
          handleExit(null, null);
        }
      });
    });

    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk);
      if (text) {
        this.handleStdoutChunk(text);
      }
    });

    child.stdout.once('end', () => {
      const tail = this.stdoutDecoder.end();
      if (tail) {
        this.handleStdoutChunk(tail);
      }
      if (this.stdoutBuffer.trim()) {
        this.handleStdoutLine(this.stdoutBuffer.trim());
        this.stdoutBuffer = '';
      }
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrTail = `${this.stderrTail}${text}`.slice(-2000);
    });

    child.stdin.on('error', (cause) => {
      if (!this.closing && !this.exited) {
        this.failAndStop(new DriverExitError(`Codex app-server stdin error: ${cause.message}`, { cause }));
      }
    });

    const initTimeoutMs = this.options.initTimeoutMs ?? 30_000;
    try {
      const initParams: InitializeParams = {
        clientInfo: {
          name: 'echora',
          title: 'Echora',
          version: '0.1.0',
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
          optOutNotificationMethods: ['remoteControl/status/changed'],
        },
      };
      await this.request<InitializeResponse>('initialize', initParams, initTimeoutMs);
      this.notify('initialized');

      if (this.closing || this.exited) {
        throw new DriverExitError('Codex driver closed during initialization');
      }

      this.approvalPolicy = parseApprovalPolicy(harnessConfig.approvalPolicy)
        ?? this.options.approvalPolicy
        ?? 'on-request';
      this.sandboxMode = parseSandboxMode(harnessConfig.sandbox)
        ?? this.options.sandbox
        ?? 'workspace-write';

      const requestedModelId = config.model?.modelId?.trim() || null;
      const requestedProvider = config.model?.provider?.trim() || null;
      const modelProviderParam = requestedProvider && requestedProvider !== 'codex'
        ? requestedProvider
        : null;

      const forkFromSessionId = typeof harnessConfig.forkFromSessionId === 'string'
        && harnessConfig.forkFromSessionId.trim()
        ? harnessConfig.forkFromSessionId.trim()
        : null;

      let threadResponse: ThreadStartResponse | ThreadResumeResponse | ThreadForkResponse;
      if (config.externalSessionId) {
        const resumeParams: ThreadResumeParams = {
          threadId: config.externalSessionId,
          cwd: config.cwd,
          ...(requestedModelId ? { model: requestedModelId } : {}),
          ...(modelProviderParam ? { modelProvider: modelProviderParam } : {}),
          approvalPolicy: this.approvalPolicy,
          sandbox: this.sandboxMode,
          ...(threadMcpConfig ? { config: threadMcpConfig } : {}),
          excludeTurns: true,
        };
        threadResponse = await this.request<ThreadResumeResponse>('thread/resume', resumeParams, initTimeoutMs);
      } else if (forkFromSessionId) {
        const forkParams: ThreadForkParams = {
          threadId: forkFromSessionId,
          cwd: config.cwd,
          ...(requestedModelId ? { model: requestedModelId } : {}),
          ...(modelProviderParam ? { modelProvider: modelProviderParam } : {}),
          approvalPolicy: this.approvalPolicy,
          sandbox: this.sandboxMode,
          ...(threadMcpConfig ? { config: threadMcpConfig } : {}),
          excludeTurns: true,
        };
        threadResponse = await this.request<ThreadForkResponse>('thread/fork', forkParams, initTimeoutMs);
      } else {
        const startParams: ThreadStartParams = {
          cwd: config.cwd,
          ...(requestedModelId ? { model: requestedModelId } : {}),
          ...(modelProviderParam ? { modelProvider: modelProviderParam } : {}),
          approvalPolicy: this.approvalPolicy,
          sandbox: this.sandboxMode,
          ...(threadMcpConfig ? { config: threadMcpConfig } : {}),
        };
        threadResponse = await this.request<ThreadStartResponse>('thread/start', startParams, initTimeoutMs);
      }

      if (this.closing || this.exited) {
        throw new DriverExitError('Codex driver closed during initialization');
      }

      this.threadId = threadResponse.thread.id;
      this.modelProvider = threadResponse.modelProvider || requestedProvider || 'openai';
      this.sandboxPolicy = threadResponse.sandbox ?? toSandboxPolicy(this.sandboxMode, config.cwd);
      this.approvalPolicy = threadResponse.approvalPolicy ?? this.approvalPolicy;

      const effectiveModel: ModelSelection | null = config.model
        ? { provider: config.model.provider || this.modelProvider, modelId: config.model.modelId }
        : (threadResponse.model
            ? { provider: this.modelProvider, modelId: threadResponse.model }
            : null);

      const effectiveThinkingLevel: ThinkingLevel | null = config.thinkingLevel
        ?? threadResponse.reasoningEffort
        ?? null;

      this.currentModelSelection = {
        model: effectiveModel,
        thinkingLevel: effectiveThinkingLevel,
      };

      this.initialized = true;
      this.callbacks.onEvent({
        type: 'session_external_id',
        externalSessionId: this.threadId,
      });

      return {
        sessionFile: threadResponse.thread.path ?? null,
        externalSessionId: this.threadId,
        model: effectiveModel,
        thinkingLevel: effectiveThinkingLevel,
      };
    } catch (error) {
      await this.close().catch(() => undefined);
      if (error instanceof DriverExitError) {
        throw error;
      }
      throw new DriverExitError(`Codex initialization failed: ${errorMessage(error)}`, { cause: error });
    }
  }

  async fork(options: { lastTurnId?: string; cwd?: string } = {}): Promise<ThreadForkResponse> {
    this.requireAvailable();
    if (!this.threadId) {
      throw new DriverExitError('Codex thread is not initialized');
    }
    const params: ThreadForkParams = {
      threadId: this.threadId,
      ...(options.lastTurnId ? { lastTurnId: options.lastTurnId } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      excludeTurns: true,
    };
    return this.request<ThreadForkResponse>('thread/fork', params);
  }

  async run(task: TaskRecord, images: readonly TaskImage[] = []): Promise<DriverRunResult> {
    this.requireAvailable();
    if (!this.threadId || !this.config) {
      throw new DriverExitError('Codex driver is not initialized');
    }
    if (task.kind === 'compact') {
      return this.compact(task.text);
    }
    if (this.activeRun || this.activeCompaction) {
      throw new HttpError(409, 'Codex driver already has an active task');
    }
    this.reconcileAmbiguousTurnIds();

    const rawText = task.kind === 'continue'
      ? (task.text.trim() ? task.text : defaultContinuePrompt)
      : task.text;

    return new Promise<DriverRunResult>((resolve, reject) => {
      const runState: ActiveRunState = {
        taskId: task.id,
        turnId: null,
        turnStartPending: true,
        dispatched: false,
        abortRequested: false,
        interruptSent: false,
        lastError: null,
        resolve,
        reject,
      };
      this.closedMessageItemIds.clear();
      this.earlyCompletedTurns.clear();
      this.earlyUsageByTurn.clear();
      if (!this.hasActiveAbortedCompaction()) {
        this.earlyCompactedTurns.clear();
      }
      this.activeRun = runState;

      void this.startRunAfterInput(runState, rawText, images);
    });
  }

  private async startRunAfterInput(
    runState: ActiveRunState,
    rawText: string,
    images: readonly TaskImage[],
  ): Promise<void> {
    let built: { input: UserInput[]; createdFiles: string[] };
    try {
      built = await this.buildUserInputWithFiles(rawText, images);
    } catch (error) {
      if (this.activeRun === runState) {
        this.activeRun = null;
        this.earlyCompletedTurns.clear();
        this.earlyUsageByTurn.clear();
        this.reconcileAmbiguousTurnIds();
        runState.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }

    const cleanupCreatedFiles = async () => {
      if (built.createdFiles.length === 0) return;
      for (const file of built.createdFiles) {
        this.tempImageFiles.delete(file);
      }
      await Promise.allSettled(built.createdFiles.map(file => unlink(file)));
    };

    if (this.activeRun !== runState || this.closing || this.exited || this.failure) {
      await cleanupCreatedFiles();
      if (this.activeRun === runState) {
        this.activeRun = null;
        this.earlyCompletedTurns.clear();
        this.earlyUsageByTurn.clear();
        this.reconcileAmbiguousTurnIds();
        runState.reject(this.failure ?? new DriverExitError('Codex driver is closed'));
      }
      return;
    }

    if (runState.abortRequested) {
      this.activeRun = null;
      this.earlyCompletedTurns.clear();
      this.earlyUsageByTurn.clear();
      await cleanupCreatedFiles();
      this.reconcileAmbiguousTurnIds();
      runState.resolve({ status: 'aborted', error: null });
      return;
    }

    const turnParams: TurnStartParams = {
      threadId: this.threadId!,
      input: built.input,
      cwd: this.config!.cwd,
      approvalPolicy: this.approvalPolicy,
      sandboxPolicy: this.sandboxPolicy ?? toSandboxPolicy(this.sandboxMode, this.config!.cwd),
      ...(this.currentModelSelection.model?.modelId
        ? { model: this.currentModelSelection.model.modelId }
        : {}),
      ...(this.currentModelSelection.thinkingLevel
        ? { effort: this.currentModelSelection.thinkingLevel }
        : {}),
    };

    const settleRunRpcSuccess = (res: TurnStartResponse) => {
      if (!runState.turnStartPending) return;
      runState.turnStartPending = false;
      runState.dispatched = true;
      if (this.activeRun !== runState) {
        this.reconcileAmbiguousTurnIds();
        return;
      }
      const resTurnId = typeof res?.turn?.id === 'string' ? res.turn.id : '';
      if (resTurnId) {
        this.ambiguousStartedTurnIds.delete(resTurnId);
        this.setActiveRunTurnId(runState, resTurnId);
      } else {
        if (runState.abortRequested && runState.turnId && !runState.interruptSent) {
          this.sendInterruptForTurn(runState.turnId, runState);
        }
        this.reconcileAmbiguousTurnIds();
      }
    };

    const settleRunRpcError = (error: unknown) => {
      if (!runState.turnStartPending && this.activeRun !== runState) return;
      runState.turnStartPending = false;
      if (this.activeRun !== runState) {
        this.reconcileAmbiguousTurnIds();
        return;
      }
      this.activeRun = null;
      this.earlyCompletedTurns.clear();
      this.earlyUsageByTurn.clear();
      this.flushOpenMessage();
      this.reconcileAmbiguousTurnIds();
      if (error instanceof DriverExitError) {
        runState.reject(runState.dispatched
          ? new DriverTaskInterruptedError(error.message, { cause: error })
          : error);
        return;
      }
      runState.resolve({ status: 'failed', error: errorMessage(error) });
    };

    void this.request<TurnStartResponse>(
      'turn/start',
      turnParams,
      undefined,
      {
        onResult: settleRunRpcSuccess,
        onError: settleRunRpcError,
      },
    )
      .then(settleRunRpcSuccess)
      .catch(settleRunRpcError);
  }

  async steer(input: DriverSteerInput): Promise<void> {
    this.requireAvailable();
    if (!this.threadId) {
      throw new DriverExitError('Codex driver is not initialized');
    }
    const expectedTurnId = this.activeRun?.turnId;
    if (!this.activeRun || !expectedTurnId) {
      throw new HttpError(409, 'No active Codex turn to steer');
    }
    const { input: userInputs, createdFiles } = await this.buildUserInputWithFiles(
      input.text,
      input.images ?? [],
    );
    const cleanupSteerFiles = async () => {
      if (createdFiles.length === 0) return;
      for (const file of createdFiles) {
        this.tempImageFiles.delete(file);
      }
      await Promise.allSettled(createdFiles.map(file => unlink(file)));
    };
    try {
      this.requireAvailable();
      if (!this.threadId) {
        throw new DriverExitError('Codex driver is not initialized');
      }
      if (!this.activeRun || this.activeRun.turnId !== expectedTurnId) {
        throw new HttpError(409, 'No active Codex turn to steer');
      }
    } catch (error) {
      await cleanupSteerFiles();
      throw error;
    }
    const params: TurnSteerParams = {
      threadId: this.threadId,
      expectedTurnId,
      input: userInputs,
    };
    try {
      await this.request<TurnSteerResponse>('turn/steer', params);
    } catch (error) {
      await cleanupSteerFiles();
      if (
        error instanceof Error
        && !(error instanceof DriverExitError)
        && (!this.activeRun || this.activeRun.turnId !== expectedTurnId || /no active turn/i.test(error.message))
      ) {
        throw new HttpError(409, 'No active Codex turn to steer');
      }
      throw error;
    }
  }

  abort(): void {
    if (!this.available && !this.activeRun && !this.activeCompaction) {
      return;
    }
    if (this.activeRun) {
      this.activeRun.abortRequested = true;
      if (this.activeRun.turnId && this.threadId && !this.activeRun.interruptSent) {
        this.sendInterruptForTurn(this.activeRun.turnId, this.activeRun);
      }
      return;
    }
    if (this.activeCompaction) {
      const compaction = this.activeCompaction;
      compaction.abortRequested = true;
      this.activeCompaction = null;
      if (compaction.turnId && this.threadId) {
        this.retireTurnId(compaction.turnId);
        const params: TurnInterruptParams = {
          threadId: this.threadId,
          turnId: compaction.turnId,
        };
        void this.request('turn/interrupt', params).catch(() => undefined);
      } else if (!compaction.rpcFailed) {
        this.abortedCompactions.push(compaction);
      }
      compaction.resolve({ status: 'aborted', error: null });
      this.reconcileAmbiguousTurnIds();
    }
  }

  async compact(_instructions?: string): Promise<DriverRunResult> {
    this.requireAvailable();
    if (!this.threadId) {
      throw new DriverExitError('Codex driver is not initialized');
    }
    if (this.activeRun || this.activeCompaction) {
      throw new HttpError(409, 'Codex driver already has an active operation');
    }
    this.pruneStaleAbortedCompactions();
    this.reconcileAmbiguousTurnIds();
    if (!this.hasActiveAbortedCompaction()) {
      for (const earlyId of this.earlyCompletedTurns.keys()) {
        this.retireTurnId(earlyId);
      }
      for (const earlyId of this.earlyCompactedTurns) {
        this.retireTurnId(earlyId);
      }
      this.earlyCompletedTurns.clear();
      this.earlyCompactedTurns.clear();
    }

    return new Promise<DriverRunResult>((resolve, reject) => {
      const compaction: ActiveCompactionState = {
        id: this.nextCompactionId++,
        turnId: null,
        rpcSettled: false,
        rpcFailed: false,
        abortRequested: false,
        resolve,
        reject,
      };
      this.activeCompaction = compaction;

      const settleCompactRpcSuccess = () => {
        if (compaction.rpcSettled) return;
        compaction.rpcSettled = true;
        this.reconcileAmbiguousTurnIds();
      };

      const settleCompactRpcError = (error: unknown) => {
        if (compaction.rpcSettled) return;
        compaction.rpcSettled = true;
        compaction.rpcFailed = true;
        const idx = this.abortedCompactions.indexOf(compaction);
        if (idx !== -1) {
          this.abortedCompactions.splice(idx, 1);
        }
        if (this.activeCompaction !== compaction) {
          this.reconcileAmbiguousTurnIds();
          return;
        }
        this.activeCompaction = null;
        this.reconcileAmbiguousTurnIds();
        if (error instanceof DriverExitError) {
          reject(new DriverTaskInterruptedError(error.message, { cause: error }));
          return;
        }
        resolve({ status: 'failed', error: errorMessage(error) });
      };

      void this.request(
        'thread/compact/start',
        { threadId: this.threadId! },
        undefined,
        {
          onResult: settleCompactRpcSuccess,
          onError: settleCompactRpcError,
        },
      )
        .then(settleCompactRpcSuccess)
        .catch(settleCompactRpcError);
    });
  }

  async setModel(model: ModelSelection, thinkingLevel?: ThinkingLevel): Promise<DriverModelInfo> {
    this.requireAvailable();
    const modelId = model.modelId.trim();
    if (!modelId) {
      throw new HttpError(400, 'Codex modelId cannot be empty');
    }
    const nextThinking = thinkingLevel !== undefined
      ? thinkingLevel.trim()
      : this.currentModelSelection.thinkingLevel;
    if (thinkingLevel !== undefined && !nextThinking) {
      throw new HttpError(400, 'Codex thinking level cannot be empty');
    }

    this.modelProvider = model.provider?.trim() || this.modelProvider || 'openai';
    this.currentModelSelection = {
      model: {
        provider: this.modelProvider,
        modelId,
      },
      thinkingLevel: nextThinking ?? null,
    };
    return { ...this.currentModelSelection };
  }

  async snapshot(): Promise<unknown> {
    this.requireAvailable();
    return {
      harness: 'codex',
      available: this.available,
      threadId: this.threadId,
      activeTurnId: this.activeRun?.turnId ?? null,
      model: this.currentModelSelection.model,
      thinkingLevel: this.currentModelSelection.thinkingLevel,
      approvalPolicy: this.approvalPolicy,
      sandbox: this.sandboxMode,
      pendingInteractionCount: this.pendingInteractions.size,
    };
  }

  async respondInteraction(interactionId: string, response: InteractionResponse): Promise<void> {
    this.requireAvailable();
    const pending = this.pendingInteractions.get(interactionId);
    if (!pending) {
      throw new HttpError(404, `Interaction not found: ${interactionId}`);
    }

    let result: unknown;
    let resolution: 'allowed' | 'allowed_session' | 'denied' | 'answered' | 'cancelled' = 'allowed';

    switch (pending.method) {
      case 'item/commandExecution/requestApproval': {
        const decision = this.mapCommandApprovalDecision(response);
        const payload: CommandExecutionRequestApprovalResponse = { decision };
        result = payload;
        resolution = this.resolutionFromDecision(response.decision);
        break;
      }
      case 'item/fileChange/requestApproval': {
        const decision = this.mapFileApprovalDecision(response);
        const payload: FileChangeRequestApprovalResponse = { decision };
        result = payload;
        resolution = this.resolutionFromDecision(response.decision);
        break;
      }
      case 'item/permissions/requestApproval': {
        const params = pending.params as PermissionsRequestApprovalParams;
        const decision = response.decision ?? (response.updatedInput ? 'allow' : 'deny');
        const payload = this.buildPermissionsResponse(params, response, decision);
        result = payload;
        resolution = this.resolutionFromDecision(decision);
        break;
      }
      case 'item/tool/requestUserInput': {
        const payload = this.buildUserInputResponse(response);
        result = payload;
        resolution = response.decision === 'cancel' || response.decision === 'deny'
          ? 'cancelled'
          : 'answered';
        break;
      }
      case 'mcpServer/elicitation/request': {
        const payload = this.buildElicitationResponse(response);
        result = payload;
        resolution = payload.action === 'accept'
          ? (response.answers || response.updatedInput ? 'answered' : 'allowed')
          : (payload.action === 'decline' ? 'denied' : 'cancelled');
        break;
      }
      default:
        throw new HttpError(400, `Unsupported Codex interaction method: ${pending.method}`);
    }

    this.pendingInteractions.delete(interactionId);
    this.interactionIdByRpcId.delete(rpcIdKey(pending.jsonRpcId));

    this.sendMessage({
      jsonrpc: '2.0',
      id: pending.jsonRpcId,
      result,
    });

    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.interaction_resolved',
      data: {
        harness: 'codex',
        interactionId,
        resolution,
        ...(response.decision !== undefined ? { decision: response.decision } : {}),
        ...(response.answers !== undefined ? { answers: response.answers } : {}),
        ...(response.reason !== undefined ? { reason: response.reason } : {}),
      },
    });
  }

  async listCommands(cwd: string): Promise<Partial<SlashCommandCatalog> | null> {
    if (!this.available) return null;
    try {
      const params: SkillsListParams = { cwds: [cwd] };
      const resp = await this.request<SkillsListResponse>('skills/list', params);
      const commands: SlashCommandEntry[] = [...BUILTIN_SLASH_COMMAND_ENTRIES];
      const seenInvocations = new Set<string>(commands.map(c => c.invocation.toLowerCase()));
      const skills: SlashCommandSkill[] = [];
      const diagnostics: Array<{ message: string; path?: string }> = [];

      for (const entry of resp.data ?? []) {
        for (const err of entry.errors ?? []) {
          diagnostics.push({
            message: err.message,
            ...(err.path ? { path: err.path } : {}),
          });
        }
        for (const skill of entry.skills ?? []) {
          const name = skill.name.trim();
          if (!name || skill.enabled === false) continue;
          const { source, sourceLabel } = mapSkillScope(skill.scope);
          const description = skill.shortDescription?.trim() || skill.description.trim() || `调用技能 ${name}`;
          skills.push({
            name,
            description,
            filePath: skill.path,
            source,
            sourceLabel,
          });
          const invocation = `/skill:${name}`;
          if (!seenInvocations.has(invocation.toLowerCase())) {
            seenInvocations.add(invocation.toLowerCase());
            commands.push({
              name: `skill:${name}`,
              invocation,
              title: invocation,
              description,
              kind: 'skill',
              source,
              sourceLabel: `技能 · ${sourceLabel}`,
              argumentHint: '[任务说明]',
              filePath: skill.path,
              skillName: name,
            });
          }
        }
      }

      return {
        cwd,
        commands,
        skills,
        diagnostics,
      };
    } catch {
      return null;
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.callbacks.onUnavailable?.();

    const closeErr = this.failure ?? new DriverExitError('Codex driver closed');
    this.rejectPendingOnExit(closeErr);

    this.closePromise = (async () => {
      try {
        if (this.child && !this.exited) {
          try {
            this.child.stdin.end();
          } catch {
            // ignore
          }
          const shutdownTimeoutMs = this.options.shutdownTimeoutMs ?? 5_000;
          let killTimer: NodeJS.Timeout | undefined;
          let finalTimer: NodeJS.Timeout | undefined;
          const forcedTimeout = new Promise<void>((resolveWait) => {
            killTimer = setTimeout(() => {
              void this.killProcessTree().finally(() => {
                if (!this.exited) {
                  finalTimer = setTimeout(resolveWait, 1_500);
                } else {
                  resolveWait();
                }
              });
            }, shutdownTimeoutMs);
          });
          try {
            await Promise.race([this.exitPromise ?? Promise.resolve(), forcedTimeout]);
          } finally {
            clearTimeout(killTimer);
            clearTimeout(finalTimer);
          }
        }
      } finally {
        await this.cleanupTempImages();
      }
    })();

    void this.closePromise.catch(() => {});
    return this.closePromise;
  }

  private async cleanupTempImages(): Promise<void> {
    if (this.tempImageFiles.size === 0) return;
    const files = [...this.tempImageFiles];
    this.tempImageFiles.clear();
    await Promise.allSettled(files.map(file => unlink(file)));
  }

  private cleanupTempImagesSync(): void {
    if (this.tempImageFiles.size === 0) return;
    const files = [...this.tempImageFiles];
    this.tempImageFiles.clear();
    for (const file of files) {
      try {
        unlinkSync(file);
      } catch {
        // ignore missing or locked temp file
      }
    }
  }

  private retireTurnId(turnId: string): void {
    if (!turnId) return;
    this.earlyUsageByTurn.delete(turnId);
    this.retiredTurnIds.add(turnId);
    if (this.retiredTurnIds.size > 500) {
      const oldest = this.retiredTurnIds.values().next().value;
      if (oldest !== undefined) {
        this.retiredTurnIds.delete(oldest);
      }
    }
  }

  private hasActiveAbortedCompaction(): boolean {
    return this.abortedCompactions.some(c => !c.staleForNextCompact);
  }

  private hasSettledAbortedCompaction(): boolean {
    return this.abortedCompactions.some(c => !c.staleForNextCompact && c.rpcSettled && !c.rpcFailed);
  }

  private hasAnySettledAbortedCompaction(): boolean {
    return this.abortedCompactions.some(c => c.rpcSettled && !c.rpcFailed);
  }

  private selectPreferredCompactionCandidate(candidateIds: string[]): string | undefined {
    const uncompleted = candidateIds.find(
      id => !this.earlyCompletedTurns.has(id) && !this.earlyCompactedTurns.has(id),
    );
    if (uncompleted) {
      return uncompleted;
    }
    for (let i = candidateIds.length - 1; i >= 0; i -= 1) {
      const id = candidateIds[i]!;
      if (this.earlyCompactedTurns.has(id)) {
        return id;
      }
      const earlyTurn = this.earlyCompletedTurns.get(id);
      if (earlyTurn && earlyTurn.status !== 'interrupted') {
        return id;
      }
    }
    return candidateIds[candidateIds.length - 1] ?? candidateIds[0];
  }

  private pruneStaleAbortedCompactions(): void {
    let staleCount = 0;
    for (const c of this.abortedCompactions) {
      if (c.staleForNextCompact) staleCount += 1;
    }
    for (let i = 0; i < this.abortedCompactions.length && staleCount > 20; ) {
      if (this.abortedCompactions[i]!.staleForNextCompact) {
        this.abortedCompactions.splice(i, 1);
        staleCount -= 1;
      } else {
        i += 1;
      }
    }
  }

  private consumeAbortedCompaction(): ActiveCompactionState | undefined {
    const activeSettledIdx = this.abortedCompactions.findIndex(
      c => !c.staleForNextCompact && c.rpcSettled && !c.rpcFailed,
    );
    if (activeSettledIdx !== -1) {
      return this.abortedCompactions.splice(activeSettledIdx, 1)[0];
    }
    const anySettledIdx = this.abortedCompactions.findIndex(c => c.rpcSettled && !c.rpcFailed);
    if (anySettledIdx !== -1) {
      return this.abortedCompactions.splice(anySettledIdx, 1)[0];
    }
    const activeIdx = this.abortedCompactions.findIndex(c => !c.staleForNextCompact);
    if (activeIdx !== -1) {
      return this.abortedCompactions.splice(activeIdx, 1)[0];
    }
    return this.abortedCompactions.shift();
  }

  private consumeAbortedCompactionAndInterrupt(turnId: string, sendInterrupt: boolean): void {
    this.consumeAbortedCompaction();
    this.retireTurnId(turnId);
    if (sendInterrupt && this.threadId && !this.exited && !this.closing) {
      const params: TurnInterruptParams = {
        threadId: this.threadId,
        turnId,
      };
      void this.request('turn/interrupt', params).catch(() => undefined);
    }
  }

  private adoptCompactionTurnId(compaction: ActiveCompactionState, turnId: string): void {
    compaction.turnId = turnId;
    const earlyCompacted = this.earlyCompactedTurns.delete(turnId);
    const earlyTurn = this.earlyCompletedTurns.get(turnId);
    this.earlyCompletedTurns.delete(turnId);
    if (earlyCompacted && this.activeCompaction === compaction) {
      this.handleCompactionCompletedNotification(turnId);
    }
    if (earlyTurn && this.activeCompaction === compaction) {
      this.handleTurnCompleted(earlyTurn);
    }
  }

  private reconcileAmbiguousTurnIds(): void {
    for (const id of [...this.ambiguousStartedTurnIds]) {
      if (
        this.retiredTurnIds.has(id)
        || id === this.activeRun?.turnId
        || id === this.activeCompaction?.turnId
      ) {
        this.ambiguousStartedTurnIds.delete(id);
      }
    }
    if (this.ambiguousStartedTurnIds.size === 0) return;

    if (this.abortedCompactions.length === 0) {
      if (this.activeRun && this.activeRun.turnStartPending && !this.activeRun.turnId) {
        return;
      }
      if (this.activeCompaction && !this.activeCompaction.turnId && !this.activeCompaction.rpcSettled) {
        return;
      }
      if (
        !(this.activeRun && !this.activeRun.turnId)
        && this.activeCompaction
        && !this.activeCompaction.turnId
        && this.activeCompaction.rpcSettled
      ) {
        const candidateIds = [...this.ambiguousStartedTurnIds].filter(
          id => !this.retiredTurnIds.has(id) && id !== this.activeRun?.turnId && id !== this.activeCompaction?.turnId,
        );
        const preferredId = this.selectPreferredCompactionCandidate(candidateIds);
        if (preferredId) {
          this.ambiguousStartedTurnIds.delete(preferredId);
          this.adoptCompactionTurnId(this.activeCompaction, preferredId);
        }
      }
      for (const turnId of [...this.ambiguousStartedTurnIds]) {
        this.ambiguousStartedTurnIds.delete(turnId);
        if (
          this.retiredTurnIds.has(turnId)
          || turnId === this.activeRun?.turnId
          || turnId === this.activeCompaction?.turnId
        ) {
          continue;
        }
        if (this.activeRun && !this.activeRun.turnId) {
          this.setActiveRunTurnId(this.activeRun, turnId);
        } else if (this.activeCompaction && !this.activeCompaction.turnId && this.activeCompaction.rpcSettled) {
          this.adoptCompactionTurnId(this.activeCompaction, turnId);
        } else {
          this.earlyCompletedTurns.delete(turnId);
          this.earlyCompactedTurns.delete(turnId);
          this.retireTurnId(turnId);
        }
      }
      return;
    }

    if (this.activeRun && this.activeRun.turnStartPending && !this.activeRun.turnId) {
      return;
    }
    if (
      this.activeCompaction
      && !this.activeCompaction.turnId
      && (
        !this.activeCompaction.rpcSettled
        || (this.hasActiveAbortedCompaction() && !this.hasSettledAbortedCompaction())
      )
    ) {
      return;
    }

    const isCompactionCandidateCompleted = (id: string): boolean => {
      if (this.earlyCompactedTurns.has(id)) return true;
      const earlyTurn = this.earlyCompletedTurns.get(id);
      return Boolean(earlyTurn && earlyTurn.status !== 'interrupted');
    };

    while (this.ambiguousStartedTurnIds.size > 0 && this.abortedCompactions.length > 0) {
      if (this.activeCompaction && !this.activeCompaction.turnId) {
        if (
          !this.activeCompaction.rpcSettled
          || (this.hasActiveAbortedCompaction() && !this.hasSettledAbortedCompaction())
        ) {
          break;
        }
        const ids = [...this.ambiguousStartedTurnIds];
        const interruptedVictimId = ids.find(
          id => this.earlyCompletedTurns.get(id)?.status === 'interrupted' && !this.earlyCompactedTurns.has(id),
        );
        if (interruptedVictimId) {
          this.ambiguousStartedTurnIds.delete(interruptedVictimId);
          this.earlyCompletedTurns.delete(interruptedVictimId);
          this.earlyCompactedTurns.delete(interruptedVictimId);
          this.consumeAbortedCompactionAndInterrupt(interruptedVictimId, false);
          continue;
        }

        const completedIds = ids.filter(isCompactionCandidateCompleted);
        if (completedIds.length === 0) {
          break;
        }
        const uncompletedIds = ids.filter(
          id => !this.earlyCompletedTurns.has(id) && !this.earlyCompactedTurns.has(id),
        );

        if (uncompletedIds.length > 0 || ids.length > 1) {
          const completedVictimId = completedIds[0]!;
          this.ambiguousStartedTurnIds.delete(completedVictimId);
          this.earlyCompletedTurns.delete(completedVictimId);
          this.earlyCompactedTurns.delete(completedVictimId);
          this.retireTurnId(completedVictimId);
          this.consumeAbortedCompaction();
          continue;
        }
        const adoptedId = completedIds[0]!;
        this.ambiguousStartedTurnIds.delete(adoptedId);
        for (const aborted of this.abortedCompactions) {
          if (aborted.rpcSettled && !aborted.rpcFailed) {
            aborted.staleForNextCompact = true;
          }
        }
        this.adoptCompactionTurnId(this.activeCompaction, adoptedId);
        break;
      }

      if (this.activeRun && !this.activeRun.turnId && !this.activeRun.turnStartPending) {
        const nextId = this.ambiguousStartedTurnIds.values().next().value;
        if (nextId && this.ambiguousStartedTurnIds.size > this.abortedCompactions.length) {
          this.ambiguousStartedTurnIds.delete(nextId);
          this.setActiveRunTurnId(this.activeRun, nextId);
          continue;
        }
        break;
      }

      if (!this.hasAnySettledAbortedCompaction()) {
        break;
      }
      const victimId = this.ambiguousStartedTurnIds.values().next().value;
      if (!victimId) break;
      this.ambiguousStartedTurnIds.delete(victimId);
      const alreadyCompleted = this.earlyCompletedTurns.has(victimId) || this.earlyCompactedTurns.has(victimId);
      this.earlyCompletedTurns.delete(victimId);
      this.earlyCompactedTurns.delete(victimId);
      this.consumeAbortedCompactionAndInterrupt(victimId, !alreadyCompleted);
    }

    if (this.abortedCompactions.length === 0 && this.ambiguousStartedTurnIds.size > 0) {
      if (
        !(this.activeRun && !this.activeRun.turnId)
        && this.activeCompaction
        && !this.activeCompaction.turnId
        && this.activeCompaction.rpcSettled
      ) {
        const candidateIds = [...this.ambiguousStartedTurnIds].filter(
          id => !this.retiredTurnIds.has(id) && id !== this.activeRun?.turnId && id !== this.activeCompaction?.turnId,
        );
        const preferredId = this.selectPreferredCompactionCandidate(candidateIds);
        if (preferredId) {
          this.ambiguousStartedTurnIds.delete(preferredId);
          this.adoptCompactionTurnId(this.activeCompaction, preferredId);
        }
      }
      for (const turnId of [...this.ambiguousStartedTurnIds]) {
        this.ambiguousStartedTurnIds.delete(turnId);
        if (
          this.retiredTurnIds.has(turnId)
          || turnId === this.activeRun?.turnId
          || turnId === this.activeCompaction?.turnId
        ) {
          continue;
        }
        if (this.activeRun && !this.activeRun.turnId) {
          this.setActiveRunTurnId(this.activeRun, turnId);
        } else if (this.activeCompaction && !this.activeCompaction.turnId && this.activeCompaction.rpcSettled) {
          this.adoptCompactionTurnId(this.activeCompaction, turnId);
        } else {
          this.earlyCompletedTurns.delete(turnId);
          this.earlyCompactedTurns.delete(turnId);
          this.retireTurnId(turnId);
        }
      }
    }
  }

  private setActiveRunTurnId(runState: ActiveRunState, turnId: string): void {
    runState.turnId = turnId;
    if (runState.abortRequested && !runState.interruptSent) {
      this.sendInterruptForTurn(turnId, runState);
    }
    this.reconcileAmbiguousTurnIds();
    for (const earlyId of this.earlyCompletedTurns.keys()) {
      if (earlyId !== turnId && !this.retiredTurnIds.has(earlyId) && this.hasAnySettledAbortedCompaction()) {
        this.retireTurnId(earlyId);
        this.consumeAbortedCompaction();
      }
    }
    const earlyTurn = this.earlyCompletedTurns.get(turnId);
    this.earlyCompletedTurns.clear();
    const earlyUsage = this.earlyUsageByTurn.get(turnId);
    this.earlyUsageByTurn.clear();
    if (earlyUsage && this.activeRun === runState) {
      for (const usageParams of earlyUsage) {
        this.handleTokenUsageUpdated(usageParams);
      }
    }
    if (earlyTurn && this.activeRun === runState) {
      this.handleTurnCompleted(earlyTurn);
    }
  }

  private async buildUserInputWithFiles(
    rawText: string,
    images: readonly TaskImage[],
  ): Promise<{ input: UserInput[]; createdFiles: string[] }> {
    const decoded = readStoredPrompt(rawText);
    const refContext = decoded.references.length > 0
      ? formatReferencesContext(decoded.references)
      : '';
    const promptText = refContext
      ? (decoded.text ? `${decoded.text}\n\n${refContext}` : refContext)
      : decoded.text;

    const input: UserInput[] = [];
    if (promptText.length > 0 || images.length === 0) {
      input.push({
        type: 'text',
        text: promptText,
        text_elements: [],
      });
    }

    const createdFiles: string[] = [];
    if (images.length > 0 && this.config) {
      const imageDir = join(this.config.sessionDir, 'codex-images');
      await mkdir(imageDir, { recursive: true });
      try {
        for (const img of images) {
          const ext = imageExtensionForMime(img.mimeType);
          const filename = `${randomUUID()}.${ext}`;
          const filePath = join(imageDir, filename);
          const base64Data = img.data.replace(/^data:[^;]+;base64,/, '');
          await writeFile(filePath, Buffer.from(base64Data, 'base64'));
          this.tempImageFiles.add(filePath);
          createdFiles.push(filePath);
          input.push({
            type: 'localImage',
            path: filePath,
          });
        }
      } catch (error) {
        for (const file of createdFiles) {
          this.tempImageFiles.delete(file);
        }
        await Promise.allSettled(createdFiles.map(file => unlink(file)));
        throw error;
      }
    }

    return { input, createdFiles };
  }

  private sendInterruptForTurn(turnId: string, runState: ActiveRunState): void {
    if (!this.threadId || runState.interruptSent) return;
    runState.interruptSent = true;
    const params: TurnInterruptParams = {
      threadId: this.threadId,
      turnId,
    };
    void this.request('turn/interrupt', params).catch(() => undefined);
  }

  private requireAvailable(): void {
    if (this.failure) throw this.failure;
    if (this.closing || this.exited) {
      throw new DriverExitError('Codex driver is closed');
    }
    if (!this.initialized) {
      throw new DriverExitError('Codex driver is not initialized');
    }
  }

  private markUnavailable(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.callbacks.onUnavailable?.();
  }

  private failAndStop(error: Error): void {
    this.markUnavailable(error);
    this.rejectPendingOnExit(this.failure!);
    void this.close().catch(() => {});
  }

  private rejectPendingOnExit(error: Error): void {
    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingRpcs.clear();

    if (this.activeRun) {
      const runState = this.activeRun;
      this.activeRun = null;
      this.flushOpenMessage();
      runState.reject(runState.dispatched
        ? new DriverTaskInterruptedError(error.message, { cause: error })
        : error);
    }

    if (this.activeCompaction) {
      const compaction = this.activeCompaction;
      this.activeCompaction = null;
      compaction.reject(new DriverTaskInterruptedError(error.message, { cause: error }));
    }

    this.pendingInteractions.clear();
    this.interactionIdByRpcId.clear();
    this.toolStates.clear();
    this.earlyCompletedTurns.clear();
    this.earlyCompactedTurns.clear();
    this.earlyUsageByTurn.clear();
    this.closedMessageItemIds.clear();
    this.abortedCompactions.length = 0;
    this.ambiguousStartedTurnIds.clear();
  }

  private async killProcessTree(): Promise<void> {
    const pid = this.child?.pid;
    if (this.exited || !pid) return;
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        execFile('taskkill', ['/pid', String(pid), '/t', '/f'], { timeout: 5_000 }, () => resolve());
      });
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        this.child?.kill('SIGKILL');
      } catch {
        // ignore ESRCH
      }
    }
  }

  private sendMessage(payload: Record<string, unknown>): void {
    if (!this.child || this.exited || !this.child.stdin.writable) {
      throw this.failure ?? new DriverExitError('Codex app-server stdin is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private notify(method: string, params?: unknown): void {
    const payload = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params };
    this.sendMessage(payload);
  }

  private request<T>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    hooks?: { onResult?: (value: T) => void; onError?: (error: Error) => void },
  ): Promise<T> {
    if (this.failure) {
      hooks?.onError?.(this.failure);
      return Promise.reject(this.failure);
    }
    if (this.exited || !this.child) {
      const err = new DriverExitError('Codex app-server is not running');
      hooks?.onError?.(err);
      return Promise.reject(err);
    }

    const id = this.nextRequestId++;
    const key = rpcIdKey(id);
    const effectiveTimeout = timeoutMs ?? this.options.rpcTimeoutMs ?? 30_000;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(key);
        const err = new Error(`Codex RPC "${method}" timed out after ${effectiveTimeout}ms`);
        hooks?.onError?.(err);
        reject(err);
      }, effectiveTimeout);

      this.pendingRpcs.set(key, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        onResult: hooks?.onResult ? (value) => hooks.onResult!(value as T) : undefined,
        onError: hooks?.onError,
        timer,
      });

      try {
        const payload = params === undefined
          ? { jsonrpc: '2.0', id, method }
          : { jsonrpc: '2.0', id, method, params };
        this.sendMessage(payload);
      } catch (error) {
        clearTimeout(timer);
        this.pendingRpcs.delete(key);
        const err = error instanceof Error ? error : new Error(String(error));
        hooks?.onError?.(err);
        reject(err);
      }
    });
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.handleStdoutLine(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Tolerate non-JSON noise lines on stdout without crashing the session.
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return;
    }

    const msg = parsed as {
      id?: RequestId;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string; data?: unknown };
    };

    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      if (typeof msg.id === 'string' || typeof msg.id === 'number') {
        this.handleServerRequest(msg as { id: RequestId; method: string; params?: unknown });
      }
      return;
    }

    if (typeof msg.method === 'string') {
      this.handleNotification(msg as ServerNotification);
      return;
    }

    if (msg.id !== undefined && msg.id !== null) {
      const key = rpcIdKey(msg.id);
      const pending = this.pendingRpcs.get(key);
      if (pending) {
        this.pendingRpcs.delete(key);
        clearTimeout(pending.timer);
        if (msg.error) {
          const err = new Error(msg.error.message ?? `Codex RPC "${pending.method}" failed`);
          pending.onError?.(err);
          pending.reject(err);
        } else {
          pending.onResult?.(msg.result);
          pending.resolve(msg.result);
        }
      }
    }
  }

  private handleNotification(notification: ServerNotification): void {
    if (!isPlainObject(notification.params)) {
      return;
    }

    switch (notification.method) {
      case 'turn/started': {
        const turn = (notification.params as { turn?: unknown }).turn;
        const turnId = isPlainObject(turn) && typeof turn.id === 'string' ? turn.id : '';
        if (
          !turnId
          || this.retiredTurnIds.has(turnId)
          || turnId === this.activeRun?.turnId
          || turnId === this.activeCompaction?.turnId
        ) {
          break;
        }
        if (this.activeCompaction && !this.activeCompaction.turnId) {
          if (!this.activeCompaction.rpcSettled && this.abortedCompactions.length > 0) {
            this.consumeAbortedCompactionAndInterrupt(turnId, true);
          } else if (this.abortedCompactions.length === 0 && this.activeCompaction.rpcSettled) {
            this.activeCompaction.turnId = turnId;
          } else {
            this.ambiguousStartedTurnIds.add(turnId);
            this.reconcileAmbiguousTurnIds();
          }
        } else if (this.activeRun && !this.activeRun.turnId) {
          if (this.abortedCompactions.length === 0) {
            this.setActiveRunTurnId(this.activeRun, turnId);
          } else {
            this.ambiguousStartedTurnIds.add(turnId);
            if (!this.activeRun.turnStartPending) {
              this.reconcileAmbiguousTurnIds();
            }
          }
        } else if (this.abortedCompactions.length > 0) {
          this.consumeAbortedCompactionAndInterrupt(turnId, true);
        } else if (this.activeCompaction?.turnId || this.activeRun?.turnId) {
          this.retireTurnId(turnId);
          if (this.threadId && !this.exited && !this.closing) {
            const params: TurnInterruptParams = {
              threadId: this.threadId,
              turnId,
            };
            void this.request('turn/interrupt', params).catch(() => undefined);
          }
        }
        break;
      }

      case 'turn/completed': {
        this.handleTurnCompleted((notification.params as { turn?: unknown }).turn as Turn);
        break;
      }

      case 'thread/compacted': {
        const rawTurnId = (notification.params as { turnId?: unknown }).turnId;
        const compactedTurnId = typeof rawTurnId === 'string' ? rawTurnId : undefined;
        this.handleCompactionCompletedNotification(compactedTurnId);
        break;
      }

      case 'error': {
        const { error, willRetry, turnId } = notification.params as {
          error?: unknown;
          willRetry?: unknown;
          turnId?: unknown;
        };
        if (typeof turnId === 'string' && turnId.length > 0) {
          if (
            !this.activeRun
            || this.activeRun.turnId !== turnId
            || this.retiredTurnIds.has(turnId)
            || this.ambiguousStartedTurnIds.has(turnId)
          ) {
            break;
          }
        }
        if (!willRetry && this.activeRun && isPlainObject(error) && typeof error.message === 'string') {
          this.activeRun.lastError = error.message;
        }
        break;
      }

      case 'item/started': {
        const { item, turnId } = notification.params as { item?: unknown; turnId?: unknown };
        this.handleItemStarted(item as ThreadItem, typeof turnId === 'string' ? turnId : undefined);
        break;
      }

      case 'item/completed': {
        const { item, turnId } = notification.params as { item?: unknown; turnId?: unknown };
        this.handleItemCompleted(item as ThreadItem, typeof turnId === 'string' ? turnId : undefined);
        break;
      }

      case 'item/agentMessage/delta': {
        const { itemId, delta } = notification.params as { itemId?: unknown; delta?: unknown };
        if (typeof itemId !== 'string' || typeof delta !== 'string') break;
        if (this.closedMessageItemIds.has(itemId)) break;
        this.ensureOpenMessage(itemId, 'agentMessage');
        this.openMessage!.text += delta;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.message_update',
          data: {
            harness: 'codex',
            messageId: itemId,
            role: 'assistant',
            textDelta: delta,
          },
        });
        break;
      }

      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const { itemId, delta } = notification.params as { itemId?: unknown; delta?: unknown };
        if (typeof itemId !== 'string' || typeof delta !== 'string') break;
        if (this.closedMessageItemIds.has(itemId)) break;
        this.ensureOpenMessage(itemId, 'reasoning');
        this.openMessage!.thinking += delta;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.message_update',
          data: {
            harness: 'codex',
            messageId: itemId,
            role: 'assistant',
            thinkingDelta: delta,
          },
        });
        break;
      }

      case 'item/reasoning/summaryPartAdded': {
        const { itemId } = notification.params as { itemId?: unknown };
        if (typeof itemId !== 'string') break;
        if (this.closedMessageItemIds.has(itemId)) break;
        if (this.openMessage && this.openMessage.itemId === itemId && this.openMessage.thinking.length > 0 && !this.openMessage.thinking.endsWith('\n')) {
          this.openMessage.thinking += '\n';
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.message_update',
            data: {
              harness: 'codex',
              messageId: itemId,
              role: 'assistant',
              thinkingDelta: '\n',
            },
          });
        }
        break;
      }

      case 'item/commandExecution/outputDelta': {
        const { itemId, delta } = notification.params as { itemId?: unknown; delta?: unknown };
        if (typeof itemId !== 'string' || typeof delta !== 'string') break;
        const tool = this.toolStates.get(itemId);
        if (tool) {
          tool.cumulativeOutput += delta;
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.tool_execution_update',
            data: {
              harness: 'codex',
              toolCallId: itemId,
              category: tool.category,
              partialResult: tool.cumulativeOutput,
              delta,
            },
          });
        }
        break;
      }

      case 'item/commandExecution/terminalInteraction': {
        const { itemId, stdin } = notification.params as { itemId?: unknown; stdin?: unknown };
        if (typeof itemId !== 'string' || typeof stdin !== 'string' || !stdin) break;
        const tool = this.toolStates.get(itemId);
        if (tool) {
          const delta = `[stdin] ${stdin}\n`;
          tool.cumulativeOutput += delta;
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.tool_execution_update',
            data: {
              harness: 'codex',
              toolCallId: itemId,
              category: tool.category,
              partialResult: tool.cumulativeOutput,
              delta,
            },
          });
        }
        break;
      }

      case 'item/fileChange/patchUpdated': {
        const { itemId, changes } = notification.params as { itemId?: unknown; changes?: unknown };
        if (typeof itemId !== 'string' || !Array.isArray(changes)) break;
        const patch = formatFileChangesPatch(changes as FileUpdateChange[]);
        const tool = this.toolStates.get(itemId);
        if (tool && patch) {
          tool.patch = patch;
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.tool_execution_update',
            data: {
              harness: 'codex',
              toolCallId: itemId,
              category: 'edit',
              patch,
              partialResult: patch,
            },
          });
        }
        break;
      }

      case 'turn/diff/updated': {
        const diff = (notification.params as { diff?: unknown }).diff;
        if (typeof diff === 'string' && diff.trim()) {
          const activeFileChange = [...this.toolStates.values()]
            .reverse()
            .find(t => t.itemType === 'fileChange' && t.open);
          if (activeFileChange) {
            activeFileChange.patch = diff;
            this.callbacks.onEvent({
              type: 'normalized',
              eventType: 'agent.tool_execution_update',
              data: {
                harness: 'codex',
                toolCallId: activeFileChange.toolCallId,
                category: 'edit',
                patch: diff,
                partialResult: diff,
              },
            });
          }
        }
        break;
      }

      case 'item/mcpToolCall/progress': {
        const { itemId, message } = notification.params as { itemId?: unknown; message?: unknown };
        if (typeof itemId !== 'string' || typeof message !== 'string') break;
        const tool = this.toolStates.get(itemId);
        if (tool) {
          const delta = tool.cumulativeOutput ? `\n${message}` : message;
          tool.cumulativeOutput += delta;
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.tool_execution_update',
            data: {
              harness: 'codex',
              toolCallId: itemId,
              category: tool.category,
              partialResult: tool.cumulativeOutput,
              delta,
            },
          });
        }
        break;
      }

      case 'turn/plan/updated': {
        const { turnId, explanation, plan } = notification.params as {
          turnId?: unknown;
          explanation?: unknown;
          plan?: unknown;
        };
        if (typeof turnId !== 'string' || !Array.isArray(plan)) break;
        const steps = plan
          .filter((item): item is { step: string; status?: unknown } =>
            isPlainObject(item) && typeof item.step === 'string',
          )
          .map((item, idx) => ({
            id: `step-${idx + 1}`,
            title: item.step,
            status: item.status === 'inProgress'
              ? 'in_progress'
              : (item.status === 'completed' || item.status === 'in_progress' || item.status === 'failed' || item.status === 'skipped' || item.status === 'cancelled'
                  ? item.status
                  : 'pending'),
          }));
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.plan_updated',
          data: {
            harness: 'codex',
            planId: turnId,
            ...(typeof explanation === 'string' && explanation ? { title: explanation } : {}),
            steps,
          },
        });
        break;
      }

      case 'thread/tokenUsage/updated': {
        this.handleTokenUsageUpdated(notification.params);
        break;
      }

      case 'serverRequest/resolved': {
        const { requestId } = notification.params as { requestId?: unknown };
        if (typeof requestId !== 'string' && typeof requestId !== 'number') break;
        const key = rpcIdKey(requestId);
        const interactionId = this.interactionIdByRpcId.get(key);
        if (interactionId) {
          this.interactionIdByRpcId.delete(key);
          this.pendingInteractions.delete(interactionId);
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.interaction_resolved',
            data: {
              harness: 'codex',
              interactionId,
              resolution: 'cancelled',
              status: 'expired',
            },
          });
        }
        break;
      }

      default:
        break;
    }
  }

  private handleCompactionCompletedNotification(turnId?: string): void {
    const safeTurnId = typeof turnId === 'string' && turnId ? turnId : undefined;
    if (safeTurnId && (this.retiredTurnIds.has(safeTurnId) || safeTurnId === this.activeRun?.turnId)) {
      return;
    }
    if (
      this.activeCompaction
      && !this.activeCompaction.turnId
      && !this.activeCompaction.rpcSettled
      && this.abortedCompactions.length > 0
    ) {
      if (safeTurnId) {
        this.retireTurnId(safeTurnId);
        this.ambiguousStartedTurnIds.delete(safeTurnId);
        this.earlyCompactedTurns.delete(safeTurnId);
        this.earlyCompletedTurns.delete(safeTurnId);
      }
      this.consumeAbortedCompaction();
      this.reconcileAmbiguousTurnIds();
      return;
    }
    if (this.activeCompaction && !this.activeCompaction.turnId && this.abortedCompactions.length > 0) {
      if (safeTurnId) {
        if (this.earlyCompactedTurns.size >= 50) {
          this.earlyCompactedTurns.clear();
        }
        this.earlyCompactedTurns.add(safeTurnId);
        this.ambiguousStartedTurnIds.add(safeTurnId);
        this.reconcileAmbiguousTurnIds();
        return;
      }
      if (this.hasSettledAbortedCompaction()) {
        this.consumeAbortedCompaction();
        this.reconcileAmbiguousTurnIds();
        return;
      }
    }
    if (safeTurnId) {
      this.ambiguousStartedTurnIds.delete(safeTurnId);
      this.earlyCompactedTurns.delete(safeTurnId);
      this.earlyCompletedTurns.delete(safeTurnId);
    }
    const matchesActiveCompaction = Boolean(
      this.activeCompaction
      && safeTurnId
      && this.activeCompaction.turnId === safeTurnId,
    );
    const mismatchedActiveCompaction = Boolean(
      this.activeCompaction
      && this.activeCompaction.turnId
      && safeTurnId
      && this.activeCompaction.turnId !== safeTurnId,
    );
    if (mismatchedActiveCompaction) {
      this.retireTurnId(safeTurnId!);
      if (this.abortedCompactions.length > 0) {
        this.consumeAbortedCompaction();
        this.reconcileAmbiguousTurnIds();
      }
      return;
    }
    if (
      !matchesActiveCompaction
      && this.abortedCompactions.length > 0
      && (
        !this.activeCompaction
        || this.hasSettledAbortedCompaction()
      )
    ) {
      if (safeTurnId) {
        this.retireTurnId(safeTurnId);
      }
      this.consumeAbortedCompaction();
      this.reconcileAmbiguousTurnIds();
      return;
    }
    if (this.activeCompaction) {
      const turnIdToRetire = safeTurnId ?? this.activeCompaction.turnId;
      if (turnIdToRetire) {
        this.retireTurnId(turnIdToRetire);
      }
      const compaction = this.activeCompaction;
      this.activeCompaction = null;
      if (!this.hasActiveAbortedCompaction()) {
        this.earlyCompletedTurns.clear();
        this.earlyCompactedTurns.clear();
      }
      compaction.resolve({ status: 'completed', error: null });
      this.reconcileAmbiguousTurnIds();
      return;
    }
    if (safeTurnId) {
      this.retireTurnId(safeTurnId);
    }
  }

  private handleTurnCompleted(turn: Turn): void {
    if (!isPlainObject(turn) || typeof turn.id !== 'string') {
      return;
    }
    if (this.retiredTurnIds.has(turn.id)) {
      return;
    }

    const turnErrorMessage = isPlainObject(turn.error) && typeof turn.error.message === 'string'
      ? turn.error.message
      : null;

    if (
      this.activeCompaction
      && (
        this.activeCompaction.turnId === turn.id
        || (!this.activeCompaction.turnId && this.activeCompaction.rpcSettled && this.abortedCompactions.length === 0)
      )
    ) {
      this.retireTurnId(turn.id);
      this.ambiguousStartedTurnIds.delete(turn.id);
      this.earlyCompletedTurns.delete(turn.id);
      this.earlyCompactedTurns.delete(turn.id);
      this.flushOpenMessage();
      const compaction = this.activeCompaction;
      this.activeCompaction = null;
      if (!this.hasActiveAbortedCompaction()) {
        this.earlyCompletedTurns.clear();
        this.earlyCompactedTurns.clear();
      }
      if (turn.status === 'interrupted' || compaction.abortRequested) {
        compaction.resolve({ status: 'aborted', error: null });
      } else if (turn.status === 'failed') {
        compaction.resolve({ status: 'failed', error: turnErrorMessage ?? 'Compaction failed' });
      } else {
        compaction.resolve({ status: 'completed', error: null });
      }
      this.reconcileAmbiguousTurnIds();
      return;
    }

    if (
      this.activeCompaction
      && !this.activeCompaction.turnId
      && !this.activeCompaction.rpcSettled
      && this.abortedCompactions.length > 0
    ) {
      this.retireTurnId(turn.id);
      this.ambiguousStartedTurnIds.delete(turn.id);
      this.earlyCompletedTurns.delete(turn.id);
      this.earlyCompactedTurns.delete(turn.id);
      this.consumeAbortedCompaction();
      this.reconcileAmbiguousTurnIds();
      return;
    }

    if (this.activeCompaction && !this.activeCompaction.turnId && this.abortedCompactions.length > 0) {
      if (this.earlyCompletedTurns.size >= 50) {
        this.earlyCompletedTurns.clear();
      }
      this.earlyCompletedTurns.set(turn.id, turn);
      if (!this.retiredTurnIds.has(turn.id)) {
        this.ambiguousStartedTurnIds.add(turn.id);
        this.reconcileAmbiguousTurnIds();
      }
      return;
    }

    if (!this.activeRun) {
      if (this.abortedCompactions.length > 0 && this.hasAnySettledAbortedCompaction()) {
        this.retireTurnId(turn.id);
        this.ambiguousStartedTurnIds.delete(turn.id);
        this.earlyCompletedTurns.delete(turn.id);
        this.earlyCompactedTurns.delete(turn.id);
        this.consumeAbortedCompaction();
        this.reconcileAmbiguousTurnIds();
      } else if (this.activeCompaction?.turnId && turn.id !== this.activeCompaction.turnId) {
        this.retireTurnId(turn.id);
      }
      return;
    }
    if (this.activeRun.turnStartPending && (!this.activeRun.turnId || this.activeRun.turnId !== turn.id)) {
      if (this.earlyCompletedTurns.size >= 50) {
        this.earlyCompletedTurns.clear();
      }
      this.earlyCompletedTurns.set(turn.id, turn);
      return;
    }
    if (this.activeRun.turnId !== turn.id) {
      if (this.abortedCompactions.length > 0 && this.hasAnySettledAbortedCompaction()) {
        this.retireTurnId(turn.id);
        this.ambiguousStartedTurnIds.delete(turn.id);
        this.earlyCompletedTurns.delete(turn.id);
        this.earlyCompactedTurns.delete(turn.id);
        this.consumeAbortedCompaction();
        this.reconcileAmbiguousTurnIds();
      } else {
        this.retireTurnId(turn.id);
      }
      return;
    }

    this.retireTurnId(turn.id);
    this.ambiguousStartedTurnIds.delete(turn.id);
    this.flushOpenMessage();
    this.earlyCompletedTurns.clear();
    this.earlyUsageByTurn.clear();
    if (!this.hasActiveAbortedCompaction()) {
      this.earlyCompactedTurns.clear();
    }

    const runState = this.activeRun;
    this.activeRun = null;
    for (const aborted of this.abortedCompactions) {
      if (aborted.rpcSettled && !aborted.rpcFailed) {
        aborted.staleForNextCompact = true;
      }
    }

    if (!this.historyEmitted && turn.status === 'completed') {
      this.historyEmitted = true;
      this.callbacks.onEvent({ type: 'history_persisted' });
    }

    // Settle any pending interactions that did not receive serverRequest/resolved before turn completion
    if (this.pendingInteractions.size > 0) {
      for (const [interactionId, pending] of [...this.pendingInteractions.entries()]) {
        this.pendingInteractions.delete(interactionId);
        this.interactionIdByRpcId.delete(rpcIdKey(pending.jsonRpcId));
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.interaction_resolved',
          data: {
            harness: 'codex',
            interactionId,
            resolution: 'cancelled',
            status: turn.status === 'interrupted' ? 'aborted' : 'expired',
          },
        });
      }
    }

    this.toolStates.clear();
    void this.cleanupTempImages();

    if (turn.status === 'interrupted' || runState.abortRequested) {
      runState.resolve({ status: 'aborted', error: null });
    } else if (turn.status === 'failed') {
      runState.resolve({
        status: 'failed',
        error: turnErrorMessage ?? runState.lastError ?? 'Codex turn failed',
      });
    } else {
      runState.resolve({ status: 'completed', error: null });
    }
    this.reconcileAmbiguousTurnIds();
  }

  private handleTokenUsageUpdated(params: Extract<ServerNotification, { method: 'thread/tokenUsage/updated' }>['params']): void {
    if (!this.activeRun) return;
    if (!isPlainObject(params)) return;
    const turnId = typeof params.turnId === 'string' ? params.turnId : '';
    const tokenUsage = (params as { tokenUsage?: unknown }).tokenUsage;
    if (!turnId || !isPlainObject(tokenUsage) || !isPlainObject(tokenUsage.last)) {
      return;
    }
    if (
      this.retiredTurnIds.has(turnId)
      || this.activeCompaction?.turnId === turnId
      || this.earlyCompactedTurns.has(turnId)
    ) {
      return;
    }
    if (!this.activeRun.turnId) {
      if (this.activeRun.turnStartPending) {
        if (this.earlyUsageByTurn.size >= 50) {
          this.earlyUsageByTurn.clear();
        }
        let buffered = this.earlyUsageByTurn.get(turnId);
        if (!buffered) {
          buffered = [];
          this.earlyUsageByTurn.set(turnId, buffered);
        }
        if (buffered.length < 50) {
          buffered.push(params);
        }
      }
      return;
    }
    if (this.ambiguousStartedTurnIds.has(turnId) || turnId !== this.activeRun.turnId) {
      return;
    }
    const sig = JSON.stringify([turnId, tokenUsage.total ?? null, tokenUsage.last]);
    let seenSigs = this.seenUsageSigsByTurn.get(turnId);
    if (!seenSigs) {
      seenSigs = new Set<string>();
      this.seenUsageSigsByTurn.set(turnId, seenSigs);
      if (this.seenUsageSigsByTurn.size > 500) {
        const oldestKey = this.seenUsageSigsByTurn.keys().next().value;
        if (oldestKey !== undefined) {
          this.seenUsageSigsByTurn.delete(oldestKey);
        }
      }
    }
    if (seenSigs.has(sig)) {
      return;
    }
    seenSigs.add(sig);
    const step = (this.usageStepByTurn.get(turnId) ?? 0) + 1;
    this.usageStepByTurn.set(turnId, step);

    const last = tokenUsage.last as Record<string, unknown>;
    const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    const inputTokens = num(last.inputTokens);
    const cachedInputTokens = num(last.cachedInputTokens);
    const cacheWriteInputTokens = num(last.cacheWriteInputTokens);
    const outputTokens = num(last.outputTokens);
    const reasoningOutputTokens = num(last.reasoningOutputTokens);
    const rawTotalTokens = num(last.totalTokens);

    const baseTotal = inputTokens + outputTokens + cacheWriteInputTokens;
    const includesCached =
      cachedInputTokens > 0
      && inputTokens >= cachedInputTokens
      && (
        rawTotalTokens === 0
        || rawTotalTokens === baseTotal
        || (reasoningOutputTokens > 0 && rawTotalTokens === baseTotal + reasoningOutputTokens)
      );
    const input = includesCached ? inputTokens - cachedInputTokens : inputTokens;
    const cacheRead = cachedInputTokens;
    const cacheWrite = cacheWriteInputTokens;
    const output = outputTokens;
    const totalTokens = rawTotalTokens > 0
      ? rawTotalTokens
      : input + cacheRead + cacheWrite + output;

    this.callbacks.onEvent({
      type: 'session_usage',
      requestId: `codex:${turnId}:${step}`,
      taskId: this.activeRun.taskId,
      provider: this.modelProvider || 'openai',
      model: this.currentModelSelection.model?.modelId || 'codex',
      timestamp: new Date().toISOString(),
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
  }

  private ensureOpenMessage(itemId: string, kind: 'reasoning' | 'agentMessage'): void {
    if (this.openMessage && this.openMessage.itemId === itemId) {
      return;
    }
    this.flushOpenMessage();
    this.openMessage = {
      itemId,
      kind,
      text: '',
      thinking: '',
    };
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.message_start',
      data: {
        harness: 'codex',
        messageId: itemId,
        role: 'assistant',
        text: '',
        ...(kind === 'reasoning' ? { thinking: '' } : {}),
      },
    });
  }

  private flushOpenMessage(): void {
    if (!this.openMessage) return;
    const msg = this.openMessage;
    this.openMessage = null;
    this.closedMessageItemIds.add(msg.itemId);
    if (this.closedMessageItemIds.size > 500) {
      const oldest = this.closedMessageItemIds.values().next().value;
      if (oldest !== undefined) {
        this.closedMessageItemIds.delete(oldest);
      }
    }
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.message_end',
      data: {
        harness: 'codex',
        messageId: msg.itemId,
        role: 'assistant',
        text: msg.text,
        ...(msg.thinking ? { thinking: msg.thinking } : {}),
      },
    });
  }

  private handleItemStarted(item: ThreadItem, turnId?: string): void {
    if (!isPlainObject(item) || typeof item.type !== 'string') {
      return;
    }
    const safeTurnId = typeof turnId === 'string' ? turnId : undefined;
    if (item.type === 'contextCompaction') {
      if (
        safeTurnId
        && (
          this.retiredTurnIds.has(safeTurnId)
          || safeTurnId === this.activeRun?.turnId
          || safeTurnId === this.activeCompaction?.turnId
        )
      ) {
        return;
      }
      if (this.activeCompaction && !this.activeCompaction.turnId) {
        if (!this.activeCompaction.rpcSettled && safeTurnId && this.abortedCompactions.length > 0) {
          this.ambiguousStartedTurnIds.delete(safeTurnId);
          this.earlyCompletedTurns.delete(safeTurnId);
          this.earlyCompactedTurns.delete(safeTurnId);
          this.consumeAbortedCompactionAndInterrupt(safeTurnId, true);
        } else if (this.abortedCompactions.length === 0 && this.activeCompaction.rpcSettled) {
          if (safeTurnId) {
            this.activeCompaction.turnId = safeTurnId;
          }
        } else if (safeTurnId) {
          this.ambiguousStartedTurnIds.add(safeTurnId);
          this.reconcileAmbiguousTurnIds();
        }
      } else if (safeTurnId && this.abortedCompactions.length > 0) {
        this.ambiguousStartedTurnIds.delete(safeTurnId);
        this.earlyCompletedTurns.delete(safeTurnId);
        this.earlyCompactedTurns.delete(safeTurnId);
        this.consumeAbortedCompactionAndInterrupt(safeTurnId, true);
      } else if (safeTurnId && (this.activeCompaction?.turnId || this.activeRun?.turnId)) {
        this.retireTurnId(safeTurnId);
        if (this.threadId && !this.exited && !this.closing) {
          const params: TurnInterruptParams = {
            threadId: this.threadId,
            turnId: safeTurnId,
          };
          void this.request('turn/interrupt', params).catch(() => undefined);
        }
      }
      return;
    }
    if (typeof item.id !== 'string' || !item.id) {
      return;
    }

    switch (item.type) {
      case 'reasoning': {
        if (this.closedMessageItemIds.has(item.id)) break;
        this.flushOpenMessage();
        const summaryArr = Array.isArray(item.summary) ? item.summary : [];
        const contentArr = Array.isArray(item.content) ? item.content : [];
        const initialThinking = [...summaryArr, ...contentArr]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join('\n');
        this.openMessage = {
          itemId: item.id,
          kind: 'reasoning',
          text: '',
          thinking: initialThinking,
        };
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.message_start',
          data: {
            harness: 'codex',
            messageId: item.id,
            role: 'assistant',
            text: '',
            thinking: initialThinking,
          },
        });
        break;
      }

      case 'agentMessage': {
        if (this.closedMessageItemIds.has(item.id)) break;
        this.flushOpenMessage();
        const initialText = typeof item.text === 'string' ? item.text : '';
        this.openMessage = {
          itemId: item.id,
          kind: 'agentMessage',
          text: initialText,
          thinking: '',
        };
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.message_start',
          data: {
            harness: 'codex',
            messageId: item.id,
            role: 'assistant',
            text: initialText,
          },
        });
        break;
      }

      case 'commandExecution': {
        this.flushOpenMessage();
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName: 'bash',
          category: 'command',
          cumulativeOutput: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '',
          itemType: 'commandExecution',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName: 'bash',
            category: 'command',
            args: {
              command: item.command,
              cwd: item.cwd,
              source: item.source,
            },
          },
        });
        break;
      }

      case 'fileChange': {
        this.flushOpenMessage();
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const patch = formatFileChangesPatch(changes);
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName: 'apply_patch',
          category: 'edit',
          cumulativeOutput: '',
          ...(patch ? { patch } : {}),
          itemType: 'fileChange',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName: 'apply_patch',
            category: 'edit',
            args: {
              changes: changes
                .filter((c): c is FileUpdateChange => isPlainObject(c) && typeof c.path === 'string')
                .map(c => ({ path: c.path, kind: c.kind })),
            },
            ...(patch ? { patch } : {}),
          },
        });
        break;
      }

      case 'mcpToolCall': {
        this.flushOpenMessage();
        const serverName = typeof item.server === 'string' ? item.server : 'mcp';
        const tool = typeof item.tool === 'string' ? item.tool : 'tool';
        const toolName = serverName === 'echora_host' ? tool : `${serverName}.${tool}`;
        const category: AgentToolCategory = tool === 'browser' ? 'browser' : 'mcp';
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName,
          category,
          cumulativeOutput: '',
          itemType: 'mcpToolCall',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName,
            category,
            args: item.arguments,
          },
        });
        break;
      }

      case 'dynamicToolCall': {
        this.flushOpenMessage();
        const tool = typeof item.tool === 'string' ? item.tool : 'tool';
        const toolName = typeof item.namespace === 'string' && item.namespace
          ? `${item.namespace}.${tool}`
          : tool;
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName,
          category: 'other',
          cumulativeOutput: '',
          itemType: 'dynamicToolCall',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName,
            category: 'other',
            args: item.arguments,
          },
        });
        break;
      }

      case 'collabAgentToolCall': {
        this.flushOpenMessage();
        const toolName = typeof item.tool === 'string' ? item.tool : 'subagent';
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName,
          category: 'subagent',
          cumulativeOutput: '',
          itemType: 'collabAgentToolCall',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName,
            category: 'subagent',
            args: {
              senderThreadId: item.senderThreadId,
              receiverThreadIds: item.receiverThreadIds,
              prompt: item.prompt,
              model: item.model,
            },
          },
        });
        break;
      }

      case 'subAgentActivity': {
        this.flushOpenMessage();
        const kind = typeof item.kind === 'string' ? item.kind : 'activity';
        const toolName = `subagent:${kind}`;
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName,
          category: 'subagent',
          cumulativeOutput: '',
          itemType: 'subAgentActivity',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName,
            category: 'subagent',
            args: {
              agentThreadId: item.agentThreadId,
              agentPath: item.agentPath,
              model: item.model,
            },
          },
        });
        break;
      }

      case 'webSearch': {
        this.flushOpenMessage();
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName: 'web_search',
          category: 'search',
          cumulativeOutput: '',
          itemType: 'webSearch',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName: 'web_search',
            category: 'search',
            args: { query: item.query, action: item.action },
          },
        });
        break;
      }

      case 'imageView': {
        this.flushOpenMessage();
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName: 'image_view',
          category: 'read',
          cumulativeOutput: '',
          itemType: 'imageView',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName: 'image_view',
            category: 'read',
            args: { path: item.path },
          },
        });
        break;
      }

      case 'imageGeneration': {
        this.flushOpenMessage();
        this.toolStates.set(item.id, {
          toolCallId: item.id,
          toolName: 'image_generation',
          category: 'other',
          cumulativeOutput: '',
          itemType: 'imageGeneration',
          open: true,
        });
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_start',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            toolName: 'image_generation',
            category: 'other',
            args: item,
          },
        });
        break;
      }

      default:
        break;
    }
  }

  private handleItemCompleted(item: ThreadItem, turnId?: string): void {
    if (!isPlainObject(item) || typeof item.type !== 'string') {
      return;
    }
    const safeTurnId = typeof turnId === 'string' ? turnId : undefined;
    if (item.type === 'contextCompaction') {
      this.handleCompactionCompletedNotification(safeTurnId);
      return;
    }
    if (typeof item.id !== 'string' || !item.id) {
      return;
    }

    switch (item.type) {
      case 'reasoning': {
        if (this.closedMessageItemIds.has(item.id)) {
          break;
        }
        const streamedThinking = this.openMessage?.itemId === item.id ? this.openMessage.thinking : '';
        const summaryArr = Array.isArray(item.summary) ? item.summary : [];
        const contentArr = Array.isArray(item.content) ? item.content : [];
        const itemThinking = [...summaryArr, ...contentArr]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join('\n');
        const finalThinking = streamedThinking || itemThinking;
        this.ensureOpenMessage(item.id, 'reasoning');
        this.openMessage!.thinking = finalThinking;
        this.flushOpenMessage();
        break;
      }

      case 'agentMessage': {
        if (this.closedMessageItemIds.has(item.id)) {
          break;
        }
        const streamedText = this.openMessage?.itemId === item.id ? this.openMessage.text : '';
        const itemText = typeof item.text === 'string' ? item.text : '';
        const finalText = itemText || streamedText;
        this.ensureOpenMessage(item.id, 'agentMessage');
        this.openMessage!.text = finalText;
        this.flushOpenMessage();
        break;
      }

      case 'commandExecution': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        const result = typeof item.aggregatedOutput === 'string'
          ? item.aggregatedOutput
          : (state?.cumulativeOutput ?? '');
        const isError = item.status === 'failed'
          || item.status === 'declined'
          || (typeof item.exitCode === 'number' && item.exitCode !== 0);
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category: 'command',
            result,
            isError,
          },
        });
        break;
      }

      case 'fileChange': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const patch = formatFileChangesPatch(changes) || state?.patch || '';
        const isError = item.status === 'failed' || item.status === 'declined';
        const result = item.status === 'declined'
          ? 'File change declined'
          : (patch || 'File changes applied');
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category: 'edit',
            result,
            isError,
            ...(patch ? { patch } : {}),
          },
        });
        break;
      }

      case 'mcpToolCall': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        const category: AgentToolCategory = state?.category ?? (item.tool === 'browser' ? 'browser' : 'mcp');
        const isError = item.status === 'failed' || (item.error !== null && item.error !== undefined);
        const result = isPlainObject(item.error) && typeof item.error.message === 'string'
          ? item.error.message
          : (item.result ?? state?.cumulativeOutput ?? '');
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category,
            result,
            isError,
          },
        });
        break;
      }

      case 'dynamicToolCall': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category: 'other',
            result: item.contentItems ?? '',
            isError: item.status === 'failed' || item.success === false,
          },
        });
        break;
      }

      case 'collabAgentToolCall': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category: 'subagent',
            result: item.agentsStates,
            isError: item.status === 'failed' || item.status === 'interrupted',
          },
        });
        break;
      }

      case 'subAgentActivity': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category: 'subagent',
            result: { kind: item.kind, agentThreadId: item.agentThreadId, agentPath: item.agentPath },
            isError: item.kind === 'interrupted',
          },
        });
        break;
      }

      case 'webSearch': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category: 'search',
            result: item.results ?? item.action ?? item.query,
            isError: false,
          },
        });
        break;
      }

      case 'imageView': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category: 'read',
            result: item.path,
            isError: false,
          },
        });
        break;
      }

      case 'imageGeneration': {
        const state = this.toolStates.get(item.id);
        if (state) state.open = false;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_end',
          data: {
            harness: 'codex',
            toolCallId: item.id,
            category: 'other',
            result: item,
            isError: false,
          },
        });
        break;
      }

      default:
        break;
    }
  }

  private sendRpcError(id: RequestId, code: number, message: string): void {
    try {
      this.sendMessage({
        jsonrpc: '2.0',
        id,
        error: {
          code,
          message,
        },
      });
    } catch {
      // ignore if closed
    }
  }

  private handleServerRequest(req: { id: RequestId; method: string; params?: unknown }): void {
    if (!isPlainObject(req.params)) {
      this.sendRpcError(req.id, -32602, `Invalid params for Codex server request: ${req.method}`);
      return;
    }
    const rawParams = req.params;
    const rawApprovalId = 'approvalId' in rawParams && typeof rawParams.approvalId === 'string'
      ? rawParams.approvalId.trim()
      : '';
    const interactionId = rawApprovalId
      ? `codex:${rawApprovalId}`
      : `codex:${this.driverInstanceId}:${String(req.id)}`;

    try {
      switch (req.method) {
        case 'item/commandExecution/requestApproval': {
          if (typeof rawParams.itemId !== 'string') {
            this.sendRpcError(req.id, -32602, 'Invalid params: itemId must be a string');
            return;
          }
          const params = rawParams as unknown as CommandExecutionRequestApprovalParams;
          this.registerPendingInteraction(interactionId, req.id, req.method, params);
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.interaction_requested',
            data: {
              harness: 'codex',
              interactionId,
              kind: 'approval',
              title: params.kind === 'writeStdin'
                ? 'Approve command input'
                : 'Approve command execution',
              ...(typeof params.reason === 'string' && params.reason ? { description: params.reason } : {}),
              toolName: 'bash',
              ...(typeof params.command === 'string' && params.command ? { command: params.command } : {}),
            },
          });
          break;
        }

        case 'item/fileChange/requestApproval': {
          if (typeof rawParams.itemId !== 'string') {
            this.sendRpcError(req.id, -32602, 'Invalid params: itemId must be a string');
            return;
          }
          const params = rawParams as unknown as FileChangeRequestApprovalParams;
          this.registerPendingInteraction(interactionId, req.id, req.method, params);
          const toolState = this.toolStates.get(params.itemId);
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.interaction_requested',
            data: {
              harness: 'codex',
              interactionId,
              kind: 'approval',
              title: 'Approve file changes',
              ...(typeof params.reason === 'string' && params.reason ? { description: params.reason } : {}),
              toolName: 'apply_patch',
              ...(typeof params.grantRoot === 'string' && params.grantRoot ? { filePath: params.grantRoot } : {}),
              ...(toolState?.patch ? { patch: toolState.patch } : {}),
            },
          });
          break;
        }

        case 'item/permissions/requestApproval': {
          if (
            typeof rawParams.itemId !== 'string'
            || !isPlainObject(rawParams.permissions)
          ) {
            this.sendRpcError(req.id, -32602, 'Invalid params: itemId and permissions object are required');
            return;
          }
          const params = rawParams as unknown as PermissionsRequestApprovalParams;
          this.registerPendingInteraction(interactionId, req.id, req.method, params);
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.interaction_requested',
            data: {
              harness: 'codex',
              interactionId,
              kind: 'approval',
              title: 'Approve requested permissions',
              description: typeof params.reason === 'string' && params.reason
                ? params.reason
                : formatPermissionsSummary(params.permissions),
              toolName: 'permissions',
            },
          });
          break;
        }

        case 'item/tool/requestUserInput': {
          if (
            !Array.isArray(rawParams.questions)
            || rawParams.questions.some((q) => {
              if (
                !isPlainObject(q)
                || typeof q.id !== 'string'
                || typeof q.question !== 'string'
              ) {
                return true;
              }
              if (q.options !== undefined && q.options !== null) {
                if (!Array.isArray(q.options)) return true;
                for (const opt of q.options) {
                  if (!isPlainObject(opt) || typeof opt.label !== 'string') {
                    return true;
                  }
                  if (opt.description !== undefined && opt.description !== null && typeof opt.description !== 'string') {
                    return true;
                  }
                }
              }
              return false;
            })
          ) {
            this.sendRpcError(
              req.id,
              -32602,
              'Invalid params: questions must be an array of { id, question, options? }',
            );
            return;
          }
          const params = rawParams as unknown as ToolRequestUserInputParams;
          this.registerPendingInteraction(interactionId, req.id, req.method, params);
          const questions: AgentInteractionQuestion[] = params.questions.map((q) => ({
            id: q.id,
            prompt: q.question,
            ...(typeof q.header === 'string' && q.header ? { header: q.header } : {}),
            ...(Array.isArray(q.options) && q.options.length > 0
              ? {
                  options: q.options.map((opt) => ({
                    id: opt.label,
                    label: opt.label,
                    ...(typeof opt.description === 'string' && opt.description
                      ? { description: opt.description }
                      : {}),
                  })),
                }
              : {}),
            ...(q.isSecret ? { secret: true } : {}),
            ...(q.isOther || !Array.isArray(q.options) || q.options.length === 0 ? { allowFreeText: true } : {}),
          }));
          const firstHeader = params.questions[0]?.header;
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.interaction_requested',
            data: {
              harness: 'codex',
              interactionId,
              kind: 'user_input',
              title: typeof firstHeader === 'string' && firstHeader ? firstHeader : 'User input requested',
              questions,
            },
          });
          break;
        }

        case 'mcpServer/elicitation/request': {
          if (
            typeof rawParams.serverName !== 'string'
            || typeof rawParams.message !== 'string'
            || (rawParams.mode === 'url' && typeof rawParams.url !== 'string')
          ) {
            this.sendRpcError(req.id, -32602, 'Invalid params: serverName and message strings are required');
            return;
          }
          const params = rawParams as unknown as McpServerElicitationRequestParams;
          this.registerPendingInteraction(interactionId, req.id, req.method, params);
          const description = params.mode === 'url'
            ? `${params.message}\n${params.url}`
            : params.message;
          const questions = this.extractElicitationQuestions(params);
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.interaction_requested',
            data: {
              harness: 'codex',
              interactionId,
              kind: 'elicitation',
              title: `MCP elicitation (${params.serverName})`,
              description,
              toolName: params.serverName,
              ...(questions.length > 0 ? { questions } : {}),
            },
          });
          break;
        }

        default: {
          // Respond cleanly to unsupported server requests so the server never stalls.
          this.sendRpcError(req.id, -32601, `Unsupported Codex server request: ${req.method}`);
          break;
        }
      }
    } catch (error) {
      if (this.pendingInteractions.has(interactionId)) {
        this.pendingInteractions.delete(interactionId);
        this.interactionIdByRpcId.delete(rpcIdKey(req.id));
      }
      this.sendRpcError(req.id, -32602, `Invalid params for Codex server request (${req.method}): ${errorMessage(error)}`);
    }
  }

  private registerPendingInteraction(
    interactionId: string,
    jsonRpcId: RequestId,
    method: ServerRequest['method'],
    params: ServerRequest['params'],
  ): void {
    this.pendingInteractions.set(interactionId, {
      interactionId,
      jsonRpcId,
      method,
      params,
    });
    this.interactionIdByRpcId.set(rpcIdKey(jsonRpcId), interactionId);
  }

  private extractElicitationQuestions(params: McpServerElicitationRequestParams): AgentInteractionQuestion[] {
    if (params.mode === 'url') return [];
    const schema = params.requestedSchema as {
      properties?: Record<string, { type?: string; description?: string; title?: string; enum?: unknown[] }>;
    } | null;
    if (!isPlainObject(schema) || !isPlainObject(schema.properties)) {
      return [];
    }
    const questions: AgentInteractionQuestion[] = [];
    for (const [key, prop] of Object.entries(schema.properties)) {
      if (!isPlainObject(prop)) continue;
      const desc = typeof prop.description === 'string' && prop.description ? prop.description : '';
      const title = typeof prop.title === 'string' && prop.title ? prop.title : '';
      const enumValues = Array.isArray(prop.enum)
        ? prop.enum.filter((val): val is string | number | boolean => (
            typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
          ))
        : [];
      questions.push({
        id: key,
        prompt: desc || title || key,
        ...(title ? { header: title } : {}),
        ...(enumValues.length > 0
          ? { options: enumValues.map(val => ({ id: String(val), label: String(val) })) }
          : { allowFreeText: true }),
      });
    }
    return questions;
  }

  private resolutionFromDecision(
    decision?: InteractionResponse['decision'],
  ): 'allowed' | 'allowed_session' | 'denied' | 'cancelled' {
    switch (decision) {
      case 'allow':
        return 'allowed';
      case 'allow_session':
        return 'allowed_session';
      case 'deny':
        return 'denied';
      case 'cancel':
        return 'cancelled';
      default:
        return 'denied';
    }
  }

  private mapCommandApprovalDecision(response: InteractionResponse): CommandExecutionApprovalDecision {
    const override = response.updatedInput?.decision;
    if (override !== undefined) {
      return override as CommandExecutionApprovalDecision;
    }
    switch (response.decision) {
      case 'allow':
        return 'accept';
      case 'allow_session':
        return 'acceptForSession';
      case 'cancel':
        return 'cancel';
      case 'deny':
      default:
        return 'decline';
    }
  }

  private mapFileApprovalDecision(response: InteractionResponse): FileChangeApprovalDecision {
    switch (response.decision) {
      case 'allow':
        return 'accept';
      case 'allow_session':
        return 'acceptForSession';
      case 'cancel':
        return 'cancel';
      case 'deny':
      default:
        return 'decline';
    }
  }

  private buildPermissionsResponse(
    params: PermissionsRequestApprovalParams,
    response: InteractionResponse,
    decision: NonNullable<InteractionResponse['decision']>,
  ): PermissionsRequestApprovalResponse {
    if (decision === 'deny' || decision === 'cancel') {
      return {
        permissions: {},
        scope: 'turn',
      };
    }

    const override = response.updatedInput?.permissions;
    let granted: GrantedPermissionProfile;
    if (override && typeof override === 'object' && !Array.isArray(override)) {
      granted = override as GrantedPermissionProfile;
    } else {
      granted = {};
      if (params.permissions?.network != null) {
        granted.network = params.permissions.network;
      }
      if (params.permissions?.fileSystem != null) {
        granted.fileSystem = params.permissions.fileSystem;
      }
    }

    return {
      permissions: granted,
      scope: decision === 'allow_session' ? 'session' : 'turn',
    };
  }

  private buildUserInputResponse(response: InteractionResponse): ToolRequestUserInputResponse {
    const answers: { [key in string]?: ToolRequestUserInputAnswer } = {};
    if (response.answers) {
      for (const [questionId, value] of Object.entries(response.answers)) {
        answers[questionId] = {
          answers: Array.isArray(value) ? value.map(String) : [String(value)],
        };
      }
    }
    return { answers };
  }

  private buildElicitationResponse(response: InteractionResponse): McpServerElicitationRequestResponse {
    if (response.decision === 'deny') {
      return { action: 'decline', content: null, _meta: null };
    }
    if (response.decision === 'cancel') {
      return { action: 'cancel', content: null, _meta: null };
    }
    const content = (response.updatedInput ?? response.answers ?? {}) as JsonValue;
    return {
      action: 'accept',
      content,
      _meta: null,
    };
  }
}

export function createCodexDriverFactory(options: CodexSessionDriverOptions = {}): DriverFactory {
  return (callbacks: DriverCallbacks) => new CodexSessionDriver(callbacks, options);
}
