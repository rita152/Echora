import type {
  AgentHarnessId,
  BoardAttentionReason,
  BoardColumn,
  BoardItemSnapshot,
  DesktopBridge,
  TaskSummary,
  WorktreeSummary,
} from '../../desktop/contracts.js';
import { deriveBoardLifecycle } from '../../src/board-rules.js';
import { sidebarProjectForPath, type SidebarProject } from '../sidebar-state.js';

export { deriveBoardLifecycle };

const BOARD_PREFERENCES_STORAGE_KEY = 'echora.board.preferences.v1';

type BoardLens = 'review' | 'worktrees' | 'scheduled';

interface ItemGitHubRef {
  kind: 'issue' | 'pull_request';
  number: number;
  state: string;
  url: string;
  repoLabel: string;
  labels?: string[];
  draft?: boolean;
  mergeable?: string | null;
  ciState?: string | null;
}

interface BoardQueueProjection {
  queue: BoardItemSnapshot[];
  active: BoardItemSnapshot[];
  done: BoardItemSnapshot[];
}

export interface BoardRouteTarget {
  lens?: BoardLens;
  projectId?: string | null;
  reviewTarget?: { cwd: string; kind: 'issue' | 'pullRequest'; number: number } | null;
  scheduleId?: string | null;
}

interface BoardPreferences {
  version: 1;
  activeProjectId: string | null;
}

export const BOARD_COLUMN_LABELS: Record<BoardColumn, string> = {
  draft: '待执行队列',
  in_progress: '执行中',
  needs_attention: '需要处理',
  in_review: '待确认',
  done: '已完成',
};

export const BOARD_ATTENTION_LABELS: Record<BoardAttentionReason, string> = {
  task_failed: '运行失败',
  task_interrupted: '已中断',
  pr_conflict: '存在冲突',
  ci_failed: 'CI 失败',
  changes_requested: '需修改',
  verify_failed: '校验失败',
  unseen_review: '待确认',
};

export function readBoardPreferences(
  storage: Pick<Storage, 'getItem'>,
  initialProjectId: string | null = null,
): BoardPreferences {
  try {
    const raw = storage.getItem(BOARD_PREFERENCES_STORAGE_KEY);
    if (!raw) return { version: 1, activeProjectId: initialProjectId };
    const parsed = JSON.parse(raw) as Partial<BoardPreferences>;
    return {
      version: 1,
      activeProjectId: typeof parsed.activeProjectId === 'string'
        ? parsed.activeProjectId
        : initialProjectId,
    };
  } catch {
    return { version: 1, activeProjectId: initialProjectId };
  }
}

export function saveBoardPreferences(
  storage: Pick<Storage, 'setItem'>,
  prefs: BoardPreferences,
): void {
  storage.setItem(BOARD_PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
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
  return item.projectId;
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
  );
}

export function getItemGitHubRef(item: BoardItemSnapshot): ItemGitHubRef | null {
  const source = item.githubSource ?? null;
  const link = item.githubLink;

  const checks = link?.checksSummary ?? null;
  const ciState = checks
    ? checks.failure > 0
      ? 'failure'
      : checks.pending > 0
        ? 'pending'
        : checks.total > 0 && checks.success === checks.total
          ? 'success'
          : null
    : null;

  if (link?.prNumber != null) {
    const repoLabel = link.repository || (source ? `${source.owner}/${source.repo}` : '');
    return {
      kind: 'pull_request',
      number: link.prNumber,
      state: (link.prState ?? source?.state ?? 'open').toLowerCase(),
      url: link.prUrl ?? source?.url ?? '',
      repoLabel,
      labels: source?.labels,
      draft: source?.draft,
      mergeable: link.prMergeable,
      ciState,
    };
  }

  if (source) {
    return {
      kind: source.kind,
      number: source.number,
      state: source.state.toLowerCase(),
      url: source.url,
      repoLabel: `${source.owner}/${source.repo}`,
      labels: source.labels,
      draft: source.draft,
      mergeable: link?.prMergeable ?? null,
      ciState,
    };
  }

  if (link?.issueNumber != null) {
    return {
      kind: 'issue',
      number: link.issueNumber,
      state: 'open',
      url: link.issueUrl ?? '',
      repoLabel: link.repository,
      mergeable: null,
      ciState: null,
    };
  }

  return null;
}

