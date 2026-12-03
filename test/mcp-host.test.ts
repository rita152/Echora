import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  AgentSessionDriver,
  DriverCallbacks,
  DriverModelInfo,
  DriverReadyInfo,
  DriverRunResult,
  DriverSessionConfig,
} from '../src/agent-driver.js';
import type { ModelSelection, SessionRecord, TaskRecord, ThinkingLevel } from '../src/domain.js';
import { DriverRegistry } from '../src/drivers/registry.js';
import { PiSessionDriver } from '../src/pi-driver.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { createOfflineTestEnv } from './fixtures/isolated-server.js';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

class FakeHarnessDriver implements AgentSessionDriver {
  available = false;
  modelSelection: DriverModelInfo = { model: null, thinkingLevel: null };
  initializedConfig: DriverSessionConfig | null = null;
  closed = false;

  constructor(
    readonly harness: 'codex' | 'claude-code' | 'antigravity',
    private readonly callbacks: DriverCallbacks,
  ) {}

  async initialize(config: DriverSessionConfig): Promise<DriverReadyInfo> {
    this.initializedConfig = config;
    this.available = true;
    this.modelSelection = {
      model: config.model ?? { provider: 'mock', modelId: `${this.harness}-model` },
      thinkingLevel: config.thinkingLevel ?? 'medium',
    };
    return {
      sessionFile: null,
      externalSessionId: `${this.harness}-ext-1`,
      model: this.modelSelection.model,
      thinkingLevel: this.modelSelection.thinkingLevel,
    };
  }

  async run(task: TaskRecord): Promise<DriverRunResult> {
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.message_end',
      data: { harness: this.harness, role: 'assistant', text: `${this.harness}: ${task.text}` },
    });
    return { status: 'completed', error: null };
  }

  async steer(): Promise<void> {}
  abort(): void {}
  async compact(): Promise<DriverRunResult> { return { status: 'completed', error: null }; }
  async setModel(model: ModelSelection, thinkingLevel?: ThinkingLevel): Promise<DriverModelInfo> {
    this.modelSelection = { model, thinkingLevel: thinkingLevel ?? this.modelSelection.thinkingLevel };
    return this.modelSelection;
  }
  async snapshot(): Promise<unknown> { return { harness: this.harness }; }
  async respondInteraction(): Promise<void> {}
  async listCommands(): Promise<null> { return null; }
  async close(): Promise<void> {
    this.closed = true;
    this.available = false;
  }
}

async function initGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main', repoDir]);
  await execFileAsync('git', ['config', 'user.name', 'Echora Test'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'echora@example.test'], { cwd: repoDir });
  await writeFile(join(repoDir, 'README.md'), '# MCP Host Test\n');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

