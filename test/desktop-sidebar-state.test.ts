import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionRecord } from '../src/domain.js';
import {
  SIDEBAR_STORAGE_KEY,
  addSidebarProject,
  assignSidebarSession,
  defaultSidebarPreferences,
  deriveSidebar,
  loadSidebarPreferences,
  moveSidebarItem,
  pinSidebarItem,
  forgetSidebarSession,
  reconcileSidebarProjects,
  removeSidebarProject,
  reorderSidebarProject,
  reorderSidebarThread,
  saveSidebarPreferences,
  type SidebarPreferences,
} from '../renderer/sidebar-state.js';

function session(id: string, cwd: string, day: number, kind: SessionRecord['kind'] = 'orchestrator'): SessionRecord {
  const timestamp = `2026-11-${String(day).padStart(2, '0')}T00:00:00.000Z`;
  return {
    id, cwd, kind, title: `Chat ${id}`, parentSessionId: null, sessionFile: null, model: null,
    modelOverride: null, thinkingLevel: 'off',
    createdAt: timestamp, updatedAt: timestamp,
  };
}

test('existing main sessions keep their inferred projects and appear once in the sidebar', () => {
  const sessions = [
    session('old', '/projects/Echora', 10), session('new', '/projects/Echora', 18),
    session('other', '/projects/Other', 17), session('side', '/projects/Side', 18, 'side_chat'),
    session('worker', '/projects/Worker', 18, 'worker'),
  ];
  const preferences = reconcileSidebarProjects(defaultSidebarPreferences(), sessions);
  const sidebar = deriveSidebar(sessions, preferences);
  assert.deepEqual(sidebar.projects.map(project => project.name), ['Echora', 'Other']);
  assert.deepEqual(sidebar.projects[0]!.sessions.map(row => row.id), ['new', 'old']);
  assert.deepEqual(sidebar.recent, []);
  assert.deepEqual(sidebar.unsectionedChats.map(row => row.id), ['new', 'other', 'old']);
  assert.equal(reconcileSidebarProjects(preferences, sessions), preferences);
  assert.equal(sidebar.projectBySession.has('side'), false);
});

test('removing and adding the same project never loses or silently reassigns its old conversations', () => {
  const sessions = [session('old', '/projects/Echora', 10), session('moved', '/projects/Other', 18)];
  let preferences = reconcileSidebarProjects(defaultSidebarPreferences(), sessions);
  preferences = assignSidebarSession(preferences, 'moved', '/projects/Echora');
  preferences = { ...preferences, pinnedProjects: ['/projects/Echora'] };
  preferences = removeSidebarProject(preferences, '/projects/Echora');
  const refreshed = reconcileSidebarProjects(preferences, sessions);
  assert.equal(refreshed, preferences);
  assert.deepEqual(refreshed.pinnedProjects, []);
  assert.equal(refreshed.assignments.old, null);
  assert.equal(refreshed.assignments.moved, null);
  assert.deepEqual(deriveSidebar(sessions, refreshed).recent.map(row => row.id), ['moved', 'old']);
  preferences = addSidebarProject(refreshed, '/projects/Echora', 'Echora again');
  const sidebar = deriveSidebar(sessions, preferences);
  assert.equal(sidebar.projects.find(project => project.path === '/projects/Echora')!.sessions.length, 0);
  assert.equal(sidebar.projectBySession.get('old'), null);
  assert.equal(sidebar.projectBySession.get('moved'), null);
});

test('a new projectless conversation stays projectless while a project can exist without conversations', () => {
  const sessions = [session('projectless', '/projects/Scratch', 18)];
  let preferences = assignSidebarSession(defaultSidebarPreferences(), 'projectless', null);
  preferences = { ...addSidebarProject(preferences, '/projects/Scratch'), recentDirectory: '/projects/Scratch' };
  const reconciled = reconcileSidebarProjects(preferences, sessions);
  assert.equal(reconciled, preferences);
  const persisted = loadSidebarPreferences({ getItem: () => JSON.stringify(reconciled) });
  assert.equal(persisted.recentDirectory, '/projects/Scratch');
  const sidebar = deriveSidebar(sessions, persisted);
  assert.deepEqual(sidebar.projects.map(project => [project.name, project.sessions.length]), [['Scratch', 0]]);
  assert.equal(sidebar.projectBySession.get('projectless'), null);
  assert.deepEqual(sidebar.recent.map(row => row.id), ['projectless']);
});

