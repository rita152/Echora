import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { z } from 'zod';
import type { SessionRecord, TaskSummary } from '../src/domain.js';
import type { DesktopBootstrap } from '../desktop/contracts.js';
import { isPending, taskLabels } from './model';
import { fontSizeRanges, readFontSize } from './theme';
import { Icon } from './Icon';
import './pages.css';

export type ThemePreference = 'light' | 'dark' | 'system';

export function TasksPage({
  sessions,
  tasks,
  onRefresh,
  onOpen,
  onNew,
}: {
  sessions: SessionRecord[];
  tasks: TaskSummary[];
  onRefresh(): Promise<void>;
  onOpen(id: string): void;
  onNew?(): void;
}) {
  const [view, setView] = useState<'list' | 'kanban'>('kanban');
  const [mode, setMode] = useState<'attention' | 'classic'>('attention');
  const [needsReview, setNeedsReview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function refresh() {
    try {
      await onRefresh();
      setError(null);
    } catch (cause) {
      setError(String(cause));
    }
  }
  const needsReviewActive = view === 'kanban' && mode === 'attention' && needsReview;
  const visible = tasks.filter(
    (task) =>
      !needsReviewActive || task.status === 'failed' || task.status === 'interrupted',
  );
  const sessionDirectories = new Map(sessions.map((session) => [session.id, session.cwd]));
  const projects = [
    ...new Set(visible.map((task) => sessionDirectories.get(task.sessionId) ?? '')),
  ];
  const columns = [
    { label: 'Draft', icon: 'task-draft', statuses: ['queued'] },
    { label: 'In Progress', icon: 'task-progress', statuses: ['running'] },
    {
      label: 'Awaiting you',
      icon: 'task-attention',
      statuses: ['failed', 'interrupted'],
    },
    { label: 'Done', icon: 'task-done', statuses: ['completed', 'aborted'] },
  ];
  function taskCard(task: TaskSummary) {
    return (
      <article className="reference-task-card" key={task.id}>
        <button className="reference-task-title" onClick={() => onOpen(task.sessionId)}>
          {task.title}
        </button>
        {task.error && <p className="reference-page-error">{task.error}</p>}
        <div className="reference-task-meta">
          <span>{taskLabels[task.status]}</span>
          <span>{new Date(task.createdAt).toLocaleString('zh-CN')}</span>
          {isPending(task) && (
            <button
              aria-label={`停止任务 ${task.id}`}
              title="停止任务"
              onClick={() => {
                void window.echora
                  .request('POST', `/tasks/${task.id}/abort`)
                  .then(refresh)
                  .catch((cause) => setError(String(cause)));
              }}
            >
              <Icon name="dictation-stop" size={13} />
            </button>
          )}
          <button aria-label={`打开任务会话 ${task.id}`} onClick={() => onOpen(task.sessionId)}>
            <Icon name="settings-external" size={13} />
          </button>
        </div>
      </article>
    );
  }
  return (
    <main className="reference-tasks-page" aria-label="任务面板">
      <header className="reference-tasks-toolbar">
        {view === 'kanban' && <h1 aria-label="任务面板">Kanban</h1>}
        {view === 'kanban' && (
          <span className="reference-task-count">
            {tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}
          </span>
        )}
        <div className={`reference-tasks-view ${view === 'list' ? 'push-right' : ''}`}>
          {(['list', 'kanban'] as const).map((item) => (
            <button
              key={item}
              aria-pressed={view === item}
              className={view === item ? 'selected' : ''}
              onClick={() => setView(item)}
            >
              <span className="reference-task-control-label">
                {item === 'list' ? 'List' : 'Kanban'}
              </span>
            </button>
          ))}
        </div>
        {view === 'kanban' && (
          <>
            <div className="reference-tasks-view">
              {(['attention', 'classic'] as const).map((item) => (
                <button
                  key={item}
                  aria-pressed={mode === item}
                  className={mode === item ? 'selected' : ''}
                  onClick={() => setMode(item)}
                >
                  <span className="reference-task-control-label">
                    {item === 'attention' ? 'Attention' : 'Classic'}
                  </span>
                </button>
              ))}
            </div>
            <span className="reference-toolbar-spacer" />
            <button
              className="reference-task-new"
              onClick={onNew}
              disabled={!onNew || !sessions.length}
            >
              <span className="reference-task-control-label">+ New task</span>
            </button>
          </>
        )}
      </header>
      {error && (
        <div className="reference-page-error" role="alert">
          {error}
          <button onClick={() => void refresh()}>Try again</button>
        </div>
      )}
      {view === 'kanban' && mode === 'attention' && (
        <div className="reference-task-filter">
          <label>
            <input
              type="checkbox"
              checked={needsReview}
              onChange={(event) => setNeedsReview(event.target.checked)}
            />
            Needs review
          </label>
        </div>
      )}
      {!visible.length ? (
        <div className="reference-task-empty">
          <div>{needsReviewActive ? 'No tasks need review' : 'Nothing on the board yet'}</div>
          <p>
            {needsReviewActive
              ? 'Clear Needs review to see all tasks.'
              : 'Drafted prompts, running turns, and completed chats will show up here automatically.'}
          </p>
          {!sessions.length && <span>Add a local project from the sidebar to create tasks.</span>}
        </div>
      ) : view === 'list' ? (
        <div className="reference-task-list task-list">{visible.map(taskCard)}</div>
      ) : (
        <div className="reference-task-boards task-list">
          {projects.map((cwd) => (
            <section className="reference-project-board" key={cwd}>
              <header>
                <Icon name="folder" size={15} />
                <h2>{cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? 'No project'}</h2>
                <span>
                  {
                    visible.filter((task) => (sessionDirectories.get(task.sessionId) ?? '') === cwd)
                      .length
                  }
                </span>
              </header>
              {columns
                .filter((column) => mode === 'attention' || column.label !== 'Awaiting you')
                .map((column) => {
                  const matches = visible.filter(
                    (task) =>
                      (sessionDirectories.get(task.sessionId) ?? '') === cwd &&
                      column.statuses.includes(task.status),
                  );
                  return (
                    matches.length > 0 && (
                      <div className="reference-board-column" key={column.label}>
                        <h3>
                          <Icon name={column.icon} size={14} />
                          {column.label}
                          <span>{matches.length}</span>
                        </h3>
                        {matches.map(taskCard)}
                      </div>
                    )
                  );
                })}
            </section>
          ))}
        </div>
      )}
    </main>
  );
}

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
  initialTab = 'extensions',
  embedded = false,
}: {
  session: SessionRecord | null;
  initialTab?: ResourceTab;
  embedded?: boolean;
}) {
  const [tab, setTab] = useState<ResourceTab>(initialTab);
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
  return (
    <main className={`reference-directory ${embedded ? 'embedded-directory' : ''}`}>
      {!embedded && (
        <header className="reference-directory-toolbar" role="tablist" aria-label="Custom 资源分类">
          {(
            [
              { id: 'extensions', name: '插件' },
              { id: 'skills', name: '技能' },
            ] as const
          ).map((item) => (
            <button
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? 'selected' : ''}
              key={item.id}
              onClick={() => {
                setTab(item.id);
                setQuery('');
              }}
            >
              {item.name}
            </button>
          ))}
          <span className="reference-toolbar-spacer" />
          <button
            className="reference-directory-refresh"
            aria-label="读取项目资源"
            title="刷新"
            disabled={!session || loading}
            onClick={() => setGeneration((value) => value + 1)}
          >
            <Icon name="settings-refresh" />
          </button>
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
                    ? '连接插件，让 Codex 在你的各类工具中协同工作'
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
          <label className="reference-directory-search">
            <Icon name="search" />
            <input
              aria-label="搜索资源"
              placeholder={tab === 'skills' ? '搜索技能' : '搜索插件'}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {tab === 'extensions' && !embedded && (
            <div className="reference-directory-scopes">
              <button
                className={scope === 'all' ? 'selected' : ''}
                aria-pressed={scope === 'all'}
                onClick={() => setScope('all')}
              >
                <span className="reference-directory-scope-label">全部</span>
              </button>
              <button
                className={scope === 'installed' ? 'selected' : ''}
                aria-pressed={scope === 'installed'}
                onClick={() => setScope('installed')}
              >
                <span className="reference-directory-scope-label">已安装</span>
              </button>
            </div>
          )}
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
              {tab === 'skills' ? '正在读取技能…' : '正在读取插件目录…'}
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
              {!visible.length && !error && (query || embedded || tab === 'templates') && (
                <div className="reference-state-card">
                  {query
                    ? tab === 'skills'
                      ? '没有匹配的技能'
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
    </main>
  );
}

interface SettingsProps {
  bootstrap: DesktopBootstrap;
  theme: ThemePreference;
  onThemeChange(theme: ThemePreference): void;
  onClose(): void;
  session: SessionRecord | null;
  environmentDefaultOpen: boolean;
  onEnvironmentDefaultOpenChange(value: boolean): void;
  onOpenArchived(): void;
}

const settingsNavigation: ReadonlyArray<{
  label: string;
  items: ReadonlyArray<{ id: string; label: string; icon: string }>;
}> = [
  {
    label: '个人',
    items: [
      { id: 'general', label: '常规', icon: 'settings-general-settings' },
      { id: 'appearance', label: '外观', icon: 'settings-appearance' },
      { id: 'agent', label: '配置', icon: 'settings-agent' },
      {
        id: 'personalization',
        label: '个性化',
        icon: 'settings-personalization',
      },
    ],
  },
  {
    label: '集成',
    items: [{ id: 'plugins', label: '插件', icon: 'settings-plugins-settings' }],
  },
  {
    label: '编码',
    items: [
      { id: 'hooks', label: '钩子', icon: 'settings-hooks-settings' },
      { id: 'git', label: 'Git', icon: 'settings-git-settings' },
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
      <div>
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
  onOpenArchived,
}: SettingsProps) {
  const [page, setPage] = useState('general');
  const [query, setQuery] = useState('');
  const [fontSizes, setFontSizes] = useState(() => ({
    ui: readFontSize('ui'),
    code: readFontSize('code'),
  }));
  const [fontDrafts, setFontDrafts] = useState(() => ({
    ui: String(readFontSize('ui')),
    code: String(readFontSize('code')),
  }));
  const navigation = useRef<HTMLElement>(null);
  const [scrollbar, setScrollbar] = useState({ top: 133, height: 0 });
  function updateNavigationScrollbar(node: HTMLElement) {
    const trackHeight = Math.max(1, node.clientHeight - 6);
    const height = Math.min(
      trackHeight,
      Math.max(24, (trackHeight * node.clientHeight) / node.scrollHeight),
    );
    const maxScroll = node.scrollHeight - node.clientHeight;
    const progress = maxScroll > 0 ? node.scrollTop / maxScroll : 0;
    setScrollbar({
      top: node.offsetTop + 3 + (trackHeight - height) * progress,
      height,
    });
  }
  useLayoutEffect(() => {
    const node = navigation.current!;
    const resize = new ResizeObserver(() => updateNavigationScrollbar(node));
    resize.observe(node);
    updateNavigationScrollbar(node);
    return () => resize.disconnect();
  }, [query]);
  const label = settingsNavigation
    .flatMap((group) => group.items)
    .find((item) => item.id === page)!.label;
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
        <button className="reference-settings-back" onClick={onClose}>
          <Icon name="back" />
          返回应用
        </button>
        <label className="reference-settings-search">
          <Icon name="search" size={18} />
          <input
            aria-label="搜索设置"
            placeholder="搜索设置…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <nav
          className="reference-settings-navigation"
          ref={navigation}
          onScroll={(event) => updateNavigationScrollbar(event.currentTarget)}
        >
          {settingsNavigation.map((group) => (
            <section key={group.label}>
              <h2>{group.label}</h2>
              {group.items
                .filter((item) => item.label.includes(query))
                .map((item) => (
                  <button
                    key={item.id}
                    aria-current={page === item.id ? 'page' : undefined}
                    className={page === item.id ? 'selected' : ''}
                    onClick={() => setPage(item.id)}
                  >
                    <Icon name={item.icon} />
                    {item.label}
                  </button>
                ))}
            </section>
          ))}
        </nav>
        <span className="reference-settings-scrollbar" style={scrollbar} aria-hidden="true" />
      </aside>
      <div className="reference-settings-scroll">
        <div
          className={`reference-settings-content ${page === 'appearance' ? 'reference-appearance-content' : ''} ${page === 'general' ? 'reference-general-content' : ''}`}
        >
          {page !== 'plugins' && <h1 aria-label="设置">{label}</h1>}
          {page === 'appearance' ? (
            <>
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
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
              <div className="reference-font-settings">
                {(
                  [
                    {
                      id: 'ui',
                      label: '界面字号',
                      description: '调整 Echora 的基础字号',
                      min: fontSizeRanges.ui.min,
                      max: fontSizeRanges.ui.max,
                    },
                    {
                      id: 'code',
                      label: '代码字体大小',
                      description: '调整聊天和差异视图中代码使用的基础字号',
                      min: fontSizeRanges.code.min,
                      max: fontSizeRanges.code.max,
                    },
                  ] as const
                ).map((item) => (
                  <SettingsRow key={item.id} label={item.label} description={item.description}>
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
                  </SettingsRow>
                ))}
              </div>
            </>
          ) : page === 'general' ? (
            <>
              <section className="reference-settings-section">
                <h2>常规</h2>
                <div className="reference-settings-card">
                  <SettingsRow label="语言" description="应用 UI 语言">
                    <button
                      className="reference-language-select"
                      disabled
                      aria-label="语言：简体中文"
                      title="当前桌面界面使用简体中文"
                    >
                      简体中文
                      <Icon name="chevron-down" size={12} />
                    </button>
                  </SettingsRow>
                  <SettingsRow
                    label="关闭窗口后在后台保留 Echora"
                    description="会话与任务在独立 server 中继续运行；再次打开可恢复。"
                  >
                    <span className="reference-switch selected" aria-label="后台运行已启用" />
                  </SettingsRow>
                </div>
              </section>
              <section className="reference-settings-section">
                <h2>聊天</h2>
                <div className="reference-settings-card">
                  <SettingsRow label="已归档聊天">
                    <button className="reference-setting-pill" aria-label="管理已归档聊天" onClick={onOpenArchived}>管理</button>
                  </SettingsRow>
                </div>
              </section>
              <section className="reference-settings-section">
                <h2>编辑器</h2>
                <div className="reference-settings-card">
                  <SettingsRow
                    label="跟进处理方式"
                    description="Agent 运行时发送新消息，将在当前任务结束后处理。"
                  >
                    <span className="reference-setting-pill">排队</span>
                  </SettingsRow>
                </div>
              </section>
              <section className="reference-settings-section">
                <h2>Environment panel</h2>
                <div className="reference-settings-card">
                  <SettingsRow
                    label="Open by default"
                    description="Open the Environment panel automatically. Your last open/close also updates this preference."
                  >
                    <button
                      className={`reference-switch ${environmentDefaultOpen ? 'selected' : ''}`}
                      role="switch"
                      aria-label="Open by default"
                      aria-checked={environmentDefaultOpen}
                      onClick={() => onEnvironmentDefaultOpenChange(!environmentDefaultOpen)}
                    />
                  </SettingsRow>
                  {[
                    {
                      label: 'Repository',
                      description:
                        'Show the GitHub repository link. The git block always stays visible.',
                      unavailable: 'GitHub 仓库面板将在第 17 阶段接入',
                    },
                    {
                      label: 'Pull request',
                      description: 'Show pull requests attached to this chat and their checks.',
                      unavailable: 'Pull request 面板将在第 17 阶段接入',
                    },
                    {
                      label: 'Editor',
                      description: 'Show Editor view and the Open in editor picker.',
                      unavailable: '外部编辑器选择器将在后续阶段接入；当前可在文件标签中查看文件',
                    },
                  ].map((item) => (
                    <SettingsRow key={item.label} label={item.label} description={item.description}>
                      <button
                        className="reference-switch"
                        role="switch"
                        aria-label={item.label}
                        aria-checked={false}
                        disabled
                        title={item.unavailable}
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
                    description="创建会话时可指定 provider 与模型 ID，留空使用 Pi 默认配置。"
                  >
                    <span>本机</span>
                  </SettingsRow>
                  <SettingsRow label="订阅登录" description="在终端启动 Pi，输入 /login 完成登录。">
                    <code>npx --no-install pi</code>
                  </SettingsRow>
                </div>
              </section>
              <section className="reference-settings-section">
                <h2>设备与数据</h2>
                <div className="reference-settings-card">
                  <SettingsRow label="执行设备">
                    <span>{bootstrap.device.name}</span>
                  </SettingsRow>
                  <SettingsRow label="数据目录">
                    <code>{bootstrap.dataDir}</code>
                  </SettingsRow>
                  <SettingsRow label="桌面客户端 ID">
                    <code>{bootstrap.clientId}</code>
                  </SettingsRow>
                  <SettingsRow label="版本">
                    <span>Echora {bootstrap.version}</span>
                  </SettingsRow>
                </div>
              </section>
            </>
          ) : (
            <div className="reference-state-card">
              {page === 'personalization'
                ? '个性化配置将在后续功能阶段接入。'
                : page === 'hooks'
                  ? '当前项目的扩展与钩子沿用 Pi 配置。'
                  : 'Git 操作在当前项目目录执行。右侧 Diff 可查看工作区与暂存区的改动。'}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
