import { z } from 'zod';
import type { SessionRecord } from '../src/domain.js';

export const SIDEBAR_STORAGE_KEY = 'echora.sidebar.v1';

const identifier = z.string().min(1);
const identifiers = z.array(identifier).refine(
  values => new Set(values).size === values.length,
  '侧边栏标识不能重复',
);

const projectMarkerSchema = z.object({
  icon: z.string(),
  emoji: z.string().min(1).nullable(),
  color: z.number().int().min(0),
}).strict();

const projectSchema = z.object({
  id: identifier,
  // Empty-source edits retain this identity path; it is not a current source when hasSources is false.
  path: identifier,
  hasSources: z.boolean().default(true),
  additionalPaths: identifiers.default([]),
  name: z.string().trim().min(1),
  collapsed: z.boolean(),
  marker: projectMarkerSchema,
}).strict().refine(project => project.id === project.path, '项目标识必须等于项目路径')
  .refine(project => !project.additionalPaths.includes(project.path), '主目录不能重复出现在其他源文件夹中')
  .refine(project => project.hasSources || project.additionalPaths.length === 0, '无源项目不能包含额外源文件夹');

const sectionItemSchema = z.object({ kind: z.enum(['project', 'thread']), id: identifier }).strict();
const sectionSchema = z.object({
  id: identifier,
  name: z.string().trim().min(1),
  collapsed: z.boolean(),
  items: z.array(sectionItemSchema),
}).strict();

export const sidebarPreferencesSchema = z.object({
  version: z.literal(1),
  projects: z.array(projectSchema),
  removedProjectIds: identifiers,
  projectsCollapsed: z.boolean(),
  recentCollapsed: z.boolean(),
  recentDirectory: identifier.nullable().default(null),
  pinnedCollapsed: z.boolean(),
  combined: z.boolean(),
  manualSort: z.boolean(),
  projectsHidden: z.boolean(),
  threadOrder: identifiers,
  projectOrder: identifiers,
  pinned: identifiers,
  pinnedProjects: identifiers,
  archived: identifiers,
  assignments: z.record(identifier, identifier.nullable()),
  sections: z.array(sectionSchema).default([]),
  unread: identifiers.default([]),
  activity: z.object({ showPriority: z.boolean(), showPinned: z.boolean(), showScheduled: z.boolean() }).strict()
    .default({ showPriority: true, showPinned: false, showScheduled: false }),
}).strict().superRefine((preferences, context) => {
  const projectIds = new Set(preferences.projects.map(project => project.id));
  if (projectIds.size !== preferences.projects.length) {
    context.addIssue({ code: 'custom', path: ['projects'], message: '项目路径不能重复' });
  }
  for (const id of preferences.removedProjectIds) {
    if (projectIds.has(id)) {
      context.addIssue({ code: 'custom', path: ['removedProjectIds'], message: '已移除的项目不能同时存在' });
    }
  }
  for (const id of preferences.pinnedProjects) {
    if (!projectIds.has(id)) {
      context.addIssue({ code: 'custom', path: ['pinnedProjects'], message: '置顶项目必须存在' });
    }
  }
  for (const [id, projectId] of Object.entries(preferences.assignments)) {
    if (projectId !== null && !projectIds.has(projectId)) {
      context.addIssue({ code: 'custom', path: ['assignments', id], message: '会话所属项目必须存在' });
    }
  }
  const sectionIds = new Set<string>();
  const sectionItems = new Set<string>();
  for (const section of preferences.sections) {
    if (sectionIds.has(section.id)) context.addIssue({ code: 'custom', path: ['sections'], message: '分区标识不能重复' });
    sectionIds.add(section.id);
    for (const item of section.items) {
      const key = `${item.kind}:${item.id}`;
      if (sectionItems.has(key)) context.addIssue({ code: 'custom', path: ['sections'], message: '聊天或项目只能属于一个分区' });
      sectionItems.add(key);
      if (item.kind === 'project' && !projectIds.has(item.id)) context.addIssue({ code: 'custom', path: ['sections'], message: '分区项目必须存在' });
      if ((item.kind === 'project' ? preferences.pinnedProjects : preferences.pinned).includes(item.id)) {
        context.addIssue({ code: 'custom', path: ['sections'], message: '置顶项目或聊天不能同时属于自定义分区' });
      }
    }
  }
});

