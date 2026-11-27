import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  Bot,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Folder,
  GitBranch,
  History,
  Laptop,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  User,
  X,
  Zap,
} from 'lucide-react';
import type {
  ModelSelection,
  PiThinkingLevel,
  ScheduleRule,
  ScheduledNotificationRecord,
  ScheduledTaskMode,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  ScheduledTaskStatus,
  SessionRecord,
} from '../src/domain.js';
import {
  computeNextRunAt,
  defaultTimeZone,
  describeScheduleRule,
  formatDateTimeInZone,
  isValidTimeZone,
  normalizeScheduleRule,
  parseNaturalSchedule,
  previewUpcomingRuns,
} from '../src/schedule-expr.js';
import { useComposerModel } from './composer-model';
import type { SidebarProject } from './sidebar-state';

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
  'UTC',
];

const QUICK_NATURAL_PRESETS = [
  '5分钟后',
  '每15分钟',
  '每天 09:00',
  '每个工作日 09:00',
  '每月1号 09:00',
  '0 9 * * 1-5',
];

const WEEKDAY_OPTIONS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 0, label: '日' },
];

type RuleInputMode = 'natural' | 'once' | 'delay' | 'interval' | 'daily' | 'weekly' | 'monthly' | 'cron';

export interface ScheduledTasksPanelProps {
  schedules: readonly ScheduledTaskRecord[];
  notifications: readonly ScheduledNotificationRecord[];
  sessions: readonly SessionRecord[];
  projects: readonly SidebarProject[];
  clientId: string;
  device: { id: string; name: string };
  initialProjectId?: string | null;
  selectedScheduleId?: string | null;
  onSelectScheduleId?(id: string | null): void;
  onOpenSession(sessionId: string): void;
  onRefresh(): Promise<void>;
  onMarkNotificationRead(id: string): Promise<void>;
  onMarkAllNotificationsRead(): Promise<void>;
  onNotify?(title: string, tone: 'info' | 'success' | 'error', description?: string): void;
  editorOpenRequest?: number;
}

