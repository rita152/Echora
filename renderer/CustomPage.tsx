import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { AgentHarnessId, SessionRecord } from '../src/domain.js';
import type {
  CustomExtensionItem,
  CustomHarnessScope,
  CustomMcpExposure,
  CustomMcpServerItem,
  CustomMcpTestResult,
  CustomMcpTransport,
  CustomResourceScope,
  CustomResourcesSnapshot,
  CustomSkillContent,
  CustomSkillItem,
  RemoteDeviceSummary,
} from '../desktop/contracts.js';
import {
  CUSTOM_HARNESS_FILTERS,
  MCP_SYNC_TARGET_HARNESSES,
  SYNC_TARGET_HARNESSES,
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
  mcpServerKey,
  resolveSkillSubmitSyncTargets,
  type CustomHarnessFilter,
} from './custom-model';
import { HARNESS_ORDER, harnessDisplayName } from './harness-ui-model';
import { Icon } from './Icon';
import { notifyCommandCatalogInvalidated } from './composer-commands';
import './pages.css';
import './custom-page.css';

export interface CustomPageProjectOption {
  name: string;
  path: string;
}

type ResourceTab = 'extensions' | 'skills' | 'mcp' | 'templates';
type ScopeFilter = 'all' | 'global' | 'project';

interface KeyValueDraft {
  id: string;
  key: string;
  value: string;
  secret: boolean;
  keepExisting: boolean;
}

interface McpFormState {
  mode: 'create' | 'edit';
  name: string;
  scope: CustomResourceScope;
  transport: CustomMcpTransport;
  enabled: boolean;
  exposure: CustomMcpExposure;
  description: string;
  timeout: string;
  command: string;
  argsText: string;
  cwd: string;
  env: KeyValueDraft[];
  url: string;
  headers: KeyValueDraft[];
}

interface EditorState {
  kind: 'skill' | 'template';
  filePath: string;
  name: string;
  scope: CustomResourceScope;
  content: string;
  originalContent: string;
  editable: boolean;
  saving: boolean;
}

let kvDraftCounter = 0;
function nextKvId(): string {
  kvDraftCounter += 1;
  return `kv-${kvDraftCounter}`;
}

function parseArgsInput(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (const ch of trimmed) {
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) args.push(current);
  return args;
}

