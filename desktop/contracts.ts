import type {
  AccountAuthMethod,
  AccountChallenge,
  AccountDeviceDescriptor,
  AccountIdentity,
  AccountLogin,
  AccountLoginTarget,
  AccountProfileStatus,
  AccountProfileSummary,
  AccountPrompt,
  AccountPromptOption,
  AccountSnapshot,
  BoardAttentionReason,
  BoardColumn,
  BoardItemRecord,
  BoardItemSnapshot,
  BoardPriority,
  BoardStreamEvent,
  BoardWorkerCounts,
  CheckoutPullRequestWorktreeResult,
  CreatePullRequestResult,
  CustomDeviceDescriptor,
  CustomDiagnosticItem,
  CustomExtensionCommandInfo,
  CustomExtensionItem,
  CustomExtensionToolInfo,
  CustomMcpConnectionStatus,
  CustomMcpExposure,
  CustomMcpKeyValueEntry,
  CustomMcpServerItem,
  CustomMcpTestResult,
  CustomMcpToolInfo,
  CustomMcpTransport,
  CustomPromptTemplateItem,
  CustomResourceScope,
  CustomResourcesSnapshot,
  CustomSkillContent,
  CustomSkillItem,
  DraftTaskConfig,
  EventRecord,
  GitHubAccountsSnapshot,
  GitHubActor,
  GitHubChangedFile,
  GitHubCheck,
  GitHubChecksSummary,
  GitHubComment,
  GitHubCommit,
  GitHubHostAccount,
  GitHubInboxItem,
  GitHubInboxList,
  GitHubIssueDetail,
  GitHubIssueSummary,
  GitHubLabel,
  GitHubLifecycleItem,
  GitHubLifecycleStage,
  GitHubLinkSource,
  GitHubSessionLinkRecord,
  GitHubTransportPreference,
  ImageAnnotation,
  ImageAssetDetail,
  ImageAssetSummary,
  ImageComment,
  ImageDeviceMetadata,
  ImagePoint,
  ImageShape,
  ImageSourceMetadata,
  ImageSourceOrigin,
  ImageWorktreeMetadata,
  ModelSelection,
  PiThinkingLevel,
  PullRequestAction,
  PullRequestDetail,
  PullRequestDiff,
  PullRequestListItem,
  PullRequestMergeMethod,
  PullRequestReviewEvent,
  PullRequestStack,
  PullRequestStackEntry,
  PullRequestSummary,
  ParsedSchedulePreview,
  ScheduleRule,
  ScheduleStreamEvent,
  ScheduledNotificationRecord,
  ScheduledRunStatus,
  ScheduledRunTriggerKind,
  ScheduledTaskMode,
  ScheduledTaskRecord,
  ScheduledTaskRunLogEntry,
  ScheduledTaskRunRecord,
  ScheduledTaskSource,
  ScheduledTaskStatus,
  SessionEnvironmentSnapshot,
  SessionImagesSnapshot,
  SessionRecord,
  SlashCommandCatalog,
  SlashCommandEntry,
  SlashCommandKind,
  SlashCommandScope,
  SlashCommandSkill,
  TaskRecord,
  TaskSummary,
  WorkspaceWorktreeEntry,
  WorktreeChangeEntry,
  WorktreeCommitResult,
  WorktreeCreateResult,
  WorktreeDeviceConfig,
  WorktreeDeviceDescriptor,
  WorktreeDiffResult,
  WorktreeDiffScope,
  WorktreeGitRef,
  WorktreeMergeResult,
  WorktreeMergeStrategy,
  WorktreeRecord,
  WorktreeRefsSnapshot,
  WorktreeRemoveResult,
  WorktreeSessionLink,
  WorktreeSummary,
  WorktreeSyncExportPayload,
  WorktreeSyncImportResult,
  WorktreeSyncRecord,
  WorktreeSyncStrategy,
  WorktreeVerificationResult,
  ParallelWorkerSummary,
  ProviderCatalogEntry,
  RemoteDeviceSummary,
  UsageAgentRole,
  UsageClientBreakdown,
  UsageDeviceBreakdown,
  UsageDeviceFetchStatus,
  UsageReport,
  UsageReportQuery,
  UsageRoleBreakdown,
  UsageSessionBreakdown,
  UsageSummary,
  UsageTotals,
  UsageTotalsWithRequests,
} from '../src/domain.js';
import type { ConversationHistory } from '../src/conversation.js';

