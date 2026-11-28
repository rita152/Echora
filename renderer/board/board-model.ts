import type {
  BoardAttentionReason,
  BoardColumn,
  BoardItemSnapshot,
  BoardPriority,
  ScheduledNotificationRecord,
  ScheduledTaskRecord,
  TaskSummary,
  WorktreeSummary,
} from '../../desktop/contracts.js';
import { deriveBoardLifecycle } from '../../src/board-rules.js';
import { sidebarProjectForPath, type SidebarProject } from '../sidebar-state.js';

export { deriveBoardLifecycle };

export const BOARD_PREFERENCES_STORAGE_KEY = 'echora.board.preferences.v1';

export type BoardLens = 'kanban' | 'list' | 'review' | 'worktrees' | 'scheduled';
export type BoardMode = 'attention' | 'classic';
export type BoardGlobalLayout = 'status' | 'projects';
export type BoardQuickFilter = 'all' | 'needs_you' | 'active';
export type BoardInspectorTab = 'overview' | 'changes' | 'execution' | 'timeline';

export interface CodeReviewChatHandoff {
  projectId: string | null;
  projectPath?: string;
  repository: string;
  title: string;
  text: string;
  issue?: { number: number; title: string; url: string };
  pullRequest?: { number: number; title: string; url: string; headRefName: string; baseRefName: string };
}

export interface BoardRouteTarget {
  lens?: BoardLens;
  projectId?: string | null;
  reviewTarget?: { cwd: string; kind: 'issue' | 'pullRequest'; number: number } | null;
  scheduleId?: string | null;
}

export interface BoardPreferences {
  version: 1;
  lens: BoardLens;
  boardMode: BoardMode;
  globalLayout: BoardGlobalLayout;
  activeProjectId: string | null;
  deviceFilter: string; // 'all' or deviceId
  quickFilter: BoardQuickFilter;
  needsReviewOnly: boolean;
  doneExpanded: boolean;
  revealReviewFold: boolean;
  searchQuery: string;
}

export const BOARD_COLUMN_ORDER: readonly BoardColumn[] = [
  'draft',
  'in_progress',
  'needs_attention',
  'in_review',
  'done',
];

export const BOARD_COLUMN_LABELS: Record<BoardColumn, string> = {
  draft: '待办 / 草稿',
  in_progress: '执行中',
  needs_attention: '待介入',
  in_review: '待审查',
  done: '已完成',
};

export const BOARD_PRIORITY_LABELS: Record<BoardPriority, string> = {
  none: '无优先级',
  low: '低',
  medium: '中',
  high: '高',
  urgent: '紧急',
};

export const BOARD_PRIORITY_RANKS: Record<BoardPriority, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  urgent: 4,
};

export const BOARD_ATTENTION_LABELS: Record<BoardAttentionReason, string> = {
  task_failed: '运行失败',
  task_interrupted: '已中断',
  pr_conflict: '存在冲突',
  ci_failed: 'CI 失败',
  changes_requested: '需修改',
  verify_failed: '校验失败',
  unseen_review: '待审阅',
};

export const BOARD_INSPECTOR_TABS: ReadonlyArray<{ id: BoardInspectorTab; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'changes', label: '代码变更' },
  { id: 'execution', label: '并行与同步' },
  { id: 'timeline', label: '动态' },
];

export function defaultBoardPreferences(initialProjectId: string | null = null): BoardPreferences {
  return {
    version: 1,
    lens: 'kanban',
    boardMode: 'attention',
    globalLayout: 'status',
    activeProjectId: initialProjectId,
    deviceFilter: 'all',
    quickFilter: 'all',
    needsReviewOnly: false,
    doneExpanded: false,
    revealReviewFold: false,
    searchQuery: '',
  };
}

