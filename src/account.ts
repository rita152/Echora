import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AuthPrompt, CredentialStore, Provider } from '@earendil-works/pi-ai';
import { ModelRuntime, readStoredCredential } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { HttpError, errorMessage } from './errors.js';

export type AccountIdentity = { kind: 'signed_out' }
  | { kind: 'provider'; name: string }
  | { kind: 'signed_in'; email: string | null; plan: string | null; expiresAt: number };
export type AccountChallenge = { kind: 'url'; url: string }
  | { kind: 'device_code'; url: string; code: string };
export interface AccountPrompt { id: string; message: string; placeholder: string }
export type AccountLogin = { phase: 'idle' | 'completed' | 'cancelled' }
  | { phase: 'pending'; id: string; challenge: AccountChallenge | null; prompt: AccountPrompt | null; progress: string | null }
  | { phase: 'failed'; error: string };
export interface AccountSnapshot { identity: AccountIdentity; login: AccountLogin }

interface LoginOperation {
  id: string;
  controller: AbortController;
  promise: Promise<void>;
}
interface PendingPrompt { id: string; resolve(value: string): void }
const claimsSchema = z.object({
  email: z.string().min(1).optional(),
  'https://api.openai.com/profile': z.object({ email: z.string().min(1).optional() }).optional(),
  'https://api.openai.com/auth': z.object({ chatgpt_plan_type: z.string().min(1).optional() }).optional(),
});

/** Keeps provider credentials on the server; renderer snapshots contain display fields only. */
export class Accounts {
  private readonly runtime: Promise<ModelRuntime>;
  private readonly authPath: string;
  private readonly lifecycle = new AbortController();
  private active: LoginOperation | null = null;
  private pendingPrompt: PendingPrompt | null = null;
  private login: AccountLogin = { phase: 'idle' };

  constructor(private readonly agentDir: string, private readonly dependencies: { credentials?: CredentialStore; provider?: Provider } = {}) {
    this.authPath = join(agentDir, 'auth.json');
    this.runtime = ModelRuntime.create({ authPath: this.authPath, credentials: dependencies.credentials,
      modelsPath: join(agentDir, 'models.json'), refreshOnCreate: false }).then(runtime => {
      if (dependencies.provider) runtime.registerNativeProvider(dependencies.provider);
      return runtime;
    });
  }

