import { z } from 'zod';

export interface ModelSelection {
  provider: string;
  modelId: string;
}

export const thinkingLevelSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export type PiThinkingLevel = z.infer<typeof thinkingLevelSchema>;
export type ThinkingLevel = PiThinkingLevel | (string & {});
export const thinkingLevelInputSchema = z.union([thinkingLevelSchema, z.string().trim().min(1).max(64)]);

export const agentHarnessIdSchema = z.enum(['pi', 'codex', 'claude-code', 'antigravity']);
export type AgentHarnessId = z.infer<typeof agentHarnessIdSchema>;

export const harnessAuthStatusSchema = z.enum(['authenticated', 'unauthenticated', 'unknown', 'unavailable']);
export type HarnessAuthStatus = z.infer<typeof harnessAuthStatusSchema>;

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

export interface HarnessAccountSummary {
  email?: string | null;
  planType?: string | null;
  authMethod?: string | null;
  workspaceName?: string | null;
}

export interface HarnessLoginMethodGuide {
  id: 'oauth' | 'device_code' | 'api_key' | 'cli';
  label: string;
  command?: string | null;
  envVars?: string[];
  description: string;
}

export interface HarnessLoginGuide {
  methods: HarnessLoginMethodGuide[];
  logoutCommand?: string | null;
}

export interface HarnessLoginResponse {
  harness: AgentHarnessId;
  status: 'started' | 'completed' | 'unsupported' | 'failed';
  authUrl?: string | null;
  deviceCode?: string | null;
  instructions?: string | null;
  message?: string | null;
  command?: string | null;
  guide?: HarnessLoginGuide;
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
  account?: HarnessAccountSummary | null;
  rateLimits?: HarnessRateLimits | null;
  loginGuide?: HarnessLoginGuide | null;
}

export const agentToolCategorySchema = z.enum([
  'read',
  'edit',
  'command',
  'search',
  'browser',
  'mcp',
  'subagent',
  'other',
]);
export type AgentToolCategory = z.infer<typeof agentToolCategorySchema>;

export const agentPlanStepSchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed', 'skipped', 'cancelled']),
  detail: z.string().optional(),
}).strict();
export type AgentPlanStep = z.infer<typeof agentPlanStepSchema>;

export const agentInteractionKindSchema = z.enum(['approval', 'user_input', 'elicitation']);
export type AgentInteractionKind = z.infer<typeof agentInteractionKindSchema>;

export const agentInteractionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
}).strict();
export type AgentInteractionOption = z.infer<typeof agentInteractionOptionSchema>;

export const agentInteractionQuestionSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  header: z.string().optional(),
  options: z.array(agentInteractionOptionSchema).optional(),
  multiSelect: z.boolean().optional(),
  secret: z.boolean().optional(),
  allowFreeText: z.boolean().optional(),
  defaultValue: z.string().optional(),
}).strict();
export type AgentInteractionQuestion = z.infer<typeof agentInteractionQuestionSchema>;

export const agentInteractionResponseSchema = z.object({
  clientId: z.string().min(1).max(200).optional(),
  decision: z.enum(['allow', 'allow_session', 'deny', 'cancel']).optional(),
  answers: z.record(z.string().min(1).max(200), z.union([z.string(), z.array(z.string())])).optional(),
  updatedInput: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().max(4000).optional(),
  deviceId: z.string().min(1).max(200).optional(),
}).strict().refine(
  d => d.decision !== undefined || d.answers !== undefined || d.updatedInput !== undefined,
  'Interaction response requires decision, answers, or updatedInput',
);
export type AgentInteractionResponse = z.infer<typeof agentInteractionResponseSchema>;

export interface ModelOption extends ModelSelection {
  name: string;
  displayName?: string;
  harness?: AgentHarnessId;
  reasoning: boolean;
  supportsReasoning?: boolean;
  thinkingLevels: ThinkingLevel[];
  effortLevels?: ThinkingLevel[];
  defaultEffort?: ThinkingLevel | null;
  input: Array<'text' | 'image'>;
  supportsImages?: boolean;
  isDefault?: boolean;
}

export interface HarnessModelCatalogGroup {
  models: ModelOption[];
  defaultModel: (ModelSelection & { harness?: AgentHarnessId }) | null;
  defaultThinkingLevel: ThinkingLevel;
}

export interface ModelCatalog {
  models: ModelOption[];
  byHarness?: Partial<Record<AgentHarnessId, HarnessModelCatalogGroup>>;
  defaultModel: (ModelSelection & { harness?: AgentHarnessId }) | null;
  defaultThinkingLevel: ThinkingLevel;
}

/** Used by both the HTTP boundary and direct worker callers when a continue task has no text. */
export const defaultContinuePrompt = '请继续上一次未完成的工作。';

