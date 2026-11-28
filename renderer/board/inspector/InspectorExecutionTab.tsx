import { useCallback, useEffect, useState } from 'react';
import type {
  BoardItemSnapshot,
  ParallelWorkerSummary,
  RemoteDeviceSummary,
  WorktreeSyncRecord,
  WorktreeSyncStrategy,
} from '../../../desktop/contracts.js';

export function InspectorExecutionTab({
  item,
  devices,
  clientId,
  onOpenSession,
  onRefreshBoard,
  onNotify,
}: {
  item: BoardItemSnapshot;
  devices: readonly RemoteDeviceSummary[];
  clientId: string;
  onOpenSession(sessionId: string): void;
  onRefreshBoard(): Promise<void>;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const [workers, setWorkers] = useState<ParallelWorkerSummary[]>([]);
  const [workerMode, setWorkerMode] = useState<'single' | 'batch'>('single');
  const [workerTitle, setWorkerTitle] = useState('');
  const [workerPrompt, setWorkerPrompt] = useState('');
  const [batchCount, setBatchCount] = useState(2);
  const [spawning, setSpawning] = useState(false);

  const [syncTargetDeviceId, setSyncTargetDeviceId] = useState<string>(
    devices.find(d => d.id !== (item.worktree?.device.id ?? 'local'))?.id ?? 'local',
  );
  const [syncTargetRepoPath, setSyncTargetRepoPath] = useState(item.worktree?.repoRoot ?? '');
  const [syncStrategy, setSyncStrategy] = useState<WorktreeSyncStrategy>('patch');
  const [syncVerifyCommand, setSyncVerifyCommand] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncHistory, setSyncHistory] = useState<WorktreeSyncRecord[]>([]);

  const worktreePath = item.worktree?.path ?? null;

  const loadWorkers = useCallback(async () => {
    if (!item.sessionId || !window.echora?.request) {
      setWorkers([]);
      return;
    }
    try {
      const list = await window.echora.request<ParallelWorkerSummary[]>(
        'GET',
        `/sessions/${encodeURIComponent(item.sessionId)}/workers`,
      );
      setWorkers(list);
    } catch {
      setWorkers([]);
    }
  }, [item.sessionId]);

  const loadSyncHistory = useCallback(async () => {
    if (!worktreePath || !window.echora?.request) {
      setSyncHistory([]);
      return;
    }
    try {
      const records = await window.echora.request<WorktreeSyncRecord[]>(
        'GET',
        `/worktrees/sync/records?${new URLSearchParams({ sourcePath: worktreePath, limit: '40' })}`,
      );
      setSyncHistory(records);
    } catch {
      setSyncHistory([]);
    }
  }, [worktreePath]);

  useEffect(() => {
    void loadWorkers();
    void loadSyncHistory();
  }, [loadWorkers, loadSyncHistory]);

  async function handleSpawnWorkers() {
    if (!item.sessionId || !workerPrompt.trim()) return;
    setSpawning(true);
    try {
      const prompts = workerMode === 'single'
        ? [workerPrompt.trim()]
        : (() => {
            const lines = workerPrompt.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            const count = Math.max(1, Math.min(16, lines.length > 1 ? lines.length : batchCount));
            return Array.from({ length: count }, (_, idx) => lines[idx] ?? `${workerPrompt.trim()} (Worker #${idx + 1})`);
          })();

      for (let i = 0; i < prompts.length; i += 1) {
        await window.echora.request(
          'POST',
          `/sessions/${encodeURIComponent(item.sessionId)}/workers`,
          {
            title: workerTitle.trim()
              ? (prompts.length > 1 ? `${workerTitle.trim()} #${i + 1}` : workerTitle.trim())
              : undefined,
            prompt: prompts[i],
            clientId,
            worktreeMode: 'create',
            ...(item.worktree?.branch || item.worktree?.head
              ? { baseRef: item.worktree.branch ?? item.worktree.head ?? undefined }
              : {}),
          },
        );
      }
      setWorkerTitle('');
      setWorkerPrompt('');
      onNotify(`已派发 ${prompts.length} 个隔离并行 Worker。`);
      await Promise.all([loadWorkers(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setSpawning(false);
    }
  }

  async function handleCollect(workerId: string, handoff: boolean) {
    if (!item.sessionId) return;
    try {
      await window.echora.request(
        'POST',
        `/sessions/${encodeURIComponent(item.sessionId)}/workers/${encodeURIComponent(workerId)}/collect`,
        { handoffToOrchestrator: handoff, clientId },
      );
      onNotify(handoff ? '已将 Worker 结果汇总并注入主会话。' : '已收集 Worker 输出。');
      await Promise.all([loadWorkers(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    }
  }

  async function handleStop(workerId: string) {
    if (!item.sessionId) return;
    try {
      await window.echora.request(
        'POST',
        `/sessions/${encodeURIComponent(item.sessionId)}/workers/${encodeURIComponent(workerId)}/stop`,
      );
      onNotify('已停止并行 Worker。');
      await Promise.all([loadWorkers(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    }
  }

  async function handleSync() {
    if (!item.worktree || !syncTargetRepoPath.trim()) {
      onNotify('请填写目标设备仓库路径。', 'error');
      return;
    }
    setSyncing(true);
    try {
      const record = await window.echora.syncWorktree({
        sourceDeviceId: item.worktree.device.id,
        sourcePath: item.worktree.path,
        targetDeviceId: syncTargetDeviceId,
        targetRepoPath: syncTargetRepoPath.trim(),
        strategy: syncStrategy,
        ...(syncVerifyCommand.trim() ? { verifyCommand: syncVerifyCommand.trim() } : {}),
      });
      onNotify(`跨设备同步完成 (${record.targetCommit.slice(0, 8)})`);
      await Promise.all([loadSyncHistory(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setSyncing(false);
    }
  }

  return (
    <>
      <div className="board-section-card">
        <h4>并行 Worker（隔离 Worktree）</h4>
        {!item.sessionId ? (
          <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>请先派发主任务以建立协调会话，再派生并行 Worker。</div>
        ) : (
          <>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={workerMode === 'single' ? 'board-primary-btn' : 'board-secondary-btn'}
                onClick={() => setWorkerMode('single')}
              >
                单个 Worker
              </button>
              <button
                type="button"
                className={workerMode === 'batch' ? 'board-primary-btn' : 'board-secondary-btn'}
                onClick={() => setWorkerMode('batch')}
              >
                批量 1–16 个 Worker
              </button>
            </div>
            <label className="board-field">
              <span>Worker 名称前缀（可选）</span>
              <input type="text" value={workerTitle} onChange={e => setWorkerTitle(e.target.value)} placeholder="如：补充单测" />
            </label>
            {workerMode === 'batch' ? (
              <label className="board-field">
                <span>并发数量（若多行指令则按每行派发）</span>
                <input
                  type="number"
                  min={1}
                  max={16}
                  value={batchCount}
                  onChange={e => setBatchCount(Number(e.target.value) || 2)}
                />
              </label>
            ) : null}
            <label className="board-field">
              <span>{workerMode === 'batch' ? '任务指令（每行一条或统一模版）' : 'Worker 任务指令'}</span>
              <textarea
                rows={3}
                value={workerPrompt}
                onChange={e => setWorkerPrompt(e.target.value)}
                placeholder={workerMode === 'batch' ? '每行一个子任务，例如：\n修复 API 边界校验\n补全对应单元测试' : '描述需要该 Worker 在独立 Worktree 中完成的工作…'}
              />
            </label>
            <button
              type="button"
              className="board-primary-btn"
              disabled={spawning || !workerPrompt.trim()}
              onClick={() => void handleSpawnWorkers()}
            >
              {spawning ? '派发中…' : workerMode === 'batch' ? '批量派发 Worker' : '派发 Worker'}
            </button>

            {workers.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                {workers.map(w => {
                  const workerStatus = w.latestTask?.status ?? (w.running ? 'running' : 'completed');
                  return (
                    <div key={w.session.id} style={{ padding: 8, borderRadius: 8, border: '1px solid var(--board-border)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <strong style={{ fontSize: 12 }} className="truncate">{w.session.title}</strong>
                        <span className={`board-pill ${workerStatus === 'failed' || workerStatus === 'interrupted' ? 'tone-danger' : workerStatus === 'running' || workerStatus === 'queued' ? 'tone-warning' : 'tone-success'}`}>
                          {workerStatus}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--board-muted)' }} className="truncate">
                        {w.worktree?.branch ?? w.session.cwd}
                      </div>
                      <div className="board-property-row">
                        <button type="button" className="board-secondary-btn" onClick={() => onOpenSession(w.session.id)}>
                          打开对话
                        </button>
                        {w.running || workerStatus === 'running' || workerStatus === 'queued' ? (
                          <button type="button" className="board-danger-btn" onClick={() => void handleStop(w.session.id)}>
                            停止
                          </button>
                        ) : (
                          <button type="button" className="board-secondary-btn" onClick={() => void handleCollect(w.session.id, true)}>
                            汇总到主会话
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="board-section-card">
        <h4>跨设备工作树同步与验证</h4>
        {!item.worktree ? (
          <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>当前卡片未绑定 Worktree。</div>
        ) : (
          <>
            <label className="board-field">
              <span>目标设备</span>
              <select value={syncTargetDeviceId} onChange={e => setSyncTargetDeviceId(e.target.value)}>
                {devices.length > 0 ? devices.map(d => (
                  <option key={d.id} value={d.id}>{d.name} ({d.platform})</option>
                )) : <option value="local">此计算机 (local)</option>}
              </select>
            </label>
            <label className="board-field">
              <span>目标仓库绝对路径</span>
              <input type="text" value={syncTargetRepoPath} onChange={e => setSyncTargetRepoPath(e.target.value)} />
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <label className="board-field">
                <span>同步策略</span>
                <select value={syncStrategy} onChange={e => setSyncStrategy(e.target.value as WorktreeSyncStrategy)}>
                  <option value="patch">Patch 增量</option>
                  <option value="bundle">Git Bundle 完整包</option>
                </select>
              </label>
              <label className="board-field">
                <span>远端验证命令（可选）</span>
                <input
                  type="text"
                  placeholder="例如：npm test"
                  value={syncVerifyCommand}
                  onChange={e => setSyncVerifyCommand(e.target.value)}
                />
              </label>
            </div>
            <button
              type="button"
              className="board-primary-btn"
              disabled={syncing || !syncTargetRepoPath.trim()}
              onClick={() => void handleSync()}
            >
              {syncing ? '同步验证中…' : '立即同步并验证'}
            </button>
            {syncHistory.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                {syncHistory.slice(0, 5).map(rec => (
                  <div key={rec.id} style={{ fontSize: 11, color: 'var(--board-muted)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <span className="truncate">{rec.sourcePlatform} → {rec.targetPlatform} ({rec.strategy})</span>
                    <span>{rec.targetCommit.slice(0, 8)} · {rec.verifyStatus}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}
