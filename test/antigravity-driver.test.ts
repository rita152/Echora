import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  DriverExitError,
  DriverTaskInterruptedError,
  type DriverCallbacks,
  type DriverEventPayload,
  type DriverSessionConfig,
} from '../src/agent-driver.js';
import { ConversationProjector, promptWithReferences } from '../src/conversation.js';
import type { SessionRecord, SlashCommandCatalog, TaskRecord } from '../src/domain.js';
import {
  AcpTurnTracker,
  AcpUsageTracker,
  AntigravitySessionDriver,
  buildAcpMcpServers,
  buildAgySearchDirectories,
  createAntigravityHarnessProbe,
  formatUnifiedDiff,
  inspectAntigravityAuth,
  mapPromptToAcpBlocks,
  registerAntigravityDriver,
  type AntigravityDriverOptions,
} from '../src/drivers/antigravity/index.js';
import { DriverRegistry } from '../src/drivers/registry.js';
import { HttpError } from '../src/errors.js';
import {
  createOfflineHarnessRegistry,
  createOfflineMockProbe,
  createOfflineTestEnv,
} from './fixtures/isolated-server.js';
import { createServer } from '../src/server.js';
import { createIsolatedE2eEnv } from './fixtures/e2e-fake-clis/env.js';
import { installFakeCliBinaries } from './fixtures/e2e-fake-clis/fake-bin.js';

const execFileAsync = promisify(execFile);
const mockAgyPath = fileURLToPath(new URL('./fixtures/mock-agy-acp.ts', import.meta.url));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: overrides.id ?? 'task-1',
    sessionId: overrides.sessionId ?? 'sess-1',
    clientId: overrides.clientId ?? 'desktop',
    kind: overrides.kind ?? 'prompt',
    text: overrides.text ?? 'Hello Antigravity',
    status: overrides.status ?? 'running',
    error: overrides.error ?? null,
    createdAt: overrides.createdAt ?? new Date().toISOString(),
    finishedAt: overrides.finishedAt ?? null,
  };
}

function makeConfig(cwd: string, sessionDir: string, agentDir: string, overrides: Partial<DriverSessionConfig> = {}): DriverSessionConfig {
  return {
    sessionId: overrides.sessionId ?? 'sess-1',
    sessionKind: overrides.sessionKind ?? 'orchestrator',
    harness: 'antigravity',
    hasHistory: overrides.hasHistory ?? false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: overrides.externalSessionId ?? null,
    harnessConfig: overrides.harnessConfig ?? null,
    agentDir,
    enableScheduleTool: overrides.enableScheduleTool ?? true,
    enableWorktreeWorkerTool: overrides.enableWorktreeWorkerTool ?? true,
    mcpBridge: overrides.mcpBridge,
    model: overrides.model ?? null,
    thinkingLevel: overrides.thinkingLevel,
  };
}

async function createAgyShim(binDir: string, extraEnv: Record<string, string> = {}): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const shimPath = join(binDir, 'agy');
  const envExports = Object.entries(extraEnv)
    .map(([k, v]) => `export ${k}=${JSON.stringify(v)}`)
    .join('\n');
  const script = `#!/bin/sh
${envExports}
exec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(tsxLoader)} ${JSON.stringify(mockAgyPath)} "$@"
`;
  await writeFile(shimPath, script, 'utf8');
  await chmod(shimPath, 0o755);
  return shimPath;
}

async function waitUntil<T>(fn: () => T | undefined, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await delay(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('acp-mapper unit tests: prompt blocks, embedded resources, fallback, unified diff, and MCP configs', () => {
  const cwd = '/tmp/mock-workspace';
  const stored = promptWithReferences('Inspect these files', [
    {
      path: 'src/app.ts',
      content: 'export const x = 1;\n',
      kind: 'text',
      lineStart: 1,
      lineEnd: 1,
      language: 'typescript',
    },
    {
      path: 'assets/pic.png',
      content: 'ZmFrZS1wbmc=',
      kind: 'image',
      mimeType: 'image/png',
    },
  ]);

  const embeddedBlocks = mapPromptToAcpBlocks(
    { kind: 'prompt', text: stored },
    [{ type: 'image', data: 'dGFzay1pbWc=', mimeType: 'image/webp' }],
    { image: true, embeddedContext: true },
    cwd,
  );
  assert.equal(embeddedBlocks[0]?.type, 'text');
  assert.equal(embeddedBlocks[1]?.type, 'resource');
  if (embeddedBlocks[1]?.type === 'resource') {
    assert.ok(embeddedBlocks[1].resource.uri.startsWith('file:///tmp/mock-workspace/src/app.ts#L1'));
    assert.equal(embeddedBlocks[1].resource.mimeType, 'text/typescript');
    assert.equal((embeddedBlocks[1].resource as { text: string }).text, 'export const x = 1;\n');
  }
  assert.equal(embeddedBlocks[2]?.type, 'image');
  assert.equal(embeddedBlocks[3]?.type, 'image');

  const fallbackBlocks = mapPromptToAcpBlocks(
    { kind: 'prompt', text: stored },
    [],
    { image: false, embeddedContext: false },
    cwd,
  );
  assert.ok(fallbackBlocks.some(b => b.type === 'resource_link'));
  assert.ok(fallbackBlocks.some(b => b.type === 'text' && b.text.includes('<reference')));
  assert.ok(fallbackBlocks.some(b => b.type === 'text' && b.text.includes('[Image reference:')));

  const compactBlocks = mapPromptToAcpBlocks({ kind: 'compact', text: 'keep decisions' });
  assert.deepEqual(compactBlocks, [{ type: 'text', text: '/compact keep decisions' }]);

  const continueBlocks = mapPromptToAcpBlocks({ kind: 'continue', text: '   ' });
  assert.equal(continueBlocks[0]?.type, 'text');
  assert.ok((continueBlocks[0] as { text: string }).text.length > 0);

  const patch = formatUnifiedDiff({
    path: '/tmp/mock-workspace/a.ts',
    oldText: 'line1\nline2\nline3\n',
    newText: 'line1\nline2_edited\nline3\nline4\n',
  });
  assert.ok(patch.includes('--- a/tmp/mock-workspace/a.ts'));
  assert.ok(patch.includes('+++ b/tmp/mock-workspace/a.ts'));
  assert.ok(patch.includes('-line2'));
  assert.ok(patch.includes('+line2_edited'));
  assert.ok(patch.includes('+line4'));

  const httpMcp = buildAcpMcpServers(
    {
      url: 'http://127.0.0.1:4321/mcp/host',
      token: 'secret-token',
      expiresAt: '2026-12-03T00:00:00Z',
      stdioCommand: 'node',
      stdioArgs: ['cli.js', 'mcp-host'],
      stdioEnv: { ECHORA_MCP_URL: 'http://127.0.0.1:4321/mcp/host' },
    },
    { http: true, sse: false },
  );
  assert.equal(httpMcp.length, 1);
  assert.deepEqual(httpMcp[0], {
    type: 'http',
    name: 'echora_host',
    url: 'http://127.0.0.1:4321/mcp/host',
    headers: [{ name: 'Authorization', value: 'Bearer secret-token' }],
  });

  const stdioMcp = buildAcpMcpServers(
    {
      url: 'http://127.0.0.1:4321/mcp/host',
      token: 'secret-token',
      expiresAt: '2026-12-03T00:00:00Z',
      stdioCommand: 'node',
      stdioArgs: ['cli.js', 'mcp-host'],
      stdioEnv: { ECHORA_MCP_URL: 'http://127.0.0.1:4321/mcp/host', ECHORA_MCP_TOKEN: 'secret-token' },
    },
    { http: false, sse: false },
  );
  assert.equal(stdioMcp.length, 1);
  assert.equal('type' in stdioMcp[0]!, false);
  assert.deepEqual(stdioMcp[0], {
    name: 'echora_host',
    command: 'node',
    args: ['cli.js', 'mcp-host'],
    env: [
      { name: 'ECHORA_MCP_URL', value: 'http://127.0.0.1:4321/mcp/host' },
      { name: 'ECHORA_MCP_TOKEN', value: 'secret-token' },
    ],
  });
});

test('AcpUsageTracker computes incremental deltas across cumulative, dual-reported, and turn-scoped updates', () => {
  const tracker = new AcpUsageTracker();

  // Simulated session/load replay before any active turn -> sets high-water without emitting usage
  tracker.recordUsageUpdate({
    used: 140,
    size: 1_000_000,
    cost: { amount: 0.002, currency: 'USD' },
    _meta: { cumulative: true, usage: { inputTokens: 100, outputTokens: 40, cachedReadTokens: 10 } },
  });
  assert.equal(tracker.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' }), null);

  // Turn 1: cumulative update + matching PromptResponse.usage -> should emit ONLY delta (150 in, 60 out, 0.003 cost)
  tracker.beginTurn('t-1');
  tracker.recordUsageUpdate({
    used: 350,
    size: 1_000_000,
    cost: { amount: 0.005, currency: 'USD' },
    _meta: { cumulative: true, usage: { inputTokens: 250, outputTokens: 100, cachedReadTokens: 20 } },
  });
  tracker.recordPromptResponseUsage({
    inputTokens: 250,
    outputTokens: 100,
    cachedReadTokens: 20,
    cachedWriteTokens: 0,
    totalTokens: 370,
  });
  const u1 = tracker.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' })!;
  assert.ok(u1);
  assert.equal(u1.usage.input, 150);
  assert.equal(u1.usage.output, 60);
  assert.equal(u1.usage.cacheRead, 10);
  assert.ok(Math.abs(u1.usage.cost.total - 0.003) < 1e-9);

  // Turn 2: explicit turn-scoped usage
  tracker.beginTurn('t-2');
  tracker.recordUsageUpdate({
    used: 80,
    size: 1_000_000,
    cost: { amount: 0.001, currency: 'USD' },
    _meta: { cumulative: false, usage: { inputTokens: 50, outputTokens: 30 } },
  });
  const u2 = tracker.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' })!;
  assert.equal(u2.usage.input, 50);
  assert.equal(u2.usage.output, 30);
  assert.equal(u2.usage.cost.total, 0.001);
});

test('AcpTurnTracker handles terminal initial tool_call, unseen tool_call_update, diffs, subagent parentToolCallId, and plan updates', () => {
  const tracker = new AcpTurnTracker();
  const events: DriverEventPayload[] = [];
  const projector = new ConversationProjector();
  let eventId = 1;

  const emit = (ev: DriverEventPayload) => {
    events.push(ev);
    if (ev.type === 'normalized') {
      projector.apply({
        id: eventId++,
        sessionId: 's1',
        taskId: 't1',
        type: ev.eventType,
        data: ev.data,
        createdAt: new Date().toISOString(),
      });
    }
  };
  const usageTracker = new AcpUsageTracker();

  tracker.handleNotification(
    {
      sessionId: 'agy-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-imm',
        title: 'Immediate Edit',
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'old\n', newText: 'new\n' }],
        _meta: { parentToolCallId: 'tc-parent' },
      },
    },
    { emit, usageTracker },
  );
  tracker.handleNotification(
    {
      sessionId: 'agy-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-unseen',
        title: 'Late tool',
        kind: 'execute',
        status: 'completed',
        rawOutput: 'done',
      },
    },
    { emit, usageTracker },
  );
  tracker.handleNotification(
    {
      sessionId: 'agy-1',
      update: {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'markdown',
          planId: 'md-plan',
          content: '- [x] Step A\n- [/] Step B\n- [ ] Step C\n',
        },
      },
    },
    { emit, usageTracker },
  );

  const normalizedTypes = events
    .filter((e): e is Extract<DriverEventPayload, { type: 'normalized' }> => e.type === 'normalized')
    .map(e => e.eventType);
  assert.deepEqual(normalizedTypes, [
    'agent.tool_execution_start',
    'agent.tool_execution_end',
    'agent.tool_execution_start',
    'agent.tool_execution_end',
    'agent.plan_updated',
  ]);

  const view = projector.view();
  const tools = view.entries.filter(e => e.kind === 'tool');
  assert.equal(tools.length, 2);
  assert.equal(tools[0]?.status, 'completed');
  assert.equal(tools[0]?.parentToolCallId, 'tc-parent');
  assert.ok(tools[0]?.patch?.includes('-old'));
  assert.ok(tools[0]?.patch?.includes('+new'));
  assert.equal(tools[1]?.status, 'completed');
  assert.equal(tools[1]?.category, 'command');

  const plan = view.entries.find(e => e.kind === 'plan');
  assert.ok(plan && plan.kind === 'plan');
  assert.equal(plan.steps.length, 3);
  assert.deepEqual(plan.steps.map(s => s.status), ['completed', 'in_progress', 'pending']);
});

