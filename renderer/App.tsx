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
import type {
  BrowserAgentEvent,
  BrowserOpenTabEvent,
  DesktopBootstrap,
  ProjectBranchContext,
  RemoteDeviceSummary,
  WorktreeRefsSnapshot,
  WorktreeSummary,
} from '../desktop/contracts.js';
import type {
  AgentHarnessId,
  HarnessDescriptor,
  ScheduledNotificationRecord,
  ScheduledTaskRecord,
  SessionRecord,
  TaskSummary,
  ThinkingLevel,
} from '../src/domain.js';
import { Composer } from './Composer';
import { ComposerModels, useModelCatalog, type ComposerModelPreference } from './composer-model';
import {
  DEFAULT_DRAFT_HARNESS,
  HARNESS_ORDER,
  harnessDisplayName,
  isAgentHarnessId,
  resolveModelEfforts,
  sortHarnessDescriptors,
} from './harness-ui-model';
import { composerDrafts } from './composer-drafts';
import { Conversation } from './Conversation';
import {
  abortPendingTasks,
  checkedPromptWithReferences,
  collectPromptImages,
  isPending,
  maxAttachmentImages,
  promptRequest,
  submitSessionCommand,
  type ComposerImage,
  type DraftFileReference,
} from './model';
import { CustomPage, SettingsPage } from './Pages';
import { BoardPage } from './board/BoardPage';
import type { BoardRouteTarget } from './board/board-model';
import { SidePanel, type PanelTab } from './SidePanel';
import { FilePanel } from './WorkspaceFiles';
import {
  BrowserWorkspacePage,
  loadStandaloneBrowserState,
  saveStandaloneBrowserState,
  type StandaloneBrowserTab,
} from './BrowserWorkspace';
import { extractModelUrls, extractUrlsFromText } from './browser-urls';
import { isDisconnected, runningTaskId, streamErrorMessage, useSession } from './use-session';
import { Icon } from './Icon';
import type { ThemeMode } from './theme';
import { SidebarProjects } from './SidebarProjects';
import { ChatSearch, type ChatSearchMode } from './ChatSearch';
import { NavigationRail } from './NavigationRail';
import { SidebarTooltipLayer } from './SidebarTooltip';
import { HomeContextBar, defaultHomeWorktreeDraft, type HomeWorktreeDraft } from './HomeContextBar';
import { EnvironmentPanel, type OpenReviewTarget } from './ChatEnvironmentBar';
import { ImageViewer } from './ImageViewer';
import {
  getActiveComposerDraftKey,
  ImageViewerContext,
  isImageViewerOverlayOpen,
  registerImageViewerResource,
  setLocalDeviceDescriptor,
  type ImageViewerResource,
} from './image-viewer-context';
import { assignSidebarSession, deriveSidebar, defaultSidebarPreferences, loadSidebarPreferences, moveSidebarItem, orderSidebarProjects, reconcileSidebarProjects, saveSidebarPreferences, sidebarProjectForPath, sidebarProjectName, SIDEBAR_STORAGE_KEY, type SidebarPreferences, type SidebarProject } from './sidebar-state';

type Page = 'chat' | 'board' | 'custom' | 'files' | 'browser' | 'settings';
type NavigationLocation = { page: 'chat'; sessionId: string }
  | { page: 'chat'; sessionId: null; projectId: string | null; sectionId: string | null; cwd: string }
  | { page: 'board' | 'custom' | 'files' | 'browser' };

function sameNavigationLocation(left: NavigationLocation | undefined, right: NavigationLocation): boolean {
  if (!left || left.page !== right.page) return false;
  if (left.page !== 'chat' || right.page !== 'chat') return true;
  if (left.sessionId !== null || right.sessionId !== null) return left.sessionId === right.sessionId;
  return left.projectId === right.projectId && left.sectionId === right.sectionId && left.cwd === right.cwd;
}

function sameModelPreference(
  left: ComposerModelPreference | null,
  right: ComposerModelPreference,
): boolean {
  return left !== null
    && left.model.provider === right.model.provider
    && left.model.modelId === right.model.modelId
    && left.thinkingLevel === right.thinkingLevel
    && left.explicit === right.explicit;
}

function removeStandaloneTab(
  current: { tabs: StandaloneBrowserTab[]; activeId: string },
  tabId: string,
  preserveIndex = false,
): { tabs: StandaloneBrowserTab[]; activeId: string } {
  const index = current.tabs.findIndex(entry => entry.id === tabId);
  if (index < 0) return current;
  const remaining = current.tabs.filter(entry => entry.id !== tabId);
  if (!remaining.length) {
    const fallback: StandaloneBrowserTab = { id: crypto.randomUUID(), title: '新标签页', url: null };
    return { tabs: [fallback], activeId: fallback.id };
  }
  const nextActiveIndex = preserveIndex ? Math.min(index, remaining.length - 1) : 0;
  return {
    tabs: remaining,
    activeId: current.activeId === tabId ? remaining[nextActiveIndex]!.id : current.activeId,
  };
}

const LAUNCH_ID_STORAGE_KEY = 'echora.launchId';
const LAST_WORKING_DIRECTORY_STORAGE_KEY = 'echora.lastWorkingDirectory.v1';
const LAST_WORKING_PROJECT_STORAGE_KEY = 'echora.lastWorkingProject.v1';

