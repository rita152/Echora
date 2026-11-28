import { useEffect, useRef, useState } from 'react';
import type { RemoteDeviceSummary } from '../../desktop/contracts.js';
import type { SidebarProject } from '../sidebar-state.js';
import { Icon } from '../Icon.js';
import type { BoardLens, BoardPreferences, BoardQuickFilter, BoardSummaryCounts } from './board-model.js';

export type BoardCreateModeChoice = 'task' | 'github' | 'worktree' | 'schedule';

export function BoardSidebar({
  sidebarOpen,
  projects,
  devices,
  preferences,
  counts,
  refreshing,
  onRefresh,
  onOpenCreate,
  onUpdatePreferences,
}: {
  sidebarOpen: boolean;
  projects: readonly SidebarProject[];
  devices: readonly RemoteDeviceSummary[];
  preferences: BoardPreferences;
  counts: BoardSummaryCounts;
  refreshing: boolean;
  onRefresh(): void;
  onOpenCreate(mode: BoardCreateModeChoice): void;
  onUpdatePreferences(patch: Partial<BoardPreferences>): void;
}) {
  const [splitMenuOpen, setSplitMenuOpen] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!splitMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!splitRef.current?.contains(event.target as Node)) {
        setSplitMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [splitMenuOpen]);

  const lenses: Array<{
    id: BoardLens;
    label: string;
    icon: string;
    badge?: string | number;
    dot?: 'attention' | 'review';
  }> = [
    { id: 'kanban', label: '看板', icon: 'navigation-board', badge: counts.total },
    { id: 'list', label: '列表', icon: 'panel-files', badge: counts.total },
    {
      id: 'review',
      label: '代码审查',
      icon: 'activity',
      badge: counts.inReview,
      dot: counts.inReview > 0 ? 'review' : undefined,
    },
    {
      id: 'worktrees',
      label: '工作树',
      icon: 'project-worktree',
      badge: counts.dirtyOrRunningWorktrees || undefined,
    },
    {
      id: 'scheduled',
      label: '定时任务',
      icon: 'goal-summary',
      badge: counts.unreadScheduleNotifications > 0
        ? `${counts.activeSchedules} · ${counts.unreadScheduleNotifications}`
        : counts.activeSchedules,
      dot: counts.unreadScheduleNotifications > 0 ? 'attention' : undefined,
    },
  ];

  const quickFilters: Array<{
    id: BoardQuickFilter;
    label: string;
    badge?: number;
  }> = [
    { id: 'needs_you', label: '待我处理', badge: counts.needsYou },
    { id: 'active', label: '运行中', badge: counts.active },
    { id: 'all', label: '全部任务', badge: counts.total },
  ];

  return (
    <aside
      className="board-sidebar"
      aria-label="看板导航"
      aria-hidden={!sidebarOpen}
      inert={!sidebarOpen}
    >
      <div className="sidebar-brand board-sidebar-header">
        <div className="sidebar-brand-mode" title="看板">
          <strong>看板</strong>
        </div>
        <div className="sidebar-brand-actions">
          <button
            type="button"
            title="刷新看板"
            aria-label="刷新看板"
            disabled={refreshing}
            onClick={onRefresh}
          >
            <Icon name="settings-refresh" />
          </button>
        </div>
      </div>

      <div className="board-sidebar-split-wrap" ref={splitRef}>
        <button
          type="button"
          className="board-sidebar-new-primary"
          onClick={() => onOpenCreate('task')}
        >
          <Icon name="sidebar-new-chat" size={15} />
          <span>新建任务</span>
        </button>
        <button
          type="button"
          className="board-sidebar-new-caret"
          aria-label="更多新建选项"
          aria-expanded={splitMenuOpen}
          onClick={() => setSplitMenuOpen(v => !v)}
        >
          <Icon name="chevron-down" size={12} />
        </button>
        {splitMenuOpen ? (
          <div
            className="board-popup-menu"
            role="menu"
            style={{ position: 'absolute', left: 0, right: 0, top: 36 }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setSplitMenuOpen(false);
                onOpenCreate('task');
              }}
            >
              <Icon name="sidebar-new-chat" size={14} />
              <span>快速任务 / 草稿</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setSplitMenuOpen(false);
                onOpenCreate('github');
              }}
            >
              <Icon name="pull-request" size={14} />
              <span>从 GitHub Issue / PR 导入</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setSplitMenuOpen(false);
                onOpenCreate('worktree');
              }}
            >
              <Icon name="project-worktree" size={14} />
              <span>新建隔离 Worktree</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setSplitMenuOpen(false);
                onOpenCreate('schedule');
              }}
            >
              <Icon name="goal-summary" size={14} />
              <span>新建定时任务</span>
            </button>
          </div>
        ) : null}
      </div>

      <div className="board-sidebar-scroll">
        <section className="board-sidebar-section" aria-label="视图切换">
          <div className="board-sidebar-heading">
            <span>工作视图</span>
          </div>
          <div className="board-sidebar-list">
            {lenses.map(lens => (
              <button
                key={lens.id}
                type="button"
                className={`board-sidebar-item ${preferences.lens === lens.id ? 'active' : ''}`}
                aria-current={preferences.lens === lens.id ? 'page' : undefined}
                onClick={() => onUpdatePreferences({ lens: lens.id })}
              >
                <Icon name={lens.icon} size={15} />
                <span className="truncate">{lens.label}</span>
                <span className="board-sidebar-badge">
                  {lens.dot ? <span className={`board-attention-dot ${lens.dot === 'review' ? 'is-review' : ''}`} /> : null}
                  {lens.badge !== undefined ? lens.badge : null}
                </span>
              </button>
            ))}
          </div>
        </section>

        <section className="board-sidebar-section" aria-label="快捷筛选">
          <div className="board-sidebar-heading">
            <span>状态聚焦</span>
          </div>
          <div className="board-sidebar-list">
            {quickFilters.map(filter => (
              <button
                key={filter.id}
                type="button"
                className={`board-sidebar-item ${preferences.quickFilter === filter.id ? 'active' : ''}`}
                onClick={() => onUpdatePreferences({
                  quickFilter: filter.id,
                  ...(preferences.lens !== 'kanban' && preferences.lens !== 'list' ? { lens: 'kanban' } : {}),
                })}
              >
                <span className="truncate">{filter.label}</span>
                <span className="board-sidebar-badge">{filter.badge ?? 0}</span>
              </button>
            ))}
          </div>
        </section>

        {devices.length > 1 ? (
          <section className="board-sidebar-section" aria-label="设备范围">
            <div className="board-sidebar-heading">
              <span>设备范围</span>
            </div>
            <select
              className="board-device-select"
              aria-label="按设备筛选"
              value={preferences.deviceFilter}
              onChange={event => onUpdatePreferences({ deviceFilter: event.target.value })}
            >
              <option value="all">全部设备 ({devices.length})</option>
              {devices.map(dev => (
                <option key={dev.id} value={dev.id}>
                  {dev.mode === 'local' ? `此计算机 (${dev.name})` : `${dev.name} (${dev.platform})`}
                </option>
              ))}
            </select>
          </section>
        ) : null}

        <section className="board-sidebar-section" aria-label="项目范围">
          <div className="board-sidebar-heading">
            <span>项目</span>
          </div>
          <div className="board-sidebar-list">
            <button
              type="button"
              className={`board-sidebar-item ${preferences.activeProjectId === null ? 'active' : ''}`}
              onClick={() => onUpdatePreferences({ activeProjectId: null })}
            >
              <Icon name="folder" size={15} />
              <span className="truncate">全部项目</span>
              <span className="board-sidebar-badge">{counts.total}</span>
            </button>
            {projects.length === 0 ? (
              <div className="sidebar-placeholder">暂无项目</div>
            ) : (
              projects.map(project => {
                const stat = counts.byProject.get(project.id) ?? { total: 0, attention: 0 };
                const active = preferences.activeProjectId === project.id;
                return (
                  <button
                    key={project.id}
                    type="button"
                    className={`board-sidebar-item ${active ? 'active' : ''}`}
                    onClick={() => onUpdatePreferences({
                      activeProjectId: project.id,
                      ...(preferences.lens === 'kanban' ? {} : { lens: 'kanban' }),
                    })}
                  >
                    <Icon name="folder" size={15} />
                    <span className="truncate">{project.name}</span>
                    <span className="board-sidebar-badge">
                      {stat.attention > 0 ? <span className="board-attention-dot" title={`${stat.attention} 项待处理`} /> : null}
                      {stat.total}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>
      </div>
    </aside>
  );
}
