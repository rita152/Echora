import { useEffect, useState } from 'react';
import type {
  BoardItemSnapshot,
  PullRequestMergeMethod,
  WorktreeMergeResult,
  WorktreeMergeStrategy,
  WorktreeRefsSnapshot,
  WorktreeRemoveResult,
} from '../../../desktop/contracts.js';
import { Icon } from '../../Icon.js';

export function MergeAndCleanupDialog({
  item,
  worktreePath,
  repoPath,
  prNumber,
  headBranch,
  baseBranch,
  dirtyFileCount,
  deviceId,
  onClose,
  onCompleted,
  onNotify,
}: {
  item?: BoardItemSnapshot | null;
  worktreePath?: string | null;
  repoPath?: string | null;
  prNumber?: number | null;
  headBranch?: string | null;
  baseBranch?: string | null;
  dirtyFileCount?: number;
  deviceId?: string;
  onClose(): void;
  onCompleted(): Promise<void>;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const effectivePrNumber = prNumber ?? item?.githubLink?.prNumber ?? null;
  const effectivePrOpen = effectivePrNumber != null && (item?.githubLink ? item.githubLink.prState === 'OPEN' : true);
  const effectiveWorktreePath = worktreePath ?? item?.worktree?.path ?? null;
  const effectiveRepoPath = repoPath ?? item?.worktree?.repoRoot ?? '';
  const effectiveDeviceId = deviceId ?? (item?.worktree?.device.id === 'local' ? undefined : item?.worktree?.device.id);
  const effectiveDirty = dirtyFileCount ?? item?.worktree?.dirtyFileCount ?? 0;

  const [mode, setMode] = useState<'pr' | 'local'>(effectivePrOpen && effectiveRepoPath ? 'pr' : 'local');
  const [prMethod, setPrMethod] = useState<PullRequestMergeMethod>('squash');
  const [commitTitle, setCommitTitle] = useState('');
  const [localTargetBranch, setLocalTargetBranch] = useState(baseBranch ?? item?.githubLink?.prBaseRef ?? 'main');
  const [localStrategy, setLocalStrategy] = useState<WorktreeMergeStrategy>('merge');
  const [removeWorktree, setRemoveWorktree] = useState(Boolean(effectiveWorktreePath && !item?.worktree?.isMain));
  const [deleteBranch, setDeleteBranch] = useState(Boolean(effectiveWorktreePath && !item?.worktree?.isMain));
  const [refs, setRefs] = useState<WorktreeRefsSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const cwd = effectiveRepoPath || effectiveWorktreePath;
    if (!cwd || !window.echora?.request) return;
    void window.echora.request<WorktreeRefsSnapshot>(
      'GET',
      `/worktrees/refs?${new URLSearchParams({ cwd })}`,
      undefined,
      effectiveDeviceId,
    ).then(snap => {
      setRefs(snap);
      if (!baseBranch && !item?.githubLink?.prBaseRef) {
        if (snap.branches.some(b => b.name === 'main')) setLocalTargetBranch('main');
        else if (snap.branches.some(b => b.name === 'master')) setLocalTargetBranch('master');
        else if (snap.branches[0]?.name) setLocalTargetBranch(snap.branches[0].name);
      }
    }).catch(() => {});
  }, [baseBranch, effectiveDeviceId, effectiveRepoPath, effectiveWorktreePath, item?.githubLink?.prBaseRef]);

  async function executeMergeAndCleanup() {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'pr' && (effectivePrNumber == null || !effectiveRepoPath)) {
        throw new Error('该 PR 缺少可用的仓库目录，无法执行合并。');
      }
      if (mode === 'local' && !effectiveWorktreePath) {
        throw new Error('该卡片没有可合并的本地工作树。');
      }
      if (mode === 'pr' && effectivePrNumber != null && effectiveRepoPath) {
        await window.echora.request(
          'POST',
          '/github/pull-request/action',
          {
            cwd: effectiveRepoPath,
            number: effectivePrNumber,
            action: 'merge',
            mergeMethod: prMethod,
            ...(commitTitle.trim() ? { commitTitle: commitTitle.trim() } : {}),
          },
          effectiveDeviceId,
        );
        if (removeWorktree && effectiveWorktreePath) {
          await window.echora.request<WorktreeRemoveResult>(
            'POST',
            '/worktrees/remove',
            { path: effectiveWorktreePath, force: false, deleteBranch },
            effectiveDeviceId,
          );
        }
        if (item) {
          await window.echora.request('PATCH', `/board/items/${encodeURIComponent(item.id)}`, {
            columnOverride: 'done',
            completedAt: new Date().toISOString(),
          });
        }
        onNotify(`PR #${effectivePrNumber} 已合并${removeWorktree ? '并清理 Worktree' : ''}。`);
      } else if (effectiveWorktreePath) {
        const res = await window.echora.request<WorktreeMergeResult>(
          'POST',
          '/worktrees/merge',
          {
            path: effectiveWorktreePath,
            targetBranch: localTargetBranch.trim(),
            strategy: localStrategy,
            removeAfter: removeWorktree,
            deleteBranch: removeWorktree && deleteBranch,
            ...(commitTitle.trim() ? { commitMessage: commitTitle.trim() } : {}),
          },
          effectiveDeviceId,
        );
        if (item) {
          await window.echora.request('PATCH', `/board/items/${encodeURIComponent(item.id)}`, {
            columnOverride: 'done',
            completedAt: new Date().toISOString(),
          });
        }
        onNotify(`已将 ${res.sourceBranch} 合并到 ${res.targetBranch}。`);
      }
      await onCompleted();
      onClose();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="board-modal-overlay"
      role="presentation"
      onPointerDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section className="board-modal" role="dialog" aria-modal="true" aria-label="合并并清理">
        <header className="board-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="pull-request" size={16} />
            <strong>合并并清理 {headBranch ? `(${headBranch})` : ''}</strong>
          </div>
          <button type="button" className="board-icon-btn" aria-label="关闭" onClick={onClose}>
            <Icon name="close-dialog" size={14} />
          </button>
        </header>

        <div className="board-modal-body">
          {effectiveDirty > 0 ? (
            <div style={{ padding: '8px 10px', borderRadius: 8, background: 'color-mix(in srgb, var(--board-amber) 12%, transparent)', color: 'var(--board-amber)', fontSize: 12 }}>
              警告：当前工作树仍有 {effectiveDirty} 个未提交改动，本地合并或移除工作树前建议先提交或暂存。
            </div>
          ) : null}

          {effectivePrOpen && effectiveWorktreePath ? (
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={mode === 'pr' ? 'board-primary-btn' : 'board-secondary-btn'}
                onClick={() => setMode('pr')}
              >
                合并 GitHub PR #{effectivePrNumber}
              </button>
              <button
                type="button"
                className={mode === 'local' ? 'board-primary-btn' : 'board-secondary-btn'}
                onClick={() => setMode('local')}
              >
                本地分支直接合并
              </button>
            </div>
          ) : null}

          {mode === 'pr' ? (
            <>
              <label className="board-field">
                <span>GitHub PR 合并方式</span>
                <select value={prMethod} onChange={e => setPrMethod(e.target.value as PullRequestMergeMethod)}>
                  <option value="squash">Squash and merge</option>
                  <option value="merge">Create a merge commit</option>
                  <option value="rebase">Rebase and merge</option>
                </select>
              </label>
              <label className="board-field">
                <span>提交标题（可选）</span>
                <input
                  type="text"
                  placeholder={`Merge pull request #${effectivePrNumber ?? ''}`}
                  value={commitTitle}
                  onChange={e => setCommitTitle(e.target.value)}
                />
              </label>
            </>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <label className="board-field">
                  <span>合入目标分支</span>
                  <input
                    type="text"
                    list="board-merge-targets"
                    value={localTargetBranch}
                    onChange={e => setLocalTargetBranch(e.target.value)}
                  />
                  <datalist id="board-merge-targets">
                    {(refs?.branches ?? []).map(b => (
                      <option key={b.name} value={b.name} />
                    ))}
                  </datalist>
                </label>
                <label className="board-field">
                  <span>合并策略</span>
                  <select value={localStrategy} onChange={e => setLocalStrategy(e.target.value as WorktreeMergeStrategy)}>
                    <option value="merge">Merge commit</option>
                    <option value="squash">Squash</option>
                    <option value="rebase">Rebase</option>
                    <option value="ff-only">Fast-forward only</option>
                  </select>
                </label>
              </div>
              <label className="board-field">
                <span>合并提交信息（可选）</span>
                <input
                  type="text"
                  placeholder="留空则使用默认提交说明"
                  value={commitTitle}
                  onChange={e => setCommitTitle(e.target.value)}
                />
              </label>
            </>
          )}

          {effectiveWorktreePath ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label className="board-filter-checkbox">
                <input
                  type="checkbox"
                  checked={removeWorktree}
                  onChange={e => setRemoveWorktree(e.target.checked)}
                />
                <span>合并成功后自动移除工作树 ({effectiveWorktreePath})</span>
              </label>
              {removeWorktree ? (
                <label className="board-filter-checkbox" style={{ paddingLeft: 18 }}>
                  <input
                    type="checkbox"
                    checked={deleteBranch}
                    onChange={e => setDeleteBranch(e.target.checked)}
                  />
                  <span>同时删除对应的本地分支</span>
                </label>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <div style={{ fontSize: 12, color: 'var(--board-red)' }} role="alert">{error}</div>
          ) : null}
        </div>

        <footer className="board-modal-footer">
          <button type="button" className="board-secondary-btn" onClick={onClose}>取消</button>
          <button
            type="button"
            className="board-primary-btn"
            disabled={busy || (mode === 'local' && !localTargetBranch.trim())}
            onClick={() => void executeMergeAndCleanup()}
          >
            {busy ? '处理中…' : '确认合并'}
          </button>
        </footer>
      </section>
    </div>
  );
}
