import type {
  AgentHarnessId,
  CustomExtensionItem,
  CustomHarnessScope,
  CustomMcpServerItem,
  CustomPromptTemplateItem,
  CustomResourceScope,
  CustomSkillItem,
} from '../src/domain.js';
import { HARNESS_ORDER, harnessDisplayName } from './harness-ui-model.js';

export type CustomHarnessFilter = 'all' | 'universal' | AgentHarnessId;

export const CUSTOM_HARNESS_FILTERS: ReadonlyArray<{ id: CustomHarnessFilter; label: string }> = [
  { id: 'all', label: '全部引擎' },
  { id: 'universal', label: 'Universal Sync' },
  { id: 'pi', label: 'Pi' },
  { id: 'codex', label: 'Codex' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'antigravity', label: 'Antigravity' },
];

export const SYNC_TARGET_HARNESSES: ReadonlyArray<{ id: AgentHarnessId; label: string }> =
  HARNESS_ORDER.map((id) => ({ id, label: harnessDisplayName(id) }));

export const MCP_SYNC_TARGET_HARNESSES: ReadonlyArray<{ id: Exclude<AgentHarnessId, 'pi'>; label: string }> =
  HARNESS_ORDER
    .filter((id): id is Exclude<AgentHarnessId, 'pi'> => id !== 'pi')
    .map((id) => ({ id, label: harnessDisplayName(id) }));

export function defaultMcpSyncTargets(
  syncedHarnesses?: readonly AgentHarnessId[],
): AgentHarnessId[] {
  const external = Array.from(new Set(syncedHarnesses ?? [])).filter(
    (id): id is Exclude<AgentHarnessId, 'pi'> => id !== 'pi',
  );
  return external.length > 0 ? external : ['codex', 'claude-code', 'antigravity'];
}

export function defaultSkillSyncTargets(
  skill: Pick<CustomSkillItem, 'harness' | 'syncedHarnesses'>,
): AgentHarnessId[] {
  const synced = Array.from(new Set(skill.syncedHarnesses ?? []));
  if (synced.length > 1) return synced;
  if (synced.length === 1 && skill.harness && skill.harness !== 'universal' && synced[0] !== skill.harness) {
    return synced;
  }
  const ownHarness: AgentHarnessId = skill.harness && skill.harness !== 'universal'
    ? skill.harness
    : (synced[0] ?? 'pi');
  return HARNESS_ORDER.filter((id) => id !== ownHarness);
}

export function resolveSkillSubmitSyncTargets(
  harness: CustomHarnessScope,
  syncTargets: readonly AgentHarnessId[],
): AgentHarnessId[] | undefined {
  if (harness !== 'universal') return undefined;
  const unique = Array.from(new Set(syncTargets));
  return unique.length > 0 ? unique : undefined;
}

export function isSkillToggleable(
  skill: Pick<CustomSkillItem, 'harness' | 'syncedHarnesses' | 'filePath'>,
): boolean {
  const effectiveHarness = skill.harness ?? 'pi';
  if (effectiveHarness === 'pi') return true;
  if (skill.syncedHarnesses?.includes('pi')) return true;
  const posixPath = skill.filePath.replace(/\\/g, '/');
  if (
    posixPath.includes('/.pi/skills/')
    || posixPath.includes('/.pi/agent/skills/')
    || posixPath.includes('/.agents/skills/')
  ) {
    return true;
  }
  if (effectiveHarness === 'universal' && (!skill.syncedHarnesses || skill.syncedHarnesses.length === 0)) {
    return true;
  }
  return false;
}

export function matchesCustomHarnessFilter(
  harness: CustomHarnessScope | undefined,
  syncedHarnesses: readonly AgentHarnessId[] | undefined,
  filter: CustomHarnessFilter,
): boolean {
  if (filter === 'all') return true;
  const effectiveHarness: CustomHarnessScope = harness ?? 'pi';
  if (filter === 'universal') {
    return effectiveHarness === 'universal' || (syncedHarnesses?.length ?? 0) > 1;
  }
  if (effectiveHarness === filter) return true;
  if (syncedHarnesses?.includes(filter)) return true;
  return false;
}

export function mcpServerKey(
  server: Pick<CustomMcpServerItem, 'scope' | 'harness' | 'name'>,
): string {
  return `${server.scope}:${server.harness ?? 'pi'}:${server.name}`;
}

