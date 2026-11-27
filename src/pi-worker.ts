import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type FileEntry,
  type SessionEntry,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { formatReferencesContext, readStoredPrompt } from './conversation.js';
import { defaultContinuePrompt, type ModelSelection, type PiThinkingLevel } from './domain.js';
import { errorMessage } from './errors.js';
import { createBrowserToolDefinition } from './browser-tool.js';
import { createScheduleToolDefinition } from './schedule-tool.js';
import { createWorktreeWorkerToolDefinition } from './worktree-worker-tool.js';
import type { ParentCommand, SessionUsageEvent, WorkerConfig, WorkerMessage } from './worker-protocol.js';

interface ActiveTask {
  id: string;
  abortRequested: boolean;
  settledAborted: boolean;
  lastAssistantError: string | null;
}

let session: AgentSession | undefined;
let modelRuntime: ModelRuntime | undefined;
let activeTask: ActiveTask | undefined;
let initializing = false;
let shuttingDown = false;
let historyPublished = false;
let processedEntries = 0;
let usageTaskId: string | undefined;
let usageModel: ModelSelection | null = null;
const pendingToolRequests = new Map<string, {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
}>();

function invokeParentTool(tool: 'schedule' | 'worktree_worker', args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  if (!process.connected) return Promise.reject(new Error('Parent server IPC channel is not connected'));
  if (signal?.aborted) return Promise.reject(new Error(`${tool} tool call was aborted`));
  const requestId = randomUUID();
  return new Promise<unknown>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      pendingToolRequests.delete(requestId);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error(`${tool} tool call was aborted`));
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${tool} response`));
    }, 60_000);
    signal?.addEventListener('abort', onAbort, { once: true });
    pendingToolRequests.set(requestId, {
      resolve: (data) => { cleanup(); resolve(data); },
      reject: (error) => { cleanup(); reject(error); },
    });
    send({ type: 'tool_request', requestId, tool, args });
  });
}

function containsConversation(entries: Array<SessionEntry | FileEntry>): boolean {
  return entries.some(entry => entry.type === 'message'
    && (entry.message.role === 'user' || entry.message.role === 'assistant'));
}

function send(message: WorkerMessage): void {
  if (!process.connected) return;
  process.send!(message, (error) => {
    if (error) void shutdown(1);
  });
}

function selectedModel(): ModelSelection | null {
  const model = session?.model;
  // Agent supplies this placeholder when the SDK found no configured model.
  if (!model || (model.provider === 'unknown' && model.id === 'unknown')) return null;
  return { provider: model.provider, modelId: model.id };
}

async function sessionFileSize(path: string | null): Promise<number | null> {
  if (path === null) return null;
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function initialize(config: WorkerConfig): Promise<void> {
  if (session || initializing) throw new Error('Pi worker is already initialized');
  initializing = true;
  await mkdir(config.sessionDir, { recursive: true });
  const fileSize = await sessionFileSize(config.sessionFile);
  if (config.hasHistory && (fileSize === null || fileSize === 0)) {
    throw new Error(`Pi session history is missing: ${config.sessionFile ?? config.sessionId}`);
  }
  // Pi deliberately leaves empty sessions on disk uncreated. Recreate those with the
  // original ID; a missing transcript that held conversation must remain an error.
  // Opening a zero-byte file makes the SDK write a random session ID. Treat an
  // unfinished first flush as empty before giving the file to SessionManager.
  const manager = fileSize !== null && fileSize > 0
    ? SessionManager.open(config.sessionFile!, config.sessionDir, config.cwd)
    : SessionManager.create(config.cwd, config.sessionDir, { id: config.sessionId });
  if (manager.getSessionId() !== config.sessionId) {
    throw new Error(`Pi session ID does not match the requested session: ${config.sessionId}`);
  }
  const hasConversation = containsConversation(manager.getEntries());
  if (config.hasHistory && !hasConversation) {
    throw new Error(`Pi session history is missing from: ${config.sessionFile}`);
  }
  modelRuntime = await ModelRuntime.create({
    authPath: join(config.agentDir, 'auth.json'),
    modelsPath: join(config.agentDir, 'models.json'),
  });
  const settingsManager = SettingsManager.create(config.cwd, config.agentDir);
  const hasMcpConfig = existsSync(join(config.agentDir, 'mcp.json'))
    || existsSync(join(config.cwd, '.pi', 'mcp.json'));
  const resourceLoader = new DefaultResourceLoader({
    cwd: config.cwd,
    agentDir: config.agentDir,
    settingsManager,
    ...(hasMcpConfig ? { extensionFactories: [createMcpExtension()] } : {}),
  });
  await resourceLoader.reload();
  const extensionErrors = resourceLoader.getExtensions().errors;
  if (extensionErrors.length > 0) {
    throw new Error(extensionErrors.map(({ path, error }) => `Extension ${path}: ${error}`).join('\n'));
  }
  // On restoration Pi's transcript owns model selection. The supplied model is
  // only the initial choice for a conversation without history.
  const storedModel = config.model?.provider === 'unknown' && config.model.modelId === 'unknown'
    ? null // Recover sessions written by versions that persisted the SDK placeholder.
    : config.model;
  const initialModel = hasConversation ? null : storedModel;
  const model = initialModel
    ? modelRuntime.getModel(initialModel.provider, initialModel.modelId)
    : undefined;
  if (initialModel && !model) {
    throw new Error(`Unknown Pi model: ${initialModel.provider}/${initialModel.modelId}`);
  }
  const customTools: ToolDefinition[] = [];
  if (config.browserBridgePath) {
    customTools.push(createBrowserToolDefinition(config.sessionId, config.browserBridgePath));
  }
  if (config.enableScheduleTool) {
    customTools.push(createScheduleToolDefinition({
      sessionId: config.sessionId,
      sessionKind: config.sessionKind ?? 'orchestrator',
      cwd: config.cwd,
      invoke: (args, signal) => invokeParentTool('schedule', args, signal),
    }));
  }
  if (config.enableWorktreeWorkerTool && (config.sessionKind ?? 'orchestrator') === 'orchestrator') {
    customTools.push(createWorktreeWorkerToolDefinition({
      sessionId: config.sessionId,
      sessionKind: config.sessionKind ?? 'orchestrator',
      invoke: (args, signal) => invokeParentTool('worktree_worker', args, signal),
    }));
  }
  const created = await createAgentSession({
    cwd: config.cwd,
    agentDir: config.agentDir,
    modelRuntime,
    model,
    settingsManager,
    resourceLoader,
    sessionManager: manager,
    ...(customTools.length > 0 ? { customTools } : {}),
  });
  session = created.session;
  if (!hasConversation && config.thinkingLevel !== undefined) session.setThinkingLevel(config.thinkingLevel);
  if (created.modelFallbackMessage) {
    send({ type: 'event', event: { type: 'model_warning', message: created.modelFallbackMessage } });
  }
  if (!selectedModel()) {
    throw new Error(created.modelFallbackMessage ?? 'No Pi model is available. Configure provider credentials and retry.');
  }
  session.subscribe(onSessionEvent);
  await session.bindExtensions({
    mode: 'json',
    onError: (error) => send({ type: 'event', event: { type: 'extension_error', ...error } }),
  });
  // Replay usage with its persisted task ID: the server deduplicates entry IDs
  // and can repair a crash between Pi's JSONL write and its SQLite transaction.
  publishNewUsage();
  const sessionFile = manager.getSessionFile();
  if (!sessionFile) throw new Error('Pi did not create a persistent session target');
  send({ type: 'ready', sessionFile, model: selectedModel(), thinkingLevel: session.thinkingLevel });
}

function onSessionEvent(event: AgentSessionEvent): void {
  if (activeTask) {
    if (event.type === 'agent_settled') activeTask.settledAborted = event.aborted;
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      // A failed request can recover through Pi's own retry/compaction loop. Only
      // the latest assistant response decides the final task outcome.
      activeTask.lastAssistantError = event.message.stopReason === 'error'
        ? event.message.errorMessage ?? 'The model request failed'
        : null;
      if (event.message.stopReason === 'aborted') activeTask.settledAborted = true;
    }
    if (event.type === 'agent_start' && activeTask.abortRequested) {
      // Abort can arrive during async auth/input preflight, before Pi has a run
      // to cancel. Carry that request to the run as soon as it actually starts.
      void session!.abort().catch(fatal);
    }
  }
  send({ type: 'event', event });
  if (event.type === 'message_end' || event.type === 'compaction_end'
    || event.type === 'agent_settled' || event.type === 'entry_appended') {
    // Public message_end precedes the SDK's synchronous JSONL append. Check
    // after that stack finishes, using the actual file as persistence evidence.
    queueMicrotask(publishNewUsage);
  }
}

function publishPersistedHistory(): void {
  if (historyPublished || !session?.sessionFile) return;
  let content: string;
  try {
    content = readFileSync(session.sessionFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (containsConversation(parseSessionEntries(content))) {
    send({ type: 'event', event: { type: 'history_persisted' } });
    historyPublished = true;
  }
}

function publishNewUsage(): void {
  if (!session) return;
  publishPersistedHistory();
  usageModel ??= selectedModel();
  if (session.sessionManager.getEntryCount() === processedEntries) return;
  // Pi sessions are append-only, so new entries continue with the model and
  // task attribution left by the previous scan.
  const entries = session.sessionManager.getEntries();
  for (const entry of entries.slice(processedEntries)) {
    if (entry.type === 'custom' && entry.customType === 'echora_task') {
      const data = entry.data;
      if (data === null || typeof data !== 'object' || !('taskId' in data) || typeof data.taskId !== 'string') {
        throw new Error(`Invalid Echora task marker in Pi entry ${entry.id}`);
      }
      usageTaskId = data.taskId;
    } else if (entry.type === 'model_change') {
      usageModel = { provider: entry.provider, modelId: entry.modelId };
    } else if (entry.type === 'message' && entry.message.role === 'assistant') {
      usageModel = { provider: entry.message.provider, modelId: entry.message.model };
    }
    if (usageTaskId) publishEntryUsage(entry, usageModel, usageTaskId);
  }
  processedEntries = entries.length;
}

function publishEntryUsage(entry: SessionEntry, model: ModelSelection | null, taskId: string): void {
  if (entry.type === 'message') {
    const message = entry.message;
    if (message.role === 'assistant') {
      publishUsage(entry.id, taskId, entry.timestamp, message.provider, message.model, message.usage);
    } else if (message.role === 'toolResult' && message.usage && model) {
      publishUsage(entry.id, taskId, entry.timestamp, model.provider, model.modelId, message.usage);
    }
  } else if (entry.type === 'usage') {
    publishUsage(entry.id, taskId, entry.timestamp, entry.provider, entry.model, entry.usage);
  } else if ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage && model) {
    publishUsage(entry.id, taskId, entry.timestamp, model.provider, model.modelId, entry.usage);
  }
}

function publishUsage(
  requestId: string, taskId: string, timestamp: string,
  provider: string, model: string, usage: SessionUsageEvent['usage'],
): void {
  send({ type: 'event', event: {
    type: 'session_usage', requestId, taskId, timestamp, provider, model, usage,
  } satisfies SessionUsageEvent });
}

async function run(command: Extract<ParentCommand, { type: 'run' }>): Promise<void> {
  if (!session) throw new Error('Pi worker is not initialized');
  if (activeTask) {
    send({ type: 'result', taskId: command.taskId, status: 'failed', error: 'Pi worker is already running a task' });
    return;
  }
  const task: ActiveTask = {
    id: command.taskId, abortRequested: false, settledAborted: false, lastAssistantError: null,
  };
  activeTask = task;
  let failure: string | null = null;
  try {
    session.sessionManager.appendCustomEntry('echora_task', { taskId: command.taskId });
    if (command.kind === 'compact') {
      await session.compact(command.text || undefined);
    } else {
      let text = command.kind === 'continue'
        ? command.text || defaultContinuePrompt
        : command.text;
      if (command.kind === 'prompt') {
        const decoded = readStoredPrompt(text);
        if (decoded.references.length > 0 && decoded.text.trimStart().startsWith('/')) {
          const trimmedSlash = decoded.text.trimStart();
          const referencesContext = formatReferencesContext(decoded.references);
          text = `${trimmedSlash}\n\n${referencesContext}`;
        }
      }
      await session.prompt(text, {
        source: 'rpc',
        ...(command.images?.length ? { images: command.images } : {}),
      });
    }
    // agent_end can be followed by automatic compaction, retries, or extension
    // continuations. prompt() plus waitForIdle() covers that complete lifecycle.
    await session.waitForIdle();
  } catch (error) {
    failure = errorMessage(error);
    await session.waitForIdle();
  }
  publishNewUsage();
  const aborted = task.abortRequested || task.settledAborted;
  const error = failure ?? task.lastAssistantError;
  activeTask = undefined;
  send({
    type: 'result', taskId: task.id,
    status: aborted ? 'aborted' : error ? 'failed' : 'completed',
    error: aborted ? null : error,
  });
}

function snapshot(requestId: string): void {
  if (!session) throw new Error('Pi worker is not initialized');
  const extensions = session.resourceLoader.getExtensions().extensions;
  const extensionCommands = extensions.flatMap((extension) =>
    Array.from(extension.commands.values()).map((command) => ({
      name: command.name,
      invocationName: command.name,
      description: command.description,
      sourceInfo: command.sourceInfo,
      extensionPath: extension.path,
    })),
  );
  send({ type: 'snapshot', requestId, data: {
    sessionId: session.sessionId,
    sessionFile: session.sessionFile,
    model: selectedModel(),
    thinkingLevel: session.thinkingLevel,
    isStreaming: session.isStreaming,
    isIdle: session.isIdle,
    messages: session.messages,
    tools: session.getActiveToolNames(),
    skills: session.resourceLoader.getSkills(),
    promptTemplates: session.promptTemplates,
    extensions: extensions.map((extension) => ({
      path: extension.path,
      tools: Array.from(extension.tools.values()).map((tool) => ({
        name: tool.definition.name,
        ...(tool.definition.label ? { label: tool.definition.label } : {}),
        description: tool.definition.description ?? '',
      })),
      commands: Array.from(extension.commands.values()).map((command) => ({
        name: command.name,
        description: command.description ?? '',
      })),
    })),
    extensionCommands,
    stats: session.getSessionStats(),
  } });
}

async function setModel(
  requestId: string,
  provider: string,
  modelId: string,
  thinkingLevel: PiThinkingLevel | undefined,
): Promise<void> {
  if (!session || !modelRuntime) throw new Error('Pi worker is not initialized');
  if (session.isStreaming || activeTask) {
    throw new Error('Cannot change models while a response is running');
  }
  const model = modelRuntime.getAvailableSnapshot().find(
    candidate => candidate.provider === provider && candidate.id === modelId,
  );
  if (!model) throw new Error(`Pi model is not available: ${provider}/${modelId}`);
  await session.setModel(model);
  if (thinkingLevel) session.setThinkingLevel(thinkingLevel);
  send({
    type: 'model',
    requestId,
    model: selectedModel(),
    thinkingLevel: session.thinkingLevel,
    error: null,
  });
}

async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (activeTask) activeTask.abortRequested = true;
    if (session) {
      await session.abort();
      publishNewUsage();
      session.dispose();
    }
    await modelRuntime?.settleCredentialWrites();
  } finally {
    process.exit(exitCode);
  }
}

async function fatal(error: unknown): Promise<void> {
  if (process.connected) {
    await new Promise<void>((resolve) => {
      process.send!({ type: 'fatal', error: errorMessage(error) } satisfies WorkerMessage, () => resolve());
    });
  }
  await shutdown(1);
}

async function handleCommand(command: ParentCommand): Promise<void> {
  if (shuttingDown) return;
  switch (command.type) {
    case 'initialize': await initialize(command.config); break;
    case 'run': await run(command); break;
    case 'abort':
      if (activeTask) activeTask.abortRequested = true;
      await session?.abort();
      break;
    case 'snapshot': snapshot(command.requestId); break;
    case 'set_model':
      try {
        await setModel(
          command.requestId,
          command.provider,
          command.modelId,
          command.thinkingLevel,
        );
      } catch (error) {
        send({
          type: 'model',
          requestId: command.requestId,
          model: selectedModel(),
          thinkingLevel: session?.thinkingLevel ?? null,
          error: errorMessage(error),
        });
      }
      break;
    case 'tool_response': {
      const pending = pendingToolRequests.get(command.requestId);
      if (pending) {
        if (command.ok) pending.resolve(command.data);
        else pending.reject(new Error(command.error ?? 'Scheduler tool request failed'));
      }
      break;
    }
    case 'shutdown': await shutdown(); break;
  }
}

process.on('message', (command: ParentCommand) => { void handleCommand(command).catch(fatal); });
process.on('disconnect', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
process.on('uncaughtException', (error) => { void fatal(error); });
process.on('unhandledRejection', (error) => { void fatal(error); });
