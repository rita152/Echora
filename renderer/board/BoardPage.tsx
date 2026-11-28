import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  BoardColumn,
  BoardItemRecord,
  BoardItemSnapshot,
  RemoteDeviceSummary,
  ScheduledNotificationRecord,
  ScheduledTaskRecord,
  SessionRecord,
  WorktreeSummary,
} from '../../desktop/contracts.js';
import { Icon } from '../Icon.js';
import type { SidebarProject } from '../sidebar-state.js';
import { BoardInspector } from './inspector/BoardInspector.js';
import { BoardSidebar, type BoardCreateModeChoice } from './BoardSidebar.js';
import { migrateLegacyBoardStorage } from './board-migration.js';
import {
  BOARD_INSPECTOR_TABS,
  filterBoardItems,
  readBoardPreferences,
  resolveItemProjectId,
  saveBoardPreferences,
  summarizeBoardCounts,
  type BoardInspectorTab,
  type BoardLens,
  type BoardPreferences,
  type BoardRouteTarget,
  type CodeReviewChatHandoff,
} from './board-model.js';
import { MergeAndCleanupDialog } from './modals/MergeAndCleanupDialog.js';
import { UnifiedCreateModal } from './modals/UnifiedCreateModal.js';
import { CodeReviewView } from './views/CodeReviewView.js';
import { KanbanView } from './views/KanbanView.js';
import { ListView } from './views/ListView.js';
import { ScheduledView } from './views/ScheduledView.js';
import { WorktreesView } from './views/WorktreesView.js';
import './board.css';

export interface BoardPageProps {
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
  onOpenChatDraft(draft: CodeReviewChatHandoff | { projectId: string | null; title: string; text: string; images: [] }): Promise<void>;
  onStopTask?(taskId: string): Promise<void>;
  onArchiveSession?(sessionId: string): Promise<void>;
  onRefresh?(): Promise<void>;
  onRefreshSchedules?(): Promise<void>;
  onMarkScheduleNotificationRead?(id: string): Promise<void>;
  onMarkAllScheduleNotificationsRead?(): Promise<void>;
  onAttentionCountChange?(count: number): void;
}