export interface SessionRecord {
  id: string;
  title: string;
  kind: 'orchestrator' | 'side_chat' | 'worker';
  parentSessionId: string | null;
  cwd: string;
  sessionFile: string | null;
  model: ModelSelection | null;
  modelOverride: ModelSelection | null;
  thinkingLevel: ThinkingLevel | null;
  projectId?: string | null;
  worktreeId?: string | null;
  harness?: AgentHarnessId;
  externalSessionId?: string | null;
  harnessConfig?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface TerminalRecord {
  id: string;
  sessionId: string;
  command: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  exitCode: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type TaskKind = 'prompt' | 'continue' | 'compact';
export type TaskStatus = 'queued' | 'running' | 'completed' | 'aborted' | 'failed' | 'interrupted';

export interface TaskRecord {
  id: string;
  sessionId: string;
  clientId: string;
  kind: TaskKind;
  text: string;
  status: TaskStatus;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface TaskImage {
  type: 'image';
  data: string;
  mimeType: string;
}

export type TaskSummary = Pick<TaskRecord,
  'id' | 'sessionId' | 'kind' | 'status' | 'error' | 'createdAt' | 'finishedAt'
> & { title: string };

export interface EventRecord {
  id: number;
  sessionId: string;
  taskId: string | null;
  type: string;
  data: unknown;
  createdAt: string;
}

export const usageAgentRoleSchema = z.enum(['orchestrator', 'worker', 'side_chat', 'scheduled']);
export type UsageAgentRole = z.infer<typeof usageAgentRoleSchema>;

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface UsageRecord extends UsageTotals {
  requestId: string;
  sessionId: string;
  taskId: string;
  clientId: string;
  provider: string;
  model: string;
  createdAt: string;
  harness?: AgentHarnessId;
  deviceId?: string;
  deviceName?: string;
  agentRole?: UsageAgentRole;
  rootSessionId?: string | null;
  scheduleId?: string | null;
}

export interface UsageQuery {
  clientId: string;
  from?: string;
  to?: string;
}

export interface UsageSummary extends UsageTotals {
  provider: string;
  model: string;
  requests: number;
}

export interface UsageReportQuery {
  clientId?: string;
  from?: string;
  to?: string;
  deviceId?: string;
  agentRole?: UsageAgentRole;
  harness?: AgentHarnessId;
}

export interface UsageTotalsWithRequests extends UsageTotals {
  requests: number;
}

export interface UsageHarnessBreakdown extends UsageTotalsWithRequests {
  harness: AgentHarnessId;
}

export interface UsageRoleBreakdown extends UsageTotalsWithRequests {
  agentRole: UsageAgentRole;
}

export interface UsageDeviceBreakdown extends UsageTotalsWithRequests {
  deviceId: string;
  deviceName: string;
}

export interface UsageClientBreakdown extends UsageTotalsWithRequests {
  clientId: string;
  sessions: number;
  devices: string[];
  roles: UsageAgentRole[];
  lastUsedAt: string | null;
}

export interface UsageSessionBreakdown extends UsageTotalsWithRequests {
  rootSessionId: string;
  title: string;
  clientIds: string[];
  devices: string[];
  roles: UsageAgentRole[];
  lastUsedAt: string | null;
  crossClient: boolean;
  multiAgent: boolean;
}

export interface UsageDeviceFetchStatus {
  deviceId: string;
  deviceName: string;
  connected: boolean;
  error: string | null;
}

export interface UsageReport {
  totals: UsageTotalsWithRequests;
  byModel: UsageSummary[];
  byHarness?: UsageHarnessBreakdown[];
  byRole: UsageRoleBreakdown[];
  byDevice: UsageDeviceBreakdown[];
  byClient: UsageClientBreakdown[];
  bySession: UsageSessionBreakdown[];
  availableClients: string[];
  availableDevices: Array<{ id: string; name: string }>;
  deviceStatuses?: UsageDeviceFetchStatus[];
}

export type AccountAuthMethod = 'oauth' | 'api_key' | 'environment';
export type AccountProfileStatus = 'connected' | 'expired' | 'signed_out' | 'environment';

export interface DeviceDescriptor {
  id: string;
  name: string;
  platform: string;
  mode: 'local' | 'device';
}

export type AccountDeviceDescriptor = DeviceDescriptor;

export interface AccountProfileSummary {
  id: string;
  providerId: string;
  providerName: string;
  name: string;
  authType: AccountAuthMethod;
  isSubscription: boolean;
  deviceId: string;
  deviceName: string;
  status: AccountProfileStatus;
  activeForProvider: boolean;
  isDefaultProvider: boolean;
  email: string | null;
  plan: string | null;
  accountHint: string | null;
  expiresAt: number | null;
  updatedAt: string | null;
  removable: boolean;
}

export interface ProviderCatalogEntry {
  id: string;
  name: string;
  supportsOAuth: boolean;
  oauthLabel: string | null;
  oauthIsSubscription: boolean;
  supportsApiKey: boolean;
  apiKeyLabel: string | null;
  modelCount: number;
  configured: boolean;
  activeAuthType: AccountAuthMethod | null;
  isDefaultProvider: boolean;
}

export interface AccountLoginTarget {
  providerId: string;
  providerName: string;
  profileId: string | null;
  profileName: string | null;
}

export interface AccountPromptOption {
  id: string;
  label: string;
  description?: string;
}

export interface AccountPrompt {
  id: string;
  message: string;
  placeholder: string;
  kind?: 'manual_code' | 'text' | 'secret' | 'select';
  options?: AccountPromptOption[];
}

export type AccountChallenge =
  | { kind: 'url'; url: string; instructions?: string }
  | { kind: 'device_code'; url: string; code: string };

export type AccountLogin =
  | { phase: 'idle' | 'completed' | 'cancelled' }
  | {
      phase: 'pending';
      id: string;
      challenge: AccountChallenge | null;
      prompt: AccountPrompt | null;
      progress: string | null;
    }
  | { phase: 'failed'; error: string };

export interface AccountSnapshot {
  login: AccountLogin;
  device: AccountDeviceDescriptor;
  defaultProvider: string | null;
  defaultModel: string | null;
  loginTarget: AccountLoginTarget | null;
  profiles: AccountProfileSummary[];
  providers: ProviderCatalogEntry[];
}

export interface GitHubActor {
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface GitHubLabel {
  name: string;
  color: string | null;
}

export interface GitHubCheck {
  name: string;
  status: 'success' | 'failure' | 'pending' | 'neutral' | 'skipped';
  url: string | null;
}

export interface GitHubComment {
  id: string;
  author: GitHubActor | null;
  body: string;
  createdAt: string;
  updatedAt: string | null;
  url: string | null;
  kind: 'comment' | 'review';
  path: string | null;
  line: number | null;
  reviewState: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | null;
  threadId: string | null;
  isResolved: boolean | null;
}

export interface GitHubCommit {
  oid: string;
  headline: string;
  author: string | null;
  committedDate: string;
}

export interface GitHubChangedFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface PullRequestStackEntry {
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
}

export interface PullRequestStack {
  position: number;
  size: number;
  baseBranch: string;
  entries: PullRequestStackEntry[];
}

export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  author: string | null;
  createdAt: string;
  updatedAt: string;
  headRefName: string;
  baseRefName: string;
  headRefOid?: string | null;
  stack?: PullRequestStack;
}

export type PullRequestMergeMethod = 'merge' | 'squash' | 'rebase';
export type PullRequestAction = 'merge' | 'ready' | 'draft' | 'close' | 'reopen';
export type PullRequestReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

export interface PullRequestDetail extends PullRequestSummary {
  kind: 'pullRequest';
  repository: string;
  actor: GitHubActor | null;
  commentCount: number;
  body: string;
  closedAt: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  mergeStateStatus: string | null;
  mergeMethods: PullRequestMergeMethod[];
  labels: GitHubLabel[];
  assignees: GitHubActor[];
  reviewers: GitHubActor[];
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  checks: GitHubCheck[];
  commits: GitHubCommit[];
  comments: GitHubComment[];
  commentsIncomplete?: boolean;
  stackMetadataIncomplete?: boolean;
  files: GitHubChangedFile[];
  source?: 'api' | 'gh';
  syncedAt?: string;
}

export interface GitHubIssueSummary {
  kind: 'issue';
  repository: string;
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED';
  stateReason?: 'COMPLETED' | 'NOT_PLANNED' | 'REOPENED' | null;
  author: GitHubActor | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  labels: GitHubLabel[];
  assignees: GitHubActor[];
  commentCount: number;
  viewerInvolved?: boolean;
  viewerReviewRequested?: boolean;
  viewerAuthored?: boolean;
  viewerAssigned?: boolean;
}

export interface GitHubIssueDetail extends GitHubIssueSummary {
  body: string;
  comments: GitHubComment[];
  source?: 'api' | 'gh';
  syncedAt?: string;
}

export type PullRequestListItem = PullRequestSummary & {
  kind: 'pullRequest';
  repository: string;
  actor: GitHubActor | null;
  labels: GitHubLabel[];
  commentCount: number;
  viewerInvolved?: boolean;
  viewerReviewRequested?: boolean;
  viewerAuthored?: boolean;
  viewerAssigned?: boolean;
};

export type GitHubInboxItem =
  | (Omit<GitHubIssueSummary, 'kind'> & { kind: 'issue' })
  | PullRequestListItem;

export type GitHubInboxList =
  | {
      status: 'ready';
      repository: string;
      viewer: string | null;
      items: GitHubInboxItem[];
      warnings?: string[];
      truncated?: string[];
      source?: 'api' | 'gh';
      syncedAt?: string;
    }
  | { status: 'unavailable'; reason: 'not-repository' | 'no-origin' };

export interface PullRequestDiff {
  repository: string;
  patch: string;
  truncated: boolean;
}

export type GitHubTransportPreference = 'auto' | 'api' | 'gh';

export interface GitHubHostAccount {
  host: string;
  source: 'token' | 'env' | 'gh' | 'none';
  hasStoredToken: boolean;
  login: string | null;
  name: string | null;
  avatarUrl: string | null;
  label: string | null;
  scopes: string[];
  updatedAt: string | null;
  error: string | null;
}

export interface GitHubAccountsSnapshot {
  transport: GitHubTransportPreference;
  autoRefreshSeconds: number;
  hosts: GitHubHostAccount[];
}

export type GitHubLifecycleStage =
  | 'linked'
  | 'in_progress'
  | 'failed'
  | 'changes_ready'
  | 'pr_draft'
  | 'checks_pending'
  | 'checks_failed'
  | 'ready_to_merge'
  | 'merged'
  | 'closed';

export interface GitHubChecksSummary {
  total: number;
  success: number;
  failure: number;
  pending: number;
  neutral: number;
  skipped: number;
  items: GitHubCheck[];
}

export type GitHubLinkSource = 'manual' | 'handoff' | 'branch' | 'closing_reference';

export interface GitHubSessionLinkRecord {
  id: string;
  sessionId: string | null;
  worktreeId?: string | null;
  repository: string;
  host: string;
  issueNumber: number | null;
  issueTitle: string | null;
  issueUrl: string | null;
  issueState: 'OPEN' | 'CLOSED' | null;
  prNumber: number | null;
  prTitle: string | null;
  prUrl: string | null;
  prState: 'OPEN' | 'CLOSED' | 'MERGED' | null;
  prIsDraft: boolean;
  prHeadRef: string | null;
  prBaseRef: string | null;
  prHeadOid: string | null;
  prMergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  prReviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  checksSummary: GitHubChecksSummary | null;
  commentCount: number;
  commitCount: number;
  linkSource: GitHubLinkSource;
  createdAt: string;
  updatedAt: string;
  syncedAt: string | null;
}

export interface GitHubLifecycleItem extends GitHubSessionLinkRecord {
  sessionTitle: string;
  sessionKind: SessionRecord['kind'] | null;
  sessionCwd: string;
  branch: string | null;
  dirtyFileCount: number;
  taskStatus: TaskStatus | null;
  taskTitle: string | null;
  stage: GitHubLifecycleStage;
}

export interface SessionEnvironmentSnapshot {
  sessionId: string;
  device: DeviceDescriptor;
  cwd: string;
  git: {
    isRepository: boolean;
    rootPath: string | null;
    currentBranch: string | null;
    dirtyFileCount: number;
  };
  repository: { host: string; label: string; url: string } | null;
  links: GitHubLifecycleItem[];
  syncedAt: string;
}

const imagePointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
}).strict();
export type ImagePoint = z.infer<typeof imagePointSchema>;

const imageShapeSchema = z.enum([
  'line',
  'arrow',
  'rectangle',
  'ellipse',
  'triangle',
  'diamond',
  'star',
  'heart',
]);

export const imageAnnotationSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.string().min(1).max(200),
    kind: z.literal('stroke'),
    color: z.string().min(1).max(64),
    width: z.number().finite().positive().max(2000),
    points: z.array(imagePointSchema).min(1).max(50_000),
  }).strict(),
  z.object({
    id: z.string().min(1).max(200),
    kind: z.literal('text'),
    color: z.string().min(1).max(64),
    width: z.number().finite().positive().max(2000),
    x: z.number().finite(),
    y: z.number().finite(),
    text: z.string().min(1).max(10_000),
  }).strict(),
  z.object({
    id: z.string().min(1).max(200),
    kind: z.literal('shape'),
    color: z.string().min(1).max(64),
    width: z.number().finite().positive().max(2000),
    shape: imageShapeSchema,
    start: imagePointSchema,
    end: imagePointSchema,
  }).strict(),
]);
export type ImageAnnotation = z.infer<typeof imageAnnotationSchema>;

