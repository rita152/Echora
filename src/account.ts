import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ApiKeyCredential,
  AuthPrompt,
  Credential,
  CredentialStore,
  OAuthCredential,
  Provider,
} from '@earendil-works/pi-ai';
import { ModelRuntime, readStoredCredential } from '@earendil-works/pi-coding-agent';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import type {
  AccountDeviceDescriptor,
  AccountLogin,
  AccountLoginTarget,
  AccountProfileStatus,
  AccountProfileSummary,
  AccountPrompt,
  AccountSnapshot,
  ProviderCatalogEntry,
} from './domain.js';
import { HttpError, errorMessage } from './errors.js';

export type { AccountSnapshot };

export interface AccountsDependencies {
  credentials?: CredentialStore;
  provider?: Provider;
  providers?: Provider[];
  device?: AccountDeviceDescriptor;
  onCredentialsChanged?: (providerId?: string) => Promise<void> | void;
}

export interface StartLoginInput {
  providerId?: string;
  profileId?: string;
  profileName?: string;
  setAsDefault?: boolean;
}

export interface SaveApiKeyInput {
  providerId: string;
  name?: string;
  apiKey?: string;
  env?: Record<string, string>;
  profileId?: string;
  activate?: boolean;
  setAsDefault?: boolean;
}

export interface LogoutInput {
  providerId?: string;
  profileId?: string;
}

interface LoginOperation {
  id: string;
  providerId: string;
  providerName: string;
  profileId: string | null;
  profileName: string | null;
  setAsDefault: boolean;
  controller: AbortController;
  promise: Promise<void>;
}

interface PendingPrompt {
  id: string;
  resolve(value: string): void;
}

interface StoredAuthProfile {
  id: string;
  providerId: string;
  name: string;
  authType: 'oauth' | 'api_key';
  credential: OAuthCredential | ApiKeyCredential | null;
  email: string | null;
  plan: string | null;
  updatedAt: string;
}

interface StoredAuthVault {
  version: 1;
  activeByProvider: Record<string, string>;
  profiles: StoredAuthProfile[];
}

const storedProfileSchema = z.object({
  id: z.string().min(1),
  providerId: z.string().min(1),
  name: z.string().min(1),
  authType: z.enum(['oauth', 'api_key']),
  credential: z.union([
    z.object({
      type: z.literal('oauth'),
      access: z.string(),
      refresh: z.string(),
      expires: z.number().finite(),
    }).passthrough(),
    z.object({
      type: z.literal('api_key'),
      key: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
    }).passthrough(),
    z.null(),
  ]),
  email: z.string().nullable().default(null),
  plan: z.string().nullable().default(null),
  updatedAt: z.string().min(1),
});

const storedVaultSchema = z.object({
  version: z.literal(1),
  activeByProvider: z.record(z.string(), z.string()).default({}),
  profiles: z.array(storedProfileSchema).default([]),
});

const oauthTokenSchema = z.object({ access: z.string(), expires: z.number().finite() });

const claimsSchema = z.object({
  email: z.string().min(1).optional(),
  preferred_username: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  'https://api.openai.com/profile': z.object({ email: z.string().min(1).optional() }).optional(),
  'https://api.openai.com/auth': z.object({ chatgpt_plan_type: z.string().min(1).optional() }).optional(),
});

const PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  plus: 'Plus',
  pro: 'Pro',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
};

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
}

const POPULAR_PROVIDER_ORDER = [
  'openai-codex',
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'github-copilot',
  'openrouter',
  'kimi-coding',
  'xai',
  'meta',
  'mistral',
  'groq',
  'together',
  'google-vertex',
  'amazon-bedrock',
  'azure',
];

function providerSortRank(id: string): number {
  const index = POPULAR_PROVIDER_ORDER.indexOf(id);
  return index === -1 ? POPULAR_PROVIDER_ORDER.length : index;
}

function maskApiKeyValue(key: string | undefined, env?: Record<string, string>): string | null {
  if (key && key.trim()) {
    const trimmed = key.trim();
    if (trimmed.startsWith('!')) return '命令凭据';
    if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed)) return `环境变量 ${trimmed}`;
    if (trimmed.length >= 12) return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
    if (trimmed.length >= 6) return `${trimmed.slice(0, 2)}…${trimmed.slice(-2)}`;
    return '••••••';
  }
  const envKeys = Object.keys(env ?? {});
  if (envKeys.length > 0) {
    return `配置项: ${envKeys.slice(0, 3).join(', ')}${envKeys.length > 3 ? '…' : ''}`;
  }
  return null;
}

function defaultVault(): StoredAuthVault {
  return { version: 1, activeByProvider: {}, profiles: [] };
}

