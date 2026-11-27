import {
  useEffect,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { z } from 'zod';
import type { SessionRecord } from '../src/domain.js';
import type { DesktopBootstrap } from '../desktop/contracts.js';
import { fontSizeRanges, readFontSize, type ThemeMode } from './theme';
import { GitHubAccountPanel } from './GitHubAccountPanel';
import { WorktreeSettingsPanel } from './WorktreeSettingsPanel';
import { Icon } from './Icon';
import { notifyCommandCatalogInvalidated } from './composer-commands';
import './pages.css';

const resourcesSchema = z.object({
  runtime: z.object({
    skills: z.object({
      skills: z.array(
        z.object({
          name: z.string(),
          description: z.string(),
          filePath: z.string(),
        }),
      ),
      diagnostics: z.array(z.object({ message: z.string() }).passthrough()),
    }),
    promptTemplates: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        filePath: z.string().optional(),
      }),
    ),
    extensions: z.array(z.object({ path: z.string() })),
  }),
});
type Resources = z.infer<typeof resourcesSchema>['runtime'];
type ResourceTab = 'extensions' | 'skills' | 'mcp' | 'templates';

export function CustomPage({
  session,
  embedded = false,
  sidebarOpen = true,
  onResizeSidebar,
}: {
  session: SessionRecord | null;
  embedded?: boolean;
  sidebarOpen?: boolean;
  onResizeSidebar?(event: ReactPointerEvent<HTMLDivElement>): void;
}) {
  const [tab, setTab] = useState<ResourceTab>('extensions');
  const [resources, setResources] = useState<Resources | null>(null);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'installed'>('all');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let disposed = false;
    setResources(null);
    setError(null);
    setLoading(session !== null);
    if (!session) return;
    void window.echora
      .request('GET', `/sessions/${session.id}`)
      .then((raw) => {
        const loaded = resourcesSchema.parse(raw).runtime;
        if (!disposed) setResources(loaded);
      })
      .catch((cause) => {
        if (!disposed) setError(String(cause));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [session?.id, generation]);
  const items = resources
    ? tab === 'skills'
      ? resources.skills.skills.map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: skill.filePath,
        }))
      : tab === 'templates'
        ? resources.promptTemplates.map((template) => ({
            name: template.name,
            description: template.description,
            path: template.filePath ?? '',
          }))
        : tab === 'extensions'
          ? resources.extensions.map((extension) => ({
              name: extension.path.split(/[\\/]/).at(-1)!,
              description: extension.path,
              path: extension.path,
            }))
          : []
    : [];
  const visible = items.filter((item) =>
    `${item.name} ${item.description} ${item.path}`.toLowerCase().includes(query.toLowerCase()),
  );
  const title =
    tab === 'skills' ? '技能' : tab === 'mcp' ? 'MCP' : tab === 'templates' ? '提示词模板' : '插件';
  const searchPlaceholder =
    tab === 'skills'
      ? '搜索技能'
      : tab === 'mcp'
        ? '搜索 MCP 服务器'
        : tab === 'templates'
          ? '搜索提示词模板'
          : '搜索插件';
  const directoryMainContent = (
    <>
      {!embedded && (
        <header className="reference-directory-toolbar">
          <span className="reference-toolbar-spacer" />
          {!sidebarOpen && (
            <button
              className="reference-directory-refresh"
              aria-label="读取项目资源"
              title="刷新"
              disabled={!session || loading}
              onClick={() => {
                notifyCommandCatalogInvalidated();
                setGeneration((value) => value + 1);
              }}
            >
              <Icon name="settings-refresh" />
            </button>
          )}
          {tab === 'extensions' && (
            <button
              className="reference-directory-add"
              disabled
              title="插件安装将在 Custom 管理功能中提供"
            >
              添加
            </button>
          )}
        </header>
      )}
      <div className="reference-directory-scroll">
        <div className="reference-directory-content">
          <div className="reference-directory-heading">
            <h1 aria-label="Custom">{embedded ? '插件' : title}</h1>
            <p>
              {embedded
                ? '管理插件、技能和 MCP'
                : tab === 'skills'
                  ? '管理 coding agent 可用的技能'
                  : tab === 'extensions'
                    ? '连接插件，让 agent 在你的各类工具中协同工作'
                    : tab === 'mcp'
                      ? '管理 coding agent 可用的 MCP 服务器'
                      : '管理当前项目中的提示词模板'}
            </p>
          </div>
          {embedded && (
            <div className="reference-embedded-tabs">
              {(
                [
                  { id: 'extensions', name: '插件' },
                  { id: 'skills', name: '技能' },
                  { id: 'mcp', name: 'MCP' },
                  { id: 'templates', name: 'Prompts' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  aria-pressed={tab === item.id}
                  className={tab === item.id ? 'selected' : ''}
                  onClick={() => setTab(item.id)}
                >
                  {item.name}
                  {item.id === 'skills' && ` ${resources?.skills.skills.length ?? 0}`}
                </button>
              ))}
            </div>
          )}
          <div className="reference-directory-controls">
            <label className="reference-directory-search">
              <Icon name="search" />
              <input
                aria-label="搜索资源"
                placeholder={searchPlaceholder}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            {tab === 'extensions' && !embedded && (
              <div className="reference-directory-scopes" role="group" aria-label="插件筛选">
                <button
                  type="button"
                  className={scope === 'all' ? 'selected' : ''}
                  aria-pressed={scope === 'all'}
                  onClick={() => setScope('all')}
                >
                  <span className="reference-directory-scope-label">全部</span>
                </button>
                <button
                  type="button"
                  className={scope === 'installed' ? 'selected' : ''}
                  aria-pressed={scope === 'installed'}
                  onClick={() => setScope('installed')}
                >
                  <span className="reference-directory-scope-label">已安装</span>
                </button>
              </div>
            )}
          </div>
          {error && (
            <div className="reference-state-card reference-page-error" role="alert">
              {error}
              <button onClick={() => setGeneration((value) => value + 1)}>重试</button>
            </div>
          )}
          {resources?.skills.diagnostics.map((item, index) => (
            <div className="reference-state-card reference-page-error" key={index}>
              {item.message}
            </div>
          ))}
          {!session ? (
            <div className="reference-state-card">
              请先打开一个会话，再查看项目插件与技能。
            </div>
          ) : loading ? (
            <div className="reference-state-card">
              {tab === 'skills'
                ? '正在读取技能…'
                : tab === 'templates'
                  ? '正在读取提示词模板…'
                  : '正在读取插件目录…'}
            </div>
          ) : tab === 'mcp' ? (
            <div className="reference-state-card">
              当前尚未配置 MCP 服务器。MCP 的连接与管理将在 Custom 功能阶段接入。
            </div>
          ) : (
            <div
              className={`reference-resource-list ${tab === 'skills' ? 'reference-skills-list' : ''}`}
            >
              {visible.map((item) => (
                <article
                  className="reference-resource-row"
                  key={item.path || item.name}
                  title={item.path}
                >
                  <div className="reference-resource-art">
                    <Icon name={tab === 'skills' ? 'skill-cube' : 'plugins'} size={40} />
                  </div>
                  <div className="reference-resource-text">
                    <h2>{item.name}</h2>
                    <p>{item.description}</p>
                  </div>
                  <span className="reference-resource-scope">
                    {item.path.includes('/.pi/') ? '个人' : '项目'}
                  </span>
                  <span className="reference-resource-loaded">已加载</span>
                </article>
              ))}
              {!visible.length && !error && (query || embedded || tab === 'templates' || scope === 'installed') && (
                <div className="reference-state-card">
                  {query
                    ? tab === 'skills'
                      ? '没有匹配的技能'
                      : tab === 'templates'
                        ? '没有匹配的提示词模板'
                        : '没有匹配的插件'
                    : tab === 'skills'
                      ? '还没有可管理的技能'
                      : tab === 'templates'
                        ? '还没有可用的提示词模板'
                        : '还没有已安装的插件'}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
  if (embedded) {
    return (
      <main className="reference-directory embedded-directory">
        {directoryMainContent}
      </main>
    );
  }
  return (
    <main className="reference-directory custom-page">
      <aside
        className="custom-page-sidebar"
        aria-label="插件与技能导航"
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
      >
        <div className="sidebar-brand custom-page-sidebar-header">
          <div className="sidebar-brand-mode" title="插件">
            <strong>插件</strong>
          </div>
          <div className="sidebar-brand-actions">
            <button
              type="button"
              title="刷新"
              aria-label="刷新项目资源"
              disabled={!session || loading}
              onClick={() => {
                notifyCommandCatalogInvalidated();
                setGeneration((value) => value + 1);
              }}
            >
              <Icon name="settings-refresh" />
            </button>
          </div>
        </div>
        <div className="custom-sidebar-scroll">
          <section className="custom-sidebar-section" aria-label="资源分类">
            <div className="custom-sidebar-heading">
              <span>分类</span>
            </div>
            <div className="custom-sidebar-list">
              {(
                [
                  {
                    id: 'extensions',
                    name: '插件',
                    icon: 'navigation-plugins',
                    count: resources ? resources.extensions.length : null,
                  },
                  {
                    id: 'skills',
                    name: '技能',
                    icon: 'skill-cube',
                    count: resources ? resources.skills.skills.length : null,
                  },
                  {
                    id: 'mcp',
                    name: 'MCP',
                    icon: 'settings-agent',
                    count: null,
                  },
                  {
                    id: 'templates',
                    name: '提示词模板',
                    icon: 'sidebar-new-chat',
                    count: resources ? resources.promptTemplates.length : null,
                  },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`custom-sidebar-item ${tab === item.id ? 'active' : ''}`}
                  onClick={() => {
                    setTab(item.id);
                    setQuery('');
                  }}
                >
                  <Icon name={item.icon} size={16} />
                  <span className="truncate">{item.name}</span>
                  {item.count !== null && (
                    <span className="custom-sidebar-count">{item.count}</span>
                  )}
                </button>
              ))}
            </div>
          </section>
        </div>
      </aside>
      <div
        className="resize-handle custom-page-resize-handle"
        onPointerDown={onResizeSidebar}
      />
      <section className="custom-page-main" aria-label="插件与技能详情">
        {directoryMainContent}
      </section>
    </main>
  );
}

interface SettingsProps {
  bootstrap: DesktopBootstrap;
  theme: ThemeMode;
  onThemeChange(theme: ThemeMode): void;
  onClose(): void;
  session: SessionRecord | null;
  environmentDefaultOpen: boolean;
  onEnvironmentDefaultOpenChange(value: boolean): void;
  environmentShowRepository?: boolean;
  onEnvironmentShowRepositoryChange?(value: boolean): void;
  environmentShowPullRequest?: boolean;
  onEnvironmentShowPullRequestChange?(value: boolean): void;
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
        description: '查看本机 Pi 模型配置、登录命令与设备数据信息',
        icon: 'settings-agent',
        keywords: 'agent pi 模型 认证 登录 设备 数据目录 客户端 版本',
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

export function SettingsPage({
  bootstrap,
  theme,
  onThemeChange,
  onClose,
  session,
  environmentDefaultOpen,
  onEnvironmentDefaultOpenChange,
  environmentShowRepository = true,
  onEnvironmentShowRepositoryChange,
  environmentShowPullRequest = true,
  onEnvironmentShowPullRequestChange,
  onOpenArchived,
}: SettingsProps) {
  const [page, setPage] = useState('general');
  const [query, setQuery] = useState('');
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
    document.documentElement.style.setProperty(
      kind === 'ui' ? '--ui-font-size' : '--code-font-size',
      `${value}px`,
    );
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
                        unavailable: undefined,
                      },
                      {
                        label: '拉取请求',
                        description: '显示与当前会话关联的 Pull Request 及检查状态。',
                        checked: environmentShowPullRequest,
                        onChange: onEnvironmentShowPullRequestChange,
                        unavailable: undefined,
                      },
                      {
                        label: '外部编辑器',
                        description: '显示外部编辑器视图与打开方式选择器。',
                        checked: false,
                        onChange: undefined,
                        unavailable: '外部编辑器选择器将在后续阶段接入；当前可在文件标签中查看文件',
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
                          title={item.unavailable}
                          onClick={() => item.onChange?.(!item.checked)}
                        />
                      </SettingsRow>
                    ))}
                  </div>
                </section>
              </>
            ) : page === 'plugins' ? (
              <CustomPage session={session} embedded />
            ) : page === 'agent' ? (
              <>
                <section className="reference-settings-section">
                  <h2>模型与认证</h2>
                  <div className="reference-settings-card">
                    <SettingsRow
                      label="Pi 配置"
                      description="创建会话时可指定 provider 与模型 ID，留空则沿用本机 Pi 默认配置。"
                    >
                      <span className="reference-setting-badge">本机</span>
                    </SettingsRow>
                    <SettingsRow label="订阅登录" description="在终端启动 Pi 后输入 /login 完成登录认证。">
                      <code>npx --no-install pi</code>
                    </SettingsRow>
                  </div>
                </section>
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
                    <SettingsRow label="版本">
                      <span className="reference-setting-badge">Echora {bootstrap.version}</span>
                    </SettingsRow>
                  </div>
                </section>
              </>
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
                  : '当前项目的扩展与钩子沿用本机 Pi 配置。'}
              </div>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
