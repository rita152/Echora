import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  CustomExtensionItem,
  CustomMcpServerItem,
  CustomPromptTemplateItem,
  CustomSkillItem,
} from '../src/domain.js';
import {
  MCP_SYNC_TARGET_HARNESSES,
  customExtensionKindLabel,
  defaultMcpSyncTargets,
  defaultSkillSyncTargets,
  filterCustomExtensions,
  filterCustomMcpServers,
  filterCustomSkills,
  filterCustomTemplates,
  isExtensionMutable,
  isMcpServerMutable,
  isMcpServerRemovable,
  isMcpServerSyncable,
  isSkillToggleable,
  matchesCustomHarnessFilter,
  mcpServerKey,
  resolveSkillSubmitSyncTargets,
} from '../renderer/custom-model.js';

function makeSkill(overrides: Partial<CustomSkillItem> = {}): CustomSkillItem {
  return {
    id: 'skill-1',
    name: 'review',
    description: 'Code review checklist',
    filePath: '/repo/.pi/skills/review/SKILL.md',
    baseDir: '/repo/.pi/skills/review',
    scope: 'project',
    origin: 'local',
    source: 'local',
    enabled: true,
    active: true,
    disableModelInvocation: false,
    editable: true,
    removable: true,
    updatable: false,
    updatedAt: null,
    ...overrides,
  };
}

function makeMcp(overrides: Partial<CustomMcpServerItem> = {}): CustomMcpServerItem {
  return {
    name: 'github',
    scope: 'global',
    enabled: true,
    transport: 'stdio',
    exposure: 'direct',
    description: null,
    timeout: null,
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    cwd: null,
    env: [],
    url: null,
    headers: [],
    configPath: '/home/.pi/agent/mcp.json',
    hasProjectOverride: false,
    status: 'unknown',
    tools: [],
    lastCheckedAt: null,
    lastError: null,
    latencyMs: null,
    serverVersion: null,
    instructions: null,
    hasResources: false,
    ...overrides,
  };
}

function makeExt(overrides: Partial<CustomExtensionItem> = {}): CustomExtensionItem {
  return {
    id: 'ext-1',
    name: 'my-plugin',
    description: 'Plugin description',
    kind: 'local',
    scope: 'global',
    source: '/tmp/plugin',
    path: '/tmp/plugin',
    enabled: true,
    active: true,
    version: null,
    removable: true,
    updatable: false,
    packageSource: null,
    tools: [],
    commands: [],
    loadError: null,
    ...overrides,
  };
}

test('matchesCustomHarnessFilter and client-side filters cover universal, synced, and native resources', () => {
  assert.equal(matchesCustomHarnessFilter('codex', undefined, 'all'), true);
  assert.equal(matchesCustomHarnessFilter('universal', undefined, 'universal'), true);
  assert.equal(matchesCustomHarnessFilter('pi', ['codex', 'claude-code'], 'universal'), true);
  assert.equal(matchesCustomHarnessFilter('pi', ['codex'], 'codex'), true);
  assert.equal(matchesCustomHarnessFilter('pi', undefined, 'codex'), false);

  const skills = [
    makeSkill({ id: 's1', name: 'pi-universal', harness: 'universal', syncedHarnesses: ['codex'] }),
    makeSkill({ id: 's2', name: 'native-claude', harness: 'claude-code', editable: false, removable: false }),
  ];
  assert.deepEqual(
    filterCustomSkills(skills, { scope: 'all', harness: 'codex', query: '' }).map((s) => s.id),
    ['s1'],
  );
  assert.deepEqual(
    filterCustomSkills(skills, { scope: 'all', harness: 'claude-code', query: 'claude' }).map((s) => s.id),
    ['s2'],
  );

  const templates: CustomPromptTemplateItem[] = [
    {
      id: 'tpl-1',
      name: 'daily-standup',
      description: 'Standup summary',
      filePath: '/home/.pi/agent/prompts/daily.md',
      scope: 'global',
      enabled: true,
      active: true,
      editable: true,
      removable: true,
    },
  ];
  assert.equal(filterCustomTemplates(templates, { scope: 'all', harness: 'pi', query: '' }).length, 1);
  assert.equal(filterCustomTemplates(templates, { scope: 'all', harness: 'codex', query: '' }).length, 0);
});

test('MCP server disambiguation keys and native read-only guards prevent cross-harness collisions and 403s', () => {
  const piMcp = makeMcp({ name: 'context7', scope: 'global', harness: 'pi' });
  const codexMcp = makeMcp({ name: 'context7', scope: 'global', harness: 'codex', editable: false, removable: false });
  const claudeMcp = makeMcp({ name: 'context7', scope: 'global', harness: 'claude-code' });

  assert.notEqual(mcpServerKey(piMcp), mcpServerKey(codexMcp));
  assert.notEqual(mcpServerKey(codexMcp), mcpServerKey(claudeMcp));

  assert.equal(isMcpServerMutable(piMcp), true);
  assert.equal(isMcpServerRemovable(piMcp), true);
  assert.equal(isMcpServerSyncable(piMcp), true);

  assert.equal(isMcpServerMutable(codexMcp), false);
  assert.equal(isMcpServerRemovable(codexMcp), false);
  assert.equal(isMcpServerSyncable(codexMcp), false);

  // Even if server omits editable=false, non-pi/universal native harness must stay read-only in UI
  assert.equal(isMcpServerMutable(claudeMcp), false);

  assert.deepEqual(
    filterCustomMcpServers([piMcp, codexMcp, claudeMcp], {
      scope: 'all',
      harness: 'claude-code',
      query: '',
    }).map((m) => m.harness),
    ['claude-code'],
  );
});