/** Keeps provider credentials on the server; renderer snapshots contain display fields only. */
export class Accounts {
  private readonly runtime: Promise<ModelRuntime>;
  private readonly authPath: string;
  private readonly profilesPath: string;
  private readonly settingsPath: string;
  private readonly device: AccountDeviceDescriptor;
  private readonly lifecycle = new AbortController();
  private active: LoginOperation | null = null;
  private pendingPrompt: PendingPrompt | null = null;
  private login: AccountLogin = { phase: 'idle' };
  private loginTarget: AccountLoginTarget | null = null;
  private stateEpoch = 0;
  private vaultOp: Promise<void> = Promise.resolve();

  constructor(agentDir: string, private readonly dependencies: AccountsDependencies = {}) {
    this.authPath = join(agentDir, 'auth.json');
    this.profilesPath = join(agentDir, 'echora-auth-profiles.json');
    this.settingsPath = join(agentDir, 'settings.json');
    this.device = dependencies.device ?? {
      id: 'local',
      name: hostname(),
      platform: process.platform,
      mode: 'local',
    };
    this.runtime = ModelRuntime.create({
      authPath: this.authPath,
      credentials: dependencies.credentials,
      modelsPath: join(agentDir, 'models.json'),
      refreshOnCreate: false,
    }).then(runtime => {
      if (dependencies.provider) runtime.registerNativeProvider(dependencies.provider);
      for (const extra of dependencies.providers ?? []) {
        runtime.registerNativeProvider(extra);
      }
      return runtime;
    });
  }

