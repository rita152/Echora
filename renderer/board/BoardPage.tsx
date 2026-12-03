import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  BoardGitHubSource,
  BoardGitHubSyncResponse,
  BoardItemRecord,
  BoardItemSnapshot,
  BoardQueueRunNextResult,
  RemoteDeviceSummary,
  ScheduledNotificationRecord,
  ScheduledTaskRecord,
  SessionRecord,
  WorktreeSummary,
} from '../../desktop/contracts.js';
import { Icon } from '../Icon.js';
import type { SidebarProject } from '../sidebar-state.js';
import {
  BoardSidebar,
  type BoardGitHubSyncSummary,
} from './BoardSidebar.js';
import {
  buildBoardDispatchPayload,
  buildQueueReorderEntries,
  getItemGitHubRef,
  moveIdInQueue,
  projectTaskQueueColumns,
  readBoardPreferences,
  resolveItemProjectId,
  saveBoardPreferences,
  summarizeBoardCounts,
  type BoardRouteTarget,
} from './board-model.js';
import { TaskDetailDrawer } from './inspector/TaskDetailDrawer.js';
import { CreateTaskModal } from './modals/CreateTaskModal.js';
import { GitHubCredentialsModal } from './modals/GitHubCredentialsModal.js';
import { MergeAndCleanupDialog } from './modals/MergeAndCleanupDialog.js';
import { QueueBoardView } from './views/QueueBoardView.js';
import { ScheduledView } from './views/ScheduledView.js';
import { WorktreesView } from './views/WorktreesView.js';
import './board.css';

interface BoardPageProps {
  projects: readonly SidebarProject[];
  sessions: readonly SessionRecord[];
  archivedSessionIds?: readonly string[];
  schedules: readonly ScheduledTaskRecord[];
  scheduleNotifications: readonly ScheduledNotificationRecord[];
  clientId: string;
  device: { id: string; name: string; platform: string; defaultWorktreeRoot?: string | null };
  sidebarOpen: boolean;
  initialProjectId: string | null;
  routeTarget: BoardRouteTarget | null;
  onConsumeRouteTarget(): void;
  onResizeSidebar(event: ReactPointerEvent<HTMLDivElement>): void;
  onOpenSession(id: string): void;
  onStopTask?(taskId: string): Promise<void>;
  onRefresh?(): Promise<void>;
  onRefreshSchedules?(): Promise<void>;
  onMarkScheduleNotificationRead?(id: string): Promise<void>;
  onMarkAllScheduleNotificationsRead?(): Promise<void>;
  onAttentionCountChange?(count: number): void;
}

function buildSyntheticReviewPreview(
  target: NonNullable<BoardRouteTarget['reviewTarget']>,
  projects: readonly SidebarProject[],
): BoardItemSnapshot {
  const matchedProject = projects.find(p => p.path === target.cwd) ?? null;
  const kind: 'issue' | 'pull_request' = target.kind === 'pullRequest' ? 'pull_request' : 'issue';
  const now = new Date().toISOString();
  const githubSource: BoardGitHubSource = {
    host: 'github.com',
    owner: '',
    repo: matchedProject?.name ?? '',
    kind,
    number: target.number,
    url: '',
    state: 'open',
  };
  return {
    id: `github-preview:${target.cwd}:${kind}:${target.number}`,
    projectId: matchedProject?.id ?? null,
    title: `${kind === 'pull_request' ? 'PR' : 'Issue'} #${target.number}`,
    notes: '',
    columnOverride: null,
    sortOrder: 0,
    priority: 'none',
    dueDate: null,
    goal: null,
    pinned: false,
    archived: false,
    sessionId: null,
    worktreeId: null,
    githubLinkId: null,
    githubSource,
    scheduleId: null,
    draftConfig: null,
    reviewSeenAt: null,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
    column: 'draft',
    derivedColumn: 'draft',
    attentionReasons: [],
    session: null,
    latestTask: null,
    workers: { total: 0, running: 0, completed: 0, failed: 0 },
    worktree: null,
    worktreeStatus: null,
    githubLink: null,
    latestSync: null,
    scheduleTitle: null,
    synthetic: true,
  };
}

