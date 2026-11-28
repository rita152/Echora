import { hostname } from 'node:os';
import type {
  CheckoutPullRequestWorktreeResult,
  CreatePullRequestResult,
  EventRecord,
  GitHubCheck,
  GitHubChecksSummary,
  GitHubInboxList,
  GitHubIssueDetail,
  GitHubLifecycleItem,
  GitHubLifecycleStage,
  GitHubLinkSource,
  GitHubSessionLinkRecord,
  PullRequestAction,
  PullRequestDetail,
  PullRequestDiff,
  PullRequestMergeMethod,
  PullRequestReviewEvent,
  SessionEnvironmentSnapshot,
  SessionRecord,
  TaskStatus,
  TaskSummary,
} from './domain.js';
import { HttpError } from './errors.js';
import {
  GitHubClient,
  readGitBranchStatus,
  resolveGitRepository,
  type GitBranchStatus,
  type ResolvedGitHubRepository,
} from './github-client.js';
import { GitHubCredentials } from './github-credentials.js';
import type { Runtime } from './runtime.js';
import type { Store, UpsertGitHubLinkInput } from './store.js';
import type { WorktreeService } from './worktree.js';

const DEFAULT_BRANCHES = new Set(['main', 'master', 'develop', 'trunk']);
const WATCHER_TTL_MS = 3 * 60_000;
const EMPTY_GIT_BRANCH_STATUS: GitBranchStatus = {
  isRepository: false,
  rootPath: null,
  currentBranch: null,
  dirtyFileCount: 0,
};

export function summarizeChecks(checks: readonly GitHubCheck[]): GitHubChecksSummary {
  let success = 0;
  let failure = 0;
  let pending = 0;
  let neutral = 0;
  let skipped = 0;
  for (const check of checks) {
    if (check.status === 'success') success++;
    else if (check.status === 'failure') failure++;
    else if (check.status === 'pending') pending++;
    else if (check.status === 'neutral') neutral++;
    else if (check.status === 'skipped') skipped++;
  }
  return {
    total: checks.length,
    success,
    failure,
    pending,
    neutral,
    skipped,
    items: [...checks],
  };
}

export function extractClosingIssueNumbers(title: string, body: string, currentRepo: string): number[] {
  const combined = `${title}\n${body}`;
  const pattern = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)/gi;
  const numbers = new Set<number>();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(combined)) !== null) {
    const repo = match[1];
    if (repo && repo.toLowerCase() !== currentRepo.toLowerCase()) continue;
    const parsed = Number(match[2]);
    if (Number.isInteger(parsed) && parsed > 0) numbers.add(parsed);
  }
  return [...numbers];
}

export function deriveLifecycleStage(
  link: GitHubSessionLinkRecord,
  dirtyFileCount: number,
  taskStatus: TaskStatus | null,
): GitHubLifecycleStage {
  if (link.prState === 'MERGED') return 'merged';
  if (link.prState === 'CLOSED') return 'closed';
  if (link.prNumber !== null) {
    if (link.prIsDraft) return 'pr_draft';
    if ((link.checksSummary?.failure ?? 0) > 0) return 'checks_failed';
    if ((link.checksSummary?.pending ?? 0) > 0) return 'checks_pending';
    return 'ready_to_merge';
  }
  if (taskStatus === 'running' || taskStatus === 'queued') return 'in_progress';
  if (taskStatus === 'failed' || taskStatus === 'interrupted') return 'failed';
  if (dirtyFileCount > 0) return 'changes_ready';
  return 'linked';
}

export function parseGitHubReferenceInput(
  value: string,
  fallbackKind: 'issue' | 'pullRequest' = 'issue',
): { kind: 'issue' | 'pullRequest'; repository: string | null; number: number } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const urlMatch = /^https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/(pull|issues)\/(\d+)(?:[/?#].*)?$/i.exec(trimmed);
  if (urlMatch) {
    return {
      kind: urlMatch[2]!.toLowerCase() === 'pull' ? 'pullRequest' : 'issue',
      repository: urlMatch[1]!.replace(/\.git$/i, ''),
      number: Number(urlMatch[3]),
    };
  }
  const refMatch = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)$/.exec(trimmed)
    ?? /^(\d+)$/.exec(trimmed);
  if (!refMatch) return null;
  if (refMatch.length === 2) {
    const number = Number(refMatch[1]);
    return Number.isInteger(number) && number > 0 ? { kind: fallbackKind, repository: null, number } : null;
  }
  const number = Number(refMatch[2]);
  return Number.isInteger(number) && number > 0
    ? { kind: fallbackKind, repository: refMatch[1] ?? null, number }
    : null;
}

export interface LinkSessionGitHubInput {
  kind?: 'issue' | 'pullRequest';
  number?: number;
  urlOrRef?: string;
  issueNumber?: number | null;
  issueTitle?: string | null;
  issueUrl?: string | null;
  prNumber?: number | null;
  prTitle?: string | null;
  prUrl?: string | null;
  prHeadRef?: string | null;
  prBaseRef?: string | null;
  linkSource?: GitHubLinkSource;
}

interface WatchedRepo {
  cwd: string;
  lastWatchedAt: number;
}

interface WatchedItem {
  cwd: string;
  kind: 'pullRequest' | 'issue';
  number: number;
  lastWatchedAt: number;
}