export type {
  AccountAuthMethod,
  AccountChallenge,
  AccountDeviceDescriptor,
  AccountIdentity,
  AccountLogin,
  AccountLoginTarget,
  AccountProfileStatus,
  AccountProfileSummary,
  AccountPrompt,
  AccountPromptOption,
  AccountSnapshot,
  BoardAttentionReason,
  BoardColumn,
  BoardItemRecord,
  BoardItemSnapshot,
  BoardPriority,
  BoardStreamEvent,
  BoardWorkerCounts,
  CheckoutPullRequestWorktreeResult,
  CreatePullRequestResult,
  CustomDeviceDescriptor,
  CustomDiagnosticItem,
  CustomExtensionCommandInfo,
  CustomExtensionItem,
  CustomExtensionToolInfo,
  CustomMcpConnectionStatus,
  CustomMcpExposure,
  CustomMcpKeyValueEntry,
  CustomMcpServerItem,
  CustomMcpTestResult,
  CustomMcpToolInfo,
  CustomMcpTransport,
  CustomPromptTemplateItem,
  CustomResourceScope,
  CustomResourcesSnapshot,
  CustomSkillContent,
  CustomSkillItem,
  DraftTaskConfig,
  GitHubAccountsSnapshot,
  GitHubActor,
  GitHubChangedFile,
  GitHubCheck,
  GitHubChecksSummary,
  GitHubComment,
  GitHubCommit,
  GitHubHostAccount,
  GitHubInboxItem,
  GitHubInboxList,
  GitHubIssueDetail,
  GitHubIssueSummary,
  GitHubLabel,
  GitHubLifecycleItem,
  GitHubLifecycleStage,
  GitHubLinkSource,
  GitHubSessionLinkRecord,
  GitHubTransportPreference,
  ImageAnnotation,
  ImageAssetDetail,
  ImageAssetSummary,
  ImageComment,
  ImageDeviceMetadata,
  ImagePoint,
  ImageShape,
  ImageSourceMetadata,
  ImageSourceOrigin,
  ImageWorktreeMetadata,
  PullRequestAction,
  PullRequestDetail,
  PullRequestDiff,
  PullRequestListItem,
  PullRequestMergeMethod,
  PullRequestReviewEvent,
  PullRequestStack,
  PullRequestStackEntry,
  PullRequestSummary,
  ParsedSchedulePreview,
  ScheduleRule,
  ScheduleStreamEvent,
  ScheduledNotificationRecord,
  ScheduledRunStatus,
  ScheduledRunTriggerKind,
  ScheduledTaskMode,
  ScheduledTaskRecord,
  ScheduledTaskRunLogEntry,
  ScheduledTaskRunRecord,
  ScheduledTaskSource,
  ScheduledTaskStatus,
  SessionEnvironmentSnapshot,
  SessionImagesSnapshot,
  SessionRecord,
  SlashCommandCatalog,
  SlashCommandEntry,
  SlashCommandKind,
  SlashCommandScope,
  SlashCommandSkill,
  TaskRecord,
  TaskSummary,
  WorkspaceWorktreeEntry,
  WorktreeChangeEntry,
  WorktreeCommitResult,
  WorktreeCreateResult,
  WorktreeDeviceConfig,
  WorktreeDeviceDescriptor,
  WorktreeDiffResult,
  WorktreeDiffScope,
  WorktreeGitRef,
  WorktreeMergeResult,
  WorktreeMergeStrategy,
  WorktreeRecord,
  WorktreeRefsSnapshot,
  WorktreeRemoveResult,
  WorktreeSessionLink,
  WorktreeSummary,
  WorktreeSyncExportPayload,
  WorktreeSyncImportResult,
  WorktreeSyncRecord,
  WorktreeSyncStrategy,
  WorktreeVerificationResult,
  ParallelWorkerSummary,
  ProviderCatalogEntry,
  RemoteDeviceSummary,
  UsageAgentRole,
  UsageClientBreakdown,
  UsageDeviceBreakdown,
  UsageDeviceFetchStatus,
  UsageReport,
  UsageReportQuery,
  UsageRoleBreakdown,
  UsageSessionBreakdown,
  UsageSummary,
  UsageTotals,
  UsageTotalsWithRequests,
};

