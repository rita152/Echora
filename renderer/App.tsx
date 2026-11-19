import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronDown,
  CircleAlert,
  FolderOpen,
  LoaderCircle,
  MessageSquare,
  Plus,
  X,
} from 'lucide-react';
import type { DesktopBootstrap } from '../desktop/contracts.js';
import type { SessionRecord, TaskSummary } from '../src/domain.js';
import { Composer } from './Composer';
import { ComposerModels, type ComposerModelPreference } from './composer-model';
import { Conversation } from './Conversation';
import { abortPendingTasks, checkedPromptWithReferences, isPending, submitSessionCommand, type FileReference } from './model';
import { CustomPage, SettingsPage, TasksPage } from './Pages';
import { SidePanel, type PanelTab } from './SidePanel';
import { useSession } from './use-session';
import { Icon } from './Icon';
import type { ThemeMode } from './theme';
import { SidebarProjects } from './SidebarProjects';
import { ChatSearch, type ChatSearchMode } from './ChatSearch';
import { SidebarSettings } from './SidebarSettings';
import { SidebarTooltipLayer } from './SidebarTooltip';
import { PullRequestsPage } from './PullRequestsPage';
import { assignSidebarSession, deriveSidebar, defaultSidebarPreferences, loadSidebarPreferences, moveSidebarItem, reconcileSidebarProjects, saveSidebarPreferences, sidebarProjectName, type SidebarPreferences, type SidebarProject } from './sidebar-state';

type Page = 'chat' | 'tasks' | 'custom' | 'pullRequests' | 'settings';
type NavigationLocation = { page: 'chat'; sessionId: string }
  | { page: 'chat'; sessionId: null; projectId: string | null; sectionId: string | null; cwd: string }
  | { page: 'tasks' | 'custom' | 'pullRequests' };

