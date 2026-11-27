import type { ImageSourceMetadata, SessionRecord, TaskSummary } from '../src/domain.js';
import type { FileReference } from '../src/conversation.js';
import { sidebarProjectForPath, type SidebarProject } from './sidebar-state.js';

export const TASKS_PAGE_STORAGE_KEY = 'echora.tasks.page.v1';

export type TasksView = 'list' | 'kanban' | 'scheduled';
export type TasksBoardMode = 'attention' | 'classic';
export type TaskColumn = 'draft' | 'inProgress' | 'awaitingYou' | 'done';
export type TaskPriority = 'none' | 'low' | 'medium' | 'high' | 'urgent';
export type TaskAttention = 'failed' | 'stuck' | 'needs_review' | 'awaiting_approval' | 'awaiting_input';
export type TaskMode = 'default' | 'plan' | 'debug';
export type TaskPermission = 'full' | 'workspace' | 'read-only';

export const TASKS_NEW_TASK_DRAFT_STORAGE_KEY = 'echora.tasks.newTaskDraft.v1';

export interface NewTaskDraft {
  projectId: string | null;
  prompt: string;
  images: Array<{ name: string; dataUrl: string; assetId?: string }>;
  references: FileReference[];
  sendAsDraft: boolean;
  sendAsGoal: boolean;
  environment: 'local' | 'worktree';
  deviceId?: string;
  worktreeMode?: 'create' | 'reuse';
  worktreeBaseRef?: string;
  worktreeBranchName?: string;
  worktreePath?: string;
  worktreeReusePath?: string;
  permission: TaskPermission;
  model: string | null;
  modelLabel: string | null;
  effort: string;
  fastMode: boolean;
}

