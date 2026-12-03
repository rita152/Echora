import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  HarnessAccountSummary,
  HarnessAuthStatus,
  HarnessCapabilities,
  HarnessDescriptor,
} from '../../domain.js';
import type { HarnessProbe, HarnessProbeContext } from '../registry.js';
import { errorMessage } from '../../errors.js';
import { extractCliVersion } from '../../harness-registry.js';

const execFileAsync = promisify(execFile);

export const CLAUDE_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  resume: true,
  fork: true,
  images: true,
  embeddedResources: false,
  reasoningEffort: true,
  mcp: true,
  subagents: true,
  interactiveApprovals: true,
  userInput: true,
};

export interface ClaudeExecResult {
  stdout: string;
  stderr: string;
}

export interface ClaudeExecutableSearchOptions {
  customExecutablePath?: string;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
}

export interface ClaudeExecutableResolution {
  executablePath: string | null;
  searchDirs: string[];
  explicitCustomMissing: boolean;
}

export interface ClaudeProbeOptions {
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
  execVersion?: (executablePath: string, augmentedPath: string) => Promise<ClaudeExecResult>;
  execAuthStatus?: (executablePath: string, augmentedPath: string) => Promise<ClaudeExecResult>;
  enableCliAuthStatus?: boolean;
}

function parseSemverTuple(raw: string): [number, number, number] {
  const cleaned = raw.trim().replace(/^v/i, '');
  const parts = cleaned.split('.').map((part) => Number.parseInt(part, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0]! : 0,
    Number.isFinite(parts[1]) ? parts[1]! : 0,
    Number.isFinite(parts[2]) ? parts[2]! : 0,
  ];
}

function compareSemverDesc(a: string, b: string): number {
  const [aMaj, aMin, aPatch] = parseSemverTuple(a);
  const [bMaj, bMin, bPatch] = parseSemverTuple(b);
  if (bMaj !== aMaj) return bMaj - aMaj;
  if (bMin !== aMin) return bMin - aMin;
  if (bPatch !== aPatch) return bPatch - aPatch;
  return b.localeCompare(a);
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function listNvmBinDirs(home: string): Promise<string[]> {
  const nvmNodeRoot = join(home, '.nvm', 'versions', 'node');
  try {
    const entries = await readdir(nvmNodeRoot, { withFileTypes: true });
    const versions = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort(compareSemverDesc);
    return versions.map((ver) => join(nvmNodeRoot, ver, 'bin'));
  } catch {
    return [];
  }
}

function pickNonEmptyHome(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return undefined;
}

export async function getClaudeSearchDirectories(options: {
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
} = {}): Promise<string[]> {
  const home = pickNonEmptyHome(options.homedir, options.env?.HOME) ?? osHomedir();
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const pathEntries = (env.PATH ?? '')
    .split(delimiter)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const nvmDirs = await listNvmBinDirs(home);
  const isolatedPath = env.ECHORA_PROBE_ISOLATED_PATH === '1';
  const defaultSystemBinDirs = isolatedPath ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
  const candidates = [
    ...pathEntries,
    ...nvmDirs,
    ...(isolatedPath ? [] : [dirname(execPath)]),
    ...(options.systemBinDirs ?? defaultSystemBinDirs),
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.claude', 'local', 'node_modules', '.bin'),
  ];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    unique.push(dir);
  }
  return unique;
}

export function buildAugmentedPath(
  executablePath: string | null,
  execPath: string,
  searchDirs: readonly string[],
): string {
  const parts = [
    ...(executablePath ? [dirname(executablePath)] : []),
    dirname(execPath),
    ...searchDirs,
  ];
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const part of parts) {
    if (!part || seen.has(part)) continue;
    seen.add(part);
    deduped.push(part);
  }
  return deduped.join(delimiter);
}

export async function resolveClaudeExecutablePath(
  options: ClaudeExecutableSearchOptions = {},
): Promise<ClaudeExecutableResolution> {
  const searchDirs = await getClaudeSearchDirectories(options);
  const customPath = options.customExecutablePath?.trim();
  if (customPath) {
    if (await isExecutableFile(customPath)) {
      return { executablePath: customPath, searchDirs, explicitCustomMissing: false };
    }
    return { executablePath: null, searchDirs, explicitCustomMissing: true };
  }

  const candidateNames = process.platform === 'win32'
    ? ['claude', 'claude.cmd', 'claude.exe']
    : ['claude'];
  for (const dir of searchDirs) {
    for (const name of candidateNames) {
      const candidate = join(dir, name);
      if (await isExecutableFile(candidate)) {
        return { executablePath: candidate, searchDirs, explicitCustomMissing: false };
      }
    }
  }
  return { executablePath: null, searchDirs, explicitCustomMissing: false };
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function defaultExecCli(
  executablePath: string,
  args: string[],
  augmentedPath: string,
  baseEnv: NodeJS.ProcessEnv,
  explicitHome?: string,
): Promise<ClaudeExecResult> {
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: augmentedPath,
    ...(explicitHome ? { HOME: explicitHome } : {}),
  };
  delete childEnv.NODE_OPTIONS;
  delete childEnv.CLAUDECODE;
  const { stdout, stderr } = await execFileAsync(executablePath, args, {
    timeout: 3_000,
    env: childEnv,
  });
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout),
    stderr: typeof stderr === 'string' ? stderr : String(stderr),
  };
}

