import { EventEmitter } from 'node:events';
import { promptWithReferences, readStoredPrompt, type FileReference } from './conversation.js';
import { deriveBoardLifecycle } from './board-rules.js';
import type {
  BoardColumn,
  BoardItemRecord,
  BoardItemSnapshot,
  BoardPriority,
  BoardStreamEvent,
  BoardWorkerCounts,
  DraftTaskConfig,
  EventRecord,
  GitHubLifecycleItem,
  GitHubSessionLinkRecord,
  ModelSelection,
  PiThinkingLevel,
  SessionRecord,
  TaskImage,
  TaskRecord,
  TaskSummary,
  WorktreeSummary,
  WorktreeSyncRecord,
} from './domain.js';
import { HttpError } from './errors.js';
import type { GitHubSyncService } from './github-sync.js';
import type { ImageAssetService } from './image-assets.js';
import type { Runtime } from './runtime.js';
import type { Store } from './store.js';
import { assertDeviceDirectoryAccess, type ServerDevicePolicy } from './workspace.js';
import type { WorktreeService } from './worktree.js';
import { readGitBranchStatus, type GitBranchStatus } from './github-client.js';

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
  model?: ModelSelection | null;
  thinkingLevel?: PiThinkingLevel | null;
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

export interface LegacyLocalMigrationPayload {
  localTasks?: Array<{
    id: string;
    title: string;
    notes?: string;
    status?: string;
    projectId?: string | null;
    priority?: string;
    dueDate?: string | null;
    sessionId?: string | null;
    draftPrompt?: string;
    createdAt?: string;
    updatedAt?: string;
    completedAt?: string | null;
    goal?: string | null;
    draftImages?: Array<{ name: string; dataUrl: string; assetId?: string }>;
    draftEnvironment?: 'local' | 'worktree';
    mode?: 'default' | 'plan' | 'debug';
    permission?: 'full' | 'workspace' | 'read-only';
    model?: string | null;
    modelLabel?: string | null;
    thinkingLevel?: string | null;
    fastMode?: boolean;
    branch?: string | null;
  }>;
  overrides?: Record<string, {
    title?: string;
    notes?: string;
    status?: string;
    projectId?: string | null;
    priority?: string;
    dueDate?: string | null;
    completedAt?: string | null;
    goal?: string | null;
  }>;
  draftOrderByProject?: Record<string, string[]>;
  pinned?: string[];
  hiddenSessionIds?: string[];
}

function mapLegacyColumn(status: string | undefined): BoardColumn | null {
  if (status === 'draft') return 'draft';
  if (status === 'inProgress') return 'in_progress';
  if (status === 'awaitingYou') return 'needs_attention';
  if (status === 'done') return 'done';
  return null;
}

function normalizePriority(value: string | undefined): BoardPriority {
  if (value === 'low' || value === 'medium' || value === 'high' || value === 'urgent') return value;
  return 'none';
}

function parseModelString(raw: string | null | undefined): ModelSelection | null {
  if (!raw) return null;
  const idx = raw.indexOf('/');
  if (idx <= 0) return null;
  return { provider: raw.slice(0, idx), modelId: raw.slice(idx + 1) };
}

function normalizeThinkingLevel(raw: string | null | undefined): PiThinkingLevel | null {
  if (
    raw === 'off'
    || raw === 'minimal'
    || raw === 'low'
    || raw === 'medium'
    || raw === 'high'
    || raw === 'xhigh'
    || raw === 'max'
  ) {
    return raw;
  }
  return null;
}

export class BoardService {
  readonly streamEvents = new EventEmitter();
  private streamSeq = 0;
  private readonly globalEventListener: (event: EventRecord) => void;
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

