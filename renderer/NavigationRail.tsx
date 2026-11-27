import { Icon } from './Icon';
import './navigation-rail.css';

type RailPage = 'chat' | 'tasks' | 'worktrees' | 'custom' | 'files' | 'browser' | 'pullRequests' | 'settings';

export function NavigationRail({
  page,
  onHome,
  onTasks,
  onWorktrees,
  onPlugins,
  onPullRequests,
  onFiles,
  onBrowser,
  onSettings,
}: {
  page: RailPage;
  onHome(): void;
  onTasks(): void;
  onWorktrees(): void;
  onPlugins(): void;
  onPullRequests(): void;
  onFiles(): void;
  onBrowser(): void;
  onSettings(): void;
}) {
  function item(pageName: RailPage, label: string, icon: string, onClick: () => void) {
    const selected = page === pageName;
    return (
      <button
        type="button"
        className={`navigation-rail-item ${selected ? 'selected active' : ''}`}
        aria-label={label}
        aria-current={selected ? 'page' : undefined}
        onClick={onClick}
      >
        <Icon name={icon} size={20} />
      </button>
    );
  }

  return (
    <nav className="navigation-rail" aria-label="应用导航">
      <div className="navigation-rail-primary">
        {item('chat', '首页', 'navigation-home', onHome)}
        {item('tasks', '任务面板', 'navigation-scheduled', onTasks)}
        {item('worktrees', '工作树', 'home-worktree', onWorktrees)}
        {item('custom', '插件', 'navigation-plugins', onPlugins)}
        {item('pullRequests', '拉取请求', 'pull-request', onPullRequests)}
        {item('files', '文件', 'panel-files', onFiles)}
        {item('browser', '浏览器', 'panel-browser', onBrowser)}
      </div>
      <button
        type="button"
        className="navigation-rail-item navigation-rail-settings"
        aria-label="设置"
        onClick={onSettings}
      >
        <Icon name="navigation-settings" size={20} />
      </button>
    </nav>
  );
}
