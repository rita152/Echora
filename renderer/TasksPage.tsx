import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type {
  PiThinkingLevel,
  RemoteDeviceSummary,
  ScheduledNotificationRecord,
  ScheduledTaskRecord,
  SessionRecord,
  TaskSummary,
  WorktreeRefsSnapshot,
  WorktreeSummary,
} from '../src/domain.js';
import type { WorkspaceEntry, WorkspaceFile } from '../src/workspace.js';
import { ScheduledTasksPanel } from './ScheduledTasksPanel';
import { sidebarProjectName, type SidebarProject } from './sidebar-state';
import { menuItems, moveMenuFocus, trapDialogTab } from './focus';
import { Icon } from './Icon';
import { useComposerModel } from './composer-model';
import {
  checkedPromptWithReferences,
  fileReferenceKey,
  formatFileReferenceLabel,
  isSupportedImageMimeType,
  supportedImageMimeTypes,
  type ComposerImage,
  type DraftFileReference,
  type FileReference,
} from './model';
import {
  filterSkills,
  filterSlashCommands,
  parseMentionTrigger,
  parseSkillDollarTrigger,
  parseSlashTrigger,
  useSlashCommandCatalog,
} from './composer-commands';
import { fileLanguage } from './file-language';
import { useDictation } from './use-dictation';
import { workspaceRequest } from './workspace-request';
import {
  defaultLocalDeviceMetadata,
  ImagePreviewButton,
  isImageViewerOverlayOpen,
  persistImageAssetToServer,
  subscribeImageAssetChanges,
  urlImageViewerResource,
  useImageViewer,
  type ImageViewerResource,
} from './image-viewer-context';
import { fitImageForComposer } from './image-viewer-editor';
import {
  baseLocalTask,
  buildBoardCards,
  clearNewTaskDraft,
  formatDueDate,
  formatTaskRelativeTime,
  loadTasksPagePreferences,
  needsReview as cardNeedsReview,
  overviewCards,
  readNewTaskDraft,
  saveTasksPagePreferences,
  saveNewTaskDraft,
  sortCardsForColumn,
  taskAttentionLabels,
  taskColumnLabels,
  type BoardCard,
  type LocalTask,
  type TaskColumn,
  type TaskMode,
  type TaskMetadataOverride,
  type TaskPermission,
  type TaskPriority,
  type TasksBoardMode,
  type NewTaskDraft,
  type TasksPagePreferences,
  type TasksView,
} from './tasks-state';
import './tasks.css';

export interface CreateTaskInput {
  prompt: string;
  projectId: string | null;
  sendAsDraft: boolean;
  sendAsGoal: boolean;
  mode: TaskMode;
  environment: 'local' | 'worktree';
  deviceId?: string;
  worktreeMode?: 'create' | 'reuse';
  worktreeBaseRef?: string;
  worktreeBranchName?: string;
  worktreePath?: string;
  worktreeReusePath?: string;
  model: string | null;
  modelLabel: string | null;
  thinkingLevel: PiThinkingLevel | null;
  fastMode: boolean;
  permission: TaskPermission;
  images: Array<{ name: string; dataUrl: string; assetId?: string }>;
}

export interface CreateTaskResult {
  sessionId?: string;
  taskId?: string;
  branch?: string | null;
}

function createTaskInput(card: BoardCard, sendAsDraft: boolean, sendAsGoal: boolean): CreateTaskInput {
  return {
    prompt: card.draftPrompt || card.title,
    projectId: card.projectId,
    sendAsDraft,
    sendAsGoal,
    mode: card.mode ?? 'default',
    environment: card.draftEnvironment ?? 'local',
    model: card.model ?? null,
    modelLabel: card.modelLabel ?? null,
    thinkingLevel: card.thinkingLevel as PiThinkingLevel | null,
    fastMode: card.fastMode,
    permission: card.permission ?? 'full',
    images: card.draftImages ?? [],
  };
}

export interface TasksPageProps {
  projects: readonly SidebarProject[];
  sessions: readonly SessionRecord[];
  tasks: readonly TaskSummary[];
  schedules?: readonly ScheduledTaskRecord[];
  scheduleNotifications?: readonly ScheduledNotificationRecord[];
  clientId?: string;
  device?: { id: string; name: string };
  requestedScheduleId?: string | null;
  onClearRequestedSchedule?(): void;
  onRefreshSchedules?(): Promise<void>;
  onMarkScheduleNotificationRead?(id: string): Promise<void>;
  onMarkAllScheduleNotificationsRead?(): Promise<void>;
  onOpen(sessionId: string): void;
  onOpenDraft?(input: {
    projectId: string | null;
    title: string;
    text: string;
    images: Array<{ name: string; dataUrl: string }>;
  }): void | Promise<void>;
  onCreateTask?(input: CreateTaskInput): Promise<CreateTaskResult | void>;
  onSendToSession?(sessionId: string, text: string, images: Array<{ name: string; dataUrl: string }>): Promise<void>;
  onRefresh?(): Promise<void>;
  onStopTask?(taskId: string): Promise<void>;
  onRenameSession?(sessionId: string, title: string): Promise<void>;
  onArchiveSession?(sessionId: string): Promise<void>;
  initialProjectId?: string | null;
  sidebarOpen?: boolean;
  onResizeSidebar?(event: ReactPointerEvent<HTMLDivElement>): void;
}

interface ContextMenuState {
  card: BoardCard;
  x: number;
  y: number;
  surface: 'board' | 'list';
}

interface DetailMenu {
  kind: 'due' | 'project' | 'priority';
  x: number;
  y: number;
}

interface NewTaskMenu {
  kind: 'project' | 'options' | 'mode' | 'permission' | 'provider' | 'model' | 'effort';
  x: number;
  y: number;
  provider?: string;
}

interface ToastState {
  id: number;
  title: string;
  description?: string;
  tone: 'info' | 'success' | 'error';
}

const columnOrder: readonly TaskColumn[] = ['draft', 'inProgress', 'awaitingYou', 'done'];
const priorityLabels: Record<TaskPriority, string> = {
  none: 'No priority',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  urgent: 'Urgent',
};
const priorityColors: Record<TaskPriority, string> = {
  none: 'muted',
  low: 'low',
  medium: 'medium',
  high: 'high',
  urgent: 'urgent',
};

function handlePopupKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  onClose: () => void,
  onHorizontal?: (direction: -1 | 1) => void,
): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    onClose();
    return;
  }
  if (onHorizontal && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault();
    onHorizontal(event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const items = menuItems(event.currentTarget);
  if (!items.length) return;
  event.preventDefault();
  moveMenuFocus(items, event.key);
}

function nowIso(): string {
  return new Date().toISOString();
}

function localDate(offsetDays = 0): string {
  const value = new Date();
  value.setDate(value.getDate() + offsetDays);
  const year = value.getFullYear();
  const month = `${value.getMonth() + 1}`.padStart(2, '0');
  const day = `${value.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function taskId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `task-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function firstLine(value: string): string {
  return value.trim().split(/\r?\n/, 1)[0]?.slice(0, 240) || 'Untitled task';
}

function projectName(projects: readonly SidebarProject[], id: string | null): string | null {
  if (id === null) return null;
  return projects.find(project => project.id === id)?.name ?? sidebarProjectName(id);
}

function providerName(provider: string | null): string {
  if (!provider) return 'Codex';
  return provider === 'openai' || provider === 'codex' ? 'Codex' : provider;
}

function providerGroupName(provider: string): string {
  const normalized = provider.toLowerCase();
  if (normalized === 'openai' || normalized === 'codex') return 'Codex';
  if (normalized.includes('anthropic') || normalized.includes('claude')) return 'Claude';
  if (normalized.includes('google') || normalized.includes('gemini')) return 'Gemini';
  if (normalized.includes('xai') || normalized.includes('grok')) return 'Grok';
  if (normalized.includes('opencode')) return 'OpenCode';
  if (normalized.includes('oh-my-pi') || normalized.includes('ohmy')) return 'Oh My Pi';
  if (normalized.includes('pi')) return 'Pi';
  return providerName(provider);
}

const permissionDetails: Record<TaskPermission, {
  label: string;
  description: string;
  icon: string;
}> = {
  'read-only': {
    label: 'Ask for approval',
    description: 'Read-only: the agent is instructed not to edit files or run commands',
    icon: 'permission-request',
  },
  workspace: {
    label: 'Approve for me',
    description: 'The agent edits inside the project; broader access still depends on its instructions',
    icon: 'permission-assist',
  },
  full: {
    label: 'Full access',
    description: 'Full access: the agent runs without additional restrictions',
    icon: 'permission-warning',
  },
};

function TaskGlyph({
  column,
  size = 14,
  className = '',
}: {
  column: TaskColumn;
  size?: number;
  className?: string;
}) {
  if (column === 'draft') {
    return (
      <svg className={`tasks-glyph ${className}`} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true">
        <circle cx="7" cy="7" r="4.7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2 2.2" />
      </svg>
    );
  }
  if (column === 'inProgress') {
    return (
      <svg className={`tasks-glyph tasks-progress-glyph ${className}`} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true">
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.1" opacity=".4" />
        <path d="M7 1.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" />
        <circle cx="7" cy="7" r="2" fill="currentColor" />
      </svg>
    );
  }
  if (column === 'awaitingYou') {
    return (
      <svg className={`tasks-glyph tasks-awaiting-glyph ${className}`} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true">
        <path d="M7 1.6a5.4 5.4 0 1 0 0 10.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M8.2 4.1l-1.5 2h2l-1.4 2.1" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg className={`tasks-glyph tasks-done-glyph ${className}`} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true">
      <circle cx="7" cy="7" r="6" fill="currentColor" />
      <path d="M4 7.2l1.8 1.8L10.2 4.6" fill="none" stroke="white" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ReadyGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg className="tasks-ready-glyph" width={size} height={size} viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r="8" fill="currentColor" />
      <circle cx="9" cy="9" r="5.2" fill="none" stroke="white" strokeWidth="1.2" opacity=".95" />
      <circle cx="9" cy="6.3" r=".85" fill="white" />
      <path d="M9 8.2v3.3" fill="none" stroke="white" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function ProviderGlyph({ provider, size = 14 }: { provider: string | null; size?: number }) {
  const normalized = provider?.toLowerCase() ?? '';
  const icon = normalized.includes('anthropic') || normalized.includes('claude')
    ? 'pr-file-claude'
    : normalized.includes('google') || normalized.includes('gemini')
      ? 'auto-review-info'
      : normalized.includes('xai') || normalized.includes('grok')
        ? 'model-fast'
        : normalized.includes('local')
          ? 'local'
          : 'codex';
  return <Icon name={icon} size={size} className="tasks-provider-icon" />;
}

function useAutosizeText(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  maxHeight = 132,
): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = '0px';
    element.style.height = `${Math.min(maxHeight, Math.max(element.scrollHeight, 20))}px`;
  }, [maxHeight, ref, value]);
}

export function TasksPage({
  projects,
  sessions,
  tasks,
  schedules = [],
  scheduleNotifications = [],
  clientId = '',
  device = { id: 'local', name: 'local' },
  requestedScheduleId = null,
  onClearRequestedSchedule,
  onRefreshSchedules,
  onMarkScheduleNotificationRead,
  onMarkAllScheduleNotificationsRead,
  onOpen,
  onOpenDraft,
  onCreateTask,
  onSendToSession,
  onRefresh,
  onStopTask,
  onRenameSession,
  onArchiveSession,
  initialProjectId = null,
  sidebarOpen = true,
  onResizeSidebar,
}: TasksPageProps) {
  const [preferences, setPreferences] = useState<TasksPagePreferences>(() =>
    loadTasksPagePreferences(localStorage));
  const [selectedScheduleId, setSelectedScheduleId] = useState<string | null>(null);
  const [scheduleEditorRequest, setScheduleEditorRequest] = useState(0);
  const [newTask, setNewTask] = useState<{ projectId: string | null; sendAsDraft: boolean } | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detailFocus, setDetailFocus] = useState<'notes' | null>(null);
  const [listEditingId, setListEditingId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [detailMenu, setDetailMenu] = useState<DetailMenu | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropColumn, setDropColumn] = useState<TaskColumn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const suppressClick = useRef(false);
  const toastSequence = useRef(0);
  const newTaskTrigger = useRef<HTMLElement | null>(null);
  const popupTrigger = useRef<HTMLElement | null>(null);
  const popupWasOpen = useRef(false);

  const patchPreferences = useCallback((patch: Partial<TasksPagePreferences> | ((current: TasksPagePreferences) => TasksPagePreferences)) => {
    setPreferences(current => typeof patch === 'function' ? patch(current) : { ...current, ...patch });
  }, []);

  useEffect(() => {
    saveTasksPagePreferences(localStorage, preferences);
  }, [preferences]);

  useEffect(() => {
    if (preferences.activeProjectId && !projects.some(project => project.id === preferences.activeProjectId)) {
      patchPreferences({ activeProjectId: null });
    }
  }, [patchPreferences, preferences.activeProjectId, projects]);

  useEffect(() => {
    if (!requestedScheduleId) return;
    patchPreferences({ view: 'scheduled' });
    setSelectedScheduleId(requestedScheduleId);
    onClearRequestedSchedule?.();
  }, [onClearRequestedSchedule, patchPreferences, requestedScheduleId]);

  const cards = useMemo(() => buildBoardCards({ projects, sessions, tasks, preferences }), [
    preferences,
    projects,
    sessions,
    tasks,
  ]);
  const reviewCards = useMemo(
    () => preferences.needsReview ? cards.filter(cardNeedsReview) : cards,
    [cards, preferences.needsReview],
  );
  const boardCards = preferences.view === 'kanban' && preferences.boardMode === 'attention' && preferences.needsReview
    ? reviewCards
    : cards;
  const activeProject = projects.find(project => project.id === preferences.activeProjectId) ?? null;
  const selectedCard = detailId ? cards.find(card => card.id === detailId) ?? null : null;
  const activeCards = activeProject
    ? boardCards.filter(card => card.projectId === activeProject.id)
    : boardCards;

  function pushToast(title: string, tone: ToastState['tone'] = 'info', description?: string) {
    const id = ++toastSequence.current;
    setToast({ id, title, description, tone });
    window.setTimeout(() => {
      setToast(current => current?.id === id ? null : current);
    }, 3200);
  }

  function openNewTask(projectId: string | null, sendAsDraft = false) {
    newTaskTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setNewTask({ projectId: projectId ?? projects[0]?.id ?? null, sendAsDraft });
  }

  function closeNewTask(): void {
    setNewTask(null);
    window.requestAnimationFrame(() => {
      if (newTaskTrigger.current?.isConnected) newTaskTrigger.current.focus();
    });
  }

  function updateLocalTask(id: string, patch: Partial<LocalTask>): void {
    patchPreferences(current => ({
      ...current,
      localTasks: current.localTasks.map(task => task.id === id
        ? { ...task, ...patch, updatedAt: nowIso() }
        : task),
    }));
  }

  function updateCardOverride(id: string, patch: TaskMetadataOverride): void {
    patchPreferences(current => ({
      ...current,
      overrides: {
        ...current.overrides,
        [id]: { ...current.overrides[id], ...patch },
      },
    }));
  }

  function updateCard(id: string, patch: Partial<BoardCard>): void {
    const card = cards.find(candidate => candidate.id === id);
    if (!card) return;
    if (card.kind === 'local') {
      updateLocalTask(id, patch);
      return;
    }
    const { title, notes, status, projectId, priority, dueDate, attention, completedAt, goal } = patch;
    updateCardOverride(id, {
      ...(title !== undefined ? { title } : {}),
      ...(notes !== undefined ? { notes } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(dueDate !== undefined ? { dueDate } : {}),
      ...(attention !== undefined ? { attention } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
      ...(goal !== undefined ? { goal } : {}),
    });
    if (title !== undefined && card.sessionId) {
      void onRenameSession?.(card.sessionId, title).catch(cause => {
        setError(String(cause));
        pushToast('Could not rename task', 'error', String(cause));
      });
    }
  }

  function toggleDone(card: BoardCard): void {
    const completed = card.status === 'done';
    updateCard(card.id, {
      status: completed ? 'draft' : 'done',
      completedAt: completed ? null : nowIso(),
      attention: completed ? card.attention : [],
    });
  }

  async function removeCard(card: BoardCard): Promise<void> {
    if (card.kind === 'local') {
      patchPreferences(current => ({
        ...current,
        localTasks: current.localTasks.filter(task => task.id !== card.id),
        pinned: current.pinned.filter(id => id !== card.id),
        ...(card.sessionId
          ? { hiddenSessionIds: [...new Set([...current.hiddenSessionIds, card.sessionId])] }
          : {}),
      }));
      pushToast('Task deleted', 'success', card.title);
    } else if (card.sessionId && onArchiveSession) {
      try {
        await onArchiveSession(card.sessionId);
        pushToast('Task archived', 'success', 'Its chat remains available in Archived chats.');
      } catch (cause) {
        setError(String(cause));
        pushToast('Could not archive task', 'error', String(cause));
      }
    }
    if (detailId === card.id) setDetailId(null);
    setContextMenu(null);
  }

  function togglePin(card: BoardCard): void {
    patchPreferences(current => ({
      ...current,
      pinned: current.pinned.includes(card.id)
        ? current.pinned.filter(id => id !== card.id)
        : [...current.pinned, card.id],
    }));
    setContextMenu(null);
  }

  async function copyText(value: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      pushToast(`${label} copied`, 'success');
    } catch (cause) {
      setError(String(cause));
    }
    setContextMenu(null);
  }

  async function dispatchCard(card: BoardCard, sendAsGoal = Boolean(card.goal)): Promise<void> {
    if (card.status !== 'draft') return;
    const original = card;
    updateCard(card.id, { status: 'inProgress', attention: [] });
    try {
      if (card.sessionId && !onCreateTask) {
        onOpen(card.sessionId);
        return;
      }
      if (card.sessionId && onSendToSession) {
        await onSendToSession(card.sessionId, card.draftPrompt || card.title, card.draftImages ?? []);
        updateCard(card.id, { status: 'inProgress', attention: [] });
        try { await onRefresh?.(); } catch (cause) { setError(String(cause)); }
        pushToast('Draft sent', 'success', card.title);
        return;
      }
      const result = await onCreateTask?.(createTaskInput(card, false, sendAsGoal));
      if (result?.sessionId || result?.taskId) {
        updateCard(card.id, {
          sessionId: result?.sessionId ?? card.sessionId,
          taskId: result?.taskId ?? card.taskId,
          branch: result?.branch ?? card.branch,
        });
      }
      pushToast('Draft sent', 'success', card.title);
    } catch (cause) {
      updateCard(card.id, {
        status: original.status,
        attention: original.attention,
      });
      setError(String(cause));
      pushToast('Could not send draft', 'error', String(cause));
    }
  }

  async function openBoardCard(id: string): Promise<void> {
    const card = boardCards.find(candidate => candidate.id === id);
    if (!card) return;
    if (card.sessionId) {
      onOpen(card.sessionId);
      return;
    }
    if (card.status === 'draft' && onOpenDraft && !card.draftImages?.length) {
      try {
        await onOpenDraft({
          projectId: card.projectId,
          title: card.title,
          text: card.draftPrompt || card.title,
          images: [],
        });
      } catch (cause) {
        setError(String(cause));
      }
      return;
    }
    if (card.status === 'draft' && onCreateTask) {
      try {
        const result = await onCreateTask(createTaskInput(card, true, false));
        if (result?.sessionId) {
          updateCard(card.id, {
            sessionId: result.sessionId,
            taskId: result.taskId ?? card.taskId,
            branch: result.branch ?? card.branch,
          });
          onOpen(result.sessionId);
        }
      } catch (cause) {
        setError(String(cause));
      }
      return;
    }
    setDetailId(id);
  }

  function reorderDraft(projectId: string | null, activeId: string, overId: string): void {
    const projectKey = projectId ?? '';
    const columnCards = sortCardsForColumn(cards, 'draft', preferences, projectId)
      .filter(card => card.projectId === projectId);
    const ids = columnCards.map(card => card.id);
    const activeIndex = ids.indexOf(activeId);
    const overIndex = ids.indexOf(overId);
    if (activeIndex < 0 || overIndex < 0 || activeIndex === overIndex) return;
    const next = [...ids];
    next.splice(activeIndex, 1);
    next.splice(overIndex, 0, activeId);
    patchPreferences(current => ({
      ...current,
      draftOrderByProject: { ...current.draftOrderByProject, [projectKey]: next },
    }));
  }

  async function onDropCard(event: DragEvent, column: TaskColumn, projectId: string | null): Promise<void> {
    event.preventDefault();
    setDropColumn(null);
    const id = draggingId ?? event.dataTransfer.getData('text/echora-task');
    setDraggingId(null);
    window.setTimeout(() => { suppressClick.current = false; }, 0);
    const card = cards.find(candidate => candidate.id === id);
    if (!card || card.status !== 'draft') return;
    if (column === 'inProgress') {
      await dispatchCard(card);
      return;
    }
    if (column === 'draft') {
      const overId = (event.target as HTMLElement).closest<HTMLElement>('[data-task-card-id]')?.dataset.taskCardId;
      if (overId && overId !== id) reorderDraft(projectId, id, overId);
      return;
    }
    pushToast(
      column === 'done' ? 'Done is derived automatically' : 'Awaiting you is derived automatically',
      'info',
      column === 'done'
        ? 'Cards move here when their runs complete.'
        : 'Cards move here when they need your approval, input, or a retry.',
    );
  }

  function moveDraftWithKeyboard(card: BoardCard, event: KeyboardEvent<HTMLButtonElement>): void {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const columnCards = sortCardsForColumn(cards, 'draft', preferences, card.projectId)
      .filter(candidate => candidate.projectId === card.projectId);
    const index = columnCards.findIndex(candidate => candidate.id === card.id);
    const neighbor = columnCards[event.key === 'ArrowUp' ? index - 1 : index + 1];
    if (neighbor) reorderDraft(card.projectId, card.id, neighbor.id);
  }

  function showContextMenu(
    card: BoardCard,
    event: MouseEvent,
    surface: ContextMenuState['surface'],
  ): void {
    event.preventDefault();
    popupTrigger.current = event.currentTarget as HTMLElement;
    const width = 224;
    const height = 360;
    setContextMenu({
      card,
      x: Math.min(event.clientX, window.innerWidth - width - 8),
      y: Math.min(event.clientY, window.innerHeight - height - 8),
      surface,
    });
  }

  async function createTask(input: CreateTaskInput): Promise<void> {
    const prompt = input.prompt.trim();
    if (!prompt && !input.images.length) return;
    const createdAt = nowIso();
    const id = taskId();
    const status: TaskColumn = input.sendAsDraft ? 'draft' : 'inProgress';
    const task = baseLocalTask({
      id,
      title: firstLine(prompt || input.images[0]?.name || 'Image task'),
      status,
      projectId: input.projectId,
      draftPrompt: input.sendAsDraft ? prompt : '',
      createdAt,
      goal: input.sendAsGoal ? prompt : null,
      draftImages: input.images,
      draftEnvironment: input.environment,
      mode: input.mode,
      permission: input.permission,
      model: input.model,
      modelLabel: input.modelLabel,
      thinkingLevel: input.thinkingLevel,
      fastMode: input.fastMode,
    });
    patchPreferences(current => ({
      ...current,
      localTasks: [...current.localTasks, task],
    }));
    try {
      if (input.sendAsDraft) {
        closeNewTask();
        pushToast('Task saved as draft', 'success', task.title);
        return;
      }
      const result = await onCreateTask?.(input);
      if (result) {
        updateLocalTask(id, {
          sessionId: result.sessionId ?? null,
          taskId: result.taskId ?? null,
          branch: result.branch ?? null,
        });
      } else if (!onCreateTask) {
        updateLocalTask(id, { status: 'draft', draftPrompt: prompt });
      }
      closeNewTask();
      await onRefresh?.();
      pushToast('Task created', 'success', task.title);
    } catch (cause) {
      updateLocalTask(id, { status: 'draft', draftPrompt: prompt, error: String(cause) });
      setError(String(cause));
      pushToast('Could not create task', 'error', String(cause));
      throw cause;
    }
  }

  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.altKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 't') {
        event.preventDefault();
        if (preferences.view !== 'list' && !newTask) {
          openNewTask(activeProject?.id ?? projects[0]?.id ?? null);
        }
      }
      if (detailId && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        const card = cards.find(candidate => candidate.id === detailId);
        if (card?.status === 'draft') {
          event.preventDefault();
          void dispatchCard(card);
        }
      }
      if (event.key === 'Escape') {
        if (isImageViewerOverlayOpen()) return;
        if (contextMenu) setContextMenu(null);
        else if (detailMenu) setDetailMenu(null);
        else if (listEditingId) setListEditingId(null);
        else if (detailId && !(event.target instanceof HTMLElement
          && event.target.closest('input, textarea, [contenteditable="true"]'))) {
          setDetailId(null);
          setDetailFocus(null);
        }
        else if (newTask) closeNewTask();
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });

  useEffect(() => {
    if (!contextMenu && !detailMenu) return;
    const close = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest('.tasks-popup')) {
        setContextMenu(null);
        setDetailMenu(null);
      }
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [contextMenu, detailMenu]);

  useLayoutEffect(() => {
    if (!contextMenu && !detailMenu) return;
    const items = [...document.querySelectorAll<HTMLElement>(
      '.tasks-popup [role^="menuitem"]:not([disabled])',
    )].filter(item => item.getClientRects().length > 0);
    items[0]?.focus();
  }, [contextMenu, detailMenu]);

  useEffect(() => {
    const open = Boolean(contextMenu || detailMenu);
    if (popupWasOpen.current && !open) {
      window.requestAnimationFrame(() => {
        if (popupTrigger.current?.isConnected) popupTrigger.current.focus();
      });
    }
    popupWasOpen.current = open;
  }, [contextMenu, detailMenu]);

  const newTaskDialog = newTask ? (
    <NewTaskDialog
      projects={projects}
      initialProjectId={newTask.projectId}
      initialSendAsDraft={newTask.sendAsDraft}
      onClose={closeNewTask}
      onCreate={createTask}
    />
  ) : null;
  const detail = selectedCard ? (
    <TaskDetails
      card={selectedCard}
      projects={projects}
      menu={detailMenu}
      focus={detailFocus}
      onMenuChange={setDetailMenu}
      onClose={() => {
        setDetailId(null);
        setDetailFocus(null);
      }}
      onOpen={() => selectedCard.sessionId ? onOpen(selectedCard.sessionId) : undefined}
      onUpdate={patch => updateCard(selectedCard.id, patch)}
      onToggleDone={() => toggleDone(selectedCard)}
      onStart={() => { void dispatchCard(selectedCard); }}
      onStop={() => selectedCard.taskId && onStopTask
        ? void onStopTask(selectedCard.taskId).catch(cause => setError(String(cause)))
        : undefined}
      onUnlink={() => selectedCard.kind === 'local' ? updateLocalTask(selectedCard.id, { sessionId: null }) : undefined}
    />
  ) : null;
  const context = contextMenu ? (
    <TaskContextMenu
      card={contextMenu.card}
      surface={contextMenu.surface}
      x={contextMenu.x}
      y={contextMenu.y}
      onClose={() => setContextMenu(null)}
      onOpen={() => {
        if (contextMenu.card.sessionId) onOpen(contextMenu.card.sessionId);
        setContextMenu(null);
      }}
      onRename={() => {
        patchPreferences({ view: 'list' });
        setListEditingId(contextMenu.card.id);
        setContextMenu(null);
      }}
      onToggleDone={() => {
        toggleDone(contextMenu.card);
        setContextMenu(null);
      }}
      onTogglePin={() => togglePin(contextMenu.card)}
      onArchive={() => {
        if (!contextMenu.card.sessionId || !onArchiveSession) return;
        void onArchiveSession(contextMenu.card.sessionId)
          .then(() => {
            pushToast('Conversation archived', 'success', contextMenu.card.title);
            setContextMenu(null);
          })
          .catch(cause => setError(String(cause)));
      }}
      onSetGoal={() => {
        updateCard(contextMenu.card.id, { goal: contextMenu.card.title });
        pushToast('Goal set', 'success', contextMenu.card.title);
        setContextMenu(null);
        if (contextMenu.card.status === 'draft') void dispatchCard(contextMenu.card, true);
      }}
      onCopyPath={() => void copyText(contextMenu.card.cwd ?? '', 'Path')}
      onCopyId={() => void copyText(contextMenu.card.sessionId ?? contextMenu.card.id, 'Thread ID')}
      onMove={() => {
        void dispatchCard(contextMenu.card);
        setContextMenu(null);
      }}
      onDelete={() => { void removeCard(contextMenu.card); }}
      onUnlink={() => {
        if (contextMenu.card.kind === 'local') updateLocalTask(contextMenu.card.id, { sessionId: null });
        setContextMenu(null);
      }}
    />
  ) : null;

  const viewControl = (
    <SegmentedControl<TasksView>
      label="Task view"
      value={preferences.view}
      options={[
        { value: 'list', label: 'List' },
        { value: 'kanban', label: 'Kanban' },
        { value: 'scheduled', label: 'Scheduled' },
      ]}
      onChange={view => patchPreferences({ view })}
    />
  );

  const visibleKanbanCount = cards.filter(
    card => preferences.boardMode === 'attention' || card.status !== 'awaitingYou',
  ).length;
  const reviewCount = cards.filter(cardNeedsReview).length;
  const activeScheduleCount = schedules.filter(item => item.status === 'active').length;
  const unreadScheduleNotifications = scheduleNotifications.filter(item => !item.readAt).length;

  return (
    <main className="tasks-page" aria-label="Tasks">
      <aside
        className="tasks-page-sidebar"
        aria-label="任务导航"
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
      >
        <div className="sidebar-brand tasks-page-sidebar-header">
          <div className="sidebar-brand-mode" title="任务">
            <strong>任务</strong>
          </div>
          <div className="sidebar-brand-actions">
            <button
              type="button"
              title="刷新任务"
              aria-label="刷新任务"
              onClick={() => { void onRefresh?.(); }}
            >
              <Icon name="settings-refresh" />
            </button>
          </div>
        </div>
        <button
          type="button"
          className="new-chat tasks-sidebar-new"
          disabled={!projects.length}
          onClick={() => openNewTask(activeProject?.id ?? projects[0]?.id ?? null)}
        >
          <Icon name="sidebar-new-chat" size={16} />
          <span>新建任务</span>
        </button>
        <div className="tasks-sidebar-scroll">
          <section className="tasks-sidebar-section" aria-label="任务视图">
            <div className="tasks-sidebar-heading">
              <span>视图</span>
            </div>
            <div className="tasks-sidebar-list">
              <button
                type="button"
                className={`tasks-sidebar-item ${preferences.view === 'kanban' && !activeProject ? 'active' : ''}`}
                onClick={() => patchPreferences({ view: 'kanban', activeProjectId: null })}
              >
                <Icon name="navigation-scheduled" size={16} />
                <span className="truncate">看板</span>
                <span className="tasks-sidebar-count">{visibleKanbanCount}</span>
              </button>
              <button
                type="button"
                className={`tasks-sidebar-item ${preferences.view === 'list' ? 'active' : ''}`}
                onClick={() => patchPreferences({ view: 'list' })}
              >
                <Icon name="panel-files" size={16} />
                <span className="truncate">列表</span>
                <span className="tasks-sidebar-count">{cards.length}</span>
              </button>
              <button
                type="button"
                className={`tasks-sidebar-item ${preferences.view === 'scheduled' ? 'active' : ''}`}
                onClick={() => patchPreferences({ view: 'scheduled' })}
              >
                <Icon name="goal-summary" size={16} />
                <span className="truncate">定时任务</span>
                <span className="tasks-sidebar-count">
                  {activeScheduleCount}
                  {unreadScheduleNotifications > 0 ? ` · ${unreadScheduleNotifications}` : ''}
                </span>
              </button>
              <button
                type="button"
                className={`tasks-sidebar-item ${preferences.needsReview ? 'active' : ''}`}
                aria-pressed={preferences.needsReview}
                onClick={() => patchPreferences({ needsReview: !preferences.needsReview, revealReviewFold: false })}
              >
                <Icon name="activity" size={16} />
                <span className="truncate">待审阅</span>
                <span className="tasks-sidebar-count">{reviewCount}</span>
              </button>
            </div>
          </section>
          <section className="tasks-sidebar-section" aria-label="任务项目">
            <div className="tasks-sidebar-heading">
              <span>项目</span>
            </div>
            <div className="tasks-sidebar-list">
              {projects.length === 0 ? (
                <div className="sidebar-placeholder">暂无项目</div>
              ) : (
                projects.map(project => {
                  const projectCardCount = boardCards.filter(card => card.projectId === project.id).length;
                  const selected = preferences.view === 'kanban' && activeProject?.id === project.id;
                  return (
                    <button
                      key={project.id}
                      type="button"
                      className={`tasks-sidebar-item ${selected ? 'active' : ''}`}
                      onClick={() => patchPreferences({ view: 'kanban', activeProjectId: project.id, revealReviewFold: false })}
                    >
                      <Icon name="folder" size={16} />
                      <span className="truncate">{project.name}</span>
                      <span className="tasks-sidebar-count">{projectCardCount}</span>
                    </button>
                  );
                })
              )}
            </div>
          </section>
        </div>
      </aside>
      <div
        className="resize-handle tasks-page-resize-handle"
        onPointerDown={onResizeSidebar}
      />
      <section className="tasks-page-main" aria-label="任务内容">
      <header className={`tasks-toolbar ${preferences.view === 'list' ? 'is-list' : ''}`}>
        {preferences.view === 'list' ? (
          <>
            <span className="tasks-toolbar-leading" />
            {viewControl}
          </>
        ) : preferences.view === 'scheduled' ? (
          <>
            <div className="tasks-toolbar-leading">
              <h1>定时任务</h1>
              <span className="tasks-count">
                {activeScheduleCount} 运行中 / {schedules.length} 项
              </span>
              {viewControl}
            </div>
            <button
              type="button"
              className="tasks-new-button"
              onClick={() => setScheduleEditorRequest(n => n + 1)}
            >
              <Icon name="pr-plus" size={14} />
              <span>新建定时任务</span>
            </button>
          </>
        ) : (
          <>
            <div className="tasks-toolbar-leading">
              {activeProject ? (
                <button
                  type="button"
                  className="tasks-icon-button tasks-back-button"
                  aria-label="Back to all projects"
                  onClick={() => patchPreferences({ activeProjectId: null })}
                >
                  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                    <path d="M8.8 2.5 4.3 7l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              ) : null}
              <h1>{activeProject?.name ?? 'Kanban'}</h1>
              <span className="tasks-count">
                {activeProject
                  ? activeCards.length
                  : visibleKanbanCount} tasks
              </span>
              {!activeProject ? viewControl : null}
              <SegmentedControl<TasksBoardMode>
                label="Board view"
                value={preferences.boardMode}
                options={[{ value: 'attention', label: 'Attention' }, { value: 'classic', label: 'Classic' }]}
                onChange={boardMode => patchPreferences({ boardMode })}
              />
            </div>
            <button
              type="button"
              className="tasks-new-button"
              disabled={!projects.length}
              onClick={() => openNewTask(activeProject?.id ?? projects[0]?.id ?? null)}
            >
              <Icon name="pr-plus" size={14} />
              <span>New task</span>
            </button>
          </>
        )}
      </header>
      {error ? (
        <div className="tasks-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => { setError(null); void onRefresh?.(); }}>Try again</button>
          <button type="button" aria-label="Dismiss error" onClick={() => setError(null)}>
            <Icon name="close-dialog" size={12} />
          </button>
        </div>
      ) : null}
      <div className="tasks-body">
        {preferences.view === 'scheduled' ? (
          <ScheduledTasksPanel
            schedules={schedules}
            notifications={scheduleNotifications}
            sessions={sessions}
            projects={projects}
            clientId={clientId}
            device={device}
            initialProjectId={activeProject?.id ?? initialProjectId}
            selectedScheduleId={selectedScheduleId}
            onSelectScheduleId={setSelectedScheduleId}
            onOpenSession={onOpen}
            onRefresh={async () => {
              await Promise.all([onRefresh?.(), onRefreshSchedules?.()]);
            }}
            onMarkNotificationRead={async id => {
              await onMarkScheduleNotificationRead?.(id);
            }}
            onMarkAllNotificationsRead={async () => {
              await onMarkAllScheduleNotificationsRead?.();
            }}
            onNotify={(title, tone, description) => pushToast(title, tone, description)}
            editorOpenRequest={scheduleEditorRequest}
          />
        ) : preferences.view === 'kanban' ? (
          activeProject ? (
            <ProjectBoard
              project={activeProject}
              cards={activeCards}
              mode={preferences.boardMode}
              preferences={preferences}
              draggingId={draggingId}
              dropColumn={dropColumn}
              onOpen={id => {
                if (suppressClick.current) return;
                openBoardCard(id);
              }}
              onContextMenu={(card, event) => showContextMenu(card, event, 'board')}
              onCardKeyDown={moveDraftWithKeyboard}
              onDragStart={id => { suppressClick.current = true; setDraggingId(id); }}
              onDragEnd={() => {
                setDraggingId(null);
                setDropColumn(null);
                window.setTimeout(() => { suppressClick.current = false; }, 0);
              }}
              onDropColumn={onDropCard}
              onDragOverColumn={setDropColumn}
              onNewTask={() => openNewTask(activeProject.id, true)}
              onToggleNeedsReview={() => patchPreferences({ needsReview: !preferences.needsReview, revealReviewFold: false })}
              onToggleReviewFold={() => patchPreferences({ revealReviewFold: !preferences.revealReviewFold })}
              onToggleDoneExpanded={() => patchPreferences({ doneExpanded: !preferences.doneExpanded })}
            />
          ) : (
            <KanbanOverview
              projects={projects}
              allCards={boardCards}
              mode={preferences.boardMode}
              needsReview={preferences.needsReview}
              onOpenProject={projectId => patchPreferences({ activeProjectId: projectId, revealReviewFold: false })}
              onOpenCard={openBoardCard}
              onContextMenu={(card, event) => showContextMenu(card, event, 'board')}
              onNewTask={projectId => openNewTask(projectId)}
              onToggleNeedsReview={() => patchPreferences({ needsReview: !preferences.needsReview })}
            />
          )
        ) : (
          <TaskList
            cards={cards}
            doneExpanded={preferences.doneExpanded}
            editingId={listEditingId}
            onOpen={id => {
              setDetailFocus(null);
              setDetailId(id);
            }}
            onContextMenu={(card, event) => showContextMenu(card, event, 'list')}
            onToggleDone={toggleDone}
            onBeginRename={id => setListEditingId(id)}
            onFinishRename={(id, title) => {
              updateCard(id, { title });
              setListEditingId(null);
            }}
            onCancelRename={() => setListEditingId(null)}
            onToggleDoneExpanded={() => patchPreferences({ doneExpanded: !preferences.doneExpanded })}
            onQuickAdd={async (title, openDetail) => {
              const id = taskId();
              const createdAt = nowIso();
              patchPreferences(current => ({
                ...current,
                localTasks: [...current.localTasks, baseLocalTask({
                  id,
                  title,
                  projectId: current.activeProjectId ?? initialProjectId,
                  status: 'draft',
                  draftPrompt: title,
                  createdAt,
                })],
              }));
              if (openDetail) {
                setDetailFocus('notes');
                setDetailId(id);
              }
            }}
          />
        )}
      </div>
      </section>
      {detail}
      {newTaskDialog}
      {context}
      {toast ? (
        <div className={`tasks-toast ${toast.tone}`} role="status">
          <div>
            <strong>{toast.title}</strong>
            {toast.description ? <p>{toast.description}</p> : null}
          </div>
          <button type="button" aria-label="Dismiss notification" onClick={() => setToast(null)}>
            <Icon name="close-dialog" size={12} />
          </button>
        </div>
      ) : null}
    </main>
  );
}

function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange(value: T): void;
}) {
  return (
    <div className="tasks-segmented" role="radiogroup" aria-label={label}>
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          className={value === option.value ? 'selected' : ''}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function KanbanOverview({
  projects,
  allCards,
  mode,
  needsReview,
  onOpenProject,
  onOpenCard,
  onContextMenu,
  onNewTask,
  onToggleNeedsReview,
}: {
  projects: readonly SidebarProject[];
  allCards: readonly BoardCard[];
  mode: TasksBoardMode;
  needsReview: boolean;
  onOpenProject(projectId: string): void;
  onOpenCard(id: string): void;
  onContextMenu(card: BoardCard, event: MouseEvent): void;
  onNewTask(projectId: string): void;
  onToggleNeedsReview(): void;
}) {
  const projectBoards = projects
    .map(project => ({
      project,
      cards: allCards.filter(card => card.projectId === project.id),
    }))
    .filter(entry => entry.cards.length > 0);
  if (!allCards.length) {
    return (
      <div className="tasks-empty-board">
        <Icon name="navigation-scheduled" size={24} />
        <div>Nothing on the board yet</div>
        <p>Drafted prompts, running turns, and completed chats will show up here automatically.</p>
      </div>
    );
  }
  return (
    <div className="tasks-kanban-shell">
      {mode === 'attention' ? (
        <NeedsReviewFilter checked={needsReview} onChange={onToggleNeedsReview} />
      ) : null}
      <div className="tasks-overview">
        {projectBoards.map(({ project, cards }) => {
          const visible = overviewCards(cards, mode);
          const hiddenCount = cards.length - visible.length;
          return (
            <section className="tasks-project-column" key={project.id}>
              <header className="tasks-project-heading">
                <button type="button" onClick={() => onOpenProject(project.id)}>
                  <h2>{project.name}</h2>
                  <span>{cards.length}</span>
                  <Icon name="review-chevron-right" size={14} className="tasks-project-chevron" />
                </button>
                <button
                  type="button"
                  className="tasks-icon-button"
                  aria-label={`New task in ${project.name}`}
                  title={`New task in ${project.name}`}
                  onClick={() => onNewTask(project.id)}
                >
                  <Icon name="pr-plus" size={14} />
                </button>
              </header>
              <div className="tasks-project-cards">
                {visible.map(card => (
                  <TaskCard
                    key={card.id}
                    card={card}
                    onClick={() => onOpenCard(card.id)}
                    onContextMenu={event => onContextMenu(card, event)}
                  />
                ))}
                {hiddenCount > 0 ? (
                  <button type="button" className="tasks-show-more" onClick={() => onOpenProject(project.id)}>
                    Show {hiddenCount} more
                  </button>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function ProjectBoard({
  project,
  cards,
  mode,
  preferences,
  draggingId,
  dropColumn,
  onOpen,
  onContextMenu,
  onCardKeyDown,
  onDragStart,
  onDragEnd,
  onDropColumn,
  onDragOverColumn,
  onNewTask,
  onToggleNeedsReview,
  onToggleReviewFold,
  onToggleDoneExpanded,
}: {
  project: SidebarProject;
  cards: readonly BoardCard[];
  mode: TasksBoardMode;
  preferences: TasksPagePreferences;
  draggingId: string | null;
  dropColumn: TaskColumn | null;
  onOpen(id: string): void;
  onContextMenu(card: BoardCard, event: MouseEvent): void;
  onCardKeyDown(card: BoardCard, event: KeyboardEvent<HTMLButtonElement>): void;
  onDragStart(id: string): void;
  onDragEnd(): void;
  onDropColumn(event: DragEvent, column: TaskColumn, projectId: string | null): void;
  onDragOverColumn(column: TaskColumn | null): void;
  onNewTask(): void;
  onToggleNeedsReview(): void;
  onToggleReviewFold(): void;
  onToggleDoneExpanded(): void;
}) {
  const columns = columnOrder.filter(column => mode === 'attention' || column !== 'awaitingYou');
  return (
    <div className="tasks-project-board-shell">
      {mode === 'attention' ? (
        <NeedsReviewFilter checked={preferences.needsReview} onChange={onToggleNeedsReview} />
      ) : null}
      <div className="tasks-project-board">
        {columns.map(column => {
          const columnCards = sortCardsForColumn(cards, column, preferences, project.id);
          const expanded = column === 'done' ? preferences.doneExpanded : preferences.revealReviewFold;
          const showAll = expanded || columnCards.length <= 30;
          const visibleCards = showAll ? columnCards : columnCards.slice(0, 30);
          const hiddenCount = columnCards.length - visibleCards.length;
          return (
            <section
              className={`tasks-board-column ${dropColumn === column ? 'is-drop-target' : ''} ${column === 'inProgress' && draggingId ? 'can-drop' : ''}`}
              key={column}
              onDragOver={event => {
                if (column === 'draft' || column === 'inProgress') {
                  event.preventDefault();
                  onDragOverColumn(column);
                }
              }}
              onDragLeave={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onDragOverColumn(null);
              }}
              onDrop={event => void onDropColumn(event, column, project.id)}
            >
              <header>
                <h3>{taskColumnLabels[column]}</h3>
                <span>{columnCards.length}</span>
                <span className="tasks-column-actions">
                  {column === 'inProgress' && draggingId ? <small>Drop to send</small> : null}
                  {column === 'draft' ? (
                    <button type="button" className="tasks-icon-button" aria-label="New task" title="New task" onClick={onNewTask}>
                      <Icon name="pr-plus" size={14} />
                    </button>
                  ) : null}
                  <TaskGlyph column={column} size={14} />
                </span>
              </header>
              <div className="tasks-column-list">
                {visibleCards.map(card => (
                  <TaskCard
                    key={card.id}
                    card={card}
                    column={column}
                    draggable={column === 'draft'}
                    dragging={draggingId === card.id}
                    onClick={() => onOpen(card.id)}
                    onContextMenu={event => onContextMenu(card, event)}
                    onKeyDown={event => onCardKeyDown(card, event)}
                    onDragStart={event => {
                      event.dataTransfer.setData('text/echora-task', card.id);
                      event.dataTransfer.effectAllowed = 'move';
                      onDragStart(card.id);
                    }}
                    onDragEnd={onDragEnd}
                  />
                ))}
                {!columnCards.length ? <div className="tasks-empty-column">No cards</div> : null}
                {hiddenCount > 0 ? (
                  <button
                    type="button"
                    className="tasks-show-more"
                    onClick={column === 'done' ? onToggleDoneExpanded : onToggleReviewFold}
                  >
                    Show {hiddenCount} more
                  </button>
                ) : expanded && columnCards.length > 30 ? (
                  <button
                    type="button"
                    className="tasks-show-more"
                    onClick={column === 'done' ? onToggleDoneExpanded : onToggleReviewFold}
                  >
                    Show fewer
                  </button>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function NeedsReviewFilter({ checked, onChange }: { checked: boolean; onChange(): void }) {
  return (
    <div className="tasks-review-filter">
      <label>
        <input type="checkbox" checked={checked} onChange={onChange} />
        <span className="tasks-checkbox" aria-hidden="true">{checked ? <Icon name="check" size={11} /> : null}</span>
        <span>Needs review</span>
      </label>
    </div>
  );
}

function TaskCard({
  card,
  column,
  draggable = false,
  dragging = false,
  onClick,
  onContextMenu,
  onKeyDown,
  onDragStart,
  onDragEnd,
}: {
  card: BoardCard;
  column?: TaskColumn;
  draggable?: boolean;
  dragging?: boolean;
  onClick(): void;
  onContextMenu(event: MouseEvent): void;
  onKeyDown?(event: KeyboardEvent<HTMLButtonElement>): void;
  onDragStart?(event: DragEvent<HTMLButtonElement>): void;
  onDragEnd?(): void;
}) {
  const activeColumn = column ?? card.status;
  return (
    <button
      type="button"
      className={`tasks-card ${dragging ? 'is-dragging' : ''} ${card.status === 'draft' ? 'is-draft' : ''}`}
      data-task-card-id={card.id}
      draggable={draggable}
      aria-label={`${card.title}, ${taskColumnLabels[activeColumn]}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
    >
      <span className="tasks-card-title-row">
        <span className="tasks-card-title">{card.title}</span>
        {card.goal ? (
          <span className="tasks-goal-mark" title={card.goal}>
            <Icon name="goal-chip" size={12} />
          </span>
        ) : null}
        {card.pinned ? <Icon name="review-pin-filled" size={12} className="tasks-card-pin" /> : null}
      </span>
      {card.status === 'draft' && card.draftPrompt && card.draftPrompt !== card.title ? (
        <span className="tasks-card-preview">{card.draftPrompt}</span>
      ) : null}
      <span className="tasks-card-meta">
        <ProviderGlyph provider={card.modelProvider} />
        {card.kind === 'session' && card.branch ? (
          <span className="tasks-card-branch">
            <Icon name="message-branch" size={12} />
            <span>{card.branch}</span>
          </span>
        ) : null}
        {card.draftImages?.length ? (
          <span className="tasks-card-attachment" title={`${card.draftImages.length} image${card.draftImages.length === 1 ? '' : 's'}`}>
            <Icon name="paperclip" size={12} />
          </span>
        ) : null}
        {card.dueDate ? <span className="tasks-card-due">{formatDueDate(card.dueDate)}</span> : null}
        {card.attention.slice(0, 2).map(flag => (
          <span className={`tasks-attention-pill ${flag}`} key={flag}>
            {taskAttentionLabels[flag]}
          </span>
        ))}
        <span className="tasks-card-right">
          {card.taskStatus === 'queued' ? (
            <span className="tasks-starting">
              <Icon name="pr-spinner" size={12} className="spin" />
              Starting…
            </span>
          ) : (
            <span className="tasks-card-time">{formatTaskRelativeTime(card.updatedAt || card.createdAt)}</span>
          )}
          <span className="tasks-card-column">
            <TaskGlyph column={activeColumn} size={12} />
            {taskColumnLabels[activeColumn]}
          </span>
        </span>
      </span>
    </button>
  );
}

function TaskList({
  cards,
  doneExpanded,
  editingId,
  onOpen,
  onContextMenu,
  onToggleDone,
  onBeginRename,
  onFinishRename,
  onCancelRename,
  onToggleDoneExpanded,
  onQuickAdd,
}: {
  cards: readonly BoardCard[];
  doneExpanded: boolean;
  editingId: string | null;
  onOpen(id: string): void;
  onContextMenu(card: BoardCard, event: MouseEvent): void;
  onToggleDone(card: BoardCard): void;
  onBeginRename(id: string): void;
  onFinishRename(id: string, title: string): void;
  onCancelRename(): void;
  onToggleDoneExpanded(): void;
  onQuickAdd(title: string, openDetail: boolean): Promise<void>;
}) {
  const [quickTitle, setQuickTitle] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const quickRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLInputElement>(null);
  const initializedRename = useRef<string | null>(null);
  const readySession = (card: BoardCard) =>
    card.kind === 'session' && card.status === 'done' && card.taskStatus === 'completed';
  const sortOpen = (left: BoardCard, right: BoardCard) => (
      priorityRank(right.priority) - priorityRank(left.priority)
      || (left.dueDate ?? '9999').localeCompare(right.dueDate ?? '9999')
      || left.createdAt.localeCompare(right.createdAt)
  );
  const openCards = cards.filter(card => card.status !== 'done' || readySession(card));
  const needsYouCards = openCards
    .filter(card => card.status === 'awaitingYou' || readySession(card))
    .sort(sortOpen);
  const workingCards = openCards
    .filter(card => card.status === 'inProgress' && !readySession(card))
    .sort(sortOpen);
  const todoCards = openCards
    .filter(card => card.status === 'draft')
    .sort(sortOpen);
  const orderedOpenCards = [...needsYouCards, ...workingCards, ...todoCards];
  const doneCards = cards.filter(card => card.status === 'done' && !readySession(card))
    .sort((left, right) => (right.completedAt ?? right.updatedAt).localeCompare(left.completedAt ?? left.updatedAt));
  const visibleDone = doneExpanded ? doneCards : doneCards.slice(0, 2);
  const needsYouCount = needsYouCards.length;
  const summaryText = [
    needsYouCount ? `${needsYouCount} thing${needsYouCount === 1 ? '' : 's'} need${needsYouCount === 1 ? 's' : ''} you` : '',
    workingCards.length ? `${workingCards.length} working` : '',
    todoCards.length ? `${todoCards.length} to do` : '',
  ].filter(Boolean).join(' · ') || (cards.length ? 'All done' : 'Add anything you need to do');

  useEffect(() => {
    const focusQuickAdd = (event: globalThis.KeyboardEvent) => {
      if (event.altKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 't') {
        event.preventDefault();
        quickRef.current?.focus();
      }
    };
    window.addEventListener('keydown', focusQuickAdd);
    return () => window.removeEventListener('keydown', focusQuickAdd);
  }, []);

  useEffect(() => {
    if (!editingId) {
      initializedRename.current = null;
      return;
    }
    if (initializedRename.current === editingId) return;
    const card = cards.find(candidate => candidate.id === editingId);
    if (!card) return;
    initializedRename.current = editingId;
    setEditTitle(card.title);
    window.requestAnimationFrame(() => {
      editRef.current?.focus();
      editRef.current?.select();
    });
  }, [cards, editingId]);

  function finishRename(card: BoardCard, commit: boolean): void {
    const title = editTitle.trim();
    if (editingId !== card.id) return;
    if (commit && title && title !== card.title) onFinishRename(card.id, title);
    else onCancelRename();
  }

  function statusText(card: BoardCard, ready: boolean, done: boolean): string {
    if (ready) return 'Ready for you';
    if (card.attention.includes('failed')) return 'Failed';
    if (card.attention.includes('awaiting_approval')) return 'Needs you';
    if (card.attention.includes('awaiting_input')) return 'Needs you';
    if (card.status === 'awaitingYou') return 'Needs you';
    if (card.status === 'inProgress') return 'Working';
    return done ? 'Done' : 'To do';
  }

  function renderRow(card: BoardCard, done: boolean) {
    const ready = readySession(card);
    return (
      <div
        className={`tasks-list-row ${done ? 'is-done' : ''}`}
        key={card.id}
        role="listitem"
        aria-label={card.title}
        onContextMenu={event => onContextMenu(card, event)}
        onClick={() => onOpen(card.id)}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return;
          if (event.key === 'F2') {
            event.preventDefault();
            onBeginRename(card.id);
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onOpen(card.id);
          }
        }}
        tabIndex={0}
      >
        <button
          type="button"
          className="tasks-list-status"
          aria-label={done ? `Mark ${card.title} as not done` : `Mark ${card.title} as done`}
          onClick={event => {
            event.stopPropagation();
            onToggleDone(card);
          }}
        >
          {ready ? <ReadyGlyph /> : <TaskGlyph column={done ? 'done' : card.status} size={18} />}
        </button>
        <div className="tasks-list-main">
          {editingId === card.id ? (
            <input
              ref={editRef}
              className="tasks-list-title-input"
              aria-label="Task title"
              value={editTitle}
              onClick={event => event.stopPropagation()}
              onDoubleClick={event => event.stopPropagation()}
              onChange={event => setEditTitle(event.target.value)}
              onBlur={() => finishRename(card, true)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  finishRename(card, true);
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  finishRename(card, false);
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="tasks-list-title"
              title="Double-click or press F2 to rename"
              onDoubleClick={event => {
                event.preventDefault();
                event.stopPropagation();
                onBeginRename(card.id);
              }}
            >
              {card.title}
            </button>
          )}
          <span className="tasks-list-state">
            {statusText(card, ready, done)}
          </span>
        </div>
        {card.priority === 'high' || card.priority === 'urgent' ? (
          <span className={`tasks-priority-mark ${priorityColors[card.priority]}`} title={`${priorityLabels[card.priority]} priority`}>
            <Icon name="goal-chip" size={12} />
          </span>
        ) : null}
        <ProviderGlyph provider={card.modelProvider} />
      </div>
    );
  }

  return (
    <div className="tasks-list-scroll">
      <div className="tasks-list-content">
        <header className="tasks-list-heading">
          <h1>Tasks</h1>
          <p>{summaryText}</p>
        </header>
        <div className="tasks-list-rows" role="list" aria-label="To do">
          {orderedOpenCards.map(card => renderRow(card, false))}
          <form
            className="tasks-quick-add"
            onSubmit={async event => {
              event.preventDefault();
              const title = quickTitle.trim();
              if (!title) return;
              setQuickTitle('');
              await onQuickAdd(title, false);
            }}
          >
            <span className="tasks-quick-circle" aria-hidden="true" />
            <input
              ref={quickRef}
              aria-label="Add a task"
              placeholder="Add a task, or press Tab to hand it to an agent"
              value={quickTitle}
              onChange={event => setQuickTitle(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Tab' && quickTitle.trim()) {
                  event.preventDefault();
                  const title = quickTitle.trim();
                  setQuickTitle('');
                  void onQuickAdd(title, true);
                }
                if (event.key === 'Escape') {
                  setQuickTitle('');
                  event.currentTarget.blur();
                }
              }}
            />
          </form>
        </div>
        {doneCards.length ? (
          <section className="tasks-list-done" role="list" aria-label="Done">
            {visibleDone.map(card => renderRow(card, true))}
            {doneCards.length > 2 ? (
              <button type="button" className="tasks-list-done-toggle" onClick={onToggleDoneExpanded}>
                {doneExpanded ? 'Show less' : `Show all ${doneCards.length} done`}
              </button>
            ) : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}

const priorityRanks: Record<TaskPriority, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 };
function priorityRank(priority: TaskPriority): number {
  return priorityRanks[priority];
}

function TaskDetails({
  card,
  projects,
  menu,
  focus,
  onMenuChange,
  onClose,
  onOpen,
  onUpdate,
  onToggleDone,
  onStart,
  onStop,
  onUnlink,
}: {
  card: BoardCard;
  projects: readonly SidebarProject[];
  menu: DetailMenu | null;
  focus: 'notes' | null;
  onMenuChange(menu: DetailMenu | null): void;
  onClose(): void;
  onOpen(): void;
  onUpdate(patch: TaskMetadataOverride): void;
  onToggleDone(): void;
  onStart(): void;
  onStop(): void;
  onUnlink(): void;
}) {
  const [title, setTitle] = useState(card.title);
  const [notes, setNotes] = useState(card.notes);
  const [moreOptions, setMoreOptions] = useState(false);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const skipTitleBlurRef = useRef(false);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  useAutosizeText(titleRef, title, 54);
  useAutosizeText(notesRef, notes, 72);

  useEffect(() => {
    setTitle(card.title);
    setNotes(card.notes);
  }, [card.id, card.notes, card.title]);

  useEffect(() => {
    if (focus === 'notes') {
      notesRef.current?.focus();
      notesRef.current?.select();
    }
  }, [card.id, focus]);

  function saveTitle(): void {
    if (skipTitleBlurRef.current) {
      skipTitleBlurRef.current = false;
      return;
    }
    const value = title.trim();
    if (!value) {
      setTitle(card.title);
      return;
    }
    if (value !== card.title) onUpdate({ title: value });
  }

  function saveNotes(): void {
    if (notes !== card.notes) onUpdate({ notes });
  }

  function openMenu(kind: DetailMenu['kind'], event: MouseEvent<HTMLButtonElement>): void {
    const bounds = event.currentTarget.getBoundingClientRect();
    onMenuChange(menu?.kind === kind ? null : {
      kind,
      x: Math.min(bounds.left, window.innerWidth - 220),
      y: bounds.bottom + 6,
    });
  }

  const dueText = formatDueDate(card.dueDate);
  const currentProject = projectName(projects, card.projectId);
  return (
    <aside className="tasks-detail-sheet" aria-label={`Task details: ${card.title}`}>
      <div className="tasks-detail-heading">
        <textarea
          ref={titleRef}
          rows={1}
          aria-label="Task title"
          value={title}
          onChange={event => setTitle(event.target.value)}
          onBlur={saveTitle}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              saveTitle();
              skipTitleBlurRef.current = true;
              event.currentTarget.blur();
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              setTitle(card.title);
              skipTitleBlurRef.current = true;
              event.currentTarget.blur();
            }
          }}
        />
        <button type="button" className="tasks-icon-button" aria-label="Close task details" onClick={onClose}>
          <Icon name="close-dialog" size={14} />
        </button>
      </div>
      <textarea
        ref={notesRef}
        className="tasks-detail-notes"
        rows={1}
        aria-label="Task notes"
        placeholder="Add a note"
        value={notes}
        onChange={event => setNotes(event.target.value)}
        onBlur={saveNotes}
      />
      <div className="tasks-detail-properties">
        <button type="button" className={`tasks-property-pill ${dueText ? 'has-value' : ''}`} onClick={event => openMenu('due', event)}>
          <Icon name="goal-summary" size={14} />
          {dueText ? <span>{dueText}</span> : null}
        </button>
        <button type="button" className={`tasks-property-pill ${currentProject ? 'has-value' : ''}`} onClick={event => openMenu('project', event)}>
          <Icon name="folder" size={14} />
          {currentProject ? <span>{currentProject}</span> : null}
        </button>
        <button
          type="button"
          className={`tasks-property-pill priority-${priorityColors[card.priority]} ${card.priority !== 'none' ? 'has-value' : ''}`}
          onClick={event => openMenu('priority', event)}
        >
          <Icon name="goal-chip" size={14} />
          {card.priority !== 'none' ? <span>{priorityLabels[card.priority]}</span> : null}
        </button>
      </div>
      {card.status === 'inProgress' ? (
        <div className="tasks-agent-well">
          <div className="tasks-agent-status">
            <ProviderGlyph provider={card.modelProvider} size={16} />
            <strong>{providerName(card.modelProvider)} is working on it</strong>
            <span className="tasks-agent-pulse" />
          </div>
          <p>{card.error ?? 'The task is running. You can close this panel while it continues.'}</p>
          <div className="tasks-well-actions">
            {card.taskId ? <button type="button" onClick={onStop}>Stop</button> : null}
            {card.sessionId ? <button type="button" onClick={onOpen}>Open chat</button> : null}
          </div>
        </div>
      ) : null}
      {card.status === 'awaitingYou' ? (
        <div className="tasks-agent-well warning">
          <div className="tasks-agent-status">
            <Icon name="permission-warning" size={16} />
            <strong>{card.taskStatus === 'failed' ? 'The task stopped' : 'This task needs your input'}</strong>
          </div>
          <p>{card.error ?? 'Open the conversation to answer the agent or retry the run.'}</p>
          <div className="tasks-well-actions">
            {card.sessionId ? <button type="button" onClick={onOpen}>Open chat</button> : null}
            <button type="button" onClick={onToggleDone}>Mark as done</button>
          </div>
        </div>
      ) : null}
      {card.status === 'done' ? (
        <div className="tasks-done-well">
          <TaskGlyph column="done" size={18} />
          <span>Completed {card.completedAt ? formatTaskRelativeTime(card.completedAt) : ''}</span>
        </div>
      ) : null}
      {card.status === 'draft' ? (
        <div className="tasks-delegate">
          <div className="tasks-delegate-heading">
            <ProviderGlyph provider={card.modelProvider} size={16} />
            <strong>Hand it to an agent</strong>
            <button type="button" onClick={() => setMoreOptions(value => !value)}>
              {moreOptions ? 'Fewer options' : 'More options'}
            </button>
          </div>
          <div className="tasks-delegate-runtime">
            <span>{providerName(card.modelProvider)}</span>
            <span>{card.modelLabel || 'Default model'}</span>
            <span>{card.thinkingLevel || 'Low'}</span>
          </div>
          {moreOptions ? (
            <label className="tasks-delegate-run-in">
              <span>Run in</span>
              <select
                aria-label="Run task in"
                value={card.projectId ?? ''}
                onChange={event => onUpdate({ projectId: event.target.value || null })}
              >
                {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </label>
          ) : null}
          <div className="tasks-delegate-chat">
            <span>Chat</span>
            <button
              type="button"
              onClick={() => {
                if (card.sessionId) onOpen();
                else onStart();
              }}
            >
              {card.sessionId ? 'Current task' : 'New chat'}
            </button>
          </div>
          <button type="button" className="tasks-start-button" onClick={onStart}>Start</button>
        </div>
      ) : null}
      <div className="tasks-detail-footer">
        {card.sessionId ? <button type="button" onClick={onOpen}>Open chat</button> : null}
        {card.kind === 'local' && card.sessionId ? <button type="button" onClick={onUnlink}>Unlink chat</button> : null}
        <button type="button" onClick={onToggleDone}>{card.status === 'done' ? 'Mark as not done' : 'Mark as done'}</button>
      </div>
      {menu ? (
        <PropertyMenu
          menu={menu}
          card={card}
          projects={projects}
          onSelect={patch => {
            onUpdate(patch);
            onMenuChange(null);
          }}
          onClose={() => onMenuChange(null)}
        />
      ) : null}
    </aside>
  );
}

function PropertyMenu({
  menu,
  card,
  projects,
  onSelect,
  onClose,
}: {
  menu: DetailMenu;
  card: BoardCard;
  projects: readonly SidebarProject[];
  onSelect(patch: TaskMetadataOverride): void;
  onClose(): void;
}) {
  return (
    <div
      className="tasks-popup tasks-property-menu"
      style={{ left: menu.x, top: menu.y }}
      role="menu"
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => handlePopupKeyDown(event, onClose)}
    >
      {menu.kind === 'due' ? (
        <>
          <button type="button" role="menuitem" onClick={() => onSelect({ dueDate: localDate() })}>
            <Icon name="goal-summary" size={14} /><span>Today</span>
          </button>
          <button type="button" role="menuitem" onClick={() => onSelect({ dueDate: localDate(1) })}>
            <Icon name="goal-summary" size={14} /><span>Tomorrow</span>
          </button>
          <button type="button" role="menuitem" onClick={() => onSelect({ dueDate: localDate(7) })}>
            <Icon name="goal-summary" size={14} /><span>Next week</span>
          </button>
          <button type="button" role="menuitem" onClick={() => onSelect({ dueDate: null })}>
            <Icon name="close-dialog" size={14} /><span>No due date</span>
          </button>
        </>
      ) : menu.kind === 'project' ? (
        <>
          {projects.map(project => (
            <button type="button" role="menuitemradio" aria-checked={card.projectId === project.id} key={project.id}
              onClick={() => onSelect({ projectId: project.id })}>
              <Icon name="folder" size={14} /><span>{project.name}</span>
              {card.projectId === project.id ? <Icon name="check" size={14} /> : null}
            </button>
          ))}
          <button type="button" role="menuitemradio" aria-checked={card.projectId === null}
            onClick={() => onSelect({ projectId: null })}>
            <Icon name="close-dialog" size={14} /><span>No project</span>
            {card.projectId === null ? <Icon name="check" size={14} /> : null}
          </button>
        </>
      ) : (
        (['urgent', 'high', 'medium', 'low', 'none'] as const).map(priority => (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={card.priority === priority}
            key={priority}
            onClick={() => onSelect({ priority })}
          >
            <span className={`tasks-priority-dot ${priorityColors[priority]}`} />
            <span>{priorityLabels[priority]}</span>
            {card.priority === priority ? <Icon name="check" size={14} /> : null}
          </button>
        ))
      )}
      <button type="button" className="sr-only" onClick={onClose}>Close menu</button>
    </div>
  );
}

function TaskContextMenu({
  card,
  surface,
  x,
  y,
  onClose,
  onOpen,
  onRename,
  onToggleDone,
  onTogglePin,
  onArchive,
  onSetGoal,
  onCopyPath,
  onCopyId,
  onMove,
  onDelete,
  onUnlink,
}: {
  card: BoardCard;
  surface: ContextMenuState['surface'];
  x: number;
  y: number;
  onClose(): void;
  onOpen(): void;
  onRename(): void;
  onToggleDone(): void;
  onTogglePin(): void;
  onArchive(): void;
  onSetGoal(): void;
  onCopyPath(): void;
  onCopyId(): void;
  onMove(): void;
  onDelete(): void;
  onUnlink(): void;
}) {
  return (
    <div
      className="tasks-popup tasks-context-menu"
      style={{ left: x, top: y }}
      role="menu"
      aria-label="Task actions"
      onKeyDown={event => handlePopupKeyDown(event, onClose)}
    >
      {surface === 'list' ? (
        <>
          <button type="button" role="menuitem" onClick={onRename}>
            <Icon name="pr-menu-edit" size={14} /><span>Rename</span>
          </button>
          {card.sessionId ? (
            <button type="button" role="menuitem" onClick={onOpen}>
              <Icon name="goal-summary" size={14} /><span>Open chat</span>
            </button>
          ) : card.status !== 'done' ? (
            <button type="button" role="menuitem" onClick={onMove}>
              <Icon name="review-send" size={14} /><span>Delegate</span>
            </button>
          ) : null}
          {card.sessionId ? (
            <button type="button" role="menuitem" onClick={onUnlink}>
              <Icon name="close-dialog" size={14} /><span>Unlink chat</span>
            </button>
          ) : null}
          <button type="button" role="menuitem" onClick={onToggleDone}>
            <TaskGlyph column={card.status === 'done' ? 'draft' : 'done'} size={14} />
            <span>{card.status === 'done' ? 'Mark as not done' : 'Mark as done'}</span>
          </button>
          <div className="tasks-menu-separator" />
          <button type="button" role="menuitem" className="danger" onClick={onDelete}>
            <Icon name="pr-menu-delete" size={14} /><span>Delete</span>
          </button>
          <button type="button" className="sr-only" onClick={onClose}>Close menu</button>
        </>
      ) : card.status === 'draft' && !card.sessionId ? (
        <>
          <button type="button" role="menuitem" onClick={onCopyPath}>
            <Icon name="pr-copy-path" size={14} /><span>Copy Path</span>
          </button>
          <button type="button" role="menuitem" onClick={onSetGoal}>
            <span className="tasks-context-no-icon" /><span>Send as goal</span>
          </button>
          <div className="tasks-menu-separator" />
          <button type="button" role="menuitem" className="danger" onClick={onDelete}>
            <Icon name="pr-menu-delete" size={14} /><span>Delete draft</span>
          </button>
          <button type="button" className="sr-only" onClick={onClose}>Close menu</button>
        </>
      ) : (
        <>
      <button type="button" role="menuitem" onClick={onRename}>
        <Icon name="pr-menu-edit" size={14} /><span>Rename</span>
      </button>
      {card.sessionId ? (
        <button type="button" role="menuitem" onClick={onOpen}>
          <Icon name="goal-summary" size={14} /><span>Open chat</span>
        </button>
      ) : null}
      <button type="button" role="menuitem" onClick={onTogglePin}>
        <Icon name={card.pinned ? 'review-pin-filled' : 'review-pin'} size={14} />
        <span>{card.pinned ? 'Unpin' : 'Pin'}</span>
      </button>
      <button type="button" role="menuitem" onClick={onToggleDone}>
        <TaskGlyph column={card.status === 'done' ? 'draft' : 'done'} size={14} />
        <span>{card.status === 'done' ? 'Mark as not done' : 'Mark as done'}</span>
      </button>
      {card.status === 'draft' ? (
        <button type="button" role="menuitem" onClick={onMove}>
          <Icon name="review-send" size={14} /><span>Move to…</span>
          <small>In Progress</small>
        </button>
      ) : null}
      {card.sessionId ? (
        <>
          <div className="tasks-menu-separator" />
          <button type="button" role="menuitem" onClick={onCopyPath}>
            <Icon name="pr-copy-path" size={14} /><span>Copy path</span>
          </button>
          <button type="button" role="menuitem" onClick={onCopyId}>
            <Icon name="message-copy" size={14} /><span>Copy Thread ID</span>
          </button>
          <button type="button" role="menuitem" onClick={onArchive}>
            <Icon name="archive" size={14} /><span>Archive</span>
          </button>
          <button type="button" role="menuitem" onClick={onSetGoal}>
            <Icon name="goal-chip" size={14} /><span>Set as goal</span>
          </button>
        </>
      ) : null}
      {card.kind === 'local' && card.sessionId ? (
        <button type="button" role="menuitem" onClick={onUnlink}>
          <Icon name="close-dialog" size={14} /><span>Unlink chat</span>
        </button>
      ) : null}
      <div className="tasks-menu-separator" />
      <button type="button" role="menuitem" className="danger" onClick={onDelete}>
        <Icon name="pr-menu-delete" size={14} /><span>Delete</span>
      </button>
      <button type="button" className="sr-only" onClick={onClose}>Close menu</button>
        </>
      )}
    </div>
  );
}

function NewTaskDialog({
  projects,
  initialProjectId,
  initialSendAsDraft,
  onClose,
  onCreate,
}: {
  projects: readonly SidebarProject[];
  initialProjectId: string | null;
  initialSendAsDraft: boolean;
  onClose(): void;
  onCreate(input: CreateTaskInput): Promise<void>;
}) {
  const [initialDraft] = useState<NewTaskDraft>(() => {
    const restored = readNewTaskDraft(localStorage, projects, initialProjectId ?? projects[0]?.id ?? null);
    return restored.prompt || restored.images.length
      ? restored
      : { ...restored, sendAsDraft: initialSendAsDraft };
  });
  const [projectId, setProjectId] = useState<string | null>(initialDraft.projectId);
  const [prompt, setPrompt] = useState(initialDraft.prompt);
  const [images, setImages] = useState<Array<{ name: string; dataUrl: string; assetId?: string }>>(initialDraft.images);
  const [sendAsDraft, setSendAsDraft] = useState(initialDraft.sendAsDraft);
  const [sendAsGoal, setSendAsGoal] = useState(initialDraft.sendAsGoal);
  const mode: TaskMode = 'default';
  const [environment, setEnvironment] = useState<'local' | 'worktree'>(initialDraft.environment);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(initialDraft.deviceId ?? 'local');
  const [worktreeMode, setWorktreeMode] = useState<'create' | 'reuse'>(initialDraft.worktreeMode ?? 'create');
  const [worktreeBaseRef, setWorktreeBaseRef] = useState<string>(initialDraft.worktreeBaseRef ?? '');
  const [worktreeBranchName, setWorktreeBranchName] = useState<string>(initialDraft.worktreeBranchName ?? '');
  const [worktreePath, setWorktreePath] = useState<string>(initialDraft.worktreePath ?? '');
  const [worktreeReusePath, setWorktreeReusePath] = useState<string>(initialDraft.worktreeReusePath ?? '');
  const [availableDevices, setAvailableDevices] = useState<RemoteDeviceSummary[]>([]);
  const [projectWorktrees, setProjectWorktrees] = useState<WorktreeSummary[]>([]);
  const [projectGitRefs, setProjectGitRefs] = useState<WorktreeRefsSnapshot | null>(null);
  const [permission, setPermission] = useState<TaskPermission>(initialDraft.permission);
  const [modelKey, setModelKey] = useState<string | null>(initialDraft.model);
  const [effort, setEffort] = useState(initialDraft.effort);
  const [fastMode, setFastMode] = useState(initialDraft.fastMode);
  const [creating, setCreating] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [menu, setMenu] = useState<NewTaskMenu | null>(null);
  const [projectQuery, setProjectQuery] = useState('');
  const [references, setReferences] = useState<DraftFileReference[]>(initialDraft.references);
  const viewer = useImageViewer();
  const [mentionEntries, setMentionEntries] = useState<WorkspaceEntry[]>([]);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const menuTrigger = useRef<HTMLElement | null>(null);
  const menuWasOpen = useRef(false);
  const model = useComposerModel(undefined, setDialogError);
  const dictation = useDictation(text => {
    setPrompt(current => `${current}${current && !/\s$/.test(current) ? ' ' : ''}${text}`);
  }, setDialogError);
  const voice = dictation.recording;
  const selectedModel = modelKey
    ? model.picker.models.find(candidate => `${candidate.provider}/${candidate.modelId}` === modelKey)
      ?? model.picker.selection.model
    : model.picker.selection.model;
  const selectedEffort = effort || model.picker.selection.effort || 'low';
  const currentProject = projects.find(candidate => candidate.id === projectId) ?? null;
  const parsedMention = useMemo(() => parseMentionTrigger(prompt), [prompt]);
  const mentionQuery = parsedMention?.query;
  const commandQuery = useMemo(() => parseSlashTrigger(prompt), [prompt]);
  const skillQuery = useMemo(() => parseSkillDollarTrigger(prompt), [prompt]);
  const commandCatalog = useSlashCommandCatalog({
    sessionId: null,
    cwd: currentProject?.hasSources ? currentProject.path : '',
    enabled: Boolean(currentProject?.hasSources),
  });
  const commandEntries = useMemo(
    () => (commandQuery === null ? [] : filterSlashCommands(commandCatalog.commands, commandQuery).slice(0, 12)),
    [commandCatalog.commands, commandQuery],
  );
  const skillEntries = useMemo(
    () => (skillQuery === null ? [] : filterSkills(commandCatalog.skills, skillQuery).slice(0, 12)),
    [commandCatalog.skills, skillQuery],
  );
  const visibleMentions = mentionQuery === undefined ? [] : mentionEntries.slice(0, 8);
  const suggestionCount = mentionQuery !== undefined
    ? visibleMentions.length
    : skillQuery !== null
      ? skillEntries.length
      : commandEntries.length;
  const showSuggestions = !suggestionsDismissed && Boolean(
    mentionQuery !== undefined || commandQuery !== null || skillQuery !== null,
  );
  useAutosizeText(textareaRef, prompt, 220);

  useEffect(() => {
    return subscribeImageAssetChanges((asset) => {
      setReferences(current => current.map((ref) => {
        if (ref.kind !== 'image') return ref;
        if (ref.assetId !== asset.id && ref.image?.assetId !== asset.id) return ref;
        const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(asset.compositeDataUrl);
        return {
          ...ref,
          assetId: asset.id,
          metadata: asset.metadata,
          ...(match ? { mimeType: match[1] } : {}),
          ...(ref.image && match ? {
            image: {
              ...ref.image,
              assetId: asset.id,
              mimeType: match[1] as ComposerImage['mimeType'],
              data: match[2]!,
              dataUrl: asset.compositeDataUrl,
              baseDataUrl: asset.originalDataUrl,
              annotations: asset.annotations,
              comments: asset.comments,
              metadata: asset.metadata,
            },
          } : {}),
        };
      }));
      setImages(current => current.map(item =>
        item.assetId === asset.id ? { ...item, dataUrl: asset.compositeDataUrl } : item));
    });
  }, []);

  useEffect(() => {
    if (environment !== 'worktree' || !window.echora) return;
    let active = true;
    void window.echora.listDevices?.().then(list => {
      if (active) setAvailableDevices(list);
    }).catch(() => {});
    if (currentProject?.hasSources) {
      const targetDevice = selectedDeviceId === 'local' ? undefined : selectedDeviceId;
      void Promise.all([
        window.echora.request<WorktreeSummary[]>('POST', '/worktrees/list', { repoPaths: [currentProject.path] }, targetDevice).catch(() => []),
        window.echora.request<WorktreeRefsSnapshot>('GET', `/worktrees/refs?${new URLSearchParams({ cwd: currentProject.path })}`, undefined, targetDevice).catch(() => null),
      ]).then(([wtList, refs]) => {
        if (!active) return;
        setProjectWorktrees(wtList);
        setProjectGitRefs(refs);
        if (!worktreeReusePath && wtList.length > 0) {
          setWorktreeReusePath(wtList.find(w => !w.isMain)?.path ?? wtList[0]!.path);
        }
      });
    } else {
      setProjectWorktrees([]);
      setProjectGitRefs(null);
    }
    return () => { active = false; };
  }, [environment, currentProject?.hasSources, currentProject?.path, selectedDeviceId]);

  useEffect(() => {
    try {
      saveNewTaskDraft(localStorage, {
        projectId,
        prompt,
        images,
        references: references.map(({ image: _image, ...reference }) => reference),
        sendAsDraft,
        sendAsGoal,
        environment,
        deviceId: selectedDeviceId,
        worktreeMode,
        worktreeBaseRef,
        worktreeBranchName,
        worktreePath,
        worktreeReusePath,
        permission,
        model: modelKey
          ?? (selectedModel ? `${selectedModel.provider}/${selectedModel.modelId}` : null),
        modelLabel: selectedModel?.name ?? initialDraft.modelLabel,
        effort: selectedEffort,
        fastMode,
      });
    } catch (cause) {
      setDialogError(`Could not save this task draft: ${String(cause)}`);
    }
  }, [
    environment,
    selectedDeviceId,
    worktreeMode,
    worktreeBaseRef,
    worktreeBranchName,
    worktreePath,
    worktreeReusePath,
    fastMode,
    images,
    initialDraft.modelLabel,
    modelKey,
    permission,
    projectId,
    prompt,
    references,
    selectedEffort,
    selectedModel?.provider,
    selectedModel?.modelId,
    selectedModel?.name,
    sendAsDraft,
    sendAsGoal,
  ]);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    if (mentionQuery === undefined || !currentProject?.hasSources) {
      setMentionEntries([]);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void window.echora.request<WorkspaceEntry[]>(
        'GET',
        workspaceRequest(null, currentProject.path, 'search', { q: mentionQuery }),
      ).then(entries => {
        if (active) {
          setMentionEntries(entries);
          setSuggestionIndex(0);
        }
      }).catch(cause => {
        if (active) setDialogError(String(cause));
      });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [currentProject?.hasSources, currentProject?.path, mentionQuery]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isImageViewerOverlayOpen()) return;
      if (showSuggestions) {
        event.preventDefault();
        event.stopPropagation();
        setSuggestionsDismissed(true);
        return;
      }
      if (menu) {
        event.preventDefault();
        event.stopPropagation();
        if (menu.kind === 'mode') setMenu({ ...menu, kind: 'options' });
        else if (menu.kind === 'model') setMenu({ ...menu, kind: 'provider' });
        else if (menu.kind === 'provider') setMenu({ ...menu, kind: 'options' });
        else setMenu(null);
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [menu, onClose, showSuggestions]);

  useEffect(() => {
    if (!menu) return;
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(
        menu.kind === 'model'
          ? '.tasks-model-submenu [role^="menuitem"]:not([disabled])'
          : '.tasks-new-menu [role^="menuitem"]:not([disabled])',
      )?.focus();
    });
    const close = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest('.tasks-new-menu, .tasks-new-control')) setMenu(null);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [menu]);

  useEffect(() => {
    if (menuWasOpen.current && !menu) {
      window.requestAnimationFrame(() => {
        if (menuTrigger.current?.isConnected) menuTrigger.current.focus();
      });
    }
    menuWasOpen.current = Boolean(menu);
  }, [menu]);

  function openMenu(kind: NewTaskMenu['kind'], event: MouseEvent<HTMLButtonElement>): void {
    menuTrigger.current = event.currentTarget;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (kind === 'project') setProjectQuery('');
    const estimatedHeight = kind === 'permission' ? 224 : 260;
    setMenu({
      kind,
      x: Math.min(bounds.left, window.innerWidth - 232),
      y: kind === 'permission'
        ? Math.max(8, bounds.top - estimatedHeight - 6)
        : Math.min(bounds.bottom + 6, window.innerHeight - estimatedHeight),
      ...(kind === 'model' && menu?.provider ? { provider: menu.provider } : {}),
    });
  }

  async function addImages(files: readonly File[]): Promise<void> {
    const supported = files.filter(file => isSupportedImageMimeType(file.type));
    if (supported.length !== files.length) {
      setDialogError('Use PNG, JPEG, WebP, or GIF images.');
    }
    const next = await Promise.all(supported.map(async file => ({
      name: file.name,
      dataUrl: await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error(`Cannot read ${file.name}`));
        reader.readAsDataURL(file);
      }),
    })));
    setImages(current => [...current, ...next]);
  }

  async function selectMention(entry: WorkspaceEntry): Promise<void> {
    if (entry.kind === 'directory') {
      setPrompt(current => current.replace(/@[^\s]*$/, `@${entry.path}/`));
      setSuggestionsDismissed(false);
      textareaRef.current?.focus();
      return;
    }
    try {
      const requestedStart = parsedMention?.lineStart;
      const requestedEnd = parsedMention?.lineEnd ?? requestedStart;
      const file = await window.echora.request<WorkspaceFile>(
        'GET',
        workspaceRequest(null, currentProject!.path, 'file', {
          path: entry.path,
          includeMetadata: '1',
          ...(requestedStart !== undefined ? { startLine: String(requestedStart) } : {}),
          ...(requestedEnd !== undefined ? { endLine: String(requestedEnd) } : {}),
        }),
      );
      if (file.kind === 'image') {
        const rawDataUrl = `data:${file.mimeType};base64,${file.data}`;
        const fitted = await fitImageForComposer(rawDataUrl);
        const device = file.metadata?.device ?? defaultLocalDeviceMetadata();
        const cwd = file.metadata?.cwd ?? currentProject!.path;
        const metadata = {
          origin: 'mention' as const,
          device,
          cwd,
          worktree: file.metadata?.worktree ?? null,
          path: file.path,
          sourceUrl: null,
        };
        const lookupKey = `task-draft:mention:${device.id}:${cwd}:${file.path}`;
        const persisted = await persistImageAssetToServer({
          lookupKey,
          name: file.path.split('/').at(-1) || file.path,
          originalDataUrl: rawDataUrl,
          compositeDataUrl: rawDataUrl,
          annotations: [],
          comments: [],
          metadata,
          deviceId: device.id,
        }).catch(() => null);
        const effectiveComposite = persisted && persisted.annotations.length > 0
          ? await fitImageForComposer(persisted.compositeDataUrl)
          : fitted;
        const image: ComposerImage = {
          id: persisted?.id ?? `task-mention:${file.path}`,
          ...(persisted ? { assetId: persisted.id } : {}),
          name: file.path.split('/').at(-1) || file.path,
          mimeType: effectiveComposite.mimeType,
          data: effectiveComposite.data,
          dataUrl: effectiveComposite.dataUrl,
          baseDataUrl: persisted?.originalDataUrl ?? rawDataUrl,
          annotations: persisted?.annotations ?? [],
          comments: persisted?.comments ?? [],
          metadata: persisted?.metadata ?? metadata,
        };
        const mentionRef: DraftFileReference = {
          path: entry.path,
          content: `[图片引用: ${entry.path}]`,
          kind: 'image',
          mimeType: image.mimeType,
          ...(persisted ? { assetId: persisted.id } : {}),
          metadata: persisted?.metadata ?? metadata,
          image,
        };
        setReferences(current => current.some(reference => reference.path === entry.path)
          ? current.map(reference => (reference.path === entry.path ? mentionRef : reference))
          : [...current, mentionRef]);
        setPrompt(current => current.replace(/@[^\s]*$/, ''));
        setSuggestionsDismissed(false);
        textareaRef.current?.focus();
        return;
      }
      const nextRef: DraftFileReference = {
        path: entry.path,
        content: file.content,
        ...(file.lineStart !== undefined ? { kind: 'snippet' as const, lineStart: file.lineStart, lineEnd: file.lineEnd } : {}),
        ...(fileLanguage(entry.path) ? { language: fileLanguage(entry.path) ?? undefined } : {}),
      };
      const nextKey = fileReferenceKey(nextRef);
      setReferences(current => current.some(reference => fileReferenceKey(reference) === nextKey)
        ? current.map(reference => (fileReferenceKey(reference) === nextKey ? nextRef : reference))
        : [...current, nextRef]);
      const displayTarget = formatFileReferenceLabel(nextRef);
      setPrompt(current => current.replace(/@[^\s]*$/, `@${displayTarget} `));
      setSuggestionsDismissed(false);
      textareaRef.current?.focus();
    } catch (cause) {
      setDialogError(String(cause));
    }
  }

  function selectCommand(invocation: string): void {
    setPrompt(`${invocation} `);
    setSuggestionsDismissed(true);
    textareaRef.current?.focus();
  }

  function selectSkill(skillName: string): void {
    const stripped = prompt.replace(/(?:^|\s)\$[^\s]*$/, (match) => (match.startsWith(' ') ? ' ' : '')).trim();
    setPrompt(stripped ? `/skill:${skillName} ${stripped}` : `/skill:${skillName} `);
    setSuggestionsDismissed(true);
    textareaRef.current?.focus();
  }

  async function submit(): Promise<void> {
    if (creating || (!prompt.trim() && !images.length && !references.length)) return;
    setCreating(true);
    setDialogError(null);
    try {
      const mentionImages: Array<{ name: string; dataUrl: string; assetId?: string }> = [];
      for (const reference of references) {
        if (reference.kind !== 'image') continue;
        if (reference.image) {
          mentionImages.push({
            name: reference.image.name,
            dataUrl: reference.image.dataUrl,
            ...(reference.assetId ?? reference.image.assetId ? { assetId: reference.assetId ?? reference.image.assetId } : {}),
          });
        } else if (currentProject?.hasSources) {
          const loaded = await window.echora.request<WorkspaceFile>(
            'GET',
            workspaceRequest(null, currentProject.path, 'file', { path: reference.path }),
          );
          if (loaded.kind === 'image') {
            const fitted = await fitImageForComposer(`data:${loaded.mimeType};base64,${loaded.data}`);
            mentionImages.push({
              name: reference.path.split('/').at(-1) || reference.path,
              dataUrl: fitted.dataUrl,
              ...(reference.assetId ? { assetId: reference.assetId } : {}),
            });
          }
        }
      }
      const sanitizedReferences: FileReference[] = references.map(({ image: _image, ...reference }) => reference);
      await onCreate({
        prompt: checkedPromptWithReferences(prompt, sanitizedReferences),
        projectId,
        sendAsDraft,
        sendAsGoal: sendAsDraft ? false : sendAsGoal,
        mode,
        environment,
        ...(environment === 'worktree' ? {
          deviceId: selectedDeviceId,
          worktreeMode,
          worktreeBaseRef: worktreeBaseRef.trim() || undefined,
          worktreeBranchName: worktreeBranchName.trim() || undefined,
          worktreePath: worktreePath.trim() || undefined,
          worktreeReusePath: worktreeMode === 'reuse' ? (worktreeReusePath.trim() || undefined) : undefined,
        } : {}),
        model: selectedModel ? `${selectedModel.provider}/${selectedModel.modelId}` : null,
        modelLabel: selectedModel?.name ?? null,
        thinkingLevel: selectedModel ? selectedEffort as PiThinkingLevel : null,
        fastMode,
        permission,
        images: [...images, ...mentionImages],
      });
      clearNewTaskDraft(localStorage);
    } catch (cause) {
      setDialogError(String(cause));
    } finally {
      setCreating(false);
    }
  }

  const project = projects.find(candidate => candidate.id === projectId) ?? null;
  return (
    <div className="tasks-dialog-overlay" role="presentation" onPointerDown={event => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section
        ref={dialogRef}
        className="tasks-new-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tasks-new-title"
        onKeyDown={event => {
          trapDialogTab(event, dialogRef.current,
            'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])');
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            void submit();
          }
        }}
      >
        <header className="tasks-new-header">
          <div>
            <button
              type="button"
              className="tasks-project-trigger tasks-new-control"
              aria-label="Choose the project for this task"
              aria-expanded={menu?.kind === 'project'}
              onClick={event => openMenu('project', event)}
            >
              <span>{project?.name ?? 'No project'}</span>
              <Icon name="chevron-down" size={12} />
            </button>
            <Icon name="pr-chevron-right" size={14} />
            <strong id="tasks-new-title">New task</strong>
          </div>
          <button type="button" className="tasks-icon-button tasks-new-close" aria-label="Close" onClick={onClose}>
            <Icon name="close-dialog" size={16} />
          </button>
        </header>
        <div
          className="tasks-new-body"
          onDragOver={event => event.preventDefault()}
          onDrop={event => {
            event.preventDefault();
            void addImages(Array.from(event.dataTransfer.files));
          }}
        >
          {images.length ? (
            <div className="tasks-new-attachments">
              {images.map((image, index) => (
                <div className="tasks-new-image" key={`${image.name}-${index}`}>
                  <ImagePreviewButton
                    resource={urlImageViewerResource(
                      `task-image:${image.name}:${index}`,
                      image.name,
                      image.dataUrl,
                    )}
                    className="tasks-new-image-preview"
                    ariaLabel={`预览 ${image.name}`}
                  />
                  <button
                    type="button"
                    aria-label={`Remove ${image.name}`}
                    onClick={() => setImages(current => current.filter((_, imageIndex) => imageIndex !== index))}
                  >
                    <Icon name="close-dialog" size={10} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <textarea
            ref={textareaRef}
            className="tasks-new-prompt"
            aria-label="Task prompt"
            placeholder="Describe the task, @tag files/folders, paste images, or use / for skills"
            value={prompt}
            onChange={event => {
              setPrompt(event.target.value);
              setSuggestionsDismissed(false);
              setSuggestionIndex(0);
            }}
            onKeyDown={event => {
              if (event.key === 'Escape' && showSuggestions) {
                event.preventDefault();
                setSuggestionsDismissed(true);
                return;
              }
              if (!suggestionCount || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
              if (event.key === 'Enter' && event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (event.key === 'Enter') {
                if (mentionQuery !== undefined) {
                  const entry = visibleMentions[suggestionIndex];
                  if (entry) void selectMention(entry);
                } else if (skillQuery !== null) {
                  const skill = skillEntries[suggestionIndex];
                  if (skill) selectSkill(skill.name);
                } else {
                  const command = commandEntries[suggestionIndex];
                  if (command) selectCommand(command.invocation);
                }
                return;
              }
              setSuggestionIndex(current => (
                current + (event.key === 'ArrowDown' ? 1 : -1) + suggestionCount
              ) % suggestionCount);
            }}
            onPaste={event => {
              const files = Array.from(event.clipboardData.files);
              if (files.some(file => file.type.startsWith('image/'))) {
                event.preventDefault();
                void addImages(files);
              }
            }}
          />
          {showSuggestions ? (
            <div
              className="tasks-prompt-suggestions"
              role="listbox"
              aria-label={mentionQuery !== undefined ? 'Workspace files and folders' : skillQuery !== null ? 'Skills' : 'Commands'}
            >
              {mentionQuery !== undefined ? (
                visibleMentions.length ? visibleMentions.map((entry, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === suggestionIndex}
                    key={entry.path}
                    onMouseDown={event => event.preventDefault()}
                    onMouseMove={() => setSuggestionIndex(index)}
                    onClick={() => void selectMention(entry)}
                  >
                    <Icon name={entry.kind === 'directory' ? 'folder' : 'markdown-file-document'} size={14} />
                    <span>{entry.name}</span>
                    <small>{entry.path}</small>
                    {parsedMention?.lineStart !== undefined && entry.kind === 'file' && (
                      <span className="tasks-prompt-source">
                        L{parsedMention.lineStart}{parsedMention.lineEnd && parsedMention.lineEnd !== parsedMention.lineStart ? `–${parsedMention.lineEnd}` : ''}
                      </span>
                    )}
                  </button>
                )) : (
                  <div className="tasks-prompt-suggestion-empty">No matching files or folders</div>
                )
              ) : skillQuery !== null ? (
                skillEntries.length ? skillEntries.map((skill, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === suggestionIndex}
                    key={skill.filePath || skill.name}
                    onMouseDown={event => event.preventDefault()}
                    onMouseMove={() => setSuggestionIndex(index)}
                    onClick={() => selectSkill(skill.name)}
                  >
                    <Icon name="skill-cube" size={14} />
                    <span>{skill.name}</span>
                    <small>{skill.description}</small>
                    <span className="tasks-prompt-source">{skill.sourceLabel}</span>
                  </button>
                )) : (
                  <div className="tasks-prompt-suggestion-empty">No matching skills</div>
                )
              ) : commandEntries.length ? commandEntries.map((command, index) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={index === suggestionIndex}
                  key={command.invocation}
                  onMouseDown={event => event.preventDefault()}
                  onMouseMove={() => setSuggestionIndex(index)}
                  onClick={() => selectCommand(command.invocation)}
                >
                  <Icon
                    name={command.kind === 'skill' ? 'skill-cube' : command.kind === 'prompt' ? 'markdown-file-document' : 'command-chat'}
                    size={14}
                  />
                  <span>{command.invocation}</span>
                  {command.argumentHint && <span className="tasks-prompt-arg-hint">{command.argumentHint}</span>}
                  <small>{command.description}</small>
                  <span className="tasks-prompt-source">{command.sourceLabel}</span>
                </button>
              )) : (
                <div className="tasks-prompt-suggestion-empty">No matching commands</div>
              )}
            </div>
          ) : null}
          {references.length ? (
            <div className="tasks-new-references">
              {references.map(reference => {
                const refKey = fileReferenceKey(reference);
                const displayLabel = formatFileReferenceLabel(reference);
                return (
                  <span key={refKey} title={displayLabel}>
                    {reference.kind === 'image' ? (
                      <button
                        type="button"
                        className="tasks-new-reference-preview"
                        aria-label={`预览 ${displayLabel}`}
                        onClick={() => {
                          const lookupKey = currentProject?.hasSources
                            ? `task-draft:mention:${reference.metadata?.device.id ?? 'local'}:${reference.metadata?.cwd ?? currentProject.path}:${reference.path}`
                            : undefined;
                          const resource: ImageViewerResource = reference.image
                            ? {
                                id: reference.image.id,
                                assetId: reference.assetId ?? reference.image.assetId,
                                lookupKey,
                                name: reference.image.name,
                                mimeType: reference.image.mimeType,
                                src: reference.image.dataUrl,
                                baseSrc: reference.image.baseDataUrl ?? reference.image.dataUrl,
                                annotations: reference.image.annotations,
                                comments: reference.image.comments,
                                metadata: reference.image.metadata ?? reference.metadata,
                              }
                            : {
                                id: `task-mention:${reference.path}`,
                                assetId: reference.assetId,
                                lookupKey,
                                name: reference.path.split('/').at(-1) || reference.path,
                                mimeType: reference.mimeType ?? 'image/png',
                                src: '',
                                metadata: reference.metadata,
                                load: currentProject?.hasSources
                                  ? async () => {
                                      const loaded = await window.echora.request<WorkspaceFile>(
                                        'GET',
                                        workspaceRequest(null, currentProject.path, 'file', {
                                          path: reference.path,
                                          includeMetadata: '1',
                                        }),
                                      );
                                      if (loaded.kind !== 'image') throw new Error('引用目标不是图片文件');
                                      return {
                                        src: `data:${loaded.mimeType};base64,${loaded.data}`,
                                        mimeType: loaded.mimeType,
                                        metadata: loaded.metadata,
                                      };
                                    }
                                  : undefined,
                              };
                          viewer.open(resource);
                        }}
                      >
                        <Icon name="image-viewer-headerFileIcon" size={12} />
                        <span>{displayLabel}</span>
                      </button>
                    ) : (
                      <>
                        <Icon name="markdown-file-document" size={12} />
                        {displayLabel}
                      </>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove ${displayLabel}`}
                      onClick={() => {
                        setReferences(current => current.filter(item => fileReferenceKey(item) !== refKey));
                        setPrompt(current => current.replace(`@${displayLabel}`, ''));
                      }}
                    >
                      <Icon name="close-dialog" size={10} />
                    </button>
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>
        {environment === 'worktree' && currentProject?.hasSources ? (
          <div className="tasks-worktree-config" aria-label="Worktree 创建选项">
            <div className="tasks-worktree-row">
              <label>
                <span>设备</span>
                <select
                  aria-label="运行设备"
                  value={selectedDeviceId}
                  onChange={event => setSelectedDeviceId(event.target.value)}
                >
                  {availableDevices.length > 0 ? availableDevices.map(dev => (
                    <option key={dev.id} value={dev.id}>
                      {dev.mode === 'local' ? `此计算机 (${dev.name})` : `${dev.name} (${dev.platform})`}
                    </option>
                  )) : <option value="local">此计算机 (local)</option>}
                </select>
              </label>
              <div className="tasks-worktree-mode" role="group" aria-label="工作树模式">
                <button
                  type="button"
                  className={worktreeMode === 'create' ? 'is-active' : ''}
                  onClick={() => setWorktreeMode('create')}
                >
                  新建
                </button>
                <button
                  type="button"
                  className={worktreeMode === 'reuse' ? 'is-active' : ''}
                  onClick={() => setWorktreeMode('reuse')}
                >
                  复用 ({projectWorktrees.length})
                </button>
              </div>
            </div>
            {worktreeMode === 'reuse' ? (
              <div className="tasks-worktree-row">
                <label className="tasks-worktree-grow">
                  <span>复用工作树</span>
                  <select
                    aria-label="复用已有工作树"
                    value={worktreeReusePath}
                    onChange={event => setWorktreeReusePath(event.target.value)}
                  >
                    {projectWorktrees.length === 0 && <option value="">暂无已有工作树</option>}
                    {projectWorktrees.map(wt => (
                      <option key={wt.path} value={wt.path}>
                        {wt.branch ?? wt.head?.slice(0, 8) ?? 'detached'}{wt.isMain ? ' (主)' : ''} — {wt.path}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : (
              <div className="tasks-worktree-grid">
                <label>
                  <span>基准分支 / Commit</span>
                  <input
                    type="text"
                    list="tasks-wt-refs"
                    aria-label="基准分支或 Commit"
                    placeholder={projectGitRefs?.currentBranch ?? 'HEAD'}
                    value={worktreeBaseRef}
                    onChange={event => setWorktreeBaseRef(event.target.value)}
                  />
                  <datalist id="tasks-wt-refs">
                    {(projectGitRefs?.branches ?? []).map(ref => (
                      <option key={`tb:${ref.name}`} value={ref.name}>{ref.name} ({ref.commit})</option>
                    ))}
                    {(projectGitRefs?.commits ?? []).slice(0, 12).map(c => (
                      <option key={`tc:${c.commit}`} value={c.commit.slice(0, 12)}>{c.name} {c.subject ?? ''}</option>
                    ))}
                  </datalist>
                </label>
                <label>
                  <span>自定义分支名</span>
                  <input
                    type="text"
                    aria-label="自定义分支名"
                    placeholder="留空自动生成"
                    value={worktreeBranchName}
                    onChange={event => setWorktreeBranchName(event.target.value)}
                  />
                </label>
                <label className="tasks-worktree-full">
                  <span>Worktree 完整目录（可选）</span>
                  <div className="tasks-worktree-path-input">
                    <input
                      type="text"
                      aria-label="Worktree 完整目录"
                      placeholder={availableDevices.find(d => d.id === selectedDeviceId)?.defaultWorktreeRoot ?? '使用设备默认根目录'}
                      value={worktreePath}
                      onChange={event => setWorktreePath(event.target.value)}
                    />
                    {selectedDeviceId === 'local' && (
                      <button
                        type="button"
                        onClick={async () => {
                          const picked = await window.echora.chooseDirectory();
                          if (picked) setWorktreePath(picked);
                        }}
                      >
                        浏览
                      </button>
                    )}
                  </div>
                </label>
              </div>
            )}
          </div>
        ) : null}
        {dialogError ? <div className="tasks-dialog-error" role="alert">{dialogError}</div> : null}
        <div className="tasks-new-bottom">
          <div className="tasks-new-controls">
            <button
              type="button"
              className="tasks-icon-button tasks-new-control"
              aria-label="Task options"
              aria-expanded={menu?.kind === 'options' || menu?.kind === 'mode'}
              onClick={event => openMenu('options', event)}
            >
              <Icon name="pr-plus" size={16} />
            </button>
            <button
              type="button"
              className="tasks-permission tasks-new-control"
              title={`${permissionDetails[permission].label}: ${permissionDetails[permission].description}`}
              onClick={event => openMenu('permission', event)}
            >
              <Icon name={permissionDetails[permission].icon} size={14} />
              <span>{permissionDetails[permission].label}</span>
              <Icon name="chevron-down" size={12} />
            </button>
            <span className="tasks-new-spacer" />
            <div className="tasks-new-secondary-controls">
              <button
                type="button"
                className="tasks-model-button tasks-new-control"
                aria-label="Choose model"
                aria-expanded={menu?.kind === 'provider' || menu?.kind === 'model'}
                onClick={event => openMenu('provider', event)}
              >
                <ProviderGlyph provider={selectedModel?.provider ?? 'codex'} />
                <span>{selectedModel?.name ?? 'Default model'}</span>
                <Icon name="chevron-down" size={12} />
              </button>
              <button
                type="button"
                className="tasks-effort-button tasks-new-control"
                aria-label="Change effort, context, and speed"
                onClick={event => openMenu('effort', event)}
              >
                <span>
                  <span>{selectedEffort[0]!.toUpperCase() + selectedEffort.slice(1)}</span>
                  <Icon name="chevron-down" size={12} />
                </span>
              </button>
            </div>
          </div>
          <footer className="tasks-new-footer">
            <div className="tasks-new-footer-leading">
              <input
                ref={fileRef}
                hidden
                type="file"
                accept={supportedImageMimeTypes.join(',')}
                multiple
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  void addImages(Array.from(event.target.files ?? []));
                  event.target.value = '';
                }}
              />
              <button type="button" className="tasks-icon-button" aria-label="Attach images" title="Attach images" onClick={() => fileRef.current?.click()}>
                <Icon name="paperclip" size={16} />
              </button>
              <button
                type="button"
                className={`tasks-icon-button ${voice ? 'is-recording' : ''}`}
                aria-label={voice ? 'Stop recording voice note' : 'Record voice note'}
                title={voice ? 'Stop recording' : 'Record voice note'}
                onClick={dictation.toggle}
              >
                <Icon name="dictation" size={16} />
              </button>
              {voice ? <span className="tasks-voice-label">Recording…</span> : null}
            </div>
            <div className="tasks-new-footer-actions">
              <Switch
                checked={sendAsDraft}
                label="Send as draft"
                onChange={checked => {
                  setSendAsDraft(checked);
                  if (checked) setSendAsGoal(false);
                }}
              />
              <Switch
                checked={sendAsGoal}
                label="Send as goal"
                disabled={sendAsDraft}
                onChange={setSendAsGoal}
              />
              <button
                type="button"
                className="tasks-create-button"
                disabled={creating || (!prompt.trim() && !images.length && !references.length)}
                onClick={() => void submit()}
              >
                {creating ? 'Creating…' : 'Create task'}
              </button>
            </div>
          </footer>
        </div>
        {menu ? (
          <NewTaskPopup
            menu={menu}
            projects={projects}
            projectId={projectId}
            projectQuery={projectQuery}
            environment={environment}
            permission={permission}
            models={model.picker.models}
            selectedModel={selectedModel?.modelId ?? null}
            selectedProvider={selectedModel?.provider ?? null}
            selectedEffort={selectedEffort}
            fastMode={fastMode}
            onProjectQuery={setProjectQuery}
            onProject={value => { setProjectId(value); setMenu(null); }}
            onEnvironment={value => { setEnvironment(value); setMenu(null); }}
            onPermission={value => { setPermission(value); setMenu(null); }}
            onModel={(provider, value) => {
              const chosen = model.picker.models.find(candidate => (
                candidate.provider === provider && candidate.modelId === value
              ));
              if (chosen) {
                setModelKey(`${chosen.provider}/${chosen.modelId}`);
                setEffort(chosen.efforts.includes(selectedEffort)
                  ? selectedEffort
                  : chosen.defaultEffort);
              }
              setMenu(null);
            }}
            onEffort={value => {
              setEffort(value);
              setMenu(null);
            }}
            onFastMode={setFastMode}
            onOpenSubmenu={(kind, provider) => setMenu({
              ...menu,
              kind,
              ...(provider ? { provider } : {}),
            })}
            onClose={() => setMenu(null)}
          />
        ) : null}
      </section>
    </div>
  );
}

function Switch({
  checked,
  label,
  disabled = false,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange(checked: boolean): void;
}) {
  return (
    <label className={`tasks-switch ${disabled ? 'is-disabled' : ''}`}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span />
      </button>
      <span>{label}</span>
    </label>
  );
}

function NewTaskPopup({
  menu,
  projects,
  projectId,
  projectQuery,
  environment,
  permission,
  models,
  selectedModel,
  selectedProvider,
  selectedEffort,
  fastMode,
  onProjectQuery,
  onProject,
  onEnvironment,
  onPermission,
  onModel,
  onEffort,
  onFastMode,
  onOpenSubmenu,
  onClose,
}: {
  menu: NewTaskMenu;
  projects: readonly SidebarProject[];
  projectId: string | null;
  projectQuery: string;
  environment: 'local' | 'worktree';
  permission: 'full' | 'workspace' | 'read-only';
  models: ReturnType<typeof useComposerModel>['picker']['models'];
  selectedModel: string | null;
  selectedProvider: string | null;
  selectedEffort: string;
  fastMode: boolean;
  onProjectQuery(value: string): void;
  onProject(id: string | null): void;
  onEnvironment(environment: 'local' | 'worktree'): void;
  onPermission(permission: 'full' | 'workspace' | 'read-only'): void;
  onModel(provider: string, model: string): void;
  onEffort(effort: string): void;
  onFastMode(value: boolean): void;
  onOpenSubmenu(kind: 'mode' | 'provider' | 'model', provider?: string): void;
  onClose(): void;
}) {
  const efforts = models.find(model => (
    model.modelId === selectedModel && (!selectedProvider || model.provider === selectedProvider)
  ))?.efforts ?? [];
  const providerGroups = [...new Set(models.map(model => model.provider))]
    .map(provider => ({ provider, name: providerGroupName(provider) }));
  const visibleProjects = projects.filter(project => (
    project.name.toLocaleLowerCase().includes(projectQuery.trim().toLocaleLowerCase())
  ));
  const providerNameForMenu = menu.provider
    ? providerGroupName(menu.provider)
    : '';
  const modelMenu = menu.kind === 'model' && menu.provider ? (
    <div
      className="tasks-popup tasks-new-menu tasks-model-submenu"
      style={{
        left: Math.max(8, Math.min(menu.x + 236, window.innerWidth - 232)),
        top: menu.y,
      }}
      role="menu"
      aria-label={providerNameForMenu}
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => handlePopupKeyDown(event, onClose, direction => {
        if (direction === -1) onOpenSubmenu('provider');
      })}
    >
      {models.filter(model => model.provider === menu.provider).map(model => (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={selectedProvider === model.provider && selectedModel === model.modelId}
          key={`${model.provider}/${model.modelId}`}
          onClick={() => onModel(model.provider, model.modelId)}
        >
          <span>{model.name}</span>
          {selectedProvider === model.provider && selectedModel === model.modelId
            ? <Icon name="check" size={14} />
            : null}
        </button>
      ))}
      <button type="button" className="sr-only" onClick={onClose}>Close menu</button>
    </div>
  ) : null;

  return (
    <>
      <div
        className={`tasks-popup tasks-new-menu tasks-new-${menu.kind}-menu`}
        style={{ left: menu.x, top: menu.y }}
        role="menu"
        aria-label={menu.kind === 'project' ? 'Choose the project for this task' : undefined}
        onPointerDown={event => event.stopPropagation()}
        onKeyDown={event => handlePopupKeyDown(event, onClose, direction => {
          if (menu.kind === 'provider' && direction === 1) {
            onOpenSubmenu('model', menu.provider ?? providerGroups[0]?.provider);
          } else if (menu.kind === 'model' && direction === -1) {
            onOpenSubmenu('provider');
          }
        })}
      >
        {menu.kind === 'project' ? (
          <>
            <label className="tasks-project-search">
              <Icon name="search" size={14} />
              <input
                autoFocus
                aria-label="Search projects"
                placeholder="Search projects"
                value={projectQuery}
                onChange={event => onProjectQuery(event.target.value)}
              />
            </label>
            {visibleProjects.length ? visibleProjects.map(project => (
              <button type="button" role="menuitemradio" aria-checked={project.id === projectId} key={project.id}
                onClick={() => onProject(project.id)}>
                <Icon name="folder" size={14} /><span>{project.name}</span>
                {project.id === projectId ? <Icon name="check" size={14} /> : null}
              </button>
            )) : <div className="tasks-popup-empty">No projects found</div>}
            {!projectQuery.trim() ? (
              <button type="button" role="menuitemradio" aria-checked={projectId === null} onClick={() => onProject(null)}>
                <Icon name="side-chat" size={14} /><span>Chats</span>
                {projectId === null ? <Icon name="check" size={14} /> : null}
              </button>
            ) : null}
          </>
        ) : menu.kind === 'options' ? (
          <button type="button" role="menuitem" onClick={() => onOpenSubmenu('mode')}>
            <Icon name="permission-dialog-folder" size={14} />
            <span>Mode</span>
            <Icon name="pr-chevron-right" size={14} />
          </button>
        ) : menu.kind === 'mode' ? (
          (['local', 'worktree'] as const).map(value => (
            <button type="button" role="menuitemradio" aria-checked={environment === value} key={value} onClick={() => onEnvironment(value)}>
              <Icon name={value === 'local' ? 'permission-dialog-folder' : 'project-worktree'} size={14} />
              <span>{value === 'local' ? 'Local' : 'Worktree'}</span>
              {environment === value ? <Icon name="check" size={14} /> : null}
            </button>
          ))
        ) : menu.kind === 'permission' ? (
          (['read-only', 'workspace', 'full'] as const).map(value => {
            const detail = permissionDetails[value];
            return (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={permission === value}
                className={`tasks-permission-option ${value === 'full' ? 'is-full-access' : ''}`}
                key={value}
                onClick={() => onPermission(value)}
              >
                <Icon name={detail.icon} size={16} />
                <span>
                  <strong>{detail.label}</strong>
                  <small>{detail.description}</small>
                </span>
                {permission === value ? <Icon name="check" size={14} /> : null}
              </button>
            );
          })
        ) : menu.kind === 'provider' || menu.kind === 'model' ? (
          providerGroups.length ? providerGroups.map(group => (
            <button
              type="button"
              role="menuitem"
              data-provider={group.provider}
              key={group.provider}
              onClick={() => onOpenSubmenu('model', group.provider)}
            >
              <ProviderGlyph provider={group.provider} size={14} />
              <span>{group.name}</span>
              <Icon name="pr-chevron-right" size={14} />
            </button>
          )) : <div className="tasks-popup-empty">No models available</div>
        ) : (
          <>
            <div className="tasks-effort-heading">
              <span>Effort</span>
              <button
                type="button"
                role="switch"
                aria-checked={fastMode}
                aria-label="Fast mode"
                className={fastMode ? 'is-active' : ''}
                onClick={() => onFastMode(!fastMode)}
              >
                <Icon name="model-fast" size={16} />
              </button>
            </div>
            {efforts.length ? efforts.map(value => (
              <button type="button" role="menuitemradio" aria-checked={selectedEffort === value} key={value}
                onClick={() => onEffort(value)}>
                <span>{value === 'low' ? 'Low (default)' : value === 'xhigh' ? 'Extra High' : value[0]!.toUpperCase() + value.slice(1)}</span>
                {selectedEffort === value ? <Icon name="check" size={14} /> : null}
              </button>
            )) : <div className="tasks-popup-empty">No effort options</div>}
          </>
        )}
        <button type="button" className="sr-only" onClick={onClose}>Close menu</button>
      </div>
      {modelMenu}
    </>
  );
}
