import { Icon } from './Icon';
import './sidebar-settings.css';

export function SidebarSettings({ onOpen }: { onOpen(): void }) {
  return <div className="sidebar-footer">
    <button className="settings-button" aria-label="设置" onClick={onOpen}>
      <Icon name="profile-settings" size={16} />
      <span>设置</span>
    </button>
    <button aria-label="帮助" className="sidebar-help" disabled><Icon name="help" size={18} /></button>
  </div>;
}
