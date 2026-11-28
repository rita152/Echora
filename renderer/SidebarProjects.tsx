import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { SessionRecord, TaskSummary } from '../src/domain.js';
import type { ProjectRepository } from '../desktop/contracts.js';
import { Icon } from './Icon';
import { abortPendingTasks, isPending } from './model';
import { latestTaskBySession } from './board/board-model';
import {
  addSidebarProject, assignSidebarSession, removeSidebarProject,
  reorderSidebarProject, reorderSidebarThread,
  forgetSidebarSession, moveSidebarItem, pinSidebarItem,
  type SidebarPreferences, type SidebarProject, type SidebarProjectMarker, type SidebarProjection, type SidebarSection, type SidebarSectionItem,
} from './sidebar-state';
import emojiCatalog from './public/reference/project-emoji.json';
import { activateSidebarActivity, clearReadSidebarActivity, layoutSidebarActivity, prioritySidebarActivity,
  refreshSidebarActivity, sidebarActivityCandidates, type SidebarActivitySession } from './sidebar-activity';
import './sidebar.css';
import './sidebar-dialog.css';
import './sidebar-activity.css';

type MenuItem = { label: string; icon?: string; disabled?: boolean; checked?: boolean;
  separator?: boolean; children?: MenuItem[]; action?: () => void; keepOpen?: boolean };
type OpenMenu = { label: string; x: number; y: number; width: number; items: MenuItem[]; anchor: HTMLElement; keyboard: boolean; revision: number;
  selectedIndex?: number; caption?: { label: string; onReset: (() => void) | null } };
type HoverCard = { kind: 'project'; project: SidebarProject; count: number; x: number; y: number }
  | { kind: 'thread'; session: SessionRecord; project: SidebarProject | null; x: number; y: number };
type ProjectDialog = { kind: 'create' } | { kind: 'edit' | 'remove' | 'archive'; project: SidebarProject };
type SectionDialog = { kind: 'create'; item: SidebarSectionItem } | { kind: 'edit'; section: SidebarSection };

function isComposingEnter(event: { key: string; nativeEvent: { isComposing: boolean; keyCode: number } }) {
  return event.key === 'Enter' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229);
}

