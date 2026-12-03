import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  AgentHarnessId,
  HarnessAuthStatus,
  HarnessCapabilities,
  HarnessDescriptor,
  HarnessLoginGuide,
  HarnessLoginResponse,
} from './domain.js';
import type { DriverRegistry } from './drivers/registry.js';
import { errorMessage } from './errors.js';

const execFileAsync = promisify(execFile);

const HARNESS_ORDER: readonly AgentHarnessId[] = ['pi', 'codex', 'claude-code', 'antigravity'];

const HARNESS_DISPLAY_NAMES: Record<AgentHarnessId, string> = {
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
};

const HARNESS_CAPABILITIES: Record<AgentHarnessId, HarnessCapabilities> = {
  pi: {
    streaming: true,
    resume: true,
    fork: false,
    images: true,
    embeddedResources: false,
    reasoningEffort: true,
    mcp: true,
    subagents: true,
    interactiveApprovals: false,
    userInput: false,
  },
  codex: {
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
  },
  'claude-code': {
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
  },
  antigravity: {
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
  },
};

export function getHarnessLoginGuide(id: AgentHarnessId): HarnessLoginGuide {
  switch (id) {
    case 'pi':
      return {
        methods: [
          {
            id: 'oauth',
            label: 'Pi Provider OAuth / API Key',
            command: 'npx --no-install pi',
            envVars: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY'],
            description: 'Use Echora Settings -> Accounts (/account/login, /account/api-key) or run Pi /login',
          },
        ],
        logoutCommand: 'POST /account/logout',
      };
    case 'codex':
      return {
        methods: [
          {
            id: 'oauth',
            label: 'ChatGPT OAuth (Browser)',
            command: 'codex login',
            description: 'Sign in with ChatGPT subscription via native Codex CLI OAuth',
          },
          {
            id: 'device_code',
            label: 'Device Code Auth',
            command: 'codex login --device-auth',
            description: 'Sign in using a one-time device code for headless/SSH terminals',
          },
          {
            id: 'api_key',
            label: 'OpenAI API Key',
            command: 'codex login --with-api-key',
            envVars: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
            description: 'Provide an API key via `codex login --with-api-key` or OPENAI_API_KEY/CODEX_API_KEY',
          },
        ],
        logoutCommand: 'codex logout',
      };
    case 'claude-code':
      return {
        methods: [
          {
            id: 'oauth',
            label: 'Claude.ai OAuth (Browser)',
            command: 'claude auth login',
            description: 'Sign in with Claude Pro/Max/Team/Enterprise via native Claude CLI',
          },
          {
            id: 'cli',
            label: 'Long-Lived Setup Token',
            command: 'claude setup-token',
            envVars: ['CLAUDE_CODE_OAUTH_TOKEN'],
            description: 'Generate an OAuth setup token (`claude setup-token`) for headless environments',
          },
          {
            id: 'api_key',
            label: 'Anthropic API Key',
            envVars: ['ANTHROPIC_API_KEY'],
            description: 'Authenticate using ANTHROPIC_API_KEY in the server environment',
          },
        ],
        logoutCommand: 'claude auth logout',
      };
    case 'antigravity':
      return {
        methods: [
          {
            id: 'oauth',
            label: 'Google OAuth (Antigravity ACP)',
            command: 'agy acp --login',
            description: 'Sign in with your Google / Gemini account via `agy acp --login`',
          },
          {
            id: 'api_key',
            label: 'Gemini API Key / ADC',
            envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'],
            description: 'Configure GEMINI_API_KEY / GOOGLE_API_KEY or GCP Application Default Credentials',
          },
        ],
        logoutCommand: null,
      };
  }
}

const HARNESS_BINARY_NAMES: Record<Exclude<AgentHarnessId, 'pi'>, string> = {
  codex: 'codex',
  'claude-code': 'claude',
  antigravity: 'agy',
};

export interface HarnessVersionExecResult {
  stdout: string;
  stderr: string;
}

export interface HarnessRegistryOptions {
  agentDir: string;
  driverRegistry?: DriverRegistry;
  customExecutablePaths?: Partial<Record<AgentHarnessId, string>>;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
  execVersion?: (executablePath: string, augmentedPath: string) => Promise<HarnessVersionExecResult>;
}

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

