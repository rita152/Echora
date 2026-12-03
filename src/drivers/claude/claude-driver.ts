import { randomUUID } from 'node:crypto';
import { delimiter, dirname } from 'node:path';
import {
  query,
  type CanUseTool,
  type EffortLevel,
  type McpServerConfig,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKAssistantMessage,
  type SDKCommandsChangedMessage,
  type SDKCompactBoundaryMessage,
  type SDKControlInitializeResponse,
  type SDKMessage,
  type SDKPartialAssistantMessage,
  type SDKResultMessage,
  type SDKStatusMessage,
  type SDKSystemMessage,
  type SDKTaskNotificationMessage,
  type SDKTaskProgressMessage,
  type SDKTaskStartedMessage,
  type SDKToolProgressMessage,
  type SDKUserMessage,
  type SlashCommand,
  type ThinkingConfig,
} from '@anthropic-ai/claude-agent-sdk';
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
import { formatReferencesContext, readStoredPrompt } from '../../conversation.js';
import {
  defaultContinuePrompt,
  type AgentInteractionQuestion,
  type AgentPlanStep,
  type AgentToolCategory,
  type ModelSelection,
  type SlashCommandCatalog,
  type SlashCommandEntry,
  type TaskImage,
  type TaskRecord,
  type ThinkingLevel,
} from '../../domain.js';
import { errorMessage, HttpError } from '../../errors.js';
import { CLAUDE_CAPABILITIES, resolveClaudeExecutablePath } from './claude-probe.js';

export interface ClaudeDriverOptions {
  executablePath?: string;
  spawnClaudeCodeProcess?: Options['spawnClaudeCodeProcess'];
  env?: Record<string, string | undefined>;
  queryFn?: typeof query;
  homedir?: string;
  execPath?: string;
  systemBinDirs?: string[];
}

type SupportedBase64MediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

const SUPPORTED_IMAGE_MEDIA_TYPES = new Set<SupportedBase64MediaType>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  'default',
  'acceptEdits',
  'bypassPermissions',
  'plan',
  'dontAsk',
  'auto',
]);

const VALID_EFFORT_LEVELS = new Set<EffortLevel>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

interface PendingInteractionEntry {
  interactionId: string;
  toolName: string;
  toolUseID: string;
  input: Record<string, unknown>;
  suggestions?: PermissionUpdate[];
  abortSignal: AbortSignal;
  onAbort: () => void;
  resolve: (result: PermissionResult) => void;
  settled: boolean;
}

interface ActiveMainMessageState {
  messageId: string;
  syntheticMessageId: boolean;
  text: string;
  thinking: string;
  started: boolean;
  ended: boolean;
  streamedAnyDelta: boolean;
  summaryDeduplicated: boolean;
}

interface StreamToolBlockState {
  id: string;
  name: string;
  inputJson: string;
  initialInput: Record<string, unknown>;
}

interface ActiveTurnState {
  task: TaskRecord;
  resolve: (result: DriverRunResult) => void;
  reject: (error: Error) => void;
  aborted: boolean;
  currentStreamMessageId: string | null;
  currentStreamMessageSynthetic: boolean;
  activeMainMessage: ActiveMainMessageState | null;
  lastEndedStreamedText: string | null;
  lastEndedStreamedThinking: string | null;
  lastEndedStreamedMessageId: string | null;
  lastEndedStreamedSyntheticId: boolean;
  streamedMessageIds: Set<string>;
  subagentStreamMessageIds: Map<string, string>;
  subagentStreamBuffers: Map<string, { text: string; thinking: string }>;
  startedToolCalls: Set<string>;
  toolNamesById: Map<string, string>;
  streamToolBlocks: Map<string, StreamToolBlockState>;
  lastAssistantError: string | null;
  compactBoundarySeen: boolean;
}

interface CumulativeModelUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUSD: number;
}

class AsyncPushQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: Error) => void;
  }> = [];
  private closed = false;
  private failure: Error | null = null;

  push(item: T): void {
    if (this.closed || this.failure) {
      throw new DriverExitError('Claude input queue is closed');
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.buffer.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(error: Error): void {
    if (this.closed || this.failure) return;
    this.failure = error;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.reject(error);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffer.length > 0) {
          const item = this.buffer.shift()!;
          return Promise.resolve({ value: item, done: false });
        }
        if (this.failure) {
          return Promise.reject(this.failure);
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
      return: (): Promise<IteratorResult<T>> => {
        this.close();
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      },
    };
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeThinkingConfig(
  level: ThinkingLevel | undefined,
): { effort?: EffortLevel; thinking?: ThinkingConfig; effectiveLevel: ThinkingLevel | null } {
  if (!level) {
    return { effectiveLevel: null };
  }
  const normalized = level.trim().toLowerCase();
  if (normalized === 'off') {
    return { thinking: { type: 'disabled' }, effectiveLevel: 'off' };
  }
  if (normalized === 'minimal') {
    return { effort: 'low', effectiveLevel: 'minimal' };
  }
  if (VALID_EFFORT_LEVELS.has(normalized as EffortLevel)) {
    return { effort: normalized as EffortLevel, effectiveLevel: normalized as ThinkingLevel };
  }
  return { effectiveLevel: level };
}

function toEffortLevelForFlagSettings(level: ThinkingLevel): EffortLevel | null | undefined {
  const normalized = level.trim().toLowerCase();
  if (normalized === 'off') return null;
  if (normalized === 'minimal') return 'low';
  if (VALID_EFFORT_LEVELS.has(normalized as EffortLevel)) {
    return normalized as EffortLevel;
  }
  return undefined;
}

function classifyClaudeTool(toolName: string): AgentToolCategory {
  if (toolName === 'mcp__echora_host__browser') return 'browser';
  if (toolName.startsWith('mcp__')) return 'mcp';
  switch (toolName) {
    case 'Read':
      return 'read';
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return 'edit';
    case 'Bash':
    case 'KillShell':
    case 'BashOutput':
      return 'command';
    case 'Glob':
    case 'Grep':
    case 'WebSearch':
    case 'WebFetch':
      return 'search';
    case 'Agent':
    case 'Task':
      return 'subagent';
    default:
      return 'other';
  }
}

function formatStructuredPatch(structuredPatch: unknown): string | undefined {
  if (!Array.isArray(structuredPatch) || structuredPatch.length === 0) return undefined;
  const hunks: string[] = [];
  for (const rawHunk of structuredPatch) {
    const hunk = asRecord(rawHunk);
    if (!hunk || !Array.isArray(hunk.lines)) continue;
    const oldStart = typeof hunk.oldStart === 'number' ? hunk.oldStart : 1;
    const oldLines = typeof hunk.oldLines === 'number' ? hunk.oldLines : 0;
    const newStart = typeof hunk.newStart === 'number' ? hunk.newStart : 1;
    const newLines = typeof hunk.newLines === 'number' ? hunk.newLines : 0;
    const lines = hunk.lines.filter((line): line is string => typeof line === 'string');
    if (lines.length === 0) continue;
    hunks.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@\n${lines.join('\n')}`);
  }
  return hunks.length > 0 ? hunks.join('\n') : undefined;
}

function extractPatchFromToolResult(toolUseResult: unknown): string | undefined {
  const record = asRecord(toolUseResult);
  if (!record) return undefined;
  const gitDiff = asRecord(record.gitDiff);
  if (gitDiff && typeof gitDiff.patch === 'string' && gitDiff.patch.length > 0) {
    return gitDiff.patch;
  }
  return formatStructuredPatch(record.structuredPatch);
}

function extractToolResultValue(blockContent: unknown, toolUseResult: unknown): unknown {
  if (typeof blockContent === 'string') return blockContent;
  if (Array.isArray(blockContent)) {
    const texts = blockContent
      .map((item) => {
        const rec = asRecord(item);
        return rec && rec.type === 'text' && typeof rec.text === 'string' ? rec.text : null;
      })
      .filter((t): t is string => t !== null);
    if (texts.length > 0) return texts.join('\n');
    return blockContent;
  }
  if (toolUseResult !== undefined) return toolUseResult;
  return '';
}

function parseTodoSteps(input: Record<string, unknown>): AgentPlanStep[] | null {
  if (!Array.isArray(input.todos)) return null;
  const steps: AgentPlanStep[] = [];
  for (let index = 0; index < input.todos.length; index++) {
    const item = asRecord(input.todos[index]);
    if (!item) continue;
    const content = asNonEmptyString(item.content);
    if (!content) continue;
    const rawStatus = typeof item.status === 'string' ? item.status : 'pending';
    const status: AgentPlanStep['status'] =
      rawStatus === 'in_progress' || rawStatus === 'inProgress'
        ? 'in_progress'
        : rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'skipped' || rawStatus === 'cancelled'
          ? rawStatus
          : 'pending';
    const activeForm = asNonEmptyString(item.activeForm);
    steps.push({
      id: String(index),
      title: content,
      status,
      ...(activeForm && activeForm !== content ? { detail: activeForm } : {}),
    });
  }
  return steps;
}

function toInteractionQuestions(input: Record<string, unknown>): AgentInteractionQuestion[] {
  if (!Array.isArray(input.questions)) return [];
  const questions: AgentInteractionQuestion[] = [];
  for (let index = 0; index < input.questions.length; index++) {
    const raw = asRecord(input.questions[index]);
    if (!raw) continue;
    const prompt = asNonEmptyString(raw.question) ?? asNonEmptyString(raw.prompt);
    if (!prompt) continue;
    const header = asNonEmptyString(raw.header);
    const options = Array.isArray(raw.options)
      ? raw.options.flatMap((opt, optIndex) => {
          const optRec = asRecord(opt);
          const label = optRec ? asNonEmptyString(optRec.label) : undefined;
          if (!label) return [];
          const description = optRec ? asNonEmptyString(optRec.description) : undefined;
          return [{
            id: String(optIndex),
            label,
            ...(description ? { description } : {}),
          }];
        })
      : undefined;
    questions.push({
      id: String(index),
      prompt,
      ...(header ? { header } : {}),
      ...(options && options.length > 0 ? { options } : {}),
      ...(typeof raw.multiSelect === 'boolean' ? { multiSelect: raw.multiSelect } : {}),
      allowFreeText: true,
    });
  }
  return questions;
}

function inferProviderFromModel(modelKey: string, modelUsageProvider?: string): string {
  if (modelUsageProvider && modelUsageProvider !== 'firstParty') {
    return modelUsageProvider;
  }
  if (modelKey.startsWith('claude') || modelUsageProvider === 'firstParty') {
    return 'anthropic';
  }
  return modelUsageProvider ?? 'anthropic';
}

function normalizeImageMediaType(mimeType: string): SupportedBase64MediaType {
  const lower = mimeType.trim().toLowerCase();
  if (SUPPORTED_IMAGE_MEDIA_TYPES.has(lower as SupportedBase64MediaType)) {
    return lower as SupportedBase64MediaType;
  }
  if (lower === 'image/jpg') return 'image/jpeg';
  return 'image/png';
}

function buildUserPromptText(task: TaskRecord): string {
  if (task.kind === 'compact') {
    const trimmed = task.text.trim();
    return trimmed ? `/compact ${trimmed}` : '/compact';
  }
  if (task.kind === 'continue') {
    const trimmed = task.text.trim();
    return trimmed || defaultContinuePrompt;
  }
  const decoded = readStoredPrompt(task.text);
  const refsContext = formatReferencesContext(decoded.references);
  if (!refsContext) return decoded.text;
  if (decoded.text.trimStart().startsWith('/')) {
    return decoded.text.trim() ? `${decoded.text.trim()}\n\n${refsContext}` : refsContext;
  }
  return decoded.text.trim() ? `${refsContext}\n\n${decoded.text.trim()}` : refsContext;
}

function buildUserMessageContent(
  text: string,
  images: readonly TaskImage[],
): SDKUserMessage['message']['content'] {
  if (images.length === 0) {
    return text;
  }
  const imageBlocks = images.map((image) => ({
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: normalizeImageMediaType(image.mimeType),
      data: image.data,
    },
  }));
  return text.length > 0
    ? [{ type: 'text' as const, text }, ...imageBlocks]
    : imageBlocks;
}

function toSlashCommandEntry(cmd: SlashCommand): SlashCommandEntry {
  const cleanName = cmd.name.replace(/^\/+/, '');
  return {
    name: cleanName,
    invocation: `/${cleanName}`,
    title: `/${cleanName}`,
    description: cmd.description || '',
    kind: 'extension',
    source: 'user',
    sourceLabel: 'Claude Code',
    ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
  };
}

export class ClaudeCodeSessionDriver implements AgentSessionDriver {
  readonly harness = 'claude-code' as const;

  private config: DriverSessionConfig | null = null;
  private sdkQuery: Query | null = null;
  private inputQueue: AsyncPushQueue<SDKUserMessage> | null = null;
  private abortController: AbortController | null = null;
  private streamLoopPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;

  private initialized = false;
  private closed = false;
  private exited = false;
  private exitNotified = false;
  private externalSessionId: string | null = null;
  private pendingExternalSessionId: string | null = null;
  private hasStartedTurn = false;
  private currentModelSelection: DriverModelInfo = { model: null, thinkingLevel: null };
  private maxThinkingTokensCapped = false;
  private cachedCommands: SlashCommand[] = [];
  private activeTurn: ActiveTurnState | null = null;
  private readonly pendingInteractions = new Map<string, PendingInteractionEntry>();
  private readonly lastModelUsageByModel = new Map<string, CumulativeModelUsageSnapshot>();

  constructor(
    private readonly callbacks: DriverCallbacks,
    private readonly options: ClaudeDriverOptions = {},
  ) {}

  get available(): boolean {
    return !this.closed && !this.exited && this.initialized && this.sdkQuery !== null;
  }

  get modelSelection(): DriverModelInfo {
    return this.currentModelSelection;
  }

  async initialize(config: DriverSessionConfig): Promise<DriverReadyInfo> {
    if (this.closed) {
      throw new DriverExitError('Claude Code driver closed before initialization');
    }
    this.config = config;
    this.externalSessionId = config.externalSessionId ?? null;

    const harnessConfig = config.harnessConfig ?? {};
    const customHarnessEnv = asRecord(harnessConfig.env);
    const mergedEnv: Record<string, string | undefined> = {
      ...(this.options.env ?? process.env),
      ...(customHarnessEnv
        ? Object.fromEntries(
            Object.entries(customHarnessEnv).map(([k, v]) => [k, v === undefined ? undefined : String(v)]),
          )
        : {}),
      ...(this.options.homedir?.trim() ? { HOME: this.options.homedir } : {}),
    };
    delete mergedEnv.CLAUDECODE;

    const explicitHome = asNonEmptyString(this.options.homedir) ?? asNonEmptyString(mergedEnv.HOME);
    const configuredExe =
      asNonEmptyString(this.options.executablePath)
      ?? asNonEmptyString(harnessConfig.executablePath);
    const resolved = await resolveClaudeExecutablePath({
      customExecutablePath: configuredExe,
      homedir: explicitHome,
      env: mergedEnv as NodeJS.ProcessEnv,
      execPath: this.options.execPath,
      systemBinDirs: this.options.systemBinDirs,
    });
    if (configuredExe && !resolved.executablePath) {
      throw new DriverExitError(`Configured Claude executable not found or not executable: ${configuredExe}`);
    }
    const executablePath = resolved.executablePath ?? undefined;

    const execDir = dirname(this.options.execPath ?? process.execPath);
    const pathParts = [
      ...(executablePath ? [dirname(executablePath)] : []),
      execDir,
      ...(mergedEnv.PATH ? [mergedEnv.PATH] : []),
    ];
    mergedEnv.PATH = [...new Set(pathParts.filter(Boolean))].join(delimiter);

    const { effort, thinking, effectiveLevel } = normalizeThinkingConfig(config.thinkingLevel);
    this.maxThinkingTokensCapped = thinking?.type === 'disabled';
    const rawPermissionMode = asNonEmptyString(harnessConfig.permissionMode);
    const permissionMode: PermissionMode = rawPermissionMode && VALID_PERMISSION_MODES.has(rawPermissionMode as PermissionMode)
      ? (rawPermissionMode as PermissionMode)
      : 'default';

    const mcpServersMap: Record<string, McpServerConfig> = {};
    if (config.customMcpServers) {
      for (const [name, entry] of Object.entries(config.customMcpServers)) {
        if (name === 'echora_host') continue;
        if (entry.transport === 'http') {
          mcpServersMap[name] = {
            type: 'http',
            url: entry.url,
            ...(entry.headers && Object.keys(entry.headers).length > 0
              ? { headers: { ...entry.headers } }
              : {}),
          };
        } else {
          mcpServersMap[name] = {
            type: 'stdio',
            command: entry.command,
            args: [...entry.args],
            ...(entry.env && Object.keys(entry.env).length > 0 ? { env: { ...entry.env } } : {}),
          };
        }
      }
    }
    if (config.mcpBridge) {
      mcpServersMap.echora_host =
        harnessConfig.mcpTransport === 'stdio'
          ? {
              type: 'stdio',
              command: config.mcpBridge.stdioCommand,
              args: [...config.mcpBridge.stdioArgs],
              env: { ...config.mcpBridge.stdioEnv },
            }
          : {
              type: 'http',
              url: config.mcpBridge.url,
              headers: {
                Authorization: `Bearer ${config.mcpBridge.token}`,
              },
            };
    }
    const mcpServers: Record<string, McpServerConfig> | undefined =
      Object.keys(mcpServersMap).length > 0 ? mcpServersMap : undefined;

    const mcpServersDelivery = harnessConfig.mcpServersDelivery === 'argv' ? 'argv' : 'initialize';
    const forkFromSessionId = asNonEmptyString(harnessConfig.forkFromSessionId);
    const forkSession = harnessConfig.forkSession === true;
    const shouldFork = config.externalSessionId
      ? forkSession
      : Boolean(forkFromSessionId) && harnessConfig.forkSession !== false;
    const resumeSessionId = config.externalSessionId ?? (shouldFork ? forkFromSessionId : undefined);

    const stderrChunks: string[] = [];
    const abortController = new AbortController();
    const inputQueue = new AsyncPushQueue<SDKUserMessage>();
    this.abortController = abortController;
    this.inputQueue = inputQueue;

    const canUseTool: CanUseTool | undefined =
      permissionMode === 'bypassPermissions'
        ? undefined
        : (toolName, input, toolOptions) => this.handleCanUseTool(toolName, input, toolOptions);

    const sdkOptions: Options = {
      cwd: config.cwd,
      env: mergedEnv,
      abortController,
      includePartialMessages: true,
      forwardSubagentText: true,
      permissionPrompts: 'host',
      permissionMode,
      ...(permissionMode === 'bypassPermissions' && harnessConfig.allowDangerouslySkipPermissions === true
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      ...(canUseTool ? { canUseTool } : {}),
      ...(executablePath ? { pathToClaudeCodeExecutable: executablePath } : {}),
      ...(this.options.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: this.options.spawnClaudeCodeProcess } : {}),
      ...(config.model?.modelId ? { model: config.model.modelId } : {}),
      ...(effort ? { effort } : {}),
      ...(thinking ? { thinking } : {}),
      ...(resumeSessionId ? { resume: resumeSessionId } : {}),
      ...(resumeSessionId && shouldFork ? { forkSession: true } : {}),
      ...(mcpServers ? { mcpServers, mcpServersDelivery } : {}),
      stderr: (chunk: string) => {
        if (stderrChunks.length < 40) {
          stderrChunks.push(chunk);
        }
      },
    };

    const runQuery = this.options.queryFn ?? query;
    const q = runQuery({
      prompt: inputQueue,
      options: sdkOptions,
    });
    this.sdkQuery = q;

    let rejectEarlyExit!: (error: Error) => void;
    const earlyExitPromise = new Promise<never>((_resolve, reject) => {
      rejectEarlyExit = reject;
    });

    this.streamLoopPromise = this.consumeQueryStream(q, stderrChunks, (err) => {
      rejectEarlyExit(err);
    });

    try {
      const initResult: SDKControlInitializeResponse = await Promise.race([
        q.initializationResult(),
        earlyExitPromise,
      ]);
      if (this.closed) {
        throw new DriverExitError('Claude Code driver closed during initialization');
      }

      if (Array.isArray(initResult.commands)) {
        this.cachedCommands = initResult.commands;
      }

      const readyModel: ModelSelection | null = config.model
        ?? (initResult.models?.[0]?.value
          ? { provider: 'anthropic', modelId: initResult.models[0].value }
          : null);
      this.currentModelSelection = {
        model: readyModel,
        thinkingLevel: effectiveLevel ?? config.thinkingLevel ?? null,
      };
      this.initialized = true;

      return {
        sessionFile: null,
        // Never persist a newly generated externalSessionId before the first turn actually starts.
        externalSessionId: this.externalSessionId,
        model: this.currentModelSelection.model,
        thinkingLevel: this.currentModelSelection.thinkingLevel,
        capabilities: { ...CLAUDE_CAPABILITIES },
      };
    } catch (error) {
      await this.close().catch(() => undefined);
      if (error instanceof DriverExitError) {
        throw error;
      }
      const stderrText = stderrChunks.join('').trim();
      const suffix = stderrText ? ` (${stderrText})` : '';
      throw new DriverExitError(`Failed to initialize Claude Code session: ${errorMessage(error)}${suffix}`, {
        cause: error,
      });
    }
  }

  async run(task: TaskRecord, images: readonly TaskImage[] = []): Promise<DriverRunResult> {
    if (!this.available || !this.sdkQuery || !this.inputQueue) {
      throw new DriverExitError('Claude Code driver is not available');
    }
    if (this.activeTurn) {
      throw new HttpError(409, 'Claude Code driver already has an active turn');
    }

    this.hasStartedTurn = true;
    if (this.pendingExternalSessionId) {
      this.captureExternalSessionId(this.pendingExternalSessionId);
      this.pendingExternalSessionId = null;
    }

    const promptText = buildUserPromptText(task);
    const content = buildUserMessageContent(promptText, images);

    return new Promise<DriverRunResult>((resolve, reject) => {
      this.activeTurn = {
        task,
        resolve,
        reject,
        aborted: false,
        currentStreamMessageId: null,
        currentStreamMessageSynthetic: false,
        activeMainMessage: null,
        lastEndedStreamedText: null,
        lastEndedStreamedThinking: null,
        lastEndedStreamedMessageId: null,
        lastEndedStreamedSyntheticId: false,
        streamedMessageIds: new Set(),
        subagentStreamMessageIds: new Map(),
        subagentStreamBuffers: new Map(),
        startedToolCalls: new Set(),
        toolNamesById: new Map(),
        streamToolBlocks: new Map(),
        lastAssistantError: null,
        compactBoundarySeen: false,
      };

      try {
        this.inputQueue!.push({
          type: 'user',
          session_id: this.externalSessionId ?? '',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content,
          },
        });
      } catch (error) {
        this.activeTurn = null;
        reject(error instanceof Error ? error : new DriverExitError(errorMessage(error)));
      }
    });
  }

  async steer(input: DriverSteerInput): Promise<void> {
    if (!this.available || !this.inputQueue) {
      throw new DriverExitError('Claude Code driver is not available');
    }
    if (!this.activeTurn) {
      throw new HttpError(409, 'No active Claude Code turn to steer');
    }
    const content = buildUserMessageContent(input.text, input.images ?? []);
    this.inputQueue.push({
      type: 'user',
      session_id: this.externalSessionId ?? '',
      parent_tool_use_id: null,
      priority: 'now',
      message: {
        role: 'user',
        content,
      },
    });
  }

  async abort(): Promise<void> {
    if (this.activeTurn) {
      this.activeTurn.aborted = true;
    }
    this.cancelAllPendingInteractions('Turn aborted', true, false);
    if (this.sdkQuery) {
      await this.sdkQuery.interrupt().catch(() => undefined);
    }
  }

  async compact(instructions = ''): Promise<DriverRunResult> {
    if (!this.available || !this.config) {
      throw new DriverExitError('Claude Code driver is not initialized');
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
    if (!this.available || !this.sdkQuery) {
      throw new DriverExitError('Claude Code driver is not available');
    }
    await this.sdkQuery.setModel(model.modelId);
    if (thinkingLevel !== undefined) {
      const effortLevel = toEffortLevelForFlagSettings(thinkingLevel);
      if (effortLevel !== undefined) {
        await this.sdkQuery.applyFlagSettings({ effortLevel });
        if (effortLevel === null) {
          this.maxThinkingTokensCapped = true;
          await this.sdkQuery.setMaxThinkingTokens(0).catch(() => undefined);
        } else if (this.maxThinkingTokensCapped) {
          this.maxThinkingTokensCapped = false;
          await this.sdkQuery.setMaxThinkingTokens(null).catch(() => undefined);
        }
      }
    }
    this.currentModelSelection = {
      model,
      thinkingLevel: thinkingLevel ?? this.currentModelSelection.thinkingLevel,
    };
    return this.currentModelSelection;
  }

  async snapshot(): Promise<unknown> {
    return {
      harness: this.harness,
      available: this.available,
      externalSessionId: this.externalSessionId,
      modelSelection: this.currentModelSelection,
      pendingInteractionCount: this.pendingInteractions.size,
      commandsCount: this.cachedCommands.length,
    };
  }

  async respondInteraction(interactionId: string, response: InteractionResponse): Promise<void> {
    const entry = this.pendingInteractions.get(interactionId);
    if (!entry) {
      throw new HttpError(404, `Claude interaction "${interactionId}" is not pending`);
    }
    this.pendingInteractions.delete(interactionId);
    entry.abortSignal.removeEventListener('abort', entry.onAbort);
    if (entry.settled) return;
    entry.settled = true;

    if (entry.toolName === 'AskUserQuestion') {
      if (response.decision === 'deny' || response.decision === 'cancel') {
        entry.resolve({
          behavior: 'deny',
          message: response.reason ?? 'User cancelled question',
          interrupt: response.decision === 'cancel',
          toolUseID: entry.toolUseID,
          decisionClassification: 'user_reject',
        });
        return;
      }

      const rawQuestions = Array.isArray(entry.input.questions) ? entry.input.questions : [];
      const formattedAnswers: Record<string, string> = {};
      if (response.answers) {
        for (let index = 0; index < rawQuestions.length; index++) {
          const q = asRecord(rawQuestions[index]);
          const questionText = q ? asNonEmptyString(q.question) ?? asNonEmptyString(q.prompt) : undefined;
          if (!questionText) continue;
          const rawAnswer = response.answers[questionText] ?? response.answers[String(index)];
          if (rawAnswer !== undefined) {
            formattedAnswers[questionText] = Array.isArray(rawAnswer)
              ? rawAnswer.join(', ')
              : rawAnswer;
          }
        }
        // Preserve any extra answer keys supplied directly by caller.
        for (const [key, value] of Object.entries(response.answers)) {
          if (/^\d+$/.test(key)) continue;
          if (!(key in formattedAnswers)) {
            formattedAnswers[key] = Array.isArray(value) ? value.join(', ') : value;
          }
        }
      }

      entry.resolve({
        behavior: 'allow',
        updatedInput: response.updatedInput ?? {
          ...entry.input,
          answers: formattedAnswers,
        },
        toolUseID: entry.toolUseID,
        decisionClassification: 'user_temporary',
      });
      return;
    }

    if (response.decision === 'deny' || response.decision === 'cancel') {
      entry.resolve({
        behavior: 'deny',
        message: response.reason ?? 'Permission denied by user',
        interrupt: response.decision === 'cancel',
        toolUseID: entry.toolUseID,
        decisionClassification: 'user_reject',
      });
      return;
    }

    const decisionClassification = response.decision === 'allow_session' ? 'user_permanent' : 'user_temporary';
    entry.resolve({
      behavior: 'allow',
      ...(response.updatedInput ? { updatedInput: response.updatedInput } : {}),
      ...(response.decision === 'allow_session' && entry.suggestions?.length
        ? { updatedPermissions: entry.suggestions }
        : {}),
      toolUseID: entry.toolUseID,
      decisionClassification,
    });
  }

  async listCommands(cwd: string): Promise<Partial<SlashCommandCatalog> | null> {
    let rawCommands = this.cachedCommands;
    if (this.available && this.sdkQuery) {
      try {
        const fetched = await this.sdkQuery.supportedCommands();
        if (Array.isArray(fetched)) {
          rawCommands = fetched;
          this.cachedCommands = fetched;
        }
      } catch {
        // Fall back to cached commands from initialization or commands_changed.
      }
    }
    return {
      cwd,
      commands: rawCommands.map(toSlashCommandEntry),
      skills: [],
      diagnostics: [],
    };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.initialized = false;

    this.closePromise = (async () => {
      this.cancelAllPendingInteractions('Session closed', false, false);
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.activeTurn = null;
        if (turn.aborted) {
          turn.resolve({ status: 'aborted', error: null });
        } else {
          turn.reject(new DriverTaskInterruptedError('Claude Code session closed during active turn'));
        }
      }

      this.inputQueue?.close();
      try {
        this.sdkQuery?.close();
      } catch {
        // Ignore close errors during teardown.
      }
      this.abortController?.abort();

      if (this.streamLoopPromise) {
        await this.streamLoopPromise.catch(() => undefined);
      }
      this.sdkQuery = null;
    })();

    return this.closePromise;
  }

  private async consumeQueryStream(
    q: Query,
    stderrChunks: readonly string[],
    onEarlyExit: (error: Error) => void,
  ): Promise<void> {
    let streamError: Error | null = null;
    try {
      for await (const msg of q) {
        this.handleSdkMessage(msg);
      }
    } catch (error) {
      streamError = error instanceof Error ? error : new Error(errorMessage(error));
    }

    if (this.closed) {
      return;
    }

    const wasInitialized = this.initialized;
    this.exited = true;
    this.initialized = false;
    this.sdkQuery = null;

    const stderrText = stderrChunks.join('').trim();
    const detail = streamError?.message || stderrText || 'Claude Code process exited unexpectedly';
    const exitError = new DriverExitError(detail, streamError ? { cause: streamError } : undefined);

    if (!wasInitialized) {
      onEarlyExit(exitError);
    }

    this.cancelAllPendingInteractions(detail, false, true);

    if (this.activeTurn) {
      const turn = this.activeTurn;
      this.activeTurn = null;
      if (turn.aborted) {
        turn.resolve({ status: 'aborted', error: null });
      } else {
        turn.reject(new DriverTaskInterruptedError(detail, { cause: exitError }));
      }
    }

    if (!this.exitNotified) {
      this.exitNotified = true;
      this.callbacks.onUnavailable?.();
      this.callbacks.onExit(exitError);
    }
  }

  private captureExternalSessionId(sessionId: string | undefined): void {
    const trimmed = sessionId?.trim();
    if (!trimmed) return;
    const isFork = this.config?.harnessConfig?.forkSession === true
      || (
        !this.config?.externalSessionId
        && Boolean(asNonEmptyString(this.config?.harnessConfig?.forkFromSessionId))
        && this.config?.harnessConfig?.forkSession !== false
      );
    if (
      !this.hasStartedTurn
      && (!this.config?.externalSessionId || isFork || trimmed !== this.config.externalSessionId)
    ) {
      this.pendingExternalSessionId = trimmed;
      return;
    }
    if (this.externalSessionId !== trimmed) {
      this.externalSessionId = trimmed;
      this.callbacks.onEvent({
        type: 'session_external_id',
        externalSessionId: trimmed,
      });
    }
  }

  private handleSdkMessage(msg: SDKMessage): void {
    if ('session_id' in msg && typeof msg.session_id === 'string' && msg.session_id) {
      this.captureExternalSessionId(msg.session_id);
    }

    switch (msg.type) {
      case 'system':
        this.handleSystemMessage(msg);
        return;
      case 'stream_event':
        this.handleStreamEvent(msg);
        return;
      case 'assistant':
        this.handleAssistantMessage(msg);
        return;
      case 'user':
        this.handleUserMessage(msg);
        return;
      case 'tool_progress':
        this.handleToolProgress(msg);
        return;
      case 'result':
        this.handleResultMessage(msg);
        return;
      default:
        return;
    }
  }

  private handleSystemMessage(
    msg:
      | SDKSystemMessage
      | SDKCommandsChangedMessage
      | SDKCompactBoundaryMessage
      | SDKStatusMessage
      | SDKTaskStartedMessage
      | SDKTaskProgressMessage
      | SDKTaskNotificationMessage
      | { type: 'system'; subtype: string; [key: string]: unknown },
  ): void {
    if (msg.subtype === 'init') {
      const initMsg = msg as SDKSystemMessage;
      if (!this.currentModelSelection.model && initMsg.model) {
        this.currentModelSelection = {
          model: { provider: 'anthropic', modelId: initMsg.model },
          thinkingLevel: this.currentModelSelection.thinkingLevel,
        };
      }
      return;
    }

    if (msg.subtype === 'commands_changed' && 'commands' in msg && Array.isArray(msg.commands)) {
      this.cachedCommands = msg.commands;
      return;
    }

    if (msg.subtype === 'compact_boundary') {
      if (this.activeTurn) {
        this.activeTurn.compactBoundarySeen = true;
      }
      return;
    }

    if (msg.subtype === 'task_progress') {
      const progressMsg = msg as SDKTaskProgressMessage;
      if (progressMsg.tool_use_id) {
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_update',
          data: {
            harness: this.harness,
            toolCallId: progressMsg.tool_use_id,
            partialResult: progressMsg.summary || progressMsg.description,
          },
        });
      }
      return;
    }

    if (msg.subtype === 'task_notification') {
      const notifMsg = msg as SDKTaskNotificationMessage;
      if (notifMsg.tool_use_id && notifMsg.summary) {
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.tool_execution_update',
          data: {
            harness: this.harness,
            toolCallId: notifMsg.tool_use_id,
            partialResult: notifMsg.summary,
          },
        });
      }
    }
  }

  private handleStreamEvent(msg: SDKPartialAssistantMessage): void {
    const turn = this.activeTurn;
    if (!turn) return;

    const event = msg.event;
    const parentToolCallId = msg.parent_tool_use_id;

    if (parentToolCallId !== null) {
      if (event.type === 'message_start') {
        if (event.message?.id) {
          turn.subagentStreamMessageIds.set(parentToolCallId, event.message.id);
        }
        turn.subagentStreamBuffers.set(parentToolCallId, { text: '', thinking: '' });
      } else if (event.type === 'content_block_delta') {
        if (event.delta.type === 'text_delta' && event.delta.text) {
          const subMsgId = turn.subagentStreamMessageIds.get(parentToolCallId);
          if (subMsgId) {
            turn.streamedMessageIds.add(`sub:${parentToolCallId}:${subMsgId}`);
          }
          const buf = turn.subagentStreamBuffers.get(parentToolCallId) ?? { text: '', thinking: '' };
          buf.text += event.delta.text;
          turn.subagentStreamBuffers.set(parentToolCallId, buf);
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.tool_execution_update',
            data: {
              harness: this.harness,
              toolCallId: parentToolCallId,
              partialResult: event.delta.text,
            },
          });
        } else if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
          const subMsgId = turn.subagentStreamMessageIds.get(parentToolCallId);
          if (subMsgId) {
            turn.streamedMessageIds.add(`sub:${parentToolCallId}:${subMsgId}`);
          }
          const buf = turn.subagentStreamBuffers.get(parentToolCallId) ?? { text: '', thinking: '' };
          buf.thinking += event.delta.thinking;
          turn.subagentStreamBuffers.set(parentToolCallId, buf);
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.tool_execution_update',
            data: {
              harness: this.harness,
              toolCallId: parentToolCallId,
              partialResult: event.delta.thinking,
            },
          });
        } else if (event.delta.type === 'input_json_delta') {
          const block = turn.streamToolBlocks.get(`${parentToolCallId}:${event.index}`);
          if (block) {
            block.inputJson += event.delta.partial_json;
          }
        }
      } else if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
        turn.streamToolBlocks.set(`${parentToolCallId}:${event.index}`, {
          id: event.content_block.id,
          name: event.content_block.name,
          inputJson: '',
          initialInput: asRecord(event.content_block.input) ?? {},
        });
      } else if (event.type === 'content_block_stop') {
        const key = `${parentToolCallId}:${event.index}`;
        const block = turn.streamToolBlocks.get(key);
        if (block) {
          turn.streamToolBlocks.delete(key);
          this.emitToolExecutionStart(turn, block.id, block.name, this.parseStreamToolInput(block), parentToolCallId);
        }
      } else if (event.type === 'message_stop') {
        turn.subagentStreamMessageIds.delete(parentToolCallId);
      }
      return;
    }

    // Main-thread streaming
    if (event.type === 'message_start') {
      const hasRealMessageId = typeof event.message?.id === 'string' && event.message.id.length > 0;
      const messageId = hasRealMessageId ? event.message!.id : randomUUID();
      if (
        turn.activeMainMessage
        && !turn.activeMainMessage.ended
        && turn.activeMainMessage.messageId !== messageId
      ) {
        this.finishMainMessage(turn);
      }
      this.clearLastEndedStreamed(turn);
      // Defer agent.message_start until non-empty text_delta/thinking_delta arrives so tool-only messages never create empty bubbles.
      turn.currentStreamMessageId = messageId;
      turn.currentStreamMessageSynthetic = !hasRealMessageId;
      return;
    }

    if (event.type === 'content_block_start') {
      if (event.content_block.type === 'tool_use') {
        turn.streamToolBlocks.set(`main:${event.index}`, {
          id: event.content_block.id,
          name: event.content_block.name,
          inputJson: '',
          initialInput: asRecord(event.content_block.input) ?? {},
        });
      }
      return;
    }

    if (event.type === 'content_block_delta') {
      if (event.delta.type === 'text_delta' && event.delta.text) {
        const isSynthetic = turn.currentStreamMessageId ? turn.currentStreamMessageSynthetic : true;
        const main = this.ensureMainMessageStarted(turn, turn.currentStreamMessageId ?? undefined, isSynthetic);
        main.text += event.delta.text;
        main.streamedAnyDelta = true;
        turn.streamedMessageIds.add(main.messageId);
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.message_update',
          data: {
            harness: this.harness,
            messageId: main.messageId,
            role: 'assistant',
            textDelta: event.delta.text,
          },
        });
      } else if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
        const isSynthetic = turn.currentStreamMessageId ? turn.currentStreamMessageSynthetic : true;
        const main = this.ensureMainMessageStarted(turn, turn.currentStreamMessageId ?? undefined, isSynthetic);
        main.thinking += event.delta.thinking;
        main.streamedAnyDelta = true;
        turn.streamedMessageIds.add(main.messageId);
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.message_update',
          data: {
            harness: this.harness,
            messageId: main.messageId,
            role: 'assistant',
            thinkingDelta: event.delta.thinking,
          },
        });
      } else if (event.delta.type === 'input_json_delta') {
        const block = turn.streamToolBlocks.get(`main:${event.index}`);
        if (block) {
          block.inputJson += event.delta.partial_json;
        }
      }
      return;
    }

    if (event.type === 'content_block_stop') {
      const key = `main:${event.index}`;
      const block = turn.streamToolBlocks.get(key);
      if (block) {
        turn.streamToolBlocks.delete(key);
        this.emitToolExecutionStart(turn, block.id, block.name, this.parseStreamToolInput(block), null);
      }
      return;
    }

    if (event.type === 'message_stop') {
      const streamMsgId = turn.currentStreamMessageId;
      turn.currentStreamMessageId = null;
      turn.currentStreamMessageSynthetic = false;
      if (
        turn.activeMainMessage
        && !turn.activeMainMessage.ended
        && (!streamMsgId || turn.activeMainMessage.messageId === streamMsgId)
      ) {
        this.finishMainMessage(turn);
      }
    }
  }

  private handleAssistantMessage(msg: SDKAssistantMessage): void {
    const turn = this.activeTurn;
    if (!turn) return;

    if (msg.error) {
      turn.lastAssistantError = msg.error;
    }

    const content = Array.isArray(msg.message?.content) ? msg.message.content : [];
    const parentToolCallId = msg.parent_tool_use_id;
    const hasRealMessageId = typeof msg.message?.id === 'string' && msg.message.id.length > 0;
    const messageId = hasRealMessageId ? msg.message!.id : randomUUID();

    let blockText = '';
    let blockThinking = '';
    const toolUseBlocks: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];

    for (const rawBlock of content) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        blockText += block.text;
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        blockThinking += block.thinking;
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        const args = asRecord(block.input) ?? {};
        toolUseBlocks.push({ id: block.id, name: block.name, args });
      }
    }

    if (parentToolCallId !== null) {
      for (const toolBlock of toolUseBlocks) {
        this.emitToolExecutionStart(turn, toolBlock.id, toolBlock.name, toolBlock.args, parentToolCallId);
      }
      if (blockText || blockThinking) {
        const subKey = `sub:${parentToolCallId}:${messageId}`;
        const streamedBuf = turn.subagentStreamBuffers.get(parentToolCallId);
        const matchesStreamedBuf =
          streamedBuf !== undefined
          && (streamedBuf.text.length > 0 || streamedBuf.thinking.length > 0)
          && (!blockText || streamedBuf.text === blockText)
          && (!blockThinking || streamedBuf.thinking === blockThinking);
        if (matchesStreamedBuf) {
          turn.streamedMessageIds.add(subKey);
          turn.subagentStreamBuffers.delete(parentToolCallId);
        }
        if (!turn.streamedMessageIds.has(subKey)) {
          this.callbacks.onEvent({
            type: 'normalized',
            eventType: 'agent.tool_execution_update',
            data: {
              harness: this.harness,
              toolCallId: parentToolCallId,
              partialResult: blockText || blockThinking,
            },
          });
        }
      }
      return;
    }

    if (blockText || blockThinking) {
      // Deduplicate against real-time stream_event deltas for the same assistant message id.
      const matchesActiveStream =
        turn.activeMainMessage !== null
        && !turn.activeMainMessage.ended
        && turn.activeMainMessage.streamedAnyDelta
        && (turn.activeMainMessage.messageId === messageId || turn.activeMainMessage.syntheticMessageId)
        && (!blockText || turn.activeMainMessage.text === blockText)
        && (!blockThinking || turn.activeMainMessage.thinking === blockThinking);
      const matchesEndedStreamFallback =
        (turn.lastEndedStreamedText !== null || turn.lastEndedStreamedThinking !== null)
        && (turn.lastEndedStreamedMessageId === messageId || turn.lastEndedStreamedSyntheticId)
        && (!blockText || turn.lastEndedStreamedText === blockText)
        && (!blockThinking || turn.lastEndedStreamedThinking === blockThinking);
      const alreadyStreamed =
        turn.streamedMessageIds.has(messageId)
        || matchesActiveStream
        || matchesEndedStreamFallback;

      if (alreadyStreamed) {
        turn.streamedMessageIds.add(messageId);
        if (matchesActiveStream && turn.activeMainMessage) {
          turn.activeMainMessage.summaryDeduplicated = true;
        }
        if (matchesEndedStreamFallback || turn.lastEndedStreamedMessageId === messageId) {
          this.clearLastEndedStreamed(turn);
        }
      } else {
        const main = this.ensureMainMessageStarted(turn, messageId, !hasRealMessageId);
        if (blockThinking) {
          if (!main.thinking) {
            main.thinking = blockThinking;
            this.callbacks.onEvent({
              type: 'normalized',
              eventType: 'agent.message_update',
              data: {
                harness: this.harness,
                messageId: main.messageId,
                role: 'assistant',
                thinkingDelta: blockThinking,
              },
            });
          } else if (blockThinking !== main.thinking) {
            main.thinking += blockThinking;
            this.callbacks.onEvent({
              type: 'normalized',
              eventType: 'agent.message_update',
              data: {
                harness: this.harness,
                messageId: main.messageId,
                role: 'assistant',
                thinkingDelta: blockThinking,
              },
            });
          }
        }
        if (blockText) {
          if (!main.text) {
            main.text = blockText;
            this.callbacks.onEvent({
              type: 'normalized',
              eventType: 'agent.message_update',
              data: {
                harness: this.harness,
                messageId: main.messageId,
                role: 'assistant',
                textDelta: blockText,
              },
            });
          } else if (blockText !== main.text) {
            main.text += blockText;
            this.callbacks.onEvent({
              type: 'normalized',
              eventType: 'agent.message_update',
              data: {
                harness: this.harness,
                messageId: main.messageId,
                role: 'assistant',
                textDelta: blockText,
              },
            });
          }
        }
      }
    }

    if (toolUseBlocks.length > 0) {
      if (turn.activeMainMessage && !turn.activeMainMessage.ended && !turn.activeMainMessage.streamedAnyDelta) {
        this.finishMainMessage(turn);
      }
      for (const toolBlock of toolUseBlocks) {
        this.emitToolExecutionStart(turn, toolBlock.id, toolBlock.name, toolBlock.args, null);
      }
    }
  }

  private handleUserMessage(msg: SDKUserMessage): void {
    const turn = this.activeTurn;
    if (!turn) return;
    if (turn.activeMainMessage && !turn.activeMainMessage.ended && !turn.activeMainMessage.streamedAnyDelta) {
      this.finishMainMessage(turn);
    }
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;

    let hasToolResult = false;
    const patch = extractPatchFromToolResult(msg.tool_use_result);
    for (const rawBlock of content) {
      const block = asRecord(rawBlock);
      if (!block || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      hasToolResult = true;

      const toolName = turn.toolNamesById.get(block.tool_use_id);
      const category = toolName ? classifyClaudeTool(toolName) : undefined;
      const result = extractToolResultValue(block.content, msg.tool_use_result);

      this.callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.tool_execution_end',
        data: {
          harness: this.harness,
          toolCallId: block.tool_use_id,
          ...(category ? { category } : {}),
          result,
          isError: Boolean(block.is_error),
          ...(patch ? { patch } : {}),
          ...(msg.parent_tool_use_id ? { parentToolCallId: msg.parent_tool_use_id } : {}),
        },
      });
    }
    if (hasToolResult) {
      this.clearLastEndedStreamed(turn);
    }
  }

  private handleToolProgress(msg: SDKToolProgressMessage): void {
    const turn = this.activeTurn;
    if (!turn) return;
    const category = classifyClaudeTool(msg.tool_name);
    const partialResult = msg.description
      ?? `Running ${msg.tool_name} (${msg.elapsed_time_seconds.toFixed(1)}s)`;
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.tool_execution_update',
      data: {
        harness: this.harness,
        toolCallId: msg.tool_use_id,
        category,
        partialResult,
        ...(msg.parent_tool_use_id ? { parentToolCallId: msg.parent_tool_use_id } : {}),
      },
    });
  }

  private handleResultMessage(msg: SDKResultMessage): void {
    const turn = this.activeTurn;
    if (!turn) return;
    this.activeTurn = null;

    if (turn.activeMainMessage && !turn.activeMainMessage.ended) {
      this.finishMainMessage(turn);
    } else if (
      !turn.activeMainMessage
      && msg.subtype === 'success'
      && !msg.is_error
      && typeof msg.result === 'string'
      && msg.result.length > 0
    ) {
      const messageId = randomUUID();
      this.callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.message_start',
        data: {
          harness: this.harness,
          messageId,
          role: 'assistant',
          text: '',
          thinking: '',
        },
      });
      this.callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.message_end',
        data: {
          harness: this.harness,
          messageId,
          role: 'assistant',
          text: msg.result,
          thinking: '',
        },
      });
    }

    this.callbacks.onEvent({ type: 'history_persisted' });
    this.emitModelUsageDeltas(turn.task, msg);

    if (turn.aborted) {
      turn.resolve({ status: 'aborted', error: null });
      return;
    }

    if (msg.is_error || msg.subtype !== 'success') {
      const errorText =
        ('errors' in msg && Array.isArray(msg.errors) && msg.errors.length > 0
          ? msg.errors.join('; ')
          : undefined)
        ?? ('result' in msg && typeof msg.result === 'string' && msg.result ? msg.result : undefined)
        ?? turn.lastAssistantError
        ?? msg.subtype;
      turn.resolve({ status: 'failed', error: errorText });
      return;
    }

    turn.resolve({ status: 'completed', error: null });
  }

  private emitModelUsageDeltas(task: TaskRecord, msg: SDKResultMessage): void {
    const modelUsage = msg.modelUsage ?? {};
    const isClearTurn =
      task.kind === 'prompt'
      && (task.text.trim() === '/clear' || buildUserPromptText(task).trim() === '/clear');
    if (
      isClearTurn
      || (Object.keys(modelUsage).length === 0 && !msg.is_error && this.lastModelUsageByModel.size > 0)
    ) {
      this.lastModelUsageByModel.clear();
    }
    const timestamp = new Date().toISOString();

    for (const [modelKey, mu] of Object.entries(modelUsage)) {
      if (!mu) continue;
      const curInput = Math.max(0, mu.inputTokens ?? 0);
      const curOutput = Math.max(0, mu.outputTokens ?? 0);
      const curCacheRead = Math.max(0, mu.cacheReadInputTokens ?? 0);
      const curCacheWrite = Math.max(0, mu.cacheCreationInputTokens ?? 0);
      const curCost = Math.max(0, mu.costUSD ?? 0);

      const prev = this.lastModelUsageByModel.get(modelKey);
      // Detect /clear resets when cumulative values drop below the previous high-water mark.
      const wasReset = !prev
        || curInput < prev.inputTokens
        || curOutput < prev.outputTokens
        || curCacheRead < prev.cacheReadInputTokens
        || curCacheWrite < prev.cacheCreationInputTokens
        || curCost < prev.costUSD;

      const deltaInput = wasReset ? curInput : curInput - prev.inputTokens;
      const deltaOutput = wasReset ? curOutput : curOutput - prev.outputTokens;
      const deltaCacheRead = wasReset ? curCacheRead : curCacheRead - prev.cacheReadInputTokens;
      const deltaCacheWrite = wasReset ? curCacheWrite : curCacheWrite - prev.cacheCreationInputTokens;
      const deltaCost = wasReset ? curCost : Math.max(0, curCost - prev.costUSD);

      this.lastModelUsageByModel.set(modelKey, {
        inputTokens: curInput,
        outputTokens: curOutput,
        cacheReadInputTokens: curCacheRead,
        cacheCreationInputTokens: curCacheWrite,
        costUSD: curCost,
      });

      const totalTokens = deltaInput + deltaOutput + deltaCacheRead + deltaCacheWrite;
      if (totalTokens <= 0 && deltaCost <= 0) continue;

      this.callbacks.onEvent({
        type: 'session_usage',
        requestId: `claude:${task.id}:${modelKey}`,
        taskId: task.id,
        provider: inferProviderFromModel(modelKey, mu.provider),
        model: mu.canonicalModel ?? modelKey,
        timestamp,
        usage: {
          input: deltaInput,
          output: deltaOutput,
          cacheRead: deltaCacheRead,
          cacheWrite: deltaCacheWrite,
          totalTokens,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: deltaCost,
          },
        },
      });
    }
  }

  private clearLastEndedStreamed(turn: ActiveTurnState): void {
    turn.lastEndedStreamedText = null;
    turn.lastEndedStreamedThinking = null;
    turn.lastEndedStreamedMessageId = null;
    turn.lastEndedStreamedSyntheticId = false;
  }

  private ensureMainMessageStarted(
    turn: ActiveTurnState,
    preferredId?: string,
    syntheticMessageId = !preferredId,
  ): ActiveMainMessageState {
    if (turn.activeMainMessage && !turn.activeMainMessage.ended) {
      if (!preferredId || turn.activeMainMessage.messageId === preferredId) {
        return turn.activeMainMessage;
      }
      this.finishMainMessage(turn);
    }
    this.clearLastEndedStreamed(turn);
    const messageId = preferredId ?? randomUUID();
    const state: ActiveMainMessageState = {
      messageId,
      syntheticMessageId: preferredId ? syntheticMessageId : true,
      text: '',
      thinking: '',
      started: true,
      ended: false,
      streamedAnyDelta: false,
      summaryDeduplicated: false,
    };
    turn.activeMainMessage = state;
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.message_start',
      data: {
        harness: this.harness,
        messageId,
        role: 'assistant',
        text: '',
        thinking: '',
      },
    });
    return state;
  }

  private finishMainMessage(turn: ActiveTurnState): void {
    const main = turn.activeMainMessage;
    if (!main || main.ended) return;
    main.ended = true;
    if (main.streamedAnyDelta && !main.summaryDeduplicated) {
      turn.lastEndedStreamedText = main.text;
      turn.lastEndedStreamedThinking = main.thinking;
      turn.lastEndedStreamedMessageId = main.messageId;
      turn.lastEndedStreamedSyntheticId = main.syntheticMessageId;
    }
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.message_end',
      data: {
        harness: this.harness,
        messageId: main.messageId,
        role: 'assistant',
        text: main.text,
        thinking: main.thinking,
      },
    });
  }

  private parseStreamToolInput(block: StreamToolBlockState): Record<string, unknown> {
    if (!block.inputJson.trim()) return block.initialInput;
    try {
      const parsed = JSON.parse(block.inputJson) as unknown;
      return asRecord(parsed) ?? block.initialInput;
    } catch {
      return block.initialInput;
    }
  }

  private emitToolExecutionStart(
    turn: ActiveTurnState,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    parentToolCallId: string | null,
  ): void {
    if (turn.startedToolCalls.has(toolCallId)) return;
    turn.startedToolCalls.add(toolCallId);
    turn.toolNamesById.set(toolCallId, toolName);

    const category = classifyClaudeTool(toolName);
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.tool_execution_start',
      data: {
        harness: this.harness,
        toolCallId,
        toolName,
        category,
        args,
        ...(parentToolCallId ? { parentToolCallId } : {}),
      },
    });

    if (toolName === 'TodoWrite' && !parentToolCallId) {
      const steps = parseTodoSteps(args);
      if (steps) {
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.plan_updated',
          data: {
            harness: this.harness,
            planId: 'claude-todos',
            steps,
          },
        });
      }
    }
  }

  private handleCanUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const promptForHostMcp = this.config?.harnessConfig?.promptForHostMcp === true;
    if (toolName.startsWith('mcp__echora_host__') && !promptForHostMcp) {
      return Promise.resolve({
        behavior: 'allow',
        toolUseID: options.toolUseID,
      });
    }

    const interactionId = options.requestId || options.toolUseID || randomUUID();
    if (options.signal.aborted) {
      return Promise.resolve({
        behavior: 'deny',
        message: 'Permission request aborted',
        interrupt: false,
        toolUseID: options.toolUseID,
      });
    }

    return new Promise<PermissionResult>((resolve) => {
      const onAbort = () => {
        const entry = this.pendingInteractions.get(interactionId);
        if (!entry) return;
        this.pendingInteractions.delete(interactionId);
        options.signal.removeEventListener('abort', onAbort);
        if (entry.settled) return;
        entry.settled = true;
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.interaction_resolved',
          data: {
            harness: this.harness,
            interactionId,
            resolution: 'cancelled',
            reason: 'Cancelled by Claude Code',
          },
        });
        entry.resolve({
          behavior: 'deny',
          message: 'Interaction cancelled',
          interrupt: false,
          toolUseID: entry.toolUseID,
        });
      };

      const entry: PendingInteractionEntry = {
        interactionId,
        toolName,
        toolUseID: options.toolUseID,
        input,
        suggestions: options.suggestions,
        abortSignal: options.signal,
        onAbort,
        resolve,
        settled: false,
      };
      this.pendingInteractions.set(interactionId, entry);
      options.signal.addEventListener('abort', onAbort, { once: true });

      if (toolName === 'AskUserQuestion') {
        const questions = toInteractionQuestions(input);
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.interaction_requested',
          data: {
            harness: this.harness,
            interactionId,
            kind: 'user_input',
            title: options.title ?? (questions[0]?.header || 'Claude Code Question'),
            ...(options.description ? { description: options.description } : {}),
            toolName,
            questions,
          },
        });
        return;
      }

      const command = asNonEmptyString(input.command);
      const filePath =
        asNonEmptyString(input.file_path)
        ?? asNonEmptyString(input.notebook_path)
        ?? asNonEmptyString(input.filePath)
        ?? asNonEmptyString(options.blockedPath);
      const description =
        asNonEmptyString(options.description)
        ?? asNonEmptyString(options.decisionReason)
        ?? asNonEmptyString(input.description)
        ?? (toolName === 'ExitPlanMode' ? asNonEmptyString(input.plan) : undefined);
      const title =
        asNonEmptyString(options.title)
        ?? (toolName === 'ExitPlanMode'
          ? 'Approve plan and exit plan mode?'
          : `Approve ${toolName}`);

      this.callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.interaction_requested',
        data: {
          harness: this.harness,
          interactionId,
          kind: 'approval',
          title,
          ...(description ? { description } : {}),
          toolName,
          ...(command ? { command } : {}),
          ...(filePath ? { filePath } : {}),
        },
      });
    });
  }

  private cancelAllPendingInteractions(reason: string, interrupt: boolean, emitResolved: boolean): void {
    for (const [interactionId, entry] of [...this.pendingInteractions.entries()]) {
      this.pendingInteractions.delete(interactionId);
      entry.abortSignal.removeEventListener('abort', entry.onAbort);
      if (entry.settled) continue;
      entry.settled = true;
      if (emitResolved) {
        this.callbacks.onEvent({
          type: 'normalized',
          eventType: 'agent.interaction_resolved',
          data: {
            harness: this.harness,
            interactionId,
            resolution: 'cancelled',
            reason,
          },
        });
      }
      entry.resolve({
        behavior: 'deny',
        message: reason,
        interrupt,
        toolUseID: entry.toolUseID,
      });
    }
  }
}
