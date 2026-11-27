import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { SessionRecord } from '../src/domain.js';
import type {
  ParallelWorkerSummary,
  RemoteDeviceSummary,
  WorktreeCommitResult,
  WorktreeCreateResult,
  WorktreeDiffResult,
  WorktreeDiffScope,
  WorktreeMergeResult,
  WorktreeMergeStrategy,
  WorktreeRefsSnapshot,
  WorktreeRemoveResult,
  WorktreeSummary,
  WorktreeSyncRecord,
  WorktreeSyncStrategy,
} from '../desktop/contracts.js';
import type { SidebarProject } from './sidebar-state';
import { Icon } from './Icon';
import { changedFiles } from './workspace-diff';
import './worktrees.css';

type DetailTab = 'diff' | 'tasks' | 'sync';
type StatusFilter = 'all' | 'dirty' | 'running' | 'retained';

export interface WorktreesPageProps {
  projects: readonly SidebarProject[];
  sessions: readonly SessionRecord[];
  clientId: string;
  sidebarOpen?: boolean;
  onResizeSidebar?(event: ReactPointerEvent<HTMLDivElement>): void;
  onOpenSession(sessionId: string): void;
  onReuseWorktreeInNewSession(worktree: WorktreeSummary): Promise<void>;
  onRefreshSessions(): Promise<void>;
}

function worktreeKey(wt: WorktreeSummary): string {
  return `${wt.device.id}:${wt.path}`;
}