export interface LocalTask {
  id: string;
  title: string;
  notes: string;
  status: TaskColumn;
  projectId: string | null;
  priority: TaskPriority;
  dueDate: string | null;
  sessionId: string | null;
  taskId?: string | null;
  draftPrompt: string;
  attention: TaskAttention[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  goal?: string | null;
  draftImages?: Array<{ name: string; dataUrl: string }>;
  draftEnvironment?: 'local' | 'worktree';
  mode?: TaskMode;
  permission?: TaskPermission;
  model?: string | null;
  modelLabel?: string | null;
  thinkingLevel?: string | null;
  fastMode?: boolean;
  branch?: string | null;
}

export function baseLocalTask(fields: {
  id: string;
  title: string;
  projectId: string | null;
  status: TaskColumn;
  draftPrompt: string;
  createdAt: string;
  goal?: string | null;
  draftImages?: Array<{ name: string; dataUrl: string }>;
  draftEnvironment?: 'local' | 'worktree';
  mode?: TaskMode;
  permission?: TaskPermission;
  model?: string | null;
  modelLabel?: string | null;
  thinkingLevel?: string | null;
  fastMode?: boolean;
}): LocalTask {
  return {
    id: fields.id,
    title: fields.title,
    notes: '',
    status: fields.status,
    projectId: fields.projectId,
    priority: 'none',
    dueDate: null,
    sessionId: null,
    taskId: null,
    draftPrompt: fields.draftPrompt,
    attention: [],
    error: null,
    createdAt: fields.createdAt,
    updatedAt: fields.createdAt,
    completedAt: null,
    goal: fields.goal ?? null,
    draftImages: fields.draftImages,
    draftEnvironment: fields.draftEnvironment,
    mode: fields.mode,
    permission: fields.permission,
    model: fields.model,
    modelLabel: fields.modelLabel,
    thinkingLevel: fields.thinkingLevel,
    fastMode: fields.fastMode,
  };
}

export interface TaskMetadataOverride {
  title?: string;
  notes?: string;
  status?: TaskColumn;
  projectId?: string | null;
  priority?: TaskPriority;
  dueDate?: string | null;
  attention?: TaskAttention[];
  completedAt?: string | null;
  goal?: string | null;
}

export interface TasksPagePreferences {
  version: 1;
  view: TasksView;
  boardMode: TasksBoardMode;
  needsReview: boolean;
  revealReviewFold: boolean;
  doneExpanded: boolean;
  activeProjectId: string | null;
  draftOrderByProject: Record<string, string[]>;
  localTasks: LocalTask[];
  overrides: Record<string, TaskMetadataOverride>;
  pinned: string[];
  hiddenSessionIds: string[];
}

export interface BoardCard extends LocalTask {
  kind: 'session' | 'local';
  sessionId: string | null;
  taskId: string | null;
  taskStatus: TaskSummary['status'] | null;
  modelProvider: string | null;
  cwd: string | null;
  pinned: boolean;
  goal: string | null;
  mode: TaskMode;
  permission: TaskPermission;
  model: string | null;
  modelLabel: string | null;
  thinkingLevel: string | null;
  fastMode: boolean;
  branch: string | null;
}

export interface TaskPageStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const taskColumnLabels: Record<TaskColumn, string> = {
  draft: 'Draft',
  inProgress: 'In Progress',
  awaitingYou: 'Awaiting you',
  done: 'Done',
};

export const taskAttentionLabels: Record<TaskAttention, string> = {
  failed: 'Failed',
  stuck: 'Stuck',
  needs_review: 'Needs review',
  awaiting_approval: 'Awaiting approval',
  awaiting_input: 'Awaiting your input',
};

export function defaultTasksPagePreferences(): TasksPagePreferences {
  return {
    version: 1,
    view: 'kanban',
    boardMode: 'attention',
    needsReview: false,
    revealReviewFold: false,
    doneExpanded: false,
    activeProjectId: null,
    draftOrderByProject: {},
    localTasks: [],
    overrides: {},
    pinned: [],
    hiddenSessionIds: [],
  };
}

export function defaultNewTaskDraft(projects: ReadonlyArray<{ id: string }>, projectId: string | null): NewTaskDraft {
  return {
    projectId: projectId ?? projects[0]?.id ?? null,
    prompt: '',
    images: [],
    references: [],
    sendAsDraft: false,
    sendAsGoal: false,
    environment: 'local',
    permission: 'full',
    model: null,
    modelLabel: null,
    effort: '',
    fastMode: false,
  };
}

export function readNewTaskDraft(
  storage: Pick<TaskPageStorage, 'getItem'>,
  projects: ReadonlyArray<{ id: string }>,
  projectId: string | null,
): NewTaskDraft {
  const fallback = defaultNewTaskDraft(projects, projectId);
  try {
    const raw = storage.getItem(TASKS_NEW_TASK_DRAFT_STORAGE_KEY);
    if (!raw) return fallback;
    const value = JSON.parse(raw) as Partial<NewTaskDraft>;
    const savedProjectId = typeof value.projectId === 'string'
      && projects.some(project => project.id === value.projectId)
      ? value.projectId
      : value.projectId === null
        ? null
        : fallback.projectId;
    return {
      projectId: savedProjectId,
      prompt: typeof value.prompt === 'string' ? value.prompt : '',
      images: parseDraftImages(value.images),
      references: Array.isArray(value.references)
        ? value.references.flatMap((reference): FileReference[] => {
          if (!reference || typeof reference.path !== 'string' || typeof reference.content !== 'string') return [];
          const candidate = reference as Partial<FileReference>;
          return [{
            path: reference.path,
            content: reference.content,
            ...(candidate.kind === 'text' || candidate.kind === 'image' ? { kind: candidate.kind } : {}),
            ...(typeof candidate.mimeType === 'string' ? { mimeType: candidate.mimeType } : {}),
            ...(typeof candidate.assetId === 'string' ? { assetId: candidate.assetId } : {}),
            ...(candidate.metadata && typeof candidate.metadata === 'object'
              ? { metadata: candidate.metadata as ImageSourceMetadata }
              : {}),
          }];
        })
        : [],
      sendAsDraft: value.sendAsDraft === true,
      sendAsGoal: value.sendAsGoal === true && value.sendAsDraft !== true,
      environment: value.environment === 'worktree' ? 'worktree' : 'local',
      ...(typeof value.deviceId === 'string' && value.deviceId ? { deviceId: value.deviceId } : {}),
      ...(value.worktreeMode === 'reuse' || value.worktreeMode === 'create' ? { worktreeMode: value.worktreeMode } : {}),
      ...(typeof value.worktreeBaseRef === 'string' ? { worktreeBaseRef: value.worktreeBaseRef } : {}),
      ...(typeof value.worktreeBranchName === 'string' ? { worktreeBranchName: value.worktreeBranchName } : {}),
      ...(typeof value.worktreePath === 'string' ? { worktreePath: value.worktreePath } : {}),
      ...(typeof value.worktreeReusePath === 'string' ? { worktreeReusePath: value.worktreeReusePath } : {}),
      permission: value.permission === 'workspace' || value.permission === 'read-only'
        ? value.permission
        : 'full',
      model: value.model === null || typeof value.model === 'string' ? value.model : null,
      modelLabel: value.modelLabel === null || typeof value.modelLabel === 'string' ? value.modelLabel : null,
      effort: typeof value.effort === 'string' ? value.effort : '',
      fastMode: value.fastMode === true,
    };
  } catch {
    return fallback;
  }
}

export function saveNewTaskDraft(
  storage: Pick<TaskPageStorage, 'setItem'>,
  draft: NewTaskDraft,
): void {
  storage.setItem(TASKS_NEW_TASK_DRAFT_STORAGE_KEY, JSON.stringify(draft));
}

export function clearNewTaskDraft(storage: Pick<Storage, 'removeItem'>): void {
  storage.removeItem(TASKS_NEW_TASK_DRAFT_STORAGE_KEY);
}

function isColumn(value: unknown): value is TaskColumn {
  return value === 'draft' || value === 'inProgress' || value === 'awaitingYou' || value === 'done';
}

function isPriority(value: unknown): value is TaskPriority {
  return value === 'none' || value === 'low' || value === 'medium' || value === 'high' || value === 'urgent';
}

function isAttention(value: unknown): value is TaskAttention {
  return value === 'failed' || value === 'stuck' || value === 'needs_review'
    || value === 'awaiting_approval' || value === 'awaiting_input';
}

function parseDraftImages(raw: unknown): Array<{ name: string; dataUrl: string; assetId?: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(image => {
    if (!image || typeof image !== 'object') return [];
    const candidate = image as Record<string, unknown>;
    return typeof candidate.name === 'string' && typeof candidate.dataUrl === 'string'
      ? [{
          name: candidate.name,
          dataUrl: candidate.dataUrl,
          ...(typeof candidate.assetId === 'string' ? { assetId: candidate.assetId } : {}),
        }]
      : [];
  });
}

function parseLocalTask(raw: unknown): LocalTask | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== 'string' || typeof value.title !== 'string'
    || !isColumn(value.status) || typeof value.createdAt !== 'string'
    || typeof value.updatedAt !== 'string') return null;
  const attention = Array.isArray(value.attention) ? value.attention.filter(isAttention) : [];
  const draftImages = parseDraftImages(value.draftImages);
  return {
    id: value.id,
    title: value.title,
    notes: typeof value.notes === 'string' ? value.notes : '',
    status: value.status,
    projectId: typeof value.projectId === 'string' ? value.projectId : null,
    priority: isPriority(value.priority) ? value.priority : 'none',
    dueDate: typeof value.dueDate === 'string' ? value.dueDate : null,
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
    taskId: typeof value.taskId === 'string' ? value.taskId : null,
    draftPrompt: typeof value.draftPrompt === 'string' ? value.draftPrompt : '',
    attention,
    error: typeof value.error === 'string' ? value.error : null,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    completedAt: typeof value.completedAt === 'string' ? value.completedAt : null,
    goal: typeof value.goal === 'string' ? value.goal : null,
    ...(Array.isArray(value.draftImages) ? { draftImages } : {}),
    ...(value.draftEnvironment === 'local' || value.draftEnvironment === 'worktree'
      ? { draftEnvironment: value.draftEnvironment }
      : {}),
    ...(value.mode === 'default' || value.mode === 'plan' || value.mode === 'debug'
      ? { mode: value.mode }
      : {}),
    ...(value.permission === 'full' || value.permission === 'workspace' || value.permission === 'read-only'
      ? { permission: value.permission }
      : {}),
    ...(value.model === null || typeof value.model === 'string' ? { model: value.model } : {}),
    ...(value.modelLabel === null || typeof value.modelLabel === 'string' ? { modelLabel: value.modelLabel } : {}),
    ...(value.thinkingLevel === null || typeof value.thinkingLevel === 'string'
      ? { thinkingLevel: value.thinkingLevel }
      : {}),
    ...(value.fastMode === true ? { fastMode: true } : {}),
    ...(value.branch === null || typeof value.branch === 'string' ? { branch: value.branch } : {}),
  };
}

