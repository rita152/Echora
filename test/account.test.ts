import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Credential, CredentialStore, OAuthAuth, OAuthCredential, Provider } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { Accounts, type AccountSnapshot } from '../src/account.js';
import { HttpError } from '../src/errors.js';

const secretAccess = `header.${Buffer.from(JSON.stringify({
  'https://api.openai.com/profile': { email: 'rita.example@example.test' },
  'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' },
})).toString('base64url')}.signature`;
const credential: OAuthCredential = { type: 'oauth', access: secretAccess, refresh: 'secret-refresh-value', expires: Date.now() + 3_600_000 };
async function fixture(t: TestContext, provider?: Provider) {
  const root = await mkdtemp(join(tmpdir(), 'echora-account-'));
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);
  const accounts = new Accounts(agentDir, { provider });
  t.after(async () => {
    await accounts.close();
    // Injecting a native provider starts the SDK's background availability read.
    // Its auth-file lock can finish just after the public credential-write drain.
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  });
  return { accounts, agentDir, root };
}
function fakeProvider(login: OAuthAuth['login']): Provider {
  const base = openaiCodexProvider();
  return { ...base, auth: { oauth: { ...base.auth.oauth!, login } } };
}
async function until(accounts: Accounts, predicate: (snapshot: AccountSnapshot) => boolean, timeoutMs = 5_000): Promise<AccountSnapshot> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = await accounts.snapshot();
    if (predicate(snapshot)) return snapshot;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Account operation did not reach the expected state');
}

test('account snapshots derive real profile fields and never return credential values', async t => {
  const { accounts, agentDir } = await fixture(t);
  assert.equal((await accounts.snapshot()).profiles.some(p => p.providerId === 'openai-codex' && p.status === 'connected'), false);
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ 'openai-codex': credential }));
  const snapshot = await accounts.snapshot();
  const codex = snapshot.profiles.find(p => p.providerId === 'openai-codex');
  assert.ok(codex);
  assert.equal(codex.status, 'connected');
  assert.equal(codex.email, 'rita.example@example.test');
  assert.equal(codex.plan, 'Pro');
  assert.equal(codex.expiresAt, credential.expires);
  assert.ok(!JSON.stringify(snapshot).includes(secretAccess));
  assert.ok(!JSON.stringify(snapshot).includes(credential.refresh));
  await accounts.logout();
  assert.equal((await accounts.snapshot()).profiles.some(p => p.providerId === 'openai-codex' && p.status === 'connected'), false);
});

test('account metadata does not execute API-key commands or invent missing email and plan data', async t => {
  const { accounts, agentDir, root } = await fixture(t);
  const marker = join(root, 'command-executed');
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: `!touch '${marker}'` } }));
  const provider = await accounts.snapshot();
  const anthropic = provider.profiles.find(p => p.providerId === 'anthropic');
  assert.equal(anthropic?.authType, 'api_key');
  assert.equal(anthropic?.status, 'connected');
  await assert.rejects(access(marker), (cause: unknown) => (cause as NodeJS.ErrnoException).code === 'ENOENT');
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ 'openai-codex': { ...credential, access: 'opaque-access-value' } }));
  const snapshot = await accounts.snapshot();
  const codex = snapshot.profiles.find(p => p.providerId === 'openai-codex');
  assert.ok(codex);
  assert.equal(codex.status, 'connected');
  assert.equal(codex.email, null);
  assert.equal(codex.plan, null);
  assert.equal(codex.expiresAt, credential.expires);
});

test('invalid account files stay an error without returning a credential fragment', async t => {
  const { accounts, agentDir } = await fixture(t);
  await accounts.snapshot();
  await writeFile(join(agentDir, 'auth.json'), 'secret-access-value-not-json');
  await assert.rejects(accounts.snapshot(), (cause: unknown) => cause instanceof HttpError
    && cause.message === '账户配置文件格式错误' && !cause.message.includes('secret-access'));
});

