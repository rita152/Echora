import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  DefaultResourceLoader,
  loadSkillsFromDir,
  SettingsManager,
  type PromptTemplate,
  type Skill,
} from '@earendil-works/pi-coding-agent';
import type {
  AgentHarnessId,
  SlashCommandCatalog,
  SlashCommandEntry,
  SlashCommandScope,
  SlashCommandSkill,
} from './domain.js';

export const BUILTIN_SLASH_COMMAND_ENTRIES: ReadonlyArray<SlashCommandEntry> = [
  {
    name: 'new',
    invocation: '/new',
    title: '/new',
    description: '在当前项目新建会话',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
  },
  {
    name: 'continue',
    invocation: '/continue',
    title: '/continue',
    description: '继续上一次未完成的工作',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
    argumentHint: '[说明]',
  },
  {
    name: 'compact',
    invocation: '/compact',
    title: '/compact',
    description: '压缩当前会话上下文',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
    argumentHint: '[要求]',
  },
  {
    name: 'side',
    invocation: '/side',
    title: '/side',
    description: '开启独立讨论',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
  },
  {
    name: 'model',
    invocation: '/model',
    title: '/model',
    description: '切换当前会话模型与思考强度',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
    argumentHint: '[模型名称]',
  },
];

interface SourceInfoLike {
  scope?: string;
  source?: string;
  origin?: string;
  path?: string;
}

interface ExtensionCommandSnapshot {
  name: string;
  description?: string;
  argumentHint?: string;
  sourceInfo?: SourceInfoLike;
  extensionPath?: string;
}

export interface RuntimeCommandSnapshotInput {
  skills?: {
    skills: Array<Pick<Skill, 'name' | 'description' | 'filePath' | 'disableModelInvocation'> & { sourceInfo?: SourceInfoLike }>;
    diagnostics?: Array<{ message: string; path?: string }>;
  };
  promptTemplates?: Array<Pick<PromptTemplate, 'name' | 'description' | 'argumentHint' | 'content' | 'filePath'> & { sourceInfo?: SourceInfoLike }>;
  extensionCommands?: ExtensionCommandSnapshot[];
}

function inferSkillHarness(filePath: string | undefined): AgentHarnessId | undefined {
  if (!filePath) return undefined;
  const norm = filePath.replaceAll('\\', '/');
  if (norm.includes('/.agents/skills/') || norm.includes('/.codex/skills/')) return 'codex';
  if (norm.includes('/.claude/skills/')) return 'claude-code';
  if (norm.includes('/.agent/skills/') || norm.includes('/.gemini/antigravity/skills/')) return 'antigravity';
  if (norm.includes('/.pi/skills/')) return 'pi';
  return undefined;
}

function classifyScope(
  sourceInfo: SourceInfoLike | undefined,
  filePath: string | undefined,
  cwd: string,
  fallback: SlashCommandScope = 'unknown',
): { source: SlashCommandScope; sourceLabel: string } {
  const scope = sourceInfo?.scope;
  const origin = sourceInfo?.origin;
  const path = filePath ?? sourceInfo?.path ?? '';

  if (scope === 'project') {
    return { source: 'project', sourceLabel: '项目' };
  }
  if (scope === 'user') {
    return { source: 'user', sourceLabel: '个人' };
  }
  if (origin === 'package') {
    const pkgName = sourceInfo?.source && sourceInfo.source !== 'auto' ? sourceInfo.source : '插件包';
    return { source: 'package', sourceLabel: pkgName };
  }
  if (path) {
    const normalizedPath = path.replaceAll('\\', '/');
    const normalizedCwd = cwd.replaceAll('\\', '/').replace(/\/+$/, '');
    if (normalizedCwd && (normalizedPath === normalizedCwd || normalizedPath.startsWith(`${normalizedCwd}/`))) {
      return { source: 'project', sourceLabel: '项目' };
    }
    if (normalizedPath.includes('/.pi/') || normalizedPath.includes('/.agents/') || normalizedPath.includes('/.codex/')) {
      return { source: 'user', sourceLabel: '个人' };
    }
  }
  if (fallback === 'extension') {
    const extName = path ? basename(path).replace(/\.[jt]sx?$/, '') : '';
    return { source: 'extension', sourceLabel: extName ? `扩展 · ${extName}` : '扩展' };
  }
  return { source: fallback, sourceLabel: fallback === 'user' ? '个人' : fallback === 'project' ? '项目' : '自定义' };
}