async function probeOfflineFallbackAuth(
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<HarnessAuthStatus> {
  if (env.ANTHROPIC_API_KEY?.trim() || env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    return 'authenticated';
  }
  const credentials = await readJsonSafe(join(home, '.claude', '.credentials.json'));
  if (credentials && Object.keys(credentials).length > 0) {
    return 'authenticated';
  }
  return 'unknown';
}

export function createClaudeProbe(options: ClaudeProbeOptions = {}): HarnessProbe {
  const execPath = options.execPath ?? process.execPath;

  return async (context: HarnessProbeContext): Promise<HarnessDescriptor> => {
    const explicitHome = pickNonEmptyHome(
      options.homedir,
      context?.homedir,
      options.env?.HOME,
      context?.env?.HOME,
    );
    const home = explicitHome ?? osHomedir();
    const baseEnv = options.env ?? context?.env ?? process.env;
    const env: NodeJS.ProcessEnv = explicitHome ? { ...baseEnv, HOME: explicitHome } : baseEnv;
    const checkedAt = new Date().toISOString();
    const { executablePath, searchDirs, explicitCustomMissing } = await resolveClaudeExecutablePath({
      customExecutablePath: context?.customExecutablePath,
      homedir: explicitHome,
      env,
      execPath,
      systemBinDirs: options.systemBinDirs,
    });

    if (!executablePath) {
      return {
        id: 'claude-code',
        displayName: 'Claude Code',
        installed: false,
        version: null,
        executablePath: null,
        authStatus: 'unavailable',
        capabilities: { ...CLAUDE_CAPABILITIES },
        healthMessage: explicitCustomMissing
          ? `Configured executable not found or not executable: ${context.customExecutablePath}`
          : 'claude CLI not found in PATH or standard installation directories',
        checkedAt,
        account: null,
        rateLimits: null,
      };
    }

    const augmentedPath = buildAugmentedPath(executablePath, execPath, searchDirs);
    let version: string | null = null;
    let healthMessage: string | null = null;

    try {
      const versionExec = options.execVersion
        ?? ((bin: string, pathEnv: string) => defaultExecCli(bin, ['--version'], pathEnv, env, explicitHome));
      const { stdout, stderr } = await versionExec(executablePath, augmentedPath);
      const combined = `${stdout}\n${stderr}`.trim();
      version = extractCliVersion(combined);
      if (!version) {
        healthMessage = combined ? `Unrecognized version output: ${combined}` : null;
      }
    } catch (error) {
      healthMessage = `Failed to execute claude --version: ${errorMessage(error)}`;
    }

    let authStatus: HarnessAuthStatus | null = null;
    let account: HarnessAccountSummary | null = null;
    const shouldRunAuthStatus = options.enableCliAuthStatus !== false
      && env.ECHORA_OFFLINE_PROBE_ONLY !== '1'
      && (!options.execVersion || Boolean(options.execAuthStatus));

    if (shouldRunAuthStatus) {
      try {
        const authExec = options.execAuthStatus
          ?? ((bin: string, pathEnv: string) => defaultExecCli(bin, ['auth', 'status', '--json'], pathEnv, env, explicitHome));
        const { stdout } = await authExec(executablePath, augmentedPath);
        const parsed = JSON.parse(stdout.trim()) as {
          loggedIn?: unknown;
          email?: unknown;
          subscriptionType?: unknown;
          authMethod?: unknown;
        };
        if (typeof parsed?.loggedIn === 'boolean') {
          authStatus = parsed.loggedIn ? 'authenticated' : 'unauthenticated';
          if (parsed.loggedIn) {
            account = {
              ...(typeof parsed.email === 'string' && parsed.email.trim() ? { email: parsed.email.trim() } : {}),
              ...(typeof parsed.subscriptionType === 'string' && parsed.subscriptionType.trim()
                ? { planType: parsed.subscriptionType.trim() }
                : {}),
              ...(typeof parsed.authMethod === 'string' && parsed.authMethod.trim()
                ? { authMethod: parsed.authMethod.trim() }
                : {}),
            };
          } else if (!healthMessage) {
            healthMessage = 'Claude Code is not logged in; run `claude auth login` or set ANTHROPIC_API_KEY';
          }
        }
      } catch {
        // Fall through to read-only env / credentials check so offline probes remain resilient.
      }
    }

    if (!authStatus) {
      authStatus = await probeOfflineFallbackAuth(home, env);
    }

    return {
      id: 'claude-code',
      displayName: 'Claude Code',
      installed: true,
      version,
      executablePath,
      authStatus,
      capabilities: { ...CLAUDE_CAPABILITIES },
      healthMessage,
      checkedAt,
      account,
      rateLimits: null,
    };
  };
}
