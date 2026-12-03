import {
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import type { SessionRecord } from '../src/domain.js';
import type { DesktopBootstrap } from '../desktop/contracts.js';
import { fontSizeRanges, readFontSize, type ThemeMode } from './theme';
import { CustomPage, type CustomPageProjectOption } from './CustomPage';
import { GitHubAccountPanel } from './GitHubAccountPanel';
import { CodingAgentsPanel } from './CodingAgentsPanel';
import { ProviderAccountsPanel } from './ProviderAccountsPanel';
import { TokenUsagePanel } from './TokenUsagePanel';
import { WorktreeSettingsPanel } from './WorktreeSettingsPanel';
import { Icon } from './Icon';
import './pages.css';

export { CustomPage, type CustomPageProjectOption };

interface SettingsProps {
  bootstrap: DesktopBootstrap;
  theme: ThemeMode;
  onThemeChange(theme: ThemeMode): void;
  onClose(): void;
  session: SessionRecord | null;
  projects?: ReadonlyArray<CustomPageProjectOption>;
  activeCwd?: string | null;
  initialSection?: string;
  sectionRequestKey?: number;
  environmentDefaultOpen: boolean;
  onEnvironmentDefaultOpenChange(value: boolean): void;
  environmentShowRepository?: boolean;
  onEnvironmentShowRepositoryChange?(value: boolean): void;
  environmentShowPullRequest?: boolean;
  onEnvironmentShowPullRequestChange?(value: boolean): void;
  environmentShowEditor?: boolean;
  onEnvironmentShowEditorChange?(value: boolean): void;
  onOpenArchived(): void;
}

interface SettingsNavItem {
  id: string;
  label: string;
  description: string;
  icon: string;
  keywords: string;
}

const settingsNavigation: ReadonlyArray<{
  label: string;
  items: ReadonlyArray<SettingsNavItem>;
}> = [
  {
    label: '个人',
    items: [
      {
        id: 'general',
        label: '常规',
        description: '配置应用语言、后台行为与右侧环境面板显示',
        icon: 'settings-general-settings',
        keywords: 'general 语言 后台 归档 聊天 编辑器 排队 环境面板 仓库 拉取请求',
      },
      {
        id: 'appearance',
        label: '外观',
        description: '切换浅色或深色主题，并调整界面与代码字号',
        icon: 'settings-appearance',
        keywords: 'appearance theme 主题 系统 浅色 深色 字体 字号 代码',
      },
      {
        id: 'agent',
        label: '配置',
        description: '管理多 Provider 订阅 OAuth 登录、API Key 配置与执行设备信息',
        icon: 'settings-agent',
        keywords: 'agent pi provider 订阅 oauth api key 模型 认证 登录 切换 设备 数据目录 客户端 版本',
      },
      {
        id: 'usage',
        label: '用量统计',
        description: '按客户端、Provider 与模型、执行设备及多 Agent 角色统计 Token 消耗',
        icon: 'project-marker-bar-chart',
        keywords: 'usage token 用量 统计 消耗 费用 缓存 模型 客户端 多设备 orchestrator worker side chat 定时任务 跨端',
      },
      {
        id: 'personalization',
        label: '个性化',
        description: '管理个人偏好与对话交互体验',
        icon: 'settings-personalization',
        keywords: 'personalization 偏好 习惯',
      },
    ],
  },
  {
    label: '集成',
    items: [
      {
        id: 'plugins',
        label: '插件',
        description: '管理当前项目的插件、技能与 MCP 服务',
        icon: 'settings-plugins-settings',
        keywords: 'plugins extensions skills mcp prompts 技能 提示词 模板',
      },
    ],
  },
  {
    label: '编码',
    items: [
      {
        id: 'hooks',
        label: '钩子',
        description: '查看当前项目生效的扩展与钩子行为',
        icon: 'settings-hooks-settings',
        keywords: 'hooks 扩展 生命周期',
      },
      {
        id: 'git',
        label: 'Git',
        description: '配置 GitHub 账号凭据、数据接入方式与后台刷新频率',
        icon: 'settings-git-settings',
        keywords: 'git github token pat cli 同步 刷新 凭据 仓库',
      },
    ],
  },
];

function SettingsRow({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="reference-settings-row">
      <div className="reference-settings-row-info">
        <span>{label}</span>
        {description && <p>{description}</p>}
      </div>
      <div className="reference-settings-value">{children}</div>
    </div>
  );
}

function resolveSettingsSection(section?: string): string {
  if (section && settingsNavigation.some((group) => group.items.some((item) => item.id === section))) {
    return section;
  }
  return 'general';
}

export function SettingsPage({
  bootstrap,
  theme,
  onThemeChange,
  onClose,
  session,
  projects = [],
  activeCwd = null,
  initialSection,
  sectionRequestKey,
  environmentDefaultOpen,
  onEnvironmentDefaultOpenChange,
  environmentShowRepository = true,
  onEnvironmentShowRepositoryChange,
  environmentShowPullRequest = true,
  onEnvironmentShowPullRequestChange,
  environmentShowEditor = true,
  onEnvironmentShowEditorChange,
  onOpenArchived,
}: SettingsProps) {
  const [page, setPage] = useState(() => resolveSettingsSection(initialSection));
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!initialSection) return;
    setPage(resolveSettingsSection(initialSection));
    setQuery('');
  }, [initialSection, sectionRequestKey]);
  const [fontSizes, setFontSizes] = useState(() => ({
    ui: readFontSize('ui'),
    code: readFontSize('code'),
  }));
  const [fontDrafts, setFontDrafts] = useState(() => ({
    ui: String(fontSizes.ui),
    code: String(fontSizes.code),
  }));
  const currentItem = settingsNavigation
    .flatMap((group) => group.items)
    .find((item) => item.id === page)!;
  const normalizedQuery = query.trim().toLowerCase();
  const filteredNavigation = settingsNavigation
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          !normalizedQuery ||
          item.label.toLowerCase().includes(normalizedQuery) ||
          item.description.toLowerCase().includes(normalizedQuery) ||
          item.keywords.toLowerCase().includes(normalizedQuery),
      ),
    }))
    .filter((group) => group.items.length > 0);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [onClose]);
  function updateFont(kind: 'ui' | 'code', value: number) {
    setFontSizes((current) => ({ ...current, [kind]: value }));
    setFontDrafts((current) => ({ ...current, [kind]: String(value) }));
    document.documentElement.style.setProperty(`--${kind}-font-size`, `${value}px`);
    localStorage.setItem(`echora.${kind}FontSize`, String(value));
  }
  function commitFont(kind: 'ui' | 'code', min: number, max: number) {
    const draft = fontDrafts[kind].trim();
    const parsed = Number(draft);
    if (!draft || !Number.isFinite(parsed)) {
      setFontDrafts((current) => ({ ...current, [kind]: String(fontSizes[kind]) }));
      return;
    }
    updateFont(kind, Math.min(max, Math.max(min, parsed)));
  }
  return (
    <main className="reference-settings-shell" aria-label="设置">
      <aside className="reference-settings-sidebar">
        <div className="reference-settings-safe-top" />
        <div className="sidebar-brand reference-settings-brand">
          <div className="sidebar-brand-mode" title="设置">
            <strong>设置</strong>
          </div>
        </div>
        <button type="button" className="reference-settings-back" onClick={onClose}>
          <Icon name="back" size={16} />
          <span>返回应用</span>
        </button>
        <label className="reference-settings-search">
          <Icon name="search" size={15} />
          <input
            aria-label="搜索设置"
            placeholder="搜索设置…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="reference-settings-search-clear"
              aria-label="清除搜索"
              onClick={() => setQuery('')}
            >
              <Icon name="close-dialog" size={12} />
            </button>
          )}
        </label>
        <nav className="reference-settings-navigation" aria-label="设置导航">
          {filteredNavigation.length > 0 ? (
            filteredNavigation.map((group) => (
              <section key={group.label}>
                <h2>{group.label}</h2>
                <div className="reference-settings-nav-list">
                  {group.items.map((item) => (
                    <button
                      type="button"
                      key={item.id}
                      aria-current={page === item.id ? 'page' : undefined}
                      className={page === item.id ? 'selected' : ''}
                      onClick={() => setPage(item.id)}
                    >
                      <Icon name={item.icon} size={16} />
                      <span className="truncate">{item.label}</span>
                    </button>
                  ))}
                </div>
              </section>
            ))
          ) : (
            <p className="reference-settings-empty-search">没有匹配的设置项</p>
          )}
        </nav>
      </aside>
      <section className="reference-settings-main" aria-label={currentItem.label}>
        <div className="reference-settings-topbar" />
        <div className="reference-settings-scroll">
          <div
            key={page}
            className={`reference-settings-content ${page === 'appearance' ? 'reference-appearance-content' : ''} ${page === 'general' ? 'reference-general-content' : ''}`}
          >
            {page !== 'plugins' && (
              <header className="reference-settings-header">
                <h1 aria-label="设置">{currentItem.label}</h1>
                <p>{currentItem.description}</p>
              </header>
            )}
            {page === 'appearance' ? (
              <>
                <section className="reference-settings-section">
                  <h2 className="reference-theme-label">主题</h2>
                  <div className="reference-theme-options">
                    {(
                      [
                        { id: 'system', label: '系统' },
                        { id: 'light', label: '浅色' },
                        { id: 'dark', label: '深色' },
                      ] as const
                    ).map((item) => (
                      <button
                        type="button"
                        key={item.id}
                        aria-label={`${item.label}主题`}
                        aria-pressed={theme === item.id}
                        className={theme === item.id ? 'selected' : ''}
                        onClick={() => onThemeChange(item.id)}
                      >
                        <span className="reference-theme-preview">
                          <img
                            src={
                              new URL(
                                `reference/icons/settings-theme-${item.id}.svg`,
                                window.location.href,
                              ).href
                            }
                            alt=""
                          />
                        </span>
                        <span className="reference-theme-name">{item.label}</span>
                      </button>
                    ))}
                  </div>
                </section>
                <section className="reference-settings-section reference-font-settings">
                  <h2>字体</h2>
                  <div className="reference-settings-card">
                    {(
                      [
                        {
                          id: 'ui',
                          label: '界面字号',
                          description: `调整 Echora 界面的基础字号（${fontSizeRanges.ui.min}–${fontSizeRanges.ui.max} px）`,
                          min: fontSizeRanges.ui.min,
                          max: fontSizeRanges.ui.max,
                        },
                        {
                          id: 'code',
                          label: '代码字体大小',
                          description: `调整对话代码块与差异视图的基础字号（${fontSizeRanges.code.min}–${fontSizeRanges.code.max} px）`,
                          min: fontSizeRanges.code.min,
                          max: fontSizeRanges.code.max,
                        },
                      ] as const
                    ).map((item) => (
                      <SettingsRow key={item.id} label={item.label} description={item.description}>
                        <div className="reference-font-input-group">
                          <input
                            type="number"
                            aria-label={item.label}
                            value={fontDrafts[item.id]}
                            min={item.min}
                            max={item.max}
                            onChange={(event) =>
                              setFontDrafts((current) => ({
                                ...current,
                                [item.id]: event.target.value,
                              }))
                            }
                            onBlur={() => commitFont(item.id, item.min, item.max)}
                            onKeyDown={(event) => {
                              if (event.key !== 'Enter') return;
                              event.currentTarget.blur();
                            }}
                          />
                          <span>px</span>
                        </div>
                      </SettingsRow>
                    ))}
                  </div>
                </section>
              </>
            ) : page === 'general' ? (
              <>
                <section className="reference-settings-section">
                  <h2>通用</h2>
                  <div className="reference-settings-card">
                    <SettingsRow label="语言" description="应用界面显示语言">
                      <button
                        type="button"
                        className="reference-language-select"
                        disabled
                        aria-label="语言：简体中文"
                        title="当前桌面界面使用简体中文"
                      >
                        <span>简体中文</span>
                        <Icon name="chevron-down" size={12} />
                      </button>
                    </SettingsRow>
                    <SettingsRow
                      label="关闭窗口后在后台保留 Echora"
                      description="会话与任务在独立 server 中继续运行，再次打开时自动恢复。"
                    >
                      <span className="reference-switch selected" aria-label="后台运行已启用" />
                    </SettingsRow>
                  </div>
                </section>
                <section className="reference-settings-section">
                  <h2>聊天</h2>
                  <div className="reference-settings-card">
                    <SettingsRow label="已归档聊天" description="查看或恢复已归档的历史会话。">
                      <button
                        type="button"
                        className="reference-setting-pill"
                        aria-label="管理已归档聊天"
                        onClick={onOpenArchived}
                      >
                        管理
                      </button>
                    </SettingsRow>
                  </div>
                </section>
                <section className="reference-settings-section">
                  <h2>编辑器</h2>
                  <div className="reference-settings-card">
                    <SettingsRow
                      label="跟进处理方式"
                      description="Agent 运行期间发送的新消息，将在当前任务结束后自动继续处理。"
                    >
                      <span className="reference-setting-badge">排队</span>
                    </SettingsRow>
                  </div>
                </section>
                <section className="reference-settings-section">
                  <h2>环境面板</h2>
                  <div className="reference-settings-card">
                    <SettingsRow
                      label="默认展开"
                      description="打开会话时自动展开右侧工作区与环境面板。"
                    >
                      <button
                        type="button"
                        className={`reference-switch ${environmentDefaultOpen ? 'selected' : ''}`}
                        role="switch"
                        aria-label="默认展开"
                        aria-checked={environmentDefaultOpen}
                        onClick={() => onEnvironmentDefaultOpenChange(!environmentDefaultOpen)}
                      />
                    </SettingsRow>
                    {[
                      {
                        label: '代码仓库',
                        description: '显示关联的 GitHub 仓库入口，Git 状态区块始终可见。',
                        checked: environmentShowRepository,
                        onChange: onEnvironmentShowRepositoryChange,
                      },
                      {
                        label: '拉取请求',
                        description: '显示与当前会话关联的 Pull Request 及检查状态。',
                        checked: environmentShowPullRequest,
                        onChange: onEnvironmentShowPullRequestChange,
                      },
                      {
                        label: '外部编辑器',
                        description: '显示编辑器视图与外部编辑器打开方式选择器。',
                        checked: environmentShowEditor,
                        onChange: onEnvironmentShowEditorChange,
                      },
                    ].map((item) => (
                      <SettingsRow key={item.label} label={item.label} description={item.description}>
                        <button
                          type="button"
                          className={`reference-switch ${item.checked ? 'selected' : ''}`}
                          role="switch"
                          aria-label={item.label}
                          aria-checked={item.checked}
                          disabled={!item.onChange}
                          onClick={() => item.onChange?.(!item.checked)}
                        />
                      </SettingsRow>
                    ))}
                  </div>
                </section>
              </>
            ) : page === 'plugins' ? (
              <CustomPage session={session} projects={projects} activeCwd={activeCwd} embedded />
            ) : page === 'agent' ? (
              <>
                <CodingAgentsPanel />
                <ProviderAccountsPanel />
                <section className="reference-settings-section">
                  <h2>设备与数据</h2>
                  <div className="reference-settings-card">
                    <SettingsRow label="执行设备">
                      <span className="reference-settings-plain-value">{bootstrap.device.name}</span>
                    </SettingsRow>
                    <SettingsRow label="数据目录">
                      <code>{bootstrap.dataDir}</code>
                    </SettingsRow>
                    <SettingsRow label="桌面客户端 ID">
                      <code>{bootstrap.clientId}</code>
                    </SettingsRow>
                    <SettingsRow label="CLI 凭据同步" description="Pi 凭据可通过终端 Pi CLI /login 同步；Codex、Claude Code 与 Antigravity 凭据均由各自原生 CLI 托管。">
                      <code>npx --no-install pi</code>
                    </SettingsRow>
                    <SettingsRow label="版本">
                      <span className="reference-setting-badge">Echora {bootstrap.version}</span>
                    </SettingsRow>
                  </div>
                </section>
              </>
            ) : page === 'usage' ? (
              <TokenUsagePanel currentClientId={bootstrap.clientId} />
            ) : page === 'git' ? (
              <>
                <GitHubAccountPanel />
                <WorktreeSettingsPanel />
                <div className="reference-state-card">
                  Git 操作在当前项目目录或选定 Worktree 目录执行，可在右侧 Diff 面板与工作树管理页中查看与提交改动。
                </div>
              </>
            ) : (
              <div className="reference-state-card">
                {page === 'personalization'
                  ? '个性化配置将在后续功能阶段接入。'
                  : '当前项目的扩展与钩子沿用各 Coding Agent（Pi、Codex、Claude Code、Antigravity）本机配置，可在 Custom 页面查看或管理。'}
              </div>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