test('OAuth authorization, manual response and credential persistence use the real SDK orchestration', async t => {
  const provider = fakeProvider(async interaction => {
    assert.equal(await interaction.prompt({ type: 'select', message: 'Login method', options: [{ id: 'browser', label: 'Browser' }] }), 'browser');
    interaction.notify({ type: 'auth_url', url: 'https://auth.example.test/authorize' });
    const code = await interaction.prompt({ type: 'manual_code', message: 'Complete authorization', placeholder: 'callback URL' });
    assert.equal(code, 'local-test-code');
    return credential;
  });
  const { accounts } = await fixture(t, provider);
  const started = await accounts.startLogin();
  assert.equal(started.login.phase, 'pending');
  assert.equal(started.profiles.some(p => p.providerId === 'openai-codex' && p.status === 'connected'), false);
  const pending = await until(accounts, snapshot => snapshot.login.phase === 'pending' && snapshot.login.prompt !== null);
  assert(pending.login.phase === 'pending' && pending.login.prompt);
  assert.deepEqual(pending.login.challenge, { kind: 'url', url: 'https://auth.example.test/authorize' });
  await assert.rejects(accounts.respond(pending.login.id, 'stale-prompt', 'code'), (cause: unknown) => cause instanceof HttpError && cause.statusCode === 409);
  await accounts.respond(pending.login.id, pending.login.prompt.id, 'local-test-code');
  const completed = await until(accounts, snapshot => snapshot.login.phase === 'completed');
  assert.equal(completed.profiles.some(p => p.providerId === 'openai-codex' && p.status === 'connected'), true);
  assert.ok(!JSON.stringify(completed).includes('secret-refresh-value'));
  assert.equal((await accounts.logout()).profiles.some(p => p.providerId === 'openai-codex' && p.status === 'connected'), false);
});

test('cancelling OAuth aborts the provider prompt and leaves the credential store signed out', async t => {
  const provider = fakeProvider(async interaction => {
    interaction.notify({ type: 'auth_url', url: 'https://auth.example.test/authorize' });
    await interaction.prompt({ type: 'manual_code', message: 'Enter callback' });
    return credential;
  });
  const { accounts } = await fixture(t, provider);
  await accounts.startLogin();
  const pending = await until(accounts, snapshot => snapshot.login.phase === 'pending' && snapshot.login.prompt !== null);
  assert(pending.login.phase === 'pending');
  assert.equal((await accounts.startLogin()).login.phase, 'pending');
  const cancelled = await accounts.cancelLogin(pending.login.id);
  assert.equal(cancelled.login.phase, 'cancelled');
  assert.equal(cancelled.profiles.some(p => p.providerId === 'openai-codex' && p.status === 'connected'), false);
  await assert.rejects(accounts.cancelLogin(pending.login.id), (cause: unknown) => cause instanceof HttpError && cause.statusCode === 404);
});

test('OAuth failures preserve their reason and exclude raw token response bodies', async t => {
  let attempts = 0;
  const provider = fakeProvider(async () => {
    attempts++;
    if (attempts === 1) throw new Error('Local authorization callback failed');
    throw new Error('OpenAI Codex token exchange response missing fields: {"access_token":"do-not-display"}');
  });
  const { accounts } = await fixture(t, provider);
  await accounts.startLogin();
  const failed = await until(accounts, snapshot => snapshot.login.phase === 'failed');
  assert.deepEqual(failed.login, { phase: 'failed', error: 'Local authorization callback failed' });
  await accounts.startLogin();
  const retry = await until(accounts, snapshot => snapshot.login.phase === 'failed');
  assert.deepEqual(retry.login, { phase: 'failed', error: 'ChatGPT 授权服务返回的信息不完整' });
  assert.ok(!JSON.stringify(retry).includes('do-not-display'));
  assert.equal(retry.profiles.some(p => p.providerId === 'openai-codex' && p.status === 'connected'), false);
});

