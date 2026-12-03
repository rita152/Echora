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
  symlink,
  unlink,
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
import type { DriverCustomMcpServer } from './agent-driver.js';
import type {
  AgentHarnessId,
  CustomDeviceDescriptor,
  CustomDiagnosticItem,
  CustomExtensionCommandInfo,
  CustomExtensionItem,
  CustomExtensionToolInfo,
  CustomHarnessScope,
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
import { parseCodexConfigToml, upsertCodexTomlMcpServer } from './toml.js';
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
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  onConfigChanged?: (affectedCwd?: string, affectedHarness?: AgentHarnessId) => Promise<void> | void;
}

const ALL_HARNESS_IDS: readonly AgentHarnessId[] = ['pi', 'codex', 'claude-code', 'antigravity'];

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expandHome(value: string, homeDir: string = homedir()): string {
  if (value === '~') return homeDir;
  if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) {
    return join(homeDir, value.slice(2));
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

function resolveSafeEnvPlaceholder(
  value: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (value.startsWith('!')) {
    throw new HttpError(400, `${label}: shell command substitution (!cmd) is not allowed`);
  }
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, envName: string) => {
    const resolved = env[envName];
    if (resolved === undefined) {
      throw new HttpError(400, `${label}: environment variable "${envName}" is not set`);
    }
    return resolved;
  });
}

export async function loadEchoraMcpServersForSession(
  agentDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME ?? homedir(),
): Promise<Record<string, DriverCustomMcpServer>> {
  const readFileSafe = async (filePath: string): Promise<RawMcpFile> => {
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(stripBom(raw)) as unknown;
      return isRecord(parsed) ? (parsed as RawMcpFile) : {};
    } catch {
      return {};
    }
  };

  const globalData = await readFileSafe(join(resolve(agentDir), 'mcp.json'));
  const projectData = await readFileSafe(join(resolve(cwd), '.pi', 'mcp.json'));
  const merged = new Map<string, RawMcpServerEntry>();

  for (const [name, entry] of Object.entries(globalData.mcpServers ?? {})) {
    if (!isRecord(entry) || name === 'echora_host') continue;
    if (typeof validateMcpServerConfig(name, entry) === 'string') continue;
    merged.set(name, entry);
  }

  for (const [name, entry] of Object.entries(projectData.mcpServers ?? {})) {
    if (!isRecord(entry) || name === 'echora_host') continue;
    if (isMcpServerOverride(entry)) {
      const base = merged.get(name);
      if (base) merged.set(name, { ...base, ...entry });
      continue;
    }
    if (typeof validateMcpServerConfig(name, entry) === 'string') continue;
    merged.set(name, entry);
  }

  const out: Record<string, DriverCustomMcpServer> = {};
  for (const [name, raw] of merged.entries()) {
    if (raw.enabled === false) continue;
    try {
      if (typeof raw.url === 'string' && raw.url.length > 0) {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw.headers ?? {})) {
          headers[k] = resolveSafeEnvPlaceholder(String(v), `MCP "${name}" header "${k}"`, env);
        }
        out[name] = {
          transport: 'http',
          url: raw.url,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        };
      } else if (typeof raw.command === 'string' && raw.command.length > 0) {
        const resolvedEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw.env ?? {})) {
          resolvedEnv[k] = resolveSafeEnvPlaceholder(String(v), `MCP "${name}" env "${k}"`, env);
        }
        out[name] = {
          transport: 'stdio',
          command: expandHome(raw.command, homeDir),
          args: Array.isArray(raw.args) ? raw.args.map((a) => expandHome(String(a), homeDir)) : [],
          ...(typeof raw.cwd === 'string' && raw.cwd.trim()
            ? { cwd: resolve(cwd, expandHome(raw.cwd, homeDir)) }
            : {}),
          ...(Object.keys(resolvedEnv).length > 0 ? { env: resolvedEnv } : {}),
        };
      }
    } catch {
      // Skip individual server entries with unresolvable placeholders rather than failing session boot.
    }
  }
  return out;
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

function copySkillDir(srcDir: string, destDir: string): Promise<void> {
  return cp(srcDir, destDir, {
    recursive: true,
    force: true,
    filter: (src) => basename(src) !== '.git' && basename(src) !== 'node_modules',
  });
}

