import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  ChevronDown,
  ChevronRight,
  CircleDot,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquare,
  Play,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AgentHarnessId,
  BoardItemRecord,
  BoardItemSnapshot,
  GitHubIssueDetail,
  PullRequestDetail,
  WorktreeDiffResult,
  WorktreeDiffScope,
} from '../../../desktop/contracts.js';
import { AssistantMarkdown } from '../../AssistantMarkdown.js';
import { UnifiedDiffViewer } from '../../components/diff/UnifiedDiffViewer.js';
import { HARNESS_ORDER, harnessDisplayName, isAgentHarnessId } from '../../harness-ui-model.js';
import type { SidebarProject } from '../../sidebar-state.js';
import { resolveItemHarness, resolveItemProjectId } from '../board-model.js';
import '../board-views.css';

interface TaskDetailDrawerProps {
  item: BoardItemSnapshot;
  queueRank: number | null;
  queueLength: number;
  projects: readonly SidebarProject[];
  dispatching: boolean;
  onClose(): void;
  onUpdateItem(
    id: string,
    patch: { title?: string; notes?: string | null; draftConfig?: BoardItemRecord['draftConfig'] },
  ): Promise<void>;
  onMoveInQueue(id: string, target: 'top' | 'up' | 'down'): Promise<void>;
  onDispatch(item: BoardItemSnapshot): Promise<void>;
  onOpenSession(sessionId: string): void;
  onStopTask?(taskId: string): Promise<void>;
  onArchive(item: BoardItemSnapshot): Promise<void>;
  onDelete(item: BoardItemSnapshot): Promise<void>;
  onOpenMerge(item: BoardItemSnapshot): void;
  onOpenGitHubCredentials(): void;
}

interface ResolvedGitHubMeta {
  kind: 'issue' | 'pull_request';
  number: number;
  url: string;
  state: string;
  repoLabel: string;
  author: string | null;
  labels: string[];
  bodyPreview: string | null;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  checksSummary: NonNullable<BoardItemSnapshot['githubLink']>['checksSummary'];
}

function resolveGitHubMeta(item: BoardItemSnapshot): ResolvedGitHubMeta | null {
  const src = item.githubSource;
  const link = item.githubLink;
  if (src) {
    const isPr = src.kind === 'pull_request';
    return {
      kind: src.kind,
      number: src.number,
      url: src.url || (isPr ? link?.prUrl : link?.issueUrl) || '',
      state: (isPr ? link?.prState : link?.issueState) ?? src.state.toUpperCase(),
      repoLabel: `${src.owner}/${src.repo}`,
      author: src.author ?? null,
      labels: src.labels ?? [],
      bodyPreview: src.bodyPreview ?? null,
      mergeable: link?.prMergeable ?? null,
      checksSummary: link?.checksSummary ?? null,
    };
  }
  if (link?.prNumber != null) {
    return {
      kind: 'pull_request',
      number: link.prNumber,
      url: link.prUrl ?? '',
      state: link.prState ?? 'OPEN',
      repoLabel: link.repository,
      author: null,
      labels: [],
      bodyPreview: null,
      mergeable: link.prMergeable,
      checksSummary: link.checksSummary,
    };
  }
  if (link?.issueNumber != null) {
    return {
      kind: 'issue',
      number: link.issueNumber,
      url: link.issueUrl ?? '',
      state: link.issueState ?? 'OPEN',
      repoLabel: link.repository,
      author: null,
      labels: [],
      bodyPreview: null,
      mergeable: null,
      checksSummary: null,
    };
  }
  return null;
}

function isLikelyAuthError(message: string): boolean {
  return /401|403|unauth|token|凭据|认证|credential|login|gh auth/i.test(message);
}