  async snapshot(): Promise<AccountSnapshot> {
    try {
      const options = { signal: this.lifecycle.signal };
      const maxRetries = 64;
      for (let attempt = 0; ; attempt++) {
        options.signal.throwIfAborted();
        // Capture login state and epoch before reading settings/vault/checkAuth so we never
        // pair a post-transition login phase with pre-transition disk state (or vice versa).
        const epochRef = this.stateEpoch;
        const loginRef = this.login;
        const loginTargetRef = this.loginTarget;
        const login = structuredClone(loginRef);
        const loginTarget = structuredClone(loginTargetRef);

        const runtime = await this.runtime;
        const stored = await runtime.listCredentials(options);
        const storedByProvider = new Map<string, { type: Credential['type']; raw: Credential | undefined }>();
        for (const entry of stored) {
          // Never resolve configured API-key commands (!cmd) when reading display snapshots.
          const raw = this.dependencies.credentials
            ? await this.dependencies.credentials.read(entry.providerId, options)
            : readStoredCredential(entry.providerId, this.authPath);
          storedByProvider.set(entry.providerId, { type: entry.type, raw });
        }

        const settings = await this.readSettings();
        const defaultProvider = settings.defaultProvider ?? null;
        const defaultModel = settings.defaultModel ?? null;

        const vault = await this.readVault();
        const profiles: AccountProfileSummary[] = [];
        const seenProvidersWithStored = new Set<string>();
        const now = Date.now();

        // 1. Emit tracked profiles from vault, reconciling with live auth.json entries
        for (const profile of vault.profiles) {
          const provider = runtime.getProvider(profile.providerId);
          const providerName = provider?.name ?? profile.providerId;
          const activeId = vault.activeByProvider[profile.providerId];
          const liveEntry = storedByProvider.get(profile.providerId);
          const isActive = activeId === profile.id
            && liveEntry !== undefined
            && liveEntry.type === profile.authType;
          if (isActive) seenProvidersWithStored.add(profile.providerId);

          const effectiveCredential = isActive && liveEntry.raw ? liveEntry.raw : profile.credential;
          let status: AccountProfileStatus = 'signed_out';
          let email = profile.email;
          let plan = profile.plan;
          let expiresAt: number | null = null;
          let accountHint: string | null = null;

          if (effectiveCredential?.type === 'oauth') {
            const parsed = oauthTokenSchema.safeParse(effectiveCredential);
            if (parsed.success) {
              const claims = accountClaims(parsed.data.access);
              email = claims.email ?? email;
              plan = claims.plan ?? plan;
              expiresAt = parsed.data.expires;
              status = parsed.data.expires > now ? 'connected' : 'expired';
              accountHint = [email, plan].filter(Boolean).join(' · ') || 'OAuth 订阅';
            } else {
              status = 'expired';
            }
          } else if (effectiveCredential?.type === 'api_key') {
            status = 'connected';
            accountHint = maskApiKeyValue(effectiveCredential.key, effectiveCredential.env);
          }

          profiles.push({
            id: profile.id,
            providerId: profile.providerId,
            providerName,
            name: profile.name,
            authType: profile.authType,
            isSubscription: profile.authType === 'oauth' && provider?.auth.oauth?.isSubscription === true,
            deviceId: this.device.id,
            deviceName: this.device.name,
            status,
            activeForProvider: isActive,
            isDefaultProvider: defaultProvider === profile.providerId,
            email,
            plan,
            accountHint,
            expiresAt,
            updatedAt: profile.updatedAt,
            removable: true,
          });
        }

        // 2. Emit untracked credentials found directly in auth.json (e.g. via Pi CLI /login)
        for (const entry of stored) {
          if (seenProvidersWithStored.has(entry.providerId)) continue;
          const provider = runtime.getProvider(entry.providerId);
          const providerName = provider?.name ?? entry.providerId;
          const raw = storedByProvider.get(entry.providerId)?.raw;

          if (entry.type === 'oauth') {
            const parsed = oauthTokenSchema.safeParse(raw);
            if (entry.providerId === 'openai-codex' && !parsed.success) {
              throw new HttpError(500, '存储的 ChatGPT 账户信息格式错误');
            }
            const claims = parsed.success ? accountClaims(parsed.data.access) : { email: null, plan: null };
            const expiresAt = parsed.success ? parsed.data.expires : null;
            const status: AccountProfileStatus = expiresAt !== null && expiresAt > now ? 'connected' : 'expired';
            const isSubscription = provider?.auth.oauth?.isSubscription === true;
            profiles.push({
              id: `stored:${entry.providerId}`,
              providerId: entry.providerId,
              providerName,
              name: claims.email ?? (provider?.auth.oauth?.name ?? `${providerName} OAuth`),
              authType: 'oauth',
              isSubscription,
              deviceId: this.device.id,
              deviceName: this.device.name,
              status,
              activeForProvider: true,
              isDefaultProvider: defaultProvider === entry.providerId,
              email: claims.email,
              plan: claims.plan,
              accountHint: [claims.email, claims.plan].filter(Boolean).join(' · ') || 'OAuth 已授权',
              expiresAt,
              updatedAt: null,
              removable: true,
            });
          } else {
            const apiKeyRaw = raw?.type === 'api_key' ? raw : undefined;
            profiles.push({
              id: `stored:${entry.providerId}`,
              providerId: entry.providerId,
              providerName,
              name: provider?.auth.apiKey?.name ?? `${providerName} API Key`,
              authType: 'api_key',
              isSubscription: false,
              deviceId: this.device.id,
              deviceName: this.device.name,
              status: 'connected',
              activeForProvider: true,
              isDefaultProvider: defaultProvider === entry.providerId,
              email: null,
              plan: null,
              accountHint: maskApiKeyValue(apiKeyRaw?.key, apiKeyRaw?.env) ?? 'API Key',
              expiresAt: null,
              updatedAt: null,
              removable: true,
            });
          }
        }

        // 3. Detect ambient environment credentials ONLY for providers without stored auth.json entries
        //    so we never invoke !command API-key resolvers in auth.json.
        const envAuthByProvider = new Map<string, string>();
        const allProviders = runtime.getProviders();
        await Promise.all(allProviders.map(async (provider) => {
          if (storedByProvider.has(provider.id)) return;
          try {
            const check = await runtime.checkAuth(provider.id, options);
            if (!check) return;
            const label = check.source ?? '环境变量';
            envAuthByProvider.set(provider.id, label);
            profiles.push({
              id: `env:${provider.id}`,
              providerId: provider.id,
              providerName: provider.name,
              name: `${provider.name}（环境变量）`,
              authType: 'environment',
              isSubscription: false,
              deviceId: this.device.id,
              deviceName: this.device.name,
              status: 'environment',
              activeForProvider: true,
              isDefaultProvider: defaultProvider === provider.id,
              email: null,
              plan: null,
              accountHint: label,
              expiresAt: null,
              updatedAt: null,
              removable: false,
            });
          } catch {
            // Ignore ambient check errors for individual providers so snapshot stays resilient.
          }
        }));

        // Sort profiles: default provider first, then active, then connected, then provider rank/name
        profiles.sort((left, right) => {
          if (left.isDefaultProvider !== right.isDefaultProvider) return left.isDefaultProvider ? -1 : 1;
          if (left.activeForProvider !== right.activeForProvider) return left.activeForProvider ? -1 : 1;
          const rankDiff = providerSortRank(left.providerId) - providerSortRank(right.providerId);
          if (rankDiff !== 0) return rankDiff;
          return left.providerName.localeCompare(right.providerName) || left.name.localeCompare(right.name);
        });

        // 4. Build provider catalog for UI selection
        const providerMap = new Map<string, ProviderCatalogEntry>();
        for (const provider of allProviders) {
          const storedEntry = storedByProvider.get(provider.id);
          const hasEnv = envAuthByProvider.has(provider.id);
          const activeAuthType = storedEntry
            ? storedEntry.type
            : hasEnv ? 'environment' : null;
          providerMap.set(provider.id, {
            id: provider.id,
            name: provider.name,
            supportsOAuth: Boolean(provider.auth.oauth),
            oauthLabel: provider.auth.oauth?.loginLabel ?? provider.auth.oauth?.name ?? null,
            oauthIsSubscription: provider.auth.oauth?.isSubscription === true,
            supportsApiKey: Boolean(provider.auth.apiKey),
            apiKeyLabel: provider.auth.apiKey?.name ?? null,
            modelCount: runtime.getModels(provider.id).length,
            configured: activeAuthType !== null,
            activeAuthType,
            isDefaultProvider: defaultProvider === provider.id,
          });
        }
        for (const profile of profiles) {
          if (providerMap.has(profile.providerId)) continue;
          providerMap.set(profile.providerId, {
            id: profile.providerId,
            name: profile.providerName,
            supportsOAuth: profile.authType === 'oauth',
            oauthLabel: null,
            oauthIsSubscription: profile.isSubscription,
            supportsApiKey: true,
            apiKeyLabel: `${profile.providerName} API key`,
            modelCount: runtime.getModels(profile.providerId).length,
            configured: profile.activeForProvider,
            activeAuthType: profile.activeForProvider ? profile.authType : null,
            isDefaultProvider: defaultProvider === profile.providerId,
          });
        }
        const providers = [...providerMap.values()].sort((left, right) => {
          if (left.isDefaultProvider !== right.isDefaultProvider) return left.isDefaultProvider ? -1 : 1;
          if (left.configured !== right.configured) return left.configured ? -1 : 1;
          const rankDiff = providerSortRank(left.id) - providerSortRank(right.id);
          if (rankDiff !== 0) return rankDiff;
          if (left.supportsOAuth !== right.supportsOAuth) return left.supportsOAuth ? -1 : 1;
          return left.name.localeCompare(right.name);
        });

        // If login/account state transitioned while awaiting I/O above, retry so login, settings, and vault stay consistent.
        if (
          (this.stateEpoch !== epochRef || this.login !== loginRef || this.loginTarget !== loginTargetRef)
          && attempt < maxRetries
        ) {
          continue;
        }

        return {
          login,
          device: this.device,
          defaultProvider,
          defaultModel,
          loginTarget,
          profiles,
          providers,
        };
      }
    } catch (cause) {
      // JSON parser messages include a source fragment, which can contain a credential.
      if (cause instanceof SyntaxError) throw new HttpError(500, '账户配置文件格式错误');
      throw cause;
    }
  }