async function startFakeBrowserBridge(dataDir: string): Promise<{
  requests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const requests: Array<Record<string, unknown>> = [];
  const bridgeToken = 'browser-bridge-test-token-32-chars-min';
  const server = createHttpServer(async (req, res) => {
    if (req.url !== '/browser/command' || req.method !== 'POST') {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    assert.equal(req.headers.authorization, `Bearer ${bridgeToken}`);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    requests.push(body);
    res.setHeader('content-type', 'application/json');
    if (body.action === 'screenshot') {
      res.end(JSON.stringify({
        ok: true,
        action: 'screenshot',
        tabId: 'tab-1',
        title: 'Test Page',
        url: 'http://127.0.0.1:9999/test',
        screenshotBase64: Buffer.from('fake-png-bytes').toString('base64'),
        mimeType: 'image/png',
      }));
      return;
    }
    res.end(JSON.stringify({
      ok: true,
      action: String(body.action ?? 'list_tabs'),
      tabs: [{ tabId: 'tab-1', sessionId: String(body.sessionId ?? ''), url: 'http://127.0.0.1:9999', title: 'Test', active: true }],
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await writeFile(join(dataDir, 'browser-bridge.json'), JSON.stringify({
    url: `http://127.0.0.1:${port}`,
    token: bridgeToken,
    pid: process.pid,
  }));
  return {
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

async function connectHttpMcpClient(url: string, token: string): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {
      headers: {
        authorization: `Bearer ${token}`,
      },
    },
  });
  const client = new Client({ name: 'echora-mcp-test-client', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

test('McpHostBridge enforces role isolation, executes browser/schedule/worktree_worker tools, and checks auth/expiry/revocation', async (t: TestContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-mcp-host-')));
  const repoDir = join(root, 'repo');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  await mkdir(dataDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await initGitRepo(repoDir);
  const browserBridge = await startFakeBrowserBridge(dataDir);

  let fakeNowMs = 1_700_000_000_000;
  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => new FakeHarnessDriver('codex', callbacks));
  driverRegistry.registerDriver('claude-code', callbacks => new FakeHarnessDriver('claude-code', callbacks));

  const mainToken = 'main-server-secret-token-32-chars-min';
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const server = await createServer({
    dataDir,
    agentDir,
    token: mainToken,
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
    mcpTokenTtlMs: 10_000,
    mcpNow: () => fakeNowMs,
  });
  const listenUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
  const mcpUrl = `${listenUrl}/mcp/host`;

  t.after(async () => {
    await server.app.close().catch(() => {});
    await browserBridge.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const orch = await server.runtime.createSession(repoDir, null, {
    title: 'Main Orchestrator',
    kind: 'orchestrator',
    parentSessionId: null,
  });
  const sideChat = await server.runtime.createSession(repoDir, null, {
    title: 'Side Chat',
    kind: 'side_chat',
    parentSessionId: orch.id,
  });
  const worker = await server.runtime.createSession(repoDir, null, {
    title: 'Worker',
    kind: 'worker',
    parentSessionId: orch.id,
  });

  // 1. Orchestrator MCP session: sees all 3 tools, trigger + new_session schedule, and worktree_worker with harness
  const orchToken = server.mcpHost.issueToken(orch.id, 'orchestrator');
  const orchConn = await connectHttpMcpClient(mcpUrl, orchToken.token);
  t.after(async () => { await orchConn.transport.close().catch(() => {}); });

  const orchTools = await orchConn.client.listTools();
  assert.deepEqual(orchTools.tools.map(tool => tool.name).sort(), ['browser', 'schedule', 'worktree_worker']);
  const orchScheduleMode = (orchTools.tools.find(tool => tool.name === 'schedule')!.inputSchema as {
    properties: { mode?: { enum?: string[] }; harness?: unknown };
  }).properties;
  assert.deepEqual(orchScheduleMode.mode?.enum, ['trigger', 'new_session']);
  assert.ok(orchScheduleMode.harness, 'schedule schema should expose harness');

  // Call browser screenshot -> returns text + PNG image content
  const shotResult = await orchConn.client.callTool({
    name: 'browser',
    arguments: { action: 'screenshot' },
  });
  assert.notEqual(shotResult.isError, true);
  assert.equal(browserBridge.requests.at(-1)?.sessionId, orch.id);
  const contents = shotResult.content as Array<{ type: string; text?: string; mimeType?: string }>;
  assert.equal(contents[0]?.type, 'text');
  assert.equal(contents[1]?.type, 'image');
  assert.equal(contents[1]?.mimeType, 'image/png');

  // Create both trigger and new_session (codex) schedules via MCP
  const trigRes = await orchConn.client.callTool({
    name: 'schedule',
    arguments: {
      action: 'create',
      mode: 'trigger',
      title: 'Orch Trigger',
      prompt: 'Check build',
      rule: { kind: 'delay', delaySeconds: 3600 },
      timezone: 'UTC',
    },
  });
  assert.notEqual(trigRes.isError, true);

  const newSessRes = await orchConn.client.callTool({
    name: 'schedule',
    arguments: {
      action: 'create',
      mode: 'new_session',
      title: 'Codex Nightly',
      prompt: 'Audit code',
      harness: 'codex',
      rule: { kind: 'delay', delaySeconds: 3600 },
      timezone: 'UTC',
    },
  });
  assert.notEqual(newSessRes.isError, true);
  const allSchedules = server.scheduler.list();
  const triggerSchedule = allSchedules.find(s => s.mode === 'trigger')!;
  const codexSchedule = allSchedules.find(s => s.mode === 'new_session')!;
  assert.equal(codexSchedule.harness, 'codex');

  // Spawn heterogeneous parallel workers via MCP worktree_worker
  const spawnRes = await orchConn.client.callTool({
    name: 'worktree_worker',
    arguments: {
      action: 'spawn_batch',
      workers: [
        { title: 'Codex Worker', prompt: 'Fix lint', harness: 'codex' },
        { title: 'Claude Worker', prompt: 'Add tests', harness: 'claude-code' },
      ],
    },
  });
  assert.notEqual(spawnRes.isError, true);
  const spawnedChildren = server.store.listChildSessions(orch.id, 'worker');
  assert.ok(spawnedChildren.some(s => s.title === 'Codex Worker' && s.harness === 'codex'));
  assert.ok(spawnedChildren.some(s => s.title === 'Claude Worker' && s.harness === 'claude-code'));

  // 2. Side chat & Worker role isolation
  for (const [label, targetSession] of [['side_chat', sideChat], ['worker', worker]] as const) {
    const scoped = server.mcpHost.issueToken(targetSession.id, targetSession.kind);
    const conn = await connectHttpMcpClient(mcpUrl, scoped.token);
    t.after(async () => { await conn.transport.close().catch(() => {}); });

    const tools = await conn.client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['browser', 'schedule'], `${label} must not see worktree_worker`);
    const schedProps = (tools.tools.find(tool => tool.name === 'schedule')!.inputSchema as {
      properties: { mode?: { enum?: string[] } };
    }).properties;
    assert.deepEqual(schedProps.mode?.enum, ['new_session'], `${label} schedule mode must exclude trigger`);

    // Calling hidden worktree_worker fails with isError: true
    const blockedWorker = await conn.client.callTool({
      name: 'worktree_worker',
      arguments: { action: 'list' },
    });
    assert.equal(blockedWorker.isError, true, `${label} must be denied worktree_worker`);

    // Calling schedule with mode=trigger fails with isError: true
    const blockedTrigger = await conn.client.callTool({
      name: 'schedule',
      arguments: {
        action: 'create',
        mode: 'trigger',
        prompt: 'Sneak trigger',
        rule: { kind: 'delay', delaySeconds: 60 },
      },
    });
    assert.equal(blockedTrigger.isError, true, `${label} must be denied schedule trigger`);

    // schedule list hides trigger schedules; get/history on trigger schedule fails with isError: true
    const listRes = await conn.client.callTool({ name: 'schedule', arguments: { action: 'list' } });
    assert.notEqual(listRes.isError, true);
    const listText = (listRes.content as Array<{ text: string }>)[0]!.text;
    assert.doesNotMatch(listText, /Orch Trigger/);
    assert.match(listText, /Codex Nightly/);

    const getTrigger = await conn.client.callTool({
      name: 'schedule',
      arguments: { action: 'get', id: triggerSchedule.id },
    });
    assert.equal(getTrigger.isError, true, `${label} must not inspect trigger schedule`);

    const historyTrigger = await conn.client.callTool({
      name: 'schedule',
      arguments: { action: 'history', id: triggerSchedule.id },
    });
    assert.equal(historyTrigger.isError, true, `${label} must not inspect trigger history`);

    // Allowed tools: browser & schedule new_session work
    const tabRes = await conn.client.callTool({ name: 'browser', arguments: { action: 'list_tabs' } });
    assert.notEqual(tabRes.isError, true);
    assert.equal(browserBridge.requests.at(-1)?.sessionId, targetSession.id);

    const allowedSched = await conn.client.callTool({
      name: 'schedule',
      arguments: {
        action: 'create',
        mode: 'new_session',
        title: `${label} schedule`,
        prompt: 'Run task',
        rule: { kind: 'delay', delaySeconds: 3600 },
        timezone: 'UTC',
      },
    });
    assert.notEqual(allowedSched.isError, true);
  }

  // 3. HTTP security, 401/403/400/404/405 checks
  const initBody = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1.0.0' } },
  };
  const mcpHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  // Missing token & main privileged token -> 401
  assert.equal((await fetch(mcpUrl, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(initBody) })).status, 401);
  assert.equal((await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${mainToken}` },
    body: JSON.stringify(initBody),
  })).status, 401);

  // Origin & non-loopback Host -> 403
  assert.equal((await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${orchToken.token}`, origin: 'https://evil.example' },
    body: JSON.stringify(initBody),
  })).status, 403);
  assert.equal((await server.app.inject({
    method: 'POST',
    url: '/mcp/host',
    headers: { ...mcpHeaders, host: 'evil.example:3000', authorization: `Bearer ${orchToken.token}` },
    payload: initBody,
  })).statusCode, 403);

  // Unsupported HTTP method -> 405
  assert.equal((await fetch(mcpUrl, {
    method: 'PUT',
    headers: { authorization: `Bearer ${orchToken.token}` },
  })).status, 405);

  // Non-initialize without mcp-session-id -> 400; unknown mcp-session-id -> 404
  assert.equal((await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${orchToken.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })).status, 400);
  assert.equal((await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${orchToken.token}`, 'mcp-session-id': 'missing-sid' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  })).status, 404);

  // Cross-session mcp-session-id hijack attempt -> 403
  const orchMcpSid = orchConn.transport.sessionId;
  assert.ok(orchMcpSid);
  const sideToken2 = server.mcpHost.issueToken(sideChat.id, 'side_chat');
  assert.equal((await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${sideToken2.token}`, 'mcp-session-id': orchMcpSid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
  })).status, 403);

  // Expiry & immediate revocation -> 401
  const shortLived = server.mcpHost.issueToken(orch.id, 'orchestrator', 500);
  assert.equal((await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${shortLived.token}` },
    body: JSON.stringify(initBody),
  })).status, 200);
  fakeNowMs += 500;
  assert.equal((await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${shortLived.token}` },
    body: JSON.stringify(initBody),
  })).status, 401);

  const revocable = server.mcpHost.issueToken(orch.id, 'orchestrator');
  await server.mcpHost.revokeToken(revocable.token);
  assert.equal((await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...mcpHeaders, authorization: `Bearer ${revocable.token}` },
    body: JSON.stringify(initBody),
  })).status, 401);
});

