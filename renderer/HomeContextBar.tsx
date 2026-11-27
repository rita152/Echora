import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  ProjectBranchContext,
  RemoteDeviceSummary,
  WorktreeRefsSnapshot,
  WorktreeSummary,
} from '../desktop/contracts.js';
import type { SidebarProject } from './sidebar-state';
import { Icon } from './Icon';
import { moveMenuFocus, trapDialogTab } from './focus';
import './home-context.css';

export interface HomeWorktreeDraft {
  mode: 'create' | 'reuse';
  baseRef: string;
  branchName: string;
  worktreePath: string;
  reusePath: string;
}

export const defaultHomeWorktreeDraft: HomeWorktreeDraft = {
  mode: 'create',
  baseRef: '',
  branchName: '',
  worktreePath: '',
  reusePath: '',
};

type OpenMenu = 'device' | 'project' | 'more';
type MenuPosition = { left: number; top: number; origin: 'bottom left' | 'bottom right' };

const VIEWPORT_GUTTER = 8;
const POPOVER_GAP = 8;
const SUBMENU_GAP = 6;
const TOOLTIP_GAP = 6;

type HomeContextBarProps = {
  deviceLabel: string;
  devices?: readonly RemoteDeviceSummary[];
  selectedDeviceId?: string;
  onSelectDevice?(deviceId: string): void;
  project: SidebarProject | null;
  projectlessDirectoryName?: string | null;
  projects: readonly SidebarProject[];
  branchContext: ProjectBranchContext | null;
  worktreeEnabled: boolean;
  worktreeDraft?: HomeWorktreeDraft;
  onWorktreeDraftChange?(draft: HomeWorktreeDraft): void;
  existingWorktrees?: readonly WorktreeSummary[];
  gitRefs?: WorktreeRefsSnapshot | null;
  defaultWorktreeRoot?: string | null;
  onOpenWorktreeManager?(): void;
  onSelectProject(project: SidebarProject | null): void;
  onCreateProject(): void;
  onCheckoutBranch(branch: string, create: boolean): Promise<void>;
  onWorktreeChange(enabled: boolean): void;
};