test('inspectAntigravityAuth and AntigravityHarnessProbe recognize OAuth, API Key, ADC, Vertex, and Unauthenticated offline', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Unauthenticated empty home
  const emptyHome = join(root, 'empty-home');
  await mkdir(emptyHome, { recursive: true });
  const unauth = await inspectAntigravityAuth({ homedir: emptyHome, env: {} });
  assert.equal(unauth.authStatus, 'unauthenticated');
  assert.equal(unauth.authMethod, 'unauthenticated');

  // 2. Vertex AI
  const vertex = await inspectAntigravityAuth({
    homedir: emptyHome,
    env: { GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_CLOUD_PROJECT: 'proj-1' },
  });
  assert.equal(vertex.authStatus, 'authenticated');
  assert.equal(vertex.authMethod, 'vertex');

  // 3. API Key via env and via ~/.gemini/.env (ensuring secret value is NOT leaked in detail)
  const apiEnv = await inspectAntigravityAuth({
    homedir: emptyHome,
    env: { GEMINI_API_KEY: 'super-secret-value-never-leak' },
  });
  assert.equal(apiEnv.authStatus, 'authenticated');
  assert.equal(apiEnv.authMethod, 'api-key');
  assert.equal(apiEnv.detail.includes('super-secret-value'), false);

  const dotEnvHome = join(root, 'dotenv-home');
  await mkdir(join(dotEnvHome, '.gemini'), { recursive: true });
  await writeFile(join(dotEnvHome, '.gemini', '.env'), 'GEMINI_API_KEY=dot-env-secret-key\n', 'utf8');
  const apiDotEnv = await inspectAntigravityAuth({ homedir: dotEnvHome, env: {} });
  assert.equal(apiDotEnv.authStatus, 'authenticated');
  assert.equal(apiDotEnv.authMethod, 'api-key');
  assert.equal(apiDotEnv.detail.includes('dot-env-secret-key'), false);

  // 4. Google OAuth via ~/.gemini/google_accounts.json + oauth_creds.json
  const oauthHome = join(root, 'oauth-home');
  await mkdir(join(oauthHome, '.gemini'), { recursive: true });
  await writeFile(join(oauthHome, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'user@example.com' }));
  await writeFile(join(oauthHome, '.gemini', 'oauth_creds.json'), JSON.stringify({ refresh_token: 'secret-token' }));
  const oauth = await inspectAntigravityAuth({ homedir: oauthHome, env: {} });
  assert.equal(oauth.authStatus, 'authenticated');
  assert.equal(oauth.authMethod, 'google-oauth');
  assert.equal(oauth.detail.includes('secret-token'), false);

  // 5. ADC via GOOGLE_APPLICATION_CREDENTIALS and ~/.config/gcloud
  const adcFile = join(root, 'adc.json');
  await writeFile(adcFile, '{"type":"authorized_user"}', 'utf8');
  const adcEnv = await inspectAntigravityAuth({
    homedir: emptyHome,
    env: { GOOGLE_APPLICATION_CREDENTIALS: adcFile },
  });
  assert.equal(adcEnv.authStatus, 'authenticated');
  assert.equal(adcEnv.authMethod, 'adc');

  const gcloudHome = join(root, 'gcloud-home');
  await mkdir(join(gcloudHome, '.config', 'gcloud'), { recursive: true });
  await writeFile(join(gcloudHome, '.config', 'gcloud', 'application_default_credentials.json'), '{"type":"adc"}');
  const adcGcloud = await inspectAntigravityAuth({ homedir: gcloudHome, env: {} });
  assert.equal(adcGcloud.authStatus, 'authenticated');
  assert.equal(adcGcloud.authMethod, 'adc');

  // 6. Full HarnessRegistry integration with executable agy shim
  const binDir = join(root, 'bin');
  const agyShim = await createAgyShim(binDir);
  const driverRegistry = new DriverRegistry();
  driverRegistry.registerProbe('antigravity', createAntigravityHarnessProbe({
    homedir: oauthHome,
    env: { PATH: binDir },
    systemBinDirs: [],
  }));

  const harnessRegistry = createOfflineHarnessRegistry(join(root, 'agent'), oauthHome, driverRegistry);
  const descriptor = await harnessRegistry.check('antigravity');
  assert.equal(descriptor.id, 'antigravity');
  assert.equal(descriptor.installed, true);
  assert.equal(descriptor.version, '1.5.22');
  assert.equal(descriptor.executablePath, agyShim);
  assert.equal(descriptor.authStatus, 'authenticated');
  assert.ok(descriptor.healthMessage?.includes('Google OAuth'));
  assert.equal(descriptor.capabilities.embeddedResources, true);
  assert.equal(descriptor.capabilities.interactiveApprovals, true);

  // Missing custom executable reports unavailable
  const missingProbe = createAntigravityHarnessProbe({
    homedir: emptyHome,
    env: { PATH: '' },
    systemBinDirs: [],
  });
  const missing = await missingProbe({
    customExecutablePath: join(root, 'nonexistent-agy'),
    agentDir: join(root, 'agent'),
  });
  assert.equal(missing.installed, false);
  assert.equal(missing.authStatus, 'unavailable');
});