export function TaskDetailDrawer({
  item,
  queueRank,
  queueLength,
  projects,
  dispatching,
  onClose,
  onUpdateItem,
  onMoveInQueue,
  onDispatch,
  onOpenSession,
  onStopTask,
  onArchive,
  onDelete,
  onOpenMerge,
  onOpenGitHubCredentials,
}: TaskDetailDrawerProps) {
  const [title, setTitle] = useState(item.title);
  const [notes, setNotes] = useState(item.notes);
  const [savingNotes, setSavingNotes] = useState(false);

  // Live GitHub details state
  const [ghDetail, setGhDetail] = useState<PullRequestDetail | GitHubIssueDetail | null>(null);
  const [ghLoading, setGhLoading] = useState(false);
  const [ghError, setGhError] = useState<string | null>(null);

  // Collapsible diff state
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffScope, setDiffScope] = useState<WorktreeDiffScope>('uncommitted');
  const [diffPatch, setDiffPatch] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffTruncated, setDiffTruncated] = useState(false);

  const resolvedProjectId = resolveItemProjectId(item, projects);
  const project = projects.find(entry => entry.id === resolvedProjectId) ?? null;
  const repoCwd = item.worktree?.repoRoot ?? project?.path ?? item.worktree?.path ?? item.session?.cwd ?? '';
  const ghMeta = useMemo(() => resolveGitHubMeta(item), [item]);
  const ghKind = ghMeta?.kind ?? null;
  const ghNumber = ghMeta?.number ?? null;

  useEffect(() => {
    setTitle(item.title);
  }, [item.title]);

  useEffect(() => {
    setNotes(item.notes);
  }, [item.notes]);

  // Fetch live GitHub Issue / PR details when backed by GitHub
  useEffect(() => {
    if (!ghKind || ghNumber === null || !repoCwd) {
      setGhDetail(null);
      setGhError(null);
      setGhLoading(false);
      return;
    }
    let active = true;
    setGhLoading(true);
    setGhError(null);
    const request = ghKind === 'pull_request'
      ? window.echora.getPullRequest(repoCwd, ghNumber)
      : window.echora.getGitHubIssue(repoCwd, ghNumber);
    void request
      .then(detail => {
        if (active) setGhDetail(detail);
      })
      .catch(cause => {
        if (active) setGhError(String(cause));
      })
      .finally(() => {
        if (active) setGhLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ghKind, ghNumber, repoCwd]);

  const hasWorktreeDiff = Boolean(
    item.worktree && !item.worktree.isMain && (item.worktree.dirtyFileCount > 0 || item.worktree.ahead > 0),
  );
  const hasPrDiff = ghKind === 'pull_request' && ghNumber !== null && Boolean(repoCwd);
  const showDiffSection = hasWorktreeDiff || hasPrDiff;

  const loadDiff = useCallback(async () => {
    setDiffLoading(true);
    setDiffError(null);
    setDiffTruncated(false);
    try {
      if (hasWorktreeDiff && item.worktree) {
        const deviceId = item.worktree.device.id === 'local' ? undefined : item.worktree.device.id;
        const result = await window.echora.request<WorktreeDiffResult>(
          'GET',
          `/worktrees/diff?${new URLSearchParams({ path: item.worktree.path, scope: diffScope })}`,
          undefined,
          deviceId,
        );
        setDiffPatch(result.diff);
      } else if (hasPrDiff) {
        const result = await window.echora.getPullRequestDiff(repoCwd, ghNumber);
        setDiffPatch(result.patch);
        setDiffTruncated(result.truncated);
      }
    } catch (cause) {
      setDiffError(String(cause));
    } finally {
      setDiffLoading(false);
    }
  }, [diffScope, ghNumber, hasPrDiff, hasWorktreeDiff, item.worktree, repoCwd]);

  useEffect(() => {
    if (diffOpen) void loadDiff();
  }, [diffOpen, loadDiff]);

  function commitTitle() {
    const trimmed = title.trim();
    if (!trimmed) {
      setTitle(item.title);
      return;
    }
    if (trimmed !== item.title) {
      void onUpdateItem(item.id, { title: trimmed });
    }
  }

  async function commitNotes() {
    if (notes === item.notes) return;
    setSavingNotes(true);
    try {
      await onUpdateItem(item.id, { notes });
    } finally {
      setSavingNotes(false);
    }
  }

  const prDetail = ghDetail?.kind === 'pullRequest' ? ghDetail : null;
  const runningTaskId = item.latestTask?.status === 'running' || item.latestTask?.status === 'queued'
    ? item.latestTask.id
    : null;
  const authError = ghError ? isLikelyAuthError(ghError) : false;

  // Synthesize GitHub badges from live detail first, falling back to cached source/link
  const displayState = (ghDetail?.state ?? ghMeta?.state ?? 'OPEN').toUpperCase();
  const displayUrl = ghDetail?.url ?? ghMeta?.url ?? '';
  const displayAuthor = ghDetail?.kind === 'pullRequest'
    ? (ghDetail.author ?? ghDetail.actor?.login ?? ghMeta?.author ?? null)
    : (ghDetail?.author?.login ?? ghMeta?.author ?? null);
  const displayLabels = ghDetail
    ? ghDetail.labels.map(entry => entry.name)
    : (ghMeta?.labels ?? []);
  const displayMergeable = prDetail?.mergeable ?? ghMeta?.mergeable ?? null;
  const displayBody = ghDetail?.body.trim() || ghMeta?.bodyPreview?.trim() || '';

  // CI summary
  const ciBadge = useMemo(() => {
    const counts = prDetail && prDetail.checks.length > 0
      ? {
          total: prDetail.checks.length,
          failure: prDetail.checks.filter(c => c.status === 'failure').length,
          pending: prDetail.checks.filter(c => c.status === 'pending').length,
          success: prDetail.checks.filter(c => c.status === 'success').length,
        }
      : ghMeta?.checksSummary && ghMeta.checksSummary.total > 0
        ? ghMeta.checksSummary
        : null;
    if (!counts) return null;
    if (counts.failure > 0) return { label: `CI 失败 (${counts.failure}/${counts.total})`, tone: 'tone-danger' };
    if (counts.pending > 0) return { label: `CI 检查中 (${counts.success}/${counts.total})`, tone: 'tone-warning' };
    return { label: `CI ${counts.success}/${counts.total} 通过`, tone: 'tone-success' };
  }, [ghMeta?.checksSummary, prDetail]);

  const diffSummaryLabel = useMemo(() => {
    if (hasWorktreeDiff && item.worktree) {
      const parts: string[] = [];
      if (item.worktree.dirtyFileCount > 0) parts.push(`${item.worktree.dirtyFileCount} 个改动文件`);
      if (item.worktree.ahead > 0) parts.push(`领先 ${item.worktree.ahead} 次提交`);
      return parts.join(' · ');
    }
    if (prDetail) {
      return `${prDetail.changedFiles} 文件 · +${prDetail.additions} -${prDetail.deletions}`;
    }
    return '查看变更';
  }, [hasWorktreeDiff, item.worktree, prDetail]);

  return (
    <aside
      className="board-detail-drawer"
      data-testid="board-detail-drawer"
      aria-label={`任务详情：${item.title}`}
    >
      <header className="td-header">
        <div className="td-header-badges">
          {ghMeta ? (
            <span className={`qb-source-badge ${ghMeta.kind === 'pull_request' ? 'is-pr' : 'is-issue'}`}>
              {ghMeta.kind === 'pull_request' ? <GitPullRequest size={11} /> : <CircleDot size={11} />}
              <span>{ghMeta.kind === 'pull_request' ? `PR #${ghMeta.number}` : `Issue #${ghMeta.number}`}</span>
            </span>
          ) : (
            <span className="qb-source-badge is-local">本地任务</span>
          )}
          {(() => {
            const itemHarness = resolveItemHarness(item);
            return itemHarness ? (
              <span className="qb-harness-chip" data-testid="drawer-harness-badge">
                {harnessDisplayName(itemHarness)}
              </span>
            ) : null;
          })()}
          {project ? (
            <span className="qb-project-chip" title={project.name}>
              {project.name}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="board-icon-btn"
          aria-label="关闭详情"
          title="关闭详情 (Esc)"
          onClick={onClose}
        >
          <X size={15} />
        </button>
      </header>

      <div className="td-scroll">
        <input
          type="text"
          className="td-title-input"
          aria-label="任务标题"
          value={title}
          onChange={event => setTitle(event.target.value)}
          onBlur={commitTitle}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commitTitle();
              event.currentTarget.blur();
            } else if (event.key === 'Escape') {
              event.stopPropagation();
              setTitle(item.title);
              event.currentTarget.blur();
            }
          }}
        />

        {/* Primary CTA Strip */}
        <div className="td-cta-bar">
          {queueRank !== null ? (
            <>
              <button
                type="button"
                className="board-primary-btn"
                disabled={dispatching}
                onClick={() => void onDispatch(item)}
              >
                {dispatching ? <Loader2 size={13} className="qb-spin" /> : <Play size={12} />}
                <span>{dispatching ? '派发中…' : '交给 Agent'}</span>
              </button>

              <div className="td-order-strip" aria-label="队列顺序控制">
                <span>
                  当前顺位 <strong>#{queueRank}</strong>
                </span>
                <button
                  type="button"
                  className="td-order-mini-btn"
                  title="移至队首"
                  aria-label="置顶"
                  disabled={queueRank <= 1}
                  onClick={() => void onMoveInQueue(item.id, 'top')}
                >
                  <ArrowUpToLine size={12} />
                </button>
                <button
                  type="button"
                  className="td-order-mini-btn"
                  title="上移一位"
                  aria-label="上移顺序"
                  disabled={queueRank <= 1}
                  onClick={() => void onMoveInQueue(item.id, 'up')}
                >
                  <ArrowUp size={12} />
                </button>
                <button
                  type="button"
                  className="td-order-mini-btn"
                  title="下移一位"
                  aria-label="下移顺序"
                  disabled={queueRank >= queueLength}
                  onClick={() => void onMoveInQueue(item.id, 'down')}
                >
                  <ArrowDown size={12} />
                </button>
              </div>
            </>
          ) : (
            <>
              {item.sessionId ? (
                <button
                  type="button"
                  className="board-primary-btn"
                  onClick={() => onOpenSession(item.sessionId!)}
                >
                  <MessageSquare size={13} />
                  <span>打开完整对话</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="board-primary-btn"
                  disabled={dispatching}
                  onClick={() => void onDispatch(item)}
                >
                  {dispatching ? <Loader2 size={13} className="qb-spin" /> : <Play size={12} />}
                  <span>{dispatching ? '派发中…' : '交给 Agent'}</span>
                </button>
              )}

              {runningTaskId && onStopTask ? (
                <button
                  type="button"
                  className="board-danger-btn"
                  onClick={() => void onStopTask(runningTaskId)}
                >
                  <Square size={12} />
                  <span>停止</span>
                </button>
              ) : null}

              {hasWorktreeDiff ? (
                <button
                  type="button"
                  className="board-secondary-btn"
                  onClick={() => onOpenMerge(item)}
                >
                  <GitMerge size={13} />
                  <span>合并与清理</span>
                </button>
              ) : null}
            </>
          )}
        </div>

        {/* GitHub Issue / PR Details Section */}
        {ghMeta ? (
          <section className="td-section" aria-label="GitHub 详情">
            <div className="td-section-head">
              <span className="td-section-label">GitHub 详情</span>
              {ghLoading ? <Loader2 size={12} className="qb-spin" /> : null}
            </div>

            <div className="td-github-card">
              <div className="td-github-pills">
                <span
                  className={`board-pill ${
                    displayState === 'OPEN'
                      ? 'tone-review'
                      : displayState === 'MERGED'
                        ? 'tone-success'
                        : ''
                  }`}
                >
                  {ghMeta.kind === 'pull_request'
                    ? `PR #${ghMeta.number} · ${displayState}`
                    : `Issue #${ghMeta.number} · ${displayState}`}
                </span>

                {ghMeta.kind === 'pull_request' && displayMergeable === 'MERGEABLE' ? (
                  <span className="board-pill tone-success">可合并</span>
                ) : ghMeta.kind === 'pull_request' && displayMergeable === 'CONFLICTING' ? (
                  <span className="board-pill tone-danger">存在冲突</span>
                ) : null}

                {ciBadge ? (
                  <span className={`board-pill ${ciBadge.tone}`}>{ciBadge.label}</span>
                ) : null}

                {ghDetail?.source ? (
                  <span className="board-pill">
                    {ghDetail.source === 'api' ? 'Direct API' : 'gh CLI'}
                  </span>
                ) : null}
              </div>

              <div className="td-github-meta">
                <span>{ghDetail?.repository ?? ghMeta.repoLabel}</span>
                {displayAuthor ? <span>· @{displayAuthor}</span> : null}
                {prDetail ? (
                  <span>
                    · {prDetail.headRefName} → {prDetail.baseRefName}
                  </span>
                ) : null}
              </div>

              {displayLabels.length > 0 ? (
                <div className="qb-label-row">
                  {displayLabels.map(label => (
                    <span key={label} className="qb-label-chip">
                      {label}
                    </span>
                  ))}
                </div>
              ) : null}

              {ghError ? (
                <div className="td-github-auth-error" role="alert">
                  <span>
                    {authError
                      ? '无法拉取 GitHub 详情，请检查账号凭据。'
                      : `加载详情失败：${ghError}`}
                  </span>
                  {authError ? (
                    <button
                      type="button"
                      className="board-secondary-btn"
                      onClick={onOpenGitHubCredentials}
                    >
                      配置 GitHub 凭据
                    </button>
                  ) : null}
                </div>
              ) : null}

              {displayBody ? (
                <div className="td-github-body">
                  <AssistantMarkdown text={displayBody} />
                </div>
              ) : !ghLoading && !ghError ? (
                <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>暂无正文描述</div>
              ) : null}

              {displayUrl ? (
                <button
                  type="button"
                  className="td-github-link"
                  onClick={() => void window.echora.openExternal(displayUrl)}
                >
                  <ExternalLink size={12} />
                  <span>在 GitHub 打开</span>
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* Instructions / Notes */}
        <section className="td-section" aria-label="任务说明">
          <div className="td-section-head">
            <label htmlFor="td-notes-field" className="td-section-label">
              任务说明
            </label>
            {savingNotes ? (
              <span style={{ fontSize: 11, color: 'var(--board-muted)' }}>保存中…</span>
            ) : null}
          </div>
          <textarea
            id="td-notes-field"
            className="td-notes-textarea"
            placeholder="补充给 Agent 的具体要求、上下文或验收标准…"
            value={notes}
            onChange={event => setNotes(event.target.value)}
            onBlur={() => void commitNotes()}
          />
        </section>

        {!item.sessionId ? (
          <section className="td-section" aria-label="派发引擎配置">
            <div className="td-section-head">
              <label htmlFor="td-harness-select" className="td-section-label">
                Agent 引擎
              </label>
            </div>
            <select
              id="td-harness-select"
              aria-label="任务派发 Agent 引擎"
              className="td-harness-select"
              value={item.draftConfig?.harness ?? 'pi'}
              disabled={dispatching}
              onChange={event => {
                const nextHarness: AgentHarnessId = isAgentHarnessId(event.target.value) ? event.target.value : 'pi';
                const currentDraft = item.draftConfig ?? {
                  prompt: item.notes.trim() || item.title,
                  environment: 'local' as const,
                };
                const { model: _prevModel, modelLabel: _prevModelLabel, thinkingLevel: _prevThinkingLevel, ...restDraft } = currentDraft;
                void onUpdateItem(item.id, {
                  draftConfig: {
                    ...restDraft,
                    harness: nextHarness,
                  },
                });
              }}
            >
              {HARNESS_ORDER.map(id => (
                <option key={id} value={id}>
                  {harnessDisplayName(id)}
                </option>
              ))}
            </select>
          </section>
        ) : null}

        {/* Collapsible Code Changes */}
        {showDiffSection ? (
          <section className="td-section" aria-label="代码变更">
            <button
              type="button"
              className="td-diff-toggle"
              aria-expanded={diffOpen}
              onClick={() => setDiffOpen(open => !open)}
            >
              <span className="td-diff-toggle-left">
                {diffOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>代码变更</span>
              </span>
              <span className="board-pill">{diffSummaryLabel}</span>
            </button>

            {diffOpen ? (
              <div className="td-diff-box">
                <UnifiedDiffViewer
                  patch={diffPatch}
                  loading={diffLoading}
                  error={diffError}
                  truncated={diffTruncated}
                  defaultTreeOpen={false}
                  scopes={hasWorktreeDiff ? [
                    { id: 'uncommitted', label: '未提交' },
                    { id: 'base', label: '相对主分支' },
                  ] : undefined}
                  activeScope={hasWorktreeDiff ? diffScope : undefined}
                  onSelectScope={next => setDiffScope(next as WorktreeDiffScope)}
                  onRefresh={() => void loadDiff()}
                />
              </div>
            ) : null}
          </section>
        ) : null}
      </div>

      {/* Quiet Footer */}
      <footer className="td-footer">
        <button
          type="button"
          className="td-ghost-btn"
          onClick={() => void onArchive(item)}
        >
          <Archive size={13} />
          <span>归档</span>
        </button>
        <button
          type="button"
          className="td-ghost-btn is-danger"
          onClick={() => void onDelete(item)}
        >
          <Trash2 size={13} />
          <span>删除</span>
        </button>
      </footer>
    </aside>
  );
}
