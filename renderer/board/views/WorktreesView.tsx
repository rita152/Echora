import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AgentHarnessId,
  BoardItemSnapshot,
  CreatePullRequestResult,
  ParallelWorkerSummary,
  RemoteDeviceSummary,
  SessionRecord,
  WorktreeCommitResult,
  WorktreeDiffResult,
  WorktreeDiffScope,
  WorktreeRefsSnapshot,
  WorktreeRemoveResult,
  WorktreeSummary,
  WorktreeSyncRecord,
  WorktreeSyncStrategy,
} from '../../../desktop/contracts.js';
import { UnifiedDiffViewer } from '../../components/diff/UnifiedDiffViewer.js';
import { HARNESS_ORDER, harnessDisplayName, isAgentHarnessId } from '../../harness-ui-model.js';
import { Icon } from '../../Icon.js';
import type { SidebarProject } from '../../sidebar-state.js';
import { changedFiles } from '../../workspace-diff.js';
import { BoardStatusGlyph } from '../board-glyphs.js';
import {
  BOARD_COLUMN_LABELS,
  resolveWorktreeProjectId,
} from '../board-model.js';
import { MergeAndCleanupDialog } from '../modals/MergeAndCleanupDialog.js';

type WorktreeFilter = 'all' | 'dirty' | 'running' | 'retained';
type WorktreeDetailTab = 'changes' | 'execution' | 'sync';