function samePosition(left: MenuPosition | null, right: MenuPosition): boolean {
  return left?.left === right.left && left?.top === right.top && left?.origin === right.origin;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

function focusableOptions(menu: HTMLElement | null): HTMLElement[] {
  return menu
    ? [...menu.querySelectorAll<HTMLElement>('[data-home-menu-option]:not(:disabled)')]
    : [];
}

export function HomeContextBar({
  deviceLabel,
  devices = [],
  selectedDeviceId = 'local',
  onSelectDevice,
  project,
  projectlessDirectoryName = null,
  projects,
  branchContext,
  worktreeEnabled,
  worktreeDraft = defaultHomeWorktreeDraft,
  onWorktreeDraftChange,
  existingWorktrees = [],
  gitRefs = null,
  defaultWorktreeRoot = null,
  onOpenWorktreeManager,
  onSelectProject,
  onCreateProject,
  onCheckoutBranch,
  onWorktreeChange,
}: HomeContextBarProps) {
  const menuId = useId();
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
  const [branchOpen, setBranchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [branchQuery, setBranchQuery] = useState('');
  const [branchError, setBranchError] = useState<string | null>(null);
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const [branchPosition, setBranchPosition] = useState<MenuPosition | null>(null);
  const [projectTooltip, setProjectTooltip] = useState<{ left: number; top: number } | null>(null);
  const [branchPending, setBranchPending] = useState(false);
  const [branchDialogOpen, setBranchDialogOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState('codex/');
  const [branchDialogError, setBranchDialogError] = useState<string | null>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const deviceButton = useRef<HTMLButtonElement>(null);
  const projectButton = useRef<HTMLButtonElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const branchButton = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const branchMenu = useRef<HTMLDivElement>(null);
  const branchDialog = useRef<HTMLFormElement>(null);
  const branchNameInput = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const branchSearch = useRef<HTMLInputElement>(null);
  const tooltipTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeBranch = branchContext?.currentBranch ?? null;
  const trimmedNewBranchName = newBranchName.trim();
  const canCreateBranch = trimmedNewBranchName.length > 0
    && !trimmedNewBranchName.endsWith('/')
    && !branchContext?.branches.includes(trimmedNewBranchName);
  const showMore = project !== null && branchContext !== null;
  const projectValue = project?.name ?? projectlessDirectoryName ?? '选择项目';
  const projectAccessibleLabel = project
    ? `切换项目：${project.name}`
    : projectlessDirectoryName
      ? '选择工作目录'
      : '选择项目';

  const filteredProjects = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return normalized
      ? projects.filter(item => item.name.toLocaleLowerCase().includes(normalized))
      : projects;
  }, [projects, query]);
  const deviceOptions = useMemo(() => {
    const base = devices.length > 0
      ? devices.map(d => ({
          id: d.id,
          label: d.mode === 'local' ? deviceLabel : `${d.name} (${d.platform})`,
          connected: d.connected,
        }))
      : [{ id: 'local', label: deviceLabel, connected: true }];
    const normalized = query.trim().toLocaleLowerCase();
    return normalized
      ? base.filter(item => item.label.toLocaleLowerCase().includes(normalized) || item.id.toLocaleLowerCase().includes(normalized))
      : base;
  }, [devices, deviceLabel, query]);
  const selectedDeviceDisplay = useMemo(() => {
    const found = devices.find(d => d.id === selectedDeviceId);
    if (!found || found.mode === 'local') return deviceLabel;
    return found.name;
  }, [devices, selectedDeviceId, deviceLabel]);
  const filteredBranches = useMemo(() => {
    const normalized = branchQuery.trim().toLocaleLowerCase();
    return branchContext?.branches.filter(branchName =>
      branchName.toLocaleLowerCase().includes(normalized)) ?? [];
  }, [branchContext?.branches, branchQuery]);

  function anchorFor(next: OpenMenu): HTMLElement | null {
    return next === 'device'
      ? deviceButton.current
      : next === 'project'
        ? projectButton.current
        : moreButton.current;
  }

  function restoreFocus(next: OpenMenu | null = openMenu): void {
    const anchor = next ? anchorFor(next) : null;
    requestAnimationFrame(() => anchor?.focus({ preventScroll: true }));
  }

  function open(next: OpenMenu): void {
    setBranchOpen(false);
    setQuery('');
    setPosition(null);
    setOpenMenu(current => current === next ? null : next);
  }

  function close(refocus = true): void {
    const previous = openMenu;
    setOpenMenu(null);
    setBranchOpen(false);
    setPosition(null);
    setBranchPosition(null);
    if (refocus) restoreFocus(previous);
  }

  function chooseProject(next: SidebarProject | null): void {
    onSelectProject(next);
    close();
  }

  useEffect(() => {
    if (!openMenu) return;
    const frame = requestAnimationFrame(() => {
      if (openMenu === 'device' || openMenu === 'project') search.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [openMenu]);

  useEffect(() => {
    if (!branchOpen) return;
    const frame = requestAnimationFrame(() => branchSearch.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [branchOpen]);

  useEffect(() => {
    if (!openMenu && !branchDialogOpen) return;
    const outside = (event: PointerEvent) => {
      if (branchDialogOpen) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menu.current?.contains(target) || branchMenu.current?.contains(target)) return;
      if ([deviceButton.current, projectButton.current, moreButton.current].some(button => button?.contains(target))) return;
      close(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (branchDialogOpen) {
        if (branchPending) return;
        setBranchDialogOpen(false);
        setBranchDialogError(null);
        requestAnimationFrame(() => moreButton.current?.focus());
      } else if (branchOpen) {
        setBranchOpen(false);
        setBranchPosition(null);
        requestAnimationFrame(() => branchButton.current?.focus());
      } else {
        close();
      }
    };
    const resize = () => close(false);
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', key);
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', key);
      window.removeEventListener('resize', resize);
    };
  }, [openMenu, branchOpen, branchDialogOpen, branchPending]);

  useEffect(() => () => {
    if (tooltipTimer.current) clearTimeout(tooltipTimer.current);
  }, []);

  useEffect(() => {
    if (openMenu === 'project') setProjectTooltip(null);
  }, [openMenu]);

  function cancelProjectTooltip(): void {
    if (tooltipTimer.current) clearTimeout(tooltipTimer.current);
    tooltipTimer.current = null;
    setProjectTooltip(null);
  }

  function scheduleProjectTooltip(): void {
    if (!project || openMenu) return;
    cancelProjectTooltip();
    tooltipTimer.current = setTimeout(() => {
      tooltipTimer.current = null;
      if (projectButton.current) {
        const trigger = projectButton.current.getBoundingClientRect();
        const railTop = railRef.current?.getBoundingClientRect().top ?? trigger.top;
        setProjectTooltip({
          left: Math.round(trigger.left + trigger.width / 2),
          top: Math.round(Math.min(railTop, trigger.top) - TOOLTIP_GAP),
        });
      }
    }, 700);
  }

  useEffect(() => {
    if (!branchDialogOpen) return;
    const frame = requestAnimationFrame(() => {
      branchNameInput.current?.focus();
      branchNameInput.current?.setSelectionRange(0, branchNameInput.current.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [branchDialogOpen]);

  useLayoutEffect(() => {
    if (!openMenu || !menu.current) return;
    const popoverElement = menu.current;
    const updatePosition = () => {
      const anchor = anchorFor(openMenu);
      if (!anchor || !menu.current) return;
      const trigger = anchor.getBoundingClientRect();
      const railBounds = railRef.current?.getBoundingClientRect();
      const width = menu.current.offsetWidth;
      const height = menu.current.offsetHeight;
      const maxLeft = Math.max(VIEWPORT_GUTTER, innerWidth - width - VIEWPORT_GUTTER);
      const maxTop = Math.max(VIEWPORT_GUTTER, innerHeight - height - VIEWPORT_GUTTER);
      const flipRight = trigger.left + width > innerWidth - VIEWPORT_GUTTER;
      const preferredLeft = flipRight ? trigger.right - width : trigger.left;
      const anchorTop = railBounds ? Math.min(railBounds.top, trigger.top) : trigger.top;
      const preferredTop = anchorTop - height - POPOVER_GAP;
      const next: MenuPosition = {
        left: Math.round(clamp(preferredLeft, VIEWPORT_GUTTER, maxLeft)),
        top: Math.round(clamp(preferredTop, VIEWPORT_GUTTER, maxTop)),
        origin: flipRight ? 'bottom right' : 'bottom left',
      };
      setPosition(current => samePosition(current, next) ? current : next);
    };
    updatePosition();
    const observer = new ResizeObserver(updatePosition);
    observer.observe(popoverElement);
    const scroller = scrollRef.current;
    scroller?.addEventListener('scroll', updatePosition, { passive: true });
    return () => {
      observer.disconnect();
      scroller?.removeEventListener('scroll', updatePosition);
    };
  }, [openMenu, query, filteredProjects.length, project?.id, worktreeEnabled, worktreeDraft.mode]);

  useLayoutEffect(() => {
    if (!branchOpen || !branchMenu.current || !menu.current || !position) return;
    const submenuElement = branchMenu.current;
    const updateBranchPosition = () => {
      if (!branchMenu.current || !menu.current) return;
      const parentLeft = position.left;
      const parentRight = parentLeft + menu.current.offsetWidth;
      const parentBottom = position.top + menu.current.offsetHeight;
      const width = branchMenu.current.offsetWidth;
      const height = branchMenu.current.offsetHeight;
      const maxLeft = Math.max(VIEWPORT_GUTTER, innerWidth - width - VIEWPORT_GUTTER);
      const maxTop = Math.max(VIEWPORT_GUTTER, innerHeight - height - VIEWPORT_GUTTER);
      const flipLeft = parentRight + SUBMENU_GAP + width > innerWidth - VIEWPORT_GUTTER;
      const preferredLeft = flipLeft
        ? parentLeft - width - SUBMENU_GAP
        : parentRight + SUBMENU_GAP;
      const preferredTop = parentBottom - height;
      const next: MenuPosition = {
        left: Math.round(clamp(preferredLeft, VIEWPORT_GUTTER, maxLeft)),
        top: Math.round(clamp(preferredTop, VIEWPORT_GUTTER, maxTop)),
        origin: flipLeft ? 'bottom right' : 'bottom left',
      };
      setBranchPosition(current => samePosition(current, next) ? current : next);
    };
    updateBranchPosition();
    const observer = new ResizeObserver(updateBranchPosition);
    observer.observe(submenuElement);
    return () => observer.disconnect();
  }, [branchOpen, position, branchQuery, filteredBranches.length, branchError]);

  function menuKeyboard(event: ReactKeyboardEvent<HTMLElement>, target: RefObject<HTMLDivElement | null>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (openMenu === 'more' && branchOpen) {
        setBranchOpen(false);
        setBranchPosition(null);
        requestAnimationFrame(() => branchButton.current?.focus());
      } else close();
      return;
    }
    const options = focusableOptions(target.current);
    if (event.key === 'ArrowUp' && !options.includes(document.activeElement as HTMLElement)) {
      event.preventDefault();
      options.at(-1)?.focus();
      return;
    }
    if (moveMenuFocus(options, event.key)) event.preventDefault();
  }

  const deviceMenu = openMenu === 'device' && createPortal(
    <div
      ref={menu}
      id={`${menuId}-device`}
      className="home-context-popover home-context-popover-device"
      role="menu"
      aria-label="工作位置"
      data-state="open"
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        transformOrigin: position?.origin ?? 'bottom left',
        visibility: position ? 'visible' : 'hidden',
      }}
      onKeyDown={event => menuKeyboard(event, menu)}
    >
      <label className="home-context-search">
        <Icon name="search" />
        <span className="sr-only">搜索位置</span>
        <input
          ref={search}
          aria-label="搜索位置"
          placeholder="工作位置"
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
      </label>
      <div className="home-context-separator" />
      {deviceOptions.length > 0 ? (
        deviceOptions.map(deviceOption => {
          const checked = deviceOption.id === selectedDeviceId;
          return (
            <button
              key={deviceOption.id}
              type="button"
              className="home-context-menu-item"
              role="menuitemradio"
              aria-checked={checked}
              data-home-menu-option
              onClick={() => {
                onSelectDevice?.(deviceOption.id);
                close();
              }}
            >
              <span className="home-context-menu-item-main">
                <Icon name="home-device" />
                <span className="truncate">{deviceOption.label}</span>
              </span>
              {checked && <Icon name="home-check" />}
            </button>
          );
        })
      ) : (
        <div className="home-context-menu-empty" role="status">没有匹配的位置</div>
      )}
    </div>,
    document.body,
  );

  const projectMenu = openMenu === 'project' && createPortal(
    <div
      ref={menu}
      id={`${menuId}-project`}
      className="home-context-popover home-context-popover-project"
      role="dialog"
      aria-label="选择项目"
      data-state="open"
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        transformOrigin: position?.origin ?? 'bottom left',
        visibility: position ? 'visible' : 'hidden',
      }}
      onKeyDown={event => menuKeyboard(event, menu)}
    >
      <label className="home-context-search">
        <Icon name="search" />
        <span className="sr-only">搜索项目</span>
        <input
          ref={search}
          aria-label="搜索项目"
          placeholder="搜索项目"
          value={query}
          onChange={event => setQuery(event.target.value)}
          role="combobox"
          aria-expanded="true"
          aria-controls={`${menuId}-projects`}
        />
      </label>
      <div className="home-context-separator" />
      <div
        id={`${menuId}-projects`}
        className="home-context-menu-list"
        role="listbox"
        aria-label="项目"
      >
        {filteredProjects.map(item => {
          const selected = item.id === project?.id;
          return (
            <button
              type="button"
              className="home-context-menu-item"
              role="option"
              aria-selected={selected}
              data-home-menu-option
              key={item.id}
              onClick={() => chooseProject(item)}
            >
              <span className="home-context-menu-item-main">
                <span className="home-context-menu-icon">
                  <Icon name="home-folder" />
                </span>
                <span className="truncate">{item.name}</span>
              </span>
              {selected && <Icon name="home-check" />}
            </button>
          );
        })}
        {!filteredProjects.length && (
          <div className="home-context-menu-empty" role="status">没有匹配的项目</div>
        )}
      </div>
      <div className="home-context-separator" />
      <button
        type="button"
        className="home-context-menu-item"
        role="option"
        aria-selected="false"
        data-home-menu-option
        onClick={() => {
          close(false);
          onCreateProject();
        }}
      >
        <span className="home-context-menu-item-main">
          <Icon name="home-add" />
          <span className="truncate">新建项目</span>
        </span>
      </button>
      {project && (
        <button
          type="button"
          className="home-context-menu-item"
          role="option"
          aria-selected="false"
          data-home-menu-option
          onClick={() => chooseProject(null)}
        >
          <span className="home-context-menu-item-main">
            <Icon name="close-dialog" />
            <span className="truncate">不在项目中工作</span>
          </span>
        </button>
      )}
    </div>,
    document.body,
  );

  const moreMenu = openMenu === 'more' && createPortal(
    <div
      ref={menu}
      id={`${menuId}-more`}
      className="home-context-popover home-context-popover-more"
      role="dialog"
      aria-label="更多设置"
      data-state="open"
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        transformOrigin: position?.origin ?? 'bottom left',
        visibility: position ? 'visible' : 'hidden',
      }}
      onKeyDown={event => menuKeyboard(event, menu)}
    >
      <div className="home-context-settings-title">更多设置</div>
      <div className="home-context-switch-row">
        <Icon name="home-worktree" />
        <label htmlFor={`${menuId}-worktree`}>新建工作树</label>
        <button
          id={`${menuId}-worktree`}
          type="button"
          className="home-context-switch"
          role="switch"
          aria-checked={worktreeEnabled}
          data-state={worktreeEnabled ? 'checked' : 'unchecked'}
          onClick={() => onWorktreeChange(!worktreeEnabled)}
        >
          <span aria-hidden="true" />
        </button>
      </div>
      {worktreeEnabled && onWorktreeDraftChange && (
        <div className="home-worktree-options" aria-label="工作树高级选项">
          <div className="home-worktree-mode-tabs" role="tablist" aria-label="工作树模式">
            <button
              type="button"
              role="tab"
              aria-selected={worktreeDraft.mode === 'create'}
              className={worktreeDraft.mode === 'create' ? 'is-active' : ''}
              onClick={() => onWorktreeDraftChange({ ...worktreeDraft, mode: 'create' })}
            >
              新建工作树
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={worktreeDraft.mode === 'reuse'}
              className={worktreeDraft.mode === 'reuse' ? 'is-active' : ''}
              onClick={() => onWorktreeDraftChange({
                ...worktreeDraft,
                mode: 'reuse',
                reusePath: worktreeDraft.reusePath || existingWorktrees.find(w => !w.isMain)?.path || existingWorktrees[0]?.path || '',
              })}
            >
              复用已有 ({existingWorktrees.length})
            </button>
          </div>
          {worktreeDraft.mode === 'reuse' ? (
            <label className="home-worktree-field">
              <span>选择已有工作树</span>
              <select
                aria-label="选择已有工作树"
                value={worktreeDraft.reusePath}
                onChange={event => onWorktreeDraftChange({ ...worktreeDraft, reusePath: event.target.value })}
              >
                {existingWorktrees.length === 0 && <option value="">暂无可用工作树</option>}
                {existingWorktrees.map(wt => (
                  <option key={wt.path} value={wt.path}>
                    {wt.branch ?? wt.head?.slice(0, 8) ?? 'detached'}{wt.isMain ? ' (主)' : ''} — {wt.path}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <>
              <label className="home-worktree-field">
                <span>基准分支或 Commit</span>
                <input
                  type="text"
                  list={`${menuId}-wt-refs`}
                  aria-label="基准分支或 Commit"
                  placeholder={activeBranch ? `默认：${activeBranch}` : '默认：HEAD'}
                  value={worktreeDraft.baseRef}
                  onChange={event => onWorktreeDraftChange({ ...worktreeDraft, baseRef: event.target.value })}
                />
                <datalist id={`${menuId}-wt-refs`}>
                  {(gitRefs?.branches ?? []).map(ref => (
                    <option key={`b:${ref.name}`} value={ref.name}>{ref.name} ({ref.commit})</option>
                  ))}
                  {(gitRefs?.commits ?? []).slice(0, 12).map(commit => (
                    <option key={`c:${commit.commit}`} value={commit.commit.slice(0, 12)}>
                      {commit.name} {commit.subject ?? ''}
                    </option>
                  ))}
                </datalist>
              </label>
              <label className="home-worktree-field">
                <span>自定义分支名（可选）</span>
                <input
                  type="text"
                  aria-label="自定义分支名"
                  placeholder="留空自动生成 echora/task-..."
                  value={worktreeDraft.branchName}
                  onChange={event => onWorktreeDraftChange({ ...worktreeDraft, branchName: event.target.value })}
                />
              </label>
              <label className="home-worktree-field">
                <span>完整 Worktree 目录（可选）</span>
                <div className="home-worktree-path-row">
                  <input
                    type="text"
                    aria-label="Worktree 完整目录"
                    placeholder={defaultWorktreeRoot ? `默认根目录：${defaultWorktreeRoot}` : '使用设备默认根目录'}
                    value={worktreeDraft.worktreePath}
                    onChange={event => onWorktreeDraftChange({ ...worktreeDraft, worktreePath: event.target.value })}
                  />
                  {selectedDeviceId === 'local' && (
                    <button
                      type="button"
                      className="home-worktree-browse"
                      onClick={async () => {
                        const chosen = await window.echora.chooseDirectory();
                        if (chosen) onWorktreeDraftChange({ ...worktreeDraft, worktreePath: chosen });
                      }}
                    >
                      选择
                    </button>
                  )}
                </div>
              </label>
            </>
          )}
          {onOpenWorktreeManager && (
            <button
              type="button"
              className="home-worktree-browse"
              style={{ width: '100%', padding: '5px 8px', textAlign: 'center' }}
              onClick={() => {
                close(false);
                onOpenWorktreeManager();
              }}
            >
              管理工作树…
            </button>
          )}
        </div>
      )}
      <button
        ref={branchButton}
        type="button"
        className="home-context-branch-trigger"
        aria-label="切换分支"
        aria-haspopup="menu"
        aria-expanded={branchOpen}
        disabled={!branchContext?.branches.length}
        onClick={() => {
          setBranchOpen(value => !value);
          setBranchPosition(null);
          setBranchQuery('');
          setBranchError(null);
        }}
      >
        <Icon name="home-branch" />
        <span className="home-context-category">分支</span>
        <span className="home-context-branch-name truncate">{activeBranch ?? '无分支'}</span>
        <Icon name="settings-chevron-right" />
      </button>
    </div>,
    document.body,
  );

  const branchSelector = branchOpen && openMenu === 'more' && createPortal(
    <div
      ref={branchMenu}
      className="home-context-popover home-context-popover-branches"
      role="menu"
      aria-label="分支"
      data-state="open"
      style={{
        left: branchPosition?.left ?? 0,
        top: branchPosition?.top ?? 0,
        transformOrigin: branchPosition?.origin ?? 'bottom left',
        visibility: branchPosition ? 'visible' : 'hidden',
      }}
      onKeyDown={event => menuKeyboard(event, branchMenu)}
    >
      <div className="home-context-branch-picker">
        <label className="home-context-search home-context-branch-search">
          <Icon name="search" />
          <span className="sr-only">搜索分支</span>
          <input
            ref={branchSearch}
            aria-label="搜索分支"
            placeholder={`搜索${project?.name ?? ''}分支`}
            value={branchQuery}
            onChange={event => setBranchQuery(event.target.value)}
          />
        </label>
        <div className="home-context-branch-scroll">
          <div className="home-context-branch-heading" role="presentation">分支</div>
          <div className="home-context-menu-list" role="none">
            {filteredBranches.map(branchName => {
              const current = branchName === branchContext?.currentBranch;
              return (
                <button
                  type="button"
                  className="home-context-menu-item home-context-branch-option"
                  role="menuitem"
                  data-home-menu-option
                  key={branchName}
                  disabled={branchPending}
                  onClick={async () => {
                    if (current) {
                      setBranchOpen(false);
                      setBranchPosition(null);
                      setOpenMenu(null);
                      requestAnimationFrame(() => moreButton.current?.focus());
                      return;
                    }
                    setBranchPending(true);
                    try {
                      await onCheckoutBranch(branchName, false);
                      setBranchOpen(false);
                      setBranchPosition(null);
                      setOpenMenu(null);
                      requestAnimationFrame(() => moreButton.current?.focus());
                    } catch {
                      setBranchOpen(true);
                      setBranchError('无法切换分支，请检查工作区状态后重试');
                    } finally {
                      setBranchPending(false);
                    }
                  }}
                >
                  <span className="home-context-menu-item-main">
                    <Icon name="home-branch" />
                    <span className="home-context-branch-copy">
                      <span className="truncate">{branchName}</span>
                      {current && branchContext?.dirtyFileCount ? (
                        <span className="home-context-branch-meta">
                          未提交：{branchContext.dirtyFileCount} 个文件
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {current && <Icon name="home-check" />}
                </button>
              );
            })}
            {!filteredBranches.length && (
              <div className="home-context-menu-empty" role="status">没有匹配的分支</div>
            )}
          </div>
        </div>
      </div>
      <div className="home-context-separator" />
      <button
        type="button"
        className="home-context-menu-item"
        role="menuitem"
        data-home-menu-option
        disabled={branchPending}
        onClick={() => {
          setBranchOpen(false);
          setBranchPosition(null);
          setBranchError(null);
          setBranchDialogOpen(true);
          setBranchDialogError(null);
          setNewBranchName('codex/');
        }}
      >
        <span className="home-context-menu-item-main">
          <Icon name="home-add" />
          <span className="truncate">创建并检出新分支…</span>
        </span>
      </button>
      {branchError && (
        <div className="home-context-branch-error" role="alert">{branchError}</div>
      )}
    </div>,
    document.body,
  );

  const newBranchDialog = branchDialogOpen && createPortal(
    <div
      className="home-context-dialog-overlay"
      onPointerDown={event => {
        if (event.target === event.currentTarget && !branchPending) {
          setBranchDialogOpen(false);
          setBranchDialogError(null);
          requestAnimationFrame(() => moreButton.current?.focus());
        }
      }}
    >
      <form
        ref={branchDialog}
        className="home-context-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="创建并检出分支"
        onSubmit={async event => {
          event.preventDefault();
          if (!canCreateBranch) {
            setBranchDialogError('请输入一个尚不存在且不以 / 结尾的分支名称');
            return;
          }
          setBranchPending(true);
          setBranchDialogError(null);
          try {
            await onCheckoutBranch(trimmedNewBranchName, true);
            setBranchDialogOpen(false);
            setOpenMenu(null);
            requestAnimationFrame(() => moreButton.current?.focus());
          } catch (cause) {
            setBranchDialogError(String(cause));
          } finally {
            setBranchPending(false);
          }
        }}
        onKeyDown={event => trapDialogTab(
          event,
          branchDialog.current,
          'button:not(:disabled), input:not(:disabled)',
        )}
      >
        <button
          type="button"
          className="home-context-dialog-close"
          aria-label="关闭对话框"
          disabled={branchPending}
          onClick={() => {
            setBranchDialogOpen(false);
            setBranchDialogError(null);
            requestAnimationFrame(() => moreButton.current?.focus());
          }}
        >
          <Icon name="close-dialog" />
        </button>
        <h2>创建并检出分支</h2>
        <div className="home-context-branch-field">
          <label htmlFor={`${menuId}-new-branch`}>分支名称</label>
          <button
            type="button"
            onClick={() => {
              const value = branchNameInput.current;
              if (!value) return;
              value.focus();
              const prefixEnd = value.value.lastIndexOf('/') + 1;
              value.setSelectionRange(0, prefixEnd);
            }}
          >
            设置前缀
          </button>
          <input
            ref={branchNameInput}
            id={`${menuId}-new-branch`}
            value={newBranchName}
            disabled={branchPending}
            spellCheck={false}
            onChange={event => {
              setNewBranchName(event.target.value);
              setBranchDialogError(null);
            }}
          />
        </div>
        {branchDialogError && <p className="home-context-dialog-error" role="alert">{branchDialogError}</p>}
        <div className="home-context-dialog-actions">
          <button
            type="button"
            disabled={branchPending}
            onClick={() => {
              setBranchDialogOpen(false);
              setBranchDialogError(null);
              requestAnimationFrame(() => moreButton.current?.focus());
            }}
          >
            关闭
          </button>
          <button className="primary" type="submit" disabled={branchPending || !canCreateBranch}>
            {branchPending ? '正在创建…' : '创建并检出'}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );

  return (
    <>
      <div ref={railRef} className="home-utilities">
        <div className="home-context-toolbar">
          <div className="home-context-footer">
            <div ref={scrollRef} className="home-context-scroll" role="group" aria-label="编辑器工具栏">
              <div className="home-context-row">
                <button
                  ref={deviceButton}
                  type="button"
                  className="home-context-button home-context-device"
                  aria-label="位置"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'device'}
                  data-state={openMenu === 'device' ? 'open' : 'closed'}
                  onClick={() => open('device')}
                >
                  <Icon name="home-device" />
                  <span className="home-context-label">{selectedDeviceDisplay}</span>
                </button>
                <span className="home-context-project-shell">
                  <button
                    ref={projectButton}
                    type="button"
                    className={`home-context-button home-context-project ${project ? 'has-project' : ''}`}
                    aria-label={projectAccessibleLabel}
                    aria-haspopup="dialog"
                    aria-expanded={openMenu === 'project'}
                    data-state={openMenu === 'project' ? 'open' : 'closed'}
                    onClick={() => open('project')}
                    onPointerEnter={scheduleProjectTooltip}
                    onPointerLeave={cancelProjectTooltip}
                    onFocus={scheduleProjectTooltip}
                    onBlur={cancelProjectTooltip}
                    aria-describedby={projectTooltip ? `${menuId}-project-tooltip` : undefined}
                  >
                    <span className="home-context-project-icon">
                      <Icon name="home-folder" />
                    </span>
                    <span className="home-context-label home-context-project-label">
                      {projectValue}
                    </span>
                  </button>
                  {project && (
                    <button
                      type="button"
                      className="home-context-clear-project"
                      aria-label="不在项目中工作"
                      tabIndex={-1}
                      onClick={event => {
                        event.stopPropagation();
                        close(false);
                        onSelectProject(null);
                      }}
                    >
                      <Icon name="home-clear-project" />
                    </button>
                  )}
                </span>
                {showMore && (
                  <button
                    ref={moreButton}
                    type="button"
                    className="home-context-button home-context-more"
                    aria-label="更多设置"
                    aria-haspopup="dialog"
                    aria-expanded={openMenu === 'more'}
                    data-state={openMenu === 'more' ? 'open' : 'closed'}
                    onClick={() => open('more')}
                  >
                    <Icon name="more-horizontal" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      {deviceMenu}
      {projectMenu}
      {moreMenu}
      {branchSelector}
      {newBranchDialog}
      {projectTooltip && project && createPortal(
        <div
          id={`${menuId}-project-tooltip`}
          className="home-context-tooltip"
          role="tooltip"
          style={{
            left: projectTooltip.left,
            top: projectTooltip.top,
          }}
        >
          更改此聊天的项目
        </div>,
        document.body,
      )}
    </>
  );
}
