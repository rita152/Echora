import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  HarnessAuthStatus,
  HarnessCapabilities,
  HarnessDescriptor,
} from '../../domain.js';
import type { HarnessProbe } from '../registry.js';
import { errorMessage } from '../../errors.js';
import { extractCliVersion } from '../../harness-registry.js';

const execFileAsync = promisify(execFile);

export type AntigravityAuthMethod =
  | 'google-oauth'
  | 'api-key'
  | 'adc'
  | 'vertex'
  | 'unauthenticated'
  | 'unknown';

export interface AntigravityAuthInspection {
  authStatus: HarnessAuthStatus;
  authMethod: AntigravityAuthMethod;
  detail: string;
}

export interface AntigravityCommandOutput {
  stdout: string;
  stderr: string;
}

export interface AntigravityProbeOptions {
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
  execCommand?: (
    executablePath: string,
    args: string[],
    augmentedPath: string,
  ) => Promise<AntigravityCommandOutput>;
}

const DEFAULT_ANTIGRAVITY_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  resume: true,
  fork: false,
  images: true,
  embeddedResources: true,
  reasoningEffort: true,
  mcp: true,
  subagents: false,
  interactiveApprovals: true,
  userInput: true,
};

function parseSemverTuple(raw: string): [number, number, number] {
  const cleaned = raw.trim().replace(/^v/i, '');
  const parts = cleaned.split('.').map(part => Number.parseInt(part, 10));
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

async function isNonEmptyRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function listNvmBinDirs(home: string): Promise<string[]> {
  const nvmNodeRoot = join(home, '.nvm', 'versions', 'node');
  try {
    const entries = await readdir(nvmNodeRoot, { withFileTypes: true });
    const versions = entries
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => entry.name)
      .sort(compareSemverDesc);
    return versions.map(ver => join(nvmNodeRoot, ver, 'bin'));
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

export async function buildAgySearchDirectories(options: {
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
    .map(segment => segment.trim())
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
    join(home, '.gemini', 'antigravity', 'bin'),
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
  executablePath: string,
  searchDirs: readonly string[],
  execPath: string = process.execPath,
): string {
  const parts = [dirname(executablePath), dirname(execPath), ...searchDirs];
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const part of parts) {
    if (!part || seen.has(part)) continue;
    seen.add(part);
    deduped.push(part);
  }
  return deduped.join(delimiter);
}

export async function resolveAgyBinary(options: {
  customExecutablePath?: string;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
} = {}): Promise<{ executablePath: string | null; searchDirs: string[]; explicitCustomMissing: boolean }> {
  const searchDirs = await buildAgySearchDirectories(options);
  const custom = options.customExecutablePath?.trim();
  if (custom) {
    if (await isExecutableFile(custom)) {
      return { executablePath: custom, searchDirs, explicitCustomMissing: false };
    }
    return { executablePath: null, searchDirs, explicitCustomMissing: true };
  }
  const candidateNames = process.platform === 'win32'
    ? ['agy', 'agy.cmd', 'agy.exe']
    : ['agy'];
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

async function hasConfiguredKeyInDotEnv(envFilePath: string, keyNames: readonly string[]): Promise<boolean> {
  try {
    const raw = await readFile(envFilePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const name = line.slice(0, eq).trim().replace(/^export\s+/, '');
      if (!keyNames.includes(name)) continue;
      const value = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      if (value.length > 0) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function hasActiveGoogleAccount(accountsPath: string): Promise<boolean | null> {
  try {
    const raw = await readFile(accountsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const active = (parsed as { active?: unknown }).active;
    if (typeof active === 'string') {
      return active.trim().length > 0;
    }
    return false;
  } catch {
    return null;
  }
}

async function hasNonEmptyOAuthCreds(credsPath: string): Promise<boolean> {
  try {
    const info = await stat(credsPath);
    if (!info.isFile() || info.size <= 2) return false;
    const raw = await readFile(credsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && Object.keys(parsed).length > 0;
  } catch {
    return false;
  }
}

export async function inspectAntigravityAuth(
  options: Pick<AntigravityProbeOptions, 'homedir' | 'env'> = {},
): Promise<AntigravityAuthInspection> {
  const explicitHome = pickNonEmptyHome(options.homedir, options.env?.HOME);
  const home = explicitHome ?? osHomedir();
  const baseEnv = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = explicitHome ? { ...baseEnv, HOME: explicitHome } : baseEnv;
  const geminiDir = join(home, '.gemini');

  // 1. Vertex AI configuration
  const useVertex = env.GOOGLE_GENAI_USE_VERTEXAI?.trim().toLowerCase();
  if (
    (useVertex === 'true' || useVertex === '1')
    && (Boolean(env.GOOGLE_CLOUD_PROJECT?.trim()) || Boolean(env.GOOGLE_CLOUD_LOCATION?.trim()))
  ) {
    return {
      authStatus: 'authenticated',
      authMethod: 'vertex',
      detail: 'Auth method: Vertex AI (environment configuration)',
    };
  }

  // 2. Explicit API Key in environment
  if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) {
    return {
      authStatus: 'authenticated',
      authMethod: 'api-key',
      detail: 'Auth method: Gemini API key (environment variable)',
    };
  }

  // 3. API Key in ~/.gemini/.env (key presence check only; never expose secret value)
  if (await hasConfiguredKeyInDotEnv(join(geminiDir, '.env'), ['GEMINI_API_KEY', 'GOOGLE_API_KEY'])) {
    return {
      authStatus: 'authenticated',
      authMethod: 'api-key',
      detail: 'Auth method: Gemini API key (~/.gemini/.env)',
    };
  }

  // 4. Google OAuth credentials in ~/.gemini
  const activeAccount = await hasActiveGoogleAccount(join(geminiDir, 'google_accounts.json'));
  const hasOAuthCreds = await hasNonEmptyOAuthCreds(join(geminiDir, 'oauth_creds.json'));
  if (activeAccount === true || (activeAccount === null && hasOAuthCreds)) {
    return {
      authStatus: 'authenticated',
      authMethod: 'google-oauth',
      detail: 'Auth method: Google OAuth (~/.gemini)',
    };
  }

  // 5. Application Default Credentials (ADC)
  const gacPath = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (gacPath && await isNonEmptyRegularFile(gacPath)) {
    return {
      authStatus: 'authenticated',
      authMethod: 'adc',
      detail: 'Auth method: GCP ADC (GOOGLE_APPLICATION_CREDENTIALS)',
    };
  }
  const gcloudAdcPath = join(home, '.config', 'gcloud', 'application_default_credentials.json');
  if (await isNonEmptyRegularFile(gcloudAdcPath)) {
    return {
      authStatus: 'authenticated',
      authMethod: 'adc',
      detail: 'Auth method: GCP ADC (~/.config/gcloud)',
    };
  }

  // 6. Explicitly unauthenticated
  return {
    authStatus: 'unauthenticated',
    authMethod: 'unauthenticated',
    detail: 'Auth method: unauthenticated (run "agy acp --login" or set GEMINI_API_KEY)',
  };
}

async function defaultExecAgyCommand(
  executablePath: string,
  args: string[],
  augmentedPath: string,
  baseEnv: NodeJS.ProcessEnv,
  explicitHome?: string,
): Promise<AntigravityCommandOutput> {
  const { stdout, stderr } = await execFileAsync(executablePath, args, {
    timeout: 3_000,
    env: {
      ...baseEnv,
      PATH: augmentedPath,
      ...(explicitHome ? { HOME: explicitHome } : {}),
    },
  });
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout),
    stderr: typeof stderr === 'string' ? stderr : String(stderr),
  };
}

export function createAntigravityHarnessProbe(options: AntigravityProbeOptions = {}): HarnessProbe {
  const execPath = options.execPath ?? process.execPath;

  return async (context): Promise<HarnessDescriptor> => {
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
    const { executablePath, searchDirs, explicitCustomMissing } = await resolveAgyBinary({
      customExecutablePath: context?.customExecutablePath,
      homedir: explicitHome,
      env,
      execPath,
      systemBinDirs: options.systemBinDirs,
    });

    if (!executablePath) {
      return {
        id: 'antigravity',
        displayName: 'Antigravity',
        installed: false,
        version: null,
        executablePath: null,
        authStatus: 'unavailable',
        capabilities: { ...DEFAULT_ANTIGRAVITY_CAPABILITIES },
        healthMessage: explicitCustomMissing
          ? `Configured executable not found or not executable: ${context.customExecutablePath}`
          : 'agy CLI not found in PATH or standard installation directories',
        checkedAt,
        account: null,
        rateLimits: null,
      };
    }

    const augmentedPath = buildAugmentedPath(executablePath, searchDirs, execPath);
    const execFn = options.execCommand
      ?? ((bin: string, args: string[], pathEnv: string) => defaultExecAgyCommand(bin, args, pathEnv, env, explicitHome));

    let version: string | null = null;
    const issues: string[] = [];

    try {
      const verOut = await execFn(executablePath, ['--version'], augmentedPath);
      const combined = `${verOut.stdout}\n${verOut.stderr}`.trim();
      version = extractCliVersion(combined);
      if (!version && combined) {
        issues.push(`Unrecognized version output: ${combined}`);
      }
    } catch (error) {
      issues.push(`Failed to execute agy --version: ${errorMessage(error)}`);
    }

    let supportsProcessPerSession = false;
    try {
      const helpOut = await execFn(executablePath, ['acp', '--help'], augmentedPath);
      const helpText = `${helpOut.stdout}\n${helpOut.stderr}`;
      supportsProcessPerSession = helpText.includes('--process-per-session');
      if (!supportsProcessPerSession) {
        issues.push('agy acp --help does not advertise --process-per-session');
      }
    } catch (error) {
      issues.push(`Failed to execute agy acp --help: ${errorMessage(error)}`);
    }

    const auth = await inspectAntigravityAuth({ homedir: explicitHome, env });
    let authStatus = auth.authStatus;
    let authDetail = auth.detail;

    if (env.ECHORA_OFFLINE_PROBE_ONLY !== '1') {
      try {
        const usageOut = await execFn(executablePath, ['usage', '--json'], augmentedPath);
        const parsed = JSON.parse(usageOut.stdout.trim()) as { authState?: unknown };
        if (typeof parsed.authState === 'string') {
          if (parsed.authState === 'unauthenticated') {
            authStatus = 'unauthenticated';
            authDetail = 'Auth method: unauthenticated (run "agy acp --login" or set GEMINI_API_KEY)';
          } else if (parsed.authState.startsWith('authenticated')) {
            authStatus = 'authenticated';
            authDetail = `Auth method: ${parsed.authState}`;
          }
        }
      } catch {
        // Keep filesystem/env inspection when `agy usage --json` is unsupported or errors offline.
      }
    }

    const healthParts = [
      ...issues,
      authDetail,
    ];

    return {
      id: 'antigravity',
      displayName: 'Antigravity',
      installed: true,
      version,
      executablePath,
      authStatus,
      capabilities: { ...DEFAULT_ANTIGRAVITY_CAPABILITIES },
      healthMessage: healthParts.join(' | '),
      checkedAt,
      account: null,
      rateLimits: null,
    };
  };
}

export const antigravityHarnessProbe: HarnessProbe = createAntigravityHarnessProbe();
