import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  AgentSessionDriver,
  DriverCallbacks,
  DriverModelInfo,
  DriverReadyInfo,
  DriverRunResult,
  DriverSessionConfig,
  InteractionResponse,
} from '../src/agent-driver.js';
import type { EventRecord, ModelCatalog, ModelSelection, SessionRecord, SlashCommandCatalog, TaskRecord, ThinkingLevel } from '../src/domain.js';
import { registerClaudeDriver } from '../src/drivers/claude/index.js';
import { DriverRegistry } from '../src/drivers/registry.js';
import { registerDefaultDrivers } from '../src/drivers/index.js';
import { HttpError } from '../src/errors.js';
import { PiSessionDriver } from '../src/pi-driver.js';
import { createServer } from '../src/server.js';
import { createOfflineMockProbe, createOfflineTestEnv } from './fixtures/isolated-server.js';

class FakeCodexDriver implements AgentSessionDriver {
  readonly harness = 'codex' as const;
  available = false;
  modelSelection: DriverModelInfo = { model: null, thinkingLevel: null };
  initializedConfig: DriverSessionConfig | null = null;
  closed = false;
  aborted = false;
  interactionsResponded: Array<{ interactionId: string; response: InteractionResponse }> = [];
  modelChanges: Array<{ model: ModelSelection; thinkingLevel?: ThinkingLevel }> = [];
  private initGate: Promise<void> | null = null;
  private resolveInitGate: (() => void) | null = null;
  private activeInteractionGate: Promise<void> | null = null;
  private resolveInteractionGate: (() => void) | null = null;

  constructor(
    private readonly callbacks: DriverCallbacks,
    private readonly options: {
      hangInitialize?: boolean;
      holdOnInteractionId?: string;
      emitResolvedInsideRespond?: boolean;
      externalSessionId?: string;
    } = {},
  ) {
    if (options.hangInitialize) {
      this.initGate = new Promise(resolve => { this.resolveInitGate = resolve; });
    }
  }

  async initialize(config: DriverSessionConfig): Promise<DriverReadyInfo> {
    this.initializedConfig = config;
    if (this.initGate) {
      await this.initGate;
    }
    if (this.closed) {
      throw new Error('Closed during initialization');
    }
    this.available = true;
    this.modelSelection = {
      model: config.model ?? { provider: 'openai', modelId: 'gpt-5-codex' },
      thinkingLevel: config.thinkingLevel ?? 'medium',
    };
    return {
      sessionFile: null,
      externalSessionId: this.options.externalSessionId ?? 'thread-abc',
      model: this.modelSelection.model,
      thinkingLevel: this.modelSelection.thinkingLevel,
    };
  }

  async run(task: TaskRecord): Promise<DriverRunResult> {
    if (this.options.holdOnInteractionId) {
      this.activeInteractionGate = new Promise(resolve => { this.resolveInteractionGate = resolve; });
      this.callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.interaction_requested',
        data: {
          harness: 'codex',
          interactionId: this.options.holdOnInteractionId,
          kind: 'approval',
          title: 'Allow edit?',
          command: 'npm test',
        },
      });
      await this.activeInteractionGate;
    }
    if (this.aborted) {
      return { status: 'aborted', error: null };
    }
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.message_start',
      data: { harness: 'codex', role: 'assistant', text: '' },
    });
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.message_update',
      data: { harness: 'codex', role: 'assistant', text: `Codex handled: ${task.text}` },
    });
    this.callbacks.onEvent({
      type: 'normalized',
      eventType: 'agent.message_end',
      data: { harness: 'codex', role: 'assistant', text: `Codex handled: ${task.text}` },
    });
    this.callbacks.onEvent({
      type: 'session_usage',
      requestId: `turn-${task.id}`,
      taskId: task.id,
      provider: 'openai',
      model: 'gpt-5-codex',
      timestamp: new Date().toISOString(),
      usage: {
        input: 50,
        output: 25,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 75,
        cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
      },
    });
    return { status: 'completed', error: null };
  }

  async steer(): Promise<void> {}

  abort(): void {
    this.aborted = true;
    this.resolveInteractionGate?.();
  }

  async compact(): Promise<DriverRunResult> {
    return { status: 'completed', error: null };
  }

  async setModel(model: ModelSelection, thinkingLevel?: ThinkingLevel): Promise<DriverModelInfo> {
    this.modelChanges.push({ model, thinkingLevel });
    this.modelSelection = { model, thinkingLevel: thinkingLevel ?? this.modelSelection.thinkingLevel };
    return this.modelSelection;
  }

  async snapshot(): Promise<unknown> {
    return { externalSessionId: this.options.externalSessionId ?? 'thread-abc', harness: 'codex' };
  }

  async respondInteraction(interactionId: string, response: InteractionResponse): Promise<void> {
    this.interactionsResponded.push({ interactionId, response });
    if (this.options.emitResolvedInsideRespond) {
      this.callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.interaction_resolved',
        data: {
          harness: 'codex',
          interactionId,
          resolution: 'allowed',
          decision: response.decision,
        },
      });
    }
    this.resolveInteractionGate?.();
  }

  async listCommands(cwd: string): Promise<Partial<SlashCommandCatalog> | null> {
    return {
      cwd,
      commands: [
        {
          name: 'review',
          invocation: '/review',
          title: '/review',
          description: 'Codex review',
          kind: 'extension',
          source: 'builtin',
          sourceLabel: 'Codex',
        },
      ],
      skills: [],
      diagnostics: [],
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.available = false;
    this.resolveInitGate?.();
    this.resolveInteractionGate?.();
  }
}

