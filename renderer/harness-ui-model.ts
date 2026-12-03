import type {
  AgentHarnessId,
  CustomHarnessScope,
  HarnessAuthStatus,
  HarnessDescriptor,
  HarnessLoginResponse,
  HarnessRateLimitWindow,
  HarnessRateLimits,
  ModelCatalog,
  ModelOption,
  ModelSelection,
  SessionRecord,
  ThinkingLevel,
} from '../src/domain.js';

export const DEFAULT_DRAFT_HARNESS: AgentHarnessId = 'pi';

export const HARNESS_ORDER: readonly AgentHarnessId[] = [
  'pi',
  'codex',
  'claude-code',
  'antigravity',
];

export const MODEL_PICKER_HARNESS_ORDER: readonly AgentHarnessId[] = [
  'codex',
  'claude-code',
  'antigravity',
  'pi',
];

export const HARNESS_LABELS: Record<AgentHarnessId | 'universal', string> = {
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  universal: 'Universal Sync',
};

export function harnessDisplayName(
  harness: AgentHarnessId | CustomHarnessScope | null | undefined,
): string {
  if (!harness) return 'Pi';
  return HARNESS_LABELS[harness] ?? harness;
}

export function isAgentHarnessId(value: string | null | undefined): value is AgentHarnessId {
  return value === 'pi' || value === 'codex' || value === 'claude-code' || value === 'antigravity';
}

export function harnessInstallStatusLabel(installed: boolean): string {
  return installed ? '已安装' : '未安装';
}

export function harnessAuthStatusInfo(
  authStatus: HarnessAuthStatus,
  installed: boolean,
): { label: string; tone: 'ok' | 'warn' | 'err' | 'neutral' } {
  if (!installed || authStatus === 'unavailable') {
    return { label: '不可用', tone: 'err' };
  }
  if (authStatus === 'authenticated') {
    return { label: '已认证', tone: 'ok' };
  }
  if (authStatus === 'unauthenticated') {
    return { label: '未登录', tone: 'warn' };
  }
  return { label: '状态未知', tone: 'neutral' };
}

export interface FormattedRateLimitWindow {
  label: string;
  usedPercent: number;
  windowLabel: string;
  resetText: string | null;
}

function formatWindowDuration(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '配额窗口';
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440} 天窗口`;
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} 小时窗口`;
  return `${minutes} 分钟窗口`;
}

