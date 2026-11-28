import { useEffect, useState } from 'react';
import { lifecycleStageLabel, useSessionEnvironment, type OpenReviewTarget } from './ChatEnvironmentBar';
import { UnifiedDiffViewer } from './components/diff/UnifiedDiffViewer';
import { Icon } from './Icon';
import './workspace-changes.css';

const scopeOptions = [
  { id: 'uncommitted', label: '未提交' },
  { id: 'unstaged', label: '未暂存' },
  { id: 'staged', label: '已暂存' },
] as const;

export function WorkspaceChanges({
  sessionId,
  cwd,
  showRepository = true,
  showPullRequest = true,
  lastGitHubUpdateId = null,
  onOpenFile,
  onOpenReviewItem,
}: {
  sessionId: string;
  cwd?: string;
  showRepository?: boolean;
  showPullRequest?: boolean;
  lastGitHubUpdateId?: number | null;
  onOpenFile(path: string): void;
  onOpenReviewItem?(target: OpenReviewTarget): void;
}) {
  const [scope, setScope] = useState<'uncommitted' | 'unstaged' | 'staged'>('uncommitted');
  const [patch, setPatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const { environment } = useSessionEnvironment(sessionId, lastGitHubUpdateId, null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setPatch(null);
    void window.echora
      .request<{ diff: string }>('GET', `/sessions/${sessionId}/workspace/diff?scope=${scope}`)
      .then(result => {
        if (!cancelled) setPatch(result.diff);
      })
      .catch(cause => {
        if (!cancelled) setError(String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, generation, scope]);

  const banner =
    environment && (environment.repository || environment.links.length > 0) && (showRepository || showPullRequest) ? (
      <div className="changes-env-banner" aria-label="仓库与 PR 状态">
        {showRepository && environment.repository && (
          <button
            type="button"
            className="changes-env-badge"
            onClick={() => void window.echora.openExternal(environment.repository!.url)}
          >
            <Icon name="markdown-github" size={12} />
            <span>{environment.repository.label}</span>
            {environment.git.currentBranch && <span>· {environment.git.currentBranch}</span>}
          </button>
        )}
        {showPullRequest &&
          environment.links.map(link => (
            <button
              key={link.id}
              type="button"
              className="changes-env-badge"
              onClick={() => {
                if (onOpenReviewItem && (link.prNumber !== null || link.issueNumber !== null)) {
                  onOpenReviewItem({
                    kind: link.prNumber !== null ? 'pullRequest' : 'issue',
                    repository: link.repository,
                    number: link.prNumber ?? link.issueNumber!,
                    projectPath: cwd ?? link.sessionCwd,
                  });
                } else if (link.prUrl ?? link.issueUrl) {
                  void window.echora.openExternal((link.prUrl ?? link.issueUrl)!);
                }
              }}
            >
              <Icon name={link.prNumber !== null ? 'pull-request' : 'review-issue'} size={12} />
              <span>{link.prNumber !== null ? `PR #${link.prNumber}` : `Issue #${link.issueNumber}`}</span>
              <span>· {lifecycleStageLabel(link.stage)}</span>
              {link.checksSummary && link.checksSummary.total > 0 && (
                <span>
                  ·{' '}
                  {link.checksSummary.failure > 0
                    ? `${link.checksSummary.failure} 失败`
                    : link.checksSummary.pending > 0
                      ? `${link.checksSummary.pending} 运行中`
                      : `${link.checksSummary.success}/${link.checksSummary.total} 通过`}
                </span>
              )}
            </button>
          ))}
      </div>
    ) : null;

  return (
    <UnifiedDiffViewer
      patch={patch}
      loading={patch === null && !error}
      error={error}
      scopes={scopeOptions}
      activeScope={scope}
      onSelectScope={value => setScope(value as 'uncommitted' | 'unstaged' | 'staged')}
      onRefresh={() => setGeneration(value => value + 1)}
      onOpenFile={onOpenFile}
      banner={banner}
    />
  );
}