export type SidebarProjectMarker = z.infer<typeof projectMarkerSchema>;
export type SidebarProject = z.infer<typeof projectSchema>;
export type SidebarPreferences = z.infer<typeof sidebarPreferencesSchema>;
export type SidebarProjectGroup = SidebarProject & { sessions: SessionRecord[] };
export type SidebarSection = z.infer<typeof sectionSchema>;
export type SidebarSectionItem = z.infer<typeof sectionItemSchema>;

export interface SidebarProjection {
  projects: SidebarProjectGroup[];
  pinnedProjects: SidebarProjectGroup[];
  recent: SessionRecord[];
  unsectionedChats: SessionRecord[];
  pinned: SessionRecord[];
  archived: SessionRecord[];
  projectBySession: Map<string, SidebarProject | null>;
  sections: Array<SidebarSection & { projects: SidebarProjectGroup[]; sessions: SessionRecord[] }>;
}

export interface SidebarPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function defaultSidebarPreferences(): SidebarPreferences {
  return {
    version: 1,
    projects: [],
    removedProjectIds: [],
    projectsCollapsed: false,
    recentCollapsed: false,
    recentDirectory: null,
    pinnedCollapsed: false,
    combined: false,
    manualSort: false,
    projectsHidden: false,
    threadOrder: [],
    projectOrder: [],
    pinned: [],
    pinnedProjects: [],
    archived: [],
    assignments: {},
    sections: [],
    unread: [],
    activity: { showPriority: true, showPinned: false, showScheduled: false },
  };
}

export function loadSidebarPreferences(storage: Pick<SidebarPreferenceStorage, 'getItem'>): SidebarPreferences {
  const saved = storage.getItem(SIDEBAR_STORAGE_KEY);
  if (saved === null) return defaultSidebarPreferences();
  return sidebarPreferencesSchema.parse(JSON.parse(saved));
}

export function saveSidebarPreferences(
  storage: Pick<SidebarPreferenceStorage, 'setItem'>,
  preferences: SidebarPreferences,
): void {
  storage.setItem(SIDEBAR_STORAGE_KEY, JSON.stringify(preferences));
}

function newProject(path: string, name: string, additionalPaths: readonly string[] = []): SidebarProject {
  return { id: path, path, hasSources: true, additionalPaths: [...additionalPaths], name, collapsed: false, marker: { icon: '', emoji: null, color: 0 } };
}

export function sidebarProjectName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function sidebarProjectForPath(projects: readonly SidebarProject[], cwd: string): SidebarProject | null {
  let selected: SidebarProject | null = null;
  let selectedDepth = -1;
  for (const project of projects) {
    if (!project.hasSources) continue;
    for (const path of [project.path, ...project.additionalPaths]) {
      const root = path.replace(/\/+$/, '');
      if (cwd !== path && !cwd.startsWith(`${root}/`)) continue;
      const depth = root.split('/').filter(Boolean).length;
      if (depth > selectedDepth) { selected = project; selectedDepth = depth; }
    }
  }
  return selected;
}

/** Older desktops inferred projects from sessions. A removed project stays removed after refresh. */
export function reconcileSidebarProjects(
  preferences: SidebarPreferences,
  sessions: readonly SessionRecord[],
): SidebarPreferences {
  const known = new Set([...preferences.projects.map(project => project.id), ...preferences.removedProjectIds]);
  const additions: SidebarProject[] = [];
  const assignments = { ...preferences.assignments };
  let assigned = false;
  for (const session of sessions) {
    if (session.kind !== 'orchestrator' || Object.hasOwn(assignments, session.id)) continue;
    const containing = sidebarProjectForPath([...preferences.projects, ...additions], session.cwd);
    if (containing) { assignments[session.id] = containing.id; assigned = true; continue; }
    if (!known.has(session.cwd)) {
      known.add(session.cwd);
      additions.push(newProject(session.cwd, sidebarProjectName(session.cwd)));
      assignments[session.id] = session.cwd;
    } else {
      assignments[session.id] = null;
    }
    assigned = true;
  }
  if (!additions.length && !assigned) return preferences;
  return {
    ...preferences,
    projects: [...preferences.projects, ...additions],
    projectOrder: [...preferences.projectOrder, ...additions.map(project => project.id)],
    assignments,
  };
}

export function addSidebarProject(
  preferences: SidebarPreferences,
  path: string,
  name = sidebarProjectName(path),
  additionalPaths: readonly string[] = [],
): SidebarPreferences {
  const project = projectSchema.parse(newProject(path, name, additionalPaths));
  if (preferences.projects.some(existing => existing.id === path)) return preferences;
  return {
    ...preferences,
    projects: [...preferences.projects, project],
    projectOrder: [...preferences.projectOrder.filter(id => id !== path), path],
    removedProjectIds: preferences.removedProjectIds.filter(id => id !== path),
  };
}