function inferPromptArgumentHint(template: { argumentHint?: string; content?: string }): string | undefined {
  const explicit = template.argumentHint?.trim();
  if (explicit) return explicit;
  const content = template.content ?? '';
  if (!content) return undefined;
  const positional = new Set<number>();
  for (const match of content.matchAll(/\$([1-9]\d*)|\$\{([1-9]\d*)(?::-[^}]*)?\}/g)) {
    const index = Number(match[1] ?? match[2]);
    if (Number.isFinite(index) && index > 0) positional.add(index);
  }
  if (positional.size > 0) {
    const max = Math.min(Math.max(...positional), 4);
    return Array.from({ length: max }, (_, idx) => `<arg${idx + 1}>`).join(' ');
  }
  if (/\$(?:@|ARGUMENTS)(?!\w)|\$\{(?:@|ARGUMENTS)(?::[^}]*)?\}/.test(content)) {
    return '[参数]';
  }
  return undefined;
}

export function buildSlashCommandCatalog(
  cwd: string,
  sessionId: string | null,
  input: RuntimeCommandSnapshotInput,
): SlashCommandCatalog {
  const commands: SlashCommandEntry[] = [...BUILTIN_SLASH_COMMAND_ENTRIES];
  const seenInvocations = new Set<string>(commands.map((item) => item.invocation.toLowerCase()));

  const extensionCommands = input.extensionCommands ?? [];
  for (const command of extensionCommands) {
    const rawName = command.name.trim().replace(/^\/+/, '');
    if (!rawName) continue;
    const invocation = `/${rawName}`;
    if (seenInvocations.has(invocation.toLowerCase())) continue;
    seenInvocations.add(invocation.toLowerCase());
    const classified = classifyScope(command.sourceInfo, command.extensionPath, cwd, 'extension');
    const extBase = command.extensionPath ? basename(command.extensionPath).replace(/\.[jt]sx?$/, '') : '';
    commands.push({
      name: rawName,
      invocation,
      title: invocation,
      description: command.description?.trim() || (extBase ? `来自扩展 ${extBase}` : '扩展注册命令'),
      kind: 'extension',
      source: classified.source,
      sourceLabel: extBase ? `扩展 · ${extBase}` : `扩展 · ${classified.sourceLabel}`,
      ...(command.argumentHint?.trim() ? { argumentHint: command.argumentHint.trim() } : { argumentHint: '[参数]' }),
      ...(command.extensionPath ? { filePath: command.extensionPath } : {}),
    });
  }

  const promptTemplates = input.promptTemplates ?? [];
  for (const template of promptTemplates) {
    const rawName = template.name.trim().replace(/^\/+/, '');
    if (!rawName) continue;
    const invocation = `/${rawName}`;
    if (seenInvocations.has(invocation.toLowerCase())) continue;
    seenInvocations.add(invocation.toLowerCase());
    const classified = classifyScope(template.sourceInfo, template.filePath, cwd, 'project');
    const argumentHint = inferPromptArgumentHint(template);
    commands.push({
      name: rawName,
      invocation,
      title: invocation,
      description: template.description.trim() || '提示词模板',
      kind: 'prompt',
      source: classified.source,
      sourceLabel: `模板 · ${classified.sourceLabel}`,
      ...(argumentHint ? { argumentHint } : {}),
      ...(template.filePath ? { filePath: template.filePath } : {}),
    });
  }

  const skillsResult = input.skills?.skills ?? [];
  const skills: SlashCommandSkill[] = [];
  for (const skill of skillsResult) {
    const rawName = skill.name.trim();
    if (!rawName) continue;
    const classified = classifyScope(skill.sourceInfo, skill.filePath, cwd, 'user');
    const inferredHarness = inferSkillHarness(skill.filePath);
    skills.push({
      name: rawName,
      description: skill.description.trim() || '调用技能',
      filePath: skill.filePath,
      source: classified.source,
      sourceLabel: classified.sourceLabel,
      ...(inferredHarness ? { harness: inferredHarness } : {}),
      ...(skill.disableModelInvocation ? { disableModelInvocation: true } : {}),
    });
    const invocation = `/skill:${rawName}`;
    if (seenInvocations.has(invocation.toLowerCase())) continue;
    seenInvocations.add(invocation.toLowerCase());
    commands.push({
      name: `skill:${rawName}`,
      invocation,
      title: invocation,
      description: skill.description.trim() || `调用技能 ${rawName}`,
      kind: 'skill',
      source: classified.source,
      sourceLabel: `技能 · ${classified.sourceLabel}`,
      ...(inferredHarness ? { harness: inferredHarness } : {}),
      argumentHint: '[任务说明]',
      filePath: skill.filePath,
      skillName: rawName,
    });
  }

  const diagnostics = (input.skills?.diagnostics ?? []).map((item) => ({
    message: item.message,
    ...(item.path ? { path: item.path } : {}),
  }));

  return {
    cwd,
    sessionId,
    commands,
    skills,
    diagnostics,
  };
}