function sameNavigationLocation(left: NavigationLocation | undefined, right: NavigationLocation): boolean {
  if (!left || left.page !== right.page) return false;
  if (left.page !== 'chat' || right.page !== 'chat') return true;
  if (left.sessionId !== null || right.sessionId !== null) return left.sessionId === right.sessionId;
  return left.projectId === right.projectId && left.sectionId === right.sectionId && left.cwd === right.cwd;
}
export function App() {
  const [bootstrap, setBootstrap] = useState<DesktopBootstrap | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const knownSessionIds = useRef(new Set<string>());
  const sessionRefreshSequence = useRef(0);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [sidebarPreferences, setSidebarPreferences] = useState(defaultSidebarPreferences);
  const latestSidebar = useRef(sidebarPreferences);
  const [sidebarOverlayOpen, setSidebarOverlayOpen] = useState(false);
  const [archivedSidebarOpen, setArchivedSidebarOpen] = useState(false);
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const [draftSectionId, setDraftSectionId] = useState<string | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const [createProjectRequest, setCreateProjectRequest] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [page, setPage] = useState<Page>('chat');
  const [navigation, setNavigation] = useState<{ entries: NavigationLocation[]; index: number }>({ entries: [], index: -1 });
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [sidebar, setSidebar] = useState(true);
  const [environmentDefaultOpen, setEnvironmentDefaultOpen] = useState(
    () => localStorage.getItem('echora.environmentDefaultOpen') === 'true',
  );
  const [rightPanel, setRightPanel] = useState(environmentDefaultOpen);
  const [panelTab, setPanelTab] = useState<PanelTab>('browser');
  const [panelTabRequest, setPanelTabRequest] = useState<{ tab: PanelTab; id: number } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchMode, setSearchMode] = useState<ChatSearchMode>('chats');
  const [requestedFile, setRequestedFile] = useState<{ sessionId: string; path: string; kind: 'file' | 'directory'; requestId: number } | null>(null);
  const [draftFile, setDraftFile] = useState<{ cwd: string; path: string; kind: 'file' | 'directory'; requestId: number } | null>(null);
  const fileRequestSequence = useRef(0);
  const pendingHomeSession = useRef<{ signature: string; session: SessionRecord } | null>(null);
  const [projectDraftCwd, setProjectDraftCwd] = useState('');
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('echora.theme');
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  });
  useEffect(() => {
    const system = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      document.documentElement.dataset.theme =
        theme === 'system' ? (system.matches ? 'dark' : 'light') : theme;
      if (window.echora)
        void window.echora.setTheme(theme).catch((cause) => setError(String(cause)));
    };
    localStorage.setItem('echora.theme', theme);
    apply();
    system.addEventListener('change', apply);
    return () => system.removeEventListener('change', apply);
  }, [theme]);
  const [newSession, setNewSession] = useState<{ cwd: string; projectId: string | null } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const selected = sessions.find((session) => session.id === selectedId) ?? null;
  useEffect(() => {
    const saved = localStorage.getItem(`echora.panel-open.${selectedId ?? 'draft'}`);
    setRightPanel(saved === null ? environmentDefaultOpen : saved === 'true');
    setPanelTab('browser');
  }, [selectedId]);
  const sidebarView = useMemo(() => deriveSidebar(sessions, sidebarPreferences), [sessions, sidebarPreferences]);
  const draftProject = sidebarPreferences.projects.find(project => project.id === draftProjectId);
  const draftDirectory = draftProject ? projectDraftCwd : sidebarPreferences.recentDirectory ?? '';
  const workspaceCwd = draftDirectory || bootstrap?.homeDirectory || '';
  const draftWorkspaceName = draftProject?.name ?? sidebarProjectName(draftDirectory);
  const searchSessions = useMemo(() => [...sidebarView.pinned, ...sessions
    .filter(session => session.kind === 'orchestrator' && !sidebarPreferences.pinned.includes(session.id) && !sidebarPreferences.archived.includes(session.id))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))], [sidebarView.pinned, sessions, sidebarPreferences]);
  const feed = useSession(selectedId);
  const busy = feed.tasks.some(isPending);
  const previousTaskStatuses = useRef(new Map<string, TaskSummary['status']>());
  useEffect(() => {
    const completed = tasks.filter(task => task.status === 'completed'
      && ['queued', 'running'].includes(previousTaskStatuses.current.get(task.id) ?? '')
      && task.sessionId !== selectedId && sessions.some(session => session.id === task.sessionId && session.kind === 'orchestrator'));
    previousTaskStatuses.current = new Map(tasks.map(task => [task.id, task.status]));
    if (completed.length) updateSidebar({ ...sidebarPreferences,
      unread: [...new Set([...sidebarPreferences.unread, ...completed.map(task => task.sessionId)])],
    });
  }, [tasks, selectedId, sessions, sidebarPreferences]);
  useEffect(() => {
    if (starting || page === 'settings') return;
    const location: NavigationLocation = page !== 'chat' ? { page } : selectedId ? { page, sessionId: selectedId }
      : { page, sessionId: null, projectId: draftProjectId, sectionId: draftSectionId, cwd: projectDraftCwd };
    setNavigation(current => {
      const active = current.entries[current.index];
      if (sameNavigationLocation(active, location)) return current;
      const entries = [...current.entries.slice(0, current.index + 1), location];
      return { entries, index: entries.length - 1 };
    });
  }, [starting, page, selectedId, draftProjectId, draftSectionId, projectDraftCwd]);
  const validLocation = (location: NavigationLocation) => location.page !== 'chat' || (location.sessionId === null
    ? !location.projectId || sidebarPreferences.projects.some(project => project.id === location.projectId)
    : sessions.some(session => session.id === location.sessionId));
  const backIndex = navigation.entries.slice(0, navigation.index).findLastIndex(validLocation);
  const nextOffset = navigation.entries.slice(navigation.index + 1).findIndex(validLocation);
  const forwardIndex = nextOffset === -1 ? -1 : navigation.index + 1 + nextOffset;
  function restoreLocation(location: NavigationLocation) {
    if (location.page === 'chat') {
      if (location.sessionId !== null) openSession(location.sessionId);
      else {
        setRequestedFile(null); setSelectedId(null); setPage('chat');
        setDraftProjectId(location.projectId); setDraftSectionId(location.sectionId); setProjectDraftCwd(location.cwd);
      }
    } else setPage(location.page);
  }
  function navigate(index: number) {
    const location = navigation.entries[index];
    if (!location) return;
    setNavigation({ ...navigation, index });
    restoreLocation(location);
  }
  const refreshSessions = useCallback(async () => {
    const sequence = ++sessionRefreshSequence.current;
    const [saved, savedTasks] = await Promise.all([
      window.echora.request<SessionRecord[]>('GET', '/sessions'),
      window.echora.request<TaskSummary[]>('GET', '/tasks'),
    ]);
    if (sequence !== sessionRefreshSequence.current) return;
    const savedIds = new Set(saved.map(session => session.id));
    await Promise.all([...knownSessionIds.current]
      .filter(sessionId => !savedIds.has(sessionId))
      .map(sessionId => window.echora.closeSessionResources(sessionId)));
    if (sequence !== sessionRefreshSequence.current) return;
    knownSessionIds.current = savedIds;
    setSessions(saved);
    setTasks(savedTasks);
    setSelectedId(current => current && !saved.some(session => session.id === current) ? null : current);
  }, []);
  const start = useCallback(async () => {
    ++sessionRefreshSequence.current;
    setStarting(true);
    setError(null);
    try {
      if (!window.echora) throw new Error('请使用 npm run desktop 启动 Electron 桌面工作台。');
      const info = await window.echora.bootstrap();
      if (info.brandFont && ![...document.fonts].some((face) => face.family === 'Echora Brand')) {
        const brand = new FontFace(
          'Echora Brand',
          `url(data:font/woff2;base64,${info.brandFont})`,
          { weight: '600' },
        );
        try { document.fonts.add(await brand.load()); }
        catch (cause) { console.warn('Cannot load Echora Brand font', cause); }
      }
      let preferences: SidebarPreferences;
      try {
        preferences = loadSidebarPreferences(localStorage);
      } catch (cause) {
        const invalid = localStorage.getItem('echora.sidebar.v1');
        if (invalid !== null) localStorage.setItem('echora.sidebar.v1.invalid', invalid);
        preferences = defaultSidebarPreferences();
        saveSidebarPreferences(localStorage, preferences);
        setError(`侧栏设置已重置：${String(cause)}`);
      }
      latestSidebar.current = preferences;
      setSidebarPreferences(preferences);
      setBootstrap(info);
      const [saved, savedTasks] = await Promise.all([
        window.echora.request<SessionRecord[]>('GET', '/sessions'),
        window.echora.request<TaskSummary[]>('GET', '/tasks'),
      ]);
      knownSessionIds.current = new Set(saved.map(session => session.id));
      setSessions(saved);
      setTasks(savedTasks);
      const remembered = localStorage.getItem('echora.activeSession');
      const active = saved.find(session => session.id === remembered) ?? null;
      const project = active ? deriveSidebar(saved, preferences).projectBySession.get(active.id) : null;
      setSelectedId(active?.id ?? null);
      setDraftProjectId(project?.id ?? null);
      setProjectDraftCwd(project?.hasSources ? project.path : '');
    } catch (cause) {
      setError(String(cause));
    } finally {
      setStarting(false);
    }
  }, []);
  useEffect(() => {
    void start();
  }, [start]);
  useEffect(() => {
    if (selectedId) localStorage.setItem('echora.activeSession', selectedId);
  }, [selectedId]);
  useEffect(() => {
    if (!tasks.some(isPending)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refreshPending = async () => {
      try {
        await refreshSessions();
        if (!cancelled) timer = setTimeout(() => { void refreshPending(); }, 5000);
      } catch (cause) { if (!cancelled) setError(String(cause)); }
    };
    timer = setTimeout(() => { void refreshPending(); }, 5000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [tasks.some(isPending), refreshSessions]);
  useEffect(() => {
    if (feed.lastListUpdateId !== null) {
      void refreshSessions().catch((cause) => setError(String(cause)));
    }
  }, [feed.lastListUpdateId, refreshSessions]);
  useEffect(() => {
    const refresh = () => {
      if (bootstrap) void refreshSessions().catch((cause) => setError(String(cause)));
    };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [bootstrap, refreshSessions]);
  useEffect(() => {
    const shortcuts = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && ['k', 'p', 'o'].includes(event.key.toLowerCase()) && !searchOpen) {
        event.preventDefault();
        if (event.key.toLowerCase() === 'o') setCreateProjectRequest(value => value + 1);
        else { setSearchMode(event.key.toLowerCase() === 'p' ? 'files' : 'chats'); setSearchOpen(true); }
      }
      if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault(); setPage('settings');
      }
      if (event.metaKey && event.altKey && event.key.toLowerCase() === 'u') {
        event.preventDefault(); setActivityOpen(value => !value);
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n' && bootstrap && !searchOpen) {
        event.preventDefault();
        startDraft(draftProject ?? null);
      }
    };
    window.addEventListener('keydown', shortcuts);
    return () => window.removeEventListener('keydown', shortcuts);
  }, [bootstrap, draftProjectId, sidebarPreferences, searchOpen]);
  useEffect(() => {
    if (!bootstrap) return;
    const current = latestSidebar.current;
    const next = reconcileSidebarProjects(current, sessions);
    if (next !== current) updateSidebar(next);
  }, [bootstrap, sessions, sidebarPreferences]);
  function updateSidebar(next: SidebarPreferences) {
    try {
      saveSidebarPreferences(localStorage, next);
      latestSidebar.current = next;
      setSidebarPreferences(next);
      if (draftProjectId && !next.projects.some(project => project.id === draftProjectId)) {
        setDraftProjectId(null);
        setProjectDraftCwd('');
      }
    } catch (cause) { setError(String(cause)); }
  }
  function selectProject(project: SidebarProject | null | undefined) {
    setDraftProjectId(project?.id ?? null);
    setProjectDraftCwd(project?.hasSources ? project.path : '');
  }
  function startDraft(project: SidebarProject | null) {
    setRequestedFile(null);
    setDraftFile(null);
    setDraftSectionId(null);
    selectProject(project);
    setSelectedId(null);
    setPage('chat');
    setRenaming(false);
  }
  function openSession(id: string, project = sidebarView.projectBySession.get(id)) {
    setRequestedFile(null);
    setDraftFile(null);
    const preferences = latestSidebar.current;
    if (preferences.unread.includes(id)) updateSidebar({ ...preferences, unread: preferences.unread.filter(value => value !== id) });
    selectProject(project);
    setSelectedId(id);
    setPage('chat');
    setRenaming(false);
  }
  function setPanelOpen(open: boolean) {
    setRightPanel(open);
    localStorage.setItem(`echora.panel-open.${selectedId ?? 'draft'}`, String(open));
  }
  function openPanelTab(tab: PanelTab) {
    setPanelTab(tab);
    setPanelTabRequest(current => ({ tab, id: (current?.id ?? 0) + 1 }));
    setPanelOpen(true);
  }
  function setRecentDirectory(cwd: string | null) {
    updateSidebar({ ...latestSidebar.current, recentDirectory: cwd });
  }
  async function chooseWorkingDirectory(scope: 'recent' | 'project') {
    try {
      const cwd = await window.echora.chooseDirectory();
      if (cwd === null) return;
      if (scope === 'recent') setRecentDirectory(cwd);
      else setProjectDraftCwd(cwd);
    } catch (cause) {
      setError(String(cause));
    }
  }
  async function submit(text: string, references: FileReference[]) {
    if (!selected || !bootstrap) return;
    const command = await submitSessionCommand(selected.id, bootstrap.clientId, text, references);
    if (command === 'new') {
      setNewSession({ cwd: selected.cwd, projectId: sidebarView.projectBySession.get(selected.id)?.id ?? null });
      return;
    }
    if (command === 'side') openPanelTab('side');
  }
  async function stop() {
    await abortPendingTasks(feed.tasks);
  }
  async function rename() {
    setRenaming(false);
    if (!selected || !newTitle.trim() || newTitle.trim() === selected.title) return;
    try {
      await window.echora.request('PATCH', `/sessions/${selected.id}`, {
        title: newTitle.trim(),
      });
      await refreshSessions();
    } catch (cause) {
      setError(String(cause));
    }
  }
  function resize(event: ReactPointerEvent<HTMLDivElement>, side: 'left' | 'right') {
    const app = root.current!;
    if (event.button !== 0 || app.dataset.resizing) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    handle.setPointerCapture(pointerId);
    app.dataset.resizing = 'true';

    const draggingSidebar = side === 'left';
    const sidebarWidth = sidebar ? app.querySelector('.sidebar')!.getBoundingClientRect().width : 0;
    const initialWidth = draggingSidebar ? sidebarWidth : app.querySelector('.side-panel')!.getBoundingClientRect().width;
    const appWidth = app.clientWidth;
    const minWidth = draggingSidebar ? 240 : 320;
    const maxWidth = Math.max(minWidth, draggingSidebar
      ? Math.min(480, appWidth - (rightPanel ? 320 : 0) - 384)
      : appWidth - sidebarWidth - 384);
    const widthProperty = draggingSidebar ? '--sidebar-width' : '--panel-width';
    const startX = event.clientX;
    const listeners = new AbortController();
    let frame: number | null = null;
    let nextWidth = initialWidth;
    let appliedWidth = initialWidth;

    const applyWidth = () => {
      frame = null;
      if (nextWidth !== appliedWidth) {
        app.style.setProperty(widthProperty, `${nextWidth}px`);
        appliedWidth = nextWidth;
      }
      if (listeners.signal.aborted) {
        // Let the final width take effect before restoring the grid transition.
        requestAnimationFrame(() => { delete app.dataset.resizing; });
      }
    };
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      const delta = next.clientX - startX;
      nextWidth = Math.min(maxWidth, Math.max(minWidth, initialWidth + (draggingSidebar ? delta : -delta)));
      frame ??= requestAnimationFrame(applyWidth);
    };
    const end = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (next.type === 'pointerup') move(next);
      listeners.abort();
      frame ??= requestAnimationFrame(applyWidth);
    };
    const options = { signal: listeners.signal };
    handle.addEventListener('pointermove', move, options);
    handle.addEventListener('pointerup', end, options);
    handle.addEventListener('pointercancel', end, options);
    document.addEventListener('lostpointercapture', end, options);
  }
  function placeNewSession(session: SessionRecord, projectId: string | null, sectionId: string | null = null) {
    const preferences = latestSidebar.current;
    const project = preferences.projects.find(item => item.id === projectId) ?? null;
    let next = assignSidebarSession(preferences, session.id, project?.id ?? null);
    if (project) {
      next = { ...next, projectsCollapsed: false,
        projects: next.projects.map(item => item.id === project.id ? { ...item, collapsed: false } : item) };
    } else if (sectionId && next.sections.some(section => section.id === sectionId)) {
      next = moveSidebarItem(next, { kind: 'thread', id: session.id }, sectionId);
    } else {
      next = { ...next, recentCollapsed: false };
    }
    updateSidebar(next);
    return project;
  }
  async function submitHome(text: string, references: FileReference[], preference?: ComposerModelPreference) {
    const content = checkedPromptWithReferences(text, references);
    const signature = JSON.stringify([workspaceCwd, draftProjectId, draftSectionId]);
    const session = pendingHomeSession.current?.signature === signature
      ? pendingHomeSession.current.session
      : await window.echora.request<SessionRecord>('POST', '/sessions', {
        cwd: workspaceCwd,
        title: text.trim().slice(0, 60) || '新会话',
        ...(preference && { model: preference.model, thinkingLevel: preference.thinkingLevel, explicitModel: preference.explicit }),
      });
    pendingHomeSession.current = { signature, session };
    await window.echora.request('POST', `/sessions/${session.id}/prompts`, {
      clientId: bootstrap!.clientId,
      text: content,
    });
    pendingHomeSession.current = null;
    const project = placeNewSession(session, draftProjectId, draftSectionId);
    try {
      await refreshSessions();
    } catch (cause) {
      setError(`会话已创建，但会话列表刷新失败：${String(cause)}`);
    }
    openSession(session.id, project);
  }
  const sidebarNavigation = (
            <nav className="main-nav">
              <button
                className={page === 'pullRequests' ? 'active' : ''}
                aria-label="拉取请求"
                onClick={() => setPage('pullRequests')}
              >
                <Icon name="pull-request" />
                <span>拉取请求</span>
              </button>
              <button
                aria-label="任务面板"
                className={page === 'tasks' ? 'active' : ''}
                onClick={() => setPage('tasks')}
              >
                <Icon name="scheduled" />
                <span>Automations</span>
              </button>
              <button
                aria-label="Custom"
                className={page === 'custom' ? 'active' : ''}
                onClick={() => setPage('custom')}
              >
                <Icon name="plugins" />
                <span>插件</span>
              </button>
            </nav>
  );
  return (
    <ComposerModels ready={!!bootstrap}><div
      ref={root}
      className={`app ${sidebar ? '' : 'sidebar-hidden'} ${rightPanel && page === 'chat' ? 'panel-open' : ''} ${page === 'settings' ? 'settings-open' : ''}`}
    >
      <div className="titlebar" aria-label="窗口工具栏">
        <div className="titlebar-leading">
          <button
            title="返回"
            aria-label="返回"
            disabled={backIndex === -1}
            onClick={() => navigate(backIndex)}
          >
            <Icon name="back" />
          </button>
          <button
            title="前进"
            aria-label="前进"
            disabled={forwardIndex === -1}
            onClick={() => navigate(forwardIndex)}
          >
            <Icon name="forward" />
          </button>
          <button
            aria-label="切换侧边栏"
            title="切换侧边栏"
            onClick={() => setSidebar((value) => !value)}
          >
            <Icon name={sidebar ? 'sidebar-toggle' : 'sidebar-toggle-closed'} />
          </button>
        </div>
        {page === 'chat' && (
          <div className="titlebar-actions">
            <button
              aria-label="会话详情"
              title="会话详情"
              onClick={() => {
                if (rightPanel && panelTab === 'diff') setPanelOpen(false);
                else openPanelTab('diff');
              }}
            >
              <Icon name="environment-panel" />
            </button>
            <button
              aria-label={rightPanel ? '收起工作区' : '展开工作区'}
              aria-expanded={rightPanel}
              title={rightPanel ? '收起工作区' : '展开工作区'}
              onClick={() => setPanelOpen(!rightPanel)}
            >
              <Icon name="right-sidebar" />
            </button>
          </div>
        )}
      </div>
        <>
          <aside className={`sidebar ${archivedSidebarOpen ? 'sidebar-archived' : ''}`} aria-label="主导航" aria-hidden={!sidebar} inert={!sidebar}>
            <div className="sidebar-brand">
              <strong>Echora</strong>
              <button
                title="搜索会话"
                aria-label="打开会话搜索"
                onClick={() => { setSearchMode('chats'); setSearchOpen(true); }}
              >
                <Icon name="search" />
              </button>
              <button data-sidebar-tooltip={activityOpen ? '关闭活动视图' : '查看活动'} data-sidebar-tooltip-shortcut="⌥⌘U"
                aria-label="任务动态" aria-pressed={activityOpen} onClick={() => setActivityOpen(value => !value)}>
                <Icon name="activity" />
              </button>
            </div>
            <button
              className="new-chat"
              aria-label="新建会话"
              onClick={() => {
                startDraft(draftProject ?? null);
              }}
              disabled={!bootstrap}
            >
              <Icon name="sidebar-new-chat" />
              <span>新对话</span>
            </button>

            <SidebarProjects
              homeDirectory={bootstrap?.homeDirectory ?? ''} navigation={sidebarNavigation} sessions={sessions} tasks={tasks} preferences={sidebarPreferences}
              view={sidebarView} onChange={updateSidebar} selectedId={page === 'chat' ? selectedId : null}
              onChooseRecentDirectory={() => void chooseWorkingDirectory('recent')} onResetRecentDirectory={() => setRecentDirectory(null)}
              draftProjectId={page === 'chat' ? draftProjectId : null}
              onNewInSection={id => { startDraft(null); setDraftSectionId(id); }}
              activityOpen={activityOpen}
              createProjectRequest={createProjectRequest}
              transientBlocked={searchOpen || !sidebar}
              onProjectSelect={project => { setDraftSectionId(null); selectProject(project); }}
              onOpen={openSession} onNew={startDraft} refreshSessions={refreshSessions}
              archivedOpen={archivedSidebarOpen} onCloseArchived={() => setArchivedSidebarOpen(false)}
              onError={setError} onTransientChange={setSidebarOverlayOpen} ready={!!bootstrap}
            />
            <SidebarSettings onOpen={() => setPage('settings')} />
          </aside>
          <div
            className="resize-handle left-handle"
            onPointerDown={(event) => resize(event, 'left')}
          />
        </>
      <div className="workspace">
        {error && (
          <div className="global-error" role="alert">
            <CircleAlert size={15} />
            <span>{error}</span>
            {!bootstrap && <button onClick={() => void start()}>重新连接</button>}
            <button aria-label="关闭错误" onClick={() => setError(null)}>
              <X size={14} />
            </button>
          </div>
        )}
        {starting ? (
          <div className="welcome">
            <Icon name="home-mark" size={56} />
          </div>
        ) : page === 'pullRequests' ? (
          <PullRequestsPage projects={sidebarPreferences.projects} selectedProjectId={draftProjectId}
            onProjectChange={id => {
              setDraftSectionId(null);
              selectProject(sidebarPreferences.projects.find(project => project.id === id));
            }} />
        ) : page === 'tasks' ? (
          <TasksPage
            sessions={sessions}
            tasks={tasks}
            onRefresh={refreshSessions}
            onOpen={openSession}
            onNew={() => setNewSession({ cwd: selected?.cwd ?? workspaceCwd,
              projectId: selected ? sidebarView.projectBySession.get(selected.id)?.id ?? null : draftProjectId })}
          />
        ) : page === 'custom' ? (
          <CustomPage session={selected} />
        ) : page === 'settings' && bootstrap ? (
          <SettingsPage
            bootstrap={bootstrap}
            session={selected}
            theme={theme}
            onThemeChange={setTheme}
            environmentDefaultOpen={environmentDefaultOpen}
            onEnvironmentDefaultOpenChange={open => { setEnvironmentDefaultOpen(open); localStorage.setItem('echora.environmentDefaultOpen', String(open)); }}
            onOpenArchived={() => { setPage('chat'); setSidebar(true); setArchivedSidebarOpen(true); }}
            onClose={() => {
              const location = navigation.entries[navigation.index];
              if (location) restoreLocation(location); else setPage('chat');
            }}
          />
        ) : !selected ? (
          <div className="home-page">
            <div className="home-hero">
              <Icon name="home-mark" size={56} />
              <h1>
                {draftProject || draftDirectory ? (
                  <>
                    我们应该在{' '}
                    <button title={draftDirectory} onClick={() => void chooseWorkingDirectory(draftProject ? 'project' : 'recent')}>
                      {draftWorkspaceName}
                    </button>{' '}
                    中做些什么？
                  </>
                ) : (
                  '我们要构建什么？'
                )}
              </h1>
            </div>
            <Composer
              sessionId=""
              workspaceCwd={workspaceCwd}
              draftKey={JSON.stringify(['home', draftProjectId, draftSectionId, projectDraftCwd])}
              busy={false}
              onSubmit={submitHome}
              onStop={async () => {}}
            />
            <div className="home-utilities">
              <button
                aria-label={draftProject ? '选择项目目录' : '选择工作目录'}
                title={draftDirectory}
                onClick={() => void chooseWorkingDirectory(draftProject ? 'project' : 'recent')}
              >
                <Icon name="utility-folder" />
                {draftProject || draftDirectory ? draftWorkspaceName : '选择工作目录'}
              </button>
              <button aria-label="执行设备" title={bootstrap?.device.name}>
                <Icon name="local" />
                本地
                <Icon name="chevron-down" size={12} />
              </button>
            </div>
          </div>
        ) : (
          <>
            <header className="chat-header">
              <div className="chat-heading">
                {renaming ? (
                  <input
                    className="rename-input"
                    aria-label="会话名称"
                    value={newTitle}
                    autoFocus
                    onChange={(event) => setNewTitle(event.target.value)}
                    onBlur={() => void rename()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void rename();
                      if (event.key === 'Escape') setRenaming(false);
                    }}
                  />
                ) : (
                  <button
                    className="chat-title"
                    title="重命名会话"
                    onClick={() => {
                      setNewTitle(selected.title);
                      setRenaming(true);
                    }}
                  >
                    {selected.title}
                  </button>
                )}
              </div>
            </header>
            {(feed.error || (!feed.loading && feed.status?.state === 'disconnected')) && (
              <div className="stream-error" role="alert">
                <CircleAlert size={14} />
                <span>
                  {feed.error ?? (feed.status?.state === 'disconnected' ? feed.status.error : '')}
                </span>
                <button onClick={feed.reconnect}>重新连接</button>
              </div>
            )}
            <Conversation
              key={`conversation:${selected.id}`}
              entries={feed.entries}
              loading={feed.loading}
              runningTaskId={feed.tasks.find((task) => task.status === 'running')?.id ?? null}
            />
            <Composer
              key={`composer:${selected.id}`}
              sessionId={selected.id}
              busy={busy}
              readOnly={selected.kind === 'worker'}
              session={selected}
              onSubmit={submit}
              onStop={stop}
            />
          </>
        )}
      </div>
      {rightPanel && bootstrap && page === 'chat' && <>
        <div className="resize-handle right-handle" onPointerDown={event => resize(event, 'right')} />
        <SidePanel key={selected?.id ?? `draft:${workspaceCwd}`}
          session={selected ?? { id: `draft:${workspaceCwd}`, cwd: workspaceCwd, kind: 'draft' }}
          sessions={sessions} clientId={bootstrap.clientId} tab={panelTab} tabRequest={panelTabRequest} setTab={setPanelTab}
          onTabRequestHandled={id => setPanelTabRequest(current => current?.id === id ? null : current)}
          browserVisible={!newSession && !searchOpen && !sidebarOverlayOpen}
          requestedFile={selected ? (requestedFile?.sessionId === selected.id ? requestedFile : null) : draftFile?.cwd === workspaceCwd ? draftFile : null}
          onClose={() => setPanelOpen(false)} refreshSessions={refreshSessions} />
      </>}
      {newSession && (
        <NewSessionDialog
          cwd={newSession.cwd}
          onClose={() => setNewSession(null)}
          onCreate={async (session) => {
            const project = placeNewSession(session, newSession.projectId);
            await refreshSessions();
            openSession(session.id, project);
            setNewSession(null);
          }}
        />
      )}
      {searchOpen && <ChatSearch sessions={searchSessions}
        activeSession={selected} workspaceDirectory={draftDirectory} initialMode={searchMode} onClose={() => setSearchOpen(false)} onOpen={openSession}
        onNewChat={() => startDraft(draftProject ?? null)}
        onOpenFolder={() => setCreateProjectRequest(value => value + 1)}
        onOpenFile={({ sessionId, cwd, path, kind }) => {
          if (sessionId === null) setDraftFile({ cwd, path, kind, requestId: ++fileRequestSequence.current });
          else {
            openSession(sessionId);
            setRequestedFile({ sessionId, path, kind, requestId: ++fileRequestSequence.current });
          }
          openPanelTab('files');
        }} />}
      <SidebarTooltipLayer />
    </div></ComposerModels>
  );
}