export function buildQueueReorderEntries(
  orderedIds: readonly string[],
): Array<{ id: string; sortOrder: number }> {
  return orderedIds.map((id, index) => ({
    id,
    sortOrder: (index + 1) * 1000,
  }));
}

export function moveIdInQueue(
  orderedIds: readonly string[],
  id: string,
  direction: 'top' | 'up' | 'down',
): string[] {
  const index = orderedIds.indexOf(id);
  if (index < 0) return [...orderedIds];
  const next = [...orderedIds];
  if (direction === 'top') {
    if (index === 0) return next;
    next.splice(index, 1);
    next.unshift(id);
    return next;
  }
  const targetIndex = direction === 'up' ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= next.length) return next;
  next.splice(index, 1);
  next.splice(targetIndex, 0, id);
  return next;
}

export function projectTaskQueueColumns(
  items: readonly BoardItemSnapshot[],
  searchQuery = '',
  projects: readonly SidebarProject[] = [],
): BoardQueueProjection {
  const query = searchQuery.trim().toLowerCase();
  const projectNameById = new Map(projects.map(project => [project.id, project.name]));

  const queue: BoardItemSnapshot[] = [];
  const active: BoardItemSnapshot[] = [];
  const done: BoardItemSnapshot[] = [];

  for (const item of items) {
    if (item.archived) continue;
    if (query) {
      const gh = getItemGitHubRef(item);
      const projectId = projects.length > 0 ? resolveItemProjectId(item, projects) : item.projectId;
      const projectName = projectId ? (projectNameById.get(projectId) ?? '') : '';
      const haystack = [
        item.title,
        item.notes,
        item.goal ?? '',
        projectName,
        item.worktree?.branch ?? '',
        item.session?.title ?? '',
        item.session?.harness ?? '',
        item.draftConfig?.harness ?? '',
        gh ? `#${gh.number}` : '',
        gh ? `${gh.kind === 'pull_request' ? 'pr' : 'issue'} #${gh.number}` : '',
        gh?.repoLabel ?? '',
        ...(gh?.labels ?? []),
        item.githubLink?.prTitle ?? '',
        item.githubLink?.issueTitle ?? '',
      ].join('\n').toLowerCase();
      if (!haystack.includes(query)) continue;
    }

    if (item.column === 'draft') {
      queue.push(item);
    } else if (item.column === 'needs_attention' || item.column === 'in_progress') {
      active.push(item);
    } else {
      done.push(item);
    }
  }

  queue.sort((left, right) => {
    if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
    const createdCmp = left.createdAt.localeCompare(right.createdAt);
    if (createdCmp !== 0) return createdCmp;
    return left.id.localeCompare(right.id);
  });

  active.sort((left, right) => {
    const leftAttention = left.column === 'needs_attention' ? 0 : 1;
    const rightAttention = right.column === 'needs_attention' ? 0 : 1;
    if (leftAttention !== rightAttention) return leftAttention - rightAttention;
    return right.updatedAt.localeCompare(left.updatedAt);
  });

  done.sort((left, right) => {
    const leftReview = left.column === 'in_review' ? 0 : 1;
    const rightReview = right.column === 'in_review' ? 0 : 1;
    if (leftReview !== rightReview) return leftReview - rightReview;
    return right.updatedAt.localeCompare(left.updatedAt);
  });

  return { queue, active, done };
}

function isNeedsYouItem(item: Pick<BoardItemSnapshot, 'column' | 'attentionReasons'>): boolean {
  return item.column === 'needs_attention'
    || item.column === 'in_review'
    || item.attentionReasons.includes('unseen_review');
}

