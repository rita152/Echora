import type { EventRecord } from '../src/domain.js';
import type { ConversationHistory } from '../src/conversation.js';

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

export interface ImageExportPayload {
  dataUrl: string;
  fileName: string;
}

export type TerminalViewEvent =
  | { id: string; data: string }
  | { id: string; exitCode: number };

export interface TerminalSnapshot {
  output: string;
  running: boolean;
}

export type StreamStatus = { state: 'connected' } | { state: 'disconnected'; error: string };
export type RequestMethod = 'GET' | 'POST' | 'PATCH';

export interface PrepareProjectSourcesInput {
  name: string;
  paths: string[];
  createDefault: boolean;
}
export interface TaskWorkspace {
  cwd: string;
  branch: string | null;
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
export interface GitHubActor {
  login: string;
  name: string | null;
  avatarUrl: string | null;
}
export interface GitHubLabel { name: string; color: string | null }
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
  number: number; title: string; url: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean;
  author: string | null; createdAt: string; updatedAt: string; headRefName: string; baseRefName: string;
  stack?: PullRequestStack;
}
export type PullRequestList = { status: 'ready'; repository: string; items: PullRequestSummary[] }
  | { status: 'unavailable'; reason: 'not-repository' | 'no-origin' };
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
export type GitHubInboxList = {
  status: 'ready';
  repository: string;
  viewer: string | null;
  items: GitHubInboxItem[];
  warnings?: string[];
  truncated?: string[];
} | { status: 'unavailable'; reason: 'not-repository' | 'no-origin' };
export interface PullRequestDiff {
  repository: string;
  patch: string;
  truncated: boolean;
}

export interface DesktopBridge {
  bootstrap(): Promise<DesktopBootstrap>;
  request<T>(method: RequestMethod, path: string, body?: unknown): Promise<T>;
  loadConversation(sessionId: string): Promise<ConversationHistory>;
  subscribe(sessionId: string, after: number, onEvent: (event: EventRecord) => void,
    onStatus: (status: StreamStatus) => void): () => void;
  saveImage(input: ImageExportPayload): Promise<string | null>;
  openImage(input: ImageExportPayload): Promise<void>;
  revealImage(input: ImageExportPayload): Promise<void>;
  copyImage(input: ImageExportPayload): Promise<void>;
  chooseDirectory(): Promise<string | null>;
  chooseDirectories(): Promise<string[]>;
  prepareProjectSources(input: PrepareProjectSourcesInput): Promise<PreparedProjectSources>;
  projectRepository(path: string): Promise<ProjectRepository | null>;
  projectBranchContext(path: string): Promise<ProjectBranchContext | null>;
  checkoutProjectBranch(path: string, branch: string, create: boolean): Promise<ProjectBranchContext>;
  listPullRequests(path: string): Promise<PullRequestList>;
  listGitHubInbox(path: string): Promise<GitHubInboxList>;
  prepareTaskWorkspace(
    path: string,
    environment: 'local' | 'worktree',
    baseRef?: string,
  ): Promise<TaskWorkspace>;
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
  browserCapture(tabId: string): Promise<void>;
  browserClearData(kind: 'cookies' | 'cache' | 'downloads'): Promise<void>;
  browserDownloads(): Promise<BrowserDownload[]>;
  browserRemoveDownload(id: string): Promise<void>;
  onBrowserDownloads(callback: (downloads: BrowserDownload[]) => void): () => void;
  browserGetState(tabId: string): Promise<BrowserState | null>;
  browserClose(tabId: string): Promise<void>;
  browserFind(tabId: string, text: string, forward: boolean): Promise<{ matches: number; activeMatch: number }>;
  browserStopFind(tabId: string): Promise<void>;
  onBrowserState(callback: (state: BrowserState) => void): () => void;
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