async function waitUntil<T>(fn: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await delay(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('DriverRegistry returns 501 for unregistered harnesses and PiSessionDriver handles unsupported methods cleanly', async () => {
  const registry = new DriverRegistry();
  assert.equal(registry.hasDriver('codex'), false);
  assert.throws(
    () => registry.createDriver('codex', { onEvent: () => {}, onExit: () => {} }),
    (err: unknown) => err instanceof HttpError && err.statusCode === 501,
  );

  const piDriver = new PiSessionDriver({ onEvent: () => {}, onExit: () => {} });
  assert.equal(piDriver.harness, 'pi');
  assert.equal(piDriver.available, false);
  await assert.rejects(piDriver.steer({ text: 'hi' }), (err: unknown) => err instanceof HttpError && err.statusCode === 400);
  await assert.rejects(piDriver.respondInteraction('int-1', { decision: 'allow' }), (err: unknown) => err instanceof HttpError && err.statusCode === 400);
  await piDriver.close();
});

test('Runtime manages multi-harness driver lifecycle, mid-init delete, idle recycling, non-Pi models, commands, interactions, usage, and cross-agent handoff', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-runtime-driver-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const token = 'runtime-driver-test-token-32-chars-min';
  const headers = { authorization: `Bearer ${token}` };

  const createdDrivers = new Map<string, FakeCodexDriver>();
  let hangNextInit = false;
  let holdInteractionId: string | undefined;
  let emitResolvedInside = false;

  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => {
    const driver = new FakeCodexDriver(callbacks, {
      hangInitialize: hangNextInit,
      holdOnInteractionId: holdInteractionId,
      emitResolvedInsideRespond: emitResolvedInside,
    });
    createdDrivers.set(String(createdDrivers.size + 1), driver);
    return driver;
  });

  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Unregistered harness ('claude-code') returns 501 on snapshot and fails queued tasks cleanly
  const unregRes = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'claude-code', title: 'Unregistered Claude' },
  });
  assert.equal(unregRes.statusCode, 201, unregRes.body);
  const unregSession = unregRes.json<SessionRecord>();
  assert.equal(unregSession.harness, 'claude-code');
  assert.equal((await server.app.inject({ method: 'GET', url: `/sessions/${unregSession.id}`, headers })).statusCode, 501);

  // 2. Non-Pi session creation with custom thinkingLevel & harnessConfig
  const createCodex = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: {
      cwd,
      harness: 'codex',
      thinkingLevel: 'ultra',
      harnessConfig: { approvalPolicy: 'on-request' },
      title: 'Codex Main',
    },
  });
  assert.equal(createCodex.statusCode, 201, createCodex.body);
  const codexSession = createCodex.json<SessionRecord>();
  assert.equal(codexSession.harness, 'codex');
  assert.equal(codexSession.thinkingLevel, 'ultra');
  assert.deepEqual(codexSession.harnessConfig, { approvalPolicy: 'on-request' });

  // 3. Pending interaction lifecycle: 404 unknown -> run holds on interaction -> 200 respond -> 409 duplicate
  assert.equal((await server.app.inject({
    method: 'POST',
    url: `/sessions/${codexSession.id}/interactions/unknown-id/respond`,
    headers,
    payload: { decision: 'allow' },
  })).statusCode, 404);

  holdInteractionId = 'int-codex-1';
  emitResolvedInside = true;
  const promptRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${codexSession.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Run checks' },
  });
  assert.equal(promptRes.statusCode, 202, promptRes.body);
  const firstTask = promptRes.json<TaskRecord>();

  await waitUntil(
    () => server.store.listEvents(codexSession.id, 0).find(e => e.type === 'agent.interaction_requested'),
    'agent.interaction_requested event',
  );

  // Invalid respond body -> 400
  assert.equal((await server.app.inject({
    method: 'POST',
    url: `/sessions/${codexSession.id}/interactions/int-codex-1/respond`,
    headers,
    payload: { reason: 'missing decision/answers/updatedInput' },
  })).statusCode, 400);

  // Valid respond -> 200
  const respondRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${codexSession.id}/interactions/int-codex-1/respond`,
    headers,
    payload: { decision: 'allow', reason: 'approved by user' },
  });
  assert.equal(respondRes.statusCode, 200, respondRes.body);
  assert.deepEqual(respondRes.json(), { ok: true, interactionId: 'int-codex-1', status: 'resolved' });

  // Duplicate respond -> 409
  assert.equal((await server.app.inject({
    method: 'POST',
    url: `/sessions/${codexSession.id}/interactions/int-codex-1/respond`,
    headers,
    payload: { decision: 'deny' },
  })).statusCode, 409);

  await waitUntil(
    () => {
      const t = server.store.getTask(firstTask.id);
      return t && t.status === 'completed' ? t : undefined;
    },
    'firstTask completion',
  );

  // Driver emitted resolved inside respondInteraction -> only 1 resolved event published (deduplicated)
  const resolvedEvents = server.store.listEvents(codexSession.id, 0).filter(e => e.type === 'agent.interaction_resolved');
  assert.equal(resolvedEvents.length, 1);
  assert.equal(server.store.getSession(codexSession.id)?.externalSessionId, 'thread-abc');

  // Usage persisted with harness = 'codex' and non-double-prefixed requestId
  const usageReport = server.store.usageReport({ harness: 'codex' });
  assert.equal(usageReport.totals.totalTokens, 75);
  assert.equal(server.store.hasUsageEvent(codexSession.id, `turn-${firstTask.id}`), true);

  // 4. Non-Pi setSessionModel persists and forwards to running idle driver
  const modelRes = await server.app.inject({
    method: 'PATCH',
    url: `/sessions/${codexSession.id}/model`,
    headers,
    payload: { provider: 'openai', modelId: 'gpt-5.1-codex', thinkingLevel: 'xhigh', explicit: true },
  });
  assert.equal(modelRes.statusCode, 200, modelRes.body);
  assert.equal(server.store.getSession(codexSession.id)?.thinkingLevel, 'xhigh');
  assert.equal(createdDrivers.get('1')?.modelChanges.length, 1);

  // 5. listCommands delegates to active non-Pi driver
  const commandsRes = await server.app.inject({
    method: 'GET',
    url: `/sessions/${codexSession.id}/commands`,
    headers,
  });
  assert.equal(commandsRes.statusCode, 200, commandsRes.body);
  assert.ok(commandsRes.json<SlashCommandCatalog>().commands.some(c => c.invocation === '/review'));

  // 6. Cross-agent handoff via POST /sessions/:id/handoff with targetHarness
  holdInteractionId = undefined;
  const handoffRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${codexSession.id}/handoff`,
    headers,
    payload: {
      clientId: 'desktop',
      targetHarness: 'pi',
      title: 'Pi Followup',
      text: 'Continue implementation in Pi',
      submit: false,
      references: [{ path: 'src/runtime.ts', content: 'export class Runtime {}' }],
    },
  });
  assert.equal(handoffRes.statusCode, 201, handoffRes.body);
  const handoffBody = handoffRes.json<{ session: SessionRecord; task: TaskRecord | null }>();
  assert.equal(handoffBody.session.harness, 'pi');
  assert.equal(handoffBody.session.kind, 'orchestrator');
  assert.equal(server.store.getSession(codexSession.id)?.harness, 'codex');
  assert.ok(server.store.listEvents(codexSession.id, 0).some(e => e.type === 'session.handoff'));

  // 7. Cross-harness recycleIdleWorkers respects harness filter and closes idle driver
  await delay(20);
  await server.runtime.recycleIdleWorkers(codexSession.cwd, 'pi');
  assert.equal(createdDrivers.get('1')?.closed, false);
  await server.runtime.recycleIdleWorkers(codexSession.cwd, 'codex');
  assert.equal(createdDrivers.get('1')?.closed, true);

  // 8. Mid-initialization deleteSession cancels driver.close() cleanly
  hangNextInit = true;
  const midInitSession = await server.runtime.createSession(cwd, null, {
    title: 'Mid-init Delete',
    kind: 'orchestrator',
    parentSessionId: null,
    harness: 'codex',
  });
  server.runtime.submit(midInitSession.id, 'desktop', 'prompt', 'Will hang in init');
  const midDriver = await waitUntil(() => createdDrivers.get('2'), 'mid-init driver creation');
  const delRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${midInitSession.id}/delete`,
    headers,
  });
  assert.equal(delRes.statusCode, 200, delRes.body);
  assert.equal(midDriver.closed, true);
  assert.equal(server.store.getSession(midInitSession.id), undefined);
});

test('Runtime.handoffToHarness includes latest Turn 2 messages when source session has >600 events', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-handoff-many-events-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const token = 'runtime-handoff-test-token-32-chars';
  const headers = { authorization: `Bearer ${token}` };

  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => new FakeCodexDriver(callbacks));

  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const source = await server.runtime.createSession(cwd, null, {
    title: 'Long Session',
    kind: 'orchestrator',
    parentSessionId: null,
    harness: 'codex',
  });

  const now = new Date().toISOString();
  server.store.createTask({
    id: 'task-1',
    sessionId: source.id,
    clientId: 'desktop',
    kind: 'prompt',
    text: 'Turn 1',
    status: 'completed',
    error: null,
    createdAt: now,
    finishedAt: now,
  });
  server.store.createTask({
    id: 'task-2',
    sessionId: source.id,
    clientId: 'desktop',
    kind: 'prompt',
    text: 'Turn 2',
    status: 'completed',
    error: null,
    createdAt: now,
    finishedAt: now,
  });

  for (let i = 0; i < 600; i++) {
    server.store.appendEvent(source.id, 'task-1', 'agent.message_update', {
      harness: 'codex',
      role: 'assistant',
      textDelta: `chunk-${i} `,
    });
  }
  server.store.appendEvent(source.id, 'task-1', 'agent.message_end', {
    harness: 'codex',
    role: 'assistant',
    text: 'Turn 1 completed after 600 deltas',
  });
  server.store.appendEvent(source.id, 'task-2', 'agent.message_end', {
    harness: 'codex',
    role: 'assistant',
    text: 'Turn 2 latest critical context',
  });

  const handoffRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${source.id}/handoff`,
    headers,
    payload: {
      clientId: 'desktop',
      targetHarness: 'codex',
      text: 'Proceed from Turn 2',
      submit: true,
    },
  });
  assert.equal(handoffRes.statusCode, 201, handoffRes.body);
  const body = handoffRes.json<{ session: SessionRecord; task: TaskRecord | null }>();
  assert.ok(body.task);
  assert.match(body.task.text, /Turn 1 completed after 600 deltas/);
  assert.match(body.task.text, /Turn 2 latest critical context/);
  assert.match(body.task.text, /Proceed from Turn 2/);
});

