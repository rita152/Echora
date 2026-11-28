import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BoardItemSnapshot,
  CreatePullRequestResult,
  WorktreeCommitResult,
  WorktreeDiffResult,
  WorktreeDiffScope,
  WorktreeRefsSnapshot,
} from '../../../desktop/contracts.js';
import { UnifiedDiffViewer } from '../../components/diff/UnifiedDiffViewer.js';
import type { SidebarProject } from '../../sidebar-state.js';
import { changedFiles } from '../../workspace-diff.js';
import { resolveItemProjectId } from '../board-model.js';

export function InspectorChangesTab({
  item,
  projects,
  onRefreshBoard,
  onOpenMergeDialog,
  onAskAboutFile,
  onNotify,
}: {
  item: BoardItemSnapshot;
  projects: readonly SidebarProject[];
  onRefreshBoard(): Promise<void>;
  onOpenMergeDialog(): void;
  onAskAboutFile?(prompt: string): void;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const worktree = item.worktree;
  const worktreePath = worktree?.path ?? null;
  const project = projects.find(p => p.id === resolveItemProjectId(item, projects)) ?? null;
  const cwd = worktreePath ?? item.session?.cwd ?? project?.path ?? '';
  const deviceId = worktree?.device.id === 'local' ? undefined : worktree?.device.id;

  const [scope, setScope] = useState<WorktreeDiffScope>('uncommitted');
  const [wtDiff, setWtDiff] = useState<WorktreeDiffResult | null>(null);
  const [wsDiff, setWsDiff] = useState<{ diff: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(() => new Set());

  const [commitMessage, setCommitMessage] = useState('');
  const [committing, setCommitting] = useState(false);

  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState(item.title);
  const [prBase, setPrBase] = useState('main');
  const [prDraft, setPrDraft] = useState(false);
  const [prRefs, setPrRefs] = useState<WorktreeRefsSnapshot | null>(null);
  const [creatingPr, setCreatingPr] = useState(false);

  const loadDiff = useCallback(async () => {
    if ((!worktreePath && !item.sessionId) || !cwd || !window.echora?.request) {
      setWtDiff(null);
      setWsDiff(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      if (worktreePath) {
        const res = await window.echora.request<WorktreeDiffResult>(
          'GET',
          `/worktrees/diff?${new URLSearchParams({ path: worktreePath, scope })}`,
          undefined,
          deviceId,
        );
        setWtDiff(res);
        setWsDiff(null);
      } else if (item.sessionId) {
        const wsScope = scope === 'staged' || scope === 'unstaged' ? scope : 'uncommitted';
        const res = await window.echora.request<{ diff: string }>(
          'GET',
          `/sessions/${encodeURIComponent(item.sessionId)}/workspace/diff?scope=${wsScope}`,
          undefined,
          deviceId,
        );
        setWsDiff(res);
        setWtDiff(null);
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setLoading(false);
    }
  }, [cwd, deviceId, item.sessionId, scope, worktreePath]);

  useEffect(() => {
    void loadDiff();
  }, [loadDiff]);

  useEffect(() => {
    if (!cwd || !window.echora?.request) return;
    void window.echora.request<WorktreeRefsSnapshot>(
      'GET',
      `/worktrees/refs?${new URLSearchParams({ cwd })}`,
      undefined,
      deviceId,
    ).then(refs => {
      setPrRefs(refs);
      if (refs.branches.some(b => b.name === 'main')) setPrBase('main');
      else if (refs.branches.some(b => b.name === 'master')) setPrBase('master');
      else if (refs.branches[0]?.name) setPrBase(refs.branches[0].name);
    }).catch(() => {});
  }, [cwd, deviceId]);

  const patchText = worktreePath ? (wtDiff?.diff ?? '') : (wsDiff?.diff ?? '');
  const parsedPaths = useMemo(() => changedFiles(patchText).map(f => f.path), [patchText]);

  function toggleFileSelection(path: string) {
    setSelectedFiles(prev => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function toggleAllFiles(allPaths: readonly string[]) {
    setSelectedFiles(prev => {
      const allSelected = allPaths.length > 0 && allPaths.every(p => prev.has(p));
      return allSelected ? new Set() : new Set(allPaths);
    });
  }

  async function handleCommit(selectedOnly: boolean) {
    if (!cwd || !commitMessage.trim()) return;
    const files = selectedOnly ? [...selectedFiles].filter(p => parsedPaths.includes(p)) : undefined;
    if (selectedOnly && (!files || files.length === 0)) {
      onNotify('请先勾选需要提交的文件。', 'error');
      return;
    }
    setCommitting(true);
    try {
      const result = await window.echora.request<WorktreeCommitResult>(
        'POST',
        '/worktrees/commit',
        {
          path: cwd,
          message: commitMessage.trim(),
          ...(files ? { files } : { stageAll: true }),
        },
        deviceId,
      );
      setCommitMessage('');
      setSelectedFiles(new Set());
      onNotify(`已提交 ${result.committedFiles} 个文件 (${result.commitSha.slice(0, 8)})`);
      await Promise.all([loadDiff(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setCommitting(false);
    }
  }

  async function handleCreatePr() {
    if (!cwd || !prTitle.trim() || !prBase.trim()) return;
    setCreatingPr(true);
    try {
      const res = await window.echora.request<CreatePullRequestResult>(
        'POST',
        '/github/pull-requests',
        {
          cwd,
          title: prTitle.trim(),
          base: prBase.trim(),
          ...(worktree?.branch ? { head: worktree.branch } : {}),
          draft: prDraft,
          push: true,
          sessionId: item.sessionId,
          worktreeId: item.worktreeId,
          boardItemId: item.id,
          closesIssueNumber: item.githubLink?.issueNumber ?? null,
          projectId: item.projectId,
        },
        deviceId,
      );
      setPrOpen(false);
      onNotify(`已创建 PR #${res.pullRequest.number}`);
      await onRefreshBoard();
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setCreatingPr(false);
    }
  }

  if (!cwd) {
    return (
      <div className="board-section-card">
        <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>当前任务尚未关联工作目录，派发到工作树或选择项目后可查看代码变更。</div>
      </div>
    );
  }

  const hasOpenPr = item.githubLink?.prNumber != null && item.githubLink.prState === 'OPEN';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: 1 }}>
      {parsedPaths.length > 0 ? (
        <div className="board-section-card" style={{ gap: 6 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="text"
              placeholder="输入提交信息…"
              aria-label="提交信息"
              value={commitMessage}
              onChange={e => setCommitMessage(e.target.value)}
              style={{ flex: 1, minWidth: 0, padding: '5px 8px', borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }}
            />
            <button
              type="button"
              className="board-secondary-btn"
              disabled={committing || !commitMessage.trim() || selectedFiles.size === 0}
              onClick={() => void handleCommit(true)}
            >
              仅提交已选 ({selectedFiles.size})
            </button>
            <button
              type="button"
              className="board-primary-btn"
              disabled={committing || !commitMessage.trim()}
              onClick={() => void handleCommit(false)}
            >
              全部提交
            </button>
          </div>
        </div>
      ) : null}

      <div className="board-property-row">
        {!hasOpenPr && worktree && !worktree.isMain ? (
          <button type="button" className="board-secondary-btn" onClick={() => setPrOpen(v => !v)}>
            {prOpen ? '取消创建 PR' : '创建 Pull Request'}
          </button>
        ) : null}
        {(worktree && !worktree.isMain) || hasOpenPr ? (
          <button type="button" className="board-secondary-btn" onClick={onOpenMergeDialog}>
            合并并清理
          </button>
        ) : null}
      </div>

      {prOpen ? (
        <div className="board-section-card">
          <h4>发起 Pull Request</h4>
          <label className="board-field">
            <span>PR 标题</span>
            <input type="text" value={prTitle} onChange={e => setPrTitle(e.target.value)} />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, alignItems: 'end' }}>
            <label className="board-field">
              <span>目标基准分支</span>
              <input
                type="text"
                list="inspector-pr-bases"
                value={prBase}
                onChange={e => setPrBase(e.target.value)}
              />
              <datalist id="inspector-pr-bases">
                {(prRefs?.branches ?? []).map(b => (
                  <option key={b.name} value={b.name} />
                ))}
              </datalist>
            </label>
            <label className="board-filter-checkbox" style={{ paddingBottom: 6 }}>
              <input type="checkbox" checked={prDraft} onChange={e => setPrDraft(e.target.checked)} />
              <span>草稿 PR</span>
            </label>
          </div>
          <div className="board-property-row">
            <button
              type="button"
              className="board-primary-btn"
              disabled={creatingPr || !prTitle.trim() || !prBase.trim()}
              onClick={() => void handleCreatePr()}
            >
              {creatingPr ? '推送并创建中…' : '推送分支并创建 PR'}
            </button>
          </div>
        </div>
      ) : null}

      <div style={{ flex: 1, minHeight: 280, display: 'flex', flexDirection: 'column', border: '1px solid var(--board-border)', borderRadius: 10, overflow: 'hidden' }}>
        <UnifiedDiffViewer
          patch={patchText}
          loading={loading}
          error={error}
          defaultTreeOpen={false}
          scopes={worktree ? [
            { id: 'uncommitted', label: '未提交' },
            { id: 'staged', label: '已暂存' },
            { id: 'unstaged', label: '未暂存' },
            { id: 'base', label: '相对主分支' },
          ] : undefined}
          activeScope={worktree ? scope : undefined}
          onSelectScope={next => setScope(next as WorktreeDiffScope)}
          onRefresh={() => void loadDiff()}
          selectable
          selectedFiles={selectedFiles}
          onToggleFileSelection={toggleFileSelection}
          onToggleAllFiles={toggleAllFiles}
          onAskAboutFile={onAskAboutFile ? path => onAskAboutFile(`请审查文件 ${path} 的当前代码变更并指出潜在风险。`) : undefined}
        />
      </div>
    </div>
  );
}