export function SidebarProjects({ homeDirectory, sessions, tasks, preferences, view, onChange, onChooseRecentDirectory, onResetRecentDirectory, selectedId, draftProjectId,
  onOpen, onNew, onNewInSection, onProjectSelect, archivedOpen, onCloseArchived, refreshSessions, onError, onTransientChange, ready, transientBlocked = false,
  activityOpen = false, createProjectRequest = 0 }: {
  homeDirectory: string; sessions: SessionRecord[]; tasks: TaskSummary[]; preferences: SidebarPreferences;
  view: SidebarProjection;
  onChange(next: SidebarPreferences): void; selectedId: string | null; draftProjectId: string | null;
  onChooseRecentDirectory(): void; onResetRecentDirectory(): void;
  onOpen(id: string): void; onNew(project: SidebarProject | null): void;
  onNewInSection?(sectionId: string): void;
  activityOpen?: boolean;
  createProjectRequest?: number;
  onProjectSelect?(project: SidebarProject): void;
  archivedOpen: boolean; onCloseArchived(): void;
  refreshSessions(): Promise<void>; onError(error: string): void;
  onTransientChange(open: boolean): void; ready: boolean;
  transientBlocked?: boolean;
}) {
  const chats = preferences.combined ? view.unsectionedChats : view.recent;
  const [expanded, setExpanded] = useState<string[]>([]);
  const [visibleRecent, setVisibleRecent] = useState(20);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [hover, setHover] = useState<HoverCard | null>(null);
  const [projectDialog, setProjectDialog] = useState<ProjectDialog | null>(null);
  const [projectPending, setProjectPending] = useState(false);
  const [renameSession, setRenameSession] = useState<SessionRecord | null>(null);
  const [inlineRename, setInlineRename] = useState<string | null>(null);
  const [sectionDialog, setSectionDialog] = useState<SectionDialog | null>(null);
  const [activitySession, setActivitySession] = useState<SidebarActivitySession | null>(null);
  const [activityArchive, setActivityArchive] = useState<{ ids: string[]; running: boolean; pending: boolean; error: string | null } | null>(null);
  const [archivingIds, setArchivingIds] = useState<string[]>([]);
  const latestPreferences = useRef(preferences);
  latestPreferences.current = preferences;
  const menuRevision = useRef(0);
  const [projectRepositories, setProjectRepositories] = useState<Record<string, { kind: 'ready'; repository: ProjectRepository | null } | { kind: 'failed' }>>({});
  const pendingRepositories = useRef(new Set<string>());
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loader = useRef<HTMLDivElement>(null);
  const activityLoader = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const drag = useRef<SidebarSectionItem | { kind: 'section'; id: string } | null>(null);
  const overlayOpen = !!menu || !!projectDialog || !!renameSession || !!sectionDialog || !!activityArchive;
  const latestTasks = latestTaskBySession(tasks);
  const activeSessionIds = new Set<string>();
  for (const task of tasks) {
    if (isPending(task)) activeSessionIds.add(task.sessionId);
  }
  const activityCandidates = activityOpen ? sidebarActivityCandidates(sessions, preferences, activeSessionIds) : [];
  const activityCandidateById = new Map(activityCandidates.map(candidate => [candidate.id, candidate]));
  const projectSessions = (projectId: string, includeArchived = false) => sessions.filter(session =>
    view.projectBySession.get(session.id)?.id === projectId
    && (includeArchived || !preferences.archived.includes(session.id)));
  useEffect(() => {
    setActivitySession(previous => !activityOpen ? null : previous
      ? refreshSidebarActivity(previous, activityCandidates, preferences.activity, selectedId)
      : activateSidebarActivity(activityCandidates, preferences.activity));
  }, [activityOpen, sessions, tasks, preferences.archived, preferences.unread, preferences.pinned, preferences.activity, selectedId]);
  useEffect(() => { clearHover(); setMenu(null); if (!activityOpen) setActivityArchive(null); }, [activityOpen]);
  useEffect(() => { if (createProjectRequest > 0) openProjectDialog({ kind: 'create' }); }, [createProjectRequest]);
  useEffect(() => {
    if (!activityLoader.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setActivitySession(current => current ? { ...current, visible: current.visible + 10 } : current);
    }, { root: list.current });
    observer.observe(activityLoader.current);
    return () => observer.disconnect();
  }, [activityOpen, activitySession?.visible, activityCandidates.length]);
  useEffect(() => { onTransientChange(overlayOpen); return () => onTransientChange(false); }, [overlayOpen, onTransientChange]);
  useEffect(() => () => { if (hoverTimer.current) clearTimeout(hoverTimer.current); }, []);
  useEffect(() => { if (overlayOpen || inlineRename || transientBlocked) clearHover(); }, [overlayOpen, inlineRename, transientBlocked]);
  useEffect(() => {
    if (!loader.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisibleRecent(count => count + 20);
    }, { root: list.current });
    observer.observe(loader.current);
    return () => observer.disconnect();
  }, [visibleRecent, chats.length, preferences.recentCollapsed]);
  function clearHover() {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    setHover(null);
  }
  function scheduleHover(card: HoverCard) {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    if (!overlayOpen && !inlineRename && !transientBlocked && !drag.current) hoverTimer.current = setTimeout(() => {
      setHover(card);
      if (card.kind !== 'project' || !card.project.hasSources || Object.hasOwn(projectRepositories, card.project.path) || pendingRepositories.current.has(card.project.path)) return;
      const path = card.project.path;
      pendingRepositories.current.add(path);
      void window.echora.projectRepository(path).then(repository => {
        setProjectRepositories(current => ({ ...current, [path]: { kind: 'ready', repository } }));
      }).catch(cause => {
        setProjectRepositories(current => ({ ...current, [path]: { kind: 'failed' } }));
        onError(String(cause));
      }).finally(() => pendingRepositories.current.delete(path));
    }, 240);
  }
  function leaveHover() {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHover(null), 60);
  }
  function openMenu(anchor: HTMLElement, label: string, items: MenuItem[], width: number, point?: { x: number; y: number }, keyboard = false) {
    clearHover();
    const bounds = anchor.getBoundingClientRect();
    const height = 8 + items.reduce((sum, item) => sum + 28.5625 + (item.separator ? 9 + (label === '聊天侧边栏选项' ? 26 : 0) : 0), 0);
    setMenu({ anchor, label, items, width, keyboard, revision: ++menuRevision.current,
      x: Math.max(8, Math.min(point?.x ?? bounds.left + 1, innerWidth - width - 8)),
      y: Math.max(8, Math.min(point?.y ?? bounds.bottom + 2, innerHeight - height - 8)) });
  }
  function changePreferences(update: (current: SidebarPreferences) => SidebarPreferences) {
    const next = update(latestPreferences.current);
    latestPreferences.current = next;
    onChange(next);
  }
  function openProjectDialog(dialog: ProjectDialog) {
    clearHover(); setMenu(null); setRenameSession(null); setSectionDialog(null); onCloseArchived(); setInlineRename(null);
    setProjectDialog(dialog);
  }
  function openRenameDialog(session: SessionRecord) {
    clearHover(); setMenu(null); setProjectDialog(null); setSectionDialog(null); onCloseArchived(); setInlineRename(null);
    setRenameSession(session);
  }
  function endDrag() {
    drag.current = null;
    list.current?.querySelectorAll<HTMLElement>('[data-drop]').forEach(element => { delete element.dataset.drop; });
  }
  function togglePin(id: string, project = false) {
    changePreferences(current => pinSidebarItem(current, { kind: project ? 'project' : 'thread', id }));
    clearHover();
  }
  function archive(id: string) {
    if (latestPreferences.current.archived.includes(id)) changePreferences(current => ({ ...current, archived: current.archived.filter(value => value !== id) }));
    else void archiveSessionIds([id]).catch(cause => onError(String(cause)));
    clearHover();
  }
  async function archiveSessionIds(ids: string[]) {
    setArchivingIds(current => [...new Set([...current, ...ids])]);
    try {
      await abortPendingTasks(tasks.filter(task => ids.includes(task.sessionId)));
      changePreferences(current => ({ ...current, archived: [...new Set([...current.archived, ...ids])] }));
    } finally { setArchivingIds(current => current.filter(id => !ids.includes(id))); }
  }
  function openSectionDialog(dialog: SectionDialog) {
    clearHover(); setMenu(null); setProjectDialog(null); setRenameSession(null); setInlineRename(null); setSectionDialog(dialog);
  }
  function activityMenuItems(): MenuItem[] {
    const priority = activitySession ? prioritySidebarActivity(activitySession, preferences.activity) : [];
    return [
      ...([['showPriority', '优先事项部分'], ['showPinned', '置顶'], ['showScheduled', '定时任务']] as const).map(([key, label]) => ({
        label, checked: preferences.activity[key], keepOpen: true,
        action: () => changePreferences(current => ({ ...current, activity: { ...current.activity, [key]: !current.activity[key] } })),
      })),
      { label: '全部标为已读', separator: true, disabled: !priority.some(id => preferences.unread.includes(id)),
        action: () => changePreferences(current => ({ ...current, unread: current.unread.filter(id => !priority.includes(id)) })) },
      { label: '归档聊天', disabled: !priority.length, action: () => setActivityArchive({ ids: priority,
        running: activityCandidates.some(candidate => priority.includes(candidate.id) && candidate.attention === 'active'), pending: false, error: null }) },
    ];
  }
  function activityMenuCaption() {
    const changed = !preferences.activity.showPriority || preferences.activity.showPinned || preferences.activity.showScheduled;
    return { label: '显示', onReset: changed ? () => changePreferences(current => ({ ...current, activity: {
      showPriority: true, showPinned: false, showScheduled: false,
    } })) : null };
  }
  function openActivityOptions(anchor: HTMLElement, keyboard = false) {
    openMenu(anchor, '活动视图选项', activityMenuItems(), 172, undefined, keyboard);
  }
  function sectionThreadIds(section: SidebarSection): string[] {
    const projection = view.sections.find(item => item.id === section.id)!;
    return [...new Set([...projection.sessions, ...projection.projects.flatMap(project => project.sessions)].map(session => session.id))];
  }
  function customSectionOptions(section: SidebarSection, anchor: HTMLElement, keyboard = false) {
    const ids = sectionThreadIds(section);
    openMenu(anchor, `${section.name}的选项`, [
      { label: `在${section.name}中新建聊天`, icon: 'new-chat', action: () => { if (onNewInSection) onNewInSection(section.id); else onNew(null); } },
      { label: '编辑', icon: 'settings-edit', separator: true, action: () => openSectionDialog({ kind: 'edit', section }) },
      { label: '归档聊天', icon: 'archive', disabled: !ids.length, action: () => { void archiveSessionIds(ids).catch(cause => onError(String(cause))); } },
      { label: '全部标为已读', icon: 'check', disabled: !ids.some(id => preferences.unread.includes(id)),
        action: () => changePreferences(current => ({ ...current, unread: current.unread.filter(id => !ids.includes(id)) })) },
      { label: '移除分区', icon: 'close-dialog', separator: true,
        action: () => changePreferences(current => ({ ...current, sections: current.sections.filter(item => item.id !== section.id) })) },
    ], 214, undefined, keyboard);
  }
  function exitSection(event: DragEvent<HTMLElement>) {
    if (!drag.current || drag.current.kind === 'section') return;
    const dragged = drag.current;
    event.preventDefault(); event.stopPropagation();
    changePreferences(current => moveSidebarItem(current, dragged, null)); endDrag();
  }
  function sectionOptions(anchor: HTMLElement, fromProjects: boolean, keyboard = false) {
    const items: MenuItem[] = [
      { label: '整理侧边栏', icon: 'recents-organize', children: [
        { label: '分项目显示', icon: 'thread-hover-project', checked: !preferences.combined,
          action: () => changePreferences(current => ({ ...current, combined: false })) },
        { label: '合并显示', icon: 'recents-combined', checked: preferences.combined,
          action: () => changePreferences(current => ({ ...current, combined: true })) },
      ] },
      { label: '聊天排序方式', icon: 'recents-sort', children: [
        { label: '最近更新', checked: !preferences.manualSort,
          action: () => changePreferences(current => ({ ...current, manualSort: false })) },
        { label: '手动排序', checked: preferences.manualSort, action: () => changePreferences(current => ({
          ...current,
          manualSort: true,
          threadOrder: current.threadOrder.length ? current.threadOrder : view.unsectionedChats.map(session => session.id),
        })) },
      ] },
    ];
    if (!fromProjects) {
      items.push({ label: preferences.recentDirectory ? '更改工作目录…' : '选择工作目录…', icon: 'folder', disabled: !ready, separator: true,
        action: onChooseRecentDirectory });
      if (preferences.recentDirectory) items.push({ label: '使用主目录', action: onResetRecentDirectory });
    }
    if (!fromProjects && !preferences.combined) items.push({ label: '项目', checked: !preferences.projectsHidden,
      separator: true, action: () => changePreferences(current => ({ ...current, projectsHidden: !current.projectsHidden })) });
    const heading = anchor.closest('.project-heading')!.getBoundingClientRect();
    openMenu(anchor, fromProjects ? '项目侧边栏选项' : '聊天侧边栏选项', items, 220,
      { x: anchor.getBoundingClientRect().left + 1, y: Math.round(heading.bottom) + 1 }, keyboard);
  }
  function projectOptions(project: SidebarProject, anchor: HTMLElement, keyboard = false) {
    const count = projectSessions(project.id).length;
    openMenu(anchor, `${project.name}的项目操作`, [
      { label: preferences.pinnedProjects.includes(project.id) ? '取消固定' : '固定', icon: 'project-pin', action: () => togglePin(project.id, true) },
      { label: '编辑', icon: 'project-action-1', action: () => openProjectDialog({ kind: 'edit', project }) },
      { label: '在 Finder 中显示', icon: 'project-reveal', separator: true, disabled: !project.hasSources,
        action: () => { void window.echora.revealPath(project.path).catch(cause => onError(String(cause))); } },
      { label: '归档项目聊天', icon: 'archive', separator: true, disabled: count === 0,
        action: () => openProjectDialog({ kind: 'archive', project }) },
      { label: '移除项目', icon: 'close-dialog', separator: true, action: () => openProjectDialog({ kind: 'remove', project }) },
    ], 160, undefined, keyboard);
  }
  function threadOptions(session: SessionRecord, anchor: HTMLElement, x: number, y: number, deleting = false) {
    const project = view.projectBySession.get(session.id);
    const items: MenuItem[] = [
      { label: '重命名', icon: 'settings-edit', action: () => openRenameDialog(session) },
      { label: preferences.pinned.includes(session.id) ? '取消置顶' : '置顶', icon: 'pin', action: () => togglePin(session.id) },
      { label: preferences.archived.includes(session.id) ? '取消归档' : '归档', icon: 'archive', action: () => archive(session.id) },
      { label: '移至“无项目”', icon: 'folder', separator: true, disabled: !project,
        action: () => changePreferences(current => assignSidebarSession(current, session.id, null)) },
      ...preferences.projects.map(target => ({ label: `移至“${target.name}”`, icon: 'folder', disabled: project?.id === target.id,
        action: () => changePreferences(current => assignSidebarSession(current, session.id, target.id)) })),
      ...preferences.sections.map((section, index) => ({ label: `移至分区“${section.name}”`,
        icon: section.items.some(item => item.kind === 'thread' && item.id === session.id) ? 'check' : 'folder', separator: index === 0,
        action: () => changePreferences(current => moveSidebarItem(current, { kind: 'thread', id: session.id },
          section.items.some(item => item.kind === 'thread' && item.id === session.id) ? null : section.id)) })),
      { label: '新建分区…', icon: 'add', separator: !preferences.sections.length, action: () => openSectionDialog({ kind: 'create', item: { kind: 'thread', id: session.id } }) },
      { label: deleting ? '再次点击以删除' : '删除聊天', icon: 'close-dialog', separator: true, action: () => {
        if (!deleting) { threadOptions(session, anchor, x, y, true); return; }
        void window.echora.request<{ deletedIds: string[] }>('POST', `/sessions/${session.id}/delete`).then(async result => {
          changePreferences(current => result.deletedIds.reduce(forgetSidebarSession, current)); await refreshSessions();
        }).catch(cause => onError(String(cause)));
      } },
    ];
    openMenu(anchor, `${session.title}的聊天操作`, items, 214, { x: Math.min(x, Math.max(8, list.current!.getBoundingClientRect().right - 222)), y });
    if (deleting) setMenu(current => current ? { ...current, selectedIndex: items.length - 1 } : current);
  }
  function sectionHeading(label: string, collapsed: boolean, toggle: () => void, kind: 'projects' | 'recent' | 'pinned') {
    return <div className="project-heading">
      <button className="section-toggle" aria-expanded={!collapsed} onClick={toggle}>
        <span>{label}</span><Icon name="section-chevron" size={14} className={collapsed ? 'folded' : ''} />
      </button>
      <div className="section-actions">
        {kind !== 'pinned' && <button className="sidebar-icon-button" aria-label={kind === 'projects' ? '项目侧边栏选项' : '聊天侧边栏选项'}
          aria-haspopup="menu" aria-expanded={menu?.label === (kind === 'projects' ? '项目侧边栏选项' : '聊天侧边栏选项')}
          onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); sectionOptions(event.currentTarget, kind === 'projects', true); } }}
          onClick={event => sectionOptions(event.currentTarget, kind === 'projects', event.detail === 0)}><Icon name="more-horizontal" /></button>}
        {kind === 'projects' && <button className="sidebar-icon-button" data-sidebar-tooltip="添加新项目" data-sidebar-tooltip-kind="project" aria-label="添加项目" disabled={!ready}
          onClick={() => openProjectDialog({ kind: 'create' })}><Icon name="add" /></button>}
        {kind === 'recent' && <button className="sidebar-icon-button" data-sidebar-tooltip="新聊天" data-sidebar-tooltip-kind="recents" data-sidebar-tooltip-shortcut="⌘N" aria-label="新聊天" disabled={!ready}
          onClick={() => { clearHover(); onNew(null); }}><Icon name="recents-new-chat" /></button>}
      </div>
    </div>;
  }
  function syncSessionTitleOverflow(row: HTMLElement) {
    const title = row.querySelector<HTMLElement>('.session-title');
    if (!title) return;
    const text = title.firstElementChild as HTMLElement | null;
    const overflow = Math.max(0, (text?.getBoundingClientRect().width ?? title.scrollWidth) - title.getBoundingClientRect().width);
    const distance = overflow > 0.5 ? Math.ceil(overflow) : 0;
    if (distance > 0) row.dataset.titleOverflow = 'true';
    else delete row.dataset.titleOverflow;
    row.style.setProperty('--marquee-distance', `${-distance}px`);
    row.style.setProperty('--marquee-duration', `${Math.max(0.001, distance / 28)}s`);
  }
  function clearSessionTitleOverflow(row: HTMLElement, reason: 'leave' | 'blur', relatedTarget?: EventTarget | null) {
    if (reason === 'leave') {
      if (!row.querySelector(':focus-visible')) delete row.dataset.titleOverflow;
      return;
    }
    if (!row.contains(relatedTarget as Node | null) && !row.matches(':hover')) {
      delete row.dataset.titleOverflow;
    }
  }
  function sessionRow(session: SessionRecord, indented = false, pinned = false, activity = false) {
    const task = latestTasks.get(session.id);
    const running = activeSessionIds.has(session.id);
    const pending = archivingIds.includes(session.id);
    const project = view.projectBySession.get(session.id);
    const canReorder = () => preferences.manualSort && !pinned && !archivedOpen && drag.current?.kind === 'thread'
      && drag.current.id !== session.id
      && (preferences.combined || view.projectBySession.get(drag.current.id) === project);
    return <div key={session.id} className={`${indented ? 'session-item' : 'recent-item'} ${selectedId === session.id ? 'active' : ''} ${activity ? 'sidebar-activity-row' : ''}`}
      data-sidebar-tooltip={!running && task?.status === 'failed' ? '聊天发生错误' : undefined} data-sidebar-tooltip-kind="project"
      data-session-id={session.id} data-pending={pending || undefined} draggable={!archivedOpen && !activity && !pending}
      onDragStart={event => { clearHover(); drag.current = { kind: 'thread', id: session.id }; event.dataTransfer.setData('text/plain', session.id); }}
      onDragEnd={endDrag}
      onDragOver={event => { if (canReorder()) { event.preventDefault(); event.currentTarget.dataset.drop = event.clientY > event.currentTarget.getBoundingClientRect().top + 15 ? 'after' : 'before'; } }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) delete event.currentTarget.dataset.drop; }}
      onDrop={event => {
        if (canReorder() && drag.current?.kind === 'thread') {
          event.preventDefault(); event.stopPropagation();
          changePreferences(current => reorderSidebarThread(current, sessions, drag.current!.id, session.id, event.clientY > event.currentTarget.getBoundingClientRect().top + 15));
          endDrag();
        }
      }}
      onMouseEnter={event => {
        const row = event.currentTarget, bounds = row.getBoundingClientRect();
        syncSessionTitleOverflow(row);
        if (project || activity) scheduleHover({ kind: 'thread', session, project: project ?? null, x: bounds.right + 3, y: bounds.top + 1 });
      }}
      onMouseLeave={event => {
        leaveHover();
        clearSessionTitleOverflow(event.currentTarget, 'leave');
      }}
      onFocus={event => syncSessionTitleOverflow(event.currentTarget)}
      onBlur={event => clearSessionTitleOverflow(event.currentTarget, 'blur', event.relatedTarget)}
      onContextMenu={event => { event.preventDefault(); if (!pending) threadOptions(session, event.currentTarget.querySelector('button')!, event.clientX, event.clientY); }}>
      <button className="session-open" aria-label={session.title} aria-current={selectedId === session.id ? 'page' : undefined} disabled={pending}
        onClick={() => { clearHover(); if (archivedOpen) onCloseArchived(); onOpen(session.id); }} onDoubleClick={() => openRenameDialog(session)}>
        <span className="session-title"><span>{session.title}</span></span>
        {activity && <small className="activity-row-source"><Icon name={project ? 'utility-folder' : 'project-local'} size={12} /><span>{project?.name ?? 'Chats'}</span></small>}
      </button>
      <span className="session-status" aria-label={running ? '正在运行' : task?.status === 'failed' ? '聊天发生错误' : undefined}>
        {running ? <Icon name={activity ? 'search-spinner' : 'dictation-spinner'} size={activity ? 16 : 20} className="spin" /> : preferences.unread.includes(session.id) ? <span className="sidebar-unread-dot" /> : task?.status === 'failed' ? <Icon name="conversation-error" /> : null}
      </span>
      <div className="row-actions">
        <button aria-label={`${pinned ? '取消置顶' : '置顶'} ${session.title}`} disabled={pending} onClick={() => togglePin(session.id)}><Icon name={activity ? 'activity-pin' : 'pin'} size={activity ? 14 : 16} /></button>
        <button aria-label={`${archivedOpen ? '取消归档' : '归档'} ${session.title}`} disabled={pending} onClick={() => archive(session.id)}><Icon name={activity ? 'activity-archive' : 'archive'} size={activity ? 14 : 16} /></button>
      </div>
    </div>;
  }
  function projectRow(project: SidebarProject & { sessions: SessionRecord[] }) {
    const showAll = expanded.includes(project.id);
    const menuOpen = menu?.label === `${project.name}的项目操作`;
    return <section key={project.id} className="project-group" data-project-id={project.id}>
      <div className={`project-row ${!selectedId && draftProjectId === project.id ? 'active' : ''} ${menuOpen ? 'menu-open' : ''}`}
        draggable={inlineRename !== project.id}
        onDragStart={event => { clearHover(); drag.current = { kind: 'project', id: project.id }; event.dataTransfer.setData('text/plain', project.id); }}
        onDragEnd={endDrag}
        onDragOver={event => { if (drag.current?.kind === 'project' && drag.current.id !== project.id && !preferences.pinnedProjects.includes(project.id)) { event.preventDefault(); event.currentTarget.dataset.drop = 'before'; } }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) delete event.currentTarget.dataset.drop; }}
        onDrop={event => {
          if (drag.current?.kind === 'project' && !preferences.pinnedProjects.includes(project.id)) {
            const dragged = drag.current;
            event.preventDefault(); event.stopPropagation();
            changePreferences(current => reorderSidebarProject(moveSidebarItem(current, dragged, null), dragged.id, project.id, false));
            endDrag();
          }
        }}
        onMouseEnter={event => { const bounds = event.currentTarget.getBoundingClientRect(); scheduleHover({ kind: 'project', project,
          count: projectSessions(project.id).length,
          x: bounds.right + 3, y: bounds.top + 1 }); }} onMouseLeave={leaveHover}>
        {inlineRename === project.id ? <div className="project-toggle">
          <span className="project-marker" style={projectMarkerStyle(project.marker)}>{project.marker.emoji || <Icon name={`project-marker-${project.marker.icon || 'folder'}`} />}</span>
          <ProjectNameInput name={project.name} onCancel={() => setInlineRename(null)} onSave={name => {
            changePreferences(current => ({ ...current, projects: current.projects.map(item => item.id === project.id ? { ...item, name } : item) }));
            setInlineRename(null);
          }} />
        </div> : <button className="project-toggle" aria-label={project.name} aria-expanded={!project.collapsed}
          onClick={() => { clearHover(); onProjectSelect?.(project);
            changePreferences(current => ({ ...current, projects: current.projects.map(item => item.id === project.id ? { ...item, collapsed: !item.collapsed } : item) }));
          }}>
          <span className="project-marker" style={projectMarkerStyle(project.marker)}>{project.marker.emoji || <Icon name={`project-marker-${project.marker.icon || 'folder'}`} />}</span>
          <span className="project-name">{project.name}</span>
        </button>}
        <div className="row-actions">
          <button aria-label={`${project.name}的项目操作`} aria-haspopup="menu" aria-expanded={menuOpen}
            onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); projectOptions(project, event.currentTarget, true); } }}
            onClick={event => projectOptions(project, event.currentTarget, event.detail === 0)}><Icon name="more-horizontal" /></button>
          <button data-sidebar-tooltip="新聊天" data-sidebar-tooltip-kind="project" aria-label={`在 ${project.name} 中开始新聊天`}
            disabled={!ready} onClick={() => { clearHover(); onNew(project); }}><Icon name="new-chat" /></button>
        </div>
      </div>
      <div className="project-sessions">
        {!project.collapsed && <>
          {(showAll ? project.sessions : project.sessions.slice(0, 5)).map(session => sessionRow(session, true))}
          {project.sessions.length > 5 && <button className="project-show-more" onClick={() => setExpanded(current => showAll ? current.filter(id => id !== project.id) : [...current, project.id])}>{showAll ? '收起' : '展开显示'}</button>}
        </>}
      </div>
    </section>;
  }
  function customSection(section: typeof view.sections[number]) {
    const menuOpen = menu?.label === `${section.name}的选项`;
    return <section key={section.id} className={`custom-section ${menuOpen ? 'menu-open' : ''}`} data-section-id={section.id}
      onDragOver={event => { if (drag.current && drag.current.kind !== 'section') { event.preventDefault(); event.currentTarget.dataset.drop = 'inside'; } }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) delete event.currentTarget.dataset.drop; }}
      onDrop={event => {
        if (drag.current && drag.current.kind !== 'section') {
          const dragged = drag.current;
          event.preventDefault(); event.stopPropagation(); changePreferences(current => moveSidebarItem(current, dragged, section.id));
        }
        endDrag();
      }}>
      <div className="project-heading" draggable
        onDragStart={event => { clearHover(); event.stopPropagation(); drag.current = { kind: 'section', id: section.id }; event.dataTransfer.setData('text/plain', section.id); }}
        onDragEnd={endDrag}
        onDragOver={event => { if (drag.current?.kind === 'section' && drag.current.id !== section.id) { event.preventDefault(); event.currentTarget.dataset.drop = 'inside'; } }}
        onDrop={event => {
          if (drag.current?.kind === 'section' && drag.current.id !== section.id) {
            event.preventDefault(); event.stopPropagation();
            changePreferences(current => {
              const movedSection = current.sections.find(item => item.id === drag.current?.id);
              if (!movedSection) return current;
              const nextSections = current.sections.filter(item => item.id !== movedSection.id);
              const targetIndex = nextSections.findIndex(item => item.id === section.id);
              if (targetIndex < 0) return current;
              nextSections.splice(targetIndex, 0, movedSection);
              return { ...current, sections: nextSections };
            });
            endDrag();
          }
        }}>
        <button className="section-toggle" aria-expanded={!section.collapsed} onClick={() => changePreferences(current => ({ ...current,
          sections: current.sections.map(item => item.id === section.id ? { ...item, collapsed: !item.collapsed } : item) }))}>
          <span>{section.name}</span><Icon name="section-chevron" size={14} className={section.collapsed ? 'folded' : ''} />
        </button>
        <div className="section-actions"><button className="sidebar-icon-button" aria-label={`${section.name}的选项`} aria-haspopup="menu" aria-expanded={menuOpen}
          onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); customSectionOptions(section, event.currentTarget, true); } }}
          onClick={event => customSectionOptions(section, event.currentTarget, event.detail === 0)}><Icon name="more-horizontal" /></button></div>
      </div>
      {!section.collapsed && (section.projects.length || section.sessions.length
        ? <div className="section-list">{section.projects.map(projectRow)}{section.sessions.map(session => sessionRow(session))}</div>
        : <div className="sidebar-placeholder">将聊天或项目拖到这里</div>)}
    </section>;
  }
  function activityContent() {
    if (!activitySession) return null;
    const activitySessions = new Map(sessions.map(session => [session.id, session]));
    const layout = layoutSidebarActivity(activitySession, activityCandidates, preferences.activity);
    const groups = layout.groups.length ? layout.groups : [{ id: 'today', label: '今天', sessions: [], wrapped: false }];
    return <section className="sidebar-activity-list" aria-label="活动视图">
      {groups.map((group, index) => {
        const options = group.id === 'priority' || (!preferences.activity.showPriority && index === 0);
        const clearRead = group.id === 'priority' && group.sessions.some(id => activityCandidateById.get(id)?.attention === 'idle');
        return <div className="activity-group" key={group.id} data-activity-group={group.id}>
          <div className={`activity-heading ${group.wrapped ? 'wrapped' : ''}`}>
            <span>{group.label}</span>{options && <div className="activity-heading-actions">
              <button className="sidebar-icon-button" aria-label="活动视图选项" aria-haspopup="menu" aria-expanded={menu?.label === '活动视图选项'}
                onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); openActivityOptions(event.currentTarget, true); } }}
                onClick={event => openActivityOptions(event.currentTarget, event.detail === 0)}><Icon name="more-horizontal" /></button>
              {clearRead && <button className="sidebar-icon-button" aria-label="清除已读聊天" data-sidebar-tooltip="清除已读聊天"
                onClick={() => setActivitySession(current => current ? clearReadSidebarActivity(current, activityCandidates) : current)}><Icon name="activity-clear-read" /></button>}
            </div>}
          </div>
          <div className="activity-group-rows">{group.id === 'priority' && !group.sessions.length && <div className="activity-empty-state">暂无需要关注的任务</div>}
            {group.sessions.flatMap(id => {
              const session = activitySessions.get(id);
              return session ? [sessionRow(session, false, preferences.pinned.includes(id), true)] : [];
            })}
          </div>
        </div>;
      })}
      {layout.more && <div className="recent-loader" ref={activityLoader}><Icon name="search-spinner" className="spin" /></div>}
    </section>;
  }
  const hoverRepositoryState = hover?.kind === 'project' ? projectRepositories[hover.project.path] : null;
  const hoverRepository = hoverRepositoryState?.kind === 'ready' ? hoverRepositoryState.repository : null;
  const hoverRepositoryLabel = hover?.kind === 'project' && hoverRepository
    && hoverRepository.label.trim().toLowerCase() !== hover.project.name.trim().toLowerCase() ? hoverRepository.label : null;
  const hoverPaths = hover?.kind === 'project' && hover.project.hasSources ? [hover.project.path, ...hover.project.additionalPaths].map(path => ({
    path, display: path === homeDirectory ? '~' : path.startsWith(`${homeDirectory}/`) ? `~${path.slice(homeDirectory.length)}` : path,
  })).filter((source, index, sources) => {
    const key = source.display.trim().toLowerCase();
    return key !== hover.project.name.trim().toLowerCase() && key !== hoverRepositoryLabel?.trim().toLowerCase()
      && sources.findIndex(item => item.display.trim().toLowerCase() === key) === index;
  }) : [];
  return <>
    <div className="project-list" ref={list} onScroll={event => event.currentTarget.classList.toggle('scrolled', event.currentTarget.scrollTop > 0.5)}>
      {archivedOpen ? <div className="sidebar-archived-page">
        <header className="sidebar-subpage-header"><button aria-label="返回侧边栏" onClick={onCloseArchived}><Icon name="back" /></button><strong>已归档</strong></header>
        <section className="archived-chats" aria-label="已归档聊天"><div className="project-heading">已归档</div>
          {view.archived.length ? view.archived.map(session => sessionRow(session)) : <div className="sidebar-placeholder">暂无已归档聊天</div>}
        </section>
      </div> : <>
      {activityOpen ? activityContent() : <>
      {(view.pinned.length > 0 || view.pinnedProjects.length > 0) && <section className="pinned-section">
        {sectionHeading('置顶', preferences.pinnedCollapsed,
          () => changePreferences(current => ({ ...current, pinnedCollapsed: !current.pinnedCollapsed })), 'pinned')}
        {!preferences.pinnedCollapsed && <div className="section-list">{view.pinnedProjects.map(projectRow)}{view.pinned.map(session => sessionRow(session, false, true))}</div>}
      </section>}
      {view.sections.map(customSection)}
      {!preferences.combined && !preferences.projectsHidden && <section className="project-section"
        onDragOver={event => { if (drag.current && drag.current.kind !== 'section') event.preventDefault(); }} onDrop={exitSection}>
        {sectionHeading('项目', preferences.projectsCollapsed,
          () => changePreferences(current => ({ ...current, projectsCollapsed: !current.projectsCollapsed })), 'projects')}
        {!preferences.projectsCollapsed && (view.projects.length ? <div className="section-list">{view.projects.map(projectRow)}</div> : <div className="sidebar-placeholder">{ready ? '暂无项目' : '正在加载…'}</div>)}
      </section>}
      <section className={preferences.combined ? 'combined-section' : 'recent-section'} onDragOver={event => { if (drag.current && drag.current.kind !== 'section') event.preventDefault(); }} onDrop={exitSection}>
        {sectionHeading(preferences.combined ? '聊天' : '对话', preferences.recentCollapsed,
          () => changePreferences(current => ({ ...current, recentCollapsed: !current.recentCollapsed })), 'recent')}
        {!preferences.recentCollapsed && (chats.length ? <div className="section-list">{chats.slice(0, visibleRecent).map(session => sessionRow(session))}
          {chats.length > visibleRecent && <div className="recent-loader" ref={loader}><Icon name="search-spinner" className="spin" /></div>}
        </div> : <div className="sidebar-placeholder">{!ready ? '正在加载…' : preferences.combined ? '暂无聊天' : '暂无对话'}</div>)}
      </section></>}
      </>}
    </div>
    {menu && createPortal(<SidebarMenu key={menu.revision}
      menu={menu.label === '活动视图选项' ? { ...menu, items: activityMenuItems(), caption: activityMenuCaption() } : menu}
      onClose={() => setMenu(null)} />, document.body)}
    {hover && !overlayOpen && !transientBlocked && createPortal(<div className={`sidebar-hover-card ${hover.kind}-hover-card`} role="tooltip"
      ref={element => { if (element) element.style.top = `${Math.max(8, Math.min(hover.y, innerHeight - element.offsetHeight - 8))}px`; }}
      style={{ left: Math.max(8, Math.min(hover.x, innerWidth - 328)), top: hover.y }}
      onMouseEnter={() => { if (hoverTimer.current) clearTimeout(hoverTimer.current); }} onMouseLeave={leaveHover}>
      {hover.kind === 'project' ? <>
        <div className="project-card-summary"><div className="hover-card-heading"><Icon name="project-hover-marker" />
          <button onClick={() => { setInlineRename(hover.project.id); clearHover(); }}>{hover.project.name}</button><span className="flex-spacer" />
          <button className="card-pin" aria-label={preferences.pinnedProjects.includes(hover.project.id) ? '取消固定' : '固定'} onClick={() => togglePin(hover.project.id, true)}><Icon name="project-pin" /></button></div>
          <div className="hover-card-row"><Icon name="project-hover-tasks" /><span>{projectActivitySummary(hover.project.id, hover.count, sessions, activeSessionIds, view.projectBySession, preferences.archived)}</span></div></div>
        {(hoverRepositoryLabel || hoverPaths.length > 0) && <div className="hover-card-divider">
          {hoverRepositoryLabel && <div className="hover-card-row"><Icon name="project-hover-repo" /><span>{hoverRepositoryLabel}</span></div>}
          {hoverPaths.map(({ path, display }) => <button key={path} className="hover-card-row"
            onClick={() => { void window.echora.revealPath(path).catch(cause => onError(String(cause))); }}><Icon name="project-hover-path" />
            <span>{display}</span><span className="hover-path-reveal"><Icon name="project-hover-open" size={14} /></span></button>)}
        </div>}
        <div className="hover-card-divider"><button className="hover-card-row" onClick={() => openProjectDialog({ kind: 'edit', project: hover.project })}><Icon name="project-hover-edit" /><span>编辑项目</span></button></div>
      </> : <><div className="thread-card-heading"><div className="thread-card-title"><span>{hover.session.title}</span><Icon name="local" size={14} /></div><small>{relativeTime(hover.session.updatedAt)}</small></div>
        {hover.project && <div className="hover-card-row"><Icon name="thread-hover-project" /><span>{hover.project.name}</span></div>}</>}
    </div>, document.body)}
    {renameSession && <SidebarDialog label="重命名聊天" className="sidebar-rename-dialog" onClose={() => setRenameSession(null)}>
      <RenameChat session={renameSession} onSave={async title => {
        await window.echora.request('PATCH', `/sessions/${renameSession.id}`, { title });
        await refreshSessions(); setRenameSession(null);
      }} onClose={() => setRenameSession(null)} />
    </SidebarDialog>}
    {sectionDialog && <SidebarDialog label={sectionDialog.kind === 'edit' ? '编辑分区' : '新建分区'} className="sidebar-rename-dialog sidebar-section-dialog" onClose={() => setSectionDialog(null)}>
      <SectionEditor dialog={sectionDialog} onClose={() => setSectionDialog(null)} onSave={name => {
        if (sectionDialog.kind === 'edit') changePreferences(current => ({ ...current,
          sections: current.sections.map(section => section.id === sectionDialog.section.id ? { ...section, name } : section) }));
        else {
          const section = { id: crypto.randomUUID(), name: name || '新分区', collapsed: false, items: [] };
          changePreferences(current => moveSidebarItem({ ...current, sections: [...current.sections, section] }, sectionDialog.item, section.id));
        }
        setSectionDialog(null);
      }} />
    </SidebarDialog>}
    {activityArchive && <SidebarDialog label={activityArchive.running ? `停止并归档 ${activityArchive.ids.length} 个聊天？` : `要归档 ${activityArchive.ids.length} 个优先对话串吗？`}
      className="sidebar-rename-dialog sidebar-activity-archive-dialog" onClose={() => { if (!activityArchive.pending) setActivityArchive(null); }}>
      <form onSubmit={async event => {
        event.preventDefault(); if (activityArchive.pending) return;
        setActivityArchive({ ...activityArchive, pending: true, error: null });
        try {
          await archiveSessionIds(activityArchive.ids);
          setActivityArchive(null);
        } catch (cause) { setActivityArchive({ ...activityArchive, pending: false, error: String(cause) }); }
      }}>
        <h2>{activityArchive.running ? `停止并归档 ${activityArchive.ids.length} 个聊天？` : `要归档 ${activityArchive.ids.length} 个优先对话串吗？`}</h2>
        <p>{activityArchive.running ? `归档会停止所有正在进行的工作。你可以稍后在设置中恢复${activityArchive.ids.length === 1 ? '该聊天' : '这些聊天'}。` : '最近的对话串不会被归档'}</p>
        {activityArchive.error && <div role="alert">{activityArchive.error}</div>}
        <button type="button" className="sidebar-dialog-close" aria-label="关闭对话框" disabled={activityArchive.pending} onClick={() => setActivityArchive(null)}><Icon name="close-dialog" /></button>
        <div className="sidebar-dialog-actions"><button type="button" disabled={activityArchive.pending} onClick={() => setActivityArchive(null)}>取消</button>
          <button className="project-confirm-action" disabled={activityArchive.pending}>{activityArchive.pending ? '正在归档…' : activityArchive.running ? '停止并归档' : '归档'}</button></div>
      </form>
    </SidebarDialog>}
    {projectDialog && <SidebarDialog key={projectDialog.kind} label={projectDialog.kind === 'create' ? '创建项目' : projectDialog.kind === 'edit' ? '编辑项目' : projectDialog.kind === 'remove' ? `移除 ${projectDialog.project.name}？` : `归档 ${projectSessions(projectDialog.project.id, true).length} 个聊天？`}
      className={`sidebar-project-dialog ${projectDialog.kind === 'remove' || projectDialog.kind === 'archive' ? 'project-confirmation-dialog' : ''}`} onClose={() => { if (!projectPending) setProjectDialog(null); }}>
      <ProjectEditor dialog={projectDialog} chatCount={projectDialog.kind !== 'create' ? projectSessions(projectDialog.project.id, true).length : 0}
        onClose={() => { if (!projectPending) setProjectDialog(null); }} onPendingChange={setProjectPending}
        onRemove={() => { if (projectDialog.kind === 'edit') setProjectDialog({ kind: 'remove', project: projectDialog.project }); }} onSave={(paths, name, marker) => {
        const path = projectDialog.kind === 'create' ? paths[0]! : paths[0] ?? projectDialog.project.path;
        const hasSources = paths.length > 0;
        const additionalPaths = paths.slice(1);
        const previousId = projectDialog.kind === 'create' ? null : projectDialog.project.id;
        changePreferences(current => {
          if (current.projects.some(project => project.path === path && project.id !== previousId)) {
            throw new Error('这个文件夹已经是侧边栏中的项目。');
          }
          if (projectDialog.kind === 'create') {
            const added = addSidebarProject(current, path, name, additionalPaths);
            return { ...added, projects: added.projects.map(project => project.id === path ? { ...project, marker } : project) };
          }
          return {
            ...current,
            projects: current.projects.map(project => project.id === previousId ? { ...project, id: path, name, path, hasSources, additionalPaths, marker } : project),
            projectOrder: current.projectOrder.map(id => id === previousId ? path : id),
            pinnedProjects: current.pinnedProjects.map(id => id === previousId ? path : id),
            removedProjectIds: path === previousId ? current.removedProjectIds
              : [...current.removedProjectIds.filter(id => id !== path), previousId!],
            assignments: Object.fromEntries(Object.entries(current.assignments).map(([id, projectId]) =>
              [id, projectId === previousId ? path : projectId])),
            sections: current.sections.map(section => ({ ...section, items: section.items.map(item =>
              item.kind === 'project' && item.id === previousId ? { ...item, id: path } : item) })),
          };
        });
        setProjectDialog(null);
        const savedProject = latestPreferences.current.projects.find(project => project.id === path)!;
        if (projectDialog.kind === 'create') onNew(savedProject);
        else if (draftProjectId === previousId) onProjectSelect?.(savedProject);
      }} onConfirm={async () => {
        if (projectDialog.kind === 'remove') changePreferences(current => removeSidebarProject(current, projectDialog.project.id));
        else if (projectDialog.kind === 'archive') await archiveSessionIds(projectSessions(projectDialog.project.id, true).map(session => session.id));
        setProjectDialog(null);
      }} />
    </SidebarDialog>}
  </>;
}