test('Runtime.pendingInteractions isolates identical interactionIds across concurrent sessions and POST /sessions validates deviceId', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-concurrent-interactions-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const token = 'runtime-interactions-test-token-32c';
  const headers = { authorization: `Bearer ${token}` };

  const drivers: FakeCodexDriver[] = [];
  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => {
    const driver = new FakeCodexDriver(callbacks, { holdOnInteractionId: '1' });
    drivers.push(driver);
    return driver;
  });

  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  // Verify POST /sessions accepts matching deviceId and rejects mismatched deviceId
  assert.equal((await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'codex', deviceId: 'wrong-device' },
  })).statusCode, 403);

  const resA = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'codex', title: 'Session A', deviceId: 'local' },
  });
  assert.equal(resA.statusCode, 201, resA.body);
  const sessionA = resA.json<SessionRecord>();

  const resB = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'codex', title: 'Session B' },
  });
  assert.equal(resB.statusCode, 201, resB.body);
  const sessionB = resB.json<SessionRecord>();

  const taskARes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${sessionA.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Task A' },
  });
  assert.equal(taskARes.statusCode, 202, taskARes.body);
  const taskA = taskARes.json<TaskRecord>();

  const taskBRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${sessionB.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Task B' },
  });
  assert.equal(taskBRes.statusCode, 202, taskBRes.body);
  const taskB = taskBRes.json<TaskRecord>();

  await waitUntil(
    () => server.store.listEvents(sessionA.id, 0).find(e => e.type === 'agent.interaction_requested'),
    'Session A interaction_requested',
  );
  await waitUntil(
    () => server.store.listEvents(sessionB.id, 0).find(e => e.type === 'agent.interaction_requested'),
    'Session B interaction_requested',
  );

  // Resolve Session A's interaction "1" -> must not affect Session B's interaction "1"
  const respondA = await server.app.inject({
    method: 'POST',
    url: `/sessions/${sessionA.id}/interactions/1/respond`,
    headers,
    payload: { decision: 'allow' },
  });
  assert.equal(respondA.statusCode, 200, respondA.body);

  await waitUntil(
    () => {
      const tA = server.store.getTask(taskA.id);
      return tA && tA.status === 'completed' ? tA : undefined;
    },
    'Task A completion',
  );
  const driverA = drivers.find(d => d.initializedConfig?.sessionId === sessionA.id);
  const driverB = drivers.find(d => d.initializedConfig?.sessionId === sessionB.id);
  assert.ok(driverA && driverB);
  assert.equal(server.store.getTask(taskB.id)?.status, 'running');
  assert.equal(driverB.interactionsResponded.length, 0);

  // Resolve Session B's interaction "1" independently
  const respondB = await server.app.inject({
    method: 'POST',
    url: `/sessions/${sessionB.id}/interactions/1/respond`,
    headers,
    payload: { decision: 'deny' },
  });
  assert.equal(respondB.statusCode, 200, respondB.body);

  await waitUntil(
    () => {
      const tB = server.store.getTask(taskB.id);
      return tB && tB.status === 'completed' ? tB : undefined;
    },
    'Task B completion',
  );

  assert.equal(driverA.interactionsResponded.length, 1);
  assert.equal(driverA.interactionsResponded[0]?.interactionId, '1');
  assert.equal(driverA.interactionsResponded[0]?.response.decision, 'allow');
  assert.equal(driverB.interactionsResponded.length, 1);
  assert.equal(driverB.interactionsResponded[0]?.interactionId, '1');
  assert.equal(driverB.interactionsResponded[0]?.response.decision, 'deny');
});

