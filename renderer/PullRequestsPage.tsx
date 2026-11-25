import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type {
  GitHubAccountsSnapshot,
  GitHubActor,
  GitHubCheck,
  GitHubComment,
  GitHubInboxItem,
  GitHubInboxList,
  GitHubIssueDetail,
  GitHubLabel,
  GitHubLifecycleItem,
  PullRequestAction,
  PullRequestDetail,
  PullRequestDiff,
  PullRequestMergeMethod,
  PullRequestReviewEvent,
  PullRequestStack,
  SessionEnvironmentSnapshot,
} from '../desktop/contracts.js';
import type { SessionRecord } from '../src/domain.js';
import { AssistantMarkdown } from './AssistantMarkdown';
import { lifecycleStageLabel, lifecycleStageTone } from './ChatEnvironmentBar';
import { Composer } from './Composer';
import { Conversation } from './Conversation';
import { GitHubAccountPanel } from './GitHubAccountPanel';
import { FileGlyph } from './WorkspaceFiles';
import { menuItems, moveMenuFocus, trapDialogTab, useFocusRefresh } from './focus';
import { Icon } from './Icon';
import { isImageViewerOverlayOpen } from './image-viewer-context';
import { imageOnlyPromptText, promptRequest, type ComposerImage, type FileReference } from './model';
import type { SidebarProject } from './sidebar-state';
import { useDictation } from './use-dictation';
import { useSession } from './use-session';
import { changedFiles } from './workspace-diff';
import './pull-requests.css';

type ItemKind = 'pullRequest' | 'issue';
type KindFilter = 'all' | ItemKind;
type StateFilter = 'open' | 'closed' | 'merged';
type InvolvementFilter = 'everything' | 'involved' | 'reviewRequested' | 'authored' | 'assigned';
type SortFilter = 'newest' | 'updated';
type ListMenu = 'sort' | 'filter' | 'more' | null;
type DetailTab = 'summary' | 'changes' | 'timeline';
type DetailLoad =
  | { status: 'loading' }
  | { status: 'ready'; detail: PullRequestDetail | GitHubIssueDetail }
  | { status: 'error'; message: string };
type Selection = { kind: ItemKind; repository: string; number: number; projectPath: string };
type LoadedItem = GitHubInboxItem & {
  projectPath: string;
  projectName: string;
  projectPaths: string[];
  projectNames: string[];
};
type SourceResult =
  | { project: SidebarProject; status: 'ready'; data: GitHubInboxList }
  | { project: SidebarProject; status: 'error'; message: string };
type Toast = { id: number; tone: 'info' | 'error' | 'success'; title: string; description?: string };
type Reference =
  | { kind: ItemKind; repository: string; number: number }
  | { kind: 'any'; repository: null; number: number }
  | null;

export interface CodeReviewChatHandoff {
  projectId: string;
  projectPath: string;
  repository: string;
  title: string;
  text: string;
  issue?: { number: number; title: string; url: string };
  pullRequest?: { number: number; title: string; url: string; headRefName: string; baseRefName: string };
}

export interface RequestedReviewSelection {
  kind: ItemKind;
  repository: string;
  number: number;
  projectPath: string;
  requestId: number;
}

interface Preferences {
  version: 1;
  kind: KindFilter;
  state: StateFilter;
  involvement: InvolvementFilter;
  projectIds: string[];
  labels: string[];
  sort: SortFilter;
  pinned: string[];
  listWidth: number | null;
}

const PREFERENCES_KEY = 'echora.codeReview.v1';
const SELECTION_KEY = 'echora.codeReview.selection.v1';
const URL_PREFERENCES_KEY = 'review';
const URL_SELECTION_KEY = 'reviewItem';
const URL_QUERY_KEY = 'reviewQuery';
const URL_WIDTH_KEY = 'reviewWidth';
const INITIAL_PREFERENCES: Preferences = {
  version: 1,
  kind: 'all',
  state: 'open',
  involvement: 'everything',
  projectIds: [],
  labels: [],
  sort: 'newest',
  pinned: [],
  listWidth: null,
};

function normalizePreferences(value: Partial<Preferences>): Preferences {
  const kind = value.kind === 'pullRequest' || value.kind === 'issue' ? value.kind : 'all';
  const state = value.state === 'closed' || value.state === 'merged' ? value.state : 'open';
  const involvement = ['involved', 'reviewRequested', 'authored', 'assigned'].includes(value.involvement ?? '')
    ? value.involvement as InvolvementFilter
    : 'everything';
  return {
    version: 1,
    kind,
    state,
    involvement,
    projectIds: Array.isArray(value.projectIds) ? value.projectIds.filter(item => typeof item === 'string') : [],
    labels: Array.isArray(value.labels) ? value.labels.filter(item => typeof item === 'string') : [],
    sort: value.sort === 'updated' ? 'updated' : 'newest',
    pinned: Array.isArray(value.pinned) ? value.pinned.filter(item => typeof item === 'string') : [],
    listWidth: typeof value.listWidth === 'number' && Number.isFinite(value.listWidth)
      ? Math.min(416, Math.max(256, value.listWidth))
      : null,
  };
}

function readUrlPreferences(): Partial<Preferences> {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get(URL_PREFERENCES_KEY);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Partial<Preferences>;
  } catch {
    return {};
  }
}

function readPreferences(): Preferences {
  try {
    const raw = localStorage.getItem(PREFERENCES_KEY);
    const stored = raw ? JSON.parse(raw) as Partial<Preferences> : {};
    const url = readUrlPreferences();
    const params = new URLSearchParams(window.location.search);
    const widthValue = params.get(URL_WIDTH_KEY);
    const urlWidth = widthValue !== null && Number.isFinite(Number(widthValue))
      ? Number(widthValue)
      : undefined;
    return normalizePreferences({
      ...stored,
      ...url,
      ...(urlWidth === undefined ? {} : { listWidth: urlWidth }),
    });
  } catch {
    return INITIAL_PREFERENCES;
  }
}

function parseSelection(read: () => string | null): Selection | null {
  try {
    const raw = read();
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<Selection>;
    if ((value.kind === 'pullRequest' || value.kind === 'issue')
      && typeof value.repository === 'string'
      && typeof value.number === 'number'
      && typeof value.projectPath === 'string') {
      return {
        kind: value.kind,
        repository: value.repository,
        number: value.number,
        projectPath: value.projectPath,
      };
    }
  } catch {
    // A malformed or unavailable UI preference should not prevent the inbox from opening.
  }
  return null;
}

function readSelection(): Selection | null {
  return parseSelection(() => new URLSearchParams(window.location.search).get(URL_SELECTION_KEY))
    ?? parseSelection(() => localStorage.getItem(SELECTION_KEY));
}

function itemKey(item: Pick<GitHubInboxItem, 'kind' | 'repository' | 'number'>): string {
  return `${item.kind}:${item.repository}#${item.number}`;
}

function actorFor(item: GitHubInboxItem): GitHubActor | null {
  return item.kind === 'pullRequest' ? item.actor : item.author;
}

function actorForDetail(detail: PullRequestDetail | GitHubIssueDetail): GitHubActor | null {
  return detail.kind === 'pullRequest'
    ? detail.actor ?? { login: detail.author ?? 'ghost', name: null, avatarUrl: null }
    : detail.author;
}

function labelsFor(item: GitHubInboxItem): GitHubLabel[] {
  return item.labels;
}

function actorLabel(actor: GitHubActor | null): string {
  return actor?.name?.trim() || actor?.login || 'ghost';
}

function initials(actor: GitHubActor | null): string {
  return actorLabel(actor).slice(0, 2).toUpperCase();
}

function ActorAvatar({ actor }: { actor: GitHubActor | null }) {
  const [failed, setFailed] = useState(false);
  if (actor?.avatarUrl && !failed) {
    return (
      <img
        className="cr-avatar cr-avatar-image"
        src={actor.avatarUrl}
        alt=""
        onError={() => setFailed(true)}
      />
    );
  }
  return <span className="cr-avatar">{initials(actor)}</span>;
}