  async startLogin(input: StartLoginInput = {}): Promise<AccountSnapshot> {
    const providerId = input.providerId?.trim() || 'openai-codex';
    if (this.active) {
      if (this.active.providerId === providerId && (!input.profileId || this.active.profileId === input.profileId)) {
        return this.snapshot();
      }
      throw new HttpError(409, `当前正在登录 ${this.active.providerName}，请先完成或取消当前登录流程`);
    }
    const runtime = await this.runtime;
    const provider = runtime.getProvider(providerId);
    if (!provider) {
      throw new HttpError(404, `未找到模型 Provider：${providerId}`);
    }
    if (!provider.auth.oauth) {
      throw new HttpError(400, `${provider.name} 不支持订阅 OAuth 登录，请使用 API Key 配置`);
    }
    const profileName = input.profileName?.trim() || null;
    const profileId = input.profileId?.trim() || null;
    const operation: LoginOperation = {
      id: randomUUID(),
      providerId,
      providerName: provider.name,
      profileId,
      profileName,
      setAsDefault: input.setAsDefault === true,
      controller: new AbortController(),
      promise: Promise.resolve(),
    };
    this.active = operation;
    this.setLoginState(
      { phase: 'pending', id: operation.id, challenge: null, prompt: null, progress: null },
      {
        providerId,
        providerName: provider.name,
        profileId,
        profileName,
      },
    );
    operation.promise = this.runLogin(operation);
    return this.snapshot();
  }

  async cancelLogin(id: string): Promise<AccountSnapshot> {
    if (!this.active || this.active.id !== id) throw new HttpError(404, 'Login operation not found');
    const operation = this.active;
    operation.controller.abort(new Error('Login cancelled'));
    await operation.promise;
    return this.snapshot();
  }

  async respond(id: string, promptId: string, value: string): Promise<AccountSnapshot> {
    if (this.active?.id !== id || this.pendingPrompt?.id !== promptId) {
      throw new HttpError(409, 'Login prompt is no longer active');
    }
    this.pendingPrompt.resolve(value);
    this.pendingPrompt = null;
    if (this.login.phase === 'pending') this.setLoginState({ ...this.login, prompt: null });
    return this.snapshot();
  }

