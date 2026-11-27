import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  DefaultPackageManager,
  DefaultResourceLoader,
  loadSkillsFromDir,
  parseFrontmatter,
  SettingsManager,
  type PackageSource,
  type ResolvedResource,
} from '@earendil-works/pi-coding-agent';
import {
  isMcpServerOverride,
  McpAuthRequiredError,
  McpClient,
  mcpNamespace,
  StdioTransport,
  StreamableHttpTransport,
  validateMcpServerConfig,
} from '@earendil-works/pi-mcp';
import type {
  CustomDeviceDescriptor,
  CustomDiagnosticItem,
  CustomExtensionCommandInfo,
  CustomExtensionItem,
  CustomExtensionToolInfo,
  CustomMcpConnectionStatus,
  CustomMcpExposure,
  CustomMcpKeyValueEntry,
  CustomMcpServerItem,
  CustomMcpTestResult,
  CustomMcpToolInfo,
  CustomMcpTransport,
  CustomPromptTemplateItem,
  CustomResourceScope,
  CustomResourcesSnapshot,
  CustomSkillContent,
  CustomSkillItem,
} from './domain.js';
import { HttpError, errorMessage } from './errors.js';
import { assertDeviceDirectoryAccess, type ServerDevicePolicy } from './workspace.js';

const execFileAsync = promisify(execFile);

const SKILL_SOURCE_META_FILE = '.echora-skill-source.json';
const SENSITIVE_KEY_PATTERN = /(token|secret|key|password|passwd|auth|cookie|credential|bearer)/i;
const VALID_MCP_EXPOSURES: ReadonlySet<CustomMcpExposure> = new Set([
  'codemode',
  'deferred',
  'direct',
  'hidden',
]);

interface SkillSourceMeta {
  sourceType: 'local' | 'git';
  source: string;
  subpath?: string;
  importedAt: string;
  updatedAt?: string;
}

interface RawMcpServerEntry {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  exposure?: CustomMcpExposure;
  description?: string;
  timeout?: number;
  toolExposure?: Record<string, CustomMcpExposure>;
  auth?: Record<string, unknown>;
  oauth?: Record<string, unknown>;
  [key: string]: unknown;
}

interface RawMcpFile {
  mcpServers?: Record<string, RawMcpServerEntry>;
  autoEnableCodemode?: boolean;
  [key: string]: unknown;
}

export interface CustomResourceServiceOptions {
  agentDir: string;
  device: ServerDevicePolicy;
  onConfigChanged?: (affectedCwd?: string) => void;
}

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

function isUnderDir(filePath: string, dirPath: string): boolean {
  const rel = relative(resolve(dirPath), resolve(filePath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function sanitizeFolderName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\.git$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new HttpError(400, 'Invalid name: must contain letters, digits, dots, hyphens, or underscores');
  }
  return cleaned.slice(0, 120);
}

function isGitUrl(source: string): boolean {
  const trimmed = source.trim();
  return (
    /^git:/i.test(trimmed) ||
    /^https?:\/\//i.test(trimmed) ||
    /^ssh:\/\//i.test(trimmed) ||
    /^file:\/\//i.test(trimmed) ||
    /^git@[^:]+:.+/.test(trimmed)
  );
}

function normalizeGitCloneUrl(source: string): string {
  const trimmed = source.trim();
  if (/^git:(https?:\/\/|ssh:\/\/|file:\/\/|git@)/i.test(trimmed)) {
    return trimmed.slice(4);
  }
  if (/^git:[^/]+\/[^/]+/.test(trimmed)) {
    return `https://${trimmed.slice(4)}`;
  }
  return trimmed;
}

function inferRepoName(url: string): string {
  const cleaned = url.trim().replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split(/[/:]/).filter(Boolean);
  return sanitizeFolderName(parts.at(-1) ?? 'imported-skill');
}

function resolveSafeEnvPlaceholder(value: string, label: string): string {
  if (value.startsWith('!')) {
    throw new HttpError(400, `${label}: shell command substitution (!cmd) is not allowed`);
  }
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, envName: string) => {
    const resolved = process.env[envName];
    if (resolved === undefined) {
      throw new HttpError(400, `${label}: environment variable "${envName}" is not set`);
    }
    return resolved;
  });
}

function mapDirectoryError(cause: unknown): unknown {
  const code = (cause as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return new HttpError(404, 'Workspace directory not found');
  if (code === 'ENOTDIR') return new HttpError(400, 'cwd must be a directory');
  if (code === 'EACCES' || code === 'EPERM') return new HttpError(403, 'Cannot read workspace directory');
  return cause;
}

function maskKeyValueMap(map: Record<string, string> | undefined): CustomMcpKeyValueEntry[] {
  if (!map) return [];
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, rawValue]) => {
      const secret = SENSITIVE_KEY_PATTERN.test(key);
      return {
        key,
        value: secret ? '' : rawValue,
        secret,
        hasValue: rawValue.length > 0,
      };
    });
}

function mergeKeyValueEntries(
  entries: Array<{ key: string; value?: string; keepExisting?: boolean }> | undefined,
  existing: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!entries) return existing;
  const result: Record<string, string> = {};
  for (const item of entries) {
    const key = item.key.trim();
    if (!key) continue;
    if (item.keepExisting && existing && existing[key] !== undefined) {
      result[key] = existing[key];
      continue;
    }
    if (item.value !== undefined) {
      if (item.value.startsWith('!')) {
        throw new HttpError(400, `Key "${key}": shell command substitution (!cmd) is not allowed`);
      }
      result[key] = item.value;
    } else if (existing && existing[key] !== undefined) {
      result[key] = existing[key];
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

async function readJsonFileIfExists<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(stripBom(raw)) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function atomicWriteFile(filePath: string, content: string, mode?: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, content, { encoding: 'utf8', ...(mode ? { mode } : {}) });
  await rename(tempPath, filePath);
}

async function runGit(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      ...(cwd ? { cwd } : {}),
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const err = error as Error & { stderr?: string; stdout?: string };
    const detail = (err.stderr || err.stdout || err.message || 'git command failed').trim();
    throw new HttpError(400, `Git error: ${detail}`);
  }
}