export function loadTasksPagePreferences(
  storage: Pick<TaskPageStorage, 'getItem'>,
): TasksPagePreferences {
  const raw = storage.getItem(TASKS_PAGE_STORAGE_KEY);
  if (raw === null) return defaultTasksPagePreferences();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const defaults = defaultTasksPagePreferences();
    const localTasks = Array.isArray(parsed.localTasks)
      ? parsed.localTasks.map(parseLocalTask).filter((task): task is LocalTask => task !== null)
      : [];
    const draftOrderByProject: Record<string, string[]> = {};
    if (parsed.draftOrderByProject && typeof parsed.draftOrderByProject === 'object') {
      for (const [projectId, value] of Object.entries(parsed.draftOrderByProject)) {
        if (Array.isArray(value)) draftOrderByProject[projectId] = value.filter((id): id is string => typeof id === 'string');
      }
    }
    const overrides: Record<string, TaskMetadataOverride> = {};
    if (parsed.overrides && typeof parsed.overrides === 'object') {
      for (const [id, value] of Object.entries(parsed.overrides)) {
        if (!value || typeof value !== 'object') continue;
        const rawOverride = value as Record<string, unknown>;
        const override: TaskMetadataOverride = {};
        if (typeof rawOverride.title === 'string') override.title = rawOverride.title;
        if (typeof rawOverride.notes === 'string') override.notes = rawOverride.notes;
        if (isColumn(rawOverride.status)) override.status = rawOverride.status;
        if (rawOverride.projectId === null || typeof rawOverride.projectId === 'string') override.projectId = rawOverride.projectId;
        if (isPriority(rawOverride.priority)) override.priority = rawOverride.priority;
        if (rawOverride.dueDate === null || typeof rawOverride.dueDate === 'string') override.dueDate = rawOverride.dueDate;
        if (Array.isArray(rawOverride.attention)) override.attention = rawOverride.attention.filter(isAttention);
        if (rawOverride.completedAt === null || typeof rawOverride.completedAt === 'string') override.completedAt = rawOverride.completedAt;
        if (rawOverride.goal === null || typeof rawOverride.goal === 'string') override.goal = rawOverride.goal;
        overrides[id] = override;
      }
    }
    return {
      version: 1,
      view: parsed.view === 'list' || parsed.view === 'kanban' || parsed.view === 'scheduled' ? parsed.view : defaults.view,
      boardMode: parsed.boardMode === 'attention' || parsed.boardMode === 'classic' ? parsed.boardMode : defaults.boardMode,
      needsReview: parsed.needsReview === true,
      revealReviewFold: parsed.revealReviewFold === true,
      doneExpanded: parsed.doneExpanded === true,
      activeProjectId: typeof parsed.activeProjectId === 'string' ? parsed.activeProjectId : null,
      draftOrderByProject,
      localTasks,
      overrides,
      pinned: Array.isArray(parsed.pinned) ? parsed.pinned.filter((id): id is string => typeof id === 'string') : [],
      hiddenSessionIds: Array.isArray(parsed.hiddenSessionIds)
        ? parsed.hiddenSessionIds.filter((id): id is string => typeof id === 'string')
        : [],
    };
  } catch {
    return defaultTasksPagePreferences();
  }
}

