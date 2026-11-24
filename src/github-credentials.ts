import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  GitHubAccountsSnapshot,
  GitHubHostAccount,
  GitHubTransportPreference,
} from './domain.js';
import { HttpError } from './errors.js';

const run = promisify(execFile);
const hostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const storedCredentialSchema = z.object({
  token: z.string().min(1),
  label: z.string().nullable().default(null),
  login: z.string().nullable().default(null),
  name: z.string().nullable().default(null),
  avatarUrl: z.string().nullable().default(null),
  scopes: z.array(z.string()).default([]),
  updatedAt: z.string(),
});

const credentialsFileSchema = z.object({
  version: z.literal(1).default(1),
  transport: z.enum(['auto', 'api', 'gh']).default('auto'),
  autoRefreshSeconds: z.number().int().min(0).max(3600).default(30),
  credentials: z.record(z.string(), storedCredentialSchema).default({}),
});

type StoredCredential = z.infer<typeof storedCredentialSchema>;
type CredentialsFile = z.infer<typeof credentialsFileSchema>;

export interface VerifiedViewer {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  scopes: string[];
}

export type VerifyViewerFn = (host: string, token: string) => Promise<VerifiedViewer>;

export function normalizeGitHubHost(host?: string): string {
  const value = (host ?? 'github.com').trim().toLowerCase();
  if (!value || value.length > 253 || !hostPattern.test(value)) {
    throw new HttpError(400, 'Invalid GitHub host name');
  }
  return value;
}

