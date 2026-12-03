/**
 * Local opaque-box TypeScript contracts for Echora Section 11
 * (Native Multi-Coding Agent Integration: Pi / Codex / Claude Code / Antigravity).
 *
 * Intentionally decoupled from un-landed `src/domain.ts` and `desktop/contracts.ts`
 * exports so `npm run check` remains green throughout M1–M7.
 */

export type AgentHarnessId = 'pi' | 'codex' | 'claude-code' | 'antigravity';

export type HarnessAuthStatus =
  | 'authenticated'
  | 'unauthenticated'
  | 'unknown'
  | 'unavailable';

export interface HarnessCapabilities {
  streaming: boolean;
  resume: boolean;
  fork: boolean;
  images: boolean;
  embeddedResources: boolean;
  reasoningEffort: boolean;
  mcp: boolean;
  subagents: boolean;
  interactiveApprovals: boolean;
  userInput: boolean;
}

export interface HarnessRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number;
  resetsAt: string | number | null;
}

export interface HarnessRateLimits {
  limitId: string | null;
  limitName: string | null;
  primary: HarnessRateLimitWindow | null;
  secondary: HarnessRateLimitWindow | null;
  planType?: string | null;
}

export interface HarnessDescriptor {
  id: AgentHarnessId;
  displayName: string;
  installed: boolean;
  version: string | null;
  executablePath: string | null;
  authStatus: HarnessAuthStatus;
  capabilities: HarnessCapabilities;
  healthMessage?: string | null;
  checkedAt: string;
  account?: {
    email?: string | null;
    planType?: string | null;
    authMethod?: string | null;
    workspaceName?: string | null;
  } | null;
  rateLimits?: HarnessRateLimits | null;
}

export interface HarnessLoginResponse {
  harness: AgentHarnessId;
  status: 'started' | 'completed' | 'unsupported' | 'failed';
  authUrl?: string | null;
  deviceCode?: string | null;
  instructions?: string | null;
  message?: string | null;
}

export type SessionKind = 'orchestrator' | 'side_chat' | 'worker';

