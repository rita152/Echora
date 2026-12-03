import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Edit3,
  ExternalLink,
  GitBranch,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type {
  AgentHarnessId,
  BoardItemSnapshot,
  ScheduledNotificationRecord,
  ScheduledRunStatus,
  ScheduledTaskMode,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  ScheduledTaskStatus,
  ScheduleRule,
  SessionRecord,
} from '../../../desktop/contracts.js';
import type { ModelSelection, ThinkingLevel } from '../../../src/domain.js';
import {
  computeNextRunAt,
  defaultTimeZone,
  describeScheduleRule,
  formatDateTimeInZone,
  isValidTimeZone,
  normalizeScheduleRule,
  parseNaturalSchedule,
  previewUpcomingRuns,
} from '../../../src/schedule-expr.js';
import { useModelCatalog } from '../../composer-model.js';
import {
  HARNESS_ORDER,
  harnessDisplayName,
  isAgentHarnessId,
  resolveModelEfforts,
} from '../../harness-ui-model.js';
import type { SidebarProject } from '../../sidebar-state.js';

type RuleInputMode = 'natural' | ScheduleRule['kind'];

const WEEKDAY_OPTIONS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 0, label: '日' },
] as const;

const QUICK_NATURAL_PRESETS = ['每天 09:00', '工作日 09:30', '每30分钟', '5分钟后', '每周一 10:00'];

const RUN_STATUS_LABELS: Record<ScheduledRunStatus, string> = {
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  aborted: '已停止',
  interrupted: '已中断',
};

function formatDateTimeInZoneSafe(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '—';
  return formatDateTimeInZone(iso, timeZone);
}