function isActiveItem(item: Pick<BoardItemSnapshot, 'column' | 'workers'>): boolean {
  return item.column === 'in_progress' || item.workers.running > 0;
}

interface BoardSummaryCounts {
  total: number;
  needsYou: number;
  active: number;
  byProject: Map<string, { total: number; attention: number; open: number; active: number }>;
}

export function summarizeBoardCounts(
  items: readonly BoardItemSnapshot[],
  projects: readonly SidebarProject[],
): BoardSummaryCounts {
  const unarchived = items.filter(i => !i.archived);
  const byProject = new Map<string, { total: number; attention: number; open: number; active: number }>();
  for (const project of projects) {
    byProject.set(project.id, { total: 0, attention: 0, open: 0, active: 0 });
  }

  let needsYou = 0;
  let active = 0;

  for (const item of unarchived) {
    const needsAttention = isNeedsYouItem(item);
    if (needsAttention) needsYou += 1;
    if (isActiveItem(item)) active += 1;
    const projectId = resolveItemProjectId(item, projects);
    if (projectId) {
      const bucket = byProject.get(projectId) ?? { total: 0, attention: 0, open: 0, active: 0 };
      bucket.total += 1;
      if (needsAttention) bucket.attention += 1;
      if (item.column === 'draft' || item.column === 'in_progress' || item.column === 'needs_attention') {
        bucket.open += 1;
      }
      if (item.column === 'in_progress' || item.column === 'needs_attention') {
        bucket.active += 1;
      }
      byProject.set(projectId, bucket);
    }
  }

  return {
    total: unarchived.length,
    needsYou,
    active,
    byProject,
  };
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

export function resolveItemHarness(
  item: Pick<BoardItemSnapshot, 'session' | 'draftConfig'>,
): AgentHarnessId | null {
  return item.session?.harness ?? item.draftConfig?.harness ?? null;
}

export type BoardDispatchPayload = Parameters<DesktopBridge['dispatchBoardItem']>[1];

export function buildBoardDispatchPayload(
  item: Pick<BoardItemSnapshot, 'title' | 'notes' | 'draftConfig'> & Partial<Pick<BoardItemSnapshot, 'githubSource' | 'githubLink'>>,
  options: {
    clientId: string;
    cwd?: string;
    projectId?: string | null;
    hasGitHubRef?: boolean;
  },
): BoardDispatchPayload {
  const draft = item.draftConfig ?? null;
  const explicitPrompt = draft?.prompt?.trim() || item.notes.trim();
  const hasGitHubRef = options.hasGitHubRef ?? Boolean(item.githubSource || item.githubLink);
  const environment = draft?.environment ?? 'local';
  const deviceId = draft?.deviceId ?? 'local';
  return {
    clientId: options.clientId,
    title: item.title,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    projectId: options.projectId,
    ...(explicitPrompt ? { prompt: explicitPrompt } : hasGitHubRef ? {} : { prompt: item.title }),
    environment,
    deviceId,
    ...(draft?.harness !== undefined && draft.harness !== null ? { harness: draft.harness } : {}),
    ...(draft?.model !== undefined ? { model: draft.model } : {}),
    ...(draft?.thinkingLevel !== undefined ? { thinkingLevel: draft.thinkingLevel } : {}),
    ...(draft?.worktreeMode ? { worktreeMode: draft.worktreeMode } : {}),
    ...(draft?.baseRef ? { baseRef: draft.baseRef } : {}),
    ...(draft?.branchName ? { branchName: draft.branchName } : {}),
    ...(draft?.worktreePath ? { worktreePath: draft.worktreePath } : {}),
    ...(draft?.reusePath ? { reusePath: draft.reusePath } : {}),
    ...(draft?.mode ? { mode: draft.mode } : {}),
    ...(draft?.permission ? { permission: draft.permission } : {}),
  };
}