function relativeTime(timestamp: string): string {
  const seconds = Math.max(1, Math.floor((Date.now() - Date.parse(timestamp)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

type StatefulItem = {
  kind: ItemKind;
  state: string;
  stateReason?: 'COMPLETED' | 'NOT_PLANNED' | 'REOPENED' | null;
  isDraft?: boolean;
};

function stateIcon(item: StatefulItem): string {
  if (item.kind === 'issue') return item.state === 'OPEN' ? 'review-issue' : 'review-issue-closed';
  if (item.state === 'MERGED') return 'pr-status-merged';
  if (item.state === 'CLOSED') return 'pr-status-closed';
  return item.isDraft ? 'pr-status-draft' : 'pr-status-open';
}

function stateClass(item: StatefulItem): string {
  if (item.kind === 'issue') {
    if (item.state === 'OPEN') return 'is-open';
    return item.stateReason === 'NOT_PLANNED' ? 'is-not-planned' : 'is-closed';
  }
  return item.state === 'MERGED'
    ? 'is-merged'
    : item.state === 'CLOSED'
      ? 'is-closed'
      : item.isDraft
        ? 'is-draft'
        : 'is-open';
}

function actorMatchesViewer(actor: GitHubActor | null, viewer: string | null): boolean {
  return Boolean(actor && viewer && actor.login.toLowerCase() === viewer.toLowerCase());
}

function matchesState(item: GitHubInboxItem, state: StateFilter): boolean {
  if (state === 'open') return item.state === 'OPEN';
  if (state === 'merged') return item.kind === 'pullRequest' && item.state === 'MERGED';
  return item.state === 'CLOSED';
}

function matchesInvolvement(
  item: GitHubInboxItem,
  involvement: InvolvementFilter,
  viewer: string | null,
): boolean {
  if (involvement === 'everything') return true;
  if (involvement === 'involved') return item.viewerInvolved === true || actorMatchesViewer(actorFor(item), viewer);
  if (involvement === 'reviewRequested') return item.viewerReviewRequested === true;
  if (involvement === 'authored') return actorMatchesViewer(actorFor(item), viewer);
  return item.viewerAssigned === true || (
    item.kind === 'issue' && item.assignees.some(actor => actorMatchesViewer(actor, viewer))
  );
}

function matchesQuery(item: LoadedItem, query: string): boolean {
  if (!query) return true;
  return `${item.title} ${item.number} ${item.repository} ${actorLabel(actorFor(item))} ${item.url}`
    .toLowerCase()
    .includes(query);
}

function isInboxLink(value: string): Reference {
  const trimmed = value.trim();
  const match = /https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/(pull|issues)\/(\d+)/i.exec(trimmed);
  if (!match) {
    const number = /^#?(\d+)$/.exec(trimmed);
    return number ? { kind: 'any', repository: null, number: Number(number[1]) } : null;
  }
  return {
    kind: match[2]!.toLowerCase() === 'pull' ? 'pullRequest' : 'issue',
    repository: match[1]!.replace(/\.git$/, ''),
    number: Number(match[3]),
  };
}

function reviewUrl(
  preferences: Preferences,
  selection: Selection | null,
  query: string,
  listWidth: number | null,
): string {
  const url = new URL(window.location.href);
  url.searchParams.set(URL_PREFERENCES_KEY, JSON.stringify({
    kind: preferences.kind,
    state: preferences.state,
    involvement: preferences.involvement,
    projectIds: preferences.projectIds,
    labels: preferences.labels,
    sort: preferences.sort,
    pinned: preferences.pinned,
  }));
  if (selection) url.searchParams.set(URL_SELECTION_KEY, JSON.stringify(selection));
  else url.searchParams.delete(URL_SELECTION_KEY);
  if (query.trim()) url.searchParams.set(URL_QUERY_KEY, query);
  else url.searchParams.delete(URL_QUERY_KEY);
  if (listWidth !== null) url.searchParams.set(URL_WIDTH_KEY, String(listWidth));
  else url.searchParams.delete(URL_WIDTH_KEY);
  return `${url.pathname}${url.search}${url.hash}`;
}

function navigateMenu(
  event: ReactKeyboardEvent<HTMLDivElement>,
  onHorizontal: (direction: -1 | 1) => void,
): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    onHorizontal(event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  moveMenuFocus(menuItems(event.currentTarget), event.key);
}

function useOutsideClose(
  open: boolean,
  refs: ReadonlyArray<React.RefObject<HTMLElement | null>>,
  close: () => void,
): void {
  const refsKey = refs.map(ref => ref).join(',');
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (refs.some(ref => ref.current?.contains(event.target as Node))) return;
      close();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, close, refsKey]);
}

export function PullRequestsPage({
  projects,
  sessions = [],
  clientId = '',
  selectedProjectId,
  requestedSelection = null,
  listOpen,
  onResizeSidebar,
  onProjectChange,
  onOpenInChat,
  onOpenSession,
}: {
  projects: SidebarProject[];
  sessions?: SessionRecord[];
  clientId?: string;
  selectedProjectId: string | null;
  requestedSelection?: RequestedReviewSelection | null;
  listOpen: boolean;
  onResizeSidebar(event: ReactPointerEvent<HTMLDivElement>): void;
  onProjectChange(id: string): void;
  onOpenInChat?: (input: CodeReviewChatHandoff) => void | Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const sources = useMemo(
    () => projects.filter(project => project.hasSources).sort((left, right) => left.name.localeCompare(right.name)),
    [projects],
  );
  const [preferences, setPreferences] = useState(readPreferences);
  const [sourceResults, setSourceResults] = useState<SourceResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const [refreshSequence, setRefreshSequence] = useState(0);
  const [autoRefreshSeconds, setAutoRefreshSeconds] = useState(30);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [query, setQuery] = useState(() =>
    new URLSearchParams(window.location.search).get(URL_QUERY_KEY) ?? '');
  const [menu, setMenu] = useState<ListMenu>(null);
  const [filterSection, setFilterSection] = useState<'projects' | 'labels' | null>(null);
  const [selection, setSelection] = useState<Selection | null>(readSelection);
  const [pageByGroup, setPageByGroup] = useState<{ pinned: number; all: number }>({ pinned: 0, all: 0 });
  const [listWidth, setListWidth] = useState<number | null>(preferences.listWidth);
  const [toast, setToast] = useState<Toast | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [pendingReference, setPendingReference] = useState<Reference>(null);
  const pageRef = useRef<HTMLElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const separator = useRef<HTMLDivElement>(null);
  const backFocusKey = useRef<string | null>(null);
  const handledRequestId = useRef(0);
  const toastSequence = useRef(0);

  useEffect(() => {
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ ...preferences, listWidth }));
  }, [preferences, listWidth]);

  useEffect(() => {
    const next = reviewUrl(preferences, selection, query, listWidth);
    if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [listWidth, preferences, query, selection]);

  useEffect(() => {
    const restore = () => {
      const restored = readPreferences();
      const params = new URLSearchParams(window.location.search);
      const restoredSelection = params.has(URL_SELECTION_KEY) ? readSelection() : null;
      setPreferences(restored);
      setListWidth(restored.listWidth);
      setSelection(restoredSelection);
      if (restoredSelection) localStorage.setItem(SELECTION_KEY, JSON.stringify(restoredSelection));
      else localStorage.removeItem(SELECTION_KEY);
      setQuery(params.get(URL_QUERY_KEY) ?? '');
      setPageByGroup({ pinned: 0, all: 0 });
      setMenu(null);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(current => current?.id === toast.id ? null : current), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  function showToast(title: string, description?: string, tone: Toast['tone'] = 'info') {
    setToast({ id: ++toastSequence.current, title, description, tone });
  }

  useEffect(() => {
    let active = true;
    if (!sources.length) {
      setSourceResults([]);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const hadResults = sourceResults.length > 0;
    if (!hadResults) setLoading(true);
    else setRefreshing(true);
    void Promise.allSettled(sources.map(async (project): Promise<SourceResult> => ({
      project,
      status: 'ready',
      data: await window.echora.listGitHubInbox(project.path),
    }))).then(settled => {
      if (!active) return;
      const next = settled.map((result, index) => result.status === 'fulfilled'
        ? result.value
        : { project: sources[index]!, status: 'error' as const, message: String(result.reason) });
      const failures = next.filter(
        (result): result is Extract<SourceResult, { status: 'error' }> => result.status === 'error',
      );
      if (hadResults && failures.length) {
        setSourceResults(current => current.map(previous => {
          const updated = next.find(result => result.project.path === previous.project.path);
          return updated && updated.status === 'ready' ? updated : previous;
        }));
        setBackgroundError('The latest background refresh failed. Showing the last loaded items.');
      } else {
        setSourceResults(next);
        setBackgroundError(null);
      }
      setLoading(false);
      setRefreshing(false);
    });
    return () => { active = false; };
  }, [sources, refreshSequence]);

  useEffect(() => {
    let active = true;
    void window.echora.request<GitHubAccountsSnapshot>('GET', '/github/accounts')
      .then(snapshot => {
        if (active) setAutoRefreshSeconds(snapshot.autoRefreshSeconds);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  useFocusRefresh(() => {
    setRefreshing(true);
    setRefreshSequence(current => current + 1);
  }, autoRefreshSeconds > 0 ? autoRefreshSeconds * 1000 : 0);

  useEffect(() => {
    const element = pageRef.current;
    if (!element) return;
    const mobile = new ResizeObserver(() => {
      setMobileDetail(element.clientWidth < 768 && selection !== null);
    });
    mobile.observe(element);
    setMobileDetail(element.clientWidth < 768 && selection !== null);
    return () => mobile.disconnect();
  }, [selection]);

  useEffect(() => {
    if (!menu) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImageViewerOverlayOpen()) return;
      event.preventDefault();
      if (filterSection) setFilterSection(null);
      else setMenu(null);
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [menu, filterSection]);

  useOutsideClose(menu !== null, [toolbar], () => {
    setMenu(null);
    setFilterSection(null);
  });

  function returnToList() {
    setMobileDetail(false);
    requestAnimationFrame(() => {
      if (backFocusKey.current)
        document.querySelector<HTMLElement>(`[data-code-review-key="${CSS.escape(backFocusKey.current)}"]`)?.focus();
    });
  }

  const readySources = sourceResults.filter(
    (result): result is Extract<SourceResult, { status: 'ready' }> => result.status === 'ready',
  );
  const viewerSource = readySources.find(result => result.data.status === 'ready');
  const viewer = viewerSource?.data.status === 'ready' ? viewerSource.data.viewer : null;
  const warnings = sourceResults.flatMap(result => result.status === 'error'
    ? [{ project: result.project.name, message: result.message }]
    : result.data.status === 'unavailable'
      ? [{
        project: result.project.name,
        message: result.data.reason === 'no-origin'
          ? 'This project has no origin remote.'
          : 'This project is not a Git repository.',
      }]
      : [
        ...(result.data.warnings ?? []).map(message => ({ project: result.project.name, message })),
        ...(result.data.truncated ?? []).map(value => ({
          project: result.project.name,
          message: `Showing the first 50 ${value}. More are available on GitHub.`,
        })),
      ]);
  const allSourcesFailed = !loading
    && sourceResults.length > 0
    && sourceResults.every(result => result.status === 'error');

  const allItems = useMemo<LoadedItem[]>(() => {
    const items = new Map<string, LoadedItem>();
    for (const result of sourceResults) {
      if (result.status !== 'ready' || result.data.status !== 'ready') continue;
      for (const item of result.data.items) {
        const key = itemKey(item);
        const current = items.get(key);
        if (!current) {
          items.set(key, {
            ...item,
            projectPath: result.project.path,
            projectName: result.project.name,
            projectPaths: [result.project.path],
            projectNames: [result.project.name],
          } as LoadedItem);
          continue;
        }
        if (current.projectPaths.includes(result.project.path)) continue;
        items.set(key, {
          ...current,
          projectPaths: [...current.projectPaths, result.project.path],
          projectNames: [...current.projectNames, result.project.name],
        });
      }
    }
    return [...items.values()];
  }, [sourceResults]);

  const labelOptions = useMemo(() => {
    const options = new Map<string, { label: GitHubLabel; count: number }>();
    for (const item of allItems) {
      for (const label of labelsFor(item)) {
        const current = options.get(label.name);
        options.set(label.name, { label, count: (current?.count ?? 0) + 1 });
      }
    }
    return [...options.values()].sort((left, right) => left.label.name.localeCompare(right.label.name));
  }, [allItems]);

  const matchingItems = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return allItems
      .filter(item => matchesState(item, preferences.state))
      .filter(item => matchesInvolvement(item, preferences.involvement, viewer))
      .filter(item => preferences.projectIds.length === 0
        || item.projectPaths.some(projectPath => preferences.projectIds.includes(projectPath)))
      .filter(item => preferences.labels.length === 0 || preferences.labels.some(label => labelsFor(item).some(entry => entry.name === label)))
      .filter(item => matchesQuery(item, normalizedQuery));
  }, [allItems, preferences, query, viewer]);

  const filteredItems = useMemo(() => {
    const byKind = preferences.kind === 'all' ? matchingItems : matchingItems.filter(item => item.kind === preferences.kind);
    return [...byKind].sort((left, right) => preferences.sort === 'updated'
      ? right.updatedAt.localeCompare(left.updatedAt)
      : right.createdAt.localeCompare(left.createdAt));
  }, [matchingItems, preferences.kind, preferences.sort]);

  const pinnedItems = filteredItems.filter(item => preferences.pinned.includes(itemKey(item)));
  const unpinnedItems = filteredItems.filter(item => !preferences.pinned.includes(itemKey(item)));
  const kindCounts = useMemo(() => ({
    all: matchingItems.length,
    pullRequest: matchingItems.filter(item => item.kind === 'pullRequest').length,
    issue: matchingItems.filter(item => item.kind === 'issue').length,
  }), [matchingItems]);

  function openSelection(nextSelection: Selection) {
    window.history.pushState(null, '', reviewUrl(preferences, nextSelection, query, listWidth));
    setSelection(nextSelection);
    localStorage.setItem(SELECTION_KEY, JSON.stringify(nextSelection));
    setMobileDetail((pageRef.current?.clientWidth ?? window.innerWidth) < 768);
  }

  useEffect(() => {
    if (!requestedSelection || requestedSelection.requestId === handledRequestId.current) return;
    handledRequestId.current = requestedSelection.requestId;
    const matchedProject = sources.find(project =>
      requestedSelection.projectPath === project.path
      || requestedSelection.projectPath.startsWith(`${project.path}/`));
    const resolvedProjectPath = matchedProject?.path ?? requestedSelection.projectPath;
    if (matchedProject && matchedProject.id !== selectedProjectId) onProjectChange(matchedProject.id);
    openSelection({
      kind: requestedSelection.kind,
      repository: requestedSelection.repository,
      number: requestedSelection.number,
      projectPath: resolvedProjectPath,
    });
  }, [requestedSelection, sources, selectedProjectId]);

  useEffect(() => {
    if (!pendingReference) return;
    const found = allItems.find(item =>
      (pendingReference.kind === 'any' || item.kind === pendingReference.kind)
      && (pendingReference.repository === null
        || item.repository.toLowerCase() === pendingReference.repository.toLowerCase())
      && item.number === pendingReference.number);
    if (!found) return;
    const nextSelection = {
      kind: found.kind,
      repository: found.repository,
      number: found.number,
      projectPath: found.projectPath,
    } as const;
    openSelection(nextSelection);
    setPendingReference(null);
  }, [allItems, listWidth, pendingReference, preferences, query]);

  const activeFilterCount =
    (preferences.state !== 'open' ? 1 : 0)
    + (preferences.involvement !== 'everything' ? 1 : 0)
    + (preferences.projectIds.length > 0 ? 1 : 0)
    + (preferences.labels.length > 0 ? 1 : 0);

  function patchPreferences(patch: Partial<Preferences>) {
    const next = { ...preferences, ...patch };
    window.history.pushState(null, '', reviewUrl(next, selection, query, listWidth));
    setPageByGroup({ pinned: 0, all: 0 });
    setPreferences(next);
  }

  function clearFilters() {
    patchPreferences({
      kind: 'all',
      state: 'open',
      involvement: 'everything',
      projectIds: [],
      labels: [],
    });
    setQuery('');
    setMenu(null);
    setFilterSection(null);
  }

  function toggleProject(id: string) {
    patchPreferences({
      projectIds: preferences.projectIds.includes(id)
        ? preferences.projectIds.filter(item => item !== id)
        : [...preferences.projectIds, id],
    });
    if (sources.some(project => project.id === id)) onProjectChange(id);
  }

  function toggleLabel(name: string) {
    patchPreferences({
      labels: preferences.labels.includes(name)
        ? preferences.labels.filter(item => item !== name)
        : [...preferences.labels, name],
    });
  }

  function selectItem(item: LoadedItem) {
    const nextSelection = {
      kind: item.kind,
      repository: item.repository,
      number: item.number,
      projectPath: item.projectPath,
    } as const;
    openSelection(nextSelection);
    setPendingReference(null);
    backFocusKey.current = itemKey(item);
    const source = sources.find(project => project.path === item.projectPath);
    if (source && source.id !== selectedProjectId) onProjectChange(source.id);
  }

  function togglePin(item: LoadedItem) {
    const key = itemKey(item);
    patchPreferences({
      pinned: preferences.pinned.includes(key)
        ? preferences.pinned.filter(entry => entry !== key)
        : [...preferences.pinned, key],
    });
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-pin-key="${CSS.escape(key)}"]`)?.focus();
    });
  }

  function pasteReference(value: string): boolean {
    const reference = isInboxLink(value);
    if (!reference) return false;
    setQuery('');
    const found = allItems.find(item =>
      (reference.kind === 'any' || item.kind === reference.kind)
      && (reference.repository === null || item.repository.toLowerCase() === reference.repository.toLowerCase())
      && item.number === reference.number);
    if (found) {
      selectItem(found);
      setPendingReference(null);
    } else {
      setPendingReference(reference);
      setRefreshSequence(current => current + 1);
    }
    return true;
  }

  function resizeStart(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    setListWidth(null);
    onResizeSidebar(event);
  }

  function resizeKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const page = separator.current?.closest<HTMLElement>('.pull-requests-page');
    const app = separator.current?.closest<HTMLElement>('.app');
    const pageWidth = page?.getBoundingClientRect().width ?? 1440;
    const current = page?.querySelector<HTMLElement>('.cr-list-pane')?.getBoundingClientRect().width ?? 416;
    const step = Math.max(8, pageWidth * 0.02);
    const nextWidth = Math.round(Math.min(
      Math.max(256, pageWidth - 288),
      Math.max(256, current + (event.key === 'ArrowLeft' ? -step : step)),
    ));
    setListWidth(nextWidth);
    app?.style.setProperty('--sidebar-width', `${nextWidth}px`);
  }

  const selectedSource = selection
    ? sourceResults.find(result => result.project.path === selection.projectPath)
    : null;
  const selectionItem = selection
    ? allItems.find(item => itemKey(item) === itemKey(selection)) ?? null
    : null;
  const selectionTargetProjects = selectionItem
    ? selectionItem.projectPaths.flatMap(path => {
      const project = sources.find(candidate => candidate.path === path);
      return project ? [project] : [];
    })
    : selectedSource?.status === 'ready' ? [selectedSource.project] : [];
  const firstSourceError = sourceResults.find(
    (result): result is Extract<SourceResult, { status: 'error' }> => result.status === 'error',
  )?.message ?? null;
  const sourceErrorTitle = firstSourceError === null
    ? 'Could not load code review'
    : /rate limit/i.test(firstSourceError)
      ? 'GitHub rate limit reached'
      : /ENOENT|not found|command not found/i.test(firstSourceError)
        ? 'GitHub CLI is not installed'
        : /auth|login|credential/i.test(firstSourceError)
          ? 'Sign in to GitHub'
          : 'Could not load code review';
  const measuredPageWidth = pageRef.current?.clientWidth ?? window.innerWidth;
  const measuredListWidth = listWidth
    ?? pageRef.current?.querySelector<HTMLElement>('.cr-list-pane')?.getBoundingClientRect().width
    ?? 288;
  const listPercentage = Math.round(measuredListWidth / Math.max(1, measuredPageWidth) * 100);

  return (
    <section
      ref={pageRef}
      id="pull-requests-page"
      className={`pull-requests-page ${selection && mobileDetail ? 'has-mobile-selection' : ''} ${listOpen ? '' : 'list-hidden'}`}
      aria-label="Code review"
      style={{
        '--cr-list-width': listWidth === null ? 'var(--sidebar-width, 288px)' : `${listWidth}px`,
      } as CSSProperties}
    >
      <section className="cr-list-pane" aria-label="Code review inbox" aria-hidden={!listOpen} inert={!listOpen}>
        <header className="cr-list-header">
          <div className="cr-list-titlebar">
            <h1>Code review</h1>
            <div className="cr-list-actions" ref={toolbar}>
              <button
                className="cr-icon-button"
                aria-label={`Sort: ${preferences.sort === 'newest' ? 'Newest' : 'Recently updated'}`}
                title={`Sort: ${preferences.sort === 'newest' ? 'Newest' : 'Recently updated'}`}
                aria-haspopup="menu"
                aria-expanded={menu === 'sort'}
                onClick={() => {
                  setMenu(current => current === 'sort' ? null : 'sort');
                  setFilterSection(null);
                }}
              >
                <Icon name="review-sort" size={14} />
              </button>
              <button
                className={`cr-icon-button ${activeFilterCount ? 'is-attention' : ''}`}
                aria-label={activeFilterCount ? `Filter (${activeFilterCount} active)` : 'Filter'}
                title="Filter"
                aria-haspopup="menu"
                aria-expanded={menu === 'filter'}
                onClick={() => {
                  setMenu(current => current === 'filter' ? null : 'filter');
                  setFilterSection(null);
                }}
              >
                <Icon name="review-filter" size={14} />
                {activeFilterCount > 0 && <i className="cr-filter-dot" />}
              </button>
              <button
                className="cr-icon-button"
                aria-label="More code review actions"
                title="More"
                aria-haspopup="menu"
                aria-expanded={menu === 'more'}
                onClick={() => {
                  setMenu(current => current === 'more' ? null : 'more');
                  setFilterSection(null);
                }}
              >
                <Icon name="review-more" size={14} />
              </button>
              {menu && (
                <ReviewListMenu
                  menu={menu}
                  filterSection={filterSection}
                  setFilterSection={setFilterSection}
                  preferences={preferences}
                  sources={sources}
                  labelOptions={labelOptions}
                  activeFilterCount={activeFilterCount}
                  refreshing={refreshing}
                  onPatch={patchPreferences}
                  onToggleProject={toggleProject}
                  onToggleLabel={toggleLabel}
                  onClose={() => {
                    setMenu(null);
                    setFilterSection(null);
                  }}
                  onRefresh={() => {
                    setRefreshing(true);
                    setRefreshSequence(value => value + 1);
                    setMenu(null);
                  }}
                  onConfigureAuth={() => {
                    setMenu(null);
                    setAccountsOpen(true);
                  }}
                  onClear={clearFilters}
                />
              )}
            </div>
          </div>
          <label className="cr-search">
            <Icon name="search" size={14} />
            <input
              aria-label="Search pull requests and issues"
              placeholder="Search or paste a PR link"
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setPageByGroup({ pinned: 0, all: 0 });
              }}
              onPaste={event => {
                if (pasteReference(event.clipboardData.getData('text'))) event.preventDefault();
              }}
              onKeyDown={event => {
                if (event.key === 'Enter' && pasteReference(query)) event.preventDefault();
                if (event.key === 'Escape' && query) {
                  event.preventDefault();
                  setQuery('');
                }
              }}
            />
            {query && (
              <button aria-label="Clear search" onClick={() => setQuery('')}>
                <Icon name="pr-close" size={12} />
              </button>
            )}
          </label>
          <div className="cr-kind-tabs" role="radiogroup" aria-label="Kind">
            {([
              ['all', 'All', kindCounts.all],
              ['pullRequest', 'PRs', kindCounts.pullRequest],
              ['issue', 'Issues', kindCounts.issue],
            ] as const).map(([value, label, count]) => (
              <button
                key={value}
                role="radio"
                aria-checked={preferences.kind === value}
                aria-label={`${value === 'pullRequest' ? 'Pull requests' : value === 'issue' ? 'Issues' : 'All'}, ${count}`}
                onClick={() => patchPreferences({ kind: value })}
                onKeyDown={event => {
                  const values: KindFilter[] = ['all', 'pullRequest', 'issue'];
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                  event.preventDefault();
                  const index = values.indexOf(preferences.kind);
                  const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : -1) + values.length) % values.length;
                  patchPreferences({ kind: values[nextIndex]! });
                  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIndex]?.focus();
                }}
              >
                <span>{label}</span><span>{count}</span>
              </button>
            ))}
          </div>
          {activeFilterCount > 0 && (
            <div className="cr-active-filters">
              {preferences.state !== 'open' && (
                <FilterChip
                  label={preferences.state === 'merged' ? 'Merged' : 'Closed'}
                  onRemove={() => patchPreferences({ state: 'open' })}
                />
              )}
              {preferences.involvement !== 'everything' && (
                <FilterChip
                  label={involvementLabel(preferences.involvement)}
                  onRemove={() => patchPreferences({ involvement: 'everything' })}
                />
              )}
              {preferences.projectIds.map(id => (
                <FilterChip
                  key={id}
                  label={sources.find(project => project.id === id)?.name ?? id}
                  icon="folder"
                  onRemove={() => toggleProject(id)}
                />
              ))}
              {preferences.labels.map(name => (
                <FilterChip
                  key={name}
                  label={name}
                  color={labelOptions.find(option => option.label.name === name)?.label.color}
                  onRemove={() => toggleLabel(name)}
                />
              ))}
              <button className="cr-clear-filters" onClick={clearFilters}>Clear</button>
            </div>
          )}
        </header>

        <div className="cr-list-scroll">
          {!sources.length ? (
            <InboxEmpty
              title="No projects yet"
              description="Code review lists pull requests and issues from the GitHub repositories of your projects."
            />
          ) : loading ? (
            <ListSkeleton />
          ) : allSourcesFailed ? (
            <InboxEmpty
              title={sourceErrorTitle}
              description={firstSourceError ?? 'GitHub is unavailable.'}
            >
              <div className="cr-empty-actions">
                <button onClick={() => setRefreshSequence(value => value + 1)}>Try again</button>
                <button className="cr-secondary-btn" onClick={() => setAccountsOpen(true)}>
                  Configure GitHub token
                </button>
              </div>
            </InboxEmpty>
          ) : filteredItems.length === 0 ? (
            <InboxEmpty
              title={preferences.involvement === 'reviewRequested' && preferences.state !== 'open'
                ? 'Review requests only apply to open pull requests'
                : activeFilterCount > 0 || query
                  ? 'No pull requests or issues found'
                  : 'Nothing here in these repositories'}
              description={preferences.involvement === 'reviewRequested' && preferences.state !== 'open'
                ? 'Select Open to see pull requests awaiting your review.'
                : activeFilterCount > 0 || query
                  ? 'Try another filter, or clear them.'
                  : 'Nothing here in the repositories of your projects.'}
            >
              {activeFilterCount > 0 || query ? <button onClick={clearFilters}>Clear filters</button> : null}
            </InboxEmpty>
          ) : (
            <div className="cr-groups">
              {pinnedItems.length > 0 && (
                <ItemGroup
                  label="Pinned"
                  items={pinnedItems}
                  sort={preferences.sort}
                  page={pageByGroup.pinned}
                  onPage={page => setPageByGroup(current => ({ ...current, pinned: page }))}
                  selection={selection}
                  pinned={preferences.pinned}
                  onSelect={selectItem}
                  onPin={togglePin}
                />
              )}
              <ItemGroup
                label={pinnedItems.length > 0 ? 'All' : ''}
                items={unpinnedItems}
                sort={preferences.sort}
                page={pageByGroup.all}
                onPage={page => setPageByGroup(current => ({ ...current, all: page }))}
                selection={selection}
                pinned={preferences.pinned}
                onSelect={selectItem}
                onPin={togglePin}
              />
            </div>
          )}
          {warnings.length > 0 && !allSourcesFailed && (
            <div className="cr-warning" role="status">
              {warnings.length === 1
                ? warnings[0]!.message
                : `${warnings.length} project repositories were unavailable. Healthy repositories are still shown.`}
            </div>
          )}
          {backgroundError && !allSourcesFailed ? (
            <div className="cr-warning" role="status">
              {backgroundError}
            </div>
          ) : null}
        </div>
      </section>

      <div
        ref={separator}
        className="resize-handle cr-list-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize code review list"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={listPercentage}
        aria-valuetext={`List takes ${listPercentage}% of the width`}
        tabIndex={0}
        onPointerDown={resizeStart}
        onKeyDown={resizeKey}
      />

      <section className="cr-detail-pane" aria-label="Item details">
        {selection && selectedSource?.status === 'ready' ? (
          <CodeReviewDetail
            key={itemKey(selection)}
            selection={selection}
            project={selectedSource.project}
            targetProjects={selectionTargetProjects.length ? selectionTargetProjects : [selectedSource.project]}
            sessions={sessions}
            clientId={clientId}
            autoRefreshSeconds={autoRefreshSeconds}
            pinned={preferences.pinned.includes(itemKey(selection))}
            onTogglePin={() => selectionItem && togglePin(selectionItem)}
            onBack={returnToList}
            onOpenInChat={onOpenInChat}
            onOpenSession={onOpenSession}
            onSelectSibling={(kind, number) => {
              const found = allItems.find(candidate =>
                candidate.kind === kind
                && candidate.repository === selection.repository
                && candidate.number === number);
              if (found) selectItem(found);
              else openSelection({ kind, repository: selection.repository, number, projectPath: selection.projectPath });
            }}
            onSelectStack={number => {
              const item = allItems.find(candidate =>
                candidate.kind === 'pullRequest'
                && candidate.repository === selection.repository
                && candidate.number === number);
              if (item) selectItem(item);
            }}
            notify={showToast}
          />
        ) : (
          <div className="cr-detail-empty">
            <Icon name="pull-request" size={24} />
            <p>Select a pull request or issue</p>
            <span>Choose one from the sidebar to review it</span>
          </div>
        )}
      </section>

      {accountsOpen && (
        <GitHubCredentialsDialog
          onClose={() => setAccountsOpen(false)}
          onUpdated={snapshot => {
            setAutoRefreshSeconds(snapshot.autoRefreshSeconds);
            setRefreshing(true);
            setRefreshSequence(value => value + 1);
          }}
        />
      )}

      {toast && (
        <div className={`cr-toast ${toast.tone}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
          <strong>{toast.title}</strong>
          {toast.description && <span>{toast.description}</span>}
          <button aria-label="Dismiss notification" onClick={() => setToast(null)}>
            <Icon name="pr-close" size={12} />
          </button>
        </div>
      )}
    </section>
  );
}

function involvementLabel(value: InvolvementFilter): string {
  return {
    everything: 'Anyone',
    involved: 'Involving me',
    reviewRequested: 'Review requested',
    authored: 'Authored by me',
    assigned: 'Assigned to me',
  }[value];
}

function FilterChip({
  label,
  icon,
  color,
  onRemove,
}: {
  label: string;
  icon?: string;
  color?: string | null;
  onRemove(): void;
}) {
  return (
    <span className="cr-filter-chip">
      {icon && <Icon name={icon} size={12} />}
      {color && <i className="cr-label-dot" style={{ background: `#${color.replace('#', '')}` }} />}
      <span>{label}</span>
      <button aria-label={`Remove filter: ${label}`} onClick={onRemove}>
        <Icon name="pr-close" size={10} />
      </button>
    </span>
  );
}

function ReviewListMenu({
  menu,
  filterSection,
  setFilterSection,
  preferences,
  sources,
  labelOptions,
  activeFilterCount,
  refreshing,
  onPatch,
  onToggleProject,
  onToggleLabel,
  onClose,
  onRefresh,
  onConfigureAuth,
  onClear,
}: {
  menu: Exclude<ListMenu, null>;
  filterSection: 'projects' | 'labels' | null;
  setFilterSection(value: 'projects' | 'labels' | null): void;
  preferences: Preferences;
  sources: SidebarProject[];
  labelOptions: Array<{ label: GitHubLabel; count: number }>;
  activeFilterCount: number;
  refreshing: boolean;
  onPatch(patch: Partial<Preferences>): void;
  onToggleProject(id: string): void;
  onToggleLabel(name: string): void;
  onClose(): void;
  onRefresh(): void;
  onConfigureAuth(): void;
  onClear(): void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    requestAnimationFrame(() => menuItems(menuRef.current!)[0]?.focus());
  }, [menu]);
  const keyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (filterSection) setFilterSection(null);
      else onClose();
      return;
    }
    navigateMenu(event, direction => {
      if (menu !== 'filter') return;
      if (direction < 0 && filterSection) {
        setFilterSection(null);
        menuRef.current?.querySelector<HTMLElement>(`[data-submenu-trigger="${filterSection}"]`)?.focus();
      } else if (direction > 0 && !filterSection && document.activeElement?.getAttribute('data-submenu-trigger')) {
        const section = document.activeElement.getAttribute('data-submenu-trigger') as 'projects' | 'labels';
        setFilterSection(section);
        requestAnimationFrame(() =>
          menuRef.current?.querySelector<HTMLElement>('.cr-menu-submenu [role^="menuitem"]')?.focus());
      }
    });
  };
  if (menu === 'sort') {
    return (
      <div className="cr-menu" role="menu" aria-label="Sort code review" ref={menuRef} onKeyDown={keyDown}>
        <div className="cr-menu-caption">Sort by</div>
        {(['newest', 'updated'] as const).map(value => (
          <button
            key={value}
            role="menuitemradio"
            aria-checked={preferences.sort === value}
            onClick={() => {
              onPatch({ sort: value });
              onClose();
            }}
          >
            <span>{value === 'newest' ? 'Newest' : 'Recently updated'}</span>
            {preferences.sort === value && <Icon name="check" size={14} />}
          </button>
        ))}
      </div>
    );
  }
  if (menu === 'more') {
    return (
      <div className="cr-menu" role="menu" aria-label="More code review actions" ref={menuRef} onKeyDown={keyDown}>
        <button role="menuitem" disabled={refreshing} onClick={onRefresh}>
          <Icon name="review-refresh" size={14} className={refreshing ? 'spin' : ''} />
          <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
        </button>
        <button role="menuitem" onClick={onConfigureAuth}>
          <Icon name="markdown-github" size={14} />
          <span>GitHub API & token…</span>
        </button>
        {activeFilterCount > 0 && (
          <button role="menuitem" onClick={onClear}>
            <Icon name="pr-close" size={14} /><span>Clear filters</span>
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="cr-menu cr-filter-menu" role="menu" aria-label="Filter code review" ref={menuRef} onKeyDown={keyDown}>
      <div className="cr-menu-caption">Status</div>
      {(['open', 'closed', 'merged'] as const).map(value => (
        <button
          key={value}
          role="menuitemradio"
          aria-checked={preferences.state === value}
          onClick={() => onPatch({ state: value })}
        >
          <Icon name={value === 'merged' ? 'pr-status-merged' : value === 'closed' ? 'pr-status-closed' : 'pr-status-open'} size={14} />
          <span>{value === 'open' ? 'Open' : value === 'closed' ? 'Closed' : 'Merged'}</span>
          {preferences.state === value && <Icon name="check" size={14} />}
        </button>
      ))}
      <div className="cr-menu-separator" />
      <div className="cr-menu-caption">Involvement</div>
      {(['everything', 'involved', 'reviewRequested', 'authored', 'assigned'] as const).map(value => (
        <button
          key={value}
          role="menuitemradio"
          aria-checked={preferences.involvement === value}
          onClick={() => onPatch({ involvement: value })}
        >
          <span>{involvementLabel(value)}</span>
          {preferences.involvement === value && <Icon name="check" size={14} />}
        </button>
      ))}
      <div className="cr-menu-separator" />
      <div className="cr-menu-submenu-wrap">
        <button
          role="menuitem"
          data-submenu-trigger="projects"
          aria-haspopup="menu"
          aria-expanded={filterSection === 'projects'}
          onClick={() => setFilterSection(filterSection === 'projects' ? null : 'projects')}
        >
          <Icon name="folder" size={14} />
          <span>Projects</span>
          {preferences.projectIds.length > 0 && <em>{preferences.projectIds.length}</em>}
          <Icon name="review-chevron-right" size={12} />
        </button>
        {filterSection === 'projects' && (
          <div className="cr-menu cr-menu-submenu" role="menu" aria-label="Projects">
            {sources.length === 0 ? (
              <button role="menuitem" disabled>No projects</button>
            ) : sources.map(project => (
              <button
                key={project.id}
                role="menuitemcheckbox"
                aria-checked={preferences.projectIds.includes(project.id)}
                onClick={() => onToggleProject(project.id)}
              >
                <Icon name="folder" size={14} />
                <span>{project.name}</span>
                {preferences.projectIds.includes(project.id) && <Icon name="check" size={14} />}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="cr-menu-submenu-wrap">
        <button
          role="menuitem"
          data-submenu-trigger="labels"
          aria-haspopup="menu"
          aria-expanded={filterSection === 'labels'}
          onClick={() => setFilterSection(filterSection === 'labels' ? null : 'labels')}
        >
          <Icon name="review-label" size={14} />
          <span>Labels</span>
          {preferences.labels.length > 0 && <em>{preferences.labels.length}</em>}
          <Icon name="review-chevron-right" size={12} />
        </button>
        {filterSection === 'labels' && (
          <div className="cr-menu cr-menu-submenu cr-label-menu" role="menu" aria-label="Labels">
            {labelOptions.length === 0 ? (
              <button role="menuitem" disabled>No labels in this view</button>
            ) : labelOptions.map(option => (
              <button
                key={option.label.name}
                role="menuitemcheckbox"
                aria-checked={preferences.labels.includes(option.label.name)}
                onClick={() => onToggleLabel(option.label.name)}
              >
                <i className="cr-label-dot" style={{ background: `#${(option.label.color ?? '8a8a8a').replace('#', '')}` }} />
                <span>{option.label.name}</span>
                <em>{option.count}</em>
                {preferences.labels.includes(option.label.name) && <Icon name="check" size={14} />}
              </button>
            ))}
          </div>
        )}
      </div>
      {activeFilterCount > 0 && (
        <>
          <div className="cr-menu-separator" />
          <button role="menuitem" onClick={onClear}>Clear filters</button>
        </>
      )}
    </div>
  );
}

function ItemGroup({
  label,
  items,
  sort,
  page,
  onPage,
  selection,
  pinned,
  onSelect,
  onPin,
}: {
  label: string;
  items: LoadedItem[];
  sort: SortFilter;
  page: number;
  onPage(page: number): void;
  selection: Selection | null;
  pinned: string[];
  onSelect(item: LoadedItem): void;
  onPin(item: LoadedItem): void;
}) {
  const limit = 10 + page * 10;
  const visible = items.slice(0, limit);
  return (
    <section className="cr-item-group" aria-label={label || 'All'}>
      {label && <h2>{label}</h2>}
      <div className="cr-item-group-rows">
        {visible.map(item => (
          <InboxRow
            key={itemKey(item)}
            item={item}
            sort={sort}
            selected={selection !== null && itemKey(selection) === itemKey(item)}
            pinned={pinned.includes(itemKey(item))}
            onSelect={onSelect}
            onPin={onPin}
          />
        ))}
      </div>
      <div className="cr-show-more">
        {items.length > limit && <button onClick={() => onPage(page + 1)}>Show more</button>}
        {page > 0 && <button onClick={() => onPage(page - 1)}>Show less</button>}
      </div>
    </section>
  );
}

function InboxRow({
  item,
  sort,
  selected,
  pinned,
  onSelect,
  onPin,
}: {
  item: LoadedItem;
  sort: SortFilter;
  selected: boolean;
  pinned: boolean;
  onSelect(item: LoadedItem): void;
  onPin(item: LoadedItem): void;
}) {
  const actor = actorFor(item);
  const kindLabel = item.kind === 'issue' ? 'issue' : 'pull request';
  return (
    <div className={`cr-item-row ${selected ? 'is-selected' : ''}`}>
      <button
        className="cr-item-select"
        data-code-review-key={itemKey(item)}
        aria-current={selected ? 'true' : undefined}
        title={`${item.title} #${item.number}`}
        onClick={() => onSelect(item)}
      >
        <span className="cr-item-title">{item.title}</span>
        <span className="cr-item-meta">
          <Icon name={stateIcon(item)} size={14} className={`cr-state ${stateClass(item)}`} />
            {item.kind === 'pullRequest' && item.stack ? (
              <span className="cr-stack-badge" title={`Stack #${item.number}: ${item.stack.position} of ${item.stack.size}`}>
                <Icon name="pr-meta-branch" size={12} />
                {item.stack.position}/{item.stack.size}
              </span>
            ) : null}
          <span className="cr-project-context">
            <Icon name="folder" size={12} />
            <span title={item.projectNames.join(', ')}>
              {item.projectNames.length > 1 ? `${item.projectNames.length} projects` : item.projectName}
            </span>
          </span>
          <span className="cr-actor">
            <ActorAvatar actor={actor} />
            <span>{actorLabel(actor)}</span>
          </span>
          <span aria-hidden>·</span>
          <time dateTime={sort === 'updated' ? item.updatedAt : item.createdAt}>
            {relativeTime(sort === 'updated' ? item.updatedAt : item.createdAt)}
          </time>
          <span className="cr-item-number">#{item.number}</span>
        </span>
      </button>
      <button
        className={`cr-row-pin ${pinned ? 'is-pinned' : ''}`}
        data-pin-key={itemKey(item)}
        aria-label={`${pinned ? 'Unpin' : 'Pin'} ${kindLabel} #${item.number}`}
        aria-pressed={pinned}
        title={`${pinned ? 'Unpin' : 'Pin'} ${kindLabel} #${item.number}`}
        onClick={() => onPin(item)}
      >
        <Icon name={pinned ? 'review-pin-filled' : 'review-pin'} size={14} />
      </button>
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="cr-skeleton-list" role="status" aria-label="Loading code review">
      {Array.from({ length: 7 }, (_, index) => <span key={index} />)}
    </div>
  );
}

function InboxEmpty({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="cr-empty">
      <Icon name="pull-request" size={24} />
      <strong>{title}</strong>
      <p>{description}</p>
      {children}
    </div>
  );
}

function buildChatHandoff(
  detail: PullRequestDetail | GitHubIssueDetail,
  targetProject: SidebarProject,
  title: string,
  text: string,
): CodeReviewChatHandoff {
  return {
    projectId: targetProject.id,
    projectPath: targetProject.path,
    repository: detail.repository,
    title,
    text,
    ...(detail.kind === 'issue'
      ? { issue: { number: detail.number, title: detail.title, url: detail.url } }
      : {
          pullRequest: {
            number: detail.number,
            title: detail.title,
            url: detail.url,
            headRefName: detail.headRefName,
            baseRefName: detail.baseRefName,
          },
        }),
  };
}

function CodeReviewDetail({
  selection,
  project,
  targetProjects,
  sessions,
  clientId,
  autoRefreshSeconds,
  pinned,
  onTogglePin,
  onBack,
  onOpenInChat,
  onOpenSession,
  onSelectSibling,
  onSelectStack,
  notify,
}: {
  selection: Selection;
  project: SidebarProject;
  targetProjects: SidebarProject[];
  sessions: readonly SessionRecord[];
  clientId: string;
  autoRefreshSeconds: number;
  pinned: boolean;
  onTogglePin(): void;
  onBack(): void;
  onOpenInChat?: (input: CodeReviewChatHandoff) => void | Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onSelectSibling(kind: ItemKind, number: number): void;
  onSelectStack(number: number): void;
  notify(title: string, description?: string, tone?: Toast['tone']): void;
}) {
  const [tab, setTab] = useState<DetailTab>('summary');
  const [load, setLoad] = useState<DetailLoad>({ status: 'loading' });
  const [repoLinks, setRepoLinks] = useState<GitHubLifecycleItem[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewEvent, setReviewEvent] = useState<PullRequestReviewEvent>('COMMENT');
  const [reviewBody, setReviewBody] = useState('');
  const [reviewSubmitting, setReviewSubmitting] = useState(false);
  const [mergeMethod, setMergeMethod] = useState<PullRequestMergeMethod>('merge');
  const [confirm, setConfirm] = useState<'merge' | 'close' | null>(null);
  const [sideChatQuestion, setSideChatQuestion] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PullRequestAction | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [targetProjectId, setTargetProjectId] = useState(project.id);
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const reviewRef = useRef<HTMLDivElement>(null);
  const targetMenuRef = useRef<HTMLDivElement>(null);
  const loadRef = useRef<DetailLoad>(load);
  loadRef.current = load;

  useEffect(() => {
    let active = true;
    const preserveLoadedItem = loadRef.current.status === 'ready';
    if (!preserveLoadedItem) setLoad({ status: 'loading' });
    const request = selection.kind === 'pullRequest'
      ? window.echora.getPullRequest(project.path, selection.number)
      : window.echora.getGitHubIssue(project.path, selection.number);
    void Promise.all([
      request,
      window.echora.request<GitHubLifecycleItem[]>(
        'GET',
        `/github/links?${new URLSearchParams({ cwd: project.path })}`,
      ).catch(() => []),
    ]).then(([detail, links]) => {
      if (!active) return;
      setLoad({ status: 'ready', detail });
      setRepoLinks(links);
      setRefreshError(null);
    }).catch(cause => {
      if (!active) return;
      if (preserveLoadedItem) {
        setRefreshError(`Could not refresh ${selection.kind === 'issue' ? 'the issue' : 'pull request details'}. Showing saved data.`);
      } else {
        setLoad({ status: 'error', message: String(cause) });
      }
    });
    return () => { active = false; };
  }, [project.path, refresh, selection.kind, selection.number]);

  const detail = load.status === 'ready' ? load.detail : null;
  const pr = detail?.kind === 'pullRequest' ? detail as PullRequestDetail : null;
  const hasPendingChecks = pr?.state === 'OPEN' && pr.checks.some(check => check.status === 'pending');
  const adaptiveDetailIntervalMs = autoRefreshSeconds <= 0
    ? 0
    : (hasPendingChecks ? Math.min(autoRefreshSeconds, 15) : autoRefreshSeconds) * 1000;

  useFocusRefresh(() => setRefresh(current => current + 1), adaptiveDetailIntervalMs);

  useOutsideClose(targetMenuOpen, [targetMenuRef], () => setTargetMenuOpen(false));
  useOutsideClose(actionsOpen, [actionsRef], () => setActionsOpen(false));
  useOutsideClose(reviewOpen, [reviewRef], () => setReviewOpen(false));

  useEffect(() => {
    if (!targetMenuOpen) return;
    window.requestAnimationFrame(() => menuItems(targetMenuRef.current)[0]?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setTargetMenuOpen(false);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const menu = targetMenuRef.current?.querySelector<HTMLElement>('.cr-target-menu');
      if (!menu) return;
      event.preventDefault();
      moveMenuFocus(menuItems(menu), event.key);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [targetMenuOpen]);

  useEffect(() => {
    if (!actionsOpen) return;
    window.requestAnimationFrame(() => {
      menuItems(actionsRef.current?.querySelector<HTMLElement>('.cr-actions-menu') ?? null)[0]?.focus();
    });
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (isImageViewerOverlayOpen()) return;
        setActionsOpen(false);
        window.requestAnimationFrame(() => {
          actionsRef.current?.querySelector<HTMLButtonElement>('[aria-label="More actions"]')?.focus();
        });
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const menu = actionsRef.current?.querySelector<HTMLElement>('.cr-actions-menu');
      if (!menu) return;
      event.preventDefault();
      moveMenuFocus(menuItems(menu), event.key);
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [actionsOpen]);

  const targetProject = targetProjects.find(candidate => candidate.id === targetProjectId)
    ?? targetProjects[0]
    ?? project;
  const tabs: Array<{ value: DetailTab; label: string; trailing?: ReactNode }> = [
    { value: 'summary', label: 'Summary' },
    ...(selection.kind === 'pullRequest' && pr ? [{
      value: 'changes' as const,
      label: 'Changes',
      trailing: <span className="cr-diff-trailing"><b>+{pr.additions}</b><i>-{pr.deletions}</i></span>,
    }] : []),
    { value: 'timeline', label: 'Timeline' },
  ];

  async function runAction(action: PullRequestAction, method?: PullRequestMergeMethod) {
    if (pendingAction) return;
    setPendingAction(action);
    setActionsOpen(false);
    try {
      if (action === 'merge' && pr?.stack) {
        const targets = pr.stack.entries.slice(0, pr.stack.position);
        for (const target of targets) {
          await window.echora.applyPullRequestAction(project.path, target.number, action, method);
        }
      } else {
        await window.echora.applyPullRequestAction(project.path, selection.number, action, method);
      }
      const label = action === 'merge'
        ? pr?.stack ? 'Stack merged' : 'Pull request merged'
        : action === 'ready'
          ? 'Marked ready for review'
          : action === 'draft'
            ? 'Converted to draft'
            : action === 'close'
              ? 'Pull request closed'
              : 'Pull request reopened';
      notify(label, undefined, 'success');
      setConfirm(null);
      setRefresh(current => current + 1);
    } catch (cause) {
      notify('Pull request action failed', String(cause), 'error');
    } finally {
      setPendingAction(null);
    }
  }

  async function handoff(text: string, ask?: string) {
    if (!detail) return;
    if (!onOpenInChat) {
      notify('Chat handoff unavailable', 'Connect the Code Review page to the chat workspace.', 'error');
      return;
    }
    try {
      const noun = detail.kind === 'issue' ? 'issue' : 'PR';
      const title = ask ? `Ask about ${noun} #${detail.number}` : `Review ${noun} #${detail.number}`;
      const bodyText = ask
        ? `${ask}\n\n${detail.repository} #${detail.number}: ${detail.title}\n${detail.url}`
        : text;
      await onOpenInChat(buildChatHandoff(detail, targetProject, title, bodyText));
      notify('Prepared a chat draft', `${detail.repository} #${detail.number}`, 'success');
    } catch (cause) {
      notify('Could not prepare chat draft', String(cause), 'error');
    }
  }

  async function submitReview() {
    if (!pr || reviewSubmitting) return;
    if (reviewEvent !== 'APPROVE' && !reviewBody.trim()) {
      notify('Review body required', 'Provide feedback when requesting changes or leaving a comment.', 'error');
      return;
    }
    setReviewSubmitting(true);
    try {
      await window.echora.submitPullRequestReview(project.path, pr.number, reviewEvent, reviewBody.trim() || undefined);
      setReviewBody('');
      setReviewOpen(false);
      notify('Review submitted', undefined, 'success');
      setRefresh(current => current + 1);
    } catch (cause) {
      notify('Could not submit review', String(cause), 'error');
    } finally {
      setReviewSubmitting(false);
    }
  }

  const copyLink = () => {
    if (!detail) return;
    void navigator.clipboard.writeText(detail.url)
      .then(() => notify('Link copied'))
      .catch(cause => notify('Could not copy link', String(cause), 'error'));
  };

  const actionDisabled = pendingAction !== null;
  const canMerge = pr?.state === 'OPEN' && !pr.isDraft && pr.mergeMethods.length > 0;
  const mergeBlocked = pr?.mergeable === 'CONFLICTING';
  const checksBlocked = pr?.checks.some(check => check.status === 'failure') ?? false;

  useEffect(() => {
    if (!pr?.mergeMethods.length || pr.mergeMethods.includes(mergeMethod)) return;
    setMergeMethod(pr.mergeMethods[0]!);
  }, [mergeMethod, pr?.mergeMethods]);

  const menu = detail && (
    <div className="cr-actions-menu" role="menu" aria-label="Pull request actions">
      <button role="menuitem" onClick={() => { copyLink(); setActionsOpen(false); }}>
        <Icon name="review-link" size={14} /><span>Copy link</span>
      </button>
      {pr && (
        <button role="menuitem" onClick={() => {
          setActionsOpen(false);
          void handoff(buildReviewPrompt(detail));
        }}>
          <Icon name="review-send" size={14} /><span>Fix findings</span>
        </button>
      )}
      {pr?.state === 'OPEN' && pr.mergeable === 'CONFLICTING' && (
        <button role="menuitem" onClick={() => {
          setActionsOpen(false);
          void handoff(`Resolve merge conflicts for ${pr.repository} #${pr.number} (${pr.headRefName} into ${pr.baseRefName}).\n${pr.url}`);
        }}>
          <Icon name="pr-merge" size={14} /><span>Resolve conflicts</span>
        </button>
      )}
      {pr && pr.state !== 'MERGED' && <div className="cr-menu-separator" />}
      {pr?.state === 'OPEN' && (
        <button role="menuitem" className="is-danger" onClick={() => { setActionsOpen(false); setConfirm('close'); }}>
          <Icon name="pr-status-closed" size={14} /><span>Close pull request</span>
        </button>
      )}
      {pr?.state === 'CLOSED' && (
        <button role="menuitem" disabled={actionDisabled} onClick={() => void runAction('reopen')}>
          <Icon name="pr-status-open" size={14} /><span>Reopen pull request</span>
        </button>
      )}
    </div>
  );

  return (
    <div className="cr-detail">
      <header className="cr-detail-topbar">
        <button className="cr-back-button" aria-label="Back to code review" onClick={onBack}>
          <Icon name="back" size={16} />
        </button>
        <nav className="cr-detail-tabs" aria-label="Pull request detail tabs">
          {tabs.map(entry => (
            <button
              key={entry.value}
              aria-pressed={tab === entry.value}
              onClick={() => setTab(entry.value)}
            >
              {entry.label}{entry.trailing}
            </button>
          ))}
        </nav>
        <div className="cr-detail-actions" ref={actionsRef}>
          <button
            className="cr-tool-button"
            aria-label={`${pinned ? 'Unpin' : 'Pin'} ${selection.kind === 'issue' ? 'issue' : 'pull request'} #${selection.number}`}
            title={`${pinned ? 'Unpin' : 'Pin'} ${selection.kind === 'issue' ? 'issue' : 'pull request'} #${selection.number}`}
            aria-pressed={pinned}
            onClick={onTogglePin}
          >
          <Icon name={pinned ? 'review-pin-filled' : 'review-pin'} size={15} />
          </button>
          <button
            className="cr-tool-button"
            aria-label="Copy link"
            title="Copy link"
            onClick={copyLink}
          >
            <Icon name="review-link" size={15} />
          </button>
          <button
            className="cr-tool-button"
            aria-label="Open on GitHub"
            title="Open on GitHub"
            onClick={() => {
              if (detail) void window.echora.openExternal(detail.url).catch(cause => notify('Could not open GitHub', String(cause), 'error'));
            }}
          >
            <Icon name="review-open-browser" size={15} />
          </button>
          <button
            className="cr-agent-button"
            disabled={!detail}
            title="Send to agent"
            onClick={() => detail && void handoff(buildReviewPrompt(detail))}
          >
          <Icon name="review-send" size={16} /><span>Send to agent</span>
          </button>
          {targetProjects.length > 1 ? (
            <div className="cr-target-picker" ref={targetMenuRef}>
              <button
                type="button"
                className="cr-tool-button"
                aria-label="Send to agent: choose project"
                title="Send to agent: choose project"
                aria-haspopup="menu"
                aria-expanded={targetMenuOpen}
                onClick={() => setTargetMenuOpen(value => !value)}
              >
                <Icon name="chevron-down" size={12} />
              </button>
              {targetMenuOpen ? (
                <div className="cr-menu cr-target-menu" role="menu" aria-label="Send to agent: choose project">
                  {targetProjects.map(candidate => (
                    <button
                      key={candidate.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={candidate.id === targetProject.id}
                      onClick={() => {
                        setTargetProjectId(candidate.id);
                        setTargetMenuOpen(false);
                        if (detail && onOpenInChat) {
                          void Promise.resolve(onOpenInChat(buildChatHandoff(
                            detail,
                            candidate,
                            `Review ${detail.kind === 'issue' ? 'issue' : 'PR'} #${detail.number}`,
                            buildReviewPrompt(detail),
                          ))).then(
                            () => notify('Prepared a chat draft', `${candidate.name} · ${detail.repository} #${detail.number}`, 'success'),
                            cause => notify('Could not prepare chat draft', String(cause), 'error'),
                          );
                        }
                      }}
                    >
                      <Icon name="folder" size={14} />
                      <span>Send to agent in {candidate.name}</span>
                      {candidate.id === targetProject.id ? <Icon name="check" size={14} /> : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {pr?.state === 'OPEN' ? (
            <div className="cr-review-picker" ref={reviewRef}>
              <button
                type="button"
                className="cr-agent-button"
                aria-expanded={reviewOpen}
                onClick={() => setReviewOpen(value => !value)}
              >
                <span>Review</span>
                <Icon name="chevron-down" size={12} />
              </button>
              {reviewOpen && (
                <div className="cr-review-popover" role="dialog" aria-label="Submit pull request review">
                  <div className="cr-review-events" role="radiogroup" aria-label="Review decision">
                    {([
                      ['COMMENT', 'Comment'],
                      ['APPROVE', 'Approve'],
                      ['REQUEST_CHANGES', 'Request changes'],
                    ] as const).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={reviewEvent === value}
                        disabled={reviewSubmitting}
                        onClick={() => setReviewEvent(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <textarea
                    aria-label="Review comment"
                    placeholder={reviewEvent === 'APPROVE' ? 'Optional approval note…' : 'Leave review feedback…'}
                    value={reviewBody}
                    disabled={reviewSubmitting}
                    onChange={event => setReviewBody(event.target.value)}
                  />
                  <div className="cr-review-submit-row">
                    <button type="button" disabled={reviewSubmitting} onClick={() => setReviewOpen(false)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="cr-review-submit-btn"
                      disabled={reviewSubmitting || (reviewEvent !== 'APPROVE' && !reviewBody.trim())}
                      onClick={() => void submitReview()}
                    >
                      {reviewSubmitting ? 'Submitting…' : 'Submit review'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : null}
          {pr?.state === 'OPEN' && !pr.isDraft && pr.mergeMethods.length > 0 ? (
            <div className="cr-merge-methods" role="radiogroup" aria-label="Merge actions">
              {pr.mergeMethods.map(method => (
                <button
                  key={method}
                  type="button"
                  role="radio"
                  aria-checked={mergeMethod === method}
                  disabled={actionDisabled}
                  onClick={() => setMergeMethod(method)}
                >
                  <Icon name="pr-merge" size={13} />
                  <span className="cr-capitalize">{method}</span>
                </button>
              ))}
            </div>
          ) : null}
          {pr && (
            <div className="cr-primary-group">
              {pr.state === 'OPEN' && pr.isDraft ? (
                <button className="cr-primary" disabled={actionDisabled} onClick={() => void runAction('ready')}>
                  <Icon name="pr-status-open" size={14} />
                  <span>{pendingAction === 'ready' ? 'Preparing…' : 'Ready for review'}</span>
                </button>
              ) : pr.state === 'OPEN' && canMerge ? (
                <button
                  className={`cr-primary ${mergeBlocked || checksBlocked ? 'is-blocked' : ''}`}
                  disabled={actionDisabled || mergeBlocked || checksBlocked}
                  title={mergeBlocked ? 'Resolve conflicts before merging.' : checksBlocked ? 'Fix failing checks before merging.' : undefined}
                  onClick={() => setConfirm('merge')}
                >
                  <Icon name="pr-merge" size={14} />
                  <span>
                    {pendingAction === 'merge'
                      ? pr.stack ? 'Merging stack…' : 'Merging…'
                      : pr.stack ? 'Merge stack' : 'Merge'}
                  </span>
                  {pr.stack ? <b className="cr-stack-count">{pr.stack.position}</b> : null}
                </button>
              ) : null}
              <button
                className={`cr-menu-trigger ${pr.state === 'OPEN' && (pr.isDraft || canMerge) ? '' : 'cr-standalone-menu'}`}
                aria-label="More actions"
                title="More actions"
                aria-haspopup="menu"
                aria-expanded={actionsOpen}
                onClick={() => setActionsOpen(value => !value)}
              >
                <Icon name="review-more" size={14} />
              </button>
              {actionsOpen && menu}
            </div>
          )}
          {!pr && (
            <div className="cr-item-more">
              <button
                className="cr-tool-button"
                aria-label="More actions"
                title="More actions"
                aria-haspopup="menu"
                aria-expanded={actionsOpen}
                onClick={() => setActionsOpen(value => !value)}
              >
                <Icon name="review-more" size={15} />
              </button>
              {actionsOpen && menu}
            </div>
          )}
        </div>
      </header>

      <div className="cr-detail-body">
        {pr?.stackMetadataIncomplete ? (
          <div className="cr-detail-banner" role="status">
            Stack details could not be loaded. Refresh before merging.
          </div>
        ) : null}
        {refreshError ? (
          <div className="cr-detail-banner" role="status">{refreshError}</div>
        ) : null}
        {load.status === 'error' ? (
          <div className="cr-detail-error" role="alert">
            <Icon name="conversation-error" size={28} />
            <h2>Could not load {selection.kind === 'issue' ? 'issue' : 'pull request'} details</h2>
            <p>{load.message}</p>
            <button onClick={() => setRefresh(value => value + 1)}>Try again</button>
          </div>
        ) : load.status === 'loading' ? (
          <DetailSkeleton />
        ) : tab === 'changes' && pr ? (
          <ChangesTab
            projectPath={project.path}
            detail={pr}
            onHandoff={(text, question) => void handoff(text, question)}
          />
        ) : tab === 'timeline' && detail ? (
          <TimelineTab
            detail={detail}
            projectName={targetProject.name}
            projectOptions={targetProjects}
            projectId={targetProject.id}
            onProjectChange={setTargetProjectId}
            onAsk={question => void handoff('', question)}
            onSideChat={question => setSideChatQuestion(question)}
          />
        ) : detail ? (
          <SummaryTab
            detail={detail}
            projectPath={project.path}
            projectName={targetProject.name}
            projectOptions={targetProjects}
            projectId={targetProject.id}
            sessions={sessions}
            repoLinks={repoLinks}
            onLinksChanged={nextLinks => setRepoLinks(nextLinks)}
            onOpenSession={onOpenSession}
            onSelectSibling={onSelectSibling}
            onProjectChange={setTargetProjectId}
            onRefresh={() => setRefresh(value => value + 1)}
            notify={notify}
            onAsk={question => void handoff('', question)}
            onSideChat={question => setSideChatQuestion(question)}
            onStateChange={action => void runAction(action)}
            stateActionDisabled={actionDisabled}
            onSelectStack={onSelectStack}
          />
        ) : null}
      </div>

      {confirm && pr && (
        <ConfirmDialog
          action={confirm}
          number={pr.number}
          mergeMethod={mergeMethod}
          stack={pr.stack}
          pending={pendingAction !== null}
          onDismiss={() => setConfirm(null)}
          onConfirm={() => confirm === 'merge' ? void runAction('merge', mergeMethod) : void runAction('close')}
        />
      )}
      {detail && sideChatQuestion !== null && clientId ? (
        <CodeReviewSideChat
          detail={detail}
          project={targetProject}
          sessions={sessions}
          clientId={clientId}
          initialQuestion={sideChatQuestion}
          onClose={() => setSideChatQuestion(null)}
          notify={notify}
        />
      ) : null}
    </div>
  );
}

function buildReviewPrompt(detail: PullRequestDetail | GitHubIssueDetail): string {
  const excerpt = (value: string, limit: number): string => {
    const trimmed = value.trim();
    return trimmed.length > limit ? `${trimmed.slice(0, limit)}\n[Truncated]` : trimmed;
  };
  const comments = detail.comments.map(comment => {
    const location = comment.path
      ? ` (${comment.path}${comment.line ? `:${comment.line}` : ''})`
      : '';
    const resolution = comment.isResolved === false
      ? ' [unresolved thread]'
      : comment.isResolved === true
        ? ' [resolved thread]'
        : '';
    return `- ${actorLabel(comment.author)}${comment.kind === 'review' ? ' review' : ''}${location}${resolution}: ${excerpt(comment.body, 1200)}`;
  });
  const reviews = detail.kind === 'pullRequest'
    ? detail.comments
      .filter(comment => comment.kind === 'review' && comment.reviewState)
      .map(comment => `- ${actorLabel(comment.author)}: ${comment.reviewState}`)
    : [];
  if (detail.kind === 'pullRequest') {
    const failingChecks = detail.checks.filter(check => check.status === 'failure');
    const pendingChecks = detail.checks.filter(check => check.status === 'pending');
    return [
      `Review ${detail.repository} #${detail.number}: ${detail.title}`,
      detail.url,
      '',
      `Branches: ${detail.headRefName} into ${detail.baseRefName}`,
      `State: ${detail.state}${detail.isDraft ? ' (draft)' : ''}`,
      `Labels: ${detail.labels.map(label => label.name).join(', ') || 'none'}`,
      `Mergeability: ${detail.mergeable}${detail.mergeStateStatus ? ` (${detail.mergeStateStatus})` : ''}`,
      '',
      'Pull request description:',
      detail.body.trim() ? excerpt(detail.body, 6000) : 'No description provided.',
      '',
      'Reviews:',
      reviews.join('\n') || 'No submitted reviews.',
      '',
      'Comments and review threads:',
      comments.join('\n') || 'No comments.',
      '',
      'Checks:',
      detail.checks.map(check => `- ${check.name}: ${check.status}`).join('\n') || 'No checks reported.',
      ...(failingChecks.length ? ['', 'Failing checks:', ...failingChecks.map(check => `- ${check.name}`)] : []),
      ...(pendingChecks.length ? ['', 'Pending checks:', ...pendingChecks.map(check => `- ${check.name}`)] : []),
      ...(detail.commentsIncomplete ? ['', 'Comment data was truncated while loading. Refresh the item on GitHub for the full discussion.'] : []),
      '',
      'Find concrete defects, regressions, and missing tests. Cite file and line where possible.',
    ].join('\n');
  }
  return [
    `Review ${detail.repository} issue #${detail.number}: ${detail.title}`,
    detail.url,
    '',
    `State: ${detail.state}${detail.stateReason === 'NOT_PLANNED' ? ' (not planned)' : ''}`,
    `Labels: ${detail.labels.map(label => label.name).join(', ') || 'none'}`,
    '',
    'Issue description:',
    detail.body.trim() ? excerpt(detail.body, 6000) : 'No description provided.',
    '',
    'Comments:',
    comments.join('\n') || 'No comments.',
    '',
    'Summarize the request, investigate the relevant code, and identify concrete implementation risks.',
  ].join('\n');
}

function CodeReviewSideChat({
  detail,
  project,
  sessions,
  clientId,
  initialQuestion,
  onClose,
  notify,
}: {
  detail: PullRequestDetail | GitHubIssueDetail;
  project: SidebarProject;
  sessions: readonly SessionRecord[];
  clientId: string;
  initialQuestion: string;
  onClose(): void;
  notify(title: string, description?: string, tone?: Toast['tone']): void;
}) {
  const storageKey = `echora.codeReview.sideChat.${detail.repository}#${detail.number}`;
  const historyStorageKey = `${storageKey}.history`;
  const [session, setSession] = useState<SessionRecord | null>(null);
  const [chatIds, setChatIds] = useState<string[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initialSent = useRef(!initialQuestion.trim());
  const chatIdsRef = useRef<string[]>([]);
  const historyRef = useRef<HTMLDivElement>(null);
  const feed = useSession(session?.id ?? null);
  const runningTask = feed.tasks.find(task => task.status === 'queued' || task.status === 'running') ?? null;
  const parentSessionId = sessions.find(session => session.kind === 'orchestrator'
    && (session.cwd === project.path || session.cwd.startsWith(`${project.path}/`)))?.id ?? null;

  function readHistory(): string[] {
    try {
      const value = JSON.parse(localStorage.getItem(historyStorageKey) ?? '[]') as unknown;
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  function storeHistory(ids: string[], activeId: string): void {
    const unique = [activeId, ...ids.filter(id => id !== activeId)];
    chatIdsRef.current = unique;
    setChatIds(unique);
    localStorage.setItem(historyStorageKey, JSON.stringify(unique));
  }

  async function loadSession(id: string): Promise<SessionRecord> {
    return window.echora.request<SessionRecord>('GET', `/sessions/${id}`);
  }

  async function createSideChat(): Promise<SessionRecord> {
    const suffix = chatIdsRef.current.length ? ` ${chatIdsRef.current.length + 1}` : '';
    const created = await window.echora.request<SessionRecord>('POST', '/sessions', {
      cwd: project.path,
      title: `Side chat${suffix} · ${detail.repository}#${detail.number}`,
      ...(parentSessionId ? { kind: 'side_chat', parentSessionId } : {}),
    });
    void window.echora.request('POST', `/sessions/${encodeURIComponent(created.id)}/github/links`, {
      kind: detail.kind,
      number: detail.number,
      ...(detail.kind === 'issue'
        ? { issueNumber: detail.number, issueTitle: detail.title, issueUrl: detail.url }
        : {
            prNumber: detail.number,
            prTitle: detail.title,
            prUrl: detail.url,
            prHeadRef: detail.headRefName,
            prBaseRef: detail.baseRefName,
          }),
      linkSource: 'handoff',
    }).catch(() => undefined);
    storeHistory(chatIdsRef.current, created.id);
    setSession(created);
    setError(null);
    return created;
  }

  async function openSideChat(id: string, sendInitial = false): Promise<void> {
    const loaded = await loadSession(id);
    setSession(loaded);
    storeHistory(chatIdsRef.current, id);
    initialSent.current = !sendInitial || initialSent.current;
    setHistoryOpen(false);
    setError(null);
  }

  async function startNewSideChat(): Promise<void> {
    initialSent.current = true;
    try {
      await createSideChat();
    } catch (cause) {
      setError(String(cause));
    }
  }

  useEffect(() => {
    let active = true;
    const saved = readHistory();
    chatIdsRef.current = saved;
    setChatIds(saved);
    async function openInitialSession() {
      if (initialQuestion.trim()) {
        await createSideChat();
        return;
      }
      const existingId = saved[0];
      if (existingId) {
        try {
          const existing = await loadSession(existingId);
          if (!active) return;
          setSession(existing);
          storeHistory(saved, existing.id);
          initialSent.current = true;
          return;
        } catch {
          // The old session may have been deleted; start a fresh one below.
        }
      }
      await createSideChat();
    }
    void openInitialSession().catch(cause => {
      if (active) setError(String(cause));
    });
    return () => { active = false; };
  }, [detail.number, detail.repository, historyStorageKey, parentSessionId, project.path]);

  useOutsideClose(historyOpen, [historyRef], () => setHistoryOpen(false));

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isImageViewerOverlayOpen()) onClose();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [onClose]);

  async function submitPrompt(
    text: string,
    references: FileReference[],
    images: ComposerImage[] = [],
  ): Promise<void> {
    if (!session) throw new Error('Side chat is still starting');
    const bodyText = text.trim() || imageOnlyPromptText(images);
    const contextualText = [
      `${detail.repository} #${detail.number}: ${detail.title}`,
      detail.url,
      '',
      bodyText,
    ].join('\n');
    const request = promptRequest(contextualText, references, images);
    await window.echora.request('POST', `/sessions/${session.id}/prompts`, {
      clientId,
      ...request,
    });
  }

  useEffect(() => {
    if (!session || initialSent.current) return;
    const question = initialQuestion.trim();
    if (!question) return;
    initialSent.current = true;
    void submitPrompt(question, []).catch(cause => {
      setError(String(cause));
      notify('Could not start side chat', String(cause), 'error');
    });
  }, [initialQuestion, session]);

  return (
    <aside className="cr-side-chat-dock" aria-label={`Side chat for ${detail.repository} #${detail.number}`}>
      <header>
        <span className="cr-side-chat-icon"><Icon name="side-chat" size={16} /></span>
        <div className="cr-side-chat-meta">
          <strong>Side chat</strong>
              <span>{detail.repository} #{detail.number}</span>
        </div>
        <button type="button" aria-label="New side chat" title="New side chat" onClick={() => void startNewSideChat()}>
          <Icon name="add" size={14} />
        </button>
        <div className="cr-side-chat-history" ref={historyRef}>
          <button
            type="button"
            aria-label="Side chats"
            title="Side chats"
            aria-haspopup="menu"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(value => !value)}
          >
            <Icon name="review-more" size={14} />
          </button>
          {historyOpen ? (
            <div className="cr-menu" role="menu" aria-label="Side chats">
              {chatIds.length === 0 ? (
                <button type="button" role="menuitem" disabled>No side chats</button>
              ) : chatIds.map((id, index) => {
                const known = sessions.find(candidate => candidate.id === id);
                return (
                  <button
                    key={id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={session?.id === id}
                    onClick={() => void openSideChat(id)}
                  >
                    <Icon name="side-chat" size={14} />
                    <span>{known?.title ?? `Side chat ${index + 1}`}</span>
                    {session?.id === id ? <Icon name="check" size={14} /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
        <button type="button" aria-label="Close side chat" title="Close" onClick={onClose}>
          <Icon name="close-dialog" size={14} />
        </button>
      </header>
      {(error || feed.error) ? (
        <div className="cr-side-chat-error" role="alert">
          {error ?? feed.error}
        </div>
      ) : null}
      <div className="cr-side-chat-body">
        {session ? (
          <Conversation
            entries={feed.entries}
            loading={feed.loading}
            runningTaskId={runningTask?.id ?? null}
            sessionId={session.id}
            sessionCwd={session.cwd}
            label="Side chat"
          />
        ) : (
          <div className="cr-side-chat-loading" role="status">
            <Icon name="pr-spinner" size={16} className="spin" />
            Opening side chat…
          </div>
        )}
      </div>
      <Composer
        sessionId={session?.id ?? ''}
        draftKey={session ? `${storageKey}.${session.id}` : storageKey}
        workspaceCwd={project.path}
        busy={runningTask !== null}
        session={session ?? undefined}
        onSubmit={submitPrompt}
        onStop={async () => {
          if (runningTask) await window.echora.request('POST', `/tasks/${runningTask.id}/abort`);
        }}
      />
    </aside>
  );
}

function SummaryTab({
  detail,
  projectPath,
  projectName,
  projectOptions,
  projectId,
  sessions,
  repoLinks,
  onLinksChanged,
  onOpenSession,
  onSelectSibling,
  onProjectChange,
  onRefresh,
  notify,
  onAsk,
  onSideChat,
  onStateChange,
  stateActionDisabled,
  onSelectStack,
}: {
  detail: PullRequestDetail | GitHubIssueDetail;
  projectPath: string;
  projectName: string;
  projectOptions?: readonly SidebarProject[];
  projectId?: string;
  sessions: readonly SessionRecord[];
  repoLinks: readonly GitHubLifecycleItem[];
  onLinksChanged(links: GitHubLifecycleItem[]): void;
  onOpenSession?: (sessionId: string) => void;
  onSelectSibling(kind: ItemKind, number: number): void;
  onProjectChange?(id: string): void;
  onRefresh(): void;
  notify(title: string, description?: string, tone?: Toast['tone']): void;
  onAsk(question: string): void;
  onSideChat(question: string): void;
  onStateChange(action: 'draft' | 'ready'): void;
  stateActionDisabled: boolean;
  onSelectStack(number: number): void;
}) {
  return (
    <div className="cr-summary-scroll">
      <div className="cr-summary-layout">
        <main className="cr-summary-main">
          <ItemHeader
            detail={detail}
            onStateChange={onStateChange}
            stateActionDisabled={stateActionDisabled}
            onSelectStack={onSelectStack}
          />
          <div className="cr-summary-mobile-info">
            <InfoColumn
              detail={detail}
              variant="rows"
              projectPath={projectPath}
              sessions={sessions}
              repoLinks={repoLinks}
              onLinksChanged={onLinksChanged}
              onOpenSession={onOpenSession}
              onSelectSibling={onSelectSibling}
              onRefresh={onRefresh}
              notify={notify}
            />
          </div>
          <div className="cr-markdown">
            {detail.body.trim()
              ? <AssistantMarkdown text={detail.body} />
              : <p className="cr-muted">No description provided.</p>}
          </div>
          <CommentsSection
            detail={detail}
            projectPath={projectPath}
            onRefresh={onRefresh}
            notify={notify}
          />
        </main>
        <InfoColumn
          detail={detail}
          variant="column"
          projectPath={projectPath}
          sessions={sessions}
          repoLinks={repoLinks}
          onLinksChanged={onLinksChanged}
          onOpenSession={onOpenSession}
          onSelectSibling={onSelectSibling}
          onRefresh={onRefresh}
          notify={notify}
        />
      </div>
      <AskComposer
        noun={detail.kind === 'issue' ? 'issue' : 'pull request'}
        projectName={projectName}
        projectOptions={projectOptions}
        projectId={projectId}
        onProjectChange={onProjectChange}
        onSubmit={onAsk}
        onSideChat={onSideChat}
      />
    </div>
  );
}

function ItemHeader({
  detail,
  onStateChange,
  stateActionDisabled,
  onSelectStack,
}: {
  detail: PullRequestDetail | GitHubIssueDetail;
  onStateChange(action: 'draft' | 'ready'): void;
  stateActionDisabled: boolean;
  onSelectStack(number: number): void;
}) {
  const actor = actorForDetail(detail);
  const label = detail.kind === 'issue'
    ? detail.state === 'OPEN'
      ? 'Open'
      : detail.stateReason === 'NOT_PLANNED'
        ? 'Not planned'
        : 'Closed'
    : detail.state === 'MERGED'
      ? 'Merged'
      : detail.state === 'CLOSED'
        ? 'Closed'
        : detail.isDraft ? 'Draft' : 'Open';
  return (
    <header className="cr-item-header">
      <div className="cr-state-line">
        {detail.kind === 'pullRequest' && detail.state === 'OPEN' ? (
          <div className="cr-state-switch" role="radiogroup" aria-label="Pull request state">
            <button
              type="button"
              role="radio"
              aria-checked={detail.isDraft}
              disabled={stateActionDisabled}
              onClick={() => {
                if (!detail.isDraft) onStateChange('draft');
              }}
            >
              <Icon name="pr-status-draft" size={14} />
              <span>Draft</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={!detail.isDraft}
              disabled={stateActionDisabled}
              onClick={() => {
                if (detail.isDraft) onStateChange('ready');
              }}
            >
              <Icon name="pr-status-open" size={14} />
              <span>Ready for review</span>
            </button>
          </div>
        ) : (
          <span className={`cr-state-pill ${stateClass(detail)}`}>
            <Icon name={stateIcon(detail)} size={14} />
            {label}
          </span>
        )}
        {detail.kind === 'pullRequest' && detail.stack ? (
          <details className="cr-stack">
            <summary
              aria-label={`Stack #${detail.number}, pull request ${detail.stack.position} of ${detail.stack.size}`}
              title={`Stack #${detail.number}`}
            >
              <Icon name="pr-meta-branch" size={13} />
              <span>{detail.stack.position}/{detail.stack.size}</span>
              <Icon name="chevron-down" size={11} />
            </summary>
            <div className="cr-stack-popover" role="menu" aria-label={`Stack #${detail.number}`}>
              <div>
                <strong>Stack #{detail.number}</strong>
                <span>{detail.stack.size} pull requests target {detail.stack.baseBranch}</span>
              </div>
              {detail.stack.entries.map(entry => (
                <button
                  key={entry.number}
                  type="button"
                  role="menuitem"
                  aria-current={entry.number === detail.number ? 'true' : undefined}
                  onClick={() => onSelectStack(entry.number)}
                >
                  <span>#{entry.number}</span>
                  <span>{entry.title}</span>
                  <small>{entry.headRefName}</small>
                </button>
              ))}
            </div>
          </details>
        ) : null}
        <span title={detail.repository}>{detail.repository.split('/').at(-1)} #{detail.number}</span>
      </div>
      <h1>{detail.title}</h1>
      <div className="cr-item-byline">
        <span className="cr-actor">
          <ActorAvatar actor={actor} />
          <strong>{actorLabel(actor)}</strong>
        </span>
        <span className="cr-byline-separator" aria-hidden="true">·</span>
        <span title={new Date(detail.createdAt).toLocaleString()}>{relativeTime(detail.createdAt)} ago</span>
        {detail.kind === 'pullRequest' && (
          <>
            <span className="cr-byline-separator" aria-hidden="true">·</span>
            <span className="cr-branches">
              <span title={detail.headRefName}>{detail.headRefName}</span>
              <span>→</span>
              <span title={detail.baseRefName}>{detail.baseRefName}</span>
            </span>
          </>
        )}
      </div>
      {detail.labels.length > 0 && (
        <div className="cr-label-chips">
          {detail.labels.map(label => (
            <span key={label.name} className="cr-label-chip">
              <i style={{ background: `#${(label.color ?? '8a8a8a').replace('#', '')}` }} />
              {label.name}
            </span>
          ))}
        </div>
      )}
    </header>
  );
}

function LinkedWorkSection({
  detail,
  variant,
  projectPath,
  sessions,
  repoLinks,
  onLinksChanged,
  onOpenSession,
  onSelectSibling,
  notify,
}: {
  detail: PullRequestDetail | GitHubIssueDetail;
  variant: 'column' | 'rows';
  projectPath: string;
  sessions: readonly SessionRecord[];
  repoLinks: readonly GitHubLifecycleItem[];
  onLinksChanged(links: GitHubLifecycleItem[]): void;
  onOpenSession?: (sessionId: string) => void;
  onSelectSibling(kind: ItemKind, number: number): void;
  notify(title: string, description?: string, tone?: Toast['tone']): void;
}) {
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [linking, setLinking] = useState(false);

  const matchingLinks = repoLinks.filter(item => (
    detail.kind === 'issue' ? item.issueNumber === detail.number : item.prNumber === detail.number
  ));
  const candidateSessions = sessions.filter(session =>
    session.kind === 'orchestrator'
    && (session.cwd === projectPath || session.cwd.startsWith(`${projectPath}/`))
    && !matchingLinks.some(link => link.sessionId === session.id));

  async function refreshRepoLinks() {
    const next = await window.echora.request<GitHubLifecycleItem[]>(
      'GET',
      `/github/links?${new URLSearchParams({ cwd: projectPath })}`,
    );
    onLinksChanged(next);
  }

  async function linkSession() {
    if (!selectedSessionId || linking) return;
    setLinking(true);
    try {
      await window.echora.request<SessionEnvironmentSnapshot>(
        'POST',
        `/sessions/${encodeURIComponent(selectedSessionId)}/github/links`,
        {
          kind: detail.kind,
          number: detail.number,
          ...(detail.kind === 'issue'
            ? { issueNumber: detail.number, issueTitle: detail.title, issueUrl: detail.url }
            : {
                prNumber: detail.number,
                prTitle: detail.title,
                prUrl: detail.url,
                prHeadRef: detail.headRefName,
                prBaseRef: detail.baseRefName,
              }),
          linkSource: 'manual',
        },
      );
      setSelectedSessionId('');
      await refreshRepoLinks();
      notify('Session linked', undefined, 'success');
    } catch (cause) {
      notify('Could not link session', String(cause), 'error');
    } finally {
      setLinking(false);
    }
  }

  async function unlink(item: GitHubLifecycleItem) {
    if (linking) return;
    setLinking(true);
    try {
      await window.echora.request(
        'POST',
        `/sessions/${encodeURIComponent(item.sessionId)}/github/links/${encodeURIComponent(item.id)}/unlink`,
      );
      await refreshRepoLinks();
      notify('Link removed');
    } catch (cause) {
      notify('Could not unlink', String(cause), 'error');
    } finally {
      setLinking(false);
    }
  }

  return (
    <InfoSection variant={variant} label="Linked work" icon="pull-request">
      <div className="cr-linked-work">
        {matchingLinks.length === 0 ? (
          <span className="cr-info-muted">No linked sessions yet</span>
        ) : (
          matchingLinks.map(item => (
            <div className="cr-linked-card" key={item.id}>
              <div className="cr-linked-row">
                <button
                  type="button"
                  className="cr-linked-session"
                  disabled={!onOpenSession}
                  onClick={() => onOpenSession?.(item.sessionId)}
                  title={item.sessionTitle}
                >
                  <span className="truncate">{item.sessionTitle}</span>
                </button>
                <span className={`cr-lifecycle-badge tone-${lifecycleStageTone(item.stage)}`}>
                  {lifecycleStageLabel(item.stage)}
                </span>
                <button
                  type="button"
                  className="cr-linked-unlink"
                  aria-label={`Unlink ${item.sessionTitle}`}
                  disabled={linking}
                  onClick={() => void unlink(item)}
                >
                  <Icon name="pr-close" size={11} />
                </button>
              </div>
              <div className="cr-linked-meta">
                {item.branch && <span className="truncate">{item.branch}</span>}
                {detail.kind === 'issue' && item.prNumber !== null && (
                  <button
                    type="button"
                    className="cr-linked-sibling"
                    onClick={() => onSelectSibling('pullRequest', item.prNumber!)}
                  >
                    PR #{item.prNumber} · {item.prState}
                  </button>
                )}
                {detail.kind === 'pullRequest' && item.issueNumber !== null && (
                  <button
                    type="button"
                    className="cr-linked-sibling"
                    onClick={() => onSelectSibling('issue', item.issueNumber!)}
                  >
                    Issue #{item.issueNumber}
                  </button>
                )}
              </div>
            </div>
          ))
        )}
        {candidateSessions.length > 0 && (
          <div className="cr-link-session-row">
            <select
              aria-label="Link session"
              value={selectedSessionId}
              disabled={linking}
              onChange={event => setSelectedSessionId(event.target.value)}
            >
              <option value="">Link a session…</option>
              {candidateSessions.map(session => (
                <option key={session.id} value={session.id}>
                  {session.title}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!selectedSessionId || linking}
              onClick={() => void linkSession()}
            >
              Link
            </button>
          </div>
        )}
      </div>
    </InfoSection>
  );
}

function InfoColumn({
  detail,
  variant,
  projectPath,
  sessions,
  repoLinks,
  onLinksChanged,
  onOpenSession,
  onSelectSibling,
  onRefresh,
  notify,
}: {
  detail: PullRequestDetail | GitHubIssueDetail;
  variant: 'column' | 'rows';
  projectPath: string;
  sessions: readonly SessionRecord[];
  repoLinks: readonly GitHubLifecycleItem[];
  onLinksChanged(links: GitHubLifecycleItem[]): void;
  onOpenSession?: (sessionId: string) => void;
  onSelectSibling(kind: ItemKind, number: number): void;
  onRefresh(): void;
  notify(title: string, description?: string, tone?: Toast['tone']): void;
}) {
  const [allChecks, setAllChecks] = useState(false);
  const [rowsChecksOpen, setRowsChecksOpen] = useState(false);
  const [reviewerOpen, setReviewerOpen] = useState(false);
  const [reviewerInput, setReviewerInput] = useState('');
  const [requestingReviewers, setRequestingReviewers] = useState(false);

  async function requestReviewers() {
    const logins = reviewerInput.split(/[,\s]+/).map(value => value.trim()).filter(Boolean);
    if (!logins.length || requestingReviewers) return;
    setRequestingReviewers(true);
    try {
      await window.echora.requestGitHubReviewers(projectPath, detail.number, logins);
      setReviewerInput('');
      setReviewerOpen(false);
      notify('Reviewers requested', logins.join(', '), 'success');
      onRefresh();
    } catch (cause) {
      notify('Could not request reviewers', String(cause), 'error');
    } finally {
      setRequestingReviewers(false);
    }
  }

  if (detail.kind === 'issue') {
    return (
      <aside className={`cr-info-column ${variant}`} aria-label="Details">
        <InfoSection variant={variant} label="Assignees" icon="pr-meta-reviewers">
          {detail.assignees.length ? detail.assignees.map(actor => actorLabel(actor)).join(', ') : 'Unassigned'}
        </InfoSection>
        <InfoSection variant={variant} label="Labels" icon="review-label">
          {detail.labels.length ? detail.labels.map(label => label.name).join(', ') : 'None'}
        </InfoSection>
        <InfoSection variant={variant} label="Comments" icon="pr-meta-comments">
          {detail.commentCount === 0 ? 'No comments' : `${detail.commentCount} ${detail.commentCount === 1 ? 'comment' : 'comments'}`}
        </InfoSection>
        <LinkedWorkSection
          detail={detail}
          variant={variant}
          projectPath={projectPath}
          sessions={sessions}
          repoLinks={repoLinks}
          onLinksChanged={onLinksChanged}
          onOpenSession={onOpenSession}
          onSelectSibling={onSelectSibling}
          notify={notify}
        />
        {detail.syncedAt && (
          <InfoSection variant={variant} label="Sync" icon="review-refresh">
            <span className="cr-info-muted">
              {detail.source === 'api' ? 'Direct API' : 'gh CLI'} · {relativeTime(detail.syncedAt)} ago
            </span>
          </InfoSection>
        )}
      </aside>
    );
  }
  const checks = allChecks ? detail.checks : detail.checks.slice(0, 6);
  const failedChecks = detail.checks.filter(check => check.status === 'failure').length;
  const pendingChecks = detail.checks.filter(check => check.status === 'pending').length;
  const checkSummary = failedChecks > 0
    ? `${failedChecks} ${failedChecks === 1 ? 'check failed' : 'checks failed'}`
    : pendingChecks > 0
      ? `${pendingChecks} ${pendingChecks === 1 ? 'check running' : 'checks running'}`
      : detail.checks.length > 0 ? 'All checks passed' : 'No checks';
  const merge = detail.state === 'MERGED'
    ? 'Merged'
    : detail.state === 'CLOSED'
      ? 'Closed'
      : detail.mergeable === 'CONFLICTING'
        ? 'Conflicts with base'
        : detail.isDraft
          ? 'Draft'
          : 'Ready to merge';
  const checkButtons = (values: readonly GitHubCheck[]) => values.map(check => (
    <button
      key={check.name}
      disabled={!check.url}
      title={check.url ?? check.name}
      onClick={() => check.url && void window.echora.openExternal(check.url)}
    >
      <CheckGlyph status={check.status} />
      <span>{check.name}</span>
    </button>
  ));
  return (
    <aside className={`cr-info-column ${variant}`} aria-label="Details">
      <InfoSection variant={variant} label="Merge status" icon={stateIcon(detail)}>
        <span className={`cr-merge-value ${detail.mergeable === 'CONFLICTING' ? 'is-danger' : ''}`}>
          <Icon name={stateIcon(detail)} size={14} />
          {merge}
        </span>
      </InfoSection>
      <InfoSection variant={variant} label="Comments" icon="pr-meta-comments">
        {detail.comments.length === 0
          ? <span className="cr-info-muted">No comments</span>
          : `${detail.comments.length} ${detail.comments.length === 1 ? 'comment' : 'comments'}`}
      </InfoSection>
      <InfoSection variant={variant} label="Reviews" icon="pr-meta-reviewers">
        <div className="cr-reviews-block">
          <span className="cr-review-value">
            {detail.reviewers.length === 0
              ? <span className="cr-info-muted">No reviews</span>
              : `${detail.reviewDecision === 'APPROVED' ? 'Approved · ' : detail.reviewDecision === 'CHANGES_REQUESTED' ? 'Changes requested · ' : ''}${detail.reviewers.map(actorLabel).join(', ')}`}
          </span>
          {detail.state === 'OPEN' && (
            reviewerOpen ? (
              <form
                className="cr-reviewer-form"
                onSubmit={event => {
                  event.preventDefault();
                  void requestReviewers();
                }}
              >
                <input
                  aria-label="Reviewer logins"
                  placeholder="username1, username2"
                  value={reviewerInput}
                  disabled={requestingReviewers}
                  onChange={event => setReviewerInput(event.target.value)}
                />
                <button type="submit" disabled={!reviewerInput.trim() || requestingReviewers}>
                  {requestingReviewers ? '…' : 'Request'}
                </button>
                <button type="button" onClick={() => setReviewerOpen(false)}>Cancel</button>
              </form>
            ) : (
              <button
                type="button"
                className="cr-request-reviewer-btn"
                onClick={() => setReviewerOpen(true)}
              >
                + Request reviewers
              </button>
            )
          )}
        </div>
      </InfoSection>
      <InfoSection variant={variant} label="Checks" icon="pr-meta-checks">
        {detail.checks.length === 0 ? (
          'No checks'
        ) : variant === 'rows' ? (
          <div className="cr-check-rows-value">
            <button aria-expanded={rowsChecksOpen} onClick={() => setRowsChecksOpen(value => !value)}>
              <span>{checkSummary}</span>
              <Icon name={rowsChecksOpen ? 'chevron-down' : 'review-chevron-right'} size={12} />
            </button>
            {rowsChecksOpen && (
              <div className="cr-check-list">
                {checkButtons(detail.checks)}
              </div>
            )}
          </div>
        ) : (
          <div className="cr-check-list">
            {checkButtons(checks)}
            {detail.checks.length > 6 && (
              <button className="cr-check-more" onClick={() => setAllChecks(value => !value)}>
                {allChecks ? 'Show fewer' : 'View more'}
              </button>
            )}
          </div>
        )}
      </InfoSection>
      <LinkedWorkSection
        detail={detail}
        variant={variant}
        projectPath={projectPath}
        sessions={sessions}
        repoLinks={repoLinks}
        onLinksChanged={onLinksChanged}
        onOpenSession={onOpenSession}
        onSelectSibling={onSelectSibling}
        notify={notify}
      />
      {detail.syncedAt && (
        <InfoSection variant={variant} label="Sync" icon="review-refresh">
          <span className="cr-info-muted">
            {detail.source === 'api' ? 'Direct API' : 'gh CLI'} · {relativeTime(detail.syncedAt)} ago
          </span>
        </InfoSection>
      )}
    </aside>
  );
}

function InfoSection({
  variant,
  label,
  icon,
  children,
}: {
  variant: 'column' | 'rows';
  label: string;
  icon: string;
  children: ReactNode;
}) {
  return (
    <section className={`cr-info-section ${variant}`}>
      <h2><Icon name={icon} size={variant === 'rows' ? 14 : 0} /><span>{label}</span></h2>
      <div>{children}</div>
    </section>
  );
}

function CheckGlyph({ status }: { status: GitHubCheck['status'] }) {
  return (
    <span className={`cr-check-glyph ${status}`}>
      {status === 'success'
        ? <Icon name="check" size={11} />
        : status === 'failure' ? '×' : status === 'pending' ? '•' : '–'}
    </span>
  );
}

function CommentsSection({
  detail,
  projectPath,
  onRefresh,
  notify,
}: {
  detail: PullRequestDetail | GitHubIssueDetail;
  projectPath: string;
  onRefresh(): void;
  notify(title: string, description?: string, tone?: Toast['tone']): void;
}) {
  const [comment, setComment] = useState('');
  const [pending, setPending] = useState(false);
  const comments = detail.comments;
  async function submit() {
    const text = comment.trim();
    if (!text || pending) return;
    setPending(true);
    try {
      await window.echora.addGitHubItemComment(
        projectPath,
        detail.kind === 'issue' ? 'issue' : 'pullRequest',
        detail.number,
        text,
      );
      setComment('');
      notify('Comment posted', undefined, 'success');
      onRefresh();
    } catch (cause) {
      notify('Could not post comment', String(cause), 'error');
    } finally {
      setPending(false);
    }
  }
  return (
    <section className="cr-comments">
      <div className="cr-comments-title">
        <h2>Comments <span>{comments.length}</span></h2>
      </div>
      {detail.kind === 'pullRequest' && detail.commentsIncomplete ? (
        <div className="cr-warning" role="status">
          Some inline review comments could not be loaded. Check GitHub for the complete discussion.
        </div>
      ) : null}
      {comments.length === 0 ? (
        <p className="cr-muted cr-no-comments">No comments</p>
      ) : (
        <div className="cr-comment-list">
          {comments.map((entry, index) => (
            <CommentRow
              key={entry.id}
              comment={entry}
              open={index >= comments.length - 2}
              projectPath={projectPath}
              prNumber={detail.kind === 'pullRequest' ? detail.number : null}
              onRefresh={onRefresh}
              notify={notify}
            />
          ))}
        </div>
      )}
      <div className="cr-comment-composer">
        <Icon name="markdown-github" size={16} />
        <textarea
          aria-label="Leave a comment"
          placeholder="Leave a comment"
          value={comment}
          disabled={pending}
          onChange={event => setComment(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <button aria-label="Post comment" title="Post comment" disabled={!comment.trim() || pending} onClick={() => void submit()}>
          <Icon name={pending ? 'pr-spinner' : 'dictation-send'} size={15} className={pending ? 'spin' : ''} />
        </button>
      </div>
    </section>
  );
}

function CommentRow({
  comment,
  open,
  projectPath,
  prNumber,
  onRefresh,
  notify,
}: {
  comment: GitHubComment;
  open: boolean;
  projectPath: string;
  prNumber: number | null;
  onRefresh(): void;
  notify(title: string, description?: string, tone?: Toast['tone']): void;
}) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [pending, setPending] = useState(false);

  async function sendReply() {
    const body = replyText.trim();
    if (!body || !prNumber || pending) return;
    setPending(true);
    try {
      await window.echora.replyToGitHubReviewComment(projectPath, prNumber, comment.id, body);
      setReplyText('');
      setReplyOpen(false);
      notify('Reply posted', undefined, 'success');
      onRefresh();
    } catch (cause) {
      notify('Could not post reply', String(cause), 'error');
    } finally {
      setPending(false);
    }
  }

  async function toggleThread() {
    if (!comment.threadId || pending) return;
    setPending(true);
    try {
      await window.echora.setPullRequestReviewThreadResolved(projectPath, comment.threadId, !comment.isResolved);
      notify(comment.isResolved ? 'Thread reopened' : 'Thread resolved', undefined, 'success');
      onRefresh();
    } catch (cause) {
      notify('Could not update thread', String(cause), 'error');
    } finally {
      setPending(false);
    }
  }

  return (
    <details className={`cr-comment ${comment.isResolved ? 'is-resolved' : ''}`} open={open}>
      <summary>
        <ActorAvatar actor={comment.author} />
        <strong>{actorLabel(comment.author)}</strong>
        <span>{relativeTime(comment.createdAt)} ago</span>
        {comment.path && <span className="cr-comment-path">{comment.path}{comment.line ? `:${comment.line}` : ''}</span>}
        {comment.isResolved !== null && (
          <span className={`cr-thread-pill ${comment.isResolved ? 'is-resolved' : ''}`}>
            {comment.isResolved ? 'Resolved' : 'Unresolved'}
          </span>
        )}
        <Icon name="chevron-down" size={14} />
      </summary>
      <div className="cr-comment-body">
        {comment.reviewState && <span className="cr-review-state">{comment.reviewState.replaceAll('_', ' ').toLowerCase()}</span>}
        {comment.body.trim() ? <AssistantMarkdown text={comment.body} /> : <p className="cr-muted">No comment text.</p>}
        <div className="cr-comment-actions">
          <button onClick={() => comment.url && void window.echora.openExternal(comment.url)} disabled={!comment.url}>
            <Icon name="review-open-browser" size={12} /> Open on GitHub
          </button>
          {prNumber !== null && comment.path && (
            <button type="button" onClick={() => setReplyOpen(value => !value)}>
              Reply
            </button>
          )}
          {comment.threadId && (
            <button type="button" disabled={pending} onClick={() => void toggleThread()}>
              {comment.isResolved ? 'Unresolve' : 'Resolve'}
            </button>
          )}
        </div>
        {replyOpen && (
          <form
            className="cr-inline-reply"
            onSubmit={event => {
              event.preventDefault();
              void sendReply();
            }}
          >
            <textarea
              aria-label="Reply to review comment"
              placeholder="Write a reply…"
              value={replyText}
              disabled={pending}
              onChange={event => setReplyText(event.target.value)}
            />
            <div className="cr-inline-reply-actions">
              <button type="button" disabled={pending} onClick={() => setReplyOpen(false)}>Cancel</button>
              <button type="submit" className="cr-review-submit-btn" disabled={!replyText.trim() || pending}>
                {pending ? 'Sending…' : 'Reply'}
              </button>
            </div>
          </form>
        )}
      </div>
    </details>
  );
}

function AskComposer({
  noun,
  projectName,
  projectOptions = [],
  projectId,
  onProjectChange,
  onSubmit,
  onSideChat,
}: {
  noun: 'pull request' | 'issue';
  projectName: string;
  projectOptions?: readonly SidebarProject[];
  projectId?: string;
  onProjectChange?(id: string): void;
  onSubmit(question: string): void;
  onSideChat(question: string): void;
}) {
  const [question, setQuestion] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [dictationError, setDictationError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const dictation = useDictation(text => {
    setQuestion(current => `${current}${current && !/\s$/.test(current) ? ' ' : ''}${text}`);
  }, setDictationError);
  useEffect(() => {
    if (!menuOpen) return;
    window.requestAnimationFrame(() => menuItems(menuRef.current)[0]?.focus());
  }, [menuOpen]);
  useOutsideClose(menuOpen, [menuRef, triggerRef], () => setMenuOpen(false));
  useOutsideClose(projectMenuOpen, [projectMenuRef], () => setProjectMenuOpen(false));
  useEffect(() => {
    if (!projectMenuOpen) return;
    window.requestAnimationFrame(() => {
      projectMenuRef.current?.querySelector<HTMLElement>('.cr-ask-project-menu [role="menuitemradio"]')?.focus();
    });
  }, [projectMenuOpen]);
  const submit = () => {
    const text = question.trim();
    if (!text) return;
    setMenuOpen(false);
    onSubmit(text);
    setQuestion('');
  };
  const askInSideChat = () => {
    const text = question.trim();
    if (!text) return;
    onSideChat(text);
    setQuestion('');
  };
  return (
    <div className="cr-ask-composer">
      <div className="cr-ask-context">
        <div className="cr-ask-project" ref={projectMenuRef}>
          <button
            type="button"
            aria-label="Choose the project for this question"
            aria-haspopup={projectOptions.length > 1 ? 'menu' : undefined}
            aria-expanded={projectOptions.length > 1 ? projectMenuOpen : undefined}
            onClick={() => projectOptions.length > 1 && setProjectMenuOpen(value => !value)}
          >
            <Icon name="folder" size={14} />
            <span>{projectName}</span>
            {projectOptions.length > 1 ? <Icon name="chevron-down" size={11} /> : null}
          </button>
          {projectMenuOpen ? (
            <div
              className="cr-menu cr-ask-project-menu"
              role="menu"
              aria-label="Choose the project for this question"
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setProjectMenuOpen(false);
                  return;
                }
                navigateMenu(event, () => {});
              }}
            >
              {projectOptions.map(project => (
                <button
                  key={project.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={project.id === projectId}
                  onClick={() => {
                    onProjectChange?.(project.id);
                    setProjectMenuOpen(false);
                  }}
                >
                  <Icon name="folder" size={14} />
                  <span>{project.name}</span>
                  {project.id === projectId ? <Icon name="check" size={14} /> : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <span><Icon name="local" size={14} />Local</span>
      </div>
      <div className="cr-ask-input">
        <button
          ref={triggerRef}
          aria-label="More ways to use this item"
          title="More ways to use this item"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(value => !value)}
        >
          <Icon name="add" size={14} />
        </button>
        <textarea
          rows={1}
          aria-label={`Ask about this ${noun}`}
          placeholder={`Ask about this ${noun}`}
          value={question}
          onChange={event => setQuestion(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              askInSideChat();
            }
          }}
        />
        <button
          className={`cr-ask-dictation ${dictation.recording ? 'is-recording' : ''}`}
          aria-label={dictation.recording ? 'Stop recording voice note' : 'Record voice note'}
          title={dictation.recording ? 'Stop recording' : 'Record voice note'}
          onClick={() => {
            setDictationError(null);
            dictation.toggle();
          }}
        >
          <Icon name="dictation" size={14} />
        </button>
        <button
          className="cr-ask-side-chat"
          aria-label="Ask in a side chat"
          title="Ask in a side chat"
          disabled={!question.trim()}
          onClick={askInSideChat}
        >
          <Icon name="pr-arrow-up" size={15} />
        </button>
        {menuOpen ? (
          <div
            ref={menuRef}
            className="cr-ask-menu"
            role="menu"
            aria-label="More ways to use this item"
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setMenuOpen(false);
                return;
              }
              navigateMenu(event, () => {});
            }}
          >
            <button role="menuitem" onClick={() => { setMenuOpen(false); onSideChat(question.trim()); }}>
              <Icon name="side-chat" size={14} /><span>Open side chat</span>
            </button>
            <button role="menuitem" disabled={!question.trim()} onClick={submit}>
              <Icon name="review-send" size={14} /><span>Send to agent</span>
            </button>
            <button role="menuitem" onClick={() => { setMenuOpen(false); dictation.toggle(); }}>
              <Icon name="dictation" size={14} /><span>Use system dictation</span>
            </button>
          </div>
        ) : null}
      </div>
      {dictationError ? <div className="cr-ask-error" role="alert">{dictationError}</div> : null}
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="cr-detail-skeleton" role="status" aria-label="Loading item details">
      <span className="title" /><span className="short" /><span className="block" /><span className="block tall" />
    </div>
  );
}

function ChangesTab({
  projectPath,
  detail,
  onHandoff,
}: {
  projectPath: string;
  detail: PullRequestDetail;
  onHandoff(text: string, question?: string): void;
}) {
  const [load, setLoad] = useState<
    { status: 'loading' } | { status: 'ready'; diff: PullRequestDiff } | { status: 'error'; message: string }
  >({ status: 'loading' });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  useEffect(() => {
    let active = true;
    setLoad({ status: 'loading' });
    void window.echora.getPullRequestDiff(projectPath, detail.number).then(diff => {
      if (active) setLoad({ status: 'ready', diff });
    }).catch(cause => {
      if (active) setLoad({ status: 'error', message: String(cause) });
    });
    return () => { active = false; };
  }, [detail.number, projectPath]);
  const files = useMemo(
    () => load.status === 'ready' ? changedFiles(load.diff.patch).sort((left, right) => left.path.localeCompare(right.path)) : [],
    [load],
  );
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  if (load.status === 'loading') {
    return <div className="cr-changes-state"><Icon name="pr-spinner" size={18} className="spin" /><span>Loading pull request diff…</span></div>;
  }
  if (load.status === 'error') {
    return <div className="cr-changes-state is-error"><Icon name="conversation-error" size={24} /><strong>Could not load the pull request diff</strong><p>{load.message}</p></div>;
  }
  return (
    <div className="cr-changes">
      <header className="cr-changes-header">
        <div className="cr-changes-title">
          <Icon name={stateIcon(detail)} size={14} />
          <span>{detail.title}</span>
        </div>
        <div className="cr-changes-meta">
          <span>{files.length} {files.length === 1 ? 'file' : 'files'}</span>
          <b>+{additions || detail.additions}</b><i>-{deletions || detail.deletions}</i>
          {load.diff.truncated && <em>Diff truncated</em>}
        </div>
      </header>
      <div className="cr-changes-scroll">
        {files.length === 0 ? (
          <div className="cr-changes-state"><Icon name="panel-review" size={32} /><strong>No file changes</strong><p>This pull request has no renderable diff.</p></div>
        ) : files.map(file => (
          <DiffFile
            key={file.path}
            path={file.path}
            lines={file.lines}
            additions={file.additions}
            deletions={file.deletions}
            collapsed={collapsed.has(file.path)}
            projectPath={projectPath}
            onHandoff={onHandoff}
            onToggle={() => setCollapsed(current => {
              const next = new Set(current);
              if (next.has(file.path)) next.delete(file.path);
              else next.add(file.path);
              return next;
            })}
          />
        ))}
      </div>
    </div>
  );
}

function DiffFile({
  path,
  lines,
  additions,
  deletions,
  collapsed,
  projectPath,
  onHandoff,
  onToggle,
}: {
  path: string;
  lines: string[];
  additions: number;
  deletions: number;
  collapsed: boolean;
  projectPath: string;
  onHandoff(text: string, question?: string): void;
  onToggle(): void;
}) {
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useOutsideClose(menu, [ref], () => setMenu(false));
  useEffect(() => {
    if (!menu) return;
    window.requestAnimationFrame(() => menuItems(menuRef.current)[0]?.focus());
  }, [menu]);
  const slash = path.lastIndexOf('/');
  const directory = slash >= 0 ? path.slice(0, slash + 1) : '';
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const absolutePath = `${projectPath.replace(/[\\/]$/, '')}/${path}`;
  return (
    <section className="cr-diff-file" ref={ref}>
      <header>
        <button className="cr-diff-file-toggle" aria-expanded={!collapsed} onClick={onToggle}>
          <Icon name={collapsed ? 'review-chevron-right' : 'chevron-down'} size={12} />
          <FileGlyph path={path} />
          <span><small>{directory}</small><strong>{name}</strong></span>
        </button>
        <span className="cr-diff-stat"><b>+{additions}</b><i>-{deletions}</i></span>
        <button
          className="cr-diff-more"
          aria-label={`Actions for ${path}`}
          title="File actions"
          aria-haspopup="menu"
          aria-expanded={menu}
          onClick={() => setMenu(value => !value)}
        >
          <Icon name="review-more" size={14} />
        </button>
        {menu && (
          <div
            ref={menuRef}
            className="cr-menu cr-file-menu"
            role="menu"
            aria-label={`Actions for ${path}`}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setMenu(false);
                window.requestAnimationFrame(() => ref.current?.querySelector<HTMLButtonElement>('.cr-diff-more')?.focus());
                return;
              }
              navigateMenu(event, () => {});
            }}
          >
            <button role="menuitem" onClick={() => { setMenu(false); void window.echora.openPath(absolutePath); }}>
              <Icon name="review-open-in-editor" size={14} /><span>Edit file</span>
            </button>
            <button role="menuitem" onClick={() => {
              setMenu(false);
              onHandoff(`Reference ${path} from this pull request in your analysis.`);
            }}>
              <Icon name="review-send" size={14} /><span>Reference in chat</span>
            </button>
            <button role="menuitem" onClick={() => {
              setMenu(false);
              onHandoff('', `Why did ${path} change in this pull request?`);
            }}>
              <Icon name="review-issue" size={14} /><span>Ask why this changed</span>
            </button>
            <button role="menuitem" onClick={() => { setMenu(false); void navigator.clipboard.writeText(path); }}>
              <Icon name="pr-copy-path" size={14} /><span>Copy path</span>
            </button>
          </div>
        )}
      </header>
      {!collapsed && <DiffCode lines={lines} />}
    </section>
  );
}

function DiffCode({ lines }: { lines: string[] }) {
  const rows: ReactNode[] = [];
  let oldLine = 0;
  let newLine = 0;
  let blockRows: ReactNode[] = [];
  const flush = () => {
    if (blockRows.length === 0) return;
    rows.push(<div className="cr-diff-code-block" key={rows.length}>{blockRows}</div>);
    blockRows = [];
  };
  for (const [index, line] of lines.entries()) {
    if (blockRows.length >= 64) flush();
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      flush();
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push(<div className="cr-diff-hunk" key={`hunk-${index}`}>{line}</div>);
      continue;
    }
    const added = line.startsWith('+');
    const deleted = line.startsWith('-');
    const meta = line.startsWith('\\');
    const oldNumber = added || meta ? '' : oldLine++;
    const newNumber = deleted || meta ? '' : newLine++;
    const content = line.slice(1);
    blockRows.push(
      <div className={`cr-diff-row ${added ? 'is-added' : deleted ? 'is-deleted' : ''}`} key={index}>
        <span>{oldNumber}</span>
        <code>{deleted || !added ? content || ' ' : ' '}</code>
        <span>{newNumber}</span>
        <code>{added || !deleted ? content || ' ' : ' '}</code>
      </div>,
    );
  }
  flush();
  return <div className="cr-diff-code">{rows}</div>;
}

function TimelineTab({
  detail,
  projectName,
  projectOptions,
  projectId,
  onProjectChange,
  onAsk,
  onSideChat,
}: {
  detail: PullRequestDetail | GitHubIssueDetail;
  projectName: string;
  projectOptions?: readonly SidebarProject[];
  projectId?: string;
  onProjectChange?(id: string): void;
  onAsk(question: string): void;
  onSideChat(question: string): void;
}) {
  const events = useMemo(() => {
    const output: Array<{ id: string; title: string; body?: string; at: string }> = [];
    const actor = actorForDetail(detail);
    output.push({
      id: 'opened',
      title: `${actorLabel(actor)} opened this ${detail.kind === 'issue' ? 'issue' : 'pull request'}`,
      at: detail.createdAt,
    });
    if (detail.kind === 'pullRequest') {
      for (const commit of detail.commits) {
        output.push({
          id: `commit-${commit.oid}`,
          title: `Commit ${commit.oid.slice(0, 7)} by ${commit.author ?? 'ghost'}`,
          body: commit.headline,
          at: commit.committedDate,
        });
      }
    }
    for (const comment of detail.comments) {
      output.push({
        id: `comment-${comment.id}`,
        title: `${actorLabel(comment.author)} ${comment.kind === 'review' ? 'reviewed' : 'commented'}`,
        body: comment.body.replace(/[#*_>`]/g, '').slice(0, 320),
        at: comment.createdAt,
      });
    }
    if (detail.kind === 'pullRequest') {
      if (detail.state === 'MERGED') {
        output.push({ id: 'merged', title: 'Pull request merged', at: detail.closedAt ?? detail.updatedAt });
      } else if (detail.state === 'CLOSED') {
        output.push({ id: 'closed', title: 'Pull request closed', at: detail.closedAt ?? detail.updatedAt });
      }
    } else if (detail.state === 'CLOSED') {
      output.push({ id: 'closed', title: 'Issue closed', at: detail.closedAt ?? detail.updatedAt });
    }
    return output.sort((left, right) => left.at.localeCompare(right.at));
  }, [detail]);
  return (
    <div className="cr-timeline-page">
      <header className="cr-tab-title">
        <Icon name={stateIcon(detail)} size={14} />
        <span>{detail.title}</span>
      </header>
      <div className="cr-timeline-scroll">
        <div className="cr-timeline">
          {events.map(event => (
            <article key={event.id}>
              <i />
              <strong>{event.title}</strong>
              <time dateTime={event.at}>{relativeTime(event.at)} ago</time>
              {event.body && <p>{event.body}</p>}
            </article>
          ))}
        </div>
      </div>
      <AskComposer
        noun={detail.kind === 'issue' ? 'issue' : 'pull request'}
        projectName={projectName}
        projectOptions={projectOptions}
        projectId={projectId}
        onProjectChange={onProjectChange}
        onSubmit={onAsk}
        onSideChat={onSideChat}
      />
    </div>
  );
}

function ConfirmDialog({
  action,
  number,
  mergeMethod,
  stack,
  pending,
  onDismiss,
  onConfirm,
}: {
  action: 'merge' | 'close';
  number: number;
  mergeMethod: PullRequestMergeMethod;
  stack?: PullRequestStack;
  pending: boolean;
  onDismiss(): void;
  onConfirm(): void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pending && !isImageViewerOverlayOpen()) onDismiss();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onDismiss, pending]);
  return (
    <div className="cr-dialog-overlay" onPointerDown={event => {
      if (event.target === event.currentTarget && !pending) onDismiss();
    }}>
      <div
        ref={dialogRef}
        className="cr-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cr-confirm-title"
        onKeyDown={event => trapDialogTab(event, dialogRef.current)}
      >
        <button className="cr-dialog-close" aria-label="Close" disabled={pending} onClick={onDismiss}>
          <Icon name="close-dialog" size={14} />
        </button>
        <h2 id="cr-confirm-title">
          {action === 'merge' ? stack ? 'Merge stack?' : 'Merge pull request?' : 'Close pull request?'}
        </h2>
        <p>
          {action === 'merge'
            ? stack
              ? `This will merge every open pull request through #${number} into ${stack.baseBranch} using ${mergeMethod}. Pull requests above it will remain open and GitHub will retarget them.`
              : `Merge #${number} using ${mergeMethod}. This update cannot be undone.`
            : `Close #${number} without merging it.`}
        </p>
        <div className="cr-dialog-actions">
          <button disabled={pending} onClick={onDismiss}>Cancel</button>
          <button className="cr-danger-button" disabled={pending} onClick={onConfirm}>
            {pending
              ? 'Working…'
              : action === 'merge'
                ? stack ? 'Merge stack' : 'Merge pull request'
                : 'Close pull request'}
          </button>
        </div>
      </div>
    </div>
  );
}

function GitHubCredentialsDialog({
  onClose,
  onUpdated,
}: {
  onClose(): void;
  onUpdated(snapshot: GitHubAccountsSnapshot): void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isImageViewerOverlayOpen()) onClose();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onClose]);
  return (
    <div
      className="cr-dialog-overlay"
      onPointerDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="cr-dialog cr-auth-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cr-auth-dialog-title"
        onKeyDown={event => trapDialogTab(event, dialogRef.current, 'button:not([disabled]), input:not([disabled]), select:not([disabled])')}
      >
        <button className="cr-dialog-close" aria-label="Close" onClick={onClose}>
          <Icon name="close-dialog" size={14} />
        </button>
        <h2 id="cr-auth-dialog-title">GitHub API 与凭据配置</h2>
        <p>配置独立 GitHub Token，直接在桌面端同步仓库、CI 检查状态与评审线程，或调整后台刷新频率。</p>
        <div className="cr-auth-dialog-body">
          <GitHubAccountPanel onUpdated={onUpdated} />
        </div>
      </div>
    </div>
  );
}