  async saveApiKey(input: SaveApiKeyInput): Promise<AccountSnapshot> {
    const providerId = input.providerId.trim();
    if (!providerId || !/^[a-zA-Z0-9._-]+$/.test(providerId)) {
      throw new HttpError(400, 'Provider ID 格式无效');
    }
    const runtime = await this.runtime;
    const provider = runtime.getProvider(providerId);
    const providerName = provider?.name ?? providerId;
    if (provider && !provider.auth.apiKey) {
      throw new HttpError(400, `${provider.name} 仅支持 OAuth 订阅登录，不支持 API Key`);
    }
    const key = input.apiKey?.trim();
    const cleanedEnv: Record<string, string> = {};
    for (const [envKey, envValue] of Object.entries(input.env ?? {})) {
      const k = envKey.trim();
      const v = envValue.trim();
      if (k && v) cleanedEnv[k] = v;
    }
    const hasEnv = Object.keys(cleanedEnv).length > 0;
    if (!key && !hasEnv) {
      throw new HttpError(400, '请填写 API Key 或环境变量配置');
    }

    const credential: ApiKeyCredential = {
      type: 'api_key',
      ...(key ? { key } : {}),
      ...(hasEnv ? { env: cleanedEnv } : {}),
    };
    const activate = input.activate !== false;
    const nowIso = new Date().toISOString();
    const desiredName = input.name?.trim() || `${providerName} API Key`;

    await this.mutateVault(async (vault) => {
      let existing = input.profileId
        ? vault.profiles.find(p => p.id === input.profileId && p.providerId === providerId)
        : undefined;
      if (existing) {
        existing.name = input.name?.trim() || existing.name;
        existing.authType = 'api_key';
        existing.credential = credential;
        existing.email = null;
        existing.plan = null;
        existing.updatedAt = nowIso;
      } else {
        existing = {
          id: randomUUID(),
          providerId,
          name: desiredName,
          authType: 'api_key',
          credential,
          email: null,
          plan: null,
          updatedAt: nowIso,
        };
        vault.profiles.push(existing);
      }
      if (activate) {
        await this.writeProviderCredential(providerId, credential);
        vault.activeByProvider[providerId] = existing.id;
      }
    });

    if (activate) {
      await this.refreshRuntimeProvider(providerId);
    }
    if (input.setAsDefault) {
      await this.updateDefaultSettings(providerId, undefined);
    }
    if (activate || input.setAsDefault) {
      await this.notifyChanged(providerId);
    }
    return this.snapshot();
  }

  async activateProfile(profileId: string, options: { setAsDefault?: boolean } = {}): Promise<AccountSnapshot> {
    const trimmed = profileId.trim();
    if (!trimmed) throw new HttpError(400, '配置 ID 不能为空');

    if (trimmed.startsWith('env:')) {
      const providerId = trimmed.slice(4);
      if (options.setAsDefault) {
        await this.updateDefaultSettings(providerId, undefined);
        await this.notifyChanged(providerId);
      }
      return this.snapshot();
    }

    if (trimmed.startsWith('stored:')) {
      const providerId = trimmed.slice(7);
      const runtime = await this.runtime;
      const stored = await runtime.listCredentials({ signal: this.lifecycle.signal });
      if (!stored.some(entry => entry.providerId === providerId)) {
        throw new HttpError(404, '未找到对应的已存凭据');
      }
      if (options.setAsDefault) {
        await this.updateDefaultSettings(providerId, undefined);
        await this.notifyChanged(providerId);
      }
      return this.snapshot();
    }

    let targetProviderId: string | null = null;
    await this.mutateVault(async (vault) => {
      const profile = vault.profiles.find(p => p.id === trimmed);
      if (!profile) throw new HttpError(404, '未找到对应的账号配置');
      if (!profile.credential) {
        throw new HttpError(400, '该配置已退出登录，请先重新登录或更新 API Key');
      }
      targetProviderId = profile.providerId;
      await this.writeProviderCredential(profile.providerId, profile.credential);
      vault.activeByProvider[profile.providerId] = profile.id;
    });

    if (targetProviderId) {
      await this.refreshRuntimeProvider(targetProviderId);
      if (options.setAsDefault) {
        await this.updateDefaultSettings(targetProviderId, undefined);
      }
      await this.notifyChanged(targetProviderId);
    }
    return this.snapshot();
  }

  async setDefaultProvider(providerId: string | null, modelId?: string | null): Promise<AccountSnapshot> {
    const normalized = providerId?.trim() || null;
    await this.updateDefaultSettings(normalized, modelId);
    await this.notifyChanged(normalized ?? undefined);
    return this.snapshot();
  }

