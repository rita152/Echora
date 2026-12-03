import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DriverRegistry } from '../src/drivers/registry.js';
import { registerDefaultDrivers } from '../src/drivers/index.js';
import type { HarnessDescriptor, HarnessLoginResponse } from '../src/domain.js';
import { extractCliVersion, HarnessRegistry } from '../src/harness-registry.js';
import { createServer } from '../src/server.js';
import {
  createOfflineHarnessRegistry,
  createOfflineMockProbe,
  createOfflineTestEnv,
} from './fixtures/isolated-server.js';

async function makeDummyExe(filePath: string): Promise<void> {
  await mkdir(join(filePath, '..'), { recursive: true });
  await writeFile(filePath, '#!/bin/sh\necho ok\n', 'utf8');
  await chmod(filePath, 0o755);
}

test('extractCliVersion parses semver across codex, claude, and agy outputs', () => {
  assert.equal(extractCliVersion('codex-cli 0.173.0\n'), '0.173.0');
  assert.equal(extractCliVersion('2.1.328 (Claude Code)\n'), '2.1.328');
  assert.equal(extractCliVersion('1.5.22\n'), '1.5.22');
  assert.equal(extractCliVersion('no version here'), null);
});

test('HarnessRegistry probes NVM, Homebrew, local dirs, custom paths, and offline auth without touching user configs', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-harness-reg-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const agentDir = join(root, 'agent');
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'test' } }));

  // Create two NVM node versions to verify descending semver selection
  const nvm20Bin = join(home, '.nvm', 'versions', 'node', 'v20.19.5', 'bin');
  const nvm24Bin = join(home, '.nvm', 'versions', 'node', 'v24.12.0', 'bin');
  const claudeLocalBin = join(home, '.claude', 'local', 'node_modules', '.bin');
  const agyBin = join(home, '.gemini', 'antigravity', 'bin');
  const customBin = join(root, 'custom', 'codex-custom');

  await makeDummyExe(join(nvm20Bin, 'codex'));
  await makeDummyExe(join(nvm24Bin, 'codex'));
  await makeDummyExe(join(claudeLocalBin, 'claude'));
  await makeDummyExe(join(agyBin, 'agy'));
  await makeDummyExe(customBin);

  // Offline auth fixture inside temp home (never ~/.codex or ~/.claude)
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'dummy' } }));

  const seenCalls: Array<{ bin: string; pathEnv: string }> = [];
  const registry = new HarnessRegistry({
    agentDir,
    homedir: home,
    env: { PATH: '/usr/bin:/bin' },
    execPath: join(nvm24Bin, 'node'),
    systemBinDirs: [],
    execVersion: async (executablePath, augmentedPath) => {
      seenCalls.push({ bin: executablePath, pathEnv: augmentedPath });
      if (executablePath.endsWith('codex') || executablePath === customBin) {
        return { stdout: 'codex-cli 0.173.0\n', stderr: '' };
      }
      if (executablePath.endsWith('claude')) {
        return { stdout: '2.1.328 (Claude Code)\n', stderr: '' };
      }
      if (executablePath.endsWith('agy')) {
        return { stdout: '1.5.22\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });

  const list = await registry.list();
  assert.deepEqual(list.map(h => h.id), ['pi', 'codex', 'claude-code', 'antigravity']);

  const pi = list.find(h => h.id === 'pi')!;
  assert.equal(pi.installed, true);
  assert.equal(pi.authStatus, 'authenticated');
  assert.ok(pi.version);

  const codex = list.find(h => h.id === 'codex')!;
  assert.equal(codex.installed, true);
  assert.equal(codex.version, '0.173.0');
  assert.equal(codex.executablePath, join(nvm24Bin, 'codex'));
  assert.equal(codex.authStatus, 'authenticated');
  assert.equal(codex.capabilities.interactiveApprovals, true);

  const codexCall = seenCalls.find(c => c.bin === join(nvm24Bin, 'codex'))!;
  assert.ok(codexCall.pathEnv.split(delimiter).includes(nvm24Bin));

  const claude = list.find(h => h.id === 'claude-code')!;
  assert.equal(claude.installed, true);
  assert.equal(claude.version, '2.1.328');
  assert.equal(claude.executablePath, join(claudeLocalBin, 'claude'));
  assert.equal(claude.authStatus, 'unknown');

  const agy = list.find(h => h.id === 'antigravity')!;
  assert.equal(agy.installed, true);
  assert.equal(agy.version, '1.5.22');
  assert.equal(agy.executablePath, join(agyBin, 'agy'));
  assert.equal(agy.capabilities.embeddedResources, true);

  // Explicit custom executable override
  const checkedCustom = await registry.check('codex', { executablePath: customBin });
  assert.equal(checkedCustom.installed, true);
  assert.equal(checkedCustom.executablePath, customBin);

  // Missing custom executable reports unavailable
  const checkedMissing = await registry.check('codex', { executablePath: join(root, 'does-not-exist') });
  assert.equal(checkedMissing.installed, false);
  assert.equal(checkedMissing.authStatus, 'unavailable');
  assert.equal(checkedMissing.executablePath, null);
});

test('HarnessRegistry delegates to DriverRegistry.registerProbe and missing CLI yields unavailable', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-harness-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const driverRegistry = new DriverRegistry();
  driverRegistry.registerProbe('antigravity', async () => ({
    id: 'antigravity',
    displayName: 'Antigravity',
    installed: true,
    version: '9.9.9',
    executablePath: '/custom/agy',
    authStatus: 'authenticated',
    capabilities: {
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
    healthMessage: 'custom probe ok',
    checkedAt: '2026-12-02T00:00:00.000Z',
  }));

  const emptyHome = join(root, 'empty-home');
  const registry = new HarnessRegistry({
    agentDir: root,
    homedir: emptyHome,
    env: createOfflineTestEnv(emptyHome),
    execPath: join(root, 'bin', 'node'),
    systemBinDirs: [],
    driverRegistry,
    execVersion: async () => {
      throw new Error('should not execute missing binaries');
    },
  });

  const agy = await registry.check('antigravity');
  assert.equal(agy.version, '9.9.9');
  assert.equal(agy.authStatus, 'authenticated');
  assert.equal(agy.healthMessage, 'custom probe ok');

  const missingCodex = await registry.check('codex', { executablePath: join(root, 'missing-codex') });
  assert.equal(missingCodex.installed, false);
  assert.equal(missingCodex.authStatus, 'unavailable');
  assert.equal(missingCodex.version, null);
});

test('GET /harnesses and POST /harnesses/:id/check HTTP endpoints enforce validation and device checks', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-harness-http-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  await mkdir(agentDir, { recursive: true });
  const token = 'harness-http-test-token-at-least-32-chars';
  const headers = { authorization: `Bearer ${token}` };

  const testHome = join(root, 'home');
  await mkdir(testHome, { recursive: true });
  const customRegistry = createOfflineHarnessRegistry(agentDir, testHome);

  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: testHome,
    env: createOfflineTestEnv(testHome),
    harnessRegistry: customRegistry,
  });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const listRes = await server.app.inject({ method: 'GET', url: '/harnesses', headers });
  assert.equal(listRes.statusCode, 200, listRes.body);
  const harnesses = listRes.json<Array<{ id: string }>>();
  assert.deepEqual(harnesses.map(h => h.id), ['pi', 'codex', 'claude-code', 'antigravity']);

  assert.equal((await server.app.inject({
    method: 'GET',
    url: '/harnesses?deviceId=other-device',
    headers,
  })).statusCode, 403);

  assert.equal((await server.app.inject({
    method: 'POST',
    url: '/harnesses/unknown-harness/check',
    headers,
    payload: {},
  })).statusCode, 400);

  assert.equal((await server.app.inject({
    method: 'POST',
    url: '/harnesses/codex/check',
    headers,
    payload: { extra: true },
  })).statusCode, 400);

  const checkRes = await server.app.inject({
    method: 'POST',
    url: '/harnesses/pi/check',
    headers,
    payload: {},
  });
  assert.equal(checkRes.statusCode, 200, checkRes.body);
  assert.equal(checkRes.json<{ id: string; installed: boolean }>().id, 'pi');
  assert.equal(checkRes.json<{ installed: boolean }>().installed, true);
});