test('GET /models aggregates installed harnesses, injects Echora MCP servers into drivers, and recycles idle workers on MCP/account updates', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-runtime-m6-'));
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
  await writeFile(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        echora: {
          baseUrl: 'http://127.0.0.1:9/v1',
          api: 'openai-completions',
          apiKey: 'test-key',
          models: [{ id: 'pi-test-model', name: 'Pi Test Model', reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 2048 }],
        },
      },
    }),
    'utf8',
  );
  await writeFile(
    join(agentDir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'echora', defaultModel: 'pi-test-model', defaultThinkingLevel: 'medium' }),
    'utf8',
  );

  const createdCodex: FakeCodexDriver[] = [];
  const driverRegistry = new DriverRegistry();
  registerDefaultDrivers(driverRegistry, {
    homedir: home,
    env: { PATH: '', HOME: home, ECHORA_OFFLINE_PROBE_ONLY: '1' },
  });
  driverRegistry.registerDriver('codex', (callbacks) => {
    const d = new FakeCodexDriver(callbacks);
    createdCodex.push(d);
    return d;
  });
  driverRegistry.registerProbe('codex', async () => ({
    id: 'codex',
    displayName: 'Codex',
    installed: true,
    version: '0.173.0',
    executablePath: null, // uses offline curated fallback
    authStatus: 'authenticated',
    capabilities: {
      streaming: true, resume: true, fork: true, images: true, embeddedResources: false,
      reasoningEffort: true, mcp: true, subagents: true, interactiveApprovals: true, userInput: true,
    },
    healthMessage: null,
    checkedAt: '2026-12-02T00:00:00.000Z',
  }));
  driverRegistry.registerProbe('claude-code', async () => ({
    id: 'claude-code',
    displayName: 'Claude Code',
    installed: true,
    version: '2.1.328',
    executablePath: null,
    authStatus: 'authenticated',
    capabilities: {
      streaming: true, resume: true, fork: true, images: true, embeddedResources: false,
      reasoningEffort: true, mcp: true, subagents: true, interactiveApprovals: true, userInput: true,
    },
    healthMessage: null,
    checkedAt: '2026-12-02T00:00:00.000Z',
  }));
  driverRegistry.registerProbe('antigravity', async () => ({
    id: 'antigravity',
    displayName: 'Antigravity',
    installed: false,
    version: null,
    executablePath: null,
    authStatus: 'unavailable',
    capabilities: {
      streaming: true, resume: true, fork: false, images: true, embeddedResources: true,
      reasoningEffort: true, mcp: true, subagents: false, interactiveApprovals: true, userInput: true,
    },
    healthMessage: 'not installed',
    checkedAt: '2026-12-02T00:00:00.000Z',
  }));

  const token = 'runtime-m6-test-token-32-chars-minimum';
  const headers = { authorization: `Bearer ${token}` };
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: home,
    env: { PATH: '', HOME: home, ECHORA_OFFLINE_PROBE_ONLY: '1' },
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Multi-harness GET /models includes installed harnesses (pi, codex, claude-code) & excludes uninstalled (antigravity)
  const modelsRes = await server.app.inject({ method: 'GET', url: '/models', headers });
  assert.equal(modelsRes.statusCode, 200, modelsRes.body);
  const catalog = modelsRes.json<ModelCatalog>();
  assert.ok(catalog.byHarness?.pi?.models.some((m) => m.modelId === 'pi-test-model'));
  assert.ok(catalog.byHarness?.codex?.models.some((m) => m.harness === 'codex' && (m.effortLevels?.length ?? 0) > 0));
  assert.ok(catalog.byHarness?.['claude-code']?.models.some((m) => m.harness === 'claude-code'));
  assert.equal(catalog.byHarness?.antigravity, undefined);
  assert.equal(catalog.models.some((m) => m.harness === 'antigravity'), false);

  const codexOnly = await server.app.inject({ method: 'GET', url: '/models?harness=codex', headers });
  assert.equal(codexOnly.statusCode, 200);
  assert.equal(codexOnly.json<ModelCatalog>().models.every((m) => m.harness === 'codex'), true);
  assert.equal((await server.app.inject({ method: 'GET', url: '/models?deviceId=other', headers })).statusCode, 403);

  // 2. Add Echora project MCP server -> starts Codex session -> driver receives customMcpServers
  const addMcp = await server.app.inject({
    method: 'POST',
    url: '/custom/mcp/servers',
    headers,
    payload: {
      name: 'echora-local-mcp',
      scope: 'project',
      projectCwd: cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'console.log("v1")'],
      env: [{ key: 'MCP_API_KEY', value: 'secret-mcp-val' }],
      enabled: true,
    },
  });
  assert.equal(addMcp.statusCode, 201);

  const sessionRes = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'codex', title: 'MCP Injection Session' },
  });
  assert.equal(sessionRes.statusCode, 201);
  const session = sessionRes.json<SessionRecord>();

  const p1 = await server.app.inject({
    method: 'POST',
    url: `/sessions/${session.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Turn 1' },
  });
  assert.equal(p1.statusCode, 202);
  const t1 = p1.json<TaskRecord>();
  await waitUntil(() => {
    const t = server.store.getTask(t1.id);
    return t?.status === 'completed' ? t : undefined;
  }, 'Turn 1 completion');

  assert.equal(createdCodex.length, 1);
  assert.deepEqual(createdCodex[0]!.initializedConfig?.customMcpServers?.['echora-local-mcp'], {
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', 'console.log("v1")'],
    env: { MCP_API_KEY: 'secret-mcp-val' },
  });

  // 3. Patch MCP with keepExisting=true -> synchronously recycles idle Codex driver -> Turn 2 spawns fresh driver with updated args & preserved secret
  const patchMcp = await server.app.inject({
    method: 'PATCH',
    url: '/custom/mcp/servers/echora-local-mcp',
    headers,
    payload: {
      scope: 'project',
      projectCwd: cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'console.log("v2")'],
      env: [{ key: 'MCP_API_KEY', keepExisting: true }],
      enabled: true,
    },
  });
  assert.equal(patchMcp.statusCode, 200);
  assert.equal(createdCodex[0]!.closed, true, 'idle Codex driver must be closed synchronously by recycleIdleWorkers');

  const p2 = await server.app.inject({
    method: 'POST',
    url: `/sessions/${session.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Turn 2' },
  });
  assert.equal(p2.statusCode, 202);
  const t2 = p2.json<TaskRecord>();
  await waitUntil(() => {
    const t = server.store.getTask(t2.id);
    return t?.status === 'completed' ? t : undefined;
  }, 'Turn 2 completion');

  assert.equal(createdCodex.length, 2);
  assert.deepEqual(createdCodex[1]!.initializedConfig?.customMcpServers?.['echora-local-mcp'], {
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', 'console.log("v2")'],
    env: { MCP_API_KEY: 'secret-mcp-val' },
  });

  // 4. Account change also recycles idle drivers
  const acctRes = await server.app.inject({
    method: 'POST',
    url: '/account/default',
    headers,
    payload: { providerId: 'echora', modelId: 'pi-test-model' },
  });
  assert.equal(acctRes.statusCode, 200);
  assert.equal(createdCodex[1]!.closed, true);
});