export const imageCommentSchema = z.object({
  id: z.string().min(1).max(200),
  x: z.number().finite(),
  y: z.number().finite(),
  text: z.string().min(1).max(10_000),
}).strict();
export type ImageComment = z.infer<typeof imageCommentSchema>;

export const imageDeviceMetadataSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(500),
  platform: z.string().min(1).max(100),
  mode: z.enum(['local', 'device']),
}).strict();
export type ImageDeviceMetadata = z.infer<typeof imageDeviceMetadataSchema>;

export const imageWorktreeMetadataSchema = z.object({
  isWorktree: z.boolean(),
  rootPath: z.string().min(1).max(32_768).nullable(),
  mainRepositoryPath: z.string().min(1).max(32_768).nullable(),
  branch: z.string().min(1).max(1024).nullable(),
}).strict();
export type ImageWorktreeMetadata = z.infer<typeof imageWorktreeMetadataSchema>;

export const imageSourceOriginSchema = z.enum([
  'workspace',
  'mention',
  'attachment',
  'browser',
  'message',
  'markdown',
]);

const imageSourceMetadataSchema = z.object({
  origin: imageSourceOriginSchema,
  device: imageDeviceMetadataSchema,
  cwd: z.string().max(32_768).nullable(),
  worktree: imageWorktreeMetadataSchema.nullable(),
  path: z.string().max(32_768).nullable(),
  sourceUrl: z.string().max(32_768).nullable(),
}).strict();
export type ImageSourceMetadata = z.infer<typeof imageSourceMetadataSchema>;

