import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { OAuthAuth, OAuthCredential, Provider } from '@earendil-works/pi-ai';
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
async function until(accounts: Accounts, predicate: (snapshot: AccountSnapshot) => boolean): Promise<AccountSnapshot> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const snapshot = await accounts.snapshot();
    if (predicate(snapshot)) return snapshot;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Account operation did not reach the expected state');
}

test('account snapshots derive real identity fields and never return credential values', async t => {
  const { accounts, agentDir } = await fixture(t);
  assert.deepEqual((await accounts.snapshot()).identity, { kind: 'signed_out' });
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ 'openai-codex': credential }));
  const snapshot = await accounts.snapshot();
  assert.deepEqual(snapshot.identity, { kind: 'signed_in', email: 'rita.example@example.test', plan: 'Pro', expiresAt: credential.expires });
  assert.ok(!JSON.stringify(snapshot).includes(secretAccess));
  assert.ok(!JSON.stringify(snapshot).includes(credential.refresh));
  await accounts.logout();
  assert.deepEqual((await accounts.snapshot()).identity, { kind: 'signed_out' });
});

test('account metadata does not execute API-key commands or invent missing email and plan data', async t => {
  const { accounts, agentDir, root } = await fixture(t);
  const marker = join(root, 'command-executed');
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: `!touch '${marker}'` } }));
  const provider = await accounts.snapshot();
  assert.equal(provider.identity.kind, 'provider');
  await assert.rejects(access(marker), (cause: unknown) => (cause as NodeJS.ErrnoException).code === 'ENOENT');
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ 'openai-codex': { ...credential, access: 'opaque-access-value' } }));
  const snapshot = await accounts.snapshot();
  assert.deepEqual(snapshot.identity, { kind: 'signed_in', email: null, plan: null, expiresAt: credential.expires });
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
  assert.equal(started.identity.kind, 'signed_out');
  const pending = await until(accounts, snapshot => snapshot.login.phase === 'pending' && snapshot.login.prompt !== null);
  assert(pending.login.phase === 'pending' && pending.login.prompt);
  assert.deepEqual(pending.login.challenge, { kind: 'url', url: 'https://auth.example.test/authorize' });
  await assert.rejects(accounts.respond(pending.login.id, 'stale-prompt', 'code'), (cause: unknown) => cause instanceof HttpError && cause.statusCode === 409);
  await accounts.respond(pending.login.id, pending.login.prompt.id, 'local-test-code');
  const completed = await until(accounts, snapshot => snapshot.login.phase === 'completed');
  assert.equal(completed.identity.kind, 'signed_in');
  assert.ok(!JSON.stringify(completed).includes('secret-refresh-value'));
  assert.equal((await accounts.logout()).identity.kind, 'signed_out');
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
  assert.equal(cancelled.identity.kind, 'signed_out');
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
  assert.equal(retry.identity.kind, 'signed_out');
});