test('extension mutability guards and kind labels handle native plugins, hooks, and rules', () => {
  const piExt = makeExt({ id: 'pi-ext', harness: 'pi', kind: 'npm' });
  const piNonTextExt = makeExt({ id: 'pi-local-js', harness: 'pi', kind: 'local', editable: false });
  const claudePlugin = makeExt({ id: 'claude-plug', harness: 'claude-code', kind: 'plugin' });
  const codexHook = makeExt({ id: 'codex-hook', harness: 'codex', kind: 'hook', editable: false });
  const agyRule = makeExt({ id: 'agy-rule', harness: 'antigravity', kind: 'rule' });

  assert.equal(isExtensionMutable(piExt), true);
  assert.equal(isExtensionMutable(piNonTextExt), true);
  assert.equal(isExtensionMutable(claudePlugin), false);
  assert.equal(isExtensionMutable(codexHook), false);
  assert.equal(isExtensionMutable(agyRule), false);

  assert.equal(customExtensionKindLabel('plugin'), '原生插件');
  assert.equal(customExtensionKindLabel('hook'), '钩子');
  assert.equal(customExtensionKindLabel('rule'), '规则');

  assert.deepEqual(
    filterCustomExtensions([piExt, claudePlugin, codexHook, agyRule], {
      scope: 'all',
      harness: 'antigravity',
      onlyEnabled: true,
      query: 'antigravity',
    }).map((e) => e.id),
    ['agy-rule'],
  );
});

test('MCP and Skill sync default targets exclude invalid pi-only MCP payloads and target external engines', () => {
  assert.deepEqual(
    MCP_SYNC_TARGET_HARNESSES.map((item) => item.id),
    ['codex', 'claude-code', 'antigravity'],
  );

  // Unsynced Pi MCP server arrives with syncedHarnesses: ['pi']; must default to external engines (not ['pi'])
  assert.deepEqual(defaultMcpSyncTargets(['pi']), ['codex', 'claude-code', 'antigravity']);
  assert.deepEqual(defaultMcpSyncTargets(undefined), ['codex', 'claude-code', 'antigravity']);
  assert.deepEqual(defaultMcpSyncTargets(['pi', 'codex']), ['codex']);

  // Single-harness skill sync defaults to the other harnesses
  assert.deepEqual(
    defaultSkillSyncTargets(makeSkill({ harness: 'pi', syncedHarnesses: ['pi'] })),
    ['codex', 'claude-code', 'antigravity'],
  );
  assert.deepEqual(
    defaultSkillSyncTargets(makeSkill({ harness: 'codex', syncedHarnesses: ['codex'] })),
    ['pi', 'claude-code', 'antigravity'],
  );
  assert.deepEqual(
    defaultSkillSyncTargets(makeSkill({ harness: 'claude-code', syncedHarnesses: undefined })),
    ['pi', 'codex', 'antigravity'],
  );
  // Multi-harness synced skills preserve existing targets
  assert.deepEqual(
    defaultSkillSyncTargets(makeSkill({ harness: 'universal', syncedHarnesses: ['pi', 'codex'] })),
    ['pi', 'codex'],
  );
});

test('resolveSkillSubmitSyncTargets respects single-harness creation/import and includes pi for universal', () => {
  for (const single of ['pi', 'codex', 'claude-code', 'antigravity'] as const) {
    assert.equal(
      resolveSkillSubmitSyncTargets(single, ['codex', 'claude-code', 'antigravity']),
      undefined,
    );
  }
  assert.deepEqual(
    resolveSkillSubmitSyncTargets('universal', ['pi', 'codex', 'claude-code', 'antigravity']),
    ['pi', 'codex', 'claude-code', 'antigravity'],
  );
  assert.equal(resolveSkillSubmitSyncTargets('universal', []), undefined);
});

test('isSkillToggleable allows Pi, universal, and .agents skills while gating native Claude/Antigravity skills', () => {
  assert.equal(
    isSkillToggleable(makeSkill({ harness: 'pi', syncedHarnesses: ['pi'], filePath: '/repo/.pi/skills/a/SKILL.md' })),
    true,
  );
  assert.equal(
    isSkillToggleable(makeSkill({
      harness: 'universal',
      syncedHarnesses: ['pi', 'codex', 'claude-code', 'antigravity'],
      filePath: '/repo/.pi/skills/e2e/SKILL.md',
    })),
    true,
  );
  assert.equal(
    isSkillToggleable(makeSkill({
      harness: 'codex',
      syncedHarnesses: ['codex'],
      filePath: '/repo/.agents/skills/codex-shared/SKILL.md',
    })),
    true,
  );
  assert.equal(
    isSkillToggleable(makeSkill({
      harness: 'claude-code',
      syncedHarnesses: ['claude-code'],
      filePath: '/home/.claude/skills/native-claude/SKILL.md',
    })),
    false,
  );
  assert.equal(
    isSkillToggleable(makeSkill({
      harness: 'antigravity',
      syncedHarnesses: ['antigravity'],
      filePath: '/home/.agent/skills/native-agy/SKILL.md',
    })),
    false,
  );
});