function relativeTime(timestamp: string) {
  const then = new Date(timestamp), now = new Date();
  const minutes = Math.max(1, Math.floor((now.getTime() - then.getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.max(1, Math.floor((day(now) - day(then)) / 86_400_000));
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

function projectActivitySummary(projectId: string, count: number, sessions: SessionRecord[], activeSessionIds: ReadonlySet<string>, projectBySession: Map<string, SidebarProject | null>, archived: string[]) {
  const running = sessions.filter(session => projectBySession.get(session.id)?.id === projectId && !archived.includes(session.id)
    && activeSessionIds.has(session.id)).length;
  return [`${count} 个聊天`, ...(running ? [`${running} 个进行中`] : [])].join(' · ');
}

function SectionEditor({ dialog, onSave, onClose }: { dialog: SectionDialog; onSave(name: string): void; onClose(): void }) {
  const editing = dialog.kind === 'edit';
  const [name, setName] = useState(editing ? dialog.section.name : '');
  return <form
    onKeyDownCapture={event => { if (isComposingEnter(event)) { event.preventDefault(); event.stopPropagation(); } }}
    onSubmit={event => { event.preventDefault(); if (!editing || name.trim()) onSave(name.trim()); }}>
    <h2>{editing ? '编辑分区' : '新建分区'}</h2><p>按你的方式组织聊天和项目</p>
    <button type="button" className="sidebar-dialog-close" aria-label="关闭对话框" onClick={onClose}><Icon name="close-dialog" /></button>
    <input aria-label="分区名称" placeholder="分区名称" value={name} onChange={event => setName(event.target.value)} />
    <div className="sidebar-dialog-actions"><button type="button" onClick={onClose}>取消</button><button className="primary" disabled={editing && !name.trim()}>{editing ? '保存' : '创建分区'}</button></div>
  </form>;
}

function SidebarMenu({ menu, onClose }: { menu: OpenMenu; onClose(): void }) {
  const [selected, setSelected] = useState<number | null>(() => menu.selectedIndex
    ?? (menu.keyboard ? enabledMenuIndexes(menu.items)[0] ?? null : null));
  const [submenu, setSubmenu] = useState<number | null>(null);
  const [subSelected, setSubSelected] = useState<number | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  useEffect(() => { surface.current!.focus(); }, []);
  function close() { onClose(); if (menu.anchor.isConnected) menu.anchor.focus(); }
  function choose(item: MenuItem) { if (!item.disabled && item.action) { if (!item.keepOpen) close(); item.action(); } }
  const children = submenu === null ? null : menu.items[submenu]!.children!;
  function move(delta: number, end?: 'first' | 'last') {
    const enabled = enabledMenuIndexes(children ?? menu.items);
    if (!enabled.length) return;
    const current = children ? subSelected : selected;
    const position = current === null ? -1 : enabled.indexOf(current);
    const next = end === 'first' ? enabled[0]! : end === 'last' ? enabled.at(-1)!
      : position === -1 ? (delta > 0 ? enabled[0]! : enabled.at(-1)!)
      : enabled[(position + delta + enabled.length) % enabled.length]!;
    if (children) setSubSelected(next); else setSelected(next);
  }
  function row(item: MenuItem, index: number, sub = false) {
    return <div key={item.label}>{item.separator && <><div className="sidebar-menu-separator" />{menu.label === '聊天侧边栏选项' && <div className="sidebar-menu-caption">显示</div>}</>}
      <button id={`sidebar-menu-${sub ? 'sub' : 'main'}-${index}`} role={item.checked === undefined ? 'menuitem' : sub ? 'menuitemradio' : 'menuitemcheckbox'}
        aria-checked={item.checked} aria-disabled={!!item.disabled} aria-haspopup={item.children ? 'menu' : undefined}
        aria-expanded={item.children ? submenu === index : undefined} tabIndex={-1}
        className={`sidebar-menu-row ${(sub ? subSelected : selected) === index ? 'selected' : ''}`}
        onMouseEnter={() => { if (item.disabled) return; if (sub) setSubSelected(index); else { setSelected(index); setSubSelected(null); setSubmenu(item.children ? index : null); } }}
        onClick={() => { if (item.disabled) return; if (item.children) { setSelected(index); setSubmenu(index); setSubSelected(null); } else choose(item); }}>
        {item.icon && <Icon name={item.icon} />}<span>{item.label}</span>
        {item.children ? <Icon name="settings-chevron-right" /> : item.checked ? <Icon name="check" /> : null}
      </button></div>;
  }
  const submenuTop = (submenu ?? 0) * 28.5625;
  const submenuHeight = 8 + (children?.length ?? 0) * 28.5625;
  return <div className="sidebar-menu-overlay" onMouseDown={event => { if (event.target === event.currentTarget) close(); }} onWheel={event => event.preventDefault()}>
    <div ref={surface} role="menu" aria-label={menu.label} tabIndex={-1} className="sidebar-menu" style={{ left: menu.x, top: menu.y, width: menu.width }}
      aria-activedescendant={children && subSelected !== null ? `sidebar-menu-sub-${subSelected}` : selected === null ? undefined : `sidebar-menu-main-${selected}`}
      onKeyDown={event => {
        const key = event.key;
        if (['Escape', 'Tab'].includes(key)) { event.preventDefault(); event.stopPropagation(); close(); return; }
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) { event.preventDefault(); event.stopPropagation(); move(key === 'ArrowUp' ? -1 : 1, key === 'Home' ? 'first' : key === 'End' ? 'last' : undefined); return; }
        if (key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); setSubmenu(null); setSubSelected(null); return; }
        if (['ArrowRight', 'Enter', ' '].includes(key)) {
          event.preventDefault(); event.stopPropagation();
          if (children) {
            const index = subSelected ?? enabledMenuIndexes(children)[0];
            if (key !== 'ArrowRight' && index !== undefined) choose(children[index]!);
          } else {
            const index = selected ?? enabledMenuIndexes(menu.items)[0];
            if (index === undefined) return;
            const item = menu.items[index]!;
            if (item.children) { setSelected(index); setSubmenu(index); setSubSelected(enabledMenuIndexes(item.children)[0] ?? null); }
            else if (key !== 'ArrowRight') choose(item);
          }
        } else if (key.length === 1) {
          const index = (children ?? menu.items).findIndex(item => !item.disabled && item.label.toLowerCase().startsWith(key.toLowerCase()));
          if (index >= 0) { event.preventDefault(); event.stopPropagation(); if (children) setSubSelected(index); else setSelected(index); }
        }
      }}>
      {menu.caption && <div className="sidebar-menu-caption">{menu.caption.label}{menu.caption.onReset && <button aria-label="恢复默认设置" data-sidebar-tooltip="恢复默认设置" onClick={menu.caption.onReset}><Icon name="activity-restore" size={12} /></button>}</div>}
      {menu.items.map((item, index) => row(item, index))}
      {children && <div role="menu" aria-label={menu.items[submenu!]!.label} className="sidebar-menu sidebar-submenu"
        style={{ left: menu.x + menu.width + 5 + 180 <= innerWidth - 8 ? menu.width + 5 : -185,
          top: Math.max(8 - menu.y, Math.min(submenuTop, innerHeight - menu.y - submenuHeight - 8)), width: 180 }}>
        {children.map((item, index) => row(item, index, true))}
      </div>}
    </div>
  </div>;
}

function enabledMenuIndexes(items: MenuItem[]): number[] {
  return items.flatMap((item, index) => item.disabled ? [] : [index]);
}

function SidebarDialog({ label, className = '', children, onClose }: { label: string; className?: string; children: ReactNode; onClose(): void }) {
  const dialog = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    const element = dialog.current!;
    const input = element.querySelector<HTMLInputElement>('input');
    if (input) { input.focus(); input.select(); } else (element.querySelector<HTMLElement>('button:not(:disabled)') ?? element).focus();
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(); }
      if (event.key === 'Tab') {
        const elements = [...element.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]')]
          .filter(candidate => candidate.getClientRects().length > 0);
        const index = elements.indexOf(document.activeElement as HTMLElement);
        event.preventDefault(); event.stopPropagation();
        if (!elements.length) element.focus();
        else if (index === -1) (event.shiftKey ? elements.at(-1)! : elements[0]!).focus();
        else elements[(index + (event.shiftKey ? -1 : 1) + elements.length) % elements.length]!.focus();
      }
    }
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); if (previous.isConnected) previous.focus(); };
  }, []);
  return createPortal(<div className="sidebar-dialog-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={dialog} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} className={`sidebar-dialog ${className}`}>{children}</section>
  </div>, document.body);
}

