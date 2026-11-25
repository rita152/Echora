import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  GitHubCheck,
  GitHubLifecycleItem,
  GitHubLifecycleStage,
  SessionEnvironmentSnapshot,
} from '../desktop/contracts.js';
import type { SessionRecord } from '../src/domain.js';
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

export function lifecycleStageTone(stage: GitHubLifecycleStage): 'neutral' | 'running' | 'success' | 'danger' | 'merged' {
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

  return {
    environment,
    refreshing,
    error,
    refresh: () => load(true),
    setEnvironment,
  };
}

export function ChatEnvironmentBar({
  session,
  showRepository,
  showPullRequest,
  lastGitHubUpdateId,
  lastListUpdateId,
  onOpenReviewItem,
  onOpenCodeReview,
}: {
  session: SessionRecord;
  showRepository: boolean;
  showPullRequest: boolean;
  lastGitHubUpdateId: number | null;
  lastListUpdateId: number | null;
  onOpenReviewItem(target: OpenReviewTarget): void;
  onOpenCodeReview(): void;
}) {
  const { environment, refreshing, error, refresh, setEnvironment } = useSessionEnvironment(
    session.id,
    lastGitHubUpdateId,
    lastListUpdateId,
  );
  const [open, setOpen] = useState(false);
  const [linkKind, setLinkKind] = useState<'issue' | 'pullRequest'>('issue');
  const [linkRef, setLinkRef] = useState('');
  const [mutating, setMutating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOpen(false);
    setActionError(null);
  }, [session.id]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!environment) return null;
  const hasGitHubContext = environment.repository !== null || environment.links.length > 0;
  if (!hasGitHubContext) return null;
  if (!showRepository && !showPullRequest && environment.links.length === 0) return null;

  const primaryLink = environment.links[0] ?? null;
  const primaryChecks = primaryLink ? summarizeCheckBadge(primaryLink) : null;
  const readOnly = session.kind === 'worker';

  async function attachLink() {
    const trimmed = linkRef.trim();
    if (!trimmed || mutating || readOnly) return;
    setMutating(true);
    setActionError(null);
    try {
      const next = await window.echora.request<SessionEnvironmentSnapshot>(
        'POST',
        `/sessions/${encodeURIComponent(session.id)}/github/links`,
        { kind: linkKind, urlOrRef: trimmed, linkSource: 'manual' },
      );
      setEnvironment(next);
      setLinkRef('');
    } catch (cause) {
      setActionError(String(cause));
    } finally {
      setMutating(false);
    }
  }

  async function unlinkItem(linkId: string) {
    if (mutating || readOnly) return;
    setMutating(true);
    setActionError(null);
    try {
      const next = await window.echora.request<SessionEnvironmentSnapshot>(
        'POST',
        `/sessions/${encodeURIComponent(session.id)}/github/links/${encodeURIComponent(linkId)}/unlink`,
      );
      setEnvironment(next);
    } catch (cause) {
      setActionError(String(cause));
    } finally {
      setMutating(false);
    }
  }

  return (
    <div className="chat-env-bar" ref={rootRef} aria-label="会话环境栏">
      {showRepository && environment.repository && (
        <button
          type="button"
          className="chat-env-pill"
          title={`${environment.repository.label}${environment.git.currentBranch ? ` · ${environment.git.currentBranch}` : ''}`}
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
        >
          <Icon name="markdown-github" size={13} />
          <span className="chat-env-repo truncate">{environment.repository.label}</span>
          {environment.git.currentBranch && (
            <span className="chat-env-branch truncate">
              <Icon name="pr-meta-branch" size={11} />
              {environment.git.currentBranch}
            </span>
          )}
          {environment.git.dirtyFileCount > 0 && (
            <span className="chat-env-dirty" title={`${environment.git.dirtyFileCount} 个未提交改动`}>
              •{environment.git.dirtyFileCount}
            </span>
          )}
        </button>
      )}

      {showPullRequest && primaryLink && (
        <button
          type="button"
          className={`chat-env-pill is-lifecycle tone-${lifecycleStageTone(primaryLink.stage)}`}
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
          title={primaryLink.prTitle ?? primaryLink.issueTitle ?? undefined}
        >
          <Icon
            name={
              primaryLink.prNumber !== null
                ? primaryLink.prState === 'MERGED'
                  ? 'pr-status-merged'
                  : primaryLink.prState === 'CLOSED'
                    ? 'pr-status-closed'
                    : primaryLink.prIsDraft
                      ? 'pr-status-draft'
                      : 'pr-status-open'
                : primaryLink.issueState === 'CLOSED'
                  ? 'review-issue-closed'
                  : 'review-issue'
            }
            size={12}
          />
          <span>
            {primaryLink.prNumber !== null
              ? `PR #${primaryLink.prNumber}`
              : `Issue #${primaryLink.issueNumber}`}
          </span>
          <span className="chat-env-stage">{lifecycleStageLabel(primaryLink.stage)}</span>
          {primaryChecks && (
            <span className={`chat-env-checks tone-${primaryChecks.tone}`}>
              {primaryChecks.label}
            </span>
          )}
          {environment.links.length > 1 && (
            <span className="chat-env-more">+{environment.links.length - 1}</span>
          )}
        </button>
      )}

      {showPullRequest && !primaryLink && environment.repository && (
        <button
          type="button"
          className="chat-env-pill is-add"
          aria-label="关联 Issue 或 PR"
          aria-expanded={open}
          onClick={() => setOpen(value => !value)}
        >
          <Icon name="pull-request" size={12} />
          <span>关联 Issue / PR</span>
        </button>
      )}

      {open && (
        <div className="chat-env-popover" role="dialog" aria-label="会话环境详情">
          <header className="chat-env-popover-header">
            <div>
              <strong>{environment.repository?.label ?? 'GitHub 环境'}</strong>
              <span>
                {environment.device.name} · {environment.device.mode === 'local' ? '本机' : '远端'}
                {environment.git.currentBranch ? ` · ${environment.git.currentBranch}` : ''}
              </span>
            </div>
            <div className="chat-env-popover-actions">
              <button
                type="button"
                aria-label="刷新环境状态"
                title="刷新"
                disabled={refreshing}
                onClick={() => void refresh()}
              >
                <Icon name="review-refresh" size={13} className={refreshing ? 'spin' : ''} />
              </button>
              {environment.repository && (
                <button
                  type="button"
                  aria-label="在 GitHub 打开仓库"
                  title="在 GitHub 打开"
                  onClick={() => void window.echora.openExternal(environment.repository!.url)}
                >
                  <Icon name="review-open-browser" size={13} />
                </button>
              )}
              <button
                type="button"
                aria-label="打开拉取请求面板"
                title="打开拉取请求面板"
                onClick={() => {
                  setOpen(false);
                  onOpenCodeReview();
                }}
              >
                <Icon name="pull-request" size={13} />
              </button>
            </div>
          </header>

          {(error || actionError) && (
            <div className="chat-env-error" role="alert">
              {actionError ?? error}
            </div>
          )}

          <div className="chat-env-links">
            {environment.links.length === 0 ? (
              <div className="chat-env-empty">
                当前会话尚未关联 GitHub Issue 或 Pull Request。切换对应分支后会自动识别，或在此手动绑定。
              </div>
            ) : (
              environment.links.map(item => (
                <div className="chat-env-link-card" key={item.id}>
                  <div className="chat-env-link-top">
                    <span className={`chat-env-stage-pill tone-${lifecycleStageTone(item.stage)}`}>
                      {lifecycleStageLabel(item.stage)}
                    </span>
                    <span className="chat-env-source-tag">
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
                        className="chat-env-unlink"
                        disabled={mutating}
                        onClick={() => void unlinkItem(item.id)}
                      >
                        取消关联
                      </button>
                    )}
                  </div>

                  {item.issueNumber !== null && (
                    <div className="chat-env-item-row">
                      <button
                        type="button"
                        className="chat-env-item-link"
                        onClick={() => {
                          setOpen(false);
                          onOpenReviewItem({
                            kind: 'issue',
                            repository: item.repository,
                            number: item.issueNumber!,
                            projectPath: session.cwd,
                          });
                        }}
                      >
                        <Icon
                          name={item.issueState === 'CLOSED' ? 'review-issue-closed' : 'review-issue'}
                          size={13}
                        />
                        <span>
                          Issue #{item.issueNumber}
                          {item.issueTitle ? ` · ${item.issueTitle}` : ''}
                        </span>
                      </button>
                      {item.issueUrl && (
                        <button
                          type="button"
                          className="chat-env-ext"
                          aria-label={`在 GitHub 打开 Issue #${item.issueNumber}`}
                          onClick={() => void window.echora.openExternal(item.issueUrl!)}
                        >
                          <Icon name="review-open-browser" size={12} />
                        </button>
                      )}
                    </div>
                  )}

                  {item.prNumber !== null && (
                    <div className="chat-env-item-row">
                      <button
                        type="button"
                        className="chat-env-item-link"
                        onClick={() => {
                          setOpen(false);
                          onOpenReviewItem({
                            kind: 'pullRequest',
                            repository: item.repository,
                            number: item.prNumber!,
                            projectPath: session.cwd,
                          });
                        }}
                      >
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
                          size={13}
                        />
                        <span>
                          PR #{item.prNumber}
                          {item.prTitle ? ` · ${item.prTitle}` : ''}
                        </span>
                      </button>
                      {item.prUrl && (
                        <button
                          type="button"
                          className="chat-env-ext"
                          aria-label={`在 GitHub 打开 PR #${item.prNumber}`}
                          onClick={() => void window.echora.openExternal(item.prUrl!)}
                        >
                          <Icon name="review-open-browser" size={12} />
                        </button>
                      )}
                    </div>
                  )}

                  {item.checksSummary && item.checksSummary.items.length > 0 && (
                    <div className="chat-env-check-list">
                      {item.checksSummary.items.slice(0, 6).map(check => (
                        <button
                          key={check.name}
                          type="button"
                          className="chat-env-check-row"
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
              ))
            )}
          </div>

          {!readOnly && environment.repository && (
            <form
              className="chat-env-attach-form"
              onSubmit={event => {
                event.preventDefault();
                void attachLink();
              }}
            >
              <select
                aria-label="关联类型"
                value={linkKind}
                disabled={mutating}
                onChange={event => setLinkKind(event.target.value as 'issue' | 'pullRequest')}
              >
                <option value="issue">Issue</option>
                <option value="pullRequest">PR</option>
              </select>
              <input
                type="text"
                aria-label="输入 Issue 或 PR 编号或链接"
                placeholder="#123 或 GitHub URL"
                value={linkRef}
                disabled={mutating}
                onChange={event => setLinkRef(event.target.value)}
              />
              <button type="submit" disabled={!linkRef.trim() || mutating}>
                {mutating ? '关联中…' : '关联'}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
