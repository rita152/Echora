import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activateSidebarActivity, clearReadSidebarActivity, layoutSidebarActivity, refreshSidebarActivity, type ActivityCandidate } from '../renderer/sidebar-activity.js';
import { defaultSidebarPreferences } from '../renderer/sidebar-state.js';

const now = new Date(2026, 10, 18, 12).getTime();
const preferences = defaultSidebarPreferences().activity;
function candidate(id: string, attention: ActivityCandidate['attention'], ageDays = 0, pinned = false): ActivityCandidate {
  return { id, attention, pinned, created: now - ageDays * 86_400_000, recency: now - ageDays * 86_400_000 };
}

test('activity prioritizes unread before active and leaves recent idle chats grouped by local day', () => {
  const candidates = [candidate('active', 'active'), candidate('read', 'idle'), candidate('unread', 'unread', 1), candidate('old', 'idle', 7)];
  const activity = activateSidebarActivity(candidates, preferences, now);
  const layout = layoutSidebarActivity(activity, candidates, preferences, now);
  assert.deepEqual(layout.groups.map(group => [group.label, group.sessions]), [['优先级', ['unread', 'active']], ['今天', ['read']]]);
});

test('activity keeps read priority rows in place until cleared and freezes the day grouping', () => {
  let candidates = [candidate('unread', 'unread'), candidate('yesterday', 'idle', 1)];
  let activity = activateSidebarActivity(candidates, preferences, now);
  candidates = [candidate('unread', 'idle'), candidate('yesterday', 'idle')];
  activity = refreshSidebarActivity(activity, candidates, preferences, 'unread', now);
  assert.deepEqual(layoutSidebarActivity(activity, candidates, preferences, now).groups.map(group => [group.label, group.sessions]),
    [['优先级', ['unread']], ['昨天', ['yesterday']]]);
  activity = clearReadSidebarActivity(activity, candidates);
  const layout = layoutSidebarActivity(activity, candidates, preferences, now);
  assert.deepEqual(layout.groups[0]!.sessions, []);
  assert.deepEqual(layout.groups[1]!.sessions, ['unread']);
  assert.deepEqual(layout.groups[2]!.sessions, ['yesterday']);
});

test('new activity chats stay in priority while viewed and archived rows disappear', () => {
  const before = [candidate('previous', 'idle')];
  let activity = activateSidebarActivity(before, preferences, now);
  const candidates = [candidate('new', 'idle'), ...before];
  activity = refreshSidebarActivity(activity, candidates, preferences, 'new', now);
  assert.deepEqual(activity.priority, ['new']);
  activity = refreshSidebarActivity(activity, before, preferences, null, now);
  assert.deepEqual(activity.priority, []);
});

test('activity layout omits chats removed before the refresh effect runs', () => {
  const candidates = [candidate('removed', 'unread'), candidate('kept', 'idle')];
  const activity = activateSidebarActivity(candidates, preferences, now);
  const remaining = [candidates[1]!];
  let layout = layoutSidebarActivity(activity, remaining, preferences, now);
  assert.deepEqual(layout.groups.map(group => group.sessions), [[], ['kept']]);
  const refreshed = refreshSidebarActivity(activity, remaining, preferences, null, now);
  assert.deepEqual(refreshed.priority, []);
  assert.equal(refreshed.known.includes('removed'), false);
  assert.equal(Object.hasOwn(refreshed.frozen, 'removed'), false);
  layout = layoutSidebarActivity(refreshed, remaining, preferences, now);
  assert.deepEqual(layout.groups.map(group => group.sessions), [[], ['kept']]);
});

test('activity pinned display is exclusive and the row budget loads in groups of ten', () => {
  const candidates = [candidate('pinned', 'unread', 0, true), ...Array.from({ length: 14 }, (_, index) => candidate(`row${index}`, 'idle'))];
  const options = { ...preferences, showPinned: true };
  const activity = activateSidebarActivity(candidates, options, now);
  let layout = layoutSidebarActivity(activity, candidates, options, now);
  assert.deepEqual(layout.groups[0]!.sessions, []);
  assert.deepEqual(layout.groups[1]!.sessions, ['pinned']);
  assert.equal(layout.groups.reduce((sum, group) => sum + group.sessions.length, 0), 10);
  assert.equal(layout.more, true);
  layout = layoutSidebarActivity({ ...activity, visible: 20 }, candidates, options, now);
  assert.equal(layout.more, false);
  assert.equal(layout.groups.reduce((sum, group) => sum + group.sessions.length, 0), 15);
});