  async snapshot(): Promise<AccountSnapshot> {
    try {
      const options = { signal: this.lifecycle.signal };
      const runtime = await this.runtime;
      const stored = await runtime.listCredentials(options);
      // The account display never resolves configured API-key commands.
      const credential = stored.some(entry => entry.providerId === 'openai-codex' && entry.type === 'oauth')
        ? this.dependencies.credentials ? await this.dependencies.credentials.read('openai-codex', options)
          : readStoredCredential('openai-codex', this.authPath) : undefined;
      if (credential?.type === 'oauth') {
        const parsed = z.object({ access: z.string(), expires: z.number().finite() }).safeParse(credential);
        if (!parsed.success) throw new HttpError(500, '存储的 ChatGPT 账户信息格式错误');
        const metadata = accountClaims(parsed.data.access);
        return { identity: { kind: 'signed_in', ...metadata, expiresAt: parsed.data.expires }, login: this.login };
      }
      if (!stored.length) return { identity: { kind: 'signed_out' }, login: this.login };
      let preferred: string | undefined;
      try {
        const settings = z.object({ defaultProvider: z.string().optional() }).parse(
          JSON.parse(await readFile(join(this.agentDir, 'settings.json'), 'utf8')));
        preferred = settings.defaultProvider;
      } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause; }
      const provider = stored.find(entry => entry.providerId === preferred) ?? stored[0]!;
      return { identity: { kind: 'provider', name: runtime.getProvider(provider.providerId)?.name ?? provider.providerId }, login: this.login };
    } catch (cause) {
      // JSON parser messages include a source fragment, which can contain a credential.
      if (cause instanceof SyntaxError) throw new HttpError(500, '账户配置文件格式错误');
      throw cause;
    }
  }

  async startLogin(): Promise<AccountSnapshot> {
    if (this.active) return this.snapshot();
    const operation: LoginOperation = { id: randomUUID(), controller: new AbortController(), promise: Promise.resolve() };
    this.active = operation;
    this.login = { phase: 'pending', id: operation.id, challenge: null, prompt: null, progress: null };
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
    if (this.active?.id !== id || this.pendingPrompt?.id !== promptId) throw new HttpError(409, 'Login prompt is no longer active');
    this.pendingPrompt.resolve(value);
    this.pendingPrompt = null;
    if (this.login.phase === 'pending') this.login = { ...this.login, prompt: null };
    return this.snapshot();
  }

  async logout(): Promise<AccountSnapshot> {
    if (this.active) await this.cancelLogin(this.active.id);
    await (await this.runtime).logout('openai-codex');
    this.login = { phase: 'idle' };
    return this.snapshot();
  }

  async close(): Promise<void> {
    if (this.active) {
      const operation = this.active;
      operation.controller.abort(new Error('Server closed'));
      await operation.promise;
    }
    await (await this.runtime).settleCredentialWrites();
    this.lifecycle.abort(new Error('Server closed'));
  }

  private async runLogin(operation: LoginOperation): Promise<void> {
    try {
      await (await this.runtime).login('openai-codex', 'oauth', {
        signal: operation.controller.signal,
        prompt: prompt => this.prompt(operation, prompt),
        notify: event => {
          if (this.login.phase !== 'pending' || this.login.id !== operation.id) return;
          if (event.type === 'auth_url') this.login = { ...this.login, challenge: { kind: 'url', url: event.url } };
          else if (event.type === 'device_code') this.login = { ...this.login,
            challenge: { kind: 'device_code', url: event.verificationUri, code: event.userCode } };
          else this.login = { ...this.login, progress: event.message };
        },
      }, { agentName: 'Echora' });
      this.login = { phase: 'completed' };
    } catch (cause) {
      this.login = operation.controller.signal.aborted ? { phase: 'cancelled' } : { phase: 'failed', error: accountError(cause) };
    } finally {
      this.pendingPrompt = null;
      this.active = null;
    }
  }

  private async prompt(operation: LoginOperation, prompt: AuthPrompt): Promise<string> {
    if (prompt.type === 'select' && prompt.options.some(option => option.id === 'browser')) return 'browser';
    if (prompt.type !== 'manual_code') throw new Error(`Unsupported ChatGPT login prompt: ${prompt.type}`);
    const signal = prompt.signal ? AbortSignal.any([operation.controller.signal, prompt.signal]) : operation.controller.signal;
    signal.throwIfAborted();
    const id = randomUUID();
    if (this.login.phase === 'pending') this.login = { ...this.login,
      prompt: { id, message: prompt.message, placeholder: prompt.placeholder ?? '' } };
    return new Promise<string>((resolve, reject) => {
      const abort = () => {
        this.pendingPrompt = null;
        if (this.login.phase === 'pending') this.login = { ...this.login, prompt: null };
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.pendingPrompt = { id, resolve: value => { signal.removeEventListener('abort', abort); resolve(value); } };
    });
  }
}

function accountClaims(access: string): { email: string | null; plan: string | null } {
  const payload = access.split('.')[1];
  if (!payload) return { email: null, plan: null };
  let json: unknown;
  try { json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch (cause) { if (cause instanceof SyntaxError) return { email: null, plan: null }; throw cause; }
  const parsed = claimsSchema.safeParse(json);
  if (!parsed.success) return { email: null, plan: null };
  const claims = parsed.data;
  const plan = claims['https://api.openai.com/auth']?.chatgpt_plan_type;
  const labels: Record<string, string> = { free: 'Free', plus: 'Plus', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };
  return { email: claims.email ?? claims['https://api.openai.com/profile']?.email ?? null, plan: plan ? labels[plan] ?? null : null };
}

function accountError(cause: unknown): string {
  const message = errorMessage(cause);
  // The SDK includes the raw OAuth token response in these two error messages.
  // Preserve the failure and HTTP status without sending that response to a renderer.
  const failure = message.match(/^OpenAI Codex token (?:exchange|refresh) failed \((\d+)\)/);
  if (failure) return `ChatGPT 授权失败（HTTP ${failure[1]}）`;
  if (message.startsWith('OpenAI Codex token ') && message.includes('response missing fields:')) return 'ChatGPT 授权服务返回的信息不完整';
  return message;
}
