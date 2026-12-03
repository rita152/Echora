import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  ExternalEditorApp,
  GitHubCheck,
  GitHubLifecycleItem,
  GitHubLifecycleStage,
  LocalServerEntry,
  ProjectBranchContext,
  ProjectGitAction,
  ProjectRepository,
  SessionEnvironmentSnapshot,
} from '../desktop/contracts.js';
import type { AgentHarnessId, SessionRecord } from '../src/domain.js';
import { harnessDisplayName } from './harness-ui-model';
import { Icon } from './Icon';
import { useFocusRefresh } from './focus';
import './chat-environment.css';

export interface OpenReviewTarget {
  kind: 'issue' | 'pullRequest';
  repository: string;
  number: number;
  projectPath: string;
}

export function lifecycleStageLabel(stage: GitHubLifecycleStage): string {
  switch (stage) {
    case 'linked':
      return '已关联';
    case 'in_progress':
      return '修复中';
    case 'failed':
      return '任务失败';
    case 'changes_ready':
      return '本地已改动';
    case 'pr_draft':
      return 'PR 草稿';
    case 'checks_pending':
      return 'CI 检查中';
    case 'checks_failed':
      return 'CI 失败';
    case 'ready_to_merge':
      return '可合并';
    case 'merged':
      return '已合并';
    case 'closed':
      return '已关闭';
  }
}

function lifecycleStageTone(stage: GitHubLifecycleStage): 'neutral' | 'running' | 'success' | 'danger' | 'merged' {
  if (stage === 'ready_to_merge') return 'success';
  if (stage === 'merged') return 'merged';
  if (stage === 'failed' || stage === 'checks_failed' || stage === 'closed') return 'danger';
  if (stage === 'in_progress' || stage === 'checks_pending' || stage === 'changes_ready') return 'running';
  return 'neutral';
}

function summarizeCheckBadge(item: GitHubLifecycleItem): { label: string; tone: 'success' | 'failure' | 'pending' | 'neutral' } | null {
  const checks = item.checksSummary;
  if (!checks || checks.total === 0) return null;
  if (checks.failure > 0) return { label: `${checks.failure} 失败`, tone: 'failure' };
  if (checks.pending > 0) return { label: `${checks.pending} 运行中`, tone: 'pending' };
  return { label: `${checks.success + checks.neutral + checks.skipped}/${checks.total} 通过`, tone: 'success' };
}

function CheckStatusIcon({ status }: { status: GitHubCheck['status'] }) {
  if (status === 'success') return <span className="env-check-glyph is-success" aria-hidden="true">✓</span>;
  if (status === 'failure') return <span className="env-check-glyph is-failure" aria-hidden="true">×</span>;
  if (status === 'pending') return <span className="env-check-glyph is-pending" aria-hidden="true">•</span>;
  return <span className="env-check-glyph is-neutral" aria-hidden="true">–</span>;
}