  async logout(input: LogoutInput = {}): Promise<AccountSnapshot> {
    const profileId = input.profileId?.trim();
    let providerId = input.providerId?.trim();

    if (!providerId && !profileId) {
      providerId = 'openai-codex';
    }

    if (profileId?.startsWith('env:')) {
      throw new HttpError(400, '环境变量凭据无法通过应用退出，请在系统环境变量中移除');
    }

    if (profileId?.startsWith('stored:')) {
      providerId = profileId.slice(7);
    }

    if (!providerId && profileId) {
      const vault = await this.readVault();
      const found = vault.profiles.find(p => p.id === profileId);
      if (!found) throw new HttpError(404, '未找到对应的账号配置');
      providerId = found.providerId;
    }

    const targetProvider = providerId!;
    if (this.active && this.active.providerId === targetProvider) {
      await this.cancelLogin(this.active.id);
    }

    let shouldLogoutRuntime = true;
    if (profileId && !profileId.startsWith('stored:')) {
      await this.mutateVault(async (vault) => {
        const profile = vault.profiles.find(p => p.id === profileId);
        if (!profile) throw new HttpError(404, '未找到对应的账号配置');
        profile.credential = null;
        profile.updatedAt = new Date().toISOString();
        if (vault.activeByProvider[profile.providerId] === profile.id) {
          delete vault.activeByProvider[profile.providerId];
          shouldLogoutRuntime = true;
        } else {
          shouldLogoutRuntime = false;
        }
      });
    } else {
      await this.mutateVault(async (vault) => {
        const activeId = vault.activeByProvider[targetProvider];
        if (activeId) {
          const activeProfile = vault.profiles.find(p => p.id === activeId);
          if (activeProfile) {
            activeProfile.credential = null;
            activeProfile.updatedAt = new Date().toISOString();
          }
          delete vault.activeByProvider[targetProvider];
        }
      });
    }

    if (shouldLogoutRuntime) {
      await (await this.runtime).logout(targetProvider);
      this.stateEpoch += 1;
      await this.notifyChanged(targetProvider);
    }
    this.setLoginState({ phase: 'idle' }, null);
    return this.snapshot();
  }

  async removeProfile(input: { profileId?: string; providerId?: string }): Promise<AccountSnapshot> {
    const profileId = input.profileId?.trim();
    const providerIdInput = input.providerId?.trim();

    if (profileId?.startsWith('env:')) {
      throw new HttpError(400, '环境变量凭据无法直接移除，请在系统环境中修改');
    }

    if (profileId?.startsWith('stored:')) {
      const providerId = profileId.slice(7);
      if (this.active?.providerId === providerId) await this.cancelLogin(this.active.id);
      await (await this.runtime).logout(providerId);
      this.stateEpoch += 1;
      await this.notifyChanged(providerId);
      return this.snapshot();
    }

    let removedProviderId: string | null = null;
    let wasActive = false;
    await this.mutateVault(async (vault) => {
      if (profileId) {
        const index = vault.profiles.findIndex(p => p.id === profileId);
        if (index === -1) throw new HttpError(404, '未找到对应的账号配置');
        const removed = vault.profiles.splice(index, 1)[0]!;
        removedProviderId = removed.providerId;
        if (vault.activeByProvider[removed.providerId] === removed.id) {
          delete vault.activeByProvider[removed.providerId];
          wasActive = true;
        }
      } else if (providerIdInput) {
        removedProviderId = providerIdInput;
        vault.profiles = vault.profiles.filter(p => p.providerId !== providerIdInput);
        delete vault.activeByProvider[providerIdInput];
        wasActive = true;
      } else {
        throw new HttpError(400, '必须指定 profileId 或 providerId');
      }
    });

    if (removedProviderId && wasActive) {
      if (this.active?.providerId === removedProviderId) await this.cancelLogin(this.active.id);
      await (await this.runtime).logout(removedProviderId);
      this.stateEpoch += 1;
      await this.notifyChanged(removedProviderId);
    }
    return this.snapshot();
  }

  async close(): Promise<void> {
    if (this.active) {
      const operation = this.active;
      operation.controller.abort(new Error('Server closed'));
      await operation.promise;
    }
    await this.vaultOp;
    await (await this.runtime).settleCredentialWrites();
    this.lifecycle.abort(new Error('Server closed'));
  }

  private setLoginState(login: AccountLogin, loginTarget?: AccountLoginTarget | null): void {
    this.login = login;
    if (loginTarget !== undefined) {
      this.loginTarget = loginTarget;
    }
    this.stateEpoch += 1;
  }