export function ScheduledView({
  schedules,
  notifications,
  sessions,
  projects,
  boardItems,
  clientId,
  device,
  initialProjectId,
  selectedScheduleId,
  openEditorRequest,
  onConsumeOpenEditorRequest,
  onSelectScheduleId,
  onOpenSession,
  onInspectBoardItem,
  onRefresh,
  onMarkNotificationRead,
  onMarkAllNotificationsRead,
  onNotify,
}: {
  schedules: readonly ScheduledTaskRecord[];
  notifications: readonly ScheduledNotificationRecord[];
  sessions: readonly SessionRecord[];
  projects: readonly SidebarProject[];
  boardItems: readonly BoardItemSnapshot[];
  clientId: string;
  device: { id: string; name: string };
  initialProjectId: string | null;
  selectedScheduleId: string | null;
  openEditorRequest: boolean;
  onConsumeOpenEditorRequest(): void;
  onSelectScheduleId(id: string | null): void;
  onOpenSession(sessionId: string): void;
  onInspectBoardItem(itemId: string): void;
  onRefresh(): Promise<void>;
  onMarkNotificationRead(id: string): Promise<void>;
  onMarkAllNotificationsRead(): Promise<void>;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const [modeFilter, setModeFilter] = useState<'all' | ScheduledTaskMode>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | ScheduledTaskStatus>('all');
  const [query, setQuery] = useState('');
  const [showNotifications, setShowNotifications] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [runs, setRuns] = useState<ScheduledTaskRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({});
  const [editorState, setEditorState] = useState<{ open: boolean; editing: ScheduledTaskRecord | null }>({
    open: false,
    editing: null,
  });

  useEffect(() => {
    if (openEditorRequest) {
      setEditorState({ open: true, editing: null });
      onConsumeOpenEditorRequest();
    }
  }, [onConsumeOpenEditorRequest, openEditorRequest]);

  const unreadNotifications = useMemo(() => notifications.filter(n => !n.readAt), [notifications]);
  const sessionMap = useMemo(() => new Map(sessions.map(s => [s.id, s])), [sessions]);
  const orchestratorSessions = useMemo(() => sessions.filter(s => s.kind === 'orchestrator'), [sessions]);

  const boardItemBySessionId = useMemo(() => {
    const map = new Map<string, BoardItemSnapshot>();
    for (const item of boardItems) {
      if (item.sessionId) map.set(item.sessionId, item);
    }
    return map;
  }, [boardItems]);

  const boardItemByScheduleId = useMemo(() => {
    const map = new Map<string, BoardItemSnapshot>();
    for (const item of boardItems) {
      if (item.scheduleId && !map.has(item.scheduleId)) map.set(item.scheduleId, item);
    }
    return map;
  }, [boardItems]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return schedules.filter(item => {
      if (initialProjectId && item.projectId && item.projectId !== initialProjectId) return false;
      if (modeFilter !== 'all' && item.mode !== modeFilter) return false;
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (q) {
        const hay = [item.title, item.prompt, item.projectName ?? '', item.naturalLanguage ?? ''].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [initialProjectId, modeFilter, query, schedules, statusFilter]);

  const activeSchedule = useMemo(
    () => (selectedScheduleId ? filtered.find(s => s.id === selectedScheduleId) : undefined) ?? filtered[0] ?? null,
    [filtered, selectedScheduleId],
  );

  const loadRuns = useCallback(async (scheduleId: string) => {
    setRunsLoading(true);
    try {
      const list = await window.echora.request<ScheduledTaskRunRecord[]>(
        'GET',
        `/schedules/${encodeURIComponent(scheduleId)}/runs?limit=25`,
      );
      setRuns(list);
    } catch (cause) {
      console.warn('[echora] Failed to load schedule runs:', cause);
      setRuns([]);
    } finally {
      setRunsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeSchedule) void loadRuns(activeSchedule.id);
    else setRuns([]);
  }, [activeSchedule?.id, loadRuns]);

  async function togglePause(item: ScheduledTaskRecord) {
    setBusyId(item.id);
    try {
      const action = item.status === 'active' ? 'pause' : 'resume';
      await window.echora.request('POST', `/schedules/${encodeURIComponent(item.id)}/${action}`);
      await onRefresh();
      onNotify(action === 'pause' ? `已暂停：${item.title}` : `已恢复：${item.title}`);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function runNow(item: ScheduledTaskRecord) {
    setBusyId(item.id);
    try {
      await window.echora.request('POST', `/schedules/${encodeURIComponent(item.id)}/run`);
      await onRefresh();
      if (activeSchedule?.id === item.id) await loadRuns(item.id);
      onNotify(`已触发立即执行：${item.title}`);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function removeSchedule(item: ScheduledTaskRecord) {
    setBusyId(item.id);
    try {
      await window.echora.request('POST', `/schedules/${encodeURIComponent(item.id)}/delete`);
      if (selectedScheduleId === item.id) onSelectScheduleId(null);
      await onRefresh();
      onNotify(`已删除定时任务：${item.title}`);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="board-content">
      <div className="board-filterbar">
        <div className="board-segmented" role="radiogroup" aria-label="执行模式筛选">
          {([
            ['all', '全部模式'],
            ['new_session', '新会话'],
            ['trigger', '唤醒原会话'],
          ] as const).map(([val, label]) => (
            <button
              key={val}
              type="button"
              role="radio"
              aria-checked={modeFilter === val}
              className={modeFilter === val ? 'selected' : ''}
              onClick={() => setModeFilter(val)}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          aria-label="状态筛选"
          value={statusFilter}
          onChange={e => setStatusFilter(e.target.value as 'all' | ScheduledTaskStatus)}
          style={{ height: 28, padding: '0 8px', borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }}
        >
          <option value="all">全部状态</option>
          <option value="active">调度中</option>
          <option value="paused">已暂停</option>
          <option value="completed">已完成</option>
          <option value="error">异常</option>
        </select>
        <label className="board-search-input-wrap">
          <input
            type="search"
            aria-label="搜索定时任务"
            placeholder="搜索标题、提示词或规则…"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </label>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <button type="button" className="board-secondary-btn" onClick={() => setShowNotifications(v => !v)}>
            <Bell size={13} />
            <span>通知 {unreadNotifications.length > 0 ? `(${unreadNotifications.length})` : ''}</span>
          </button>
          <button type="button" className="board-primary-btn" onClick={() => setEditorState({ open: true, editing: null })}>
            <Plus size={13} />
            <span>新建定时任务</span>
          </button>
        </div>
      </div>

      {showNotifications ? (
        <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--board-border)', background: 'var(--ref-sidebar-surface)', maxHeight: 220, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <strong style={{ fontSize: 12 }}>跨端完成通知 ({unreadNotifications.length} 条未读)</strong>
            <div style={{ display: 'flex', gap: 6 }}>
              {unreadNotifications.length > 0 ? (
                <button type="button" className="board-secondary-btn" onClick={() => void onMarkAllNotificationsRead()}>全部标为已读</button>
              ) : null}
              <button type="button" className="board-icon-btn" onClick={() => setShowNotifications(false)}><X size={13} /></button>
            </div>
          </div>
          {notifications.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>暂无定时任务完成通知。</div>
          ) : notifications.slice(0, 15).map(n => (
            <div key={n.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 0', borderBottom: '1px solid color-mix(in srgb, var(--board-border) 45%, transparent)' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: n.readAt ? 400 : 600 }}>
                  {n.scheduleTitle} · {RUN_STATUS_LABELS[n.status]} · {formatDateTimeInZoneSafe(n.createdAt, schedules.find(s => s.id === n.scheduleId)?.timezone ?? defaultTimeZone())}
                </div>
                <div style={{ fontSize: 11, color: 'var(--board-muted)' }} className="truncate">{n.error ?? n.summary ?? '执行完成'}</div>
              </div>
              <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                {n.sessionId ? (
                  <button type="button" className="board-secondary-btn" onClick={() => {
                    void onMarkNotificationRead(n.id);
                    onOpenSession(n.sessionId!);
                  }}>
                    打开会话
                  </button>
                ) : null}
                {!n.readAt ? (
                  <button type="button" className="board-secondary-btn" onClick={() => void onMarkNotificationRead(n.id)}>已读</button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="board-split-view">
        <div className="board-split-list" role="list" aria-label="定时任务列表">
          {filtered.length === 0 ? (
            <div className="board-placeholder-lens">
              <CalendarClock size={24} />
              <div>暂无匹配的定时任务</div>
              <p>创建常驻自动调度的周期任务，运行产出自动关联看板、工作树代码变更和 PR。</p>
            </div>
          ) : filtered.map(item => {
            const active = activeSchedule?.id === item.id;
            const ruleText = describeScheduleRule(item.rule, item.timezone);
            const targetSession = item.sessionId ? sessionMap.get(item.sessionId) : null;
            return (
              <div
                key={item.id}
                role="listitem"
                tabIndex={0}
                className={`board-split-row ${active ? 'active' : ''}`}
                style={{ cursor: 'pointer' }}
                onClick={() => onSelectScheduleId(item.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectScheduleId(item.id);
                  }
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <strong style={{ fontSize: 12, flex: 1 }} className="truncate">{item.title}</strong>
                  {item.harness ? (
                    <span className="qb-harness-chip">{harnessDisplayName(item.harness)}</span>
                  ) : null}
                  <span className={`board-pill ${item.status === 'error' ? 'tone-danger' : item.status === 'active' ? 'tone-success' : ''}`}>
                    {item.status === 'active' ? '调度中' : item.status === 'paused' ? '已暂停' : item.status === 'error' ? '异常' : '已完成'}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--board-muted)' }}>{ruleText} ({item.timezone})</div>
                <div style={{ fontSize: 11, color: 'var(--board-muted)' }} className="truncate">
                  {item.mode === 'trigger'
                    ? `唤醒会话：${targetSession?.title ?? item.sessionId ?? '未选择'}`
                    : `新会话：${item.projectName ?? item.cwd ?? ''}`}
                </div>
                <div style={{ display: 'flex', gap: 4, marginTop: 4 }} onClick={e => e.stopPropagation()}>
                  <button type="button" className="board-secondary-btn" style={{ height: 22, fontSize: 11 }} disabled={busyId === item.id} onClick={() => void runNow(item)}>
                    <Play size={11} /> 立即执行
                  </button>
                  <button type="button" className="board-secondary-btn" style={{ height: 22, fontSize: 11 }} disabled={busyId === item.id} onClick={() => void togglePause(item)}>
                    {item.status === 'active' ? <><Pause size={11} /> 暂停</> : <><Play size={11} /> 恢复</>}
                  </button>
                  <button type="button" className="board-secondary-btn" style={{ height: 22, fontSize: 11 }} onClick={() => setEditorState({ open: true, editing: item })}>
                    <Edit3 size={11} /> 编辑
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="board-split-detail">
          {!activeSchedule ? (
            <div className="board-placeholder-lens">
              <CalendarClock size={24} />
              <div>选择一个定时任务查看规则与执行产出记录</div>
            </div>
          ) : (
            <>
              <header style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <h2 style={{ margin: 0, fontSize: 16 }}>{activeSchedule.title}</h2>
                    {activeSchedule.harness ? (
                      <span className="qb-harness-chip">{harnessDisplayName(activeSchedule.harness)}</span>
                    ) : null}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--board-muted)', marginTop: 2 }}>
                    {describeScheduleRule(activeSchedule.rule, activeSchedule.timezone)} · 下次执行：{formatDateTimeInZoneSafe(activeSchedule.nextRunAt, activeSchedule.timezone)}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button type="button" className="board-secondary-btn" disabled={busyId === activeSchedule.id} onClick={() => void runNow(activeSchedule)}>
                    <Play size={12} /> 立即执行
                  </button>
                  <button type="button" className="board-secondary-btn" disabled={busyId === activeSchedule.id} onClick={() => void togglePause(activeSchedule)}>
                    {activeSchedule.status === 'active' ? '暂停' : '恢复'}
                  </button>
                  <button type="button" className="board-secondary-btn" onClick={() => setEditorState({ open: true, editing: activeSchedule })}>
                    编辑
                  </button>
                  <button type="button" className="board-secondary-btn" onClick={() => void loadRuns(activeSchedule.id)}>
                    <RefreshCw size={12} /> 刷新记录
                  </button>
                  <button type="button" className="board-danger-btn" disabled={busyId === activeSchedule.id} onClick={() => void removeSchedule(activeSchedule)}>
                    <Trash2 size={12} /> 删除
                  </button>
                </div>
              </header>

              <div className="board-section-card">
                <h4>触发指令</h4>
                <pre style={{ margin: 0, fontSize: 12, whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{activeSchedule.prompt}</pre>
              </div>

              <div className="board-section-card">
                <h4>执行记录与关联产出 ({runs.length})</h4>
                {runsLoading ? (
                  <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>加载运行记录中…</div>
                ) : runs.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>暂无历史执行记录。</div>
                ) : runs.map(run => {
                  const expanded = expandedRunIds[run.id] ?? (runs[0]?.id === run.id);
                  const linkedCard = (run.sessionId ? boardItemBySessionId.get(run.sessionId) : undefined)
                    ?? boardItemByScheduleId.get(activeSchedule.id)
                    ?? null;
                  return (
                    <div key={run.id} style={{ padding: 10, borderRadius: 8, border: '1px solid var(--board-border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500 }}
                          onClick={() => setExpandedRunIds(curr => ({ ...curr, [run.id]: !expanded }))}
                        >
                          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          {run.status === 'completed'
                            ? <CheckCircle2 size={13} style={{ color: 'var(--board-green)' }} />
                            : run.status === 'failed' || run.status === 'interrupted'
                              ? <AlertCircle size={13} style={{ color: 'var(--board-red)' }} />
                              : <Clock size={13} />}
                          <span>{RUN_STATUS_LABELS[run.status]}</span>
                          <span className="board-pill">{run.triggerKind === 'manual' ? '手动' : '定时'}</span>
                          <span style={{ color: 'var(--board-muted)', fontWeight: 400 }}>{formatDateTimeInZoneSafe(run.startedAt, activeSchedule.timezone)}</span>
                        </button>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {linkedCard ? (
                            <button type="button" className="board-secondary-btn" style={{ height: 24, fontSize: 11 }} onClick={() => onInspectBoardItem(linkedCard.id)}>
                              看板卡片
                            </button>
                          ) : null}
                          {linkedCard?.worktree ? (
                            <button type="button" className="board-secondary-btn" style={{ height: 24, fontSize: 11 }} onClick={() => onInspectBoardItem(linkedCard.id)}>
                              查看 Diff
                            </button>
                          ) : null}
                          {linkedCard?.githubLink?.prNumber != null ? (
                            <span className="board-pill tone-review">PR #{linkedCard.githubLink.prNumber}</span>
                          ) : null}
                          {run.sessionId ? (
                            <button type="button" className="board-secondary-btn" style={{ height: 24, fontSize: 11 }} onClick={() => onOpenSession(run.sessionId!)}>
                              <ExternalLink size={11} /> 会话
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {run.branch ? (
                        <div style={{ fontSize: 11, color: 'var(--board-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
                          <GitBranch size={11} />
                          <span>{run.branch}</span>
                        </div>
                      ) : null}
                      {run.summary ? <div style={{ fontSize: 12 }}>{run.summary}</div> : null}
                      {run.error ? <div style={{ fontSize: 12, color: 'var(--board-red)' }}>{run.error}</div> : null}

                      {expanded && run.logs.length > 0 ? (
                        <div style={{ padding: 8, borderRadius: 6, background: 'var(--ref-settings-control)', fontSize: 11, fontFamily: 'var(--ref-code-font-family, monospace)', display: 'flex', flexDirection: 'column', gap: 2 }}>
                          {run.logs.map((entry, idx) => (
                            <div key={`${run.id}-log-${idx}`}>
                              <span style={{ opacity: 0.6 }}>{entry.timestamp.slice(11, 19)}</span> [{entry.level}] {entry.message}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {editorState.open ? (
        <ScheduleEditorModal
          editing={editorState.editing}
          projects={projects}
          orchestratorSessions={orchestratorSessions}
          clientId={clientId}
          device={device}
          initialProjectId={initialProjectId}
          onClose={() => setEditorState({ open: false, editing: null })}
          onSaved={async saved => {
            setEditorState({ open: false, editing: null });
            onSelectScheduleId(saved.id);
            await onRefresh();
            onNotify(editorState.editing ? `已更新定时任务：${saved.title}` : `已创建定时任务：${saved.title}`);
          }}
        />
      ) : null}
    </div>
  );
}

function ScheduleEditorModal({
  editing,
  projects,
  orchestratorSessions,
  clientId,
  device,
  initialProjectId,
  onClose,
  onSaved,
}: {
  editing: ScheduledTaskRecord | null;
  projects: readonly SidebarProject[];
  orchestratorSessions: readonly SessionRecord[];
  clientId: string;
  device: { id: string; name: string };
  initialProjectId: string | null;
  onClose(): void;
  onSaved(record: ScheduledTaskRecord): Promise<void>;
}) {
  const defaultProject = projects.find(p => p.id === (editing?.projectId ?? initialProjectId)) ?? projects[0] ?? null;

  const [mode, setMode] = useState<ScheduledTaskMode>(editing?.mode ?? 'new_session');
  const [title, setTitle] = useState(editing?.title ?? '');
  const [prompt, setPrompt] = useState(editing?.prompt ?? '');
  const [initialContext, setInitialContext] = useState(editing?.initialContext ?? '');
  const [targetSessionId, setTargetSessionId] = useState(editing?.sessionId ?? orchestratorSessions[0]?.id ?? '');
  const [projectId, setProjectId] = useState(editing?.projectId ?? defaultProject?.id ?? '');
  const [cwd, setCwd] = useState(editing?.cwd ?? defaultProject?.path ?? '');
  const [workspaceMode, setWorkspaceMode] = useState<'local' | 'worktree'>(editing?.workspaceMode ?? 'local');
  const [worktreeBaseRef, setWorktreeBaseRef] = useState(editing?.worktreeBaseRef ?? 'HEAD');
  const [harness, setHarness] = useState<AgentHarnessId>(editing?.harness ?? 'pi');
  const [modelKey, setModelKey] = useState(editing?.model ? `${editing.model.provider}/${editing.model.modelId}` : '');
  const [thinkingLevel, setThinkingLevel] = useState<string>(editing?.thinkingLevel ?? '');

  const [inputMode, setInputMode] = useState<RuleInputMode>(editing?.naturalLanguage ? 'natural' : (editing?.rule.kind ?? 'natural'));
  const [timezone, setTimezone] = useState(editing?.timezone ?? defaultTimeZone());
  const [naturalText, setNaturalText] = useState(editing?.naturalLanguage ?? '每天 09:00');
  const [onceDateTime, setOnceDateTime] = useState(() => {
    const base = editing?.rule.kind === 'once' ? new Date(editing.rule.runAt) : new Date(Date.now() + 10 * 60_000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}T${pad(base.getHours())}:${pad(base.getMinutes())}`;
  });
  const [intervalMinutes, setIntervalMinutes] = useState(() =>
    editing?.rule.kind === 'interval' ? Math.max(1, Math.round(editing.rule.intervalSeconds / 60)) : 30,
  );
  const [delayMinutes, setDelayMinutes] = useState(() =>
    editing?.rule.kind === 'delay' ? Math.max(1, Math.round(editing.rule.delaySeconds / 60)) : 10,
  );
  const [timeHour, setTimeHour] = useState(
    editing?.rule.kind === 'daily' || editing?.rule.kind === 'weekly' || editing?.rule.kind === 'monthly' ? editing.rule.hour : 9,
  );
  const [timeMinute, setTimeMinute] = useState(
    editing?.rule.kind === 'daily' || editing?.rule.kind === 'weekly' || editing?.rule.kind === 'monthly' ? editing.rule.minute : 0,
  );
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(editing?.rule.kind === 'weekly' ? editing.rule.daysOfWeek : [1, 2, 3, 4, 5]);
  const [dayOfMonth, setDayOfMonth] = useState(editing?.rule.kind === 'monthly' ? editing.rule.dayOfMonth : 1);
  const [cronExpression, setCronExpression] = useState(editing?.rule.kind === 'cron' ? editing.rule.expression : '0 9 * * 1-5');
  const [startPaused, setStartPaused] = useState(editing?.status === 'paused');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { catalog } = useModelCatalog();
  const harnessModels = useMemo(
    () => catalog?.byHarness?.[harness]?.models ?? catalog?.models.filter(m => (m.harness ?? 'pi') === harness) ?? [],
    [catalog, harness],
  );
  const selectedCatalogModel = useMemo(
    () => harnessModels.find(m => `${m.provider}/${m.modelId}` === modelKey) ?? null,
    [harnessModels, modelKey],
  );
  const availableEfforts = useMemo<readonly ThinkingLevel[]>(() => {
    const base: readonly ThinkingLevel[] = selectedCatalogModel
      ? (resolveModelEfforts(selectedCatalogModel).length > 0
          ? resolveModelEfforts(selectedCatalogModel)
          : ['off', 'low', 'medium', 'high', 'xhigh', 'max'])
      : harness === 'claude-code'
        ? ['low', 'medium', 'high', 'max']
        : harness === 'antigravity'
          ? ['low', 'medium', 'high', 'xhigh', 'max']
          : harness === 'codex'
            ? ['low', 'medium', 'high', 'xhigh']
            : ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
    if (thinkingLevel && !base.includes(thinkingLevel)) {
      return [...base, thinkingLevel];
    }
    return base;
  }, [harness, selectedCatalogModel, thinkingLevel]);

  const preview = useMemo(() => {
    try {
      if (!isValidTimeZone(timezone)) return { error: `无效的 IANA 时区：${timezone}`, description: null, upcoming: [] as string[], rule: null as ScheduleRule | null };
      if (inputMode === 'natural') {
        const parsed = parseNaturalSchedule(naturalText, timezone);
        return { error: null, description: parsed.description, upcoming: parsed.upcomingRuns, rule: parsed.rule };
      }
      let rule: ScheduleRule;
      if (inputMode === 'once') {
        const ms = Date.parse(onceDateTime);
        if (Number.isNaN(ms)) throw new Error('请选择有效时间');
        rule = { kind: 'once', runAt: new Date(ms).toISOString() };
      } else if (inputMode === 'delay') {
        rule = { kind: 'delay', delaySeconds: Math.max(1, delayMinutes) * 60 };
      } else if (inputMode === 'interval') {
        rule = { kind: 'interval', intervalSeconds: Math.max(1, intervalMinutes) * 60 };
      } else if (inputMode === 'daily') {
        rule = { kind: 'daily', hour: timeHour, minute: timeMinute };
      } else if (inputMode === 'weekly') {
        if (!daysOfWeek.length) throw new Error('请至少选择一天');
        rule = { kind: 'weekly', daysOfWeek, hour: timeHour, minute: timeMinute };
      } else if (inputMode === 'monthly') {
        rule = { kind: 'monthly', dayOfMonth, hour: timeHour, minute: timeMinute };
      } else {
        rule = { kind: 'cron', expression: cronExpression };
      }
      const normalized = normalizeScheduleRule(rule);
      const upcoming = previewUpcomingRuns(normalized, timezone, 3);
      if (!computeNextRunAt(normalized, timezone)) {
        return { error: '所选时间已过期', description: describeScheduleRule(normalized, timezone), upcoming: [], rule: normalized };
      }
      return { error: null, description: describeScheduleRule(normalized, timezone), upcoming, rule: normalized };
    } catch (cause) {
      return { error: String(cause), description: null, upcoming: [] as string[], rule: null as ScheduleRule | null };
    }
  }, [cronExpression, dayOfMonth, daysOfWeek, delayMinutes, inputMode, intervalMinutes, naturalText, onceDateTime, timeHour, timeMinute, timezone]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!prompt.trim()) { setError('请填写执行指令 Prompt。'); return; }
    if (preview.error || !preview.rule) { setError(preview.error ?? '请检查时间规则'); return; }
    if (mode === 'trigger' && !targetSessionId) { setError('请选择要唤醒的会话'); return; }
    if (mode === 'new_session' && !cwd.trim()) { setError('请指定工作目录'); return; }

    const idx = modelKey.indexOf('/');
    const selectedModel: ModelSelection | null = idx > 0 ? { provider: modelKey.slice(0, idx), modelId: modelKey.slice(idx + 1) } : null;
    const proj = projects.find(p => p.id === projectId) ?? null;

    const payload = {
      title: title.trim() || undefined,
      mode,
      ...(mode === 'trigger' ? { sessionId: targetSessionId } : {
        projectId: proj?.id ?? null,
        projectName: proj?.name ?? null,
        cwd: cwd.trim(),
        workspaceMode,
        worktreeBaseRef: workspaceMode === 'worktree' ? (worktreeBaseRef.trim() || 'HEAD') : null,
        deviceId: device.id,
        deviceName: device.name,
        initialContext: initialContext.trim() || null,
        harness,
        model: selectedModel,
        thinkingLevel: (thinkingLevel || null) as ThinkingLevel | null,
      }),
      prompt: prompt.trim(),
      ...(inputMode === 'natural' ? { naturalLanguage: naturalText.trim() } : { rule: preview.rule, naturalLanguage: null }),
      timezone,
      status: startPaused ? 'paused' as const : 'active' as const,
    };

    setSaving(true);
    setError(null);
    try {
      const saved = editing
        ? await window.echora.request<ScheduledTaskRecord>('PATCH', `/schedules/${encodeURIComponent(editing.id)}`, payload)
        : await window.echora.request<ScheduledTaskRecord>('POST', '/schedules', { ...payload, clientId, source: 'user' });
      await onSaved(saved);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="board-modal-overlay" role="presentation" onPointerDown={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <section className="board-modal" role="dialog" aria-modal="true" aria-label={editing ? '编辑定时任务' : '新建定时任务'}>
        <header className="board-modal-header">
          <strong>{editing ? '编辑定时任务' : '新建定时任务'}</strong>
          <button type="button" className="board-icon-btn" aria-label="关闭" onClick={onClose}><X size={14} /></button>
        </header>
        <form onSubmit={e => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
          <div className="board-modal-body">
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className={mode === 'new_session' ? 'board-primary-btn' : 'board-secondary-btn'} onClick={() => setMode('new_session')}>
                <CalendarClock size={13} /> 新会话 (New Session)
              </button>
              <button type="button" className={mode === 'trigger' ? 'board-primary-btn' : 'board-secondary-btn'} onClick={() => setMode('trigger')}>
                <Zap size={13} /> 唤醒现有会话 (Trigger)
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 180px', gap: 8 }}>
              <label className="board-field">
                <span>名称（可选）</span>
                <input type="text" value={title} onChange={e => setTitle(e.target.value)} placeholder="如：每日巡检 CI / 晨会摘要" />
              </label>
              <label className="board-field">
                <span>时区</span>
                <input type="text" value={timezone} onChange={e => setTimezone(e.target.value)} />
              </label>
            </div>

            <div className="board-field">
              <span>触发规则</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {(['natural', 'daily', 'weekly', 'monthly', 'interval', 'delay', 'once', 'cron'] as const).map(k => (
                  <button
                    key={k}
                    type="button"
                    className={inputMode === k ? 'board-primary-btn' : 'board-secondary-btn'}
                    style={{ height: 24, fontSize: 11 }}
                    onClick={() => setInputMode(k)}
                  >
                    {{ natural: '自然语言', daily: '每日', weekly: '每周', monthly: '每月', interval: '固定间隔', delay: '延迟', once: '单次', cron: 'Cron' }[k]}
                  </button>
                ))}
              </div>
              {inputMode === 'natural' ? (
                <>
                  <input type="text" value={naturalText} onChange={e => setNaturalText(e.target.value)} placeholder="如：每天 09:00 / 工作日 09:30 / 每30分钟" />
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                    {QUICK_NATURAL_PRESETS.map(p => (
                      <button key={p} type="button" className="board-secondary-btn" style={{ height: 22, fontSize: 11 }} onClick={() => setNaturalText(p)}>{p}</button>
                    ))}
                  </div>
                </>
              ) : inputMode === 'once' ? (
                <input type="datetime-local" value={onceDateTime} onChange={e => setOnceDateTime(e.target.value)} />
              ) : inputMode === 'delay' ? (
                <input type="number" min={1} value={delayMinutes} onChange={e => setDelayMinutes(Number(e.target.value) || 1)} placeholder="分钟后" />
              ) : inputMode === 'interval' ? (
                <input type="number" min={1} value={intervalMinutes} onChange={e => setIntervalMinutes(Number(e.target.value) || 1)} placeholder="每隔多少分钟" />
              ) : inputMode === 'daily' || inputMode === 'weekly' || inputMode === 'monthly' ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {inputMode === 'weekly' ? (
                    <div style={{ display: 'flex', gap: 4 }}>
                      {WEEKDAY_OPTIONS.map(d => (
                        <button
                          key={d.value}
                          type="button"
                          className={daysOfWeek.includes(d.value) ? 'board-primary-btn' : 'board-secondary-btn'}
                          style={{ height: 24, fontSize: 11 }}
                          onClick={() => setDaysOfWeek(prev => prev.includes(d.value) ? prev.filter(v => v !== d.value) : [...prev, d.value])}
                        >
                          周{d.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {inputMode === 'monthly' ? (
                    <input type="number" min={1} max={31} value={dayOfMonth} onChange={e => setDayOfMonth(Number(e.target.value) || 1)} />
                  ) : null}
                  <input
                    type="time"
                    value={`${String(timeHour).padStart(2, '0')}:${String(timeMinute).padStart(2, '0')}`}
                    onChange={e => {
                      const [h, m] = e.target.value.split(':').map(Number);
                      if (Number.isInteger(h) && Number.isInteger(m)) { setTimeHour(h!); setTimeMinute(m!); }
                    }}
                  />
                </div>
              ) : (
                <input type="text" value={cronExpression} onChange={e => setCronExpression(e.target.value)} placeholder="0 9 * * 1-5" />
              )}
              {preview.description ? (
                <div style={{ fontSize: 11, color: 'var(--board-muted)' }}>
                  解析：{preview.description} · 最近：{preview.upcoming.slice(0, 2).map(u => formatDateTimeInZoneSafe(u, timezone)).join(' / ')}
                </div>
              ) : null}
            </div>

            {mode === 'trigger' ? (
              <label className="board-field">
                <span>目标 Orchestrator 会话</span>
                <select value={targetSessionId} onChange={e => setTargetSessionId(e.target.value)}>
                  {orchestratorSessions.map(s => <option key={s.id} value={s.id}>{s.title} ({s.cwd})</option>)}
                </select>
              </label>
            ) : (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <label className="board-field">
                    <span>关联项目</span>
                    <select value={projectId} onChange={e => {
                      setProjectId(e.target.value);
                      const p = projects.find(x => x.id === e.target.value);
                      if (p) setCwd(p.path);
                    }}>
                      <option value="">自定义目录</option>
                      {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </label>
                  <label className="board-field">
                    <span>工作目录策略</span>
                    <select value={workspaceMode} onChange={e => setWorkspaceMode(e.target.value as 'local' | 'worktree')}>
                      <option value="local">直接使用项目目录</option>
                      <option value="worktree">每次创建隔离 Worktree</option>
                    </select>
                  </label>
                </div>
                <label className="board-field">
                  <span>工作目录</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input type="text" style={{ flex: 1 }} value={cwd} onChange={e => setCwd(e.target.value)} />
                    <button type="button" className="board-secondary-btn" onClick={async () => {
                      const picked = await window.echora.chooseDirectory();
                      if (picked) setCwd(picked);
                    }}>浏览</button>
                  </div>
                </label>
                {workspaceMode === 'worktree' ? (
                  <label className="board-field">
                    <span>Worktree 基准分支</span>
                    <input type="text" value={worktreeBaseRef} onChange={e => setWorktreeBaseRef(e.target.value)} />
                  </label>
                ) : null}
                <label className="board-field">
                  <span>Agent 引擎</span>
                  <select
                    aria-label="定时任务 Agent 引擎"
                    value={harness}
                    onChange={e => {
                      const next = isAgentHarnessId(e.target.value) ? e.target.value : 'pi';
                      setHarness(next);
                      setModelKey('');
                      setThinkingLevel('');
                    }}
                  >
                    {HARNESS_ORDER.map(id => (
                      <option key={id} value={id}>{harnessDisplayName(id)}</option>
                    ))}
                  </select>
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <label className="board-field">
                    <span>模型（可选）</span>
                    <select value={modelKey} onChange={e => { setModelKey(e.target.value); setThinkingLevel(''); }}>
                      <option value="">默认模型</option>
                      {harnessModels.map(m => (
                        <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.displayName ?? m.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="board-field">
                    <span>思考 / 推理强度</span>
                    <select value={thinkingLevel} onChange={e => setThinkingLevel(e.target.value)}>
                      <option value="">默认</option>
                      {availableEfforts.map(level => (
                        <option key={level} value={level}>{level}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="board-field">
                  <span>初始背景上下文（可选）</span>
                  <textarea rows={2} value={initialContext} onChange={e => setInitialContext(e.target.value)} />
                </label>
              </>
            )}

            <label className="board-field">
              <span>定时触发执行的指令 (Prompt)</span>
              <textarea rows={3} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="描述每次定时触发时要让 Agent 执行的工作…" />
            </label>

            <label className="board-filter-checkbox">
              <input type="checkbox" checked={startPaused} onChange={e => setStartPaused(e.target.checked)} />
              <span>创建后保持暂停（先手动测试）</span>
            </label>

            {error || preview.error ? (
              <div style={{ fontSize: 12, color: 'var(--board-red)' }} role="alert">{error ?? preview.error}</div>
            ) : null}
          </div>

          <footer className="board-modal-footer">
            <button type="button" className="board-secondary-btn" onClick={onClose}>取消</button>
            <button type="submit" className="board-primary-btn" disabled={saving}>{saving ? '保存中…' : '保存定时任务'}</button>
          </footer>
        </form>
      </section>
    </div>
  );
}