export function isMcpServerMutable(
  server: Pick<CustomMcpServerItem, 'harness' | 'editable'>,
): boolean {
  const effectiveHarness = server.harness ?? 'pi';
  if (effectiveHarness !== 'pi' && effectiveHarness !== 'universal') return false;
  return server.editable !== false;
}

export function isMcpServerRemovable(
  server: Pick<CustomMcpServerItem, 'harness' | 'removable' | 'editable'>,
): boolean {
  return isMcpServerMutable(server) && server.removable !== false;
}

export function isMcpServerSyncable(
  server: Pick<CustomMcpServerItem, 'harness' | 'editable'>,
): boolean {
  return isMcpServerMutable(server);
}

export function isExtensionMutable(
  ext: Pick<CustomExtensionItem, 'harness'>,
): boolean {
  return (ext.harness ?? 'pi') === 'pi';
}

export function customExtensionKindLabel(kind: CustomExtensionItem['kind']): string {
  switch (kind) {
    case 'npm':
      return 'npm 包';
    case 'git':
      return 'Git 仓库';
    case 'local':
      return '本地路径';
    case 'auto':
      return '自动发现';
    case 'plugin':
      return '原生插件';
    case 'hook':
      return '钩子';
    case 'rule':
      return '规则';
  }
}

export function filterCustomSkills(
  skills: readonly CustomSkillItem[],
  options: {
    scope: 'all' | CustomResourceScope;
    harness: CustomHarnessFilter;
    query: string;
  },
): CustomSkillItem[] {
  const q = options.query.trim().toLowerCase();
  return skills.filter((item) => {
    if (options.scope !== 'all' && item.scope !== options.scope) return false;
    if (!matchesCustomHarnessFilter(item.harness, item.syncedHarnesses, options.harness)) return false;
    if (!q) return true;
    const harnessText = item.harness ? harnessDisplayName(item.harness) : 'Pi';
    return `${item.name} ${item.description} ${item.filePath} ${item.source} ${harnessText}`
      .toLowerCase()
      .includes(q);
  });
}

export function filterCustomMcpServers(
  servers: readonly CustomMcpServerItem[],
  options: {
    scope: 'all' | CustomResourceScope;
    harness: CustomHarnessFilter;
    query: string;
  },
): CustomMcpServerItem[] {
  const q = options.query.trim().toLowerCase();
  return servers.filter((item) => {
    if (options.scope !== 'all' && item.scope !== options.scope) return false;
    if (!matchesCustomHarnessFilter(item.harness, item.syncedHarnesses, options.harness)) return false;
    if (!q) return true;
    const toolText = item.tools.map((t) => `${t.name} ${t.description}`).join(' ');
    const harnessText = item.harness ? harnessDisplayName(item.harness) : 'Pi';
    return `${item.name} ${item.description ?? ''} ${item.command ?? ''} ${item.url ?? ''} ${toolText} ${harnessText}`
      .toLowerCase()
      .includes(q);
  });
}

export function filterCustomExtensions(
  extensions: readonly CustomExtensionItem[],
  options: {
    scope: 'all' | CustomResourceScope;
    harness: CustomHarnessFilter;
    onlyEnabled: boolean;
    query: string;
  },
): CustomExtensionItem[] {
  const q = options.query.trim().toLowerCase();
  return extensions.filter((item) => {
    if (options.scope !== 'all' && item.scope !== options.scope) return false;
    if (options.onlyEnabled && !item.enabled) return false;
    if (!matchesCustomHarnessFilter(item.harness, undefined, options.harness)) return false;
    if (!q) return true;
    const extras = [
      ...item.tools.map((t) => `${t.name} ${t.description}`),
      ...item.commands.map((c) => `${c.name} ${c.description}`),
    ].join(' ');
    const harnessText = item.harness ? harnessDisplayName(item.harness) : 'Pi';
    return `${item.name} ${item.description} ${item.path} ${item.source} ${extras} ${harnessText}`
      .toLowerCase()
      .includes(q);
  });
}

export function filterCustomTemplates(
  templates: readonly CustomPromptTemplateItem[],
  options: {
    scope: 'all' | CustomResourceScope;
    harness: CustomHarnessFilter;
    query: string;
  },
): CustomPromptTemplateItem[] {
  const q = options.query.trim().toLowerCase();
  return templates.filter((item) => {
    if (options.scope !== 'all' && item.scope !== options.scope) return false;
    if (options.harness !== 'all' && options.harness !== 'pi') return false;
    if (!q) return true;
    return `${item.name} ${item.description} ${item.filePath}`
      .toLowerCase()
      .includes(q);
  });
}