function ProjectNameInput({ name, onSave, onCancel }: { name: string; onSave(name: string): void; onCancel(): void }) {
  const cancelled = useRef(false);
  return <input autoFocus aria-label="项目名称" defaultValue={name} onFocus={event => event.currentTarget.select()}
    onKeyDown={event => {
      if (isComposingEnter(event)) return;
      if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); event.currentTarget.blur(); }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelled.current = true; onCancel(); }
    }} onBlur={event => {
      if (cancelled.current) return;
      const value = event.currentTarget.value.trim();
      if (value) onSave(value); else onCancel();
    }} />;
}

function RenameChat({ session, onSave, onClose }: { session: SessionRecord; onSave(title: string): Promise<void>; onClose(): void }) {
  const [title, setTitle] = useState(session.title);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <form
    onKeyDownCapture={event => { if (isComposingEnter(event)) { event.preventDefault(); event.stopPropagation(); } }}
    onSubmit={async event => { event.preventDefault(); if (!title.trim()) return; setPending(true);
    try { const characters = Array.from(title.trim()); await onSave(characters.length > 60 ? `${characters.slice(0, 59).join('')}…` : title.trim()); } catch (cause) { setError(String(cause)); } finally { setPending(false); }
  }}><h2>重命名聊天</h2><p>保持简短且易于识别</p>
    <button type="button" className="sidebar-dialog-close" aria-label="关闭对话框" onClick={onClose}><Icon name="close-dialog" /></button>
    <input aria-label="聊天名称" value={title} onChange={event => setTitle(event.target.value)} disabled={pending} />
    {error && <div role="alert">{error}</div>}<div className="sidebar-dialog-actions"><button type="button" onClick={onClose}>取消</button><button className="primary" disabled={pending || !title.trim()}>保存</button></div>
  </form>;
}

