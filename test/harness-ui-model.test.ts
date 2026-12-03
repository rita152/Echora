import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessDescriptor, ModelCatalog, SessionRecord } from '../src/domain.js';
import {
  DEFAULT_DRAFT_HARNESS,
  HARNESS_ORDER,
  MODEL_PICKER_HARNESS_ORDER,
  buildPickerHarnessTabs,
  formatHarnessLoginGuide,
  formatHarnessRateLimits,
  getModelFavoriteKey,
  harnessAuthStatusInfo,
  harnessDisplayName,
  harnessInstallStatusLabel,
  isAgentHarnessId,
  listCatalogGroupsByHarness,
  projectComposerModelState,
  resolveCatalogGroupForHarness,
  resolveModelEfforts,
  sortHarnessDescriptors,
  type PickerModel,
  type PickerModelGroup,
} from '../renderer/harness-ui-model.js';

function makeDescriptor(
  id: HarnessDescriptor['id'],
  overrides: Partial<HarnessDescriptor> = {},
): HarnessDescriptor {
  return {
    id,
    displayName: harnessDisplayName(id),
    installed: true,
    version: '1.0.0',
    executablePath: `/usr/local/bin/${id}`,
    authStatus: 'authenticated',
    capabilities: {
      streaming: true,
      resume: true,
      fork: true,
      images: false,
      embeddedResources: true,
      reasoningEffort: true,
      mcp: true,
      subagents: true,
      interactiveApprovals: true,
      userInput: true,
    },
    checkedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

test('harness display helpers and auth status projection work across all 4 engines', () => {
  assert.equal(DEFAULT_DRAFT_HARNESS, 'pi');
  assert.deepEqual(HARNESS_ORDER, ['pi', 'codex', 'claude-code', 'antigravity']);
  assert.equal(harnessDisplayName(null), 'Pi');
  assert.equal(harnessDisplayName('codex'), 'Codex');
  assert.equal(harnessDisplayName('claude-code'), 'Claude Code');
  assert.equal(harnessDisplayName('antigravity'), 'Antigravity');
  assert.equal(harnessDisplayName('universal'), 'Universal Sync');

  assert.equal(isAgentHarnessId('codex'), true);
  assert.equal(isAgentHarnessId('universal'), false);
  assert.equal(isAgentHarnessId(undefined), false);

  assert.equal(harnessInstallStatusLabel(true), '已安装');
  assert.equal(harnessInstallStatusLabel(false), '未安装');

  assert.deepEqual(harnessAuthStatusInfo('authenticated', false), { label: '不可用', tone: 'err' });
  assert.deepEqual(harnessAuthStatusInfo('authenticated', true), { label: '已认证', tone: 'ok' });
  assert.deepEqual(harnessAuthStatusInfo('unauthenticated', true), { label: '未登录', tone: 'warn' });
  assert.deepEqual(harnessAuthStatusInfo('unknown', true), { label: '状态未知', tone: 'neutral' });
});

test('formatHarnessRateLimits handles null cleanly and formats primary/secondary windows', () => {
  assert.equal(formatHarnessRateLimits(null), null);
  assert.equal(formatHarnessRateLimits(undefined), null);

  const formatted = formatHarnessRateLimits({
    limitId: 'codex-pro',
    limitName: 'Codex Pro',
    planType: 'plus',
    primary: {
      usedPercent: 142.4,
      windowDurationMins: 300,
      resetsAt: '2026-12-01T12:00:00.000Z',
    },
    secondary: {
      usedPercent: -5,
      windowDurationMins: 10080,
      resetsAt: null,
    },
  });
  assert.ok(formatted);
  assert.equal(formatted.title, 'Codex Pro · plus');
  assert.equal(formatted.windows.length, 2);
  assert.equal(formatted.windows[0]?.usedPercent, 100);
  assert.equal(formatted.windows[0]?.windowLabel, '5 小时窗口');
  assert.ok(formatted.windows[0]?.resetText);
  assert.equal(formatted.windows[1]?.usedPercent, 0);
  assert.equal(formatted.windows[1]?.windowLabel, '7 天窗口');
  assert.equal(formatted.windows[1]?.resetText, null);
});

test('formatHarnessLoginGuide falls back to native CLI command without extracting tokens', () => {
  assert.equal(formatHarnessLoginGuide(null), null);
  const guide = formatHarnessLoginGuide({
    harness: 'codex',
    status: 'unsupported',
    instructions: 'Run CLI login in terminal.',
  });
  assert.deepEqual(guide, {
    statusLabel: '需通过原生 CLI 登录',
    command: 'codex login',
    authUrl: null,
    deviceCode: null,
    instructions: 'Run CLI login in terminal.',
    message: null,
  });
});

test('sortHarnessDescriptors, resolveModelEfforts, and catalog grouping work consistently', () => {
  const unsorted = [
    makeDescriptor('antigravity'),
    makeDescriptor('claude-code'),
    makeDescriptor('pi'),
    makeDescriptor('codex'),
  ];
  assert.deepEqual(
    sortHarnessDescriptors(unsorted).map((d) => d.id),
    ['pi', 'codex', 'claude-code', 'antigravity'],
  );

  assert.deepEqual(
    resolveModelEfforts({ thinkingLevels: ['low', 'high'], effortLevels: ['medium', 'xhigh'] }),
    ['medium', 'xhigh'],
  );
  assert.deepEqual(
    resolveModelEfforts({ thinkingLevels: ['low', 'medium'], effortLevels: undefined }),
    ['low', 'medium'],
  );

  const catalog: ModelCatalog = {
    defaultModel: { provider: 'anthropic', modelId: 'claude-sonnet', harness: 'pi' },
    defaultThinkingLevel: 'medium',
    models: [
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet',
        name: 'Claude Sonnet',
        harness: 'pi',
        reasoning: true,
        thinkingLevels: ['low', 'medium'],
        input: ['text'],
        isDefault: true,
      },
      {
        provider: 'google',
        modelId: 'gemini-3',
        name: 'Gemini 3',
        harness: 'antigravity',
        reasoning: true,
        thinkingLevels: ['low', 'high'],
        input: ['text'],
      },
    ],
  };

  const agy = resolveCatalogGroupForHarness(catalog, 'antigravity');
  assert.equal(agy.models.length, 1);
  assert.equal(agy.defaultModel?.modelId, 'gemini-3');

  const groups = listCatalogGroupsByHarness(catalog);
  assert.deepEqual(groups.map((g) => g.harness), ['pi', 'antigravity']);
});

test('MODEL_PICKER_HARNESS_ORDER and getModelFavoriteKey follow unified picker order and key format', () => {
  assert.deepEqual(MODEL_PICKER_HARNESS_ORDER, ['codex', 'claude-code', 'antigravity', 'pi']);

  assert.equal(
    getModelFavoriteKey({ harness: 'codex', provider: 'openai', modelId: 'gpt-5.3-codex' }),
    'codex:openai:gpt-5.3-codex',
  );
  assert.equal(
    getModelFavoriteKey({ harness: 'claude-code', provider: 'anthropic', modelId: 'claude-sonnet-4-6' }),
    'claude-code:anthropic:claude-sonnet-4-6',
  );
  assert.equal(
    getModelFavoriteKey({ harness: 'antigravity', provider: 'antigravity', modelId: 'gemini-3.1-pro' }),
    'antigravity:antigravity:gemini-3.1-pro',
  );
  assert.equal(
    getModelFavoriteKey({ provider: 'echora-test', modelId: 'test' }),
    'pi:echora-test:test',
  );
});

test('buildPickerHarnessTabs builds all 4 tabs, joins descriptors, enforces lock state, and falls back when groups absent', () => {
  const codexModel: PickerModel = {
    provider: 'openai',
    modelId: 'gpt-5.3-codex',
    name: 'GPT-5.3 Codex',
    description: 'openai/gpt-5.3-codex',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  };
  const claudeModel: PickerModel = {
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    description: 'anthropic/claude-sonnet-4-6',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    harness: 'claude-code',
  };
  const piModel: PickerModel = {
    provider: 'echora-test',
    modelId: 'test',
    name: 'Pi Test Model',
    description: 'echora-test/test',
    efforts: ['off', 'medium'],
    defaultEffort: 'medium',
    harness: 'pi',
  };

  const descriptors: HarnessDescriptor[] = [
    makeDescriptor('codex', { version: '0.173.0', authStatus: 'authenticated' }),
    makeDescriptor('claude-code', { version: '2.1.328', authStatus: 'unauthenticated' }),
    makeDescriptor('antigravity', { installed: false, authStatus: 'unavailable' }),
  ];

  const groups: PickerModelGroup[] = [
    { harness: 'codex', label: 'Codex', models: [codexModel] },
    { harness: 'claude-code', label: 'Claude Code', models: [claudeModel] },
  ];

  // Draft mode (lockedHarness === null) with explicit groups
  const unlockedTabs = buildPickerHarnessTabs({
    groups,
    models: [codexModel, claudeModel, piModel],
    harnesses: descriptors,
    activeHarness: 'codex',
    lockedHarness: null,
  });

  assert.deepEqual(
    unlockedTabs.map((t) => t.harness),
    ['codex', 'claude-code', 'antigravity', 'pi'],
  );
  assert.deepEqual(
    unlockedTabs.map((t) => t.label),
    ['Codex', 'Claude Code', 'Antigravity', 'Pi'],
  );
  assert.equal(unlockedTabs[0]?.descriptor?.version, '0.173.0');
  assert.equal(unlockedTabs[1]?.descriptor?.authStatus, 'unauthenticated');
  assert.equal(unlockedTabs[2]?.descriptor?.installed, false);
  assert.equal(unlockedTabs[3]?.descriptor, undefined);
  assert.equal(unlockedTabs[0]?.models[0]?.harness, 'codex');
  assert.equal(unlockedTabs[1]?.models.length, 1);
  // Missing from non-empty groups => empty models array
  assert.deepEqual(unlockedTabs[2]?.models, []);
  assert.deepEqual(unlockedTabs[3]?.models, []);
  for (const tab of unlockedTabs) {
    assert.equal(tab.locked, false);
    assert.equal(tab.lockReason, undefined);
  }

  // Locked session mode (lockedHarness === 'claude-code')
  const lockedTabs = buildPickerHarnessTabs({
    groups,
    models: [claudeModel],
    harnesses: descriptors,
    activeHarness: 'claude-code',
    lockedHarness: 'claude-code',
  });
  assert.equal(lockedTabs.length, 4);
  for (const tab of lockedTabs) {
    if (tab.harness === 'claude-code') {
      assert.equal(tab.locked, false);
      assert.equal(tab.lockReason, undefined);
    } else {
      assert.equal(tab.locked, true);
      assert.ok(tab.lockReason?.includes('Claude Code'));
      assert.ok(tab.lockReason?.includes('交接 / Fork'));
    }
  }

  // Fallback when groups is absent or empty
  const fallbackWithoutGroups = buildPickerHarnessTabs({
    models: [codexModel, claudeModel, piModel],
    harnesses: descriptors,
    activeHarness: 'codex',
    lockedHarness: null,
  });
  // codexModel has no harness property, so it falls back to activeHarness ('codex')
  assert.deepEqual(fallbackWithoutGroups[0]?.models.map((m) => [m.modelId, m.harness]), [['gpt-5.3-codex', 'codex']]);
  assert.deepEqual(fallbackWithoutGroups[1]?.models.map((m) => [m.modelId, m.harness]), [['claude-sonnet-4-6', 'claude-code']]);
  assert.deepEqual(fallbackWithoutGroups[2]?.models, []);
  assert.deepEqual(fallbackWithoutGroups[3]?.models.map((m) => [m.modelId, m.harness]), [['test', 'pi']]);

  const fallbackEmptyGroups = buildPickerHarnessTabs({
    groups: [],
    models: [piModel],
    harnesses: [],
    activeHarness: 'pi',
    lockedHarness: null,
  });
  assert.equal(fallbackEmptyGroups[3]?.models.length, 1);
  assert.equal(fallbackEmptyGroups[3]?.models[0]?.modelId, 'test');
});

test('projectComposerModelState exposes allGroups and lockedHarness in both draft and locked session modes', () => {
  const now = '2026-12-03T00:00:00.000Z';
  const catalog: ModelCatalog = {
    defaultModel: { provider: 'echora-test', modelId: 'pi-default', harness: 'pi' },
    defaultThinkingLevel: 'medium',
    models: [
      {
        provider: 'echora-test',
        modelId: 'pi-default',
        name: 'Pi Default',
        harness: 'pi',
        reasoning: true,
        thinkingLevels: ['low', 'medium', 'high'],
        input: ['text'],
        isDefault: true,
      },
      {
        provider: 'openai',
        modelId: 'gpt-5.3-codex',
        name: 'GPT-5.3 Codex',
        harness: 'codex',
        reasoning: true,
        thinkingLevels: ['low', 'medium', 'high'],
        effortLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        input: ['text'],
        isDefault: true,
      },
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        harness: 'claude-code',
        reasoning: true,
        thinkingLevels: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        input: ['text'],
        isDefault: true,
      },
      {
        provider: 'antigravity',
        modelId: 'gemini-3.1-pro',
        name: 'Gemini 3.1 Pro',
        harness: 'antigravity',
        reasoning: true,
        thinkingLevels: ['low', 'high'],
        defaultEffort: 'high',
        input: ['text'],
        isDefault: true,
      },
    ],
  };

  // Draft mode: lockedHarness is null, allGroups has all 4 engines, groups has all 4 engines
  const draft = projectComposerModelState({
    catalog,
    session: undefined,
    draftHarness: 'claude-code',
    optimistic: null,
    confirmed: null,
    stored: null,
  });
  assert.equal(draft.lockedHarness, null);
  assert.equal(draft.activeHarness, 'claude-code');
  assert.deepEqual(
    draft.allGroups.map((g) => g.harness),
    ['pi', 'codex', 'claude-code', 'antigravity'],
  );
  assert.deepEqual(
    draft.groups?.map((g) => g.harness),
    ['pi', 'codex', 'claude-code', 'antigravity'],
  );
  assert.equal(draft.models.length, 4);
  assert.equal(draft.selection.model?.modelId, 'claude-sonnet-4-6');

  // Existing session with explicit harness: lockedHarness === 'codex', allGroups STILL includes all 4 engines
  const codexSession: SessionRecord = {
    id: 'session-codex-1',
    title: 'Codex Session',
    kind: 'orchestrator',
    parentSessionId: null,
    cwd: '/tmp/repo',
    sessionFile: null,
    harness: 'codex',
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
    modelOverride: null,
    thinkingLevel: 'high',
    createdAt: now,
    updatedAt: now,
  };
  const activeCodex = projectComposerModelState({
    catalog,
    session: codexSession,
    draftHarness: 'antigravity',
    optimistic: null,
    confirmed: null,
    stored: null,
  });
  assert.equal(activeCodex.lockedHarness, 'codex');
  assert.equal(activeCodex.activeHarness, 'codex');
  assert.equal(activeCodex.groups, undefined);
  assert.deepEqual(
    activeCodex.allGroups.map((g) => g.harness),
    ['pi', 'codex', 'claude-code', 'antigravity'],
  );
  assert.deepEqual(activeCodex.models.map((m) => m.modelId), ['gpt-5.3-codex']);
  assert.equal(activeCodex.selection.model?.modelId, 'gpt-5.3-codex');
  assert.equal(activeCodex.selection.effort, 'high');

  // Existing session with undefined harness defaults lockedHarness to 'pi'
  const legacySession: SessionRecord = {
    id: 'session-legacy-1',
    title: 'Legacy Session',
    kind: 'orchestrator',
    parentSessionId: null,
    cwd: '/tmp/repo',
    sessionFile: null,
    model: { provider: 'echora-test', modelId: 'pi-default' },
    modelOverride: null,
    thinkingLevel: 'low',
    createdAt: now,
    updatedAt: now,
  };
  const activeLegacy = projectComposerModelState({
    catalog,
    session: legacySession,
    draftHarness: 'codex',
    optimistic: null,
    confirmed: null,
    stored: null,
  });
  assert.equal(activeLegacy.lockedHarness, 'pi');
  assert.equal(activeLegacy.activeHarness, 'pi');
  assert.equal(activeLegacy.allGroups.length, 4);
  assert.deepEqual(activeLegacy.models.map((m) => m.modelId), ['pi-default']);

  // Draft mode when draftHarness ('pi') has 0 models aligns activeHarness to the fallback model's harness
  const nonPiCatalog: ModelCatalog = {
    defaultModel: { provider: 'openai', modelId: 'gpt-5.3-codex', harness: 'codex' },
    defaultThinkingLevel: 'medium',
    models: [
      {
        provider: 'openai',
        modelId: 'gpt-5.3-codex',
        name: 'GPT-5.3 Codex',
        harness: 'codex',
        reasoning: true,
        thinkingLevels: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        input: ['text'],
        isDefault: true,
      },
    ],
  };
  const draftFallback = projectComposerModelState({
    catalog: nonPiCatalog,
    session: undefined,
    draftHarness: 'pi',
    optimistic: null,
    confirmed: null,
    stored: null,
  });
  assert.equal(draftFallback.lockedHarness, null);
  assert.equal(draftFallback.activeHarness, 'codex');
  assert.equal(draftFallback.selection.model?.modelId, 'gpt-5.3-codex');
  assert.equal(draftFallback.selection.model?.harness, 'codex');
});