test('AntigravitySessionDriver lifecycle: spawn shim without --cwd/--model, prompt with image & @ ref, streaming, tools, plans, resume, missing session', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  const agentDir = join(root, 'agent');
  const stateDir = join(root, 'mock-state');
  const logFile = join(root, 'agy-log.jsonl');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const agyShim = await createAgyShim(join(root, 'bin'), {
    ECHORA_MOCK_AGY_STATE_DIR: stateDir,
    ECHORA_MOCK_AGY_LOG_FILE: logFile,
  });

  const events: DriverEventPayload[] = [];
  const exits: Error[] = [];
  const driverOpts: AntigravityDriverOptions = {
    executablePath: agyShim,
    env: { PATH: `${join(root, 'bin')}:/usr/bin:/bin`, HOME: root },
    systemBinDirs: [],
  };

  const driver = new AntigravitySessionDriver(
    {
      onEvent: ev => events.push(ev),
      onExit: err => exits.push(err),
    },
    driverOpts,
  );

  const ready = await driver.initialize(makeConfig(cwd, sessionDir, agentDir));
  assert.ok(ready.externalSessionId?.startsWith('agy_mock_'));
  assert.equal(driver.available, true);
  assert.equal(ready.model?.modelId, 'gemini-3.1-pro');
  assert.equal(ready.thinkingLevel, 'medium');

  // Verify available_commands_update populated listCommands()
  await delay(30);
  const catalog = await driver.listCommands(cwd);
  assert.ok(catalog?.commands?.some(c => c.invocation === '/compact'));
  assert.ok(catalog?.commands?.some(c => c.invocation === '/review'));

  // Run prompt with broken JSON resilience, plan, tools, image, and @ embedded resource
  const storedPrompt = promptWithReferences(
    'Analyze this [mock:broken-json] [mock:plan] [mock:tools] [mock:multi-msg]',
    [{ path: 'src/index.ts', content: 'console.log("hi");\n', kind: 'text', lineStart: 1, lineEnd: 1 }],
  );
  const res = await driver.run(
    makeTask({ id: 'task-1', text: storedPrompt }),
    [{ type: 'image', data: 'ZmFrZQ==', mimeType: 'image/png' }],
  );
  assert.equal(res.status, 'completed');
  assert.equal(res.error, null);

  const normalized = events
    .filter((e): e is Extract<DriverEventPayload, { type: 'normalized' }> => e.type === 'normalized');
  assert.ok(normalized.some(e => e.eventType === 'agent.message_start'));
  assert.ok(normalized.some(e => e.eventType === 'agent.message_update' && typeof e.data.thinkingDelta === 'string'));
  assert.ok(normalized.some(e => e.eventType === 'agent.message_update' && typeof e.data.textDelta === 'string'));
  assert.ok(normalized.some(e => e.eventType === 'agent.message_end' && e.data.role === 'assistant'));
  assert.ok(normalized.some(e => e.eventType === 'agent.plan_updated'));
  assert.ok(normalized.some(e => e.eventType === 'agent.tool_execution_start' && e.data.parentToolCallId === 'tc_parent_1'));
  assert.ok(normalized.some(e => e.eventType === 'agent.tool_execution_end' && typeof e.data.patch === 'string'));

  const usageEvent = events.find((e): e is Extract<DriverEventPayload, { type: 'session_usage' }> => e.type === 'session_usage');
  assert.ok(usageEvent);
  assert.equal(usageEvent.usage.input, 100);
  assert.equal(usageEvent.usage.output, 40);

  // Verify spawned argv did NOT include --cwd or --model
  const logLines = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  const spawnLog = logLines.find(l => l.type === 'spawn')!;
  assert.deepEqual(spawnLog.argv, ['acp', '--process-per-session']);
  const promptLog = logLines.find(l => l.type === 'session/prompt')!;
  const blocks = promptLog.promptBlocks as Array<{ type: string }>;
  assert.ok(blocks.some(b => b.type === 'text'));
  assert.ok(blocks.some(b => b.type === 'resource'));
  assert.ok(blocks.some(b => b.type === 'image'));

  // Deliberate close should NOT fire onExit
  await driver.close();
  assert.equal(driver.available, false);
  assert.equal(exits.length, 0);

  // Resume by externalSessionId in a fresh driver instance (history replay suppressed, usage baseline preserved)
  const resumeEvents: DriverEventPayload[] = [];
  const driver2 = new AntigravitySessionDriver(
    { onEvent: ev => resumeEvents.push(ev), onExit: () => {} },
    driverOpts,
  );
  const ready2 = await driver2.initialize(
    makeConfig(cwd, sessionDir, agentDir, { externalSessionId: ready.externalSessionId, hasHistory: true }),
  );
  assert.equal(ready2.externalSessionId, ready.externalSessionId);
  await delay(30);
  // Historical message replay should NOT pollute resumeEvents
  assert.equal(
    resumeEvents.some(e => e.type === 'normalized' && e.eventType === 'agent.message_end'),
    false,
  );
  const res2 = await driver2.run(makeTask({ id: 'task-2', text: 'Next turn after resume' }));
  assert.equal(res2.status, 'completed');
  const usage2 = resumeEvents.find((e): e is Extract<DriverEventPayload, { type: 'session_usage' }> => e.type === 'session_usage');
  assert.ok(usage2);
  // Delta over 100/40/10 -> 100/40/10 (not 200/80!)
  assert.equal(usage2.usage.input, 100);
  assert.equal(usage2.usage.output, 40);
  await driver2.close();

  // Missing externalSessionId should fail cleanly with DriverExitError by default
  const driverMissing = new AntigravitySessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    driverOpts,
  );
  await assert.rejects(
    driverMissing.initialize(makeConfig(cwd, sessionDir, agentDir, { externalSessionId: 'nonexistent-conv', hasHistory: true })),
    err => err instanceof DriverExitError && err.message.includes('nonexistent-conv'),
  );

  // With fallbackToNewSessionOnMissing: true, it falls back cleanly to session/new
  const driverFallback = new AntigravitySessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    driverOpts,
  );
  const fallbackReady = await driverFallback.initialize(makeConfig(cwd, sessionDir, agentDir, {
    externalSessionId: 'nonexistent-conv',
    hasHistory: true,
    harnessConfig: { fallbackToNewSessionOnMissing: true },
  }));
  assert.ok(fallbackReady.externalSessionId?.startsWith('agy_mock_'));
  await driverFallback.close();
});