function ProjectEditor({ dialog, chatCount, onClose, onSave, onConfirm, onPendingChange, onRemove }: {
  dialog: ProjectDialog; chatCount: number; onClose(): void;
  onSave(paths: string[], name: string, marker: SidebarProjectMarker): void;
  onConfirm(): Promise<void>; onPendingChange(pending: boolean): void; onRemove(): void;
}) {
  const [name, setName] = useState(dialog.kind === 'create' ? '' : dialog.project.name);
  const [sources, setSources] = useState(() => (dialog.kind === 'create' || !dialog.project.hasSources ? [] : [dialog.project.path, ...dialog.project.additionalPaths])
    .map((path, key) => ({ key, path })));
  const nextSourceKey = useRef(sources.length);
  const [marker, setMarker] = useState<SidebarProjectMarker>(dialog.kind === 'create'
    ? { icon: '', emoji: null, color: 0 } : dialog.project.marker);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [markerOpen, setMarkerOpen] = useState(false);
  const [deviceOpen, setDeviceOpen] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const markerTrigger = useRef<HTMLButtonElement>(null);
  const markerMenu = useRef<HTMLDivElement>(null);
  const deviceTrigger = useRef<HTMLButtonElement>(null);
  const deviceMenu = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error && !pending) nameInput.current?.focus(); }, [error, pending]);
  const confirmation = dialog.kind === 'remove' || dialog.kind === 'archive';
  const editing = dialog.kind === 'edit';
  const title = dialog.kind === 'create' ? '创建项目' : editing ? '编辑项目'
    : dialog.kind === 'remove' ? `移除 ${name}？` : `归档 ${chatCount} 个聊天？`;
  async function chooseSource() {
    if (pending) return;
    try {
      const directories = await window.echora.chooseDirectories();
      if (!directories.length) return;
      const additions = directories.map(path => ({ key: nextSourceKey.current++, path }));
      setSources(current => {
        const paths = new Set(current.map(source => source.path));
        return [...current, ...additions.filter(source => {
          if (paths.has(source.path)) return false;
          paths.add(source.path); return true;
        })];
      });
      setError(null);
    } catch (cause) { setError(String(cause)); }
  }
  function closeMarker() { setMarkerOpen(false); nameInput.current?.focus(); }
  return <form className={`project-editor ${editing ? 'project-editor-editing' : ''} ${confirmation ? 'project-editor-confirmation' : ''}`}
    onKeyDownCapture={event => { if (isComposingEnter(event)) { event.preventDefault(); event.stopPropagation(); } }}
    onMouseDownCapture={event => {
      const target = event.target as Node;
      if (markerOpen && !markerMenu.current!.contains(target) && !markerTrigger.current!.contains(target)) setMarkerOpen(false);
      if (deviceOpen && !deviceMenu.current!.contains(target) && !deviceTrigger.current!.contains(target)) setDeviceOpen(false);
    }} onKeyDown={event => {
      if (event.key !== 'Escape') return;
      if (markerOpen) { event.preventDefault(); event.stopPropagation(); closeMarker(); }
      else if (deviceOpen) { event.preventDefault(); event.stopPropagation(); setDeviceOpen(false); deviceTrigger.current?.focus(); }
    }} onSubmit={async event => {
      event.preventDefault();
      if (pending) return;
      if (confirmation) {
        setPending(true); onPendingChange(true); setError(null);
        try { await onConfirm(); } catch (cause) { setError(String(cause)); }
        finally { setPending(false); onPendingChange(false); }
        return;
      }
      if (editing && !name.trim()) return;
      setPending(true); onPendingChange(true); setError(null); setMarkerOpen(false); setDeviceOpen(false);
      try {
        const prepared = await window.echora.prepareProjectSources({
          name: name.trim(), paths: sources.map(source => source.path), createDefault: dialog.kind === 'create',
        });
        onSave(prepared.paths, prepared.name, marker);
      } catch (cause) { setError(String(cause)); }
      finally { setPending(false); onPendingChange(false); }
    }}>
    <h2>{title}</h2>
    <button type="button" className="sidebar-dialog-close" aria-label="关闭对话框" disabled={pending} onClick={onClose}><Icon name="close-dialog" /></button>
    {confirmation ? <p>{dialog.kind === 'remove'
      ? '这只会从应用中移除项目。电脑上的文件和现有聊天不会被删除。'
      : `这会归档 ${name} 中的聊天。你可以稍后在已归档聊天中找到它们`}</p> : <>
      <div className={`project-name-field ${error ? 'has-error' : ''}`}>
        <button type="button" ref={markerTrigger} className="project-marker-trigger" aria-label="更改项目标记" aria-haspopup="dialog" aria-expanded={markerOpen}
          style={projectMarkerStyle(marker)} disabled={pending} onClick={() => { setMarkerOpen(open => !open); setDeviceOpen(false); }}
          onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setMarkerOpen(true); setDeviceOpen(false); } }}>
          {marker.emoji || <Icon name={`project-marker-${marker.icon || 'folder'}`} />}
        </button>
        <input ref={nameInput} aria-label="项目名称" placeholder="项目名称" value={name} maxLength={200} disabled={pending}
          onChange={event => { setName(event.target.value); setError(null); }} />
      </div>
      <div className="project-sources-section"><div className="project-sources-label">源文件夹</div>
        <div className="project-sources-list">
          {sources.length ? <>
            {sources.map((source, index) => <div key={source.key} className="project-source-row" title={source.path}><Icon name="utility-folder" />
              <div className="project-source-text" data-name={source.path.split(/[\\/]/).filter(Boolean).at(-1)}>
                <input aria-label={index === 0 ? '项目目录' : `源文件夹路径 ${index + 1}`} value={source.path} disabled={pending}
                  onChange={event => { const path = event.target.value; setSources(current => current.map(item => item.key === source.key ? { ...item, path } : item)); setError(null); }} />
              </div>
              <button type="button" aria-label="移除文件夹" className="project-remove-source" disabled={pending}
                onClick={() => { setSources(current => current.filter(item => item.key !== source.key)); setError(null); }}><Icon name="close-dialog" /></button>
            </div>)}
            <button type="button" className="project-add-source-row" aria-label="添加文件夹" disabled={pending} onClick={() => void chooseSource()}><Icon name={editing ? 'project-add-folder' : 'add'} /><span>添加文件夹</span></button>
          </> : editing ? <button type="button" className="project-edit-empty-source" aria-label="选择源文件夹" disabled={pending} onClick={() => void chooseSource()}>
            <Icon name="project-add-folder" /><span>添加 Echora 可以读取和编辑的文件夹</span>
          </button> : <div className="project-empty-sources">
            <button type="button" ref={deviceTrigger} className="project-device-trigger" aria-label="项目所在设备" aria-expanded={deviceOpen} aria-haspopup="menu"
              disabled={pending} onClick={() => { setDeviceOpen(open => !open); setMarkerOpen(false); }}
              onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); setDeviceOpen(true); setMarkerOpen(false); } }}>
              <span>在此电脑上添加文件夹</span><Icon name="chevron-down" />
            </button>
            <button type="button" className="project-empty-add-source" aria-label="添加" disabled={pending} onClick={() => void chooseSource()}><Icon name="project-add-folder" /><span>添加</span></button>
          </div>}
        </div>
      </div>
    </>}
    {error && <div role="alert" className="project-editor-error">{error}</div>}
    <div className="sidebar-dialog-actions project-editor-actions">
      {editing && <><button type="button" className="project-remove-local" disabled={pending} onClick={onRemove}>移除本地项目</button><span className="flex-spacer" /></>}
      <button type="button" disabled={pending} onClick={onClose}>取消</button>
      <button className={confirmation ? 'project-confirm-action' : 'primary'} disabled={pending || (editing && !name.trim())}>
        {pending ? dialog.kind === 'archive' ? '正在归档…' : dialog.kind === 'remove' ? '正在移除…' : editing ? '正在保存…' : '正在创建项目…'
          : dialog.kind === 'create' ? '创建项目' : editing ? '保存' : dialog.kind === 'remove' ? '移除项目' : '全部归档'}
      </button>
    </div>
    {deviceOpen && <div ref={deviceMenu} className="project-device-menu" role="menu" aria-label="项目所在设备">
      <button type="button" aria-label="此电脑" onClick={() => { setDeviceOpen(false); deviceTrigger.current?.focus(); }}><Icon name="local" /><span>此电脑</span><Icon name="check" /></button>
    </div>}
    {markerOpen && <ProjectMarkerPicker menuRef={markerMenu} marker={marker} onColor={color => setMarker(current => ({ ...current, color }))}
      onSelect={next => { setMarker(next); closeMarker(); }} />}
  </form>;
}