export const fileReferenceSchema = z.object({
  path: z.string().min(1).max(32_768),
  content: z.string().max(1_000_000),
  kind: z.enum(['text', 'image', 'snippet']).optional(),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
  language: z.string().max(64).optional(),
  label: z.string().max(500).optional(),
  deviceId: z.string().max(200).optional(),
  worktree: z.string().max(32_768).optional(),
  mimeType: z.string().max(200).optional(),
  assetId: z.string().max(200).optional(),
  metadata: imageSourceMetadataSchema.optional(),
}).strict();

export interface ImageAssetSummary {
  id: string;
  lookupKey: string | null;
  sessionId: string | null;
  name: string;
  originalMimeType: string;
  compositeMimeType: string;
  annotations: ImageAnnotation[];
  comments: ImageComment[];
  metadata: ImageSourceMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface ImageAssetDetail extends ImageAssetSummary {
  originalDataUrl: string;
  compositeDataUrl: string;
}

export interface SessionImagesSnapshot {
  assets: Array<ImageAssetSummary & { compositeDataUrl?: string }>;
  taskImages: Array<{ taskId: string; ordinal: number; assetId: string }>;
}

export type SlashCommandKind = 'builtin' | 'skill' | 'prompt' | 'extension';
export type SlashCommandScope = 'builtin' | 'user' | 'project' | 'extension' | 'package' | 'unknown';

export interface SlashCommandEntry {
  name: string;
  invocation: string;
  title: string;
  description: string;
  kind: SlashCommandKind;
  source: SlashCommandScope;
  sourceLabel: string;
  harness?: AgentHarnessId;
  argumentHint?: string;
  filePath?: string;
  skillName?: string;
}

export interface SlashCommandSkill {
  name: string;
  description: string;
  filePath: string;
  source: SlashCommandScope;
  sourceLabel: string;
  harness?: AgentHarnessId;
  disableModelInvocation?: boolean;
}

export interface SlashCommandCatalog {
  cwd: string;
  sessionId: string | null;
  harness?: AgentHarnessId;
  commands: SlashCommandEntry[];
  skills: SlashCommandSkill[];
  diagnostics: Array<{ message: string; path?: string }>;
}

export interface WorkspaceWorktreeEntry {
  path: string;
  branch: string | null;
  head: string | null;
  isMain: boolean;
  isCurrent: boolean;
}

export const scheduledTaskModeSchema = z.enum(['trigger', 'new_session']);
export type ScheduledTaskMode = z.infer<typeof scheduledTaskModeSchema>;

export const scheduledTaskSourceSchema = z.enum(['user', 'agent']);
export type ScheduledTaskSource = z.infer<typeof scheduledTaskSourceSchema>;

export const scheduledTaskStatusSchema = z.enum(['active', 'paused', 'completed', 'error']);
export type ScheduledTaskStatus = z.infer<typeof scheduledTaskStatusSchema>;

const scheduledRunTriggerKindSchema = z.enum(['scheduled', 'manual']);
export type ScheduledRunTriggerKind = z.infer<typeof scheduledRunTriggerKindSchema>;

const scheduledRunStatusSchema = z.enum(['running', 'completed', 'failed', 'aborted', 'interrupted']);
export type ScheduledRunStatus = z.infer<typeof scheduledRunStatusSchema>;

export const scheduleRuleSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('once'),
    runAt: z.iso.datetime({ offset: true }),
  }).strict(),
  z.object({
    kind: z.literal('delay'),
    delaySeconds: z.number().int().min(1).max(365 * 24 * 3600),
    runAt: z.iso.datetime({ offset: true }).optional(),
  }).strict(),
  z.object({
    kind: z.literal('interval'),
    intervalSeconds: z.number().int().min(1).max(365 * 24 * 3600),
  }).strict(),
  z.object({
    kind: z.literal('daily'),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }).strict(),
  z.object({
    kind: z.literal('weekly'),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }).strict(),
  z.object({
    kind: z.literal('monthly'),
    dayOfMonth: z.number().int().min(1).max(31),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }).strict(),
  z.object({
    kind: z.literal('cron'),
    expression: z.string().trim().min(1).max(200),
  }).strict(),
]);
export type ScheduleRule = z.infer<typeof scheduleRuleSchema>;