export interface DeviceAccountSnapshotResult {
  deviceId: string;
  deviceName: string;
  platform: string;
  mode: 'local' | 'device';
  connected: boolean;
  error: string | null;
  snapshot: AccountSnapshot | null;
}

export interface DesktopBootstrap {
  clientId: string;
  launchId: string;
  device: { id: 'local'; name: string; platform: string };
  dataDir: string;
  homeDirectory: string;
  version: string;
  brandFont: string | null;
}

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserState {
  tabId: string;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
}

export interface BrowserDownload {
  id: string; filename: string; url: string; path: string;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'; receivedBytes: number; totalBytes: number;
}

export interface BrowserTabSummary {
  tabId: string;
  sessionId: string | null;
  url: string;
  title: string;
  active: boolean;
  agentControlled?: boolean;
}

export interface BrowserAgentEvent {
  kind: 'open' | 'navigate' | 'switch' | 'close';
  sessionId: string;
  tabId: string;
  url?: string;
  title?: string;
}

export interface BrowserOpenTabEvent {
  sourceTabId: string;
  tabId: string;
  sessionId: string | null;
  url: string;
  activate: boolean;
}

export interface CookieImportResult {
  imported: number;
  skipped: number;
  failed: number;
  domains: string[];
  errors: string[];
}

export interface CookieImportRecord extends CookieImportResult {
  source: 'chrome-local' | 'file' | 'text' | 'chrome-extension';
  importedAt: string;
  profileLabel?: string;
}

export interface ChromeProfileSummary {
  id: string;
  browser: string;
  name: string;
  email?: string;
  profileDir: string;
}

export interface CookieBridgeStatus {
  running: boolean;
  url: string | null;
  token: string | null;
  extensionPath: string;
  lastImport: CookieImportRecord | null;
}

export interface ImageExportPayload {
  dataUrl: string;
  fileName: string;
}

export interface BrowserCaptureResult {
  dataUrl: string;
  mimeType: 'image/png';
  fileName: string;
  url: string;
  title: string;
}

export type TerminalViewEvent =
  | { id: string; data: string }
  | { id: string; exitCode: number };

export interface TerminalSnapshot {
  output: string;
  running: boolean;
}

export type StreamStatus = { state: 'connected' } | { state: 'disconnected'; error: string };
export type RequestMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface PrepareProjectSourcesInput {
  name: string;
  paths: string[];
  createDefault: boolean;
}
export interface TaskWorkspace {
  cwd: string;
  branch: string | null;
}

export interface TaskWorkspaceOptions {
  baseRef?: string;
  branchName?: string;
  worktreePath?: string;
  reusePath?: string;
  deviceId?: string;
  mode?: 'create' | 'reuse';
  projectId?: string | null;
}

export interface RegisterRemoteDeviceInput {
  id?: string;
  name: string;
  url: string;
  token: string;
  platform?: string;
  permission?: 'allow' | 'deny';
  repoRoots?: Record<string, string>;
}

export interface CrossDeviceWorktreeSyncInput {
  sourceDeviceId: string;
  sourcePath: string;
  targetDeviceId: string;
  targetRepoPath: string;
  strategy: WorktreeSyncStrategy;
  baseRef?: string;
  targetBranch?: string;
  targetWorktreePath?: string;
  reuseTargetPath?: string;
  includeUntracked?: boolean;
  verifyCommand?: string;
  verifyTimeoutMs?: number;
}

export interface PreparedProjectSources {
  name: string;
  paths: string[];
}

export interface ProjectRepository { label: string; rootPath: string }
export interface ProjectBranchContext {
  currentBranch: string | null;
  branches: string[];
  dirtyFileCount: number;
}