test('HarnessRegistry skips 0o755 directories matching binary names and still resolves symlinks to regular files', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-harness-dir-skip-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const firstDir = join(root, 'first');
  const secondDir = join(root, 'second');
  const targetDir = join(root, 'targets');
  const shadowingDir = join(firstDir, 'codex');
  await mkdir(shadowingDir, { recursive: true });
  await chmod(shadowingDir, 0o755);

  const realCodex = join(secondDir, 'codex');
  await makeDummyExe(realCodex);

  const realClaudeTarget = join(targetDir, 'claude-real');
  await makeDummyExe(realClaudeTarget);
  await symlink(realClaudeTarget, join(firstDir, 'claude'));

  const seenBins: string[] = [];
  const registry = new HarnessRegistry({
    agentDir: join(root, 'agent'),
    homedir: join(root, 'empty-home'),
    env: { PATH: `${firstDir}${delimiter}${secondDir}` },
    execPath: join(root, 'nonexistent', 'node'),
    systemBinDirs: [],
    execVersion: async (executablePath) => {
      seenBins.push(executablePath);
      if (executablePath === realCodex) return { stdout: 'codex-cli 0.173.0\n', stderr: '' };
      if (executablePath === join(firstDir, 'claude')) return { stdout: '2.1.328 (Claude Code)\n', stderr: '' };
      throw new Error(`Unexpected executable: ${executablePath}`);
    },
  });

  const codex = await registry.check('codex');
  assert.equal(codex.installed, true);
  assert.equal(codex.executablePath, realCodex);
  assert.equal(codex.version, '0.173.0');
  assert.equal(codex.healthMessage, null);

  const claude = await registry.check('claude-code');
  assert.equal(claude.installed, true);
  assert.equal(claude.executablePath, join(firstDir, 'claude'));
  assert.equal(claude.version, '2.1.328');

  // Directory alone in PATH or passed explicitly must report not installed
  const dirOnlyRegistry = new HarnessRegistry({
    agentDir: join(root, 'agent'),
    homedir: join(root, 'empty-home'),
    env: { PATH: firstDir },
    execPath: join(root, 'nonexistent', 'node'),
    systemBinDirs: [],
    execVersion: async (bin) => {
      throw new Error(`Should not execute directory ${bin}`);
    },
  });
  const missingCodex = await dirOnlyRegistry.check('codex');
  assert.equal(missingCodex.installed, false);
  assert.equal(missingCodex.executablePath, null);
  assert.equal(missingCodex.authStatus, 'unavailable');

  const explicitDirCodex = await dirOnlyRegistry.check('codex', { executablePath: shadowingDir });
  assert.equal(explicitDirCodex.installed, false);
  assert.equal(explicitDirCodex.executablePath, null);
  assert.deepEqual(seenBins, [realCodex, join(firstDir, 'claude')]);
});