  private async runLogin(operation: LoginOperation): Promise<void> {
    try {
      const runtime = await this.runtime;
      const credential = await runtime.login(operation.providerId, 'oauth', {
        signal: operation.controller.signal,
        prompt: prompt => this.prompt(operation, prompt),
        notify: event => {
          if (this.login.phase !== 'pending' || this.login.id !== operation.id) return;
          if (event.type === 'auth_url') {
            this.setLoginState({
              ...this.login,
              challenge: {
                kind: 'url',
                url: event.url,
                ...(event.instructions ? { instructions: event.instructions } : {}),
              },
            });
          } else if (event.type === 'device_code') {
            this.setLoginState({
              ...this.login,
              challenge: { kind: 'device_code', url: event.verificationUri, code: event.userCode },
            });
          } else if (event.type === 'info' || event.type === 'progress') {
            this.setLoginState({ ...this.login, progress: event.message });
          }
        },
      }, {
        agentName: 'Echora',
        getDeviceId: () => this.device.id,
      });

      if (credential.type === 'oauth') {
        const claims = accountClaims(credential.access);
        const nowIso = new Date().toISOString();
        const provider = runtime.getProvider(operation.providerId);
        const defaultName = operation.profileName
          ?? claims.email
          ?? provider?.auth.oauth?.name
          ?? `${operation.providerName} OAuth`;

        await this.mutateVault(async (vault) => {
          let target = operation.profileId && !operation.profileId.startsWith('stored:')
            ? vault.profiles.find(p => p.id === operation.profileId && p.providerId === operation.providerId)
            : undefined;
          if (!target && claims.email) {
            target = vault.profiles.find(p =>
              p.providerId === operation.providerId
              && p.authType === 'oauth'
              && p.email === claims.email,
            );
          }
          if (target) {
            target.name = operation.profileName || target.name || defaultName;
            target.authType = 'oauth';
            target.credential = credential;
            target.email = claims.email;
            target.plan = claims.plan;
            target.updatedAt = nowIso;
          } else {
            target = {
              id: randomUUID(),
              providerId: operation.providerId,
              name: defaultName,
              authType: 'oauth',
              credential,
              email: claims.email,
              plan: claims.plan,
              updatedAt: nowIso,
            };
            vault.profiles.push(target);
          }
          vault.activeByProvider[operation.providerId] = target.id;
        });
      }

      if (operation.setAsDefault) {
        await this.updateDefaultSettings(operation.providerId, undefined);
      }
      await this.notifyChanged(operation.providerId);
      this.setLoginState({ phase: 'completed' });
    } catch (cause) {
      this.setLoginState(operation.controller.signal.aborted
        ? { phase: 'cancelled' }
        : { phase: 'failed', error: accountError(cause) });
    } finally {
      this.pendingPrompt = null;
      this.active = null;
    }
  }

