import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type {
  HarnessAccountSummary,
  HarnessAuthStatus,
  HarnessCapabilities,
  HarnessDescriptor,
  HarnessRateLimits,
} from '../../domain.js';
import type { HarnessProbe, HarnessProbeContext } from '../registry.js';
import { errorMessage } from '../../errors.js';
import type { InitializeParams } from './generated/InitializeParams.js';
import type { RequestId } from './generated/RequestId.js';
import type { GetAccountRateLimitsResponse } from './generated/v2/GetAccountRateLimitsResponse.js';
import type { GetAccountResponse } from './generated/v2/GetAccountResponse.js';
import type { Model } from './generated/v2/Model.js';
import type { ModelListResponse } from './generated/v2/ModelListResponse.js';
import type { RateLimitSnapshot } from './generated/v2/RateLimitSnapshot.js';

const execFileAsync = promisify(execFile);

export const CODEX_HARNESS_CAPABILITIES: HarnessCapabilities = {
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

export interface CodexVersionExecResult {
  stdout: string;
  stderr: string;
}

export interface CodexProbeOptions {
  customExecutablePath?: string;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
  execVersion?: (executablePath: string, augmentedPath: string) => Promise<CodexVersionExecResult>;
}

export interface CodexRpcHelperOptions {
  executablePath?: string;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
  cwd?: string;
  timeoutMs?: number;
  codexArgs?: string[];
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

export function extractCodexCliVersion(output: string): string | null {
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

async function readTextSafe(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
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

async function searchDirectories(options: {
  home: string;
  env: NodeJS.ProcessEnv;
  execPath: string;
  systemBinDirs?: string[];
}): Promise<string[]> {
  const pathEntries = (options.env.PATH ?? '')
    .split(delimiter)
    .map(segment => segment.trim())
    .filter(Boolean);
  const nvmDirs = await listNvmBinDirs(options.home);
  const isolatedPath = options.env.ECHORA_PROBE_ISOLATED_PATH === '1';
  const defaultSystemBinDirs = isolatedPath ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
  const candidates = [
    ...pathEntries,
    ...nvmDirs,
    ...(isolatedPath ? [] : [dirname(options.execPath)]),
    ...(options.systemBinDirs ?? defaultSystemBinDirs),
    join(options.home, '.local', 'bin'),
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

export function buildAugmentedCodexPath(
  executablePath: string,
  searchDirs: readonly string[],
  execPath = process.execPath,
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

function pickNonEmptyHome(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return undefined;
}

export async function resolveCodexExecutable(options: {
  customExecutablePath?: string;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  systemBinDirs?: string[];
} = {}): Promise<{
  executablePath: string | null;
  searchDirs: string[];
  explicitCustomMissing: boolean;
}> {
  const home = pickNonEmptyHome(options.homedir, options.env?.HOME) ?? osHomedir();
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const searchDirs = await searchDirectories({
    home,
    env,
    execPath,
    systemBinDirs: options.systemBinDirs,
  });

  const custom = options.customExecutablePath?.trim();
  if (custom) {
    if (await isExecutableFile(custom)) {
      return { executablePath: custom, searchDirs, explicitCustomMissing: false };
    }
    return { executablePath: null, searchDirs, explicitCustomMissing: true };
  }

  const candidateNames = process.platform === 'win32'
    ? ['codex', 'codex.cmd', 'codex.exe']
    : ['codex'];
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

function hasNonEmptyStringField(obj: Record<string, unknown>, key: string): boolean {
  const value = obj[key];
  return typeof value === 'string' && value.trim().length > 0;
}

function hasValidTokensObject(tokens: unknown): boolean {
  if (typeof tokens !== 'object' || tokens === null || Array.isArray(tokens)) {
    return false;
  }
  for (const value of Object.values(tokens as Record<string, unknown>)) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function parseCodexCredentialsStoreMode(configToml: string | null): 'file' | 'keyring' | 'auto' | null {
  if (!configToml) return null;
  const match = /^\s*cli_auth_credentials_store\s*=\s*["']([^"']+)["']/m.exec(configToml);
  const mode = match?.[1]?.trim().toLowerCase();
  if (mode === 'file' || mode === 'keyring' || mode === 'auto') return mode;
  return null;
}

export async function probeCodexAuthOffline(
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<HarnessAuthStatus> {
  if (env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim()) {
    return 'authenticated';
  }

  const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex');
  const authJson = await readJsonSafe(join(codexHome, 'auth.json'));
  if (authJson) {
    if (
      hasNonEmptyStringField(authJson, 'OPENAI_API_KEY')
      || hasNonEmptyStringField(authJson, 'api_key')
      || hasNonEmptyStringField(authJson, 'access_token')
      || hasValidTokensObject(authJson.tokens)
    ) {
      return 'authenticated';
    }
  }

  const configToml = await readTextSafe(join(codexHome, 'config.toml'));
  const storeMode = parseCodexCredentialsStoreMode(configToml);
  if (storeMode === 'keyring') {
    // Keyring-backed credentials cannot be probed silently offline without OS prompt.
    return 'unknown';
  }

  return 'unknown';
}

async function defaultExecVersion(
  executablePath: string,
  augmentedPath: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<CodexVersionExecResult> {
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

function mapCodexAccount(resp: GetAccountResponse | null | undefined): HarnessAccountSummary | null {
  const acct = resp?.account;
  if (!acct) return null;
  if (acct.type === 'chatgpt') {
    return {
      email: acct.email ?? null,
      planType: acct.planType ?? null,
      authMethod: 'chatgpt',
      workspaceName: acct.workspaceName ?? null,
    };
  }
  if (acct.type === 'apiKey') {
    return { authMethod: 'apiKey' };
  }
  if (acct.type === 'amazonBedrock') {
    return { authMethod: 'amazonBedrock' };
  }
  if (acct.type === 'gcp') {
    return { authMethod: 'gcp' };
  }
  return null;
}

function mapCodexRateLimits(snapshot: RateLimitSnapshot | null | undefined): HarnessRateLimits | null {
  if (!snapshot) return null;
  return {
    limitId: snapshot.limitId ?? null,
    limitName: snapshot.limitName ?? null,
    primary: snapshot.primary
      ? {
          usedPercent: snapshot.primary.usedPercent,
          windowDurationMins: snapshot.primary.windowDurationMins ?? 0,
          resetsAt: snapshot.primary.resetsAt ?? null,
        }
      : null,
    secondary: snapshot.secondary
      ? {
          usedPercent: snapshot.secondary.usedPercent,
          windowDurationMins: snapshot.secondary.windowDurationMins ?? 0,
          resetsAt: snapshot.secondary.resetsAt ?? null,
        }
      : null,
    planType: snapshot.planType ?? null,
  };
}

export async function probeCodexHarness(
  context?: HarnessProbeContext,
  options: CodexProbeOptions = {},
): Promise<HarnessDescriptor> {
  const explicitHome = pickNonEmptyHome(
    options.homedir,
    context?.homedir,
    options.env?.HOME,
    context?.env?.HOME,
  );
  const home = explicitHome ?? osHomedir();
  const baseEnv = options.env ?? context?.env ?? process.env;
  const env: NodeJS.ProcessEnv = explicitHome ? { ...baseEnv, HOME: explicitHome } : baseEnv;
  if (explicitHome && !pickNonEmptyHome(options.env?.CODEX_HOME, context?.env?.CODEX_HOME)) {
    delete env.CODEX_HOME;
  }
  const execPath = options.execPath ?? process.execPath;
  const checkedAt = new Date().toISOString();
  const customExecutablePath = context?.customExecutablePath ?? options.customExecutablePath;

  const { executablePath, searchDirs, explicitCustomMissing } = await resolveCodexExecutable({
    customExecutablePath,
    homedir: home,
    env,
    execPath,
    systemBinDirs: options.systemBinDirs,
  });

  if (!executablePath) {
    return {
      id: 'codex',
      displayName: 'Codex',
      installed: false,
      version: null,
      executablePath: null,
      authStatus: 'unavailable',
      capabilities: { ...CODEX_HARNESS_CAPABILITIES },
      healthMessage: explicitCustomMissing
        ? `Configured executable not found or not executable: ${customExecutablePath}`
        : 'codex CLI not found in PATH or standard installation directories',
      checkedAt,
      account: null,
      rateLimits: null,
    };
  }

  const augmentedPath = buildAugmentedCodexPath(executablePath, searchDirs, execPath);
  let version: string | null = null;
  let healthMessage: string | null = null;
  try {
    const execFn = options.execVersion
      ?? ((bin: string, pathEnv: string) => defaultExecVersion(bin, pathEnv, env));
    const { stdout, stderr } = await execFn(executablePath, augmentedPath);
    const combined = `${stdout}\n${stderr}`.trim();
    version = extractCodexCliVersion(combined);
    if (!version) {
      healthMessage = combined ? `Unrecognized version output: ${combined}` : null;
    }
  } catch (error) {
    healthMessage = `Failed to execute codex --version: ${errorMessage(error)}`;
  }

  let authStatus = await probeCodexAuthOffline(home, env);
  let account: HarnessAccountSummary | null = null;
  let rateLimits: HarnessRateLimits | null = null;

  if (!options.execVersion && version && env.ECHORA_OFFLINE_PROBE_ONLY !== '1') {
    try {
      const rpc = await readCodexAccountAndLimits({
        executablePath,
        homedir: home,
        env,
        execPath,
        systemBinDirs: options.systemBinDirs,
        timeoutMs: 2_500,
      });
      account = mapCodexAccount(rpc.account);
      rateLimits = mapCodexRateLimits(rpc.rateLimits?.rateLimits);
      if (rpc.account.account) {
        authStatus = 'authenticated';
      } else if (rpc.account.requiresOpenaiAuth && authStatus === 'unknown') {
        authStatus = 'unauthenticated';
      }
    } catch {
      // Keep offline heuristic results if ephemeral app-server account probe fails/times out.
    }
  }

  return {
    id: 'codex',
    displayName: 'Codex',
    installed: true,
    version,
    executablePath,
    authStatus,
    capabilities: { ...CODEX_HARNESS_CAPABILITIES },
    healthMessage,
    checkedAt,
    account,
    rateLimits,
  };
}

export function createCodexHarnessProbe(options: CodexProbeOptions = {}): HarnessProbe {
  return (context: HarnessProbeContext) => probeCodexHarness(context, options);
}

interface EphemeralRpcClient {
  request<T>(method: string, params?: unknown): Promise<T>;
  notify(method: string, params?: unknown): void;
}

async function withEphemeralCodexAppServer<T>(
  options: CodexRpcHelperOptions,
  fn: (client: EphemeralRpcClient) => Promise<T>,
): Promise<T> {
  const explicitHome = pickNonEmptyHome(options.homedir, options.env?.HOME);
  const home = explicitHome ?? osHomedir();
  const baseEnv = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = explicitHome ? { ...baseEnv, HOME: explicitHome } : baseEnv;
  if (explicitHome && !pickNonEmptyHome(options.env?.CODEX_HOME)) {
    delete env.CODEX_HOME;
  }
  const execPath = options.execPath ?? process.execPath;
  const resolved = await resolveCodexExecutable({
    customExecutablePath: options.executablePath,
    homedir: home,
    env,
    execPath,
    systemBinDirs: options.systemBinDirs,
  });
  if (!resolved.executablePath) {
    throw new Error('codex CLI not found');
  }

  const augmentedPath = buildAugmentedCodexPath(resolved.executablePath, resolved.searchDirs, execPath);
  const args = ['app-server', '--listen', 'stdio://', ...(options.codexArgs ?? [])];
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: augmentedPath,
    ...(explicitHome ? { HOME: home } : {}),
    ...(explicitHome && !env.CODEX_HOME ? { CODEX_HOME: join(home, '.codex') } : {}),
  };
  const child = spawn(resolved.executablePath, args, {
    cwd: options.cwd ?? (options.homedir ?? process.cwd()),
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const timeoutMs = options.timeoutMs ?? 10_000;
  let nextId = 1;
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let closed = false;

  const idKey = (id: RequestId): string => `${typeof id}:${String(id)}`;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    rl.close();
    child.stdin.end();
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  };

  const rejectAll = (err: Error) => {
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: { id?: RequestId; method?: string; result?: unknown; error?: { message?: string } };
    try {
      parsed = JSON.parse(trimmed) as typeof parsed;
    } catch {
      return;
    }
    if (parsed.id !== undefined && !parsed.method) {
      const key = idKey(parsed.id);
      const entry = pending.get(key);
      if (entry) {
        pending.delete(key);
        if (parsed.error) {
          entry.reject(new Error(parsed.error.message ?? 'Codex RPC error'));
        } else {
          entry.resolve(parsed.result);
        }
      }
    }
  });

  child.once('error', (err) => {
    rejectAll(err);
  });
  child.once('exit', (code, signal) => {
    rejectAll(new Error(`codex app-server exited (code=${code}, signal=${signal})`));
  });

  const client: EphemeralRpcClient = {
    request<R>(method: string, params?: unknown): Promise<R> {
      const id = nextId++;
      const key = idKey(id);
      return new Promise<R>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(key);
          reject(new Error(`Codex RPC "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(key, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value as R);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        const payload = params === undefined
          ? { jsonrpc: '2.0', id, method }
          : { jsonrpc: '2.0', id, method, params };
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      });
    },
    notify(method: string, params?: unknown): void {
      const payload = params === undefined
        ? { jsonrpc: '2.0', method }
        : { jsonrpc: '2.0', method, params };
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
  };

  try {
    const initParams: InitializeParams = {
      clientInfo: { name: 'echora', title: 'Echora', version: '0.1.0' },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods: ['remoteControl/status/changed'],
      },
    };
    await client.request('initialize', initParams);
    client.notify('initialized');
    return await fn(client);
  } finally {
    cleanup();
  }
}

export async function readCodexAccountAndLimits(
  options: CodexRpcHelperOptions = {},
): Promise<{ account: GetAccountResponse; rateLimits: GetAccountRateLimitsResponse | null }> {
  return withEphemeralCodexAppServer(options, async (client) => {
    const account = await client.request<GetAccountResponse>('account/read', { refreshToken: false });
    if (account.account === null) {
      return { account, rateLimits: null };
    }
    let rateLimits: GetAccountRateLimitsResponse | null = null;
    try {
      rateLimits = await client.request<GetAccountRateLimitsResponse>('account/rateLimits/read');
    } catch {
      rateLimits = null;
    }
    return { account, rateLimits };
  });
}

export async function listCodexModels(
  options: CodexRpcHelperOptions & { includeHidden?: boolean } = {},
): Promise<Model[]> {
  return withEphemeralCodexAppServer(options, async (client) => {
    const models: Model[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const resp: ModelListResponse = await client.request<ModelListResponse>('model/list', {
        cursor,
        limit: 100,
        includeHidden: options.includeHidden ?? false,
      });
      models.push(...resp.data);
      const nextCursor = resp.nextCursor ?? null;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    } while (cursor);
    return models;
  });
}
