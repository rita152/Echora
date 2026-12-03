import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DriverExitError,
  DriverTaskInterruptedError,
  type DriverEventPayload,
  type DriverSessionConfig,
} from '../src/agent-driver.js';
import { createCliRenderState, renderEvent } from '../src/cli.js';
import { ConversationProjector, promptWithReferences } from '../src/conversation.js';
import type { EventRecord, SessionRecord, SlashCommandCatalog, TaskRecord } from '../src/domain.js';
import {
  CODEX_HARNESS_CAPABILITIES,
  CodexSessionDriver,
  createCodexDriverFactory,
  createCodexHarnessProbe,
  listCodexModels,
  probeCodexAuthOffline,
  probeCodexHarness,
  readCodexAccountAndLimits,
  type CodexV2,
} from '../src/drivers/codex/index.js';
import { DriverRegistry } from '../src/drivers/registry.js';
import { HttpError } from '../src/errors.js';
import { createServer } from '../src/server.js';
import {
  createOfflineHarnessRegistry,
  createOfflineMockProbe,
  createOfflineTestEnv,
} from './fixtures/isolated-server.js';

const FAKE_CODEX_SERVER = resolve('test/fixtures/fake-codex-app-server.mjs');

async function createFakeCodexEnv(root: string): Promise<{
  executablePath: string;
  stateDir: string;
  logFile: string;
  homeDir: string;
  codexHome: string;
  env: NodeJS.ProcessEnv;
}> {
  const binDir = join(root, 'bin');
  const stateDir = join(root, 'fake-codex-state');
  const homeDir = join(root, 'home');
  const codexHome = join(homeDir, '.codex');
  const logFile = join(stateDir, 'invocations.jsonl');
  await mkdir(binDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });

  // Wrapper invokes node directly via process.execPath so tests work regardless of PATH.
  const wrapperPath = join(binDir, 'codex');
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX_SERVER}" "$@"\n`,
    'utf8',
  );
  await chmod(wrapperPath, 0o755);

  return {
    executablePath: wrapperPath,
    stateDir,
    logFile,
    homeDir,
    codexHome,
    env: {
      ...process.env,
      HOME: homeDir,
      CODEX_HOME: codexHome,
      ECHORA_FAKE_CODEX_STATE_DIR: stateDir,
      ECHORA_FAKE_CODEX_LOG: logFile,
    },
  };
}

function makeTask(sessionId: string, text: string, kind: TaskRecord['kind'] = 'prompt', id = `task-${Date.now()}-${Math.random()}`): TaskRecord {
  return {
    id,
    sessionId,
    clientId: 'test-client',
    kind,
    text,
    status: 'running',
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };
}

async function waitUntil<T>(fn: () => (T | undefined | null | false) | Promise<T | undefined | null | false>, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('CodexSessionDriver lifecycle: start, MCP env isolation, @refs, localImage, setModel, steer, compact, fork, resume, and close cleanup', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-lifecycle-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  const fake = await createFakeCodexEnv(root);

  // Create a skill under .agents/skills/ to test skills/list
  const skillDir = join(cwd, '.agents', 'skills', 'deploy-check');
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), '# Deploy Check\nVerify deployment.', 'utf8');

  // Record initial mtime/contents of fake ~/.codex/config.toml to ensure zero mutation
  const configTomlPath = join(fake.codexHome, 'config.toml');
  await writeFile(configTomlPath, 'model = "gpt-5.3-codex"\n', 'utf8');

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const events: DriverEventPayload[] = [];
  const exitErrors: Error[] = [];
  const driver = new CodexSessionDriver(
    {
      onEvent: (evt) => events.push(evt),
      onExit: (err) => exitErrors.push(err),
    },
    {
      executablePath: fake.executablePath,
      env: fake.env,
    },
  );
  t.after(async () => { await driver.close(); });

  const baseConfig: DriverSessionConfig = {
    sessionId: 'sess-codex-1',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
    agentDir: join(root, 'agent'),
    enableScheduleTool: true,
    enableWorktreeWorkerTool: true,
    mcpBridge: {
      url: 'http://127.0.0.1:4444/mcp/host',
      token: 'super-secret-mcp-token-value',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      stdioCommand: process.execPath,
      stdioArgs: ['cli.js', 'mcp-host'],
      stdioEnv: { ECHORA_MCP_URL: 'http://127.0.0.1:4444/mcp/host', ECHORA_MCP_TOKEN: 'super-secret-mcp-token-value' },
    },
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
    thinkingLevel: 'medium',
  };

  const ready = await driver.initialize(baseConfig);
  assert.equal(driver.available, true);
  assert.ok(ready.externalSessionId?.startsWith('thread_'));
  assert.deepEqual(ready.model, { provider: 'openai', modelId: 'gpt-5.3-codex' });
  assert.equal(ready.thinkingLevel, 'medium');

  const extIdEvt = events.find(e => e.type === 'session_external_id');
  assert.ok(extIdEvt && extIdEvt.type === 'session_external_id');
  assert.equal(extIdEvt.externalSessionId, ready.externalSessionId);

  // Verify token passed via env, NEVER in CLI args, and ~/.codex/config.toml untouched
  const logLines = (await readFile(fake.logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  const startup = logLines.find(l => l.type === 'startup');
  assert.ok(startup);
  assert.equal(startup.hasTokenInEnv, true);
  assert.equal(JSON.stringify(startup.argv).includes('super-secret-mcp-token-value'), false);
  assert.equal(await readFile(configTomlPath, 'utf8'), 'model = "gpt-5.3-codex"\n');

  // Idle steer must fail with 409
  await assert.rejects(
    driver.steer({ text: 'too early' }),
    (err: unknown) => err instanceof HttpError && err.statusCode === 409,
  );

  // setModel updates model + effort for subsequent turn/start
  const newModel = await driver.setModel({ provider: 'openai', modelId: 'gpt-5.1-codex-mini' }, 'high');
  assert.deepEqual(newModel, { model: { provider: 'openai', modelId: 'gpt-5.1-codex-mini' }, thinkingLevel: 'high' });

  // snapshot & listCommands
  const snap = await driver.snapshot() as Record<string, unknown>;
  assert.equal(snap.harness, 'codex');
  assert.equal(snap.threadId, ready.externalSessionId);
  const catalog = await driver.listCommands(cwd);
  assert.ok(catalog?.skills?.some(s => s.name === 'deploy-check'));
  assert.ok(catalog?.commands?.some(c => c.invocation === '/skill:deploy-check'));

  // Run with @references + localImage + invalid JSON line tolerance
  const refPrompt = promptWithReferences('Inspect @src/app.ts [scenario:invalid-json]', [
    { path: 'src/app.ts', content: 'export const x = 1;', kind: 'text' },
  ]);
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64').toString('base64');
  const res1 = await driver.run(makeTask('sess-codex-1', refPrompt, 'prompt', 't-1'), [
    { type: 'image', data: tinyPng, mimeType: 'image/png' },
  ]);
  assert.equal(res1.status, 'completed');

  const endEvt1 = events.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(endEvt1 && endEvt1.type === 'normalized');
  const finalText1 = String(endEvt1.data.text);
  assert.match(finalText1, /<reference path="src\/app\.ts"/);
  assert.match(finalText1, /model=gpt-5\.1-codex-mini/);
  assert.match(finalText1, /effort=high/);
  assert.match(finalText1, /images=1/);

  // Mid-turn steer
  const slowPromise = driver.run(makeTask('sess-codex-1', 'Slow task [scenario:slow:400]', 'prompt', 't-2'));
  await waitUntil(async () => {
    const s = await driver.snapshot() as { activeTurnId: string | null };
    return s.activeTurnId ? true : false;
  }, 'activeTurnId for steer');
  await driver.steer({ text: 'focus on tests' });
  const slowRes = await slowPromise;
  assert.equal(slowRes.status, 'completed');
  const endEvt2 = events.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(endEvt2 && endEvt2.type === 'normalized');
  assert.match(String(endEvt2.data.text), /steered=\[focus on tests\]/);

  // Compaction resolves cleanly without turn/completed
  const compactRes = await driver.compact();
  assert.equal(compactRes.status, 'completed');

  // Fork active thread
  const forked = await driver.fork();
  assert.ok(forked.thread.id.startsWith('thread_'));
  assert.equal(forked.thread.forkedFromId, ready.externalSessionId);

  // Continue task kind uses defaultContinuePrompt when text is empty
  const contRes = await driver.run(makeTask('sess-codex-1', '', 'continue', 't-cont'));
  assert.equal(contRes.status, 'completed');
  const contEnd = events.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(contEnd && contEnd.type === 'normalized');
  assert.match(String(contEnd.data.text), /继续上一次未完成的工作/);

  // Close driver & verify temp image files are cleaned up
  await driver.close();
  assert.equal(driver.available, false);
  assert.equal(exitErrors.length, 1);
  const { readdirSync } = await import('node:fs');
  const remainingImages = readdirSync(join(sessionDir, 'codex-images'));
  assert.equal(remainingImages.length, 0);

  // Fork via harnessConfig.forkFromSessionId on initialize()
  const forkInitDriver = new CodexSessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    { executablePath: fake.executablePath, env: fake.env },
  );
  t.after(async () => { await forkInitDriver.close(); });
  const forkInitReady = await forkInitDriver.initialize({
    ...baseConfig,
    externalSessionId: null,
    harnessConfig: { forkFromSessionId: ready.externalSessionId },
  });
  assert.ok(forkInitReady.externalSessionId?.startsWith('thread_'));
  assert.notEqual(forkInitReady.externalSessionId, ready.externalSessionId);
  await forkInitDriver.close();

  // Stdio-only mcpBridge fallback (when url is empty)
  const stdioMcpDriver = new CodexSessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    { executablePath: fake.executablePath, env: fake.env },
  );
  t.after(async () => { await stdioMcpDriver.close(); });
  await stdioMcpDriver.initialize({
    ...baseConfig,
    mcpBridge: {
      url: '',
      token: 'stdio-only-token',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      stdioCommand: process.execPath,
      stdioArgs: ['dist/cli.js', 'mcp-host'],
      stdioEnv: { ECHORA_MCP_TOKEN: 'stdio-only-token' },
    },
  });
  await stdioMcpDriver.close();

  // Resume existing thread using externalSessionId
  const resumedEvents: DriverEventPayload[] = [];
  const resumedDriver = new CodexSessionDriver(
    { onEvent: (e) => resumedEvents.push(e), onExit: () => {} },
    { executablePath: fake.executablePath, env: fake.env },
  );
  t.after(async () => { await resumedDriver.close(); });
  const resumedReady = await resumedDriver.initialize({
    ...baseConfig,
    hasHistory: true,
    externalSessionId: ready.externalSessionId,
  });
  assert.equal(resumedReady.externalSessionId, ready.externalSessionId);
  const resumeRpcLog = (await readFile(fake.logFile, 'utf8'))
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as { type?: string; method?: string; params?: Record<string, unknown> })
    .find(l => l.type === 'rpc' && l.method === 'thread/resume');
  assert.ok(resumeRpcLog);
  assert.equal(resumeRpcLog.params?.excludeTurns, true);
  assert.equal(resumeRpcLog.params?.threadId, ready.externalSessionId);
  await resumedDriver.close();
});

test('CodexSessionDriver normalizes reasoning, tools, cumulative partialResult, fileChange patch preservation, plans, malformed MCP args, and usage dedup', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-norm-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  const fake = await createFakeCodexEnv(root);

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const rawEvents: DriverEventPayload[] = [];
  const driver = new CodexSessionDriver(
    { onEvent: (e) => rawEvents.push(e), onExit: () => {} },
    { executablePath: fake.executablePath, env: fake.env },
  );
  t.after(async () => { await driver.close(); });
  await driver.initialize({
    sessionId: 'sess-norm',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  const task = makeTask(
    'sess-norm',
    '[scenario:reasoning-and-tools] [scenario:file-patch] [scenario:plan] [scenario:malformed-mcp] [scenario:usage-dedup]',
    'prompt',
    'task-norm-1',
  );
  const result = await driver.run(task);
  assert.equal(result.status, 'completed');
  await driver.close();

  // Project through ConversationProjector and CLI renderer
  const projector = new ConversationProjector();
  const cliState = createCliRenderState();
  let seq = 1;
  const makeRec = (type: string, data: unknown): EventRecord => ({
    id: seq++,
    sessionId: 'sess-norm',
    taskId: task.id,
    type,
    data,
    createdAt: new Date().toISOString(),
  });

  projector.apply(makeRec('task.started', task));
  const normalizedEvents: EventRecord[] = [];
  for (const evt of rawEvents) {
    if (evt.type === 'normalized') {
      const rec = makeRec(evt.eventType, evt.data);
      normalizedEvents.push(rec);
      projector.apply(rec);
      // Ensure cli.ts renderEvent handles every event without throwing
      renderEvent(rec, cliState);
    }
  }
  projector.apply(makeRec('task.completed', { ...task, status: 'completed', finishedAt: new Date().toISOString() }));

  const view = projector.view();
  const assistants = view.entries.filter((e): e is Extract<typeof e, { kind: 'assistant' }> => e.kind === 'assistant');
  // Separate entries for reasoning vs agentMessage!
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0]?.thinking, 'Checking repo and running command');
  assert.equal(assistants[0]?.text, '');
  assert.match(assistants[1]?.text ?? '', /^FakeCodex:/);

  const tools = view.entries.filter((e): e is Extract<typeof e, { kind: 'tool' }> => e.kind === 'tool');
  const cmdTool = tools.find(tool => tool.name === 'bash');
  assert.ok(cmdTool);
  assert.equal(cmdTool.category, 'command');
  assert.equal(cmdTool.result, 'hello\n');

  // Verify cumulative partialResult AND delta on tool_execution_update
  const cmdUpdates = normalizedEvents.filter(
    e => e.type === 'agent.tool_execution_update' && (e.data as { category?: string }).category === 'command',
  );
  assert.equal(cmdUpdates.length, 2);
  assert.equal((cmdUpdates[0]!.data as { partialResult?: string; delta?: string }).partialResult, 'hel');
  assert.equal((cmdUpdates[0]!.data as { delta?: string }).delta, 'hel');
  assert.equal((cmdUpdates[1]!.data as { partialResult?: string; delta?: string }).partialResult, 'hello\n');
  assert.equal((cmdUpdates[1]!.data as { delta?: string }).delta, 'lo\n');

  // Verify fileChange patch preserved even though item/completed sent changes: []
  const fileTool = tools.find(tool => tool.category === 'edit');
  assert.ok(fileTool);
  assert.match(fileTool.patch ?? '', /src\/renamed\.ts/);
  assert.match(fileTool.patch ?? '', /\+new/);

  // Verify malformed JSON mcpToolCall args did not crash and progress accumulated
  const mcpTool = tools.find(tool => tool.category === 'mcp');
  assert.ok(mcpTool);
  assert.equal(mcpTool.args, '{"broken": [unclosed_json');
  assert.equal(mcpTool.status, 'failed');

  // Verify plan step status mapping (inProgress -> in_progress)
  const plan = view.entries.find((e): e is Extract<typeof e, { kind: 'plan' }> => e.kind === 'plan');
  assert.ok(plan);
  assert.equal(plan.title, 'Codex Refactor Plan');
  assert.equal(plan.steps[1]?.status, 'in_progress');

  // Verify usage dedup: 3 notifications sent (step1, step2, duplicate step2) -> only 2 session_usage events emitted
  const usageEvents = rawEvents.filter((e): e is Extract<typeof e, { type: 'session_usage' }> => e.type === 'session_usage');
  assert.equal(usageEvents.length, 2);
  assert.notEqual(usageEvents[0]!.requestId, usageEvents[1]!.requestId);
  assert.equal(usageEvents[0]!.usage.totalTokens, 150);
  assert.equal(usageEvents[0]!.usage.cacheRead, 20);
  assert.equal(usageEvents[0]!.usage.input, 80); // 100 - 20 cached
  assert.equal(usageEvents[1]!.usage.totalTokens, 100);
});