async function findGitRootUpward(startDir: string, boundaryDir: string): Promise<string | null> {
  let current = resolve(startDir);
  const boundary = resolve(boundaryDir);
  while (isUnderDir(current, boundary)) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

async function findSkillSourceMeta(startDir: string, boundaryDir: string): Promise<{ dir: string; meta: SkillSourceMeta } | null> {
  let current = resolve(startDir);
  const boundary = resolve(boundaryDir);
  while (isUnderDir(current, boundary)) {
    const candidate = join(current, SKILL_SOURCE_META_FILE);
    if (existsSync(candidate)) {
      const parsed = await readJsonFileIfExists<SkillSourceMeta>(candidate).catch(() => null);
      if (parsed && (parsed.sourceType === 'local' || parsed.sourceType === 'git') && typeof parsed.source === 'string') {
        return { dir: current, meta: parsed };
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function normalizeOverrideEntry(entry: string): string {
  return toPosixPath(entry.trim().replace(/^[+!-]/, ''));
}

function updateOverridePatterns(
  currentEntries: string[] | undefined,
  filePath: string,
  baseDir: string,
  enabled: boolean,
): string[] {
  const entries = [...(currentEntries ?? [])];
  const rel = toPosixPath(relative(baseDir, filePath));
  const abs = toPosixPath(resolve(filePath));
  const isSkillMd = basename(filePath) === 'SKILL.md';
  const parentRel = isSkillMd ? toPosixPath(relative(baseDir, dirname(filePath))) : null;
  const parentAbs = isSkillMd ? toPosixPath(resolve(dirname(filePath))) : null;

  const matchesTarget = (entry: string): boolean => {
    if (!/^[+!-]/.test(entry)) return false;
    const normalized = normalizeOverrideEntry(entry);
    return (
      normalized === rel ||
      normalized === abs ||
      (parentRel !== null && normalized === parentRel) ||
      (parentAbs !== null && normalized === parentAbs)
    );
  };

  const filtered = entries.filter((entry) => !matchesTarget(entry));
  const preferredRef = !rel.startsWith('..') && !isAbsolute(rel)
    ? (isSkillMd && parentRel ? parentRel : rel)
    : (isSkillMd && parentAbs ? parentAbs : abs);

  if (!enabled) {
    filtered.push(`-${preferredRef}`);
  } else {
    // Only add force-include if another broad exclusion pattern (`!...`) would still exclude this path
    const hasBroadExclude = filtered.some((entry) => entry.startsWith('!'));
    if (hasBroadExclude) {
      filtered.push(`+${preferredRef}`);
    }
  }
  return filtered;
}

function packageSourceString(pkg: PackageSource): string {
  return typeof pkg === 'string' ? pkg : pkg.source;
}

function inferExtensionKind(source: string, origin: string): CustomExtensionItem['kind'] {
  if (origin === 'top-level' && source === 'auto') return 'auto';
  if (/^npm:/i.test(source)) return 'npm';
  if (isGitUrl(source)) return 'git';
  return 'local';
}

function extensionDisplayName(path: string, packageSource: string | null): string {
  if (packageSource) {
    if (packageSource.startsWith('npm:')) {
      return packageSource.slice(4).replace(/@[^/]+$/, '');
    }
    if (isGitUrl(packageSource)) {
      return inferRepoName(packageSource);
    }
    return basename(packageSource);
  }
  const base = basename(path);
  if (/^index\.[jt]sx?$/i.test(base)) {
    return basename(dirname(path));
  }
  return base.replace(/\.[jt]sx?$/i, '');
}

async function readPackageMetadata(dir: string | undefined): Promise<{ name?: string; version?: string; description?: string } | null> {
  if (!dir) return null;
  const parsed = await readJsonFileIfExists<Record<string, unknown>>(join(dir, 'package.json')).catch(() => null);
  if (!parsed) return null;
  return {
    ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
    ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
    ...(typeof parsed.description === 'string' ? { description: parsed.description } : {}),
  };
}

export class CustomResourceService {
  private readonly agentDir: string;
  private readonly device: ServerDevicePolicy;
  private readonly onConfigChanged?: (affectedCwd?: string) => void;
  private readonly mcpTestCache = new Map<string, CustomMcpTestResult>();

  constructor(options: CustomResourceServiceOptions) {
    this.agentDir = resolve(options.agentDir);
    this.device = options.device;
    this.onConfigChanged = options.onConfigChanged;
  }

  private descriptor(): CustomDeviceDescriptor {
    return {
      id: this.device.id,
      name: this.device.name,
      platform: this.device.platform,
      mode: this.device.mode,
    };
  }

  private assertDeviceId(deviceId?: string): void {
    if (deviceId && deviceId !== this.device.id) {
      throw new HttpError(403, `Device "${deviceId}" does not match current execution device "${this.device.id}"`);
    }
  }

  private async resolveProjectCwd(cwd?: string, deviceId?: string, required = false): Promise<string | null> {
    this.assertDeviceId(deviceId);
    if (!cwd || !cwd.trim()) {
      if (required) {
        throw new HttpError(400, 'Project scope requires an active project directory (cwd)');
      }
      return null;
    }
    return assertDeviceDirectoryAccess(cwd, this.device, deviceId, mapDirectoryError);
  }

  private createManagers(effectiveCwd: string | null): {
    settingsManager: SettingsManager;
    packageManager: DefaultPackageManager;
    loaderCwd: string;
  } {
    // When no project cwd is active, isolate SettingsManager with projectTrusted=false so only global resources load.
    const loaderCwd = effectiveCwd ?? join(this.agentDir, '__echora_global_only__');
    const settingsManager = SettingsManager.create(loaderCwd, this.agentDir, {
      projectTrusted: effectiveCwd !== null,
    });
    const packageManager = new DefaultPackageManager({
      cwd: loaderCwd,
      agentDir: this.agentDir,
      settingsManager,
    });
    return { settingsManager, packageManager, loaderCwd };
  }

  private mcpConfigPath(scope: CustomResourceScope, effectiveCwd: string | null): string {
    if (scope === 'project') {
      if (!effectiveCwd) {
        throw new HttpError(400, 'Project scope requires an active project directory (cwd)');
      }
      return join(effectiveCwd, '.pi', 'mcp.json');
    }
    return join(this.agentDir, 'mcp.json');
  }

  private mcpCacheKey(configPath: string, name: string): string {
    return `${resolve(configPath)}::${name}`;
  }

  private async readRawMcpFile(filePath: string): Promise<{ data: RawMcpFile; error: string | null }> {
    if (!existsSync(filePath)) return { data: {}, error: null };
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(stripBom(raw)) as unknown;
      if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
        return { data: {}, error: `${filePath}: expected an object with an "mcpServers" object` };
      }
      return { data: parsed as RawMcpFile, error: null };
    } catch (error) {
      return { data: {}, error: `${filePath}: ${errorMessage(error)}` };
    }
  }

  private async writeRawMcpFile(filePath: string, data: RawMcpFile, scope: CustomResourceScope): Promise<void> {
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    await atomicWriteFile(filePath, serialized, scope === 'global' ? 0o600 : undefined);
  }

  async getSnapshot(options: { cwd?: string; deviceId?: string } = {}): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, false);
    const { settingsManager, packageManager, loaderCwd } = this.createManagers(effectiveCwd);
    const diagnostics: CustomDiagnosticItem[] = [];

    const resolved = await packageManager.resolve(async () => 'skip');
    for (const failure of resolved.installFailures ?? []) {
      diagnostics.push({
        category: 'extensions',
        message: `Package ${failure.source}: ${failure.message}`,
      });
    }

    const resourceLoader = new DefaultResourceLoader({
      cwd: loaderCwd,
      agentDir: this.agentDir,
      settingsManager,
    });
    await resourceLoader.reload();

    const loadedSkills = resourceLoader.getSkills();
    const loadedPrompts = resourceLoader.getPrompts();
    const loadedExtensions = resourceLoader.getExtensions();

    for (const d of loadedSkills.diagnostics) {
      diagnostics.push({ category: 'skills', message: d.message, ...(d.path ? { path: d.path } : {}) });
    }
    for (const d of loadedPrompts.diagnostics) {
      diagnostics.push({ category: 'prompts', message: d.message, ...(d.path ? { path: d.path } : {}) });
    }
    for (const err of loadedExtensions.errors) {
      diagnostics.push({ category: 'extensions', message: `Extension ${err.path}: ${err.error}`, path: err.path });
    }

    const skills = await this.collectSkills(resolved.skills, loadedSkills.skills, effectiveCwd);
    const extensions = await this.collectExtensions(
      resolved.extensions,
      packageManager,
      settingsManager,
      loadedExtensions,
      effectiveCwd,
    );
    const promptTemplates = await this.collectPromptTemplates(
      resolved.prompts,
      loadedPrompts.prompts,
      effectiveCwd,
    );
    const { servers: mcpServers, errors: mcpErrors } = await this.collectMcpServers(effectiveCwd);
    for (const err of mcpErrors) {
      diagnostics.push({ category: 'mcp', message: err });
    }

    return {
      device: this.descriptor(),
      agentDir: this.agentDir,
      cwd: effectiveCwd,
      skills,
      mcpServers,
      extensions,
      promptTemplates,
      diagnostics,
      refreshedAt: new Date().toISOString(),
    };
  }

  private async collectSkills(
    resolvedSkills: ResolvedResource[],
    activeSkills: ReturnType<DefaultResourceLoader['getSkills']>['skills'],
    effectiveCwd: string | null,
  ): Promise<CustomSkillItem[]> {
    const activeByPath = new Map(activeSkills.map((skill) => [resolve(skill.filePath), skill]));
    const globalSkillsDir = join(this.agentDir, 'skills');
    const projectSkillsDir = effectiveCwd ? join(effectiveCwd, '.pi', 'skills') : null;
    const seen = new Set<string>();
    const items: CustomSkillItem[] = [];

    const addFromResolved = async (res: ResolvedResource) => {
      const filePath = resolve(res.path);
      if (seen.has(filePath)) return;
      seen.add(filePath);

      const scope: CustomResourceScope = res.metadata.scope === 'project' ? 'project' : 'global';
      const activeSkill = activeByPath.get(filePath);
      const boundary = scope === 'project' && projectSkillsDir ? projectSkillsDir : globalSkillsDir;

      let name = activeSkill?.name ?? '';
      let description = activeSkill?.description ?? '';
      let disableModelInvocation = activeSkill?.disableModelInvocation ?? false;
      let updatedAt: string | null = null;

      try {
        const info = await stat(filePath);
        updatedAt = info.mtime.toISOString();
      } catch {
        // ignore missing stat
      }

      if (!activeSkill) {
        try {
          const content = await readFile(filePath, 'utf8');
          const { frontmatter } = parseFrontmatter<{
            name?: string;
            description?: string;
            'disable-model-invocation'?: boolean;
          }>(content);
          name = typeof frontmatter.name === 'string' && frontmatter.name.trim()
            ? frontmatter.name.trim()
            : basename(filePath) === 'SKILL.md'
              ? basename(dirname(filePath))
              : basename(filePath, extname(filePath));
          description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
          disableModelInvocation = Boolean(frontmatter['disable-model-invocation']);
        } catch {
          name = basename(filePath) === 'SKILL.md'
            ? basename(dirname(filePath))
            : basename(filePath, extname(filePath));
        }
      }

      const baseDir = dirname(filePath);
      const inManagedSkillsDir = isUnderDir(filePath, globalSkillsDir)
        || (projectSkillsDir !== null && isUnderDir(filePath, projectSkillsDir));
      const sourceMeta = inManagedSkillsDir ? await findSkillSourceMeta(baseDir, boundary) : null;
      const gitRoot = inManagedSkillsDir ? await findGitRootUpward(baseDir, boundary) : null;

      let origin: CustomSkillItem['origin'] = 'auto';
      let source = res.metadata.source;
      if (res.metadata.origin === 'package') {
        origin = 'package';
      } else if (sourceMeta) {
        origin = sourceMeta.meta.sourceType;
        source = sourceMeta.meta.source;
      } else if (gitRoot) {
        origin = 'git';
        source = gitRoot;
      } else if (res.metadata.source === 'local') {
        origin = 'local';
        source = filePath;
      }

      const editable = res.metadata.origin !== 'package' && existsSync(filePath);
      const updatable = Boolean(sourceMeta || gitRoot || res.metadata.origin === 'package');
      const removable = res.metadata.origin !== 'package' && (inManagedSkillsDir || res.metadata.source === 'local');

      items.push({
        id: filePath,
        name: name || basename(filePath),
        description,
        filePath,
        baseDir,
        scope,
        origin,
        source,
        enabled: res.enabled,
        active: Boolean(activeSkill && res.enabled),
        editable,
        updatable,
        removable,
        disableModelInvocation,
        updatedAt,
      });
    };

    for (const res of resolvedSkills) {
      await addFromResolved(res);
    }

    // Include any active skills registered dynamically by extensions
    for (const activeSkill of activeSkills) {
      const filePath = resolve(activeSkill.filePath);
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      const scope: CustomResourceScope = activeSkill.sourceInfo?.scope === 'project' ? 'project' : 'global';
      items.push({
        id: filePath,
        name: activeSkill.name,
        description: activeSkill.description,
        filePath,
        baseDir: activeSkill.baseDir,
        scope,
        origin: activeSkill.sourceInfo?.origin === 'package' ? 'package' : 'auto',
        source: activeSkill.sourceInfo?.source ?? 'auto',
        enabled: true,
        active: true,
        editable: existsSync(filePath),
        updatable: false,
        removable: false,
        disableModelInvocation: activeSkill.disableModelInvocation,
        updatedAt: null,
      });
    }

    return items.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
  }

  private async collectExtensions(
    resolvedExtensions: ResolvedResource[],
    packageManager: DefaultPackageManager,
    settingsManager: SettingsManager,
    loadedExtensions: ReturnType<DefaultResourceLoader['getExtensions']>,
    effectiveCwd: string | null,
  ): Promise<CustomExtensionItem[]> {
    const loadedByResolvedPath = new Map<string, { tools: CustomExtensionToolInfo[]; commands: CustomExtensionCommandInfo[] }>();
    for (const ext of loadedExtensions.extensions) {
      const key = resolve(ext.resolvedPath || ext.path);
      const tools: CustomExtensionToolInfo[] = Array.from(ext.tools.values()).map((registered) => ({
        name: registered.definition.name,
        ...(registered.definition.label ? { label: registered.definition.label } : {}),
        description: registered.definition.description ?? '',
      }));
      const commands: CustomExtensionCommandInfo[] = Array.from(ext.commands.values()).map((cmd) => ({
        name: cmd.name,
        description: cmd.description ?? '',
      }));
      loadedByResolvedPath.set(key, { tools, commands });
    }
    const errorByPath = new Map<string, string>();
    for (const err of loadedExtensions.errors) {
      errorByPath.set(resolve(err.path), err.error);
    }

    const globalExtensionsDir = join(this.agentDir, 'extensions');
    const projectExtensionsDir = effectiveCwd ? join(effectiveCwd, '.pi', 'extensions') : null;
    const globalSettings = settingsManager.getGlobalSettings();
    const projectSettings = settingsManager.getProjectSettings();

    const items: CustomExtensionItem[] = [];
    const groupedPackages = new Map<string, {
      source: string;
      scope: CustomResourceScope;
      installedPath: string;
      resources: ResolvedResource[];
    }>();

    const configuredPackages = packageManager.listConfiguredPackages();
    for (const pkg of configuredPackages) {
      const scope: CustomResourceScope = pkg.scope === 'project' ? 'project' : 'global';
      const key = `${scope}::${pkg.source}`;
      groupedPackages.set(key, {
        source: pkg.source,
        scope,
        installedPath: pkg.installedPath ?? pkg.source,
        resources: [],
      });
    }

    for (const res of resolvedExtensions) {
      if (res.metadata.origin === 'package') {
        const scope: CustomResourceScope = res.metadata.scope === 'project' ? 'project' : 'global';
        const key = `${scope}::${res.metadata.source}`;
        let group = groupedPackages.get(key);
        if (!group) {
          group = {
            source: res.metadata.source,
            scope,
            installedPath: res.metadata.packageRoot ?? dirname(res.path),
            resources: [],
          };
          groupedPackages.set(key, group);
        }
        group.resources.push(res);
        continue;
      }

      const filePath = resolve(res.path);
      const scope: CustomResourceScope = res.metadata.scope === 'project' ? 'project' : 'global';
      const loaded = loadedByResolvedPath.get(filePath);
      const loadError = errorByPath.get(filePath) ?? null;
      const pkgMeta = await readPackageMetadata(dirname(filePath));
      const inManagedDir = isUnderDir(filePath, globalExtensionsDir)
        || (projectExtensionsDir !== null && isUnderDir(filePath, projectExtensionsDir));
      const gitRoot = inManagedDir
        ? await findGitRootUpward(dirname(filePath), scope === 'project' && projectExtensionsDir ? projectExtensionsDir : globalExtensionsDir)
        : null;

      items.push({
        id: filePath,
        name: pkgMeta?.name || extensionDisplayName(filePath, null),
        description: pkgMeta?.description || filePath,
        path: filePath,
        source: res.metadata.source === 'auto' ? 'auto' : filePath,
        kind: gitRoot ? 'git' : inferExtensionKind(res.metadata.source, res.metadata.origin),
        scope,
        enabled: res.enabled,
        active: Boolean(res.enabled && loaded && !loadError),
        loadError,
        version: pkgMeta?.version ?? null,
        updatable: Boolean(gitRoot),
        removable: inManagedDir || res.metadata.source === 'local',
        packageSource: null,
        tools: loaded?.tools ?? [],
        commands: loaded?.commands ?? [],
      });
    }

    for (const group of groupedPackages.values()) {
      const settingsList = group.scope === 'project' ? (projectSettings.packages ?? []) : (globalSettings.packages ?? []);
      const rawEntry = settingsList.find((entry) => packageSourceString(entry) === group.source);
      const explicitlyDisabled = typeof rawEntry === 'object'
        && Array.isArray(rawEntry.extensions)
        && rawEntry.extensions.length === 0;

      const anyEnabled = group.resources.length > 0
        ? group.resources.some((r) => r.enabled)
        : !explicitlyDisabled;

      const tools: CustomExtensionToolInfo[] = [];
      const commands: CustomExtensionCommandInfo[] = [];
      const toolNames = new Set<string>();
      const commandNames = new Set<string>();
      const loadErrors: string[] = [];
      let loadedCount = 0;

      for (const r of group.resources) {
        const key = resolve(r.path);
        const loaded = loadedByResolvedPath.get(key);
        if (loaded) {
          loadedCount += 1;
          for (const t of loaded.tools) {
            if (!toolNames.has(t.name)) {
              toolNames.add(t.name);
              tools.push(t);
            }
          }
          for (const c of loaded.commands) {
            if (!commandNames.has(c.name)) {
              commandNames.add(c.name);
              commands.push(c);
            }
          }
        }
        const err = errorByPath.get(key);
        if (err) loadErrors.push(err);
      }

      const pkgMeta = await readPackageMetadata(group.installedPath);
      const kind = inferExtensionKind(group.source, 'package');

      items.push({
        id: `pkg:${group.scope}:${group.source}`,
        name: pkgMeta?.name || extensionDisplayName(group.installedPath, group.source),
        description: pkgMeta?.description || group.source,
        path: group.installedPath,
        source: group.source,
        kind,
        scope: group.scope,
        enabled: anyEnabled && !explicitlyDisabled,
        active: anyEnabled && !explicitlyDisabled && loadErrors.length === 0 && (group.resources.length === 0 || loadedCount > 0),
        loadError: loadErrors.length > 0 ? loadErrors.join('; ') : null,
        version: pkgMeta?.version ?? null,
        updatable: kind === 'npm' || kind === 'git',
        removable: true,
        packageSource: group.source,
        tools,
        commands,
      });
    }

    return items.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
  }

  private async collectPromptTemplates(
    resolvedPrompts: ResolvedResource[],
    activePrompts: ReturnType<DefaultResourceLoader['getPrompts']>['prompts'],
    effectiveCwd: string | null,
  ): Promise<CustomPromptTemplateItem[]> {
    const activeByPath = new Map(
      activePrompts
        .filter((item): item is typeof item & { filePath: string } => typeof item.filePath === 'string')
        .map((item) => [resolve(item.filePath), item]),
    );
    const globalPromptsDir = join(this.agentDir, 'prompts');
    const projectPromptsDir = effectiveCwd ? join(effectiveCwd, '.pi', 'prompts') : null;
    const seen = new Set<string>();
    const items: CustomPromptTemplateItem[] = [];

    for (const res of resolvedPrompts) {
      const filePath = resolve(res.path);
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      const scope: CustomResourceScope = res.metadata.scope === 'project' ? 'project' : 'global';
      const active = activeByPath.get(filePath);
      const inManagedDir = isUnderDir(filePath, globalPromptsDir)
        || (projectPromptsDir !== null && isUnderDir(filePath, projectPromptsDir));
      items.push({
        id: filePath,
        name: active?.name ?? basename(filePath, extname(filePath)),
        description: active?.description ?? '',
        filePath,
        scope,
        enabled: res.enabled,
        active: Boolean(active && res.enabled),
        editable: res.metadata.origin !== 'package' && existsSync(filePath),
        removable: res.metadata.origin !== 'package' && inManagedDir,
      });
    }

    for (const active of activePrompts) {
      if (!active.filePath) continue;
      const filePath = resolve(active.filePath);
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      const scope: CustomResourceScope = active.sourceInfo?.scope === 'project' ? 'project' : 'global';
      items.push({
        id: filePath,
        name: active.name,
        description: active.description,
        filePath,
        scope,
        enabled: true,
        active: true,
        editable: existsSync(filePath),
        removable: false,
      });
    }

    return items.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
  }

  private async collectMcpServers(effectiveCwd: string | null): Promise<{
    servers: CustomMcpServerItem[];
    errors: string[];
  }> {
    const errors: string[] = [];
    const globalPath = this.mcpConfigPath('global', effectiveCwd);
    const globalRead = await this.readRawMcpFile(globalPath);
    if (globalRead.error) errors.push(globalRead.error);

    const projectPath = effectiveCwd ? this.mcpConfigPath('project', effectiveCwd) : null;
    const projectRead = projectPath ? await this.readRawMcpFile(projectPath) : { data: {}, error: null };
    if (projectRead.error) errors.push(projectRead.error);

    const merged = new Map<string, {
      name: string;
      scope: CustomResourceScope;
      hasProjectOverride: boolean;
      configPath: string;
      raw: RawMcpServerEntry;
    }>();

    for (const [name, entry] of Object.entries(globalRead.data.mcpServers ?? {})) {
      if (!isRecord(entry)) continue;
      const validated = validateMcpServerConfig(name, entry);
      if (typeof validated === 'string') {
        errors.push(`${globalPath}: ${validated}`);
        continue;
      }
      merged.set(name, {
        name,
        scope: 'global',
        hasProjectOverride: false,
        configPath: globalPath,
        raw: entry,
      });
    }

    if (projectPath) {
      for (const [name, entry] of Object.entries(projectRead.data.mcpServers ?? {})) {
        if (!isRecord(entry)) continue;
        if (isMcpServerOverride(entry)) {
          const base = merged.get(name);
          if (!base) {
            errors.push(`${projectPath}: server "${name}" needs "command" or "url", or a global server to override`);
            continue;
          }
          merged.set(name, {
            ...base,
            hasProjectOverride: true,
            raw: { ...base.raw, ...entry },
          });
          continue;
        }
        const validated = validateMcpServerConfig(name, entry);
        if (typeof validated === 'string') {
          errors.push(`${projectPath}: ${validated}`);
          continue;
        }
        merged.set(name, {
          name,
          scope: 'project',
          hasProjectOverride: false,
          configPath: projectPath,
          raw: entry,
        });
      }
    }

    const servers: CustomMcpServerItem[] = [];
    for (const item of merged.values()) {
      const enabled = item.raw.enabled !== false;
      const isHttp = typeof item.raw.url === 'string' && item.raw.url.length > 0;
      const transport: CustomMcpTransport = isHttp ? 'http' : 'stdio';
      const exposure: CustomMcpExposure = VALID_MCP_EXPOSURES.has(item.raw.exposure as CustomMcpExposure)
        ? (item.raw.exposure as CustomMcpExposure)
        : 'direct';
      const cached = this.mcpTestCache.get(this.mcpCacheKey(item.configPath, item.name));
      const status: CustomMcpConnectionStatus = !enabled
        ? 'disabled'
        : cached
          ? cached.status
          : 'unknown';

      servers.push({
        name: item.name,
        scope: item.scope,
        hasProjectOverride: item.hasProjectOverride,
        transport,
        enabled,
        exposure,
        description: typeof item.raw.description === 'string' && item.raw.description.trim()
          ? item.raw.description.trim()
          : null,
        timeout: typeof item.raw.timeout === 'number' && Number.isFinite(item.raw.timeout)
          ? item.raw.timeout
          : null,
        command: !isHttp && typeof item.raw.command === 'string' ? item.raw.command : null,
        args: !isHttp && Array.isArray(item.raw.args) ? item.raw.args.map(String) : [],
        cwd: !isHttp && typeof item.raw.cwd === 'string' ? item.raw.cwd : null,
        env: !isHttp ? maskKeyValueMap(isRecord(item.raw.env) ? item.raw.env as Record<string, string> : undefined) : [],
        url: isHttp && typeof item.raw.url === 'string' ? item.raw.url : null,
        headers: isHttp ? maskKeyValueMap(isRecord(item.raw.headers) ? item.raw.headers as Record<string, string> : undefined) : [],
        configPath: item.configPath,
        status,
        lastError: cached?.error ?? null,
        lastCheckedAt: cached?.checkedAt ?? null,
        latencyMs: cached?.latencyMs ?? null,
        serverVersion: cached?.serverVersion ?? null,
        instructions: cached?.instructions ?? null,
        hasResources: cached?.hasResources ?? false,
        tools: cached?.tools ?? [],
      });
    }

    return {
      servers: servers.sort((a, b) => a.name.localeCompare(b.name)),
      errors,
    };
  }

  // ---- Skills Operations ----

  async readSkillContent(options: { filePath: string; cwd?: string; deviceId?: string }): Promise<CustomSkillContent> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const skill = snapshot.skills.find((item) => resolve(item.filePath) === target);
    if (!skill) {
      throw new HttpError(404, `Skill not found: ${options.filePath}`);
    }
    const content = await readFile(skill.filePath, 'utf8');
    return {
      filePath: skill.filePath,
      name: skill.name,
      scope: skill.scope,
      content,
      editable: skill.editable,
    };
  }

  async saveSkillContent(options: {
    filePath: string;
    content: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomSkillContent> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const skill = snapshot.skills.find((item) => resolve(item.filePath) === target);
    if (!skill) {
      throw new HttpError(404, `Skill not found: ${options.filePath}`);
    }
    if (!skill.editable) {
      throw new HttpError(403, 'This skill is read-only and cannot be edited directly');
    }
    await atomicWriteFile(skill.filePath, options.content);
    this.onConfigChanged?.(skill.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);

    const { frontmatter } = parseFrontmatter<{ name?: string }>(options.content);
    return {
      filePath: skill.filePath,
      name: typeof frontmatter.name === 'string' && frontmatter.name.trim() ? frontmatter.name.trim() : skill.name,
      scope: skill.scope,
      content: options.content,
      editable: true,
    };
  }

  async createSkill(options: {
    scope: CustomResourceScope;
    name: string;
    description: string;
    content: string;
    disableModelInvocation?: boolean;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, options.scope === 'project');
    const folderName = sanitizeFolderName(options.name);
    const targetBase = options.scope === 'project'
      ? join(effectiveCwd!, '.pi', 'skills')
      : join(this.agentDir, 'skills');
    const skillDir = join(targetBase, folderName);
    const skillFile = join(skillDir, 'SKILL.md');
    if (existsSync(skillFile)) {
      throw new HttpError(409, `Skill "${folderName}" already exists in ${options.scope} scope`);
    }

    const body = options.content.trimStart();
    const finalContent = body.startsWith('---')
      ? options.content
      : [
          '---',
          `name: ${folderName}`,
          `description: ${JSON.stringify(options.description.trim() || `Skill ${folderName}`)}`,
          ...(options.disableModelInvocation ? ['disable-model-invocation: true'] : []),
          '---',
          '',
          options.content.trim() || `# ${folderName}\n`,
          '',
        ].join('\n');

    await atomicWriteFile(skillFile, finalContent);
    this.onConfigChanged?.(options.scope === 'project' ? (effectiveCwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
  }

  async importSkill(options: {
    scope: CustomResourceScope;
    source: string;
    sourceType?: 'auto' | 'local' | 'git';
    name?: string;
    subpath?: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ imported: string[]; snapshot: CustomResourcesSnapshot }> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, options.scope === 'project');
    const rawSource = options.source.trim();
    if (!rawSource) throw new HttpError(400, 'Skill import source is required');

    const detectedType: 'local' | 'git' = options.sourceType && options.sourceType !== 'auto'
      ? options.sourceType
      : isGitUrl(rawSource)
        ? 'git'
        : 'local';

    const targetRoot = options.scope === 'project'
      ? join(effectiveCwd!, '.pi', 'skills')
      : join(this.agentDir, 'skills');
    await mkdir(targetRoot, { recursive: true });

    const imported: string[] = [];

    if (detectedType === 'local') {
      const expanded = resolve(expandHome(rawSource));
      if (!existsSync(expanded)) {
        throw new HttpError(404, `Local skill source not found: ${expanded}`);
      }
      const sourceReal = await realpath(expanded);
      const sourceStat = await stat(sourceReal);
      const now = new Date().toISOString();

      if (sourceStat.isFile()) {
        if (!sourceReal.toLowerCase().endsWith('.md')) {
          throw new HttpError(400, 'Local skill file must be a Markdown (.md) file');
        }
        const folderName = sanitizeFolderName(
          options.name?.trim() || (basename(sourceReal) === 'SKILL.md' ? basename(dirname(sourceReal)) : basename(sourceReal, '.md')),
        );
        const destDir = join(targetRoot, folderName);
        await mkdir(destDir, { recursive: true });
        await cp(sourceReal, join(destDir, 'SKILL.md'), { force: true });
        await atomicWriteFile(
          join(destDir, SKILL_SOURCE_META_FILE),
          `${JSON.stringify({ sourceType: 'local', source: sourceReal, importedAt: now, updatedAt: now } satisfies SkillSourceMeta, null, 2)}\n`,
        );
        imported.push(join(destDir, 'SKILL.md'));
      } else if (sourceStat.isDirectory()) {
        const subDir = options.subpath?.trim() ? resolve(sourceReal, options.subpath.trim()) : sourceReal;
        if (!isUnderDir(subDir, sourceReal) || !existsSync(subDir)) {
          throw new HttpError(400, `Invalid subpath "${options.subpath}" inside ${sourceReal}`);
        }
        const discovered = loadSkillsFromDir({ dir: subDir, source: 'import' });
        if (discovered.skills.length === 0) {
          throw new HttpError(400, `No valid skills (SKILL.md or .md) found in ${subDir}`);
        }
        const folderName = sanitizeFolderName(options.name?.trim() || basename(subDir));
        const destDir = join(targetRoot, folderName);
        if (resolve(destDir) === resolve(subDir)) {
          throw new HttpError(400, 'Source directory is already the target skill directory');
        }
        await rm(destDir, { recursive: true, force: true });
        await cp(subDir, destDir, {
          recursive: true,
          force: true,
          filter: (src) => basename(src) !== '.git' && basename(src) !== 'node_modules',
        });
        await atomicWriteFile(
          join(destDir, SKILL_SOURCE_META_FILE),
          `${JSON.stringify({
            sourceType: 'local',
            source: sourceReal,
            ...(options.subpath?.trim() ? { subpath: options.subpath.trim() } : {}),
            importedAt: now,
            updatedAt: now,
          } satisfies SkillSourceMeta, null, 2)}\n`,
        );
        const reloaded = loadSkillsFromDir({ dir: destDir, source: 'import' });
        imported.push(...reloaded.skills.map((s) => s.filePath));
      } else {
        throw new HttpError(400, 'Skill source must be a file or directory');
      }
    } else {
      const cloneUrl = normalizeGitCloneUrl(rawSource);
      const folderName = sanitizeFolderName(
        options.name?.trim()
          || (options.subpath?.trim() ? basename(options.subpath.trim()) : inferRepoName(cloneUrl)),
      );
      const destDir = join(targetRoot, folderName);
      const now = new Date().toISOString();

      if (options.subpath?.trim()) {
        const tempDir = await mkdtemp(join(tmpdir(), 'echora-skill-git-'));
        try {
          await runGit(['clone', '--depth', '1', cloneUrl, tempDir]);
          const subDir = resolve(tempDir, options.subpath.trim());
          if (!isUnderDir(subDir, tempDir) || !existsSync(subDir)) {
            throw new HttpError(400, `Subpath "${options.subpath}" not found in repository`);
          }
          const discovered = loadSkillsFromDir({ dir: subDir, source: 'import' });
          if (discovered.skills.length === 0) {
            throw new HttpError(400, `No valid skills found under "${options.subpath}" in repository`);
          }
          await rm(destDir, { recursive: true, force: true });
          await cp(subDir, destDir, {
            recursive: true,
            force: true,
            filter: (src) => basename(src) !== '.git' && basename(src) !== 'node_modules',
          });
          await atomicWriteFile(
            join(destDir, SKILL_SOURCE_META_FILE),
            `${JSON.stringify({
              sourceType: 'git',
              source: cloneUrl,
              subpath: options.subpath.trim(),
              importedAt: now,
              updatedAt: now,
            } satisfies SkillSourceMeta, null, 2)}\n`,
          );
          const reloaded = loadSkillsFromDir({ dir: destDir, source: 'import' });
          imported.push(...reloaded.skills.map((s) => s.filePath));
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      } else {
        const tempDir = await mkdtemp(join(tmpdir(), 'echora-skill-git-'));
        try {
          await runGit(['clone', '--depth', '1', cloneUrl, tempDir]);
          const discovered = loadSkillsFromDir({ dir: tempDir, source: 'import' });
          if (discovered.skills.length === 0) {
            throw new HttpError(400, `Repository does not contain any valid skills (SKILL.md or .md)`);
          }
          await rm(destDir, { recursive: true, force: true });
          await cp(tempDir, destDir, { recursive: true, force: true });
          await atomicWriteFile(
            join(destDir, SKILL_SOURCE_META_FILE),
            `${JSON.stringify({
              sourceType: 'git',
              source: cloneUrl,
              importedAt: now,
              updatedAt: now,
            } satisfies SkillSourceMeta, null, 2)}\n`,
          );
          const reloaded = loadSkillsFromDir({ dir: destDir, source: 'import' });
          imported.push(...reloaded.skills.map((s) => s.filePath));
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      }
    }

    this.onConfigChanged?.(options.scope === 'project' ? (effectiveCwd ?? undefined) : undefined);
    const snapshot = await this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
    return { imported, snapshot };
  }

  async updateSkill(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ updated: boolean; message: string; snapshot: CustomResourcesSnapshot }> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const skill = snapshot.skills.find((item) => resolve(item.filePath) === target);
    if (!skill) {
      throw new HttpError(404, `Skill not found: ${options.filePath}`);
    }

    const boundary = skill.scope === 'project' && snapshot.cwd
      ? join(snapshot.cwd, '.pi', 'skills')
      : join(this.agentDir, 'skills');

    if (skill.origin === 'package') {
      const { packageManager } = this.createManagers(snapshot.cwd);
      await packageManager.update(skill.source);
      this.onConfigChanged?.(skill.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
      const refreshed = await this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
      return { updated: true, message: `已更新技能包 ${skill.source}`, snapshot: refreshed };
    }

    const gitRoot = await findGitRootUpward(skill.baseDir, boundary);
    if (gitRoot) {
      const before = (await runGit(['rev-parse', 'HEAD'], gitRoot)).stdout;
      await runGit(['pull', '--ff-only'], gitRoot);
      const after = (await runGit(['rev-parse', 'HEAD'], gitRoot)).stdout;
      const metaPath = join(gitRoot, SKILL_SOURCE_META_FILE);
      const existingMeta = await readJsonFileIfExists<SkillSourceMeta>(metaPath).catch(() => null);
      if (existingMeta) {
        existingMeta.updatedAt = new Date().toISOString();
        await atomicWriteFile(metaPath, `${JSON.stringify(existingMeta, null, 2)}\n`);
      }
      this.onConfigChanged?.(skill.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
      const refreshed = await this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
      return {
        updated: before !== after,
        message: before !== after ? `已更新至 ${after.slice(0, 7)}` : '已是最新版本',
        snapshot: refreshed,
      };
    }

    const sourceMeta = await findSkillSourceMeta(skill.baseDir, boundary);
    if (sourceMeta) {
      const { dir, meta } = sourceMeta;
      const now = new Date().toISOString();
      if (meta.sourceType === 'local') {
        const srcPath = meta.subpath ? resolve(meta.source, meta.subpath) : resolve(meta.source);
        if (!existsSync(srcPath)) {
          throw new HttpError(404, `Original skill source no longer exists: ${srcPath}`);
        }
        const srcStat = await stat(srcPath);
        if (srcStat.isFile()) {
          await cp(srcPath, join(dir, 'SKILL.md'), { force: true });
        } else {
          await cp(srcPath, dir, {
            recursive: true,
            force: true,
            filter: (src) => basename(src) !== '.git' && basename(src) !== 'node_modules',
          });
        }
        await atomicWriteFile(
          join(dir, SKILL_SOURCE_META_FILE),
          `${JSON.stringify({ ...meta, updatedAt: now } satisfies SkillSourceMeta, null, 2)}\n`,
        );
        this.onConfigChanged?.(skill.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
        const refreshed = await this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
        return { updated: true, message: '已从本地源目录重新同步技能内容', snapshot: refreshed };
      }

      if (meta.sourceType === 'git') {
        const tempDir = await mkdtemp(join(tmpdir(), 'echora-skill-update-'));
        try {
          await runGit(['clone', '--depth', '1', meta.source, tempDir]);
          const srcPath = meta.subpath ? resolve(tempDir, meta.subpath) : tempDir;
          if (!isUnderDir(srcPath, tempDir) || !existsSync(srcPath)) {
            throw new HttpError(404, `Subpath "${meta.subpath ?? ''}" no longer exists in repository`);
          }
          await cp(srcPath, dir, {
            recursive: true,
            force: true,
            filter: (src) => basename(src) !== '.git' && basename(src) !== 'node_modules',
          });
          await atomicWriteFile(
            join(dir, SKILL_SOURCE_META_FILE),
            `${JSON.stringify({ ...meta, updatedAt: now } satisfies SkillSourceMeta, null, 2)}\n`,
          );
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
        this.onConfigChanged?.(skill.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
        const refreshed = await this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
        return { updated: true, message: '已从 Git 仓库拉取最新技能内容', snapshot: refreshed };
      }
    }

    throw new HttpError(400, 'This skill was created locally without an external import source');
  }

  async toggleSkill(options: {
    filePath: string;
    enabled: boolean;
    scope?: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const skill = snapshot.skills.find((item) => resolve(item.filePath) === target);
    if (!skill) {
      throw new HttpError(404, `Skill not found: ${options.filePath}`);
    }

    const targetScope = options.scope ?? skill.scope;
    const effectiveCwd = targetScope === 'project' ? snapshot.cwd : snapshot.cwd;
    if (targetScope === 'project' && !effectiveCwd) {
      throw new HttpError(400, 'Project scope requires an active project directory (cwd)');
    }

    const { settingsManager } = this.createManagers(effectiveCwd);
    const baseDir = targetScope === 'project' ? join(effectiveCwd!, '.pi') : this.agentDir;
    const current = targetScope === 'project'
      ? settingsManager.getProjectSettings().skills
      : settingsManager.getGlobalSettings().skills;
    const next = updateOverridePatterns(current, skill.filePath, baseDir, options.enabled);

    if (targetScope === 'project') {
      settingsManager.setProjectSkillPaths(next);
    } else {
      settingsManager.setSkillPaths(next);
    }
    await settingsManager.flush();

    this.onConfigChanged?.(targetScope === 'project' ? (effectiveCwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
  }

  async removeSkill(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const skill = snapshot.skills.find((item) => resolve(item.filePath) === target);
    if (!skill) {
      throw new HttpError(404, `Skill not found: ${options.filePath}`);
    }
    if (!skill.removable) {
      throw new HttpError(403, 'Skills provided by an extension package must be removed via Extensions');
    }

    const globalSkillsDir = join(this.agentDir, 'skills');
    const projectSkillsDir = snapshot.cwd ? join(snapshot.cwd, '.pi', 'skills') : null;
    const managedRoot = skill.scope === 'project' ? projectSkillsDir : globalSkillsDir;

    if (managedRoot && isUnderDir(skill.filePath, managedRoot)) {
      if (basename(skill.filePath) === 'SKILL.md' && resolve(skill.baseDir) !== resolve(managedRoot)) {
        await rm(skill.baseDir, { recursive: true, force: true });
      } else {
        await rm(skill.filePath, { force: true });
      }
    }

    // Clean any settings.json references/overrides for this skill
    const { settingsManager } = this.createManagers(snapshot.cwd);
    const baseDir = skill.scope === 'project' && snapshot.cwd ? join(snapshot.cwd, '.pi') : this.agentDir;
    const current = skill.scope === 'project'
      ? (settingsManager.getProjectSettings().skills ?? [])
      : (settingsManager.getGlobalSettings().skills ?? []);
    const rel = toPosixPath(relative(baseDir, skill.filePath));
    const abs = toPosixPath(skill.filePath);
    const parentRel = toPosixPath(relative(baseDir, skill.baseDir));
    const parentAbs = toPosixPath(skill.baseDir);
    const cleaned = current.filter((entry) => {
      const normalized = normalizeOverrideEntry(entry);
      return normalized !== rel && normalized !== abs && normalized !== parentRel && normalized !== parentAbs;
    });
    if (cleaned.length !== current.length) {
      if (skill.scope === 'project') {
        settingsManager.setProjectSkillPaths(cleaned);
      } else {
        settingsManager.setSkillPaths(cleaned);
      }
      await settingsManager.flush();
    }

    this.onConfigChanged?.(skill.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
  }

  // ---- MCP Server Operations ----

  async saveMcpServer(options: {
    name: string;
    scope: CustomResourceScope;
    transport: CustomMcpTransport;
    enabled?: boolean;
    exposure?: CustomMcpExposure;
    description?: string | null;
    timeout?: number | null;
    command?: string;
    args?: string[];
    cwd?: string | null;
    env?: Array<{ key: string; value?: string; keepExisting?: boolean }>;
    url?: string;
    headers?: Array<{ key: string; value?: string; keepExisting?: boolean }>;
    projectCwd?: string;
    deviceId?: string;
    isUpdate?: boolean;
  }): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.projectCwd, options.deviceId, options.scope === 'project');
    const name = options.name.trim();
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) {
      throw new HttpError(400, 'MCP server name must contain only letters, digits, dots, hyphens, or underscores');
    }

    const configPath = this.mcpConfigPath(options.scope, effectiveCwd);
    const { data, error } = await this.readRawMcpFile(configPath);
    if (error) throw new HttpError(400, error);

    const servers = isRecord(data.mcpServers) ? { ...data.mcpServers } : {};
    const existing = servers[name];
    if (!options.isUpdate && existing !== undefined) {
      throw new HttpError(409, `MCP server "${name}" already exists in ${options.scope} scope`);
    }

    // Check namespace clash against other configured servers in this file
    const clash = Object.keys(servers).find((other) => other !== name && mcpNamespace(other) === mcpNamespace(name));
    if (clash) {
      throw new HttpError(409, `MCP server "${name}" conflicts with "${clash}" (identical tool namespace)`);
    }

    const entry: RawMcpServerEntry = {};
    if (options.transport === 'stdio') {
      const command = options.command?.trim() ?? '';
      if (!command) throw new HttpError(400, 'Local (stdio) MCP server requires a command');
      entry.command = command;
      const args = (options.args ?? []).filter((item) => item.length > 0);
      if (args.length > 0) entry.args = args;
      if (options.cwd && options.cwd.trim()) entry.cwd = options.cwd.trim();
      const mergedEnv = mergeKeyValueEntries(
        options.env,
        isRecord(existing?.env) ? (existing.env as Record<string, string>) : undefined,
      );
      if (mergedEnv) entry.env = mergedEnv;
    } else {
      const url = options.url?.trim() ?? '';
      if (!url) throw new HttpError(400, 'Remote (HTTP) MCP server requires a URL');
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('URL must use http:// or https://');
        }
      } catch (cause) {
        throw new HttpError(400, `Invalid MCP server URL: ${errorMessage(cause)}`);
      }
      entry.url = url;
      const mergedHeaders = mergeKeyValueEntries(
        options.headers,
        isRecord(existing?.headers) ? (existing.headers as Record<string, string>) : undefined,
      );
      if (mergedHeaders) entry.headers = mergedHeaders;
    }

    entry.enabled = options.enabled ?? existing?.enabled ?? true;
    entry.exposure = options.exposure ?? existing?.exposure ?? 'direct';
    if (options.description && options.description.trim()) {
      entry.description = options.description.trim();
    }
    if (typeof options.timeout === 'number' && Number.isFinite(options.timeout) && options.timeout > 0) {
      entry.timeout = Math.round(options.timeout);
    }

    const validationError = validateMcpServerConfig(name, entry);
    if (typeof validationError === 'string') {
      throw new HttpError(400, validationError);
    }

    servers[name] = entry;
    data.mcpServers = servers;
    await this.writeRawMcpFile(configPath, data, options.scope);
    this.mcpTestCache.delete(this.mcpCacheKey(configPath, name));

    this.onConfigChanged?.(options.scope === 'project' ? (effectiveCwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
  }

  async toggleMcpServer(options: {
    name: string;
    enabled: boolean;
    scope: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, options.scope === 'project');
    const configPath = this.mcpConfigPath(options.scope, effectiveCwd);
    const { data, error } = await this.readRawMcpFile(configPath);
    if (error) throw new HttpError(400, error);

    const servers = isRecord(data.mcpServers) ? { ...data.mcpServers } : {};
    const existing = servers[options.name];
    if (!existing) {
      // Allow project-level override of a global server
      if (options.scope === 'project') {
        const globalRead = await this.readRawMcpFile(this.mcpConfigPath('global', effectiveCwd));
        if (globalRead.data.mcpServers?.[options.name]) {
          servers[options.name] = { enabled: options.enabled };
          data.mcpServers = servers;
          await this.writeRawMcpFile(configPath, data, 'project');
          this.onConfigChanged?.(effectiveCwd ?? undefined);
          return this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
        }
      }
      throw new HttpError(404, `MCP server "${options.name}" not found in ${options.scope} scope`);
    }

    servers[options.name] = { ...existing, enabled: options.enabled };
    data.mcpServers = servers;
    await this.writeRawMcpFile(configPath, data, options.scope);
    this.onConfigChanged?.(options.scope === 'project' ? (effectiveCwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
  }

  async removeMcpServer(options: {
    name: string;
    scope: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, options.scope === 'project');
    const configPath = this.mcpConfigPath(options.scope, effectiveCwd);
    const { data, error } = await this.readRawMcpFile(configPath);
    if (error) throw new HttpError(400, error);

    const servers = isRecord(data.mcpServers) ? { ...data.mcpServers } : {};
    if (!(options.name in servers)) {
      throw new HttpError(404, `MCP server "${options.name}" not found in ${options.scope} scope`);
    }
    delete servers[options.name];
    data.mcpServers = servers;
    await this.writeRawMcpFile(configPath, data, options.scope);
    this.mcpTestCache.delete(this.mcpCacheKey(configPath, options.name));

    this.onConfigChanged?.(options.scope === 'project' ? (effectiveCwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
  }

  async testMcpServer(options: {
    name: string;
    scope?: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ result: CustomMcpTestResult; snapshot: CustomResourcesSnapshot }> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, false);
    const globalPath = this.mcpConfigPath('global', effectiveCwd);
    const projectPath = effectiveCwd ? this.mcpConfigPath('project', effectiveCwd) : null;

    let targetScope: CustomResourceScope = options.scope ?? 'global';
    let targetConfigPath = globalPath;
    let rawEntry: RawMcpServerEntry | undefined;

    if (projectPath && (!options.scope || options.scope === 'project')) {
      const projectRead = await this.readRawMcpFile(projectPath);
      const projEntry = projectRead.data.mcpServers?.[options.name];
      if (projEntry && !isMcpServerOverride(projEntry)) {
        targetScope = 'project';
        targetConfigPath = projectPath;
        rawEntry = projEntry;
      } else if (projEntry && isMcpServerOverride(projEntry)) {
        const globalRead = await this.readRawMcpFile(globalPath);
        const base = globalRead.data.mcpServers?.[options.name];
        if (base) {
          targetScope = 'global';
          targetConfigPath = globalPath;
          rawEntry = { ...base, ...projEntry };
        }
      }
    }

    if (!rawEntry && (!options.scope || options.scope === 'global')) {
      const globalRead = await this.readRawMcpFile(globalPath);
      const globalEntry = globalRead.data.mcpServers?.[options.name];
      if (globalEntry) {
        targetScope = 'global';
        targetConfigPath = globalPath;
        rawEntry = globalEntry;
      }
    }

    if (!rawEntry) {
      throw new HttpError(404, `MCP server "${options.name}" not found`);
    }

    const startedAt = Date.now();
    const timeoutMs = Math.min(
      30_000,
      Math.max(2_000, (typeof rawEntry.timeout === 'number' && rawEntry.timeout > 0 ? rawEntry.timeout : 15) * 1_000),
    );
    const client = new McpClient({
      name: 'echora',
      version: '0.1.0',
      requestTimeoutMs: timeoutMs,
    });

    let stderrChunks = '';
    let result: CustomMcpTestResult;

    try {
      let transport;
      if (typeof rawEntry.url === 'string' && rawEntry.url.length > 0) {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawEntry.headers ?? {})) {
          headers[k] = resolveSafeEnvPlaceholder(String(v), `MCP server "${options.name}" header "${k}"`);
        }
        transport = new StreamableHttpTransport({
          url: rawEntry.url,
          headers,
        });
      } else if (typeof rawEntry.command === 'string' && rawEntry.command.length > 0) {
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawEntry.env ?? {})) {
          env[k] = resolveSafeEnvPlaceholder(String(v), `MCP server "${options.name}" env "${k}"`);
        }
        const stdioCwd = rawEntry.cwd
          ? resolve(effectiveCwd ?? this.agentDir, expandHome(rawEntry.cwd))
          : (effectiveCwd ?? this.agentDir);
        const stdio = new StdioTransport({
          command: expandHome(rawEntry.command),
          args: Array.isArray(rawEntry.args) ? rawEntry.args.map((arg) => expandHome(String(arg))) : [],
          cwd: stdioCwd,
          env,
          stderr: 'pipe',
          onStderr: (chunk) => {
            stderrChunks = (stderrChunks + chunk).slice(-2000);
          },
        });
        transport = stdio;
      } else {
        throw new HttpError(400, `MCP server "${options.name}" must specify either "command" or "url"`);
      }

      const init = await client.connect(transport);
      const rawTools = await client.listTools({ timeoutMs });
      const tools: CustomMcpToolInfo[] = rawTools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        ...(isRecord(tool.inputSchema) ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}),
      }));

      result = {
        name: options.name,
        scope: targetScope,
        status: 'connected',
        latencyMs: Math.max(1, Date.now() - startedAt),
        serverName: init.serverInfo?.name ?? null,
        serverVersion: init.serverInfo?.version ?? null,
        instructions: init.instructions ?? null,
        hasResources: Boolean(init.capabilities?.resources),
        tools,
        error: null,
        checkedAt: new Date().toISOString(),
      };
    } catch (cause) {
      const needsAuth = cause instanceof McpAuthRequiredError
        || (cause instanceof Error && /\b401\b|unauthorized|authentication required/i.test(cause.message));
      const detail = stderrChunks.trim()
        ? `${errorMessage(cause)} (stderr: ${stderrChunks.trim()})`
        : errorMessage(cause);
      result = {
        name: options.name,
        scope: targetScope,
        status: needsAuth ? 'needs-auth' : 'failed',
        latencyMs: Math.max(1, Date.now() - startedAt),
        serverName: null,
        serverVersion: null,
        instructions: null,
        hasResources: false,
        tools: [],
        error: detail,
        checkedAt: new Date().toISOString(),
      };
    } finally {
      await client.close().catch(() => undefined);
    }

    this.mcpTestCache.set(this.mcpCacheKey(targetConfigPath, options.name), result);
    const snapshot = await this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
    return { result, snapshot };
  }

  // ---- Extensions Operations ----

  async installExtension(options: {
    scope: CustomResourceScope;
    source: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, options.scope === 'project');
    const source = options.source.trim();
    if (!source) throw new HttpError(400, 'Extension source is required');

    const { settingsManager, packageManager } = this.createManagers(effectiveCwd);
    const local = options.scope === 'project';

    const isPackageSpec = /^npm:/i.test(source) || isGitUrl(source);
    if (isPackageSpec) {
      await packageManager.installAndPersist(source, { local });
      await settingsManager.flush();
    } else {
      const resolvedPath = resolve(effectiveCwd ?? this.agentDir, expandHome(source));
      if (!existsSync(resolvedPath)) {
        throw new HttpError(404, `Local extension path not found: ${resolvedPath}`);
      }
      const info = await stat(resolvedPath);
      if (info.isFile()) {
        if (!/\.[cm]?[jt]sx?$/i.test(resolvedPath)) {
          throw new HttpError(400, 'Extension file must be a TypeScript or JavaScript module (.ts/.js)');
        }
        const current = local
          ? [...(settingsManager.getProjectSettings().extensions ?? [])]
          : [...(settingsManager.getGlobalSettings().extensions ?? [])];
        const posixPath = toPosixPath(resolvedPath);
        const cleaned = current.filter((entry) => normalizeOverrideEntry(entry) !== posixPath);
        cleaned.push(resolvedPath);
        if (local) settingsManager.setProjectExtensionPaths(cleaned);
        else settingsManager.setExtensionPaths(cleaned);
        await settingsManager.flush();
      } else if (info.isDirectory()) {
        // Directory with package.json or pi convention subdirectories -> install as local package;
        // otherwise if it has index.ts/index.js or .ts/.js extension files -> register as extension path.
        const hasPkgJson = existsSync(join(resolvedPath, 'package.json'));
        const hasPiDirs = existsSync(join(resolvedPath, 'extensions'))
          || existsSync(join(resolvedPath, 'skills'))
          || existsSync(join(resolvedPath, 'prompts'));
        if (hasPkgJson || hasPiDirs) {
          await packageManager.installAndPersist(resolvedPath, { local });
          await settingsManager.flush();
        } else {
          const entries = await readdir(resolvedPath);
          const hasExtFiles = entries.some((name) => /\.[cm]?[jt]sx?$/i.test(name));
          if (!hasExtFiles) {
            throw new HttpError(400, `Directory does not contain a Pi package or extension files: ${resolvedPath}`);
          }
          const current = local
            ? [...(settingsManager.getProjectSettings().extensions ?? [])]
            : [...(settingsManager.getGlobalSettings().extensions ?? [])];
          const posixPath = toPosixPath(resolvedPath);
          const cleaned = current.filter((entry) => normalizeOverrideEntry(entry) !== posixPath);
          cleaned.push(resolvedPath);
          if (local) settingsManager.setProjectExtensionPaths(cleaned);
          else settingsManager.setExtensionPaths(cleaned);
          await settingsManager.flush();
        }
      } else {
        throw new HttpError(400, 'Extension source must be a package specifier, file, or directory');
      }
    }

    this.onConfigChanged?.(local ? (effectiveCwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
  }

  async updateExtension(options: {
    id: string;
    scope?: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ updated: boolean; message: string; snapshot: CustomResourcesSnapshot }> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const ext = snapshot.extensions.find((item) => item.id === options.id || item.path === options.id || item.source === options.id);
    if (!ext) {
      throw new HttpError(404, `Extension not found: ${options.id}`);
    }

    const { packageManager } = this.createManagers(snapshot.cwd);
    if (ext.packageSource) {
      await packageManager.update(ext.packageSource);
      this.onConfigChanged?.(ext.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
      const refreshed = await this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
      return { updated: true, message: `已更新扩展包 ${ext.name}`, snapshot: refreshed };
    }

    const boundary = ext.scope === 'project' && snapshot.cwd
      ? join(snapshot.cwd, '.pi', 'extensions')
      : join(this.agentDir, 'extensions');
    const gitRoot = await findGitRootUpward(dirname(ext.path), boundary);
    if (gitRoot) {
      const before = (await runGit(['rev-parse', 'HEAD'], gitRoot)).stdout;
      await runGit(['pull', '--ff-only'], gitRoot);
      const after = (await runGit(['rev-parse', 'HEAD'], gitRoot)).stdout;
      this.onConfigChanged?.(ext.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
      const refreshed = await this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
      return {
        updated: before !== after,
        message: before !== after ? `已更新至 ${after.slice(0, 7)}` : '已是最新版本',
        snapshot: refreshed,
      };
    }

    throw new HttpError(400, 'Local standalone extension has no remote package or Git upstream to update');
  }

  async toggleExtension(options: {
    id: string;
    enabled: boolean;
    scope?: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const ext = snapshot.extensions.find((item) => item.id === options.id || item.path === options.id || item.source === options.id);
    if (!ext) {
      throw new HttpError(404, `Extension not found: ${options.id}`);
    }

    const targetScope = options.scope ?? ext.scope;
    if (targetScope === 'project' && !snapshot.cwd) {
      throw new HttpError(400, 'Project scope requires an active project directory (cwd)');
    }

    const { settingsManager } = this.createManagers(snapshot.cwd);
    const local = targetScope === 'project';

    if (ext.packageSource) {
      const currentPackages = local
        ? [...(settingsManager.getProjectSettings().packages ?? [])]
        : [...(settingsManager.getGlobalSettings().packages ?? [])];
      const nextPackages: PackageSource[] = currentPackages.map((entry) => {
        if (packageSourceString(entry) !== ext.packageSource) return entry;
        if (!options.enabled) {
          if (typeof entry === 'string') {
            return { source: entry, extensions: [] };
          }
          return { ...entry, extensions: [] };
        }
        if (typeof entry === 'string') return entry;
        const { extensions: _ignored, ...rest } = entry;
        const remainingKeys = Object.keys(rest).filter((k) => k !== 'source');
        return remainingKeys.length === 0 ? rest.source : rest;
      });
      if (local) settingsManager.setProjectPackages(nextPackages);
      else settingsManager.setPackages(nextPackages);
      await settingsManager.flush();
    } else {
      const baseDir = local ? join(snapshot.cwd!, '.pi') : this.agentDir;
      const current = local
        ? settingsManager.getProjectSettings().extensions
        : settingsManager.getGlobalSettings().extensions;
      const next = updateOverridePatterns(current, ext.path, baseDir, options.enabled);
      if (local) settingsManager.setProjectExtensionPaths(next);
      else settingsManager.setExtensionPaths(next);
      await settingsManager.flush();
    }

    this.onConfigChanged?.(local ? (snapshot.cwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
  }

  async removeExtension(options: {
    id: string;
    scope?: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const ext = snapshot.extensions.find((item) => item.id === options.id || item.path === options.id || item.source === options.id);
    if (!ext) {
      throw new HttpError(404, `Extension not found: ${options.id}`);
    }

    const { settingsManager, packageManager } = this.createManagers(snapshot.cwd);
    const local = ext.scope === 'project';

    if (ext.packageSource) {
      const removed = await packageManager.removeAndPersist(ext.packageSource, { local }).catch(() => false);
      if (!removed) {
        const currentPackages = local
          ? [...(settingsManager.getProjectSettings().packages ?? [])]
          : [...(settingsManager.getGlobalSettings().packages ?? [])];
        const nextPackages = currentPackages.filter((entry) => packageSourceString(entry) !== ext.packageSource);
        if (nextPackages.length !== currentPackages.length) {
          if (local) settingsManager.setProjectPackages(nextPackages);
          else settingsManager.setPackages(nextPackages);
        }
      }
      await settingsManager.flush();
    } else {
      const managedRoot = local && snapshot.cwd
        ? join(snapshot.cwd, '.pi', 'extensions')
        : join(this.agentDir, 'extensions');
      const baseDir = local && snapshot.cwd ? join(snapshot.cwd, '.pi') : this.agentDir;

      if (isUnderDir(ext.path, managedRoot)) {
        const parentDir = dirname(ext.path);
        const statInfo = await lstat(ext.path).catch(() => null);
        if (statInfo && resolve(parentDir) !== resolve(managedRoot) && /^index\.[jt]sx?$/i.test(basename(ext.path))) {
          await rm(parentDir, { recursive: true, force: true });
        } else {
          await rm(ext.path, { recursive: true, force: true });
        }
      }

      const current = local
        ? (settingsManager.getProjectSettings().extensions ?? [])
        : (settingsManager.getGlobalSettings().extensions ?? []);
      const rel = toPosixPath(relative(baseDir, ext.path));
      const abs = toPosixPath(ext.path);
      const parentAbs = toPosixPath(dirname(ext.path));
      const cleaned = current.filter((entry) => {
        const normalized = normalizeOverrideEntry(entry);
        return normalized !== rel && normalized !== abs && normalized !== parentAbs;
      });
      if (cleaned.length !== current.length) {
        if (local) settingsManager.setProjectExtensionPaths(cleaned);
        else settingsManager.setExtensionPaths(cleaned);
        await settingsManager.flush();
      }
    }

    this.onConfigChanged?.(local ? (snapshot.cwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
  }

  // ---- Prompt Templates Operations ----

  async readPromptTemplateContent(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ filePath: string; name: string; scope: CustomResourceScope; content: string; editable: boolean }> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const template = snapshot.promptTemplates.find((item) => resolve(item.filePath) === target);
    if (!template) {
      throw new HttpError(404, `Prompt template not found: ${options.filePath}`);
    }
    const content = await readFile(template.filePath, 'utf8');
    return {
      filePath: template.filePath,
      name: template.name,
      scope: template.scope,
      content,
      editable: template.editable,
    };
  }

  async savePromptTemplateContent(options: {
    filePath: string;
    content: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ filePath: string; name: string; scope: CustomResourceScope; content: string; editable: boolean }> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const template = snapshot.promptTemplates.find((item) => resolve(item.filePath) === target);
    if (!template) {
      throw new HttpError(404, `Prompt template not found: ${options.filePath}`);
    }
    if (!template.editable) {
      throw new HttpError(403, 'This prompt template is read-only');
    }
    await atomicWriteFile(template.filePath, options.content);
    this.onConfigChanged?.(template.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
    return {
      filePath: template.filePath,
      name: template.name,
      scope: template.scope,
      content: options.content,
      editable: true,
    };
  }

  async createPromptTemplate(options: {
    scope: CustomResourceScope;
    name: string;
    description?: string;
    content: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, options.scope === 'project');
    const fileName = `${sanitizeFolderName(options.name.replace(/\.md$/i, ''))}.md`;
    const targetDir = options.scope === 'project'
      ? join(effectiveCwd!, '.pi', 'prompts')
      : join(this.agentDir, 'prompts');
    const filePath = join(targetDir, fileName);
    if (existsSync(filePath)) {
      throw new HttpError(409, `Prompt template "${fileName}" already exists in ${options.scope} scope`);
    }
    const body = options.content.trimStart();
    const finalContent = body.startsWith('---') || !options.description?.trim()
      ? options.content
      : `---\ndescription: ${JSON.stringify(options.description.trim())}\n---\n\n${options.content.trim()}\n`;
    await atomicWriteFile(filePath, finalContent);
    this.onConfigChanged?.(options.scope === 'project' ? (effectiveCwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: effectiveCwd ?? undefined, deviceId: options.deviceId });
  }

  async removePromptTemplate(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const template = snapshot.promptTemplates.find((item) => resolve(item.filePath) === target);
    if (!template) {
      throw new HttpError(404, `Prompt template not found: ${options.filePath}`);
    }
    if (!template.removable) {
      throw new HttpError(403, 'This prompt template cannot be removed directly');
    }
    await rm(template.filePath, { force: true });
    this.onConfigChanged?.(template.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined);
    return this.getSnapshot({ cwd: snapshot.cwd ?? undefined, deviceId: options.deviceId });
  }
}