function writeSkillMeta(dir: string, meta: SkillSourceMeta): Promise<void> {
  return atomicWriteFile(join(dir, SKILL_SOURCE_META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
}

function findGitRootUpward(startDir: string, boundaryDir: string): string | null {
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
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onConfigChanged?: (affectedCwd?: string, affectedHarness?: AgentHarnessId) => Promise<void> | void;
  private readonly mcpTestCache = new Map<string, CustomMcpTestResult>();

  constructor(options: CustomResourceServiceOptions) {
    this.agentDir = resolve(options.agentDir);
    this.device = options.device;
    this.env = options.env ?? process.env;
    this.home = options.homedir ?? this.env.HOME ?? homedir();
    this.onConfigChanged = options.onConfigChanged;
  }

  private codexHome(): string {
    return this.env.CODEX_HOME?.trim() || join(this.home, '.codex');
  }

  private skillRootFor(
    harness: AgentHarnessId,
    scope: CustomResourceScope,
    effectiveCwd: string | null,
  ): string {
    if (scope === 'project') {
      if (!effectiveCwd) {
        throw new HttpError(400, 'Project scope requires an active project directory (cwd)');
      }
      switch (harness) {
        case 'pi': return join(effectiveCwd, '.pi', 'skills');
        case 'codex': return join(effectiveCwd, '.agents', 'skills');
        case 'claude-code': return join(effectiveCwd, '.claude', 'skills');
        case 'antigravity': return join(effectiveCwd, '.agent', 'skills');
      }
    }
    switch (harness) {
      case 'pi': return join(this.agentDir, 'skills');
      case 'codex': return join(this.codexHome(), 'skills');
      case 'claude-code': return join(this.home, '.claude', 'skills');
      case 'antigravity': return join(this.home, '.gemini', 'antigravity', 'skills');
    }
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

  private mcpCacheKey(configPath: string, harness: CustomHarnessScope, name: string): string {
    return `${resolve(configPath)}::${harness}::${name}`;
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

  private async notifyAndRefresh(
    scope: CustomResourceScope,
    cwd: string | null,
    deviceId?: string,
    affectedHarness?: AgentHarnessId,
  ): Promise<CustomResourcesSnapshot> {
    await this.onConfigChanged?.(scope === 'project' ? (cwd ?? undefined) : undefined, affectedHarness);
    return this.getSnapshot({ cwd: cwd ?? undefined, deviceId });
  }

  private async findSkillInSnapshot(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ snapshot: CustomResourcesSnapshot; skill: CustomSkillItem }> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const direct = snapshot.skills.find((item) => resolve(item.filePath) === target);
    if (direct) return { snapshot, skill: direct };

    // Also match symlinked paths across engines (e.g. .agents/skills/foo/SKILL.md -> .pi/skills/foo/SKILL.md)
    const targetReal = await realpath(target).catch(() => null);
    if (targetReal) {
      for (const item of snapshot.skills) {
        const itemReal = await realpath(item.filePath).catch(() => resolve(item.filePath));
        if (itemReal === targetReal) {
          return { snapshot, skill: item };
        }
      }
    }
    throw new HttpError(404, `Skill not found: ${options.filePath}`);
  }

  private async findExtensionInSnapshot(options: {
    id: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ snapshot: CustomResourcesSnapshot; ext: CustomExtensionItem }> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const ext = snapshot.extensions.find((item) => item.id === options.id || item.path === options.id || item.source === options.id);
    if (!ext) throw new HttpError(404, `Extension not found: ${options.id}`);
    return { snapshot, ext };
  }

  private async findPromptTemplateInSnapshot(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ snapshot: CustomResourcesSnapshot; template: CustomPromptTemplateItem }> {
    const snapshot = await this.getSnapshot({ cwd: options.cwd, deviceId: options.deviceId });
    const target = resolve(options.filePath);
    const template = snapshot.promptTemplates.find((item) => resolve(item.filePath) === target);
    if (!template) throw new HttpError(404, `Prompt template not found: ${options.filePath}`);
    return { snapshot, template };
  }

  private async registerExtensionPath(
    settingsManager: SettingsManager,
    local: boolean,
    resolvedPath: string,
  ): Promise<void> {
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

  async getSnapshot(options: {
    cwd?: string;
    deviceId?: string;
    harness?: CustomHarnessScope;
  } = {}): Promise<CustomResourcesSnapshot> {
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

    const { items: allSkills, diagnostics: skillDiagnostics } = await this.collectSkills(
      resolved.skills,
      loadedSkills.skills,
      effectiveCwd,
    );
    diagnostics.push(...skillDiagnostics);

    const piExtensions = await this.collectExtensions(
      resolved.extensions,
      packageManager,
      settingsManager,
      loadedExtensions,
      effectiveCwd,
    );
    const { items: nativeExtensions, diagnostics: nativeDiagnostics } = await this.collectNativeExtensions(effectiveCwd);
    diagnostics.push(...nativeDiagnostics);
    const allExtensions = [...piExtensions, ...nativeExtensions]
      .sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));

    const allPromptTemplates = this.collectPromptTemplates(
      resolved.prompts,
      loadedPrompts.prompts,
      effectiveCwd,
    );
    const { servers: allMcpServers, errors: mcpErrors } = await this.collectMcpServers(effectiveCwd);
    for (const err of mcpErrors) {
      diagnostics.push({ category: 'mcp', message: err });
    }

    const filterHarness = options.harness;
    const skills = !filterHarness
      ? allSkills
      : filterHarness === 'universal'
        ? allSkills.filter((item) => item.harness === 'universal' || (item.syncedHarnesses?.length ?? 0) > 1)
        : allSkills.filter((item) => item.harness === filterHarness || item.syncedHarnesses?.includes(filterHarness));
    const mcpServers = !filterHarness
      ? allMcpServers
      : filterHarness === 'universal'
        ? allMcpServers.filter((item) => (item.syncedHarnesses?.length ?? 0) > 1)
        : allMcpServers.filter((item) => item.harness === filterHarness || item.syncedHarnesses?.includes(filterHarness));
    const extensions = !filterHarness
      ? allExtensions
      : filterHarness === 'universal'
        ? []
        : allExtensions.filter((item) => (item.harness ?? 'pi') === filterHarness);
    const promptTemplates = !filterHarness || filterHarness === 'pi'
      ? allPromptTemplates
      : [];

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
  ): Promise<{ items: CustomSkillItem[]; diagnostics: CustomDiagnosticItem[] }> {
    const activeByPath = new Map(activeSkills.map((skill) => [resolve(skill.filePath), skill]));
    const globalSkillsDir = join(this.agentDir, 'skills');
    const projectSkillsDir = effectiveCwd ? join(effectiveCwd, '.pi', 'skills') : null;
    const managedGlobalRoots = await Promise.all(
      ALL_HARNESS_IDS.map(async (engine) => {
        const root = this.skillRootFor(engine, 'global', null);
        return { root, realRoot: await realpath(root).catch(() => resolve(root)) };
      }),
    );
    const managedProjectRoots = effectiveCwd
      ? await Promise.all(
          ALL_HARNESS_IDS.map(async (engine) => {
            const root = this.skillRootFor(engine, 'project', effectiveCwd);
            return { root, realRoot: await realpath(root).catch(() => resolve(root)) };
          }),
        )
      : [];
    const seenPaths = new Set<string>();
    const byRealPath = new Map<string, CustomSkillItem>();
    const items: CustomSkillItem[] = [];
    const diagnostics: CustomDiagnosticItem[] = [];

    const resolveRealKey = async (filePath: string): Promise<{ realPath: string; symlinkTarget: string | null }> => {
      const resolved = resolve(filePath);
      const real = await realpath(resolved).catch(() => resolved);
      let symlinkTarget: string | null = null;
      const dirStat = await lstat(dirname(resolved)).catch(() => null);
      if (dirStat?.isSymbolicLink()) {
        symlinkTarget = dirname(real);
      } else {
        const fileStat = await lstat(resolved).catch(() => null);
        if (fileStat?.isSymbolicLink()) {
          symlinkTarget = real;
        }
      }
      return { realPath: real, symlinkTarget };
    };

    const addFromResolved = async (res: ResolvedResource) => {
      const filePath = resolve(res.path);
      if (seenPaths.has(filePath)) return;
      seenPaths.add(filePath);

      const scope: CustomResourceScope = res.metadata.scope === 'project' ? 'project' : 'global';
      const activeSkill = activeByPath.get(filePath);
      const candidateManagedRoots = scope === 'project' ? managedProjectRoots : managedGlobalRoots;
      const matchingManaged = candidateManagedRoots.find(
        ({ root, realRoot }) => isUnderDir(filePath, root) || isUnderDir(filePath, realRoot),
      );
      const boundary = matchingManaged?.root ?? (scope === 'project' && projectSkillsDir ? projectSkillsDir : globalSkillsDir);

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
      const inManagedSkillsDir = Boolean(matchingManaged);
      const sourceMeta = inManagedSkillsDir ? await findSkillSourceMeta(baseDir, boundary) : null;
      const gitRoot = inManagedSkillsDir ? findGitRootUpward(baseDir, boundary) : null;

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
      const { realPath, symlinkTarget } = await resolveRealKey(filePath);
      const posixPath = toPosixPath(filePath);
      const initialHarness: AgentHarnessId =
        posixPath.includes('/.agents/skills/') || posixPath.includes('/.codex/skills/')
          ? 'codex'
          : posixPath.includes('/.claude/skills/')
            ? 'claude-code'
            : posixPath.includes('/.agent/skills/') || posixPath.includes('/.gemini/antigravity/skills/')
              ? 'antigravity'
              : 'pi';

      const existingReal = byRealPath.get(realPath);
      if (existingReal) {
        const synced = new Set<AgentHarnessId>(existingReal.syncedHarnesses ?? [existingReal.harness === 'universal' ? 'pi' : (existingReal.harness ?? 'pi')]);
        synced.add(initialHarness);
        existingReal.syncedHarnesses = [...synced];
        if (existingReal.syncedHarnesses.length > 1) {
          existingReal.harness = 'universal';
        }
        if (existingReal.symlinkTarget !== null && symlinkTarget === null && existingReal.origin !== 'package') {
          existingReal.id = filePath;
          existingReal.filePath = filePath;
          existingReal.baseDir = baseDir;
          existingReal.symlinkTarget = null;
          existingReal.scope = scope;
          existingReal.origin = origin;
          existingReal.source = source;
          existingReal.editable = editable;
          existingReal.updatable = updatable;
          existingReal.removable = removable;
        }
        return;
      }

      const item: CustomSkillItem = {
        id: filePath,
        name: name || basename(filePath),
        description,
        filePath,
        baseDir,
        scope,
        harness: initialHarness,
        syncedHarnesses: [initialHarness],
        symlinkTarget,
        origin,
        source,
        enabled: res.enabled,
        active: Boolean(activeSkill && res.enabled),
        editable,
        updatable,
        removable,
        disableModelInvocation,
        updatedAt,
      };
      items.push(item);
      byRealPath.set(realPath, item);
    };

    for (const res of resolvedSkills) {
      await addFromResolved(res);
    }

    // Include any active skills registered dynamically by extensions
    for (const activeSkill of activeSkills) {
      const filePath = resolve(activeSkill.filePath);
      if (seenPaths.has(filePath)) continue;
      seenPaths.add(filePath);
      const scope: CustomResourceScope = activeSkill.sourceInfo.scope === 'project' ? 'project' : 'global';
      const { realPath, symlinkTarget } = await resolveRealKey(filePath);
      const item: CustomSkillItem = {
        id: filePath,
        name: activeSkill.name,
        description: activeSkill.description,
        filePath,
        baseDir: activeSkill.baseDir,
        scope,
        harness: 'pi',
        syncedHarnesses: ['pi'],
        symlinkTarget,
        origin: activeSkill.sourceInfo.origin === 'package' ? 'package' : 'auto',
        source: activeSkill.sourceInfo.source,
        enabled: true,
        active: true,
        editable: existsSync(filePath),
        updatable: false,
        removable: false,
        disableModelInvocation: activeSkill.disableModelInvocation,
        updatedAt: null,
      };
      items.push(item);
      byRealPath.set(realPath, item);
    }

    // Scan Codex, Claude Code, and Antigravity skill directories
    const externalRoots: Array<{ engine: Exclude<AgentHarnessId, 'pi'>; scope: CustomResourceScope; dir: string }> = [
      { engine: 'codex', scope: 'global', dir: this.skillRootFor('codex', 'global', null) },
      { engine: 'claude-code', scope: 'global', dir: this.skillRootFor('claude-code', 'global', null) },
      { engine: 'antigravity', scope: 'global', dir: this.skillRootFor('antigravity', 'global', null) },
      ...(effectiveCwd
        ? [
            { engine: 'codex' as const, scope: 'project' as const, dir: this.skillRootFor('codex', 'project', effectiveCwd) },
            { engine: 'claude-code' as const, scope: 'project' as const, dir: this.skillRootFor('claude-code', 'project', effectiveCwd) },
            { engine: 'antigravity' as const, scope: 'project' as const, dir: this.skillRootFor('antigravity', 'project', effectiveCwd) },
          ]
        : []),
    ];

    for (const rootEntry of externalRoots) {
      if (!existsSync(rootEntry.dir)) continue;
      const loaded = loadSkillsFromDir({ dir: rootEntry.dir, source: rootEntry.scope });
      for (const diag of loaded.diagnostics) {
        diagnostics.push({ category: 'skills', message: diag.message, ...(diag.path ? { path: diag.path } : {}) });
      }
      for (const sk of loaded.skills) {
        const filePath = resolve(sk.filePath);
        const { realPath, symlinkTarget } = await resolveRealKey(filePath);
        const existing = byRealPath.get(realPath);
        if (existing) {
          const synced = new Set<AgentHarnessId>(existing.syncedHarnesses ?? ['pi']);
          synced.add(rootEntry.engine);
          existing.syncedHarnesses = [...synced];
          if (existing.syncedHarnesses.length > 1) {
            existing.harness = 'universal';
          }
          if (existing.symlinkTarget !== null && symlinkTarget === null && existing.origin !== 'package') {
            const baseDir = dirname(filePath);
            const sourceMeta = await findSkillSourceMeta(baseDir, rootEntry.dir);
            const gitRoot = findGitRootUpward(baseDir, rootEntry.dir);
            existing.id = filePath;
            existing.filePath = filePath;
            existing.baseDir = baseDir;
            existing.symlinkTarget = null;
            existing.scope = rootEntry.scope;
            existing.origin = sourceMeta ? sourceMeta.meta.sourceType : gitRoot ? 'git' : 'auto';
            existing.source = sourceMeta ? sourceMeta.meta.source : gitRoot ?? rootEntry.engine;
            existing.editable = existsSync(filePath);
            existing.updatable = Boolean(sourceMeta || gitRoot);
            existing.removable = true;
          }
          seenPaths.add(filePath);
          continue;
        }
        if (seenPaths.has(filePath)) continue;
        seenPaths.add(filePath);

        const baseDir = dirname(filePath);
        const sourceMeta = await findSkillSourceMeta(baseDir, rootEntry.dir);
        const gitRoot = findGitRootUpward(baseDir, rootEntry.dir);
        let updatedAt: string | null = null;
        try {
          updatedAt = (await stat(filePath)).mtime.toISOString();
        } catch {
          // ignore
        }

        const item: CustomSkillItem = {
          id: filePath,
          name: sk.name,
          description: sk.description,
          filePath,
          baseDir,
          scope: rootEntry.scope,
          harness: rootEntry.engine,
          syncedHarnesses: [rootEntry.engine],
          symlinkTarget,
          origin: sourceMeta ? sourceMeta.meta.sourceType : gitRoot ? 'git' : 'auto',
          source: sourceMeta ? sourceMeta.meta.source : gitRoot ?? rootEntry.engine,
          enabled: true,
          active: true,
          editable: existsSync(filePath),
          updatable: Boolean(sourceMeta || gitRoot),
          removable: true,
          disableModelInvocation: sk.disableModelInvocation,
          updatedAt,
        };
        items.push(item);
        byRealPath.set(realPath, item);
      }
    }

    return {
      items: items.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope)),
      diagnostics,
    };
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
        description: registered.definition.description,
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
        ? findGitRootUpward(dirname(filePath), scope === 'project' && projectExtensionsDir ? projectExtensionsDir : globalExtensionsDir)
        : null;

      items.push({
        id: filePath,
        name: pkgMeta?.name || extensionDisplayName(filePath, null),
        description: pkgMeta?.description || filePath,
        path: filePath,
        source: res.metadata.source === 'auto' ? 'auto' : filePath,
        kind: gitRoot ? 'git' : inferExtensionKind(res.metadata.source, res.metadata.origin),
        scope,
        harness: 'pi',
        editable: false,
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
        harness: 'pi',
        editable: false,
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

  private async collectNativeExtensions(effectiveCwd: string | null): Promise<{
    items: CustomExtensionItem[];
    diagnostics: CustomDiagnosticItem[];
  }> {
    const items: CustomExtensionItem[] = [];
    const diagnostics: CustomDiagnosticItem[] = [];

    const readJsonDiagnostic = async (
      filePath: string,
      category: CustomDiagnosticItem['category'],
    ): Promise<Record<string, unknown> | null> => {
      if (!existsSync(filePath)) return null;
      try {
        const raw = await readFile(filePath, 'utf8');
        const parsed = JSON.parse(stripBom(raw)) as unknown;
        if (!isRecord(parsed)) {
          diagnostics.push({ category, message: `${filePath}: expected JSON object`, path: filePath });
          return null;
        }
        return parsed;
      } catch (error) {
        diagnostics.push({ category, message: `${filePath}: ${errorMessage(error)}`, path: filePath });
        return null;
      }
    };

    // 1. Codex [plugins.*] + AGENTS.md rule
    const codexTomlPaths: Array<{ scope: CustomResourceScope; path: string }> = [
      { scope: 'global', path: join(this.codexHome(), 'config.toml') },
      ...(effectiveCwd ? [{ scope: 'project' as const, path: join(effectiveCwd, '.codex', 'config.toml') }] : []),
    ];
    for (const entry of codexTomlPaths) {
      if (!existsSync(entry.path)) continue;
      try {
        const parsed = parseCodexConfigToml(await readFile(entry.path, 'utf8'));
        for (const err of parsed.errors) {
          diagnostics.push({ category: 'plugins', message: `${entry.path}: ${err}`, path: entry.path });
        }
        for (const [name, plugin] of Object.entries(parsed.plugins)) {
          const enabled = plugin.enabled !== false;
          items.push({
            id: `codex:${entry.scope}:plugin:${name}`,
            name,
            description: `Codex plugin (${entry.path})`,
            path: entry.path,
            source: entry.path,
            kind: 'plugin',
            scope: entry.scope,
            harness: 'codex',
            editable: false,
            enabled,
            active: enabled,
            loadError: null,
            version: null,
            updatable: false,
            removable: false,
            packageSource: null,
            tools: [],
            commands: [],
          });
        }
      } catch (error) {
        diagnostics.push({ category: 'plugins', message: `${entry.path}: ${errorMessage(error)}`, path: entry.path });
      }
    }
    if (effectiveCwd && existsSync(join(effectiveCwd, 'AGENTS.md'))) {
      const agentsPath = join(effectiveCwd, 'AGENTS.md');
      items.push({
        id: `codex:project:rule:${agentsPath}`,
        name: 'AGENTS.md',
        description: 'Codex project instructions (AGENTS.md)',
        path: agentsPath,
        source: agentsPath,
        kind: 'rule',
        scope: 'project',
        harness: 'codex',
        editable: false,
        enabled: true,
        active: true,
        loadError: null,
        version: null,
        updatable: false,
        removable: false,
        packageSource: null,
        tools: [],
        commands: [],
      });
    }

    // 2. Claude plugins, hooks, and CLAUDE.md rule
    const claudeSettingsFiles: Array<{ scope: CustomResourceScope; path: string }> = [
      { scope: 'global', path: join(this.home, '.claude', 'settings.json') },
      { scope: 'global', path: join(this.home, '.claude', 'settings.local.json') },
      ...(effectiveCwd
        ? [
            { scope: 'project' as const, path: join(effectiveCwd, '.claude', 'settings.json') },
            { scope: 'project' as const, path: join(effectiveCwd, '.claude', 'settings.local.json') },
          ]
        : []),
    ];
    for (const entry of claudeSettingsFiles) {
      const parsed = await readJsonDiagnostic(entry.path, 'plugins');
      if (!parsed) continue;
      if (isRecord(parsed.enabledPlugins)) {
        for (const [pluginName, val] of Object.entries(parsed.enabledPlugins)) {
          const enabled = val !== false;
          items.push({
            id: `claude:${entry.scope}:plugin:${pluginName}:${entry.path}`,
            name: pluginName,
            description: `Claude Code plugin (${entry.path})`,
            path: entry.path,
            source: entry.path,
            kind: 'plugin',
            scope: entry.scope,
            harness: 'claude-code',
            editable: false,
            enabled,
            active: enabled,
            loadError: null,
            version: null,
            updatable: false,
            removable: false,
            packageSource: null,
            tools: [],
            commands: [],
          });
        }
      }
      if (isRecord(parsed.hooks)) {
        for (const [eventName, matchers] of Object.entries(parsed.hooks)) {
          const count = Array.isArray(matchers) ? matchers.length : 1;
          items.push({
            id: `claude:${entry.scope}:hook:${eventName}:${entry.path}`,
            name: `Hook: ${eventName}`,
            description: `${count} matcher(s) configured in ${entry.path}`,
            path: entry.path,
            source: entry.path,
            kind: 'hook',
            scope: entry.scope,
            harness: 'claude-code',
            editable: false,
            enabled: true,
            active: true,
            loadError: null,
            version: null,
            updatable: false,
            removable: false,
            packageSource: null,
            tools: [],
            commands: [],
          });
        }
      }
    }
    const installedPluginsPath = join(this.home, '.claude', 'plugins', 'installed_plugins.json');
    const installedPlugins = await readJsonDiagnostic(installedPluginsPath, 'plugins');
    if (installedPlugins && isRecord(installedPlugins.plugins)) {
      for (const [pluginName, meta] of Object.entries(installedPlugins.plugins)) {
        const version = isRecord(meta) && typeof meta.version === 'string' ? meta.version : null;
        items.push({
          id: `claude:global:installed-plugin:${pluginName}`,
          name: pluginName,
          description: `Installed Claude Code plugin (${installedPluginsPath})`,
          path: installedPluginsPath,
          source: installedPluginsPath,
          kind: 'plugin',
          scope: 'global',
          harness: 'claude-code',
          editable: false,
          enabled: true,
          active: true,
          loadError: null,
          version,
          updatable: false,
          removable: false,
          packageSource: null,
          tools: [],
          commands: [],
        });
      }
    }
    if (effectiveCwd && existsSync(join(effectiveCwd, 'CLAUDE.md'))) {
      const claudeMd = join(effectiveCwd, 'CLAUDE.md');
      items.push({
        id: `claude:project:rule:${claudeMd}`,
        name: 'CLAUDE.md',
        description: 'Claude Code project instructions (CLAUDE.md)',
        path: claudeMd,
        source: claudeMd,
        kind: 'rule',
        scope: 'project',
        harness: 'claude-code',
        editable: false,
        enabled: true,
        active: true,
        loadError: null,
        version: null,
        updatable: false,
        removable: false,
        packageSource: null,
        tools: [],
        commands: [],
      });
    }

    // 3. Antigravity plugins, hooks, and .agent/rules
    const geminiSettingsPath = join(this.home, '.gemini', 'settings.json');
    const geminiSettings = await readJsonDiagnostic(geminiSettingsPath, 'hooks');
    if (geminiSettings) {
      if (isRecord(geminiSettings.hooks)) {
        for (const [hookName] of Object.entries(geminiSettings.hooks)) {
          items.push({
            id: `antigravity:global:hook:${hookName}`,
            name: `Hook: ${hookName}`,
            description: `Antigravity hook (${geminiSettingsPath})`,
            path: geminiSettingsPath,
            source: geminiSettingsPath,
            kind: 'hook',
            scope: 'global',
            harness: 'antigravity',
            editable: false,
            enabled: true,
            active: true,
            loadError: null,
            version: null,
            updatable: false,
            removable: false,
            packageSource: null,
            tools: [],
            commands: [],
          });
        }
      }
      if (isRecord(geminiSettings.extensions)) {
        for (const [extName, val] of Object.entries(geminiSettings.extensions)) {
          const enabled = isRecord(val) ? val.enabled !== false : val !== false;
          items.push({
            id: `antigravity:global:plugin:${extName}`,
            name: extName,
            description: `Antigravity extension (${geminiSettingsPath})`,
            path: geminiSettingsPath,
            source: geminiSettingsPath,
            kind: 'plugin',
            scope: 'global',
            harness: 'antigravity',
            editable: false,
            enabled,
            active: enabled,
            loadError: null,
            version: null,
            updatable: false,
            removable: false,
            packageSource: null,
            tools: [],
            commands: [],
          });
        }
      }
    }
    const agyPluginsDir = join(this.home, '.gemini', 'antigravity', 'plugins');
    if (existsSync(agyPluginsDir)) {
      try {
        const entries = await readdir(agyPluginsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const pPath = join(agyPluginsDir, entry.name);
          items.push({
            id: `antigravity:global:plugin-dir:${entry.name}`,
            name: entry.name,
            description: `Antigravity plugin directory (${pPath})`,
            path: pPath,
            source: pPath,
            kind: 'plugin',
            scope: 'global',
            harness: 'antigravity',
            editable: false,
            enabled: true,
            active: true,
            loadError: null,
            version: null,
            updatable: false,
            removable: false,
            packageSource: null,
            tools: [],
            commands: [],
          });
        }
      } catch {
        // ignore unreadable plugin dir
      }
    }
    if (effectiveCwd) {
      const rulesDir = join(effectiveCwd, '.agent', 'rules');
      if (existsSync(rulesDir)) {
        try {
          const ruleEntries = await readdir(rulesDir, { withFileTypes: true });
          for (const entry of ruleEntries) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
            const rPath = join(rulesDir, entry.name);
            items.push({
              id: `antigravity:project:rule:${rPath}`,
              name: entry.name,
              description: `Antigravity rule (${rPath})`,
              path: rPath,
              source: rPath,
              kind: 'rule',
              scope: 'project',
              harness: 'antigravity',
              editable: false,
              enabled: true,
              active: true,
              loadError: null,
              version: null,
              updatable: false,
              removable: false,
              packageSource: null,
              tools: [],
              commands: [],
            });
          }
        } catch {
          // ignore
        }
      }
    }

    return { items, diagnostics };
  }

  private collectPromptTemplates(
    resolvedPrompts: ResolvedResource[],
    activePrompts: ReturnType<DefaultResourceLoader['getPrompts']>['prompts'],
    effectiveCwd: string | null,
  ): CustomPromptTemplateItem[] {
    const activeByPath = new Map(
      activePrompts
        .filter((item) => item.filePath.length > 0)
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
      const scope: CustomResourceScope = active.sourceInfo.scope === 'project' ? 'project' : 'global';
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

  private buildMcpItem(input: {
    name: string;
    scope: CustomResourceScope;
    harness: AgentHarnessId;
    editable: boolean;
    removable: boolean;
    hasProjectOverride: boolean;
    configPath: string;
    raw: RawMcpServerEntry;
    extraSecretHeaders?: CustomMcpKeyValueEntry[];
  }): CustomMcpServerItem {
    const enabled = input.raw.enabled !== false;
    const rawUrl = typeof input.raw.url === 'string' && input.raw.url.length > 0 ? input.raw.url : null;
    const isHttp = rawUrl !== null;
    const transport: CustomMcpTransport = isHttp ? 'http' : 'stdio';
    const exposure: CustomMcpExposure = VALID_MCP_EXPOSURES.has(input.raw.exposure as CustomMcpExposure)
      ? (input.raw.exposure as CustomMcpExposure)
      : 'direct';
    const cached = this.mcpTestCache.get(this.mcpCacheKey(input.configPath, input.harness, input.name));
    const status: CustomMcpConnectionStatus = !enabled
      ? 'disabled'
      : cached
        ? cached.status
        : 'unknown';
    const maskedHeaders = isHttp
      ? maskKeyValueMap(isRecord(input.raw.headers) ? input.raw.headers as Record<string, string> : undefined)
      : [];
    const headers = [...maskedHeaders];
    for (const extra of input.extraSecretHeaders ?? []) {
      if (!headers.some((h) => h.key.toLowerCase() === extra.key.toLowerCase())) {
        headers.push(extra);
      }
    }

    return {
      name: input.name,
      scope: input.scope,
      harness: input.harness,
      syncedHarnesses: [input.harness],
      editable: input.editable,
      removable: input.removable,
      hasProjectOverride: input.hasProjectOverride,
      transport,
      enabled,
      exposure,
      description: typeof input.raw.description === 'string' && input.raw.description.trim()
        ? input.raw.description.trim()
        : null,
      timeout: typeof input.raw.timeout === 'number' && Number.isFinite(input.raw.timeout)
        ? input.raw.timeout
        : null,
      command: !isHttp && typeof input.raw.command === 'string' ? input.raw.command : null,
      args: !isHttp && Array.isArray(input.raw.args) ? input.raw.args.map(String) : [],
      cwd: !isHttp && typeof input.raw.cwd === 'string' ? input.raw.cwd : null,
      env: !isHttp ? maskKeyValueMap(isRecord(input.raw.env) ? input.raw.env as Record<string, string> : undefined) : [],
      url: rawUrl,
      headers,
      configPath: input.configPath,
      status,
      lastError: cached?.error ?? null,
      lastCheckedAt: cached?.checkedAt ?? null,
      latencyMs: cached?.latencyMs ?? null,
      serverVersion: cached?.serverVersion ?? null,
      instructions: cached?.instructions ?? null,
      hasResources: cached?.hasResources ?? false,
      tools: cached?.tools ?? [],
    };
  }

  private async collectNativeMcpConfigs(effectiveCwd: string | null): Promise<{
    entries: Array<{
      name: string;
      scope: CustomResourceScope;
      harness: Exclude<AgentHarnessId, 'pi'>;
      configPath: string;
      raw: RawMcpServerEntry;
      extraSecretHeaders?: CustomMcpKeyValueEntry[];
    }>;
    errors: string[];
  }> {
    const entries: Array<{
      name: string;
      scope: CustomResourceScope;
      harness: Exclude<AgentHarnessId, 'pi'>;
      configPath: string;
      raw: RawMcpServerEntry;
      extraSecretHeaders?: CustomMcpKeyValueEntry[];
    }> = [];
    const errors: string[] = [];

    // 1. Codex config.toml
    const codexConfigs: Array<{ scope: CustomResourceScope; path: string }> = [
      { scope: 'global', path: join(this.codexHome(), 'config.toml') },
      ...(effectiveCwd ? [{ scope: 'project' as const, path: join(effectiveCwd, '.codex', 'config.toml') }] : []),
    ];
    for (const cfg of codexConfigs) {
      if (!existsSync(cfg.path)) continue;
      try {
        const parsed = parseCodexConfigToml(await readFile(cfg.path, 'utf8'));
        for (const err of parsed.errors) errors.push(`${cfg.path}: ${err}`);
        for (const [name, srv] of Object.entries(parsed.mcpServers)) {
          const timeout = srv.tool_timeout_sec ?? srv.startup_timeout_sec;
          const extraSecretHeaders: CustomMcpKeyValueEntry[] = srv.bearer_token_env_var
            ? [{ key: 'Authorization', value: '', secret: true, hasValue: true }]
            : [];
          entries.push({
            name,
            scope: cfg.scope,
            harness: 'codex',
            configPath: cfg.path,
            raw: {
              ...(srv.command ? { command: srv.command } : {}),
              ...(srv.args ? { args: srv.args } : {}),
              ...(srv.cwd ? { cwd: srv.cwd } : {}),
              ...(srv.env ? { env: srv.env } : {}),
              ...(srv.url ? { url: srv.url } : {}),
              ...(srv.http_headers ? { headers: srv.http_headers } : {}),
              ...(srv.enabled !== undefined ? { enabled: srv.enabled } : {}),
              ...(timeout !== undefined ? { timeout } : {}),
            },
            ...(extraSecretHeaders.length > 0 ? { extraSecretHeaders } : {}),
          });
        }
      } catch (error) {
        errors.push(`${cfg.path}: ${errorMessage(error)}`);
      }
    }

    // 2. Claude ~/.claude.json & <cwd>/.mcp.json
    const claudeGlobalPath = join(this.home, '.claude.json');
    if (existsSync(claudeGlobalPath)) {
      try {
        const raw = JSON.parse(stripBom(await readFile(claudeGlobalPath, 'utf8'))) as unknown;
        if (isRecord(raw)) {
          if (isRecord(raw.mcpServers)) {
            for (const [name, srv] of Object.entries(raw.mcpServers)) {
              if (!isRecord(srv)) continue;
              entries.push({
                name,
                scope: 'global',
                harness: 'claude-code',
                configPath: claudeGlobalPath,
                raw: srv as RawMcpServerEntry,
              });
            }
          }
          if (effectiveCwd && isRecord(raw.projects)) {
            const projEntry = raw.projects[effectiveCwd];
            if (isRecord(projEntry) && isRecord(projEntry.mcpServers)) {
              for (const [name, srv] of Object.entries(projEntry.mcpServers)) {
                if (!isRecord(srv)) continue;
                entries.push({
                  name,
                  scope: 'project',
                  harness: 'claude-code',
                  configPath: claudeGlobalPath,
                  raw: srv as RawMcpServerEntry,
                });
              }
            }
          }
        }
      } catch (error) {
        errors.push(`${claudeGlobalPath}: ${errorMessage(error)}`);
      }
    }
    if (effectiveCwd) {
      const claudeProjectPath = join(effectiveCwd, '.mcp.json');
      const projectRead = await this.readRawMcpFile(claudeProjectPath);
      if (projectRead.error) errors.push(projectRead.error);
      for (const [name, srv] of Object.entries(projectRead.data.mcpServers ?? {})) {
        if (!isRecord(srv)) continue;
        entries.push({
          name,
          scope: 'project',
          harness: 'claude-code',
          configPath: claudeProjectPath,
          raw: srv,
        });
      }
    }

    // 3. Antigravity ~/.gemini/config/mcp_config.json & <cwd>/.gemini/mcp_config.json
    const agyConfigs: Array<{ scope: CustomResourceScope; path: string }> = [
      { scope: 'global', path: join(this.home, '.gemini', 'config', 'mcp_config.json') },
      ...(effectiveCwd ? [{ scope: 'project' as const, path: join(effectiveCwd, '.gemini', 'mcp_config.json') }] : []),
    ];
    for (const cfg of agyConfigs) {
      const readRes = await this.readRawMcpFile(cfg.path);
      if (readRes.error) errors.push(readRes.error);
      for (const [name, srv] of Object.entries(readRes.data.mcpServers ?? {})) {
        if (!isRecord(srv)) continue;
        const normalizedUrl = typeof srv.url === 'string' && srv.url
          ? srv.url
          : typeof srv.serverUrl === 'string' && srv.serverUrl
            ? srv.serverUrl
            : typeof srv.httpUrl === 'string' && srv.httpUrl
              ? srv.httpUrl
              : undefined;
        entries.push({
          name,
          scope: cfg.scope,
          harness: 'antigravity',
          configPath: cfg.path,
          raw: {
            ...srv,
            ...(normalizedUrl ? { url: normalizedUrl } : {}),
          },
        });
      }
    }

    return { entries, errors };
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

    const mergedPi = new Map<string, {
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
      mergedPi.set(name, {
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
          const base = mergedPi.get(name);
          if (!base) {
            errors.push(`${projectPath}: server "${name}" needs "command" or "url", or a global server to override`);
            continue;
          }
          mergedPi.set(name, {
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
        mergedPi.set(name, {
          name,
          scope: 'project',
          hasProjectOverride: false,
          configPath: projectPath,
          raw: entry,
        });
      }
    }

    const servers: CustomMcpServerItem[] = [];
    for (const item of mergedPi.values()) {
      servers.push(this.buildMcpItem({
        ...item,
        harness: 'pi',
        editable: true,
        removable: true,
      }));
    }

    const native = await this.collectNativeMcpConfigs(effectiveCwd);
    errors.push(...native.errors);
    for (const item of native.entries) {
      servers.push(this.buildMcpItem({
        name: item.name,
        scope: item.scope,
        harness: item.harness,
        editable: false,
        removable: false,
        hasProjectOverride: false,
        configPath: item.configPath,
        raw: item.raw,
        extraSecretHeaders: item.extraSecretHeaders,
      }));
    }

    // Annotate syncedHarnesses per server name across engines
    const harnessesByName = new Map<string, Set<AgentHarnessId>>();
    for (const srv of servers) {
      const h = srv.harness;
      if (!h || h === 'universal') continue;
      let set = harnessesByName.get(srv.name);
      if (!set) {
        set = new Set<AgentHarnessId>();
        harnessesByName.set(srv.name, set);
      }
      set.add(h);
    }
    for (const srv of servers) {
      const set = harnessesByName.get(srv.name);
      if (set) {
        srv.syncedHarnesses = [...set];
      }
    }

    return {
      servers: servers.sort((a, b) => a.name.localeCompare(b.name) || String(a.harness ?? 'pi').localeCompare(String(b.harness ?? 'pi'))),
      errors,
    };
  }

  // ---- Skills Operations ----

  private resolveSkillTargets(
    harness?: CustomHarnessScope,
    syncTargets?: ReadonlyArray<AgentHarnessId>,
  ): AgentHarnessId[] {
    if (syncTargets && syncTargets.length > 0) {
      return [...new Set(syncTargets)];
    }
    if (harness === 'universal') {
      return [...ALL_HARNESS_IDS];
    }
    if (harness) {
      return [harness];
    }
    return ['pi'];
  }

  private async linkSkillDirToTargets(
    canonicalDir: string,
    folderName: string,
    targets: ReadonlyArray<AgentHarnessId>,
    scope: CustomResourceScope,
    effectiveCwd: string | null,
    overwrite = false,
  ): Promise<void> {
    const canonicalReal = await realpath(canonicalDir).catch(() => resolve(canonicalDir));
    for (const target of targets) {
      const targetRoot = this.skillRootFor(target, scope, effectiveCwd);
      const targetDir = join(targetRoot, folderName);
      if (resolve(targetDir) === resolve(canonicalDir)) continue;
      await mkdir(targetRoot, { recursive: true });
      const existingStat = await lstat(targetDir).catch(() => null);
      if (existingStat) {
        const existingReal = await realpath(targetDir).catch(() => null);
        if (existingReal === canonicalReal) continue;
        if (!overwrite) continue;
        await rm(targetDir, { recursive: true, force: true });
      }
      try {
        await symlink(canonicalDir, targetDir, 'dir');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EACCES') {
          await copySkillDir(canonicalDir, targetDir);
        } else {
          throw error;
        }
      }
    }
  }

  async readSkillContent(options: { filePath: string; cwd?: string; deviceId?: string }): Promise<CustomSkillContent> {
    const { skill } = await this.findSkillInSnapshot(options);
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
    const { snapshot, skill } = await this.findSkillInSnapshot(options);
    if (!skill.editable) {
      throw new HttpError(403, 'This skill is read-only and cannot be edited directly');
    }
    await atomicWriteFile(skill.filePath, options.content);

    // Propagate writes to any non-symlink synced copies (e.g. copy fallback on Windows)
    const canonicalReal = await realpath(skill.filePath).catch(() => resolve(skill.filePath));
    const folderName = basename(skill.baseDir);
    if (basename(skill.filePath) === 'SKILL.md' && (skill.syncedHarnesses?.length ?? 0) > 1) {
      for (const engine of skill.syncedHarnesses ?? []) {
        if (skill.scope === 'project' && !snapshot.cwd) continue;
        const root = this.skillRootFor(engine, skill.scope, snapshot.cwd);
        const candidate = join(root, folderName, 'SKILL.md');
        if (!existsSync(candidate)) continue;
        const candidateReal = await realpath(candidate).catch(() => resolve(candidate));
        if (candidateReal !== canonicalReal) {
          await atomicWriteFile(candidate, options.content);
        }
      }
    }

    const affectedHarness = skill.harness && skill.harness !== 'universal' ? skill.harness : undefined;
    await this.onConfigChanged?.(skill.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined, affectedHarness);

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
    harness?: CustomHarnessScope;
    syncTargets?: AgentHarnessId[];
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, options.scope === 'project');
    const folderName = sanitizeFolderName(options.name);
    const targets = this.resolveSkillTargets(options.harness, options.syncTargets);
    const canonicalHarness: AgentHarnessId = targets.includes('pi') ? 'pi' : targets[0]!;
    const targetBase = this.skillRootFor(canonicalHarness, options.scope, effectiveCwd);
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
    await this.linkSkillDirToTargets(skillDir, folderName, targets, options.scope, effectiveCwd, false);
    const affectedHarness = (options.harness && options.harness !== 'universal' && targets.length === 1)
      || (options.syncTargets && targets.length === 1)
      ? targets[0]
      : undefined;
    return this.notifyAndRefresh(options.scope, effectiveCwd, options.deviceId, affectedHarness);
  }

  async importSkill(options: {
    scope: CustomResourceScope;
    source: string;
    sourceType?: 'auto' | 'local' | 'git';
    name?: string;
    subpath?: string;
    harness?: CustomHarnessScope;
    syncTargets?: AgentHarnessId[];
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

    const targets = this.resolveSkillTargets(options.harness, options.syncTargets);
    const canonicalHarness: AgentHarnessId = targets.includes('pi') ? 'pi' : targets[0]!;
    const targetRoot = this.skillRootFor(canonicalHarness, options.scope, effectiveCwd);
    await mkdir(targetRoot, { recursive: true });

    const imported: string[] = [];
    let syncedDir: { dir: string; folderName: string } | null = null;

    if (detectedType === 'local') {
      const expanded = resolve(expandHome(rawSource, this.home));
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
        await writeSkillMeta(destDir, { sourceType: 'local', source: sourceReal, importedAt: now, updatedAt: now });
        imported.push(join(destDir, 'SKILL.md'));
        syncedDir = { dir: destDir, folderName };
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
        await copySkillDir(subDir, destDir);
        await writeSkillMeta(destDir, {
          sourceType: 'local',
          source: sourceReal,
          ...(options.subpath?.trim() ? { subpath: options.subpath.trim() } : {}),
          importedAt: now,
          updatedAt: now,
        });
        const reloaded = loadSkillsFromDir({ dir: destDir, source: 'import' });
        imported.push(...reloaded.skills.map((s) => s.filePath));
        syncedDir = { dir: destDir, folderName };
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

      const subpath = options.subpath?.trim();
      const tempDir = await mkdtemp(join(tmpdir(), 'echora-skill-git-'));
      try {
        await runGit(['clone', '--depth', '1', cloneUrl, tempDir]);
        const subDir = subpath ? resolve(tempDir, subpath) : tempDir;
        if (subpath && (!isUnderDir(subDir, tempDir) || !existsSync(subDir))) {
          throw new HttpError(400, `Subpath "${subpath}" not found in repository`);
        }
        const discovered = loadSkillsFromDir({ dir: subDir, source: 'import' });
        if (discovered.skills.length === 0) {
          throw new HttpError(400, subpath
            ? `No valid skills found under "${subpath}" in repository`
            : 'Repository does not contain any valid skills (SKILL.md or .md)');
        }
        await rm(destDir, { recursive: true, force: true });
        await copySkillDir(subDir, destDir);
        await writeSkillMeta(destDir, {
          sourceType: 'git',
          source: cloneUrl,
          ...(subpath ? { subpath } : {}),
          importedAt: now,
          updatedAt: now,
        });
        const reloaded = loadSkillsFromDir({ dir: destDir, source: 'import' });
        imported.push(...reloaded.skills.map((s) => s.filePath));
        syncedDir = { dir: destDir, folderName };
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }

    if (syncedDir) {
      await this.linkSkillDirToTargets(syncedDir.dir, syncedDir.folderName, targets, options.scope, effectiveCwd, true);
    }

    const affectedHarness = (options.harness && options.harness !== 'universal' && targets.length === 1)
      || (options.syncTargets && targets.length === 1)
      ? targets[0]
      : undefined;
    const snapshot = await this.notifyAndRefresh(options.scope, effectiveCwd, options.deviceId, affectedHarness);
    return { imported, snapshot };
  }

  async syncSkill(options: {
    filePath: string;
    targets: AgentHarnessId[];
    scope?: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const { snapshot, skill } = await this.findSkillInSnapshot(options);
    const targetScope = options.scope ?? skill.scope;
    if (targetScope === 'project' && !snapshot.cwd) {
      throw new HttpError(400, 'Project scope requires an active project directory (cwd)');
    }
    const targets = [...new Set(options.targets)];
    if (targets.length === 0) {
      throw new HttpError(400, 'At least one target harness is required');
    }
    const canonicalDir = await realpath(skill.baseDir).catch(() => resolve(skill.baseDir));
    const folderName = sanitizeFolderName(basename(canonicalDir) || basename(skill.baseDir) || skill.name);
    await this.linkSkillDirToTargets(canonicalDir, folderName, targets, targetScope, snapshot.cwd, true);
    const affectedHarness = targets.length === 1 ? targets[0] : undefined;
    return this.notifyAndRefresh(targetScope, snapshot.cwd, options.deviceId, affectedHarness);
  }

  async updateSkill(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ updated: boolean; message: string; snapshot: CustomResourcesSnapshot }> {
    const { snapshot, skill } = await this.findSkillInSnapshot(options);

    const candidateRootEntries = await Promise.all(
      ALL_HARNESS_IDS.map(async (engine) => {
        const root = this.skillRootFor(engine, skill.scope, skill.scope === 'project' ? snapshot.cwd : null);
        return { root, realRoot: await realpath(root).catch(() => resolve(root)) };
      }),
    );
    const canonicalFile = await realpath(skill.filePath).catch(() => resolve(skill.filePath));
    const canonicalDir = basename(canonicalFile) === 'SKILL.md'
      ? dirname(canonicalFile)
      : await realpath(skill.baseDir).catch(() => resolve(skill.baseDir));
    const matchedRoot = candidateRootEntries.find(
      ({ root, realRoot }) => isUnderDir(canonicalFile, root) || isUnderDir(canonicalFile, realRoot),
    );
    const fallbackBoundary = skill.scope === 'project' && snapshot.cwd
      ? join(snapshot.cwd, '.pi', 'skills')
      : join(this.agentDir, 'skills');
    const boundary = matchedRoot
      ? (isUnderDir(canonicalFile, matchedRoot.realRoot) ? matchedRoot.realRoot : matchedRoot.root)
      : await realpath(fallbackBoundary).catch(() => resolve(fallbackBoundary));

    if (skill.origin === 'package') {
      const { packageManager } = this.createManagers(snapshot.cwd);
      await packageManager.update(skill.source);
      const refreshed = await this.notifyAndRefresh(skill.scope, snapshot.cwd, options.deviceId);
      return { updated: true, message: `已更新技能包 ${skill.source}`, snapshot: refreshed };
    }

    const gitRoot = findGitRootUpward(canonicalDir, boundary);
    if (gitRoot) {
      const before = (await runGit(['rev-parse', 'HEAD'], gitRoot)).stdout;
      await runGit(['pull', '--ff-only'], gitRoot);
      const after = (await runGit(['rev-parse', 'HEAD'], gitRoot)).stdout;
      const metaPath = join(gitRoot, SKILL_SOURCE_META_FILE);
      const existingMeta = await readJsonFileIfExists<SkillSourceMeta>(metaPath).catch(() => null);
      if (existingMeta) {
        existingMeta.updatedAt = new Date().toISOString();
        await writeSkillMeta(gitRoot, existingMeta);
      }
      const refreshed = await this.notifyAndRefresh(skill.scope, snapshot.cwd, options.deviceId);
      return {
        updated: before !== after,
        message: before !== after ? `已更新至 ${after.slice(0, 7)}` : '已是最新版本',
        snapshot: refreshed,
      };
    }

    const sourceMeta = await findSkillSourceMeta(canonicalDir, boundary);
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
          await copySkillDir(srcPath, dir);
        }
        await writeSkillMeta(dir, { ...meta, updatedAt: now });
        const refreshed = await this.notifyAndRefresh(skill.scope, snapshot.cwd, options.deviceId);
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
          await copySkillDir(srcPath, dir);
          await writeSkillMeta(dir, { ...meta, updatedAt: now });
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
        const refreshed = await this.notifyAndRefresh(skill.scope, snapshot.cwd, options.deviceId);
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
    const { snapshot, skill } = await this.findSkillInSnapshot(options);

    const targetScope = options.scope ?? skill.scope;
    const effectiveCwd = snapshot.cwd;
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

    return this.notifyAndRefresh(targetScope, effectiveCwd, options.deviceId);
  }

  async removeSkill(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const { snapshot, skill } = await this.findSkillInSnapshot(options);
    if (!skill.removable) {
      throw new HttpError(403, 'Skills provided by an extension package must be removed via Extensions');
    }

    const requestedResolved = resolve(options.filePath);
    const requestedParent = dirname(requestedResolved);
    const requestedFileStat = await lstat(requestedResolved).catch(() => null);
    const requestedParentStat = await lstat(requestedParent).catch(() => null);
    const isRequestedSymlinkOnly = Boolean(
      requestedFileStat?.isSymbolicLink() || requestedParentStat?.isSymbolicLink(),
    );

    if (isRequestedSymlinkOnly) {
      if (requestedFileStat?.isSymbolicLink()) {
        await unlink(requestedResolved).catch(() => undefined);
      } else if (requestedParentStat?.isSymbolicLink()) {
        await unlink(requestedParent).catch(() => undefined);
      }
      const affectedHarness = skill.harness && skill.harness !== 'universal' ? skill.harness : undefined;
      return this.notifyAndRefresh(skill.scope, snapshot.cwd, options.deviceId, affectedHarness);
    }

    const canonicalFile = await realpath(skill.filePath).catch(() => resolve(skill.filePath));
    const canonicalDir = basename(canonicalFile) === 'SKILL.md'
      ? dirname(canonicalFile)
      : await realpath(skill.baseDir).catch(() => resolve(skill.baseDir));
    const managedRoots = ALL_HARNESS_IDS.flatMap((engine) => {
      if (skill.scope === 'project') {
        return snapshot.cwd ? [this.skillRootFor(engine, 'project', snapshot.cwd)] : [];
      }
      return [this.skillRootFor(engine, 'global', null)];
    });
    const managedRootEntries = await Promise.all(
      managedRoots.map(async (rootDir) => ({
        rootDir,
        realRootDir: await realpath(rootDir).catch(() => resolve(rootDir)),
      })),
    );

    // Clean up symlinks in all engine skill directories that point to this canonical skill
    for (const { rootDir } of managedRootEntries) {
      if (!existsSync(rootDir)) continue;
      const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const candidate = join(rootDir, entry.name);
        if (entry.isSymbolicLink()) {
          const targetReal = await realpath(candidate).catch(() => null);
          if (targetReal === canonicalDir || targetReal === canonicalFile) {
            await unlink(candidate).catch(() => undefined);
          }
        } else if (entry.isDirectory()) {
          const candidateSkill = join(candidate, 'SKILL.md');
          const fileStat = await lstat(candidateSkill).catch(() => null);
          if (fileStat?.isSymbolicLink()) {
            const targetReal = await realpath(candidateSkill).catch(() => null);
            if (targetReal === canonicalFile) {
              await unlink(candidateSkill).catch(() => undefined);
            }
          }
        }
      }
    }

    const managedRootEntry = managedRootEntries.find(
      ({ rootDir, realRootDir }) => isUnderDir(canonicalFile, rootDir) || isUnderDir(canonicalFile, realRootDir),
    );
    if (managedRootEntry) {
      if (
        basename(canonicalFile) === 'SKILL.md'
        && resolve(canonicalDir) !== resolve(managedRootEntry.rootDir)
        && resolve(canonicalDir) !== resolve(managedRootEntry.realRootDir)
      ) {
        await rm(canonicalDir, { recursive: true, force: true });
      } else {
        await rm(canonicalFile, { force: true });
      }
    }

    // Clean any settings.json references/overrides for this skill
    const { settingsManager } = this.createManagers(snapshot.cwd);
    const baseDir = skill.scope === 'project' && snapshot.cwd ? join(snapshot.cwd, '.pi') : this.agentDir;
    const current = skill.scope === 'project'
      ? (settingsManager.getProjectSettings().skills ?? [])
      : (settingsManager.getGlobalSettings().skills ?? []);
    const candidateTargets = new Set([
      toPosixPath(relative(baseDir, skill.filePath)),
      toPosixPath(skill.filePath),
      toPosixPath(relative(baseDir, skill.baseDir)),
      toPosixPath(skill.baseDir),
      toPosixPath(relative(baseDir, canonicalFile)),
      toPosixPath(canonicalFile),
      toPosixPath(relative(baseDir, canonicalDir)),
      toPosixPath(canonicalDir),
    ]);
    const cleaned = current.filter((entry) => !candidateTargets.has(normalizeOverrideEntry(entry)));
    if (cleaned.length !== current.length) {
      if (skill.scope === 'project') {
        settingsManager.setProjectSkillPaths(cleaned);
      } else {
        settingsManager.setSkillPaths(cleaned);
      }
      await settingsManager.flush();
    }

    const affectedHarness = skill.harness && skill.harness !== 'universal' ? skill.harness : undefined;
    return this.notifyAndRefresh(skill.scope, snapshot.cwd, options.deviceId, affectedHarness);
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
    this.mcpTestCache.delete(this.mcpCacheKey(configPath, 'pi', name));

    return this.notifyAndRefresh(options.scope, effectiveCwd, options.deviceId);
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
          return this.notifyAndRefresh('project', effectiveCwd, options.deviceId);
        }
      }
      throw new HttpError(404, `MCP server "${options.name}" not found in ${options.scope} scope`);
    }

    servers[options.name] = { ...existing, enabled: options.enabled };
    data.mcpServers = servers;
    await this.writeRawMcpFile(configPath, data, options.scope);
    return this.notifyAndRefresh(options.scope, effectiveCwd, options.deviceId);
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
    this.mcpTestCache.delete(this.mcpCacheKey(configPath, 'pi', options.name));

    return this.notifyAndRefresh(options.scope, effectiveCwd, options.deviceId);
  }

  async syncMcpServer(options: {
    name: string;
    scope?: CustomResourceScope;
    targets: AgentHarnessId[];
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, options.scope === 'project');
    const globalPath = this.mcpConfigPath('global', effectiveCwd);
    const projectPath = effectiveCwd ? this.mcpConfigPath('project', effectiveCwd) : null;

    let sourceScope: CustomResourceScope = options.scope ?? 'global';
    let rawEntry: RawMcpServerEntry | undefined;

    if (projectPath && (!options.scope || options.scope === 'project')) {
      const projectRead = await this.readRawMcpFile(projectPath);
      const projEntry = projectRead.data.mcpServers?.[options.name];
      if (projEntry && !isMcpServerOverride(projEntry)) {
        sourceScope = 'project';
        rawEntry = projEntry;
      } else if (projEntry && isMcpServerOverride(projEntry)) {
        const globalRead = await this.readRawMcpFile(globalPath);
        const base = globalRead.data.mcpServers?.[options.name];
        if (base) {
          sourceScope = 'global';
          rawEntry = { ...base, ...projEntry };
        }
      }
    }
    if (!rawEntry && (!options.scope || options.scope === 'global')) {
      const globalRead = await this.readRawMcpFile(globalPath);
      const globalEntry = globalRead.data.mcpServers?.[options.name];
      if (globalEntry) {
        sourceScope = 'global';
        rawEntry = globalEntry;
      }
    }
    if (!rawEntry) {
      throw new HttpError(404, `MCP server "${options.name}" not found in Echora configuration`);
    }

    const targets = [...new Set(options.targets)].filter((t): t is Exclude<AgentHarnessId, 'pi'> => t !== 'pi');
    if (targets.length === 0) {
      throw new HttpError(400, 'At least one external target harness (codex, claude-code, antigravity) is required');
    }

    for (const target of targets) {
      if (target === 'codex') {
        const codexPath = sourceScope === 'project'
          ? join(effectiveCwd!, '.codex', 'config.toml')
          : join(this.codexHome(), 'config.toml');
        const existingToml = existsSync(codexPath) ? await readFile(codexPath, 'utf8') : '';
        const nextToml = upsertCodexTomlMcpServer(existingToml, options.name, {
          ...(typeof rawEntry.command === 'string' ? { command: rawEntry.command } : {}),
          ...(Array.isArray(rawEntry.args) ? { args: rawEntry.args.map(String) } : {}),
          ...(typeof rawEntry.cwd === 'string' ? { cwd: rawEntry.cwd } : {}),
          ...(isRecord(rawEntry.env) ? { env: rawEntry.env as Record<string, string> } : {}),
          ...(typeof rawEntry.url === 'string' ? { url: rawEntry.url } : {}),
          ...(isRecord(rawEntry.headers) ? { http_headers: rawEntry.headers as Record<string, string> } : {}),
          ...(rawEntry.enabled !== undefined ? { enabled: rawEntry.enabled !== false } : {}),
          ...(typeof rawEntry.timeout === 'number' ? { tool_timeout_sec: Math.round(rawEntry.timeout) } : {}),
        });
        await atomicWriteFile(codexPath, nextToml, sourceScope === 'global' ? 0o600 : undefined);
      } else if (target === 'claude-code') {
        const disabled = rawEntry.enabled === false;
        if (sourceScope === 'project') {
          const mcpJsonPath = join(effectiveCwd!, '.mcp.json');
          const current = await this.readRawMcpFile(mcpJsonPath);
          const nextServers = { ...(current.data.mcpServers ?? {}) };
          if (disabled) {
            if (options.name in nextServers) {
              delete nextServers[options.name];
              await this.writeRawMcpFile(mcpJsonPath, { ...current.data, mcpServers: nextServers }, 'project');
            }
          } else {
            nextServers[options.name] = this.toNativeJsonMcpEntry(rawEntry);
            await this.writeRawMcpFile(mcpJsonPath, { ...current.data, mcpServers: nextServers }, 'project');
          }
        } else {
          const claudeJsonPath = join(this.home, '.claude.json');
          const parsed: Record<string, unknown> = existsSync(claudeJsonPath)
            ? ((await readJsonFileIfExists<Record<string, unknown>>(claudeJsonPath).catch(() => ({}))) ?? {})
            : {};
          const existingMcp = isRecord(parsed.mcpServers) ? { ...parsed.mcpServers } : {};
          if (disabled) {
            if (options.name in existingMcp) {
              delete existingMcp[options.name];
              await atomicWriteFile(
                claudeJsonPath,
                `${JSON.stringify({ ...parsed, mcpServers: existingMcp }, null, 2)}\n`,
                0o600,
              );
            }
          } else {
            existingMcp[options.name] = this.toNativeJsonMcpEntry(rawEntry);
            await atomicWriteFile(
              claudeJsonPath,
              `${JSON.stringify({ ...parsed, mcpServers: existingMcp }, null, 2)}\n`,
              0o600,
            );
          }
        }
      } else if (target === 'antigravity') {
        const disabled = rawEntry.enabled === false;
        const agyPath = sourceScope === 'project'
          ? join(effectiveCwd!, '.gemini', 'mcp_config.json')
          : join(this.home, '.gemini', 'config', 'mcp_config.json');
        const current = await this.readRawMcpFile(agyPath);
        const nextServers = { ...(current.data.mcpServers ?? {}) };
        if (disabled) {
          if (options.name in nextServers) {
            delete nextServers[options.name];
            await this.writeRawMcpFile(agyPath, { ...current.data, mcpServers: nextServers }, sourceScope);
          }
        } else {
          nextServers[options.name] = this.toNativeJsonMcpEntry(rawEntry);
          await this.writeRawMcpFile(agyPath, { ...current.data, mcpServers: nextServers }, sourceScope);
        }
      }
    }

    const affectedHarness = targets.length === 1 ? targets[0] : undefined;
    return this.notifyAndRefresh(sourceScope, effectiveCwd, options.deviceId, affectedHarness);
  }

  private toNativeJsonMcpEntry(raw: RawMcpServerEntry): Record<string, unknown> {
    if (typeof raw.url === 'string' && raw.url.length > 0) {
      return {
        type: 'http',
        url: raw.url,
        ...(isRecord(raw.headers) && Object.keys(raw.headers).length > 0 ? { headers: raw.headers } : {}),
      };
    }
    return {
      command: raw.command,
      ...(Array.isArray(raw.args) && raw.args.length > 0 ? { args: raw.args } : {}),
      ...(typeof raw.cwd === 'string' && raw.cwd.trim() ? { cwd: raw.cwd } : {}),
      ...(isRecord(raw.env) && Object.keys(raw.env).length > 0 ? { env: raw.env } : {}),
    };
  }

  async testMcpServer(options: {
    name: string;
    scope?: CustomResourceScope;
    harness?: AgentHarnessId;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ result: CustomMcpTestResult; snapshot: CustomResourcesSnapshot }> {
    const effectiveCwd = await this.resolveProjectCwd(options.cwd, options.deviceId, false);
    const globalPath = this.mcpConfigPath('global', effectiveCwd);
    const projectPath = effectiveCwd ? this.mcpConfigPath('project', effectiveCwd) : null;

    let targetScope: CustomResourceScope = options.scope ?? 'global';
    let targetHarness: AgentHarnessId = options.harness ?? 'pi';
    let targetConfigPath = globalPath;
    let rawEntry: RawMcpServerEntry | undefined;

    if (!options.harness || options.harness === 'pi') {
      if (projectPath && (!options.scope || options.scope === 'project')) {
        const projectRead = await this.readRawMcpFile(projectPath);
        const projEntry = projectRead.data.mcpServers?.[options.name];
        if (projEntry && !isMcpServerOverride(projEntry)) {
          targetScope = 'project';
          targetHarness = 'pi';
          targetConfigPath = projectPath;
          rawEntry = projEntry;
        } else if (projEntry && isMcpServerOverride(projEntry)) {
          const globalRead = await this.readRawMcpFile(globalPath);
          const base = globalRead.data.mcpServers?.[options.name];
          if (base) {
            targetScope = 'global';
            targetHarness = 'pi';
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
          targetHarness = 'pi';
          targetConfigPath = globalPath;
          rawEntry = globalEntry;
        }
      }
    }

    if (!rawEntry && options.harness !== 'pi') {
      const native = await this.collectNativeMcpConfigs(effectiveCwd);
      const matched = native.entries.find(
        (item) => item.name === options.name
          && (!options.harness || item.harness === options.harness)
          && (!options.scope || item.scope === options.scope),
      );
      if (matched) {
        targetScope = matched.scope;
        targetHarness = matched.harness;
        targetConfigPath = matched.configPath;
        rawEntry = matched.raw;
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
          headers[k] = resolveSafeEnvPlaceholder(String(v), `MCP server "${options.name}" header "${k}"`, this.env);
        }
        transport = new StreamableHttpTransport({
          url: rawEntry.url,
          headers,
        });
      } else if (typeof rawEntry.command === 'string' && rawEntry.command.length > 0) {
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawEntry.env ?? {})) {
          env[k] = resolveSafeEnvPlaceholder(String(v), `MCP server "${options.name}" env "${k}"`, this.env);
        }
        const stdioCwd = rawEntry.cwd
          ? resolve(effectiveCwd ?? this.agentDir, expandHome(rawEntry.cwd, this.home))
          : (effectiveCwd ?? this.agentDir);
        const stdio = new StdioTransport({
          command: expandHome(rawEntry.command, this.home),
          args: Array.isArray(rawEntry.args) ? rawEntry.args.map((arg) => expandHome(String(arg), this.home)) : [],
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
        ...(isRecord(tool.inputSchema) ? { inputSchema: tool.inputSchema } : {}),
      }));

      result = {
        name: options.name,
        scope: targetScope,
        harness: targetHarness,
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
        harness: targetHarness,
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

    this.mcpTestCache.set(this.mcpCacheKey(targetConfigPath, targetHarness, options.name), result);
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
      const resolvedPath = resolve(effectiveCwd ?? this.agentDir, expandHome(source, this.home));
      if (!existsSync(resolvedPath)) {
        throw new HttpError(404, `Local extension path not found: ${resolvedPath}`);
      }
      const info = await stat(resolvedPath);
      if (info.isFile()) {
        if (!/\.[cm]?[jt]sx?$/i.test(resolvedPath)) {
          throw new HttpError(400, 'Extension file must be a TypeScript or JavaScript module (.ts/.js)');
        }
        await this.registerExtensionPath(settingsManager, local, resolvedPath);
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
          await this.registerExtensionPath(settingsManager, local, resolvedPath);
        }
      } else {
        throw new HttpError(400, 'Extension source must be a package specifier, file, or directory');
      }
    }

    return this.notifyAndRefresh(options.scope, effectiveCwd, options.deviceId);
  }

  async updateExtension(options: {
    id: string;
    scope?: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ updated: boolean; message: string; snapshot: CustomResourcesSnapshot }> {
    const { snapshot, ext } = await this.findExtensionInSnapshot(options);
    if (ext.harness && ext.harness !== 'pi') {
      throw new HttpError(403, 'Native coding agent plugins, hooks, and rules are read-only in Echora');
    }

    const { packageManager } = this.createManagers(snapshot.cwd);
    if (ext.packageSource) {
      await packageManager.update(ext.packageSource);
      const refreshed = await this.notifyAndRefresh(ext.scope, snapshot.cwd, options.deviceId);
      return { updated: true, message: `已更新扩展包 ${ext.name}`, snapshot: refreshed };
    }

    const boundary = ext.scope === 'project' && snapshot.cwd
      ? join(snapshot.cwd, '.pi', 'extensions')
      : join(this.agentDir, 'extensions');
    const gitRoot = findGitRootUpward(dirname(ext.path), boundary);
    if (gitRoot) {
      const before = (await runGit(['rev-parse', 'HEAD'], gitRoot)).stdout;
      await runGit(['pull', '--ff-only'], gitRoot);
      const after = (await runGit(['rev-parse', 'HEAD'], gitRoot)).stdout;
      const refreshed = await this.notifyAndRefresh(ext.scope, snapshot.cwd, options.deviceId);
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
    const { snapshot, ext } = await this.findExtensionInSnapshot(options);
    if (ext.harness && ext.harness !== 'pi') {
      throw new HttpError(403, 'Native coding agent plugins, hooks, and rules are read-only in Echora');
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

    return this.notifyAndRefresh(targetScope, snapshot.cwd, options.deviceId);
  }

  async removeExtension(options: {
    id: string;
    scope?: CustomResourceScope;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const { snapshot, ext } = await this.findExtensionInSnapshot(options);
    if (ext.harness && ext.harness !== 'pi') {
      throw new HttpError(403, 'Native coding agent plugins, hooks, and rules are read-only in Echora');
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

    return this.notifyAndRefresh(ext.scope, snapshot.cwd, options.deviceId);
  }

  // ---- Prompt Templates Operations ----

  async readPromptTemplateContent(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<{ filePath: string; name: string; scope: CustomResourceScope; content: string; editable: boolean }> {
    const { template } = await this.findPromptTemplateInSnapshot(options);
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
    const { snapshot, template } = await this.findPromptTemplateInSnapshot(options);
    if (!template.editable) {
      throw new HttpError(403, 'This prompt template is read-only');
    }
    await atomicWriteFile(template.filePath, options.content);
    await this.onConfigChanged?.(template.scope === 'project' ? (snapshot.cwd ?? undefined) : undefined, 'pi');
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
    return this.notifyAndRefresh(options.scope, effectiveCwd, options.deviceId);
  }

  async removePromptTemplate(options: {
    filePath: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<CustomResourcesSnapshot> {
    const { snapshot, template } = await this.findPromptTemplateInSnapshot(options);
    if (!template.removable) {
      throw new HttpError(403, 'This prompt template cannot be removed directly');
    }
    await rm(template.filePath, { force: true });
    return this.notifyAndRefresh(template.scope, snapshot.cwd, options.deviceId);
  }
}