export function tokenFingerprint(token: string | null): string {
  if (!token) return 'anon';
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

function envTokenForHost(host: string): string | null {
  const echoraToken = process.env.ECHORA_GITHUB_TOKEN?.trim();
  if (echoraToken) return echoraToken;
  if (host === 'github.com') {
    return process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || null;
  }
  return process.env.GH_ENTERPRISE_TOKEN?.trim() || null;
}

async function readGhCliHostStatus(host: string): Promise<{ login: string | null; error: string | null } | null> {
  try {
    const result = await run('gh', ['auth', 'status', '--hostname', host], {
      timeout: 3_000,
      maxBuffer: 512 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    });
    const combined = `${result.stdout}\n${result.stderr}`;
    const match = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(combined);
    return { login: match?.[1] ?? null, error: null };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (failure.code === 'ENOENT') return null;
    const combined = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    const match = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(combined);
    if (match?.[1]) return { login: match[1], error: null };
    return null;
  }
}

/**
 * Manages independent GitHub personal access / OAuth tokens on the server.
 * Raw tokens are stored strictly in `<dataDir>/github-credentials.json` (`0600`)
 * and are never returned to renderers or external clients.
 */
export class GitHubCredentials {
  private readonly filePath: string;
  private cached: CredentialsFile | null = null;
  private loading: Promise<CredentialsFile> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private ghStatusCache = new Map<string, { checkedAt: number; status: { login: string | null; error: string | null } | null }>();

  constructor(private readonly dataDir: string) {
    this.filePath = join(dataDir, 'github-credentials.json');
  }

  private async load(): Promise<CredentialsFile> {
    if (this.cached) return this.cached;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      try {
        const raw = await readFile(this.filePath, 'utf8');
        const parsed = credentialsFileSchema.parse(JSON.parse(raw));
        this.cached = parsed;
        return parsed;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const initial: CredentialsFile = {
            version: 1,
            transport: 'auto',
            autoRefreshSeconds: 30,
            credentials: {},
          };
          this.cached = initial;
          return initial;
        }
        if (error instanceof SyntaxError) {
          throw new HttpError(500, 'GitHub 凭据配置文件格式错误');
        }
        throw error;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  private async persist(next: CredentialsFile): Promise<void> {
    const task = this.writeQueue.then(async () => {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      try {
        await rename(tempPath, this.filePath);
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
      this.cached = next;
    });
    this.writeQueue = task.catch(() => undefined);
    await task;
  }

  async getTransport(): Promise<GitHubTransportPreference> {
    return (await this.load()).transport;
  }

  async getAutoRefreshSeconds(): Promise<number> {
    return (await this.load()).autoRefreshSeconds;
  }

  async resolveToken(rawHost = 'github.com'): Promise<{ token: string; source: 'token' | 'env' } | null> {
    const host = normalizeGitHubHost(rawHost);
    const data = await this.load();
    const stored = data.credentials[host];
    if (stored?.token) return { token: stored.token, source: 'token' };
    const env = envTokenForHost(host);
    if (env) return { token: env, source: 'env' };
    return null;
  }

  async snapshot(extraHosts: readonly string[] = [], includeGhCliCheck = true): Promise<GitHubAccountsSnapshot> {
    const data = await this.load();
    const hostsSet = new Set<string>(['github.com', ...Object.keys(data.credentials)]);
    for (const candidate of extraHosts) {
      try {
        hostsSet.add(normalizeGitHubHost(candidate));
      } catch {
        // Ignore invalid host names in passive discovery.
      }
    }

    const hosts: GitHubHostAccount[] = await Promise.all([...hostsSet].sort().map(async (host) => {
      const stored: StoredCredential | undefined = data.credentials[host];
      if (stored?.token) {
        return {
          host,
          source: 'token' as const,
          hasStoredToken: true,
          login: stored.login,
          name: stored.name,
          avatarUrl: stored.avatarUrl,
          label: stored.label,
          scopes: [...stored.scopes],
          updatedAt: stored.updatedAt,
          error: null,
        };
      }
      const env = envTokenForHost(host);
      if (env) {
        return {
          host,
          source: 'env' as const,
          hasStoredToken: false,
          login: null,
          name: null,
          avatarUrl: null,
          label: 'Environment token',
          scopes: [],
          updatedAt: null,
          error: null,
        };
      }
      if (includeGhCliCheck) {
        const now = Date.now();
        const cachedGh = this.ghStatusCache.get(host);
        let ghStatus: { login: string | null; error: string | null } | null;
        if (cachedGh && now - cachedGh.checkedAt < 15_000) {
          ghStatus = cachedGh.status;
        } else {
          ghStatus = await readGhCliHostStatus(host);
          this.ghStatusCache.set(host, { checkedAt: now, status: ghStatus });
        }
        if (ghStatus) {
          return {
            host,
            source: 'gh' as const,
            hasStoredToken: false,
            login: ghStatus.login,
            name: null,
            avatarUrl: null,
            label: 'gh CLI session',
            scopes: [],
            updatedAt: null,
            error: ghStatus.error,
          };
        }
      }
      return {
        host,
        source: 'none' as const,
        hasStoredToken: false,
        login: null,
        name: null,
        avatarUrl: null,
        label: null,
        scopes: [],
        updatedAt: null,
        error: null,
      };
    }));

    return {
      transport: data.transport,
      autoRefreshSeconds: data.autoRefreshSeconds,
      hosts,
    };
  }

  async saveToken(
    input: { host?: string; token: string; label?: string | null },
    verifyViewer: VerifyViewerFn,
  ): Promise<GitHubAccountsSnapshot> {
    const host = normalizeGitHubHost(input.host);
    const token = input.token.trim();
    if (!token || /[\r\n\0]/.test(token)) {
      throw new HttpError(400, 'GitHub token must be a non-empty single-line string');
    }
    const viewer = await verifyViewer(host, token);
    const current = await this.load();
    const updated: CredentialsFile = {
      ...current,
      credentials: {
        ...current.credentials,
        [host]: {
          token,
          label: input.label?.trim() || null,
          login: viewer.login,
          name: viewer.name,
          avatarUrl: viewer.avatarUrl,
          scopes: viewer.scopes,
          updatedAt: new Date().toISOString(),
        },
      },
    };
    await this.persist(updated);
    this.ghStatusCache.delete(host);
    return this.snapshot([host], false);
  }

  async importFromGhCli(rawHost: string | undefined, verifyViewer: VerifyViewerFn): Promise<GitHubAccountsSnapshot> {
    const host = normalizeGitHubHost(rawHost);
    let token: string;
    try {
      const result = await run('gh', ['auth', 'token', '--hostname', host], {
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      });
      token = result.stdout.trim();
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string };
      if (failure.code === 'ENOENT') {
        throw new HttpError(400, 'GitHub CLI (gh) is not installed on this machine');
      }
      throw new HttpError(400, failure.stderr?.trim() || `No gh CLI token available for ${host}`);
    }
    if (!token) {
      throw new HttpError(400, `gh CLI returned an empty token for ${host}`);
    }
    return this.saveToken({ host, token, label: 'Imported from gh CLI' }, verifyViewer);
  }

  async removeToken(rawHost?: string): Promise<GitHubAccountsSnapshot> {
    const host = normalizeGitHubHost(rawHost);
    const current = await this.load();
    if (host in current.credentials) {
      const nextCredentials = { ...current.credentials };
      delete nextCredentials[host];
      await this.persist({ ...current, credentials: nextCredentials });
    }
    this.ghStatusCache.delete(host);
    return this.snapshot([host], true);
  }

  async updatePreferences(patch: {
    transport?: GitHubTransportPreference;
    autoRefreshSeconds?: number;
  }): Promise<GitHubAccountsSnapshot> {
    const current = await this.load();
    const next: CredentialsFile = {
      ...current,
      ...(patch.transport !== undefined ? { transport: patch.transport } : {}),
      ...(patch.autoRefreshSeconds !== undefined ? { autoRefreshSeconds: patch.autoRefreshSeconds } : {}),
    };
    await this.persist(next);
    return this.snapshot([], true);
  }

  async close(): Promise<void> {
    await this.writeQueue;
  }
}