export function mergeSlashCommandCatalogs(
  cwd: string,
  sessionId: string | null,
  harness: AgentHarnessId,
  base: SlashCommandCatalog,
  driverCatalog?: Partial<SlashCommandCatalog> | null,
): SlashCommandCatalog {
  const commands: SlashCommandEntry[] = [...BUILTIN_SLASH_COMMAND_ENTRIES];
  const seenInvocations = new Set<string>(commands.map((item) => item.invocation.toLowerCase()));

  for (const cmd of driverCatalog?.commands ?? []) {
    const key = cmd.invocation.toLowerCase();
    if (seenInvocations.has(key)) continue;
    seenInvocations.add(key);
    commands.push({
      ...cmd,
      ...(cmd.kind !== 'builtin' && !cmd.harness ? { harness } : {}),
    });
  }

  for (const cmd of base.commands) {
    const key = cmd.invocation.toLowerCase();
    if (seenInvocations.has(key)) continue;
    seenInvocations.add(key);
    commands.push(cmd);
  }

  const skills: SlashCommandSkill[] = [];
  const seenSkills = new Set<string>();
  const addSkill = (skill: SlashCommandSkill) => {
    const key = `${skill.name.toLowerCase()}::${resolve(skill.filePath)}`;
    if (seenSkills.has(key)) return;
    seenSkills.add(key);
    skills.push(skill);
  };

  for (const skill of driverCatalog?.skills ?? []) {
    addSkill({
      ...skill,
      ...(skill.harness ? {} : { harness }),
    });
  }
  for (const skill of base.skills) {
    addSkill(skill);
  }

  const diagnostics = [
    ...(driverCatalog?.diagnostics ?? []),
    ...base.diagnostics,
  ];

  return {
    cwd,
    sessionId,
    harness,
    commands,
    skills,
    diagnostics,
  };
}