export function WorktreesPage({
  projects,
  sessions,
  clientId,
  sidebarOpen = true,
  onResizeSidebar,
  onOpenSession,
  onReuseWorktreeInNewSession,
  onRefreshSessions,
}: WorktreesPageProps) {
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeSummary[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [tab, setTab] = useState<DetailTab>('diff');
  const [search, setSearch] = useState('');
  const [deviceFilter, setDeviceFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  // Diff & Commit state
  const [diffScope, setDiffScope] = useState<WorktreeDiffScope>('uncommitted');
  const [diffResult, setDiffResult] = useState<WorktreeDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const detailRequestId = useRef(0);
  const [commitMessage, setCommitMessage] = useState('');
  const [stageAll, setStageAll] = useState(true);

  // Refs & Merge modal state
  const [selectedRefs, setSelectedRefs] = useState<WorktreeRefsSnapshot | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeTargetBranch, setMergeTargetBranch] = useState('');
  const [mergeStrategy, setMergeStrategy] = useState<WorktreeMergeStrategy>('merge');
  const [mergeCommitMessage, setMergeCommitMessage] = useState('');
  const [mergeRemoveAfter, setMergeRemoveAfter] = useState(false);
  const [mergeDeleteBranch, setMergeDeleteBranch] = useState(false);

  // Remove modal state
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeForce, setRemoveForce] = useState(false);
  const [removeDeleteBranch, setRemoveDeleteBranch] = useState(false);

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [createRepoPath, setCreateRepoPath] = useState('');
  const [createDeviceId, setCreateDeviceId] = useState('local');
  const [createMode, setCreateMode] = useState<'create' | 'reuse'>('create');
  const [createBaseRef, setCreateBaseRef] = useState('');
  const [createBranchName, setCreateBranchName] = useState('');
  const [createWorktreePath, setCreateWorktreePath] = useState('');
  const [createReusePath, setCreateReusePath] = useState('');
  const [createOpenChatAfter, setCreateOpenChatAfter] = useState(false);
  const [createRefs, setCreateRefs] = useState<WorktreeRefsSnapshot | null>(null);

  // Parallel worker dispatch state
  const [workerParentId, setWorkerParentId] = useState('');
  const [workerTitle, setWorkerTitle] = useState('');
  const [workerPrompt, setWorkerPrompt] = useState('');
  const [workerMode, setWorkerMode] = useState<'reuse' | 'create'>('reuse');
  const [workerBranch, setWorkerBranch] = useState('');
  const [parentWorkers, setParentWorkers] = useState<ParallelWorkerSummary[]>([]);

  // Cross-device sync state
  const [syncTargetDeviceId, setSyncTargetDeviceId] = useState('local');
  const [syncTargetRepoPath, setSyncTargetRepoPath] = useState('');
  const [syncStrategy, setSyncStrategy] = useState<WorktreeSyncStrategy>('commit');
  const [syncTargetBranch, setSyncTargetBranch] = useState('');
  const [syncVerifyCommand, setSyncVerifyCommand] = useState('');
  const [syncRecords, setSyncRecords] = useState<WorktreeSyncRecord[]>([]);

  const repoPaths = useMemo(
    () => [...new Set(projects.filter(p => p.hasSources).map(p => p.path))],
    [projects],
  );

  const orchestrators = useMemo(
    () => sessions.filter(s => s.kind === 'orchestrator'),
    [sessions],
  );

  const loadAll = useCallback(async () => {
    if (!window.echora) return;
    setLoading(true);
    setError(null);
    try {
      const [deviceList, list, records] = await Promise.all([
        window.echora.listDevices?.().catch(() => [] as RemoteDeviceSummary[]) ?? Promise.resolve([] as RemoteDeviceSummary[]),
        window.echora.listAllWorktrees
          ? window.echora.listAllWorktrees(repoPaths)
          : window.echora.request<WorktreeSummary[]>('POST', '/worktrees/list', { repoPaths }),
        window.echora.request<WorktreeSyncRecord[]>('GET', '/worktrees/sync/records?limit=50').catch(() => [] as WorktreeSyncRecord[]),
      ]);
      setDevices(deviceList);
      setWorktrees(list);
      setSyncRecords(records);
      setSelectedKey(current => {
        if (current && list.some(wt => worktreeKey(wt) === current)) return current;
        return list[0] ? worktreeKey(list[0]) : null;
      });
    } catch (cause) {
      setError(String(cause));
    } finally {
      setLoading(false);
    }
  }, [repoPaths]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const selected = useMemo(
    () => worktrees.find(wt => worktreeKey(wt) === selectedKey) ?? null,
    [worktrees, selectedKey],
  );

  useEffect(() => {
    setMergeTargetBranch('');
    setSyncTargetRepoPath('');
    setCreateReusePath('');
  }, [selectedKey]);

  const filteredWorktrees = useMemo(() => {
    const q = search.trim().toLowerCase();
    return worktrees.filter(wt => {
      if (deviceFilter !== 'all' && wt.device.id !== deviceFilter) return false;
      if (statusFilter === 'dirty' && wt.dirtyFileCount === 0) return false;
      if (statusFilter === 'retained' && !wt.retained) return false;
      if (statusFilter === 'running' && !wt.sessions.some(s => s.taskStatus === 'running' || s.taskStatus === 'queued')) return false;
      if (!q) return true;
      const hay = `${wt.repoLabel} ${wt.branch ?? ''} ${wt.path} ${wt.device.name} ${wt.device.platform}`.toLowerCase();
      return hay.includes(q);
    });
  }, [worktrees, search, deviceFilter, statusFilter]);

  const groupedWorktrees = useMemo(() => {
    const groups = new Map<string, WorktreeSummary[]>();
    for (const wt of filteredWorktrees) {
      const key = `${wt.device.id}::${wt.repoLabel}`;
      const list = groups.get(key) ?? [];
      list.push(wt);
      groups.set(key, list);
    }
    return [...groups.entries()];
  }, [filteredWorktrees]);

  // Load diff & refs when selected worktree changes
  const loadSelectedDetails = useCallback(async () => {
    const requestId = ++detailRequestId.current;
    if (!selected || !window.echora) {
      setDiffResult(null);
      setSelectedRefs(null);
      setDiffLoading(false);
      return;
    }
    const targetDevice = selected.device.id === 'local' ? undefined : selected.device.id;
    setDiffLoading(true);
    try {
      const [diff, refs] = await Promise.all([
        window.echora.request<WorktreeDiffResult>(
          'GET',
          `/worktrees/diff?${new URLSearchParams({ path: selected.path, scope: diffScope })}`,
          undefined,
          targetDevice,
        ).catch(() => null),
        window.echora.request<WorktreeRefsSnapshot>(
          'GET',
          `/worktrees/refs?${new URLSearchParams({ cwd: selected.repoRoot })}`,
          undefined,
          targetDevice,
        ).catch(() => null),
      ]);
      if (detailRequestId.current !== requestId) return;
      setDiffResult(diff);
      setSelectedRefs(refs);
      if (refs && !mergeTargetBranch) {
        const defaultTarget = refs.branches.find(b => b.name === 'main' || b.name === 'master')?.name
          ?? refs.branches.find(b => b.name !== selected.branch)?.name
          ?? '';
        setMergeTargetBranch(defaultTarget);
      }
    } finally {
      if (detailRequestId.current === requestId) setDiffLoading(false);
    }
  }, [selected, diffScope, mergeTargetBranch]);

  useEffect(() => {
    void loadSelectedDetails();
  }, [loadSelectedDetails]);

  useEffect(() => {
    if (!selected) return;
    setSyncTargetRepoPath(current => current || selected.repoRoot);
    const matchingOrch = orchestrators.find(s => s.cwd === selected.repoRoot || s.cwd === selected.path) ?? orchestrators[0];
    if (matchingOrch && !workerParentId) setWorkerParentId(matchingOrch.id);
  }, [selected, orchestrators, workerParentId]);

  // Load parallel workers for selected parent orchestrator
  const loadParentWorkers = useCallback(async () => {
    if (!workerParentId || !window.echora) {
      setParentWorkers([]);
      return;
    }
    try {
      const list = await window.echora.request<ParallelWorkerSummary[]>(
        'GET',
        `/sessions/${encodeURIComponent(workerParentId)}/workers`,
      );
      setParentWorkers(list);
    } catch {
      setParentWorkers([]);
    }
  }, [workerParentId]);

  useEffect(() => {
    if (tab === 'tasks') void loadParentWorkers();
  }, [tab, loadParentWorkers]);

  // Load refs for Create modal
  useEffect(() => {
    if (!createOpen || !createRepoPath || !window.echora) {
      setCreateRefs(null);
      return;
    }
    const targetDevice = createDeviceId === 'local' ? undefined : createDeviceId;
    void window.echora.request<WorktreeRefsSnapshot>(
      'GET',
      `/worktrees/refs?${new URLSearchParams({ cwd: createRepoPath })}`,
      undefined,
      targetDevice,
    ).then(setCreateRefs).catch(() => setCreateRefs(null));
  }, [createOpen, createRepoPath, createDeviceId]);

  const parsedDiffFiles = useMemo(() => changedFiles(diffResult?.diff ?? ''), [diffResult?.diff]);

  async function handleToggleRetention() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await window.echora.request<WorktreeSummary>(
        'PATCH',
        '/worktrees/retention',
        { path: selected.path, retained: !selected.retained },
        selected.device.id === 'local' ? undefined : selected.device.id,
      );
      setNotice(!selected.retained ? '已标记保留该工作树。' : '已取消保留标记。');
      await loadAll();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleCommit() {
    if (!selected || !commitMessage.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await window.echora.request<WorktreeCommitResult>(
        'POST',
        '/worktrees/commit',
        { path: selected.path, message: commitMessage.trim(), stageAll },
        selected.device.id === 'local' ? undefined : selected.device.id,
      );
      setCommitMessage('');
      setNotice(`已提交 ${result.committedFiles} 个文件 (${result.commitSha.slice(0, 8)}): ${result.subject}`);
      await loadAll();
      await loadSelectedDetails();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleMerge() {
    if (!selected || !mergeTargetBranch.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await window.echora.request<WorktreeMergeResult>(
        'POST',
        '/worktrees/merge',
        {
          path: selected.path,
          targetBranch: mergeTargetBranch.trim(),
          strategy: mergeStrategy,
          removeAfter: mergeRemoveAfter,
          deleteBranch: mergeRemoveAfter && mergeDeleteBranch,
          ...(mergeCommitMessage.trim() ? { commitMessage: mergeCommitMessage.trim() } : {}),
        },
        selected.device.id === 'local' ? undefined : selected.device.id,
      );
      setMergeOpen(false);
      setMergeCommitMessage('');
      setNotice(`已将 ${result.sourceBranch} 合并到 ${result.targetBranch} (${result.commitSha.slice(0, 8)})。`);
      await loadAll();
      await loadSelectedDetails();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await window.echora.request<WorktreeRemoveResult>(
        'POST',
        '/worktrees/remove',
        { path: selected.path, force: removeForce, deleteBranch: removeDeleteBranch },
        selected.device.id === 'local' ? undefined : selected.device.id,
      );
      setRemoveOpen(false);
      setRemoveForce(false);
      setRemoveDeleteBranch(false);
      setNotice(`已移除工作树 ${result.path}${result.deletedBranch ? ` 并删除分支 ${result.branch}` : ''}。`);
      await loadAll();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateWorktree() {
    if (!createRepoPath.trim()) {
      setError('请选择或输入仓库路径。');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const targetDevice = createDeviceId === 'local' ? undefined : createDeviceId;
      const created = await window.echora.request<WorktreeCreateResult>(
        'POST',
        '/worktrees',
        {
          repoPath: createRepoPath.trim(),
          mode: createMode,
          ...(createMode === 'create' ? {
            ...(createBaseRef.trim() ? { baseRef: createBaseRef.trim() } : {}),
            ...(createBranchName.trim() ? { branchName: createBranchName.trim() } : {}),
            ...(createWorktreePath.trim() ? { worktreePath: createWorktreePath.trim() } : {}),
          } : {
            reusePath: createReusePath.trim() || undefined,
          }),
        },
        targetDevice,
      );
      setCreateOpen(false);
      setCreateBranchName('');
      setCreateWorktreePath('');
      await loadAll();
      setSelectedKey(worktreeKey(created.worktree));
      setNotice(created.reused
        ? `已复用工作树：${created.worktree.path}`
        : `已创建工作树 ${created.worktree.branch ?? ''} (${created.worktree.path})`);
      if (createOpenChatAfter && created.worktree.device.id === 'local') {
        await onReuseWorktreeInNewSession(created.worktree);
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleSpawnWorker() {
    if (!selected || !workerParentId || !workerPrompt.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await window.echora.request(
        'POST',
        `/sessions/${encodeURIComponent(workerParentId)}/workers`,
        {
          title: workerTitle.trim() || undefined,
          prompt: workerPrompt.trim(),
          clientId,
          worktreeMode: workerMode,
          ...(workerMode === 'reuse'
            ? { reusePath: selected.path }
            : {
                baseRef: selected.branch ?? selected.head ?? 'HEAD',
                ...(workerBranch.trim() ? { branchName: workerBranch.trim() } : {}),
              }),
        },
      );
      setWorkerTitle('');
      setWorkerPrompt('');
      setWorkerBranch('');
      setNotice('已派发并行 Worker 到隔离工作树并开始执行。');
      await Promise.all([loadAll(), loadParentWorkers(), onRefreshSessions()]);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleCollectWorker(parentId: string, workerId: string, handoff: boolean) {
    setBusy(true);
    setError(null);
    try {
      const result = await window.echora.request<{ reportText: string }>(
        'POST',
        `/sessions/${encodeURIComponent(parentId)}/workers/${encodeURIComponent(workerId)}/collect`,
        { handoffToOrchestrator: handoff, clientId },
      );
      setNotice(handoff ? '已将并行 Worker 执行结果汇总并投递到主会话。' : `已收集结果：${result.reportText.slice(0, 120)}`);
      await onRefreshSessions();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleStopWorker(parentId: string, workerId: string) {
    setBusy(true);
    setError(null);
    try {
      await window.echora.request(
        'POST',
        `/sessions/${encodeURIComponent(parentId)}/workers/${encodeURIComponent(workerId)}/stop`,
      );
      setNotice('已请求停止该并行 Worker。');
      await Promise.all([loadParentWorkers(), onRefreshSessions()]);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleCrossDeviceSync() {
    if (!selected || !syncTargetRepoPath.trim()) {
      setError('请填写目标设备上的仓库绝对路径。');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const record = await window.echora.syncWorktree({
        sourceDeviceId: selected.device.id,
        sourcePath: selected.path,
        targetDeviceId: syncTargetDeviceId,
        targetRepoPath: syncTargetRepoPath.trim(),
        strategy: syncStrategy,
        ...(syncTargetBranch.trim() ? { targetBranch: syncTargetBranch.trim() } : {}),
        ...(syncVerifyCommand.trim() ? { verifyCommand: syncVerifyCommand.trim() } : {}),
      });
      setNotice(
        `同步完成 (${record.sourcePlatform} → ${record.targetPlatform})，`
        + `Commit ${record.targetCommit.slice(0, 8)}${record.exactCommitMatch ? ' · 同版本匹配 ✓' : ''}`
        + (record.verifyStatus !== 'none' ? ` · 验证 ${record.verifyStatus}` : ''),
      );
      await loadAll();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  const statusCounts = useMemo(() => {
    const byDevice = deviceFilter === 'all'
      ? worktrees
      : worktrees.filter(wt => wt.device.id === deviceFilter);
    return {
      all: byDevice.length,
      dirty: byDevice.filter(wt => wt.dirtyFileCount > 0).length,
      running: byDevice.filter(wt => wt.sessions.some(s => s.taskStatus === 'running' || s.taskStatus === 'queued')).length,
      retained: byDevice.filter(wt => wt.retained).length,
    };
  }, [worktrees, deviceFilter]);

  useEffect(() => {
    if (!createOpen && !mergeOpen && !removeOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (removeOpen) setRemoveOpen(false);
      else if (mergeOpen) setMergeOpen(false);
      else if (createOpen) setCreateOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [createOpen, mergeOpen, removeOpen]);

  function openCreateDialog() {
    setCreateRepoPath(selected?.repoRoot ?? repoPaths[0] ?? '');
    setCreateDeviceId(selected?.device.id ?? 'local');
    setCreateMode('create');
    setCreateBaseRef('');
    setCreateBranchName('');
    setCreateWorktreePath('');
    setCreateOpen(true);
  }

  function diffStatusClass(status: string): string {
    const code = status.trim();
    if (code === '??' || code.includes('A')) return 'is-added';
    if (code.includes('D')) return 'is-deleted';
    if (code.includes('M') || code.includes('R') || code.includes('U')) return 'is-modified';
    return '';
  }

  const selectedSyncRecordsCount = selected
    ? syncRecords.filter(r => r.sourcePath === selected.path || r.targetPath === selected.path).length
    : 0;

  return (
    <main className="worktrees-page" aria-label="Worktree 管理">
      <aside
        className="worktrees-sidebar"
        aria-label="Worktree 列表"
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
      >
        <div className="sidebar-brand">
          <div className="sidebar-brand-mode" title="工作树">
            <strong>工作树</strong>
          </div>
          <div className="sidebar-brand-actions">
            <button
              type="button"
              title="刷新工作树"
              aria-label="刷新工作树"
              disabled={loading}
              onClick={() => void loadAll()}
            >
              <Icon name="settings-refresh" />
            </button>
            <button
              type="button"
              title="新建或复用工作树"
              aria-label="新建工作树"
              onClick={openCreateDialog}
            >
              <Icon name="add" />
            </button>
          </div>
        </div>

        <div className="worktrees-sidebar-filters">
          <label className="worktrees-search">
            <Icon name="search" size={14} />
            <input
              aria-label="搜索工作树"
              placeholder="搜索分支、路径或设备…"
              value={search}
              onChange={event => setSearch(event.target.value)}
            />
            {search && (
              <button
                type="button"
                className="worktrees-search-clear"
                aria-label="清空搜索"
                onClick={() => setSearch('')}
              >
                <Icon name="pr-close" size={12} />
              </button>
            )}
          </label>
          <div className="worktrees-filter-row">
            <div className="worktrees-select-wrap">
              <select
                aria-label="按设备筛选工作树"
                value={deviceFilter}
                onChange={event => setDeviceFilter(event.target.value)}
              >
                <option value="all">全部设备 ({devices.length || 1})</option>
                {devices.map(dev => (
                  <option key={dev.id} value={dev.id}>
                    {dev.mode === 'local' ? `此计算机 (${dev.platform})` : `${dev.name} (${dev.platform})`}
                  </option>
                ))}
              </select>
              <Icon name="chevron-down" size={12} className="worktrees-select-chevron" />
            </div>
          </div>
          <div className="worktrees-status-pills" role="group" aria-label="状态筛选">
            {([
              ['all', '全部', statusCounts.all],
              ['dirty', '有改动', statusCounts.dirty],
              ['running', '运行中', statusCounts.running],
              ['retained', '已保留', statusCounts.retained],
            ] as const).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                className={statusFilter === key ? 'is-active' : ''}
                onClick={() => setStatusFilter(key)}
              >
                <span>{label}</span>
                {count > 0 && <span className="worktrees-pill-count">{count}</span>}
              </button>
            ))}
          </div>
        </div>

        <div className="worktrees-list-scroll">
          {loading && worktrees.length === 0 ? (
            <div className="worktrees-empty">正在扫描 Git Worktree…</div>
          ) : groupedWorktrees.length === 0 ? (
            <div className="worktrees-empty">
              <p>未找到匹配的 Worktree。</p>
              <button
                type="button"
                className="wt-btn is-primary"
                onClick={openCreateDialog}
              >
                新建工作树
              </button>
            </div>
          ) : (
            groupedWorktrees.map(([groupKey, items]) => (
              <div className="worktrees-repo-group" key={groupKey}>
                <div className="worktrees-repo-heading">
                  <span>{items[0]!.repoLabel}</span>
                  <span>{items[0]!.device.mode === 'local' ? '本机' : items[0]!.device.name}</span>
                </div>
                {items.map(wt => {
                  const key = worktreeKey(wt);
                  const active = key === selectedKey;
                  const hasRunning = wt.sessions.some(s => s.taskStatus === 'running' || s.taskStatus === 'queued');
                  return (
                    <button
                      type="button"
                      key={key}
                      className={`worktrees-item ${active ? 'is-selected' : ''}`}
                      onClick={() => setSelectedKey(key)}
                    >
                      <div className="worktrees-item-top">
                        <Icon name="home-worktree" size={14} />
                        <span className="worktrees-item-branch">
                          {wt.branch ?? wt.head?.slice(0, 8) ?? 'detached'}
                        </span>
                        {wt.isMain && <span className="wt-badge is-main">主</span>}
                        {wt.retained && <span className="wt-badge is-retained">保留</span>}
                      </div>
                      <div className="worktrees-item-path" title={wt.path}>{wt.path}</div>
                      <div className="worktrees-item-meta">
                        <span className="wt-badge">{wt.device.platform}</span>
                        {wt.dirtyFileCount > 0 && (
                          <span className="wt-badge is-dirty">{wt.dirtyFileCount} 改动</span>
                        )}
                        {(wt.ahead > 0 || wt.behind > 0) && (
                          <span>↑{wt.ahead} ↓{wt.behind}</span>
                        )}
                        {wt.sessions.length > 0 && (
                          <span className={`wt-badge ${hasRunning ? 'is-running' : ''}`}>
                            {wt.sessions.length} 会话
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </aside>

      <div className="resize-handle worktrees-resize-handle" onPointerDown={onResizeSidebar} />

      <section className="worktrees-main" aria-label="Worktree 详情">
        <div className="worktrees-topbar">
          {selected ? (
            <div className="worktrees-tabs" role="tablist" aria-label="Worktree 详情标签">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'diff'}
                className={tab === 'diff' ? 'is-active' : ''}
                onClick={() => setTab('diff')}
              >
                <span>变更与提交</span>
                <span className="worktrees-tab-count">{selected.dirtyFileCount}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'tasks'}
                className={tab === 'tasks' ? 'is-active' : ''}
                onClick={() => setTab('tasks')}
              >
                <span>关联任务与并行 Worker</span>
                <span className="worktrees-tab-count">{selected.sessions.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'sync'}
                className={tab === 'sync' ? 'is-active' : ''}
                onClick={() => setTab('sync')}
              >
                <span>跨设备同步与验证</span>
                <span className="worktrees-tab-count">{selectedSyncRecordsCount}</span>
              </button>
            </div>
          ) : (
            <h1 className="worktrees-topbar-title">工作树</h1>
          )}

          <div className="worktrees-topbar-actions">
            {!sidebarOpen && (
              <>
                <button
                  type="button"
                  className="worktrees-icon-btn"
                  title="刷新工作树"
                  aria-label="刷新工作树"
                  disabled={loading}
                  onClick={() => void loadAll()}
                >
                  <Icon name="settings-refresh" size={16} />
                </button>
                <button
                  type="button"
                  className="worktrees-icon-btn"
                  title="新建或复用工作树"
                  aria-label="新建工作树"
                  onClick={openCreateDialog}
                >
                  <Icon name="add" size={16} />
                </button>
              </>
            )}
            {selected && selected.device.id === 'local' ? (
              <button
                type="button"
                className="wt-btn is-primary is-topbar"
                disabled={busy}
                onClick={() => void onReuseWorktreeInNewSession(selected)}
              >
                <Icon name="sidebar-new-chat" size={14} />
                <span>复用新建会话</span>
              </button>
            ) : !selected ? (
              <button
                type="button"
                className="wt-btn is-primary is-topbar"
                onClick={openCreateDialog}
              >
                <Icon name="add" size={14} />
                <span>新建工作树</span>
              </button>
            ) : null}
          </div>
        </div>

        {!selected ? (
          <div className="worktrees-empty">
            <Icon name="home-worktree" size={32} />
            <h2>选择或创建一个 Worktree</h2>
            <p>统一管理多设备 Worktree、审查改动、提交合并、派发并行 Worker 与跨平台同步验证。</p>
            <button
              type="button"
              className="wt-btn is-primary"
              onClick={openCreateDialog}
            >
              + 新建工作树
            </button>
          </div>
        ) : (
          <div className="worktrees-scroll">
            <div className="worktrees-content">
              <header className="worktrees-detail-header">
                <div className="worktrees-detail-title-row">
                  <div className="worktrees-detail-title">
                    <h1>
                      <Icon name="home-branch" size={18} />
                      <span>{selected.branch ?? '(detached HEAD)'}</span>
                      {selected.isMain && <span className="wt-badge is-main">主工作区</span>}
                      {selected.retained && <span className="wt-badge is-retained">已保留</span>}
                      {selected.dirtyFileCount > 0 && (
                        <span className="wt-badge is-dirty">{selected.dirtyFileCount} 处未提交改动</span>
                      )}
                    </h1>
                    <div className="worktrees-detail-subtitle">
                      <span>设备：{selected.device.name} ({selected.device.platform} · {selected.device.mode === 'local' ? '本机' : '远端'})</span>
                      {selected.head && <span>HEAD: <code>{selected.head.slice(0, 8)}</code> {selected.headSubject ?? ''}</span>}
                      {selected.baseRef && <span>基准：{selected.baseRef} (↑{selected.ahead} ↓{selected.behind})</span>}
                    </div>
                  </div>
                  <div className="worktrees-action-bar">
                    <button
                      type="button"
                      className="wt-btn"
                      disabled={busy}
                      onClick={() => void handleToggleRetention()}
                    >
                      {selected.retained ? '取消保留' : '保留'}
                    </button>
                    <button
                      type="button"
                      className="wt-btn"
                      disabled={busy || !selected.branch}
                      onClick={() => setMergeOpen(true)}
                    >
                      <Icon name="pr-merge" size={14} />
                      <span>合并分支…</span>
                    </button>
                    <button
                      type="button"
                      className="wt-btn"
                      disabled={busy}
                      onClick={() => setTab('sync')}
                    >
                      <Icon name="env-cloud-sync" size={14} />
                      <span>跨设备同步</span>
                    </button>
                    <button
                      type="button"
                      className="wt-btn is-danger"
                      disabled={busy || selected.isMain}
                      title={selected.isMain ? '主仓库工作区不可移除' : '移除此工作树'}
                      onClick={() => setRemoveOpen(true)}
                    >
                      移除…
                    </button>
                  </div>
                </div>

                <div className="worktrees-detail-path-bar">
                  <code title={selected.path}>{selected.path}</code>
                  <button
                    type="button"
                    className="wt-btn is-compact"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(selected.path);
                        setCopiedPath(true);
                        window.setTimeout(() => setCopiedPath(false), 1800);
                      } catch (cause) {
                        setError(String(cause));
                      }
                    }}
                  >
                    <Icon name={copiedPath ? 'check' : 'pr-copy-path'} size={13} />
                    <span>{copiedPath ? '已复制' : '复制路径'}</span>
                  </button>
                  {selected.device.id === 'local' && (
                    <>
                      <button
                        type="button"
                        className="wt-btn is-compact"
                        onClick={() => void window.echora.revealPath(selected.path)}
                      >
                        <Icon name="folder" size={13} />
                        <span>在 Finder 中显示</span>
                      </button>
                      <button
                        type="button"
                        className="wt-btn is-compact"
                        onClick={() => void window.echora.openInTerminal(selected.path)}
                      >
                        <Icon name="panel-terminal" size={13} />
                        <span>终端打开</span>
                      </button>
                    </>
                  )}
                </div>
              </header>

              {error && (
                <div className="worktrees-error" role="alert">
                  <span>{error}</span>
                  <button type="button" className="worktrees-banner-dismiss" onClick={() => setError(null)}>
                    关闭
                  </button>
                </div>
              )}
              {notice && (
                <div className="worktrees-notice" role="status">
                  <span>{notice}</span>
                  <button type="button" className="worktrees-banner-dismiss" onClick={() => setNotice(null)}>
                    关闭
                  </button>
                </div>
              )}

              {tab === 'diff' && (
                <>
                  <div className="worktrees-panel-card">
                    <div className="worktrees-diff-toolbar">
                      <div className="worktrees-scope-tabs" role="group" aria-label="Diff 范围">
                        {([
                          ['uncommitted', '未提交'],
                          ['unstaged', '未暂存'],
                          ['staged', '已暂存'],
                          ['base', `相对基准 (${selected.baseRef ?? 'HEAD'})`],
                        ] as const).map(([scopeKey, label]) => (
                          <button
                            key={scopeKey}
                            type="button"
                            className={diffScope === scopeKey ? 'is-active' : ''}
                            onClick={() => setDiffScope(scopeKey)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="wt-btn is-compact"
                        disabled={diffLoading}
                        onClick={() => void loadSelectedDetails()}
                      >
                        <Icon name="settings-refresh" size={13} />
                        <span>{diffLoading ? '刷新中…' : '刷新 Diff'}</span>
                      </button>
                    </div>

                    {selected.changes.length > 0 && (
                      <div className="worktrees-diff-files" aria-label="变更文件列表">
                        {selected.changes.map(entry => (
                          <span className="worktrees-diff-file-chip" key={entry.path} title={`${entry.status} ${entry.path}`}>
                            <strong className={`worktrees-diff-status ${diffStatusClass(entry.status)}`}>{entry.status}</strong>
                            <span>{entry.path}</span>
                          </span>
                        ))}
                      </div>
                    )}

                    {diffLoading ? (
                      <div className="worktrees-empty">正在加载 Diff…</div>
                    ) : parsedDiffFiles.length === 0 ? (
                      <div className="worktrees-empty">
                        {selected.untrackedCount > 0
                          ? `工作区包含 ${selected.untrackedCount} 个未跟踪新文件，提交时将一并暂存。`
                          : '当前范围内无已跟踪文件改动。'}
                      </div>
                    ) : (
                      <div className="worktrees-diff-code" aria-label="代码差异视图">
                        {parsedDiffFiles.map(file => (
                          <div className="worktrees-diff-file-block" key={file.path}>
                            <div className="worktrees-diff-file-heading">
                              <span>{file.path}</span>
                              <span className="worktrees-diff-stat-add">+{file.additions}</span>
                              <span className="worktrees-diff-stat-del">-{file.deletions}</span>
                            </div>
                            {file.lines.map((line, index) => (
                              <div
                                key={index}
                                className={`worktrees-diff-line ${
                                  line.startsWith('@@')
                                    ? 'is-hunk'
                                    : line.startsWith('+')
                                      ? 'is-add'
                                      : line.startsWith('-')
                                        ? 'is-del'
                                        : ''
                                }`}
                              >
                                {line || ' '}
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="worktrees-panel-card">
                    <h3>提交当前工作树改动</h3>
                    <div className="worktrees-field">
                      <span>提交说明 (Commit Message)</span>
                      <textarea
                        rows={3}
                        aria-label="Commit Message"
                        placeholder="输入提交信息，例如：feat: complete worktree feature"
                        value={commitMessage}
                        onChange={event => setCommitMessage(event.target.value)}
                      />
                    </div>
                    <div className="worktrees-card-footer">
                      <label className="worktrees-checkbox-label">
                        <input
                          type="checkbox"
                          checked={stageAll}
                          onChange={event => setStageAll(event.target.checked)}
                        />
                        <span>自动暂存全部改动与新文件 (<code>git add -A</code>)</span>
                      </label>
                      <button
                        type="button"
                        className="wt-btn is-primary"
                        disabled={busy || !commitMessage.trim() || selected.dirtyFileCount === 0}
                        onClick={() => void handleCommit()}
                      >
                        提交改动
                      </button>
                    </div>
                  </div>
                </>
              )}

              {tab === 'tasks' && (
                <>
                  <div className="worktrees-panel-card">
                    <h3>关联会话与任务 ({selected.sessions.length})</h3>
                    {selected.sessions.length === 0 ? (
                      <div className="worktrees-empty">暂无会话或任务绑定到该工作树。</div>
                    ) : (
                      selected.sessions.map(link => (
                        <div className="worktrees-session-row" key={link.sessionId}>
                          <div className="worktrees-session-info">
                            <div className="worktrees-session-title-row">
                              <strong>{link.title}</strong>
                              <span className="wt-badge">
                                {link.kind === 'worker' ? '并行 Worker' : link.kind === 'side_chat' ? '侧边聊天' : '主会话'}
                              </span>
                              {link.taskStatus && (
                                <span className={`wt-badge ${link.taskStatus === 'running' || link.taskStatus === 'queued' ? 'is-running' : link.taskStatus === 'completed' ? 'is-passed' : 'is-failed'}`}>
                                  {link.taskStatus}
                                </span>
                              )}
                            </div>
                            {link.taskTitle && (
                              <span className="worktrees-session-meta">{link.taskTitle}</span>
                            )}
                          </div>
                          <div className="worktrees-session-actions">
                            <button
                              type="button"
                              className="wt-btn is-compact"
                              onClick={() => onOpenSession(link.sessionId)}
                            >
                              打开会话
                            </button>
                            {link.kind === 'worker' && link.parentSessionId && (
                              <>
                                {(link.taskStatus === 'running' || link.taskStatus === 'queued') && (
                                  <button
                                    type="button"
                                    className="wt-btn is-compact is-danger"
                                    disabled={busy}
                                    onClick={() => void handleStopWorker(link.parentSessionId!, link.sessionId)}
                                  >
                                    停止
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="wt-btn is-compact"
                                  disabled={busy}
                                  onClick={() => void handleCollectWorker(link.parentSessionId!, link.sessionId, true)}
                                >
                                  汇总到主会话
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {selected.device.id === 'local' && (
                    <div className="worktrees-panel-card">
                      <h3>派发并行 Worker（多任务 Worktree 协同）</h3>
                      <div className="worktrees-form-grid">
                        <label>
                          <span>所属 Orchestrator 主会话</span>
                          <select
                            aria-label="选择主会话"
                            value={workerParentId}
                            onChange={event => setWorkerParentId(event.target.value)}
                          >
                            {orchestrators.length === 0 && <option value="">请先创建一个主会话</option>}
                            {orchestrators.map(orch => (
                              <option key={orch.id} value={orch.id}>{orch.title} ({orch.cwd})</option>
                            ))}
                          </select>
                        </label>
                        <label>
                          <span>Worker 工作树绑定模式</span>
                          <select
                            aria-label="Worker 绑定模式"
                            value={workerMode}
                            onChange={event => setWorkerMode(event.target.value as 'reuse' | 'create')}
                          >
                            <option value="reuse">绑定到当前 Worktree ({selected.branch ?? 'detached'})</option>
                            <option value="create">基于当前分支新建隔离 Worktree</option>
                          </select>
                        </label>
                        <label>
                          <span>Worker 名称（可选）</span>
                          <input
                            type="text"
                            placeholder="例如：API 单元测试 Worker"
                            value={workerTitle}
                            onChange={event => setWorkerTitle(event.target.value)}
                          />
                        </label>
                        {workerMode === 'create' && (
                          <label>
                            <span>新分支名（可选）</span>
                            <input
                              type="text"
                              placeholder="留空自动生成"
                              value={workerBranch}
                              onChange={event => setWorkerBranch(event.target.value)}
                            />
                          </label>
                        )}
                        <label className="worktrees-form-full">
                          <span>Worker 任务指令</span>
                          <textarea
                            rows={3}
                            aria-label="Worker 任务指令"
                            placeholder="描述需要该并行 Worker 在独立 Worktree 中执行的任务…"
                            value={workerPrompt}
                            onChange={event => setWorkerPrompt(event.target.value)}
                          />
                        </label>
                      </div>
                      <div className="worktrees-card-footer is-end">
                        <button
                          type="button"
                          className="wt-btn is-primary"
                          disabled={busy || !workerParentId || !workerPrompt.trim()}
                          onClick={() => void handleSpawnWorker()}
                        >
                          启动并行 Worker
                        </button>
                      </div>

                      {parentWorkers.length > 0 && (
                        <div className="worktrees-workers-sublist">
                          <span className="worktrees-workers-sublist-title">
                            当前主会话下全部并行 Worker ({parentWorkers.length})
                          </span>
                          {parentWorkers.map(item => (
                            <div className="worktrees-session-row" key={item.session.id}>
                              <div className="worktrees-session-info">
                                <div className="worktrees-session-title-row">
                                  <strong>{item.session.title}</strong>
                                  <span className="wt-badge">{item.worktree?.branch ?? item.session.cwd}</span>
                                  <span className={`wt-badge ${item.running ? 'is-running' : item.latestTask?.status === 'completed' ? 'is-passed' : ''}`}>
                                    {item.latestTask?.status ?? 'idle'}
                                  </span>
                                </div>
                                {item.summary && (
                                  <span className="worktrees-session-meta">{item.summary}</span>
                                )}
                              </div>
                              <div className="worktrees-session-actions">
                                <button
                                  type="button"
                                  className="wt-btn is-compact"
                                  onClick={() => onOpenSession(item.session.id)}
                                >
                                  查看
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {tab === 'sync' && (
                <>
                  <div className="worktrees-panel-card">
                    <h3>跨设备同步与同版本跨平台验证</h3>
                    <div className="worktrees-form-grid">
                      <label>
                        <span>目标执行设备</span>
                        <select
                          aria-label="目标设备"
                          value={syncTargetDeviceId}
                          onChange={event => {
                            const nextId = event.target.value;
                            setSyncTargetDeviceId(nextId);
                            const dev = devices.find(d => d.id === nextId);
                            const defaultRemotePath = dev?.repoRoots?.default;
                            if (defaultRemotePath) setSyncTargetRepoPath(defaultRemotePath);
                          }}
                        >
                          {devices.map(dev => (
                            <option key={dev.id} value={dev.id}>
                              {dev.mode === 'local' ? `此计算机 (${dev.platform})` : `${dev.name} (${dev.platform}${dev.connected ? '' : ' · 离线'})`}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        <span>同步方式</span>
                        <select
                          aria-label="同步方式"
                          value={syncStrategy}
                          onChange={event => setSyncStrategy(event.target.value as WorktreeSyncStrategy)}
                        >
                          <option value="commit">Git Commit Bundle（精确同步同版本 SHA）</option>
                          <option value="patch">Git Patch（同步未提交工作区补丁与新文件）</option>
                        </select>
                      </label>
                      <label className="worktrees-form-full">
                        <span>目标设备仓库路径</span>
                        <input
                          type="text"
                          aria-label="目标仓库路径"
                          placeholder="/path/to/repo on target device"
                          value={syncTargetRepoPath}
                          onChange={event => setSyncTargetRepoPath(event.target.value)}
                        />
                      </label>
                      <label>
                        <span>目标分支名（可选）</span>
                        <input
                          type="text"
                          placeholder="留空自动生成 echora/sync-..."
                          value={syncTargetBranch}
                          onChange={event => setSyncTargetBranch(event.target.value)}
                        />
                      </label>
                      <label>
                        <span>同步后跨平台验证命令（可选）</span>
                        <input
                          type="text"
                          aria-label="验证命令"
                          placeholder="例如：npm test 或 cargo check"
                          value={syncVerifyCommand}
                          onChange={event => setSyncVerifyCommand(event.target.value)}
                        />
                      </label>
                    </div>
                    <div className="worktrees-card-footer is-end">
                      <button
                        type="button"
                        className="wt-btn is-primary"
                        disabled={busy || !syncTargetRepoPath.trim()}
                        onClick={() => void handleCrossDeviceSync()}
                      >
                        {syncVerifyCommand.trim() ? '同步并执行跨平台验证' : '同步到目标设备'}
                      </button>
                    </div>
                  </div>

                  <div className="worktrees-panel-card">
                    <h3>同步与跨平台验证记录</h3>
                    {syncRecords.length === 0 ? (
                      <div className="worktrees-empty">暂无跨设备同步或验证记录。</div>
                    ) : (
                      syncRecords.map(rec => (
                        <div className="worktrees-sync-record" key={rec.id}>
                          <div className="worktrees-sync-record-head">
                            <div className="worktrees-sync-record-badges">
                              <strong>{rec.sourceDeviceName} ({rec.sourcePlatform}) → {rec.targetDeviceName} ({rec.targetPlatform})</strong>
                              <span className="wt-badge">{rec.strategy === 'commit' ? 'Commit' : 'Patch'}</span>
                              <span className={`wt-badge ${rec.exactCommitMatch ? 'is-passed' : ''}`}>
                                {rec.targetCommit.slice(0, 8)}{rec.exactCommitMatch ? ' · 同版本 ✓' : ''}
                              </span>
                              {rec.verifyStatus !== 'none' && (
                                <span className={`wt-badge ${rec.verifyStatus === 'passed' ? 'is-passed' : 'is-failed'}`}>
                                  验证：{rec.verifyStatus} (exit={rec.verifyExitCode ?? '-'})
                                </span>
                              )}
                            </div>
                            <span className="worktrees-sync-record-time">{new Date(rec.createdAt).toLocaleString()}</span>
                          </div>
                          <div className="worktrees-sync-record-meta">
                            目标工作树：<code>{rec.targetPath}</code>{rec.targetBranch ? ` (${rec.targetBranch})` : ''}
                            {rec.verifyCommand ? ` · 命令：${rec.verifyCommand}` : ''}
                          </div>
                          {(rec.verifyStdout || rec.verifyStderr || rec.error) && (
                            <pre className="worktrees-sync-log">
                              {[rec.verifyStdout, rec.verifyStderr, rec.error].filter(Boolean).join('\n')}
                            </pre>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </section>

      {createOpen && (
        <div className="worktrees-modal-overlay" onPointerDown={e => { if (e.target === e.currentTarget) setCreateOpen(false); }}>
          <div className="worktrees-modal" role="dialog" aria-modal="true" aria-label="新建或复用 Worktree">
            <h2>新建或复用 Worktree</h2>
            <div className="worktrees-form-grid">
              <label>
                <span>运行设备</span>
                <select value={createDeviceId} onChange={e => setCreateDeviceId(e.target.value)}>
                  {devices.length > 0 ? devices.map(dev => (
                    <option key={dev.id} value={dev.id}>
                      {dev.mode === 'local' ? `此计算机 (${dev.name})` : `${dev.name} (${dev.platform})`}
                    </option>
                  )) : <option value="local">此计算机 (local)</option>}
                </select>
              </label>
              <label>
                <span>创建模式</span>
                <select value={createMode} onChange={e => setCreateMode(e.target.value as 'create' | 'reuse')}>
                  <option value="create">新建隔离 Worktree</option>
                  <option value="reuse">复用已有 Worktree</option>
                </select>
              </label>
              <label className="worktrees-form-full">
                <span>Git 仓库路径</span>
                <input
                  type="text"
                  list="wt-create-repos"
                  placeholder="/path/to/git/repo"
                  value={createRepoPath}
                  onChange={e => setCreateRepoPath(e.target.value)}
                />
                <datalist id="wt-create-repos">
                  {repoPaths.map(path => <option key={path} value={path} />)}
                </datalist>
              </label>
              {createMode === 'reuse' ? (
                <label className="worktrees-form-full">
                  <span>选择已有 Worktree</span>
                  <select value={createReusePath} onChange={e => setCreateReusePath(e.target.value)}>
                    <option value="">请选择…</option>
                    {worktrees
                      .filter(w => w.device.id === createDeviceId)
                      .map(w => (
                        <option key={w.path} value={w.path}>
                          {w.branch ?? w.head?.slice(0, 8)} — {w.path}
                        </option>
                      ))}
                  </select>
                </label>
              ) : (
                <>
                  <label>
                    <span>基准分支或 Commit SHA</span>
                    <input
                      type="text"
                      list="wt-create-refs"
                      placeholder={createRefs?.currentBranch ?? 'HEAD'}
                      value={createBaseRef}
                      onChange={e => setCreateBaseRef(e.target.value)}
                    />
                    <datalist id="wt-create-refs">
                      {(createRefs?.branches ?? []).map(b => <option key={`cb:${b.name}`} value={b.name}>{b.name} ({b.commit})</option>)}
                      {(createRefs?.commits ?? []).slice(0, 12).map(c => <option key={`cc:${c.commit}`} value={c.commit.slice(0, 12)}>{c.name} {c.subject ?? ''}</option>)}
                    </datalist>
                  </label>
                  <label>
                    <span>自定义分支名（可选）</span>
                    <input
                      type="text"
                      placeholder="留空按设备前缀自动生成"
                      value={createBranchName}
                      onChange={e => setCreateBranchName(e.target.value)}
                    />
                  </label>
                  <label className="worktrees-form-full">
                    <span>完整 Worktree 目录（可选）</span>
                    <div className="tasks-worktree-path-input">
                      <input
                        type="text"
                        placeholder={devices.find(d => d.id === createDeviceId)?.defaultWorktreeRoot ?? '使用设备默认根目录'}
                        value={createWorktreePath}
                        onChange={e => setCreateWorktreePath(e.target.value)}
                      />
                      {createDeviceId === 'local' && (
                        <button
                          type="button"
                          onClick={async () => {
                            const picked = await window.echora.chooseDirectory();
                            if (picked) setCreateWorktreePath(picked);
                          }}
                        >
                          浏览
                        </button>
                      )}
                    </div>
                  </label>
                </>
              )}
            </div>
            <label className="worktrees-checkbox-label">
              <input
                type="checkbox"
                checked={createOpenChatAfter}
                onChange={e => setCreateOpenChatAfter(e.target.checked)}
              />
              <span>创建/复用后立即新建会话</span>
            </label>
            <div className="worktrees-modal-actions">
              <button type="button" className="wt-btn" onClick={() => setCreateOpen(false)}>取消</button>
              <button
                type="button"
                className="wt-btn is-primary"
                disabled={busy || !createRepoPath.trim()}
                onClick={() => void handleCreateWorktree()}
              >
                {busy ? '处理中…' : createMode === 'reuse' ? '复用工作树' : '创建工作树'}
              </button>
            </div>
          </div>
        </div>
      )}

      {mergeOpen && selected && (
        <div className="worktrees-modal-overlay" onPointerDown={e => { if (e.target === e.currentTarget) setMergeOpen(false); }}>
          <div className="worktrees-modal" role="dialog" aria-modal="true" aria-label="合并 Worktree 分支">
            <h2>合并分支 {selected.branch}</h2>
            <div className="worktrees-form-grid">
              <label>
                <span>目标分支</span>
                <select value={mergeTargetBranch} onChange={e => setMergeTargetBranch(e.target.value)}>
                  {(selectedRefs?.branches ?? [])
                    .filter(b => b.name !== selected.branch)
                    .map(b => <option key={b.name} value={b.name}>{b.name}</option>)}
                </select>
              </label>
              <label>
                <span>合并策略</span>
                <select value={mergeStrategy} onChange={e => setMergeStrategy(e.target.value as WorktreeMergeStrategy)}>
                  <option value="merge">Merge Commit (--no-ff)</option>
                  <option value="squash">Squash Merge</option>
                  <option value="rebase">Rebase & Fast-Forward</option>
                  <option value="ff-only">Fast-Forward Only</option>
                </select>
              </label>
              <label className="worktrees-form-full">
                <span>合并提交说明（可选）</span>
                <input
                  type="text"
                  placeholder={`Merge branch '${selected.branch}' into ${mergeTargetBranch}`}
                  value={mergeCommitMessage}
                  onChange={e => setMergeCommitMessage(e.target.value)}
                />
              </label>
            </div>
            {!selected.isMain && (
              <div className="worktrees-checkbox-stack">
                <label className="worktrees-checkbox-label">
                  <input type="checkbox" checked={mergeRemoveAfter} onChange={e => setMergeRemoveAfter(e.target.checked)} />
                  <span>合并成功后移除该 Worktree 目录</span>
                </label>
                <label className="worktrees-checkbox-label">
                  <input
                    type="checkbox"
                    checked={mergeDeleteBranch}
                    disabled={!mergeRemoveAfter}
                    onChange={e => setMergeDeleteBranch(e.target.checked)}
                  />
                  <span>同时删除源分支 <code>{selected.branch}</code></span>
                </label>
              </div>
            )}
            <div className="worktrees-modal-actions">
              <button type="button" className="wt-btn" onClick={() => setMergeOpen(false)}>取消</button>
              <button
                type="button"
                className="wt-btn is-primary"
                disabled={busy || !mergeTargetBranch.trim()}
                onClick={() => void handleMerge()}
              >
                {busy ? '合并中…' : '确认合并'}
              </button>
            </div>
          </div>
        </div>
      )}

      {removeOpen && selected && (
        <div className="worktrees-modal-overlay" onPointerDown={e => { if (e.target === e.currentTarget) setRemoveOpen(false); }}>
          <div className="worktrees-modal" role="dialog" aria-modal="true" aria-label="移除 Worktree">
            <h2>移除工作树</h2>
            <p className="worktrees-modal-desc">
              确定要移除工作树 <code>{selected.path}</code>（分支 <code>{selected.branch ?? 'detached'}</code>）吗？
            </p>
            {(selected.dirtyFileCount > 0 || selected.retained) && (
              <div className="worktrees-error">
                <span>
                  {selected.retained ? '此工作树已标记为“保留”。' : ''}
                  {selected.dirtyFileCount > 0 ? ` 当前仍有 ${selected.dirtyFileCount} 个未提交改动。` : ''}
                  如需强制移除，请勾选下方“强制移除”。
                </span>
              </div>
            )}
            <div className="worktrees-checkbox-stack">
              <label className="worktrees-checkbox-label">
                <input type="checkbox" checked={removeForce} onChange={e => setRemoveForce(e.target.checked)} />
                <span>强制移除（忽略未提交改动或保留标记）</span>
              </label>
              {selected.branch && (
                <label className="worktrees-checkbox-label">
                  <input type="checkbox" checked={removeDeleteBranch} onChange={e => setRemoveDeleteBranch(e.target.checked)} />
                  <span>同时删除分支 <code>{selected.branch}</code></span>
                </label>
              )}
            </div>
            <div className="worktrees-modal-actions">
              <button type="button" className="wt-btn" onClick={() => setRemoveOpen(false)}>取消</button>
              <button
                type="button"
                className="wt-btn is-danger"
                disabled={busy}
                onClick={() => void handleRemove()}
              >
                {busy ? '移除中…' : '确认移除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