function NewSessionDialog({
  cwd: initialCwd,
  onClose,
  onCreate,
}: {
  cwd: string;
  onClose(): void;
  onCreate(session: SessionRecord): Promise<void>;
}) {
  const [cwd, setCwd] = useState(initialCwd);
  const [title, setTitle] = useState('');
  const [provider, setProvider] = useState('');
  const [modelId, setModelId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pending) onClose();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [onClose, pending]);
  async function create() {
    setPending(true);
    setError(null);
    try {
      if (!!provider.trim() !== !!modelId.trim())
        throw new Error('Provider 和模型 ID 需要一起填写。');
      const session = await window.echora.request<SessionRecord>('POST', '/sessions', {
        cwd,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(provider.trim()
          ? { model: { provider: provider.trim(), modelId: modelId.trim() } }
          : {}),
      });
      await onCreate(session);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setPending(false);
    }
  }
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onClose();
      }}
    >
      <section
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-title"
      >
        <div className="modal-top">
          <span className="modal-icon">
            <MessageSquare size={22} />
          </span>
          <button aria-label="关闭新建会话" disabled={pending} onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <h2 id="new-session-title">开始一段新会话</h2>
        <p>选择 agent 的工作目录。</p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label>
            会话名称
            <input
              aria-label="新会话名称"
              value={title}
              autoFocus
              placeholder="今天想完成什么？"
              maxLength={200}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label>
            项目目录
            <div className="directory-input">
              <input
                aria-label="项目目录"
                required
                value={cwd}
                placeholder="/absolute/project"
                onChange={(event) => setCwd(event.target.value)}
              />
              <button
                type="button"
                title="选择目录"
                aria-label="选择目录"
                onClick={() => {
                  void window.echora
                    .chooseDirectory()
                    .then((path) => {
                      if (path) setCwd(path);
                    })
                    .catch((cause) => setError(String(cause)));
                }}
              >
                <FolderOpen size={16} />
              </button>
            </div>
          </label>
          <details className="model-options">
            <summary>
              <ChevronDown size={13} />
              指定模型<span>可选 · 默认使用 Pi 配置</span>
            </summary>
            <div>
              <label>
                Provider
                <input
                  aria-label="Provider"
                  value={provider}
                  onChange={(event) => setProvider(event.target.value)}
                  placeholder="例如 openai"
                />
              </label>
              <label>
                模型 ID
                <input
                  aria-label="模型 ID"
                  value={modelId}
                  onChange={(event) => setModelId(event.target.value)}
                  placeholder="已配置的模型 ID"
                />
              </label>
            </div>
          </details>
          {error && (
            <div className="inline-error" role="alert">
              {error}
            </div>
          )}
          <div className="modal-actions">
            <button type="button" className="secondary-button" disabled={pending} onClick={onClose}>
              取消
            </button>
            <button className="primary-button" disabled={!cwd.trim() || pending}>
              {pending ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />}
              创建会话
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
