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
  ScheduledNotificationRecord,
  ScheduledTaskRecord,
  SessionRecord,
  TaskRecord,
  TaskSummary,
} from '../src/domain.js';
import { Composer } from './Composer';
import { ComposerModels, type ComposerModelPreference } from './composer-model';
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
import { TasksPage, type CreateTaskInput, type CreateTaskResult } from './TasksPage';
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
import { PullRequestsPage, type CodeReviewChatHandoff, type RequestedReviewSelection } from './PullRequestsPage';
import { HomeContextBar, defaultHomeWorktreeDraft, type HomeWorktreeDraft } from './HomeContextBar';
import { WorktreesPage } from './WorktreesPage';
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

type Page = 'chat' | 'tasks' | 'worktrees' | 'custom' | 'files' | 'browser' | 'pullRequests' | 'settings';
type NavigationLocation = { page: 'chat'; sessionId: string }
  | { page: 'chat'; sessionId: null; projectId: string | null; sectionId: string | null; cwd: string }
  | { page: 'tasks' | 'worktrees' | 'custom' | 'files' | 'browser' | 'pullRequests' };

function sameNavigationLocation(left: NavigationLocation | undefined, right: NavigationLocation): boolean {
  if (!left || left.page !== right.page) return false;
  if (left.page !== 'chat' || right.page !== 'chat') return true;
  if (left.sessionId !== null || right.sessionId !== null) return left.sessionId === right.sessionId;
  return left.projectId === right.projectId && left.sectionId === right.sectionId && left.cwd === right.cwd;
}