export interface ScheduledTaskRunLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface ScheduledTaskRecord {
  id: string;
  title: string;
  mode: ScheduledTaskMode;
  source: ScheduledTaskSource;
  createdBySessionId: string | null;
  clientId: string;
  sessionId: string | null;
  projectId: string | null;
  projectName: string | null;
  initialContext: string | null;
  deviceId: string;
  deviceName: string;
  cwd: string | null;
  workspaceMode: 'local' | 'worktree';
  worktreeBaseRef: string | null;
  model: ModelSelection | null;
  thinkingLevel: ThinkingLevel | null;
  harness?: AgentHarnessId | null;
  prompt: string;
  rule: ScheduleRule;
  naturalLanguage: string | null;
  timezone: string;
  status: ScheduledTaskStatus;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: ScheduledRunStatus | null;
  lastRunId: string | null;
  lastSessionId: string | null;
  lastError: string | null;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledTaskRunRecord {
  id: string;
  scheduleId: string;
  triggerKind: ScheduledRunTriggerKind;
  status: ScheduledRunStatus;
  sessionId: string | null;
  taskId: string | null;
  cwd: string | null;
  branch: string | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  summary: string | null;
  logs: ScheduledTaskRunLogEntry[];
}

export interface ScheduledNotificationRecord {
  id: string;
  scheduleId: string;
  runId: string;
  scheduleTitle: string;
  mode: ScheduledTaskMode;
  sessionId: string | null;
  taskId: string | null;
  status: Exclude<ScheduledRunStatus, 'running'>;
  summary: string | null;
  error: string | null;
  deviceId: string;
  deviceName: string;
  createdAt: string;
  readAt: string | null;
}

export interface ScheduleStreamEvent {
  id: number;
  type:
    | 'schedule.created'
    | 'schedule.updated'
    | 'schedule.deleted'
    | 'schedule.run_started'
    | 'schedule.run_updated'
    | 'schedule.run_completed'
    | 'schedule.run_failed'
    | 'schedule.notification';
  data: unknown;
  createdAt: string;
}

export interface ParsedSchedulePreview {
  rule: ScheduleRule;
  timezone: string;
  description: string;
  nextRunAt: string | null;
  upcomingRuns: string[];
}

export type WorktreeDeviceDescriptor = DeviceDescriptor;

export interface WorktreeDeviceConfig {
  deviceId: string;
  deviceName: string;
  platform: string;
  mode: 'local' | 'device';
  defaultRoot: string;
  configuredRoot: string | null;
  branchPrefix: string;
  updatedAt: string | null;
}

export interface WorktreeGitRef {
  name: string;
  kind: 'branch' | 'remote' | 'tag' | 'commit';
  commit: string;
  subject?: string;
  date?: string;
  isCurrent?: boolean;
}

export interface WorktreeRefsSnapshot {
  repoRoot: string;
  currentBranch: string | null;
  headCommit: string | null;
  branches: WorktreeGitRef[];
  remoteBranches: WorktreeGitRef[];
  commits: WorktreeGitRef[];
}

export interface WorktreeChangeEntry {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface WorktreeSessionLink {
  sessionId: string;
  title: string;
  kind: SessionRecord['kind'];
  harness?: AgentHarnessId;
  parentSessionId: string | null;
  taskStatus: TaskStatus | null;
  taskTitle: string | null;
  activeTaskId: string | null;
  updatedAt: string;
}

export type WorktreeRecordStatus = 'active' | 'merged' | 'removed';

export interface WorktreeRecord {
  id: string;
  deviceId: string;
  repoRoot: string;
  path: string;
  branch: string | null;
  baseRef: string | null;
  baseCommit: string | null;
  title: string | null;
  projectId: string | null;
  retained: boolean;
  status: WorktreeRecordStatus;
  createdAt: string;
  updatedAt: string;
}

export interface WorktreeSummary {
  id: string;
  device: WorktreeDeviceDescriptor;
  repoRoot: string;
  repoLabel: string;
  path: string;
  branch: string | null;
  head: string | null;
  headSubject: string | null;
  baseRef: string | null;
  baseCommit: string | null;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
  retained: boolean;
  projectId: string | null;
  title: string | null;
  dirtyFileCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  ahead: number;
  behind: number;
  changes: WorktreeChangeEntry[];
  sessions: WorktreeSessionLink[];
  createdAt: string | null;
  updatedAt: string | null;
}

export interface WorktreeCreateResult {
  worktree: WorktreeSummary;
  reused: boolean;
}

export type WorktreeDiffScope = 'uncommitted' | 'unstaged' | 'staged' | 'base';

export interface WorktreeDiffResult {
  path: string;
  branch: string | null;
  scope: WorktreeDiffScope;
  baseRef: string | null;
  diff: string;
  changes: WorktreeChangeEntry[];
}

export interface WorktreeCommitResult {
  path: string;
  branch: string | null;
  commitSha: string;
  subject: string;
  committedFiles: number;
}

export type WorktreeMergeStrategy = 'merge' | 'squash' | 'rebase' | 'ff-only';

export interface WorktreeMergeResult {
  repoRoot: string;
  sourcePath: string;
  sourceBranch: string;
  targetBranch: string;
  strategy: WorktreeMergeStrategy;
  commitSha: string;
  removedWorktree: boolean;
  deletedBranch: boolean;
}

export interface WorktreeRemoveResult {
  path: string;
  branch: string | null;
  removed: boolean;
  deletedBranch: boolean;
}

export const worktreeSyncStrategySchema = z.enum(['commit', 'patch']);
export type WorktreeSyncStrategy = z.infer<typeof worktreeSyncStrategySchema>;

export interface WorktreeSyncUntrackedFile {
  path: string;
  contentBase64: string;
}

export interface WorktreeSyncExportPayload {
  strategy: WorktreeSyncStrategy;
  sourceDevice: WorktreeDeviceDescriptor;
  repoRoot: string;
  repoLabel: string;
  worktreePath: string;
  branch: string | null;
  baseRef: string | null;
  baseCommit: string;
  headCommit: string;
  headSubject: string | null;
  dirty: boolean;
  bundleBase64: string | null;
  bundleRef: string | null;
  patch: string | null;
  untrackedFiles: WorktreeSyncUntrackedFile[];
  createdAt: string;
}

export interface WorktreeSyncImportResult {
  targetDevice: WorktreeDeviceDescriptor;
  strategy: WorktreeSyncStrategy;
  worktree: WorktreeSummary;
  expectedCommit: string;
  syncedCommit: string;
  exactCommitMatch: boolean;
  appliedPatch: boolean;
  appliedUntrackedCount: number;
}

export interface WorktreeVerificationResult {
  device: WorktreeDeviceDescriptor;
  worktreePath: string;
  branch: string | null;
  commitSha: string;
  command: string;
  status: 'passed' | 'failed' | 'timed_out';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  startedAt: string;
  finishedAt: string;
}

export interface WorktreeSyncRecord {
  id: string;
  strategy: WorktreeSyncStrategy;
  sourceDeviceId: string;
  sourceDeviceName: string;
  sourcePlatform: string;
  sourcePath: string;
  sourceBranch: string | null;
  sourceCommit: string;
  targetDeviceId: string;
  targetDeviceName: string;
  targetPlatform: string;
  targetRepoRoot: string;
  targetPath: string;
  targetBranch: string | null;
  targetCommit: string;
  exactCommitMatch: boolean;
  verifyCommand: string | null;
  verifyStatus: 'none' | 'passed' | 'failed' | 'timed_out';
  verifyExitCode: number | null;
  verifyStdout: string | null;
  verifyStderr: string | null;
  status: 'synced' | 'verified' | 'failed';
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface ParallelWorkerSummary {
  session: SessionRecord;
  worktree: WorktreeSummary | null;
  latestTask: TaskRecord | null;
  running: boolean;
  summary: string | null;
}

export interface RemoteDeviceSummary {
  id: string;
  name: string;
  platform: string;
  mode: 'local' | 'device';
  url?: string;
  permission: 'allow' | 'deny';
  connected: boolean;
  defaultWorktreeRoot: string | null;
  repoRoots: Record<string, string>;
}

export const customResourceScopeSchema = z.enum(['global', 'project']);
export type CustomResourceScope = z.infer<typeof customResourceScopeSchema>;

export const customHarnessScopeSchema = z.enum(['universal', 'pi', 'codex', 'claude-code', 'antigravity']);
export type CustomHarnessScope = z.infer<typeof customHarnessScopeSchema>;

export const customMcpExposureSchema = z.enum(['codemode', 'deferred', 'direct', 'hidden']);
export type CustomMcpExposure = z.infer<typeof customMcpExposureSchema>;

export const customMcpTransportSchema = z.enum(['stdio', 'http']);
export type CustomMcpTransport = z.infer<typeof customMcpTransportSchema>;

export type CustomMcpConnectionStatus =
  | 'unknown'
  | 'connected'
  | 'disconnected'
  | 'needs-auth'
  | 'failed'
  | 'disabled';

export type CustomDeviceDescriptor = DeviceDescriptor;

export interface CustomSkillItem {
  id: string;
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  scope: CustomResourceScope;
  harness?: CustomHarnessScope;
  syncedHarnesses?: AgentHarnessId[];
  symlinkTarget?: string | null;
  origin: 'auto' | 'local' | 'git' | 'package';
  source: string;
  enabled: boolean;
  active: boolean;
  editable: boolean;
  updatable: boolean;
  removable: boolean;
  disableModelInvocation: boolean;
  updatedAt: string | null;
}

export interface CustomSkillContent {
  filePath: string;
  name: string;
  scope: CustomResourceScope;
  content: string;
  editable: boolean;
}

export interface CustomMcpKeyValueEntry {
  key: string;
  value: string;
  secret: boolean;
  hasValue: boolean;
}

export interface CustomMcpToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface CustomMcpServerItem {
  name: string;
  scope: CustomResourceScope;
  harness?: CustomHarnessScope;
  syncedHarnesses?: AgentHarnessId[];
  editable?: boolean;
  removable?: boolean;
  hasProjectOverride: boolean;
  transport: CustomMcpTransport;
  enabled: boolean;
  exposure: CustomMcpExposure;
  description: string | null;
  timeout: number | null;
  command: string | null;
  args: string[];
  cwd: string | null;
  env: CustomMcpKeyValueEntry[];
  url: string | null;
  headers: CustomMcpKeyValueEntry[];
  configPath: string;
  status: CustomMcpConnectionStatus;
  lastError: string | null;
  lastCheckedAt: string | null;
  latencyMs: number | null;
  serverVersion: string | null;
  instructions: string | null;
  hasResources: boolean;
  tools: CustomMcpToolInfo[];
}

export interface CustomMcpTestResult {
  name: string;
  scope: CustomResourceScope;
  harness?: CustomHarnessScope;
  status: Exclude<CustomMcpConnectionStatus, 'unknown' | 'disabled'>;
  latencyMs: number;
  serverName: string | null;
  serverVersion: string | null;
  instructions: string | null;
  hasResources: boolean;
  tools: CustomMcpToolInfo[];
  error: string | null;
  checkedAt: string;
}

export interface CustomExtensionToolInfo {
  name: string;
  label?: string;
  description: string;
}

export interface CustomExtensionCommandInfo {
  name: string;
  description: string;
}

export interface CustomExtensionItem {
  id: string;
  name: string;
  description: string;
  path: string;
  source: string;
  kind: 'npm' | 'git' | 'local' | 'auto' | 'plugin' | 'hook' | 'rule';
  scope: CustomResourceScope;
  harness?: CustomHarnessScope;
  editable?: boolean;
  enabled: boolean;
  active: boolean;
  loadError: string | null;
  version: string | null;
  updatable: boolean;
  removable: boolean;
  packageSource: string | null;
  tools: CustomExtensionToolInfo[];
  commands: CustomExtensionCommandInfo[];
}

export interface CustomPromptTemplateItem {
  id: string;
  name: string;
  description: string;
  filePath: string;
  scope: CustomResourceScope;
  enabled: boolean;
  active: boolean;
  editable: boolean;
  removable: boolean;
}

export interface CustomDiagnosticItem {
  category: 'skills' | 'mcp' | 'extensions' | 'prompts' | 'plugins' | 'hooks';
  message: string;
  path?: string;
}

export interface CustomResourcesSnapshot {
  device: CustomDeviceDescriptor;
  agentDir: string;
  cwd: string | null;
  skills: CustomSkillItem[];
  mcpServers: CustomMcpServerItem[];
  extensions: CustomExtensionItem[];
  promptTemplates: CustomPromptTemplateItem[];
  diagnostics: CustomDiagnosticItem[];
  refreshedAt: string;
}

export const boardColumnSchema = z.enum(['draft', 'in_progress', 'needs_attention', 'in_review', 'done']);
export type BoardColumn = z.infer<typeof boardColumnSchema>;

export const boardPrioritySchema = z.enum(['none', 'low', 'medium', 'high', 'urgent']);
export type BoardPriority = z.infer<typeof boardPrioritySchema>;

export const boardGitHubSourceSchema = z.object({
  host: z.string().min(1).max(253),
  owner: z.string().min(1).max(200),
  repo: z.string().min(1).max(200),
  kind: z.enum(['issue', 'pull_request']),
  number: z.number().int().positive(),
  url: z.string().min(1).max(2048),
  state: z.enum(['open', 'closed', 'merged']),
  author: z.string().max(200).nullable().optional(),
  labels: z.array(z.string().max(200)).max(100).optional(),
  draft: z.boolean().optional(),
  headBranch: z.string().max(500).nullable().optional(),
  baseBranch: z.string().max(500).nullable().optional(),
  bodyPreview: z.string().max(4000).nullable().optional(),
  updatedAt: z.number().finite().nullable().optional(),
}).strict();

export type BoardGitHubSource = z.infer<typeof boardGitHubSourceSchema>;

export function formatBoardGitHubSourceKey(
  source: Pick<BoardGitHubSource, 'host' | 'owner' | 'repo' | 'kind' | 'number'>,
): string {
  return `${source.host.trim().toLowerCase()}/${source.owner.trim().toLowerCase()}/${source.repo.trim().toLowerCase()}#${source.kind}:${source.number}`;
}

export interface BoardGitHubSyncRepoResult {
  cwd: string;
  projectId: string | null;
  status: 'ok' | 'unauthenticated' | 'not-repository' | 'no-origin' | 'error';
  repoLabel?: string;
  transport?: 'api' | 'gh';
  error?: string;
  openIssues: number;
  openPullRequests: number;
}

export interface BoardGitHubSyncResponse {
  syncedRepos: number;
  created: number;
  updated: number;
  results: BoardGitHubSyncRepoResult[];
}

export interface BoardQueueRunNextResult {
  item: BoardItemRecord;
  sessionId: string;
  taskId: string;
}

export const draftTaskConfigSchema = z.object({
  prompt: z.string().max(1_000_000).optional(),
  environment: z.enum(['local', 'worktree']).optional(),
  deviceId: z.string().min(1).max(200).optional(),
  worktreeMode: z.enum(['create', 'reuse']).optional(),
  baseRef: z.string().max(500).nullable().optional(),
  branchName: z.string().max(500).nullable().optional(),
  worktreePath: z.string().max(32_768).nullable().optional(),
  reusePath: z.string().max(32_768).nullable().optional(),
  harness: agentHarnessIdSchema.nullable().optional(),
  model: z.object({
    provider: z.string().min(1).max(200),
    modelId: z.string().min(1).max(200),
  }).strict().nullable().optional(),
  modelLabel: z.string().max(200).nullable().optional(),
  thinkingLevel: thinkingLevelInputSchema.nullable().optional(),
  fastMode: z.boolean().optional(),
  mode: z.enum(['default', 'plan', 'debug']).optional(),
  permission: z.enum(['full', 'workspace', 'read-only']).optional(),
  references: z.array(fileReferenceSchema).max(64).optional(),
  imageAssetIds: z.array(z.string().min(1).max(200)).max(8).optional(),
}).strict();
export type DraftTaskConfig = z.infer<typeof draftTaskConfigSchema>;

export interface BoardItemRecord {
  id: string;
  projectId: string | null;
  title: string;
  notes: string;
  columnOverride: BoardColumn | null;
  sortOrder: number;
  priority: BoardPriority;
  dueDate: string | null;
  goal: string | null;
  pinned: boolean;
  archived: boolean;
  sessionId: string | null;
  worktreeId: string | null;
  githubLinkId: string | null;
  githubSource?: BoardGitHubSource | null;
  scheduleId: string | null;
  draftConfig: DraftTaskConfig | null;
  reviewSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface BoardWorkerCounts {
  total: number;
  running: number;
  completed: number;
  failed: number;
}

export type BoardAttentionReason =
  | 'task_failed'
  | 'task_interrupted'
  | 'pr_conflict'
  | 'ci_failed'
  | 'changes_requested'
  | 'verify_failed'
  | 'unseen_review';

export interface BoardItemSnapshot extends BoardItemRecord {
  column: BoardColumn;
  derivedColumn: BoardColumn;
  attentionReasons: BoardAttentionReason[];
  session: SessionRecord | null;
  latestTask: TaskSummary | null;
  workers: BoardWorkerCounts;
  worktree: WorktreeSummary | null;
  worktreeStatus: WorktreeRecordStatus | null;
  githubLink: GitHubLifecycleItem | null;
  latestSync: WorktreeSyncRecord | null;
  scheduleTitle: string | null;
  synthetic?: boolean;
}

export interface BoardStreamEvent {
  id: number;
  type: 'board.item_updated' | 'board.item_deleted';
  data: unknown;
  createdAt: string;
}

export interface CreatePullRequestResult {
  pullRequest: PullRequestDetail;
  link: GitHubSessionLinkRecord | null;
  boardItem: BoardItemRecord | null;
}

export interface CheckoutPullRequestWorktreeResult {
  worktree: WorktreeSummary;
  reused: boolean;
  link: GitHubSessionLinkRecord;
  boardItem: BoardItemRecord;
}