export function saveTasksPagePreferences(
  storage: Pick<TaskPageStorage, 'setItem'>,
  preferences: TasksPagePreferences,
): void {
  storage.setItem(TASKS_PAGE_STORAGE_KEY, JSON.stringify(preferences));
}

function sessionStatus(task: TaskSummary): TaskColumn {
  if (task.status === 'queued' || task.status === 'running') return 'inProgress';
  if (task.status === 'failed' || task.status === 'interrupted') return 'awaitingYou';
  return 'done';
}

function attentionForTask(task: TaskSummary): TaskAttention[] {
  if (task.status === 'failed') return ['failed'];
  if (task.status === 'interrupted') return ['awaiting_input'];
  return [];
}

export function latestTaskBySession(tasks: readonly TaskSummary[]): Map<string, TaskSummary> {
  const latest = new Map<string, TaskSummary>();
  for (const task of tasks) {
    const current = latest.get(task.sessionId);
    if (!current || task.createdAt > current.createdAt) latest.set(task.sessionId, task);
  }
  return latest;
}

export function buildBoardCards({
  projects,
  sessions,
  tasks,
  preferences,
}: {
  projects: readonly SidebarProject[];
  sessions: readonly SessionRecord[];
  tasks: readonly TaskSummary[];
  preferences: TasksPagePreferences;
}): BoardCard[] {
  const latest = latestTaskBySession(tasks);
  const localSessionIds = new Set(preferences.localTasks.flatMap(task => task.sessionId ? [task.sessionId] : []));
  const cards: BoardCard[] = [];
  for (const session of sessions) {
    if (session.kind !== 'orchestrator'
      || localSessionIds.has(session.id)
      || preferences.hiddenSessionIds.includes(session.id)) continue;
    const task = latest.get(session.id);
    if (!task) continue;
    const override = preferences.overrides[session.id] ?? {};
    const projectId = override.projectId !== undefined
      ? override.projectId
      : sidebarProjectForPath(projects, session.cwd)?.id ?? null;
    const id = `session:${session.id}`;
    cards.push({
      id,
      kind: 'session',
      title: override.title ?? task.title ?? session.title,
      notes: override.notes ?? '',
      status: override.status ?? sessionStatus(task),
      projectId,
      priority: override.priority ?? 'none',
      dueDate: override.dueDate ?? null,
      sessionId: session.id,
      taskId: task.id,
      draftPrompt: '',
      attention: override.attention ?? attentionForTask(task),
      error: task.error ?? null,
      createdAt: task.createdAt,
      updatedAt: task.finishedAt ?? task.createdAt ?? session.updatedAt,
      completedAt: override.completedAt !== undefined
        ? override.completedAt
        : sessionStatus(task) === 'done' ? task.finishedAt ?? session.updatedAt : null,
      taskStatus: task.status,
      modelProvider: session.model?.provider ?? null,
      model: session.model ? `${session.model.provider}/${session.model.modelId}` : null,
      modelLabel: session.model?.modelId ?? null,
      thinkingLevel: session.thinkingLevel,
      fastMode: false,
      mode: 'default',
      permission: 'full',
      branch: null,
      cwd: session.cwd,
      pinned: preferences.pinned.includes(id),
      goal: override.goal ?? null,
    });
  }
  const knownLocalIds = new Set(cards.map(card => card.id));
  for (const task of preferences.localTasks) {
    if (knownLocalIds.has(task.id)) continue;
    const runtimeTask = task.sessionId ? latest.get(task.sessionId) ?? null : null;
    const runtimeStatus = runtimeTask ? sessionStatus(runtimeTask) : null;
    cards.push({
      ...task,
      kind: 'local',
      status: runtimeStatus ?? task.status,
      taskStatus: runtimeTask?.status ?? null,
      taskId: task.taskId ?? null,
      modelProvider: null,
      model: task.model ?? null,
      modelLabel: task.modelLabel ?? null,
      thinkingLevel: task.thinkingLevel ?? null,
      fastMode: task.fastMode === true,
      mode: task.mode ?? 'default',
      permission: task.permission ?? 'full',
      branch: task.branch ?? null,
      cwd: projects.find(project => project.id === task.projectId)?.path ?? null,
      attention: runtimeTask ? attentionForTask(runtimeTask) : task.attention,
      error: runtimeTask?.error ?? task.error,
      completedAt: runtimeStatus === 'done'
        ? runtimeTask?.finishedAt ?? task.completedAt
        : task.completedAt,
      pinned: preferences.pinned.includes(task.id),
      goal: task.goal ?? null,
    });
  }
  return cards;
}