test('createServer / Runtime enforces explicit options.homedir over inherited env.HOME in spawned default drivers', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-runtime-homedir-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const tempHome = join(root, 'isolated-home');
  const binDir = join(root, 'bin');
  const stateDir = join(root, 'fake-codex-state');
  const capturedHomeFile = join(root, 'captured-home.txt');
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(tempHome, { recursive: true }),
    mkdir(binDir, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
  ]);

  const fakeCodexServer = resolve('test/fixtures/fake-codex-app-server.mjs');
  const codexBin = join(binDir, 'codex');
  await writeFile(
    codexBin,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "codex-cli 0.173.0"; exit 0; fi',
      `printf '%s' "$HOME" > "${capturedHomeFile}"`,
      `exec "${process.execPath}" "${fakeCodexServer}" "$@"`,
    ].join('\n'),
    'utf8',
  );
  await chmod(codexBin, 0o755);

  const token = 'runtime-homedir-test-token-32-chars';
  const headers = { authorization: `Bearer ${token}` };
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: tempHome,
    env: {
      ...process.env,
      HOME: '/tmp/inherited-process-home-should-not-leak',
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ECHORA_FAKE_CODEX_STATE_DIR: stateDir,
      ECHORA_FAKE_CODEX_LOG: join(stateDir, 'invocations.jsonl'),
      ECHORA_OFFLINE_PROBE_ONLY: '1',
    },
  });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const sessionRes = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'codex', title: 'Homedir Isolation Session' },
  });
  assert.equal(sessionRes.statusCode, 201, sessionRes.body);
  const session = sessionRes.json<SessionRecord>();

  const promptRes = await server.app.inject({
    method: 'POST',
    url: `/sessions/${session.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Check HOME isolation' },
  });
  assert.equal(promptRes.statusCode, 202, promptRes.body);
  const task = promptRes.json<TaskRecord>();

  await waitUntil(() => {
    const tRec = server.store.getTask(task.id);
    return tRec?.status === 'completed' || tRec?.status === 'failed' ? tRec : undefined;
  }, 'Codex homedir isolation task completion');

  const finalTask = server.store.getTask(task.id);
  assert.equal(finalTask?.status, 'completed', finalTask?.error ?? 'task failed');
  const observedHome = await readFile(capturedHomeFile, 'utf8');
  assert.equal(observedHome, tempHome, 'spawned default codex driver must receive options.homedir as HOME');
});

test('Runtime Claude same-harness fork does not re-fork on idle recycle or server restart and preserves forkSession:false override', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-claude-fork-recycle-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  const mockStateDir = join(root, 'mock-state');
  const logFile = join(mockStateDir, 'invocations.jsonl');
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(mockStateDir, { recursive: true }),
  ]);

  const mockClaudeCli = fileURLToPath(new URL('./fixtures/mock-claude-cli.mjs', import.meta.url));
  const token = 'claude-fork-recycle-test-token-32';
  const headers = { authorization: `Bearer ${token}` };

  const bootServer = async () => {
    const driverEnv = createOfflineTestEnv(home, {
      MOCK_CLAUDE_STATE_DIR: mockStateDir,
      MOCK_CLAUDE_LOG_FILE: logFile,
    });
    const driverRegistry = new DriverRegistry();
    driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
    registerClaudeDriver(driverRegistry, {
      driver: {
        executablePath: mockClaudeCli,
        homedir: home,
        env: driverEnv,
      },
      probe: {
        homedir: home,
        env: createOfflineTestEnv(home),
        execPath: process.execPath,
        systemBinDirs: [],
      },
    });
    driverRegistry.registerProbe('codex', createOfflineMockProbe('codex'));
    driverRegistry.registerProbe('antigravity', createOfflineMockProbe('antigravity'));
    return createServer({
      dataDir,
      agentDir,
      token,
      homedir: home,
      env: driverEnv,
      driverRegistry,
    });
  };

  type ClaudeInvocationLog = {
    resumeId: string | null;
    forkSession: boolean;
    sessionId: string;
    prompts: Array<{ text: string }>;
  };
  const readLogs = async (): Promise<ClaudeInvocationLog[]> => {
    const raw = await readFile(logFile, 'utf8');
    return raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as ClaudeInvocationLog);
  };
  const latestLogForPrompt = async (snippet: string): Promise<ClaudeInvocationLog> => {
    const logs = await readLogs();
    const matches = logs.filter(l => l.prompts.some(p => p.text.includes(snippet)));
    assert.ok(matches.length > 0, `Expected mock-claude log containing prompt "${snippet}"`);
    return matches[matches.length - 1]!;
  };

  const s1 = await bootServer();
  let s2: Awaited<ReturnType<typeof createServer>> | null = null;
  t.after(async () => {
    await s1.app.close().catch(() => {});
    await s2?.app.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  // 1. Seed source Claude session
  const srcRes = await s1.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'claude-code', title: 'Claude Source' },
  });
  assert.equal(srcRes.statusCode, 201, srcRes.body);
  const srcSession = srcRes.json<SessionRecord>();
  const srcPrompt = await s1.app.inject({
    method: 'POST',
    url: `/sessions/${srcSession.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Seed source' },
  });
  assert.equal(srcPrompt.statusCode, 202, srcPrompt.body);
  const srcTask = srcPrompt.json<TaskRecord>();
  await waitUntil(() => {
    const rec = s1.store.getTask(srcTask.id);
    return rec && ['completed', 'failed'].includes(rec.status) ? rec : undefined;
  }, 'source turn completion');
  const srcExtId = s1.store.getSession(srcSession.id)?.externalSessionId;
  assert.ok(srcExtId);

  // 2. Same-harness handoff -> Turn 1 forks with --fork-session
  const handoffRes = await s1.app.inject({
    method: 'POST',
    url: `/sessions/${srcSession.id}/handoff`,
    headers,
    payload: { clientId: 'desktop', targetHarness: 'claude-code', text: 'Forked branch' },
  });
  assert.equal(handoffRes.statusCode, 201, handoffRes.body);
  const { session: forkedSession, task: forkTask1 } = handoffRes.json<{ session: SessionRecord; task: TaskRecord | null }>();
  assert.ok(forkTask1);
  await waitUntil(() => {
    const rec = s1.store.getTask(forkTask1.id);
    return rec && ['completed', 'failed'].includes(rec.status) ? rec : undefined;
  }, 'fork turn 1 completion');

  const extIdAfterTurn1 = s1.store.getSession(forkedSession.id)?.externalSessionId;
  assert.ok(extIdAfterTurn1 && extIdAfterTurn1 !== srcExtId);
  const forkTurn1Log = await latestLogForPrompt('Forked branch');
  assert.equal(forkTurn1Log.resumeId, srcExtId);
  assert.equal(forkTurn1Log.forkSession, true);

  // 3. Recycle idle workers -> Turn 2 must resume extIdAfterTurn1 WITHOUT --fork-session
  await s1.runtime.recycleIdleWorkers(forkedSession.cwd, 'claude-code');
  const turn2Res = await s1.app.inject({
    method: 'POST',
    url: `/sessions/${forkedSession.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Post-recycle turn 2' },
  });
  assert.equal(turn2Res.statusCode, 202, turn2Res.body);
  const forkTask2 = turn2Res.json<TaskRecord>();
  await waitUntil(() => {
    const rec = s1.store.getTask(forkTask2.id);
    return rec && ['completed', 'failed'].includes(rec.status) ? rec : undefined;
  }, 'fork turn 2 after recycle');

  assert.equal(s1.store.getSession(forkedSession.id)?.externalSessionId, extIdAfterTurn1);
  const forkTurn2Log = await latestLogForPrompt('Post-recycle turn 2');
  assert.equal(forkTurn2Log.resumeId, extIdAfterTurn1);
  assert.equal(forkTurn2Log.forkSession, false);

  // 4. Direct legacy forkSession: true session creation consumes forkSession after Turn 1 commit
  const legacySession = await s1.runtime.createSession(cwd, null, {
    title: 'Legacy ForkSession Flag',
    kind: 'orchestrator',
    parentSessionId: null,
    harness: 'claude-code',
    externalSessionId: srcExtId,
    harnessConfig: { forkSession: true, permissionMode: 'default' },
  });
  const legacyTurn1 = (await s1.app.inject({
    method: 'POST',
    url: `/sessions/${legacySession.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Legacy turn 1' },
  })).json<TaskRecord>();
  await waitUntil(() => {
    const rec = s1.store.getTask(legacyTurn1.id);
    return rec && ['completed', 'failed'].includes(rec.status) ? rec : undefined;
  }, 'legacy fork turn 1');

  const legacyForkedExtId = s1.store.getSession(legacySession.id)?.externalSessionId;
  assert.ok(legacyForkedExtId && legacyForkedExtId !== srcExtId);
  assert.deepEqual(s1.store.getSession(legacySession.id)?.harnessConfig, { permissionMode: 'default' });

  // 5. Server restart on same dataDir -> Turn 3 on forkedSession & Turn 2 on legacySession both resume without --fork-session
  await s1.app.close();
  s2 = await bootServer();

  const restartTurnRes = await s2.app.inject({
    method: 'POST',
    url: `/sessions/${forkedSession.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Post-restart turn 3' },
  });
  assert.equal(restartTurnRes.statusCode, 202, restartTurnRes.body);
  const restartTask = restartTurnRes.json<TaskRecord>();
  await waitUntil(() => {
    const rec = s2!.store.getTask(restartTask.id);
    return rec && ['completed', 'failed'].includes(rec.status) ? rec : undefined;
  }, 'fork turn 3 after restart');
  assert.equal(s2.store.getSession(forkedSession.id)?.externalSessionId, extIdAfterTurn1);
  const restartLog = await latestLogForPrompt('Post-restart turn 3');
  assert.equal(restartLog.resumeId, extIdAfterTurn1);
  assert.equal(restartLog.forkSession, false);

  const legacyTurn2Res = await s2.app.inject({
    method: 'POST',
    url: `/sessions/${legacySession.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Legacy post-restart turn 2' },
  });
  const legacyTurn2 = legacyTurn2Res.json<TaskRecord>();
  await waitUntil(() => {
    const rec = s2!.store.getTask(legacyTurn2.id);
    return rec && ['completed', 'failed'].includes(rec.status) ? rec : undefined;
  }, 'legacy turn 2 after restart');
  assert.equal(s2.store.getSession(legacySession.id)?.externalSessionId, legacyForkedExtId);
  const legacy2Log = await latestLogForPrompt('Legacy post-restart turn 2');
  assert.equal(legacy2Log.resumeId, legacyForkedExtId);
  assert.equal(legacy2Log.forkSession, false);

  // 6. Explicit harnessConfig: { forkSession: false } on handoff resumes srcExtId directly without --fork-session
  const noForkRes = await s2.app.inject({
    method: 'POST',
    url: `/sessions/${srcSession.id}/handoff`,
    headers,
    payload: {
      clientId: 'desktop',
      targetHarness: 'claude-code',
      text: 'Resume without fork',
      harnessConfig: { forkSession: false },
    },
  });
  assert.equal(noForkRes.statusCode, 201, noForkRes.body);
  const { session: noForkSession, task: noForkTask } = noForkRes.json<{ session: SessionRecord; task: TaskRecord | null }>();
  assert.ok(noForkTask);
  await waitUntil(() => {
    const rec = s2!.store.getTask(noForkTask.id);
    return rec && ['completed', 'failed'].includes(rec.status) ? rec : undefined;
  }, 'no-fork handoff turn');
  assert.equal(s2.store.getSession(noForkSession.id)?.externalSessionId, srcExtId);
  const noForkLog = await latestLogForPrompt('Resume without fork');
  assert.equal(noForkLog.resumeId, srcExtId);
  assert.equal(noForkLog.forkSession, false);
});