test('AntigravitySessionDriver handles permission allow/allow_session/deny, elicitation form coercion, and 404/409', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-interact-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const events: DriverEventPayload[] = [];
  const driver = new AntigravitySessionDriver(
    { onEvent: ev => events.push(ev), onExit: () => {} },
    {
      spawnCommandOverride: { command: process.execPath, args: ['--import', tsxLoader, mockAgyPath] },
      env: { ...process.env, ECHORA_MOCK_AGY_STATE_DIR: join(root, 'state') },
    },
  );
  await driver.initialize(makeConfig(cwd, sessionDir, agentDir));

  // Unknown interactionId -> 404
  await assert.rejects(
    driver.respondInteraction('unknown-id', { decision: 'allow' }),
    err => err instanceof HttpError && err.statusCode === 404,
  );

  // 1. Permission allow_session
  const runPermPromise = driver.run(makeTask({ id: 't-perm', text: 'Do edit [mock:permission]' }));
  const permReq = await waitUntil(
    () => events.find(
      (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
        e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && e.data.kind === 'approval',
    ),
    'permission interaction_requested',
  );
  assert.equal(permReq.data.filePath, join(cwd, 'config.ts'));
  assert.ok(typeof permReq.data.patch === 'string' && permReq.data.patch.includes('+x=2'));
  const permId = String(permReq.data.interactionId);

  await driver.respondInteraction(permId, { decision: 'allow_session' });
  // Duplicate respond -> 409
  await assert.rejects(
    driver.respondInteraction(permId, { decision: 'deny' }),
    err => err instanceof HttpError && err.statusCode === 409,
  );

  const permResult = await runPermPromise;
  assert.equal(permResult.status, 'completed');
  const permEndText = events
    .filter((e): e is Extract<DriverEventPayload, { type: 'normalized' }> => e.type === 'normalized' && e.eventType === 'agent.message_end')
    .map(e => String(e.data.text))
    .join('\n');
  assert.ok(permEndText.includes('[perm:allow_always]'));

  // 2. Elicitation form with coerced boolean, integer, array, and string
  const runElicitPromise = driver.run(makeTask({ id: 't-elicit', text: 'Ask user [mock:elicitation]' }));
  const elicitReq = await waitUntil(
    () => events.find(
      (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
        e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && e.data.kind === 'elicitation',
    ),
    'elicitation interaction_requested',
  );
  const questions = elicitReq.data.questions as Array<{ id: string }>;
  assert.deepEqual(questions.map(q => q.id), ['environment', 'dryRun', 'retries', 'tags']);

  await driver.respondInteraction(String(elicitReq.data.interactionId), {
    answers: {
      environment: 'prod',
      dryRun: 'false',
      retries: '3',
      tags: ['fast', 'safe'],
    },
  });
  const elicitResult = await runElicitPromise;
  assert.equal(elicitResult.status, 'completed');
  const elicitEndText = events
    .filter((e): e is Extract<DriverEventPayload, { type: 'normalized' }> => e.type === 'normalized' && e.eventType === 'agent.message_end')
    .map(e => String(e.data.text))
    .join('\n');
  assert.ok(elicitEndText.includes('"environment":"prod"'));
  assert.ok(elicitEndText.includes('"dryRun":false'));
  assert.ok(elicitEndText.includes('"retries":3'));
  assert.ok(elicitEndText.includes('"tags":["fast","safe"]'));

  await driver.close();
});

test('AntigravitySessionDriver setModel maps xhigh <-> extra and rolls back on ACP rejection', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const driver = new AntigravitySessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    {
      spawnCommandOverride: { command: process.execPath, args: ['--import', tsxLoader, mockAgyPath] },
      env: { ...process.env, ECHORA_MOCK_AGY_STATE_DIR: join(root, 'state') },
    },
  );
  await driver.initialize(makeConfig(cwd, sessionDir, agentDir));

  // Valid switch including xhigh -> ACP extra -> Echora xhigh
  const updated = await driver.setModel({ provider: 'antigravity', modelId: 'claude-opus-4-6-thinking' }, 'xhigh');
  assert.equal(updated.model?.modelId, 'claude-opus-4-6-thinking');
  assert.equal(updated.thinkingLevel, 'xhigh');
  assert.equal(driver.modelSelection.model?.modelId, 'claude-opus-4-6-thinking');
  assert.equal(driver.modelSelection.thinkingLevel, 'xhigh');

  // Partial failure: model succeeds, thinkingLevel ('unsupported') fails -> MUST roll back both driver & ACP model!
  await assert.rejects(
    driver.setModel({ provider: 'antigravity', modelId: 'gemini-3.0-flash' }, 'unsupported'),
  );
  assert.equal(driver.modelSelection.model?.modelId, 'claude-opus-4-6-thinking');
  assert.equal(driver.modelSelection.thinkingLevel, 'xhigh');

  const snap = await driver.snapshot() as { configOptions: Array<{ id: string; currentValue: string }> };
  assert.equal(snap.configOptions.find(o => o.id === 'model')?.currentValue, 'claude-opus-4-6-thinking');
  assert.equal(snap.configOptions.find(o => o.id === 'thinking_level')?.currentValue, 'extra');

  // Direct model failure -> stays on prior model
  await assert.rejects(
    driver.setModel({ provider: 'antigravity', modelId: 'bad-model' }, 'high'),
  );
  assert.equal(driver.modelSelection.model?.modelId, 'claude-opus-4-6-thinking');
  assert.equal(driver.modelSelection.thinkingLevel, 'xhigh');

  await driver.close();
});

test('AntigravitySessionDriver abort() cancels active turn and abnormal process exit fires onUnavailable before DriverTaskInterruptedError', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-abort-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  // 1. Abort mid-turn
  const driverAbort = new AntigravitySessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    {
      spawnCommandOverride: { command: process.execPath, args: ['--import', tsxLoader, mockAgyPath] },
      env: { ...process.env, ECHORA_MOCK_AGY_STATE_DIR: join(root, 'state1') },
    },
  );
  await driverAbort.initialize(makeConfig(cwd, sessionDir, agentDir));
  const abortRunPromise = driverAbort.run(makeTask({ id: 't-delay', text: 'Wait [mock:delay:5000]' }));
  await delay(60);
  await driverAbort.abort();
  const abortRes = await abortRunPromise;
  assert.equal(abortRes.status, 'aborted');
  await driverAbort.close();

  // 2. Abnormal exit while task is active
  const callOrder: string[] = [];
  const driverCrash = new AntigravitySessionDriver(
    {
      onEvent: () => {},
      onUnavailable: () => callOrder.push('onUnavailable'),
      onExit: () => callOrder.push('onExit'),
    },
    {
      spawnCommandOverride: { command: process.execPath, args: ['--import', tsxLoader, mockAgyPath] },
      env: { ...process.env, ECHORA_MOCK_AGY_STATE_DIR: join(root, 'state2') },
    },
  );
  await driverCrash.initialize(makeConfig(cwd, sessionDir, agentDir));
  await assert.rejects(
    driverCrash.run(makeTask({ id: 't-crash', text: 'Crash now [mock:crash:2]' })),
    err => {
      callOrder.push('runRejected');
      return err instanceof DriverTaskInterruptedError;
    },
  );
  assert.equal(callOrder[0], 'onUnavailable');
  assert.ok(callOrder.indexOf('onUnavailable') < callOrder.indexOf('runRejected'));
  await waitUntil(() => (callOrder.includes('onExit') ? true : undefined), 'onExit callback');
  assert.equal(driverCrash.available, false);
  await driverCrash.close();
});