export function extractCliVersion(output: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(output);
  return match?.[1] ?? null;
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

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

async function defaultExecVersion(
  executablePath: string,
  augmentedPath: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<HarnessVersionExecResult> {
  const { stdout, stderr } = await execFileAsync(executablePath, ['--version'], {
    timeout: 5_000,
    env: {
      ...baseEnv,
      PATH: augmentedPath,
    },
  });
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout),
    stderr: typeof stderr === 'string' ? stderr : String(stderr),
  };
}

async function readPiSdkVersion(): Promise<string | null> {
  try {
    const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const raw = await readFile(join(dirname(entry), '..', 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

export class HarnessRegistry {
  private readonly cache = new Map<AgentHarnessId, HarnessDescriptor>();
  private readonly customPaths = new Map<AgentHarnessId, string>();
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly execPath: string;

  constructor(private readonly options: HarnessRegistryOptions) {
    const explicitHome = options.homedir ?? options.env?.HOME;
    this.home = explicitHome ?? osHomedir();
    if (options.env) {
      const cloned: NodeJS.ProcessEnv = {
        ...options.env,
        ...(options.homedir ? { HOME: options.homedir } : {}),
      };
      if (explicitHome && !options.env.CODEX_HOME) {
        delete cloned.CODEX_HOME;
      }
      this.env = cloned;
    } else if (options.homedir) {
      const cloned: NodeJS.ProcessEnv = { ...process.env, HOME: options.homedir };
      delete cloned.CODEX_HOME;
      this.env = cloned;
    } else {
      this.env = process.env;
    }
    this.execPath = options.execPath ?? process.execPath;
    if (options.customExecutablePaths) {
      for (const [id, value] of Object.entries(options.customExecutablePaths)) {
        if (value?.trim()) {
          this.customPaths.set(id as AgentHarnessId, value.trim());
        }
      }
    }
  }

  async list(): Promise<HarnessDescriptor[]> {
    if (HARNESS_ORDER.every(id => this.cache.has(id))) {
      return HARNESS_ORDER.map(id => this.cache.get(id)!);
    }
    return this.checkAll();
  }

  getCached(id: AgentHarnessId): HarnessDescriptor | undefined {
    return this.cache.get(id);
  }

  async checkAll(): Promise<HarnessDescriptor[]> {
    const results = await Promise.all(HARNESS_ORDER.map(id => this.check(id)));
    return results;
  }

  async check(
    id: AgentHarnessId,
    options?: { executablePath?: string },
  ): Promise<HarnessDescriptor> {
    if (options?.executablePath !== undefined) {
      const trimmed = options.executablePath.trim();
      if (trimmed) {
        this.customPaths.set(id, trimmed);
      } else {
        this.customPaths.delete(id);
      }
    }
    const customExecutablePath = this.customPaths.get(id);
    const customProbe = this.options.driverRegistry?.getProbe(id);
    const rawDescriptor = customProbe
      ? await customProbe({
          customExecutablePath,
          agentDir: this.options.agentDir,
          homedir: this.home,
          env: this.env,
        })
      : await this.probeBuiltIn(id, customExecutablePath);
    const descriptor: HarnessDescriptor = {
      ...rawDescriptor,
      loginGuide: rawDescriptor.loginGuide ?? getHarnessLoginGuide(id),
    };
    this.cache.set(id, descriptor);
    return descriptor;
  }

  async loginGuide(
    id: AgentHarnessId,
    method?: 'oauth' | 'device_code' | 'api_key' | 'cli',
  ): Promise<HarnessLoginResponse> {
    const descriptor = await this.check(id);
    const guide = descriptor.loginGuide ?? getHarnessLoginGuide(id);
    const selectedMethod = method
      ? guide.methods.find((m) => m.id === method)
      : guide.methods[0];

    if (id !== 'pi' && !descriptor.installed) {
      return {
        harness: id,
        status: 'failed',
        instructions: selectedMethod?.command ?? null,
        command: selectedMethod?.command ?? null,
        message: descriptor.healthMessage ?? `${descriptor.displayName} CLI is not installed`,
        guide,
      };
    }

    if (method && !selectedMethod) {
      return {
        harness: id,
        status: 'unsupported',
        instructions: guide.methods[0]?.command ?? null,
        command: guide.methods[0]?.command ?? null,
        message: `Login method "${method}" is not supported for ${descriptor.displayName}`,
        guide,
      };
    }

    if (descriptor.authStatus === 'authenticated' && !method) {
      return {
        harness: id,
        status: 'completed',
        instructions: selectedMethod?.command ?? null,
        command: selectedMethod?.command ?? null,
        message: `${descriptor.displayName} is already authenticated`,
        guide,
      };
    }

    return {
      harness: id,
      status: 'started',
      instructions: selectedMethod?.description ?? null,
      command: selectedMethod?.command ?? null,
      message: selectedMethod?.command
        ? `Run \`${selectedMethod.command}\` in your terminal to authenticate ${descriptor.displayName}`
        : (selectedMethod?.description ?? `Follow ${descriptor.displayName} authentication instructions`),
      guide,
    };
  }

  async logoutGuide(id: AgentHarnessId): Promise<{
    harness: AgentHarnessId;
    ok: boolean;
    status: 'completed' | 'unsupported';
    command: string | null;
    instructions: string;
    message: string;
    descriptor: HarnessDescriptor;
  }> {
    const descriptor = await this.check(id);
    const guide = descriptor.loginGuide ?? getHarnessLoginGuide(id);
    if (id === 'pi') {
      return {
        harness: id,
        ok: true,
        status: 'completed',
        command: guide.logoutCommand ?? null,
        instructions: 'Use POST /account/logout to sign out of Pi provider credentials.',
        message: 'Pi credentials are managed via /account/logout',
        descriptor,
      };
    }
    if (!guide.logoutCommand) {
      return {
        harness: id,
        ok: true,
        status: 'unsupported',
        command: null,
        instructions: `${descriptor.displayName} credentials are managed externally by its native CLI/keychain.`,
        message: `${descriptor.displayName} does not expose a non-interactive CLI logout command`,
        descriptor,
      };
    }
    return {
      harness: id,
      ok: true,
      status: 'completed',
      command: guide.logoutCommand,
      instructions: `Run \`${guide.logoutCommand}\` to sign out of ${descriptor.displayName} without mutating external configs from Echora.`,
      message: `Logout command: ${guide.logoutCommand}`,
      descriptor,
    };
  }

  private async listNvmBinDirs(): Promise<string[]> {
    const nvmNodeRoot = join(this.home, '.nvm', 'versions', 'node');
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

  private async searchDirectories(): Promise<string[]> {
    const pathEntries = (this.env.PATH ?? '')
      .split(delimiter)
      .map(segment => segment.trim())
      .filter(Boolean);
    const nvmDirs = await this.listNvmBinDirs();
    const isolatedPath = this.env.ECHORA_PROBE_ISOLATED_PATH === '1';
    const defaultSystemBinDirs = isolatedPath ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
    const candidates = [
      ...pathEntries,
      ...nvmDirs,
      ...(isolatedPath ? [] : [dirname(this.execPath)]),
      ...(this.options.systemBinDirs ?? defaultSystemBinDirs),
      join(this.home, '.local', 'bin'),
      join(this.home, '.claude', 'local'),
      join(this.home, '.claude', 'local', 'node_modules', '.bin'),
      join(this.home, '.gemini', 'antigravity', 'bin'),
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

  private async resolveBinary(
    binaryName: string,
    customExecutablePath?: string,
  ): Promise<{ executablePath: string | null; searchDirs: string[]; explicitCustomMissing: boolean }> {
    const searchDirs = await this.searchDirectories();
    if (customExecutablePath) {
      if (await isExecutableFile(customExecutablePath)) {
        return { executablePath: customExecutablePath, searchDirs, explicitCustomMissing: false };
      }
      return { executablePath: null, searchDirs, explicitCustomMissing: true };
    }
    const candidateNames = process.platform === 'win32'
      ? [binaryName, `${binaryName}.cmd`, `${binaryName}.exe`]
      : [binaryName];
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

  private buildAugmentedPath(executablePath: string, searchDirs: string[]): string {
    const parts = [dirname(executablePath), dirname(this.execPath), ...searchDirs];
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const part of parts) {
      if (!part || seen.has(part)) continue;
      seen.add(part);
      deduped.push(part);
    }
    return deduped.join(delimiter);
  }

  private async probeBuiltIn(
    id: AgentHarnessId,
    customExecutablePath?: string,
  ): Promise<HarnessDescriptor> {
    const checkedAt = new Date().toISOString();
    if (id === 'pi') {
      const version = await readPiSdkVersion();
      const authStatus = await this.probePiAuth();
      return {
        id: 'pi',
        displayName: HARNESS_DISPLAY_NAMES.pi,
        installed: true,
        version,
        executablePath: customExecutablePath ?? this.execPath,
        authStatus,
        capabilities: { ...HARNESS_CAPABILITIES.pi },
        healthMessage: authStatus === 'authenticated'
          ? null
          : 'No Pi model provider credentials configured yet',
        checkedAt,
        account: null,
        rateLimits: null,
        loginGuide: getHarnessLoginGuide('pi'),
      };
    }

    const binaryName = HARNESS_BINARY_NAMES[id];
    const { executablePath, searchDirs, explicitCustomMissing } = await this.resolveBinary(
      binaryName,
      customExecutablePath,
    );
    if (!executablePath) {
      return {
        id,
        displayName: HARNESS_DISPLAY_NAMES[id],
        installed: false,
        version: null,
        executablePath: null,
        authStatus: 'unavailable',
        capabilities: { ...HARNESS_CAPABILITIES[id] },
        healthMessage: explicitCustomMissing
          ? `Configured executable not found or not executable: ${customExecutablePath}`
          : `${binaryName} CLI not found in PATH or standard installation directories`,
        checkedAt,
        account: null,
        rateLimits: null,
        loginGuide: getHarnessLoginGuide(id),
      };
    }

    const augmentedPath = this.buildAugmentedPath(executablePath, searchDirs);
    let version: string | null = null;
    let healthMessage: string | null = null;
    try {
      const execFn = this.options.execVersion
        ?? ((bin: string, pathEnv: string) => defaultExecVersion(bin, pathEnv, this.env));
      const { stdout, stderr } = await execFn(executablePath, augmentedPath);
      const combined = `${stdout}\n${stderr}`.trim();
      version = extractCliVersion(combined);
      if (!version) {
        healthMessage = combined ? `Unrecognized version output: ${combined}` : null;
      }
    } catch (error) {
      healthMessage = `Failed to execute ${binaryName} --version: ${errorMessage(error)}`;
    }

    const authStatus = await this.probeCliAuth(id);
    return {
      id,
      displayName: HARNESS_DISPLAY_NAMES[id],
      installed: true,
      version,
      executablePath,
      authStatus,
      capabilities: { ...HARNESS_CAPABILITIES[id] },
      healthMessage,
      checkedAt,
      account: null,
      rateLimits: null,
      loginGuide: getHarnessLoginGuide(id),
    };
  }

  private async probePiAuth(): Promise<HarnessAuthStatus> {
    const authJson = await readJsonSafe(join(this.options.agentDir, 'auth.json'));
    if (authJson && Object.keys(authJson).length > 0) return 'authenticated';
    const modelsJson = await readJsonSafe(join(this.options.agentDir, 'models.json'));
    const providers = modelsJson?.providers;
    if (typeof providers === 'object' && providers !== null && Object.keys(providers).length > 0) {
      return 'authenticated';
    }
    const envKeys = [
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'DEEPSEEK_API_KEY',
      'OPENROUTER_API_KEY',
    ];
    if (envKeys.some(key => Boolean(this.env[key]?.trim()))) {
      return 'authenticated';
    }
    return 'unauthenticated';
  }

  private async probeCliAuth(id: Exclude<AgentHarnessId, 'pi'>): Promise<HarnessAuthStatus> {
    if (id === 'codex') {
      if (this.env.OPENAI_API_KEY?.trim() || this.env.CODEX_API_KEY?.trim()) {
        return 'authenticated';
      }
      const authJson = await readJsonSafe(join(this.home, '.codex', 'auth.json'));
      if (authJson && (
        Boolean(authJson.OPENAI_API_KEY)
        || Boolean(authJson.tokens)
        || Object.keys(authJson).length > 0
      )) {
        return 'authenticated';
      }
      return 'unknown';
    }
    if (id === 'claude-code') {
      if (this.env.ANTHROPIC_API_KEY?.trim() || this.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
        return 'authenticated';
      }
      const credentials = await readJsonSafe(join(this.home, '.claude', '.credentials.json'));
      if (credentials && Object.keys(credentials).length > 0) {
        return 'authenticated';
      }
      // macOS Keychain may hold Claude OAuth without a plaintext credentials file.
      return 'unknown';
    }
    // antigravity
    if (this.env.GEMINI_API_KEY?.trim() || this.env.GOOGLE_API_KEY?.trim()) {
      return 'authenticated';
    }
    return 'unknown';
  }
}