const PROJECT_ICONS = [
  ['folder', '文件夹', 'Folder'], ['dollar', '美元', 'Dollar'], ['book', '书', 'Book'],
  ['graduation-cap', '毕业帽', 'Graduation cap'], ['pencil', '铅笔', 'Pencil'], ['writing', '写作', 'Writing'],
  ['code', '代码括号', 'Code brackets'], ['terminal', '终端', 'Terminal'], ['music', '音乐', 'Music'],
  ['popcorn', '爆米花', 'Popcorn'], ['custom', '自定义', 'Custom'], ['palette', '调色板', 'Palette'],
  ['stethoscope', '听诊器', 'Stethoscope'], ['health', '健康', 'Health'], ['lotus', '莲花', 'Lotus'],
  ['suitcase', '行李箱', 'Suitcase'], ['bar-chart', '条形图', 'Bar chart'], ['kettlebell', '壶铃', 'Kettlebell'],
  ['dumbbell', '哑铃', 'Dumbbell'], ['journal', '日志', 'Journal'], ['scales', '天平', 'Scales'],
  ['earth-spin', '地球旋转', 'Earth spin'], ['plane', '飞机', 'Plane'], ['globe', '地球仪', 'Globe'],
  ['wrench', '扳手', 'Wrench'], ['paw', '爪印', 'Paw'], ['flask', '烧瓶', 'Flask'],
  ['brain', '大脑', 'Brain'], ['heart', '心形', 'Heart'], ['plant', '植物', 'Plant'],
] as const;
const PROJECT_COLORS = ['默认', '红色', '橙色', '黄色', '绿色', '蓝色', '紫色', '粉色'];
const EMOJI_CATEGORIES = [
  ['推荐', 'Recommended'], ['笑脸与情绪', 'Smileys & Emotion'], ['人物与身体', 'People & Body'],
  ['动物与自然', 'Animals & Nature'], ['食物和饮料', 'Food & Drink'], ['旅行与地点', 'Travel & Places'],
  ['活动', 'Activities'], ['物品', 'Objects'], ['符号', 'Symbols'], ['旗帜', 'Flags'],
] as const;
const RECOMMENDED_EMOJI = ['😄', '👍', '❤️', '🎉', '🚀', '👀', '🙏', '🔥'];