function formatResetAt(resetsAt: string | number | null): string | null {
  if (resetsAt === null || resetsAt === undefined || resetsAt === '') return null;
  const date = typeof resetsAt === 'number'
    ? new Date(resetsAt > 1e12 ? resetsAt : resetsAt * 1000)
    : new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return String(resetsAt);
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatRateLimitWindow(
  label: string,
  window: HarnessRateLimitWindow | null | undefined,
): FormattedRateLimitWindow | null {
  if (!window) return null;
  const clamped = Math.max(0, Math.min(100, Math.round(window.usedPercent)));
  return {
    label,
    usedPercent: clamped,
    windowLabel: formatWindowDuration(window.windowDurationMins),
    resetText: formatResetAt(window.resetsAt),
  };
}

export function formatHarnessRateLimits(rateLimits: HarnessRateLimits | null | undefined): {
  title: string;
  windows: FormattedRateLimitWindow[];
} | null {
  if (!rateLimits) return null;
  const windows: FormattedRateLimitWindow[] = [];
  const primary = formatRateLimitWindow('主窗口', rateLimits.primary);
  const secondary = formatRateLimitWindow('次窗口', rateLimits.secondary);
  if (primary) windows.push(primary);
  if (secondary) windows.push(secondary);
  if (windows.length === 0 && !rateLimits.limitName && !rateLimits.planType) return null;
  const title = [rateLimits.limitName, rateLimits.planType].filter(Boolean).join(' · ') || '速率限制';
  return { title, windows };
}

export function defaultHarnessLoginCommand(harness: AgentHarnessId): string | null {
  switch (harness) {
    case 'codex':
      return 'codex login';
    case 'claude-code':
      return 'claude auth login';
    case 'antigravity':
      return 'agy acp --login';
    case 'pi':
      return null;
  }
}

export interface FormattedHarnessLoginGuide {
  statusLabel: string;
  command: string | null;
  authUrl: string | null;
  deviceCode: string | null;
  instructions: string | null;
  message: string | null;
}

export function formatHarnessLoginGuide(
  response: HarnessLoginResponse | null | undefined,
): FormattedHarnessLoginGuide | null {
  if (!response) return null;
  const statusLabel = response.status === 'completed'
    ? '已完成'
    : response.status === 'started'
      ? '请在终端或浏览器完成授权'
      : response.status === 'failed'
        ? '引导失败'
        : '需通过原生 CLI 登录';
  const fallbackCommand = response.command ?? response.guide?.methods[0]?.command ?? defaultHarnessLoginCommand(response.harness);
  return {
    statusLabel,
    command: fallbackCommand ?? null,
    authUrl: response.authUrl ?? null,
    deviceCode: response.deviceCode ?? null,
    instructions: response.instructions ?? response.guide?.methods[0]?.description ?? null,
    message: response.message ?? null,
  };
}

export function sortHarnessDescriptors(
  descriptors: readonly HarnessDescriptor[],
): HarnessDescriptor[] {
  const rank = new Map<AgentHarnessId, number>(HARNESS_ORDER.map((id, index) => [id, index]));
  return [...descriptors].sort((left, right) => {
    const lr = rank.get(left.id) ?? 99;
    const rr = rank.get(right.id) ?? 99;
    return lr - rr;
  });
}

export function resolveModelEfforts(
  model: Pick<ModelOption, 'thinkingLevels' | 'effortLevels'>,
): readonly ThinkingLevel[] {
  if (model.effortLevels && model.effortLevels.length > 0) {
    return model.effortLevels;
  }
  return model.thinkingLevels;
}

export function resolveCatalogGroupForHarness(
  catalog: ModelCatalog | null | undefined,
  harness: AgentHarnessId,
): {
  models: ModelOption[];
  defaultModel: ModelSelection | null;
  defaultThinkingLevel: ThinkingLevel;
} {
  if (!catalog) {
    return { models: [], defaultModel: null, defaultThinkingLevel: 'off' };
  }
  const group = catalog.byHarness?.[harness];
  if (group) {
    return {
      models: group.models,
      defaultModel: group.defaultModel,
      defaultThinkingLevel: group.defaultThinkingLevel,
    };
  }
  const filtered = catalog.models.filter((item) => (item.harness ?? 'pi') === harness);
  const fallbackDefault = (catalog.defaultModel?.harness ?? 'pi') === harness
    ? catalog.defaultModel
    : filtered.find((item) => item.isDefault) ?? filtered[0] ?? null;
  return {
    models: filtered,
    defaultModel: fallbackDefault ? { provider: fallbackDefault.provider, modelId: fallbackDefault.modelId } : null,
    defaultThinkingLevel: catalog.defaultThinkingLevel,
  };
}

export interface HarnessCatalogGroupView {
  harness: AgentHarnessId;
  label: string;
  models: ModelOption[];
  defaultModel: ModelSelection | null;
  defaultThinkingLevel: ThinkingLevel;
}

export function listCatalogGroupsByHarness(
  catalog: ModelCatalog | null | undefined,
): HarnessCatalogGroupView[] {
  if (!catalog) return [];
  const groups: HarnessCatalogGroupView[] = [];
  for (const harness of HARNESS_ORDER) {
    const resolved = resolveCatalogGroupForHarness(catalog, harness);
    if (resolved.models.length > 0) {
      groups.push({
        harness,
        label: harnessDisplayName(harness),
        ...resolved,
      });
    }
  }
  return groups;
}

export interface PickerModel {
  provider: string;
  modelId: string;
  name: string;
  description: string;
  efforts: readonly string[];
  defaultEffort: string;
  harness?: AgentHarnessId;
}

export interface PickerModelGroup {
  harness: AgentHarnessId;
  label: string;
  models: readonly PickerModel[];
}

export interface PickerHarnessTab {
  harness: AgentHarnessId;
  label: string;
  models: PickerModel[];
  descriptor?: HarnessDescriptor;
  locked: boolean;
  lockReason?: string;
}

export function getModelFavoriteKey(model: {
  harness?: AgentHarnessId;
  provider: string;
  modelId: string;
}): string {
  return `${model.harness ?? 'pi'}:${model.provider}:${model.modelId}`;
}

export function buildPickerHarnessTabs(args: {
  groups?: readonly PickerModelGroup[];
  models: readonly PickerModel[];
  harnesses: readonly HarnessDescriptor[];
  activeHarness: AgentHarnessId;
  lockedHarness: AgentHarnessId | null;
}): PickerHarnessTab[] {
  const groupMap = new Map<AgentHarnessId, readonly PickerModel[]>();
  if (args.groups) {
    for (const group of args.groups) {
      groupMap.set(group.harness, group.models);
    }
  }
  const hasGroups = Boolean(args.groups && args.groups.length > 0);
  const harnessMap = new Map<AgentHarnessId, HarnessDescriptor>(
    args.harnesses.map((item) => [item.id, item]),
  );

  return MODEL_PICKER_HARNESS_ORDER.map((harness) => {
    let tabModels: PickerModel[];
    if (groupMap.has(harness)) {
      tabModels = groupMap.get(harness)!.map((item) =>
        item.harness ? item : { ...item, harness },
      );
    } else if (!hasGroups) {
      tabModels = args.models
        .filter((item) => (item.harness ?? args.activeHarness) === harness)
        .map((item) => (item.harness ? item : { ...item, harness }));
    } else {
      tabModels = [];
    }

    const locked = args.lockedHarness !== null && args.lockedHarness !== harness;
    return {
      harness,
      label: harnessDisplayName(harness),
      models: tabModels,
      descriptor: harnessMap.get(harness),
      locked,
      lockReason: locked
        ? `当前会话已绑定 ${harnessDisplayName(args.lockedHarness)}，切换引擎请使用交接 / Fork`
        : undefined,
    };
  });
}

export interface PickerSelection {
  model: PickerModel | null;
  effort: string;
  explicit: boolean;
}

export interface ComposerModelPreference {
  model: ModelSelection;
  thinkingLevel: ThinkingLevel;
  explicit: boolean;
  harness?: AgentHarnessId;
}

function sameModelSelection(
  a: ModelSelection | null | undefined,
  b: ModelSelection | null | undefined,
): boolean {
  return a?.provider === b?.provider && a?.modelId === b?.modelId;
}

export function isPickerModelSelected(
  selectedModel: Pick<PickerModel, 'provider' | 'modelId' | 'harness'> | null | undefined,
  candidate: Pick<PickerModel, 'provider' | 'modelId' | 'harness'>,
  explicit = true,
  fallbackHarness?: AgentHarnessId,
): boolean {
  if (!explicit || !selectedModel) return false;
  if (selectedModel.provider !== candidate.provider || selectedModel.modelId !== candidate.modelId) {
    return false;
  }
  const selectedHarness = selectedModel.harness ?? fallbackHarness;
  const candidateHarness = candidate.harness ?? fallbackHarness;
  if (selectedHarness && candidateHarness) {
    return selectedHarness === candidateHarness;
  }
  return true;
}

function toPickerModelEntry(
  entry: ModelOption,
  fallbackThinkingLevel: ThinkingLevel,
): PickerModel {
  const efforts = resolveModelEfforts(entry);
  const defaultEffort = entry.defaultEffort && efforts.includes(entry.defaultEffort)
    ? entry.defaultEffort
    : efforts.includes(fallbackThinkingLevel)
      ? fallbackThinkingLevel
      : efforts.at(-1) ?? 'off';
  return {
    provider: entry.provider,
    modelId: entry.modelId,
    name: entry.displayName ?? entry.name,
    description: `${entry.provider}/${entry.modelId}`,
    efforts,
    defaultEffort,
    harness: entry.harness ?? 'pi',
  };
}

export function projectComposerModelState(input: {
  catalog: ModelCatalog | null;
  session: SessionRecord | undefined;
  draftHarness: AgentHarnessId;
  optimistic: ComposerModelPreference | null;
  confirmed: SessionRecord | null;
  stored: ComposerModelPreference | null;
}): {
  activeHarness: AgentHarnessId;
  lockedHarness: AgentHarnessId | null;
  models: PickerModel[];
  groups: PickerModelGroup[] | undefined;
  allGroups: PickerModelGroup[];
  defaultModel: PickerModel | null;
  selection: PickerSelection;
  chosen: ModelSelection | null;
} {
  const { catalog, session, draftHarness, optimistic, confirmed, stored } = input;
  const lockedHarness: AgentHarnessId | null = session ? (session.harness ?? 'pi') : null;
  const activeHarness: AgentHarnessId = lockedHarness ?? draftHarness;

  const activeGroup = resolveCatalogGroupForHarness(catalog, activeHarness);
  const activeModels = activeGroup.models.map((entry) =>
    toPickerModelEntry(entry, activeGroup.defaultThinkingLevel),
  );

  const rawGroups = listCatalogGroupsByHarness(catalog);
  const allGroups: PickerModelGroup[] = rawGroups.map((group) => ({
    harness: group.harness,
    label: group.label,
    models: group.models.map((entry) => toPickerModelEntry(entry, group.defaultThinkingLevel)),
  }));

  let models: PickerModel[];
  let groups: PickerModelGroup[] | undefined;

  if (session) {
    models = activeModels;
    groups = undefined;
  } else if (allGroups.length > 0) {
    groups = allGroups;
    models = allGroups.flatMap((group) => group.models);
  } else {
    models = (catalog?.models ?? []).map((entry) =>
      toPickerModelEntry(entry, catalog?.defaultThinkingLevel ?? 'off'),
    );
    groups = undefined;
  }

  const defaultModel = activeModels.find((entry) => sameModelSelection(entry, activeGroup.defaultModel))
    ?? activeModels[0]
    ?? models.find((entry) => sameModelSelection(entry, catalog?.defaultModel))
    ?? models[0]
    ?? null;

  const saved = !confirmed || (session && session.updatedAt >= confirmed.updatedAt) ? session : confirmed;
  const savedModel = saved?.model ?? stored?.model ?? null;
  const effectiveOptimistic = optimistic && (!optimistic.harness || optimistic.harness === activeHarness)
    ? optimistic
    : null;
  const chosen = effectiveOptimistic?.model ?? savedModel;

  const matchedModel = chosen
    ? (activeModels.find((entry) => sameModelSelection(entry, chosen))
      ?? (session ? models.find((entry) => sameModelSelection(entry, chosen)) : null)
      ?? null)
    : defaultModel;
  const model = matchedModel ?? (!session && !chosen ? defaultModel : null);

  const resolvedActiveHarness: AgentHarnessId =
    !session && activeModels.length === 0 && model?.harness
      ? model.harness
      : activeHarness;

  const preferredEffort = effectiveOptimistic?.thinkingLevel ?? saved?.thinkingLevel ?? stored?.thinkingLevel;
  const selection: PickerSelection = {
    model,
    effort: model
      ? (preferredEffort && model.efforts.includes(preferredEffort) ? preferredEffort : model.defaultEffort)
      : (preferredEffort ?? ''),
    explicit: effectiveOptimistic?.explicit ?? (saved?.modelOverride ? true : (stored?.explicit ?? false)),
  };

  return {
    activeHarness: resolvedActiveHarness,
    lockedHarness,
    models,
    groups: groups && groups.length > 1 ? groups : undefined,
    allGroups,
    defaultModel,
    selection,
    chosen,
  };
}