export async function discoverSlashCommands(options: {
  cwd: string;
  agentDir: string;
  sessionId?: string | null;
  harness?: AgentHarnessId;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SlashCommandCatalog> {
  const { cwd, agentDir, sessionId = null, harness } = options;
  const home = options.homedir ?? options.env?.HOME ?? osHomedir();
  const env = options.env ?? process.env;
  const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex');

  const settingsManager = SettingsManager.create(cwd, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
  });
  await resourceLoader.reload();

  const skills = resourceLoader.getSkills();
  const prompts = resourceLoader.getPrompts();
  const extensionsResult = resourceLoader.getExtensions();

  const extensionCommands: ExtensionCommandSnapshot[] = [];
  for (const extension of extensionsResult.extensions) {
    for (const [name, command] of extension.commands.entries()) {
      extensionCommands.push({
        name: command.name || name,
        description: command.description,
        sourceInfo: command.sourceInfo,
        extensionPath: extension.path,
      });
    }
  }

  const diagnostics: Array<{ message: string; path?: string }> = [
    ...skills.diagnostics.map((item) => ({ message: item.message, ...(item.path ? { path: item.path } : {}) })),
    ...prompts.diagnostics.map((item) => ({ message: item.message, ...(item.path ? { path: item.path } : {}) })),
    ...extensionsResult.errors.map((item) => ({ message: `Extension ${item.path}: ${item.error}`, path: item.path })),
  ];

  const catalog = buildSlashCommandCatalog(cwd, sessionId, {
    skills: { skills: skills.skills, diagnostics: [] },
    promptTemplates: prompts.prompts,
    extensionCommands,
  });

  // Also discover cross-engine skills (.agents/skills, .claude/skills, .agent/skills, global dirs)
  // deduplicated by realpath so universal symlinked skills appear cleanly once.
  const seenSkillRealPaths = new Set<string>();
  for (const item of catalog.skills) {
    const resolved = await realpath(item.filePath).catch(() => resolve(item.filePath));
    seenSkillRealPaths.add(resolved);
  }
  const seenInvocations = new Set<string>(catalog.commands.map((c) => c.invocation.toLowerCase()));

  const extraSkillDirs: Array<{
    dir: string;
    scope: SlashCommandScope;
    sourceLabel: string;
    engine: AgentHarnessId;
  }> = [
    { dir: join(cwd, '.agents', 'skills'), scope: 'project', sourceLabel: '项目', engine: 'codex' },
    { dir: join(cwd, '.claude', 'skills'), scope: 'project', sourceLabel: '项目', engine: 'claude-code' },
    { dir: join(cwd, '.agent', 'skills'), scope: 'project', sourceLabel: '项目', engine: 'antigravity' },
    { dir: join(codexHome, 'skills'), scope: 'user', sourceLabel: '个人', engine: 'codex' },
    { dir: join(home, '.claude', 'skills'), scope: 'user', sourceLabel: '个人', engine: 'claude-code' },
    { dir: join(home, '.gemini', 'antigravity', 'skills'), scope: 'user', sourceLabel: '个人', engine: 'antigravity' },
  ];

  // Prioritize the requested harness directory when scanning extra directories
  if (harness && harness !== 'pi') {
    extraSkillDirs.sort((a, b) => (a.engine === harness ? -1 : b.engine === harness ? 1 : 0));
  }

  for (const entry of extraSkillDirs) {
    if (!existsSync(entry.dir)) continue;
    const loaded = loadSkillsFromDir({ dir: entry.dir, source: entry.scope });
    for (const d of loaded.diagnostics) {
      diagnostics.push({ message: d.message, ...(d.path ? { path: d.path } : {}) });
    }
    for (const sk of loaded.skills) {
      const real = await realpath(sk.filePath).catch(() => resolve(sk.filePath));
      if (seenSkillRealPaths.has(real)) continue;
      seenSkillRealPaths.add(real);
      const rawName = sk.name.trim();
      if (!rawName) continue;
      catalog.skills.push({
        name: rawName,
        description: sk.description.trim() || '调用技能',
        filePath: sk.filePath,
        source: entry.scope,
        sourceLabel: entry.sourceLabel,
        harness: entry.engine,
        ...(sk.disableModelInvocation ? { disableModelInvocation: true } : {}),
      });
      const invocation = `/skill:${rawName}`;
      if (!seenInvocations.has(invocation.toLowerCase())) {
        seenInvocations.add(invocation.toLowerCase());
        catalog.commands.push({
          name: `skill:${rawName}`,
          invocation,
          title: invocation,
          description: sk.description.trim() || `调用技能 ${rawName}`,
          kind: 'skill',
          source: entry.scope,
          sourceLabel: `技能 · ${entry.sourceLabel}`,
          harness: entry.engine,
          argumentHint: '[任务说明]',
          filePath: sk.filePath,
          skillName: rawName,
        });
      }
    }
  }

  return {
    ...catalog,
    ...(harness ? { harness } : {}),
    diagnostics,
  };
}