export class GitHubSyncService {
  private readonly device: {
    id: string;
    name: string;
    platform: string;
    mode: 'local' | 'device';
  };
  private readonly watchedRepos = new Map<string, WatchedRepo>();
  private readonly watchedItems = new Map<string, WatchedItem>();
  private readonly watchedSessions = new Map<string, number>();
  private readonly activeStreams = new Map<string, number>();
  private readonly inflightSessions = new Map<string, Promise<SessionEnvironmentSnapshot>>();
  private readonly inflightInboxes = new Map<string, Promise<GitHubInboxList>>();
  private readonly pendingCheckSessions = new Set<string>();
  private readonly pendingCheckItems = new Set<string>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly taskListener: (event: EventRecord) => void;
  private onLinkChangedHandler: ((link: GitHubSessionLinkRecord) => void) | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly runtime: Runtime,
    readonly credentials: GitHubCredentials,
    readonly client: GitHubClient,
    private readonly options: {
      pollIntervalMs?: number;
      device?: { id: string; name: string; platform: string; mode: 'local' | 'device' };
    } = {},
  ) {
    this.device = options.device ?? {
      id: 'local',
      name: hostname(),
      platform: process.platform,
      mode: 'local',
    };
    this.taskListener = (event: EventRecord) => {
      if (event.type === 'task.completed' || event.type === 'task.failed' || event.type === 'task.interrupted') {
        this.scheduleSessionSync(event.sessionId, 150, true);
      } else if (event.type === 'task.started') {
        // Notify SSE listeners so lifecycle stage moves immediately to `in_progress` if linked.
        if (this.store.listSessionGitHubLinks(event.sessionId).length > 0) {
          this.emitSessionGitHubUpdated(event.sessionId, null, new Date().toISOString());
        }
      }
    };
    this.runtime.globalEvents.on('event', this.taskListener);
  }

  setOnLinkChanged(handler: (link: GitHubSessionLinkRecord) => void): void {
    this.onLinkChangedHandler = handler;
  }

  start(): void {
    this.scheduleNextPoll();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.runtime.globalEvents.off('event', this.taskListener);
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    await Promise.allSettled([...this.inflightSessions.values(), ...this.inflightInboxes.values()]);
    await this.credentials.close();
  }

  registerSessionStream(sessionId: string): void {
    this.activeStreams.set(sessionId, (this.activeStreams.get(sessionId) ?? 0) + 1);
    this.watchedSessions.set(sessionId, Date.now());
    this.reschedulePolling();
  }

  unregisterSessionStream(sessionId: string): void {
    const count = (this.activeStreams.get(sessionId) ?? 0) - 1;
    if (count <= 0) this.activeStreams.delete(sessionId);
    else this.activeStreams.set(sessionId, count);
  }

  reschedulePolling(): void {
    if (this.closed) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.scheduleNextPoll();
  }

  private scheduleSessionSync(sessionId: string, delayMs: number, forceRemote: boolean): void {
    if (this.closed) return;
    const existing = this.debounceTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(sessionId);
      if (this.closed) return;
      void this.syncSessionEnvironment(sessionId, forceRemote).catch(() => undefined);
    }, delayMs);
    timer.unref();
    this.debounceTimers.set(sessionId, timer);
  }

  private emitSessionGitHubUpdated(sessionId: string, repository: string | null, syncedAt: string): void {
    if (this.closed || !this.store.getSession(sessionId)) return;
    const event = this.store.appendEvent(sessionId, null, 'session.github_updated', {
      sessionId,
      repository,
      syncedAt,
    });
    this.runtime.events.emit(sessionId, event);
  }

  private async computeNextDelayMs(): Promise<number | null> {
    if (this.options.pollIntervalMs !== undefined) {
      return this.options.pollIntervalMs > 0 ? this.options.pollIntervalMs : null;
    }
    const seconds = await this.credentials.getAutoRefreshSeconds().catch(() => 30);
    if (seconds <= 0) return null;
    const baseMs = seconds * 1000;
    if (this.pendingCheckSessions.size > 0 || this.pendingCheckItems.size > 0) {
      return Math.min(baseMs, 15_000);
    }
    return baseMs;
  }

  private scheduleNextPoll(): void {
    if (this.closed || this.pollTimer) return;
    void this.computeNextDelayMs().then(delayMs => {
      if (this.closed || delayMs === null || this.pollTimer) return;
      this.pollTimer = setTimeout(() => {
        this.pollTimer = null;
        void this.runPollCycle().finally(() => {
          this.scheduleNextPoll();
        });
      }, delayMs);
      this.pollTimer.unref();
    });
  }

  async runPollCycle(): Promise<void> {
    if (this.closed || this.polling) return;
    const configuredSeconds = this.options.pollIntervalMs !== undefined
      ? (this.options.pollIntervalMs > 0 ? 1 : 0)
      : await this.credentials.getAutoRefreshSeconds().catch(() => 30);
    if (configuredSeconds <= 0) return;

    this.polling = true;
    try {
      const now = Date.now();
      for (const [key, entry] of this.watchedRepos) {
        if (now - entry.lastWatchedAt > WATCHER_TTL_MS) this.watchedRepos.delete(key);
      }
      for (const [key, entry] of this.watchedItems) {
        if (now - entry.lastWatchedAt > WATCHER_TTL_MS) this.watchedItems.delete(key);
      }
      for (const [sessionId, watchedAt] of this.watchedSessions) {
        if (!this.activeStreams.has(sessionId) && now - watchedAt > WATCHER_TTL_MS) {
          this.watchedSessions.delete(sessionId);
        }
      }
      for (const key of this.pendingCheckItems) {
        if (!this.watchedItems.has(key)) this.pendingCheckItems.delete(key);
      }

      const sessionIds = new Set<string>([
        ...this.activeStreams.keys(),
        ...this.watchedSessions.keys(),
        ...this.store.listAllActiveGitHubLinks().flatMap(link => (link.sessionId ? [link.sessionId] : [])),
      ]);
      for (const sessionId of this.pendingCheckSessions) {
        if (!sessionIds.has(sessionId)) this.pendingCheckSessions.delete(sessionId);
      }

      await Promise.allSettled([
        ...[...this.watchedRepos.values()].map(repo => this.listInbox(repo.cwd)),
        ...[...this.watchedItems.values()].map(item =>
          item.kind === 'pullRequest'
            ? this.getPullRequest(item.cwd, item.number)
            : this.getIssue(item.cwd, item.number)),
        ...[...sessionIds].map(sessionId => {
          if (!this.store.getSession(sessionId)) return Promise.resolve(null);
          return this.syncSessionEnvironment(sessionId, true);
        }),
      ]);
    } finally {
      this.polling = false;
    }
  }

  private rememberRepo(repo: ResolvedGitHubRepository, cwd: string): void {
    this.watchedRepos.set(`${repo.host}/${repo.label.toLowerCase()}`, {
      cwd,
      lastWatchedAt: Date.now(),
    });
  }

  private rememberItem(repo: ResolvedGitHubRepository, cwd: string, kind: 'pullRequest' | 'issue', number: number): void {
    this.watchedItems.set(`${repo.host}/${repo.label.toLowerCase()}:${kind}:${number}`, {
      cwd,
      kind,
      number,
      lastWatchedAt: Date.now(),
    });
  }

  async listInbox(cwd: string): Promise<GitHubInboxList> {
    const repo = await resolveGitRepository(cwd);
    if (repo.status !== 'ready') return { status: 'unavailable', reason: repo.status };
    this.rememberRepo(repo, cwd);
    const key = `${repo.host}/${repo.label.toLowerCase()}`;
    const existing = this.inflightInboxes.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const inbox = await this.client.listInbox(cwd);
      if (inbox.status === 'ready') {
        await this.reconcileLinksFromInbox(repo, inbox);
      }
      return inbox;
    })();
    this.inflightInboxes.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inflightInboxes.get(key) === promise) this.inflightInboxes.delete(key);
    }
  }

  async getPullRequest(cwd: string, number: number): Promise<PullRequestDetail> {
    const repo = await this.client.requireRepository(cwd);
    this.rememberRepo(repo, cwd);
    this.rememberItem(repo, cwd, 'pullRequest', number);
    const detail = await this.client.getPullRequest(cwd, number);
    const itemKey = `${repo.host}/${repo.label.toLowerCase()}:pullRequest:${number}`;
    if (detail.state === 'OPEN' && detail.checks.some(check => check.status === 'pending')) {
      this.pendingCheckItems.add(itemKey);
    } else {
      this.pendingCheckItems.delete(itemKey);
    }
    await this.reconcileLinksFromPullRequest(repo, detail);
    return detail;
  }

  async getPullRequestDiff(cwd: string, number: number): Promise<PullRequestDiff> {
    return this.client.getPullRequestDiff(cwd, number);
  }

  async getIssue(cwd: string, number: number): Promise<GitHubIssueDetail> {
    const repo = await this.client.requireRepository(cwd);
    this.rememberRepo(repo, cwd);
    this.rememberItem(repo, cwd, 'issue', number);
    const detail = await this.client.getIssue(cwd, number);
    await this.reconcileLinksFromIssue(repo, detail);
    return detail;
  }

  private async reconcileLinksFromInbox(repo: ResolvedGitHubRepository, inbox: Extract<GitHubInboxList, { status: 'ready' }>): Promise<void> {
    const links = this.store.listRepositoryGitHubLinks(repo.label, repo.host);
    if (!links.length) return;
    const syncedAt = inbox.syncedAt ?? new Date().toISOString();
    const byIssue = new Map(inbox.items.filter(item => item.kind === 'issue').map(item => [item.number, item]));
    const byPr = new Map(inbox.items.filter(item => item.kind === 'pullRequest').map(item => [item.number, item]));
    const changedSessions = new Set<string>();

    for (const link of links) {
      const issue = link.issueNumber !== null ? byIssue.get(link.issueNumber) : undefined;
      const pr = link.prNumber !== null ? byPr.get(link.prNumber) : undefined;
      if (!issue && !pr) continue;
      const res = this.store.upsertGitHubLink({
        sessionId: link.sessionId,
        worktreeId: link.worktreeId ?? null,
        repository: repo.label,
        host: repo.host,
        issueNumber: link.issueNumber,
        ...(issue ? {
          issueTitle: issue.title,
          issueUrl: issue.url,
          issueState: issue.state,
          ...(link.prNumber === null ? { commentCount: issue.commentCount } : {}),
        } : {}),
        prNumber: link.prNumber,
        ...(pr ? {
          prTitle: pr.title,
          prUrl: pr.url,
          prState: pr.state,
          prIsDraft: pr.isDraft,
          prHeadRef: pr.headRefName,
          prBaseRef: pr.baseRefName,
          prHeadOid: pr.headRefOid ?? link.prHeadOid,
          commentCount: pr.commentCount,
        } : {}),
        linkSource: link.linkSource,
        syncedAt,
      });
      if (res.changed) {
        if (link.sessionId) changedSessions.add(link.sessionId);
        if (res.record) this.onLinkChangedHandler?.(res.record);
      }
    }

    for (const sessionId of changedSessions) {
      this.emitSessionGitHubUpdated(sessionId, repo.label, syncedAt);
    }
  }

  private async reconcileLinksFromPullRequest(repo: ResolvedGitHubRepository, detail: PullRequestDetail): Promise<void> {
    const links = this.store.listRepositoryGitHubLinks(repo.label, repo.host);
    if (!links.length) return;
    const syncedAt = detail.syncedAt ?? new Date().toISOString();
    const checksSummary = summarizeChecks(detail.checks);
    const closingIssues = extractClosingIssueNumbers(detail.title, detail.body, repo.label);
    const changedSessions = new Set<string>();

    for (const link of links) {
      const matchesPr = link.prNumber === detail.number;
      const matchesClosingIssue = link.prNumber === null
        && link.issueNumber !== null
        && closingIssues.includes(link.issueNumber);
      if (!matchesPr && !matchesClosingIssue) continue;

      const res = this.store.upsertGitHubLink({
        sessionId: link.sessionId,
        worktreeId: link.worktreeId ?? null,
        repository: repo.label,
        host: repo.host,
        issueNumber: link.issueNumber,
        prNumber: detail.number,
        prTitle: detail.title,
        prUrl: detail.url,
        prState: detail.state,
        prIsDraft: detail.isDraft,
        prHeadRef: detail.headRefName,
        prBaseRef: detail.baseRefName,
        prHeadOid: detail.headRefOid ?? link.prHeadOid,
        prMergeable: detail.mergeable,
        prReviewDecision: detail.reviewDecision,
        checksSummary,
        commentCount: detail.commentCount,
        commitCount: detail.commits.length,
        linkSource: matchesClosingIssue ? 'closing_reference' : link.linkSource,
        syncedAt,
      });
      if (res.changed) {
        if (link.sessionId) changedSessions.add(link.sessionId);
        if (res.record) this.onLinkChangedHandler?.(res.record);
      }
    }

    for (const sessionId of changedSessions) {
      this.emitSessionGitHubUpdated(sessionId, repo.label, syncedAt);
    }
  }

  private async reconcileLinksFromIssue(repo: ResolvedGitHubRepository, detail: GitHubIssueDetail): Promise<void> {
    const links = this.store.listRepositoryGitHubLinks(repo.label, repo.host);
    if (!links.length) return;
    const syncedAt = detail.syncedAt ?? new Date().toISOString();
    const changedSessions = new Set<string>();
    for (const link of links) {
      if (link.issueNumber !== detail.number) continue;
      const res = this.store.upsertGitHubLink({
        sessionId: link.sessionId,
        worktreeId: link.worktreeId ?? null,
        repository: repo.label,
        host: repo.host,
        issueNumber: detail.number,
        issueTitle: detail.title,
        issueUrl: detail.url,
        issueState: detail.state,
        ...(link.prNumber === null ? { commentCount: detail.commentCount } : {}),
        linkSource: link.linkSource,
        syncedAt,
      });
      if (res.changed) {
        if (link.sessionId) changedSessions.add(link.sessionId);
        if (res.record) this.onLinkChangedHandler?.(res.record);
      }
    }
    for (const sessionId of changedSessions) {
      this.emitSessionGitHubUpdated(sessionId, repo.label, syncedAt);
    }
  }

  async applyPullRequestAction(
    cwd: string,
    number: number,
    action: PullRequestAction,
    method?: PullRequestMergeMethod,
  ): Promise<void> {
    await this.client.applyPullRequestAction(cwd, number, action, method);
    await this.refreshSessionsForRepoItem(cwd, 'pullRequest', number);
  }

  async addComment(cwd: string, kind: 'pullRequest' | 'issue', number: number, body: string): Promise<void> {
    await this.client.addComment(cwd, kind, number, body);
    await this.refreshSessionsForRepoItem(cwd, kind, number);
  }

  async submitReview(cwd: string, number: number, event: PullRequestReviewEvent, body?: string): Promise<void> {
    await this.client.submitReview(cwd, number, event, body);
    await this.refreshSessionsForRepoItem(cwd, 'pullRequest', number);
  }

  async replyToReviewComment(cwd: string, number: number, commentId: string, body: string): Promise<void> {
    await this.client.replyToReviewComment(cwd, number, commentId, body);
    await this.refreshSessionsForRepoItem(cwd, 'pullRequest', number);
  }

  async setReviewThreadResolved(cwd: string, threadId: string, resolved: boolean): Promise<void> {
    await this.client.setReviewThreadResolved(cwd, threadId, resolved);
    const repo = await resolveGitRepository(cwd);
    if (repo.status === 'ready') {
      const syncedAt = new Date().toISOString();
      const links = this.store.listRepositoryGitHubLinks(repo.label, repo.host);
      const sessions = new Set(links.flatMap(link => (link.sessionId ? [link.sessionId] : [])));
      for (const sessionId of sessions) {
        this.emitSessionGitHubUpdated(sessionId, repo.label, syncedAt);
      }
      for (const link of links) {
        this.onLinkChangedHandler?.(link);
      }
    }
  }

  async requestReviewers(cwd: string, number: number, reviewers: readonly string[]): Promise<void> {
    await this.client.requestReviewers(cwd, number, reviewers);
    await this.refreshSessionsForRepoItem(cwd, 'pullRequest', number);
  }

  private async refreshSessionsForRepoItem(cwd: string, kind: 'pullRequest' | 'issue', number: number): Promise<void> {
    try {
      if (kind === 'pullRequest') {
        await this.getPullRequest(cwd, number);
      } else {
        await this.getIssue(cwd, number);
      }
    } catch {
      // Refresh errors are surfaced on the next poll or direct detail read.
    }
  }

  enrichLifecycleItems(
    links: readonly GitHubSessionLinkRecord[],
    branchByCwd: Map<string, GitBranchStatus>,
    latestTasks: Map<string, TaskSummary>,
  ): GitHubLifecycleItem[] {
    const results: GitHubLifecycleItem[] = [];
    for (const link of links) {
      const session = link.sessionId ? this.store.getSession(link.sessionId) : undefined;
      const worktree = link.worktreeId ? this.store.getWorktreeById(link.worktreeId) : undefined;
      if (!session && !worktree) continue;
      const cwd = session?.cwd ?? worktree!.path;
      const git = branchByCwd.get(cwd) ?? EMPTY_GIT_BRANCH_STATUS;
      const latestTask = session ? (latestTasks.get(session.id) ?? null) : null;
      const stage = deriveLifecycleStage(link, git.dirtyFileCount, latestTask?.status ?? null);
      results.push({
        ...link,
        sessionTitle: session?.title ?? worktree?.title ?? (link.prTitle ?? link.issueTitle ?? 'Worktree'),
        sessionKind: session?.kind ?? null,
        sessionCwd: cwd,
        branch: git.currentBranch ?? worktree?.branch ?? link.prHeadRef ?? null,
        dirtyFileCount: git.dirtyFileCount,
        taskStatus: latestTask?.status ?? null,
        taskTitle: latestTask?.title ?? null,
        stage,
      });
    }
    return results;
  }

  async listRepositoryLifecycle(cwd: string): Promise<GitHubLifecycleItem[]> {
    const repo = await resolveGitRepository(cwd);
    if (repo.status !== 'ready') return [];
    const links = this.store.listRepositoryGitHubLinks(repo.label, repo.host);
    if (!links.length) return [];
    const uniqueCwds = [...new Set(links.flatMap(link => {
      const session = link.sessionId ? this.store.getSession(link.sessionId) : undefined;
      if (session) return [session.cwd];
      const wt = link.worktreeId ? this.store.getWorktreeById(link.worktreeId) : undefined;
      return wt ? [wt.path] : [];
    }))];
    const branchPairs = await Promise.all(uniqueCwds.map(async sessionCwd => [
      sessionCwd,
      await readGitBranchStatus(sessionCwd).catch(() => EMPTY_GIT_BRANCH_STATUS),
    ] as const));
    const branchByCwd = new Map<string, GitBranchStatus>(branchPairs);
    const latestTasks = this.store.listLatestTasksBySession();
    return this.enrichLifecycleItems(links, branchByCwd, latestTasks);
  }

  async getSessionEnvironment(sessionId: string, refresh = false): Promise<SessionEnvironmentSnapshot> {
    this.watchedSessions.set(sessionId, Date.now());
    return this.syncSessionEnvironment(sessionId, refresh);
  }

  async syncSessionEnvironment(sessionId: string, syncRemote = false): Promise<SessionEnvironmentSnapshot> {
    if (!syncRemote) {
      const existing = this.inflightSessions.get(sessionId);
      if (existing) return existing;
    }
    const promise = this.runSyncSessionEnvironment(sessionId, syncRemote);
    this.inflightSessions.set(sessionId, promise);
    try {
      return await promise;
    } finally {
      if (this.inflightSessions.get(sessionId) === promise) {
        this.inflightSessions.delete(sessionId);
      }
    }
  }

  private async runSyncSessionEnvironment(sessionId: string, syncRemote: boolean): Promise<SessionEnvironmentSnapshot> {
    const session = this.runtime.getSession(sessionId);
    const [repoResolution, gitStatus] = await Promise.all([
      resolveGitRepository(session.cwd).catch(() => ({ status: 'not-repository' as const })),
      readGitBranchStatus(session.cwd).catch(() => EMPTY_GIT_BRANCH_STATUS),
    ]);

    const repo = repoResolution.status === 'ready' ? repoResolution : null;
    if (repo) this.rememberRepo(repo, session.cwd);

    let links = this.store.listSessionGitHubLinks(sessionId);
    const shouldSyncRemote = Boolean(
      repo && (syncRemote || links.length > 0 || (gitStatus.currentBranch && !DEFAULT_BRANCHES.has(gitStatus.currentBranch))),
    );
    const syncedAt = new Date().toISOString();
    let anyChanged = false;

    if (repo && shouldSyncRemote) {
      try {
        const inbox = await this.client.listInbox(session.cwd);
        const branch = gitStatus.currentBranch;
        const inboxPrs = inbox.status === 'ready'
          ? inbox.items.filter((item): item is Extract<typeof item, { kind: 'pullRequest' }> => item.kind === 'pullRequest')
          : [];
        const inboxIssues = inbox.status === 'ready'
          ? inbox.items.filter((item): item is Extract<typeof item, { kind: 'issue' }> => item.kind === 'issue')
          : [];

        if (branch && !DEFAULT_BRANCHES.has(branch)) {
          const matchingPr = inboxPrs
            .filter(pr => pr.headRefName === branch)
            .sort((left, right) => {
              if (left.state === 'OPEN' && right.state !== 'OPEN') return -1;
              if (left.state !== 'OPEN' && right.state === 'OPEN') return 1;
              return right.updatedAt.localeCompare(left.updatedAt);
            })[0];

          if (matchingPr) {
            const detail = await this.client.getPullRequest(session.cwd, matchingPr.number).catch(() => null);
            const closingIssues = detail ? extractClosingIssueNumbers(detail.title, detail.body, repo.label) : [];
            const activeIssueLink = links.find(link =>
              link.issueNumber !== null && (
                closingIssues.includes(link.issueNumber)
                || (link.prNumber === null && links.filter(candidate => candidate.prNumber === null).length === 1)
              ));
            const targetIssueNumber = activeIssueLink?.issueNumber ?? closingIssues[0] ?? null;
            const targetIssueSummary = targetIssueNumber !== null
              ? inboxIssues.find(issue => issue.number === targetIssueNumber)
              : undefined;

            const upsertInput: UpsertGitHubLinkInput = {
              sessionId,
              repository: repo.label,
              host: repo.host,
              issueNumber: targetIssueNumber,
              ...(targetIssueSummary ? {
                issueTitle: targetIssueSummary.title,
                issueUrl: targetIssueSummary.url,
                issueState: targetIssueSummary.state,
              } : {}),
              prNumber: matchingPr.number,
              prTitle: detail?.title ?? matchingPr.title,
              prUrl: detail?.url ?? matchingPr.url,
              prState: detail?.state ?? matchingPr.state,
              prIsDraft: detail?.isDraft ?? matchingPr.isDraft,
              prHeadRef: detail?.headRefName ?? matchingPr.headRefName,
              prBaseRef: detail?.baseRefName ?? matchingPr.baseRefName,
              ...(detail?.headRefOid ?? matchingPr.headRefOid
                ? { prHeadOid: detail?.headRefOid ?? matchingPr.headRefOid }
                : {}),
              ...(detail ? {
                prMergeable: detail.mergeable,
                prReviewDecision: detail.reviewDecision,
                checksSummary: summarizeChecks(detail.checks),
                commitCount: detail.commits.length,
              } : {}),
              commentCount: detail?.commentCount ?? matchingPr.commentCount,
              linkSource: closingIssues.length > 0 ? 'closing_reference' : 'branch',
              syncedAt,
            };
            if (this.store.upsertGitHubLink(upsertInput).changed) anyChanged = true;
          }
        }

        links = this.store.listSessionGitHubLinks(sessionId);
        for (const link of links) {
          if (link.issueNumber !== null) {
            const summary = inboxIssues.find(item => item.number === link.issueNumber);
            if (summary) {
              const res = this.store.upsertGitHubLink({
                sessionId,
                repository: repo.label,
                host: repo.host,
                issueNumber: link.issueNumber,
                issueTitle: summary.title,
                issueUrl: summary.url,
                issueState: summary.state,
                prNumber: link.prNumber,
                ...(link.prNumber === null ? { commentCount: summary.commentCount } : {}),
                linkSource: link.linkSource,
                syncedAt,
              });
              if (res.changed) anyChanged = true;
            }
          }
          if (link.prNumber !== null) {
            const prDetail = await this.client.getPullRequest(session.cwd, link.prNumber).catch(() => null);
            if (prDetail) {
              const closingIssues = link.issueNumber === null
                ? extractClosingIssueNumbers(prDetail.title, prDetail.body, repo.label)
                : [];
              const issueNumber = link.issueNumber ?? closingIssues[0] ?? null;
              const issueSummary = issueNumber !== null ? inboxIssues.find(item => item.number === issueNumber) : undefined;
              const res = this.store.upsertGitHubLink({
                sessionId,
                repository: repo.label,
                host: repo.host,
                issueNumber,
                ...(issueSummary ? {
                  issueTitle: issueSummary.title,
                  issueUrl: issueSummary.url,
                  issueState: issueSummary.state,
                } : {}),
                prNumber: prDetail.number,
                prTitle: prDetail.title,
                prUrl: prDetail.url,
                prState: prDetail.state,
                prIsDraft: prDetail.isDraft,
                prHeadRef: prDetail.headRefName,
                prBaseRef: prDetail.baseRefName,
                prHeadOid: prDetail.headRefOid ?? link.prHeadOid,
                prMergeable: prDetail.mergeable,
                prReviewDecision: prDetail.reviewDecision,
                checksSummary: summarizeChecks(prDetail.checks),
                commentCount: prDetail.commentCount,
                commitCount: prDetail.commits.length,
                linkSource: link.linkSource,
                syncedAt,
              });
              if (res.changed) anyChanged = true;
            }
          }
        }
      } catch {
        // Offline, unauthenticated, or rate-limited remote fetches must not break session environment snapshots.
      }
      links = this.store.listSessionGitHubLinks(sessionId);
    }

    const hasPendingChecks = links.some(link => link.prState === 'OPEN' && (link.checksSummary?.pending ?? 0) > 0);
    if (hasPendingChecks) this.pendingCheckSessions.add(sessionId);
    else this.pendingCheckSessions.delete(sessionId);

    if (anyChanged) {
      this.emitSessionGitHubUpdated(sessionId, repo?.label ?? null, syncedAt);
    }

    const branchMap = new Map<string, GitBranchStatus>([[session.cwd, gitStatus]]);
    const latestTask = this.store.getLatestTaskSummary(sessionId);
    const taskMap = new Map<string, TaskSummary>();
    if (latestTask) taskMap.set(sessionId, latestTask);

    return {
      sessionId,
      device: this.device,
      cwd: session.cwd,
      git: gitStatus,
      repository: repo ? { host: repo.host, label: repo.label, url: repo.url } : null,
      links: this.enrichLifecycleItems(links, branchMap, taskMap),
      syncedAt,
    };
  }

  async linkSessionItem(sessionId: string, input: LinkSessionGitHubInput): Promise<SessionEnvironmentSnapshot> {
    const session: SessionRecord = this.runtime.getSession(sessionId);
    if (session.kind === 'worker') {
      throw new HttpError(403, 'Worker sessions are read-only');
    }
    const repo = await this.client.requireRepository(session.cwd);
    const source: GitHubLinkSource = input.linkSource ?? 'manual';

    let issueNumber = input.issueNumber ?? null;
    let prNumber = input.prNumber ?? null;
    let kind = input.kind;

    if (input.urlOrRef) {
      const parsed = parseGitHubReferenceInput(input.urlOrRef, kind ?? 'issue');
      if (!parsed) throw new HttpError(400, 'Enter a valid GitHub issue/PR number (#123) or URL');
      if (parsed.repository && parsed.repository.toLowerCase() !== repo.label.toLowerCase()) {
        throw new HttpError(400, `Reference belongs to ${parsed.repository}, expected ${repo.label}`);
      }
      kind = parsed.kind;
      if (parsed.kind === 'issue') issueNumber = parsed.number;
      else prNumber = parsed.number;
    } else if (input.number !== undefined) {
      if (kind === 'pullRequest') prNumber = input.number;
      else issueNumber = input.number;
    }

    if (issueNumber === null && prNumber === null) {
      throw new HttpError(400, 'Provide a GitHub issue or pull request number');
    }

    const syncedAt = new Date().toISOString();
    let issueDetail: GitHubIssueDetail | null = null;
    let prDetail: PullRequestDetail | null = null;

    if (issueNumber !== null) {
      try {
        issueDetail = await this.client.getIssue(session.cwd, issueNumber);
      } catch (error) {
        if (!input.issueTitle && !input.issueUrl) throw error;
      }
    }
    if (prNumber !== null) {
      try {
        prDetail = await this.client.getPullRequest(session.cwd, prNumber);
        if (issueNumber === null) {
          const closing = extractClosingIssueNumbers(prDetail.title, prDetail.body, repo.label);
          if (closing[0] !== undefined) {
            issueNumber = closing[0];
            issueDetail = await this.client.getIssue(session.cwd, issueNumber).catch(() => null);
          }
        }
      } catch (error) {
        if (!input.prTitle && !input.prUrl) throw error;
      }
    }

    const res = this.store.upsertGitHubLink({
      sessionId,
      repository: repo.label,
      host: repo.host,
      issueNumber,
      ...(issueDetail
        ? { issueTitle: issueDetail.title, issueState: issueDetail.state }
        : input.issueTitle !== undefined ? { issueTitle: input.issueTitle } : {}),
      issueUrl: issueDetail?.url ?? input.issueUrl ?? (issueNumber !== null ? `${repo.url}/issues/${issueNumber}` : null),
      prNumber,
      ...(prDetail
        ? { prTitle: prDetail.title }
        : input.prTitle !== undefined ? { prTitle: input.prTitle } : {}),
      prUrl: prDetail?.url ?? input.prUrl ?? (prNumber !== null ? `${repo.url}/pull/${prNumber}` : null),
      ...(prDetail ? {
        prState: prDetail.state,
        prIsDraft: prDetail.isDraft,
        prHeadRef: prDetail.headRefName,
        prBaseRef: prDetail.baseRefName,
        ...(prDetail.headRefOid ? { prHeadOid: prDetail.headRefOid } : {}),
        prMergeable: prDetail.mergeable,
        prReviewDecision: prDetail.reviewDecision,
        checksSummary: summarizeChecks(prDetail.checks),
        commitCount: prDetail.commits.length,
      } : {
        ...(input.prHeadRef !== undefined ? { prHeadRef: input.prHeadRef } : {}),
        ...(input.prBaseRef !== undefined ? { prBaseRef: input.prBaseRef } : {}),
      }),
      ...((prDetail?.commentCount ?? issueDetail?.commentCount) !== undefined
        ? { commentCount: prDetail?.commentCount ?? issueDetail?.commentCount }
        : {}),
      linkSource: source,
      syncedAt,
    });

    if (res.changed) {
      this.emitSessionGitHubUpdated(sessionId, repo.label, syncedAt);
    }

    return this.getSessionEnvironment(sessionId, false);
  }

  async unlinkSessionItem(sessionId: string, linkId: string): Promise<SessionEnvironmentSnapshot> {
    const session = this.runtime.getSession(sessionId);
    if (session.kind === 'worker') {
      throw new HttpError(403, 'Worker sessions are read-only');
    }
    const removed = this.store.unlinkGitHubLink(sessionId, linkId);
    if (!removed) {
      throw new HttpError(404, 'GitHub link not found');
    }
    const repo = await resolveGitRepository(session.cwd).catch(() => ({ status: 'not-repository' as const }));
    this.emitSessionGitHubUpdated(sessionId, repo.status === 'ready' ? repo.label : null, new Date().toISOString());
    return this.getSessionEnvironment(sessionId, false);
  }

  async createPullRequest(input: {
    cwd: string;
    title: string;
    body?: string;
    head?: string;
    base: string;
    draft?: boolean;
    push?: boolean;
    sessionId?: string | null;
    worktreeId?: string | null;
    boardItemId?: string | null;
    closesIssueNumber?: number | null;
    projectId?: string | null;
  }): Promise<CreatePullRequestResult> {
    const repo = await this.client.requireRepository(input.cwd);
    const gitStatus = await readGitBranchStatus(input.cwd).catch(() => EMPTY_GIT_BRANCH_STATUS);
    const headBranch = input.head?.trim() || gitStatus.currentBranch;
    if (!headBranch) {
      throw new HttpError(400, 'Cannot determine head branch to create a pull request');
    }
    if (input.push !== false) {
      await this.client.pushBranch(input.cwd, headBranch);
    }
    let body = input.body?.trim() ?? '';
    if (input.closesIssueNumber && !new RegExp(`#${input.closesIssueNumber}\\b`).test(body)) {
      body = body ? `${body}\n\nCloses #${input.closesIssueNumber}` : `Closes #${input.closesIssueNumber}`;
    }
    const detail = await this.client.createPullRequest(input.cwd, {
      title: input.title.trim(),
      body,
      head: headBranch,
      base: input.base.trim(),
      draft: input.draft,
    });
    const matchedWorktree = input.worktreeId
      ? this.store.getWorktreeById(input.worktreeId)
      : this.store.getWorktreeByPath(input.cwd);
    const resolvedWorktreeId = input.worktreeId ?? matchedWorktree?.id ?? null;
    const resolvedSessionId = input.sessionId ?? null;
    const syncedAt = detail.syncedAt ?? new Date().toISOString();

    let savedLink: GitHubSessionLinkRecord | null = null;
    if (resolvedSessionId || resolvedWorktreeId) {
      const upsert = this.store.upsertGitHubLink({
        sessionId: resolvedSessionId,
        worktreeId: resolvedWorktreeId,
        repository: repo.label,
        host: repo.host,
        issueNumber: input.closesIssueNumber ?? null,
        prNumber: detail.number,
        prTitle: detail.title,
        prUrl: detail.url,
        prState: detail.state,
        prIsDraft: detail.isDraft,
        prHeadRef: detail.headRefName,
        prBaseRef: detail.baseRefName,
        prHeadOid: detail.headRefOid ?? null,
        prMergeable: detail.mergeable,
        prReviewDecision: detail.reviewDecision,
        checksSummary: summarizeChecks(detail.checks),
        commentCount: detail.commentCount,
        commitCount: detail.commits.length,
        linkSource: 'manual',
        syncedAt,
      });
      savedLink = upsert.record;
      if (savedLink) this.onLinkChangedHandler?.(savedLink);
      if (resolvedSessionId) {
        this.emitSessionGitHubUpdated(resolvedSessionId, repo.label, syncedAt);
      }
    }

    let boardItem = input.boardItemId ? this.store.getBoardItem(input.boardItemId) ?? null : null;
    if (!boardItem && resolvedSessionId) {
      boardItem = this.store.getBoardItemBySessionId(resolvedSessionId) ?? null;
    }
    if (!boardItem && resolvedWorktreeId) {
      boardItem = this.store.getBoardItemByWorktreeId(resolvedWorktreeId) ?? null;
    }
    if (boardItem && savedLink) {
      boardItem = this.store.updateBoardItem(boardItem.id, {
        githubLinkId: savedLink.id,
        ...(resolvedWorktreeId && !boardItem.worktreeId ? { worktreeId: resolvedWorktreeId } : {}),
        ...(resolvedSessionId && !boardItem.sessionId ? { sessionId: resolvedSessionId } : {}),
      }) ?? boardItem;
    } else if (!boardItem && savedLink) {
      boardItem = this.store.createBoardItem({
        projectId: input.projectId ?? matchedWorktree?.projectId ?? null,
        title: detail.title,
        sessionId: resolvedSessionId,
        worktreeId: resolvedWorktreeId,
        githubLinkId: savedLink.id,
      });
    }

    return { pullRequest: detail, link: savedLink, boardItem };
  }

  async checkoutPullRequestToWorktree(
    worktrees: WorktreeService,
    input: {
      repoPath: string;
      number: number;
      branchName?: string;
      worktreePath?: string;
      projectId?: string | null;
    },
  ): Promise<CheckoutPullRequestWorktreeResult> {
    const repo = await this.client.requireRepository(input.repoPath);
    const detail = await this.client.getPullRequest(input.repoPath, input.number);
    const fetchedRef = await this.client.fetchPullRequestHead(input.repoPath, input.number, detail.headRefName);
    const branchName = input.branchName?.trim() || `echora/pr-${detail.number}`;
    const existingList = await worktrees.listWorktrees([input.repoPath]);
    const existingByBranch = existingList.find(
      wt => !wt.isMain && (wt.branch === branchName || wt.branch === detail.headRefName),
    );

    const created = existingByBranch
      ? await worktrees.createOrReuseWorktree({
          repoPath: input.repoPath,
          mode: 'reuse',
          reusePath: existingByBranch.path,
          title: `PR #${detail.number}: ${detail.title}`,
          projectId: input.projectId ?? null,
        })
      : await worktrees.createOrReuseWorktree({
          repoPath: input.repoPath,
          mode: 'create',
          baseRef: fetchedRef,
          branchName,
          ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
          title: `PR #${detail.number}: ${detail.title}`,
          projectId: input.projectId ?? null,
        });

    const closingIssues = extractClosingIssueNumbers(detail.title, detail.body, repo.label);
    const syncedAt = detail.syncedAt ?? new Date().toISOString();
    const upsert = this.store.upsertGitHubLink({
      worktreeId: created.worktree.id,
      repository: repo.label,
      host: repo.host,
      issueNumber: closingIssues[0] ?? null,
      prNumber: detail.number,
      prTitle: detail.title,
      prUrl: detail.url,
      prState: detail.state,
      prIsDraft: detail.isDraft,
      prHeadRef: detail.headRefName,
      prBaseRef: detail.baseRefName,
      prHeadOid: detail.headRefOid ?? null,
      prMergeable: detail.mergeable,
      prReviewDecision: detail.reviewDecision,
      checksSummary: summarizeChecks(detail.checks),
      commentCount: detail.commentCount,
      commitCount: detail.commits.length,
      linkSource: 'manual',
      syncedAt,
    });
    const link = upsert.record!;
    this.onLinkChangedHandler?.(link);

    const existingBoardItem = this.store.getBoardItemByWorktreeId(created.worktree.id)
      ?? this.store.getBoardItemByGitHubLinkId(link.id);
    const boardItem = existingBoardItem
      ? (this.store.updateBoardItem(existingBoardItem.id, {
          worktreeId: created.worktree.id,
          githubLinkId: link.id,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        }) ?? existingBoardItem)
      : this.store.createBoardItem({
          projectId: input.projectId ?? created.worktree.projectId ?? null,
          title: `PR #${detail.number}: ${detail.title}`,
          notes: detail.url,
          worktreeId: created.worktree.id,
          githubLinkId: link.id,
        });

    return {
      worktree: created.worktree,
      reused: created.reused,
      link,
      boardItem,
    };
  }
}