test('End-to-end Runtime + Store + McpHostBridge HTTP integration with AntigravitySessionDriver', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-e2e-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const stateDir = join(root, 'mock-state');
  const logFile = join(root, 'agy-e2e-log.jsonl');
  await mkdir(cwd, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const agyShim = await createAgyShim(join(root, 'bin'), {
    ECHORA_MOCK_AGY_STATE_DIR: stateDir,
    ECHORA_MOCK_AGY_LOG_FILE: logFile,
  });

  // Start a local loopback fake browser bridge so Echora Host MCP Bridge can serve `browser` tool calls!
  const browserCalls: Array<Record<string, unknown>> = [];
  const bridgeToken = 'browser-bridge-token-32-chars-minimum';
  const bridgeHttp = createHttpServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    browserCalls.push(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, action: body.action, tabs: [{ tabId: 'tab-1', active: true }] }));
  });
  await new Promise<void>(resolve => bridgeHttp.listen(0, '127.0.0.1', resolve));
  const bridgePort = (bridgeHttp.address() as AddressInfo).port;
  await writeFile(join(dataDir, 'browser-bridge.json'), JSON.stringify({
    url: `http://127.0.0.1:${bridgePort}`,
    token: bridgeToken,
    pid: process.pid,
  }));

  const driverRegistry = new DriverRegistry();
  registerAntigravityDriver(driverRegistry, {
    driverOptions: {
      executablePath: agyShim,
      env: { ...process.env, PATH: `${join(root, 'bin')}:/usr/bin:/bin`, HOME: root },
      systemBinDirs: [],
    },
    probeOptions: {
      homedir: root,
      env: { PATH: join(root, 'bin'), GEMINI_API_KEY: 'test-key-present' },
      systemBinDirs: [],
    },
  });

  driverRegistry.registerProbe('codex', createOfflineMockProbe('codex'));
  driverRegistry.registerProbe('claude-code', createOfflineMockProbe('claude-code'));

  const token = 'echora-antigravity-e2e-token-32chars';
  const headers = { authorization: `Bearer ${token}` };
  const serverEnv = createOfflineTestEnv(root, { PATH: join(root, 'bin') });
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: root,
    env: serverEnv,
    driverRegistry,
    harnessRegistry: createOfflineHarnessRegistry(agentDir, root, driverRegistry, { PATH: join(root, 'bin') }),
  });
  await server.app.listen({ host: '127.0.0.1', port: 0 });

  t.after(async () => {
    await server.app.close();
    await new Promise<void>(resolve => bridgeHttp.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  // 1. Check /harnesses exposes Antigravity probe result
  const harnessesRes = await server.app.inject({ method: 'GET', url: '/harnesses', headers });
  assert.equal(harnessesRes.statusCode, 200);
  const agyHarness = harnessesRes.json<Array<{ id: string; installed: boolean; authStatus: string }>>()
    .find(h => h.id === 'antigravity')!;
  assert.equal(agyHarness.installed, true);
  assert.equal(agyHarness.authStatus, 'authenticated');

  // 2. Create Antigravity session
  const createRes = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'antigravity', title: 'Antigravity E2E', thinkingLevel: 'high' },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const session = createRes.json<SessionRecord>();
  assert.equal(session.harness, 'antigravity');

  // 3. Submit prompt triggering real MCP loopback HTTP browser call + permission + cumulative usage
  const prompt1Res = await server.app.inject({
    method: 'POST',
    url: `/sessions/${session.id}/prompts`,
    headers,
    payload: {
      clientId: 'desktop',
      text: 'Check browser & edit [mock:mcp-call:browser:{"action":"list_tabs"}] [mock:permission] [mock:usage:cumulative:120:45:0.004]',
    },
  });
  assert.equal(prompt1Res.statusCode, 202);
  const task1 = prompt1Res.json<TaskRecord>();

  const reqEvent = await waitUntil(
    () => server.store.listEvents(session.id, 0).find(e => e.type === 'agent.interaction_requested'),
    'Runtime interaction_requested',
  );
  const interactionId = String((reqEvent.data as { interactionId: string }).interactionId);
  const respondRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${session.id}/interactions/${interactionId}/respond`,
    headers,
    payload: { decision: 'allow' },
  });
  assert.equal(respondRes.statusCode, 200);

  await waitUntil(
    () => {
      const t = server.store.getTask(task1.id);
      return t && t.status === 'completed' ? t : undefined;
    },
    'task1 completed',
  );

  // Verify real loopback MCP HTTP tool call reached the fake browser bridge
  assert.equal(browserCalls.length, 1);
  assert.equal(browserCalls[0]?.action, 'list_tabs');

  // Verify single deduplicated agent.interaction_resolved event
  const resolvedEvents = server.store.listEvents(session.id, 0).filter(e => e.type === 'agent.interaction_resolved');
  assert.equal(resolvedEvents.length, 1);

  // 4. Model switch + rejection rollback
  const switchRes = await server.app.inject({
    method: 'PATCH',
    url: `/sessions/${session.id}/model`,
    headers,
    payload: { provider: 'antigravity', modelId: 'claude-opus-4-6-thinking', thinkingLevel: 'xhigh', explicit: true },
  });
  assert.equal(switchRes.statusCode, 200);
  assert.equal(server.store.getSession(session.id)?.model?.modelId, 'claude-opus-4-6-thinking');
  assert.equal(server.store.getSession(session.id)?.thinkingLevel, 'xhigh');

  const badSwitchRes = await server.app.inject({
    method: 'PATCH',
    url: `/sessions/${session.id}/model`,
    headers,
    payload: { provider: 'antigravity', modelId: 'bad-model', thinkingLevel: 'low', explicit: true },
  });
  assert.equal(badSwitchRes.statusCode, 500);
  assert.equal(server.store.getSession(session.id)?.model?.modelId, 'claude-opus-4-6-thinking');
  assert.equal(server.store.getSession(session.id)?.thinkingLevel, 'xhigh');

  // 5. Recycle idle driver and run second prompt -> resumes same externalSessionId and keeps incremental usage
  const externalSessionId = server.store.getSession(session.id)?.externalSessionId;
  assert.ok(externalSessionId);
  // Wait briefly for Runtime.drain's finally() to clear this.drains before recycling
  for (let i = 0; i < 20; i++) {
    await delay(20);
    await server.runtime.recycleIdleWorkers(session.cwd, 'antigravity');
  }

  const prompt2Res = await server.app.inject({
    method: 'POST',
    url: `/sessions/${session.id}/prompts`,
    headers,
    payload: {
      clientId: 'desktop',
      text: 'Turn 2 after recycle [mock:usage:cumulative:200:85:0.007] [mock:usage:both]',
    },
  });
  assert.equal(prompt2Res.statusCode, 202);
  const task2 = prompt2Res.json<TaskRecord>();
  await waitUntil(
    () => {
      const t = server.store.getTask(task2.id);
      return t && t.status === 'completed' ? t : undefined;
    },
    'task2 completed',
  );

  // Verify usage report: turn 1 (120+45) + turn 2 delta (80+40) = 200 input, 85 output, 0.007 cost
  const report = server.store.usageReport({ harness: 'antigravity' });
  assert.equal(report.totals.requests, 2);
  assert.equal(report.totals.input, 200);
  assert.equal(report.totals.output, 85);
  assert.ok(Math.abs(report.totals.cost - 0.007) < 1e-9);

  // Verify session/load was called on task2
  const logs = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  assert.ok(logs.some(l => l.type === 'session/load' && l.sessionId === externalSessionId));

  // Verify /commands returns ACP commands
  const cmdRes = await server.app.inject({ method: 'GET', url: `/sessions/${session.id}/commands`, headers });
  assert.equal(cmdRes.statusCode, 200);
  assert.ok(cmdRes.json<SlashCommandCatalog>().commands.some(c => c.invocation === '/review'));
});

test('AntigravitySessionDriver supports stdio MCP fallback, embeddedContext=false fallback, deny/decline interactions, compact, steer, and refusal', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-edge-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  const agentDir = join(root, 'agent');
  const logFile = join(root, 'agy-edge-log.jsonl');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const events: DriverEventPayload[] = [];
  const driver = new AntigravitySessionDriver(
    { onEvent: ev => events.push(ev), onExit: () => {} },
    {
      spawnCommandOverride: { command: process.execPath, args: ['--import', tsxLoader, mockAgyPath] },
      env: {
        ...process.env,
        ECHORA_MOCK_AGY_STATE_DIR: join(root, 'state'),
        ECHORA_MOCK_AGY_LOG_FILE: logFile,
        ECHORA_MOCK_AGY_MCP_HTTP: 'false',
        ECHORA_MOCK_AGY_EMBEDDED_CONTEXT: 'false',
      },
    },
  );

  // Steer before ready -> 409
  await assert.rejects(
    driver.steer({ text: 'not ready' }),
    err => err instanceof HttpError && err.statusCode === 409,
  );

  await driver.initialize(makeConfig(cwd, sessionDir, agentDir, {
    mcpBridge: {
      url: 'http://127.0.0.1:9/mcp/host',
      token: 'tok',
      expiresAt: '2026-12-03T00:00:00Z',
      stdioCommand: process.execPath,
      stdioArgs: ['--version'],
      stdioEnv: { ECHORA_TEST_VAR: '1' },
    },
  }));

  // Verify stdio MCP server was sent WITHOUT a `type` property
  const logs = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  const newLog = logs.find(l => l.type === 'session/new')!;
  const mcpServers = newLog.mcpServers as Array<Record<string, unknown>>;
  assert.equal(mcpServers.length, 1);
  assert.equal('type' in mcpServers[0]!, false);
  assert.equal(mcpServers[0]?.name, 'echora_host');
  assert.equal(mcpServers[0]?.command, process.execPath);

  // Steer while ready -> 400 (unsupported in ACP)
  await assert.rejects(
    driver.steer({ text: 'mid-turn steer' }),
    err => err instanceof HttpError && err.statusCode === 400,
  );

  // Prompt with @ reference when embeddedContext=false -> sends resource_link + <reference> text
  const refPrompt = promptWithReferences('Check ref', [{ path: 'README.md', content: '# Hi', kind: 'text' }]);
  const refRes = await driver.run(makeTask({ id: 't-ref', text: refPrompt }));
  assert.equal(refRes.status, 'completed');
  const logsAfterRef = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  const promptEntry = logsAfterRef.find(l => l.type === 'session/prompt')!;
  const promptBlocks = promptEntry.promptBlocks as Array<{ type: string; text?: string }>;
  assert.ok(promptBlocks.some(b => b.type === 'resource_link'));
  assert.ok(promptBlocks.some(b => b.type === 'text' && b.text?.includes('<reference')));

  // Permission deny
  const denyPromise = driver.run(makeTask({ id: 't-deny', text: 'Deny test [mock:permission]' }));
  const denyReq = await waitUntil(
    () => events.find(
      (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
        e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && e.data.kind === 'approval',
    ),
    'deny permission request',
  );
  await driver.respondInteraction(String(denyReq.data.interactionId), { decision: 'deny' });
  const denyRes = await denyPromise;
  assert.equal(denyRes.status, 'completed');
  const endTexts = events
    .filter((e): e is Extract<DriverEventPayload, { type: 'normalized' }> => e.type === 'normalized' && e.eventType === 'agent.message_end')
    .map(e => String(e.data.text))
    .join('\n');
  assert.ok(endTexts.includes('[perm:reject_once]'));

  // Elicitation decline
  const declinePromise = driver.run(makeTask({ id: 't-decline', text: 'Decline [mock:elicitation]' }));
  const declineReq = await waitUntil(
    () => events.find(
      (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
        e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && e.data.kind === 'elicitation',
    ),
    'decline elicitation request',
  );
  await driver.respondInteraction(String(declineReq.data.interactionId), { decision: 'deny' });
  const declineRes = await declinePromise;
  assert.equal(declineRes.status, 'completed');
  const endTexts2 = events
    .filter((e): e is Extract<DriverEventPayload, { type: 'normalized' }> => e.type === 'normalized' && e.eventType === 'agent.message_end')
    .map(e => String(e.data.text))
    .join('\n');
  assert.ok(endTexts2.includes('"action":"decline"'));

  // Compact
  const compactRes = await driver.compact('summarize concisely');
  assert.equal(compactRes.status, 'completed');

  // Refusal
  const refusalRes = await driver.run(makeTask({ id: 't-refusal', text: 'Refuse [mock:refusal]' }));
  assert.equal(refusalRes.status, 'failed');
  assert.ok(refusalRes.error?.includes('refused'));

  await driver.close();
});

test('Real offline agy CLI check: agy --version and agy acp --help parse cleanly via AntigravityHarnessProbe', async () => {
  // Purely offline CLI metadata check if `agy` is installed on the host
  let resolved = false;
  try {
    const { stdout } = await execFileAsync('which', ['agy']);
    resolved = stdout.trim().length > 0;
  } catch {
    resolved = false;
  }
  if (!resolved) return;

  const probe = createAntigravityHarnessProbe({
    homedir: '/nonexistent-echora-probe-home',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: '/nonexistent-echora-probe-home',
      ECHORA_OFFLINE_PROBE_ONLY: '1',
    },
  });
  const desc = await probe({ agentDir: '/nonexistent-echora-agent' });
  assert.equal(desc.installed, true);
  assert.ok(desc.version);
  assert.equal(desc.authStatus, 'unauthenticated');
});

test('AcpUsageTracker regression: cost-only usage_update preserves PromptResponse tokens, totalTokens:0 uses components, and non-monotonic multi-update turn stays in turn mode', () => {
  // 1A: Cost-only usage_update + explicit cumulative: false PromptResponse.usage
  const t1 = new AcpUsageTracker();
  t1.beginTurn('t-1a');
  t1.recordUsageUpdate({
    used: 110,
    size: 1_000_000,
    cost: { amount: 0.005, currency: 'USD' },
  });
  t1.recordPromptResponseUsage(
    {
      inputTokens: 80,
      outputTokens: 30,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      totalTokens: 110,
      _meta: { cumulative: false },
    },
    null,
  );
  const u1a = t1.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' })!;
  assert.equal(u1a.usage.input, 80);
  assert.equal(u1a.usage.output, 30);
  assert.equal(u1a.usage.totalTokens, 110);
  assert.ok(Math.abs(u1a.usage.cost.total - 0.005) < 1e-9);

  // 1B: Turn 1 cumulative (200/100/300), Turn 2 cost-only usage_update + implicit per-turn PromptResponse.usage (60/30/90)
  const t1b = new AcpUsageTracker();
  t1b.beginTurn('t-1b-1');
  t1b.recordPromptResponseUsage({
    inputTokens: 200,
    outputTokens: 100,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 300,
  });
  const u1b1 = t1b.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' })!;
  assert.equal(u1b1.usage.totalTokens, 300);

  t1b.beginTurn('t-1b-2');
  t1b.recordUsageUpdate({
    used: 90,
    size: 1_000_000,
    cost: { amount: 0.003, currency: 'USD' },
  });
  t1b.recordPromptResponseUsage({
    inputTokens: 60,
    outputTokens: 30,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 90,
  });
  const u1b2 = t1b.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' })!;
  assert.equal(u1b2.usage.input, 60);
  assert.equal(u1b2.usage.output, 30);
  assert.equal(u1b2.usage.totalTokens, 90);
  assert.ok(Math.abs(u1b2.usage.cost.total - 0.003) < 1e-9);

  // 1C: Non-monotonic multi-update turn (Turn 1: 1000 -> Turn 2: [300, 500] without _meta.cumulative)
  const t1c = new AcpUsageTracker();
  t1c.beginTurn('t-1c-1');
  t1c.recordUsageUpdate({
    used: 1000,
    size: 1_000_000,
    cost: { amount: 0.002, currency: 'USD' },
    _meta: { usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 } },
  });
  const u1c1 = t1c.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' })!;
  assert.equal(u1c1.usage.totalTokens, 1000);

  t1c.beginTurn('t-1c-2');
  t1c.recordUsageUpdate({
    used: 300,
    size: 1_000_000,
    cost: { amount: 0.004, currency: 'USD' },
    _meta: { usage: { inputTokens: 250, outputTokens: 50, totalTokens: 300 } },
  });
  t1c.recordUsageUpdate({
    used: 500,
    size: 1_000_000,
    cost: { amount: 0.007, currency: 'USD' },
    _meta: { usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 } },
  });
  // Echoing PromptResponse.usage in the same turn must not double-count
  t1c.recordPromptResponseUsage({
    inputTokens: 400,
    outputTokens: 100,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 500,
  });
  const u1c2 = t1c.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' })!;
  assert.equal(u1c2.usage.input, 400);
  assert.equal(u1c2.usage.output, 100);
  assert.equal(u1c2.usage.totalTokens, 500);
  assert.ok(Math.abs(u1c2.usage.cost.total - 0.005) < 1e-9);

  // 1D: totalTokens: 0 with non-zero components after partial usage_update
  const t1d = new AcpUsageTracker();
  t1d.beginTurn('t-1d');
  t1d.recordUsageUpdate({
    used: 10,
    size: 1_000_000,
    _meta: { usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 } },
  });
  t1d.recordPromptResponseUsage({
    inputTokens: 100,
    outputTokens: 40,
    thoughtTokens: 25,
    cachedReadTokens: 0,
    cachedWriteTokens: 5,
    totalTokens: 0,
  });
  const u1d = t1d.finishTurn({ provider: 'antigravity', modelId: 'gemini-3.1-pro' })!;
  assert.equal(u1d.usage.input, 100);
  assert.equal(u1d.usage.output, 65);
  assert.equal(u1d.usage.cacheWrite, 5);
  assert.equal(u1d.usage.totalTokens, 170);
});

test('inspectAntigravityAuth respects explicit logged-out google_accounts.json even when stale oauth_creds.json exists', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-loggedout-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const emptyActiveHome = join(root, 'empty-active');
  await mkdir(join(emptyActiveHome, '.gemini'), { recursive: true });
  await writeFile(
    join(emptyActiveHome, '.gemini', 'google_accounts.json'),
    JSON.stringify({ active: '', old: ['user@example.com'] }),
  );
  await writeFile(
    join(emptyActiveHome, '.gemini', 'oauth_creds.json'),
    JSON.stringify({ refresh_token: 'stale-refresh-token' }),
  );
  const resEmpty = await inspectAntigravityAuth({ homedir: emptyActiveHome, env: {} });
  assert.equal(resEmpty.authStatus, 'unauthenticated');
  assert.equal(resEmpty.authMethod, 'unauthenticated');

  const nullActiveHome = join(root, 'null-active');
  await mkdir(join(nullActiveHome, '.gemini'), { recursive: true });
  await writeFile(
    join(nullActiveHome, '.gemini', 'google_accounts.json'),
    JSON.stringify({ active: null }),
  );
  await writeFile(
    join(nullActiveHome, '.gemini', 'oauth_creds.json'),
    JSON.stringify({ refresh_token: 'stale-refresh-token' }),
  );
  const resNull = await inspectAntigravityAuth({ homedir: nullActiveHome, env: {} });
  assert.equal(resNull.authStatus, 'unauthenticated');
  assert.equal(resNull.authMethod, 'unauthenticated');

  // Missing google_accounts.json with non-empty oauth_creds.json still recognizes google-oauth
  const credsOnlyHome = join(root, 'creds-only');
  await mkdir(join(credsOnlyHome, '.gemini'), { recursive: true });
  await writeFile(
    join(credsOnlyHome, '.gemini', 'oauth_creds.json'),
    JSON.stringify({ refresh_token: 'valid-token' }),
  );
  const resCredsOnly = await inspectAntigravityAuth({ homedir: credsOnlyHome, env: {} });
  assert.equal(resCredsOnly.authStatus, 'authenticated');
  assert.equal(resCredsOnly.authMethod, 'google-oauth');
});

test('AcpTurnTracker preserves prior partialResult when terminal tool_call_update omits content and rawOutput', () => {
  const tracker = new AcpTurnTracker();
  const events: DriverEventPayload[] = [];
  const projector = new ConversationProjector();
  let eventId = 1;

  const emit = (ev: DriverEventPayload) => {
    events.push(ev);
    if (ev.type === 'normalized') {
      projector.apply({
        id: eventId++,
        sessionId: 's-partial',
        taskId: 't-partial',
        type: ev.eventType,
        data: ev.data,
        createdAt: new Date().toISOString(),
      });
    }
  };
  const usageTracker = new AcpUsageTracker();

  tracker.handleNotification(
    {
      sessionId: 'agy-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-partial',
        title: 'Stream output',
        kind: 'execute',
        status: 'in_progress',
      },
    },
    { emit, usageTracker },
  );
  tracker.handleNotification(
    {
      sessionId: 'agy-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-partial',
        status: 'in_progress',
        rawOutput: 'partial output chunk',
      },
    },
    { emit, usageTracker },
  );
  tracker.handleNotification(
    {
      sessionId: 'agy-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-partial',
        status: 'completed',
      },
    },
    { emit, usageTracker },
  );

  const endEvent = events.find(
    (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
      e.type === 'normalized' && e.eventType === 'agent.tool_execution_end',
  );
  assert.ok(endEvent);
  assert.equal(endEvent.data.result, 'partial output chunk');

  const toolEntry = projector.view().entries.find(e => e.kind === 'tool');
  assert.ok(toolEntry && toolEntry.kind === 'tool');
  assert.equal(toolEntry.status, 'completed');
  assert.equal(toolEntry.result, 'partial output chunk');
});

test('AntigravitySessionDriver handles real ACP $/cancel_request on requestPermission and elicitation.create, and supports cost-only usage_update + PromptResponse.usage', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-cancel-req-'));
  let driver: AntigravitySessionDriver | null = null;
  t.after(async () => {
    await driver?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const events: DriverEventPayload[] = [];
  driver = new AntigravitySessionDriver(
    { onEvent: ev => events.push(ev), onExit: () => {} },
    {
      spawnCommandOverride: { command: process.execPath, args: ['--import', tsxLoader, mockAgyPath] },
      env: { ...process.env, ECHORA_MOCK_AGY_STATE_DIR: join(root, 'state') },
    },
  );
  await driver.initialize(makeConfig(cwd, sessionDir, agentDir));

  // 1. ACP $/cancel_request on requestPermission -> agent.interaction_resolved + 409 on late respondInteraction
  const permCancelRes = await driver.run(
    makeTask({ id: 't-perm-cancel', text: 'Cancel perm [mock:permission:cancel]' }),
  );
  assert.equal(permCancelRes.status, 'completed');

  const permReq = events.find(
    (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
      e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && e.data.kind === 'approval',
  );
  assert.ok(permReq);
  const permId = String(permReq.data.interactionId);
  const permResolved = events.find(
    (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
      e.type === 'normalized' && e.eventType === 'agent.interaction_resolved' && e.data.interactionId === permId,
  );
  assert.ok(permResolved);
  assert.equal(permResolved.data.resolution, 'cancelled');
  assert.equal(permResolved.data.status, 'aborted');

  await assert.rejects(
    driver.respondInteraction(permId, { decision: 'allow' }),
    err => err instanceof HttpError && err.statusCode === 409,
  );

  // 2. ACP $/cancel_request on elicitation/create -> agent.interaction_resolved + 409 on late respondInteraction
  const elicitCancelRes = await driver.run(
    makeTask({ id: 't-elicit-cancel', text: 'Cancel elicit [mock:elicitation:cancel]' }),
  );
  assert.equal(elicitCancelRes.status, 'completed');

  const elicitReq = events.find(
    (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
      e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && e.data.kind === 'elicitation',
  );
  assert.ok(elicitReq);
  const elicitId = String(elicitReq.data.interactionId);
  const elicitResolved = events.find(
    (e): e is Extract<DriverEventPayload, { type: 'normalized' }> =>
      e.type === 'normalized' && e.eventType === 'agent.interaction_resolved' && e.data.interactionId === elicitId,
  );
  assert.ok(elicitResolved);
  assert.equal(elicitResolved.data.resolution, 'cancelled');
  assert.equal(elicitResolved.data.status, 'aborted');

  await assert.rejects(
    driver.respondInteraction(elicitId, { answers: { confirm: 'yes' } }),
    err => err instanceof HttpError && err.statusCode === 409,
  );

  // 3. Cost-only usage_update + turn-scoped PromptResponse.usage through full ACP driver
  // (Prior 2 turns emitted cumulative cost 0.002 and 0.004, so cumulative 0.009 yields delta 0.005)
  const usageRes = await driver.run(
    makeTask({ id: 't-cost-only', text: 'Usage [mock:usage:cost-only:0.009:response-turn:80:30]' }),
  );
  assert.equal(usageRes.status, 'completed');
  const costOnlyUsage = events.find(
    (e): e is Extract<DriverEventPayload, { type: 'session_usage' }> =>
      e.type === 'session_usage' && e.taskId === 't-cost-only',
  );
  assert.ok(costOnlyUsage);
  assert.equal(costOnlyUsage.usage.input, 80);
  assert.equal(costOnlyUsage.usage.output, 30);
  assert.equal(costOnlyUsage.usage.totalTokens, 110);
  assert.ok(Math.abs(costOnlyUsage.usage.cost.total - 0.005) < 1e-9);

  await driver.close();
});

test('AntigravitySessionDriver falls back to session/resume when agentCapabilities.loadSession === false and sessionCapabilities.resume is supported', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  const agentDir = join(root, 'agent');
  const stateDir = join(root, 'state');
  const logFile = join(root, 'agy-resume-log.jsonl');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const env = {
    ...process.env,
    ECHORA_MOCK_AGY_STATE_DIR: stateDir,
    ECHORA_MOCK_AGY_LOG_FILE: logFile,
    ECHORA_MOCK_AGY_LOAD_SESSION: 'false',
    ECHORA_MOCK_AGY_RESUME_SESSION: 'true',
  };

  const driver1 = new AntigravitySessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    {
      spawnCommandOverride: { command: process.execPath, args: ['--import', tsxLoader, mockAgyPath] },
      env,
    },
  );
  const ready1 = await driver1.initialize(makeConfig(cwd, sessionDir, agentDir));
  assert.equal(ready1.capabilities?.resume, true);
  assert.ok(ready1.externalSessionId);
  const r1 = await driver1.run(makeTask({ id: 't-res-1', text: 'First turn' }));
  assert.equal(r1.status, 'completed');
  await driver1.close();

  const events2: DriverEventPayload[] = [];
  const driver2 = new AntigravitySessionDriver(
    { onEvent: ev => events2.push(ev), onExit: () => {} },
    {
      spawnCommandOverride: { command: process.execPath, args: ['--import', tsxLoader, mockAgyPath] },
      env,
    },
  );
  const ready2 = await driver2.initialize(
    makeConfig(cwd, sessionDir, agentDir, {
      externalSessionId: ready1.externalSessionId,
      hasHistory: true,
    }),
  );
  assert.equal(ready2.externalSessionId, ready1.externalSessionId);
  assert.equal(ready2.capabilities?.resume, true);

  const r2 = await driver2.run(makeTask({ id: 't-res-2', text: 'Second turn via session/resume' }));
  assert.equal(r2.status, 'completed');
  assert.ok(
    events2.some(
      e => e.type === 'normalized' && e.eventType === 'agent.message_end' && String(e.data.text).includes('Second turn via session/resume'),
    ),
  );
  await driver2.close();

  const logs = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  assert.ok(logs.some(l => l.type === 'session/resume' && l.sessionId === ready1.externalSessionId));
  assert.equal(logs.some(l => l.type === 'session/load'), false);
});

test('AcpUsageTracker regression (1J): initial 0-token usage_update defers mode lock for both turn-scoped and cumulative follow-ups', () => {
  const model = { provider: 'antigravity', modelId: 'gemini-3.1-pro' };

  // 1J-a: Turn 1 cumulative (800/200/1000) -> Turn 2 initial 0-token usage_update -> turn-scoped usage_update (200/50/250) + PromptResponse.usage
  const tTurnScoped = new AcpUsageTracker();
  tTurnScoped.beginTurn('t-1j-1');
  tTurnScoped.recordUsageUpdate({
    used: 1000,
    size: 1_000_000,
    cost: { amount: 0.01, currency: 'USD' },
    _meta: { usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 } },
  });
  const u1 = tTurnScoped.finishTurn(model)!;
  assert.equal(u1.usage.input, 800);
  assert.equal(u1.usage.output, 200);
  assert.equal(u1.usage.totalTokens, 1000);

  tTurnScoped.beginTurn('t-1j-2');
  tTurnScoped.recordUsageUpdate({
    used: 0,
    size: 1_000_000,
    _meta: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  });
  tTurnScoped.recordUsageUpdate({
    used: 250,
    size: 1_000_000,
    _meta: { usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } },
  });
  tTurnScoped.recordPromptResponseUsage({
    inputTokens: 200,
    outputTokens: 50,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 250,
  });
  const u2 = tTurnScoped.finishTurn(model)!;
  assert.ok(u2, 'Turn 2 turn-scoped usage after initial 0-token usage_update must not be dropped');
  assert.equal(u2.usage.input, 200);
  assert.equal(u2.usage.output, 50);
  assert.equal(u2.usage.totalTokens, 250);

  // 1J-b: Turn 2 initial 0-token usage_update with cost -> PromptResponse.usage (200/50/250) only
  const tPromptOnly = new AcpUsageTracker();
  tPromptOnly.beginTurn('t-1j-p1');
  tPromptOnly.recordUsageUpdate({
    used: 1000,
    size: 1_000_000,
    cost: { amount: 0.01, currency: 'USD' },
    _meta: { usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 } },
  });
  tPromptOnly.finishTurn(model);

  tPromptOnly.beginTurn('t-1j-p2');
  tPromptOnly.recordUsageUpdate({
    used: 0,
    size: 1_000_000,
    cost: { amount: 0.015, currency: 'USD' },
    _meta: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  });
  tPromptOnly.recordPromptResponseUsage({
    inputTokens: 200,
    outputTokens: 50,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 250,
  });
  const uPrompt2 = tPromptOnly.finishTurn(model)!;
  assert.equal(uPrompt2.usage.input, 200);
  assert.equal(uPrompt2.usage.output, 50);
  assert.equal(uPrompt2.usage.totalTokens, 250);
  assert.ok(Math.abs(uPrompt2.usage.cost.total - 0.005) < 1e-9);

  // 1J-c: Turn 2 initial 0-token usage_update -> cumulative 1200 (950/250) records 200 delta
  const tCumulative = new AcpUsageTracker();
  tCumulative.beginTurn('t-1j-c1');
  tCumulative.recordUsageUpdate({
    used: 1000,
    size: 1_000_000,
    _meta: { usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 } },
  });
  tCumulative.finishTurn(model);

  tCumulative.beginTurn('t-1j-c2');
  tCumulative.recordUsageUpdate({
    used: 0,
    size: 1_000_000,
    _meta: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  });
  tCumulative.recordUsageUpdate({
    used: 1200,
    size: 1_000_000,
    _meta: { usage: { inputTokens: 950, outputTokens: 250, totalTokens: 1200 } },
  });
  const uCum2 = tCumulative.finishTurn(model)!;
  assert.equal(uCum2.usage.input, 150);
  assert.equal(uCum2.usage.output, 50);
  assert.equal(uCum2.usage.totalTokens, 200);

  // 1J-d: Turn 1 initial 0-token usage_update + cost -> explicit cumulative: false PromptResponse.usage
  const tTurn1 = new AcpUsageTracker();
  tTurn1.beginTurn('t-1j-t1');
  tTurn1.recordUsageUpdate({
    used: 0,
    size: 1_000_000,
    cost: { amount: 0.004, currency: 'USD' },
    _meta: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  });
  tTurn1.recordPromptResponseUsage(
    {
      inputTokens: 80,
      outputTokens: 30,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      totalTokens: 110,
      _meta: { cumulative: false },
    },
    null,
  );
  const uTurn1 = tTurn1.finishTurn(model)!;
  assert.equal(uTurn1.usage.input, 80);
  assert.equal(uTurn1.usage.output, 30);
  assert.equal(uTurn1.usage.totalTokens, 110);
  assert.ok(Math.abs(uTurn1.usage.cost.total - 0.004) < 1e-9);

  // 1J-e: Turn 2 initial 0-token usage_update with cost only (no follow-up tokens) vs zero cost
  const tCostOnly = new AcpUsageTracker();
  tCostOnly.beginTurn('t-1j-co1');
  tCostOnly.recordUsageUpdate({
    used: 1000,
    size: 1_000_000,
    cost: { amount: 0.01, currency: 'USD' },
    _meta: { usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 } },
  });
  tCostOnly.finishTurn(model);

  tCostOnly.beginTurn('t-1j-co2');
  tCostOnly.recordUsageUpdate({
    used: 0,
    size: 1_000_000,
    cost: { amount: 0.015, currency: 'USD' },
    _meta: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  });
  const uCostOnly = tCostOnly.finishTurn(model)!;
  assert.equal(uCostOnly.usage.totalTokens, 0);
  assert.ok(Math.abs(uCostOnly.usage.cost.total - 0.005) < 1e-9);

  tCostOnly.beginTurn('t-1j-co3');
  tCostOnly.recordUsageUpdate({
    used: 0,
    size: 1_000_000,
    _meta: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
  });
  assert.equal(tCostOnly.finishTurn(model), null);
});

test('AntigravitySessionDriver, buildAgySearchDirectories, inspectAntigravityAuth, and createAntigravityHarnessProbe honor env.HOME when homedir is omitted', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-agy-env-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeHome = join(root, 'fake-home');
  const fakeNvmBin = join(fakeHome, '.nvm', 'versions', 'node', 'v99.0.0', 'bin');
  const isolatedNodeDir = join(root, 'isolated-node');
  const isolatedNode = join(isolatedNodeDir, 'node');
  const cwd = join(root, 'repo');
  const agentDir = join(root, 'agent');
  const sessionDir = join(root, 'session');

  await Promise.all([
    mkdir(join(fakeHome, '.gemini'), { recursive: true }),
    mkdir(isolatedNodeDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
  ]);

  const fakeAgy = await createAgyShim(fakeNvmBin);
  await writeFile(join(fakeHome, '.gemini', '.env'), 'GEMINI_API_KEY="fake-offline-key"\n', 'utf8');

  // 1. Direct buildAgySearchDirectories + inspectAntigravityAuth with env.HOME
  const searchDirs = await buildAgySearchDirectories({
    env: { HOME: fakeHome, PATH: '' },
    execPath: isolatedNode,
    systemBinDirs: [],
  });
  assert.equal(searchDirs.includes(fakeNvmBin), true);

  const auth = await inspectAntigravityAuth({
    env: { HOME: fakeHome },
  });
  assert.equal(auth.authStatus, 'authenticated');
  assert.equal(auth.authMethod, 'api-key');

  // 2. Direct createAntigravityHarnessProbe with env.HOME (no homedir)
  const probe = createAntigravityHarnessProbe({
    env: { HOME: fakeHome, PATH: '', ECHORA_OFFLINE_PROBE_ONLY: '1' },
    execPath: isolatedNode,
    systemBinDirs: [],
  });
  const descriptor = await probe({ agentDir });
  assert.equal(descriptor.installed, true);
  assert.equal(descriptor.executablePath, fakeAgy);
  assert.equal(descriptor.authStatus, 'authenticated');

  // 3. Direct AntigravitySessionDriver with env.HOME (no homedir)
  const driver = new AntigravitySessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    {
      env: { HOME: fakeHome, PATH: '', ECHORA_OFFLINE_PROBE_ONLY: '1' },
      execPath: isolatedNode,
      systemBinDirs: [],
    },
  );
  t.after(() => driver.close());

  const ready = await driver.initialize(makeConfig(cwd, sessionDir, agentDir));
  assert.ok(ready.externalSessionId);
});

test('fake-agy.ts Turn 2 emits positive session_usage delta via AntigravitySessionDriver', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-fake-agy-t5-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const agentDir = join(root, 'agent');
  const sessionDir = join(root, 'session');
  const binDir = join(root, 'bin');
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
  ]);

  const { env, homeDir, fakeStateDir } = await createIsolatedE2eEnv(root, binDir);
  const installed = await installFakeCliBinaries(binDir, fakeStateDir, { include: ['agy'] });

  const events: DriverEventPayload[] = [];
  const driver = new AntigravitySessionDriver(
    { onEvent: evt => events.push(evt), onExit: () => {} },
    { executablePath: installed.binaries.agy!, homedir: homeDir, env },
  );
  t.after(() => driver.close());

  await driver.initialize(makeConfig(cwd, sessionDir, agentDir));
  const r1 = await driver.run(makeTask({ id: 'agy-t1', text: 'Turn 1 usage' }));
  assert.equal(r1.status, 'completed');
  const r2 = await driver.run(makeTask({ id: 'agy-t2', text: 'Turn 2 usage' }));
  assert.equal(r2.status, 'completed');

  const usageEvents = events.filter((e): e is Extract<DriverEventPayload, { type: 'session_usage' }> => e.type === 'session_usage');
  assert.equal(usageEvents.filter(e => e.taskId === 'agy-t1').length, 1);
  const t2Usage = usageEvents.filter(e => e.taskId === 'agy-t2');
  assert.equal(t2Usage.length, 1, 'Turn 2 on fake-agy must emit positive session_usage delta');
  assert.ok(t2Usage[0]!.usage.totalTokens > 0);
});