export function WorktreesView({
  worktrees,
  items,
  projects,
  devices,
  clientId,
  activeProjectId,
  selectedWorktreePath,
  onSelectWorktreePath,
  onRefreshBoard,
  onOpenSession,
  onInspectBoardItem,
  onOpenCreateWorktree,
  onNotify,
}: {
  worktrees: readonly WorktreeSummary[];
  items: readonly BoardItemSnapshot[];
  projects: readonly SidebarProject[];
  devices: readonly RemoteDeviceSummary[];
  clientId: string;
  activeProjectId: string | null;
  selectedWorktreePath: string | null;
  onSelectWorktreePath(path: string | null): void;
  onRefreshBoard(): Promise<void>;
  onOpenSession(sessionId: string): void;
  onInspectBoardItem(itemId: string): void;
  onOpenCreateWorktree(): void;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const [filter, setFilter] = useState<WorktreeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [tab, setTab] = useState<WorktreeDetailTab>('changes');
  const [busy, setBusy] = useState(false);

  const [diffScope, setDiffScope] = useState<WorktreeDiffScope>('uncommitted');
  const [diffResult, setDiffResult] = useState<WorktreeDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(() => new Set());
  const [commitMessage, setCommitMessage] = useState('');

  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBase, setPrBase] = useState('main');
  const [prDraft, setPrDraft] = useState(false);
  const [refs, setRefs] = useState<WorktreeRefsSnapshot | null>(null);

  const [workers, setWorkers] = useState<ParallelWorkerSummary[]>([]);
  const [workerParentId, setWorkerParentId] = useState('');
  const [workerMode, setWorkerMode] = useState<'single' | 'batch'>('single');
  const [workerBatchCount, setWorkerBatchCount] = useState(2);
  const [workerTitle, setWorkerTitle] = useState('');
  const [workerPrompt, setWorkerPrompt] = useState('');
  const [workerDefaultHarness, setWorkerDefaultHarness] = useState<AgentHarnessId>('pi');
  const [workerHarnesses, setWorkerHarnesses] = useState<AgentHarnessId[]>([]);

  const [syncTargetDeviceId, setSyncTargetDeviceId] = useState('local');
  const [syncTargetRepoPath, setSyncTargetRepoPath] = useState('');
  const [syncStrategy, setSyncStrategy] = useState<WorktreeSyncStrategy>('patch');
  const [syncVerifyCommand, setSyncVerifyCommand] = useState('');
  const [syncRecords, setSyncRecords] = useState<WorktreeSyncRecord[]>([]);
  const [showAllSyncRecords, setShowAllSyncRecords] = useState(false);

  const [mergeOpen, setMergeOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeForce, setRemoveForce] = useState(false);
  const [removeDeleteBranch, setRemoveDeleteBranch] = useState(false);
  const [cleanupConfirmOpen, setCleanupConfirmOpen] = useState(false);

  const boardItemByWorktreePath = useMemo(() => {
    const map = new Map<string, BoardItemSnapshot>();
    for (const item of items) {
      if (item.worktree?.path) map.set(item.worktree.path, item);
      else if (item.session?.cwd) map.set(item.session.cwd, item);
    }
    return map;
  }, [items]);

  const scopedWorktrees = useMemo(() => {
    if (!activeProjectId) return worktrees;
    return worktrees.filter(wt => resolveWorktreeProjectId(wt, projects) === activeProjectId);
  }, [worktrees, activeProjectId, projects]);

  const filteredWorktrees = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return scopedWorktrees.filter(wt => {
      if (filter === 'dirty' && wt.dirtyFileCount === 0) return false;
      if (filter === 'running' && !wt.sessions.some(s => s.taskStatus === 'running' || s.taskStatus === 'queued')) return false;
      if (filter === 'retained' && !wt.retained) return false;
      if (q) {
        const linked = boardItemByWorktreePath.get(wt.path);
        const hay = [wt.branch ?? '', wt.path, wt.repoLabel, wt.device.name, linked?.title ?? ''].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [boardItemByWorktreePath, filter, scopedWorktrees, searchQuery]);

  const selected = useMemo(
    () => (selectedWorktreePath ? filteredWorktrees.find(w => w.path === selectedWorktreePath) : undefined)
      ?? filteredWorktrees[0]
      ?? null,
    [filteredWorktrees, selectedWorktreePath],
  );

  const selectedLinkedItem = selected ? boardItemByWorktreePath.get(selected.path) ?? null : null;
  const selectedPath = selected?.path ?? null;
  const selectedRepoRoot = selected?.repoRoot ?? null;
  const selectedBranch = selected?.branch ?? null;
  const selectedDeviceId = selected?.device.id === 'local' ? undefined : selected?.device.id;
  const otherDeviceId = devices.find(d => d.id !== (selected?.device.id ?? 'local'))?.id ?? 'local';
  const parentSessionId = selected?.sessions.find(s => s.kind === 'orchestrator')?.sessionId
    ?? selected?.sessions[0]?.sessionId
    ?? '';

  const mergeCleanableWorktrees = useMemo(() => {
    return scopedWorktrees.filter(wt => {
      if (wt.isMain || wt.retained || wt.dirtyFileCount > 0) return false;
      const linked = boardItemByWorktreePath.get(wt.path);
      return linked?.worktreeStatus === 'merged' || linked?.githubLink?.prState === 'MERGED';
    });
  }, [boardItemByWorktreePath, scopedWorktrees]);

  useEffect(() => {
    if (selected && selected.path !== selectedWorktreePath) {
      onSelectWorktreePath(selected.path);
    }
  }, [onSelectWorktreePath, selected, selectedWorktreePath]);

  const loadSelectedDiff = useCallback(async () => {
    if (!selectedPath) {
      setDiffResult(null);
      return;
    }
    setDiffLoading(true);
    setDiffError(null);
    try {
      const res = await window.echora.request<WorktreeDiffResult>(
        'GET',
        `/worktrees/diff?${new URLSearchParams({ path: selectedPath, scope: diffScope })}`,
        undefined,
        selectedDeviceId,
      );
      setDiffResult(res);
    } catch (cause) {
      setDiffError(String(cause));
    } finally {
      setDiffLoading(false);
    }
  }, [diffScope, selectedDeviceId, selectedPath]);

  const loadSelectedAux = useCallback(async () => {
    if (!selectedPath) {
      setRefs(null);
      setSyncRecords([]);
      return;
    }
    const [refRes, syncRes] = await Promise.all([
      window.echora.request<WorktreeRefsSnapshot>(
        'GET',
        `/worktrees/refs?${new URLSearchParams({ cwd: selectedRepoRoot ?? selectedPath })}`,
        undefined,
        selectedDeviceId,
      ).catch((cause) => {
        console.warn('[echora] Failed to load worktree git refs:', cause);
        return null;
      }),
      window.echora.request<WorktreeSyncRecord[]>(
        'GET',
        `/worktrees/sync/records?${new URLSearchParams({ sourcePath: selectedPath, limit: '40' })}`,
      ).catch((cause) => {
        console.warn('[echora] Failed to load worktree sync records:', cause);
        return [];
      }),
    ]);
    setRefs(refRes);
    setSyncRecords(syncRes);
    if (refRes) {
      if (refRes.branches.some(b => b.name === 'main')) setPrBase('main');
      else if (refRes.branches.some(b => b.name === 'master')) setPrBase('master');
      else if (refRes.branches[0]?.name) setPrBase(refRes.branches[0].name);
    }
    setPrTitle(selectedLinkedItem?.title || selectedBranch || '');
    setSyncTargetRepoPath(selectedRepoRoot ?? selectedPath);
    setSyncTargetDeviceId(otherDeviceId);
    setWorkerParentId(parentSessionId);
  }, [
    otherDeviceId,
    parentSessionId,
    selectedBranch,
    selectedDeviceId,
    selectedLinkedItem?.title,
    selectedPath,
    selectedRepoRoot,
  ]);

  const loadWorkers = useCallback(async () => {
    if (!workerParentId) {
      setWorkers([]);
      return;
    }
    try {
      const list = await window.echora.request<ParallelWorkerSummary[]>(
        'GET',
        `/sessions/${encodeURIComponent(workerParentId)}/workers`,
      );
      setWorkers(list);
    } catch (cause) {
      console.warn('[echora] Failed to load parallel workers:', cause);
      setWorkers([]);
    }
  }, [workerParentId]);

  useEffect(() => {
    setSelectedFiles(new Set());
  }, [selectedPath]);

  useEffect(() => {
    void loadSelectedDiff();
  }, [loadSelectedDiff]);

  useEffect(() => {
    void loadSelectedAux();
  }, [loadSelectedAux]);

  useEffect(() => {
    if (tab === 'execution') void loadWorkers();
  }, [loadWorkers, tab]);

  const parsedPaths = useMemo(() => changedFiles(diffResult?.diff ?? '').map(f => f.path), [diffResult?.diff]);

  async function handleCommit(selectedOnly: boolean) {
    if (!selected || !commitMessage.trim()) return;
    const files = selectedOnly ? [...selectedFiles].filter(p => parsedPaths.includes(p)) : undefined;
    if (files && files.length === 0) {
      onNotify('请先勾选需要提交的文件。', 'error');
      return;
    }
    setBusy(true);
    try {
      const res = await window.echora.request<WorktreeCommitResult>(
        'POST',
        '/worktrees/commit',
        { path: selected.path, message: commitMessage.trim(), ...(files ? { files } : { stageAll: true }) },
        selectedDeviceId,
      );
      setCommitMessage('');
      setSelectedFiles(new Set());
      onNotify(`已提交 ${res.committedFiles} 个文件 (${res.commitSha.slice(0, 8)})`);
      await Promise.all([onRefreshBoard(), loadSelectedDiff()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreatePr() {
    if (!selected || !prTitle.trim() || !prBase.trim()) return;
    setBusy(true);
    try {
      const res = await window.echora.request<CreatePullRequestResult>(
        'POST',
        '/github/pull-requests',
        {
          cwd: selected.path,
          title: prTitle.trim(),
          base: prBase.trim(),
          ...(selected.branch ? { head: selected.branch } : {}),
          draft: prDraft,
          push: true,
          worktreeId: selected.id,
          sessionId: selected.sessions[0]?.sessionId ?? null,
          boardItemId: selectedLinkedItem?.id ?? null,
          projectId: resolveWorktreeProjectId(selected, projects),
        },
        selectedDeviceId,
      );
      setPrOpen(false);
      onNotify(`已创建 PR #${res.pullRequest.number}`);
      await onRefreshBoard();
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleRetention() {
    if (!selected) return;
    setBusy(true);
    try {
      await window.echora.request(
        'PATCH',
        '/worktrees/retention',
        { path: selected.path, retained: !selected.retained },
        selectedDeviceId,
      );
      onNotify(!selected.retained ? '已标记长期保留该工作树。' : '已取消保留标记。');
      await onRefreshBoard();
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleReuseInNewSession() {
    if (!selected) return;
    setBusy(true);
    try {
      const created = await window.echora.request<SessionRecord>('POST', '/sessions', {
        cwd: selected.path,
        title: selected.branch ?? selected.repoLabel,
        projectId: resolveWorktreeProjectId(selected, projects),
        worktreeId: selected.id,
      });
      onNotify(`已在此工作树新建会话：${created.title}`);
      await onRefreshBoard();
      onOpenSession(created.id);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveSelected() {
    if (!selected) return;
    setBusy(true);
    try {
      await window.echora.request<WorktreeRemoveResult>(
        'POST',
        '/worktrees/remove',
        { path: selected.path, force: removeForce, deleteBranch: removeDeleteBranch },
        selectedDeviceId,
      );
      setRemoveOpen(false);
      setRemoveForce(false);
      setRemoveDeleteBranch(false);
      onSelectWorktreePath(null);
      onNotify(`已移除工作树 ${selected.branch ?? selected.path}`);
      await onRefreshBoard();
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleBatchCleanup() {
    if (mergeCleanableWorktrees.length === 0) return;
    setBusy(true);
    let removedCount = 0;
    try {
      for (const wt of mergeCleanableWorktrees) {
        const devId = wt.device.id === 'local' ? undefined : wt.device.id;
        await window.echora.request('POST', '/worktrees/remove', {
          path: wt.path,
          force: false,
          deleteBranch: true,
        }, devId);
        removedCount += 1;
      }
      setCleanupConfirmOpen(false);
      onNotify(`已批量清理 ${removedCount} 个已合并工作树。`);
      await onRefreshBoard();
    } catch (cause) {
      onNotify(`清理了 ${removedCount} 个后中断：${String(cause)}`, 'error');
      await onRefreshBoard();
    } finally {
      setBusy(false);
    }
  }

  async function handleSpawnWorkers() {
    if (!selected || !workerParentId || !workerPrompt.trim()) return;
    setBusy(true);
    try {
      const baseRef = selected.branch ?? selected.head ?? 'HEAD';
      if (workerMode === 'batch') {
        const lines = workerPrompt.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const count = Math.max(1, Math.min(16, lines.length > 1 ? lines.length : workerBatchCount));
        const prompts = Array.from({ length: count }, (_, idx) => lines[idx] ?? `${workerPrompt.trim()} (Worker #${idx + 1})`);
        await window.echora.request(
          'POST',
          `/sessions/${encodeURIComponent(workerParentId)}/workers/batch`,
          {
            clientId,
            workers: prompts.map((p, idx) => ({
              ...(workerTitle.trim() ? { title: `${workerTitle.trim()} #${idx + 1}` } : {}),
              prompt: p,
              harness: workerHarnesses[idx] ?? workerDefaultHarness,
              worktreeMode: 'create',
              baseRef,
            })),
          },
        );
        onNotify(`已派发 ${prompts.length} 个隔离并行 Worker。`);
      } else {
        await window.echora.request(
          'POST',
          `/sessions/${encodeURIComponent(workerParentId)}/workers`,
          {
            title: workerTitle.trim() || undefined,
            prompt: workerPrompt.trim(),
            clientId,
            harness: workerDefaultHarness,
            worktreeMode: 'create',
            baseRef,
          },
        );
        onNotify('已派发 1 个隔离并行 Worker。');
      }
      setWorkerTitle('');
      setWorkerPrompt('');
      await Promise.all([loadWorkers(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleSync() {
    if (!selected || !syncTargetRepoPath.trim()) {
      onNotify('请填写目标设备仓库路径。', 'error');
      return;
    }
    setBusy(true);
    try {
      const rec = await window.echora.syncWorktree({
        sourceDeviceId: selected.device.id,
        sourcePath: selected.path,
        targetDeviceId: syncTargetDeviceId,
        targetRepoPath: syncTargetRepoPath.trim(),
        strategy: syncStrategy,
        ...(syncVerifyCommand.trim() ? { verifyCommand: syncVerifyCommand.trim() } : {}),
      });
      onNotify(`同步完成 (${rec.targetCommit.slice(0, 8)} · ${rec.verifyStatus})`);
      await Promise.all([loadSelectedAux(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  const visibleSyncHistory = showAllSyncRecords || !selected
    ? syncRecords
    : syncRecords.filter(r => r.sourcePath === selected.path || r.targetPath === selected.path);

  return (
    <div className="board-content">
      <div className="board-filterbar">
        <label className="board-search-input-wrap">
          <Icon name="search" size={13} />
          <input
            type="search"
            aria-label="搜索工作树"
            placeholder="过滤分支、路径、仓库或关联卡片…"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
          />
        </label>
        <div className="board-segmented" role="radiogroup" aria-label="工作树状态筛选">
          {([
            ['all', `全部 (${scopedWorktrees.length})`],
            ['dirty', `有改动 (${scopedWorktrees.filter(w => w.dirtyFileCount > 0).length})`],
            ['running', `运行中 (${scopedWorktrees.filter(w => w.sessions.some(s => s.taskStatus === 'running' || s.taskStatus === 'queued')).length})`],
            ['retained', `已保留 (${scopedWorktrees.filter(w => w.retained).length})`],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={filter === key}
              className={filter === key ? 'selected' : ''}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {mergeCleanableWorktrees.length > 0 ? (
            <button
              type="button"
              className="board-secondary-btn"
              disabled={busy}
              onClick={() => setCleanupConfirmOpen(true)}
            >
              清理已合并 ({mergeCleanableWorktrees.length})
            </button>
          ) : null}
          <button type="button" className="board-secondary-btn" onClick={onOpenCreateWorktree}>
            <Icon name="pr-plus" size={12} />
            <span>新建工作树</span>
          </button>
        </div>
      </div>

      {cleanupConfirmOpen ? (
        <div style={{ padding: '8px 16px', background: 'color-mix(in srgb, var(--board-amber) 10%, transparent)', borderBottom: '1px solid var(--board-border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 12 }}>确认清理 {mergeCleanableWorktrees.length} 个已合并、无未提交改动且未保留的 Worktree 及分支？</span>
          <button type="button" className="board-danger-btn" disabled={busy} onClick={() => void handleBatchCleanup()}>确认清理</button>
          <button type="button" className="board-secondary-btn" onClick={() => setCleanupConfirmOpen(false)}>取消</button>
        </div>
      ) : null}

      <div className="board-split-view">
        <div className="board-split-list" role="list" aria-label="工作树列表">
          {filteredWorktrees.length === 0 ? (
            <div className="board-placeholder-lens">
              <Icon name="project-worktree" size={24} />
              <div>暂无匹配的工作树</div>
              <p>新建隔离 Worktree 或在右上角切换项目范围。</p>
            </div>
          ) : filteredWorktrees.map(wt => {
            const linked = boardItemByWorktreePath.get(wt.path);
            const active = selected?.path === wt.path;
            const runningCount = wt.sessions.filter(s => s.taskStatus === 'running' || s.taskStatus === 'queued').length;
            return (
              <button
                key={`${wt.device.id}:${wt.path}`}
                type="button"
                role="listitem"
                className={`board-split-row ${active ? 'active' : ''}`}
                onClick={() => onSelectWorktreePath(wt.path)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Icon name={wt.isMain ? 'folder' : 'project-worktree'} size={13} />
                  <strong style={{ fontSize: 12 }} className="truncate">{wt.branch ?? wt.head?.slice(0, 8) ?? 'detached'}</strong>
                  {wt.isMain ? <span className="board-pill">主树</span> : null}
                  {wt.retained ? <span className="board-pill tone-review">保留</span> : null}
                  <span className="board-pill" style={{ marginLeft: 'auto' }}>{wt.device.name}</span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--board-muted)' }} className="truncate">{wt.path}</div>
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
                  {wt.dirtyFileCount > 0 ? <span className="board-pill tone-warning">{wt.dirtyFileCount} 改动</span> : null}
                  {wt.ahead > 0 ? <span className="board-pill">↑{wt.ahead}</span> : null}
                  {wt.behind > 0 ? <span className="board-pill">↓{wt.behind}</span> : null}
                  {runningCount > 0 ? <span className="board-pill tone-warning">{runningCount} 运行中</span> : null}
                  {linked ? (
                    <span className="board-pill">
                      <BoardStatusGlyph column={linked.column} size={10} />
                      <span>{BOARD_COLUMN_LABELS[linked.column]}</span>
                    </span>
                  ) : null}
                  {linked?.githubLink?.prNumber != null ? (
                    <span className={`board-pill ${linked.githubLink.prState === 'OPEN' ? 'tone-review' : ''}`}>
                      PR #{linked.githubLink.prNumber}
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>

        <div className="board-split-detail">
          {!selected ? (
            <div className="board-placeholder-lens">
              <Icon name="project-worktree" size={24} />
              <div>选择一个工作树查看详情与代码变更</div>
            </div>
          ) : (
            <>
              <header style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <h2 style={{ margin: 0, fontSize: 16 }}>{selected.branch ?? selected.head?.slice(0, 8) ?? 'detached'}</h2>
                    <span className="board-pill">{selected.repoLabel}</span>
                    <span className="board-pill">{selected.device.name} ({selected.device.platform})</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--board-muted)', marginTop: 2 }} className="truncate">{selected.path}</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                  {selectedLinkedItem ? (
                    <button type="button" className="board-secondary-btn" onClick={() => onInspectBoardItem(selectedLinkedItem.id)}>
                      在看板检查卡片
                    </button>
                  ) : null}
                  {selected.device.id === 'local' ? (
                    <>
                      <button type="button" className="board-secondary-btn" disabled={busy} onClick={() => void handleReuseInNewSession()}>
                        在此打开新对话
                      </button>
                      <button type="button" className="board-secondary-btn" onClick={() => void window.echora.openInTerminal(selected.path)}>
                        终端打开
                      </button>
                      <button type="button" className="board-secondary-btn" onClick={() => void window.echora.revealPath(selected.path)}>
                        访达显示
                      </button>
                    </>
                  ) : null}
                  {!selected.isMain ? (
                    <>
                      <button type="button" className="board-secondary-btn" disabled={busy} onClick={() => void handleToggleRetention()}>
                        {selected.retained ? '取消保留' : '标记保留'}
                      </button>
                      <button type="button" className="board-danger-btn" disabled={busy} onClick={() => setRemoveOpen(true)}>
                        移除工作树
                      </button>
                    </>
                  ) : null}
                </div>
              </header>

              <div className="board-segmented" style={{ alignSelf: 'flex-start' }} role="tablist">
                <button type="button" role="tab" aria-selected={tab === 'changes'} className={tab === 'changes' ? 'selected' : ''} onClick={() => setTab('changes')}>
                  代码变更 ({selected.dirtyFileCount})
                </button>
                <button type="button" role="tab" aria-selected={tab === 'execution'} className={tab === 'execution' ? 'selected' : ''} onClick={() => setTab('execution')}>
                  关联会话与并行 Worker ({selected.sessions.length})
                </button>
                <button type="button" role="tab" aria-selected={tab === 'sync'} className={tab === 'sync' ? 'selected' : ''} onClick={() => setTab('sync')}>
                  跨设备同步与验证
                </button>
              </div>

              {tab === 'changes' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0 }}>
                  {parsedPaths.length > 0 ? (
                    <div className="board-section-card" style={{ gap: 6 }}>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <input
                          type="text"
                          placeholder="输入 Commit 提交信息…"
                          value={commitMessage}
                          onChange={e => setCommitMessage(e.target.value)}
                          style={{ flex: 1, minWidth: 200, padding: '6px 9px', borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }}
                        />
                        <button type="button" className="board-secondary-btn" disabled={busy || !commitMessage.trim() || selectedFiles.size === 0} onClick={() => void handleCommit(true)}>
                          仅提交已选 ({selectedFiles.size})
                        </button>
                        <button type="button" className="board-primary-btn" disabled={busy || !commitMessage.trim()} onClick={() => void handleCommit(false)}>
                          暂存全部并提交
                        </button>
                      </div>
                    </div>
                  ) : null}

                  <div className="board-property-row">
                    {!selected.isMain && selectedLinkedItem?.githubLink?.prState !== 'OPEN' ? (
                      <button type="button" className="board-secondary-btn" onClick={() => setPrOpen(v => !v)}>
                        {prOpen ? '取消创建 PR' : '创建 Pull Request'}
                      </button>
                    ) : null}
                    {!selected.isMain ? (
                      <button type="button" className="board-secondary-btn" onClick={() => setMergeOpen(true)}>
                        合并并清理
                      </button>
                    ) : null}
                  </div>

                  {prOpen ? (
                    <div className="board-section-card">
                      <h4>发起 Pull Request</h4>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 180px auto', gap: 8, alignItems: 'end' }}>
                        <label className="board-field">
                          <span>标题</span>
                          <input type="text" value={prTitle} onChange={e => setPrTitle(e.target.value)} />
                        </label>
                        <label className="board-field">
                          <span>基准分支</span>
                          <input type="text" list="wt-pr-bases" value={prBase} onChange={e => setPrBase(e.target.value)} />
                          <datalist id="wt-pr-bases">
                            {(refs?.branches ?? []).map(b => <option key={b.name} value={b.name} />)}
                          </datalist>
                        </label>
                        <label className="board-filter-checkbox" style={{ paddingBottom: 6 }}>
                          <input type="checkbox" checked={prDraft} onChange={e => setPrDraft(e.target.checked)} />
                          <span>草稿 PR</span>
                        </label>
                      </div>
                      <button type="button" className="board-primary-btn" style={{ alignSelf: 'flex-start' }} disabled={busy || !prTitle.trim() || !prBase.trim()} onClick={() => void handleCreatePr()}>
                        推送分支并创建 PR
                      </button>
                    </div>
                  ) : null}

                  <div style={{ flex: 1, minHeight: 320, border: '1px solid var(--board-border)', borderRadius: 10, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                    <UnifiedDiffViewer
                      patch={diffResult?.diff ?? ''}
                      loading={diffLoading}
                      error={diffError}
                      scopes={[
                        { id: 'uncommitted', label: '未提交' },
                        { id: 'staged', label: '已暂存' },
                        { id: 'unstaged', label: '未暂存' },
                        { id: 'base', label: '相对主分支' },
                      ]}
                      activeScope={diffScope}
                      onSelectScope={s => setDiffScope(s as WorktreeDiffScope)}
                      onRefresh={() => void loadSelectedDiff()}
                      selectable
                      selectedFiles={selectedFiles}
                      onToggleFileSelection={path => {
                        setSelectedFiles(curr => {
                          const next = new Set(curr);
                          if (next.has(path)) next.delete(path);
                          else next.add(path);
                          return next;
                        });
                      }}
                      onToggleAllFiles={paths => {
                        setSelectedFiles(curr => {
                          const allSelected = paths.length > 0 && paths.every(p => curr.has(p));
                          return allSelected ? new Set() : new Set(paths);
                        });
                      }}
                    />
                  </div>
                </div>
              ) : tab === 'execution' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div className="board-section-card">
                    <h4>绑定到此工作树的会话</h4>
                    {selected.sessions.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>暂无关联会话，可点击顶部「在此打开新对话」。</div>
                    ) : selected.sessions.map(s => (
                      <div key={s.sessionId} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <div style={{ fontSize: 12, fontWeight: 500 }} className="truncate">{s.title}</div>
                            {s.harness ? <span className="qb-harness-chip">{harnessDisplayName(s.harness)}</span> : null}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--board-muted)' }}>{s.kind} · {s.taskStatus ?? 'idle'}</div>
                        </div>
                        <button type="button" className="board-secondary-btn" onClick={() => onOpenSession(s.sessionId)}>
                          打开对话
                        </button>
                      </div>
                    ))}
                  </div>

                  <div className="board-section-card">
                    <h4>派发并行 Worker（1–16 个隔离 Worktree）</h4>
                    {!workerParentId ? (
                      <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>需要一个绑定的主会话才能派发并行 Worker。</div>
                    ) : (
                      <>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button type="button" className={workerMode === 'single' ? 'board-primary-btn' : 'board-secondary-btn'} onClick={() => setWorkerMode('single')}>
                            单个 Worker
                          </button>
                          <button type="button" className={workerMode === 'batch' ? 'board-primary-btn' : 'board-secondary-btn'} onClick={() => setWorkerMode('batch')}>
                            批量 1–16 个
                          </button>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: workerMode === 'batch' ? '1fr 1fr 100px' : '1fr 1fr', gap: 8 }}>
                          <label className="board-field">
                            <span>标题前缀（可选）</span>
                            <input type="text" value={workerTitle} onChange={e => setWorkerTitle(e.target.value)} />
                          </label>
                          <label className="board-field">
                            <span>{workerMode === 'batch' ? '默认引擎' : 'Agent 引擎'}</span>
                            <select
                              aria-label="Worker 默认 Agent 引擎"
                              value={workerDefaultHarness}
                              onChange={e => {
                                const next = isAgentHarnessId(e.target.value) ? e.target.value : 'pi';
                                setWorkerDefaultHarness(next);
                              }}
                            >
                              {HARNESS_ORDER.map(id => (
                                <option key={id} value={id}>{harnessDisplayName(id)}</option>
                              ))}
                            </select>
                          </label>
                          {workerMode === 'batch' ? (
                            <label className="board-field">
                              <span>并发数量</span>
                              <input type="number" min={1} max={16} value={workerBatchCount} onChange={e => setWorkerBatchCount(Number(e.target.value) || 2)} />
                            </label>
                          ) : null}
                        </div>
                        {workerMode === 'batch' ? (
                          <div className="wt-batch-harness-grid">
                            {Array.from({
                              length: Math.max(
                                1,
                                Math.min(
                                  16,
                                  (() => {
                                    const lines = workerPrompt.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
                                    return lines.length > 1 ? lines.length : workerBatchCount;
                                  })(),
                                ),
                              ),
                            }, (_, idx) => (
                              <label key={idx} className="board-field">
                                <span>Worker #{idx + 1}</span>
                                <select
                                  aria-label={`Worker #${idx + 1} 引擎`}
                                  value={workerHarnesses[idx] ?? workerDefaultHarness}
                                  onChange={e => {
                                    const next = isAgentHarnessId(e.target.value) ? e.target.value : workerDefaultHarness;
                                    setWorkerHarnesses(prev => {
                                      const copy = [...prev];
                                      copy[idx] = next;
                                      return copy;
                                    });
                                  }}
                                >
                                  {HARNESS_ORDER.map(id => (
                                    <option key={id} value={id}>{harnessDisplayName(id)}</option>
                                  ))}
                                </select>
                              </label>
                            ))}
                          </div>
                        ) : null}
                        <label className="board-field">
                          <span>执行指令</span>
                          <textarea rows={3} value={workerPrompt} onChange={e => setWorkerPrompt(e.target.value)} placeholder="每行一条或多条相同任务并行探索…" />
                        </label>
                        <button type="button" className="board-primary-btn" style={{ alignSelf: 'flex-start' }} disabled={busy || !workerPrompt.trim()} onClick={() => void handleSpawnWorkers()}>
                          派发并行 Worker
                        </button>
                        {workers.map(w => {
                          const wStatus = w.latestTask?.status ?? (w.running ? 'running' : 'completed');
                          return (
                            <div key={w.session.id} style={{ padding: 8, borderRadius: 8, border: '1px solid var(--board-border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <div style={{ fontSize: 12, fontWeight: 500 }} className="truncate">{w.session.title}</div>
                                  {w.session.harness ? <span className="qb-harness-chip">{harnessDisplayName(w.session.harness)}</span> : null}
                                </div>
                                <div style={{ fontSize: 11, color: 'var(--board-muted)' }}>{wStatus} · {w.worktree?.branch ?? w.session.cwd}</div>
                              </div>
                              <div style={{ display: 'flex', gap: 6 }}>
                                <button type="button" className="board-secondary-btn" onClick={() => onOpenSession(w.session.id)}>打开</button>
                                {!w.running ? (
                                  <button type="button" className="board-secondary-btn" onClick={() => void window.echora.request('POST', `/sessions/${encodeURIComponent(workerParentId)}/workers/${encodeURIComponent(w.session.id)}/collect`, { handoffToOrchestrator: true, clientId }).then(() => { onNotify('已汇总结果到主会话'); })}>
                                    汇总
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div className="board-section-card">
                    <h4>跨设备工作树同步与远端验证</h4>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <label className="board-field">
                        <span>目标设备</span>
                        <select value={syncTargetDeviceId} onChange={e => setSyncTargetDeviceId(e.target.value)}>
                          {devices.map(d => <option key={d.id} value={d.id}>{d.name} ({d.platform})</option>)}
                        </select>
                      </label>
                      <label className="board-field">
                        <span>同步策略</span>
                        <select value={syncStrategy} onChange={e => setSyncStrategy(e.target.value as WorktreeSyncStrategy)}>
                          <option value="patch">Patch 增量</option>
                          <option value="bundle">Git Bundle 完整包</option>
                        </select>
                      </label>
                    </div>
                    <label className="board-field">
                      <span>目标仓库绝对路径</span>
                      <input type="text" value={syncTargetRepoPath} onChange={e => setSyncTargetRepoPath(e.target.value)} />
                    </label>
                    <label className="board-field">
                      <span>同步后验证命令（可选）</span>
                      <input type="text" placeholder="例如：npm test" value={syncVerifyCommand} onChange={e => setSyncVerifyCommand(e.target.value)} />
                    </label>
                    <button type="button" className="board-primary-btn" style={{ alignSelf: 'flex-start' }} disabled={busy || !syncTargetRepoPath.trim()} onClick={() => void handleSync()}>
                      立即同步并验证
                    </button>
                  </div>

                  <div className="board-section-card">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <h4>同步历史记录 ({visibleSyncHistory.length})</h4>
                      <label className="board-filter-checkbox">
                        <input type="checkbox" checked={showAllSyncRecords} onChange={e => setShowAllSyncRecords(e.target.checked)} />
                        <span>显示全部工作树历史</span>
                      </label>
                    </div>
                    {visibleSyncHistory.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>当前工作树暂无跨设备同步记录。</div>
                    ) : visibleSyncHistory.map(rec => (
                      <div key={rec.id} style={{ fontSize: 12, display: 'flex', justifyContent: 'space-between', gap: 8, padding: '4px 0', borderBottom: '1px solid var(--board-border)' }}>
                        <span className="truncate">{rec.sourcePlatform} → {rec.targetPlatform} · {rec.sourcePath}</span>
                        <span>{rec.targetCommit.slice(0, 8)} · {rec.verifyStatus}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {mergeOpen && selected ? (
        <MergeAndCleanupDialog
          item={selectedLinkedItem}
          worktreePath={selected.path}
          repoPath={selected.repoRoot}
          headBranch={selected.branch}
          dirtyFileCount={selected.dirtyFileCount}
          deviceId={selectedDeviceId}
          onClose={() => setMergeOpen(false)}
          onCompleted={async () => {
            await Promise.all([onRefreshBoard(), loadSelectedDiff()]);
          }}
          onNotify={onNotify}
        />
      ) : null}

      {removeOpen && selected ? (
        <div className="board-modal-overlay" role="presentation" onPointerDown={e => { if (e.target === e.currentTarget) setRemoveOpen(false); }}>
          <section className="board-modal" style={{ width: 'min(440px, 94vw)' }} role="dialog" aria-modal="true" aria-label="移除工作树">
            <header className="board-modal-header">
              <strong>移除工作树</strong>
              <button type="button" className="board-icon-btn" onClick={() => setRemoveOpen(false)}><Icon name="close-dialog" size={14} /></button>
            </header>
            <div className="board-modal-body">
              <div style={{ fontSize: 12 }}>即将移除工作树：<code>{selected.path}</code></div>
              <label className="board-filter-checkbox">
                <input type="checkbox" checked={removeDeleteBranch} onChange={e => setRemoveDeleteBranch(e.target.checked)} />
                <span>同时删除本地分支 ({selected.branch})</span>
              </label>
              <label className="board-filter-checkbox">
                <input type="checkbox" checked={removeForce} onChange={e => setRemoveForce(e.target.checked)} />
                <span>强制移除（忽略未提交改动）</span>
              </label>
            </div>
            <footer className="board-modal-footer">
              <button type="button" className="board-secondary-btn" onClick={() => setRemoveOpen(false)}>取消</button>
              <button type="button" className="board-danger-btn" disabled={busy} onClick={() => void handleRemoveSelected()}>确认移除</button>
            </footer>
          </section>
        </div>
      ) : null}
    </div>
  );
}