function formatCountdown(iso: string | null, nowMs: number): string {
  if (!iso) return '未排期';
  const diff = Date.parse(iso) - nowMs;
  if (Number.isNaN(diff)) return iso;
  if (diff <= 0) return '即将执行';
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return `${seconds} 秒后`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 24) return remMin ? `${hours} 小时 ${remMin} 分钟后` : `${hours} 小时后`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时后` : `${days} 天后`;
}

function formatDurationMs(startedAt: string, finishedAt: string | null): string {
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (Number.isNaN(start) || Number.isNaN(end)) return '-';
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function statusLabel(status: ScheduledTaskStatus): string {
  switch (status) {
    case 'active': return '调度中';
    case 'paused': return '已暂停';
    case 'completed': return '已完成';
    case 'error': return '异常';
  }
}

function runStatusLabel(status: ScheduledTaskRunRecord['status']): string {
  switch (status) {
    case 'running': return '执行中';
    case 'completed': return '已完成';
    case 'failed': return '失败';
    case 'aborted': return '已停止';
    case 'interrupted': return '已中断';
  }
}

export function ScheduledTasksPanel({
  schedules,
  notifications,
  sessions,
  projects,
  clientId,
  device,
  initialProjectId = null,
  selectedScheduleId = null,
  onSelectScheduleId,
  onOpenSession,
  onRefresh,
  onMarkNotificationRead,
  onMarkAllNotificationsRead,
  onNotify,
  editorOpenRequest = 0,
}: ScheduledTasksPanelProps) {
  const [modeFilter, setModeFilter] = useState<'all' | ScheduledTaskMode>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | ScheduledTaskStatus>('all');
  const [query, setQuery] = useState('');
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const activeScheduleId = selectedScheduleId ?? internalSelectedId;
  const setActiveScheduleId = useCallback((id: string | null) => {
    setInternalSelectedId(id);
    onSelectScheduleId?.(id);
  }, [onSelectScheduleId]);

  const [editorState, setEditorState] = useState<{ open: boolean; editing: ScheduledTaskRecord | null }>({
    open: false,
    editing: null,
  });
  const [runs, setRuns] = useState<ScheduledTaskRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const runsRequestId = useRef(0);
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showNotifications, setShowNotifications] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (editorOpenRequest > 0) {
      setEditorState({ open: true, editing: null });
    }
  }, [editorOpenRequest]);

  const activeSchedule = useMemo(
    () => schedules.find(item => item.id === activeScheduleId) ?? null,
    [activeScheduleId, schedules],
  );

  const loadRuns = useCallback(async (scheduleId: string) => {
    const requestId = ++runsRequestId.current;
    setRunsLoading(true);
    try {
      const data = await window.echora.request<ScheduledTaskRunRecord[]>(
        'GET',
        `/schedules/${encodeURIComponent(scheduleId)}/runs?limit=50`,
      );
      if (runsRequestId.current !== requestId) return;
      setRuns(data);
    } catch (cause) {
      if (runsRequestId.current === requestId) onNotify?.('无法加载运行历史', 'error', String(cause));
    } finally {
      if (runsRequestId.current === requestId) setRunsLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    if (!activeSchedule) {
      runsRequestId.current += 1;
      setRuns([]);
      setRunsLoading(false);
      return;
    }
    void loadRuns(activeSchedule.id);
  }, [activeSchedule?.id, activeSchedule?.runCount, activeSchedule?.lastRunStatus, activeSchedule?.updatedAt, loadRuns]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return schedules.filter(item => {
      if (modeFilter !== 'all' && item.mode !== modeFilter) return false;
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (!q) return true;
      return [
        item.title,
        item.prompt,
        item.projectName ?? '',
        item.cwd ?? '',
        item.naturalLanguage ?? '',
        item.deviceName,
        item.timezone,
      ].some(field => field.toLowerCase().includes(q));
    });
  }, [modeFilter, query, schedules, statusFilter]);

  const unreadNotifications = useMemo(
    () => notifications.filter(item => !item.readAt),
    [notifications],
  );

  const sessionMap = useMemo(
    () => new Map(sessions.map(session => [session.id, session])),
    [sessions],
  );

  const orchestratorSessions = useMemo(
    () => sessions.filter(session => session.kind === 'orchestrator'),
    [sessions],
  );

  async function togglePause(item: ScheduledTaskRecord): Promise<void> {
    setBusyId(item.id);
    try {
      const action = item.status === 'active' ? 'pause' : 'resume';
      await window.echora.request<ScheduledTaskRecord>('POST', `/schedules/${encodeURIComponent(item.id)}/${action}`);
      let refreshed = true;
      try { await onRefresh(); } catch (cause) { refreshed = false; onNotify?.('操作已完成，但刷新失败', 'error', String(cause)); }
      if (refreshed) onNotify?.(action === 'pause' ? '已暂停定时任务' : '已恢复定时任务', 'success', item.title);
    } catch (cause) {
      onNotify?.('操作失败', 'error', String(cause));
    } finally {
      setBusyId(null);
    }
  }

  async function runNow(item: ScheduledTaskRecord): Promise<void> {
    setBusyId(item.id);
    try {
      await window.echora.request<ScheduledTaskRunRecord>('POST', `/schedules/${encodeURIComponent(item.id)}/run`);
      let refreshed = true;
      try { await onRefresh(); } catch (cause) { refreshed = false; onNotify?.('已触发执行，但刷新失败', 'error', String(cause)); }
      if (activeSchedule?.id === item.id) {
        await loadRuns(item.id);
      }
      if (refreshed) onNotify?.('已触发立即执行', 'success', item.title);
    } catch (cause) {
      onNotify?.('立即执行失败', 'error', String(cause));
    } finally {
      setBusyId(null);
    }
  }

  async function removeSchedule(item: ScheduledTaskRecord): Promise<void> {
    setBusyId(item.id);
    try {
      await window.echora.request<{ id: string; deleted: true }>('POST', `/schedules/${encodeURIComponent(item.id)}/delete`);
      if (activeScheduleId === item.id) setActiveScheduleId(null);
      let refreshed = true;
      try { await onRefresh(); } catch (cause) { refreshed = false; onNotify?.('已删除，但刷新失败', 'error', String(cause)); }
      if (refreshed) onNotify?.('已删除定时任务', 'info', item.title);
    } catch (cause) {
      onNotify?.('删除失败', 'error', String(cause));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="sched-shell">
      <div className="sched-main">
        <div className="sched-controls-bar">
          <div className="sched-filters">
            <div className="tasks-segmented" role="radiogroup" aria-label="执行模式筛选">
              {([
                { value: 'all', label: '全部模式' },
                { value: 'new_session', label: '新会话' },
                { value: 'trigger', label: '当前会话触发' },
              ] as const).map(option => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={modeFilter === option.value}
                  className={modeFilter === option.value ? 'selected' : ''}
                  onClick={() => setModeFilter(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <select
              className="sched-select"
              aria-label="状态筛选"
              value={statusFilter}
              onChange={event => setStatusFilter(event.target.value as 'all' | ScheduledTaskStatus)}
            >
              <option value="all">全部状态</option>
              <option value="active">调度中</option>
              <option value="paused">已暂停</option>
              <option value="completed">已完成</option>
              <option value="error">异常</option>
            </select>
            <input
              type="search"
              className="sched-search"
              aria-label="搜索定时任务"
              placeholder="搜索标题、提示词、项目或规则…"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
          </div>
          <div className="sched-actions-bar">
            <button
              type="button"
              className={`sched-notif-btn ${unreadNotifications.length ? 'has-unread' : ''}`}
              onClick={() => setShowNotifications(open => !open)}
              title="跨端完成通知"
            >
              <Bell size={14} />
              <span>通知</span>
              {unreadNotifications.length > 0 ? (
                <span className="sched-notif-badge">{unreadNotifications.length}</span>
              ) : null}
            </button>
            <button
              type="button"
              className="tasks-new-button"
              onClick={() => setEditorState({ open: true, editing: null })}
            >
              <Plus size={14} />
              <span>新建定时任务</span>
            </button>
          </div>
        </div>

        {showNotifications ? (
          <section className="sched-notifications-panel" aria-label="跨端完成通知">
            <header>
              <div className="sched-notifications-title">
                <Bell size={14} />
                <strong>跨端完成通知</strong>
                <span>{unreadNotifications.length} 条未读</span>
              </div>
              <div className="sched-notifications-actions">
                {unreadNotifications.length > 0 ? (
                  <button type="button" onClick={() => void onMarkAllNotificationsRead()}>
                    全部标为已读
                  </button>
                ) : null}
                <button type="button" aria-label="收起通知" onClick={() => setShowNotifications(false)}>
                  <X size={13} />
                </button>
              </div>
            </header>
            {notifications.length === 0 ? (
              <p className="sched-notifications-empty">暂无定时任务完成通知。后台运行结束后会自动同步到所有已连接客户端。</p>
            ) : (
              <ul className="sched-notifications-list">
                {notifications.slice(0, 20).map(item => (
                  <li key={item.id} className={item.readAt ? 'is-read' : 'is-unread'}>
                    <div className="sched-notif-copy">
                      <div className="sched-notif-head">
                        <span className={`sched-status-dot status-${item.status}`} />
                        <strong>{item.scheduleTitle}</strong>
                        <span className="sched-pill subtle">{runStatusLabel(item.status)}</span>
                        <span className="sched-pill subtle">{item.deviceName}</span>
                        <time>{formatDateTimeInZone(item.createdAt, defaultTimeZone())}</time>
                      </div>
                      <p>{item.error ?? item.summary ?? '执行已结束'}</p>
                    </div>
                    <div className="sched-notif-buttons">
                      {item.sessionId ? (
                        <button
                          type="button"
                          onClick={() => {
                            void onMarkNotificationRead(item.id);
                            onOpenSession(item.sessionId!);
                          }}
                        >
                          <ExternalLink size={12} />
                          打开会话
                        </button>
                      ) : null}
                      {!item.readAt ? (
                        <button type="button" onClick={() => void onMarkNotificationRead(item.id)}>
                          已读
                        </button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}

        {filtered.length === 0 ? (
          <div className="sched-empty">
            <CalendarClock size={28} />
            <h2>{schedules.length === 0 ? '还没有定时任务' : '没有匹配的定时任务'}</h2>
            <p>
              创建在后台常驻运行的定时触发器（唤醒当前 Orchestrator 会话）或周期性新会话任务（支持自然语言、Cron、时区与 Worktree），关闭桌面窗口后仍持续调度。
            </p>
            <button
              type="button"
              className="tasks-new-button"
              onClick={() => setEditorState({ open: true, editing: null })}
            >
              <Plus size={14} />
              <span>新建定时任务</span>
            </button>
          </div>
        ) : (
          <div className="sched-list" role="list" aria-label="定时任务列表">
            {filtered.map(item => {
              const targetSession = item.sessionId ? sessionMap.get(item.sessionId) : null;
              const creatorSession = item.createdBySessionId ? sessionMap.get(item.createdBySessionId) : null;
              const isSelected = activeSchedule?.id === item.id;
              const isBusy = busyId === item.id;
              const ruleText = describeScheduleRule(item.rule, item.timezone);
              return (
                <article
                  key={item.id}
                  role="listitem"
                  className={`sched-card ${isSelected ? 'is-selected' : ''} status-${item.status}`}
                  data-schedule-id={item.id}
                  onClick={() => setActiveScheduleId(isSelected ? null : item.id)}
                >
                  <div className="sched-card-top">
                    <div className="sched-card-title-group">
                      <span className={`sched-status-badge status-${item.status}`}>
                        {statusLabel(item.status)}
                      </span>
                      <span className={`sched-mode-badge mode-${item.mode}`}>
                        {item.mode === 'trigger' ? <Zap size={11} /> : <CalendarClock size={11} />}
                        {item.mode === 'trigger' ? 'trigger · 当前会话' : 'new_session · 新会话'}
                      </span>
                      <span className={`sched-source-badge source-${item.source}`}>
                        {item.source === 'agent' ? <Bot size={11} /> : <User size={11} />}
                        {item.source === 'agent' ? 'Agent 创建' : '用户创建'}
                      </span>
                      <h3>{item.title}</h3>
                    </div>
                    <div className="sched-card-actions" onClick={event => event.stopPropagation()}>
                      <button
                        type="button"
                        className="sched-action-btn"
                        disabled={isBusy}
                        title="立即执行一次"
                        aria-label={`立即执行 ${item.title}`}
                        onClick={() => void runNow(item)}
                      >
                        <Play size={13} />
                        <span>立即执行</span>
                      </button>
                      {item.status === 'active' || item.status === 'paused' ? (
                        <button
                          type="button"
                          className="sched-action-btn"
                          disabled={isBusy}
                          title={item.status === 'active' ? '暂停调度' : '恢复调度'}
                          aria-label={item.status === 'active' ? `暂停 ${item.title}` : `恢复 ${item.title}`}
                          onClick={() => void togglePause(item)}
                        >
                          {item.status === 'active' ? <Pause size={13} /> : <Play size={13} />}
                          <span>{item.status === 'active' ? '暂停' : '恢复'}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="sched-action-btn"
                        disabled={isBusy}
                        title="编辑定时任务"
                        aria-label={`编辑 ${item.title}`}
                        onClick={() => setEditorState({ open: true, editing: item })}
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        className="sched-action-btn"
                        title="运行历史与日志"
                        aria-label={`查看 ${item.title} 运行历史`}
                        onClick={() => setActiveScheduleId(isSelected ? null : item.id)}
                      >
                        <History size={13} />
                      </button>
                      <button
                        type="button"
                        className="sched-action-btn danger"
                        disabled={isBusy}
                        title="删除定时任务"
                        aria-label={`删除 ${item.title}`}
                        onClick={() => void removeSchedule(item)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  <p className="sched-card-prompt">{item.prompt}</p>

                  <div className="sched-card-meta-grid">
                    <span className="sched-meta-chip" title={ruleText}>
                      <Clock size={12} />
                      <span>{ruleText}</span>
                      {item.naturalLanguage ? <small>「{item.naturalLanguage}」</small> : null}
                    </span>

                    <span className="sched-meta-chip next-run">
                      <CalendarClock size={12} />
                      <span>
                        下次运行：
                        {item.nextRunAt
                          ? `${formatDateTimeInZone(item.nextRunAt, item.timezone)} (${formatCountdown(item.nextRunAt, nowMs)})`
                          : '无'}
                      </span>
                    </span>

                    <span className="sched-meta-chip">
                      <Laptop size={12} />
                      <span>{item.deviceName} ({item.deviceId})</span>
                    </span>

                    {item.mode === 'trigger' ? (
                      <span className="sched-meta-chip">
                        <Zap size={12} />
                        <span>
                          目标会话：
                          {targetSession ? (
                            <button
                              type="button"
                              className="sched-inline-link"
                              onClick={event => {
                                event.stopPropagation();
                                onOpenSession(targetSession.id);
                              }}
                            >
                              {targetSession.title}
                            </button>
                          ) : (item.sessionId ?? '已移除')}
                        </span>
                      </span>
                    ) : (
                      <>
                        <span className="sched-meta-chip" title={item.cwd ?? undefined}>
                          <Folder size={12} />
                          <span>{item.projectName || item.cwd || '未指定目录'}</span>
                        </span>
                        <span className="sched-meta-chip">
                          <GitBranch size={12} />
                          <span>{item.workspaceMode === 'worktree' ? `Worktree (${item.worktreeBaseRef || 'HEAD'})` : 'Local'}</span>
                        </span>
                        {item.model ? (
                          <span className="sched-meta-chip">
                            <span>{item.model.provider}/{item.model.modelId}{item.thinkingLevel ? ` · ${item.thinkingLevel}` : ''}</span>
                          </span>
                        ) : null}
                        {item.initialContext ? (
                          <span className="sched-meta-chip" title={item.initialContext}>
                            <span>含初始上下文</span>
                          </span>
                        ) : null}
                      </>
                    )}

                    {creatorSession && item.source === 'agent' ? (
                      <span className="sched-meta-chip">
                        <Bot size={12} />
                        <span>
                          来源会话：
                          <button
                            type="button"
                            className="sched-inline-link"
                            onClick={event => {
                              event.stopPropagation();
                              onOpenSession(creatorSession.id);
                            }}
                          >
                            {creatorSession.title}
                          </button>
                        </span>
                      </span>
                    ) : null}
                  </div>

                  <div className="sched-card-footer">
                    <span>已执行 {item.runCount} 次</span>
                    {item.lastRunAt ? (
                      <span>
                        最近运行：{formatDateTimeInZone(item.lastRunAt, item.timezone)}
                        {item.lastRunStatus ? ` · ${runStatusLabel(item.lastRunStatus)}` : ''}
                      </span>
                    ) : <span>尚未运行</span>}
                    {item.lastSessionId ? (
                      <button
                        type="button"
                        className="sched-inline-link"
                        onClick={event => {
                          event.stopPropagation();
                          onOpenSession(item.lastSessionId!);
                        }}
                      >
                        打开最近会话
                      </button>
                    ) : null}
                    {item.lastError ? (
                      <span className="sched-inline-error" title={item.lastError}>
                        <AlertCircle size={12} />
                        {item.lastError}
                      </span>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {activeSchedule ? (
        <aside className="sched-detail-drawer" aria-label={`定时任务详情：${activeSchedule.title}`}>
          <header className="sched-drawer-header">
            <div>
              <strong>{activeSchedule.title}</strong>
              <span className={`sched-status-badge status-${activeSchedule.status}`}>
                {statusLabel(activeSchedule.status)}
              </span>
            </div>
            <div className="sched-drawer-header-actions">
              <button
                type="button"
                className="tasks-icon-button"
                aria-label="刷新运行历史"
                title="刷新运行历史"
                onClick={() => void loadRuns(activeSchedule.id)}
              >
                <RefreshCw size={14} className={runsLoading ? 'spin' : ''} />
              </button>
              <button
                type="button"
                className="tasks-icon-button"
                aria-label="关闭详情"
                onClick={() => setActiveScheduleId(null)}
              >
                <X size={14} />
              </button>
            </div>
          </header>

          <div className="sched-drawer-body">
            <section className="sched-drawer-section">
              <h4>配置详情</h4>
              <dl className="sched-meta-dl">
                <div><dt>执行模式</dt><dd>{activeSchedule.mode === 'trigger' ? 'trigger（唤醒原会话）' : 'new_session（新建独立会话）'}</dd></div>
                <div><dt>创建来源</dt><dd>{activeSchedule.source === 'agent' ? 'Agent 内置工具' : '用户界面'}</dd></div>
                <div><dt>执行设备</dt><dd>{activeSchedule.deviceName} ({activeSchedule.deviceId})</dd></div>
                <div><dt>时间规则</dt><dd>{describeScheduleRule(activeSchedule.rule, activeSchedule.timezone)}</dd></div>
                <div><dt>时区</dt><dd>{activeSchedule.timezone}</dd></div>
                <div><dt>下次运行</dt><dd>{activeSchedule.nextRunAt ? formatDateTimeInZone(activeSchedule.nextRunAt, activeSchedule.timezone) : '无'}</dd></div>
                {activeSchedule.mode === 'trigger' ? (
                  <div>
                    <dt>目标会话</dt>
                    <dd>
                      {activeSchedule.sessionId ? (
                        <button
                          type="button"
                          className="sched-inline-link"
                          onClick={() => onOpenSession(activeSchedule.sessionId!)}
                        >
                          {sessionMap.get(activeSchedule.sessionId)?.title ?? activeSchedule.sessionId}
                        </button>
                      ) : '无'}
                    </dd>
                  </div>
                ) : (
                  <>
                    <div><dt>工作目录</dt><dd className="mono">{activeSchedule.cwd ?? '-'}</dd></div>
                    <div><dt>环境模式</dt><dd>{activeSchedule.workspaceMode === 'worktree' ? `Worktree (${activeSchedule.worktreeBaseRef || 'HEAD'})` : 'Local'}</dd></div>
                    <div><dt>模型</dt><dd>{activeSchedule.model ? `${activeSchedule.model.provider}/${activeSchedule.model.modelId}` : '默认模型'}{activeSchedule.thinkingLevel ? ` · ${activeSchedule.thinkingLevel}` : ''}</dd></div>
                  </>
                )}
              </dl>
              {activeSchedule.initialContext ? (
                <div className="sched-context-box">
                  <span>初始上下文</span>
                  <pre>{activeSchedule.initialContext}</pre>
                </div>
              ) : null}
              <div className="sched-context-box">
                <span>Prompt</span>
                <pre>{activeSchedule.prompt}</pre>
              </div>
            </section>

            <section className="sched-drawer-section">
              <div className="sched-section-head">
                <h4>运行历史与日志 ({runs.length})</h4>
                <button
                  type="button"
                  className="sched-action-btn"
                  disabled={busyId === activeSchedule.id}
                  onClick={() => void runNow(activeSchedule)}
                >
                  <Play size={12} />
                  <span>立即执行</span>
                </button>
              </div>

              {runs.length === 0 ? (
                <p className="sched-empty-runs">{runsLoading ? '正在加载运行记录…' : '暂无运行记录。'}</p>
              ) : (
                <div className="sched-runs-list">
                  {runs.map(run => {
                    const expanded = expandedRunIds[run.id] ?? (runs[0]?.id === run.id);
                    return (
                      <div key={run.id} className={`sched-run-item status-${run.status}`}>
                        <div className="sched-run-header">
                          <button
                            type="button"
                            className="sched-run-toggle"
                            onClick={() => setExpandedRunIds(prev => ({ ...prev, [run.id]: !expanded }))}
                          >
                            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            {run.status === 'completed'
                              ? <CheckCircle2 size={13} className="ok" />
                              : run.status === 'failed' || run.status === 'interrupted'
                                ? <AlertCircle size={13} className="err" />
                                : <Clock size={13} />}
                            <strong>{runStatusLabel(run.status)}</strong>
                            <span className="sched-pill subtle">{run.triggerKind === 'manual' ? '手动' : '定时'}</span>
                            <time>{formatDateTimeInZone(run.startedAt, activeSchedule.timezone)}</time>
                            <span className="sched-run-dur">{formatDurationMs(run.startedAt, run.finishedAt)}</span>
                          </button>
                          {run.sessionId ? (
                            <button
                              type="button"
                              className="sched-inline-link"
                              onClick={() => onOpenSession(run.sessionId!)}
                            >
                              <ExternalLink size={12} />
                              打开会话
                            </button>
                          ) : null}
                        </div>
                        {run.branch ? (
                          <div className="sched-run-branch">
                            <GitBranch size={11} />
                            <span>{run.branch}</span>
                          </div>
                        ) : null}
                        {run.summary ? <p className="sched-run-summary">{run.summary}</p> : null}
                        {run.error ? <p className="sched-run-error">{run.error}</p> : null}
                        {expanded ? (
                          <div className="sched-run-logs">
                            {run.logs.map((entry, idx) => (
                              <div key={`${run.id}-log-${idx}`} className={`sched-log-line level-${entry.level}`}>
                                <time>{formatDateTimeInZone(entry.timestamp, activeSchedule.timezone).slice(11)}</time>
                                <span className="sched-log-level">{entry.level.toUpperCase()}</span>
                                <span className="sched-log-msg">{entry.message}</span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </aside>
      ) : null}

      {editorState.open ? (
        <ScheduleEditorDialog
          editing={editorState.editing}
          projects={projects}
          orchestratorSessions={orchestratorSessions}
          clientId={clientId}
          device={device}
          initialProjectId={initialProjectId}
          onClose={() => setEditorState({ open: false, editing: null })}
          onSaved={async saved => {
            setEditorState({ open: false, editing: null });
            setActiveScheduleId(saved.id);
            await onRefresh();
            onNotify?.(editorState.editing ? '定时任务已更新' : '定时任务已创建', 'success', saved.title);
          }}
        />
      ) : null}
    </div>
  );
}

function initialInputMode(editing: ScheduledTaskRecord | null): RuleInputMode {
  if (!editing) return 'natural';
  if (editing.naturalLanguage) return 'natural';
  return editing.rule.kind;
}

function ScheduleEditorDialog({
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

  // Target session for trigger
  const [targetSessionId, setTargetSessionId] = useState(
    editing?.sessionId ?? orchestratorSessions[0]?.id ?? '',
  );

  // Target workspace for new_session
  const [projectId, setProjectId] = useState<string>(editing?.projectId ?? defaultProject?.id ?? '');
  const [cwd, setCwd] = useState<string>(editing?.cwd ?? defaultProject?.path ?? '');
  const [workspaceMode, setWorkspaceMode] = useState<'local' | 'worktree'>(editing?.workspaceMode ?? 'local');
  const [worktreeBaseRef, setWorktreeBaseRef] = useState(editing?.worktreeBaseRef ?? 'HEAD');
  const [deviceId, setDeviceId] = useState(editing?.deviceId ?? device.id);

  // Model
  const [modelKey, setModelKey] = useState(
    editing?.model ? `${editing.model.provider}/${editing.model.modelId}` : '',
  );
  const [thinkingLevel, setThinkingLevel] = useState<string>(editing?.thinkingLevel ?? '');

  // Schedule rule state
  const [inputMode, setInputMode] = useState<RuleInputMode>(() => initialInputMode(editing));
  const [timezone, setTimezone] = useState(editing?.timezone ?? defaultTimeZone());
  const [naturalText, setNaturalText] = useState(editing?.naturalLanguage ?? '每天 09:00');
  const [onceDateTime, setOnceDateTime] = useState(() => {
    const base = editing?.rule.kind === 'once'
      ? new Date(editing.rule.runAt)
      : new Date(Date.now() + 10 * 60_000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}T${pad(base.getHours())}:${pad(base.getMinutes())}`;
  });
  const [delayValue, setDelayValue] = useState(() => {
    if (editing?.rule.kind === 'delay') {
      if (editing.rule.delaySeconds % 3600 === 0) return editing.rule.delaySeconds / 3600;
      if (editing.rule.delaySeconds % 60 === 0) return editing.rule.delaySeconds / 60;
      return editing.rule.delaySeconds;
    }
    return 10;
  });
  const [delayUnit, setDelayUnit] = useState<'seconds' | 'minutes' | 'hours'>(() => {
    if (editing?.rule.kind === 'delay') {
      if (editing.rule.delaySeconds % 3600 === 0) return 'hours';
      if (editing.rule.delaySeconds % 60 === 0) return 'minutes';
      return 'seconds';
    }
    return 'minutes';
  });
  const [intervalValue, setIntervalValue] = useState(() => {
    if (editing?.rule.kind === 'interval') {
      if (editing.rule.intervalSeconds % 3600 === 0) return editing.rule.intervalSeconds / 3600;
      if (editing.rule.intervalSeconds % 60 === 0) return editing.rule.intervalSeconds / 60;
      return editing.rule.intervalSeconds;
    }
    return 15;
  });
  const [intervalUnit, setIntervalUnit] = useState<'seconds' | 'minutes' | 'hours'>(() => {
    if (editing?.rule.kind === 'interval') {
      if (editing.rule.intervalSeconds % 3600 === 0) return 'hours';
      if (editing.rule.intervalSeconds % 60 === 0) return 'minutes';
      return 'seconds';
    }
    return 'minutes';
  });
  const [timeHour, setTimeHour] = useState(() => (
    editing?.rule.kind === 'daily' || editing?.rule.kind === 'weekly' || editing?.rule.kind === 'monthly'
      ? editing.rule.hour
      : 9
  ));
  const [timeMinute, setTimeMinute] = useState(() => (
    editing?.rule.kind === 'daily' || editing?.rule.kind === 'weekly' || editing?.rule.kind === 'monthly'
      ? editing.rule.minute
      : 0
  ));
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(() => (
    editing?.rule.kind === 'weekly' ? editing.rule.daysOfWeek : [1, 2, 3, 4, 5]
  ));
  const [dayOfMonth, setDayOfMonth] = useState(() => (
    editing?.rule.kind === 'monthly' ? editing.rule.dayOfMonth : 1
  ));
  const [cronExpression, setCronExpression] = useState(() => (
    editing?.rule.kind === 'cron' ? editing.rule.expression : '0 9 * * 1-5'
  ));
  const [startPaused, setStartPaused] = useState(editing?.status === 'paused');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const composerModel = useComposerModel(undefined, setError);

  const timezoneOptions = useMemo(() => {
    const set = new Set([defaultTimeZone(), timezone, ...COMMON_TIMEZONES].filter(Boolean));
    return [...set];
  }, [timezone]);

  const preview = useMemo(() => {
    try {
      if (!isValidTimeZone(timezone)) {
        return { error: `无效的 IANA 时区：${timezone}`, description: null, upcoming: [] as string[], rule: null as ScheduleRule | null };
      }
      if (inputMode === 'natural') {
        const parsed = parseNaturalSchedule(naturalText, timezone);
        return { error: null, description: parsed.description, upcoming: parsed.upcomingRuns, rule: parsed.rule };
      }
      const mult = (unit: 'seconds' | 'minutes' | 'hours') => (unit === 'hours' ? 3600 : unit === 'minutes' ? 60 : 1);
      let rule: ScheduleRule;
      switch (inputMode) {
        case 'once': {
          const ms = Date.parse(onceDateTime);
          if (Number.isNaN(ms)) throw new Error('请选择有效的日期时间');
          rule = { kind: 'once', runAt: new Date(ms).toISOString() };
          break;
        }
        case 'delay':
          rule = { kind: 'delay', delaySeconds: Math.max(1, Math.round(delayValue * mult(delayUnit))) };
          break;
        case 'interval':
          rule = { kind: 'interval', intervalSeconds: Math.max(1, Math.round(intervalValue * mult(intervalUnit))) };
          break;
        case 'daily':
          rule = { kind: 'daily', hour: timeHour, minute: timeMinute };
          break;
        case 'weekly':
          if (!daysOfWeek.length) throw new Error('请至少选择一个星期');
          rule = { kind: 'weekly', daysOfWeek, hour: timeHour, minute: timeMinute };
          break;
        case 'monthly':
          rule = { kind: 'monthly', dayOfMonth, hour: timeHour, minute: timeMinute };
          break;
        case 'cron':
          rule = { kind: 'cron', expression: cronExpression };
          break;
      }
      const normalized = normalizeScheduleRule(rule);
      const upcoming = previewUpcomingRuns(normalized, timezone, 3);
      if (!computeNextRunAt(normalized, timezone)) {
        return { error: '所选执行时间已早于当前时间', description: describeScheduleRule(normalized, timezone), upcoming: [], rule: normalized };
      }
      return { error: null, description: describeScheduleRule(normalized, timezone), upcoming, rule: normalized };
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : String(cause), description: null, upcoming: [], rule: null };
    }
  }, [cronExpression, dayOfMonth, daysOfWeek, delayUnit, delayValue, inputMode, intervalUnit, intervalValue, naturalText, onceDateTime, timeHour, timeMinute, timezone]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!prompt.trim()) {
      setError('请填写执行时发送的 Prompt。');
      return;
    }
    if (preview.error || !preview.rule) {
      setError(preview.error ?? '请检查时间规则设置。');
      return;
    }
    if (mode === 'trigger' && !targetSessionId) {
      setError('trigger 模式必须选择一个 Orchestrator 会话。');
      return;
    }
    if (mode === 'new_session' && !cwd.trim()) {
      setError('new_session 模式必须指定工作目录。');
      return;
    }

    const selectedModel: ModelSelection | null = modelKey
      ? (() => {
          const idx = modelKey.indexOf('/');
          return idx > 0
            ? { provider: modelKey.slice(0, idx), modelId: modelKey.slice(idx + 1) }
            : null;
        })()
      : null;

    const project = projects.find(p => p.id === projectId) ?? null;

    const payload = {
      title: title.trim() || undefined,
      mode,
      ...(mode === 'trigger'
        ? { sessionId: targetSessionId }
        : {
            projectId: project?.id ?? null,
            projectName: project?.name ?? null,
            cwd: cwd.trim(),
            workspaceMode,
            worktreeBaseRef: workspaceMode === 'worktree' ? (worktreeBaseRef.trim() || 'HEAD') : null,
            deviceId: deviceId.trim() || device.id,
            deviceName: deviceId.trim() === device.id ? device.name : deviceId.trim(),
            initialContext: initialContext.trim() || null,
            model: selectedModel,
            thinkingLevel: (thinkingLevel || null) as PiThinkingLevel | null,
          }),
      prompt: prompt.trim(),
      ...(inputMode === 'natural'
        ? { naturalLanguage: naturalText.trim() }
        : { rule: preview.rule, naturalLanguage: null }),
      timezone,
      status: startPaused ? 'paused' as const : 'active' as const,
    };

    setSaving(true);
    setError(null);
    try {
      const saved = editing
        ? await window.echora.request<ScheduledTaskRecord>('PATCH', `/schedules/${encodeURIComponent(editing.id)}`, payload)
        : await window.echora.request<ScheduledTaskRecord>('POST', '/schedules', {
            ...payload,
            clientId,
            source: 'user',
          });
      await onSaved(saved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="tasks-dialog-overlay"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <section
        className="sched-editor-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={editing ? '编辑定时任务' : '新建定时任务'}
      >
        <header className="sched-editor-header">
          <div>
            <CalendarClock size={16} />
            <strong>{editing ? '编辑定时任务' : '新建定时任务'}</strong>
          </div>
          <button type="button" className="tasks-icon-button" aria-label="关闭弹窗" onClick={onClose}>
            <X size={14} />
          </button>
        </header>

        <form className="sched-editor-form" onSubmit={event => void handleSubmit(event)}>
          <div className="sched-field">
            <label>执行模式</label>
            <div className="sched-mode-grid">
              <button
                type="button"
                className={`sched-mode-card ${mode === 'new_session' ? 'active' : ''}`}
                onClick={() => setMode('new_session')}
              >
                <div>
                  <CalendarClock size={15} />
                  <strong>新会话 (new_session)</strong>
                </div>
                <p>每次触发创建独立的新会话，可配置项目、目录/Worktree、初始上下文与模型。</p>
              </button>
              <button
                type="button"
                className={`sched-mode-card ${mode === 'trigger' ? 'active' : ''}`}
                onClick={() => setMode('trigger')}
              >
                <div>
                  <Zap size={15} />
                  <strong>当前会话触发 (trigger)</strong>
                </div>
                <p>仅适用于 Orchestrator 会话；到期投递事件唤醒原会话并延续上下文（Worker 不可用）。</p>
              </button>
            </div>
          </div>

          <div className="sched-two-col">
            <div className="sched-field">
              <label htmlFor="sched-title-input">任务名称（可选）</label>
              <input
                id="sched-title-input"
                type="text"
                placeholder="例如：每日 09:00 问候 / CI 检查唤醒"
                value={title}
                onChange={event => setTitle(event.target.value)}
              />
            </div>
            <div className="sched-field">
              <label htmlFor="sched-tz-input">时区 (IANA)</label>
              <input
                id="sched-tz-input"
                list="sched-tz-list"
                value={timezone}
                onChange={event => setTimezone(event.target.value)}
              />
              <datalist id="sched-tz-list">
                {timezoneOptions.map(tz => <option key={tz} value={tz} />)}
              </datalist>
            </div>
          </div>

          <div className="sched-field">
            <label>时间规则</label>
            <div className="sched-rule-tabs" role="tablist">
              {([
                { id: 'natural', label: '自然语言' },
                { id: 'once', label: '指定时间' },
                { id: 'delay', label: '延迟执行' },
                { id: 'interval', label: '固定间隔' },
                { id: 'daily', label: '每日' },
                { id: 'weekly', label: '每周' },
                { id: 'monthly', label: '每月' },
                { id: 'cron', label: 'Cron' },
              ] as const).map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={inputMode === tab.id}
                  className={inputMode === tab.id ? 'active' : ''}
                  onClick={() => setInputMode(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {inputMode === 'natural' ? (
              <div className="sched-rule-body">
                <input
                  type="text"
                  aria-label="自然语言定时规则"
                  placeholder="例如：每天 09:00 / 5分钟后 / 每15分钟 / every day at 09:00 / 0 9 * * 1-5"
                  value={naturalText}
                  onChange={event => setNaturalText(event.target.value)}
                />
                <div className="sched-presets">
                  {QUICK_NATURAL_PRESETS.map(preset => (
                    <button key={preset} type="button" onClick={() => setNaturalText(preset)}>
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
            ) : inputMode === 'once' ? (
              <div className="sched-rule-body">
                <input
                  type="datetime-local"
                  aria-label="指定执行日期时间"
                  value={onceDateTime}
                  onChange={event => setOnceDateTime(event.target.value)}
                />
              </div>
            ) : inputMode === 'delay' ? (
              <div className="sched-rule-body sched-inline-row">
                <input
                  type="number"
                  min={1}
                  value={delayValue}
                  onChange={event => setDelayValue(Math.max(1, Number(event.target.value) || 1))}
                />
                <select value={delayUnit} onChange={event => setDelayUnit(event.target.value as 'seconds' | 'minutes' | 'hours')}>
                  <option value="seconds">秒后执行</option>
                  <option value="minutes">分钟后执行</option>
                  <option value="hours">小时后执行</option>
                </select>
              </div>
            ) : inputMode === 'interval' ? (
              <div className="sched-rule-body sched-inline-row">
                <span>每隔</span>
                <input
                  type="number"
                  min={1}
                  value={intervalValue}
                  onChange={event => setIntervalValue(Math.max(1, Number(event.target.value) || 1))}
                />
                <select value={intervalUnit} onChange={event => setIntervalUnit(event.target.value as 'seconds' | 'minutes' | 'hours')}>
                  <option value="seconds">秒</option>
                  <option value="minutes">分钟</option>
                  <option value="hours">小时</option>
                </select>
              </div>
            ) : inputMode === 'daily' ? (
              <div className="sched-rule-body sched-inline-row">
                <span>每天</span>
                <input
                  type="time"
                  value={`${String(timeHour).padStart(2, '0')}:${String(timeMinute).padStart(2, '0')}`}
                  onChange={event => {
                    const [h, m] = event.target.value.split(':').map(Number);
                    if (Number.isInteger(h) && Number.isInteger(m)) {
                      setTimeHour(h!);
                      setTimeMinute(m!);
                    }
                  }}
                />
              </div>
            ) : inputMode === 'weekly' ? (
              <div className="sched-rule-body">
                <div className="sched-weekday-row">
                  {WEEKDAY_OPTIONS.map(day => {
                    const selected = daysOfWeek.includes(day.value);
                    return (
                      <button
                        key={day.value}
                        type="button"
                        className={selected ? 'active' : ''}
                        onClick={() => setDaysOfWeek(prev =>
                          prev.includes(day.value)
                            ? prev.filter(v => v !== day.value)
                            : [...prev, day.value].sort((a, b) => a - b),
                        )}
                      >
                        周{day.label}
                      </button>
                    );
                  })}
                  <input
                    type="time"
                    value={`${String(timeHour).padStart(2, '0')}:${String(timeMinute).padStart(2, '0')}`}
                    onChange={event => {
                      const [h, m] = event.target.value.split(':').map(Number);
                      if (Number.isInteger(h) && Number.isInteger(m)) {
                        setTimeHour(h!);
                        setTimeMinute(m!);
                      }
                    }}
                  />
                </div>
              </div>
            ) : inputMode === 'monthly' ? (
              <div className="sched-rule-body sched-inline-row">
                <span>每月第</span>
                <input
                  type="number"
                  min={1}
                  max={31}
                  value={dayOfMonth}
                  onChange={event => setDayOfMonth(Math.max(1, Math.min(31, Number(event.target.value) || 1)))}
                />
                <span>日</span>
                <input
                  type="time"
                  value={`${String(timeHour).padStart(2, '0')}:${String(timeMinute).padStart(2, '0')}`}
                  onChange={event => {
                    const [h, m] = event.target.value.split(':').map(Number);
                    if (Number.isInteger(h) && Number.isInteger(m)) {
                      setTimeHour(h!);
                      setTimeMinute(m!);
                    }
                  }}
                />
              </div>
            ) : (
              <div className="sched-rule-body">
                <input
                  type="text"
                  className="mono"
                  aria-label="5段 Cron 表达式"
                  placeholder="分 时 日 月 周，例如 0 9 * * 1-5"
                  value={cronExpression}
                  onChange={event => setCronExpression(event.target.value)}
                />
              </div>
            )}

            <div className={`sched-preview-box ${preview.error ? 'has-error' : ''}`}>
              {preview.error ? (
                <span>{preview.error}</span>
              ) : (
                <>
                  <strong>{preview.description}</strong>
                  {preview.upcoming.length > 0 ? (
                    <div className="sched-preview-times">
                      下次预计执行：{preview.upcoming.map(iso => formatDateTimeInZone(iso, timezone)).join('  ·  ')}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>

          {mode === 'trigger' ? (
            <div className="sched-field">
              <label htmlFor="sched-session-select">目标 Orchestrator 会话</label>
              <select
                id="sched-session-select"
                value={targetSessionId}
                onChange={event => setTargetSessionId(event.target.value)}
              >
                {orchestratorSessions.length === 0 ? (
                  <option value="">暂无可用 Orchestrator 会话</option>
                ) : (
                  orchestratorSessions.map(session => (
                    <option key={session.id} value={session.id}>
                      {session.title} ({session.cwd})
                    </option>
                  ))
                )}
              </select>
            </div>
          ) : (
            <>
              <div className="sched-two-col">
                <div className="sched-field">
                  <label htmlFor="sched-project-select">项目</label>
                  <select
                    id="sched-project-select"
                    value={projectId}
                    onChange={event => {
                      const nextId = event.target.value;
                      setProjectId(nextId);
                      const chosen = projects.find(p => p.id === nextId);
                      if (chosen?.path) setCwd(chosen.path);
                    }}
                  >
                    <option value="">自定义目录</option>
                    {projects.map(project => (
                      <option key={project.id} value={project.id}>{project.name}</option>
                    ))}
                  </select>
                </div>
                <div className="sched-field">
                  <label htmlFor="sched-device-input">运行设备</label>
                  <input
                    id="sched-device-input"
                    type="text"
                    value={deviceId}
                    onChange={event => setDeviceId(event.target.value)}
                    placeholder={device.id}
                  />
                </div>
              </div>

              <div className="sched-field">
                <label htmlFor="sched-cwd-input">工作目录</label>
                <div className="sched-inline-row">
                  <input
                    id="sched-cwd-input"
                    type="text"
                    className="mono"
                    value={cwd}
                    onChange={event => setCwd(event.target.value)}
                    placeholder="/absolute/path/to/project"
                  />
                  <button
                    type="button"
                    className="sched-action-btn"
                    onClick={() => {
                      void window.echora.chooseDirectory().then(picked => {
                        if (picked) setCwd(picked);
                      });
                    }}
                  >
                    选择目录
                  </button>
                </div>
              </div>

              <div className="sched-two-col">
                <div className="sched-field">
                  <label>工作区模式</label>
                  <div className="sched-inline-row">
                    <select
                      aria-label="工作区模式"
                      value={workspaceMode}
                      onChange={event => setWorkspaceMode(event.target.value as 'local' | 'worktree')}
                    >
                      <option value="local">Local（直接使用目录）</option>
                      <option value="worktree">Worktree（每次创建隔离分支与工作树）</option>
                    </select>
                    {workspaceMode === 'worktree' ? (
                      <input
                        type="text"
                        aria-label="Worktree 基准分支"
                        value={worktreeBaseRef}
                        onChange={event => setWorktreeBaseRef(event.target.value)}
                        placeholder="HEAD"
                      />
                    ) : null}
                  </div>
                </div>
                <div className="sched-field">
                  <label>模型与思考强度</label>
                  <div className="sched-inline-row">
                    <select
                      aria-label="模型选择"
                      value={modelKey}
                      onChange={event => setModelKey(event.target.value)}
                    >
                      <option value="">默认模型</option>
                      {composerModel.picker.models.map(item => {
                        const key = `${item.provider}/${item.modelId}`;
                        return (
                          <option key={key} value={key}>
                            {item.provider} / {item.name || item.modelId}
                          </option>
                        );
                      })}
                    </select>
                    <select
                      aria-label="思考强度"
                      value={thinkingLevel}
                      onChange={event => setThinkingLevel(event.target.value)}
                    >
                      <option value="">默认强度</option>
                      <option value="off">off</option>
                      <option value="minimal">minimal</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                      <option value="max">max</option>
                    </select>
                  </div>
                </div>
              </div>

              <div className="sched-field">
                <label htmlFor="sched-context-input">初始上下文（可选）</label>
                <textarea
                  id="sched-context-input"
                  rows={2}
                  placeholder="每次创建新会话时附带的背景说明、约束或检查清单…"
                  value={initialContext}
                  onChange={event => setInitialContext(event.target.value)}
                />
              </div>
            </>
          )}

          <div className="sched-field">
            <label htmlFor="sched-prompt-input">
              {mode === 'trigger' ? '唤醒提示词 (Prompt)' : '初始提示词 (Prompt)'}
            </label>
            <textarea
              id="sched-prompt-input"
              rows={3}
              required
              placeholder={mode === 'trigger'
                ? '到期唤醒原会话时投递的说明，例如：检查部署流水线状态并汇报结果'
                : '每次触发在新会话中发送的初始 prompt，例如：hello'}
              value={prompt}
              onChange={event => setPrompt(event.target.value)}
            />
          </div>

          <label className="sched-checkbox-row">
            <input
              type="checkbox"
              checked={startPaused}
              onChange={event => setStartPaused(event.target.checked)}
            />
            <span>保存为暂停状态（稍后手动恢复调度）</span>
          </label>

          {error ? <div className="sched-form-error" role="alert">{error}</div> : null}

          <footer className="sched-editor-footer">
            <button type="button" className="sched-action-btn" disabled={saving} onClick={onClose}>
              取消
            </button>
            <button type="submit" className="tasks-new-button" disabled={saving || Boolean(preview.error)}>
              {saving ? '保存中…' : editing ? '保存修改' : '创建定时任务'}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}