test('Runtime.respondInteraction cleans up pendingInteractions when driver.respondInteraction throws', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-respond-throw-'));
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

  let releaseTurn!: () => void;
  class ThrowingRespondDriver extends FakeCodexDriver {
    override async run(task: TaskRecord): Promise<DriverRunResult> {
      const gate = new Promise<void>(r => { releaseTurn = r; });
      (this as unknown as { callbacks: DriverCallbacks }).callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.interaction_requested',
        data: {
          harness: 'codex',
          interactionId: 'int-throw-1',
          kind: 'approval',
          title: 'Run command?',
          command: 'ls',
        },
      });
      await gate;
      return { status: 'completed', error: null };
    }
    override async respondInteraction(): Promise<void> {
      throw new HttpError(404, 'Interaction not found on driver RPC');
    }
  }

  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => new ThrowingRespondDriver(callbacks));

  const token = 'respond-throw-test-token-32-chars-min';
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
  });
  t.after(async () => {
    releaseTurn?.();
    await server.app.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const session = await server.runtime.createSession(cwd, null, {
    title: 'Respond Throw',
    kind: 'orchestrator',
    parentSessionId: null,
    harness: 'codex',
  });
  const task = server.runtime.submit(session.id, 'desktop', 'prompt', 'Trigger interaction');

  await waitUntil(() => {
    const events = server.store.listEvents(session.id, 0);
    return events.some(e => e.type === 'agent.interaction_requested') ? true : undefined;
  }, 'interaction_requested');

  await assert.rejects(
    server.runtime.respondInteraction(session.id, 'int-throw-1', { decision: 'allow' }),
    /Interaction not found on driver RPC/,
  );

  // Stale pending interaction must be cleared and agent.interaction_resolved published
  const eventsAfterThrow = server.store.listEvents(session.id, 0);
  const resolvedEvt = eventsAfterThrow.find(
    e => e.type === 'agent.interaction_resolved' && (e.data as { interactionId?: string }).interactionId === 'int-throw-1',
  );
  assert.ok(resolvedEvt, 'agent.interaction_resolved must be emitted when driver.respondInteraction throws');
  assert.equal((resolvedEvt.data as { resolution?: string }).resolution, 'cancelled');

  // Second respond attempt must see 409 already resolved rather than leaking pending entry
  await assert.rejects(
    server.runtime.respondInteraction(session.id, 'int-throw-1', { decision: 'allow' }),
    (err: unknown) => err instanceof HttpError && err.statusCode === 409,
  );

  releaseTurn();
  await waitUntil(() => {
    const rec = server.store.getTask(task.id);
    return rec?.status === 'completed' ? rec : undefined;
  }, 'task completion');
});