test('Runtime issues DriverSessionConfig.mcpBridge and revokes tokens on recycle/delete, and echora mcp-host bridges stdio <-> HTTP', async (t: TestContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-mcp-runtime-')));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const browserBridge = await startFakeBrowserBridge(dataDir);

  const issuedDrivers: FakeHarnessDriver[] = [];
  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => {
    const driver = new FakeHarnessDriver('codex', callbacks);
    issuedDrivers.push(driver);
    return driver;
  });

  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const server = await createServer({
    dataDir,
    agentDir,
    token: 'runtime-mcp-test-token-32-chars-min',
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
  });
  const listenUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.app.close().catch(() => {});
    await browserBridge.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const codexSession = await server.runtime.createSession(cwd, null, {
    title: 'Codex Orchestrator',
    kind: 'orchestrator',
    parentSessionId: null,
    harness: 'codex',
  });
  const firstTask = server.runtime.submit(codexSession.id, 'cli-1', 'prompt', 'Hello MCP');
  while (server.store.getTask(firstTask.id)?.status !== 'completed') {
    await delay(15);
  }

  assert.equal(issuedDrivers.length, 1);
  const mcpBridge = issuedDrivers[0]!.initializedConfig?.mcpBridge;
  assert.ok(mcpBridge, 'Runtime must inject mcpBridge into DriverSessionConfig');
  assert.equal(mcpBridge.url, `${listenUrl}/mcp/host`);
  assert.ok(mcpBridge.token.length >= 64);
  assert.equal(mcpBridge.stdioEnv.ECHORA_MCP_URL, mcpBridge.url);
  assert.equal(mcpBridge.stdioEnv.ECHORA_MCP_TOKEN, mcpBridge.token);

  // Spawn `echora mcp-host` via StdioClientTransport using the exact driver stdio launch config!
  const stdioTransport = new StdioClientTransport({
    command: mcpBridge.stdioCommand,
    args: mcpBridge.stdioArgs,
    env: {
      ...process.env,
      ...mcpBridge.stdioEnv,
    } as Record<string, string>,
    stderr: 'pipe',
  });
  const stdioClient = new Client({ name: 'stdio-bridge-test', version: '1.0.0' });
  await stdioClient.connect(stdioTransport);
  const listedViaStdio = await stdioClient.listTools();
  assert.deepEqual(listedViaStdio.tools.map(tool => tool.name).sort(), ['browser', 'schedule', 'worktree_worker']);

  const tabViaStdio = await stdioClient.callTool({ name: 'browser', arguments: { action: 'list_tabs' } });
  assert.notEqual(tabViaStdio.isError, true);
  assert.equal(browserBridge.requests.at(-1)?.sessionId, codexSession.id);

  await stdioClient.close();

  // Recycle idle workers -> revokes token #1
  await server.runtime.recycleIdleWorkers();
  assert.equal(server.mcpHost.authenticate(`Bearer ${mcpBridge.token}`), null);

  // Next task issues token #2, and deleting session revokes token #2
  const secondTask = server.runtime.submit(codexSession.id, 'cli-1', 'prompt', 'Second MCP');
  while (server.store.getTask(secondTask.id)?.status !== 'completed') {
    await delay(15);
  }
  assert.equal(issuedDrivers.length, 2);
  const secondToken = issuedDrivers[1]!.initializedConfig?.mcpBridge?.token;
  assert.ok(secondToken && secondToken !== mcpBridge.token);
  assert.ok(server.mcpHost.authenticate(`Bearer ${secondToken}`));

  await server.runtime.deleteSession(codexSession.id, async () => {});
  assert.equal(server.mcpHost.authenticate(`Bearer ${secondToken}`), null);

  // Invalid env vars on echora mcp-host produce single-line stderr error and non-zero exit
  const badEnv = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = fork(cliPath, ['mcp-host'], {
      cwd,
      execArgv: ['--import', tsxLoader],
      env: { ...process.env, ECHORA_MCP_URL: 'https://evil.example/mcp/host', ECHORA_MCP_TOKEN: '' },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += String(chunk); });
    child.stderr!.on('data', chunk => { stderr += String(chunk); });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  assert.notEqual(badEnv.code, 0);
  assert.equal(badEnv.stdout, '');
  assert.match(badEnv.stderr, /ECHORA_MCP_URL/);
});