function formatArgsInput(args: string[]): string {
  return args
    .map((arg) => (/\s|["']/.test(arg) ? JSON.stringify(arg) : arg))
    .join(' ');
}

function defaultMcpForm(scope: CustomResourceScope): McpFormState {
  return {
    mode: 'create',
    name: '',
    scope,
    transport: 'stdio',
    enabled: true,
    exposure: 'direct',
    description: '',
    timeout: '30',
    command: '',
    argsText: '',
    cwd: '',
    env: [],
    url: '',
    headers: [],
  };
}

function toKvDrafts(items: ReadonlyArray<{ key: string; value: string; secret: boolean; hasValue: boolean }>): KeyValueDraft[] {
  return items.map((item) => ({
    id: nextKvId(),
    key: item.key,
    value: item.value,
    secret: item.secret,
    keepExisting: item.secret && item.hasValue,
  }));
}

function serializeKvDrafts(items: readonly KeyValueDraft[]) {
  return items
    .filter((item) => item.key.trim().length > 0)
    .map((item) => ({
      key: item.key.trim(),
      ...(item.keepExisting ? { keepExisting: true } : { value: item.value }),
    }));
}

function mcpFormFromServer(server: CustomMcpServerItem): McpFormState {
  return {
    mode: 'edit',
    name: server.name,
    scope: server.scope,
    transport: server.transport,
    enabled: server.enabled,
    exposure: server.exposure,
    description: server.description ?? '',
    timeout: server.timeout ? String(server.timeout) : '30',
    command: server.command ?? '',
    argsText: formatArgsInput(server.args),
    cwd: server.cwd ?? '',
    env: toKvDrafts(server.env),
    url: server.url ?? '',
    headers: toKvDrafts(server.headers),
  };
}

function scopeLabel(scope: CustomResourceScope): string {
  return scope === 'project' ? '项目' : '全局';
}

function skillOriginLabel(origin: CustomSkillItem['origin']): string {
  if (origin === 'git') return 'Git 仓库';
  if (origin === 'local') return '本地导入';
  if (origin === 'package') return '插件包';
  return '自动发现';
}

function extensionKindLabel(kind: CustomExtensionItem['kind']): string {
  return customExtensionKindLabel(kind);
}

function mcpExposureLabel(exposure: CustomMcpExposure): string {
  if (exposure === 'direct') return '直接调用';
  if (exposure === 'deferred') return '按需检索';
  if (exposure === 'codemode') return 'Codemode';
  return '隐藏';
}

function mcpStatusInfo(server: CustomMcpServerItem): { label: string; tone: 'ok' | 'warn' | 'err' | 'neutral' } {
  if (!server.enabled || server.status === 'disabled') {
    return { label: '已停用', tone: 'neutral' };
  }
  if (server.status === 'connected') {
    const latency = server.latencyMs !== null ? ` · ${server.latencyMs}ms` : '';
    return { label: `已连接 · ${server.tools.length} 工具${latency}`, tone: 'ok' };
  }
  if (server.status === 'needs-auth') {
    return { label: '需要认证', tone: 'warn' };
  }
  if (server.status === 'failed') {
    return { label: '连接失败', tone: 'err' };
  }
  return { label: '未测试', tone: 'neutral' };
}

export function CustomPage({
  session,
  projects = [],
  activeCwd = null,
  embedded = false,
  sidebarOpen = true,
  onResizeSidebar,
}: {
  session: SessionRecord | null;
  projects?: ReadonlyArray<CustomPageProjectOption>;
  activeCwd?: string | null;
  embedded?: boolean;
  sidebarOpen?: boolean;
  onResizeSidebar?(event: ReactPointerEvent<HTMLDivElement>): void;
}) {
  const [tab, setTab] = useState<ResourceTab>('extensions');
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('local');
  const [selectedProjectCwd, setSelectedProjectCwd] = useState<string>(() => session?.cwd ?? activeCwd ?? '');
  const [remoteCwdDraft, setRemoteCwdDraft] = useState<string>('');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [harnessFilter, setHarnessFilter] = useState<CustomHarnessFilter>('all');
  const [extensionFilter, setExtensionFilter] = useState<'all' | 'enabled'>('all');
  const [query, setQuery] = useState('');

  const [snapshot, setSnapshot] = useState<CustomResourcesSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [syncDialog, setSyncDialog] = useState<
    | { kind: 'skill'; skill: CustomSkillItem; targets: AgentHarnessId[] }
    | { kind: 'mcp'; server: CustomMcpServerItem; targets: AgentHarnessId[] }
    | null
  >(null);

  // Skills panels
  const [skillPanelMode, setSkillPanelMode] = useState<'none' | 'import' | 'create'>('none');
  const [skillScope, setSkillScope] = useState<CustomResourceScope>('global');
  const [skillHarness, setSkillHarness] = useState<CustomHarnessScope>('universal');
  const [skillSyncTargets, setSkillSyncTargets] = useState<AgentHarnessId[]>(() => [...HARNESS_ORDER]);
  const [skillSourceType, setSkillSourceType] = useState<'local' | 'git'>('local');
  const [skillSourceInput, setSkillSourceInput] = useState('');
  const [skillImportName, setSkillImportName] = useState('');
  const [skillImportSubpath, setSkillImportSubpath] = useState('');
  const [skillCreateName, setSkillCreateName] = useState('');
  const [skillCreateDesc, setSkillCreateDesc] = useState('');
  const [skillCreateBody, setSkillCreateBody] = useState('');
  const [skillDisableModel, setSkillDisableModel] = useState(false);

  // MCP panel
  const [mcpForm, setMcpForm] = useState<McpFormState | null>(null);

  // Extension install panel
  const [extInstallOpen, setExtInstallOpen] = useState(false);
  const [extScope, setExtScope] = useState<CustomResourceScope>('global');
  const [extSourceInput, setExtSourceInput] = useState('');

  // Prompt template create panel
  const [tplCreateOpen, setTplCreateOpen] = useState(false);
  const [tplScope, setTplScope] = useState<CustomResourceScope>('global');
  const [tplName, setTplName] = useState('');
  const [tplDesc, setTplDesc] = useState('');
  const [tplBody, setTplBody] = useState('');

  // Content editor modal
  const [editor, setEditor] = useState<EditorState | null>(null);

  // Sync default project cwd when session changes (on local device)
  useEffect(() => {
    if (selectedDeviceId !== 'local') return;
    const nextCwd = session?.cwd ?? activeCwd ?? '';
    if (nextCwd && !selectedProjectCwd) {
      setSelectedProjectCwd(nextCwd);
    } else if (session?.cwd) {
      setSelectedProjectCwd(session.cwd);
    }
  }, [session?.cwd, activeCwd, selectedDeviceId]);

  const loadDevices = useCallback(async () => {
    try {
      const list = await window.echora.listDevices();
      setDevices(list);
      if (list.length > 0 && !list.some((d) => d.id === selectedDeviceId)) {
        setSelectedDeviceId('local');
      }
    } catch (cause) {
      console.warn('[echora] Failed to list devices, falling back to local device:', cause);
    }
  }, [selectedDeviceId]);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  const effectiveCwd = selectedDeviceId === 'local'
    ? (selectedProjectCwd.trim() || null)
    : (remoteCwdDraft.trim() || null);

  const requestDeviceId = selectedDeviceId === 'local' ? undefined : selectedDeviceId;

  const projectOptions = useMemo(() => {
    const map = new Map<string, CustomPageProjectOption>();
    if (session?.cwd) {
      map.set(session.cwd, {
        name: `当前会话 (${session.title})`,
        path: session.cwd,
      });
    }
    for (const p of projects) {
      if (p.path && !map.has(p.path)) {
        map.set(p.path, p);
      }
    }
    if (activeCwd && !map.has(activeCwd)) {
      map.set(activeCwd, { name: activeCwd.split(/[\\/]/).at(-1) || activeCwd, path: activeCwd });
    }
    return [...map.values()];
  }, [session?.id, session?.cwd, session?.title, projects, activeCwd]);

  const loadSnapshot = useCallback(async () => {
    if (!window.echora) return;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (effectiveCwd) params.set('cwd', effectiveCwd);
      const path = params.toString() ? `/custom/resources?${params.toString()}` : '/custom/resources';
      const data = await window.echora.request<CustomResourcesSnapshot>('GET', path, undefined, requestDeviceId);
      setSnapshot(data);
    } catch (cause) {
      setSnapshot(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [effectiveCwd, requestDeviceId]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const applyUpdatedSnapshot = useCallback((next: CustomResourcesSnapshot, message?: string) => {
    setSnapshot(next);
    setError(null);
    if (message) setNotice(message);
    notifyCommandCatalogInvalidated();
  }, []);

  const currentDevice = useMemo(
    () => devices.find((d) => d.id === selectedDeviceId) ?? null,
    [devices, selectedDeviceId],
  );

  const visibleSkills = useMemo(
    () =>
      snapshot
        ? filterCustomSkills(snapshot.skills, {
            scope: scopeFilter,
            harness: harnessFilter,
            query,
          })
        : [],
    [snapshot, scopeFilter, harnessFilter, query],
  );

  const visibleMcpServers = useMemo(
    () =>
      snapshot
        ? filterCustomMcpServers(snapshot.mcpServers, {
            scope: scopeFilter,
            harness: harnessFilter,
            query,
          })
        : [],
    [snapshot, scopeFilter, harnessFilter, query],
  );

  const visibleExtensions = useMemo(
    () =>
      snapshot
        ? filterCustomExtensions(snapshot.extensions, {
            scope: scopeFilter,
            harness: harnessFilter,
            onlyEnabled: extensionFilter === 'enabled',
            query,
          })
        : [],
    [snapshot, scopeFilter, harnessFilter, extensionFilter, query],
  );

  const visibleTemplates = useMemo(
    () =>
      snapshot
        ? filterCustomTemplates(snapshot.promptTemplates, {
            scope: scopeFilter,
            harness: harnessFilter,
            query,
          })
        : [],
    [snapshot, scopeFilter, harnessFilter, query],
  );

  async function runResourceAction(key: string, action: () => Promise<void>, clearNotice = true) {
    setBusyKey(key);
    setError(null);
    if (clearNotice) setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyKey(null);
    }
  }

  // ---- Skill handlers ----

  function handleSkillHarnessChange(next: CustomHarnessScope) {
    setSkillHarness(next);
    setSkillSyncTargets(next === 'universal' ? [...HARNESS_ORDER] : [next]);
  }

  async function handleImportSkill() {
    if (!skillSourceInput.trim()) {
      setError('请输入本地路径或 Git 仓库地址。');
      return;
    }
    if (skillScope === 'project' && !effectiveCwd) {
      setError('项目作用域需要先选择当前项目目录。');
      return;
    }
    const resolvedSyncTargets = resolveSkillSubmitSyncTargets(skillHarness, skillSyncTargets);
    await runResourceAction('skill:import', async () => {
      const result = await window.echora.request<{ imported: string[]; snapshot: CustomResourcesSnapshot }>(
        'POST',
        '/custom/skills/import',
        {
          scope: skillScope,
          harness: skillHarness,
          ...(resolvedSyncTargets ? { syncTargets: resolvedSyncTargets } : {}),
          source: skillSourceInput.trim(),
          sourceType: skillSourceType,
          ...(skillImportName.trim() ? { name: skillImportName.trim() } : {}),
          ...(skillImportSubpath.trim() ? { subpath: skillImportSubpath.trim() } : {}),
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setSkillPanelMode('none');
      setSkillSourceInput('');
      setSkillImportName('');
      setSkillImportSubpath('');
      applyUpdatedSnapshot(result.snapshot, `已导入 ${result.imported.length} 个技能。`);
    });
  }

  async function handleCreateSkill() {
    if (!skillCreateName.trim()) {
      setError('请输入技能名称。');
      return;
    }
    if (skillScope === 'project' && !effectiveCwd) {
      setError('项目作用域需要先选择当前项目目录。');
      return;
    }
    const resolvedSyncTargets = resolveSkillSubmitSyncTargets(skillHarness, skillSyncTargets);
    await runResourceAction('skill:create', async () => {
      const createdName = skillCreateName.trim();
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/skills/create',
        {
          scope: skillScope,
          harness: skillHarness,
          ...(resolvedSyncTargets ? { syncTargets: resolvedSyncTargets } : {}),
          name: createdName,
          description: skillCreateDesc.trim(),
          content: skillCreateBody,
          disableModelInvocation: skillDisableModel,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setSkillPanelMode('none');
      setSkillCreateName('');
      setSkillCreateDesc('');
      setSkillCreateBody('');
      setSkillDisableModel(false);
      applyUpdatedSnapshot(next, `已创建技能「${createdName}」。`);
    });
  }

  async function handleOpenSkillEditor(skill: CustomSkillItem) {
    await runResourceAction(`skill:read:${skill.id}`, async () => {
      const params = new URLSearchParams({ path: skill.filePath });
      if (effectiveCwd) params.set('cwd', effectiveCwd);
      const data = await window.echora.request<CustomSkillContent>(
        'GET',
        `/custom/skills/content?${params.toString()}`,
        undefined,
        requestDeviceId,
      );
      setEditor({
        kind: 'skill',
        filePath: data.filePath,
        name: data.name,
        scope: data.scope,
        content: data.content,
        originalContent: data.content,
        editable: data.editable,
        saving: false,
      });
    }, false);
  }

  async function handleSyncSkill(skill: CustomSkillItem, targets: AgentHarnessId[]) {
    if (targets.length === 0) {
      setError('请至少选择一个同步目标引擎。');
      return;
    }
    await runResourceAction(`skill:sync:${skill.id}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/skills/sync',
        {
          path: skill.filePath,
          targets,
          scope: skill.scope,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setSyncDialog(null);
      applyUpdatedSnapshot(next, `已同步技能「${skill.name}」到 ${targets.map(harnessDisplayName).join('、')}。`);
    });
  }

  async function handleToggleSkill(skill: CustomSkillItem) {
    if (!isSkillToggleable(skill)) return;
    await runResourceAction(`skill:toggle:${skill.id}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/skills/toggle',
        {
          path: skill.filePath,
          enabled: !skill.enabled,
          scope: skill.scope,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      applyUpdatedSnapshot(next, `${!skill.enabled ? '已启用' : '已停用'}技能「${skill.name}」。`);
    });
  }

  async function handleUpdateSkill(skill: CustomSkillItem) {
    await runResourceAction(`skill:update:${skill.id}`, async () => {
      const result = await window.echora.request<{ updated: boolean; message: string; snapshot: CustomResourcesSnapshot }>(
        'POST',
        '/custom/skills/update',
        {
          path: skill.filePath,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      applyUpdatedSnapshot(result.snapshot, `${skill.name}：${result.message}`);
    });
  }

  async function handleRemoveSkill(skill: CustomSkillItem) {
    await runResourceAction(`skill:remove:${skill.id}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/skills/remove',
        {
          path: skill.filePath,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setConfirmDeleteKey(null);
      applyUpdatedSnapshot(next, `已移除技能「${skill.name}」。`);
    });
  }

  // ---- MCP handlers ----

  async function handleSaveMcp() {
    if (!mcpForm) return;
    if (!mcpForm.name.trim()) {
      setError('请输入 MCP 服务器名称。');
      return;
    }
    if (mcpForm.scope === 'project' && !effectiveCwd) {
      setError('项目作用域需要先选择当前项目目录。');
      return;
    }
    if (mcpForm.transport === 'stdio' && !mcpForm.command.trim()) {
      setError('本地 stdio MCP 服务器需要填写启动命令。');
      return;
    }
    if (mcpForm.transport === 'http' && !mcpForm.url.trim()) {
      setError('远程 HTTP MCP 服务器需要填写服务地址 URL。');
      return;
    }

    await runResourceAction('mcp:save', async () => {
      const timeoutNum = mcpForm.timeout.trim() ? Number(mcpForm.timeout.trim()) : null;
      const body = {
        scope: mcpForm.scope,
        transport: mcpForm.transport,
        enabled: mcpForm.enabled,
        exposure: mcpForm.exposure,
        description: mcpForm.description.trim() || null,
        timeout: timeoutNum && Number.isFinite(timeoutNum) && timeoutNum > 0 ? Math.round(timeoutNum) : null,
        ...(mcpForm.transport === 'stdio'
          ? {
              command: mcpForm.command.trim(),
              args: parseArgsInput(mcpForm.argsText),
              cwd: mcpForm.cwd.trim() || null,
              env: serializeKvDrafts(mcpForm.env),
            }
          : {
              url: mcpForm.url.trim(),
              headers: serializeKvDrafts(mcpForm.headers),
            }),
        ...(effectiveCwd ? { projectCwd: effectiveCwd } : {}),
      };

      const savedName = mcpForm.name.trim();
      const next = mcpForm.mode === 'create'
        ? await window.echora.request<CustomResourcesSnapshot>(
            'POST',
            '/custom/mcp/servers',
            { name: savedName, ...body },
            requestDeviceId,
          )
        : await window.echora.request<CustomResourcesSnapshot>(
            'PATCH',
            `/custom/mcp/servers/${encodeURIComponent(savedName)}`,
            body,
            requestDeviceId,
          );
      setMcpForm(null);
      applyUpdatedSnapshot(next, `已保存 MCP 服务器「${savedName}」。`);
    });
  }

  async function handleToggleMcp(server: CustomMcpServerItem) {
    if (!isMcpServerMutable(server)) return;
    const serverKey = mcpServerKey(server);
    await runResourceAction(`mcp:toggle:${serverKey}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        `/custom/mcp/servers/${encodeURIComponent(server.name)}/toggle`,
        {
          enabled: !server.enabled,
          scope: server.scope,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      applyUpdatedSnapshot(next, `${!server.enabled ? '已启用' : '已停用'} MCP 服务器「${server.name}」。`);
    });
  }

  async function handleTestMcp(server: CustomMcpServerItem) {
    const serverKey = mcpServerKey(server);
    const key = `mcp:${serverKey}`;
    await runResourceAction(`mcp:test:${serverKey}`, async () => {
      const response = await window.echora.request<{ result: CustomMcpTestResult; snapshot: CustomResourcesSnapshot }>(
        'POST',
        `/custom/mcp/servers/${encodeURIComponent(server.name)}/test`,
        {
          scope: server.scope,
          ...(server.harness && server.harness !== 'universal' ? { harness: server.harness } : {}),
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setExpandedItems((prev) => ({ ...prev, [key]: true }));
      const message = response.result.status === 'connected'
        ? `MCP「${server.name}」连接成功（${response.result.latencyMs}ms，发现 ${response.result.tools.length} 个工具）。`
        : `MCP「${server.name}」测试未通过：${response.result.error ?? response.result.status}`;
      applyUpdatedSnapshot(response.snapshot, message);
    });
  }

  async function handleSyncMcp(server: CustomMcpServerItem, targets: AgentHarnessId[]) {
    if (!isMcpServerSyncable(server)) return;
    if (targets.length === 0) {
      setError('请至少选择一个同步目标引擎。');
      return;
    }
    const serverKey = mcpServerKey(server);
    await runResourceAction(`mcp:sync:${serverKey}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        `/custom/mcp/servers/${encodeURIComponent(server.name)}/sync`,
        {
          scope: server.scope,
          targets,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setSyncDialog(null);
      applyUpdatedSnapshot(next, `已同步 MCP 服务器「${server.name}」到 ${targets.map(harnessDisplayName).join('、')}。`);
    });
  }

  async function handleRemoveMcp(server: CustomMcpServerItem) {
    if (!isMcpServerRemovable(server)) return;
    const serverKey = mcpServerKey(server);
    await runResourceAction(`mcp:remove:${serverKey}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        `/custom/mcp/servers/${encodeURIComponent(server.name)}/remove`,
        {
          scope: server.scope,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setConfirmDeleteKey(null);
      applyUpdatedSnapshot(next, `已移除 MCP 服务器「${server.name}」。`);
    });
  }

  // ---- Extension handlers ----

  async function handleInstallExtension() {
    if (!extSourceInput.trim()) {
      setError('请输入 npm 包名（npm:...）、Git 仓库地址或本地扩展路径。');
      return;
    }
    if (extScope === 'project' && !effectiveCwd) {
      setError('项目作用域需要先选择当前项目目录。');
      return;
    }
    await runResourceAction('ext:install', async () => {
      const installedSource = extSourceInput.trim();
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/extensions/install',
        {
          scope: extScope,
          source: installedSource,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setExtInstallOpen(false);
      setExtSourceInput('');
      applyUpdatedSnapshot(next, `已安装扩展「${installedSource}」。`);
    });
  }

  async function handleToggleExtension(ext: CustomExtensionItem) {
    if (!isExtensionMutable(ext)) return;
    await runResourceAction(`ext:toggle:${ext.id}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/extensions/toggle',
        {
          id: ext.id,
          enabled: !ext.enabled,
          scope: ext.scope,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      applyUpdatedSnapshot(next, `${!ext.enabled ? '已启用' : '已停用'}扩展「${ext.name}」。`);
    });
  }

  async function handleUpdateExtension(ext: CustomExtensionItem) {
    if (!isExtensionMutable(ext)) return;
    await runResourceAction(`ext:update:${ext.id}`, async () => {
      const result = await window.echora.request<{ updated: boolean; message: string; snapshot: CustomResourcesSnapshot }>(
        'POST',
        '/custom/extensions/update',
        {
          id: ext.id,
          scope: ext.scope,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      applyUpdatedSnapshot(result.snapshot, `${ext.name}：${result.message}`);
    });
  }

  async function handleRemoveExtension(ext: CustomExtensionItem) {
    if (!isExtensionMutable(ext)) return;
    await runResourceAction(`ext:remove:${ext.id}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/extensions/remove',
        {
          id: ext.id,
          scope: ext.scope,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setConfirmDeleteKey(null);
      applyUpdatedSnapshot(next, `已卸载扩展「${ext.name}」。`);
    });
  }

  // ---- Prompt Template handlers ----

  async function handleOpenTemplateEditor(filePath: string) {
    await runResourceAction(`tpl:read:${filePath}`, async () => {
      const params = new URLSearchParams({ path: filePath });
      if (effectiveCwd) params.set('cwd', effectiveCwd);
      const data = await window.echora.request<{
        filePath: string;
        name: string;
        scope: CustomResourceScope;
        content: string;
        editable: boolean;
      }>('GET', `/custom/templates/content?${params.toString()}`, undefined, requestDeviceId);
      setEditor({
        kind: 'template',
        filePath: data.filePath,
        name: data.name,
        scope: data.scope,
        content: data.content,
        originalContent: data.content,
        editable: data.editable,
        saving: false,
      });
    }, false);
  }

  async function handleCreateTemplate() {
    if (!tplName.trim()) {
      setError('请输入提示词模板名称。');
      return;
    }
    if (tplScope === 'project' && !effectiveCwd) {
      setError('项目作用域需要先选择当前项目目录。');
      return;
    }
    await runResourceAction('tpl:create', async () => {
      const createdName = tplName.trim();
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/templates/create',
        {
          scope: tplScope,
          name: createdName,
          ...(tplDesc.trim() ? { description: tplDesc.trim() } : {}),
          content: tplBody,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setTplCreateOpen(false);
      setTplName('');
      setTplDesc('');
      setTplBody('');
      applyUpdatedSnapshot(next, `已创建提示词模板「${createdName}」。`);
    });
  }

  async function handleRemoveTemplate(filePath: string, name: string) {
    await runResourceAction(`tpl:remove:${filePath}`, async () => {
      const next = await window.echora.request<CustomResourcesSnapshot>(
        'POST',
        '/custom/templates/remove',
        {
          path: filePath,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      setConfirmDeleteKey(null);
      applyUpdatedSnapshot(next, `已移除提示词模板「${name}」。`);
    });
  }

  async function handleSaveEditor() {
    if (!editor || !editor.editable) return;
    setEditor((prev) => (prev ? { ...prev, saving: true } : null));
    setError(null);
    try {
      const endpoint = editor.kind === 'skill' ? '/custom/skills/content' : '/custom/templates/content';
      await window.echora.request(
        'PATCH',
        endpoint,
        {
          path: editor.filePath,
          content: editor.content,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        },
        requestDeviceId,
      );
      const savedName = editor.name;
      setEditor(null);
      setNotice(`已保存「${savedName}」内容。`);
      notifyCommandCatalogInvalidated();
      await loadSnapshot();
    } catch (cause) {
      setEditor((prev) => (prev ? { ...prev, saving: false } : null));
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function pickLocalPath(kind: 'file' | 'directory' | 'any', title: string): Promise<string | null> {
    if (selectedDeviceId !== 'local') return null;
    return window.echora.chooseLocalPath({ kind, title });
  }

  function openPrimaryCreateAction() {
    setError(null);
    setNotice(null);
    const defaultScope: CustomResourceScope = scopeFilter === 'project' && effectiveCwd ? 'project' : 'global';
    if (tab === 'extensions') {
      setExtScope(defaultScope);
      setExtInstallOpen((open) => !open);
    } else if (tab === 'skills') {
      setSkillScope(defaultScope);
      setSkillPanelMode((mode) => (mode === 'import' ? 'none' : 'import'));
    } else if (tab === 'mcp') {
      setMcpForm((current) => (current ? null : defaultMcpForm(defaultScope)));
    } else {
      setTplScope(defaultScope);
      setTplCreateOpen((open) => !open);
    }
  }

  const title =
    tab === 'skills' ? '技能' : tab === 'mcp' ? 'MCP' : tab === 'templates' ? '提示词模板' : '插件';
  const searchPlaceholder =
    tab === 'skills'
      ? '搜索技能'
      : tab === 'mcp'
        ? '搜索 MCP 服务器与工具'
        : tab === 'templates'
          ? '搜索提示词模板'
          : '搜索插件、工具与命令';
  const addButtonLabel =
    tab === 'skills'
      ? '导入技能'
      : tab === 'mcp'
        ? '添加 MCP'
        : tab === 'templates'
          ? '新建模板'
          : '安装扩展';

  const activeExtensionCount = snapshot?.extensions.filter((e) => e.active).length ?? 0;
  const activeSkillCount = snapshot?.skills.filter((s) => s.active).length ?? 0;
  const connectedMcpCount = snapshot?.mcpServers.filter((m) => m.status === 'connected').length ?? 0;
  const enabledMcpCount = snapshot?.mcpServers.filter((m) => m.enabled).length ?? 0;

  const directoryMainContent = (
    <>
      {!embedded && (
        <header className="reference-directory-toolbar">
          <span className="reference-toolbar-spacer" />
          {!sidebarOpen && (
            <button
              type="button"
              className="reference-directory-refresh"
              aria-label="读取项目资源"
              title="刷新"
              disabled={loading}
              onClick={() => {
                notifyCommandCatalogInvalidated();
                void loadSnapshot();
              }}
            >
              <Icon name="settings-refresh" />
            </button>
          )}
          <button
            type="button"
            className="reference-directory-add"
            onClick={openPrimaryCreateAction}
          >
            {addButtonLabel}
          </button>
        </header>
      )}
      <div className="reference-directory-scroll">
        <div className="reference-directory-content">
          <div className="reference-directory-heading">
            <h1 aria-label="Custom">{embedded ? '插件' : title}</h1>
            <p>
              {embedded
                ? '按设备与作用范围管理插件、技能、MCP 服务器与提示词模板'
                : tab === 'skills'
                  ? '导入、创建、编辑、更新与启停当前执行设备上的 Agent 技能'
                  : tab === 'extensions'
                    ? '安装、更新、启停与卸载 Pi 扩展，查看扩展注册的工具与命令'
                    : tab === 'mcp'
                      ? '管理本地 stdio 与远程 HTTP MCP 服务器，测试连接并查看可用工具'
                      : '管理全局与当前项目中的提示词模板'}
            </p>
          </div>

          {embedded && (
            <div className="reference-embedded-tabs">
              {(
                [
                  { id: 'extensions', name: '插件', count: snapshot?.extensions.length ?? null },
                  { id: 'skills', name: '技能', count: snapshot?.skills.length ?? null },
                  { id: 'mcp', name: 'MCP', count: snapshot?.mcpServers.length ?? null },
                  { id: 'templates', name: 'Prompts', count: snapshot?.promptTemplates.length ?? null },
                ] as const
              ).map((item) => (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={tab === item.id}
                  className={tab === item.id ? 'selected' : ''}
                  onClick={() => {
                    setTab(item.id);
                    setQuery('');
                  }}
                >
                  {item.name}
                  {item.count !== null && ` ${item.count}`}
                </button>
              ))}
            </div>
          )}

          {/* Execution Device & Scope Context Bar */}
          <section className="custom-context-card" aria-label="执行设备与作用范围">
            <div className="custom-context-row">
              <div className="custom-context-group">
                <span className="custom-context-label">执行设备</span>
                <div className="reference-select-wrap">
                  <select
                    aria-label="选择执行设备"
                    className="custom-select"
                    value={selectedDeviceId}
                    onChange={(event) => {
                      setSelectedDeviceId(event.target.value);
                      setConfirmDeleteKey(null);
                    }}
                  >
                    {devices.length > 0 ? (
                      devices.map((dev) => (
                        <option key={dev.id} value={dev.id}>
                          {dev.mode === 'local' ? `本机 · ${dev.name}` : `远端 · ${dev.name}`} ({dev.platform})
                          {!dev.connected ? ' [离线]' : ''}
                        </option>
                      ))
                    ) : (
                      <option value="local">本机</option>
                    )}
                  </select>
                  <Icon name="chevron-down" size={12} className="reference-select-chevron" />
                </div>

                <span className="custom-context-label">项目目录</span>
                {selectedDeviceId === 'local' ? (
                  <div className="reference-select-wrap">
                    <select
                      aria-label="选择项目目录"
                      className="custom-select"
                      value={selectedProjectCwd}
                      onChange={(event) => setSelectedProjectCwd(event.target.value)}
                    >
                      <option value="">仅全局配置（未绑定项目）</option>
                      {projectOptions.map((option) => (
                        <option key={option.path} value={option.path}>
                          {option.name}
                        </option>
                      ))}
                    </select>
                    <Icon name="chevron-down" size={12} className="reference-select-chevron" />
                  </div>
                ) : (
                  <input
                    aria-label="远端项目目录"
                    className="custom-input"
                    style={{ width: 220 }}
                    placeholder="可选：远端项目绝对路径"
                    value={remoteCwdDraft}
                    onChange={(event) => setRemoteCwdDraft(event.target.value)}
                  />
                )}
              </div>

              <div className="custom-action-bar">
                {embedded && (
                  <>
                    <button
                      type="button"
                      className="custom-secondary-btn custom-btn-sm"
                      disabled={loading}
                      onClick={() => {
                        notifyCommandCatalogInvalidated();
                        void loadSnapshot();
                      }}
                    >
                      刷新
                    </button>
                    <button
                      type="button"
                      className="custom-primary-btn custom-btn-sm"
                      onClick={openPrimaryCreateAction}
                    >
                      {addButtonLabel}
                    </button>
                  </>
                )}
                {tab === 'skills' && (
                  <button
                    type="button"
                    className="custom-secondary-btn custom-btn-sm"
                    onClick={() => {
                      setSkillScope(scopeFilter === 'project' && effectiveCwd ? 'project' : 'global');
                      setSkillPanelMode((m) => (m === 'create' ? 'none' : 'create'));
                    }}
                  >
                    新建技能
                  </button>
                )}
              </div>
            </div>

            {snapshot && (
              <div className="custom-device-meta">
                <span className="custom-sidebar-status-line">
                  <span className={`custom-status-dot ${currentDevice && !currentDevice.connected ? 'offline' : ''}`} />
                  设备：{snapshot.device.name} ({snapshot.device.platform} · {snapshot.device.mode === 'local' ? '本机' : '远端'})
                </span>
                <span>
                  生效状态：{activeExtensionCount}/{snapshot.extensions.length} 插件 · {activeSkillCount}/{snapshot.skills.length} 技能 · {connectedMcpCount > 0 ? `${connectedMcpCount} 已连接 / ` : ''}{enabledMcpCount}/{snapshot.mcpServers.length} MCP
                </span>
                <span>
                  全局目录：<code>{snapshot.agentDir}</code>
                </span>
                {snapshot.cwd && (
                  <span>
                    项目目录：<code>{snapshot.cwd}</code>
                  </span>
                )}
              </div>
            )}
          </section>

          {/* Search & Scope Controls */}
          <div className="reference-directory-controls">
            <label className="reference-directory-search">
              <Icon name="search" />
              <input
                aria-label="搜索资源"
                placeholder={searchPlaceholder}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <div className="reference-directory-scopes" role="group" aria-label="作用范围筛选">
              {(
                [
                  { id: 'all', label: '全部' },
                  { id: 'global', label: '全局' },
                  { id: 'project', label: '项目' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={scopeFilter === item.id ? 'selected' : ''}
                  aria-pressed={scopeFilter === item.id}
                  onClick={() => setScopeFilter(item.id)}
                >
                  <span className="reference-directory-scope-label">{item.label}</span>
                </button>
              ))}
            </div>
            <div className="reference-directory-scopes" role="group" aria-label="Agent 引擎筛选">
              {CUSTOM_HARNESS_FILTERS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={harnessFilter === item.id ? 'selected' : ''}
                  aria-pressed={harnessFilter === item.id}
                  onClick={() => setHarnessFilter(item.id)}
                >
                  <span className="reference-directory-scope-label">{item.label}</span>
                </button>
              ))}
            </div>
            {tab === 'extensions' && (
              <div className="reference-directory-scopes" role="group" aria-label="插件状态筛选">
                <button
                  type="button"
                  className={extensionFilter === 'all' ? 'selected' : ''}
                  aria-pressed={extensionFilter === 'all'}
                  onClick={() => setExtensionFilter('all')}
                >
                  <span className="reference-directory-scope-label">全部</span>
                </button>
                <button
                  type="button"
                  className={extensionFilter === 'enabled' ? 'selected' : ''}
                  aria-pressed={extensionFilter === 'enabled'}
                  onClick={() => setExtensionFilter('enabled')}
                >
                  <span className="reference-directory-scope-label">已启用</span>
                </button>
              </div>
            )}
          </div>

          {notice && (
            <div className="custom-notice-banner" role="status">
              <span>{notice}</span>
              <button type="button" onClick={() => setNotice(null)}>关闭</button>
            </div>
          )}

          {error && (
            <div className="reference-state-card reference-page-error" role="alert">
              {error}
              <button type="button" onClick={() => void loadSnapshot()}>重试</button>
            </div>
          )}

          {snapshot?.diagnostics
            .filter((d) =>
              (tab === 'skills' && d.category === 'skills')
              || (tab === 'mcp' && d.category === 'mcp')
              || (tab === 'extensions' && d.category === 'extensions')
              || (tab === 'templates' && d.category === 'prompts'),
            )
            .map((item, index) => (
              <div className="reference-state-card reference-page-error" key={`${item.category}-${index}`}>
                {item.message}
              </div>
            ))}

          {/* ---- Skills Forms ---- */}
          {tab === 'skills' && skillPanelMode === 'import' && (
            <section className="custom-form-panel" aria-label="导入技能表单">
              <div className="custom-form-header">
                <h2>从本地目录或 Git 仓库导入技能</h2>
                <button type="button" className="custom-secondary-btn custom-btn-sm" onClick={() => setSkillPanelMode('none')}>
                  取消
                </button>
              </div>
              <div className="custom-form-grid">
                <div className="custom-form-field">
                  <label htmlFor="custom-skill-scope">作用范围</label>
                  <select
                    id="custom-skill-scope"
                    className="custom-select"
                    value={skillScope}
                    onChange={(event) => setSkillScope(event.target.value as CustomResourceScope)}
                  >
                    <option value="global">全局（{snapshot?.agentDir ? `${snapshot.agentDir}/skills` : '用户级'}）</option>
                    <option value="project" disabled={!effectiveCwd}>
                      项目（{effectiveCwd ? `${effectiveCwd}/.pi/skills` : '请先选择项目目录'}）
                    </option>
                  </select>
                </div>
                <div className="custom-form-field">
                  <label htmlFor="custom-skill-harness">目标引擎 / 同步模式</label>
                  <select
                    id="custom-skill-harness"
                    className="custom-select"
                    value={skillHarness}
                    onChange={(event) => handleSkillHarnessChange(event.target.value as CustomHarnessScope)}
                  >
                    <option value="universal">Universal Sync（跨引擎同步）</option>
                    <option value="pi">Pi</option>
                    <option value="codex">Codex</option>
                    <option value="claude-code">Claude Code</option>
                    <option value="antigravity">Antigravity</option>
                  </select>
                </div>
                {skillHarness === 'universal' && (
                  <div className="custom-form-field full">
                    <span className="custom-field-label">同步目标引擎（可选）</span>
                    <div className="custom-sync-targets-row">
                      {SYNC_TARGET_HARNESSES.map((target) => {
                        const checked = skillSyncTargets.includes(target.id);
                        return (
                          <label key={target.id} className="custom-checkbox-row">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setSkillSyncTargets((prev) =>
                                  e.target.checked
                                    ? Array.from(new Set([...prev, target.id]))
                                    : prev.filter((id) => id !== target.id),
                                );
                              }}
                            />
                            <span>{target.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div className="custom-form-field">
                  <label htmlFor="custom-skill-source-type">来源类型</label>
                  <select
                    id="custom-skill-source-type"
                    className="custom-select"
                    value={skillSourceType}
                    onChange={(event) => setSkillSourceType(event.target.value as 'local' | 'git')}
                  >
                    <option value="local">本地目录 / SKILL.md 文件</option>
                    <option value="git">Git 仓库 URL</option>
                  </select>
                </div>
                <div className="custom-form-field full">
                  <label htmlFor="custom-skill-source">
                    {skillSourceType === 'local' ? '本地技能目录或 Markdown 文件路径' : 'Git 仓库地址'}
                  </label>
                  <div className="custom-input-with-btn">
                    <input
                      id="custom-skill-source"
                      className="custom-input"
                      placeholder={skillSourceType === 'local' ? '/path/to/my-skill 或 /path/to/SKILL.md' : 'https://github.com/org/skills-repo.git'}
                      value={skillSourceInput}
                      onChange={(event) => setSkillSourceInput(event.target.value)}
                    />
                    {skillSourceType === 'local' && selectedDeviceId === 'local' && (
                      <button
                        type="button"
                        className="custom-secondary-btn"
                        onClick={async () => {
                          const picked = await pickLocalPath('any', '选择本地技能目录或文件');
                          if (picked) setSkillSourceInput(picked);
                        }}
                      >
                        浏览…
                      </button>
                    )}
                  </div>
                </div>
                <div className="custom-form-field">
                  <label htmlFor="custom-skill-name-override">目标目录名（可选）</label>
                  <input
                    id="custom-skill-name-override"
                    className="custom-input"
                    placeholder="默认沿用源目录或仓库名"
                    value={skillImportName}
                    onChange={(event) => setSkillImportName(event.target.value)}
                  />
                </div>
                <div className="custom-form-field">
                  <label htmlFor="custom-skill-subpath">子路径（可选）</label>
                  <input
                    id="custom-skill-subpath"
                    className="custom-input"
                    placeholder="例如：skills/code-review"
                    value={skillImportSubpath}
                    onChange={(event) => setSkillImportSubpath(event.target.value)}
                  />
                </div>
              </div>
              <div className="custom-form-footer">
                <button type="button" className="custom-secondary-btn" onClick={() => setSkillPanelMode('none')}>
                  取消
                </button>
                <button
                  type="button"
                  className="custom-primary-btn"
                  disabled={busyKey === 'skill:import'}
                  onClick={() => void handleImportSkill()}
                >
                  {busyKey === 'skill:import' ? '正在导入…' : '确认导入'}
                </button>
              </div>
            </section>
          )}

          {tab === 'skills' && skillPanelMode === 'create' && (
            <section className="custom-form-panel" aria-label="新建技能表单">
              <div className="custom-form-header">
                <h2>新建技能</h2>
                <button type="button" className="custom-secondary-btn custom-btn-sm" onClick={() => setSkillPanelMode('none')}>
                  取消
                </button>
              </div>
              <div className="custom-form-grid">
                <div className="custom-form-field">
                  <label htmlFor="custom-new-skill-scope">作用范围</label>
                  <select
                    id="custom-new-skill-scope"
                    className="custom-select"
                    value={skillScope}
                    onChange={(event) => setSkillScope(event.target.value as CustomResourceScope)}
                  >
                    <option value="global">全局</option>
                    <option value="project" disabled={!effectiveCwd}>项目</option>
                  </select>
                </div>
                <div className="custom-form-field">
                  <label htmlFor="custom-new-skill-harness">目标引擎 / 同步模式</label>
                  <select
                    id="custom-new-skill-harness"
                    className="custom-select"
                    value={skillHarness}
                    onChange={(event) => handleSkillHarnessChange(event.target.value as CustomHarnessScope)}
                  >
                    <option value="universal">Universal Sync（跨引擎同步）</option>
                    <option value="pi">Pi</option>
                    <option value="codex">Codex</option>
                    <option value="claude-code">Claude Code</option>
                    <option value="antigravity">Antigravity</option>
                  </select>
                </div>
                {skillHarness === 'universal' && (
                  <div className="custom-form-field full">
                    <span className="custom-field-label">同步目标引擎（可选）</span>
                    <div className="custom-sync-targets-row">
                      {SYNC_TARGET_HARNESSES.map((target) => {
                        const checked = skillSyncTargets.includes(target.id);
                        return (
                          <label key={target.id} className="custom-checkbox-row">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setSkillSyncTargets((prev) =>
                                  e.target.checked
                                    ? Array.from(new Set([...prev, target.id]))
                                    : prev.filter((id) => id !== target.id),
                                );
                              }}
                            />
                            <span>{target.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div className="custom-form-field">
                  <label htmlFor="custom-new-skill-name">技能名称</label>
                  <input
                    id="custom-new-skill-name"
                    className="custom-input"
                    placeholder="例如：release-checklist"
                    value={skillCreateName}
                    onChange={(event) => setSkillCreateName(event.target.value)}
                  />
                </div>
                <div className="custom-form-field full">
                  <label htmlFor="custom-new-skill-desc">简介</label>
                  <input
                    id="custom-new-skill-desc"
                    className="custom-input"
                    placeholder="简要说明何时触发及技能用途"
                    value={skillCreateDesc}
                    onChange={(event) => setSkillCreateDesc(event.target.value)}
                  />
                </div>
                <div className="custom-form-field full">
                  <label htmlFor="custom-new-skill-body">SKILL.md 正文</label>
                  <textarea
                    id="custom-new-skill-body"
                    className="custom-textarea"
                    placeholder="# 使用步骤&#10;1. 检查变更&#10;2. 运行测试"
                    value={skillCreateBody}
                    onChange={(event) => setSkillCreateBody(event.target.value)}
                  />
                </div>
                <div className="custom-form-field full">
                  <label className="custom-checkbox-row">
                    <input
                      type="checkbox"
                      checked={skillDisableModel}
                      onChange={(event) => setSkillDisableModel(event.target.checked)}
                    />
                    仅允许通过 `/skill:` 手动触发（禁止模型自动调用）
                  </label>
                </div>
              </div>
              <div className="custom-form-footer">
                <button type="button" className="custom-secondary-btn" onClick={() => setSkillPanelMode('none')}>
                  取消
                </button>
                <button
                  type="button"
                  className="custom-primary-btn"
                  disabled={busyKey === 'skill:create'}
                  onClick={() => void handleCreateSkill()}
                >
                  {busyKey === 'skill:create' ? '正在创建…' : '创建技能'}
                </button>
              </div>
            </section>
          )}

          {/* ---- MCP Add / Edit Form ---- */}
          {tab === 'mcp' && mcpForm && (
            <section className="custom-form-panel" aria-label="MCP 服务器配置表单">
              <div className="custom-form-header">
                <h2>{mcpForm.mode === 'create' ? '添加 MCP 服务器' : `编辑 MCP 服务器：${mcpForm.name}`}</h2>
                <button type="button" className="custom-secondary-btn custom-btn-sm" onClick={() => setMcpForm(null)}>
                  取消
                </button>
              </div>
              <div className="custom-form-grid">
                <div className="custom-form-field">
                  <label htmlFor="custom-mcp-name">服务器名称</label>
                  <input
                    id="custom-mcp-name"
                    className="custom-input"
                    disabled={mcpForm.mode === 'edit'}
                    placeholder="例如：filesystem 或 sentry"
                    value={mcpForm.name}
                    onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, name: event.target.value } : null))}
                  />
                </div>
                <div className="custom-form-field">
                  <label htmlFor="custom-mcp-scope">作用范围</label>
                  <select
                    id="custom-mcp-scope"
                    className="custom-select"
                    disabled={mcpForm.mode === 'edit'}
                    value={mcpForm.scope}
                    onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, scope: event.target.value as CustomResourceScope } : null))}
                  >
                    <option value="global">全局（{snapshot?.agentDir ? `${snapshot.agentDir}/mcp.json` : '全局 mcp.json'}）</option>
                    <option value="project" disabled={!effectiveCwd}>
                      项目（{effectiveCwd ? `${effectiveCwd}/.pi/mcp.json` : '请先选择项目目录'}）
                    </option>
                  </select>
                </div>
                <div className="custom-form-field">
                  <label htmlFor="custom-mcp-transport">连接方式</label>
                  <select
                    id="custom-mcp-transport"
                    className="custom-select"
                    value={mcpForm.transport}
                    onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, transport: event.target.value as CustomMcpTransport } : null))}
                  >
                    <option value="stdio">本地命令 (stdio)</option>
                    <option value="http">远程服务 (Streamable HTTP)</option>
                  </select>
                </div>
                <div className="custom-form-field">
                  <label htmlFor="custom-mcp-exposure">工具暴露模式</label>
                  <select
                    id="custom-mcp-exposure"
                    className="custom-select"
                    value={mcpForm.exposure}
                    onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, exposure: event.target.value as CustomMcpExposure } : null))}
                  >
                    <option value="direct">直接调用 (direct)</option>
                    <option value="deferred">按需检索 (deferred)</option>
                    <option value="codemode">Codemode (codemode)</option>
                    <option value="hidden">隐藏 (hidden)</option>
                  </select>
                </div>

                {mcpForm.transport === 'stdio' ? (
                  <>
                    <div className="custom-form-field">
                      <label htmlFor="custom-mcp-command">启动命令</label>
                      <input
                        id="custom-mcp-command"
                        className="custom-input"
                        placeholder="例如：npx 或 node"
                        value={mcpForm.command}
                        onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, command: event.target.value } : null))}
                      />
                    </div>
                    <div className="custom-form-field">
                      <label htmlFor="custom-mcp-args">参数</label>
                      <input
                        id="custom-mcp-args"
                        className="custom-input"
                        placeholder="例如：-y @modelcontextprotocol/server-filesystem ."
                        value={mcpForm.argsText}
                        onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, argsText: event.target.value } : null))}
                      />
                    </div>
                    <div className="custom-form-field">
                      <label htmlFor="custom-mcp-cwd">工作目录（可选）</label>
                      <input
                        id="custom-mcp-cwd"
                        className="custom-input"
                        placeholder="默认使用当前会话目录"
                        value={mcpForm.cwd}
                        onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, cwd: event.target.value } : null))}
                      />
                    </div>
                    <div className="custom-form-field">
                      <label htmlFor="custom-mcp-timeout">超时时间（秒）</label>
                      <input
                        id="custom-mcp-timeout"
                        type="number"
                        min={1}
                        max={600}
                        className="custom-input"
                        value={mcpForm.timeout}
                        onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, timeout: event.target.value } : null))}
                      />
                    </div>
                    <div className="custom-form-field full">
                      <label>环境变量（支持 `${'{ENV_NAME}'}` 引用）</label>
                      <div className="custom-kv-list">
                        {mcpForm.env.map((item) => (
                          <div className="custom-kv-row" key={item.id}>
                            <input
                              aria-label="环境变量名"
                              className="custom-input"
                              placeholder="KEY"
                              value={item.key}
                              onChange={(event) =>
                                setMcpForm((prev) => prev
                                  ? {
                                      ...prev,
                                      env: prev.env.map((row) => row.id === item.id ? { ...row, key: event.target.value } : row),
                                    }
                                  : null)
                              }
                            />
                            <input
                              aria-label="环境变量值"
                              className="custom-input"
                              type={item.secret && !item.value ? 'password' : 'text'}
                              placeholder={item.keepExisting ? '已保存（留空保留原值）' : '值或 ${ENV_VAR}'}
                              value={item.value}
                              onChange={(event) =>
                                setMcpForm((prev) => prev
                                  ? {
                                      ...prev,
                                      env: prev.env.map((row) =>
                                        row.id === item.id ? { ...row, value: event.target.value, keepExisting: false } : row),
                                    }
                                  : null)
                              }
                            />
                            <button
                              type="button"
                              className="custom-secondary-btn custom-btn-sm"
                              onClick={() =>
                                setMcpForm((prev) => prev
                                  ? { ...prev, env: prev.env.filter((row) => row.id !== item.id) }
                                  : null)
                              }
                            >
                              删除
                            </button>
                          </div>
                        ))}
                        <div>
                          <button
                            type="button"
                            className="custom-secondary-btn custom-btn-sm"
                            onClick={() =>
                              setMcpForm((prev) => prev
                                ? {
                                    ...prev,
                                    env: [...prev.env, { id: nextKvId(), key: '', value: '', secret: false, keepExisting: false }],
                                  }
                                : null)
                            }
                          >
                            + 添加环境变量
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="custom-form-field">
                      <label htmlFor="custom-mcp-url">远程服务 URL</label>
                      <input
                        id="custom-mcp-url"
                        className="custom-input"
                        placeholder="https://example.com/mcp"
                        value={mcpForm.url}
                        onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, url: event.target.value } : null))}
                      />
                    </div>
                    <div className="custom-form-field">
                      <label htmlFor="custom-mcp-http-timeout">超时时间（秒）</label>
                      <input
                        id="custom-mcp-http-timeout"
                        type="number"
                        min={1}
                        max={600}
                        className="custom-input"
                        value={mcpForm.timeout}
                        onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, timeout: event.target.value } : null))}
                      />
                    </div>
                    <div className="custom-form-field full">
                      <label>请求头 Headers（如 Authorization）</label>
                      <div className="custom-kv-list">
                        {mcpForm.headers.map((item) => (
                          <div className="custom-kv-row" key={item.id}>
                            <input
                              aria-label="请求头名称"
                              className="custom-input"
                              placeholder="Authorization"
                              value={item.key}
                              onChange={(event) =>
                                setMcpForm((prev) => prev
                                  ? {
                                      ...prev,
                                      headers: prev.headers.map((row) => row.id === item.id ? { ...row, key: event.target.value } : row),
                                    }
                                  : null)
                              }
                            />
                            <input
                              aria-label="请求头值"
                              className="custom-input"
                              type={item.secret && !item.value ? 'password' : 'text'}
                              placeholder={item.keepExisting ? '已保存（留空保留原值）' : 'Bearer ${API_TOKEN}'}
                              value={item.value}
                              onChange={(event) =>
                                setMcpForm((prev) => prev
                                  ? {
                                      ...prev,
                                      headers: prev.headers.map((row) =>
                                        row.id === item.id ? { ...row, value: event.target.value, keepExisting: false } : row),
                                    }
                                  : null)
                              }
                            />
                            <button
                              type="button"
                              className="custom-secondary-btn custom-btn-sm"
                              onClick={() =>
                                setMcpForm((prev) => prev
                                  ? { ...prev, headers: prev.headers.filter((row) => row.id !== item.id) }
                                  : null)
                              }
                            >
                              删除
                            </button>
                          </div>
                        ))}
                        <div>
                          <button
                            type="button"
                            className="custom-secondary-btn custom-btn-sm"
                            onClick={() =>
                              setMcpForm((prev) => prev
                                ? {
                                    ...prev,
                                    headers: [...prev.headers, { id: nextKvId(), key: '', value: '', secret: false, keepExisting: false }],
                                  }
                                : null)
                            }
                          >
                            + 添加请求头
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                )}

                <div className="custom-form-field full">
                  <label htmlFor="custom-mcp-desc">描述（可选）</label>
                  <input
                    id="custom-mcp-desc"
                    className="custom-input"
                    placeholder="帮助模型理解该 MCP 服务器提供的能力"
                    value={mcpForm.description}
                    onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, description: event.target.value } : null))}
                  />
                </div>
                <div className="custom-form-field full">
                  <label className="custom-checkbox-row">
                    <input
                      type="checkbox"
                      checked={mcpForm.enabled}
                      onChange={(event) => setMcpForm((prev) => (prev ? { ...prev, enabled: event.target.checked } : null))}
                    />
                    启用该 MCP 服务器
                  </label>
                </div>
              </div>
              <div className="custom-form-footer">
                <button type="button" className="custom-secondary-btn" onClick={() => setMcpForm(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="custom-primary-btn"
                  disabled={busyKey === 'mcp:save'}
                  onClick={() => void handleSaveMcp()}
                >
                  {busyKey === 'mcp:save' ? '正在保存…' : '保存配置'}
                </button>
              </div>
            </section>
          )}

          {/* ---- Extension Install Form ---- */}
          {tab === 'extensions' && extInstallOpen && (
            <section className="custom-form-panel" aria-label="安装 Pi 扩展表单">
              <div className="custom-form-header">
                <h2>安装 Pi 扩展</h2>
                <button type="button" className="custom-secondary-btn custom-btn-sm" onClick={() => setExtInstallOpen(false)}>
                  取消
                </button>
              </div>
              <div className="custom-form-grid">
                <div className="custom-form-field">
                  <label htmlFor="custom-ext-scope">安装范围</label>
                  <select
                    id="custom-ext-scope"
                    className="custom-select"
                    value={extScope}
                    onChange={(event) => setExtScope(event.target.value as CustomResourceScope)}
                  >
                    <option value="global">全局（用户级 settings.json）</option>
                    <option value="project" disabled={!effectiveCwd}>
                      项目（{effectiveCwd ? `${effectiveCwd}/.pi/settings.json` : '请先选择项目目录'}）
                    </option>
                  </select>
                </div>
                <div className="custom-form-field full">
                  <label htmlFor="custom-ext-source">扩展来源</label>
                  <div className="custom-input-with-btn">
                    <input
                      id="custom-ext-source"
                      className="custom-input"
                      placeholder="npm:@scope/pi-ext · https://github.com/org/ext.git · /local/path/to/ext.ts"
                      value={extSourceInput}
                      onChange={(event) => setExtSourceInput(event.target.value)}
                    />
                    {selectedDeviceId === 'local' && (
                      <button
                        type="button"
                        className="custom-secondary-btn"
                        onClick={async () => {
                          const picked = await pickLocalPath('any', '选择本地扩展文件或目录');
                          if (picked) setExtSourceInput(picked);
                        }}
                      >
                        浏览…
                      </button>
                    )}
                  </div>
                  <small>支持 npm 包（npm:包名）、Git 仓库 URL、本地 Pi 包目录或单个 .ts / .js 扩展模块。</small>
                </div>
              </div>
              <div className="custom-form-footer">
                <button type="button" className="custom-secondary-btn" onClick={() => setExtInstallOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="custom-primary-btn"
                  disabled={busyKey === 'ext:install'}
                  onClick={() => void handleInstallExtension()}
                >
                  {busyKey === 'ext:install' ? '正在安装…' : '确认安装'}
                </button>
              </div>
            </section>
          )}

          {/* ---- Prompt Template Create Form ---- */}
          {tab === 'templates' && tplCreateOpen && (
            <section className="custom-form-panel" aria-label="新建提示词模板表单">
              <div className="custom-form-header">
                <h2>新建提示词模板</h2>
                <button type="button" className="custom-secondary-btn custom-btn-sm" onClick={() => setTplCreateOpen(false)}>
                  取消
                </button>
              </div>
              <div className="custom-form-grid">
                <div className="custom-form-field">
                  <label htmlFor="custom-tpl-scope">作用范围</label>
                  <select
                    id="custom-tpl-scope"
                    className="custom-select"
                    value={tplScope}
                    onChange={(event) => setTplScope(event.target.value as CustomResourceScope)}
                  >
                    <option value="global">全局</option>
                    <option value="project" disabled={!effectiveCwd}>项目</option>
                  </select>
                </div>
                <div className="custom-form-field">
                  <label htmlFor="custom-tpl-name">模板命令名</label>
                  <input
                    id="custom-tpl-name"
                    className="custom-input"
                    placeholder="例如：review-pr（将在 Composer 中通过 /review-pr 调用）"
                    value={tplName}
                    onChange={(event) => setTplName(event.target.value)}
                  />
                </div>
                <div className="custom-form-field full">
                  <label htmlFor="custom-tpl-desc">说明（可选）</label>
                  <input
                    id="custom-tpl-desc"
                    className="custom-input"
                    placeholder="模板简短说明"
                    value={tplDesc}
                    onChange={(event) => setTplDesc(event.target.value)}
                  />
                </div>
                <div className="custom-form-field full">
                  <label htmlFor="custom-tpl-body">模板内容</label>
                  <textarea
                    id="custom-tpl-body"
                    className="custom-textarea"
                    placeholder="请审查以下改动：$ARGUMENTS"
                    value={tplBody}
                    onChange={(event) => setTplBody(event.target.value)}
                  />
                </div>
              </div>
              <div className="custom-form-footer">
                <button type="button" className="custom-secondary-btn" onClick={() => setTplCreateOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="custom-primary-btn"
                  disabled={busyKey === 'tpl:create'}
                  onClick={() => void handleCreateTemplate()}
                >
                  {busyKey === 'tpl:create' ? '正在创建…' : '创建模板'}
                </button>
              </div>
            </section>
          )}

          {/* ---- Resource List Body ---- */}
          {loading && !snapshot ? (
            <div className="reference-state-card">
              {tab === 'skills'
                ? '正在读取技能…'
                : tab === 'mcp'
                  ? '正在读取 MCP 配置…'
                  : tab === 'templates'
                    ? '正在读取提示词模板…'
                    : '正在读取插件目录…'}
            </div>
          ) : tab === 'skills' ? (
            <div className="custom-card-list" aria-label="技能列表">
              {visibleSkills.map((skill) => {
                const deleteKey = `skill:${skill.id}`;
                return (
                  <article
                    key={skill.id}
                    className={`custom-item-card ${!skill.enabled ? 'disabled' : ''}`}
                  >
                    <div className="custom-item-head">
                      <div className="custom-item-main">
                        <div className="custom-item-icon">
                          <Icon name="skill-cube" size={20} />
                        </div>
                        <div className="custom-item-info">
                          <div className="custom-item-title-line">
                            <h2>{skill.name}</h2>
                            <span className={`custom-badge ${skill.scope === 'project' ? 'scope-project' : ''}`}>
                              {scopeLabel(skill.scope)}
                            </span>
                            <span className="custom-badge">
                              {harnessDisplayName(skill.harness ?? 'pi')}
                            </span>
                            {skill.syncedHarnesses && skill.syncedHarnesses.length > 0 && (
                              <span className="custom-badge ok">
                                已同步: {skill.syncedHarnesses.map(harnessDisplayName).join(', ')}
                              </span>
                            )}
                            <span className="custom-badge">{skillOriginLabel(skill.origin)}</span>
                            <span className={`custom-badge ${skill.active ? 'ok' : ''}`}>
                              {skill.active ? '已生效' : skill.enabled ? '未加载' : '已停用'}
                            </span>
                            {skill.disableModelInvocation && (
                              <span className="custom-badge">仅手动触发</span>
                            )}
                          </div>
                          {skill.description && <p className="custom-item-desc">{skill.description}</p>}
                          <span className="custom-item-path">
                            {skill.filePath}
                            {skill.symlinkTarget ? ` -> ${skill.symlinkTarget}` : ''}
                          </span>
                        </div>
                      </div>
                      <div className="custom-item-controls">
                        <button
                          type="button"
                          className="custom-secondary-btn custom-btn-sm"
                          disabled={busyKey === `skill:read:${skill.id}`}
                          onClick={() => void handleOpenSkillEditor(skill)}
                        >
                          {skill.editable ? '编辑' : '查看'}
                        </button>
                        <button
                          type="button"
                          className="custom-secondary-btn custom-btn-sm"
                          disabled={busyKey === `skill:sync:${skill.id}`}
                          onClick={() =>
                            setSyncDialog({
                              kind: 'skill',
                              skill,
                              targets: defaultSkillSyncTargets(skill),
                            })
                          }
                        >
                          同步
                        </button>
                        {skill.updatable && (
                          <button
                            type="button"
                            className="custom-secondary-btn custom-btn-sm"
                            disabled={busyKey === `skill:update:${skill.id}`}
                            onClick={() => void handleUpdateSkill(skill)}
                          >
                            {busyKey === `skill:update:${skill.id}` ? '更新中…' : '更新'}
                          </button>
                        )}
                        {skill.removable && (
                          confirmDeleteKey === deleteKey ? (
                            <>
                              <button
                                type="button"
                                className="custom-danger-btn custom-btn-sm"
                                disabled={busyKey === `skill:remove:${skill.id}`}
                                onClick={() => void handleRemoveSkill(skill)}
                              >
                                确认移除
                              </button>
                              <button
                                type="button"
                                className="custom-secondary-btn custom-btn-sm"
                                onClick={() => setConfirmDeleteKey(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="custom-danger-btn custom-btn-sm"
                              onClick={() => setConfirmDeleteKey(deleteKey)}
                            >
                              移除
                            </button>
                          )
                        )}
                        {isSkillToggleable(skill) && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={skill.enabled}
                            aria-label={`启用技能 ${skill.name}`}
                            className={`reference-switch ${skill.enabled ? 'selected' : ''}`}
                            disabled={busyKey === `skill:toggle:${skill.id}`}
                            onClick={() => void handleToggleSkill(skill)}
                          />
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
              {visibleSkills.length === 0 && !error && (
                <div className="reference-state-card">
                  {query ? '没有匹配的技能' : '当前设备上还没有可管理的技能，点击右上角「导入技能」或「新建技能」开始添加。'}
                </div>
              )}
            </div>
          ) : tab === 'mcp' ? (
            <div className="custom-card-list" aria-label="MCP 服务器列表">
              {visibleMcpServers.map((server) => {
                const status = mcpStatusInfo(server);
                const serverKey = mcpServerKey(server);
                const expandKey = `mcp:${serverKey}`;
                const expanded = Boolean(expandedItems[expandKey]);
                const deleteKey = `mcp:${serverKey}`;
                const mutable = isMcpServerMutable(server);
                const removable = isMcpServerRemovable(server);
                const syncable = isMcpServerSyncable(server);
                const endpointPreview = server.transport === 'http'
                  ? (server.url ?? '')
                  : [server.command ?? '', ...server.args].filter(Boolean).join(' ');

                return (
                  <article
                    key={serverKey}
                    className={`custom-item-card ${!server.enabled ? 'disabled' : ''}`}
                  >
                    <div className="custom-item-head">
                      <div className="custom-item-main">
                        <div className="custom-item-icon">
                          <Icon name="settings-agent" size={18} />
                        </div>
                        <div className="custom-item-info">
                          <div className="custom-item-title-line">
                            <h2>{server.name}</h2>
                            <span className={`custom-badge ${server.scope === 'project' ? 'scope-project' : ''}`}>
                              {scopeLabel(server.scope)}
                              {server.hasProjectOverride ? ' · 项目覆盖' : ''}
                            </span>
                            <span className="custom-badge">
                              {harnessDisplayName(server.harness ?? 'pi')}
                            </span>
                            {server.syncedHarnesses && server.syncedHarnesses.length > 0 && (
                              <span className="custom-badge ok">
                                已同步: {server.syncedHarnesses.map(harnessDisplayName).join(', ')}
                              </span>
                            )}
                            {!mutable && (
                              <span className="custom-badge">只读 (原生)</span>
                            )}
                            <span className="custom-badge">{server.transport === 'http' ? 'HTTP' : 'stdio'}</span>
                            <span className="custom-badge">{mcpExposureLabel(server.exposure)}</span>
                            <span className={`custom-badge ${status.tone === 'neutral' ? '' : status.tone}`}>
                              {status.label}
                            </span>
                          </div>
                          {server.description && <p className="custom-item-desc">{server.description}</p>}
                          <span className="custom-item-path">{endpointPreview}</span>
                        </div>
                      </div>
                      <div className="custom-item-controls">
                        <button
                          type="button"
                          className="custom-secondary-btn custom-btn-sm"
                          disabled={busyKey === `mcp:test:${serverKey}`}
                          onClick={() => void handleTestMcp(server)}
                        >
                          {busyKey === `mcp:test:${serverKey}` ? '测试中…' : '测试连接'}
                        </button>
                        <button
                          type="button"
                          className="custom-secondary-btn custom-btn-sm"
                          onClick={() => setExpandedItems((prev) => ({ ...prev, [expandKey]: !prev[expandKey] }))}
                        >
                          {expanded ? '收起工具' : `工具 (${server.tools.length})`}
                        </button>
                        {syncable && (
                          <button
                            type="button"
                            className="custom-secondary-btn custom-btn-sm"
                            disabled={busyKey === `mcp:sync:${serverKey}`}
                            onClick={() =>
                              setSyncDialog({
                                kind: 'mcp',
                                server,
                                targets: defaultMcpSyncTargets(server.syncedHarnesses),
                              })
                            }
                          >
                            同步
                          </button>
                        )}
                        {mutable && (
                          <button
                            type="button"
                            className="custom-secondary-btn custom-btn-sm"
                            onClick={() => setMcpForm(mcpFormFromServer(server))}
                          >
                            编辑
                          </button>
                        )}
                        {removable && (
                          confirmDeleteKey === deleteKey ? (
                            <>
                              <button
                                type="button"
                                className="custom-danger-btn custom-btn-sm"
                                disabled={busyKey === `mcp:remove:${serverKey}`}
                                onClick={() => void handleRemoveMcp(server)}
                              >
                                确认移除
                              </button>
                              <button
                                type="button"
                                className="custom-secondary-btn custom-btn-sm"
                                onClick={() => setConfirmDeleteKey(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="custom-danger-btn custom-btn-sm"
                              onClick={() => setConfirmDeleteKey(deleteKey)}
                            >
                              移除
                            </button>
                          )
                        )}
                        {mutable && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={server.enabled}
                            aria-label={`启用 MCP ${server.name}`}
                            className={`reference-switch ${server.enabled ? 'selected' : ''}`}
                            disabled={busyKey === `mcp:toggle:${serverKey}`}
                            onClick={() => void handleToggleMcp(server)}
                          />
                        )}
                      </div>
                    </div>

                    {server.lastError && (
                      <div className="custom-item-error">{server.lastError}</div>
                    )}

                    {expanded && (
                      <div className="custom-item-details">
                        <div className="custom-device-meta">
                          <span>配置文件：<code>{server.configPath}</code></span>
                          {server.serverVersion && <span>服务端版本：{server.serverVersion}</span>}
                          {server.hasResources && <span>支持 MCP Resources</span>}
                        </div>
                        {server.instructions && (
                          <p className="custom-item-desc">服务端说明：{server.instructions}</p>
                        )}
                        <p className="custom-details-heading">可用工具（{server.tools.length}）</p>
                        {server.tools.length > 0 ? (
                          <div className="custom-tool-list">
                            {server.tools.map((tool) => (
                              <div className="custom-tool-card" key={tool.name}>
                                <span className="custom-tool-name">{tool.name}</span>
                                {tool.description && <span className="custom-tool-desc">{tool.description}</span>}
                                {tool.inputSchema && (
                                  <details className="custom-tool-schema">
                                    <summary>参数 Schema</summary>
                                    <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
                                  </details>
                                )}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="custom-item-desc">
                            {server.status === 'connected'
                              ? '该 MCP 服务器已连接，但未声明任何工具。'
                              : '点击「测试连接」以探测该 MCP 服务器并获取可用工具列表。'}
                          </p>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
              {visibleMcpServers.length === 0 && !error && (
                <div className="reference-state-card">
                  {query ? '没有匹配的 MCP 服务器' : '当前设备上尚未配置 MCP 服务器，点击「添加 MCP」添加本地或远程 MCP 服务。'}
                </div>
              )}
            </div>
          ) : tab === 'extensions' ? (
            <div className="custom-card-list" aria-label="扩展列表">
              {visibleExtensions.map((ext) => {
                const expandKey = `ext:${ext.id}`;
                const expanded = Boolean(expandedItems[expandKey]);
                const deleteKey = `ext:${ext.id}`;
                const statusBadge = ext.loadError
                  ? { label: '加载失败', tone: 'err' as const }
                  : ext.active
                    ? { label: '已生效', tone: 'ok' as const }
                    : ext.enabled
                      ? { label: '未激活', tone: 'warn' as const }
                      : { label: '已停用', tone: 'neutral' as const };

                const mutable = isExtensionMutable(ext);

                return (
                  <article
                    key={ext.id}
                    className={`custom-item-card ${!ext.enabled ? 'disabled' : ''}`}
                  >
                    <div className="custom-item-head">
                      <div className="custom-item-main">
                        <div className="custom-item-icon">
                          <Icon name="plugins" size={20} />
                        </div>
                        <div className="custom-item-info">
                          <div className="custom-item-title-line">
                            <h2>{ext.name}</h2>
                            {ext.version && <span className="custom-badge">v{ext.version}</span>}
                            <span className={`custom-badge ${ext.scope === 'project' ? 'scope-project' : ''}`}>
                              {scopeLabel(ext.scope)}
                            </span>
                            <span className="custom-badge">
                              {harnessDisplayName(ext.harness ?? 'pi')}
                            </span>
                            {!mutable && (
                              <span className="custom-badge">只读 (原生)</span>
                            )}
                            <span className="custom-badge">{extensionKindLabel(ext.kind)}</span>
                            <span className={`custom-badge ${statusBadge.tone === 'neutral' ? '' : statusBadge.tone}`}>
                              {statusBadge.label}
                            </span>
                            <span className="custom-badge">
                              {ext.tools.length} 工具 · {ext.commands.length} 命令
                            </span>
                          </div>
                          {ext.description && ext.description !== ext.path && (
                            <p className="custom-item-desc">{ext.description}</p>
                          )}
                          <span className="custom-item-path">{ext.path}</span>
                        </div>
                      </div>
                      <div className="custom-item-controls">
                        <button
                          type="button"
                          className="custom-secondary-btn custom-btn-sm"
                          onClick={() => setExpandedItems((prev) => ({ ...prev, [expandKey]: !prev[expandKey] }))}
                        >
                          {expanded ? '收起详情' : '工具与命令'}
                        </button>
                        {mutable && ext.updatable && (
                          <button
                            type="button"
                            className="custom-secondary-btn custom-btn-sm"
                            disabled={busyKey === `ext:update:${ext.id}`}
                            onClick={() => void handleUpdateExtension(ext)}
                          >
                            {busyKey === `ext:update:${ext.id}` ? '更新中…' : '更新'}
                          </button>
                        )}
                        {mutable && ext.removable && (
                          confirmDeleteKey === deleteKey ? (
                            <>
                              <button
                                type="button"
                                className="custom-danger-btn custom-btn-sm"
                                disabled={busyKey === `ext:remove:${ext.id}`}
                                onClick={() => void handleRemoveExtension(ext)}
                              >
                                确认卸载
                              </button>
                              <button
                                type="button"
                                className="custom-secondary-btn custom-btn-sm"
                                onClick={() => setConfirmDeleteKey(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="custom-danger-btn custom-btn-sm"
                              onClick={() => setConfirmDeleteKey(deleteKey)}
                            >
                              卸载
                            </button>
                          )
                        )}
                        {mutable && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={ext.enabled}
                            aria-label={`启用扩展 ${ext.name}`}
                            className={`reference-switch ${ext.enabled ? 'selected' : ''}`}
                            disabled={busyKey === `ext:toggle:${ext.id}`}
                            onClick={() => void handleToggleExtension(ext)}
                          />
                        )}
                      </div>
                    </div>

                    {ext.loadError && (
                      <div className="custom-item-error">{ext.loadError}</div>
                    )}

                    {expanded && (
                      <div className="custom-item-details">
                        <div className="custom-device-meta">
                          <span>来源：<code>{ext.source}</code></span>
                        </div>
                        <div>
                          <p className="custom-details-heading">提供的工具（{ext.tools.length}）</p>
                          {ext.tools.length > 0 ? (
                            <div className="custom-tool-list" style={{ marginTop: 6 }}>
                              {ext.tools.map((tool) => (
                                <div className="custom-tool-card" key={tool.name}>
                                  <span className="custom-tool-name">{tool.name}</span>
                                  {tool.description && <span className="custom-tool-desc">{tool.description}</span>}
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="custom-item-desc" style={{ marginTop: 4 }}>未注册自定义工具。</p>
                          )}
                        </div>
                        <div>
                          <p className="custom-details-heading">提供的命令（{ext.commands.length}）</p>
                          {ext.commands.length > 0 ? (
                            <div className="custom-tool-list" style={{ marginTop: 6 }}>
                              {ext.commands.map((command) => (
                                <div className="custom-tool-card" key={command.name}>
                                  <span className="custom-tool-name">/{command.name}</span>
                                  {command.description && <span className="custom-tool-desc">{command.description}</span>}
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="custom-item-desc" style={{ marginTop: 4 }}>未注册自定义 Slash 命令。</p>
                          )}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
              {visibleExtensions.length === 0 && !error && (
                <div className="reference-state-card">
                  {query ? '没有匹配的插件' : '当前设备上还没有已安装的插件，点击「安装扩展」添加 npm、Git 或本地扩展。'}
                </div>
              )}
            </div>
          ) : (
            <div className="custom-card-list" aria-label="提示词模板列表">
              {visibleTemplates.map((template) => {
                const deleteKey = `tpl:${template.id}`;
                return (
                  <article key={template.id} className="custom-item-card">
                    <div className="custom-item-head">
                      <div className="custom-item-main">
                        <div className="custom-item-icon">
                          <Icon name="sidebar-new-chat" size={18} />
                        </div>
                        <div className="custom-item-info">
                          <div className="custom-item-title-line">
                            <h2>/{template.name}</h2>
                            <span className={`custom-badge ${template.scope === 'project' ? 'scope-project' : ''}`}>
                              {scopeLabel(template.scope)}
                            </span>
                            <span className="custom-badge">Pi</span>
                            <span className={`custom-badge ${template.active ? 'ok' : ''}`}>
                              {template.active ? '已生效' : '未激活'}
                            </span>
                          </div>
                          {template.description && <p className="custom-item-desc">{template.description}</p>}
                          <span className="custom-item-path">{template.filePath}</span>
                        </div>
                      </div>
                      <div className="custom-item-controls">
                        <button
                          type="button"
                          className="custom-secondary-btn custom-btn-sm"
                          disabled={busyKey === `tpl:read:${template.filePath}`}
                          onClick={() => void handleOpenTemplateEditor(template.filePath)}
                        >
                          {template.editable ? '编辑' : '查看'}
                        </button>
                        {template.removable && (
                          confirmDeleteKey === deleteKey ? (
                            <>
                              <button
                                type="button"
                                className="custom-danger-btn custom-btn-sm"
                                disabled={busyKey === `tpl:remove:${template.filePath}`}
                                onClick={() => void handleRemoveTemplate(template.filePath, template.name)}
                              >
                                确认移除
                              </button>
                              <button
                                type="button"
                                className="custom-secondary-btn custom-btn-sm"
                                onClick={() => setConfirmDeleteKey(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="custom-danger-btn custom-btn-sm"
                              onClick={() => setConfirmDeleteKey(deleteKey)}
                            >
                              移除
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
              {visibleTemplates.length === 0 && !error && (
                <div className="reference-state-card">
                  {query ? '没有匹配的提示词模板' : '还没有可用的提示词模板，点击「新建模板」创建一个。'}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Content Editor Modal (Skills & Prompt Templates) */}
      {editor && (
        <div
          className="custom-editor-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={editor.kind === 'skill' ? `编辑技能 ${editor.name}` : `编辑模板 ${editor.name}`}
          onClick={(event) => {
            if (event.target === event.currentTarget && !editor.saving) setEditor(null);
          }}
        >
          <div className="custom-editor-modal">
            <div className="custom-form-header">
              <div>
                <h2>{editor.name}</h2>
                <span className="custom-item-path">{editor.filePath}</span>
              </div>
              <span className={`custom-badge ${editor.scope === 'project' ? 'scope-project' : ''}`}>
                {scopeLabel(editor.scope)}
              </span>
            </div>
            <textarea
              aria-label="资源文件内容"
              className="custom-textarea"
              readOnly={!editor.editable}
              value={editor.content}
              onChange={(event) => setEditor((prev) => (prev ? { ...prev, content: event.target.value } : null))}
            />
            <div className="custom-form-footer">
              <button
                type="button"
                className="custom-secondary-btn"
                disabled={editor.saving}
                onClick={() => setEditor(null)}
              >
                关闭
              </button>
              {editor.editable && (
                <button
                  type="button"
                  className="custom-primary-btn"
                  disabled={editor.saving || editor.content === editor.originalContent}
                  onClick={() => void handleSaveEditor()}
                >
                  {editor.saving ? '保存中…' : '保存更改'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Sync Target Modal (Skills & MCP) */}
      {syncDialog && (
        <div
          className="custom-editor-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={syncDialog.kind === 'skill' ? `同步技能 ${syncDialog.skill.name}` : `同步 MCP ${syncDialog.server.name}`}
          onClick={(event) => {
            if (event.target === event.currentTarget && !busyKey) setSyncDialog(null);
          }}
        >
          <div className="custom-editor-modal custom-sync-modal">
            <div className="custom-form-header">
              <div>
                <h2>
                  {syncDialog.kind === 'skill'
                    ? `跨引擎同步技能：${syncDialog.skill.name}`
                    : `跨引擎同步 MCP：${syncDialog.server.name}`}
                </h2>
                <span className="custom-item-desc">
                  将配置写入所选目标 Coding Agent 的独立配置目录（不会修改全局非托管配置）。
                </span>
              </div>
            </div>
            <div className="custom-sync-targets-list">
              {(syncDialog.kind === 'mcp' ? MCP_SYNC_TARGET_HARNESSES : SYNC_TARGET_HARNESSES).map((target) => {
                const checked = syncDialog.targets.includes(target.id);
                return (
                  <label key={target.id} className="custom-checkbox-row">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        setSyncDialog((prev) => {
                          if (!prev) return null;
                          const nextTargets = e.target.checked
                            ? Array.from(new Set([...prev.targets, target.id]))
                            : prev.targets.filter((id) => id !== target.id);
                          return { ...prev, targets: nextTargets };
                        });
                      }}
                    />
                    <span>{target.label}</span>
                  </label>
                );
              })}
            </div>
            <div className="custom-form-footer">
              <button
                type="button"
                className="custom-secondary-btn"
                disabled={Boolean(busyKey)}
                onClick={() => setSyncDialog(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="custom-primary-btn"
                disabled={Boolean(busyKey) || syncDialog.targets.length === 0}
                onClick={() => {
                  if (syncDialog.kind === 'skill') {
                    void handleSyncSkill(syncDialog.skill, syncDialog.targets);
                  } else {
                    void handleSyncMcp(syncDialog.server, syncDialog.targets);
                  }
                }}
              >
                {busyKey ? '同步中…' : '执行同步'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  if (embedded) {
    return (
      <main className="reference-directory embedded-directory">
        {directoryMainContent}
      </main>
    );
  }

  return (
    <main className="reference-directory custom-page">
      <aside
        className="custom-page-sidebar"
        aria-label="插件与技能导航"
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
      >
        <div className="sidebar-brand custom-page-sidebar-header">
          <div className="sidebar-brand-mode" title="插件">
            <strong>插件</strong>
          </div>
          <div className="sidebar-brand-actions">
            <button
              type="button"
              title="刷新"
              aria-label="刷新项目资源"
              disabled={loading}
              onClick={() => {
                notifyCommandCatalogInvalidated();
                void loadSnapshot();
              }}
            >
              <Icon name="settings-refresh" />
            </button>
          </div>
        </div>
        <div className="custom-sidebar-scroll">
          <section className="custom-sidebar-section" aria-label="资源分类">
            <div className="custom-sidebar-heading">
              <span>分类</span>
            </div>
            <div className="custom-sidebar-list">
              {(
                [
                  {
                    id: 'extensions',
                    name: '插件',
                    icon: 'navigation-plugins',
                    count: snapshot ? snapshot.extensions.length : null,
                  },
                  {
                    id: 'skills',
                    name: '技能',
                    icon: 'skill-cube',
                    count: snapshot ? snapshot.skills.length : null,
                  },
                  {
                    id: 'mcp',
                    name: 'MCP',
                    icon: 'settings-agent',
                    count: snapshot ? snapshot.mcpServers.length : null,
                  },
                  {
                    id: 'templates',
                    name: '提示词模板',
                    icon: 'sidebar-new-chat',
                    count: snapshot ? snapshot.promptTemplates.length : null,
                  },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-label={item.name}
                  className={`custom-sidebar-item ${tab === item.id ? 'active' : ''}`}
                  onClick={() => {
                    setTab(item.id);
                    setQuery('');
                  }}
                >
                  <Icon name={item.icon} size={16} />
                  <span className="truncate">{item.name}</span>
                  {item.count !== null && (
                    <span className="custom-sidebar-count" aria-hidden="true">{item.count}</span>
                  )}
                </button>
              ))}
            </div>
          </section>

          <section className="custom-sidebar-section" aria-label="当前执行设备">
            <div className="custom-sidebar-heading">
              <span>执行环境</span>
            </div>
            <div className="custom-sidebar-context">
              <div className="custom-sidebar-status">
                <span className="custom-sidebar-status-line">
                  <span className={`custom-status-dot ${currentDevice && !currentDevice.connected ? 'offline' : ''}`} />
                  <strong>{snapshot?.device.name ?? currentDevice?.name ?? '本机'}</strong>
                </span>
                <span>
                  生效：{activeExtensionCount} 插件 · {activeSkillCount} 技能 · {enabledMcpCount} MCP
                </span>
              </div>
            </div>
          </section>
        </div>
      </aside>
      <div
        className="resize-handle custom-page-resize-handle"
        onPointerDown={onResizeSidebar}
      />
      <section className="custom-page-main" aria-label="插件与技能详情">
        {directoryMainContent}
      </section>
    </main>
  );
}