test('multiple roots resolve to one project and v1 data migrates missing additional paths explicitly', () => {
  const { recentDirectory, ...legacy } = defaultSidebarPreferences();
  const storage = { getItem: () => JSON.stringify({
    ...legacy,
    projects: [{ id: '/projects/Legacy', path: '/projects/Legacy', name: 'Legacy', collapsed: false, marker: { icon: 'folder', emoji: null, color: 0 } }],
  }) };
  const migrated = loadSidebarPreferences(storage);
  assert.deepEqual(migrated.projects[0]!.additionalPaths, []);
  assert.equal(migrated.projects[0]!.hasSources, true);
  assert.equal(migrated.recentDirectory, null);
  const preferences = addSidebarProject(migrated, '/projects/Main', 'Workspace', ['/projects/Additional']);
  const sessions = [session('source', '/projects/Additional', 18), session('nested', '/projects/Additional/src', 17), session('prefix', '/projects/AdditionalElse', 16)];
  const reconciled = reconcileSidebarProjects(preferences, sessions);
  const sidebar = deriveSidebar(sessions, reconciled);
  assert.equal(sidebar.projectBySession.get('source')!.id, '/projects/Main');
  assert.equal(sidebar.projectBySession.get('nested')!.id, '/projects/Main');
  assert.equal(sidebar.projectBySession.get('prefix')!.id, '/projects/AdditionalElse');
  assert.deepEqual(sidebar.projects.find(project => project.id === '/projects/Main')!.sessions.map(row => row.id), ['source', 'nested']);
});

test('an empty-source project retains explicit chat membership without claiming its historical directory', () => {
  const existing = session('existing', '/projects/OldSource', 17);
  let preferences = reconcileSidebarProjects(defaultSidebarPreferences(), [existing]);
  preferences = { ...preferences, projects: preferences.projects.map(project => ({ ...project, hasSources: false, additionalPaths: [] })) };
  const newcomer = session('new', '/projects/OldSource', 18);
  const sidebar = deriveSidebar([existing, newcomer], preferences);
  assert.equal(sidebar.projectBySession.get('existing')!.id, '/projects/OldSource');
  assert.equal(sidebar.projectBySession.get('new'), null);
  assert.deepEqual(sidebar.projects[0]!.sessions.map(row => row.id), ['existing']);
});

test('pinning moves rows into Pinned and archive wins over every visible placement', () => {
  const sessions = [session('one', '/projects/One', 18), session('two', '/projects/Two', 17), session('three', '/projects/One', 16)];
  const preferences = {
    ...reconcileSidebarProjects(defaultSidebarPreferences(), sessions),
    pinned: ['three', 'two'], pinnedProjects: ['/projects/One'], archived: ['two'],
  };
  const sidebar = deriveSidebar(sessions, preferences);
  assert.deepEqual(sidebar.projects.map(project => project.id), ['/projects/Two']);
  assert.deepEqual(sidebar.pinnedProjects.map(project => project.id), ['/projects/One']);
  assert.deepEqual(sidebar.pinnedProjects[0]!.sessions.map(row => row.id), ['one']);
  assert.deepEqual(sidebar.recent, []);
  assert.deepEqual(sidebar.pinned.map(row => row.id), ['three']);
  assert.deepEqual(sidebar.archived.map(row => row.id), ['two']);
});

test('manual order survives activity changes in Recents and within each project', () => {
  const sessions = [
    session('one', '/projects/One', 18), session('two', '/projects/Two', 17), session('three', '/projects/One', 16),
    session('four', '/projects/One', 15), session('five', '/projects/One', 14),
  ];
  let preferences = reconcileSidebarProjects(defaultSidebarPreferences(), sessions);
  preferences = assignSidebarSession(assignSidebarSession(preferences, 'four', null), 'five', null);
  assert.equal(reorderSidebarThread(preferences, sessions, 'three', 'one', false), preferences);
  preferences = { ...preferences, manualSort: true, threadOrder: ['one', 'two', 'three', 'four', 'five'] };
  assert.equal(reorderSidebarThread(preferences, sessions, 'two', 'one', false), preferences);
  preferences = reorderSidebarThread(preferences, sessions, 'three', 'one', false);
  preferences = reorderSidebarThread(preferences, sessions, 'five', 'four', false);
  assert.deepEqual(preferences.threadOrder, ['three', 'two', 'one', 'five', 'four']);
  const changed = sessions.map(row => row.id === 'four' ? { ...row, updatedAt: '2026-11-20T00:00:00.000Z' } : row);
  let view = deriveSidebar(changed, preferences);
  assert.deepEqual(view.projects[0]!.sessions.map(row => row.id), ['three', 'one']);
  assert.deepEqual(view.recent.map(row => row.id), ['five', 'four']);
  view = deriveSidebar([...changed, session('new', '/projects/One', 21)], assignSidebarSession(preferences, 'new', null));
  assert.deepEqual(view.recent.map(row => row.id), ['new', 'five', 'four']);
  const combined = reorderSidebarThread({ ...preferences, combined: true }, sessions, 'two', 'four', true);
  assert.deepEqual(combined.threadOrder, ['three', 'one', 'five', 'four', 'two']);
  preferences = reorderSidebarProject(preferences, '/projects/Two', '/projects/One', false);
  assert.deepEqual(deriveSidebar(sessions, preferences).projects.map(project => project.id), ['/projects/Two', '/projects/One']);
  assert.equal(reorderSidebarThread(preferences, sessions, 'missing', 'one', false), preferences);
});