export function sortCardsForColumn(
  cards: readonly BoardCard[],
  column: TaskColumn,
  preferences: TasksPagePreferences,
  projectId: string | null,
): BoardCard[] {
  const filtered = cards.filter(card => card.status === column);
  if (column !== 'draft') {
    return filtered.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }
  const order = preferences.draftOrderByProject[projectId ?? ''] ?? [];
  const positions = new Map(order.map((id, index) => [id, index]));
  return filtered.sort((left, right) => {
    const leftPosition = positions.get(left.id);
    const rightPosition = positions.get(right.id);
    if (leftPosition === undefined && rightPosition === undefined) return right.updatedAt.localeCompare(left.updatedAt);
    if (leftPosition === undefined) return -1;
    if (rightPosition === undefined) return 1;
    return leftPosition - rightPosition;
  });
}

export function overviewCards(cards: readonly BoardCard[], mode: TasksBoardMode): BoardCard[] {
  const columns: TaskColumn[] = mode === 'attention'
    ? ['inProgress', 'awaitingYou', 'draft', 'done']
    : ['inProgress', 'draft', 'done'];
  return columns.flatMap(column => cards
    .filter(card => card.status === column)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, 20));
}

export function needsReview(card: BoardCard): boolean {
  return card.attention.includes('needs_review')
    || card.attention.includes('awaiting_input')
    || card.status === 'awaitingYou';
}

export function taskSummary(cards: readonly BoardCard[]): {
  needsYou: number;
  working: number;
  toDo: number;
  done: number;
} {
  return {
    needsYou: cards.filter(card => card.status === 'awaitingYou').length,
    working: cards.filter(card => card.status === 'inProgress').length,
    toDo: cards.filter(card => card.status === 'draft').length,
    done: cards.filter(card => card.status === 'done').length,
  };
}

export function formatTaskRelativeTime(timestamp: string, now = Date.now()): string {
  const elapsed = Math.max(0, now - Date.parse(timestamp));
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 4 || (days >= 28 && days < 30)) return `${weeks}w`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.max(1, Math.floor(days / 365))}y`;
}

export function formatDueDate(value: string | null, now = new Date()): string | null {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dayDifference = Math.round((target.getTime() - start.getTime()) / 86_400_000);
  if (dayDifference === 0) return 'Today';
  if (dayDifference === 1) return 'Tomorrow';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