export interface SessionRecordV15 {
  id: string;
  title: string;
  kind: SessionKind;
  parentSessionId: string | null;
  cwd: string;
  harness: AgentHarnessId;
  externalSessionId: string | null;
  harnessConfig: Record<string, unknown> | null;
  sessionFile: string | null;
  model: { provider: string; modelId: string } | null;
  modelOverride: { provider: string; modelId: string } | null;
  thinkingLevel: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSnapshotV15 {
  session: SessionRecordV15;
  runtime: Record<string, unknown>;
  lastEventId: number;
}

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'aborted'
  | 'failed'
  | 'interrupted';

export interface TaskRecordV15 {
  id: string;
  sessionId: string;
  clientId: string;
  kind: 'prompt' | 'continue' | 'compact' | 'handoff';
  text: string;
  status: TaskStatus;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface EventRecordV15<T = Record<string, unknown>> {
  id: number;
  sessionId: string;
  taskId: string | null;
  type: string;
  data: T;
  createdAt: string;
}

export type ToolCategory =
  | 'read'
  | 'edit'
  | 'command'
  | 'search'
  | 'browser'
  | 'mcp'
  | 'subagent'
  | 'other';

export interface PlanStep {
  id?: string;
  step: string;
  status: 'pending' | 'in_progress' | 'inProgress' | 'completed';
  priority?: 'low' | 'medium' | 'high';
}

export interface InteractionOption {
  id?: string;
  label: string;
  description?: string;
  kind?: string;
}

export interface InteractionQuestion {
  id: string;
  header?: string;
  question: string;
  options?: InteractionOption[];
  multiSelect?: boolean;
  isSecret?: boolean;
}

export interface InteractionRequest {
  interactionId: string;
  sessionId: string;
  taskId?: string | null;
  harness: AgentHarnessId;
  kind: 'command_approval' | 'file_approval' | 'permission' | 'user_input' | 'elicitation';
  title: string;
  message?: string | null;
  command?: string | null;
  cwd?: string | null;
  toolName?: string | null;
  questions?: InteractionQuestion[];
  schema?: Record<string, unknown> | null;
  status: 'pending' | 'resolved' | 'cancelled' | 'expired';
  createdAt: string;
  resolvedAt?: string | null;
}

export interface InteractionResponseInput {
  clientId?: string;
  decision?: 'allow' | 'allow_session' | 'deny' | 'cancel';
  answers?: Record<string, string | string[]>;
  updatedInput?: Record<string, unknown>;
  reason?: string;
  deviceId?: string;
}

export interface NormalizedAgentEvent {
  harness: AgentHarnessId;
  category?: ToolCategory;
  patch?: string;
  parentToolCallId?: string | null;
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  delta?: string;
  thinking?: string;
  steps?: PlanStep[];
  interaction?: InteractionRequest;
  [key: string]: unknown;
}

export interface UsageTotals {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface HarnessUsageBreakdown extends UsageTotals {
  harness: AgentHarnessId;
}

export interface ModelUsageBreakdown extends UsageTotals {
  harness?: AgentHarnessId;
  provider: string;
  model: string;
}

export interface RoleUsageBreakdown extends UsageTotals {
  agentRole: string;
}

export interface UsageReportV15 {
  totals: UsageTotals;
  byHarness: HarnessUsageBreakdown[];
  byModel: ModelUsageBreakdown[];
  byRole: RoleUsageBreakdown[];
  bySession?: Array<UsageTotals & { sessionId: string; harness?: AgentHarnessId }>;
  byClient?: Array<UsageTotals & { clientId: string }>;
}

export interface ModelDescriptorV15 {
  harness: AgentHarnessId;
  provider: string;
  modelId: string;
  displayName?: string;
  effortLevels?: string[];
  defaultEffort?: string | null;
  supportsImages?: boolean;
  supportsReasoning?: boolean;
}

export interface ModelsResponseV15 {
  models: ModelDescriptorV15[];
  defaultModel: { provider: string; modelId: string; harness?: AgentHarnessId } | null;
  defaultThinkingLevel: string;
}

export type CustomResourceScope =
  | 'universal'
  | 'pi'
  | 'codex'
  | 'claude-code'
  | 'antigravity';

export interface CustomMcpKeyValueEntryV15 {
  key: string;
  value: string;
  secret: boolean;
  hasValue: boolean;
}

export interface McpServerConfigV15 {
  name: string;
  scope?: string;
  harness?: CustomResourceScope;
  transport: 'stdio' | 'http';
  command?: string | null;
  args?: string[];
  cwd?: string | null;
  env?: CustomMcpKeyValueEntryV15[];
  url?: string | null;
  headers?: CustomMcpKeyValueEntryV15[];
  enabled?: boolean;
  status?: string;
  tools?: Array<{ name: string; description?: string }>;
  toolCount?: number;
}

export interface CustomResourcesResponse {
  agentDir?: string;
  cwd?: string | null;
  skills: Array<{
    id?: string;
    name: string;
    description?: string;
    filePath: string;
    baseDir?: string;
    scope: string;
    harness?: CustomResourceScope;
    enabled: boolean;
    active?: boolean;
    editable: boolean;
  }>;
  mcpServers: McpServerConfigV15[];
  extensions?: Array<{
    id: string;
    name: string;
    harness?: CustomResourceScope;
    enabled: boolean;
    kind?: string;
  }>;
  promptTemplates?: Array<{
    name: string;
    filePath: string;
    scope: string;
  }>;
}

export interface BoardItemV15 {
  id: string;
  title: string;
  notes?: string | null;
  column: string;
  projectId?: string | null;
  sessionId?: string | null;
  worktreePath?: string | null;
  draftConfig?: {
    harness?: AgentHarnessId;
    environment?: string;
    [key: string]: unknown;
  } | null;
}

export interface ScheduleRecordV15 {
  id: string;
  mode: 'trigger' | 'new_session';
  prompt: string;
  harness?: AgentHarnessId | null;
  sessionId?: string | null;
  cwd?: string | null;
  status: string;
}

export interface WorktreeSummaryV15 {
  id: string;
  repoRoot: string;
  path: string;
  branch: string | null;
  head: string | null;
  baseRef: string | null;
  dirtyFileCount: number;
  ahead: number;
  behind: number;
  [key: string]: unknown;
}

export interface ParallelWorkerSummaryV15 {
  session: SessionRecordV15;
  worktree: WorktreeSummaryV15 | null;
  latestTask: TaskRecordV15 | null;
  running: boolean;
  summary: string | null;
}

export interface SpawnParallelWorkerResultV15 {
  worker: ParallelWorkerSummaryV15;
  task: TaskRecordV15;
  reusedWorktree: boolean;
}

export interface FakeMcpCallInstruction {
  tool: 'browser' | 'schedule' | 'worktree_worker' | string;
  arguments: Record<string, unknown>;
}

export interface FakeCliScenarioRule {
  id?: string;
  matchPrompt?: string;
  delayMs?: number;
  replyText?: string;
  thinkingText?: string;
  planSteps?: Array<{ step: string; status: 'pending' | 'inProgress' | 'completed' }>;
  requireCommandApproval?: {
    command: string;
    reason?: string;
  };
  requireFileApproval?: {
    path: string;
    oldText?: string;
    newText?: string;
    reason?: string;
  };
  requireUserInput?: {
    question: string;
    header?: string;
    options: Array<{ label: string; description?: string }>;
  };
  requireElicitation?: {
    message: string;
    schema: Record<string, unknown>;
  };
  subagent?: {
    toolName?: string;
    description: string;
    childToolName: string;
    childArgs: Record<string, unknown>;
    childReply: string;
  };
  mcpCall?: FakeMcpCallInstruction;
  exitCode?: number;
  emitInvalidJsonLine?: boolean;
  emitMalformedToolArgs?: boolean;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
    secondaryModel?: {
      model: string;
      inputTokens: number;
      outputTokens: number;
      costUsd?: number;
    };
  };
}

export interface FakeCliInvocationLog {
  cli: 'codex' | 'claude' | 'agy';
  timestamp: string;
  pid: number;
  cwd: string;
  argv: string[];
  mode: string;
  envSnapshot: Record<string, string | undefined>;
  mcpConfigs: unknown[];
  methods: string[];
  prompts: unknown[];
  mcpResults?: unknown[];
  interactions?: unknown[];
}
