import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closePanelTab, loadPanelState, movePanelTab, newPanelTab, savePanelState } from '../renderer/panel-state.js';

const tab = (kind: Parameters<typeof newPanelTab>[0], id: string) => ({ ...newPanelTab(kind), id });
test('closing an active panel tab selects its right neighbor, then its left neighbor at the end', () => {
  const tabs = [tab('browser', 'a'), tab('files', 'b'), tab('terminal', 'c')];
  assert.equal(closePanelTab({ tabs, activeId: 'b' }, 'b').activeId, 'c');
  assert.equal(closePanelTab({ tabs, activeId: 'c' }, 'c').activeId, 'b');
  assert.equal(closePanelTab({ tabs, activeId: 'a' }, 'c').activeId, 'a');
  assert.deepEqual(closePanelTab({ tabs: [tabs[0]!], activeId: 'a' }, 'a'), { tabs: [], activeId: '' });
});
test('moving tabs preserves their active identity and per-chat storage preserves document paths', () => {
  const tabs = [tab('browser', 'a'), { ...tab('files', 'b'), path: 'src/main.ts' }, tab('terminal', 'c')];
  const state = movePanelTab({ tabs, activeId: 'b' }, 'c', 'a');
  assert.deepEqual(state.tabs.map(item => item.id), ['c', 'a', 'b']);
  assert.equal(state.activeId, 'b');
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  savePanelState(storage, 'chat-a', state);
  assert.deepEqual(loadPanelState(storage, 'chat-a'), state);
  assert.equal(loadPanelState(storage, 'chat-b').tabs[0]!.kind, 'browser');
});
test('storage rejects invalid tab identities and active selections at the boundary', () => {
  for (const raw of ['{', JSON.stringify({ version: 1, tabs: [tab('files', 'a')], activeId: 'missing' }),
    JSON.stringify({ version: 1, tabs: [tab('files', 'a'), tab('browser', 'a')], activeId: 'a' })]) {
    const restored = loadPanelState({ getItem: () => raw }, 'chat');
    assert.equal(restored.tabs.length, 1);
    assert.equal(restored.tabs[0]!.kind, 'browser');
  }
});
