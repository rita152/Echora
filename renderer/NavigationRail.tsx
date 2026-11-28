import { Icon } from './Icon';
import './navigation-rail.css';

type RailPage = 'chat' | 'board' | 'custom' | 'files' | 'browser' | 'settings';

export function NavigationRail({
  page,
  boardAttentionCount = 0,
  onHome,
  onBoard,
  onPlugins,
  onFiles,
  onBrowser,
  onSettings,
}: {
  page: RailPage;
  boardAttentionCount?: number;
  onHome(): void;
  onBoard(): void;
  onPlugins(): void;
  onFiles(): void;
  onBrowser(): void;
  onSettings(): void;
}) {
  function item(
    pageName: RailPage,
    label: string,
    icon: string,
    onClick: () => void,
    attentionDot = false,
  ) {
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
        {attentionDot ? <span className="navigation-rail-badge" aria-hidden="true" /> : null}
      </button>
    );
  }

  return (
    <nav className="navigation-rail" aria-label="应用导航">
      <div className="navigation-rail-primary">
        {item('chat', '首页', 'navigation-home', onHome)}
        {item('board', '看板', 'navigation-board', onBoard, boardAttentionCount > 0)}
        {item('custom', '插件', 'navigation-plugins', onPlugins)}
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