export function useSessionEnvironment(
  sessionId: string | null,
  lastGitHubUpdateId: number | null,
  lastListUpdateId: number | null,
) {
  const [environment, setEnvironment] = useState<SessionEnvironmentSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSequence = useRef(0);
  const activeSessionId = useRef(sessionId);
  activeSessionId.current = sessionId;

  const load = useCallback(async (forceRefresh = false) => {
    if (!sessionId) {
      setEnvironment(null);
      return;
    }
    const request = ++requestSequence.current;
    if (forceRefresh) setRefreshing(true);
    try {
      const suffix = forceRefresh ? '?refresh=1' : '';
      const next = await window.echora.request<SessionEnvironmentSnapshot>(
        'GET',
        `/sessions/${encodeURIComponent(sessionId)}/environment${suffix}`,
      );
      if (request !== requestSequence.current || activeSessionId.current !== sessionId) return;
      setEnvironment(next);
      setError(null);
    } catch (cause) {
      if (request !== requestSequence.current || activeSessionId.current !== sessionId) return;
      setError(String(cause));
    } finally {
      if (request === requestSequence.current) setRefreshing(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) {
      requestSequence.current += 1;
      setEnvironment(null);
      return;
    }
    void load(false);
  }, [sessionId, lastGitHubUpdateId, lastListUpdateId, load]);

  const hasPendingChecks = Boolean(
    environment?.links.some(link => link.prState === 'OPEN' && (link.checksSummary?.pending ?? 0) > 0),
  );
  useFocusRefresh(() => {
    if (sessionId) void load(true);
  }, sessionId ? (hasPendingChecks ? 15_000 : 45_000) : 0);

  const applyEnvironment = useCallback((next: SessionEnvironmentSnapshot | null) => {
    requestSequence.current += 1;
    setEnvironment(next);
  }, []);

  return {
    environment,
    refreshing,
    error,
    refresh: () => load(true),
    setEnvironment: applyEnvironment,
  };
}

type ActiveSubmenu = 'workIn' | 'branch' | 'gitActions' | 'localServers' | 'editor' | null;

const PREFERRED_EDITOR_STORAGE_KEY = 'echora.environment.preferredEditor';

function EditorAppGlyph({ editor }: { editor: ExternalEditorApp }) {
  if (editor.iconDataUrl) {
    return (
      <img
        src={editor.iconDataUrl}
        alt=""
        aria-hidden="true"
        className="env-editor-app-icon"
      />
    );
  }
  if (editor.id === 'terminal' || editor.id === 'ghostty' || editor.id === 'iterm') {
    return <Icon name="panel-terminal" size={14} />;
  }
  if (editor.id === 'finder') {
    return <Icon name="folder" size={14} />;
  }
  return <Icon name="env-editor-view" size={14} />;
}

function FloatingMenuPortal({
  anchor,
  width,
  align = 'start',
  className = '',
  ariaLabel,
  role = 'menu',
  onClose,
  children,
}: {
  anchor: HTMLElement | null;
  width: number;
  align?: 'start' | 'end';
  className?: string;
  ariaLabel: string;
  role?: 'menu' | 'dialog';
  onClose(): void;
  children: ReactNode;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; maxHeight: number } | null>(null);

  const reposition = useCallback(() => {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const margin = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = align === 'end' ? rect.right - width : rect.left;
    if (left + width > vw - margin) left = vw - width - margin;
    if (left < margin) left = margin;
    const spaceBelow = vh - rect.bottom - margin - 6;
    const spaceAbove = rect.top - margin - 6;
    if (spaceBelow < 180 && spaceAbove > spaceBelow) {
      const estimatedH = Math.min(340, spaceAbove);
      setCoords({
        left: Math.round(left),
        top: Math.max(margin, Math.round(rect.top - estimatedH - 6)),
        maxHeight: Math.max(140, Math.round(spaceAbove)),
      });
    } else {
      setCoords({
        left: Math.round(left),
        top: Math.round(rect.bottom + 6),
        maxHeight: Math.max(160, Math.round(spaceBelow)),
      });
    }
  }, [anchor, width, align]);

  useEffect(() => {
    reposition();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [reposition]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (popupRef.current?.contains(target)) return;
      if (anchor?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [anchor, onClose]);

  if (!anchor || !coords) return null;

  const style: CSSProperties = {
    position: 'fixed',
    left: coords.left,
    top: coords.top,
    width,
    maxHeight: Math.min(coords.maxHeight, 380),
  };

  return createPortal(
    <div
      ref={popupRef}
      role={role}
      aria-label={ariaLabel}
      className={`env-submenu-popup ${className}`}
      style={style}
    >
      {children}
    </div>,
    document.body,
  );
}

interface EnvironmentPanelProps {
  open: boolean;
  session: SessionRecord | null;
  draftHarness?: AgentHarnessId;
  cwd: string;
  draftWorktree: boolean;
  onDraftWorktreeChange?(enabled: boolean): void;
  showRepository: boolean;
  showPullRequest: boolean;
  showEditor: boolean;
  lastGitHubUpdateId: number | null;
  lastListUpdateId: number | null;
  onOpenSettings(): void;
  onOpenChanges(): void;
  onOpenEditorView(): void;
  onOpenTerminal(): void;
  onOpenWorktrees(): void;
  onOpenReviewItem(target: OpenReviewTarget): void;
  onOpenCodeReview(): void;
  onOpenUrl?(url: string): void;
  onBranchChanged?(context: ProjectBranchContext): void;
}

export function EnvironmentPanel({
  open,
  session,
  draftHarness = 'pi',
  cwd,
  draftWorktree,
  onDraftWorktreeChange,
  showRepository,
  showPullRequest,
  showEditor,
  lastGitHubUpdateId,
  lastListUpdateId,
  onOpenSettings,
  onOpenChanges,
  onOpenEditorView,
  onOpenTerminal,
  onOpenWorktrees,
  onOpenReviewItem,
  onOpenCodeReview,
  onOpenUrl,
  onBranchChanged,
}: EnvironmentPanelProps) {
  const {
    environment,
    refreshing,
    error: envError,
    refresh,
    setEnvironment,
  } = useSessionEnvironment(session?.id ?? null, lastGitHubUpdateId, lastListUpdateId);

  const [repoFallback, setRepoFallback] = useState<ProjectRepository | null>(null);
  const [branchInfo, setBranchInfo] = useState<ProjectBranchContext | null>(null);
  const [editors, setEditors] = useState<ExternalEditorApp[]>([]);
  const [preferredEditorId, setPreferredEditorId] = useState<string>(
    () => localStorage.getItem(PREFERRED_EDITOR_STORAGE_KEY) || 'cursor',
  );
  const [localServers, setLocalServers] = useState<LocalServerEntry[]>([]);
  const [serversRefreshing, setServersRefreshing] = useState(false);

  const [submenu, setSubmenu] = useState<ActiveSubmenu>(null);
  const [actionsExpanded, setActionsExpanded] = useState(false);

  // Branch combobox state
  const [branchQuery, setBranchQuery] = useState('');
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [branchBusy, setBranchBusy] = useState(false);

  // Git action state
  const [gitBusy, setGitBusy] = useState(false);
  const [commitMode, setCommitMode] = useState<'commit' | 'commit_and_push' | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  // GitHub Issue / PR attach state
  const [attachOpen, setAttachOpen] = useState(false);
  const [linkKind, setLinkKind] = useState<'issue' | 'pullRequest'>('issue');
  const [linkRef, setLinkRef] = useState('');
  const [mutatingLink, setMutatingLink] = useState(false);

  const workInBtnRef = useRef<HTMLButtonElement>(null);
  const branchBtnRef = useRef<HTMLButtonElement>(null);
  const gitActionsBtnRef = useRef<HTMLButtonElement>(null);
  const serversBtnRef = useRef<HTMLButtonElement>(null);
  const editorBtnRef = useRef<HTMLButtonElement>(null);

  const activeCwd = session?.cwd || cwd;
  const readOnly = session?.kind === 'worker';

  const loadGitMeta = useCallback(async () => {
    if (!activeCwd) {
      setRepoFallback(null);
      setBranchInfo(null);
      return;
    }
    const [repo, branches] = await Promise.all([
      window.echora.projectRepository(activeCwd).catch((cause) => {
        console.warn('[echora] Failed to load project repository metadata:', cause);
        return null;
      }),
      window.echora.projectBranchContext(activeCwd).catch((cause) => {
        console.warn('[echora] Failed to load project branch context:', cause);
        return null;
      }),
    ]);
    setRepoFallback(repo);
    setBranchInfo(branches);
  }, [activeCwd]);

  const loadLocalServers = useCallback(async () => {
    setServersRefreshing(true);
    try {
      const list = await window.echora.listLocalServers();
      setLocalServers(list);
    } catch (cause) {
      console.warn('[echora] Failed to list local servers:', cause);
      setLocalServers([]);
    } finally {
      setServersRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setSubmenu(null);
      setCommitMode(null);
      return;
    }
    void loadGitMeta();
    void loadLocalServers();
    void window.echora.listExternalEditors().then(list => {
      setEditors(list);
    }).catch((cause) => {
      console.warn('[echora] Failed to list external editors:', cause);
    });
  }, [open, loadGitMeta, loadLocalServers]);

  useEffect(() => {
    setSubmenu(null);
    setCommitMode(null);
    setAttachOpen(false);
    setFeedback(null);
  }, [session?.id, activeCwd]);

  const activeEditor = useMemo(() => {
    if (editors.length === 0) return { id: preferredEditorId || 'finder', name: preferredEditorId === 'cursor' ? 'Cursor' : 'Finder', available: true };
    return editors.find(e => e.id === preferredEditorId) ?? editors[0]!;
  }, [editors, preferredEditorId]);

  const currentBranch = environment?.git.currentBranch ?? branchInfo?.currentBranch ?? null;
  const dirtyFileCount = environment?.git.dirtyFileCount ?? branchInfo?.dirtyFileCount ?? 0;
  const repositoryLabel = environment?.repository?.label ?? repoFallback?.label ?? null;
  const repositoryUrl = environment?.repository?.url
    ?? (repoFallback?.label.includes('/') ? `https://github.com/${repoFallback.label}` : null);
  const isWorktreeSession = Boolean(
    (!session && draftWorktree)
    || (session && repoFallback && session.cwd !== repoFallback.rootPath && Boolean(branchInfo)),
  );
  const deviceLabel = environment?.device.mode === 'device'
    ? environment.device.name
    : isWorktreeSession
      ? 'Worktree'
      : '本地';

  const filteredBranches = useMemo(() => {
    const all = branchInfo?.branches ?? (currentBranch ? [currentBranch] : []);
    const q = branchQuery.trim().toLowerCase();
    if (!q) return all;
    return all.filter(name => name.toLowerCase().includes(q));
  }, [branchInfo, currentBranch, branchQuery]);

  async function handleCheckoutBranch(branch: string, create: boolean) {
    if (!activeCwd || branchBusy || readOnly) return;
    const trimmed = branch.trim();
    if (!trimmed) return;
    setBranchBusy(true);
    setFeedback(null);
    try {
      const next = await window.echora.checkoutProjectBranch(activeCwd, trimmed, create);
      setBranchInfo(next);
      onBranchChanged?.(next);
      if (session) void refresh();
      setCreatingBranch(false);
      setNewBranchName('');
      setBranchQuery('');
      setSubmenu(null);
      setFeedback({ tone: 'info', text: `已切换到分支 ${next.currentBranch ?? trimmed}` });
    } catch (cause) {
      setFeedback({ tone: 'error', text: String(cause) });
    } finally {
      setBranchBusy(false);
    }
  }

  async function handleGitAction(action: ProjectGitAction, message?: string) {
    if (!activeCwd || gitBusy || readOnly) return;
    setGitBusy(true);
    setFeedback(null);
    try {
      const result = await window.echora.runProjectGitAction(activeCwd, action, message);
      await loadGitMeta();
      if (session) void refresh();
      setCommitMode(null);
      setCommitMessage('');
      setSubmenu(null);
      const actionLabel = action === 'commit'
        ? '提交完成'
        : action === 'commit_and_push'
          ? '提交并推送完成'
          : action === 'pull'
            ? '拉取完成'
            : '推送完成';
      setFeedback({
        tone: 'info',
        text: result.output && result.output.length < 140 ? `${actionLabel}：${result.output}` : actionLabel,
      });
    } catch (cause) {
      setFeedback({ tone: 'error', text: String(cause) });
    } finally {
      setGitBusy(false);
    }
  }

  async function handleSelectEditor(editor: ExternalEditorApp) {
    setPreferredEditorId(editor.id);
    localStorage.setItem(PREFERRED_EDITOR_STORAGE_KEY, editor.id);
    setSubmenu(null);
    if (!activeCwd) return;
    setFeedback(null);
    try {
      await window.echora.openInEditor(activeCwd, editor.id);
    } catch (cause) {
      setFeedback({ tone: 'error', text: String(cause) });
    }
  }

  async function attachLink() {
    if (!session) return;
    const trimmed = linkRef.trim();
    if (!trimmed || mutatingLink || readOnly) return;
    setMutatingLink(true);
    setFeedback(null);
    try {
      const next = await window.echora.request<SessionEnvironmentSnapshot>(
        'POST',
        `/sessions/${encodeURIComponent(session.id)}/github/links`,
        { kind: linkKind, urlOrRef: trimmed, linkSource: 'manual' },
      );
      setEnvironment(next);
      setLinkRef('');
      setAttachOpen(false);
    } catch (cause) {
      setFeedback({ tone: 'error', text: String(cause) });
    } finally {
      setMutatingLink(false);
    }
  }

  async function unlinkItem(linkId: string) {
    if (!session || mutatingLink || readOnly) return;
    setMutatingLink(true);
    setFeedback(null);
    try {
      const next = await window.echora.request<SessionEnvironmentSnapshot>(
        'POST',
        `/sessions/${encodeURIComponent(session.id)}/github/links/${encodeURIComponent(linkId)}/unlink`,
      );
      setEnvironment(next);
    } catch (cause) {
      setFeedback({ tone: 'error', text: String(cause) });
    } finally {
      setMutatingLink(false);
    }
  }

  const links = environment?.links ?? [];
  const hasGitHubContext = Boolean(environment?.repository || links.length > 0);
  const showRepositorySection = showRepository && Boolean(repositoryLabel);
  const showPullRequestSection = Boolean(session && showPullRequest && hasGitHubContext);

  return (
    <div
      className={`env-panel-host ${open ? 'is-open' : ''}`}
      data-environment-panel-variant="docked"
      aria-hidden={!open}
      inert={!open ? true : undefined}
    >
      <div className="env-panel-frame">
        <section
          className={`env-panel-card ${open ? 'is-open' : ''}`}
          role="dialog"
          aria-label="会话环境面板"
        >
        <div className="env-panel-scroll">
          <div className="env-panel-body">
            {/* Header */}
            <div className="env-panel-header">
              <p className="env-panel-title">环境</p>
              <button
                type="button"
                className="env-panel-icon-btn"
                aria-label="面板区块设置"
                title="面板区块设置"
                onClick={onOpenSettings}
              >
                <Icon name="env-settings-gear" size={14} />
              </button>
            </div>

            <div className="env-panel-agent-meta" aria-label="会话引擎信息">
              <span className="env-panel-agent-pill">
                <Icon name="settings-agent" size={12} />
                <span>{harnessDisplayName(session?.harness ?? draftHarness)}</span>
              </span>
              {session?.externalSessionId && (
                <span className="env-panel-thread-id truncate" title={session.externalSessionId}>
                  线程 {session.externalSessionId}
                </span>
              )}
            </div>

            {/* Primary Workspace & Git rows */}
            <button
              type="button"
              className="env-panel-row"
              onClick={onOpenChanges}
              disabled={!activeCwd}
            >
              <span className="env-panel-row-icon">
                <Icon name="env-changes" size={16} />
              </span>
              <span className="env-panel-row-label">变更</span>
              {dirtyFileCount > 0 && (
                <span className="env-panel-row-trailing">
                  <span className="env-panel-dirty-count" title={`${dirtyFileCount} 个未提交改动`}>
                    {dirtyFileCount}
                  </span>
                </span>
              )}
            </button>

            <button
              ref={workInBtnRef}
              type="button"
              className={`env-panel-row ${submenu === 'workIn' ? 'is-active' : ''}`}
              aria-haspopup="menu"
              aria-expanded={submenu === 'workIn'}
              onClick={() => setSubmenu(cur => cur === 'workIn' ? null : 'workIn')}
            >
              <span className="env-panel-row-icon">
                <Icon name={isWorktreeSession ? 'env-worktree' : 'env-local'} size={16} />
              </span>
              <span className="env-panel-row-label">{deviceLabel}</span>
              <span className="env-panel-row-trailing">
                <Icon
                  name="env-chevron-down"
                  size={12}
                  className={`env-panel-chevron ${submenu === 'workIn' ? 'is-open' : ''}`}
                />
              </span>
            </button>

            {currentBranch && (
              <button
                ref={branchBtnRef}
                type="button"
                role="combobox"
                className={`env-panel-row ${submenu === 'branch' ? 'is-active' : ''}`}
                aria-haspopup="dialog"
                aria-expanded={submenu === 'branch'}
                aria-controls="env-branch-listbox"
                disabled={readOnly}
                onClick={() => {
                  setCreatingBranch(false);
                  setBranchQuery('');
                  setSubmenu(cur => cur === 'branch' ? null : 'branch');
                }}
              >
                <span className="env-panel-row-icon">
                  <Icon name="env-branch" size={16} />
                </span>
                <span className="env-panel-row-label">{currentBranch}</span>
                <span className="env-panel-row-trailing">
                  <Icon
                    name="env-chevron-down"
                    size={12}
                    className={`env-panel-chevron ${submenu === 'branch' ? 'is-open' : ''}`}
                  />
                </span>
              </button>
            )}

            {currentBranch && (
              <button
                ref={gitActionsBtnRef}
                type="button"
                className={`env-panel-row ${submenu === 'gitActions' ? 'is-active' : ''}`}
                aria-label="提交并推送"
                title="Git 操作"
                aria-haspopup="menu"
                aria-expanded={submenu === 'gitActions'}
                disabled={readOnly || gitBusy}
                onClick={() => {
                  setCommitMode(null);
                  setSubmenu(cur => cur === 'gitActions' ? null : 'gitActions');
                }}
              >
                <span className="env-panel-row-icon">
                  <Icon name="env-cloud-upload" size={16} />
                </span>
                <span className="env-panel-row-label">
                  {gitBusy ? '正在执行 Git 操作…' : '提交并推送'}
                </span>
                <span className="env-panel-row-trailing">
                  <Icon
                    name="env-chevron-down"
                    size={12}
                    className={`env-panel-chevron ${submenu === 'gitActions' ? 'is-open' : ''}`}
                  />
                </span>
              </button>
            )}

            {/* Inline commit composer when Commit / Commit and Push selected */}
            {commitMode && !readOnly && (
              <form
                className="env-inline-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleGitAction(commitMode, commitMessage);
                }}
              >
                <input
                  type="text"
                  autoFocus
                  aria-label="提交说明"
                  placeholder={commitMode === 'commit_and_push' ? '输入提交说明并推送…' : '输入提交说明…'}
                  value={commitMessage}
                  disabled={gitBusy}
                  onChange={e => setCommitMessage(e.target.value)}
                />
                <div className="env-inline-form-actions">
                  <button
                    type="button"
                    className="env-inline-btn-secondary"
                    disabled={gitBusy}
                    onClick={() => {
                      setCommitMode(null);
                      setCommitMessage('');
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="env-inline-btn-primary"
                    disabled={!commitMessage.trim() || gitBusy}
                  >
                    {gitBusy ? '提交中…' : commitMode === 'commit_and_push' ? '提交并推送' : '提交'}
                  </button>
                </div>
              </form>
            )}

            {/* Feedback / Error banner */}
            {(feedback || envError) && (
              <div
                className={`env-panel-notice ${feedback?.tone === 'info' ? 'is-info' : 'is-error'}`}
                role={feedback?.tone === 'info' ? 'status' : 'alert'}
              >
                <span>{feedback?.text ?? envError}</span>
                {feedback && (
                  <button
                    type="button"
                    className="env-notice-close"
                    aria-label="关闭提示"
                    onClick={() => setFeedback(null)}
                  >
                    ×
                  </button>
                )}
              </div>
            )}

            <div className="env-panel-divider" />

            {/* Actions collapsible & Local Servers */}
            <div className="env-panel-collapsible">
              <button
                type="button"
                className="env-panel-section-trigger"
                aria-expanded={actionsExpanded}
                onClick={() => setActionsExpanded(v => !v)}
              >
                <span className="env-panel-section-title">操作</span>
                <Icon
                  name="env-chevron-right"
                  size={12}
                  className={`env-panel-section-chevron ${actionsExpanded ? 'is-expanded' : ''}`}
                />
              </button>
              {actionsExpanded && (
                <div className="env-panel-actions-body">
                  <button
                    type="button"
                    className="env-panel-row"
                    onClick={onOpenTerminal}
                    disabled={!activeCwd}
                  >
                    <span className="env-panel-row-icon">
                      <Icon name="panel-terminal" size={15} />
                    </span>
                    <span className="env-panel-row-label">打开工作区终端</span>
                  </button>
                  <p className="env-panel-muted-hint">
                    暂无自定义项目操作，可在终端或工作区中直接运行命令。
                  </p>
                </div>
              )}
            </div>

            <button
              ref={serversBtnRef}
              type="button"
              className={`env-panel-row ${submenu === 'localServers' ? 'is-active' : ''}`}
              aria-haspopup="menu"
              aria-expanded={submenu === 'localServers'}
              onClick={() => {
                const next = submenu === 'localServers' ? null : 'localServers';
                setSubmenu(next);
                if (next === 'localServers') void loadLocalServers();
              }}
            >
              <span className="env-panel-row-icon">
                <Icon name="env-globe" size={16} />
              </span>
              <span className="env-panel-row-label">本地服务</span>
              <span className="env-panel-row-trailing">
                <span className="env-panel-count">{localServers.length}</span>
                <Icon
                  name="env-chevron-down"
                  size={12}
                  className={`env-panel-chevron ${submenu === 'localServers' ? 'is-open' : ''}`}
                />
              </span>
            </button>

            {/* Repository Section (Integrates Echora's 1st header button) */}
            {showRepositorySection && (
              <>
                <div className="env-panel-divider" />
                <div className="env-panel-section">
                  <div className="env-panel-section-head">
                    <p className="env-panel-section-label">代码仓库</p>
                    {session && (
                      <button
                        type="button"
                        className="env-panel-icon-btn is-sm"
                        aria-label="刷新环境状态"
                        title="刷新"
                        disabled={refreshing}
                        onClick={() => {
                          void refresh();
                          void loadGitMeta();
                        }}
                      >
                        <Icon name="review-refresh" size={12} className={refreshing ? 'spin' : ''} />
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="env-panel-row"
                    title={repositoryUrl ?? repositoryLabel ?? undefined}
                    disabled={!repositoryUrl}
                    onClick={() => repositoryUrl && void window.echora.openExternal(repositoryUrl)}
                  >
                    <span className="env-panel-row-icon">
                      <Icon name="markdown-github" size={16} />
                    </span>
                    <span className="env-panel-row-label">{repositoryLabel}</span>
                    {repositoryUrl && (
                      <span className="env-panel-row-trailing">
                        <Icon name="env-external-link" size={15} className="env-panel-ext-icon" />
                      </span>
                    )}
                  </button>
                </div>
              </>
            )}

            {/* Issue / PR Section (Integrates Echora's 2nd header button in Synara's exact style) */}
            {showPullRequestSection && session && (
              <>
                <div className="env-panel-divider" />
                <div className="env-panel-section" aria-label="Issue 与 PR 关联">
                  <div className="env-panel-section-head">
                    <p className="env-panel-section-label">Issue / PR</p>
                    <div className="env-panel-section-actions">
                      <button
                        type="button"
                        className="env-panel-icon-btn is-sm"
                        aria-label="刷新 GitHub 状态"
                        title="刷新"
                        disabled={refreshing}
                        onClick={() => void refresh()}
                      >
                        <Icon name="review-refresh" size={12} className={refreshing ? 'spin' : ''} />
                      </button>
                      <button
                        type="button"
                        className="env-panel-icon-btn is-sm"
                        aria-label="打开看板代码审查"
                        title="打开看板代码审查"
                        onClick={onOpenCodeReview}
                      >
                        <Icon name="pull-request" size={12} />
                      </button>
                    </div>
                  </div>

                  {links.length > 0 && (
                    <div className="env-pr-list">
                      {links.map(item => {
                        const checksBadge = summarizeCheckBadge(item);
                        return (
                          <div className="env-pr-card" key={item.id}>
                            <div className="env-pr-card-meta">
                              <span className={`env-stage-badge tone-${lifecycleStageTone(item.stage)}`}>
                                {lifecycleStageLabel(item.stage)}
                              </span>
                              {checksBadge && (
                                <span className={`env-checks-badge tone-${checksBadge.tone}`}>
                                  {checksBadge.label}
                                </span>
                              )}
                              <span className="env-source-tag">
                                {item.linkSource === 'handoff'
                                  ? '来自交接'
                                  : item.linkSource === 'closing_reference'
                                    ? 'PR 关联'
                                    : item.linkSource === 'branch'
                                      ? '分支匹配'
                                      : '手动关联'}
                              </span>
                              {!readOnly && (
                                <button
                                  type="button"
                                  className="env-unlink-btn"
                                  disabled={mutatingLink}
                                  onClick={() => void unlinkItem(item.id)}
                                >
                                  取消
                                </button>
                              )}
                            </div>

                            {item.issueNumber !== null && (
                              <div className="env-pr-item-row">
                                <button
                                  type="button"
                                  className="env-panel-row env-pr-item-btn"
                                  onClick={() => onOpenReviewItem({
                                    kind: 'issue',
                                    repository: item.repository,
                                    number: item.issueNumber!,
                                    projectPath: session.cwd,
                                  })}
                                >
                                  <span className="env-panel-row-icon">
                                    <Icon
                                      name={item.issueState === 'CLOSED' ? 'review-issue-closed' : 'review-issue'}
                                      size={14}
                                    />
                                  </span>
                                  <span className="env-panel-row-label">
                                    Issue #{item.issueNumber}
                                    {item.issueTitle ? ` · ${item.issueTitle}` : ''}
                                  </span>
                                </button>
                                {item.issueUrl && (
                                  <button
                                    type="button"
                                    className="env-panel-icon-btn is-sm"
                                    aria-label={`在 GitHub 打开 Issue #${item.issueNumber}`}
                                    title="在 GitHub 打开"
                                    onClick={() => void window.echora.openExternal(item.issueUrl!)}
                                  >
                                    <Icon name="env-external-link" size={12} />
                                  </button>
                                )}
                              </div>
                            )}

                            {item.prNumber !== null && (
                              <div className="env-pr-item-row">
                                <button
                                  type="button"
                                  className="env-panel-row env-pr-item-btn"
                                  onClick={() => onOpenReviewItem({
                                    kind: 'pullRequest',
                                    repository: item.repository,
                                    number: item.prNumber!,
                                    projectPath: session.cwd,
                                  })}
                                >
                                  <span className="env-panel-row-icon">
                                    <Icon
                                      name={
                                        item.prState === 'MERGED'
                                          ? 'pr-status-merged'
                                          : item.prState === 'CLOSED'
                                            ? 'pr-status-closed'
                                            : item.prIsDraft
                                              ? 'pr-status-draft'
                                              : 'pr-status-open'
                                      }
                                      size={14}
                                    />
                                  </span>
                                  <span className="env-panel-row-label">
                                    PR #{item.prNumber}
                                    {item.prTitle ? ` · ${item.prTitle}` : ''}
                                  </span>
                                </button>
                                {item.prUrl && (
                                  <button
                                    type="button"
                                    className="env-panel-icon-btn is-sm"
                                    aria-label={`在 GitHub 打开 PR #${item.prNumber}`}
                                    title="在 GitHub 打开"
                                    onClick={() => void window.echora.openExternal(item.prUrl!)}
                                  >
                                    <Icon name="env-external-link" size={12} />
                                  </button>
                                )}
                              </div>
                            )}

                            {item.checksSummary && item.checksSummary.items.length > 0 && (
                              <div className="env-pr-checks-list">
                                {item.checksSummary.items.slice(0, 5).map(check => (
                                  <button
                                    key={check.name}
                                    type="button"
                                    className="env-pr-check-row"
                                    disabled={!check.url}
                                    onClick={() => check.url && void window.echora.openExternal(check.url)}
                                  >
                                    <CheckStatusIcon status={check.status} />
                                    <span className="truncate">{check.name}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!readOnly && environment?.repository && (
                    <>
                      <button
                        type="button"
                        className={`env-panel-row ${attachOpen ? 'is-active' : ''}`}
                        aria-label="关联 Issue 或 PR"
                        aria-expanded={attachOpen}
                        onClick={() => setAttachOpen(v => !v)}
                      >
                        <span className="env-panel-row-icon">
                          <Icon name="pull-request" size={15} />
                        </span>
                        <span className="env-panel-row-label">关联 Issue / PR</span>
                        <span className="env-panel-row-trailing">
                          <Icon
                            name="env-chevron-down"
                            size={12}
                            className={`env-panel-chevron ${attachOpen ? 'is-open' : ''}`}
                          />
                        </span>
                      </button>

                      {attachOpen && (
                        <form
                          className="env-attach-form"
                          onSubmit={event => {
                            event.preventDefault();
                            void attachLink();
                          }}
                        >
                          <select
                            aria-label="关联类型"
                            value={linkKind}
                            disabled={mutatingLink}
                            onChange={e => setLinkKind(e.target.value as 'issue' | 'pullRequest')}
                          >
                            <option value="issue">Issue</option>
                            <option value="pullRequest">PR</option>
                          </select>
                          <input
                            type="text"
                            autoFocus
                            aria-label="输入 Issue 或 PR 编号或链接"
                            placeholder="#123 或 URL"
                            value={linkRef}
                            disabled={mutatingLink}
                            onChange={e => setLinkRef(e.target.value)}
                          />
                          <button
                            type="submit"
                            className="env-inline-btn-primary"
                            disabled={!linkRef.trim() || mutatingLink}
                          >
                            {mutatingLink ? '…' : '关联'}
                          </button>
                        </form>
                      )}
                    </>
                  )}
                </div>
              </>
            )}

            {/* Editor Section */}
            {showEditor && (
              <>
                <div className="env-panel-divider" />
                <div className="env-panel-section">
                  <p className="env-panel-section-label">编辑器</p>
                  <button
                    type="button"
                    className="env-panel-row"
                    disabled={!activeCwd}
                    onClick={onOpenEditorView}
                  >
                    <span className="env-panel-row-icon">
                      <Icon name="env-editor-view" size={16} />
                    </span>
                    <span className="env-panel-row-label">编辑器视图</span>
                  </button>
                  <button
                    ref={editorBtnRef}
                    type="button"
                    className={`env-panel-row ${submenu === 'editor' ? 'is-active' : ''}`}
                    aria-haspopup="menu"
                    aria-expanded={submenu === 'editor'}
                    disabled={!activeCwd}
                    onClick={() => setSubmenu(cur => cur === 'editor' ? null : 'editor')}
                  >
                    <span className="env-panel-row-icon">
                      <EditorAppGlyph editor={activeEditor} />
                    </span>
                    <span className="env-panel-row-label">在 {activeEditor.name} 中打开</span>
                    <span className="env-panel-row-trailing">
                      <Icon
                        name="env-chevron-down"
                        size={12}
                        className={`env-panel-chevron ${submenu === 'editor' ? 'is-open' : ''}`}
                      />
                    </span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </section>
      </div>

      {/* Portal Submenu: Work in (Local / New worktree) */}
      {submenu === 'workIn' && (
        <FloatingMenuPortal
          anchor={workInBtnRef.current}
          width={240}
          ariaLabel="工作位置"
          onClose={() => setSubmenu(null)}
        >
          <div className="env-submenu-group-label">工作位置</div>
          <button
            type="button"
            role="menuitem"
            className="env-submenu-item"
            onClick={() => {
              if (!session) onDraftWorktreeChange?.(false);
              setSubmenu(null);
            }}
          >
            <Icon name="env-local" size={14} className="env-submenu-icon" />
            <span className="env-submenu-label">本地项目</span>
            {!isWorktreeSession && <Icon name="check" size={14} className="env-submenu-check" />}
          </button>
          <button
            type="button"
            role="menuitem"
            className="env-submenu-item"
            onClick={() => {
              if (!session && onDraftWorktreeChange) {
                onDraftWorktreeChange(true);
              } else {
                onOpenWorktrees();
              }
              setSubmenu(null);
            }}
          >
            <Icon name="env-worktree" size={14} className="env-submenu-icon" />
            <span className="env-submenu-label">新建 Worktree</span>
            {isWorktreeSession && <Icon name="check" size={14} className="env-submenu-check" />}
          </button>
        </FloatingMenuPortal>
      )}

      {/* Portal Submenu: Branch Combobox */}
      {submenu === 'branch' && (
        <FloatingMenuPortal
          anchor={branchBtnRef.current}
          width={288}
          align="end"
          role="dialog"
          className="is-branch-combobox"
          ariaLabel="切换分支"
          onClose={() => setSubmenu(null)}
        >
          <div className="env-branch-search-wrap">
            <input
              type="text"
              autoFocus
              className="env-branch-search"
              placeholder="搜索分支…"
              aria-label="搜索分支"
              value={branchQuery}
              onChange={e => setBranchQuery(e.target.value)}
            />
          </div>
          <div id="env-branch-listbox" role="listbox" className="env-branch-list">
            {filteredBranches.length === 0 ? (
              <div className="env-submenu-empty">未找到匹配的分支</div>
            ) : (
              filteredBranches.map(branch => {
                const isCurrent = branch === currentBranch;
                return (
                  <button
                    key={branch}
                    type="button"
                    role="option"
                    aria-selected={isCurrent}
                    className={`env-submenu-item ${isCurrent ? 'is-selected' : ''}`}
                    disabled={branchBusy}
                    onClick={() => {
                      if (isCurrent) setSubmenu(null);
                      else void handleCheckoutBranch(branch, false);
                    }}
                  >
                    <span className="env-submenu-label">{branch}</span>
                    {isCurrent && <span className="env-branch-current-tag">当前</span>}
                  </button>
                );
              })
            )}
          </div>
          <div className="env-branch-footer">
            {creatingBranch ? (
              <form
                className="env-branch-create-form"
                onSubmit={event => {
                  event.preventDefault();
                  void handleCheckoutBranch(newBranchName, true);
                }}
              >
                <input
                  type="text"
                  autoFocus
                  placeholder="输入新分支名称…"
                  aria-label="新分支名称"
                  value={newBranchName}
                  disabled={branchBusy}
                  onChange={e => setNewBranchName(e.target.value)}
                />
                <button
                  type="submit"
                  className="env-inline-btn-primary"
                  disabled={!newBranchName.trim() || branchBusy}
                >
                  创建
                </button>
              </form>
            ) : (
              <button
                type="button"
                className="env-submenu-item"
                onClick={() => setCreatingBranch(true)}
              >
                <Icon name="add" size={14} className="env-submenu-icon" />
                <span className="env-submenu-label">创建并检出新分支…</span>
              </button>
            )}
          </div>
        </FloatingMenuPortal>
      )}

      {/* Portal Submenu: Git Actions */}
      {submenu === 'gitActions' && (
        <FloatingMenuPortal
          anchor={gitActionsBtnRef.current}
          width={240}
          ariaLabel="Git 操作"
          onClose={() => setSubmenu(null)}
        >
          <div className="env-submenu-group-label">Git 操作</div>
          <button
            type="button"
            role="menuitem"
            className="env-submenu-item"
            disabled={dirtyFileCount === 0 || gitBusy}
            onClick={() => {
              setCommitMode('commit');
              setSubmenu(null);
            }}
          >
            <Icon name="env-commits" size={14} className="env-submenu-icon" />
            <span className="env-submenu-label">提交</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="env-submenu-item"
            disabled={gitBusy}
            onClick={() => void handleGitAction('pull')}
          >
            <Icon name="env-cloud-sync" size={14} className="env-submenu-icon" />
            <span className="env-submenu-label">拉取</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="env-submenu-item"
            disabled={gitBusy}
            onClick={() => void handleGitAction('push')}
          >
            <Icon name="env-cloud-upload" size={14} className="env-submenu-icon" />
            <span className="env-submenu-label">推送</span>
          </button>
          {dirtyFileCount > 0 && (
            <button
              type="button"
              role="menuitem"
              className="env-submenu-item"
              disabled={gitBusy}
              onClick={() => {
                setCommitMode('commit_and_push');
                setSubmenu(null);
              }}
            >
              <Icon name="env-cloud-upload" size={14} className="env-submenu-icon" />
              <span className="env-submenu-label">提交并推送…</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="env-submenu-item"
            disabled={!repositoryUrl}
            onClick={() => {
              setSubmenu(null);
              if (repositoryUrl && currentBranch) {
                void window.echora.openExternal(`${repositoryUrl}/compare/${encodeURIComponent(currentBranch)}?expand=1`);
              } else {
                onOpenCodeReview();
              }
            }}
          >
            <Icon name="env-create-pr" size={14} className="env-submenu-icon" />
            <span className="env-submenu-label">创建 PR</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="env-submenu-item"
            onClick={() => {
              setCreatingBranch(true);
              setSubmenu('branch');
            }}
          >
            <Icon name="env-branch" size={14} className="env-submenu-icon" />
            <span className="env-submenu-label">创建分支</span>
          </button>
        </FloatingMenuPortal>
      )}

      {/* Portal Submenu: Local Servers */}
      {submenu === 'localServers' && (
        <FloatingMenuPortal
          anchor={serversBtnRef.current}
          width={276}
          ariaLabel="本地服务"
          onClose={() => setSubmenu(null)}
        >
          <div className="env-servers-head">
            <span>
              {localServers.length === 0 ? '暂无运行中的服务' : `${localServers.length} 个服务运行中`}
            </span>
            <button
              type="button"
              className="env-panel-icon-btn is-sm"
              aria-label="刷新本地服务"
              title="刷新"
              disabled={serversRefreshing}
              onClick={() => void loadLocalServers()}
            >
              <Icon name="review-refresh" size={12} className={serversRefreshing ? 'spin' : ''} />
            </button>
          </div>
          {localServers.length === 0 ? (
            <div className="env-servers-empty">
              <Icon name="env-globe" size={16} className="env-servers-empty-icon" />
              <strong>暂无运行中的服务</strong>
              <span>本地开发服务将显示在这里。</span>
            </div>
          ) : (
            <div className="env-servers-list">
              {localServers.map(srv => (
                <div className="env-server-row" key={`${srv.host}:${srv.port}`}>
                  <button
                    type="button"
                    className="env-submenu-item env-server-open-btn"
                    onClick={() => {
                      setSubmenu(null);
                      if (onOpenUrl) onOpenUrl(srv.url);
                      else void window.echora.openExternal(srv.url);
                    }}
                  >
                    <Icon name="env-globe" size={14} className="env-submenu-icon" />
                    <span className="env-submenu-label">
                      :{srv.port} · {srv.command}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="env-panel-icon-btn is-sm"
                    aria-label={`在浏览器打开 ${srv.url}`}
                    title="在外部浏览器打开"
                    onClick={() => {
                      setSubmenu(null);
                      void window.echora.openExternal(srv.url);
                    }}
                  >
                    <Icon name="env-external-link" size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </FloatingMenuPortal>
      )}

      {/* Portal Submenu: Open in Editor */}
      {submenu === 'editor' && (
        <FloatingMenuPortal
          anchor={editorBtnRef.current}
          width={196}
          ariaLabel="选择外部编辑器"
          onClose={() => setSubmenu(null)}
        >
          {editors.map(editor => {
            const selected = editor.id === activeEditor.id;
            return (
              <button
                key={editor.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className="env-submenu-item"
                onClick={() => void handleSelectEditor(editor)}
              >
                <span className="env-submenu-icon">
                  <EditorAppGlyph editor={editor} />
                </span>
                <span className="env-submenu-label">{editor.name}</span>
                {selected && <Icon name="check" size={13} className="env-submenu-check" />}
              </button>
            );
          })}
        </FloatingMenuPortal>
      )}
    </div>
  );
}