  private async prompt(operation: LoginOperation, prompt: AuthPrompt): Promise<string> {
    if (prompt.type === 'select' && prompt.options.some(option => option.id === 'browser')) {
      return 'browser';
    }
    const signal = prompt.signal
      ? AbortSignal.any([operation.controller.signal, prompt.signal])
      : operation.controller.signal;
    signal.throwIfAborted();
    const id = randomUUID();
    if (this.login.phase === 'pending') {
      const uiPrompt: AccountPrompt = prompt.type === 'select'
        ? {
            id,
            message: prompt.message,
            placeholder: '',
            kind: 'select',
            options: prompt.options.map(option => ({
              id: option.id,
              label: option.label,
              ...(option.description ? { description: option.description } : {}),
            })),
          }
        : {
            id,
            message: prompt.message,
            placeholder: prompt.placeholder ?? '',
            ...(prompt.type !== 'manual_code' ? { kind: prompt.type } : {}),
          };
      this.setLoginState({ ...this.login, prompt: uiPrompt });
    }
    return new Promise<string>((resolve, reject) => {
      const abort = () => {
        this.pendingPrompt = null;
        if (this.login.phase === 'pending') this.setLoginState({ ...this.login, prompt: null });
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.pendingPrompt = {
        id,
        resolve: value => {
          signal.removeEventListener('abort', abort);
          resolve(value);
        },
      };
    });
  }

  private async notifyChanged(providerId?: string): Promise<void> {
    if (!this.dependencies.onCredentialsChanged) return;
    try {
      await this.dependencies.onCredentialsChanged(providerId);
    } catch {
      // Do not fail account mutations if background model catalog refresh encounters a transient issue.
    }
  }

  private async refreshRuntimeProvider(providerId: string): Promise<void> {
    const runtime = await this.runtime;
    await runtime.refresh({ allowNetwork: false, providers: [providerId], signal: this.lifecycle.signal })
      .catch(() => undefined);
  }

  private async writeProviderCredential(providerId: string, credential: Credential): Promise<void> {
    if (this.dependencies.credentials) {
      await this.dependencies.credentials.modify(providerId, async () => credential, { signal: this.lifecycle.signal });
      this.stateEpoch += 1;
      return;
    }
    await mkdir(dirname(this.authPath), { recursive: true, mode: 0o700 });
    if (!existsSync(this.authPath)) {
      await writeFile(this.authPath, '{}\n', { encoding: 'utf8', mode: 0o600 });
    }
    const release = await lockfile.lock(this.authPath, {
      retries: { retries: 25, factor: 1.2, minTimeout: 20, maxTimeout: 200 },
      stale: 30_000,
    });
    try {
      let current: Record<string, unknown> = {};
      try {
        const raw = await readFile(this.authPath, 'utf8');
        if (raw.trim()) {
          const parsed = JSON.parse(raw) as unknown;
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            current = parsed as Record<string, unknown>;
          }
        }
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      }
      current[providerId] = credential;
      await writeFile(this.authPath, `${JSON.stringify(current, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      this.stateEpoch += 1;
    } finally {
      await release();
    }
  }

  private async readSettings(): Promise<{ defaultProvider?: string; defaultModel?: string; raw: Record<string, unknown> }> {
    try {
      const content = await readFile(this.settingsPath, 'utf8');
      const parsed = JSON.parse(content) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { raw: {} };
      }
      const record = parsed as Record<string, unknown>;
      return {
        defaultProvider: typeof record.defaultProvider === 'string' && record.defaultProvider.trim()
          ? record.defaultProvider.trim()
          : undefined,
        defaultModel: typeof record.defaultModel === 'string' && record.defaultModel.trim()
          ? record.defaultModel.trim()
          : undefined,
        raw: record,
      };
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return { raw: {} };
      throw cause;
    }
  }

  private async updateDefaultSettings(providerId: string | null, modelId?: string | null): Promise<void> {
    const runtime = await this.runtime;
    const settings = await this.readSettings();
    const next: Record<string, unknown> = { ...settings.raw };

    if (!providerId) {
      delete next.defaultProvider;
      delete next.defaultModel;
    } else {
      next.defaultProvider = providerId;
      if (modelId !== undefined) {
        if (modelId) next.defaultModel = modelId;
        else delete next.defaultModel;
      } else if (settings.defaultProvider !== providerId || !settings.defaultModel) {
        const firstModel = runtime.getModels(providerId)[0];
        if (firstModel) next.defaultModel = firstModel.id;
        else delete next.defaultModel;
      }
    }

    await writeJsonAtomic(this.settingsPath, next);
    this.stateEpoch += 1;
  }

  private async readVault(): Promise<StoredAuthVault> {
    try {
      const raw = await readFile(this.profilesPath, 'utf8');
      if (!raw.trim()) return defaultVault();
      const parsed = storedVaultSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) throw new HttpError(500, '账户配置文件格式错误');
      return parsed.data as StoredAuthVault;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return defaultVault();
      if (cause instanceof SyntaxError) throw new HttpError(500, '账户配置文件格式错误');
      throw cause;
    }
  }

  private async writeVault(vault: StoredAuthVault): Promise<void> {
    await writeJsonAtomic(this.profilesPath, vault);
    this.stateEpoch += 1;
  }

  private mutateVault<T>(fn: (vault: StoredAuthVault) => Promise<T>): Promise<T> {
    const run = this.vaultOp.then(async () => {
      const vault = await this.readVault();
      const result = await fn(vault);
      await this.writeVault(vault);
      return result;
    });
    this.vaultOp = run.then(() => undefined, () => undefined);
    return run;
  }
}

function accountClaims(access: string): { email: string | null; plan: string | null } {
  const payload = access.split('.')[1];
  if (!payload) return { email: null, plan: null };
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch (cause) {
    if (cause instanceof SyntaxError) return { email: null, plan: null };
    throw cause;
  }
  const parsed = claimsSchema.safeParse(json);
  if (!parsed.success) return { email: null, plan: null };
  const claims = parsed.data;
  const plan = claims['https://api.openai.com/auth']?.chatgpt_plan_type;
  return {
    email: claims.email ?? claims['https://api.openai.com/profile']?.email ?? claims.preferred_username ?? null,
    plan: plan ? PLAN_LABELS[plan] ?? null : null,
  };
}

function accountError(cause: unknown): string {
  const message = errorMessage(cause);
  // The SDK includes the raw OAuth token response in these two error messages.
  // Preserve the failure and HTTP status without sending that response to a renderer.
  const failure = message.match(/^OpenAI Codex token (?:exchange|refresh) failed \((\d+)\)/);
  if (failure) return `ChatGPT 授权失败（HTTP ${failure[1]}）`;
  if (message.startsWith('OpenAI Codex token ') && message.includes('response missing fields:')) {
    return 'ChatGPT 授权服务返回的信息不完整';
  }
  return message;
}