test('boot-time queued tasks wait for app.listen() so echora_host MCP bridge is injected', async (t: TestContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-boot-mcp-')));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);

  const sessionId = randomUUID();
  const taskId = 'queued-boot-mcp-task';
  const now = new Date().toISOString();
  const seedStore = new Store(join(dataDir, 'server.sqlite'));
  seedStore.createSession({
    id: sessionId,
    title: 'Boot Queued Codex',
    kind: 'orchestrator',
    parentSessionId: null,
    cwd,
    sessionFile: null,
    harness: 'codex',
    model: null,
    modelOverride: null,
    thinkingLevel: null,
    createdAt: now,
    updatedAt: now,
  });
  seedStore.createTask({
    id: taskId,
    sessionId,
    clientId: 'desktop',
    kind: 'prompt',
    text: 'Continue boot queued task',
    status: 'queued',
    error: null,
    createdAt: now,
    finishedAt: null,
  });
  seedStore.close();

  const bootedDrivers: FakeHarnessDriver[] = [];
  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => {
    const driver = new FakeHarnessDriver('codex', callbacks);
    bootedDrivers.push(driver);
    return driver;
  });

  const server = await createServer({
    dataDir,
    agentDir,
    token: 'boot-queued-mcp-test-token-32-chars',
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  // Give microtasks a chance to run before listen(): queued task must NOT start without MCP bridge URL.
  await delay(50);
  assert.equal(bootedDrivers.length, 0, 'boot queued task must wait for app.listen()');

  const listenUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && server.store.getTask(taskId)?.status !== 'completed') {
    await delay(15);
  }
  assert.equal(server.store.getTask(taskId)?.status, 'completed');
  assert.equal(bootedDrivers.length, 1);
  assert.equal(bootedDrivers[0]!.initializedConfig?.mcpBridge?.url, `${listenUrl}/mcp/host`);
  assert.ok(bootedDrivers[0]!.initializedConfig?.mcpBridge?.token);
});

