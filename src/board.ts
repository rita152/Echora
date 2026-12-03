import { EventEmitter } from 'node:events';
import { isAbsolute } from 'node:path';
import { promptWithReferences, readStoredPrompt } from './conversation.js';
import { deriveBoardLifecycle } from './board-rules.js';
import {
  agentHarnessIdSchema,
  formatBoardGitHubSourceKey,
  thinkingLevelSchema,
  type AgentHarnessId,
  type BoardColumn,
  type BoardGitHubSource,
  type BoardGitHubSyncRepoResult,
  type BoardGitHubSyncResponse,
  type BoardItemRecord,
  type BoardItemSnapshot,
  type BoardPriority,
  type BoardQueueRunNextResult,
  type BoardStreamEvent,
  type BoardWorkerCounts,
  type DraftTaskConfig,
  type EventRecord,
  type GitHubLifecycleItem,
  type GitHubSessionLinkRecord,
  type ModelSelection,
  type SessionRecord,
  type TaskImage,
  type TaskRecord,
  type TaskSummary,
  type ThinkingLevel,
  type WorktreeSummary,
  type WorktreeSyncRecord,
} from './domain.js';
import { HttpError, errorMessage } from './errors.js';
import type { GitHubSyncService } from './github-sync.js';
import type { ImageAssetService } from './image-assets.js';
import type { Runtime } from './runtime.js';
import type { Store } from './store.js';
import { assertDeviceDirectoryAccess, type ServerDevicePolicy } from './workspace.js';
import type { WorktreeService } from './worktree.js';
import { readGitBranchStatus, resolveGitRepository, type GitBranchStatus } from './github-client.js';

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildBodyPreview(body: string | null | undefined, maxLength = 600): string | null {
  const trimmed = body?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength - 1).trimEnd()}…`;
}

function buildGitHubDispatchPrompt(item: BoardItemRecord, gh: BoardGitHubSource): string {
  const label = gh.kind === 'pull_request' ? `GitHub PR #${gh.number}` : `GitHub Issue #${gh.number}`;
  const lines = [
    `Resolve ${label}: ${item.title}`,
    `Repository: ${gh.owner}/${gh.repo}`,
    `URL: ${gh.url}`,
  ];
  if (gh.headBranch) {
    lines.push(`Branch: ${gh.headBranch}${gh.baseBranch ? ` -> ${gh.baseBranch}` : ''}`);
  }
  if (gh.bodyPreview?.trim()) {
    lines.push('', 'Details:', gh.bodyPreview.trim());
  }
  return lines.join('\n');
}

function sameGitHubSource(a: BoardGitHubSource | null | undefined, b: BoardGitHubSource): boolean {
  if (!a) return false;
  return a.host === b.host
    && a.owner === b.owner
    && a.repo === b.repo
    && a.kind === b.kind
    && a.number === b.number
    && a.url === b.url
    && a.state === b.state
    && (a.author ?? null) === (b.author ?? null)
    && Boolean(a.draft) === Boolean(b.draft)
    && (a.headBranch ?? null) === (b.headBranch ?? null)
    && (a.baseBranch ?? null) === (b.baseBranch ?? null)
    && (a.bodyPreview ?? null) === (b.bodyPreview ?? null)
    && (a.updatedAt ?? null) === (b.updatedAt ?? null)
    && JSON.stringify(a.labels ?? []) === JSON.stringify(b.labels ?? []);
}

function repoCwdKey(host: string, owner: string, repo: string): string {
  return `${host.trim().toLowerCase()}/${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}`;
}

export interface CreateBoardItemInput {
  id?: string;
  projectId?: string | null;
  title: string;
  notes?: string;
  columnOverride?: BoardColumn | null;
  sortOrder?: number;
  priority?: BoardPriority;
  dueDate?: string | null;
  goal?: string | null;
  pinned?: boolean;
  sessionId?: string | null;
  worktreeId?: string | null;
  githubLinkId?: string | null;
  githubSource?: BoardGitHubSource | null;
  scheduleId?: string | null;
  draftConfig?: DraftTaskConfig | null;
  githubImport?: {
    cwd: string;
    kind: 'issue' | 'pullRequest';
    number: number;
  };
}

export interface UpdateBoardItemPatch {
  projectId?: string | null;
  title?: string;
  notes?: string;
  columnOverride?: BoardColumn | null;
  sortOrder?: number;
  priority?: BoardPriority;
  dueDate?: string | null;
  goal?: string | null;
  pinned?: boolean;
  archived?: boolean;
  sessionId?: string | null;
  worktreeId?: string | null;
  githubLinkId?: string | null;
  draftConfig?: DraftTaskConfig | null;
  reviewSeenAt?: string | null;
  markReviewed?: boolean;
  completedAt?: string | null;
}

export interface DispatchBoardItemInput {
  clientId: string;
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
  harness?: AgentHarnessId | null;
  harnessConfig?: Record<string, unknown> | null;
  model?: ModelSelection | null;
  thinkingLevel?: ThinkingLevel | null;
  mode?: 'default' | 'plan' | 'debug';
  permission?: 'full' | 'workspace' | 'read-only';
  sendAsGoal?: boolean;
  images?: Array<{ type: 'image'; data: string; mimeType: string; assetId?: string }>;
}

export interface DeleteBoardItemOptions {
  mode?: 'archive' | 'delete';
  removeWorktree?: boolean;
  deleteBranch?: boolean;
  forceWorktree?: boolean;
}