test('multi-provider API key profiles support add, mask, switch, default selection, logout, and remove without leaking secrets', async t => {
  let changedCalls = 0;
  const root = await mkdtemp(join(tmpdir(), 'echora-account-profiles-'));
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);
  const accounts = new Accounts(agentDir, {
    device: { id: 'dev-mac', name: 'Mac Studio', platform: 'darwin', mode: 'local' },
    onCredentialsChanged: () => { changedCalls++; },
  });
  t.after(async () => {
    await accounts.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  });

  const firstKey = 'sk-ant-work-secret-1234567890';
  const secondKey = 'sk-ant-personal-secret-9876543210';
  const snap1 = await accounts.saveApiKey({
    providerId: 'anthropic',
    name: '工作 Key',
    apiKey: firstKey,
    activate: true,
    setAsDefault: true,
  });
  assert.equal(snap1.device.name, 'Mac Studio');
  assert.equal(snap1.defaultProvider, 'anthropic');
  assert.ok(!JSON.stringify(snap1).includes(firstKey));
  const workProfile = snap1.profiles.find(p => p.name === '工作 Key');
  assert.ok(workProfile);
  assert.equal(workProfile.activeForProvider, true);
  assert.equal(workProfile.isDefaultProvider, true);
  assert.equal(workProfile.status, 'connected');
  assert.equal(workProfile.accountHint, 'sk-a…7890');

  const snap2 = await accounts.saveApiKey({
    providerId: 'anthropic',
    name: '个人 Key',
    apiKey: secondKey,
    activate: true,
  });
  assert.ok(!JSON.stringify(snap2).includes(secondKey));
  const personalProfile = snap2.profiles.find(p => p.name === '个人 Key')!;
  assert.equal(personalProfile.activeForProvider, true);
  assert.equal(snap2.profiles.find(p => p.id === workProfile.id)?.activeForProvider, false);

  // Switch back to work profile
  const switched = await accounts.activateProfile(workProfile.id);
  assert.equal(switched.profiles.find(p => p.id === workProfile.id)?.activeForProvider, true);
  assert.equal(switched.profiles.find(p => p.id === personalProfile.id)?.activeForProvider, false);
  const authJson = JSON.parse(await readFile(join(agentDir, 'auth.json'), 'utf8')) as Record<string, { key?: string }>;
  assert.equal(authJson.anthropic?.key, firstKey);

  // Logout marks active profile signed_out and removes auth.json entry
  const loggedOut = await accounts.logout({ providerId: 'anthropic', profileId: workProfile.id });
  assert.equal(loggedOut.profiles.find(p => p.id === workProfile.id)?.status, 'signed_out');
  assert.equal(loggedOut.profiles.find(p => p.id === workProfile.id)?.activeForProvider, false);

  // Remove personal profile
  const removed = await accounts.removeProfile({ profileId: personalProfile.id });
  assert.equal(removed.profiles.some(p => p.id === personalProfile.id), false);
  assert.ok(changedCalls >= 4);
});

test('multi-provider OAuth supports non-codex providers with device code and custom select prompts', async t => {
  const baseAnthropic = anthropicProvider();
  const fakeAnthropic: Provider = {
    ...baseAnthropic,
    auth: {
      ...baseAnthropic.auth,
      oauth: {
        ...baseAnthropic.auth.oauth!,
        login: async (interaction) => {
          const choice = await interaction.prompt({
            type: 'select',
            message: 'Choose Claude workspace',
            options: [
              { id: 'personal', label: 'Personal Max' },
              { id: 'team', label: 'Team Workspace' },
            ],
          });
          assert.equal(choice, 'team');
          interaction.notify({ type: 'device_code', verificationUri: 'https://claude.example.test/device', userCode: 'ABCD-1234' });
          const token = await interaction.prompt({ type: 'text', message: 'Confirm workspace slug', placeholder: 'acme' });
          assert.equal(token, 'acme');
          return {
            type: 'oauth',
            access: `h.${Buffer.from(JSON.stringify({ email: 'claude@acme.test' })).toString('base64url')}.s`,
            refresh: 'claude-secret-refresh',
            expires: Date.now() + 7_200_000,
          };
        },
      },
    },
  };
  const { accounts } = await fixture(t, fakeAnthropic);
  await accounts.startLogin({ providerId: 'anthropic', profileName: 'Claude 团队订阅', setAsDefault: true });
  const selectPending = await until(accounts, s => s.login.phase === 'pending' && s.login.prompt?.kind === 'select');
  assert.equal(selectPending.loginTarget?.providerId, 'anthropic');
  assert(selectPending.login.phase === 'pending' && selectPending.login.prompt);
  await accounts.respond(selectPending.login.id, selectPending.login.prompt.id, 'team');

  const textPending = await until(accounts, s => s.login.phase === 'pending' && s.login.prompt?.kind === 'text');
  assert(textPending.login.phase === 'pending' && textPending.login.prompt);
  assert.deepEqual(textPending.login.challenge, { kind: 'device_code', url: 'https://claude.example.test/device', code: 'ABCD-1234' });
  await accounts.respond(textPending.login.id, textPending.login.prompt.id, 'acme');

  const done = await until(accounts, s => s.login.phase === 'completed');
  assert.equal(done.defaultProvider, 'anthropic');
  const profile = done.profiles.find(p => p.providerId === 'anthropic' && p.authType === 'oauth');
  assert.ok(profile);
  assert.equal(profile.name, 'Claude 团队订阅');
  assert.equal(profile.email, 'claude@acme.test');
  assert.equal(profile.isSubscription, true);
  assert.equal(profile.status, 'connected');
  assert.equal(profile.activeForProvider, true);
  assert.ok(!JSON.stringify(done).includes('claude-secret-refresh'));
});