export function BoardPage({
  projects,
  sessions,
  archivedSessionIds,
  schedules,
  scheduleNotifications,
  clientId,
  device,
  sidebarOpen,
  initialProjectId,
  routeTarget,
  onConsumeRouteTarget,
  onResizeSidebar,
  onOpenSession,
  onStopTask,
  onRefresh,
  onRefreshSchedules,
  onMarkScheduleNotificationRead,
  onMarkAllScheduleNotificationsRead,
  onAttentionCountChange,
}: BoardPageProps) {
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    const saved = readBoardPreferences(localStorage, initialProjectId).activeProjectId;
    if (saved && projects.some(p => p.id === saved)) return saved;
    return initialProjectId;
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [items, setItems] = useState<BoardItemSnapshot[]>([]);
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeSummary[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [previewItem, setPreviewItem] = useState<BoardItemSnapshot | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [credentialsModalOpen, setCredentialsModalOpen] = useState(false);
  const [mergeTarget, setMergeTarget] = useState<BoardItemSnapshot | null>(null);
  const [dispatchingIds, setDispatchingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [runningNext, setRunningNext] = useState(false);
  const [toast, setToast] = useState<{ title: string; tone: 'info' | 'error' } | null>(null);

  // Dismissible overlay sub-views ONLY opened via external deep-links (HomeContextBar / ScheduleToast)
  const [overlayLens, setOverlayLens] = useState<'worktrees' | 'scheduled' | null>(null);
  const [activeWorktreePath, setActiveWorktreePath] = useState<string | null>(null);
  const [activeScheduleId, setActiveScheduleId] = useState<string | null>(null);
  const [pendingScheduleCreate, setPendingScheduleCreate] = useState(false);

  const sourceProjects = useMemo(
    () => projects.filter(p => p.hasSources),
    [projects],
  );
  const repoPaths = useMemo(
    () => sourceProjects.map(p => p.path),
    [sourceProjects],
  );
  const repoPathsKey = repoPaths.join('\n');

  const [githubSync, setGithubSync] = useState<BoardGitHubSyncSummary>({
    syncing: false,
    authenticated: false,
    unauthenticated: false,
    hasGitRepos: sourceProjects.length > 0,
    syncedCount: 0,
    lastError: null,
  });

  const searchInputRef = useRef<HTMLInputElement>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const snapshotRequestRef = useRef(0);
  const syncRequestRef = useRef(0);

  const notify = useCallback((title: string, tone: 'info' | 'error' = 'info') => {
    setToast({ title, tone });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(t);
  }, [toast]);

  const selectProject = useCallback((projectId: string | null) => {
    setActiveProjectId(projectId);
    saveBoardPreferences(localStorage, { version: 1, activeProjectId: projectId });
  }, []);

  // Keep activeProjectId valid if a project is removed
  useEffect(() => {
    if (activeProjectId && projects.length > 0 && !projects.some(p => p.id === activeProjectId)) {
      selectProject(null);
    }
  }, [activeProjectId, projects, selectProject]);

  const loadSnapshot = useCallback(async (): Promise<BoardItemSnapshot[]> => {
    const requestId = ++snapshotRequestRef.current;
    setRefreshing(true);
    try {
      const params = new URLSearchParams();
      if (repoPathsKey) params.set('repoPaths', repoPathsKey);
      const [snapshotList, devList, wtList] = await Promise.all([
        window.echora.request<BoardItemSnapshot[]>('GET', `/board/snapshot?${params.toString()}`),
        window.echora.listDevices().catch((cause) => {
          console.warn('[echora] Failed to load devices for board snapshot:', cause);
          return [];
        }),
        window.echora.listAllWorktrees(repoPaths).catch((cause) => {
          console.warn('[echora] Failed to load worktrees for board snapshot:', cause);
          return [];
        }),
      ]);
      if (requestId !== snapshotRequestRef.current) return snapshotList;
      setItems(snapshotList);
      setDevices(devList.length > 0 ? devList : [{
        id: device.id,
        name: device.name,
        platform: device.platform,
        mode: 'local',
        permission: 'allow',
        connected: true,
        defaultWorktreeRoot: device.defaultWorktreeRoot ?? null,
        repoRoots: {},
      }]);
      setWorktrees(wtList);
      return snapshotList;
    } catch (cause) {
      if (requestId === snapshotRequestRef.current) notify(String(cause), 'error');
      return [];
    } finally {
      if (requestId === snapshotRequestRef.current) setRefreshing(false);
    }
  }, [device.defaultWorktreeRoot, device.id, device.name, device.platform, notify, repoPaths, repoPathsKey]);

  const syncGitHub = useCallback(async (opts?: { forceReload?: boolean }): Promise<BoardItemSnapshot[] | null> => {
    const repos = sourceProjects.map(p => ({ cwd: p.path, projectId: p.id }));
    if (repos.length === 0) {
      setGithubSync({
        syncing: false,
        authenticated: false,
        unauthenticated: false,
        hasGitRepos: false,
        syncedCount: 0,
        lastError: null,
      });
      return opts?.forceReload ? loadSnapshot() : null;
    }

    const requestId = ++syncRequestRef.current;
    setGithubSync(curr => ({
      ...curr,
      syncing: true,
      hasGitRepos: true,
      lastError: null,
    }));

    try {
      const res = await window.echora.request<BoardGitHubSyncResponse>('POST', '/board/sync-github', { repos });
      if (requestId !== syncRequestRef.current) return null;
      const results = res.results;
      const hasOk = results.some(r => r.status === 'ok');
      const hasUnauth = !hasOk && results.some(r => r.status === 'unauthenticated');
      const firstError = results.find(r => r.status === 'error')?.error ?? null;
      const syncedCount = results.reduce(
        (sum, r) => sum + r.openIssues + r.openPullRequests,
        0,
      );
      setGithubSync({
        syncing: false,
        authenticated: hasOk,
        unauthenticated: hasUnauth,
        hasGitRepos: true,
        syncedCount,
        lastError: hasOk ? null : firstError,
      });
      if (opts?.forceReload || res.created > 0 || res.updated > 0) {
        return await loadSnapshot();
      }
      return null;
    } catch (cause) {
      if (requestId === syncRequestRef.current) {
        setGithubSync(curr => ({
          ...curr,
          syncing: false,
          hasGitRepos: true,
          lastError: String(cause),
        }));
      }
      return null;
    }
  }, [loadSnapshot, sourceProjects]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void loadSnapshot();
    }, 150);
  }, [loadSnapshot]);

  // Initial load + automatic GitHub Issue/PR sync on mount & repo changes
  useEffect(() => {
    let active = true;
    void (async () => {
      await loadSnapshot();
      if (active) await syncGitHub();
    })();
    return () => { active = false; };
  }, [loadSnapshot, syncGitHub]);

  // Subscribe to Board SSE stream
  useEffect(() => {
    let disposed = false;
    let connectedOnce = false;
    let retryTimer: number | null = null;
    let unsubscribe: (() => void) | null = null;
    const connect = () => {
      if (disposed) return;
      unsubscribe = window.echora.subscribeBoard(
        () => scheduleRefresh(),
        status => {
          if (disposed) return;
          if (status.state === 'connected') {
            if (connectedOnce) scheduleRefresh();
            connectedOnce = true;
            return;
          }
          if (retryTimer !== null) return;
          retryTimer = window.setTimeout(() => {
            retryTimer = null;
            unsubscribe?.();
            unsubscribe = null;
            connect();
          }, 2000);
        },
      );
    };
    connect();
    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      unsubscribe?.();
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [scheduleRefresh]);

  const findItemForReviewTarget = useCallback(
    (list: readonly BoardItemSnapshot[], target: NonNullable<BoardRouteTarget['reviewTarget']>) => {
      const targetKind: 'issue' | 'pull_request' = target.kind === 'pullRequest' ? 'pull_request' : 'issue';
      const exactSource = list.find(
        item => !item.archived && item.githubSource?.kind === targetKind && item.githubSource.number === target.number,
      );
      if (exactSource) return exactSource;
      return list.find(item => {
        if (item.archived) return false;
        const gh = getItemGitHubRef(item);
        if (!gh || gh.number !== target.number) return false;
        return gh.kind === targetKind || (targetKind === 'issue' && item.githubLink?.issueNumber === target.number);
      }) ?? null;
    },
    [],
  );

  // Consume external routeTarget deep-links cleanly
  useEffect(() => {
    if (!routeTarget) return;
    if (routeTarget.projectId !== undefined) {
      selectProject(routeTarget.projectId);
    }
    if (routeTarget.reviewTarget) {
      const target = routeTarget.reviewTarget;
      setOverlayLens(null);
      const immediate = findItemForReviewTarget(items, target);
      if (immediate) {
        setPreviewItem(null);
        setSelectedItemId(immediate.id);
      } else {
        setSelectedItemId(null);
        setPreviewItem(buildSyntheticReviewPreview(target, projects));
        void syncGitHub({ forceReload: true }).then(latest => {
          const list = latest ?? [];
          const found = findItemForReviewTarget(list, target);
          if (found) {
            setPreviewItem(null);
            setSelectedItemId(found.id);
          }
        });
      }
    } else if (routeTarget.lens === 'worktrees') {
      setOverlayLens('worktrees');
    } else if (routeTarget.lens === 'scheduled') {
      setOverlayLens('scheduled');
      if (routeTarget.scheduleId !== undefined) setActiveScheduleId(routeTarget.scheduleId);
    } else if (routeTarget.lens) {
      setOverlayLens(null);
    }
    onConsumeRouteTarget();
  }, [findItemForReviewTarget, items, onConsumeRouteTarget, projects, routeTarget, selectProject, syncGitHub]);

  const archivedSessionIdSet = useMemo(
    () => new Set(archivedSessionIds ?? []),
    [archivedSessionIds],
  );
  const visibleItems = useMemo(
    () => items.filter(item => !item.archived && (!item.sessionId || !archivedSessionIdSet.has(item.sessionId))),
    [archivedSessionIdSet, items],
  );

  const projectScopedItems = useMemo(() => {
    if (!activeProjectId) return visibleItems;
    return visibleItems.filter(item => resolveItemProjectId(item, projects) === activeProjectId);
  }, [activeProjectId, projects, visibleItems]);

  const projection = useMemo(
    () => projectTaskQueueColumns(projectScopedItems, searchQuery, projects),
    [projectScopedItems, projects, searchQuery],
  );

  const counts = useMemo(
    () => summarizeBoardCounts(visibleItems, projects),
    [visibleItems, projects],
  );

  useEffect(() => {
    onAttentionCountChange?.(counts.needsYou);
  }, [counts.needsYou, onAttentionCountChange]);

  const allOpenCount = useMemo(
    () => visibleItems.filter(i => i.column === 'draft' || i.column === 'in_progress' || i.column === 'needs_attention').length,
    [visibleItems],
  );
  const allHasActivity = counts.needsYou > 0 || counts.active > 0;

  const selectedItem = useMemo(() => {
    if (selectedItemId) {
      const found = visibleItems.find(i => i.id === selectedItemId);
      if (found) return found;
    }
    return previewItem;
  }, [previewItem, selectedItemId, visibleItems]);

  const selectedQueueRank = useMemo(() => {
    if (!selectedItem || selectedItem.column !== 'draft') return null;
    const idx = projection.queue.findIndex(i => i.id === selectedItem.id);
    return idx >= 0 ? idx + 1 : null;
  }, [projection.queue, selectedItem]);

  const activeProject = activeProjectId
    ? projects.find(p => p.id === activeProjectId) ?? null
    : null;

  const credentialsCwd = activeProject?.hasSources
    ? activeProject.path
    : sourceProjects[0]?.path ?? null;

  // Actions
  const handleQuickAdd = useCallback(async (title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      await window.echora.request<BoardItemRecord>('POST', '/board/items', {
        projectId: activeProjectId,
        title: trimmed,
      });
      await loadSnapshot();
    } catch (cause) {
      notify(String(cause), 'error');
    }
  }, [activeProjectId, loadSnapshot, notify]);

  const handleReorderQueue = useCallback(async (orderedIds: string[]) => {
    const entries = buildQueueReorderEntries(orderedIds);
    const sortById = new Map(entries.map(e => [e.id, e.sortOrder]));

    // Optimistic reorder so drag-and-drop and up/down feel immediate
    setItems(curr => curr.map(item => {
      const nextSort = sortById.get(item.id);
      return nextSort !== undefined ? { ...item, sortOrder: nextSort } : item;
    }));

    try {
      await window.echora.request('POST', '/board/items/reorder', { entries });
      await loadSnapshot();
    } catch (cause) {
      notify(String(cause), 'error');
      await loadSnapshot();
    }
  }, [loadSnapshot, notify]);

  const handleMoveInQueue = useCallback(async (id: string, target: 'top' | 'up' | 'down') => {
    const currentIds = projection.queue.map(item => item.id);
    const nextIds = moveIdInQueue(currentIds, id, target);
    if (nextIds.every((entry, idx) => entry === currentIds[idx])) return;
    await handleReorderQueue(nextIds);
  }, [handleReorderQueue, projection.queue]);

  const handleDispatchItem = useCallback(async (item: BoardItemSnapshot) => {
    const resolvedProjectId = resolveItemProjectId(item, projects);
    const project = projects.find(p => p.id === resolvedProjectId) ?? null;
    const cwd = item.worktree?.path ?? item.session?.cwd ?? project?.path ?? '';
    const hasGitHubRef = Boolean(getItemGitHubRef(item));
    const explicitPrompt = item.draftConfig?.prompt?.trim() || item.notes.trim();

    setDispatchingIds(curr => {
      const next = new Set(curr);
      next.add(item.id);
      return next;
    });
    try {
      let targetItemId = item.id;
      // Materialize synthetic preview item before dispatch if needed
      if (item.id.startsWith('github-preview:')) {
        const gh = getItemGitHubRef(item);
        const targetCwd = cwd || credentialsCwd || '';
        if (gh && targetCwd) {
          const created = await window.echora.request<BoardItemRecord>('POST', '/board/items', {
            projectId: resolvedProjectId,
            title: item.title,
            notes: item.notes,
            githubImport: {
              cwd: targetCwd,
              kind: gh.kind === 'pull_request' ? 'pullRequest' : 'issue',
              number: gh.number,
            },
          });
          targetItemId = created.id;
          setPreviewItem(null);
          setSelectedItemId(created.id);
        }
      }

      await window.echora.dispatchBoardItem(
        targetItemId,
        buildBoardDispatchPayload(item, {
          clientId,
          ...(cwd ? { cwd } : {}),
          projectId: resolvedProjectId,
          hasGitHubRef,
        }),
      );
      notify(`已交给 Agent：${item.title}`);
      await Promise.all([loadSnapshot(), onRefresh?.()]);
    } catch (cause) {
      notify(String(cause), 'error');
    } finally {
      setDispatchingIds(curr => {
        const next = new Set(curr);
        next.delete(item.id);
        return next;
      });
    }
  }, [clientId, credentialsCwd, loadSnapshot, notify, onRefresh, projects]);

  const handleRunNext = useCallback(async () => {
    setRunningNext(true);
    try {
      const result = await window.echora.request<BoardQueueRunNextResult>('POST', '/board/queue/run-next', {
        projectId: activeProjectId,
        clientId,
      });
      notify(`已按序派发：${result.item.title}`);
      await Promise.all([loadSnapshot(), onRefresh?.()]);
    } catch (cause) {
      const message = String(cause);
      if (/404|No queued items/i.test(message)) {
        notify('待执行队列为空');
      } else {
        notify(message, 'error');
      }
    } finally {
      setRunningNext(false);
    }
  }, [activeProjectId, clientId, loadSnapshot, notify, onRefresh]);

  const handleUpdateItem = useCallback(async (
    id: string,
    patch: { title?: string; notes?: string | null; draftConfig?: BoardItemRecord['draftConfig'] },
  ) => {
    if (id.startsWith('github-preview:')) return;
    try {
      await window.echora.request<BoardItemRecord>('PATCH', `/board/items/${encodeURIComponent(id)}`, patch);
      await loadSnapshot();
    } catch (cause) {
      notify(String(cause), 'error');
    }
  }, [loadSnapshot, notify]);

  const handleRemoveItem = useCallback(async (item: BoardItemSnapshot, mode: 'archive' | 'delete') => {
    if (item.id.startsWith('github-preview:')) {
      setPreviewItem(null);
      return;
    }
    try {
      const result = await window.echora.request<{ deleted: boolean; archived: boolean }>(
        'DELETE',
        `/board/items/${encodeURIComponent(item.id)}?mode=${mode}`,
      );
      if (selectedItemId === item.id) setSelectedItemId(null);
      notify(mode === 'archive' || result.archived ? `已归档：${item.title}` : `已删除：${item.title}`);
      await loadSnapshot();
    } catch (cause) {
      notify(String(cause), 'error');
    }
  }, [loadSnapshot, notify, selectedItemId]);

  const handleRefreshAndSync = useCallback(() => {
    void Promise.all([
      syncGitHub({ forceReload: true }),
      onRefresh?.(),
    ]);
  }, [onRefresh, syncGitHub]);

  // Minimal keyboard shortcuts: Esc closes drawer/modal, `/` focuses search, Alt+Cmd+T opens create
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.altKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 't') {
        event.preventDefault();
        setCreateModalOpen(true);
        return;
      }

      if (event.key === 'Escape') {
        if (createModalOpen || credentialsModalOpen || mergeTarget) return;
        if (selectedItemId || previewItem) {
          setSelectedItemId(null);
          setPreviewItem(null);
          return;
        }
        if (overlayLens) {
          setOverlayLens(null);
          return;
        }
      }

      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(target?.closest('input, textarea, select, [contenteditable="true"]'));
      if (inEditable || createModalOpen || credentialsModalOpen || mergeTarget) return;

      if (event.key === '/' && !overlayLens) {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [createModalOpen, credentialsModalOpen, mergeTarget, overlayLens, previewItem, selectedItemId]);

  const toolbarHeading = overlayLens === 'worktrees'
    ? '工作树'
    : overlayLens === 'scheduled'
      ? '定时任务'
      : activeProject
        ? activeProject.name
        : '看板总览';

  return (
    <main className="board-page" aria-label="看板">
      <BoardSidebar
        sidebarOpen={sidebarOpen}
        projects={projects}
        activeProjectId={activeProjectId}
        allOpenCount={allOpenCount}
        allHasActivity={allHasActivity}
        projectStats={counts.byProject}
        refreshing={refreshing}
        githubSync={githubSync}
        onSelectProject={projectId => {
          selectProject(projectId);
          setOverlayLens(null);
        }}
        onRefreshAndSync={handleRefreshAndSync}
        onOpenGitHubCredentials={() => setCredentialsModalOpen(true)}
      />

      <div className="resize-handle board-resize-handle" onPointerDown={onResizeSidebar} />

      <section className="board-main" aria-label="看板工作区">
        <header className="board-toolbar">
          <div className="board-toolbar-leading">
            {overlayLens ? (
              <button
                type="button"
                className="board-secondary-btn board-toolbar-back"
                onClick={() => setOverlayLens(null)}
              >
                <Icon name="review-chevron-right" size={12} className="rotate-180" />
                <span>返回看板</span>
              </button>
            ) : null}
            <h1>{toolbarHeading}</h1>
            {!overlayLens ? (
              <span className="board-toolbar-status">
                {projection.queue.length} 待执行 · {projection.active.length} 执行中
              </span>
            ) : null}
            {!overlayLens && (githubSync.syncing || githubSync.syncedCount > 0) ? (
              <span
                className={`board-toolbar-sync-pill ${githubSync.syncing ? 'is-syncing' : ''}`}
                title="GitHub Issue 与 PR 自动同步状态"
              >
                <Icon name="pull-request" size={11} />
                <span>{githubSync.syncing ? '同步中…' : `GitHub ${githubSync.syncedCount}`}</span>
              </span>
            ) : null}
          </div>

          <div className="board-toolbar-actions">
            {!overlayLens ? (
              <>
                <label className="board-toolbar-search">
                  <Icon name="search" size={13} />
                  <input
                    ref={searchInputRef}
                    type="search"
                    aria-label="搜索任务或编号"
                    placeholder="搜索任务或 #编号…"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="board-primary-btn"
                  onClick={() => setCreateModalOpen(true)}
                >
                  <Icon name="pr-plus" size={13} />
                  <span>新建任务</span>
                </button>
              </>
            ) : overlayLens === 'scheduled' ? (
              <button
                type="button"
                className="board-primary-btn"
                onClick={() => setPendingScheduleCreate(true)}
              >
                <Icon name="pr-plus" size={13} />
                <span>新建定时任务</span>
              </button>
            ) : null}
          </div>
        </header>

        <div className="board-workspace">
          {overlayLens === 'worktrees' ? (
            <WorktreesView
              worktrees={worktrees}
              items={visibleItems}
              projects={projects}
              devices={devices}
              clientId={clientId}
              activeProjectId={activeProjectId}
              selectedWorktreePath={activeWorktreePath}
              onSelectWorktreePath={setActiveWorktreePath}
              onRefreshBoard={async () => { await loadSnapshot(); }}
              onOpenSession={onOpenSession}
              onInspectBoardItem={itemId => {
                setOverlayLens(null);
                setPreviewItem(null);
                setSelectedItemId(itemId);
              }}
              onOpenCreateWorktree={() => setCreateModalOpen(true)}
              onNotify={notify}
            />
          ) : overlayLens === 'scheduled' ? (
            <ScheduledView
              schedules={schedules}
              notifications={scheduleNotifications}
              sessions={sessions}
              projects={projects}
              boardItems={visibleItems}
              clientId={clientId}
              device={device}
              initialProjectId={activeProjectId ?? initialProjectId}
              selectedScheduleId={activeScheduleId}
              openEditorRequest={pendingScheduleCreate}
              onConsumeOpenEditorRequest={() => setPendingScheduleCreate(false)}
              onSelectScheduleId={setActiveScheduleId}
              onOpenSession={onOpenSession}
              onInspectBoardItem={itemId => {
                setOverlayLens(null);
                setPreviewItem(null);
                setSelectedItemId(itemId);
              }}
              onRefresh={async () => {
                await Promise.all([loadSnapshot(), onRefresh?.(), onRefreshSchedules?.()]);
              }}
              onMarkNotificationRead={async id => {
                await onMarkScheduleNotificationRead?.(id);
              }}
              onMarkAllNotificationsRead={async () => {
                await onMarkAllScheduleNotificationsRead?.();
              }}
              onNotify={notify}
            />
          ) : (
            <QueueBoardView
              queueItems={projection.queue}
              activeItems={projection.active}
              doneItems={projection.done}
              projects={projects}
              showProjectBadge={activeProjectId === null}
              selectedItemId={selectedItem?.id ?? null}
              dispatchingIds={dispatchingIds}
              runningNext={runningNext}
              onSelectItem={item => {
                setPreviewItem(null);
                setSelectedItemId(item.id);
              }}
              onQuickAdd={handleQuickAdd}
              onReorderQueue={handleReorderQueue}
              onDispatchItem={handleDispatchItem}
              onRunNext={handleRunNext}
              onOpenSession={onOpenSession}
              onStopTask={onStopTask}
            />
          )}

          {!overlayLens && selectedItem ? (
            <TaskDetailDrawer
              key={selectedItem.id}
              item={selectedItem}
              queueRank={selectedQueueRank}
              queueLength={projection.queue.length}
              projects={projects}
              dispatching={dispatchingIds.has(selectedItem.id)}
              onClose={() => {
                setSelectedItemId(null);
                setPreviewItem(null);
              }}
              onUpdateItem={handleUpdateItem}
              onMoveInQueue={handleMoveInQueue}
              onDispatch={handleDispatchItem}
              onOpenSession={onOpenSession}
              onStopTask={onStopTask}
              onArchive={item => handleRemoveItem(item, 'archive')}
              onDelete={item => handleRemoveItem(item, 'delete')}
              onOpenMerge={item => setMergeTarget(item)}
              onOpenGitHubCredentials={() => setCredentialsModalOpen(true)}
            />
          ) : null}
        </div>
      </section>

      {createModalOpen ? (
        <CreateTaskModal
          projects={projects}
          defaultProjectId={activeProjectId ?? initialProjectId}
          clientId={clientId}
          onClose={() => setCreateModalOpen(false)}
          onCreated={(item, dispatched) => {
            setCreateModalOpen(false);
            setPreviewItem(null);
            setSelectedItemId(item.id);
            notify(dispatched ? `已交给 Agent：${item.title}` : `已加入队列：${item.title}`);
            void Promise.all([loadSnapshot(), onRefresh?.()]);
          }}
        />
      ) : null}

      {credentialsModalOpen ? (
        <GitHubCredentialsModal
          cwd={credentialsCwd}
          onClose={() => setCredentialsModalOpen(false)}
          onSaved={() => {
            void syncGitHub({ forceReload: true });
          }}
        />
      ) : null}

      {mergeTarget ? (
        <MergeAndCleanupDialog
          item={mergeTarget}
          repoPath={mergeTarget.worktree?.repoRoot
            ?? projects.find(project => project.id === resolveItemProjectId(mergeTarget, projects))?.path
            ?? mergeTarget.session?.cwd
            ?? null}
          onClose={() => setMergeTarget(null)}
          onCompleted={async () => {
            await Promise.all([loadSnapshot(), onRefresh?.()]);
          }}
          onNotify={notify}
        />
      ) : null}

      {toast ? (
        <div className={`board-toast ${toast.tone}`} role="status">
          <span className="board-toast-text">{toast.title}</span>
          <button type="button" className="board-icon-btn" aria-label="关闭提示" onClick={() => setToast(null)}>
            <Icon name="close-dialog" size={12} />
          </button>
        </div>
      ) : null}
    </main>
  );
}