test('CodexSessionDriver handles all 5 ServerRequests, approvalId disambiguation, serverRequest/resolved, abort ordering, and crash recovery', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-interactions-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  const fake = await createFakeCodexEnv(root);

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const events: DriverEventPayload[] = [];
  const driver = new CodexSessionDriver(
    { onEvent: (e) => events.push(e), onExit: () => {} },
    { executablePath: fake.executablePath, env: fake.env },
  );
  t.after(async () => { await driver.close(); });
  await driver.initialize({
    sessionId: 'sess-int',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // 1. Disambiguate two commandExecution approvals sharing the SAME itemId via approvalId
  const multiRun = driver.run(makeTask('sess-int', '[scenario:multi-approval-id]', 'prompt', 't-multi'));
  const firstReq = await waitUntil(
    () => events.find(e => e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && e.data.interactionId === 'codex:approval-uuid-1'),
    'approval-uuid-1',
  );
  assert.ok(firstReq.type === 'normalized');
  await driver.respondInteraction('codex:approval-uuid-1', { decision: 'allow' });

  const secondReq = await waitUntil(
    () => events.find(e => e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && e.data.interactionId === 'codex:approval-uuid-2'),
    'approval-uuid-2',
  );
  assert.ok(secondReq.type === 'normalized');
  await driver.respondInteraction('codex:approval-uuid-2', { decision: 'allow_session' });

  const multiRes = await multiRun;
  assert.equal(multiRes.status, 'completed');
  const multiEnd = events.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(multiEnd && multiEnd.type === 'normalized');
  assert.match(String(multiEnd.data.text), /multiApproval=accept\+acceptForSession/);

  // 2. All 5 ServerRequest types in sequence
  events.length = 0;
  const allRun = driver.run(makeTask('sess-int', '[scenario:all-interactions]', 'prompt', 't-all'));

  const respondNext = async (
    matcher: (d: Record<string, unknown>) => boolean,
    resp: Parameters<typeof driver.respondInteraction>[1],
  ) => {
    const evt = await waitUntil(
      () => events.find(e => e.type === 'normalized' && e.eventType === 'agent.interaction_requested' && matcher(e.data)),
      'next interaction',
    );
    assert.ok(evt.type === 'normalized');
    const id = String(evt.data.interactionId);
    events.splice(events.indexOf(evt), 1);
    await driver.respondInteraction(id, resp);
  };

  await respondNext(d => d.toolName === 'bash', { decision: 'allow' });
  await respondNext(d => d.toolName === 'apply_patch', { decision: 'allow_session' });
  await respondNext(d => d.toolName === 'permissions', { decision: 'allow' });
  await respondNext(d => d.kind === 'user_input', { answers: { q1: 'prod' } });
  await respondNext(d => d.kind === 'elicitation', { decision: 'allow', answers: { tag: 'v1.2.3' } });

  const allRes = await allRun;
  assert.equal(allRes.status, 'completed');
  const allEnd = events.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(allEnd && allEnd.type === 'normalized');
  const allText = String(allEnd.data.text);
  assert.match(allText, /"cmdResp":\{"decision":"accept"\}/);
  assert.match(allText, /"fileResp":\{"decision":"acceptForSession"\}/);
  assert.match(allText, /"scope":"turn"/);
  assert.match(allText, /"q1":\{"answers":\["prod"\]\}/);
  assert.match(allText, /"action":"accept","content":\{"tag":"v1\.2\.3"\}/);

  // 3. serverRequest/resolved cleans up pending interaction
  events.length = 0;
  const srvResRun = driver.run(makeTask('sess-int', '[scenario:server-resolved]', 'prompt', 't-srv-res'));
  const srvResOut = await srvResRun;
  assert.equal(srvResOut.status, 'completed');
  assert.ok(events.some(e => e.type === 'normalized' && e.eventType === 'agent.interaction_resolved' && e.data.status === 'expired'));

  // 4. abort() mid-approval sends turn/interrupt FIRST (does NOT decline), settling as aborted
  events.length = 0;
  const abortRun = driver.run(makeTask('sess-int', '[scenario:approve-then-interrupt]', 'prompt', 't-abort'));
  await waitUntil(
    () => events.find(e => e.type === 'normalized' && e.eventType === 'agent.interaction_requested'),
    'approval before abort',
  );
  driver.abort();
  const abortRes = await abortRun;
  assert.equal(abortRes.status, 'aborted');

  // 4b. abort() mid-turn during slow turn
  const slowAbortRun = driver.run(makeTask('sess-int', 'Slow turn [scenario:slow:2000]', 'prompt', 't-slow-abort'));
  await waitUntil(async () => {
    const s = await driver.snapshot() as { activeTurnId: string | null };
    return Boolean(s.activeTurnId);
  }, 'activeTurnId before slow abort');
  driver.abort();
  const slowAbortRes = await slowAbortRun;
  assert.equal(slowAbortRes.status, 'aborted');

  // 4c. Deny permissions & cancel elicitation produce exact 0.173.0 payloads
  events.length = 0;
  const denyRun = driver.run(makeTask('sess-int', '[scenario:all-interactions]', 'prompt', 't-deny'));
  await respondNext(d => d.toolName === 'bash', { decision: 'deny' });
  await respondNext(d => d.toolName === 'apply_patch', { decision: 'cancel' });
  await respondNext(d => d.toolName === 'permissions', { decision: 'deny' });
  await respondNext(d => d.kind === 'user_input', { decision: 'cancel', answers: {} });
  await respondNext(d => d.kind === 'elicitation', { decision: 'cancel' });
  const denyRes = await denyRun;
  assert.equal(denyRes.status, 'completed');
  const denyEnd = events.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(denyEnd && denyEnd.type === 'normalized');
  const denyText = String(denyEnd.data.text);
  assert.match(denyText, /"permResp":\{"permissions":\{\},"scope":"turn"\}/);
  assert.match(denyText, /"elicitResp":\{"action":"cancel","content":null,"_meta":null\}/);

  // 5. Turn failure notification -> status: 'failed'
  const failRes = await driver.run(makeTask('sess-int', '[scenario:turn-error]', 'prompt', 't-fail'));
  assert.equal(failRes.status, 'failed');
  assert.match(failRes.error ?? '', /Model quota exceeded/);

  // 6. Mid-turn child crash -> rejects with DriverTaskInterruptedError
  await assert.rejects(
    driver.run(makeTask('sess-int', '[scenario:crash]', 'prompt', 't-crash')),
    (err: unknown) => err instanceof DriverTaskInterruptedError || err instanceof DriverExitError,
  );
  assert.equal(driver.available, false);
  await driver.close();
});

test('End-to-end Runtime + Store + createServer + McpHostBridge integration with CodexSessionDriver', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-e2e-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const fake = await createFakeCodexEnv(root);

  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('codex', createCodexDriverFactory({
    executablePath: fake.executablePath,
    env: fake.env,
  }));
  driverRegistry.registerProbe('codex', createCodexHarnessProbe({
    customExecutablePath: fake.executablePath,
    homedir: fake.homeDir,
    env: fake.env,
    systemBinDirs: [],
  }));
  driverRegistry.registerProbe('claude-code', createOfflineMockProbe('claude-code'));
  driverRegistry.registerProbe('antigravity', createOfflineMockProbe('antigravity'));

  const token = 'codex-runtime-integration-token-32c';
  const headers = { authorization: `Bearer ${token}` };
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: fake.homeDir,
    env: createOfflineTestEnv(fake.homeDir, fake.env),
    driverRegistry,
    harnessRegistry: createOfflineHarnessRegistry(agentDir, fake.homeDir, driverRegistry, fake.env),
  });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. GET /harnesses uses registered CodexHarnessProbe
  const harnessesRes = await server.app.inject({ method: 'GET', url: '/harnesses', headers });
  assert.equal(harnessesRes.statusCode, 200);
  const harnesses = harnessesRes.json<Array<{ id: string; installed: boolean; version: string | null }>>();
  const codexHarness = harnesses.find(h => h.id === 'codex');
  assert.ok(codexHarness);
  assert.equal(codexHarness.installed, true);
  assert.equal(codexHarness.version, '0.173.0');

  // 2. Orchestrator session invokes real echora_host `schedule` MCP tool over loopback HTTP
  const createOrch = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'codex', title: 'Codex Orchestrator' },
  });
  assert.equal(createOrch.statusCode, 201, createOrch.body);
  const orch = createOrch.json<SessionRecord>();

  const scheduleArgs = JSON.stringify({
    action: 'create',
    title: 'Codex MCP Schedule',
    prompt: 'Check status',
    mode: 'new_session',
    rule: {
      kind: 'once',
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  const mcpPrompt = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: `Create schedule [scenario:mcp-call:schedule:${scheduleArgs}]` },
  });
  assert.equal(mcpPrompt.statusCode, 202);
  const mcpTask = mcpPrompt.json<TaskRecord>();
  await waitUntil(() => {
    const found = server.store.getTask(mcpTask.id);
    return found?.status === 'completed' ? found : null;
  }, 'MCP task completion');

  const orchEvents = server.store.listEvents(orch.id, 0);
  const mcpEnd = orchEvents.findLast(e => e.type === 'agent.message_end');
  assert.ok(mcpEnd);
  assert.match(String((mcpEnd.data as { text?: string }).text), /mcp:schedule=ok/);
  assert.ok(server.store.listScheduledTasks().some(s => s.title === 'Codex MCP Schedule'));

  // 3. Worker session role isolation: worktree_worker denied by McpHostBridge
  const workerSession = await server.runtime.createSession(cwd, null, {
    title: 'Codex Worker',
    kind: 'worker',
    parentSessionId: orch.id,
    harness: 'codex',
  });
  const workerTask = server.runtime.dispatchToWorker(
    orch.id,
    workerSession.id,
    'desktop',
    'Try forbidden tool [scenario:mcp-call:worktree_worker:{"action":"list"}]',
  );
  await waitUntil(() => {
    const found = server.store.getTask(workerTask.id);
    return found?.status === 'completed' ? found : null;
  }, 'Worker MCP isolation task');
  const workerEnd = server.store.listEvents(workerSession.id, 0).findLast(e => e.type === 'agent.message_end');
  assert.ok(workerEnd);
  assert.match(String((workerEnd.data as { text?: string }).text), /mcp:worktree_worker=err/);

  // 4. Interaction round-trip through Runtime HTTP route + duplicate 409 check
  const intPrompt = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Need approval [scenario:approve-then-interrupt]' },
  });
  assert.equal(intPrompt.statusCode, 202);
  const intTask = intPrompt.json<TaskRecord>();
  const reqEvt = await waitUntil(
    () => server.store.listEvents(orch.id, 0).find(e => e.type === 'agent.interaction_requested'),
    'HTTP interaction_requested',
  );
  const interactionId = String((reqEvt.data as { interactionId: string }).interactionId);
  const respOk = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/interactions/${encodeURIComponent(interactionId)}/respond`,
    headers,
    payload: { decision: 'allow' },
  });
  assert.equal(respOk.statusCode, 200);
  const respDup = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/interactions/${encodeURIComponent(interactionId)}/respond`,
    headers,
    payload: { decision: 'deny' },
  });
  assert.equal(respDup.statusCode, 409);
  await waitUntil(() => {
    const found = server.store.getTask(intTask.id);
    return found?.status === 'completed' ? found : null;
  }, 'interaction task completion');

  // 5. Crash recovery -> task.interrupted -> next prompt auto-resumes externalSessionId without double-counting usage
  const usageBeforeCrash = server.store.usageReport({ harness: 'codex' }).totals.totalTokens;
  const crashPrompt = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Crash mid-turn [scenario:crash]' },
  });
  assert.equal(crashPrompt.statusCode, 202);
  const crashTask = crashPrompt.json<TaskRecord>();
  await waitUntil(() => {
    const found = server.store.getTask(crashTask.id);
    return found?.status === 'interrupted' ? found : null;
  }, 'crashed task interrupted');

  const resumePrompt = await server.app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/prompts`,
    headers,
    payload: { clientId: 'desktop', text: 'Recover after crash' },
  });
  assert.equal(resumePrompt.statusCode, 202);
  const resumeTask = resumePrompt.json<TaskRecord>();
  await waitUntil(() => {
    const found = server.store.getTask(resumeTask.id);
    return found?.status === 'completed' ? found : null;
  }, 'recovered task completion');

  const usageAfterRecover = server.store.usageReport({ harness: 'codex' }).totals.totalTokens;
  // Fake server sends last=120 per turn while total grows cumulatively; usage must increase by exactly 120 (last), NOT total!
  assert.equal(usageAfterRecover - usageBeforeCrash, 120);

  // Verify commands endpoint works through Runtime
  const cmdRes = await server.app.inject({ method: 'GET', url: `/sessions/${orch.id}/commands`, headers });
  assert.equal(cmdRes.statusCode, 200);
  assert.ok(cmdRes.json<SlashCommandCatalog>().commands.some(c => c.invocation === '/new'));
});

test('CodexHarnessProbe handles directory-collision skip, symlinks, NVM descending semver, tightened auth.json / keyring checks, and read-only RPC helpers', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-probe-'));
  const home = join(root, 'home');
  const binFirst = join(root, 'bin-first');
  const nvmV20 = join(home, '.nvm', 'versions', 'node', 'v20.10.0', 'bin');
  const nvmV24 = join(home, '.nvm', 'versions', 'node', 'v24.12.0', 'bin');
  const realTargetDir = join(root, 'real-bin');
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(binFirst, 'codex'), { recursive: true, mode: 0o755 }); // 0o755 directory named 'codex' must be skipped!
  await mkdir(nvmV20, { recursive: true });
  await mkdir(nvmV24, { recursive: true });
  await mkdir(realTargetDir, { recursive: true });

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const makeExec = async (filePath: string, version: string) => {
    await writeFile(
      filePath,
      `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "--version" ]; then echo "${version}"; exit 0; fi\ndone\nexec "${process.execPath}" "${FAKE_CODEX_SERVER}" "$@"\n`,
      'utf8',
    );
    await chmod(filePath, 0o755);
  };

  await makeExec(join(nvmV20, 'codex'), 'codex-cli 0.160.0');
  const realV24Bin = join(realTargetDir, 'codex-real');
  await makeExec(realV24Bin, 'codex-cli 0.173.0');
  await symlink(realV24Bin, join(nvmV24, 'codex'));
  assert.equal((await lstat(join(nvmV24, 'codex'))).isSymbolicLink(), true);

  // 1. Auth heuristic: null fields in auth.json must NOT falsely return 'authenticated'
  await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, tokens: null }), 'utf8');
  assert.equal(await probeCodexAuthOffline(home, {}), 'unknown');

  // Keyring mode without plaintext tokens -> 'unknown'
  await writeFile(join(home, '.codex', 'config.toml'), 'cli_auth_credentials_store = "keyring"\n', 'utf8');
  assert.equal(await probeCodexAuthOffline(home, {}), 'unknown');

  // Valid tokens object -> 'authenticated'
  await writeFile(
    join(home, '.codex', 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'tok_abc' } }),
    'utf8',
  );
  assert.equal(await probeCodexAuthOffline(home, {}), 'authenticated');

  // Env key -> 'authenticated' even if auth.json is absent
  await rm(join(home, '.codex', 'auth.json'));
  assert.equal(await probeCodexAuthOffline(home, { CODEX_API_KEY: 'sk-test' }), 'authenticated');

  // 2. Binary discovery skips 0o755 directory & picks highest NVM semver symlink
  const descriptor = await probeCodexHarness(
    { agentDir: join(root, 'agent') },
    {
      homedir: home,
      env: { PATH: binFirst },
      execPath: join(dirname(process.execPath), 'node'),
      systemBinDirs: [],
    },
  );
  assert.equal(descriptor.installed, true);
  assert.equal(descriptor.version, '0.173.0');
  assert.equal(descriptor.executablePath, join(nvmV24, 'codex'));
  assert.deepEqual(descriptor.capabilities, CODEX_HARNESS_CAPABILITIES);

  // 3. Works via HarnessRegistry.check('codex')
  const registry = new DriverRegistry();
  registry.registerProbe('codex', createCodexHarnessProbe({
    homedir: home,
    env: { PATH: binFirst, OPENAI_API_KEY: 'sk-test' },
    systemBinDirs: [],
  }));
  const harnessRegistry = createOfflineHarnessRegistry(join(root, 'agent'), home, registry);
  const checked = await harnessRegistry.check('codex');
  assert.equal(checked.installed, true);
  assert.equal(checked.authStatus, 'authenticated');

  // 4. Read-only M6 RPC helpers: account/read, account/rateLimits/read, paginated model/list
  const fake = await createFakeCodexEnv(root);
  const { account, rateLimits } = await readCodexAccountAndLimits({
    executablePath: fake.executablePath,
    homedir: fake.homeDir,
    env: fake.env,
    cwd: root,
  });
  assert.equal(account.account?.type, 'chatgpt');
  assert.equal(account.requiresOpenaiAuth, false);
  assert.equal(rateLimits?.rateLimits.primary?.usedPercent, 12);

  const models = await listCodexModels({
    executablePath: fake.executablePath,
    homedir: fake.homeDir,
    env: fake.env,
    cwd: root,
  });
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, 'gpt-5.3-codex');
  assert.equal(models[1]?.id, 'gpt-5.1-codex-mini');

  // Compile-time type check ensuring CodexV2 types are exported cleanly
  const sampleModel: CodexV2.Model = models[0]!;
  assert.ok(sampleModel.supportedReasoningEfforts.length >= 1);

  // 5. Missing executable returns installed=false & authStatus='unavailable'
  const missingDescriptor = await probeCodexHarness(
    { agentDir: join(root, 'agent'), customExecutablePath: join(root, 'does-not-exist-codex') },
    { homedir: home, env: { PATH: '' }, systemBinDirs: [] },
  );
  assert.equal(missingDescriptor.installed, false);
  assert.equal(missingDescriptor.authStatus, 'unavailable');
  assert.equal(missingDescriptor.executablePath, null);
});

test('CodexSessionDriver prevents late compact turn/completed from hijacking subsequent run() and sends turn/interrupt on compact abort()', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-compact-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 1. Late turn/completed from compact() arriving while run() awaits turn/start
  const fakeLate = await createFakeCodexEnv(join(root, 'late'));
  const lateEvents: DriverEventPayload[] = [];
  const lateDriver = new CodexSessionDriver(
    { onEvent: (e) => lateEvents.push(e), onExit: () => {} },
    {
      executablePath: fakeLate.executablePath,
      env: { ...fakeLate.env, ECHORA_FAKE_CODEX_LATE_COMPACT_TURN_MS: '60' },
    },
  );
  t.after(async () => { await lateDriver.close(); });
  await lateDriver.initialize({
    sessionId: 'sess-late-compact',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  const cmpRes = await lateDriver.compact();
  assert.equal(cmpRes.status, 'completed');

  const runStartedAt = Date.now();
  const runRes = await lateDriver.run(makeTask('sess-late-compact', '[scenario:delay-turn-start:140] Real prompt', 'prompt', 't-late-run'));
  assert.equal(runRes.status, 'completed');
  assert.ok(Date.now() - runStartedAt >= 120, 'run() must not settle on the earlier compaction turn/completed');
  const endEvt = lateEvents.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(endEvt && endEvt.type === 'normalized');
  assert.match(String(endEvt.data.text), /Real prompt/);
  await lateDriver.close();

  // 2. abort() during compact() sends turn/interrupt with compaction turnId
  const fakeAbort = await createFakeCodexEnv(join(root, 'abort'));
  const abortDriver = new CodexSessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    {
      executablePath: fakeAbort.executablePath,
      env: { ...fakeAbort.env, ECHORA_FAKE_CODEX_SLOW_COMPACT_MS: '800' },
    },
  );
  t.after(async () => { await abortDriver.close(); });
  await abortDriver.initialize({
    sessionId: 'sess-abort-compact',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  const compactPromise = abortDriver.compact();
  await waitUntil(async () => {
    const raw = await readFile(fakeAbort.logFile, 'utf8').catch(() => '');
    return raw.includes('"thread/compact/start"');
  }, 'thread/compact/start logged');
  await delay(50);
  abortDriver.abort();
  const abortedCmp = await compactPromise;
  assert.equal(abortedCmp.status, 'aborted');

  const interruptEntry = await waitUntil(async () => {
    const lines = (await readFile(fakeAbort.logFile, 'utf8')).trim().split('\n');
    return lines
      .map(l => JSON.parse(l) as { type?: string; method?: string; params?: { turnId?: string } })
      .find(l => l.type === 'rpc' && l.method === 'turn/interrupt');
  }, 'turn/interrupt RPC logged during compact abort');
  assert.ok(interruptEntry.params?.turnId?.startsWith('turn_'));
  await abortDriver.close();
});

test('CodexSessionDriver handles malformed ServerRequest params (-32602), overlapping reasoning, pure renames, non-adjacent usage dedup + totalTokens=0, and split UTF-8 stdout', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-remediation-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  const fake = await createFakeCodexEnv(root);

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const rawEvents: DriverEventPayload[] = [];
  const driver = new CodexSessionDriver(
    { onEvent: (e) => rawEvents.push(e), onExit: () => {} },
    { executablePath: fake.executablePath, env: fake.env },
  );
  t.after(async () => { await driver.close(); });
  await driver.initialize({
    sessionId: 'sess-rem',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // 1. Malformed ServerRequest + overlapping reasoning + pure rename + non-adjacent usage dedup & totalTokens=0
  const task1 = makeTask(
    'sess-rem',
    '[scenario:malformed-server-requests] [scenario:overlapping-reasoning] [scenario:pure-rename] [scenario:usage-nonadjacent-and-zero-total]',
    'prompt',
    'task-rem-1',
  );
  const res1 = await driver.run(task1);
  assert.equal(res1.status, 'completed');

  const projector = new ConversationProjector();
  let seq = 1;
  const makeRec = (type: string, data: unknown): EventRecord => ({
    id: seq++,
    sessionId: 'sess-rem',
    taskId: task1.id,
    type,
    data,
    createdAt: new Date().toISOString(),
  });
  projector.apply(makeRec('task.started', task1));
  for (const evt of rawEvents) {
    if (evt.type === 'normalized') {
      projector.apply(makeRec(evt.eventType, evt.data));
    }
  }
  projector.apply(makeRec('task.completed', { ...task1, status: 'completed', finishedAt: new Date().toISOString() }));

  const view = projector.view();
  const assistants = view.entries.filter((e): e is Extract<typeof e, { kind: 'assistant' }> => e.kind === 'assistant');
  assert.equal(assistants.length, 2, 'overlapping reasoning + commandExecution must not duplicate assistant entry');
  assert.equal(assistants[0]?.thinking, 'Thinking before overlap');
  assert.match(assistants[1]?.text ?? '', /malformed=-32602,-32602/);

  const fileTool = view.entries.find((e): e is Extract<typeof e, { kind: 'tool' }> => e.kind === 'tool' && e.category === 'edit');
  assert.ok(fileTool);
  assert.match(fileTool.patch ?? '', /diff --git a\/src\/old_name\.ts b\/src\/new_name\.ts/);
  assert.match(fileTool.patch ?? '', /rename from src\/old_name\.ts/);
  assert.match(fileTool.patch ?? '', /rename to src\/new_name\.ts/);

  const usageEvents = rawEvents.filter((e): e is Extract<typeof e, { type: 'session_usage' }> => e.type === 'session_usage');
  assert.equal(usageEvents.length, 2, 'non-adjacent duplicate usage packet must be deduplicated');
  assert.equal(usageEvents[0]!.usage.input, 200);
  assert.equal(usageEvents[0]!.usage.cacheRead, 800);
  assert.equal(usageEvents[0]!.usage.output, 200);
  assert.equal(usageEvents[0]!.usage.totalTokens, 1200);
  assert.equal(usageEvents[1]!.usage.input, 200);
  assert.equal(usageEvents[1]!.usage.cacheRead, 800);
  assert.equal(usageEvents[1]!.usage.totalTokens, 1250);

  // 2. Split multibyte UTF-8 stdout chunks preserve intermediate agent.message_update delta
  rawEvents.length = 0;
  const res2 = await driver.run(makeTask('sess-rem', '[scenario:split-utf8]', 'prompt', 'task-rem-utf8'));
  assert.equal(res2.status, 'completed');
  const updateEvt = rawEvents.find(
    (e): e is Extract<typeof e, { type: 'normalized' }> =>
      e.type === 'normalized' && e.eventType === 'agent.message_update' && typeof e.data.textDelta === 'string',
  );
  assert.ok(updateEvt);
  assert.equal(updateEvt.data.textDelta, '你好世界🚀');
  await driver.close();
});

test('CodexSessionDriver cleans up sessionDir/codex-images temp files on child crash under Runtime and listCodexModels supports codexArgs + cursor cycle guard', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-crash-img-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const fake = await createFakeCodexEnv(root);

  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('codex', createCodexDriverFactory({
    executablePath: fake.executablePath,
    env: fake.env,
  }));
  driverRegistry.registerProbe('codex', createCodexHarnessProbe({
    customExecutablePath: fake.executablePath,
    homedir: fake.homeDir,
    env: fake.env,
    systemBinDirs: [],
  }));
  driverRegistry.registerProbe('claude-code', createOfflineMockProbe('claude-code'));
  driverRegistry.registerProbe('antigravity', createOfflineMockProbe('antigravity'));

  const token = 'codex-crash-image-cleanup-token-32';
  const headers = { authorization: `Bearer ${token}` };
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: fake.homeDir,
    env: createOfflineTestEnv(fake.homeDir, fake.env),
    driverRegistry,
    harnessRegistry: createOfflineHarnessRegistry(agentDir, fake.homeDir, driverRegistry, fake.env),
  });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  const createRes = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'codex', title: 'Crash Image Cleanup' },
  });
  assert.equal(createRes.statusCode, 201);
  const sess = createRes.json<SessionRecord>();

  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64').toString('base64');
  const crashPrompt = await server.app.inject({
    method: 'POST',
    url: `/sessions/${sess.id}/prompts`,
    headers,
    payload: {
      clientId: 'desktop',
      text: 'Crash with image [scenario:crash]',
      images: [{ type: 'image', data: tinyPng, mimeType: 'image/png' }],
    },
  });
  assert.equal(crashPrompt.statusCode, 202);
  const crashTask = crashPrompt.json<TaskRecord>();
  await waitUntil(() => {
    const found = server.store.getTask(crashTask.id);
    return found?.status === 'interrupted' ? found : null;
  }, 'crashed task with image interrupted');

  const { readdirSync } = await import('node:fs');
  const imagesDir = join(dataDir, 'sessions', sess.id, 'codex-images');
  assert.deepEqual(readdirSync(imagesDir), [], 'crashed child must not leak temp images in sessionDir/codex-images');

  // listCodexModels with codexArgs and cursor cycle guard
  const modelsWithArgs = await listCodexModels({
    executablePath: fake.executablePath,
    homedir: fake.homeDir,
    env: fake.env,
    cwd,
    codexArgs: ['-c', 'model="gpt-5.3-codex"'],
  });
  assert.equal(modelsWithArgs.length, 2);

  const modelsWithCycle = await listCodexModels({
    executablePath: fake.executablePath,
    homedir: fake.homeDir,
    env: { ...fake.env, ECHORA_FAKE_CODEX_MODEL_CURSOR_CYCLE: '1' },
    cwd,
    codexArgs: ['-c', 'model="gpt-5.3-codex"'],
  });
  assert.equal(modelsWithCycle.length, 2);
});

test('CodexSessionDriver rejects malformed requestUserInput options (-32602), survives malformed notifications, and handles abort() before compact turn/started racing with run() or RPC error', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-iter3-reg-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 1. Malformed q.options in item/tool/requestUserInput returns -32602 + malformed notifications do not crash
  const fakeBad = await createFakeCodexEnv(join(root, 'bad'));
  const badEvents: DriverEventPayload[] = [];
  const badDriver = new CodexSessionDriver(
    { onEvent: (e) => badEvents.push(e), onExit: () => {} },
    { executablePath: fakeBad.executablePath, env: fakeBad.env },
  );
  t.after(async () => { await badDriver.close(); });
  await badDriver.initialize({
    sessionId: 'sess-bad-payloads',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  const badRes = await badDriver.run(
    makeTask(
      'sess-bad-payloads',
      '[scenario:malformed-user-input-options] [scenario:malformed-notifications]',
      'prompt',
      'task-bad-1',
    ),
  );
  assert.equal(badRes.status, 'completed');
  assert.equal(badDriver.available, true);
  assert.equal(
    badEvents.some(e => e.type === 'normalized' && e.eventType === 'agent.plan_updated'),
    false,
    'malformed turn/plan/updated with plan: null must be ignored cleanly',
  );
  const badEnd = badEvents.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(badEnd && badEnd.type === 'normalized');
  assert.match(String(badEnd.data.text), /badOptions=-32602,-32602,-32602,-32602/);
  await badDriver.close();

  const readJsonLines = async (filePath: string) =>
    (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { type?: string; method?: string; params?: { turnId?: string } });

  const readThreadTurns = async (stateDir: string) => {
    const { readdirSync } = await import('node:fs');
    const threadsDir = join(stateDir, 'threads');
    const files = readdirSync(threadsDir).filter(f => f.endsWith('.json'));
    const turns: Array<{ id: string; inputText: string }> = [];
    for (const file of files) {
      const parsed = JSON.parse(await readFile(join(threadsDir, file), 'utf8')) as {
        turns?: Array<{ id: string; inputText: string }>;
      };
      if (Array.isArray(parsed.turns)) {
        turns.push(...parsed.turns);
      }
    }
    return turns;
  };

  // 2. 2C (zero-delay): compact() -> abort() (pre-turn/started) when compact RPC rejects SLOWER (120ms) than immediate run(), plus follow-up run()
  const fake2c = await createFakeCodexEnv(join(root, 'race-2c'));
  const events2c: DriverEventPayload[] = [];
  const driver2c = new CodexSessionDriver(
    { onEvent: (e) => events2c.push(e), onExit: () => {} },
    {
      executablePath: fake2c.executablePath,
      env: { ...fake2c.env, ECHORA_FAKE_CODEX_COMPACT_ERROR_DELAY_MS: '120' },
    },
  );
  t.after(async () => { await driver2c.close(); });
  await driver2c.initialize({
    sessionId: 'sess-race-2c',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  const cmp2cPromise = driver2c.compact();
  await waitUntil(async () => {
    const raw = await readFile(fake2c.logFile, 'utf8').catch(() => '');
    return raw.includes('"thread/compact/start"');
  }, '2C thread/compact/start logged');
  driver2c.abort();
  assert.equal((await cmp2cPromise).status, 'aborted');

  const run2cRes = await driver2c.run(makeTask('sess-race-2c', 'Immediate 2C run', 'prompt', 'task-2c-1'));
  assert.equal(run2cRes.status, 'completed');
  const end2c = events2c.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(end2c && end2c.type === 'normalized');
  assert.match(String(end2c.data.text), /Immediate 2C run/);
  assert.equal(
    (await readJsonLines(fake2c.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt').length,
    0,
    '2C must not interrupt the real user turn',
  );

  // Wait past the 120ms compact RPC rejection and verify follow-up run() also succeeds
  await delay(150);
  const follow2cRes = await driver2c.run(makeTask('sess-race-2c', 'Follow-up after 2C error', 'prompt', 'task-2c-2'));
  assert.equal(follow2cRes.status, 'completed');
  await driver2c.close();

  // 3. 2D (zero-delay): compact() -> abort() (pre-turn/started) when compact turn/started arrives SLOWER (80ms) than immediate run()
  for (const mode of ['slow', 'fast'] as const) {
    const fake2d = await createFakeCodexEnv(join(root, `race-2d-${mode}`));
    const events2d: DriverEventPayload[] = [];
    const driver2d = new CodexSessionDriver(
      { onEvent: (e) => events2d.push(e), onExit: () => {} },
      {
        executablePath: fake2d.executablePath,
        env: {
          ...fake2d.env,
          ECHORA_FAKE_CODEX_COMPACT_START_DELAY_MS: '80',
          ECHORA_FAKE_CODEX_SLOW_COMPACT_MS: '40',
        },
      },
    );
    t.after(async () => { await driver2d.close(); });
    await driver2d.initialize({
      sessionId: `sess-race-2d-${mode}`,
      sessionKind: 'orchestrator',
      harness: 'codex',
      hasHistory: false,
      cwd,
      sessionDir,
      sessionFile: null,
      externalSessionId: null,
      harnessConfig: null,
      agentDir: join(root, 'agent'),
      enableScheduleTool: false,
      enableWorktreeWorkerTool: false,
      model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
    });

    const cmp2dPromise = driver2d.compact();
    await waitUntil(async () => {
      const raw = await readFile(fake2d.logFile, 'utf8').catch(() => '');
      return raw.includes('"thread/compact/start"');
    }, `2D (${mode}) thread/compact/start logged`);
    driver2d.abort();
    assert.equal((await cmp2dPromise).status, 'aborted');

    const prompt2d = mode === 'slow' ? '[scenario:slow:150] Immediate 2D run' : 'Immediate 2D fast run';
    const run2dRes = await driver2d.run(makeTask(`sess-race-2d-${mode}`, prompt2d, 'prompt', `task-2d-${mode}`));
    assert.equal(run2dRes.status, 'completed');
    const end2d = events2d.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
    assert.ok(end2d && end2d.type === 'normalized');
    assert.match(String(end2d.data.text), mode === 'slow' ? /Immediate 2D run/ : /Immediate 2D fast run/);

    const interrupts2d = await waitUntil(async () => {
      const found = (await readJsonLines(fake2d.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
      return found.length >= 1 ? found : null;
    }, `2D (${mode}) turn/interrupt logged`);
    assert.equal(interrupts2d.length, 1, `2D (${mode}) must send turn/interrupt exactly once`);
    const realTurns2d = await readThreadTurns(fake2d.stateDir);
    const realTurn2d = realTurns2d.find(turn => turn.inputText.includes(mode === 'slow' ? 'Immediate 2D run' : 'Immediate 2D fast run'));
    assert.ok(realTurn2d);
    assert.notEqual(interrupts2d[0]?.params?.turnId, realTurn2d.id, `2D (${mode}) turn/interrupt must target compaction turn, NOT real turn`);
    await driver2d.close();
  }

  // 4. 2E (zero-delay): compact error slower (120ms) than immediate run(), where turn/start sets activeRun.turnId BEFORE turn/started arrives
  const fake2e = await createFakeCodexEnv(join(root, 'race-2e'));
  const events2e: DriverEventPayload[] = [];
  const driver2e = new CodexSessionDriver(
    { onEvent: (e) => events2e.push(e), onExit: () => {} },
    {
      executablePath: fake2e.executablePath,
      env: { ...fake2e.env, ECHORA_FAKE_CODEX_COMPACT_ERROR_DELAY_MS: '120' },
    },
  );
  t.after(async () => { await driver2e.close(); });
  await driver2e.initialize({
    sessionId: 'sess-race-2e',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  const cmp2ePromise = driver2e.compact();
  await waitUntil(async () => {
    const raw = await readFile(fake2e.logFile, 'utf8').catch(() => '');
    return raw.includes('"thread/compact/start"');
  }, '2E thread/compact/start logged');
  driver2e.abort();
  assert.equal((await cmp2ePromise).status, 'aborted');

  const run2eRes = await driver2e.run(
    makeTask('sess-race-2e', '[scenario:delay-turn-started-notif:20] Immediate 2E run', 'prompt', 'task-2e-1'),
  );
  assert.equal(run2eRes.status, 'completed');
  const end2e = events2e.findLast(e => e.type === 'normalized' && e.eventType === 'agent.message_end');
  assert.ok(end2e && end2e.type === 'normalized');
  assert.match(String(end2e.data.text), /Immediate 2E run/);
  assert.equal(
    (await readJsonLines(fake2e.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt').length,
    0,
    '2E must not interrupt known activeRun turnId',
  );

  // Reverse-order turn/started (before turn/start response) and omitted turn/started while aborted compaction is pending
  await delay(140);
  const cmpRevPromise = driver2e.compact();
  await waitUntil(async () => {
    const logs = await readJsonLines(fake2e.logFile);
    return logs.filter(l => l.type === 'rpc' && l.method === 'thread/compact/start').length >= 2;
  }, '2nd compact logged');
  driver2e.abort();
  assert.equal((await cmpRevPromise).status, 'aborted');
  const revRes = await driver2e.run(
    makeTask('sess-race-2e', '[scenario:turn-started-before-response:30] Reverse order run', 'prompt', 'task-2e-rev'),
  );
  assert.equal(revRes.status, 'completed');
  assert.equal(
    (await readJsonLines(fake2e.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt').length,
    0,
  );

  await delay(140);
  const cmpOmitPromise = driver2e.compact();
  await waitUntil(async () => {
    const logs = await readJsonLines(fake2e.logFile);
    return logs.filter(l => l.type === 'rpc' && l.method === 'thread/compact/start').length >= 3;
  }, '3rd compact logged');
  driver2e.abort();
  assert.equal((await cmpOmitPromise).status, 'aborted');
  const omitRes = await driver2e.run(
    makeTask('sess-race-2e', '[scenario:omit-turn-started] Omitted turn started run', 'prompt', 'task-2e-omit'),
  );
  assert.equal(omitRes.status, 'completed');
  assert.equal(
    (await readJsonLines(fake2e.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt').length,
    0,
  );
  await driver2e.close();

  // 5. A2/B5: compact() -> abort() (pre-turn/started) -> immediate second compact()
  const fakeA2 = await createFakeCodexEnv(join(root, 'race-a2'));
  const driverA2 = new CodexSessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    {
      executablePath: fakeA2.executablePath,
      env: {
        ...fakeA2.env,
        ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
          { startDelayMs: 60, slowMs: 500, turnId: 'turn_cmp_a2_1' },
          { startDelayMs: 60, slowMs: 40, turnId: 'turn_cmp_a2_2' },
          { startDelayMs: 60, slowMs: 500, turnId: 'turn_cmp_a2_3' },
          { startDelayMs: 60, slowMs: 500, turnId: 'turn_cmp_a2_4' },
        ]),
      },
    },
  );
  t.after(async () => { await driverA2.close(); });
  await driverA2.initialize({
    sessionId: 'sess-race-a2',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  const p1 = driverA2.compact();
  await waitUntil(async () => {
    const raw = await readFile(fakeA2.logFile, 'utf8').catch(() => '');
    return raw.includes('"thread/compact/start"');
  }, 'A2 first compact logged');
  driverA2.abort();
  assert.equal((await p1).status, 'aborted');

  const p2StartedAt = Date.now();
  const p2 = driverA2.compact();
  const res2 = await p2;
  assert.equal(res2.status, 'completed');
  assert.ok(Date.now() - p2StartedAt >= 80, 'p2 must not resolve prematurely on compaction 1');
  const interruptsBeforeMulti = (await readJsonLines(fakeA2.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
  assert.ok(
    interruptsBeforeMulti.every(i => i.params?.turnId !== 'turn_cmp_a2_2'),
    `A2 C2 turn_cmp_a2_2 must never be interrupted (got ${JSON.stringify(interruptsBeforeMulti.map(i => i.params?.turnId))})`,
  );

  // Consecutive aborted compactions (2x) followed immediately by run()
  const p3 = driverA2.compact();
  await waitUntil(async () => (await readJsonLines(fakeA2.logFile)).filter(l => l.method === 'thread/compact/start').length >= 3, '3rd compact');
  driverA2.abort();
  assert.equal((await p3).status, 'aborted');
  const p4 = driverA2.compact();
  await waitUntil(async () => (await readJsonLines(fakeA2.logFile)).filter(l => l.method === 'thread/compact/start').length >= 4, '4th compact');
  driverA2.abort();
  assert.equal((await p4).status, 'aborted');
  const postMultiCmpRun = await driverA2.run(makeTask('sess-race-a2', '[scenario:slow:120] After two aborted compacts', 'prompt', 'task-a2-run'));
  assert.equal(postMultiCmpRun.status, 'completed');
  const interruptsAfterMulti = await waitUntil(async () => {
    const found = (await readJsonLines(fakeA2.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    return found.length >= 2 ? found : null;
  }, '2 total turn/interrupts for p3 and p4');
  assert.ok(interruptsAfterMulti.some(i => i.params?.turnId === 'turn_cmp_a2_3'));
  assert.ok(interruptsAfterMulti.some(i => i.params?.turnId === 'turn_cmp_a2_4'));
  assert.ok(interruptsAfterMulti.every(i => i.params?.turnId !== 'turn_cmp_a2_2'));
  await driverA2.close();

  // 6. A3 (run() -> abort() before turn/start returns) & A3d (steer() with image racing turn completion)
  const fakeA3 = await createFakeCodexEnv(join(root, 'race-a3'));
  const sessionDirA3 = join(root, 'session-a3');
  await mkdir(sessionDirA3, { recursive: true });
  let steerRaceAssertion: Promise<void> | null = null;
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64').toString('base64');
  const driverA3 = new CodexSessionDriver(
    {
      onEvent: (evt) => {
        if (
          !steerRaceAssertion
          && evt.type === 'normalized'
          && evt.eventType === 'agent.message_start'
          && String(evt.data.messageId ?? '').startsWith('item_msg_')
        ) {
          steerRaceAssertion = assert.rejects(
            driverA3.steer({
              text: 'late steer during completion',
              images: [{ type: 'image', data: tinyPng, mimeType: 'image/png' }],
            }),
            (err: unknown) => err instanceof HttpError && err.statusCode === 409,
          );
        }
      },
      onExit: () => {},
    },
    { executablePath: fakeA3.executablePath, env: fakeA3.env },
  );
  t.after(async () => { await driverA3.close(); });
  await driverA3.initialize({
    sessionId: 'sess-race-a3',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir: sessionDirA3,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // A3: abort() before turn/start returns
  const rP = driverA3.run(makeTask('sess-race-a3', '[scenario:delay-turn-start:50] Abort pre-turn-start', 'prompt', 'task-a3'));
  await waitUntil(async () => {
    const raw = await readFile(fakeA3.logFile, 'utf8').catch(() => '');
    return raw.includes('"turn/start"');
  }, 'A3 turn/start logged');
  driverA3.abort();
  const rRes = await rP;
  assert.equal(rRes.status, 'aborted');
  const interruptsA3 = await waitUntil(async () => {
    const found = (await readJsonLines(fakeA3.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    return found.length >= 1 ? found : null;
  }, 'A3 turn/interrupt logged');
  assert.equal(interruptsA3.length, 1);

  // A3b: run() with image -> immediate abort() during buildUserInput -> concurrent run() rejected with 409 & zero leaked temp images
  const imgAbortP = driverA3.run(
    makeTask('sess-race-a3', 'Abort during buildUserInput', 'prompt', 'task-a3b'),
    [{ type: 'image', data: tinyPng, mimeType: 'image/png' }],
  );
  await assert.rejects(
    driverA3.run(makeTask('sess-race-a3', 'Concurrent run rejected', 'prompt', 'task-a3b-dup')),
    (err: unknown) => err instanceof HttpError && err.statusCode === 409,
  );
  driverA3.abort();
  assert.equal((await imgAbortP).status, 'aborted');

  // A3d: steer() with image racing turn completion -> HttpError(409) and zero leaked temp images
  const fastForSteer = await driverA3.run(makeTask('sess-race-a3', 'Fast turn for steer race', 'prompt', 'task-a3d'));
  assert.equal(fastForSteer.status, 'completed');
  assert.ok(steerRaceAssertion, 'agent.message_start should have triggered steer() race');
  await steerRaceAssertion;
  await driverA3.close();
  const { readdirSync } = await import('node:fs');
  assert.deepEqual(readdirSync(join(sessionDirA3, 'codex-images')), [], 'steer() race must not leak temp images');
});

test('CodexSessionDriver blocks unretired usage/error leaks when activeRun.turnId is null (5C), prunes zombie abortedCompactions (2D_multi), and disambiguates consecutive compactions (2C_A2_B5, 2B_A2_B5)', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-iter5-reg-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const readJsonLines = async (filePath: string) =>
    (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { type?: string; method?: string; params?: { turnId?: string } });

  const baseInit = (sessionId: string) => ({
    sessionId,
    sessionKind: 'orchestrator' as const,
    harness: 'codex' as const,
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // 1. 5C: Late thread/tokenUsage/updated & error from unretired aborted compaction before contextCompaction item
  // must NOT bill or poison activeRun while activeRun.turnId === null.
  {
    const fake5c = await createFakeCodexEnv(join(root, 'case-5c'));
    const events5c: DriverEventPayload[] = [];
    const driver5c = new CodexSessionDriver(
      { onEvent: (e) => events5c.push(e), onExit: () => {} },
      {
        executablePath: fake5c.executablePath,
        env: {
          ...fake5c.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            {
              turnId: 'turn_cmp_5c',
              startDelayMs: 30,
              slowMs: 80,
              omitContextCompactionItem: true,
              emitUsageAndErrorAfterStartMs: 5,
            },
          ]),
        },
      },
    );
    t.after(async () => { await driver5c.close(); });
    await driver5c.initialize(baseInit('sess-5c'));

    const cmp5c = driver5c.compact();
    await waitUntil(async () => {
      const raw = await readFile(fake5c.logFile, 'utf8').catch(() => '');
      return raw.includes('"thread/compact/start"');
    }, '5C thread/compact/start logged');
    driver5c.abort();
    assert.equal((await cmp5c).status, 'aborted');

    const run5c = await driver5c.run(
      makeTask('sess-5c', '[scenario:delay-turn-start:120] [scenario:turn-fail-null-error]', 'prompt', 'task-new-5c'),
    );
    assert.equal(run5c.status, 'failed');
    assert.equal(run5c.error, 'Codex turn failed', '5C must not leak Late compaction error into activeRun.lastError');
    const leakedUsage = events5c.filter(e => e.type === 'session_usage' && e.taskId === 'task-new-5c');
    assert.deepEqual(leakedUsage, [], '5C must not bill compaction usage to task-new-5c');
    await driver5c.close();
  }

  // 2. 2D_multi: slow RPC reject + delayed turn/started + omitted turn/started -> run() -> follow-up C4 compact()
  {
    const fake2dm = await createFakeCodexEnv(join(root, 'case-2d-multi'));
    const driver2dm = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake2dm.executablePath,
        env: {
          ...fake2dm.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { errorDelayMs: 150 },
            { startDelayMs: 80, slowMs: 100, turnId: 'turn_cmp_2d_2' },
            { omitNotifications: true, turnId: 'turn_cmp_2d_3' },
            { startDelayMs: 10, slowMs: 25, turnId: 'turn_cmp_2d_4' },
          ]),
        },
      },
    );
    t.after(async () => { await driver2dm.close(); });
    await driver2dm.initialize(baseInit('sess-2d-multi'));

    const c1 = driver2dm.compact();
    await waitUntil(async () => (await readJsonLines(fake2dm.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, '2D_multi C1');
    driver2dm.abort();
    assert.equal((await c1).status, 'aborted');

    const c2 = driver2dm.compact();
    await waitUntil(async () => (await readJsonLines(fake2dm.logFile)).filter(l => l.method === 'thread/compact/start').length >= 2, '2D_multi C2');
    driver2dm.abort();
    assert.equal((await c2).status, 'aborted');

    const c3 = driver2dm.compact();
    await waitUntil(async () => (await readJsonLines(fake2dm.logFile)).filter(l => l.method === 'thread/compact/start').length >= 3, '2D_multi C3');
    driver2dm.abort();
    assert.equal((await c3).status, 'aborted');

    const runRes = await driver2dm.run(makeTask('sess-2d-multi', '[scenario:slow:170] After multi aborted compacts', 'prompt', 'task-2dm-run'));
    assert.equal(runRes.status, 'completed');

    const c4Res = await driver2dm.compact();
    assert.equal(c4Res.status, 'completed', 'C4 after omitted-turn-started C3 and completed run() must settle cleanly');

    const interrupts = (await readJsonLines(fake2dm.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.deepEqual(interrupts.map(i => i.params?.turnId), ['turn_cmp_2d_2']);
    await driver2dm.close();
  }

  // 3. 2C_A2_B5: C1 delayed turn/started (120ms) -> abort() -> immediate C2 fast (10ms)
  {
    const fake2c = await createFakeCodexEnv(join(root, 'case-2c-a2-b5'));
    const driver2c = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake2c.executablePath,
        env: {
          ...fake2c.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 120, slowMs: 80, turnId: 'turn_cmp_2c_1' },
            { startDelayMs: 10, slowMs: 15, turnId: 'turn_cmp_2c_2' },
          ]),
        },
      },
    );
    t.after(async () => { await driver2c.close(); });
    await driver2c.initialize(baseInit('sess-2c-a2-b5'));

    const c1 = driver2c.compact();
    await waitUntil(async () => (await readJsonLines(fake2c.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, '2C_A2_B5 C1');
    driver2c.abort();
    assert.equal((await c1).status, 'aborted');

    const c2Res = await driver2c.compact();
    assert.equal(c2Res.status, 'completed');

    const interrupts = await waitUntil(async () => {
      const found = (await readJsonLines(fake2c.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
      return found.length >= 1 ? found : null;
    }, '2C_A2_B5 turn/interrupt logged');
    assert.deepEqual(interrupts.map(i => i.params?.turnId), ['turn_cmp_2c_1'], 'Only turn_cmp_2c_1 must be interrupted');
    await driver2c.close();
  }

  // 4. 2B_A2_B5: C1 slow RPC reject (180ms) -> abort() -> immediate C2 fast completing via turn/completed without thread/compacted
  {
    const fake2b = await createFakeCodexEnv(join(root, 'case-2b-a2-b5'));
    const driver2b = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake2b.executablePath,
        env: {
          ...fake2b.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { errorDelayMs: 180 },
            { startDelayMs: 10, slowMs: 10, omitCompactedNotification: true, turnId: 'turn_cmp_2b_2' },
          ]),
        },
      },
    );
    t.after(async () => { await driver2b.close(); });
    await driver2b.initialize(baseInit('sess-2b-a2-b5'));

    const c1 = driver2b.compact();
    await waitUntil(async () => (await readJsonLines(fake2b.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, '2B_A2_B5 C1');
    driver2b.abort();
    assert.equal((await c1).status, 'aborted');

    const c2Res = await driver2b.compact();
    assert.equal(c2Res.status, 'completed', 'C2 must settle cleanly via buffered turn/completed without thread/compacted');
    const interrupts = (await readJsonLines(fake2b.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.equal(interrupts.length, 0);
    await driver2b.close();
  }
});

test('CodexSessionDriver preserves earlyUsageByTurn with abortedCompactions (6D), avoids killing slower C2 (6E), and settles direct C2 after omitted turn/started C1 (6F)', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-iter6-reg-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const readJsonLines = async (filePath: string) =>
    (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { type?: string; method?: string; params?: { turnId?: string } });

  const baseInit = (sessionId: string) => ({
    sessionId,
    sessionKind: 'orchestrator' as const,
    harness: 'codex' as const,
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // 1. 6D: turn/started + thread/tokenUsage/updated arrive BEFORE turn/start RPC response while abortedCompactions is non-empty
  {
    const fake6d = await createFakeCodexEnv(join(root, 'case-6d'));
    const events6d: DriverEventPayload[] = [];
    const driver6d = new CodexSessionDriver(
      { onEvent: (e) => events6d.push(e), onExit: () => {} },
      {
        executablePath: fake6d.executablePath,
        env: {
          ...fake6d.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 200, slowMs: 80, turnId: 'turn_cmp_6d_1' },
          ]),
        },
      },
    );
    t.after(async () => { await driver6d.close(); });
    await driver6d.initialize(baseInit('sess-6d'));

    const c1 = driver6d.compact();
    await waitUntil(async () => (await readJsonLines(fake6d.logFile)).some(l => l.method === 'thread/compact/start'), '6D C1');
    driver6d.abort();
    assert.equal((await c1).status, 'aborted');

    const runRes = await driver6d.run(
      makeTask(
        'sess-6d',
        '[scenario:turn-started-before-response:80] [scenario:early-usage-before-response] Early usage 6D',
        'prompt',
        'task-6d',
      ),
    );
    assert.equal(runRes.status, 'completed');
    const usageEvents = events6d.filter(
      (e): e is Extract<DriverEventPayload, { type: 'session_usage' }> => e.type === 'session_usage' && e.taskId === 'task-6d',
    );
    assert.equal(usageEvents.length, 1, '6D must replay buffered early usage once turn/start response binds turnId');
    assert.equal(usageEvents[0]!.usage.totalTokens, 321);

    const interrupts = await waitUntil(async () => {
      const found = (await readJsonLines(fake6d.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
      return found.length >= 1 ? found : null;
    }, '6D turn/interrupt for C1');
    assert.deepEqual(interrupts.map(i => i.params?.turnId), ['turn_cmp_6d_1']);
    await driver6d.close();
  }

  // 2. 6E: C2 takes longer to complete (150ms) than C1's delayed turn/started (60ms)
  {
    const fake6e = await createFakeCodexEnv(join(root, 'case-6e'));
    const driver6e = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake6e.executablePath,
        env: {
          ...fake6e.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 60, slowMs: 350, turnId: 'turn_cmp_6e_1' },
            { startDelayMs: 10, slowMs: 150, turnId: 'turn_cmp_6e_2' },
          ]),
        },
      },
    );
    t.after(async () => { await driver6e.close(); });
    await driver6e.initialize(baseInit('sess-6e'));

    const c1 = driver6e.compact();
    await waitUntil(async () => (await readJsonLines(fake6e.logFile)).some(l => l.method === 'thread/compact/start'), '6E C1');
    driver6e.abort();
    assert.equal((await c1).status, 'aborted');

    const c2StartedAt = Date.now();
    const c2Res = await driver6e.compact();
    const c2Elapsed = Date.now() - c2StartedAt;
    assert.equal(c2Res.status, 'completed', '6E C2 must complete instead of being killed before C1 finishes');
    assert.ok(c2Elapsed >= 150, `6E C2 must not resolve prematurely (elapsed=${c2Elapsed}ms)`);
    assert.equal((await driver6e.run(makeTask('sess-6e', 'After 6E', 'prompt', 'task-6e-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fake6e.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_6e_2'),
      `6E must never interrupt C2 real compaction turn (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driver6e.close();
  }

  // 3. 6F: Aborted C1 omits turn/started, followed directly by C2 = compact() (no intervening run()) across all completion shapes + follow-up C3 & run()
  {
    const fake6f = await createFakeCodexEnv(join(root, 'case-6f'));
    const driver6f = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake6f.executablePath,
        env: {
          ...fake6f.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { omitNotifications: true, turnId: 'turn_cmp_6f_1' },
            { startDelayMs: 10, slowMs: 20, turnId: 'turn_cmp_6f_2' },
            { omitNotifications: true, turnId: 'turn_cmp_6f_3' },
            { startDelayMs: 10, slowMs: 20, omitCompactedNotification: true, turnId: 'turn_cmp_6f_4' },
            { omitNotifications: true, turnId: 'turn_cmp_6f_5' },
            { turnId: 'turn_cmp_6f_6' },
            { startDelayMs: 10, slowMs: 15, turnId: 'turn_cmp_6f_7' },
          ]),
        },
      },
    );
    t.after(async () => { await driver6f.close(); });
    await driver6f.initialize(baseInit('sess-6f'));

    // 6F-a: C1 omitted -> C2 emits turn/started + thread/compacted + turn/completed
    const c1 = driver6f.compact();
    await waitUntil(async () => (await readJsonLines(fake6f.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, '6F C1');
    driver6f.abort();
    assert.equal((await c1).status, 'aborted');
    assert.equal((await driver6f.compact()).status, 'completed', '6F-a direct C2 must resolve cleanly');

    // 6F-b: C1 omitted -> C2 emits turn/started + turn/completed (no thread/compacted)
    const c3 = driver6f.compact();
    await waitUntil(async () => (await readJsonLines(fake6f.logFile)).filter(l => l.method === 'thread/compact/start').length >= 3, '6F C3');
    driver6f.abort();
    assert.equal((await c3).status, 'aborted');
    assert.equal((await driver6f.compact()).status, 'completed', '6F-b direct C2 without thread/compacted must resolve cleanly');

    // 6F-c: C1 omitted -> C2 emits item/started + thread/compacted (no turn/started, no turn/completed), followed by C3 compact() and run()
    const c5 = driver6f.compact();
    await waitUntil(async () => (await readJsonLines(fake6f.logFile)).filter(l => l.method === 'thread/compact/start').length >= 5, '6F C5');
    driver6f.abort();
    assert.equal((await c5).status, 'aborted');
    assert.equal((await driver6f.compact()).status, 'completed', '6F-c direct C2 without turn/started or turn/completed must resolve cleanly');
    assert.equal((await driver6f.compact()).status, 'completed', 'Follow-up C3 compact() after stale C1 pruning must resolve cleanly');
    assert.equal((await driver6f.run(makeTask('sess-6f', 'After 6F', 'prompt', 'task-6f-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fake6f.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.equal(interrupts.length, 0);
    await driver6f.close();
  }
});

test('CodexSessionDriver ignores stale mismatched thread/compacted and pre-response turn/started during follow-up compact() (6F_e_X2b, 6F_f)', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-iter7-reg-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const readJsonLines = async (filePath: string) =>
    (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { type?: string; method?: string; params?: { turnId?: string } });

  const baseInit = (sessionId: string) => ({
    sessionId,
    sessionKind: 'orchestrator' as const,
    harness: 'codex' as const,
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // 1. 6F_e_X2b (delayed turn/started C1 -> fast C2 -> slow C3 started before C1 fires)
  {
    const fakeX2b = await createFakeCodexEnv(join(root, 'case-6f-e-x2b'));
    const driverX2b = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeX2b.executablePath,
        env: {
          ...fakeX2b.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 150, slowMs: 100, turnId: 'turn_cmp_x2b_1' },
            { startDelayMs: 10, slowMs: 20, turnId: 'turn_cmp_x2b_2' },
            { startDelayMs: 10, slowMs: 380, turnId: 'turn_cmp_x2b_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driverX2b.close(); });
    await driverX2b.initialize(baseInit('sess-6f-e-x2b'));

    const c1 = driverX2b.compact();
    await waitUntil(async () => (await readJsonLines(fakeX2b.logFile)).some(l => l.method === 'thread/compact/start'), '6F_e_X2b C1');
    driverX2b.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driverX2b.compact()).status, 'completed', 'Fast C2 must complete');

    const c3StartedAt = Date.now();
    const c3Res = await driverX2b.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.equal(c3Res.status, 'completed');
    assert.ok(c3Elapsed >= 330, `C3 must not resolve prematurely on stale C1 (elapsed=${c3Elapsed}ms)`);
    assert.equal((await driverX2b.run(makeTask('sess-6f-e-x2b', 'After 6F_e_X2b', 'prompt', 'task-x2b-after'))).status, 'completed');
    const interrupts = (await readJsonLines(fakeX2b.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_x2b_3'),
      `6F_e_X2b must never interrupt C3 real compaction turn (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driverX2b.close();
  }

  // 2. 6F_e_X2b (same-tick/omitted turn/started C1 emitting thread/compacted('turn_cmp_1') while C3 is active)
  {
    const fakeCompOnly = await createFakeCodexEnv(join(root, 'case-6f-e-x2b-compacted'));
    const driverCompOnly = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeCompOnly.executablePath,
        env: {
          ...fakeCompOnly.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 150, omitTurnStarted: true, omitContextCompactionItem: true, immediateCompacted: true, turnId: 'turn_cmp_stale_1' },
            { startDelayMs: 10, slowMs: 20, turnId: 'turn_cmp_fast_2' },
            { startDelayMs: 10, slowMs: 380, turnId: 'turn_cmp_slow_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driverCompOnly.close(); });
    await driverCompOnly.initialize(baseInit('sess-6f-e-x2b-compacted'));

    const c1 = driverCompOnly.compact();
    await waitUntil(async () => (await readJsonLines(fakeCompOnly.logFile)).some(l => l.method === 'thread/compact/start'), 'C1');
    driverCompOnly.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driverCompOnly.compact()).status, 'completed');

    const c3StartedAt = Date.now();
    const c3Res = await driverCompOnly.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.equal(c3Res.status, 'completed');
    assert.ok(c3Elapsed >= 330, `C3 must ignore mismatched thread/compacted(turn_cmp_stale_1) (elapsed=${c3Elapsed}ms)`);
    assert.equal((await driverCompOnly.run(makeTask('sess-6f-e-x2b-compacted', 'After mismatched thread/compacted', 'prompt', 'task-comp-after'))).status, 'completed');
    await driverCompOnly.close();
  }

  // 3. 6F_f: C1 -> fast run() -> slow C2 = compact() while C1 emits delayed thread/compacted('turn_cmp_1')
  {
    const fake6ff = await createFakeCodexEnv(join(root, 'case-6f-f'));
    const driver6ff = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake6ff.executablePath,
        env: {
          ...fake6ff.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 150, omitTurnStarted: true, omitContextCompactionItem: true, immediateCompacted: true, turnId: 'turn_cmp_6ff_1' },
            { startDelayMs: 10, slowMs: 380, turnId: 'turn_cmp_6ff_2' },
          ]),
        },
      },
    );
    t.after(async () => { await driver6ff.close(); });
    await driver6ff.initialize(baseInit('sess-6f-f'));

    const c1 = driver6ff.compact();
    await waitUntil(async () => (await readJsonLines(fake6ff.logFile)).some(l => l.method === 'thread/compact/start'), '6F_f C1');
    driver6ff.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driver6ff.run(makeTask('sess-6f-f', 'Intervening fast run', 'prompt', 'task-6ff-run'))).status, 'completed');

    const c2StartedAt = Date.now();
    const c2Res = await driver6ff.compact();
    const c2Elapsed = Date.now() - c2StartedAt;
    assert.equal(c2Res.status, 'completed');
    assert.ok(c2Elapsed >= 330, `6F_f C2 must not resolve prematurely on stale C1 (elapsed=${c2Elapsed}ms)`);
    assert.equal((await driver6ff.run(makeTask('sess-6f-f', 'After 6F_f', 'prompt', 'task-6ff-after'))).status, 'completed');
    await driver6ff.close();
  }

  // 4. Stale C1 delayed turn/started arrives BEFORE C3's thread/compact/start RPC response
  {
    const fakePreAck = await createFakeCodexEnv(join(root, 'case-6f-pre-ack'));
    const driverPreAck = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakePreAck.executablePath,
        env: {
          ...fakePreAck.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 120, slowMs: 80, turnId: 'turn_cmp_preack_1' },
            { startDelayMs: 10, slowMs: 15, turnId: 'turn_cmp_preack_2' },
            { responseDelayMs: 120, startDelayMs: 10, slowMs: 260, turnId: 'turn_cmp_preack_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driverPreAck.close(); });
    await driverPreAck.initialize(baseInit('sess-6f-pre-ack'));

    const c1 = driverPreAck.compact();
    await waitUntil(async () => (await readJsonLines(fakePreAck.logFile)).some(l => l.method === 'thread/compact/start'), 'PreAck C1');
    driverPreAck.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driverPreAck.compact()).status, 'completed');

    // Start C3 immediately while C1's turn/started (120ms) will arrive BEFORE C3's RPC ack (120ms after C3 starts)
    const c3StartedAt = Date.now();
    const c3Res = await driverPreAck.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.equal(c3Res.status, 'completed');
    assert.ok(c3Elapsed >= 320, `C3 must not bind to stale C1 turn/started arriving before C3 RPC ack (elapsed=${c3Elapsed}ms)`);

    const interrupts = await waitUntil(async () => {
      const found = (await readJsonLines(fakePreAck.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
      return found.length >= 1 ? found : null;
    }, 'PreAck turn/interrupt');
    assert.deepEqual(interrupts.map(i => i.params?.turnId), ['turn_cmp_preack_1']);
    await driverPreAck.close();
  }
});

test('CodexSessionDriver safely disambiguates overlapping staleForNextCompact compactions without interrupting active compaction (7M, 7H, overlapping 7D, overlapping 7L)', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-iter8-stale-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const readJsonLines = async (filePath: string) =>
    (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { type?: string; method?: string; params?: { turnId?: string } });

  const baseInit = (sessionId: string) => ({
    sessionId,
    sessionKind: 'orchestrator' as const,
    harness: 'codex' as const,
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // 1. 7M: stale C1 emits turn/started after C3.rpcSettled and before C3 turn/started -> C3 must complete cleanly without being interrupted
  {
    const fake7m = await createFakeCodexEnv(join(root, 'case-7m'));
    const driver7m = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake7m.executablePath,
        env: {
          ...fake7m.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 60, slowMs: 210, turnId: 'turn_cmp_7m_1' },
            { startDelayMs: 5, slowMs: 15, turnId: 'turn_cmp_7m_2' },
            { responseDelayMs: 10, startDelayMs: 120, slowMs: 300, turnId: 'turn_cmp_7m_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driver7m.close(); });
    await driver7m.initialize(baseInit('sess-7m'));

    const c1 = driver7m.compact();
    await waitUntil(async () => (await readJsonLines(fake7m.logFile)).some(l => l.method === 'thread/compact/start'), '7M C1');
    driver7m.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driver7m.compact()).status, 'completed', '7M fast C2 must complete');

    const c3StartedAt = Date.now();
    const c3Res = await driver7m.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.equal(c3Res.status, 'completed', '7M C3 must complete cleanly');
    assert.ok(c3Elapsed >= 380, `7M C3 must wait for its full slow compaction (elapsed=${c3Elapsed}ms)`);
    assert.equal((await driver7m.run(makeTask('sess-7m', 'After 7M', 'prompt', 'task-7m-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fake7m.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_7m_3'),
      `7M C3 turn_cmp_7m_3 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driver7m.close();
  }

  // 2. 7H: stale C1 + active omitted C3 + slow C4 -> C4 must complete at full slow duration and never be interrupted
  {
    const fake7h = await createFakeCodexEnv(join(root, 'case-7h'));
    const driver7h = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake7h.executablePath,
        env: {
          ...fake7h.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 120, slowMs: 40, turnId: 'turn_cmp_7h_1' },
            { omitNotifications: true, turnId: 'turn_cmp_7h_3' },
            { startDelayMs: 10, slowMs: 350, turnId: 'turn_cmp_7h_4' },
          ]),
        },
      },
    );
    t.after(async () => { await driver7h.close(); });
    await driver7h.initialize(baseInit('sess-7h'));

    const c1 = driver7h.compact();
    await waitUntil(async () => (await readJsonLines(fake7h.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, '7H C1');
    driver7h.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driver7h.run(makeTask('sess-7h', 'Intervening run', 'prompt', 'task-7h-run'))).status, 'completed');

    const c3 = driver7h.compact();
    await waitUntil(async () => (await readJsonLines(fake7h.logFile)).filter(l => l.method === 'thread/compact/start').length >= 2, '7H C3');
    driver7h.abort();
    assert.equal((await c3).status, 'aborted');

    const c4StartedAt = Date.now();
    const c4Res = await driver7h.compact();
    const c4Elapsed = Date.now() - c4StartedAt;
    assert.equal(c4Res.status, 'completed', '7H C4 must complete cleanly');
    assert.ok(c4Elapsed >= 300, `7H C4 must not resolve prematurely on stale C1 (elapsed=${c4Elapsed}ms)`);
    assert.equal((await driver7h.run(makeTask('sess-7h', 'After 7H', 'prompt', 'task-7h-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fake7h.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_7h_4'),
      `7H C4 turn_cmp_7h_4 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driver7h.close();
  }

  // 3. Overlapping 7D: stale C1 emits item/started(contextCompaction) after C3.rpcSettled and before C3 turn/started, overlapping C3
  {
    const fake7d = await createFakeCodexEnv(join(root, 'case-7d-overlap'));
    const driver7d = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake7d.executablePath,
        env: {
          ...fake7d.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 60, omitTurnStarted: true, slowMs: 180, turnId: 'turn_cmp_7d_1' },
            { startDelayMs: 5, slowMs: 15, turnId: 'turn_cmp_7d_2' },
            { responseDelayMs: 10, startDelayMs: 120, slowMs: 320, turnId: 'turn_cmp_7d_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driver7d.close(); });
    await driver7d.initialize(baseInit('sess-7d-overlap'));

    const c1 = driver7d.compact();
    await waitUntil(async () => (await readJsonLines(fake7d.logFile)).some(l => l.method === 'thread/compact/start'), '7D C1');
    driver7d.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driver7d.compact()).status, 'completed');

    const c3StartedAt = Date.now();
    const c3Res = await driver7d.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.equal(c3Res.status, 'completed', 'Overlapping 7D C3 must complete cleanly');
    assert.ok(c3Elapsed >= 400, `Overlapping 7D C3 must wait for full slow duration (elapsed=${c3Elapsed}ms)`);
    assert.equal((await driver7d.run(makeTask('sess-7d-overlap', 'After 7D', 'prompt', 'task-7d-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fake7d.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_7d_3'),
      `Overlapping 7D C3 turn_cmp_7d_3 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driver7d.close();
  }

  // 4. Overlapping 7L: C3 turn/started arrives before stale C1 turn/completed(failed) -> C3 must still complete cleanly
  {
    const fake7l = await createFakeCodexEnv(join(root, 'case-7l-overlap'));
    const driver7l = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fake7l.executablePath,
        env: {
          ...fake7l.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            {
              startDelayMs: 90,
              omitTurnStarted: true,
              omitContextCompactionItem: true,
              omitCompactedNotification: true,
              immediateCompacted: true,
              turnStatus: 'failed',
              turnError: 'Stale compaction failed',
              turnId: 'turn_cmp_7l_1',
            },
            { startDelayMs: 5, slowMs: 15, turnId: 'turn_cmp_7l_2' },
            { responseDelayMs: 10, startDelayMs: 10, slowMs: 360, turnId: 'turn_cmp_7l_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driver7l.close(); });
    await driver7l.initialize(baseInit('sess-7l-overlap'));

    const c1 = driver7l.compact();
    await waitUntil(async () => (await readJsonLines(fake7l.logFile)).some(l => l.method === 'thread/compact/start'), '7L C1');
    driver7l.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driver7l.compact()).status, 'completed');

    const c3StartedAt = Date.now();
    const c3Res = await driver7l.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.deepEqual(c3Res, { status: 'completed', error: null }, 'Overlapping 7L C3 must not falsely fail on stale C1');
    assert.ok(c3Elapsed >= 330, `Overlapping 7L C3 must wait for full slow duration (elapsed=${c3Elapsed}ms)`);
    assert.equal((await driver7l.run(makeTask('sess-7l-overlap', 'After 7L', 'prompt', 'task-7l-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fake7l.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_7l_3'),
      `Overlapping 7L C3 turn_cmp_7l_3 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driver7l.close();
  }
});

test('CodexSessionDriver preserves staleForNextCompact protection across mixed stale + active + slow 3-turn races (S2, S6)', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-iter9-s2-s6-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const readJsonLines = async (filePath: string) =>
    (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { type?: string; method?: string; params?: { turnId?: string } });

  const baseInit = (sessionId: string) => ({
    sessionId,
    sessionKind: 'orchestrator' as const,
    harness: 'codex' as const,
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // 1. S2: C1(stale) + C3(pre-ack aborted) + C4(slow): C4 starts before C3 acks, C1 completes first, then C3 emits & completes before C4
  {
    const fakeS2 = await createFakeCodexEnv(join(root, 'case-s2'));
    const driverS2 = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeS2.executablePath,
        env: {
          ...fakeS2.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 220, slowMs: 40, turnId: 'turn_cmp_s2_1' },
            { startDelayMs: 5, slowMs: 10, turnId: 'turn_cmp_s2_2' },
            { responseDelayMs: 320, startDelayMs: 10, slowMs: 40, turnId: 'turn_cmp_s2_3' },
            { startDelayMs: 10, slowMs: 500, turnId: 'turn_cmp_s2_4' },
          ]),
        },
      },
    );
    t.after(async () => { await driverS2.close(); });
    await driverS2.initialize(baseInit('sess-s2'));

    const c1 = driverS2.compact();
    await waitUntil(async () => (await readJsonLines(fakeS2.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, 'S2 C1');
    driverS2.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driverS2.compact()).status, 'completed', 'S2 fast C2 must complete');

    const c3 = driverS2.compact();
    await waitUntil(async () => (await readJsonLines(fakeS2.logFile)).filter(l => l.method === 'thread/compact/start').length >= 3, 'S2 C3');
    driverS2.abort();
    assert.equal((await c3).status, 'aborted');

    const c4StartedAt = Date.now();
    const c4Res = await driverS2.compact();
    const c4Elapsed = Date.now() - c4StartedAt;
    assert.equal(c4Res.status, 'completed', 'S2 C4 must complete cleanly');
    assert.ok(c4Elapsed >= 420, `S2 C4 must wait for its full slow compaction (elapsed=${c4Elapsed}ms)`);
    assert.equal((await driverS2.run(makeTask('sess-s2', 'After S2', 'prompt', 'task-s2-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fakeS2.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_s2_4'),
      `S2 C4 turn_cmp_s2_4 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driverS2.close();
  }

  // 2. S6: C1(stale) + C3(active settled) + C4(slow): both C3 and C1 emit and complete while C4 is running
  {
    const fakeS6 = await createFakeCodexEnv(join(root, 'case-s6'));
    const driverS6 = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeS6.executablePath,
        env: {
          ...fakeS6.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 150, slowMs: 150, turnId: 'turn_cmp_s6_1' },
            { startDelayMs: 5, slowMs: 10, turnId: 'turn_cmp_s6_2' },
            { startDelayMs: 60, slowMs: 40, turnId: 'turn_cmp_s6_3' },
            { responseDelayMs: 10, startDelayMs: 10, slowMs: 450, turnId: 'turn_cmp_s6_4' },
          ]),
        },
      },
    );
    t.after(async () => { await driverS6.close(); });
    await driverS6.initialize(baseInit('sess-s6'));

    const c1 = driverS6.compact();
    await waitUntil(async () => (await readJsonLines(fakeS6.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, 'S6 C1');
    driverS6.abort();
    assert.equal((await c1).status, 'aborted');

    assert.equal((await driverS6.compact()).status, 'completed', 'S6 fast C2 must complete');

    const c3 = driverS6.compact();
    await waitUntil(async () => (await readJsonLines(fakeS6.logFile)).filter(l => l.method === 'thread/compact/start').length >= 3, 'S6 C3');
    driverS6.abort();
    assert.equal((await c3).status, 'aborted');

    const c4StartedAt = Date.now();
    const c4Res = await driverS6.compact();
    const c4Elapsed = Date.now() - c4StartedAt;
    assert.equal(c4Res.status, 'completed', 'S6 C4 must complete cleanly');
    assert.ok(c4Elapsed >= 380, `S6 C4 must wait for its full slow compaction (elapsed=${c4Elapsed}ms)`);
    assert.equal((await driverS6.run(makeTask('sess-s6', 'After S6', 'prompt', 'task-s6-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fakeS6.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_s6_4'),
      `S6 C4 turn_cmp_s6_4 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driverS6.close();
  }
});

test('CodexSessionDriver never interrupts live compaction when active aborted compactions finish first (S15-S18) and prefers running candidate on pre-ack RPC reject (S14b)', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-iter10-optb-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const readJsonLines = async (filePath: string) =>
    (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as { type?: string; method?: string; params?: { turnId?: string } });

  const baseInit = (sessionId: string) => ({
    sessionId,
    sessionKind: 'orchestrator' as const,
    harness: 'codex' as const,
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: null,
    agentDir: join(root, 'agent'),
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    model: { provider: 'openai', modelId: 'gpt-5.3-codex' },
  });

  // 1. S15: C1(active settled) + C2(active settled) + C3(slow), C1 completes before C2 starts
  {
    const fakeS15 = await createFakeCodexEnv(join(root, 'case-s15'));
    const driverS15 = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeS15.executablePath,
        env: {
          ...fakeS15.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 60, slowMs: 40, turnId: 'turn_cmp_s15_1' },
            { startDelayMs: 220, slowMs: 40, turnId: 'turn_cmp_s15_2' },
            { responseDelayMs: 10, startDelayMs: 10, slowMs: 420, turnId: 'turn_cmp_s15_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driverS15.close(); });
    await driverS15.initialize(baseInit('sess-s15'));

    const c1 = driverS15.compact();
    await waitUntil(async () => (await readJsonLines(fakeS15.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, 'S15 C1');
    driverS15.abort();
    assert.equal((await c1).status, 'aborted');

    const c2 = driverS15.compact();
    await waitUntil(async () => (await readJsonLines(fakeS15.logFile)).filter(l => l.method === 'thread/compact/start').length >= 2, 'S15 C2');
    driverS15.abort();
    assert.equal((await c2).status, 'aborted');

    const c3StartedAt = Date.now();
    const c3Res = await driverS15.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.equal(c3Res.status, 'completed');
    assert.ok(c3Elapsed >= 370, `S15 C3 must complete full slow duration (elapsed=${c3Elapsed}ms)`);
    assert.equal((await driverS15.run(makeTask('sess-s15', 'After S15', 'prompt', 'task-s15-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fakeS15.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_s15_3'),
      `S15 C3 turn_cmp_s15_3 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driverS15.close();
  }

  // 2. S16: C1(active settled) + C2(pre-ack unsettled) + C3(slow), C1 completes before C2 acks
  {
    const fakeS16 = await createFakeCodexEnv(join(root, 'case-s16'));
    const driverS16 = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeS16.executablePath,
        env: {
          ...fakeS16.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 60, slowMs: 40, turnId: 'turn_cmp_s16_1' },
            { responseDelayMs: 250, startDelayMs: 10, slowMs: 40, turnId: 'turn_cmp_s16_2' },
            { responseDelayMs: 10, startDelayMs: 10, slowMs: 420, turnId: 'turn_cmp_s16_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driverS16.close(); });
    await driverS16.initialize(baseInit('sess-s16'));

    const c1 = driverS16.compact();
    await waitUntil(async () => (await readJsonLines(fakeS16.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, 'S16 C1');
    driverS16.abort();
    assert.equal((await c1).status, 'aborted');

    const c2 = driverS16.compact();
    await waitUntil(async () => (await readJsonLines(fakeS16.logFile)).filter(l => l.method === 'thread/compact/start').length >= 2, 'S16 C2');
    driverS16.abort();
    assert.equal((await c2).status, 'aborted');

    const c3StartedAt = Date.now();
    const c3Res = await driverS16.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.equal(c3Res.status, 'completed');
    assert.ok(c3Elapsed >= 370, `S16 C3 must complete full slow duration (elapsed=${c3Elapsed}ms)`);
    assert.equal((await driverS16.run(makeTask('sess-s16', 'After S16', 'prompt', 'task-s16-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fakeS16.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_s16_3'),
      `S16 C3 turn_cmp_s16_3 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driverS16.close();
  }

  // 3. S17: C1(active settled) + C2(active settled) both started + C3(slow), C1 completes first
  {
    const fakeS17 = await createFakeCodexEnv(join(root, 'case-s17'));
    const driverS17 = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeS17.executablePath,
        env: {
          ...fakeS17.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 60, slowMs: 40, turnId: 'turn_cmp_s17_1' },
            { startDelayMs: 80, slowMs: 200, turnId: 'turn_cmp_s17_2' },
            { responseDelayMs: 10, startDelayMs: 10, slowMs: 420, turnId: 'turn_cmp_s17_3' },
          ]),
        },
      },
    );
    t.after(async () => { await driverS17.close(); });
    await driverS17.initialize(baseInit('sess-s17'));

    const c1 = driverS17.compact();
    await waitUntil(async () => (await readJsonLines(fakeS17.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, 'S17 C1');
    driverS17.abort();
    assert.equal((await c1).status, 'aborted');

    const c2 = driverS17.compact();
    await waitUntil(async () => (await readJsonLines(fakeS17.logFile)).filter(l => l.method === 'thread/compact/start').length >= 2, 'S17 C2');
    driverS17.abort();
    assert.equal((await c2).status, 'aborted');

    const c3StartedAt = Date.now();
    const c3Res = await driverS17.compact();
    const c3Elapsed = Date.now() - c3StartedAt;
    assert.equal(c3Res.status, 'completed');
    assert.ok(c3Elapsed >= 370, `S17 C3 must complete full slow duration (elapsed=${c3Elapsed}ms)`);
    assert.equal((await driverS17.run(makeTask('sess-s17', 'After S17', 'prompt', 'task-s17-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fakeS17.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_s17_3'),
      `S17 C3 turn_cmp_s17_3 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driverS17.close();
  }

  // 4. S18: Minimal 2-compaction race: C1(active settled) + C2(slow), C2 starts first, C1 completes first
  {
    const fakeS18 = await createFakeCodexEnv(join(root, 'case-s18'));
    const driverS18 = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeS18.executablePath,
        env: {
          ...fakeS18.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            { startDelayMs: 60, slowMs: 40, turnId: 'turn_cmp_s18_1' },
            { responseDelayMs: 10, startDelayMs: 10, slowMs: 400, turnId: 'turn_cmp_s18_2' },
          ]),
        },
      },
    );
    t.after(async () => { await driverS18.close(); });
    await driverS18.initialize(baseInit('sess-s18'));

    const c1 = driverS18.compact();
    await waitUntil(async () => (await readJsonLines(fakeS18.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, 'S18 C1');
    driverS18.abort();
    assert.equal((await c1).status, 'aborted');

    const c2StartedAt = Date.now();
    const c2Res = await driverS18.compact();
    const c2Elapsed = Date.now() - c2StartedAt;
    assert.equal(c2Res.status, 'completed');
    assert.ok(c2Elapsed >= 350, `S18 C2 must complete full slow duration (elapsed=${c2Elapsed}ms)`);
    assert.equal((await driverS18.run(makeTask('sess-s18', 'After S18', 'prompt', 'task-s18-after'))).status, 'completed');

    const interrupts = (await readJsonLines(fakeS18.logFile)).filter(l => l.type === 'rpc' && l.method === 'turn/interrupt');
    assert.ok(
      interrupts.every(i => i.params?.turnId !== 'turn_cmp_s18_2'),
      `S18 C2 turn_cmp_s18_2 must NEVER be interrupted (got ${JSON.stringify(interrupts.map(i => i.params?.turnId))})`,
    );
    await driverS18.close();
  }

  // 5. S14b: C1 pre-ack RPC reject while completed extra turn precedes still-running C2 turn in ambiguousStartedTurnIds
  {
    const fakeS14b = await createFakeCodexEnv(join(root, 'case-s14b'));
    const driverS14b = new CodexSessionDriver(
      { onEvent: () => {}, onExit: () => {} },
      {
        executablePath: fakeS14b.executablePath,
        env: {
          ...fakeS14b.env,
          ECHORA_FAKE_CODEX_COMPACT_SCRIPT: JSON.stringify([
            {
              errorDelayMs: 160,
              extraTurn: { turnId: 'turn_cmp_s14b_extra', startDelayMs: 30, slowMs: 10 },
            },
            { responseDelayMs: 10, startDelayMs: 40, slowMs: 360, turnId: 'turn_cmp_s14b_2' },
          ]),
        },
      },
    );
    t.after(async () => { await driverS14b.close(); });
    await driverS14b.initialize(baseInit('sess-s14b'));

    const c1 = driverS14b.compact();
    await waitUntil(async () => (await readJsonLines(fakeS14b.logFile)).filter(l => l.method === 'thread/compact/start').length >= 1, 'S14b C1');
    driverS14b.abort();
    assert.equal((await c1).status, 'aborted');

    const c2StartedAt = Date.now();
    const c2Res = await driverS14b.compact();
    const c2Elapsed = Date.now() - c2StartedAt;
    assert.equal(c2Res.status, 'completed');
    assert.ok(c2Elapsed >= 350, `S14b C2 must prefer still-running turn_cmp_s14b_2 over completed turn_cmp_s14b_extra (elapsed=${c2Elapsed}ms)`);
    assert.equal((await driverS14b.run(makeTask('sess-s14b', 'After S14b', 'prompt', 'task-s14b-after'))).status, 'completed');
    await driverS14b.close();
  }
});

test('CodexSessionDriver quotes dotted customMcpServers keys and resolves codex executable via options.homedir', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-dotted-mcp-'));
  const cwd = join(root, 'workspace');
  const sessionDir = join(root, 'session');
  const customHome = join(root, 'custom-home');
  const nvmBin = join(customHome, '.nvm', 'versions', 'node', 'v22.0.0', 'bin');
  const stateDir = join(root, 'fake-codex-state');
  const logFile = join(stateDir, 'invocations.jsonl');
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
    mkdir(nvmBin, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
  ]);
  const wrapperPath = join(nvmBin, 'codex');
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX_SERVER}" "$@"\n`,
    'utf8',
  );
  await chmod(wrapperPath, 0o755);

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const driver = new CodexSessionDriver(
    { onEvent: () => {}, onExit: () => {} },
    {
      homedir: customHome,
      env: {
        ...process.env,
        PATH: '',
        HOME: '/tmp/should-be-overridden-by-homedir',
        ECHORA_FAKE_CODEX_STATE_DIR: stateDir,
        ECHORA_FAKE_CODEX_LOG: logFile,
      },
    },
  );
  t.after(async () => { await driver.close(); });

  await driver.initialize({
    sessionId: 'sess-dotted-mcp',
    sessionKind: 'orchestrator',
    harness: 'codex',
    hasHistory: false,
    cwd,
    sessionDir,
    sessionFile: null,
    externalSessionId: null,
    harnessConfig: {},
    agentDir: join(root, 'agent'),
    model: null,
    enableScheduleTool: false,
    enableWorktreeWorkerTool: false,
    customMcpServers: {
      pi_srv: {
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'console.log("pi")'],
        env: { FOO: 'bar' },
      },
      'my.server-1': {
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'console.log("ok")'],
        env: { DOT_ENV: 'val' },
      },
      'with space': {
        transport: 'http',
        url: 'http://127.0.0.1:8888/mcp',
        headers: { 'X-A': '1' },
      },
      'srv=1': {
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'console.log("eq")'],
      },
    },
    mcpBridge: {
      url: 'http://127.0.0.1:9999/mcp/host',
      token: 'echora-secret-mcp-token',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      stdioCommand: process.execPath,
      stdioArgs: ['-e', ''],
      stdioEnv: { ECHORA_MCP_TOKEN: 'echora-secret-mcp-token' },
    },
  });

  const logLines = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const startup = logLines.find((l) => l.type === 'startup') as {
    argv?: string[];
    mcpServers?: Record<string, { env?: Record<string, string>; httpHeaders?: Record<string, string>; url?: string }>;
  } | undefined;
  assert.ok(startup?.argv, 'startup invocation should be logged');
  const inlineIdx = startup.argv.findIndex((arg) => arg.startsWith('mcp_servers={'));
  const echoraIdx = startup.argv.findIndex((arg) => arg.startsWith('mcp_servers.echora_host.'));
  assert.ok(inlineIdx >= 0, `Expected unified mcp_servers={...} in argv, got ${JSON.stringify(startup.argv)}`);
  assert.ok(echoraIdx > inlineIdx, `Expected mcp_servers={...} before mcp_servers.echora_host.* in argv, got ${JSON.stringify(startup.argv)}`);
  assert.equal(
    startup.argv.some((arg) => arg.includes('echora-secret-mcp-token')),
    false,
    'ECHORA_MCP_TOKEN must never leak onto argv',
  );
  assert.ok(startup.mcpServers?.pi_srv, 'startup.mcpServers must include pi_srv');
  assert.deepEqual(startup.mcpServers?.pi_srv?.env, { FOO: 'bar' });
  assert.ok(startup.mcpServers?.['my.server-1'], 'startup.mcpServers must include my.server-1');
  assert.ok(startup.mcpServers?.['with space'], 'startup.mcpServers must include with space');
  assert.deepEqual(startup.mcpServers?.['with space']?.httpHeaders, { 'X-A': '1' });
  assert.ok(startup.mcpServers?.['srv=1'], 'startup.mcpServers must include srv=1');
  assert.ok(startup.mcpServers?.echora_host, 'startup.mcpServers must include echora_host');

  const threadStart = logLines.find((l) => l.type === 'rpc' && l.method === 'thread/start') as {
    params?: { config?: { mcp_servers?: Record<string, unknown> } };
  } | undefined;
  assert.ok(threadStart?.params?.config?.mcp_servers?.pi_srv, 'thread/start config should include pi_srv');
  assert.ok(threadStart?.params?.config?.mcp_servers?.['my.server-1'], 'thread/start config should include my.server-1');
  assert.ok(threadStart?.params?.config?.mcp_servers?.['with space'], 'thread/start config should include with space');
  assert.ok(threadStart?.params?.config?.mcp_servers?.['srv=1'], 'thread/start config should include srv=1');
  assert.ok(threadStart?.params?.config?.mcp_servers?.echora_host, 'thread/start config should include echora_host');

  await driver.close();

  // Negative check: fake Codex must faithfully drop earlier bare `-c mcp_servers.pi_srv.*`
  // when `-c mcp_servers={...}` follows it, and reject JSON `{"FOO":"bar"}` map syntax.
  const negLogFile = join(stateDir, 'neg-invocations.jsonl');
  await new Promise<void>((resolveDone, rejectDone) => {
    const child = spawn(
      process.execPath,
      [
        FAKE_CODEX_SERVER,
        'app-server',
        '--listen',
        'stdio://',
        '-c',
        'mcp_servers.pi_srv.command="node"',
        '-c',
        'mcp_servers={ "my.server-1" = { command = "echo" } }',
        '-c',
        'mcp_servers.json_bad.command="node"',
        '-c',
        'mcp_servers.json_bad.env={"FOO":"bar"}',
      ],
      {
        cwd,
        env: {
          ...process.env,
          HOME: customHome,
          CODEX_HOME: join(customHome, '.codex'),
          ECHORA_FAKE_CODEX_STATE_DIR: stateDir,
          ECHORA_FAKE_CODEX_LOG: negLogFile,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.once('error', rejectDone);
    child.stdin.end();
    child.once('exit', () => resolveDone());
  });
  const negLines = (await readFile(negLogFile, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const negStartup = negLines.find((l) => l.type === 'startup') as {
    mcpServers?: Record<string, { env?: Record<string, string> }>;
  } | undefined;
  assert.equal(negStartup?.mcpServers?.pi_srv, undefined, 'bare override before mcp_servers={...} must be clobbered');
  assert.ok(negStartup?.mcpServers?.['my.server-1'], 'inline mcp_servers={...} server must survive');
  assert.equal(negStartup?.mcpServers?.json_bad?.env, undefined, 'JSON {"FOO":"bar"} must not parse as env map');
});

test('probeCodexHarness honors env.HOME fallback and strips ambient CODEX_HOME when homedir is given without env', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-codex-probe-isolation-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const fakeHome = join(root, 'fake-home');
  const fakeNvmBin = join(fakeHome, '.nvm', 'versions', 'node', 'v99.0.0', 'bin');
  const fakeCodexDir = join(fakeHome, '.codex');
  const isolatedNodeDir = join(root, 'isolated-node');
  const isolatedNode = join(isolatedNodeDir, 'node');
  const agentDir = join(root, 'agent');
  const stateDir = join(root, 'codex-state');
  const logFile = join(root, 'codex-invocations.jsonl');
  const envTraceFile = join(root, 'codex-env-trace.log');

  await Promise.all([
    mkdir(fakeNvmBin, { recursive: true }),
    mkdir(fakeCodexDir, { recursive: true }),
    mkdir(isolatedNodeDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
  ]);

  await writeFile(join(fakeCodexDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-offline-fake' }), 'utf8');
  const fakeCodex = join(fakeNvmBin, 'codex');
  await writeFile(
    fakeCodex,
    [
      '#!/bin/sh',
      `printf '%s\\n' "HOME=$HOME|CODEX_HOME=$CODEX_HOME" >> ${JSON.stringify(envTraceFile)}`,
      `export ECHORA_FAKE_CODEX_STATE_DIR=${JSON.stringify(stateDir)}`,
      `export ECHORA_FAKE_CODEX_LOG=${JSON.stringify(logFile)}`,
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CODEX_SERVER)} "$@"`,
      '',
    ].join('\n'),
    'utf8',
  );
  await chmod(fakeCodex, 0o755);

  // 1. Direct probeCodexHarness with env.HOME (no homedir) resolves under fakeHome
  const envHomeDesc = await probeCodexHarness(
    { agentDir },
    {
      env: { HOME: fakeHome, PATH: '', ECHORA_OFFLINE_PROBE_ONLY: '1' },
      execPath: isolatedNode,
      systemBinDirs: [],
    },
  );
  assert.equal(envHomeDesc.installed, true);
  assert.equal(envHomeDesc.executablePath, fakeCodex);
  assert.equal(envHomeDesc.authStatus, 'authenticated');

  // 2. Direct probeCodexHarness with { homedir: fakeHome } (no env) strips ambient CODEX_HOME
  const prevCodexHome = process.env.CODEX_HOME;
  const ambientBogusCodexHome = join(root, 'should-be-stripped');
  process.env.CODEX_HOME = ambientBogusCodexHome;
  t.after(() => {
    if (prevCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = prevCodexHome;
    }
  });

  try {
    const homedirDesc = await probeCodexHarness(
      { agentDir },
      {
        homedir: fakeHome,
        execPath: isolatedNode,
        systemBinDirs: [],
        execVersion: async () => ({ stdout: 'codex-cli 0.173.0', stderr: '' }),
      },
    );
    assert.equal(homedirDesc.installed, true);
    assert.equal(homedirDesc.authStatus, 'authenticated');

    // Also verify readCodexAccountAndLimits (withEphemeralCodexAppServer) strips ambient CODEX_HOME
    const rpcRes = await readCodexAccountAndLimits({
      homedir: fakeHome,
      executablePath: fakeCodex,
      execPath: isolatedNode,
      systemBinDirs: [],
    });
    assert.ok(rpcRes.account);
    const traceLines = (await readFile(envTraceFile, 'utf8')).trim().split('\n');
    assert.ok(traceLines.some((line) => line === `HOME=${fakeHome}|CODEX_HOME=${fakeCodexDir}`));
    assert.equal(traceLines.some((line) => line.includes(ambientBogusCodexHome)), false);
  } finally {
    if (prevCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = prevCodexHome;
    }
  }
});