test('Runtime.recycleIdleWorkers resolves symlinks and git worktree containment', async (t: TestContext) => {
  const execFileAsync = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), 'echora-recycle-wt-'));
  const realRepo = join(root, 'real-repo');
  const linkRepo = join(root, 'link-repo');
  const worktreeDir = join(root, 'wt-1');
  const otherRepo = join(root, 'other-repo');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await Promise.all([
    mkdir(realRepo, { recursive: true }),
    mkdir(otherRepo, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);

  await execFileAsync('git', ['init', '-b', 'main', realRepo]);
  await execFileAsync('git', ['-C', realRepo, 'config', 'user.name', 'Echora Test']);
  await execFileAsync('git', ['-C', realRepo, 'config', 'user.email', 'echora@example.test']);
  await writeFile(join(realRepo, 'README.md'), '# Repo\n');
  await execFileAsync('git', ['-C', realRepo, 'add', '.']);
  await execFileAsync('git', ['-C', realRepo, 'commit', '-m', 'init']);
  await execFileAsync('git', ['-C', realRepo, 'worktree', 'add', '-b', 'wt-branch', worktreeDir]);
  await symlink(realRepo, linkRepo);

  const driversByCwd = new Map<string, FakeCodexDriver>();
  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => {
    const d = new FakeCodexDriver(callbacks);
    const origInit = d.initialize.bind(d);
    d.initialize = async (cfg) => {
      driversByCwd.set(cfg.cwd, d);
      return origInit(cfg);
    };
    return d;
  });

  const server = await createServer({
    dataDir,
    agentDir,
    token: 'recycle-wt-test-token-32-chars-min',
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const orch = await server.runtime.createSession(realRepo, null, {
    title: 'Orch', kind: 'orchestrator', parentSessionId: null, harness: 'codex',
  });
  const wtWorker = await server.runtime.createSession(worktreeDir, null, {
    title: 'WT Worker', kind: 'worker', parentSessionId: orch.id, harness: 'codex',
  });
  const unrelated = await server.runtime.createSession(otherRepo, null, {
    title: 'Other', kind: 'orchestrator', parentSessionId: null, harness: 'codex',
  });

  const tOrch = server.runtime.submit(orch.id, 'desktop', 'prompt', 'warm orch');
  const tWt = server.runtime.dispatchToWorker(orch.id, wtWorker.id, 'desktop', 'warm wt');
  const tOther = server.runtime.submit(unrelated.id, 'desktop', 'prompt', 'warm other');
  await waitUntil(() => (
    server.store.getTask(tOrch.id)?.status === 'completed'
    && server.store.getTask(tWt.id)?.status === 'completed'
    && server.store.getTask(tOther.id)?.status === 'completed'
  ) ? true : undefined, 'all idle drivers warmed');

  // Call recycleIdleWorkers with unresolved symlink path -> must close BOTH orch (realpath match) AND wtWorker (git worktree match), leaving unrelated untouched!
  await server.runtime.recycleIdleWorkers(linkRepo);

  const orchDriver = driversByCwd.get(orch.cwd)!;
  const wtDriver = driversByCwd.get(wtWorker.cwd)!;
  const otherDriver = driversByCwd.get(unrelated.cwd)!;
  assert.equal(orchDriver.closed, true, 'symlinked repo root idle driver must be recycled');
  assert.equal(wtDriver.closed, true, 'git worktree idle worker driver must be recycled');
  assert.equal(otherDriver.closed, false, 'unrelated repo idle driver must remain open');
});