/** Removing a project clears its chat assignments. */
export function removeSidebarProject(preferences: SidebarPreferences, id: string): SidebarPreferences {
  if (!preferences.projects.some(project => project.id === id)) return preferences;
  return {
    ...preferences,
    projects: preferences.projects.filter(project => project.id !== id),
    removedProjectIds: [...preferences.removedProjectIds, id],
    projectOrder: preferences.projectOrder.filter(projectId => projectId !== id),
    pinnedProjects: preferences.pinnedProjects.filter(projectId => projectId !== id),
    sections: preferences.sections.map(section => ({ ...section, items: section.items.filter(item => item.kind !== 'project' || item.id !== id) })),
    assignments: Object.fromEntries(Object.entries(preferences.assignments).map(([sessionId, projectId]) =>
      [sessionId, projectId === id ? null : projectId])),
  };
}

export function assignSidebarSession(
  preferences: SidebarPreferences,
  sessionId: string,
  projectId: string | null,
): SidebarPreferences {
  return { ...preferences, assignments: { ...preferences.assignments, [sessionId]: projectId } };
}

function orderSessions(sessions: readonly SessionRecord[], preferences: SidebarPreferences): SessionRecord[] {
  const rows = [...sessions].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  if (!preferences.manualSort) return rows;
  const positions = new Map(preferences.threadOrder.map((id, index) => [id, index + 1]));
  // A newly created chat precedes the stored order, matching the native sidebar.
  return rows.sort((left, right) => (positions.get(left.id) ?? 0) - (positions.get(right.id) ?? 0));
}