export function readBoardPreferences(
  storage: Pick<Storage, 'getItem'>,
  initialProjectId: string | null = null,
): BoardPreferences {
  const fallback = defaultBoardPreferences(initialProjectId);
  try {
    const raw = storage.getItem(BOARD_PREFERENCES_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<BoardPreferences>;
    const lens: BoardLens =
      parsed.lens === 'kanban'
      || parsed.lens === 'list'
      || parsed.lens === 'review'
      || parsed.lens === 'worktrees'
      || parsed.lens === 'scheduled'
        ? parsed.lens
        : fallback.lens;
    const boardMode: BoardMode = parsed.boardMode === 'classic' ? 'classic' : 'attention';
    const globalLayout: BoardGlobalLayout = parsed.globalLayout === 'projects' ? 'projects' : 'status';
    const quickFilter: BoardQuickFilter =
      parsed.quickFilter === 'needs_you'
      || parsed.quickFilter === 'active'
        ? parsed.quickFilter
        : 'all';
    return {
      version: 1,
      lens,
      boardMode,
      globalLayout,
      activeProjectId: typeof parsed.activeProjectId === 'string'
        ? parsed.activeProjectId
        : (initialProjectId ?? null),
      deviceFilter: typeof parsed.deviceFilter === 'string' && parsed.deviceFilter
        ? parsed.deviceFilter
        : 'all',
      quickFilter,
      needsReviewOnly: Boolean(parsed.needsReviewOnly),
      doneExpanded: Boolean(parsed.doneExpanded),
      revealReviewFold: Boolean(parsed.revealReviewFold),
      searchQuery: typeof parsed.searchQuery === 'string' ? parsed.searchQuery : '',
    };
  } catch {
    return fallback;
  }
}

export function saveBoardPreferences(
  storage: Pick<Storage, 'setItem'>,
  prefs: BoardPreferences,
): void {
  try {
    storage.setItem(BOARD_PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Attribute a Board item to a SidebarProject using explicit `projectId` first,
 * then matching the worktree's `repoRoot`, worktree `path`, or session `cwd`
 * against registered projects (keeping external worktree sessions scoped correctly).
 */
export function resolveItemProjectId(
  item: Pick<BoardItemSnapshot, 'projectId' | 'worktree' | 'session'>,
  projects: readonly SidebarProject[],
): string | null {
  if (item.projectId) {
    const exact = projects.find(p => p.id === item.projectId);
    if (exact) return exact.id;
    const normProject = normalizePath(item.projectId);
    const byNorm = projects.find(
      p => normalizePath(p.id) === normProject
        || normalizePath(p.path) === normProject
        || p.additionalPaths.some(extra => normalizePath(extra) === normProject),
    );
    if (byNorm) return byNorm.id;
  }
  const candidates = [
    item.worktree?.repoRoot,
    item.worktree?.path,
    item.session?.cwd,
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    const matched = sidebarProjectForPath(projects, candidate);
    if (matched) return matched.id;
  }
  return item.projectId ?? null;
}

export function resolveWorktreeProjectId(
  worktree: Pick<WorktreeSummary, 'projectId' | 'repoRoot' | 'path'>,
  projects: readonly SidebarProject[],
): string | null {
  if (worktree.projectId && projects.some(p => p.id === worktree.projectId)) {
    return worktree.projectId;
  }
  return (
    sidebarProjectForPath(projects, worktree.repoRoot)?.id
    ?? sidebarProjectForPath(projects, worktree.path)?.id
    ?? worktree.projectId
    ?? null
  );
}

export function isNeedsYouItem(item: Pick<BoardItemSnapshot, 'column' | 'attentionReasons'>): boolean {
  return item.column === 'needs_attention'
    || item.column === 'in_review'
    || item.attentionReasons.includes('unseen_review');
}

export function isActiveItem(item: Pick<BoardItemSnapshot, 'column' | 'workers'>): boolean {
  return item.column === 'in_progress' || item.workers.running > 0;
}

export function filterBoardItems(
  items: readonly BoardItemSnapshot[],
  options: {
    projectId: string | null;
    deviceId: string;
    quickFilter: BoardQuickFilter;
    needsReviewOnly: boolean;
    searchQuery: string;
    projects: readonly SidebarProject[];
  },
): BoardItemSnapshot[] {
  const query = options.searchQuery.trim().toLowerCase();
  return items.filter(item => {
    if (item.archived) return false;
    if (options.projectId) {
      if (resolveItemProjectId(item, options.projects) !== options.projectId) return false;
    }
    if (options.deviceId !== 'all') {
      const itemDeviceId = item.worktree?.device.id ?? item.draftConfig?.deviceId ?? 'local';
      if (itemDeviceId !== options.deviceId) return false;
    }
    if (options.needsReviewOnly && item.column !== 'in_review' && !item.attentionReasons.includes('unseen_review')) {
      return false;
    }
    if (options.quickFilter === 'needs_you' && !isNeedsYouItem(item)) return false;
    if (options.quickFilter === 'active' && !isActiveItem(item)) return false;
    if (query) {
      const haystack = [
        item.title,
        item.notes,
        item.goal ?? '',
        item.worktree?.branch ?? '',
        item.githubLink?.prNumber != null ? `#${item.githubLink.prNumber}` : '',
        item.githubLink?.prTitle ?? '',
        item.githubLink?.issueTitle ?? '',
        item.session?.title ?? '',
      ].join('\n').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

export function sortBoardItemsForColumn(
  items: readonly BoardItemSnapshot[],
  column: BoardColumn,
): BoardItemSnapshot[] {
  return [...items].sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    if (column === 'draft') {
      if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
      return left.createdAt.localeCompare(right.createdAt);
    }
    if (column === 'needs_attention' || column === 'in_review') {
      const priorityDiff = BOARD_PRIORITY_RANKS[right.priority] - BOARD_PRIORITY_RANKS[left.priority];
      if (priorityDiff !== 0) return priorityDiff;
      return right.updatedAt.localeCompare(left.updatedAt);
    }
    if (column === 'done') {
      const leftDone = left.completedAt ?? left.updatedAt;
      const rightDone = right.completedAt ?? right.updatedAt;
      return rightDone.localeCompare(leftDone);
    }
    return right.updatedAt.localeCompare(left.updatedAt);
  });
}

export interface ProjectedBoardColumn {
  id: BoardColumn;
  label: string;
  items: BoardItemSnapshot[];
}

export function projectBoardColumns(
  items: readonly BoardItemSnapshot[],
  mode: BoardMode,
): ProjectedBoardColumn[] {
  if (mode === 'classic') {
    const draftItems = sortBoardItemsForColumn(items.filter(i => i.column === 'draft'), 'draft');
    const activeItems = sortBoardItemsForColumn(
      items.filter(i => i.column === 'in_progress' || i.column === 'needs_attention' || i.column === 'in_review'),
      'in_progress',
    );
    const doneItems = sortBoardItemsForColumn(items.filter(i => i.column === 'done'), 'done');
    return [
      { id: 'draft', label: BOARD_COLUMN_LABELS.draft, items: draftItems },
      { id: 'in_progress', label: BOARD_COLUMN_LABELS.in_progress, items: activeItems },
      { id: 'done', label: BOARD_COLUMN_LABELS.done, items: doneItems },
    ];
  }

  return BOARD_COLUMN_ORDER.map(column => ({
    id: column,
    label: BOARD_COLUMN_LABELS[column],
    items: sortBoardItemsForColumn(items.filter(i => i.column === column), column),
  }));
}

export interface BoardSummaryCounts {
  total: number;
  needsYou: number;
  inReview: number;
  active: number;
  dirtyOrRunningWorktrees: number;
  activeSchedules: number;
  unreadScheduleNotifications: number;
  byProject: Map<string, { total: number; attention: number }>;
}

export function summarizeBoardCounts(
  items: readonly BoardItemSnapshot[],
  projects: readonly SidebarProject[],
  worktrees: readonly WorktreeSummary[],
  schedules: readonly ScheduledTaskRecord[],
  scheduleNotifications: readonly ScheduledNotificationRecord[],
): BoardSummaryCounts {
  const unarchived = items.filter(i => !i.archived);
  const byProject = new Map<string, { total: number; attention: number }>();
  for (const project of projects) {
    byProject.set(project.id, { total: 0, attention: 0 });
  }

  let needsYou = 0;
  let inReview = 0;
  let active = 0;

  for (const item of unarchived) {
    if (isNeedsYouItem(item)) needsYou += 1;
    if (item.column === 'in_review' || item.attentionReasons.includes('unseen_review')) inReview += 1;
    if (isActiveItem(item)) active += 1;
    const projectId = resolveItemProjectId(item, projects);
    if (projectId) {
      const bucket = byProject.get(projectId) ?? { total: 0, attention: 0 };
      bucket.total += 1;
      if (isNeedsYouItem(item)) bucket.attention += 1;
      byProject.set(projectId, bucket);
    }
  }

  const dirtyOrRunningWorktrees = worktrees.filter(
    wt => wt.dirtyFileCount > 0 || wt.sessions.some(s => s.taskStatus === 'running' || s.taskStatus === 'queued'),
  ).length;

  return {
    total: unarchived.length,
    needsYou,
    inReview,
    active,
    dirtyOrRunningWorktrees,
    activeSchedules: schedules.filter(s => s.status === 'active').length,
    unreadScheduleNotifications: scheduleNotifications.filter(n => !n.readAt).length,
    byProject,
  };
}

export function formatBoardRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

export function latestTaskBySession(tasks: readonly TaskSummary[]): Map<string, TaskSummary> {
  const map = new Map<string, TaskSummary>();
  for (const task of tasks) {
    const prev = map.get(task.sessionId);
    if (!prev || prev.createdAt <= task.createdAt) {
      map.set(task.sessionId, task);
    }
  }
  return map;
}

export function formatBoardDueDate(dueDate: string | null | undefined): string {
  if (!dueDate) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dueDate);
  if (!match) return dueDate;
  const target = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = Math.round((target.getTime() - today.getTime()) / 86_400_000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '明天';
  if (diffDays === -1) return '昨天';
  if (diffDays < -1) return `逾期 ${Math.abs(diffDays)}天`;
  return `${Number(match[2])}月${Number(match[3])}日`;
}