function projectMarkerStyle(marker: SidebarProjectMarker): CSSProperties {
  if (marker.emoji) return {};
  if (!marker.icon) return { color: 'var(--ref-text-tertiary)' };
  return { color: `var(--project-marker-color-${Math.min(marker.color, 7)})` };
}

function ProjectMarkerPicker({ menuRef, marker, onColor, onSelect }: {
  menuRef: RefObject<HTMLDivElement | null>; marker: SidebarProjectMarker;
  onColor(color: number): void; onSelect(marker: SidebarProjectMarker): void;
}) {
  const [emoji, setEmoji] = useState(false);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => { search.current!.focus(); }, []);
  const normalized = query.trim().toLowerCase();
  const recommended = emojiCatalog.filter(item => RECOMMENDED_EMOJI.includes(item.emoji))
    .sort((left, right) => RECOMMENDED_EMOJI.indexOf(left.emoji) - RECOMMENDED_EMOJI.indexOf(right.emoji));
  const emojiChoices = [
    ...(!normalized && (category === null || category === 0) ? recommended : []),
    ...(category === 0 ? [] : emojiCatalog.filter(item => category === null || item.group === EMOJI_CATEGORIES[category]![1])),
  ].filter(item => !normalized || `${item.emoji} ${item.name} ${item.group}`.toLowerCase().includes(normalized));
  const choices: Array<{ marker: SidebarProjectMarker; label: string }> = emoji
    ? emojiChoices.map(item => ({ marker: { icon: '', emoji: item.emoji, color: 0 }, label: item.name }))
    : PROJECT_ICONS.filter(icon => !normalized || icon.join(' ').toLowerCase().includes(normalized))
      .map(([icon, label]) => ({ marker: { icon, emoji: null, color: marker.color }, label }));
  function resetSearch() { setQuery(''); setFocused(null); setCategory(null); grid.current!.scrollTop = 0; search.current!.focus(); }
  function navigate(key: string, current: number | null) {
    if (!choices.length) return false;
    const index = key === 'ArrowDown' ? current === null ? 0 : Math.min(current + 8, choices.length - 1)
      : key === 'ArrowUp' ? current === null ? choices.length - 1 : Math.max(0, current - 8)
      : key === 'ArrowLeft' && current !== null ? Math.max(0, current - 1)
      : key === 'ArrowRight' && current !== null ? Math.min(choices.length - 1, current + 1) : null;
    if (index === null) return false;
    setFocused(index); search.current!.focus();
    grid.current!.querySelector<HTMLElement>(`[data-choice-index="${index}"]`)!.scrollIntoView({ block: 'nearest' });
    return true;
  }
  return <div ref={menuRef} className={`project-marker-picker ${emoji ? 'emoji-picker' : ''}`} role="dialog" aria-label="项目标记">
    <div className="project-marker-tabs">
      {[{ value: true, label: '表情符号' }, { value: false, label: '图标' }].map(tab => <button type="button" key={tab.label} data-active={emoji === tab.value}
        onClick={() => { setEmoji(tab.value); resetSearch(); }}>{tab.label}</button>)}
    </div>
    <div className="project-marker-search"><input ref={search} aria-label={emoji ? '搜索表情符号' : '搜索图标'} placeholder={emoji ? '搜索表情符号' : '搜索图标'}
      value={query} onChange={event => { setQuery(event.target.value); setFocused(null); setCategory(null); grid.current!.scrollTop = 0; }}
      onKeyDown={event => {
        if (isComposingEnter(event)) return;
        if (navigate(event.key, focused)) { event.preventDefault(); event.stopPropagation(); }
        else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); const choice = choices[focused ?? 0]; if (choice) onSelect(choice.marker); }
      }} />
    </div>
    {emoji ? <div className="project-emoji-categories">{EMOJI_CATEGORIES.map(([label], index) => <button type="button" key={label} aria-label={label} data-active={category === index}
      onClick={() => { setCategory(index); setQuery(''); setFocused(null); grid.current!.scrollTop = 0; }}><Icon name={`project-marker-category-${index}`} /></button>)}</div>
      : <div className="project-marker-colors">{PROJECT_COLORS.map((label, color) => <button type="button" key={label} aria-label={`使用${label}`} data-active={marker.color === color}
        onClick={() => onColor(color)}><span style={{ color: `var(--project-marker-color-${color})` }} /></button>)}</div>}
    <div className="project-symbol-viewport" style={{ height: Math.min(Math.ceil(choices.length / 8) * 36, emoji ? 232 : 144) }} ref={grid}>
      <div className="project-symbol-grid">{choices.map((choice, index) => <button type="button" key={index} aria-label={choice.label} data-choice-index={index}
        data-active={focused === index} style={projectMarkerStyle(choice.marker)} onClick={() => onSelect(choice.marker)} onKeyDown={event => {
          if (navigate(event.key, index)) { event.preventDefault(); event.stopPropagation(); }
        }}>{choice.marker.emoji ? <span className="project-symbol-emoji">{choice.marker.emoji}</span> : <Icon name={`project-marker-${choice.marker.icon}`} size={20} />}</button>)}</div>
    </div>
  </div>;
}