const promptImages = (images: ReadonlyArray<{ dataUrl: string; assetId?: string }>) => images.flatMap(image => {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(image.dataUrl);
  return match
    ? [{ type: 'image' as const, mimeType: match[1]!, data: match[2]!, ...(image.assetId ? { assetId: image.assetId } : {}) }]
    : [];
});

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
  const [requestedScheduleId, setRequestedScheduleId] = useState<string | null>(null);
  const [sidebarPreferences, setSidebarPreferences] = useState(defaultSidebarPreferences);
  const latestSidebar = useRef(sidebarPreferences);
  const [sidebarOverlayOpen, setSidebarOverlayOpen] = useState(false);
  const [archivedSidebarOpen, setArchivedSidebarOpen] = useState(false);
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  const [draftSectionId, setDraftSectionId] = useState<string | null>(null);
  const [draftWorktree, setDraftWorktree] = useState(false);
  const [draftWorktreeConfig, setDraftWorktreeConfig] = useState<HomeWorktreeDraft>(defaultHomeWorktreeDraft);
  const [draftDeviceId, setDraftDeviceId] = useState<string>('local');
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([]);
  const [draftProjectWorktrees, setDraftProjectWorktrees] = useState<WorktreeSummary[]>([]);
  const [draftGitRefs, setDraftGitRefs] = useState<WorktreeRefsSnapshot | null>(null);
  const [branchContext, setBranchContext] = useState<ProjectBranchContext | null>(null);
  const draftBranch = branchContext?.currentBranch ?? null;
  const [activityOpen, setActivityOpen] = useState(false);
  const [createProjectRequest, setCreateProjectRequest] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [page, setPage] = useState<Page>('chat');
  const [navigation, setNavigation] = useState<{ entries: NavigationLocation[]; index: number }>({ entries: [], index: -1 });
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [sidebar, setSidebar] = useState(true);
  const hasSidebar = page !== 'settings';
  const sidebarOpen = sidebar;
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
  const [requestedReview, setRequestedReview] = useState<RequestedReviewSelection | null>(null);
  useEffect(() => {
    if (page !== 'pullRequests') setRequestedReview(null);
  }, [page]);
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
  const reviewRequestSequence = useRef(0);
  const pendingHomeHandoffs = useRef<Map<string, CodeReviewChatHandoff>>(new Map());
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
  const filesCwd = currentWorkingDirectory;
  const orderedProjects = useMemo(
    () => orderSidebarProjects(sidebarPreferences.projects, sidebarPreferences.projectOrder),
    [sidebarPreferences.projectOrder, sidebarPreferences.projects],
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
      window.echora.request<WorktreeSummary[]>('POST', '/worktrees/list', { repoPaths: [draftProject.path] }, targetDevice).catch(() => []),
      window.echora.request<WorktreeRefsSnapshot>('GET', `/worktrees/refs?${new URLSearchParams({ cwd: draftProject.path })}`, undefined, targetDevice).catch(() => null),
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
    if (!bootstrap || !window.echora?.listDevices) return;
    void window.echora.listDevices().then(setDevices).catch(() => {});
  }, [bootstrap, page]);
  useEffect(() => {
    setFilesPath(filesCwd ? localStorage.getItem(`echora.files.path.${filesCwd}`) : null);
  }, [filesCwd]);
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
      void refreshSchedules().catch(() => {});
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
    if (!bootstrap || !window.echora) return;
    let active = true;
    let unsubscribe: (() => void) | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      if (!active || !window.echora) return;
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
            void refreshSessions().catch(() => {});
          } else if (event.type === 'schedule.notification') {
            const notification = event.data as ScheduledNotificationRecord;
            setScheduleNotifications(current => [notification, ...current.filter(item => item.id !== notification.id)].slice(0, 50));
            setActiveScheduleToast(notification);
            void refreshSessions().catch(() => {});
          }
        },
        status => {
          if (status.state === 'disconnected' && active) {
            reconnectTimer = setTimeout(() => {
              void refreshSchedules().catch(() => {});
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
        setRequestedScheduleId(scheduleId);
        setPage('tasks');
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
  function resetDraftTarget(project: SidebarProject | null) {
    setRequestedFile(null);
    setDraftFile(null);
    setDraftSectionId(null);
    selectProject(project);
    setSelectedId(null);
    setPage('chat');
  }
  function startDraft(project: SidebarProject | null) {
    resetDraftTarget(project);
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
  function openChatDraft(input: CodeReviewChatHandoff | { projectId: string | null; text: string }) {
    const project = input.projectId
      ? latestSidebar.current.projects.find(candidate => candidate.id === input.projectId) ?? null
      : null;
    resetDraftTarget(project);
    const cwd = project?.hasSources ? project.path : '';
    const key = JSON.stringify(['home', project?.id ?? null, null, cwd]);
    if ('repository' in input) {
      pendingHomeHandoffs.current.set(key, input);
      if (project?.path && cwd !== project.path) {
        pendingHomeHandoffs.current.set(JSON.stringify(['home', project.id, null, project.path]), input);
      }
    } else {
      pendingHomeHandoffs.current.delete(key);
    }
    composerDrafts.update(key, current => ({ ...current, text: input.text, references: [] }));
  }

  function openReviewItem(target: OpenReviewTarget) {
    const project = sidebarProjectForPath(latestSidebar.current.projects, target.projectPath);
    if (project) {
      setDraftSectionId(null);
      selectProject(project);
    }
    const requestId = reviewRequestSequence.current + 1;
    reviewRequestSequence.current = requestId;
    setRequestedReview({ ...target, requestId });
    setPage('pullRequests');
  }
  async function createPanelTask(input: CreateTaskInput): Promise<CreateTaskResult> {
    if (!bootstrap) throw new Error('Desktop runtime is not ready');
    const project = input.projectId
      ? latestSidebar.current.projects.find(candidate => candidate.id === input.projectId) ?? null
      : null;
    const projectCwd = project?.hasSources ? project.path : workspaceCwd;
    if (!projectCwd) throw new Error('Choose a project before creating a task');
    const requestedPrompt = input.prompt.trim()
      || (input.images.length > 0 ? `Inspect the attached image: ${input.images[0]!.name}` : '');
    if (!requestedPrompt) throw new Error('Describe the task before creating it');
    const modeInstruction = input.mode === 'plan'
      ? 'Plan first. Inspect the workspace and propose a concrete implementation plan before editing files.'
      : input.mode === 'debug'
        ? 'Debug this systematically: reproduce the issue, identify the root cause, make the smallest safe fix, and verify it.'
        : '';
    const permissionInstruction = input.permission === 'read-only'
      ? 'Do not modify files. Inspect the workspace and report findings only.'
      : input.permission === 'workspace'
        ? `Only read or modify files inside ${projectCwd}.`
        : '';
    const goalInstruction = input.sendAsGoal
      ? 'Treat this as a durable goal and continue until it is complete or you need user input.'
      : '';
    const prompt = [modeInstruction, permissionInstruction, goalInstruction, requestedPrompt]
      .filter(Boolean).join('\n\n');
    const separator = input.model?.indexOf('/') ?? -1;
    const model = separator > 0 && input.model
      ? {
          provider: input.model.slice(0, separator),
          modelId: input.model.slice(separator + 1),
        }
      : null;
    const workspace = await window.echora.prepareTaskWorkspace(
      projectCwd,
      input.environment,
      input.environment === 'worktree'
        ? {
            deviceId: input.deviceId,
            mode: input.worktreeMode,
            baseRef: input.worktreeBaseRef,
            branchName: input.worktreeBranchName,
            worktreePath: input.worktreePath,
            reusePath: input.worktreeReusePath,
            projectId: input.projectId,
          }
        : undefined,
    );
    const session = await window.echora.request<SessionRecord>('POST', '/sessions', {
      cwd: workspace.cwd,
      title: prompt.slice(0, 60),
      ...(model ? { model, explicitModel: true } : {}),
      ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
    });
    placeNewSession(session, input.projectId);
    if (input.sendAsDraft) {
      composerDrafts.update(session.id, current => ({ ...current, text: prompt, references: [] }));
      try { await refreshSessions(); } catch (cause) { setError(String(cause)); }
      return { sessionId: session.id, branch: workspace.branch };
    }
    const task = await window.echora.request<TaskRecord>('POST', `/sessions/${session.id}/prompts`, {
      clientId: bootstrap.clientId,
      text: prompt,
      images: promptImages(input.images),
    });
    try { await refreshSessions(); } catch (cause) { setError(String(cause)); }
    return { sessionId: session.id, taskId: task.id, branch: workspace.branch };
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
              sessionId: selectedId ?? null,
            },
          ];
      return { tabs, activeId: tab.tabId };
    });
    setBrowserReturnToChat(true);
    setPage('browser');
  }, [selectedId, updateStandaloneBrowser]);
  const handleBrowserTabClosedFromSide = useCallback((tabId: string) => {
    updateStandaloneBrowser(current => {
      if (!current.tabs.some(entry => entry.id === tabId)) return current;
      const remaining = current.tabs.filter(entry => entry.id !== tabId);
      if (!remaining.length) {
        const fallback: StandaloneBrowserTab = { id: crypto.randomUUID(), title: '新标签页', url: null };
        return { tabs: [fallback], activeId: fallback.id };
      }
      return {
        tabs: remaining,
        activeId: current.activeId === tabId ? remaining[0]!.id : current.activeId,
      };
    });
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
        sessionId: selectedId ?? null,
      };
      return { tabs: [...current.tabs, created], activeId: created.id };
    });
  }, [selectedId, updateStandaloneBrowser]);
  const handleStandaloneCloseTab = useCallback((tabId: string) => {
    void window.echora.browserClose(tabId).catch(cause => setError(String(cause)));
    updateStandaloneBrowser(current => {
      const index = current.tabs.findIndex(entry => entry.id === tabId);
      const remaining = current.tabs.filter(entry => entry.id !== tabId);
      if (!remaining.length) {
        const fallback: StandaloneBrowserTab = { id: crypto.randomUUID(), title: '新标签页', url: null };
        return { tabs: [fallback], activeId: fallback.id };
      }
      return {
        tabs: remaining,
        activeId: current.activeId === tabId ? remaining[Math.min(index, remaining.length - 1)]!.id : current.activeId,
      };
    });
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
    if (!window.echora?.onBrowserAgentEvent) return;
    return window.echora.onBrowserAgentEvent(event => {
      updateStandaloneBrowser(current => {
        if (event.kind === 'close') {
          if (!current.tabs.some(entry => entry.id === event.tabId)) return current;
          const remaining = current.tabs.filter(entry => entry.id !== event.tabId);
          if (!remaining.length) {
            const fallback: StandaloneBrowserTab = { id: crypto.randomUUID(), title: '新标签页', url: null };
            return { tabs: [fallback], activeId: fallback.id };
          }
          return {
            tabs: remaining,
            activeId: current.activeId === event.tabId ? remaining[0]!.id : current.activeId,
          };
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
    if (!window.echora?.onBrowserOpenTab) return;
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
        : page === 'pullRequests'
          ? '.cr-list-pane'
          : page === 'tasks'
            ? '.tasks-page-sidebar'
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
    // Worktree paths contain a random id, so key retries on the request
    // (project + base branch + custom worktree options), not on the checkout it produced.
    const signature = JSON.stringify([
      workspaceCwd, draftProjectId, draftSectionId, draftWorktree, draftBranch, draftDeviceId, draftWorktreeConfig,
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
    const draftKey = JSON.stringify(['home', draftProjectId, draftSectionId, projectDraftCwd]);
    const handoff = pendingHomeHandoffs.current.get(draftKey)
      ?? (draftProjectId ? pendingHomeHandoffs.current.get(JSON.stringify(['home', draftProjectId, null, sessionCwd])) : undefined);
    if (handoff && (handoff.issue || handoff.pullRequest)) {
      pendingHomeHandoffs.current.delete(draftKey);
      pendingHomeHandoffs.current.delete(JSON.stringify(['home', draftProjectId, null, sessionCwd]));
      await window.echora.request('POST', `/sessions/${encodeURIComponent(session.id)}/github/links`, {
        ...(handoff.issue
          ? {
              kind: 'issue' as const,
              number: handoff.issue.number,
              issueNumber: handoff.issue.number,
              issueTitle: handoff.issue.title,
              issueUrl: handoff.issue.url,
            }
          : {}),
        ...(handoff.pullRequest
          ? {
              kind: 'pullRequest' as const,
              number: handoff.pullRequest.number,
              prNumber: handoff.pullRequest.number,
              prTitle: handoff.pullRequest.title,
              prUrl: handoff.pullRequest.url,
              prHeadRef: handoff.pullRequest.headRefName,
              prBaseRef: handoff.pullRequest.baseRefName,
            }
          : {}),
        linkSource: 'handoff' as const,
      }).catch(() => undefined);
    }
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
              onClick={() => setSidebar((value) => !value)}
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
        onHome={() => startDraft(draftProject ?? null)}
        onTasks={() => setPage('tasks')}
        onWorktrees={() => setPage('worktrees')}
        onPlugins={() => setPage('custom')}
        onPullRequests={() => setPage('pullRequests')}
        onFiles={() => setPage('files')}
        onBrowser={() => { setBrowserReturnToChat(false); setPage('browser'); }}
        onSettings={() => setPage('settings')}
      />
        <>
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
          <div className="welcome" />
        ) : page === 'files' ? (
          <FilePanel
            key={`files:${selected?.id ?? filesCwd}`}
            sessionId={selected?.id ?? null}
            cwd={filesCwd}
            active
            layout="page"
            sidebarOpen={sidebarOpen}
            onResizeSidebar={(event) => resize(event, 'left')}
            readOnly={selected?.kind === 'worker'}
            documentPath={filesPath}
            requestedFile={selected ? (requestedFile?.sessionId === selected.id ? requestedFile : null) : draftFile?.cwd === filesCwd ? draftFile : null}
            onRequestHandled={() => { if (selected) setRequestedFile(null); else setDraftFile(null); }}
            onTitle={path => {
              setFilesPath(path);
              localStorage.setItem(`echora.files.path.${filesCwd}`, path);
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
        ) : page === 'pullRequests' ? (
          <PullRequestsPage projects={sidebarPreferences.projects} sessions={sessions} clientId={bootstrap?.clientId ?? ''} selectedProjectId={draftProjectId}
            requestedSelection={requestedReview}
            listOpen={sidebarOpen}
            onResizeSidebar={(event) => resize(event, 'left')}
            onProjectChange={id => {
              setDraftSectionId(null);
              selectProject(sidebarPreferences.projects.find(project => project.id === id));
            }}
            onOpenSession={sessionId => openSession(sessionId)}
            onOpenInChat={openChatDraft} />
        ) : page === 'tasks' ? (
          <TasksPage
            projects={sidebarPreferences.projects}
            sessions={sessions.filter(session => !sidebarPreferences.archived.includes(session.id))}
            tasks={tasks}
            schedules={schedules}
            scheduleNotifications={scheduleNotifications}
            clientId={bootstrap?.clientId ?? ''}
            device={bootstrap ? { id: bootstrap.device.id, name: bootstrap.device.name } : { id: 'local', name: 'local' }}
            requestedScheduleId={requestedScheduleId}
            onClearRequestedSchedule={() => setRequestedScheduleId(null)}
            onRefreshSchedules={refreshSchedules}
            onMarkScheduleNotificationRead={markScheduleNotificationRead}
            onMarkAllScheduleNotificationsRead={markAllScheduleNotificationsRead}
            initialProjectId={draftProjectId}
            sidebarOpen={sidebarOpen}
            onResizeSidebar={(event) => resize(event, 'left')}
            onRefresh={async () => {
              await Promise.all([refreshSessions(), refreshSchedules()]);
            }}
            onOpen={openSession}
            onCreateTask={createPanelTask}
            onOpenDraft={openChatDraft}
            onSendToSession={async (sessionId, text, images) => {
              if (!bootstrap) throw new Error('Desktop runtime is not ready');
              await window.echora.request('POST', `/sessions/${sessionId}/prompts`, {
                clientId: bootstrap.clientId,
                text,
                images: promptImages(images),
              });
            }}
            onStopTask={taskId => window.echora.request('POST', `/tasks/${taskId}/abort`).then(() => undefined)}
            onRenameSession={async (sessionId, title) => {
              await window.echora.request('PATCH', `/sessions/${sessionId}`, { title });
              await refreshSessions();
            }}
            onArchiveSession={async sessionId => {
              await abortPendingTasks(tasks.filter(task => task.sessionId === sessionId));
              const current = latestSidebar.current;
              updateSidebar({
                ...current,
                archived: current.archived.includes(sessionId)
                  ? current.archived
                  : [...current.archived, sessionId],
                unread: current.unread.filter(id => id !== sessionId),
              });
            }}
          />
        ) : page === 'worktrees' ? (
          <WorktreesPage
            projects={orderedProjects}
            sessions={sessions}
            clientId={bootstrap?.clientId ?? 'desktop'}
            sidebarOpen={sidebarOpen}
            onResizeSidebar={(event) => resize(event, 'left')}
            onOpenSession={openSession}
            onReuseWorktreeInNewSession={async (wt) => {
              const session = await window.echora.request<SessionRecord>('POST', '/sessions', {
                cwd: wt.path,
                title: wt.branch ? `Worktree: ${wt.branch}` : 'Worktree 会话',
              });
              const matchedProject = sidebarProjectForPath(orderedProjects, wt.repoRoot);
              const placed = placeNewSession(session, matchedProject?.id ?? null);
              await refreshSessions();
              openSession(session.id, placed);
            }}
            onRefreshSessions={refreshSessions}
          />
        ) : page === 'custom' ? (
          <CustomPage
            session={selected}
            projects={orderedProjects.filter(p => p.hasSources).map(p => ({ id: p.id, name: p.name, path: p.path }))}
            activeCwd={currentWorkingDirectory || null}
            sidebarOpen={sidebarOpen}
            onResizeSidebar={(event) => resize(event, 'left')}
          />
        ) : page === 'settings' && bootstrap ? (
          <SettingsPage
            bootstrap={bootstrap}
            session={selected}
            projects={orderedProjects.filter(p => p.hasSources).map(p => ({ id: p.id, name: p.name, path: p.path }))}
            activeCwd={currentWorkingDirectory || null}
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
            onOpenArchived={() => { setPage('chat'); setSidebar(true); setArchivedSidebarOpen(true); }}
            onClose={() => {
              const location = navigation.entries[navigation.index];
              if (location) restoreLocation(location); else setPage('chat');
            }}
          />
        ) : !selected ? (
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
              draftKey={JSON.stringify(['home', draftProjectId, draftSectionId, projectDraftCwd])}
              busy={false}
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
                  onOpenWorktreeManager={() => setPage('worktrees')}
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
              readOnly={selected.kind === 'worker'}
              onOpenUrl={openUrlInSidePanel}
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
        {!starting && page === 'chat' && (
          <EnvironmentPanel
            open={environmentPanelOpen}
            session={selected}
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
              setPage('settings');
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
              setPage('worktrees');
            }}
            onOpenReviewItem={target => {
              setEnvironmentPanelOpen(false);
              openReviewItem(target);
            }}
            onOpenCodeReview={() => {
              setEnvironmentPanelOpen(false);
              setPage('pullRequests');
            }}
            onOpenUrl={url => {
              setEnvironmentPanelOpen(false);
              openUrlInSidePanel(url);
            }}
            onBranchChanged={next => {
              if (!selected) setBranchContext(next);
            }}
          />
        )}
      </div>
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
                const target = activeScheduleToast;
                setActiveScheduleToast(null);
                void markScheduleNotificationRead(target.id).catch(() => {});
                if (target.sessionId) openSession(target.sessionId);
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
              void markScheduleNotificationRead(target.id).catch(() => {});
              setRequestedScheduleId(target.scheduleId);
              setPage('tasks');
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