test('McpHostBridge schedule tool blocks cross-session mutations and worker cwd escape on new_session schedules', async (t: TestContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-mcp-sched-authz-')));
  const repoDir = join(root, 'repo');
  const outsideDir = join(root, 'outside-secret');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
  ]);
  await initGitRepo(repoDir);

  const workerWorkspace = join(root, 'worktree-a');
  await execFileAsync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'wt-a', workerWorkspace]);

  const server = await createServer({
    dataDir,
    agentDir,
    token: 'mcp-sched-authz-test-token-32-chars',
    homedir: home,
    env: createOfflineTestEnv(home),
  });
  const listenUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
  const mcpUrl = `${listenUrl}/mcp/host`;
  t.after(async () => {
    await server.app.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const orch = await server.runtime.createSession(repoDir, null, {
    title: 'Orch', kind: 'orchestrator', parentSessionId: null,
  });
  const worker = await server.runtime.createSession(workerWorkspace, null, {
    title: 'Worker A', kind: 'worker', parentSessionId: orch.id,
  });
  const sideChat = await server.runtime.createSession(repoDir, null, {
    title: 'Side Chat', kind: 'side_chat', parentSessionId: orch.id,
  });

  const orchSched = await server.scheduler.create({
    mode: 'new_session',
    source: 'agent',
    createdBySessionId: orch.id,
    clientId: 'orch',
    cwd: repoDir,
    prompt: 'Orch scheduled job',
    rule: { kind: 'delay', delaySeconds: 3600 },
    timezone: 'UTC',
  });

  const workerToken = server.mcpHost.issueToken(worker.id, 'worker');
  const workerConn = await connectHttpMcpClient(mcpUrl, workerToken.token);
  const sideToken = server.mcpHost.issueToken(sideChat.id, 'side_chat');
  const sideConn = await connectHttpMcpClient(mcpUrl, sideToken.token);
  t.after(async () => {
    await workerConn.transport.close().catch(() => {});
    await sideConn.transport.close().catch(() => {});
  });

  // Neither worker nor side_chat can update/pause/resume/delete/run_now orch's new_session schedule
  for (const conn of [workerConn, sideConn]) {
    for (const args of [
      { action: 'update', id: orchSched.id, prompt: 'HIJACKED' },
      { action: 'pause', id: orchSched.id },
      { action: 'resume', id: orchSched.id },
      { action: 'run_now', id: orchSched.id },
      { action: 'delete', id: orchSched.id },
    ]) {
      const res = await conn.client.callTool({ name: 'schedule', arguments: args });
      assert.equal(res.isError, true, `Expected ${args.action} on unowned new_session schedule to be denied`);
    }
  }

  // Worker cannot escape assigned workspace cwd when creating new_session schedule
  const escapeCreate = await workerConn.client.callTool({
    name: 'schedule',
    arguments: {
      action: 'create',
      mode: 'new_session',
      cwd: outsideDir,
      prompt: 'Escape workspace',
      rule: { kind: 'delay', delaySeconds: 3600 },
      timezone: 'UTC',
    },
  });
  assert.equal(escapeCreate.isError, true);

  // Worker CAN create & update its own schedule inside its assigned workspace
  const subDir = join(workerWorkspace, 'sub');
  await mkdir(subDir, { recursive: true });
  const ownCreate = await workerConn.client.callTool({
    name: 'schedule',
    arguments: {
      action: 'create',
      mode: 'new_session',
      cwd: workerWorkspace,
      prompt: 'Own worker schedule',
      rule: { kind: 'delay', delaySeconds: 3600 },
      timezone: 'UTC',
    },
  });
  assert.notEqual(ownCreate.isError, true);
  const ownRecord = server.scheduler.list().find(s => s.createdBySessionId === worker.id);
  assert.ok(ownRecord, 'worker schedule should be persisted');
  const ownId = ownRecord.id;

  const ownValidUpdate = await workerConn.client.callTool({
    name: 'schedule',
    arguments: { action: 'update', id: ownId, cwd: subDir, prompt: 'Updated within worktree' },
  });
  assert.notEqual(ownValidUpdate.isError, true);

  const ownEscapeUpdate = await workerConn.client.callTool({
    name: 'schedule',
    arguments: { action: 'update', id: ownId, cwd: outsideDir },
  });
  assert.equal(ownEscapeUpdate.isError, true);
});