interface ContextMenuState {
  item: BoardItemSnapshot;
  x: number;
  y: number;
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
  onOpenChatDraft,
  onStopTask,
  onArchiveSession,
  onRefresh,
  onRefreshSchedules,
  onMarkScheduleNotificationRead,
  onMarkAllScheduleNotificationsRead,
  onAttentionCountChange,
}: BoardPageProps) {
  const [preferences, setPreferences] = useState<BoardPreferences>(() =>
    readBoardPreferences(localStorage, initialProjectId),
  );
  const [items, setItems] = useState<BoardItemSnapshot[]>([]);
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeSummary[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<BoardInspectorTab>('overview');
  const [editingListId, setEditingListId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [createMode, setCreateMode] = useState<BoardCreateModeChoice | null>(null);
  const [createDraftDefault, setCreateDraftDefault] = useState(false);
  const [mergeTarget, setMergeTarget] = useState<BoardItemSnapshot | null>(null);
  const [toast, setToast] = useState<{ title: string; tone: 'info' | 'error' } | null>(null);

  const [pendingScheduleCreate, setPendingScheduleCreate] = useState(false);
  const [activeReviewTarget, setActiveReviewTarget] = useState<BoardRouteTarget['reviewTarget']>(null);
  const [activeWorktreePath, setActiveWorktreePath] = useState<string | null>(null);
  const [activeScheduleId, setActiveScheduleId] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const snapshotRequestRef = useRef(0);

  const repoPaths = useMemo(
    () => projects.filter(p => p.hasSources).map(p => p.path),
    [projects],
  );
  const repoPathsKey = repoPaths.join('\n');

  const notify = useCallback((title: string, tone: 'info' | 'error' = 'info') => {
    setToast({ title, tone });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(t);
  }, [toast]);

  const updatePreferences = useCallback((patch: Partial<BoardPreferences>) => {
    setPreferences(curr => {
      const next = { ...curr, ...patch };
      saveBoardPreferences(localStorage, next);
      return next;
    });
  }, []);

  const loadSnapshot = useCallback(async () => {
    if (!window.echora?.request) return;
    const requestId = ++snapshotRequestRef.current;
    setRefreshing(true);
    try {
      const params = new URLSearchParams();
      if (repoPathsKey) params.set('repoPaths', repoPathsKey);
      const [snapshotList, devList, wtList] = await Promise.all([
        window.echora.request<BoardItemSnapshot[]>('GET', `/board/snapshot?${params.toString()}`),
        window.echora.listDevices?.().catch(() => []) ?? Promise.resolve([]),
        window.echora.listAllWorktrees?.(repoPaths).catch(() => []) ?? Promise.resolve([]),
      ]);
      if (requestId !== snapshotRequestRef.current) return;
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
    } catch (cause) {
      if (requestId === snapshotRequestRef.current) notify(String(cause), 'error');
    } finally {
      if (requestId === snapshotRequestRef.current) setRefreshing(false);
    }
  }, [device.defaultWorktreeRoot, device.id, device.name, device.platform, notify, repoPaths, repoPathsKey]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void loadSnapshot();
    }, 150);
  }, [loadSnapshot]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        await migrateLegacyBoardStorage(localStorage);
      } catch {
        // Retry on next launch if backend wasn't ready
      }
      if (active) await loadSnapshot();
    })();
    return () => { active = false; };
  }, [loadSnapshot]);

  useEffect(() => {
    if (!window.echora?.subscribeBoard) return;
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

  useEffect(() => {
    if (!routeTarget) return;
    updatePreferences({
      ...(routeTarget.lens ? { lens: routeTarget.lens } : {}),
      ...(routeTarget.projectId !== undefined ? { activeProjectId: routeTarget.projectId } : {}),
    });
    if (routeTarget.reviewTarget !== undefined) setActiveReviewTarget(routeTarget.reviewTarget);
    if (routeTarget.scheduleId !== undefined) setActiveScheduleId(routeTarget.scheduleId);
    onConsumeRouteTarget();
  }, [onConsumeRouteTarget, routeTarget, updatePreferences]);

  const archivedSessionIdSet = useMemo(
    () => new Set(archivedSessionIds ?? []),
    [archivedSessionIds],
  );
  const visibleItems = useMemo(
    () => items.filter(item => !item.sessionId || !archivedSessionIdSet.has(item.sessionId)),
    [archivedSessionIdSet, items],
  );

  const filteredItems = useMemo(() => filterBoardItems(visibleItems, {
    projectId: preferences.activeProjectId,
    deviceId: preferences.deviceFilter,
    quickFilter: preferences.quickFilter,
    needsReviewOnly: preferences.needsReviewOnly,
    searchQuery: preferences.searchQuery,
    projects,
  }), [
    visibleItems,
    preferences.activeProjectId,
    preferences.deviceFilter,
    preferences.needsReviewOnly,
    preferences.quickFilter,
    preferences.searchQuery,
    projects,
  ]);

  const counts = useMemo(
    () => summarizeBoardCounts(visibleItems, projects, worktrees, schedules, scheduleNotifications),
    [visibleItems, projects, worktrees, schedules, scheduleNotifications],
  );

  useEffect(() => {
    onAttentionCountChange?.(counts.needsYou);
  }, [counts.needsYou, onAttentionCountChange]);

  useEffect(() => {
    if (
      preferences.deviceFilter !== 'all'
      && devices.length > 0
      && !devices.some(device => device.id === preferences.deviceFilter)
    ) {
      updatePreferences({ deviceFilter: 'all' });
    }
  }, [devices, preferences.deviceFilter, updatePreferences]);

  const selectedItem = useMemo(
    () => (selectedItemId ? visibleItems.find(i => i.id === selectedItemId) ?? null : null),
    [selectedItemId, visibleItems],
  );

  async function updateBoardItem(id: string, patch: Record<string, unknown>): Promise<boolean> {
    try {
      await window.echora.request<BoardItemRecord>('PATCH', `/board/items/${encodeURIComponent(id)}`, patch);
      await loadSnapshot();
      return true;
    } catch (cause) {
      notify(String(cause), 'error');
      return false;
    }
  }

  async function dispatchItem(item: BoardItemSnapshot) {
    const resolvedProjectId = resolveItemProjectId(item, projects);
    const project = projects.find(p => p.id === resolvedProjectId) ?? null;
    const cwd = item.worktree?.path ?? item.session?.cwd ?? project?.path ?? '';
    const targetDeviceId = item.draftConfig?.deviceId ?? 'local';
    if (targetDeviceId !== 'local') {
      notify('远程设备派发尚未接入统一看板，请先在首页选择该设备创建会话。', 'error');
      return;
    }
    try {
      await window.echora.dispatchBoardItem(item.id, {
        clientId,
        title: item.title,
        ...(cwd ? { cwd } : {}),
        projectId: resolvedProjectId,
        prompt: item.draftConfig?.prompt || item.notes || item.title,
        environment: item.draftConfig?.environment ?? 'local',
        deviceId: targetDeviceId,
      });
    } catch (cause) {
      notify(String(cause), 'error');
      return;
    }
    notify(`已派发执行：${item.title}`);
    await Promise.all([loadSnapshot(), onRefresh?.()]);
  }

  async function moveToColumn(item: BoardItemSnapshot, column: BoardColumn) {
    const updated = await updateBoardItem(item.id, {
      columnOverride: column,
      completedAt: column === 'done' ? new Date().toISOString() : null,
    });
    if (!updated) return;
    notify(column === 'done' ? `已完成：${item.title}` : `已移至${column}`);
  }

  async function removeItem(item: BoardItemSnapshot, mode: 'archive' | 'delete') {
    let result: { deleted: boolean; archived: boolean };
    try {
      result = await window.echora.request<{ deleted: boolean; archived: boolean }>(
        'DELETE',
        `/board/items/${encodeURIComponent(item.id)}?mode=${mode}`,
      );
    } catch (cause) {
      notify(String(cause), 'error');
      return;
    }
    if (selectedItemId === item.id) setSelectedItemId(null);
    notify(
      mode === 'archive' || result.archived
        ? `已归档：${item.title}`
        : `已删除：${item.title}`,
    );
    await loadSnapshot();
  }

  async function copyText(text: string, label: string) {
    if (!text) return;
    await navigator.clipboard?.writeText(text).catch(() => {});
    notify(`已复制${label}`);
  }

  useEffect(() => {
    if (!contextMenu) return;
    const close = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest('.board-popup-menu')) setContextMenu(null);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [contextMenu]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.altKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 't') {
        event.preventDefault();
        setCreateDraftDefault(false);
        setCreateMode('task');
        return;
      }

      if (event.key === 'Escape') {
        if (contextMenu) { setContextMenu(null); return; }
        if (createMode || mergeTarget) return;
        if (selectedItemId) { setSelectedItemId(null); return; }
      }

      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && selectedItem?.column === 'draft') {
        event.preventDefault();
        void dispatchItem(selectedItem);
        return;
      }

      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(target?.closest('input, textarea, select, [contenteditable="true"]'));
      if (inEditable || createMode || mergeTarget) return;

      const lensByDigit: Record<string, BoardLens> = {
        '1': 'kanban',
        '2': 'list',
        '3': 'review',
        '4': 'worktrees',
        '5': 'scheduled',
      };
      if (!event.metaKey && !event.ctrlKey && !event.altKey && lensByDigit[event.key]) {
        event.preventDefault();
        updatePreferences({ lens: lensByDigit[event.key]! });
        return;
      }
      if (event.key === '/') {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if ((event.key === 'j' || event.key === 'k') && filteredItems.length > 0) {
        event.preventDefault();
        const idx = selectedItemId ? filteredItems.findIndex(i => i.id === selectedItemId) : -1;
        const delta = event.key === 'j' ? 1 : -1;
        const nextIdx = idx < 0 ? 0 : (idx + delta + filteredItems.length) % filteredItems.length;
        setSelectedItemId(filteredItems[nextIdx]!.id);
        return;
      }
      if ((event.key === '[' || event.key === ']') && selectedItemId) {
        event.preventDefault();
        const tabIds = BOARD_INSPECTOR_TABS.map(t => t.id);
        const curIdx = tabIds.indexOf(inspectorTab);
        const nextIdx = (curIdx + (event.key === ']' ? 1 : -1) + tabIds.length) % tabIds.length;
        setInspectorTab(tabIds[nextIdx]!);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [contextMenu, createMode, filteredItems, inspectorTab, mergeTarget, selectedItem, selectedItemId, updatePreferences]);

  const activeProject = preferences.activeProjectId
    ? projects.find(p => p.id === preferences.activeProjectId) ?? null
    : null;

  const lensTitles: Record<BoardLens, string> = {
    kanban: activeProject ? activeProject.name : '看板总览',
    list: activeProject ? `${activeProject.name} · 列表` : '任务列表',
    review: '代码审查与 PR',
    worktrees: '工作树与并行调度',
    scheduled: '定时任务',
  };

  function openContextMenuFor(item: BoardItemSnapshot, event: MouseEvent) {
    event.preventDefault();
    setContextMenu({
      item,
      x: Math.min(event.clientX, window.innerWidth - 216),
      y: Math.min(event.clientY, window.innerHeight - 320),
    });
  }

  return (
    <main className="board-page" aria-label="统一看板">
      <BoardSidebar
        sidebarOpen={sidebarOpen}
        projects={projects}
        devices={devices}
        preferences={preferences}
        counts={counts}
        refreshing={refreshing}
        onRefresh={() => {
          void Promise.all([loadSnapshot(), onRefresh?.()]);
        }}
        onOpenCreate={choice => {
          if (choice === 'schedule') {
            updatePreferences({ lens: 'scheduled' });
            setPendingScheduleCreate(true);
            return;
          }
          setCreateDraftDefault(false);
          setCreateMode(choice);
        }}
        onUpdatePreferences={updatePreferences}
      />

      <div className="resize-handle board-resize-handle" onPointerDown={onResizeSidebar} />

      <section className="board-main" aria-label="看板工作区">
        <header className="board-toolbar">
          <div className="board-toolbar-leading">
            {activeProject && preferences.lens === 'kanban' ? (
              <button
                type="button"
                className="board-icon-btn"
                aria-label="返回全部项目"
                onClick={() => updatePreferences({ activeProjectId: null })}
              >
                <Icon name="review-chevron-right" size={14} className="rotate-180" />
              </button>
            ) : null}
            <h1>{lensTitles[preferences.lens]}</h1>
            {preferences.lens === 'kanban' || preferences.lens === 'list' ? (
              <span className="board-toolbar-count">{filteredItems.length} 项</span>
            ) : null}
          </div>
          <div className="board-toolbar-actions">
            <button
              type="button"
              className="board-primary-btn"
              onClick={() => {
                if (preferences.lens === 'scheduled') {
                  setPendingScheduleCreate(true);
                } else {
                  setCreateDraftDefault(false);
                  setCreateMode(preferences.lens === 'worktrees' ? 'worktree' : 'task');
                }
              }}
            >
              <Icon name="pr-plus" size={13} />
              <span>{preferences.lens === 'scheduled' ? '新建定时任务' : '新建'}</span>
            </button>
          </div>
        </header>

        <div className="board-workspace">
          {preferences.lens === 'kanban' ? (
            <KanbanView
              items={filteredItems}
              projects={projects}
              activeProjectId={preferences.activeProjectId}
              boardMode={preferences.boardMode}
              globalLayout={preferences.globalLayout}
              needsReviewOnly={preferences.needsReviewOnly}
              doneExpanded={preferences.doneExpanded}
              revealReviewFold={preferences.revealReviewFold}
              searchQuery={preferences.searchQuery}
              searchInputRef={searchInputRef}
              selectedItemId={selectedItemId}
              onSearchChange={searchQuery => updatePreferences({ searchQuery })}
              onBoardModeChange={boardMode => updatePreferences({ boardMode })}
              onGlobalLayoutChange={globalLayout => updatePreferences({ globalLayout })}
              onToggleNeedsReview={() => updatePreferences({ needsReviewOnly: !preferences.needsReviewOnly })}
              onToggleDoneExpanded={() => updatePreferences({ doneExpanded: !preferences.doneExpanded })}
              onToggleReviewFold={() => updatePreferences({ revealReviewFold: !preferences.revealReviewFold })}
              onSelectProject={projectId => updatePreferences({ activeProjectId: projectId })}
              onSelectItem={id => {
                setSelectedItemId(id);
              }}
              onDoubleClickItem={item => {
                if (item.sessionId) onOpenSession(item.sessionId);
                else setSelectedItemId(item.id);
              }}
              onContextMenu={openContextMenuFor}
              onNewDraft={projId => {
                if (projId !== undefined) updatePreferences({ activeProjectId: projId });
                setCreateDraftDefault(true);
                setCreateMode('task');
              }}
              onDispatchItem={dispatchItem}
              onMoveToColumn={moveToColumn}
              onReorderDrafts={async orderedIds => {
                const entries = orderedIds.map((id, idx) => ({ id, sortOrder: idx + 1 }));
                try {
                  await window.echora.request('POST', '/board/items/reorder', { entries });
                  await loadSnapshot();
                } catch (cause) {
                  notify(String(cause), 'error');
                }
              }}
              onNotify={notify}
            />
          ) : preferences.lens === 'list' ? (
            <ListView
              items={filteredItems}
              projects={projects}
              doneExpanded={preferences.doneExpanded}
              searchQuery={preferences.searchQuery}
              searchInputRef={searchInputRef}
              selectedItemId={selectedItemId}
              editingId={editingListId}
              onSearchChange={searchQuery => updatePreferences({ searchQuery })}
              onToggleDoneExpanded={() => updatePreferences({ doneExpanded: !preferences.doneExpanded })}
              onSelectItem={id => setSelectedItemId(id)}
              onDoubleClickItem={item => {
                if (item.sessionId) onOpenSession(item.sessionId);
                else setSelectedItemId(item.id);
              }}
              onContextMenu={openContextMenuFor}
              onBeginRename={setEditingListId}
              onFinishRename={(id, title) => {
                setEditingListId(null);
                void updateBoardItem(id, { title });
              }}
              onCancelRename={() => setEditingListId(null)}
              onToggleDone={item => {
                const nextCol = item.column === 'done' ? null : 'done';
                void updateBoardItem(item.id, {
                  columnOverride: nextCol,
                  completedAt: nextCol === 'done' ? new Date().toISOString() : null,
                });
              }}
              onQuickAdd={async (title, openInspector) => {
                try {
                  const created = await window.echora.request<BoardItemRecord>('POST', '/board/items', {
                    projectId: preferences.activeProjectId,
                    title,
                    draftConfig: { prompt: title },
                  });
                  await loadSnapshot();
                  if (openInspector) {
                    setInspectorTab('overview');
                    setSelectedItemId(created.id);
                  }
                } catch (cause) {
                  notify(String(cause), 'error');
                }
              }}
              onBatchAction={async (ids, action) => {
                try {
                  for (const id of ids) {
                    if (action === 'done') {
                      await window.echora.request('PATCH', `/board/items/${encodeURIComponent(id)}`, {
                        columnOverride: 'done',
                        completedAt: new Date().toISOString(),
                      });
                    } else {
                      await window.echora.request(
                        'DELETE',
                        `/board/items/${encodeURIComponent(id)}?mode=${action}`,
                      );
                    }
                  }
                  if (selectedItemId && ids.includes(selectedItemId)) setSelectedItemId(null);
                  notify(`已批量处理 ${ids.length} 个任务`);
                  await loadSnapshot();
                } catch (cause) {
                  notify(String(cause), 'error');
                }
              }}
            />
          ) : preferences.lens === 'review' ? (
            <CodeReviewView
              items={visibleItems}
              worktrees={worktrees}
              projects={projects}
              activeProjectId={preferences.activeProjectId}
              requestedReviewTarget={activeReviewTarget}
              onClearRequestedReview={() => setActiveReviewTarget(null)}
              onRefreshBoard={loadSnapshot}
              onOpenSession={onOpenSession}
              onOpenChatDraft={onOpenChatDraft}
              onInspectBoardItem={(itemId, tab) => {
                setSelectedItemId(itemId);
                if (tab) setInspectorTab(tab);
              }}
              onOpenLens={(lens, opts) => {
                updatePreferences({ lens });
                if (opts?.worktreePath !== undefined) setActiveWorktreePath(opts.worktreePath);
              }}
              onNotify={notify}
            />
          ) : preferences.lens === 'worktrees' ? (
            <WorktreesView
              worktrees={worktrees}
              items={visibleItems}
              projects={projects}
              devices={devices}
              clientId={clientId}
              activeProjectId={preferences.activeProjectId}
              deviceFilter={preferences.deviceFilter}
              selectedWorktreePath={activeWorktreePath}
              onSelectWorktreePath={setActiveWorktreePath}
              onRefreshBoard={loadSnapshot}
              onOpenSession={onOpenSession}
              onInspectBoardItem={(itemId, tab) => {
                setSelectedItemId(itemId);
                if (tab) setInspectorTab(tab);
              }}
              onOpenCreateWorktree={() => {
                setCreateDraftDefault(false);
                setCreateMode('worktree');
              }}
              onNotify={notify}
            />
          ) : (
            <ScheduledView
              schedules={schedules}
              notifications={scheduleNotifications}
              sessions={sessions}
              projects={projects}
              boardItems={visibleItems}
              clientId={clientId}
              device={device}
              initialProjectId={preferences.activeProjectId ?? initialProjectId}
              selectedScheduleId={activeScheduleId}
              openEditorRequest={pendingScheduleCreate}
              onConsumeOpenEditorRequest={() => setPendingScheduleCreate(false)}
              onSelectScheduleId={setActiveScheduleId}
              onOpenSession={onOpenSession}
              onInspectBoardItem={(itemId, tab) => {
                setSelectedItemId(itemId);
                if (tab) setInspectorTab(tab);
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
          )}

          {selectedItem ? (
            <BoardInspector
              key={selectedItem.id}
              item={selectedItem}
              activeTab={inspectorTab}
              projects={projects}
              devices={devices}
              schedules={schedules}
              clientId={clientId}
              onSelectTab={setInspectorTab}
              onClose={() => setSelectedItemId(null)}
              onUpdateItem={updateBoardItem}
              onDeleteItem={item => void removeItem(item, 'delete')}
              onDispatchItem={dispatchItem}
              onStopTask={onStopTask}
              onOpenSession={onOpenSession}
              onOpenChatDraft={onOpenChatDraft}
              onOpenLens={(lens, opts) => {
                updatePreferences({ lens });
                if (opts?.worktreePath !== undefined) setActiveWorktreePath(opts.worktreePath);
                if (opts?.reviewTarget !== undefined) setActiveReviewTarget(opts.reviewTarget);
              }}
              onOpenMergeDialog={() => setMergeTarget(selectedItem)}
              onRefreshBoard={loadSnapshot}
              onCopyText={(text, label) => void copyText(text, label)}
              onToggleRetention={async (path, retained, devId) => {
                await window.echora.request(
                  'PATCH',
                  '/worktrees/retention',
                  { path, retained },
                  devId === 'local' ? undefined : devId,
                );
                notify(retained ? '已标记长期保留该工作树' : '已取消保留标记');
                await loadSnapshot();
              }}
              onNotify={notify}
            />
          ) : null}
        </div>
      </section>

      {contextMenu ? (
        <div
          className="board-popup-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          {contextMenu.item.sessionId ? (
            <button type="button" role="menuitem" onClick={() => {
              onOpenSession(contextMenu.item.sessionId!);
              setContextMenu(null);
            }}>
              <Icon name="goal-summary" size={13} />
              <span>打开完整对话</span>
            </button>
          ) : null}
          {contextMenu.item.column === 'draft' ? (
            <button type="button" role="menuitem" onClick={() => {
              const target = contextMenu.item;
              setContextMenu(null);
              void dispatchItem(target);
            }}>
              <Icon name="review-send" size={13} />
              <span>立即派发执行</span>
            </button>
          ) : null}
          <button type="button" role="menuitem" onClick={() => {
            setSelectedItemId(contextMenu.item.id);
            setInspectorTab('changes');
            setContextMenu(null);
          }}>
            <Icon name="activity" size={13} />
            <span>审查代码变更</span>
          </button>
          <button type="button" role="menuitem" onClick={() => {
            void updateBoardItem(contextMenu.item.id, { pinned: !contextMenu.item.pinned });
            setContextMenu(null);
          }}>
            <Icon name={contextMenu.item.pinned ? 'review-pin-filled' : 'review-pin'} size={13} />
            <span>{contextMenu.item.pinned ? '取消置顶' : '置顶'}</span>
          </button>
          <button type="button" role="menuitem" onClick={() => {
            const nextDone = contextMenu.item.column !== 'done';
            void updateBoardItem(contextMenu.item.id, {
              columnOverride: nextDone ? 'done' : null,
              completedAt: nextDone ? new Date().toISOString() : null,
            });
            setContextMenu(null);
          }}>
            <Icon name="check" size={13} />
            <span>{contextMenu.item.column === 'done' ? '恢复进行/待办' : '标记已完成'}</span>
          </button>
          {preferences.lens === 'list' ? (
            <button type="button" role="menuitem" onClick={() => {
              setEditingListId(contextMenu.item.id);
              setContextMenu(null);
            }}>
              <Icon name="pr-menu-edit" size={13} />
              <span>重命名</span>
            </button>
          ) : null}
          {contextMenu.item.worktree?.path || contextMenu.item.session?.cwd ? (
            <button type="button" role="menuitem" onClick={() => {
              void copyText(contextMenu.item.worktree?.path ?? contextMenu.item.session?.cwd ?? '', '工作路径');
              setContextMenu(null);
            }}>
              <Icon name="pr-copy-path" size={13} />
              <span>复制路径</span>
            </button>
          ) : null}
          {contextMenu.item.sessionId && onArchiveSession ? (
            <button type="button" role="menuitem" onClick={() => {
              void onArchiveSession(contextMenu.item.sessionId!);
              void removeItem(contextMenu.item, 'archive');
              setContextMenu(null);
            }}>
              <Icon name="archive" size={13} />
              <span>归档会话与卡片</span>
            </button>
          ) : (
            <button type="button" role="menuitem" onClick={() => {
              void removeItem(contextMenu.item, 'archive');
              setContextMenu(null);
            }}>
              <Icon name="archive" size={13} />
              <span>归档卡片</span>
            </button>
          )}
          <div className="board-popup-separator" />
          <button type="button" role="menuitem" className="danger" onClick={() => {
            void removeItem(contextMenu.item, 'delete');
            setContextMenu(null);
          }}>
            <Icon name="pr-menu-delete" size={13} />
            <span>删除</span>
          </button>
        </div>
      ) : null}

      {createMode ? (
        <UnifiedCreateModal
          initialMode={createMode}
          projects={projects}
          devices={devices}
          initialProjectId={preferences.activeProjectId ?? initialProjectId}
          initialSendAsDraft={createDraftDefault}
          clientId={clientId}
          onClose={() => setCreateMode(null)}
          onCreatedBoardItem={async (itemId, opts) => {
            await Promise.all([loadSnapshot(), onRefresh?.()]);
            if (opts?.openWorktreePath) {
              setActiveWorktreePath(opts.openWorktreePath);
              updatePreferences({ lens: 'worktrees' });
            } else if (itemId) {
              setSelectedItemId(itemId);
            }
          }}
          onOpenScheduleCreate={() => {
            updatePreferences({ lens: 'scheduled' });
            setPendingScheduleCreate(true);
          }}
          onNotify={notify}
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
          <span style={{ flex: 1, fontSize: 12 }}>{toast.title}</span>
          <button type="button" className="board-icon-btn" aria-label="关闭提示" onClick={() => setToast(null)}>
            <Icon name="close-dialog" size={12} />
          </button>
        </div>
      ) : null}
    </main>
  );
}
