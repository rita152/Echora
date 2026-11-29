import type { SidebarProject } from '../sidebar-state.js';
import { Icon } from '../Icon.js';

export interface BoardGitHubSyncSummary {
  syncing: boolean;
  authenticated: boolean;
  unauthenticated: boolean;
  hasGitRepos: boolean;
  syncedCount: number;
  lastError: string | null;
}

interface BoardSidebarProjectStat {
  open: number;
  active: number;
  attention: number;
}

export function BoardSidebar({
  sidebarOpen,
  projects,
  activeProjectId,
  allOpenCount,
  allHasActivity,
  projectStats,
  refreshing,
  githubSync,
  onSelectProject,
  onRefreshAndSync,
  onOpenGitHubCredentials,
}: {
  sidebarOpen: boolean;
  projects: readonly SidebarProject[];
  activeProjectId: string | null;
  allOpenCount: number;
  allHasActivity: boolean;
  projectStats: ReadonlyMap<string, BoardSidebarProjectStat>;
  refreshing: boolean;
  githubSync: BoardGitHubSyncSummary;
  onSelectProject(projectId: string | null): void;
  onRefreshAndSync(): void;
  onOpenGitHubCredentials(): void;
}) {
  const busy = refreshing || githubSync.syncing;

  const syncLabel = githubSync.syncing
    ? '同步中…'
    : !githubSync.hasGitRepos
      ? '无 Git 仓库'
      : githubSync.unauthenticated
        ? '未配置 GitHub'
        : githubSync.lastError
          ? 'GitHub 同步异常'
          : githubSync.syncedCount > 0
            ? `GitHub 已同步 · ${githubSync.syncedCount}`
            : githubSync.authenticated
              ? 'GitHub 已同步'
              : '未配置 GitHub';

  const syncDotClass = githubSync.syncing
    ? 'is-syncing'
    : githubSync.lastError || githubSync.unauthenticated
      ? 'is-warn'
      : githubSync.authenticated || githubSync.syncedCount > 0
        ? 'is-ok'
        : '';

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
            title="刷新并同步 GitHub"
            aria-label="刷新并同步 GitHub"
            disabled={busy}
            onClick={onRefreshAndSync}
          >
            <Icon name="settings-refresh" className={busy ? 'board-spin' : ''} />
          </button>
        </div>
      </div>

      <div className="board-sidebar-scroll">
        <section className="board-sidebar-section" aria-label="项目范围">
          <div className="board-sidebar-heading">
            <span>项目</span>
          </div>
          <div className="board-sidebar-list">
            <button
              type="button"
              className={`board-sidebar-item ${activeProjectId === null ? 'active' : ''}`}
              aria-current={activeProjectId === null ? 'page' : undefined}
              onClick={() => onSelectProject(null)}
            >
              <Icon name="folder" size={15} />
              <span className="truncate">全部项目</span>
              <span className="board-sidebar-badge">
                {allHasActivity ? <span className="board-attention-dot" aria-hidden="true" /> : null}
                {allOpenCount}
              </span>
            </button>

            {projects.length === 0 ? (
              <div className="sidebar-placeholder">暂无项目</div>
            ) : (
              projects.map(project => {
                const stat = projectStats.get(project.id) ?? { open: 0, active: 0, attention: 0 };
                const active = activeProjectId === project.id;
                return (
                  <button
                    key={project.id}
                    type="button"
                    className={`board-sidebar-item ${active ? 'active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => onSelectProject(project.id)}
                  >
                    <Icon name="folder" size={15} />
                    <span className="truncate">{project.name}</span>
                    <span className="board-sidebar-badge">
                      {stat.attention > 0 ? (
                        <span className="board-attention-dot" title={`${stat.attention} 项需要关注`} />
                      ) : stat.active > 0 ? (
                        <span className="board-attention-dot is-active" title={`${stat.active} 项执行中`} />
                      ) : null}
                      {stat.open}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>
      </div>

      <footer className="board-sidebar-footer">
        <div
          className="board-sidebar-sync-row"
          title={githubSync.lastError ?? syncLabel}
        >
          <span className={`board-sidebar-sync-dot ${syncDotClass}`} aria-hidden="true" />
          <span className="truncate">{syncLabel}</span>
        </div>
        <button
          type="button"
          className="board-sidebar-gh-btn"
          onClick={onOpenGitHubCredentials}
        >
          <Icon name="pull-request" size={14} />
          <span>GitHub 凭据</span>
        </button>
      </footer>
    </aside>
  );
}