export function App() {
  const [bootstrap, setBootstrap] = useState<DesktopBootstrap | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const knownSessionIds = useRef(new Set<string>());
  const startupPersistenceReady = useRef(false);
  const sessionRefreshSequence = useRef(0);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [schedules, setSchedules] = useState<ScheduledTaskRecord[]>([]);
  const [scheduleNotifications, setScheduleNotifications] = useState<ScheduledNotificationRecord[]>([]);
  const [activeScheduleToast, setActiveScheduleToast] = useState<ScheduledNotificationRecord | null>(null);
  const [boardRouteTarget, setBoardRouteTarget] = useState<BoardRouteTarget | null>(null);
  const [boardAttentionCount, setBoardAttentionCount] = useState(0);
  const openBoard = useCallback((target?: BoardRouteTarget) => {
    if (target) setBoardRouteTarget(target);
    setPage('board');
  }, []);
  const [sidebarPreferences, setSidebarPreferences] = useState(defaultSidebarPreferences);
  const latestSidebar = useRef(sidebarPreferences);
  const [sidebarOverlayOpen, setSidebarOverlayOpen] = useState(false);
  const [archivedSidebarOpen, setArchivedSidebarOpen] = useState(false);
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const [draftSectionId, setDraftSectionId] = useState<string | null>(null);
  const [draftWorktree, setDraftWorktree] = useState(false);
  const [draftWorktreeConfig, setDraftWorktreeConfig] = useState<HomeWorktreeDraft>(defaultHomeWorktreeDraft);
  const [draftDeviceId, setDraftDeviceId] = useState<string>('local');
  const [draftHarness, setDraftHarness] = useState<AgentHarnessId>(() => {
    const saved = localStorage.getItem('echora.draftHarness');
    return isAgentHarnessId(saved) ? saved : DEFAULT_DRAFT_HARNESS;
  });
  const handleSelectDraftHarness = useCallback((next: AgentHarnessId) => {
    setDraftHarness(next);
    localStorage.setItem('echora.draftHarness', next);
  }, []);
  const [harnesses, setHarnesses] = useState<HarnessDescriptor[]>([]);
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([]);
  const [draftProjectWorktrees, setDraftProjectWorktrees] = useState<WorktreeSummary[]>([]);
  const [draftGitRefs, setDraftGitRefs] = useState<WorktreeRefsSnapshot | null>(null);
  const [branchContext, setBranchContext] = useState<ProjectBranchContext | null>(null);
  const draftBranch = branchContext?.currentBranch ?? null;
  const [activityOpen, setActivityOpen] = useState(false);
  const [createProjectRequest, setCreateProjectRequest] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [page, setPage] = useState<Page>('chat');
  const [settingsSection, setSettingsSection] = useState<string>('general');
  const [settingsSectionRequestKey, setSettingsSectionRequestKey] = useState(0);
  const openSettings = useCallback((section = 'general') => {
    setSettingsSection(section);
    setSettingsSectionRequestKey((value) => value + 1);
    setPage('settings');
  }, []);
  const [navigation, setNavigation] = useState<{ entries: NavigationLocation[]; index: number }>({ entries: [], index: -1 });
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const hasSidebar = page !== 'settings';
  const sidebarVisible = sidebarOpen && hasSidebar;
  const chatSidebarVisible = sidebarOpen && page === 'chat';
  const [environmentDefaultOpen, setEnvironmentDefaultOpen] = useState(
    () => localStorage.getItem('echora.environmentDefaultOpen') === 'true',
  );
  const [environmentShowRepository, setEnvironmentShowRepository] = useState(
    () => localStorage.getItem('echora.environment.showRepository') !== 'false',
  );
  const [environmentShowPullRequest, setEnvironmentShowPullRequest] = useState(
    () => localStorage.getItem('echora.environment.showPullRequest') !== 'false',
  );
  const [environmentShowEditor, setEnvironmentShowEditor] = useState(
    () => localStorage.getItem('echora.environment.showEditor') !== 'false',
  );
  const [environmentPanelOpen, setEnvironmentPanelOpen] = useState(environmentDefaultOpen);
  const [rightPanel, setRightPanel] = useState(environmentDefaultOpen);
  const [panelTab, setPanelTab] = useState<PanelTab>('browser');
  const [panelTabRequest, setPanelTabRequest] = useState<{ tab: PanelTab; id: number } | null>(null);
  const [panelBrowserUrlRequest, setPanelBrowserUrlRequest] = useState<{ url: string; requestId: number } | null>(null);
  const [panelBrowserAgentEvent, setPanelBrowserAgentEvent] = useState<(BrowserAgentEvent & { eventId: number }) | null>(null);
  const [panelBrowserOpenTabEvent, setPanelBrowserOpenTabEvent] = useState<(BrowserOpenTabEvent & { eventId: number }) | null>(null);
  const [standaloneBrowser, setStandaloneBrowser] = useState<{ tabs: StandaloneBrowserTab[]; activeId: string }>(loadStandaloneBrowserState);
  const [browserReturnToChat, setBrowserReturnToChat] = useState(false);
  const [imageViewerResource, setImageViewerResource] = useState<ImageViewerResource | null>(null);
  const [panelImageRequest, setPanelImageRequest] = useState<{
    resource: ImageViewerResource;
    requestId: number;
  } | null>(null);
  const imageRequestSequence = useRef(0);
  const panelRequestSequence = useRef(0);
  const browserUrlRequestSequence = useRef(0);
  const browserAgentEventSequence = useRef(0);
  const browserOpenTabSequence = useRef(0);
  const seenModelUrlsBySession = useRef(new Map<string, Set<string>>());
  const latestDraftProjectPath = useRef<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchMode, setSearchMode] = useState<ChatSearchMode>('chats');
  const [requestedFile, setRequestedFile] = useState<{ sessionId: string; path: string; kind: 'file' | 'directory'; requestId: number } | null>(null);
  const [draftFile, setDraftFile] = useState<{ cwd: string; path: string; kind: 'file' | 'directory'; requestId: number } | null>(null);
  const [filesPath, setFilesPath] = useState<string | null>(null);
  const fileRequestSequence = useRef(0);
  const pendingHomeSession = useRef<{
    signature: string;
    cwd: string;
    session: SessionRecord | null;
    preference: ComposerModelPreference | null;
  } | null>(null);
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
  latestDraftProjectPath.current = draftProject?.path ?? null;
  const draftDirectory = draftProject ? projectDraftCwd : sidebarPreferences.recentDirectory ?? '';
  const workspaceCwd = draftDirectory || bootstrap?.homeDirectory || '';
  const currentWorkingProject = selected ? sidebarView.projectBySession.get(selected.id) ?? null : draftProject ?? null;
  const currentWorkingDirectory = selected?.cwd ?? workspaceCwd;
  const imageViewerValue = useMemo(() => ({
    open(resource: ImageViewerResource) {
      setImageViewerResource(resource);
    },
  }), []);
  const draftWorkspaceName = draftProject?.name ?? sidebarProjectName(draftDirectory);
  const orderedProjects = useMemo(
    () => orderSidebarProjects(sidebarPreferences.projects, sidebarPreferences.projectOrder),
    [sidebarPreferences.projectOrder, sidebarPreferences.projects],
  );
  const sourceProjects = useMemo(
    () => orderedProjects.filter(p => p.hasSources).map(p => ({ id: p.id, name: p.name, path: p.path })),
    [orderedProjects],
  );
  useEffect(() => {
    setDraftWorktree(false);
    setDraftWorktreeConfig(defaultHomeWorktreeDraft);
    setBranchContext(null);
    setDraftProjectWorktrees([]);
    setDraftGitRefs(null);
    if (!draftProject?.hasSources || !window.echora) {
      return;
    }
    let cancelled = false;
    void window.echora.projectBranchContext(draftProject.path)
      .then(context => {
        if (!cancelled) setBranchContext(context);
      })
      .catch(cause => {
        if (!cancelled) setError(String(cause));
      });
    const targetDevice = draftDeviceId === 'local' ? undefined : draftDeviceId;
    void Promise.all([
      window.echora.request<WorktreeSummary[]>('POST', '/worktrees/list', { repoPaths: [draftProject.path] }, targetDevice).catch((cause) => {
        if (!cancelled) console.warn('[echora] Failed to load draft project worktrees:', cause);
        return [];
      }),
      window.echora.request<WorktreeRefsSnapshot>('GET', `/worktrees/refs?${new URLSearchParams({ cwd: draftProject.path })}`, undefined, targetDevice).catch((cause) => {
        if (!cancelled) console.warn('[echora] Failed to load draft project git refs:', cause);
        return null;
      }),
    ]).then(([wts, refs]) => {
      if (cancelled) return;
      setDraftProjectWorktrees(wts);
      setDraftGitRefs(refs);
    });
    return () => {
      cancelled = true;
    };
  }, [draftProject?.path, draftProject?.hasSources, draftDeviceId]);
  useEffect(() => {
    if (!bootstrap) return;
    void window.echora.listDevices().then(setDevices).catch((cause) => {
      console.warn('[echora] Failed to load devices:', cause);
    });
    const deviceParam = draftDeviceId && draftDeviceId !== 'local' ? `?deviceId=${encodeURIComponent(draftDeviceId)}` : '';
    void window.echora.request<HarnessDescriptor[]>('GET', `/harnesses${deviceParam}`)
      .then((list) => setHarnesses(sortHarnessDescriptors(list)))
      .catch((cause) => {
        console.warn('[echora] Failed to load harnesses:', cause);
      });
  }, [bootstrap, page, draftDeviceId]);
  useEffect(() => {
    setFilesPath(currentWorkingDirectory ? localStorage.getItem(`echora.files.path.${currentWorkingDirectory}`) : null);
  }, [currentWorkingDirectory]);
  const searchSessions = useMemo(() => [...sidebarView.pinned, ...sessions
    .filter(session => session.kind === 'orchestrator' && !sidebarPreferences.pinned.includes(session.id) && !sidebarPreferences.archived.includes(session.id))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))], [sidebarView.pinned, sessions, sidebarPreferences]);
  const feed = useSession(selectedId);
  const sessionModelUrls = useMemo(() => extractModelUrls(feed.entries), [feed.entries]);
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
  const refreshSchedules = useCallback(async () => {
    if (!window.echora) return;
    const [savedSchedules, savedNotifications] = await Promise.all([
      window.echora.request<ScheduledTaskRecord[]>('GET', '/schedules'),
      window.echora.request<ScheduledNotificationRecord[]>('GET', '/schedules/notifications?limit=50'),
    ]);
    setSchedules(savedSchedules);
    setScheduleNotifications(savedNotifications);
  }, []);
  const markScheduleNotificationRead = useCallback(async (id: string) => {
    const updated = await window.echora.request<ScheduledNotificationRecord>(
      'POST',
      `/schedules/notifications/${encodeURIComponent(id)}/read`,
    );
    setScheduleNotifications(current => current.map(item => item.id === id ? updated : item));
  }, []);
  const markAllScheduleNotificationsRead = useCallback(async () => {
    await window.echora.request<{ updated: number }>('POST', '/schedules/notifications/read-all');
    const now = new Date().toISOString();
    setScheduleNotifications(current => current.map(item => ({ ...item, readAt: item.readAt ?? now })));
  }, []);
  const start = useCallback(async () => {
    const sequence = ++sessionRefreshSequence.current;
    setStarting(true);
    setError(null);
    try {
      let preferences: SidebarPreferences;
      try {
        preferences = loadSidebarPreferences(localStorage);
      } catch (cause) {
        const invalid = localStorage.getItem(SIDEBAR_STORAGE_KEY);
        if (invalid !== null) localStorage.setItem(`${SIDEBAR_STORAGE_KEY}.invalid`, invalid);
        preferences = defaultSidebarPreferences();
        saveSidebarPreferences(localStorage, preferences);
        setError(`侧栏设置已重置：${String(cause)}`);
      }
      latestSidebar.current = preferences;
      setSidebarPreferences(preferences);
      if (!window.echora) throw new Error('请使用 npm run desktop 启动 Electron 桌面工作台。');
      const info = await window.echora.bootstrap();
      if (sequence !== sessionRefreshSequence.current) return;
      setLocalDeviceDescriptor(info.device);
      if (info.brandFont && ![...document.fonts].some((face) => face.family === 'Echora Brand')) {
        const brand = new FontFace(
          'Echora Brand',
          `url(data:font/woff2;base64,${info.brandFont})`,
          { weight: '600' },
        );
        void brand.load().then(face => document.fonts.add(face))
          .catch(cause => console.warn('Cannot load Echora Brand font', cause));
      }
      const sessionRequest = window.echora.request<SessionRecord[]>('GET', '/sessions');
      void window.echora.request<TaskSummary[]>('GET', '/tasks').then(
        savedTasks => { if (sequence === sessionRefreshSequence.current) setTasks(savedTasks); },
        cause => { if (sequence === sessionRefreshSequence.current) setError(String(cause)); },
      );
      void refreshSchedules().catch((cause) => {
        console.warn('[echora] Failed to refresh schedules on startup:', cause);
      });
      const saved = await sessionRequest;
      if (sequence !== sessionRefreshSequence.current) return;
      knownSessionIds.current = new Set(saved.map(session => session.id));
      setSessions(saved);
      setBootstrap(info);
      preferences = reconcileSidebarProjects(preferences, saved);
      latestSidebar.current = preferences;
      setSidebarPreferences(preferences);
      const applicationLaunch = sessionStorage.getItem(LAUNCH_ID_STORAGE_KEY) !== info.launchId;
      sessionStorage.setItem(LAUNCH_ID_STORAGE_KEY, info.launchId);
      if (applicationLaunch) {
        localStorage.removeItem('echora.activeSession');
        const lastDirectory = localStorage.getItem(LAST_WORKING_DIRECTORY_STORAGE_KEY)?.trim() ?? '';
        const rememberedProjectId = localStorage.getItem(LAST_WORKING_PROJECT_STORAGE_KEY);
        const project = preferences.projects.find(candidate => candidate.id === rememberedProjectId)
          ?? (lastDirectory ? sidebarProjectForPath(preferences.projects, lastDirectory) : null);
        setRequestedFile(null);
        setDraftFile(null);
        setDraftSectionId(null);
        setSelectedId(null);
        setPage('chat');
        if (lastDirectory) {
          if (project) {
            setDraftProjectId(project.id);
            setProjectDraftCwd(lastDirectory);
          } else {
            setDraftProjectId(null);
            setProjectDraftCwd('');
            if (preferences.recentDirectory !== lastDirectory) {
              preferences = { ...preferences, recentDirectory: lastDirectory };
              latestSidebar.current = preferences;
              saveSidebarPreferences(localStorage, preferences);
              setSidebarPreferences(preferences);
            }
          }
        }
      } else {
        const remembered = localStorage.getItem('echora.activeSession');
        const active = saved.find(session => session.id === remembered) ?? null;
        const project = active ? deriveSidebar(saved, latestSidebar.current).projectBySession.get(active.id) : null;
        setSelectedId(active?.id ?? null);
        if (active) {
          setDraftProjectId(project?.id ?? null);
          setProjectDraftCwd(project?.hasSources ? project.path : '');
        }
      }
      startupPersistenceReady.current = true;
    } catch (cause) {
      if (sequence === sessionRefreshSequence.current) setError(String(cause));
    } finally {
      if (sequence === sessionRefreshSequence.current) setStarting(false);
    }
  }, []);
  useEffect(() => {
    void start();
  }, [start]);
  useEffect(() => {
    if (!startupPersistenceReady.current) return;
    if (selectedId) localStorage.setItem('echora.activeSession', selectedId);
    else localStorage.removeItem('echora.activeSession');
  }, [selectedId]);
  useEffect(() => {
    if (!startupPersistenceReady.current || !bootstrap || !currentWorkingDirectory) return;
    localStorage.setItem(LAST_WORKING_DIRECTORY_STORAGE_KEY, currentWorkingDirectory);
    if (currentWorkingProject) localStorage.setItem(LAST_WORKING_PROJECT_STORAGE_KEY, currentWorkingProject.id);
    else localStorage.removeItem(LAST_WORKING_PROJECT_STORAGE_KEY);
  }, [bootstrap, currentWorkingDirectory, currentWorkingProject?.id]);
  useEffect(() => {
    if (!tasks.some(isPending)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refreshPending = async () => {
      try {
        await refreshSessions();
      } catch (cause) { if (!cancelled) setError(String(cause)); }
      finally {
        if (!cancelled) timer = setTimeout(() => { void refreshPending(); }, 5000);
      }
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
    if (!bootstrap) return;
    let active = true;
    let unsubscribe: (() => void) | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      if (!active) return;
      unsubscribe?.();
      unsubscribe = window.echora.subscribeSchedules(
        event => {
          if (!active) return;
          if (event.type === 'schedule.created' || event.type === 'schedule.updated') {
            const record = event.data as ScheduledTaskRecord;
            setSchedules(current => {
              const exists = current.some(item => item.id === record.id);
              return exists
                ? current.map(item => item.id === record.id ? record : item)
                : [record, ...current];
            });
          } else if (event.type === 'schedule.deleted') {
            const deletedId = (event.data as { id?: string })?.id;
            if (deletedId) setSchedules(current => current.filter(item => item.id !== deletedId));
          } else if (
            event.type === 'schedule.run_started'
            || event.type === 'schedule.run_updated'
            || event.type === 'schedule.run_completed'
            || event.type === 'schedule.run_failed'
          ) {
            void refreshSessions().catch((cause) => {
              console.warn('[echora] Failed to refresh sessions after schedule run event:', cause);
            });
          } else if (event.type === 'schedule.notification') {
            const notification = event.data as ScheduledNotificationRecord;
            setScheduleNotifications(current => [notification, ...current.filter(item => item.id !== notification.id)].slice(0, 50));
            setActiveScheduleToast(notification);
            void refreshSessions().catch((cause) => {
              console.warn('[echora] Failed to refresh sessions after schedule notification:', cause);
            });
          }
        },
        status => {
          if (status.state === 'disconnected' && active) {
            reconnectTimer = setTimeout(() => {
              void refreshSchedules().catch((cause) => {
                console.warn('[echora] Failed to refresh schedules on reconnect:', cause);
              });
              connect();
            }, 4000);
          }
        },
      );
    };
    connect();
    const offClick = window.echora.onScheduleNotificationClick(({ scheduleId, sessionId }) => {
      if (sessionId) {
        setSelectedId(sessionId);
        setPage('chat');
      } else {
        openBoard({ lens: 'scheduled', scheduleId });
      }
    });
    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      unsubscribe?.();
      offClick();
    };
  }, [bootstrap, refreshSchedules, refreshSessions]);
  useEffect(() => {
    if (!activeScheduleToast) return;
    const timer = window.setTimeout(() => setActiveScheduleToast(null), 9000);
    return () => window.clearTimeout(timer);
  }, [activeScheduleToast]);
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
        event.preventDefault(); openSettings('general');
      }
      if (event.metaKey && event.altKey && event.key.toLowerCase() === 'u') {
        event.preventDefault(); setActivityOpen(value => !value);
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n' && bootstrap && !searchOpen) {
        event.preventDefault();
        startDraft(draftProject ?? null);
      }
      if (
        (event.metaKey || event.ctrlKey)
        && !event.shiftKey
        && !event.altKey
        && event.key.toLowerCase() === 'b'
        && !searchOpen
        && !(event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable="true"]'))
      ) {
        event.preventDefault();
        openBoard();
      }
    };
    window.addEventListener('keydown', shortcuts);
    return () => window.removeEventListener('keydown', shortcuts);
  }, [bootstrap, draftProjectId, openBoard, openSettings, sidebarPreferences, searchOpen]);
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
  function selectHomeProject(project: SidebarProject | null) {
    setDraftSectionId(null);
    if (project) {
      selectProject(project);
      return;
    }
    setDraftProjectId(null);
    setProjectDraftCwd('');
    setRecentDirectory(null);
  }
  async function checkoutDraftBranch(branch: string, create: boolean) {
    if (!draftProject) throw new Error('选择项目后才能切换分支');
    const projectPath = draftProject.path;
    const context = await window.echora.checkoutProjectBranch(projectPath, branch, create);
    if (latestDraftProjectPath.current !== projectPath) return;
    setBranchContext(context);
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

  function openReviewItem(target: OpenReviewTarget) {
    const project = sidebarProjectForPath(latestSidebar.current.projects, target.projectPath);
    if (project) {
      setDraftSectionId(null);
      selectProject(project);
    }
    openBoard({
      lens: 'review',
      projectId: project?.id ?? undefined,
      reviewTarget: { cwd: target.projectPath, kind: target.kind, number: target.number },
    });
  }
  function setPanelOpen(open: boolean) {
    setRightPanel(open);
    localStorage.setItem(`echora.panel-open.${selectedId ?? 'draft'}`, String(open));
  }
  const updateStandaloneBrowser = useCallback(
    (updater: (current: { tabs: StandaloneBrowserTab[]; activeId: string }) => { tabs: StandaloneBrowserTab[]; activeId: string }) => {
      setStandaloneBrowser(current => {
        const next = updater(current);
        saveStandaloneBrowserState(next.tabs, next.activeId);
        return next;
      });
    },
    [],
  );
  const openUrlInSidePanel = useCallback((url: string) => {
    setPanelTab('browser');
    setPanelBrowserUrlRequest({ url, requestId: ++browserUrlRequestSequence.current });
    setRightPanel(true);
    localStorage.setItem(`echora.panel-open.${selectedId ?? 'draft'}`, 'true');
  }, [selectedId]);
  const openBrowserFullscreen = useCallback((tab: { tabId: string; url: string | null; title: string }) => {
    updateStandaloneBrowser(current => {
      const existing = current.tabs.find(entry => entry.id === tab.tabId);
      const tabs = existing
        ? current.tabs.map(entry =>
            entry.id === tab.tabId
              ? { ...entry, title: tab.title || entry.title, url: tab.url ?? entry.url, sessionId: selectedId ?? entry.sessionId ?? null }
              : entry,
          )
        : [
            ...current.tabs,
            {
              id: tab.tabId,
              title: tab.title || tab.url || '新标签页',
              url: tab.url,
              sessionId: selectedId,
            },
          ];
      return { tabs, activeId: tab.tabId };
    });
    setBrowserReturnToChat(true);
    setPage('browser');
  }, [selectedId, updateStandaloneBrowser]);
  const handleBrowserTabClosedFromSide = useCallback((tabId: string) => {
    updateStandaloneBrowser(current => removeStandaloneTab(current, tabId));
  }, [updateStandaloneBrowser]);
  const handleStandaloneNewTab = useCallback((url?: string) => {
    updateStandaloneBrowser(current => {
      if (url) {
        const existing = current.tabs.find(entry => entry.url === url);
        if (existing) return { ...current, activeId: existing.id };
      }
      const created: StandaloneBrowserTab = {
        id: crypto.randomUUID(),
        title: url ?? '新标签页',
        url: url ?? null,
        sessionId: selectedId,
      };
      return { tabs: [...current.tabs, created], activeId: created.id };
    });
  }, [selectedId, updateStandaloneBrowser]);
  const handleStandaloneCloseTab = useCallback((tabId: string) => {
    void window.echora.browserClose(tabId).catch(cause => setError(String(cause)));
    updateStandaloneBrowser(current => removeStandaloneTab(current, tabId, true));
  }, [updateStandaloneBrowser]);
  useEffect(() => {
    if (!selectedId || feed.loading || feed.id !== selectedId) return;
    let seen = seenModelUrlsBySession.current.get(selectedId);
    if (!seen) {
      seen = new Set(sessionModelUrls.map(item => item.url));
      seenModelUrlsBySession.current.set(selectedId, seen);
      return;
    }
    let newestUrl: string | null = null;
    for (const entry of feed.entries) {
      if (entry.kind !== 'assistant' || entry.streaming || !entry.text) continue;
      for (const item of extractUrlsFromText(entry.text)) {
        if (!seen.has(item.url)) {
          seen.add(item.url);
          newestUrl = item.url;
        }
      }
    }
    if (newestUrl && page === 'chat') {
      openUrlInSidePanel(newestUrl);
    }
  }, [selectedId, feed.id, feed.loading, feed.entries, sessionModelUrls, page, openUrlInSidePanel]);
  useEffect(() => {
    if (!window.echora) return;
    return window.echora.onBrowserAgentEvent(event => {
      updateStandaloneBrowser(current => {
        if (event.kind === 'close') {
          return removeStandaloneTab(current, event.tabId);
        }
        const existing = current.tabs.find(entry => entry.id === event.tabId);
        const tabs = existing
          ? current.tabs.map(entry =>
              entry.id === event.tabId
                ? {
                    ...entry,
                    title: event.title || entry.title,
                    url: event.url ?? entry.url,
                    sessionId: event.sessionId,
                    agentControlled: true,
                  }
                : entry,
            )
          : [
              ...current.tabs,
              {
                id: event.tabId,
                title: event.title || event.url || '新标签页',
                url: event.url ?? null,
                sessionId: event.sessionId,
                agentControlled: true,
              },
            ];
        return { tabs, activeId: event.tabId };
      });
      if (!selectedId || event.sessionId === selectedId) {
        setPanelBrowserAgentEvent({ ...event, eventId: ++browserAgentEventSequence.current });
        if (event.kind !== 'close') {
          setPanelTab('browser');
          setRightPanel(true);
          localStorage.setItem(`echora.panel-open.${selectedId ?? 'draft'}`, 'true');
        }
      }
    });
  }, [selectedId, updateStandaloneBrowser]);
  useEffect(() => {
    if (!window.echora) return;
    return window.echora.onBrowserOpenTab(event => {
      updateStandaloneBrowser(current => {
        const sourceIndex = current.tabs.findIndex(entry => entry.id === event.sourceTabId);
        if (sourceIndex < 0 && page !== 'browser') return current;
        if (current.tabs.some(entry => entry.id === event.tabId)) {
          return {
            tabs: current.tabs,
            activeId: event.activate ? event.tabId : current.activeId,
          };
        }
        const created: StandaloneBrowserTab = {
          id: event.tabId,
          title: event.url,
          url: event.url,
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        };
        const insertAt = sourceIndex >= 0 ? sourceIndex + 1 : current.tabs.length;
        const tabs = [
          ...current.tabs.slice(0, insertAt),
          created,
          ...current.tabs.slice(insertAt),
        ];
        return {
          tabs,
          activeId: event.activate ? event.tabId : current.activeId,
        };
      });
      setPanelBrowserOpenTabEvent({ ...event, eventId: ++browserOpenTabSequence.current });
    });
  }, [page, updateStandaloneBrowser]);
  function openImageInPanel(resource: ImageViewerResource) {
    registerImageViewerResource(resource);
    setImageViewerResource(null);
    setPanelImageRequest({ resource, requestId: ++imageRequestSequence.current });
    setPanelTab('image');
    setPanelOpen(true);
  }
  const homeDraftKey = JSON.stringify(['home', draftProjectId, draftSectionId, projectDraftCwd]);
  const mountedActiveComposerKey = getActiveComposerDraftKey();
  const targetComposerDraftKey = mountedActiveComposerKey
    ?? (selected ? (selected.kind === 'worker' ? null : selected.id) : homeDraftKey);

  function addImageToComposer(image: ComposerImage, sourceResource: ImageViewerResource) {
    const activeKey = getActiveComposerDraftKey();
    const targetKey = activeKey
      ?? (selected && selected.kind !== 'worker' ? selected.id : homeDraftKey);
    const currentDraft = composerDrafts.get(targetKey);
    if (currentDraft.pending) {
      throw new Error('当前消息正在发送，请稍候再添加到输入区。');
    }
    const matchAssetId = image.assetId ?? sourceResource.assetId;
    const existingImageIndex = currentDraft.images.findIndex(item =>
      item.id === sourceResource.id
      || item.id === image.id
      || (matchAssetId !== undefined && item.assetId === matchAssetId),
    );
    const existingRefIndex = existingImageIndex < 0
      ? currentDraft.references.findIndex(reference =>
        reference.kind === 'image'
        && ((matchAssetId !== undefined && reference.assetId === matchAssetId)
          || reference.image?.id === sourceResource.id
          || (sourceResource.metadata?.path && reference.path === sourceResource.metadata.path)),
      )
      : -1;

    if (existingImageIndex >= 0) {
      const nextImages = currentDraft.images.map((item, index) =>
        index === existingImageIndex
          ? {
              ...item,
              ...image,
              id: item.id,
            }
          : item,
      );
      checkedPromptWithReferences(currentDraft.text, currentDraft.references, nextImages);
      composerDrafts.update(targetKey, draft => ({ ...draft, images: nextImages }));
    } else if (existingRefIndex >= 0) {
      const nextReferences = currentDraft.references.map((reference, index) =>
        index === existingRefIndex
          ? {
              ...reference,
              ...(image.assetId ? { assetId: image.assetId } : {}),
              mimeType: image.mimeType,
              ...(image.metadata ? { metadata: image.metadata } : {}),
              image: {
                ...image,
                id: reference.image?.id ?? image.id,
              },
            }
          : reference,
      );
      checkedPromptWithReferences(currentDraft.text, nextReferences, currentDraft.images);
      composerDrafts.update(targetKey, draft => ({ ...draft, references: nextReferences }));
    } else {
      if (collectPromptImages(currentDraft.references, currentDraft.images).length >= maxAttachmentImages) {
        throw new Error(`单次最多上传 ${maxAttachmentImages} 张图片附件。`);
      }
      const nextImage: ComposerImage = {
        ...image,
        id: `img-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
      };
      const nextImages = [...currentDraft.images, nextImage];
      checkedPromptWithReferences(currentDraft.text, currentDraft.references, nextImages);
      composerDrafts.update(targetKey, draft => ({ ...draft, images: nextImages }));
    }

    if (page !== 'chat' && !activeKey) {
      setPage('chat');
      setImageViewerResource(null);
    }
  }
  function openPanelTab(tab: Exclude<PanelTab, 'image'>) {
    setPanelTab(tab);
    setPanelTabRequest({ tab, id: ++panelRequestSequence.current });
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
  async function submit(text: string, references: DraftFileReference[], images: ComposerImage[]) {
    if (!selected || !bootstrap) return;
    const command = await submitSessionCommand(selected.id, bootstrap.clientId, text, references, images);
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
    const sidebarSelector = page === 'files'
      ? '.file-page-sidebar'
      : page === 'browser'
        ? '.browser-page-sidebar'
        : page === 'board'
          ? '.board-sidebar'
          : page === 'custom'
            ? '.custom-page-sidebar'
            : '.sidebar';
    const sidebarElement = app.querySelector(sidebarSelector);
    const sidebarWidth = sidebarVisible && sidebarElement ? sidebarElement.getBoundingClientRect().width : 0;
    const initialWidth = draggingSidebar ? sidebarWidth : app.querySelector('.side-panel')!.getBoundingClientRect().width;
    const appWidth = app.clientWidth;
    const minWidth = draggingSidebar ? 288 : 320;
    const navigationRailWidth = 52;
    const maxWidth = Math.max(minWidth, draggingSidebar
      ? Math.min(480, appWidth - navigationRailWidth - (rightPanel && page === 'chat' ? 320 : 0) - 384)
      : appWidth - navigationRailWidth - sidebarWidth - 384);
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
  async function submitHome(
    text: string,
    references: DraftFileReference[],
    images: ComposerImage[],
    preference?: ComposerModelPreference,
  ) {
    const request = promptRequest(text, references, images);
    const effectiveHarness = preference?.harness ?? draftHarness;
    if (effectiveHarness !== draftHarness) {
      handleSelectDraftHarness(effectiveHarness);
    }
    // Worktree paths contain a random id, so key retries on the request
    // (project + base branch + custom worktree options), not on the checkout it produced.
    const signature = JSON.stringify([
      workspaceCwd, draftProjectId, draftSectionId, draftWorktree, draftBranch, draftDeviceId, effectiveHarness, draftWorktreeConfig,
    ]);
    const pending = pendingHomeSession.current?.signature === signature
      ? pendingHomeSession.current
      : null;
    let sessionCwd = pending?.cwd;
    if (sessionCwd === undefined) {
      sessionCwd = draftWorktree && draftProject
        ? (await window.echora.prepareTaskWorkspace(
          draftProject.path,
          'worktree',
          {
            deviceId: draftDeviceId,
            mode: draftWorktreeConfig.mode,
            baseRef: draftWorktreeConfig.baseRef.trim() || draftBranch || undefined,
            branchName: draftWorktreeConfig.branchName.trim() || undefined,
            worktreePath: draftWorktreeConfig.worktreePath.trim() || undefined,
            reusePath: draftWorktreeConfig.mode === 'reuse' ? (draftWorktreeConfig.reusePath.trim() || undefined) : undefined,
            projectId: draftProject.id,
          },
        )).cwd
        : workspaceCwd;
      pendingHomeSession.current = { signature, cwd: sessionCwd, session: null, preference: preference ?? null };
    }
    const session = pending?.session ?? (await window.echora.request<SessionRecord>('POST', '/sessions', {
      cwd: sessionCwd,
      projectId: draftProjectId,
      harness: effectiveHarness,
      title: text.trim().slice(0, 60) || images[0]?.name || '新会话',
      ...(preference && { model: preference.model, thinkingLevel: preference.thinkingLevel, explicitModel: preference.explicit }),
    }));
    if (pending?.session && preference && !sameModelPreference(pending.preference, preference)) {
      await window.echora.request('PATCH', `/sessions/${session.id}/model`, {
        ...preference.model,
        thinkingLevel: preference.thinkingLevel,
        explicit: preference.explicit,
      });
    }
    pendingHomeSession.current = { signature, cwd: sessionCwd, session, preference: preference ?? pending?.preference ?? null };
    await window.echora.request('POST', `/sessions/${session.id}/prompts`, {
      clientId: bootstrap!.clientId,
      ...request,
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
  const WorkspaceContainer = page === 'chat' ? 'main' : 'div';
  return (
    <ImageViewerContext.Provider value={imageViewerValue}>
    <ComposerModels ready={!!bootstrap}><div
      ref={root}
      className={`app page-${page} ${sidebarVisible ? '' : 'sidebar-hidden'} ${rightPanel && page === 'chat' ? 'panel-open' : ''} ${page === 'settings' ? 'settings-open' : ''}`}
    >
      <div className="titlebar" aria-label="窗口工具栏">
        <div className="titlebar-leading">
          {hasSidebar && (
            <button
              className="titlebar-sidebar-toggle"
              aria-label="切换侧边栏"
              title="切换侧边栏"
              onClick={() => setSidebarOpen((value) => !value)}
            >
              <Icon name={sidebarOpen ? 'sidebar-toggle' : 'sidebar-toggle-closed'} />
            </button>
          )}
          <div className="titlebar-history">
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
          </div>
        </div>
        {page === 'chat' && (
          <div className="titlebar-actions">
            <button
              aria-label="切换环境面板"
              aria-pressed={environmentPanelOpen}
              aria-expanded={environmentPanelOpen}
              title="环境面板"
              onClick={() => setEnvironmentPanelOpen(value => !value)}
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
      <NavigationRail
        page={page}
        boardAttentionCount={boardAttentionCount}
        onHome={() => startDraft(draftProject ?? null)}
        onBoard={() => openBoard()}
        onPlugins={() => setPage('custom')}
        onFiles={() => setPage('files')}
        onBrowser={() => { setBrowserReturnToChat(false); setPage('browser'); }}
        onSettings={() => openSettings('general')}
      />
          <aside className={`sidebar ${archivedSidebarOpen ? 'sidebar-archived' : ''}`} aria-label="主导航" aria-hidden={!chatSidebarVisible} inert={!chatSidebarVisible}>
            <div className="sidebar-brand">
              <div className="sidebar-brand-mode" title="Echora">
                <strong>Echora</strong>
              </div>
              <div className="sidebar-brand-actions">
              <button
                data-sidebar-tooltip={activityOpen ? '关闭活动视图' : '查看活动'} data-sidebar-tooltip-shortcut="⌥⌘U"
                aria-label="任务动态" aria-pressed={activityOpen} onClick={() => setActivityOpen(value => !value)}
              >
                <Icon name="activity" />
              </button>
              <button
                title="搜索会话"
                aria-label="打开会话搜索"
                onClick={() => { setSearchMode('chats'); setSearchOpen(true); }}
              >
                <Icon name="search" />
              </button>
              </div>
            </div>
            <button
              className="new-chat"
              aria-label="新建会话"
              onClick={() => {
                startDraft(draftProject ?? null);
              }}
              disabled={!bootstrap}
            >
              <Icon name="sidebar-new-chat" size={16} />
              <span>新聊天</span>
            </button>

            <SidebarProjects
              homeDirectory={bootstrap?.homeDirectory ?? ''} sessions={sessions} tasks={tasks} preferences={sidebarPreferences}
              view={sidebarView} onChange={updateSidebar} selectedId={page === 'chat' ? selectedId : null}
              onChooseRecentDirectory={() => void chooseWorkingDirectory('recent')} onResetRecentDirectory={() => setRecentDirectory(null)}
              draftProjectId={page === 'chat' ? draftProjectId : null}
              onNewInSection={id => { startDraft(null); setDraftSectionId(id); }}
              activityOpen={activityOpen}
              createProjectRequest={createProjectRequest}
              transientBlocked={searchOpen || !chatSidebarVisible}
              onProjectSelect={project => { setDraftSectionId(null); selectProject(project); }}
              onOpen={openSession} onNew={startDraft} refreshSessions={refreshSessions}
              archivedOpen={archivedSidebarOpen} onCloseArchived={() => setArchivedSidebarOpen(false)}
              onError={setError} onTransientChange={setSidebarOverlayOpen} ready={!!bootstrap}
            />
          </aside>
          <div
            className="resize-handle left-handle"
            onPointerDown={(event) => resize(event, 'left')}
          />
      <WorkspaceContainer className="workspace">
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
          <div className="welcome" />
        ) : page === 'files' ? (
          <FilePanel
            key={`files:${selected?.id ?? currentWorkingDirectory}`}
            sessionId={selected?.id ?? null}
            cwd={currentWorkingDirectory}
            active
            layout="page"
            sidebarOpen={sidebarOpen}
            onResizeSidebar={(event) => resize(event, 'left')}
            readOnly={selected?.kind === 'worker'}
            documentPath={filesPath}
            requestedFile={selected ? (requestedFile?.sessionId === selected.id ? requestedFile : null) : draftFile?.cwd === currentWorkingDirectory ? draftFile : null}
            onRequestHandled={() => { if (selected) setRequestedFile(null); else setDraftFile(null); }}
            onTitle={path => {
              setFilesPath(path);
              localStorage.setItem(`echora.files.path.${currentWorkingDirectory}`, path);
            }}
          />
        ) : page === 'browser' ? (
          <BrowserWorkspacePage
            tabs={standaloneBrowser.tabs}
            activeTabId={standaloneBrowser.activeId}
            sessionId={selected?.id ?? 'standalone'}
            sessionCwd={currentWorkingDirectory}
            sidebarOpen={sidebarOpen}
            browserVisible={!newSession && !searchOpen && !sidebarOverlayOpen && !imageViewerResource}
            modelUrls={sessionModelUrls}
            canReturnToChat={browserReturnToChat}
            onResizeSidebar={(event) => resize(event, 'left')}
            onReturnToChat={() => {
              setBrowserReturnToChat(false);
              setPage('chat');
            }}
            onSelectTab={tabId => updateStandaloneBrowser(current => ({ ...current, activeId: tabId }))}
            onNewTab={handleStandaloneNewTab}
            onCloseTab={handleStandaloneCloseTab}
            onRenameTab={(tabId, title) =>
              updateStandaloneBrowser(current => ({
                ...current,
                tabs: current.tabs.map(entry => entry.id === tabId ? { ...entry, title } : entry),
              }))
            }
            onUpdateTab={(tabId, title, url) =>
              updateStandaloneBrowser(current => ({
                ...current,
                tabs: current.tabs.map(entry =>
                  entry.id === tabId
                    ? { ...entry, title: title || entry.title, url: /^https?:\/\//.test(url) ? url : entry.url }
                    : entry,
                ),
              }))
            }
          />
        ) : page === 'board' ? (
          <BoardPage
            projects={orderedProjects}
            sessions={sessions.filter(session => !sidebarPreferences.archived.includes(session.id))}
            archivedSessionIds={sidebarPreferences.archived}
            schedules={schedules}
            scheduleNotifications={scheduleNotifications}
            clientId={bootstrap?.clientId ?? 'desktop'}
            device={bootstrap
              ? {
                  id: bootstrap.device.id,
                  name: bootstrap.device.name,
                  platform: bootstrap.device.platform,
                }
              : { id: 'local', name: 'local', platform: 'darwin' }}
            sidebarOpen={sidebarOpen}
            initialProjectId={draftProjectId}
            routeTarget={boardRouteTarget}
            onConsumeRouteTarget={() => setBoardRouteTarget(null)}
            onResizeSidebar={(event) => resize(event, 'left')}
            onOpenSession={sessionId => openSession(sessionId)}
            onStopTask={taskId => window.echora.request('POST', `/tasks/${taskId}/abort`).then(() => undefined)}
            onRefresh={async () => {
              await Promise.all([refreshSessions(), refreshSchedules()]);
            }}
            onRefreshSchedules={refreshSchedules}
            onMarkScheduleNotificationRead={markScheduleNotificationRead}
            onMarkAllScheduleNotificationsRead={markAllScheduleNotificationsRead}
            onAttentionCountChange={setBoardAttentionCount}
          />
        ) : page === 'custom' ? (
          <CustomPage
            session={selected}
            projects={sourceProjects}
            activeCwd={currentWorkingDirectory || null}
            sidebarOpen={sidebarOpen}
            onResizeSidebar={(event) => resize(event, 'left')}
          />
        ) : page === 'settings' ? (
          bootstrap ? (
            <SettingsPage
              bootstrap={bootstrap}
              session={selected}
              projects={sourceProjects}
              activeCwd={currentWorkingDirectory || null}
              initialSection={settingsSection}
              sectionRequestKey={settingsSectionRequestKey}
              theme={theme}
              onThemeChange={setTheme}
              environmentDefaultOpen={environmentDefaultOpen}
              onEnvironmentDefaultOpenChange={open => { setEnvironmentDefaultOpen(open); setEnvironmentPanelOpen(open); localStorage.setItem('echora.environmentDefaultOpen', String(open)); }}
              environmentShowRepository={environmentShowRepository}
              onEnvironmentShowRepositoryChange={value => { setEnvironmentShowRepository(value); localStorage.setItem('echora.environment.showRepository', String(value)); }}
              environmentShowPullRequest={environmentShowPullRequest}
              onEnvironmentShowPullRequestChange={value => { setEnvironmentShowPullRequest(value); localStorage.setItem('echora.environment.showPullRequest', String(value)); }}
              environmentShowEditor={environmentShowEditor}
              onEnvironmentShowEditorChange={value => { setEnvironmentShowEditor(value); localStorage.setItem('echora.environment.showEditor', String(value)); }}
              onOpenArchived={() => { setPage('chat'); setSidebarOpen(true); setArchivedSidebarOpen(true); }}
              onClose={() => {
                const location = navigation.entries[navigation.index];
                if (location) restoreLocation(location); else setPage('chat');
              }}
            />
          ) : null
        ) : (
          <div className={`chat-stage ${environmentPanelOpen ? 'is-env-open' : ''}`}>
            <div className="chat-main">
              {!selected ? (
                <div className="home-page">
                  <div className="home-hero">
                    <h1>
                      {draftProject || draftDirectory ? (
                        <>
                          你想让我们在{' '}
                          <button title={draftDirectory} onClick={() => void chooseWorkingDirectory(draftProject ? 'project' : 'recent')}>
                            {draftWorkspaceName}
                          </button>{' '}
                          中构建什么？
                        </>
                      ) : (
                        '你想让我们构建什么？'
                      )}
                    </h1>
                  </div>
                  <Composer
                    sessionId=""
                    workspaceCwd={workspaceCwd}
                    draftKey={homeDraftKey}
                    busy={false}
                    harness={draftHarness}
                    onChangeHarness={handleSelectDraftHarness}
                    onOpenSettings={() => openSettings('agent')}
                    topBar={(
                      <HomeContextBar
                        deviceLabel="此计算机"
                        devices={devices}
                        selectedDeviceId={draftDeviceId}
                        onSelectDevice={setDraftDeviceId}
                        project={draftProject ?? null}
                        projectlessDirectoryName={!draftProject && draftDirectory ? draftWorkspaceName : null}
                        projects={orderedProjects}
                        branchContext={branchContext}
                        worktreeEnabled={draftWorktree}
                        worktreeDraft={draftWorktreeConfig}
                        onWorktreeDraftChange={setDraftWorktreeConfig}
                        existingWorktrees={draftProjectWorktrees}
                        gitRefs={draftGitRefs}
                        defaultWorktreeRoot={devices.find(d => d.id === draftDeviceId)?.defaultWorktreeRoot ?? null}
                        onOpenWorktreeManager={() => openBoard({ lens: 'worktrees' })}
                        onSelectProject={selectHomeProject}
                        onCreateProject={() => setCreateProjectRequest(value => value + 1)}
                        onCheckoutBranch={checkoutDraftBranch}
                        onWorktreeChange={setDraftWorktree}
                      />
                    )}
                    onSubmit={submitHome}
                    onStop={async () => {}}
                  />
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
                  {isDisconnected(feed) && (
                    <div className="stream-error" role="alert">
                      <CircleAlert size={14} />
                      <span>
                        {streamErrorMessage(feed)}
                      </span>
                      <button onClick={feed.reconnect}>重新连接</button>
                    </div>
                  )}
                  <Conversation
                    key={`conversation:${selected.id}`}
                    entries={feed.entries}
                    loading={feed.loading}
                    runningTaskId={runningTaskId(feed.tasks)}
                    sessionId={selected.id}
                    sessionCwd={selected.cwd}
                    clientId={bootstrap?.clientId ?? 'desktop'}
                    readOnly={selected.kind === 'worker'}
                    onOpenUrl={openUrlInSidePanel}
                    onInteractionResponded={() => {
                      void refreshSessions();
                    }}
                  />
                  <Composer
                    key={`composer:${selected.id}`}
                    sessionId={selected.id}
                    busy={busy}
                    readOnly={selected.kind === 'worker'}
                    session={selected}
                    onOpenSettings={() => openSettings('agent')}
                    onSubmit={submit}
                    onStop={stop}
                  />
                </>
              )}
            </div>
            <EnvironmentPanel
              open={environmentPanelOpen}
              session={selected}
              draftHarness={draftHarness}
              cwd={currentWorkingDirectory}
              draftWorktree={draftWorktree}
              onDraftWorktreeChange={setDraftWorktree}
              showRepository={environmentShowRepository}
              showPullRequest={environmentShowPullRequest}
              showEditor={environmentShowEditor}
              lastGitHubUpdateId={feed.lastGitHubUpdateId}
              lastListUpdateId={feed.lastListUpdateId}
              onOpenSettings={() => {
                setEnvironmentPanelOpen(false);
                openSettings('general');
              }}
              onOpenChanges={() => {
                setEnvironmentPanelOpen(false);
                openPanelTab(selected ? 'diff' : 'files');
              }}
              onOpenEditorView={() => {
                setEnvironmentPanelOpen(false);
                openPanelTab('files');
              }}
              onOpenTerminal={() => {
                setEnvironmentPanelOpen(false);
                openPanelTab('terminal');
              }}
              onOpenWorktrees={() => {
                setEnvironmentPanelOpen(false);
                openBoard({ lens: 'worktrees' });
              }}
              onOpenReviewItem={target => {
                setEnvironmentPanelOpen(false);
                openReviewItem(target);
              }}
              onOpenCodeReview={() => {
                setEnvironmentPanelOpen(false);
                openBoard({ lens: 'review' });
              }}
              onOpenUrl={url => {
                setEnvironmentPanelOpen(false);
                openUrlInSidePanel(url);
              }}
              onBranchChanged={next => {
                if (!selected) setBranchContext(next);
              }}
            />
          </div>
        )}
      </WorkspaceContainer>
      {rightPanel && bootstrap && page === 'chat' && <>
        <div className="resize-handle right-handle" onPointerDown={event => resize(event, 'right')} />
        <SidePanel key={selected?.id ?? `draft:${workspaceCwd}`}
          session={selected ?? { id: `draft:${workspaceCwd}`, cwd: workspaceCwd, kind: 'draft' }}
          sessions={sessions} clientId={bootstrap.clientId} tab={panelTab} tabRequest={panelTabRequest} setTab={setPanelTab}
          onTabRequestHandled={id => setPanelTabRequest(current => current?.id === id ? null : current)}
          browserVisible={!newSession && !searchOpen && !sidebarOverlayOpen && !imageViewerResource}
          requestedFile={selected ? (requestedFile?.sessionId === selected.id ? requestedFile : null) : draftFile?.cwd === workspaceCwd ? draftFile : null}
          onFileRequestHandled={() => { if (selected) setRequestedFile(null); else setDraftFile(null); }}
          imageRequest={panelImageRequest}
          onImageRequestHandled={id => setPanelImageRequest(current => current?.requestId === id ? null : current)}
          onAddToComposer={targetComposerDraftKey ? addImageToComposer : undefined}
          showRepository={environmentShowRepository}
          showPullRequest={environmentShowPullRequest}
          lastGitHubUpdateId={feed.lastGitHubUpdateId}
          onOpenReviewItem={openReviewItem}
          modelUrls={sessionModelUrls}
          browserUrlRequest={panelBrowserUrlRequest}
          onBrowserUrlRequestHandled={requestId =>
            setPanelBrowserUrlRequest(current => current?.requestId === requestId ? null : current)
          }
          browserAgentEvent={panelBrowserAgentEvent}
          onBrowserAgentEventHandled={eventId =>
            setPanelBrowserAgentEvent(current => current?.eventId === eventId ? null : current)
          }
          browserOpenTabEvent={panelBrowserOpenTabEvent}
          onBrowserOpenTabEventHandled={eventId =>
            setPanelBrowserOpenTabEvent(current => current?.eventId === eventId ? null : current)
          }
          onOpenBrowserFullscreen={openBrowserFullscreen}
          onBrowserTabClosed={handleBrowserTabClosedFromSide}
          onOpenUrl={openUrlInSidePanel}
          onOpenSettings={() => openSettings('agent')}
          onClose={() => setPanelOpen(false)} refreshSessions={refreshSessions} />
      </>}
      {newSession && (
        <NewSessionDialog
          cwd={newSession.cwd}
          defaultHarness={draftHarness}
          harnesses={harnesses}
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
          setFilesPath(path);
          localStorage.setItem(`echora.files.path.${cwd}`, path);
          if (sessionId === null) setDraftFile({ cwd, path, kind, requestId: ++fileRequestSequence.current });
          else {
            openSession(sessionId);
            setRequestedFile({ sessionId, path, kind, requestId: ++fileRequestSequence.current });
          }
          setPage('files');
        }} />}
      <SidebarTooltipLayer />
    </div></ComposerModels>
    {imageViewerResource && (
      <ImageViewer
        resource={imageViewerResource}
        onClose={() => setImageViewerResource(null)}
        onOpenSidePanel={page === 'chat' ? openImageInPanel : undefined}
        onAddToComposer={targetComposerDraftKey ? addImageToComposer : undefined}
      />
    )}
    {activeScheduleToast && (
      <div className="global-schedule-toast" role="status">
        <div className="global-schedule-toast-head">
          <strong>
            定时任务{activeScheduleToast.status === 'completed' ? '已完成' : '执行异常'} · {activeScheduleToast.scheduleTitle}
          </strong>
          <button type="button" aria-label="关闭定时任务通知" onClick={() => setActiveScheduleToast(null)}>
            <X size={13} />
          </button>
        </div>
        <p>{activeScheduleToast.error ?? activeScheduleToast.summary ?? `设备 ${activeScheduleToast.deviceName}`}</p>
        <div className="global-schedule-toast-actions">
          {activeScheduleToast.sessionId ? (
            <button
              type="button"
              onClick={() => {
                const { id, sessionId } = activeScheduleToast;
                setActiveScheduleToast(null);
                void markScheduleNotificationRead(id).catch((cause) => {
                  console.warn('[echora] Failed to mark schedule notification read:', cause);
                });
                openSession(sessionId!);
              }}
            >
              打开会话
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              const target = activeScheduleToast;
              setActiveScheduleToast(null);
              void markScheduleNotificationRead(target.id).catch((cause) => {
                console.warn('[echora] Failed to mark schedule notification read:', cause);
              });
              openBoard({ lens: 'scheduled', scheduleId: target.scheduleId });
            }}
          >
            查看详情
          </button>
        </div>
      </div>
    )}
    </ImageViewerContext.Provider>
  );
}

function NewSessionDialog({
  cwd: initialCwd,
  defaultHarness,
  harnesses,
  onClose,
  onCreate,
}: {
  cwd: string;
  defaultHarness: AgentHarnessId;
  harnesses: HarnessDescriptor[];
  onClose(): void;
  onCreate(session: SessionRecord): Promise<void>;
}) {
  const { catalog } = useModelCatalog();
  const [cwd, setCwd] = useState(initialCwd);
  const [title, setTitle] = useState('');
  const [harness, setHarness] = useState<AgentHarnessId>(defaultHarness);
  const [selectedModelKey, setSelectedModelKey] = useState('');
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | ''>('');
  const [provider, setProvider] = useState('');
  const [modelId, setModelId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const harnessModels = useMemo(
    () => catalog?.byHarness?.[harness]?.models ?? catalog?.models.filter((m) => (m.harness ?? 'pi') === harness) ?? [],
    [catalog, harness],
  );
  const selectedModel = useMemo(
    () => harnessModels.find((m) => `${m.provider}::${m.modelId}` === selectedModelKey) ?? null,
    [harnessModels, selectedModelKey],
  );
  const effortLevels = useMemo(
    () => (selectedModel ? resolveModelEfforts(selectedModel) : []),
    [selectedModel],
  );
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pending && !isImageViewerOverlayOpen()) onClose();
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
      const explicitModelSelection = selectedModel
        ? { provider: selectedModel.provider, modelId: selectedModel.modelId }
        : provider.trim()
          ? { provider: provider.trim(), modelId: modelId.trim() }
          : undefined;
      const session = await window.echora.request<SessionRecord>('POST', '/sessions', {
        cwd,
        harness,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(explicitModelSelection ? { model: explicitModelSelection, explicitModel: true } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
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
        <p>选择 agent 引擎与工作目录。</p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <label>
            Agent 引擎
            <select
              aria-label="Agent 引擎"
              value={harness}
              onChange={(event) => {
                const next = isAgentHarnessId(event.target.value) ? event.target.value : DEFAULT_DRAFT_HARNESS;
                setHarness(next);
                setSelectedModelKey('');
                setThinkingLevel('');
              }}
            >
              {HARNESS_ORDER.map((id) => {
                const desc = harnesses.find((item) => item.id === id);
                const suffix = desc && !desc.installed ? '（未安装）' : '';
                return (
                  <option key={id} value={id}>
                    {harnessDisplayName(id)}{suffix}
                  </option>
                );
              })}
            </select>
          </label>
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
              指定模型<span>可选 · 默认使用 {harnessDisplayName(harness)} 配置</span>
            </summary>
            {harnessModels.length > 0 && (
              <label>
                从列表选择模型
                <select
                  aria-label="从列表选择模型"
                  value={selectedModelKey}
                  onChange={(event) => {
                    setSelectedModelKey(event.target.value);
                    setThinkingLevel('');
                  }}
                >
                  <option value="">默认模型</option>
                  {harnessModels.map((model) => {
                    const key = `${model.provider}::${model.modelId}`;
                    return (
                      <option key={key} value={key}>
                        {model.displayName ?? model.name} ({model.provider})
                      </option>
                    );
                  })}
                </select>
              </label>
            )}
            {effortLevels.length > 0 && (
              <label>
                推理强度
                <select
                  aria-label="推理强度"
                  value={thinkingLevel}
                  onChange={(event) => setThinkingLevel((event.target.value as ThinkingLevel) || '')}
                >
                  <option value="">引擎默认</option>
                  {effortLevels.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
              </label>
            )}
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