test('registerDefaultDrivers wires all 4 drivers/probes and exposes /harnesses/:id/{login,logout,rate-limits} offline', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-harness-m6-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);

  // Verify registerDefaultDrivers registers all 4 engines cleanly with isolated HOME/PATH
  const defaultReg = registerDefaultDrivers(new DriverRegistry(), {
    homedir: home,
    env: { PATH: '', HOME: home, ECHORA_OFFLINE_PROBE_ONLY: '1' },
  });
  assert.deepEqual(defaultReg.registeredHarnesses().sort(), ['antigravity', 'claude-code', 'codex', 'pi']);

  // Build isolated fake probes for HTTP endpoints (/login, /logout, /rate-limits)
  const offlineEnv = createOfflineTestEnv(home);
  const driverRegistry = new DriverRegistry();
  registerDefaultDrivers(driverRegistry, {
    homedir: home,
    env: offlineEnv,
    antigravity: {
      probeOptions: {
        homedir: home,
        env: offlineEnv,
        systemBinDirs: [],
        execPath: join(root, 'nonexistent', 'node'),
      },
    },
  });
  driverRegistry.registerProbe('antigravity', createOfflineMockProbe('antigravity'));
  driverRegistry.registerProbe('codex', async () => ({
    id: 'codex',
    displayName: 'Codex',
    installed: true,
    version: '0.173.0',
    executablePath: join(root, 'bin', 'codex'),
    authStatus: 'authenticated',
    capabilities: {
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
    healthMessage: null,
    checkedAt: new Date().toISOString(),
    account: { email: 'codex@example.com', planType: 'pro', authMethod: 'chatgpt' },
    rateLimits: {
      limitId: 'codex',
      limitName: 'Codex',
      primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: null },
      planType: 'pro',
    },
  }));
  driverRegistry.registerProbe('claude-code', async () => ({
    id: 'claude-code',
    displayName: 'Claude Code',
    installed: true,
    version: '2.1.328',
    executablePath: join(root, 'bin', 'claude'),
    authStatus: 'unauthenticated',
    capabilities: {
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
    healthMessage: 'Not logged in',
    checkedAt: new Date().toISOString(),
    account: null,
    rateLimits: null,
  }));

  const token = 'harness-m6-test-token-32-chars-minimum';
  const headers = { authorization: `Bearer ${token}` };
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: home,
    env: offlineEnv,
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  // GET /harnesses attaches loginGuide + account + rateLimits
  const listRes = await server.app.inject({ method: 'GET', url: '/harnesses', headers });
  assert.equal(listRes.statusCode, 200);
  const descriptors = listRes.json<HarnessDescriptor[]>();
  const codexDesc = descriptors.find((d) => d.id === 'codex');
  assert.equal(codexDesc?.account?.email, 'codex@example.com');
  assert.equal(codexDesc?.rateLimits?.primary?.usedPercent, 18);
  assert.ok(codexDesc?.loginGuide?.methods.some((m) => m.id === 'device_code'));

  // POST /harnesses/:id/login returns CLI login guidance without extracting tokens
  const codexLogin = await server.app.inject({
    method: 'POST',
    url: '/harnesses/codex/login',
    headers,
    payload: { method: 'device_code' },
  });
  assert.equal(codexLogin.statusCode, 200);
  const codexLoginBody = codexLogin.json<HarnessLoginResponse>();
  assert.equal(codexLoginBody.status, 'started');
  assert.equal(codexLoginBody.command, 'codex login --device-auth');

  const claudeLogin = await server.app.inject({
    method: 'POST',
    url: '/harnesses/claude-code/login',
    headers,
    payload: {},
  });
  assert.equal(claudeLogin.statusCode, 200);
  assert.equal(claudeLogin.json<HarnessLoginResponse>().command, 'claude auth login');

  // POST /harnesses/:id/logout & GET /harnesses/:id/rate-limits
  const logoutRes = await server.app.inject({
    method: 'POST',
    url: '/harnesses/codex/logout',
    headers,
    payload: {},
  });
  assert.equal(logoutRes.statusCode, 200);
  assert.equal(logoutRes.json<{ ok: boolean; command: string | null }>().ok, true);

  const limitsRes = await server.app.inject({
    method: 'GET',
    url: '/harnesses/codex/rate-limits',
    headers,
  });
  assert.equal(limitsRes.statusCode, 200);
  assert.equal(limitsRes.json<{ rateLimits: { primary: { usedPercent: number } } }>().rateLimits.primary.usedPercent, 18);

  const claudeLimits = await server.app.inject({
    method: 'GET',
    url: '/harnesses/claude-code/rate-limits',
    headers,
  });
  assert.equal(claudeLimits.statusCode, 200);
  assert.equal(claudeLimits.json<{ rateLimits: unknown }>().rateLimits, null);

  // Boundary validation
  assert.equal((await server.app.inject({
    method: 'GET',
    url: '/harnesses/codex/rate-limits?deviceId=other-device',
    headers,
  })).statusCode, 403);
  assert.equal((await server.app.inject({
    method: 'POST',
    url: '/harnesses/invalid/login',
    headers,
    payload: {},
  })).statusCode, 400);
});