test('persistence validates external data and reports corruption instead of resetting it', () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem(key: string) { return entries.get(key) ?? null; },
    setItem(key: string, value: string) { entries.set(key, value); },
  };
  assert.deepEqual(loadSidebarPreferences(storage), defaultSidebarPreferences());
  const preferences = addSidebarProject(defaultSidebarPreferences(), '/projects/Echora');
  saveSidebarPreferences(storage, preferences);
  assert.deepEqual(loadSidebarPreferences(storage), preferences);
  entries.set(SIDEBAR_STORAGE_KEY, '{broken');
  assert.throws(() => loadSidebarPreferences(storage), SyntaxError);
  entries.set(SIDEBAR_STORAGE_KEY, JSON.stringify({ ...preferences, projects: [...preferences.projects, ...preferences.projects] }));
  assert.throws(() => loadSidebarPreferences(storage), /项目路径不能重复/);
  entries.set(SIDEBAR_STORAGE_KEY, JSON.stringify({ ...preferences, assignments: { chat: '/missing' } }));
  assert.throws(() => loadSidebarPreferences(storage), /会话所属项目必须存在/);
  assert.throws(() => addSidebarProject(preferences, '', 'Empty path'));
});

test('custom sections and Pinned are exclusive and preserve project chat membership', () => {
  const sessions = [session('one', '/projects/One', 18), session('two', '/projects/One', 17), session('three', '/projects/Two', 16)];
  let preferences: SidebarPreferences = { ...reconcileSidebarProjects(defaultSidebarPreferences(), sessions),
    sections: [{ id: 'work', name: 'Work', collapsed: false, items: [] }] };
  preferences = moveSidebarItem(preferences, { kind: 'thread', id: 'one' }, 'work');
  preferences = moveSidebarItem(preferences, { kind: 'project', id: '/projects/One' }, 'work');
  let sidebar = deriveSidebar(sessions, preferences);
  assert.deepEqual(sidebar.sections[0]!.sessions.map(row => row.id), ['one']);
  assert.deepEqual(sidebar.sections[0]!.projects[0]!.sessions.map(row => row.id), ['two']);
  assert.deepEqual(sidebar.projects.map(row => row.id), ['/projects/Two']);
  assert.deepEqual(sidebar.recent, []);
  preferences = pinSidebarItem(preferences, { kind: 'thread', id: 'one' });
  preferences = pinSidebarItem(preferences, { kind: 'project', id: '/projects/One' });
  sidebar = deriveSidebar(sessions, preferences);
  assert.deepEqual(sidebar.sections[0]!.items, []);
  assert.deepEqual(sidebar.pinned.map(row => row.id), ['one']);
  assert.deepEqual(sidebar.pinnedProjects.map(row => row.id), ['/projects/One']);
  assert.equal(preferences.pinnedCollapsed, false);
  preferences = moveSidebarItem(preferences, { kind: 'thread', id: 'one' }, 'work');
  assert.deepEqual(preferences.pinned, []);
  assert.equal(deriveSidebar(sessions, preferences).projectBySession.get('one')!.id, '/projects/One');
  preferences = moveSidebarItem(preferences, { kind: 'thread', id: 'one' }, null);
  assert.deepEqual(deriveSidebar(sessions, preferences).pinnedProjects[0]!.sessions.map(row => row.id), ['one', 'two']);
});

test('project removal and chat deletion remove section references without deleting other items', () => {
  const sessions = [session('one', '/projects/One', 18), session('two', '/projects/One', 17)];
  let preferences: SidebarPreferences = { ...reconcileSidebarProjects(defaultSidebarPreferences(), sessions),
    sections: [{ id: 'work', name: 'Work', collapsed: false, items: [] }], unread: ['one', 'two'] };
  preferences = moveSidebarItem(preferences, { kind: 'thread', id: 'one' }, 'work');
  preferences = moveSidebarItem(preferences, { kind: 'project', id: '/projects/One' }, 'work');
  preferences = removeSidebarProject(preferences, '/projects/One');
  assert.deepEqual(preferences.sections[0]!.items, [{ kind: 'thread', id: 'one' }]);
  assert.equal(preferences.assignments.two, null);
  preferences = forgetSidebarSession(preferences, 'one');
  assert.deepEqual(preferences.sections[0]!.items, []);
  assert.deepEqual(preferences.unread, ['two']);
  assert.equal(Object.hasOwn(preferences.assignments, 'one'), false);
});