export interface ExternalEditorApp {
  id: string;
  name: string;
  available: boolean;
  iconDataUrl?: string | null;
}

export interface LocalServerEntry {
  pid: number;
  command: string;
  host: string;
  port: number;
  url: string;
}

export type ProjectGitAction = 'commit' | 'pull' | 'push' | 'commit_and_push';

export interface ProjectGitActionResult {
  action: ProjectGitAction;
  output: string;
  branch: string | null;
  dirtyFileCount: number;
}

export interface DesktopBridge {
  bootstrap(): Promise<DesktopBootstrap>;
  request<T>(method: RequestMethod, path: string, body?: unknown, deviceId?: string): Promise<T>;
  loadConversation(sessionId: string): Promise<ConversationHistory>;
  subscribe(sessionId: string, after: number, onEvent: (event: EventRecord) => void,
    onStatus: (status: StreamStatus) => void): () => void;
  subscribeSchedules(
    onEvent: (event: ScheduleStreamEvent) => void,
    onStatus?: (status: StreamStatus) => void,
  ): () => void;
  subscribeBoard(
    onEvent: (event: BoardStreamEvent) => void,
    onStatus?: (status: StreamStatus) => void,
  ): () => void;
  dispatchBoardItem(
    itemId: string,
    input: {
      clientId: string;
      title?: string;
      cwd?: string;
      prompt?: string;
      projectId?: string | null;
      environment?: 'local' | 'worktree';
      deviceId?: string;
      worktreeMode?: 'create' | 'reuse';
      baseRef?: string;
      branchName?: string;
      worktreePath?: string;
      reusePath?: string;
      model?: ModelSelection | null;
      thinkingLevel?: PiThinkingLevel | null;
      mode?: 'default' | 'plan' | 'debug';
      permission?: 'full' | 'workspace' | 'read-only';
      sendAsGoal?: boolean;
      images?: Array<{ type: 'image'; data: string; mimeType: string; assetId?: string }>;
    },
  ): Promise<{
    item: BoardItemRecord;
    session: SessionRecord;
    task: TaskRecord;
    worktree: WorktreeSummary | null;
  }>;
  onScheduleNotificationClick(
    callback: (payload: { scheduleId: string; sessionId: string | null }) => void,
  ): () => void;
  saveImage(input: ImageExportPayload): Promise<string | null>;
  openImage(input: ImageExportPayload): Promise<void>;
  revealImage(input: ImageExportPayload): Promise<void>;
  copyImage(input: ImageExportPayload): Promise<void>;
  chooseDirectory(): Promise<string | null>;
  chooseDirectories(): Promise<string[]>;
  chooseLocalPath?(options?: { title?: string; kind?: 'file' | 'directory' | 'any' }): Promise<string | null>;
  prepareProjectSources(input: PrepareProjectSourcesInput): Promise<PreparedProjectSources>;
  projectRepository(path: string): Promise<ProjectRepository | null>;
  projectBranchContext(path: string): Promise<ProjectBranchContext | null>;
  checkoutProjectBranch(path: string, branch: string, create: boolean): Promise<ProjectBranchContext>;
  runProjectGitAction(path: string, action: ProjectGitAction, message?: string): Promise<ProjectGitActionResult>;
  listExternalEditors(): Promise<ExternalEditorApp[]>;
  openInEditor(path: string, editorId: string): Promise<void>;
  listLocalServers(): Promise<LocalServerEntry[]>;
  listGitHubInbox(path: string): Promise<GitHubInboxList>;
  prepareTaskWorkspace(
    path: string,
    environment: 'local' | 'worktree',
    baseRefOrOptions?: string | TaskWorkspaceOptions,
  ): Promise<TaskWorkspace>;
  listDevices(): Promise<RemoteDeviceSummary[]>;
  registerDevice(input: RegisterRemoteDeviceInput): Promise<RemoteDeviceSummary>;
  removeDevice(deviceId: string): Promise<void>;
  listAllAccounts(): Promise<DeviceAccountSnapshotResult[]>;
  getUsageReport(query?: UsageReportQuery): Promise<UsageReport>;
  listAllWorktrees(repoPaths?: string[]): Promise<WorktreeSummary[]>;
  syncWorktree(input: CrossDeviceWorktreeSyncInput): Promise<WorktreeSyncRecord>;
  getPullRequest(path: string, number: number): Promise<PullRequestDetail>;
  getPullRequestDiff(path: string, number: number): Promise<PullRequestDiff>;
  getGitHubIssue(path: string, number: number): Promise<GitHubIssueDetail>;
  applyPullRequestAction(
    path: string,
    number: number,
    action: PullRequestAction,
    method?: PullRequestMergeMethod,
  ): Promise<void>;
  addGitHubItemComment(
    path: string,
    kind: 'pullRequest' | 'issue',
    number: number,
    body: string,
  ): Promise<void>;
  submitPullRequestReview(
    path: string,
    number: number,
    event: PullRequestReviewEvent,
    body?: string,
  ): Promise<void>;
  replyToGitHubReviewComment(
    path: string,
    number: number,
    commentId: string,
    body: string,
  ): Promise<void>;
  setPullRequestReviewThreadResolved(
    path: string,
    threadId: string,
    resolved: boolean,
  ): Promise<void>;
  requestGitHubReviewers(
    path: string,
    number: number,
    reviewers: readonly string[],
  ): Promise<void>;
  openExternal(url: string): Promise<void>;
  openPath(path: string): Promise<void>;
  openInTerminal(path: string): Promise<void>;
  revealPath(path: string): Promise<void>;
  setTheme(mode: 'light' | 'dark' | 'system'): Promise<void>;
  browserNavigate(input: { tabId: string; sessionId: string; url: string; bounds: BrowserBounds }): Promise<BrowserState>;
  browserAction(tabId: string, action: 'back' | 'forward' | 'reload'): Promise<BrowserState>;
  browserSetBounds(tabId: string, sessionId: string, bounds: BrowserBounds | null): Promise<void>;
  browserZoom(tabId: string, factor: number): Promise<number>;
  browserPrint(tabId: string): Promise<void>;
  browserCapture(tabId: string): Promise<BrowserCaptureResult>;
  browserClearData(kind: 'cookies' | 'cache' | 'downloads'): Promise<void>;
  browserDownloads(): Promise<BrowserDownload[]>;
  browserRemoveDownload(id: string): Promise<void>;
  onBrowserDownloads(callback: (downloads: BrowserDownload[]) => void): () => void;
  browserGetState(tabId: string): Promise<BrowserState | null>;
  browserListChromeProfiles(): Promise<ChromeProfileSummary[]>;
  browserImportChromeDirect(input?: { profileId?: string; domainFilter?: string }): Promise<CookieImportRecord>;
  browserImportCookiesFile(): Promise<CookieImportRecord | null>;
  browserImportCookiesText(text: string): Promise<CookieImportRecord>;
  browserCookieBridgeInfo(): Promise<CookieBridgeStatus>;
  browserRevealCookieExtension(): Promise<void>;
  browserClose(tabId: string): Promise<void>;
  browserFind(tabId: string, text: string, forward: boolean, findNext: boolean): Promise<{ matches: number; activeMatch: number }>;
  browserStopFind(tabId: string): Promise<void>;
  onBrowserState(callback: (state: BrowserState) => void): () => void;
  onBrowserOpenTab(callback: (event: BrowserOpenTabEvent) => void): () => void;
  onBrowserAgentEvent(callback: (event: BrowserAgentEvent) => void): () => void;
  onBrowserCookieImport(callback: (record: CookieImportRecord) => void): () => void;
  terminalOpen(input: { id: string; sessionId: string; cwd: string; cols: number; rows: number }): Promise<TerminalSnapshot>;
  terminalWrite(id: string, data: string): Promise<void>;
  terminalResize(id: string, cols: number, rows: number): Promise<void>;
  terminalClose(id: string): Promise<void>;
  closeSessionResources(sessionId: string): Promise<void>;
  onTerminalData(callback: (event: TerminalViewEvent) => void): () => void;
}

declare global {
  interface Window { echora: DesktopBridge }
}