export function orderSidebarProjects<T extends { id: string }>(
  projects: readonly T[],
  order: readonly string[],
): T[] {
  const positions = new Map(order.map((id, index) => [id, index]));
  return [...projects].sort((left, right) =>
    (positions.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (positions.get(right.id) ?? Number.MAX_SAFE_INTEGER));
}

export function deriveSidebar(
  sessions: readonly SessionRecord[],
  preferences: SidebarPreferences,
): SidebarProjection {
  const reconciled = reconcileSidebarProjects(preferences, sessions);
  const projectsById = new Map(reconciled.projects.map(project => [project.id, project]));
  const projectBySession = new Map<string, SidebarProject | null>();
  const roots = sessions.filter(session => session.kind === 'orchestrator');
  for (const session of roots) {
    const projectId = reconciled.assignments[session.id];
    projectBySession.set(session.id, projectId ? projectsById.get(projectId)! : null);
  }
  const archivedIds = new Set(reconciled.archived);
  const pinnedIds = new Set(reconciled.pinned);
  const sectionThreadIds = new Set(reconciled.sections.flatMap(section => section.items.filter(item => item.kind === 'thread').map(item => item.id)));
  const sectionProjectIds = new Set(reconciled.sections.flatMap(section => section.items.filter(item => item.kind === 'project').map(item => item.id)));
  const ordered = orderSessions(roots, reconciled);
  const unsectionedChats = ordered.filter(session => !archivedIds.has(session.id) && !pinnedIds.has(session.id) && !sectionThreadIds.has(session.id));
  const pinnedPositions = new Map(reconciled.pinned.map((id, index) => [id, index]));
  const pinned = ordered.filter(session => !archivedIds.has(session.id) && pinnedIds.has(session.id))
    .sort((left, right) => pinnedPositions.get(left.id)! - pinnedPositions.get(right.id)!);
  const chatsByProject = new Map<string, SessionRecord[]>();
  for (const session of unsectionedChats) {
    const project = projectBySession.get(session.id);
    if (!project) continue;
    const projectChats = chatsByProject.get(project.id);
    if (projectChats) projectChats.push(session);
    else chatsByProject.set(project.id, [session]);
  }
  const groups = orderSidebarProjects(
    reconciled.projects.map(project => ({
      ...project,
      sessions: chatsByProject.get(project.id) ?? [],
    })),
    reconciled.projectOrder,
  );
  const groupsById = new Map(groups.map(project => [project.id, project]));
  const orderedById = new Map(ordered.map(session => [session.id, session]));
  const pinnedProjectIds = new Set(reconciled.pinnedProjects);
  const pinnedProjectPositions = new Map(reconciled.pinnedProjects.map((id, index) => [id, index]));
  return {
    projects: groups.filter(project => !pinnedProjectIds.has(project.id) && !sectionProjectIds.has(project.id)),
    pinnedProjects: groups.filter(project => pinnedProjectIds.has(project.id)).sort((left, right) =>
      pinnedProjectPositions.get(left.id)! - pinnedProjectPositions.get(right.id)!),
    recent: unsectionedChats.filter(session => projectBySession.get(session.id) === null),
    unsectionedChats,
    pinned,
    archived: ordered.filter(session => archivedIds.has(session.id)),
    projectBySession,
    sections: reconciled.sections.map(section => ({
      ...section,
      projects: section.items.flatMap(item => item.kind === 'project'
        ? [groupsById.get(item.id)].filter((project): project is SidebarProjectGroup => project !== undefined)
        : []),
      sessions: section.items.flatMap(item => {
        if (item.kind !== 'thread') return [];
        const session = orderedById.get(item.id);
        return session && !archivedIds.has(item.id) && !pinnedIds.has(item.id) ? [session] : [];
      }),
    })),
  };
}

export function moveSidebarItem(preferences: SidebarPreferences, item: SidebarSectionItem, sectionId: string | null): SidebarPreferences {
  if (sectionId !== null && !preferences.sections.some(section => section.id === sectionId)) throw new Error('分区不存在');
  return {
    ...preferences,
    pinned: item.kind === 'thread' ? preferences.pinned.filter(id => id !== item.id) : preferences.pinned,
    pinnedProjects: item.kind === 'project' ? preferences.pinnedProjects.filter(id => id !== item.id) : preferences.pinnedProjects,
    sections: preferences.sections.map(section => ({
      ...section,
      items: [...section.items.filter(existing => existing.kind !== item.kind || existing.id !== item.id), ...(section.id === sectionId ? [item] : [])],
    })),
  };
}

export function pinSidebarItem(preferences: SidebarPreferences, item: SidebarSectionItem): SidebarPreferences {
  const key = item.kind === 'project' ? 'pinnedProjects' : 'pinned';
  const pinned = preferences[key].includes(item.id);
  const next = pinned ? preferences : moveSidebarItem(preferences, item, null);
  return { ...next, [key]: pinned ? preferences[key].filter(id => id !== item.id) : [...next[key], item.id],
    ...(item.kind === 'project' && !pinned ? { pinnedCollapsed: false } : {}) };
}

export function forgetSidebarSession(preferences: SidebarPreferences, id: string): SidebarPreferences {
  const { [id]: removed, ...assignments } = preferences.assignments;
  return { ...preferences, assignments, pinned: preferences.pinned.filter(value => value !== id),
    archived: preferences.archived.filter(value => value !== id), unread: preferences.unread.filter(value => value !== id),
    threadOrder: preferences.threadOrder.filter(value => value !== id),
    sections: preferences.sections.map(section => ({ ...section, items: section.items.filter(item => item.kind !== 'thread' || item.id !== id) })) };
}

function reorderIdentifiers(order: readonly string[], id: string, target: string, after: boolean): string[] | null {
  if (id === target || !order.includes(id) || !order.includes(target)) return null;
  const next = order.filter(existing => existing !== id);
  next.splice(next.indexOf(target) + Number(after), 0, id);
  return next;
}

export function reorderSidebarThread(
  preferences: SidebarPreferences,
  sessions: readonly SessionRecord[],
  id: string,
  target: string,
  after: boolean,
): SidebarPreferences {
  if (!preferences.manualSort) return preferences;
  const view = deriveSidebar(sessions, preferences);
  const project = view.projectBySession.get(id);
  const group = view.unsectionedChats.filter(session => preferences.combined || view.projectBySession.get(session.id) === project);
  const groupIds = group.map(session => session.id);
  const reordered = reorderIdentifiers(groupIds, id, target, after);
  if (!reordered) return preferences;

  const groupSet = new Set(groupIds);
  const ordered = orderSessions(sessions.filter(session => session.kind === 'orchestrator'), preferences);
  let index = 0;
  const threadOrder = ordered.map(session => groupSet.has(session.id) ? reordered[index++]! : session.id);
  return { ...preferences, threadOrder };
}

export function reorderSidebarProject(
  preferences: SidebarPreferences,
  id: string,
  target: string,
  after: boolean,
): SidebarPreferences {
  const order = [...preferences.projectOrder];
  for (const project of preferences.projects) if (!order.includes(project.id)) order.push(project.id);
  const reordered = reorderIdentifiers(order, id, target, after);
  return reordered ? { ...preferences, projectOrder: reordered } : preferences;
}