  private emitStream(type: BoardStreamEvent['type'], data: unknown): BoardStreamEvent {
    const event: BoardStreamEvent = {
      id: ++this.streamSeq,
      type,
      data,
      createdAt: new Date().toISOString(),
    };
    this.streamEvents.emit('event', event);
    return event;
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
    if (!githubLinkId && input.githubImport) {
      const { cwd, kind, number } = input.githubImport;
      const repo = await this.githubSync.client.requireRepository(cwd);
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
      }

      if (input.worktreeId || input.sessionId) {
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
    }

    const record = this.store.createBoardItem({
      id: input.id,
      projectId: input.projectId ?? null,
      title,
      notes: input.notes ?? '',
      columnOverride: input.columnOverride ?? null,
      sortOrder: input.sortOrder ?? 0,
      priority: input.priority ?? 'none',
      dueDate: input.dueDate ?? null,
      goal: input.goal ?? null,
      pinned: input.pinned ?? false,
      sessionId: input.sessionId ?? null,
      worktreeId: input.worktreeId ?? null,
      githubLinkId,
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
    const basePrompt = (input.prompt ?? config.prompt ?? item.notes ?? item.title).trim();
    if (!basePrompt) {
      throw new HttpError(400, 'Cannot dispatch an empty task prompt');
    }

    const mode = input.mode ?? config.mode ?? 'default';
    const permission = input.permission ?? config.permission ?? 'full';
    const sendAsGoal = input.sendAsGoal ?? Boolean(item.goal);

    let worktreeSummary: WorktreeSummary | null = null;
    let targetWorktreeId = item.worktreeId;
    let targetCwd = input.cwd?.trim() || '';

    if (!targetCwd && targetWorktreeId) {
      targetCwd = this.store.getWorktreeById(targetWorktreeId)?.path ?? '';
    }
    if (!targetCwd && item.sessionId) {
      targetCwd = this.store.getSession(item.sessionId)?.cwd ?? '';
    }

    if (environment === 'worktree') {
      const repoPath = targetCwd || input.cwd || '';
      if (!repoPath) {
        throw new HttpError(400, 'Worktree dispatch requires a project repository directory (cwd)');
      }
      const created = await this.worktrees.createOrReuseWorktree({
        repoPath,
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

    const model = input.model !== undefined ? input.model : (config.model ?? null);
    const thinkingLevel = input.thinkingLevel !== undefined ? input.thinkingLevel : (config.thinkingLevel ?? null);

    let session = item.sessionId ? this.store.getSession(item.sessionId) ?? null : null;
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
        },
        {
          thinkingLevel: thinkingLevel ?? undefined,
          modelOverride: model,
        },
      );
    }

    if (item.githubLinkId) {
      this.store.bindGitHubLinkSession(item.githubLinkId, session.id, targetWorktreeId);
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
      : ((config.references as FileReference[] | undefined) ?? []);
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

  async migrateLocal(payload: LegacyLocalMigrationPayload): Promise<{ imported: number; skipped: number; updatedOverrides: number }> {
    let imported = 0;
    let skipped = 0;
    let updatedOverrides = 0;
    const pinnedSet = new Set(payload.pinned ?? []);
    const hiddenSet = new Set(payload.hiddenSessionIds ?? []);
    const draftOrderByProject = payload.draftOrderByProject ?? {};

    const draftOrderLookup = new Map<string, number>();
    for (const ids of Object.values(draftOrderByProject)) {
      ids.forEach((id, idx) => {
        draftOrderLookup.set(id, idx + 1);
      });
    }

    for (const localTask of payload.localTasks ?? []) {
      const existingById = this.store.getBoardItem(localTask.id);
      const existingBySession = localTask.sessionId ? this.store.getBoardItemBySessionId(localTask.sessionId) : undefined;
      if (existingById || existingBySession) {
        skipped += 1;
        continue;
      }

      const imageAssetIds: string[] = [];
      for (const img of localTask.draftImages ?? []) {
        if (img.assetId) {
          imageAssetIds.push(img.assetId);
          continue;
        }
        if (img.dataUrl?.startsWith('data:image/')) {
          try {
            const saved = await this.imageAssets.save({
              name: img.name || 'draft-image.png',
              originalDataUrl: img.dataUrl,
              annotations: [],
              comments: [],
              sessionId: localTask.sessionId ?? null,
              metadata: { origin: 'attachment' },
            });
            imageAssetIds.push(saved.id);
          } catch {
            // Skip invalid image data URLs
          }
        }
      }

      const draftConfig: DraftTaskConfig = {
        ...(localTask.draftPrompt ? { prompt: localTask.draftPrompt } : {}),
        ...(localTask.draftEnvironment ? { environment: localTask.draftEnvironment } : {}),
        ...(localTask.branch ? { branchName: localTask.branch } : {}),
        ...(localTask.mode ? { mode: localTask.mode } : {}),
        ...(localTask.permission ? { permission: localTask.permission } : {}),
        ...(parseModelString(localTask.model) ? { model: parseModelString(localTask.model) } : {}),
        ...(localTask.modelLabel !== undefined ? { modelLabel: localTask.modelLabel } : {}),
        ...(normalizeThinkingLevel(localTask.thinkingLevel) ? { thinkingLevel: normalizeThinkingLevel(localTask.thinkingLevel) } : {}),
        ...(localTask.fastMode ? { fastMode: true } : {}),
        ...(imageAssetIds.length > 0 ? { imageAssetIds } : {}),
      };

      const sessionExists = localTask.sessionId ? Boolean(this.store.getSession(localTask.sessionId)) : false;
      this.store.createBoardItem({
        id: localTask.id,
        projectId: localTask.projectId ?? null,
        title: localTask.title || '未命名任务',
        notes: localTask.notes ?? '',
        columnOverride: mapLegacyColumn(localTask.status),
        sortOrder: draftOrderLookup.get(localTask.id) ?? 0,
        priority: normalizePriority(localTask.priority),
        dueDate: localTask.dueDate ?? null,
        goal: localTask.goal ?? null,
        pinned: pinnedSet.has(localTask.id),
        archived: localTask.sessionId ? hiddenSet.has(localTask.sessionId) : false,
        sessionId: sessionExists ? localTask.sessionId : null,
        draftConfig: Object.keys(draftConfig).length > 0 ? draftConfig : null,
        createdAt: localTask.createdAt,
        updatedAt: localTask.updatedAt,
        completedAt: localTask.completedAt ?? null,
      });
      imported += 1;
    }

    for (const [rawKey, override] of Object.entries(payload.overrides ?? {})) {
      const sessionId = rawKey.startsWith('session:') ? rawKey.slice('session:'.length) : rawKey;
      const session = this.store.getSession(sessionId);
      if (!session) continue;

      const existing = this.store.getBoardItemBySessionId(sessionId);
      const isPinned = pinnedSet.has(rawKey) || pinnedSet.has(`session:${sessionId}`) || pinnedSet.has(sessionId);
      const isHidden = hiddenSet.has(sessionId);

      if (existing) {
        this.store.updateBoardItem(existing.id, {
          ...(override.title !== undefined ? { title: override.title } : {}),
          ...(override.notes !== undefined ? { notes: override.notes } : {}),
          ...(override.status !== undefined ? { columnOverride: mapLegacyColumn(override.status) } : {}),
          ...(override.projectId !== undefined ? { projectId: override.projectId } : {}),
          ...(override.priority !== undefined ? { priority: normalizePriority(override.priority) } : {}),
          ...(override.dueDate !== undefined ? { dueDate: override.dueDate } : {}),
          ...(override.goal !== undefined ? { goal: override.goal } : {}),
          ...(override.completedAt !== undefined ? { completedAt: override.completedAt } : {}),
          ...(isPinned ? { pinned: true } : {}),
          ...(isHidden ? { archived: true } : {}),
        });
      } else {
        const latestTask = this.store.getLatestTaskSummary(sessionId);
        const wt = (session.worktreeId ? this.store.getWorktreeById(session.worktreeId) : undefined)
          ?? this.store.getWorktreeByPath(session.cwd);
        this.store.createBoardItem({
          projectId: override.projectId !== undefined ? override.projectId : (session.projectId ?? wt?.projectId ?? null),
          title: override.title ?? latestTask?.title ?? session.title,
          notes: override.notes ?? '',
          columnOverride: override.status !== undefined ? mapLegacyColumn(override.status) : null,
          priority: normalizePriority(override.priority),
          dueDate: override.dueDate ?? null,
          goal: override.goal ?? null,
          pinned: isPinned,
          archived: isHidden,
          sessionId,
          worktreeId: session.worktreeId ?? wt?.id ?? null,
          completedAt: override.completedAt ?? null,
        });
      }
      updatedOverrides += 1;
    }

    for (const sessionId of hiddenSet) {
      const session = this.store.getSession(sessionId);
      if (!session) continue;
      const existing = this.store.getBoardItemBySessionId(sessionId);
      if (existing && !existing.archived) {
        this.store.updateBoardItem(existing.id, { archived: true });
      } else if (!existing) {
        this.store.createBoardItem({
          projectId: session.projectId ?? null,
          title: session.title,
          archived: true,
          sessionId,
          worktreeId: session.worktreeId ?? null,
        });
      }
    }

    this.emitStream('board.item_updated', { reason: 'board.migrated' });
    return { imported, skipped, updatedOverrides };
  }
}