export class BoardService {
  readonly streamEvents = new EventEmitter();
  private streamSeq = 0;
  private readonly globalEventListener: (event: EventRecord) => void;
  private readonly projectCwdMap = new Map<string, string>();
  private readonly repoCwdMap = new Map<string, string>();
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly runtime: Runtime,
    private readonly worktrees: WorktreeService,
    private readonly githubSync: GitHubSyncService,
    private readonly imageAssets: ImageAssetService,
    private readonly device: ServerDevicePolicy,
  ) {
    this.streamEvents.setMaxListeners(0);
    this.globalEventListener = (event: EventRecord) => {
      if (!event.type.startsWith('task.')) return;
      const session = this.store.getSession(event.sessionId);
      if (!session || session.kind === 'side_chat') return;
      const parentSession = session.parentSessionId ? this.store.getSession(session.parentSessionId) : undefined;
      const boardItem = this.store.getBoardItemBySessionId(session.id)
        ?? (parentSession ? this.store.getBoardItemBySessionId(parentSession.id) : undefined);
      if (!boardItem && session.kind === 'worker' && parentSession?.kind !== 'orchestrator') return;
      this.emitStream('board.item_updated', {
        sessionId: event.sessionId,
        boardItemId: boardItem?.id ?? `session:${event.sessionId}`,
        reason: event.type,
      });
    };
    this.runtime.globalEvents.on('event', this.globalEventListener);
    this.githubSync.setOnLinkChanged((link) => {
      const boardItem = this.store.getBoardItemByGitHubLinkId(link.id)
        ?? (link.sessionId ? this.store.getBoardItemBySessionId(link.sessionId) : undefined)
        ?? (link.worktreeId ? this.store.getBoardItemByWorktreeId(link.worktreeId) : undefined);
      this.emitStream('board.item_updated', {
        sessionId: link.sessionId,
        worktreeId: link.worktreeId ?? null,
        boardItemId: boardItem?.id ?? (link.sessionId ? `session:${link.sessionId}` : null),
        reason: 'github.link_updated',
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.runtime.globalEvents.off('event', this.globalEventListener);
    this.streamEvents.removeAllListeners();
  }

  private emitStream(type: BoardStreamEvent['type'], data: unknown): void {
    const event: BoardStreamEvent = {
      id: ++this.streamSeq,
      type,
      data,
      createdAt: new Date().toISOString(),
    };
    this.streamEvents.emit('event', event);
  }

  private buildWorkerCounts(sessions: readonly SessionRecord[], latestTasks: Map<string, TaskSummary>): Map<string, BoardWorkerCounts> {
    const counts = new Map<string, BoardWorkerCounts>();
    for (const session of sessions) {
      if (session.kind !== 'worker' || !session.parentSessionId) continue;
      const entry = counts.get(session.parentSessionId) ?? { total: 0, running: 0, completed: 0, failed: 0 };
      entry.total += 1;
      const task = latestTasks.get(session.id);
      if (task?.status === 'queued' || task?.status === 'running') entry.running += 1;
      else if (task?.status === 'completed') entry.completed += 1;
      else if (task?.status === 'failed' || task?.status === 'interrupted') entry.failed += 1;
      counts.set(session.parentSessionId, entry);
    }
    return counts;
  }

  async getSnapshot(options: {
    projectId?: string;
    deviceId?: string;
    includeArchived?: boolean;
    repoPaths?: string[];
  } = {}): Promise<BoardItemSnapshot[]> {
    const allItems = this.store.listBoardItems({ includeArchived: true });
    const items = options.includeArchived ? allItems : allItems.filter(item => !item.archived);
    const sessions = this.store.listSessions();
    const latestTasks = this.store.listLatestTasksBySession();
    const workerCounts = this.buildWorkerCounts(sessions, latestTasks);
    const worktreeRecords = this.store.listWorktreeRecords();
    const activeLinks = this.store.listAllActiveGitHubLinks();
    const schedules = this.store.listScheduledTasks();
    const syncRecords = this.store.listWorktreeSyncRecords({ limit: 100 });

    const liveWorktrees = await this.worktrees
      .listWorktrees(options.repoPaths ?? [], options.deviceId && options.deviceId !== 'all' ? options.deviceId : undefined)
      .catch(() => [] as WorktreeSummary[]);

    const sessionById = new Map(sessions.map(s => [s.id, s]));
    const worktreeRecordById = new Map(worktreeRecords.map(w => [w.id, w]));
    const worktreeRecordByPath = new Map(worktreeRecords.map(w => [w.path, w]));
    const worktreeSummaryById = new Map(liveWorktrees.map(w => [w.id, w]));
    const worktreeSummaryByPath = new Map(liveWorktrees.map(w => [w.path, w]));
    const scheduleById = new Map(schedules.map(s => [s.id, s]));

    const linkById = new Map<string, GitHubSessionLinkRecord>();
    const linkBySessionId = new Map<string, GitHubSessionLinkRecord>();
    const linkByWorktreeId = new Map<string, GitHubSessionLinkRecord>();
    for (const link of activeLinks) {
      linkById.set(link.id, link);
      if (link.sessionId && !linkBySessionId.has(link.sessionId)) {
        linkBySessionId.set(link.sessionId, link);
      }
      if (link.worktreeId && !linkByWorktreeId.has(link.worktreeId)) {
        linkByWorktreeId.set(link.worktreeId, link);
      }
    }

    const latestSyncBySource = new Map<string, WorktreeSyncRecord>();
    for (const sync of syncRecords) {
      if (!latestSyncBySource.has(sync.sourcePath)) {
        latestSyncBySource.set(sync.sourcePath, sync);
      }
    }

    const branchByCwd = new Map<string, GitBranchStatus>();
    for (const wt of liveWorktrees) {
      branchByCwd.set(wt.path, {
        isRepository: true,
        rootPath: wt.repoRoot,
        currentBranch: wt.branch,
        dirtyFileCount: wt.dirtyFileCount,
      });
    }
    const missingCwds = new Set<string>();
    for (const link of activeLinks) {
      const cwd = (link.sessionId ? sessionById.get(link.sessionId)?.cwd : undefined)
        ?? (link.worktreeId ? worktreeRecordById.get(link.worktreeId)?.path : undefined);
      if (cwd && !branchByCwd.has(cwd)) missingCwds.add(cwd);
    }
    await Promise.all([...missingCwds].map(async cwd => {
      const status = await readGitBranchStatus(cwd).catch(() => ({
        isRepository: false,
        rootPath: null,
        currentBranch: null,
        dirtyFileCount: 0,
      }));
      branchByCwd.set(cwd, status);
    }));

    const enrichedLinks = this.githubSync.enrichLifecycleItems(activeLinks, branchByCwd, latestTasks);
    const enrichedById = new Map<string, GitHubLifecycleItem>(enrichedLinks.map(item => [item.id, item]));

    const boundSessionIds = new Set<string>();
    for (const item of allItems) {
      if (item.sessionId) boundSessionIds.add(item.sessionId);
    }
    const snapshots: BoardItemSnapshot[] = [];

    const buildSnapshot = (item: BoardItemRecord, synthetic = false): BoardItemSnapshot => {
      const session = item.sessionId ? sessionById.get(item.sessionId) ?? null : null;
      const latestTask = item.sessionId ? latestTasks.get(item.sessionId) ?? null : null;
      const workers = item.sessionId
        ? (workerCounts.get(item.sessionId) ?? { total: 0, running: 0, completed: 0, failed: 0 })
        : { total: 0, running: 0, completed: 0, failed: 0 };

      const wtRecord =
        (item.worktreeId ? worktreeRecordById.get(item.worktreeId) : undefined)
        ?? (session?.worktreeId ? worktreeRecordById.get(session.worktreeId) : undefined)
        ?? (session ? worktreeRecordByPath.get(session.cwd) : undefined)
        ?? null;

      const worktree =
        (item.worktreeId ? worktreeSummaryById.get(item.worktreeId) : undefined)
        ?? (wtRecord ? worktreeSummaryByPath.get(wtRecord.path) : undefined)
        ?? (session ? worktreeSummaryByPath.get(session.cwd) : undefined)
        ?? null;

      const rawLink =
        (item.githubLinkId ? linkById.get(item.githubLinkId) : undefined)
        ?? (item.sessionId ? linkBySessionId.get(item.sessionId) : undefined)
        ?? (wtRecord ? linkByWorktreeId.get(wtRecord.id) : undefined)
        ?? (worktree ? linkByWorktreeId.get(worktree.id) : undefined)
        ?? null;

      const githubLink = rawLink ? (enrichedById.get(rawLink.id) ?? null) : null;
      const syncKey = worktree?.path ?? session?.cwd ?? null;
      const latestSync = syncKey ? (latestSyncBySource.get(syncKey) ?? null) : null;
      const schedule = item.scheduleId ? scheduleById.get(item.scheduleId) ?? null : null;
      const resolvedProjectId =
        item.projectId
        ?? session?.projectId
        ?? wtRecord?.projectId
        ?? worktree?.projectId
        ?? null;

      const lifecycle = deriveBoardLifecycle({
        columnOverride: item.columnOverride,
        sessionId: item.sessionId,
        latestTask,
        workers,
        worktree,
        worktreeStatus: wtRecord?.status ?? null,
        githubLink,
        githubSource: item.githubSource ?? null,
        latestSync,
        reviewSeenAt: item.reviewSeenAt,
      });

      return {
        ...item,
        projectId: resolvedProjectId,
        worktreeId: item.worktreeId ?? wtRecord?.id ?? null,
        githubLinkId: item.githubLinkId ?? rawLink?.id ?? null,
        column: lifecycle.column,
        derivedColumn: lifecycle.derivedColumn,
        attentionReasons: lifecycle.attentionReasons,
        session,
        latestTask,
        workers,
        worktree,
        worktreeStatus: wtRecord?.status ?? null,
        githubLink,
        latestSync,
        scheduleTitle: schedule?.title ?? null,
        ...(synthetic ? { synthetic: true } : {}),
      };
    };

    for (const item of items) {
      snapshots.push(buildSnapshot(item, false));
    }

    // Synthesize snapshots for orchestrator sessions that do not yet have a board_items row
    for (const session of sessions) {
      if (session.kind !== 'orchestrator' || boundSessionIds.has(session.id)) continue;
      const latestTask = latestTasks.get(session.id) ?? null;
      const wtRecord = (session.worktreeId ? worktreeRecordById.get(session.worktreeId) : undefined)
        ?? worktreeRecordByPath.get(session.cwd);
      const wtSummary = worktreeSummaryByPath.get(session.cwd);
      const hasIsolatedWorktree = Boolean((wtSummary && !wtSummary.isMain) || wtRecord);
      const hasLink = linkBySessionId.has(session.id);
      if (!latestTask && !hasIsolatedWorktree && !hasLink) continue;

      const syntheticItem: BoardItemRecord = {
        id: `session:${session.id}`,
        projectId: session.projectId ?? wtRecord?.projectId ?? wtSummary?.projectId ?? null,
        title: latestTask?.title || session.title,
        notes: '',
        columnOverride: null,
        sortOrder: 0,
        priority: 'none',
        dueDate: null,
        goal: null,
        pinned: false,
        archived: false,
        sessionId: session.id,
        worktreeId: session.worktreeId ?? wtRecord?.id ?? null,
        githubLinkId: linkBySessionId.get(session.id)?.id ?? null,
        githubSource: null,
        scheduleId: latestTask ? this.store.getTaskScheduleId(latestTask.id) : null,
        draftConfig: null,
        reviewSeenAt: null,
        createdAt: latestTask?.createdAt ?? session.createdAt,
        updatedAt: latestTask?.finishedAt ?? latestTask?.createdAt ?? session.updatedAt,
        completedAt: latestTask?.status === 'completed' ? (latestTask.finishedAt ?? session.updatedAt) : null,
      };
      snapshots.push(buildSnapshot(syntheticItem, true));
    }

    return snapshots.filter(snap => {
      if (options.projectId !== undefined && snap.projectId !== options.projectId) return false;
      if (options.deviceId && options.deviceId !== 'all') {
        const itemDevice = snap.worktree?.device.id ?? snap.draftConfig?.deviceId ?? 'local';
        if (itemDevice !== options.deviceId) return false;
      }
      return true;
    });
  }

  private materializeSyntheticSessionItem(id: string): BoardItemRecord {
    if (!id.startsWith('session:')) {
      const existing = this.store.getBoardItem(id);
      if (!existing) throw new HttpError(404, `Board item not found: ${id}`);
      return existing;
    }
    const sessionId = id.slice('session:'.length);
    const existing = this.store.getBoardItemBySessionId(sessionId);
    if (existing) return existing;
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const latestTask = this.store.getLatestTaskSummary(sessionId);
    const wt = (session.worktreeId ? this.store.getWorktreeById(session.worktreeId) : undefined)
      ?? this.store.getWorktreeByPath(session.cwd);
    const ghLink = this.store.listSessionGitHubLinks(sessionId)[0] ?? null;
    return this.store.createBoardItem({
      projectId: session.projectId ?? wt?.projectId ?? null,
      title: latestTask?.title || session.title,
      sessionId: session.id,
      worktreeId: session.worktreeId ?? wt?.id ?? null,
      githubLinkId: ghLink?.id ?? null,
      scheduleId: latestTask ? this.store.getTaskScheduleId(latestTask.id) : null,
      createdAt: latestTask?.createdAt ?? session.createdAt,
      updatedAt: latestTask?.finishedAt ?? latestTask?.createdAt ?? session.updatedAt,
      completedAt: latestTask?.status === 'completed' ? (latestTask.finishedAt ?? session.updatedAt) : null,
    });
  }

  async createItem(input: CreateBoardItemInput): Promise<BoardItemRecord> {
    const title = input.title.trim();
    if (!title) throw new HttpError(400, 'Board item title is required');

    let githubLinkId = input.githubLinkId ?? null;
    let githubSource: BoardGitHubSource | null = input.githubSource ?? null;

    if (input.githubImport) {
      const { cwd, kind, number } = input.githubImport;
      const repo = await this.githubSync.client.requireRepository(cwd);
      this.repoCwdMap.set(repoCwdKey(repo.host, repo.owner, repo.name), repo.rootPath);
      if (input.projectId) this.projectCwdMap.set(input.projectId, repo.rootPath);
      const syncedAt = new Date().toISOString();
      let issueNumber: number | null = null;
      let issueTitle: string | null = null;
      let issueUrl: string | null = null;
      let issueState: 'OPEN' | 'CLOSED' | null = null;
      let prNumber: number | null = null;
      let prTitle: string | null = null;
      let prUrl: string | null = null;
      let prState: 'OPEN' | 'CLOSED' | 'MERGED' | null = null;
      let prIsDraft = false;
      let prHeadRef: string | null = null;
      let prBaseRef: string | null = null;
      let prHeadOid: string | null = null;

      if (kind === 'issue') {
        const issue = await this.githubSync.getIssue(cwd, number);
        issueNumber = issue.number;
        issueTitle = issue.title;
        issueUrl = issue.url;
        issueState = issue.state;
        githubSource = {
          host: repo.host,
          owner: repo.owner,
          repo: repo.name,
          kind: 'issue',
          number: issue.number,
          url: issue.url,
          state: issue.state === 'OPEN' ? 'open' : 'closed',
          author: issue.author?.login ?? null,
          labels: issue.labels.map(label => label.name),
          draft: false,
          headBranch: null,
          baseBranch: null,
          bodyPreview: buildBodyPreview(issue.body),
          updatedAt: parseTimestampMs(issue.updatedAt),
        };
      } else {
        const pr = await this.githubSync.getPullRequest(cwd, number);
        prNumber = pr.number;
        prTitle = pr.title;
        prUrl = pr.url;
        prState = pr.state;
        prIsDraft = pr.isDraft;
        prHeadRef = pr.headRefName;
        prBaseRef = pr.baseRefName;
        prHeadOid = pr.headRefOid ?? null;
        githubSource = {
          host: repo.host,
          owner: repo.owner,
          repo: repo.name,
          kind: 'pull_request',
          number: pr.number,
          url: pr.url,
          state: pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open',
          author: pr.author ?? pr.actor?.login ?? null,
          labels: pr.labels.map(label => label.name),
          draft: pr.isDraft,
          headBranch: pr.headRefName,
          baseBranch: pr.baseRefName,
          bodyPreview: buildBodyPreview(pr.body),
          updatedAt: parseTimestampMs(pr.updatedAt),
        };
      }

      if (!githubLinkId && (input.worktreeId || input.sessionId)) {
        const res = this.store.upsertGitHubLink({
          sessionId: input.sessionId ?? null,
          worktreeId: input.worktreeId ?? null,
          repository: repo.label,
          host: repo.host,
          issueNumber,
          issueTitle,
          issueUrl,
          issueState,
          prNumber,
          prTitle,
          prUrl,
          prState,
          prIsDraft,
          prHeadRef,
          prBaseRef,
          prHeadOid,
          linkSource: 'manual',
          syncedAt,
        });
        githubLinkId = res.record?.id ?? null;
      }

      const sourceKey = formatBoardGitHubSourceKey(githubSource);
      const existing = this.store.getBoardItemByGitHubSourceKey(sourceKey);
      if (existing && !existing.archived) {
        const updated = this.store.updateBoardItem(existing.id, {
          githubSource,
          ...(githubLinkId && !existing.githubLinkId ? { githubLinkId } : {}),
          ...(input.projectId !== undefined && existing.projectId === null ? { projectId: input.projectId } : {}),
          ...(input.notes !== undefined && !existing.notes ? { notes: input.notes } : {}),
          ...(input.draftConfig !== undefined && !existing.draftConfig ? { draftConfig: input.draftConfig } : {}),
        }) ?? existing;
        this.emitStream('board.item_updated', { boardItemId: updated.id, reason: 'board.updated' });
        return updated;
      }
    }

    const sortOrder = input.sortOrder
      ?? (this.store.getMaxBoardItemSortOrder(input.projectId ?? null) + 1000);

    const record = this.store.createBoardItem({
      id: input.id,
      projectId: input.projectId ?? null,
      title,
      notes: input.notes ?? '',
      columnOverride: input.columnOverride ?? null,
      sortOrder,
      priority: input.priority ?? 'none',
      dueDate: input.dueDate ?? null,
      goal: input.goal ?? null,
      pinned: input.pinned ?? false,
      sessionId: input.sessionId ?? null,
      worktreeId: input.worktreeId ?? null,
      githubLinkId,
      githubSource,
      scheduleId: input.scheduleId ?? null,
      draftConfig: input.draftConfig ?? null,
    });

    this.emitStream('board.item_updated', { boardItemId: record.id, reason: 'board.created' });
    return record;
  }

  updateItem(id: string, patch: UpdateBoardItemPatch): BoardItemRecord {
    const target = this.materializeSyntheticSessionItem(id);
    const nextReviewSeenAt = patch.markReviewed ? new Date().toISOString() : patch.reviewSeenAt;
    const updated = this.store.updateBoardItem(target.id, {
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(patch.title !== undefined ? { title: patch.title.trim() || target.title } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
      ...(patch.columnOverride !== undefined ? { columnOverride: patch.columnOverride } : {}),
      ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.dueDate !== undefined ? { dueDate: patch.dueDate } : {}),
      ...(patch.goal !== undefined ? { goal: patch.goal } : {}),
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
      ...(patch.worktreeId !== undefined ? { worktreeId: patch.worktreeId } : {}),
      ...(patch.githubLinkId !== undefined ? { githubLinkId: patch.githubLinkId } : {}),
      ...(patch.draftConfig !== undefined ? { draftConfig: patch.draftConfig } : {}),
      ...(nextReviewSeenAt !== undefined ? { reviewSeenAt: nextReviewSeenAt } : {}),
      ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
    });
    if (!updated) throw new HttpError(404, `Board item not found: ${id}`);

    if (patch.title !== undefined && updated.sessionId && this.store.getSession(updated.sessionId)) {
      this.runtime.renameSession(updated.sessionId, updated.title);
    }
    this.emitStream('board.item_updated', { boardItemId: updated.id, sessionId: updated.sessionId, reason: 'board.updated' });
    return updated;
  }

  reorderItems(entries: ReadonlyArray<{ id: string; sortOrder: number }>): BoardItemRecord[] {
    const materialized = entries.map(entry => ({
      id: this.materializeSyntheticSessionItem(entry.id).id,
      sortOrder: entry.sortOrder,
    }));
    const updated = this.store.reorderBoardItems(materialized);
    this.emitStream('board.item_updated', { reason: 'board.reordered' });
    return updated;
  }

  async deleteItem(id: string, options: DeleteBoardItemOptions = {}): Promise<{ deleted: boolean; archived: boolean; removedWorktree: boolean }> {
    const isSessionCard = id.startsWith('session:');
    const target = isSessionCard
      ? this.materializeSyntheticSessionItem(id)
      : this.store.getBoardItem(id);

    if (!target) throw new HttpError(404, `Board item not found: ${id}`);

    let removedWorktree = false;
    if (options.removeWorktree && target.worktreeId) {
      const wt = this.store.getWorktreeById(target.worktreeId);
      if (wt) {
        const res = await this.worktrees.removeWorktree(wt.path, {
          force: options.forceWorktree ?? false,
          deleteBranch: options.deleteBranch ?? false,
        });
        removedWorktree = res.removed;
      }
    }

    // Session-backed cards are synthesized from the session itself, so a hard delete
    // would be undone on the next snapshot. Archive the row as a tombstone instead.
    if (options.mode === 'archive' || isSessionCard || target.sessionId) {
      this.store.updateBoardItem(target.id, { archived: true });
      this.emitStream('board.item_deleted', { boardItemId: target.id, archived: true });
      return { deleted: false, archived: true, removedWorktree };
    }

    this.store.deleteBoardItem(target.id);
    this.emitStream('board.item_deleted', { boardItemId: target.id, archived: false });
    return { deleted: true, archived: false, removedWorktree };
  }

  private resolveFallbackCwd(item: BoardItemRecord, projectId: string | null): string {
    if (projectId) {
      const remembered = this.projectCwdMap.get(projectId);
      if (remembered) return remembered;
    }
    if (item.githubSource) {
      const rememberedRepo = this.repoCwdMap.get(
        repoCwdKey(item.githubSource.host, item.githubSource.owner, item.githubSource.repo),
      );
      if (rememberedRepo) return rememberedRepo;
    }
    if (projectId) {
      const wt = this.store.listWorktreeRecords().find(record => record.projectId === projectId);
      if (wt?.repoRoot) return wt.repoRoot;
      const sess = this.store.listSessions().find(record => record.projectId === projectId);
      if (sess?.cwd) return sess.cwd;
      if (isAbsolute(projectId)) return projectId;
    }
    return '';
  }

  async syncGitHub(
    repos: ReadonlyArray<{ cwd: string; projectId?: string | null }>,
  ): Promise<BoardGitHubSyncResponse> {
    let syncedRepos = 0;
    let created = 0;
    let updated = 0;
    const results: BoardGitHubSyncRepoResult[] = [];

    for (const entry of repos) {
      const projectId = entry.projectId ?? null;
      if (projectId) this.projectCwdMap.set(projectId, entry.cwd);

      let repoResolution;
      try {
        repoResolution = await resolveGitRepository(entry.cwd);
      } catch (error) {
        results.push({
          cwd: entry.cwd,
          projectId,
          status: 'error',
          error: errorMessage(error),
          openIssues: 0,
          openPullRequests: 0,
        });
        continue;
      }

      if (repoResolution.status !== 'ready') {
        results.push({
          cwd: entry.cwd,
          projectId,
          status: repoResolution.status,
          openIssues: 0,
          openPullRequests: 0,
        });
        continue;
      }

      this.repoCwdMap.set(
        repoCwdKey(repoResolution.host, repoResolution.owner, repoResolution.name),
        repoResolution.rootPath,
      );
      if (projectId) this.projectCwdMap.set(projectId, repoResolution.rootPath);

      let inbox;
      try {
        inbox = await this.githubSync.listInbox(entry.cwd);
      } catch (error) {
        const message = errorMessage(error);
        const isAuthError =
          (error instanceof HttpError && error.statusCode === 401)
          || /authentication|bad credentials|not logged in|configure a github token/i.test(message);
        results.push({
          cwd: entry.cwd,
          projectId,
          status: isAuthError ? 'unauthenticated' : 'error',
          repoLabel: repoResolution.label,
          error: message,
          openIssues: 0,
          openPullRequests: 0,
        });
        continue;
      }

      if (inbox.status !== 'ready') {
        results.push({
          cwd: entry.cwd,
          projectId,
          status: inbox.reason,
          openIssues: 0,
          openPullRequests: 0,
        });
        continue;
      }

      syncedRepos += 1;

      const allItems = this.store.listBoardItems({ includeArchived: true });
      const repoLinks = this.store.listRepositoryGitHubLinks(repoResolution.label, repoResolution.host);
      const linkById = new Map(repoLinks.map(link => [link.id, link]));
      const linkBySessionId = new Map<string, GitHubSessionLinkRecord>();
      const linkByWorktreeId = new Map<string, GitHubSessionLinkRecord>();
      for (const link of repoLinks) {
        if (link.sessionId && !linkBySessionId.has(link.sessionId)) linkBySessionId.set(link.sessionId, link);
        if (link.worktreeId && !linkByWorktreeId.has(link.worktreeId)) linkByWorktreeId.set(link.worktreeId, link);
      }

      const itemBySourceKey = new Map<string, BoardItemRecord>();
      const itemByLinkedRef = new Map<string, BoardItemRecord>();
      const setPreferred = (map: Map<string, BoardItemRecord>, key: string, candidate: BoardItemRecord) => {
        const prev = map.get(key);
        if (!prev || (prev.archived && !candidate.archived)) map.set(key, candidate);
      };
      for (const boardItem of allItems) {
        if (boardItem.githubSource) {
          setPreferred(itemBySourceKey, formatBoardGitHubSourceKey(boardItem.githubSource), boardItem);
        }
        const linked = (boardItem.githubLinkId ? linkById.get(boardItem.githubLinkId) : undefined)
          ?? (boardItem.sessionId ? linkBySessionId.get(boardItem.sessionId) : undefined)
          ?? (boardItem.worktreeId ? linkByWorktreeId.get(boardItem.worktreeId) : undefined);
        if (linked) {
          if (linked.issueNumber !== null) setPreferred(itemByLinkedRef, `issue:${linked.issueNumber}`, boardItem);
          if (linked.prNumber !== null) setPreferred(itemByLinkedRef, `pull_request:${linked.prNumber}`, boardItem);
        }
      }

      let nextSortOrder = this.store.getMaxBoardItemSortOrder(projectId) + 1000;
      let openIssues = 0;
      let openPullRequests = 0;
      const inboxStateByKey = new Map<string, { state: 'open' | 'closed' | 'merged'; updatedAt: number | null; url: string }>();

      for (const ghItem of inbox.items) {
        const kind: BoardGitHubSource['kind'] = ghItem.kind === 'issue' ? 'issue' : 'pull_request';
        const state: BoardGitHubSource['state'] =
          ghItem.kind === 'pullRequest'
            ? (ghItem.state === 'MERGED' ? 'merged' : ghItem.state === 'CLOSED' ? 'closed' : 'open')
            : (ghItem.state === 'CLOSED' ? 'closed' : 'open');
        const updatedAtMs = parseTimestampMs(ghItem.updatedAt);
        const key = formatBoardGitHubSourceKey({
          host: repoResolution.host,
          owner: repoResolution.owner,
          repo: repoResolution.name,
          kind,
          number: ghItem.number,
        });
        inboxStateByKey.set(key, { state, updatedAt: updatedAtMs, url: ghItem.url });

        if (state !== 'open') continue;
        if (kind === 'issue') openIssues += 1;
        else openPullRequests += 1;

        const existingByKey = itemBySourceKey.get(key);
        if (existingByKey?.archived) continue;

        const matched = existingByKey ?? itemByLinkedRef.get(`${kind}:${ghItem.number}`);
        if (matched?.archived) continue;

        const nextSource: BoardGitHubSource = {
          host: repoResolution.host,
          owner: repoResolution.owner,
          repo: repoResolution.name,
          kind,
          number: ghItem.number,
          url: ghItem.url,
          state: 'open',
          author: ghItem.kind === 'issue'
            ? (ghItem.author?.login ?? null)
            : (ghItem.author ?? ghItem.actor?.login ?? null),
          labels: ghItem.labels.map(label => label.name),
          draft: ghItem.kind === 'pullRequest' ? ghItem.isDraft : false,
          headBranch: ghItem.kind === 'pullRequest' ? ghItem.headRefName : null,
          baseBranch: ghItem.kind === 'pullRequest' ? ghItem.baseRefName : null,
          bodyPreview: matched?.githubSource?.bodyPreview ?? null,
          updatedAt: updatedAtMs,
        };

        if (matched) {
          const needsProject = matched.projectId === null && projectId !== null;
          if (!sameGitHubSource(matched.githubSource, nextSource) || needsProject) {
            const saved = this.store.updateBoardItem(matched.id, {
              githubSource: nextSource,
              ...(needsProject ? { projectId } : {}),
            });
            if (saved) itemBySourceKey.set(key, saved);
            updated += 1;
          }
        } else {
          const inserted = this.store.createBoardItem({
            projectId,
            title: ghItem.title,
            githubSource: nextSource,
            sortOrder: nextSortOrder,
          });
          nextSortOrder += 1000;
          itemBySourceKey.set(key, inserted);
          created += 1;
        }
      }

      const targetRepoKey = repoCwdKey(repoResolution.host, repoResolution.owner, repoResolution.name);
      const completeInbox = !(inbox.warnings?.length) && !(inbox.truncated?.length);
      for (const boardItem of allItems) {
        if (boardItem.archived || boardItem.sessionId || boardItem.worktreeId || !boardItem.githubSource) continue;
        const src = boardItem.githubSource;
        if (repoCwdKey(src.host, src.owner, src.repo) !== targetRepoKey) continue;
        const key = formatBoardGitHubSourceKey(src);
        const remote = inboxStateByKey.get(key);
        let closedState: 'closed' | 'merged' | null = null;
        if (remote && remote.state !== 'open') {
          closedState = remote.state;
        } else if (!remote && completeInbox && src.state === 'open') {
          closedState = 'closed';
        }
        if (closedState && (src.state !== closedState || !boardItem.completedAt)) {
          this.store.updateBoardItem(boardItem.id, {
            githubSource: {
              ...src,
              state: closedState,
              ...(remote?.updatedAt !== undefined ? { updatedAt: remote.updatedAt } : {}),
            },
            completedAt: boardItem.completedAt ?? new Date().toISOString(),
          });
          updated += 1;
        }
      }

      results.push({
        cwd: entry.cwd,
        projectId,
        status: 'ok',
        repoLabel: repoResolution.label,
        transport: inbox.source,
        openIssues,
        openPullRequests,
      });
    }

    if (created > 0 || updated > 0) {
      this.emitStream('board.item_updated', {
        reason: 'board.github_synced',
        created,
        updated,
      });
    }

    return { syncedRepos, created, updated, results };
  }

  async runNextQueued(input: {
    projectId?: string | null;
    clientId?: string | null;
    cwd?: string;
  } = {}): Promise<BoardQueueRunNextResult> {
    const projectFilter = typeof input.projectId === 'string' && input.projectId.trim().length > 0
      ? input.projectId
      : undefined;
    const snapshots = await this.getSnapshot({
      projectId: projectFilter,
      includeArchived: false,
    });
    const candidates = snapshots
      .filter(snap => !snap.sessionId && snap.column === 'draft')
      .sort((left, right) => {
        if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
        const createdCmp = left.createdAt.localeCompare(right.createdAt);
        if (createdCmp !== 0) return createdCmp;
        return left.id.localeCompare(right.id);
      });

    const next = candidates[0];
    if (!next) {
      throw new HttpError(404, 'No queued items available');
    }

    const result = await this.dispatchItem(next.id, {
      clientId: input.clientId?.trim() || 'board-queue',
      ...(input.cwd ? { cwd: input.cwd } : {}),
    });

    return {
      item: result.item,
      sessionId: result.session.id,
      taskId: result.task.id,
    };
  }

  async dispatchItem(id: string, input: DispatchBoardItemInput): Promise<{
    item: BoardItemRecord;
    session: SessionRecord;
    task: TaskRecord;
    worktree: WorktreeSummary | null;
  }> {
    const item = this.materializeSyntheticSessionItem(id);
    const config = item.draftConfig ?? {};
    const projectId = input.projectId !== undefined ? input.projectId : item.projectId;
    const environment = input.environment ?? config.environment ?? 'local';
    const synthesizedGitHubPrompt = item.githubSource
      ? buildGitHubDispatchPrompt(item, item.githubSource)
      : '';
    const basePrompt = (
      input.prompt !== undefined
        ? input.prompt
        : (config.prompt?.trim() || item.notes.trim() || synthesizedGitHubPrompt || item.title)
    ).trim();
    if (!basePrompt) {
      throw new HttpError(400, 'Cannot dispatch an empty task prompt');
    }

    const mode = input.mode ?? config.mode ?? 'default';
    const permission = input.permission ?? config.permission ?? 'full';
    const sendAsGoal = input.sendAsGoal ?? Boolean(item.goal);

    if (input.harness !== undefined && input.harness !== null) {
      const parsedHarness = agentHarnessIdSchema.safeParse(input.harness);
      if (!parsedHarness.success) {
        throw new HttpError(400, `Unsupported harness: ${String(input.harness)}`);
      }
    }
    if (config.harness !== undefined && config.harness !== null) {
      const parsedConfigHarness = agentHarnessIdSchema.safeParse(config.harness);
      if (!parsedConfigHarness.success) {
        throw new HttpError(400, `Unsupported harness in draftConfig: ${String(config.harness)}`);
      }
    }
    const resolvedHarness: AgentHarnessId = input.harness !== undefined
      ? (input.harness ?? 'pi')
      : (config.harness ?? 'pi');
    const harnessChanged = input.harness !== undefined && resolvedHarness !== (config.harness ?? 'pi');
    const model = input.model !== undefined
      ? input.model
      : (harnessChanged ? null : (config.model ?? null));
    const thinkingLevel = input.thinkingLevel !== undefined
      ? input.thinkingLevel
      : (harnessChanged ? null : (config.thinkingLevel ?? null));

    if (thinkingLevel !== null && thinkingLevel !== undefined) {
      if (resolvedHarness === 'pi') {
        const parsedLevel = thinkingLevelSchema.safeParse(thinkingLevel);
        if (!parsedLevel.success) {
          throw new HttpError(400, `Invalid Pi thinking level: ${String(thinkingLevel)}`);
        }
      } else if (typeof thinkingLevel !== 'string' || !thinkingLevel.trim()) {
        throw new HttpError(400, 'Thinking level cannot be empty');
      }
    }

    let session = item.sessionId ? this.store.getSession(item.sessionId) ?? null : null;
    if (session && input.harness !== undefined && input.harness !== null && input.harness !== (session.harness ?? 'pi')) {
      throw new HttpError(400, 'Cannot change harness of an existing session; use handoff instead');
    }

    let worktreeSummary: WorktreeSummary | null = null;
    let targetWorktreeId = item.worktreeId;
    let targetCwd = input.cwd?.trim() || '';

    if (!targetCwd && targetWorktreeId) {
      targetCwd = this.store.getWorktreeById(targetWorktreeId)?.path ?? '';
    }
    if (!targetCwd && item.sessionId) {
      targetCwd = this.store.getSession(item.sessionId)?.cwd ?? '';
    }
    if (!targetCwd) {
      targetCwd = this.resolveFallbackCwd(item, projectId);
    }

    if (environment === 'worktree') {
      if (!targetCwd) {
        throw new HttpError(400, 'Worktree dispatch requires a project repository directory (cwd)');
      }
      const created = await this.worktrees.createOrReuseWorktree({
        repoPath: targetCwd,
        deviceId: input.deviceId ?? config.deviceId,
        mode: input.worktreeMode ?? config.worktreeMode ?? (input.reusePath || config.reusePath ? 'reuse' : 'create'),
        baseRef: input.baseRef ?? config.baseRef ?? undefined,
        branchName: input.branchName ?? config.branchName ?? undefined,
        worktreePath: input.worktreePath ?? config.worktreePath ?? undefined,
        reusePath: input.reusePath ?? config.reusePath ?? undefined,
        title: item.title,
        projectId,
      });
      worktreeSummary = created.worktree;
      targetWorktreeId = created.worktree.id;
      targetCwd = created.worktree.path;
    } else if (targetCwd) {
      targetCwd = await assertDeviceDirectoryAccess(targetCwd, this.device, input.deviceId);
    }

    if (!targetCwd) {
      throw new HttpError(400, 'Task dispatch requires a working directory (cwd)');
    }
    if (projectId && !worktreeSummary) {
      this.projectCwdMap.set(projectId, targetCwd);
    }

    if (!session) {
      session = await this.runtime.createSession(
        targetCwd,
        model,
        {
          title: item.title.slice(0, 200),
          kind: 'orchestrator',
          parentSessionId: null,
          projectId,
          worktreeId: targetWorktreeId,
          harness: resolvedHarness,
          harnessConfig: input.harnessConfig ?? null,
        },
        {
          thinkingLevel: thinkingLevel ?? undefined,
          modelOverride: model,
        },
      );
    }

    let boundGitHubLinkId = item.githubLinkId;
    if (boundGitHubLinkId) {
      this.store.bindGitHubLinkSession(boundGitHubLinkId, session.id, targetWorktreeId);
    } else if (item.githubSource) {
      const gh = item.githubSource;
      const syncedAt = new Date().toISOString();
      const upserted = this.store.upsertGitHubLink({
        sessionId: session.id,
        worktreeId: targetWorktreeId,
        repository: `${gh.owner}/${gh.repo}`,
        host: gh.host,
        ...(gh.kind === 'issue'
          ? {
              issueNumber: gh.number,
              issueTitle: item.title,
              issueUrl: gh.url,
              issueState: gh.state === 'open' ? 'OPEN' : 'CLOSED',
            }
          : {
              prNumber: gh.number,
              prTitle: item.title,
              prUrl: gh.url,
              prState: gh.state === 'merged' ? 'MERGED' : gh.state === 'closed' ? 'CLOSED' : 'OPEN',
              prIsDraft: Boolean(gh.draft),
              prHeadRef: gh.headBranch ?? null,
              prBaseRef: gh.baseBranch ?? null,
            }),
        linkSource: 'manual',
        syncedAt,
      });
      boundGitHubLinkId = upserted.record?.id ?? null;
    }

    const modeInstruction = mode === 'plan'
      ? 'Plan first. Inspect the workspace and propose a concrete implementation plan before editing files.'
      : mode === 'debug'
        ? 'Debug this systematically: reproduce the issue, identify the root cause, make the smallest safe fix, and verify it.'
        : '';
    const permissionInstruction = permission === 'read-only'
      ? 'Do not modify files. Inspect the workspace and report findings only.'
      : permission === 'workspace'
        ? `Only read or modify files inside ${targetCwd}.`
        : '';
    const goalInstruction = sendAsGoal
      ? 'Treat this as a durable goal and continue until it is complete or you need user input.'
      : '';
    // Draft prompts are stored already encoded with their file references; decode before
    // re-encoding so dispatching a draft does not wrap the same reference payload twice.
    const decodedPrompt = readStoredPrompt(basePrompt);
    const references = decodedPrompt.references.length > 0
      ? decodedPrompt.references
      : (config.references ?? []);
    const encodedPrompt = promptWithReferences(decodedPrompt.text, references);
    const fullPrompt = [modeInstruction, permissionInstruction, goalInstruction, encodedPrompt]
      .filter(Boolean)
      .join('\n\n');

    const taskImages: TaskImage[] = [];
    const assetBindings: Array<{ ordinal: number; assetId: string }> = [];
    if (input.images?.length) {
      input.images.forEach((img, ordinal) => {
        taskImages.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        if (img.assetId) assetBindings.push({ ordinal, assetId: img.assetId });
      });
    } else if (config.imageAssetIds?.length) {
      for (const assetId of config.imageAssetIds) {
        try {
          const detail = await this.imageAssets.get(assetId);
          const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(detail.compositeDataUrl);
          if (match) {
            assetBindings.push({ ordinal: taskImages.length, assetId });
            taskImages.push({ type: 'image', mimeType: match[1]!, data: match[2]! });
          }
        } catch {
          // Skip missing image assets without blocking dispatch
        }
      }
    }

    const task = this.runtime.submit(session.id, input.clientId, 'prompt', fullPrompt, taskImages);
    if (assetBindings.length > 0) {
      this.store.bindTaskImageAssets(session.id, task.id, assetBindings);
    }

    const updatedItem = this.store.updateBoardItem(item.id, {
      projectId,
      sessionId: session.id,
      worktreeId: targetWorktreeId,
      githubLinkId: boundGitHubLinkId,
      columnOverride: null,
      completedAt: null,
      goal: sendAsGoal ? (item.goal ?? decodedPrompt.text.slice(0, 200)) : item.goal,
    })!;

    this.emitStream('board.item_updated', {
      boardItemId: updatedItem.id,
      sessionId: session.id,
      reason: 'board.dispatched',
    });

    return {
      item: updatedItem,
      session,
      task,
      worktree: worktreeSummary,
    };
  }
}