test('Accounts.snapshot retries across >=4 concurrent login/logout transitions without returning a torn snapshot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-account-torn-'));
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);

  const stored = new Map<string, Credential>([
    ['openai-codex', { type: 'api_key', key: 'sk-dummy-1234567890' }],
  ]);

  let notifyFn: ((event: { type: 'info' | 'progress'; message: string }) => void) | null = null;
  let resolveLoginPrompt!: (code: string) => void;
  let loginPromptReady!: () => void;
  const loginPromptPromise = new Promise<void>(resolve => { loginPromptReady = resolve; });
  let loginSettled = false;
  let loginDoneResolve!: () => void;
  const loginDonePromise = new Promise<void>(resolve => { loginDoneResolve = resolve; });

  const baseAnthropic = anthropicProvider();
  const fakeAnthropic: Provider = {
    ...baseAnthropic,
    auth: {
      ...baseAnthropic.auth,
      oauth: {
        ...baseAnthropic.auth.oauth!,
        login: async (interaction) => {
          notifyFn = (event) => interaction.notify(event);
          loginPromptReady();
          const code = await new Promise<string>((resolve) => {
            resolveLoginPrompt = resolve;
          });
          assert.equal(code, 'finish-code');
          loginSettled = true;
          return {
            type: 'oauth',
            access: `h.${Buffer.from(JSON.stringify({ email: 'race@acme.test' })).toString('base64url')}.s`,
            refresh: 'race-secret-refresh',
            expires: Date.now() + 7_200_000,
          };
        },
      },
    },
  };

  let interceptReads = false;
  let mutating = false;
  let readCallCount = 0;
  let accounts!: Accounts;

  const customCredentials: CredentialStore = {
    async list() {
      return [...stored.entries()].map(([providerId, cred]) => ({ providerId, type: cred.type }));
    },
    async read(providerId) {
      if (interceptReads && !mutating && providerId === 'openai-codex') {
        const call = readCallCount++;
        if (call === 0) {
          notifyFn?.({ type: 'info', message: 'transition-1' });
        } else if (call === 1) {
          notifyFn?.({ type: 'progress', message: 'transition-2' });
        } else if (call === 2) {
          mutating = true;
          try {
            resolveLoginPrompt('finish-code');
            await loginDonePromise;
            // Allow runLogin's post-notifyChanged setLoginState('completed') and finally block to settle.
            await new Promise(resolve => setImmediate(resolve));
          } finally {
            mutating = false;
          }
        } else if (call === 3) {
          mutating = true;
          try {
            await accounts.setDefaultProvider(null);
            await accounts.logout({ providerId: 'anthropic' });
          } finally {
            mutating = false;
          }
        }
      }
      return stored.get(providerId);
    },
    async modify(providerId, fn) {
      const next = await fn(stored.get(providerId));
      if (next) stored.set(providerId, next);
      return next;
    },
    async delete(providerId) {
      stored.delete(providerId);
    },
  };

  accounts = new Accounts(agentDir, {
    credentials: customCredentials,
    provider: fakeAnthropic,
    onCredentialsChanged: (providerId) => {
      if (providerId === 'anthropic' && loginSettled) {
        queueMicrotask(() => loginDoneResolve());
      }
    },
  });
  t.after(async () => {
    await accounts.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  });

  await accounts.startLogin({ providerId: 'anthropic', setAsDefault: true });
  await loginPromptPromise;

  interceptReads = true;
  const snap = await accounts.snapshot();

  assert.ok(readCallCount >= 5, `Expected >=5 read attempts across 4 transitions, got ${readCallCount}`);
  assert.equal(snap.login.phase, 'idle');
  assert.equal(snap.loginTarget, null);
  assert.equal(snap.defaultProvider, null);
  assert.equal(snap.profiles.some(p => p.providerId === 'anthropic' && p.status === 'connected'), false);
});
