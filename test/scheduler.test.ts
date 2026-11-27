import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import type {
  ScheduledNotificationRecord,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SessionRecord,
} from '../src/domain.js';
import { createScheduleToolDefinition } from '../src/schedule-tool.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { modelConfiguration, startLocalModel } from './fixtures/local-model.js';

const execFileAsync = promisify(execFile);
const token = 'echora-scheduler-test-token-32-chars';
const headers = { authorization: `Bearer ${token}` };

async function waitFor<T>(fn: () => Promise<T | null | undefined> | T | null | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== null && value !== undefined && value !== false) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

async function createServerFixture(t: TestContext, withGit = false) {
  const dir = await mkdtemp(join(tmpdir(), 'echora-sched-'));
  const cwd = join(dir, 'workspace');
  const dataDir = join(dir, 'data');
  const agentDir = join(dir, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  if (withGit) {
    await execFileAsync('git', ['init', '-b', 'main'], { cwd });
    await execFileAsync('git', ['config', 'user.email', 'test@echora.local'], { cwd });
    await execFileAsync('git', ['config', 'user.name', 'Echora Test'], { cwd });
    await writeFile(join(cwd, 'README.md'), '# test repo\n');
    await execFileAsync('git', ['add', '.'], { cwd });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd });
  }

  const model = await startLocalModel();
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  const server = await createServer({ dataDir, agentDir, token, logger: false });
  t.after(async () => {
    await server.app.close().catch(() => {});
    await model.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { ...server, dir, cwd, dataDir, agentDir, model };
}

test('schedule tool definition enforces orchestrator-only exposure for trigger mode', async () => {
  let called = 0;
  const invoke = async (args: Record<string, unknown>) => {
    called += 1;
    return args;
  };

  const orchTool = createScheduleToolDefinition({
    sessionKind: 'orchestrator',
    invoke,
  });
  const orchParams = orchTool.parameters as unknown as { properties: { mode: { enum: string[] } } };
  assert.deepEqual(orchParams.properties.mode.enum, ['trigger', 'new_session']);

  const workerTool = createScheduleToolDefinition({
    sessionKind: 'worker',
    invoke,
  });
  const workerParams = workerTool.parameters as unknown as { properties: { mode: { enum: string[] } } };
  assert.deepEqual(workerParams.properties.mode.enum, ['new_session']);
  assert.doesNotMatch(workerTool.description, /mode="trigger"/);

  // Even if invoked forcibly with mode="trigger", worker tool rejects before IPC
  const rejected = await workerTool.execute(
    'call-1',
    { action: 'create', mode: 'trigger', prompt: 'hi', schedule: 'in 5s' } as never,
    undefined,
    undefined,
    {} as never,
  );
  assert.equal(rejected.isError, true);
  assert.match((rejected.content[0] as { text: string }).text, /orchestrator/i);
  assert.equal(called, 0);
});

test('scheduler rejects invalid structured rules before creating a task', async t => {
  const { scheduler, cwd } = await createServerFixture(t);
  await assert.rejects(
    scheduler.create({
      mode: 'new_session',
      clientId: 'test-client',
      cwd,
      prompt: 'invalid interval',
      rule: { kind: 'interval', intervalSeconds: 0 },
    }),
    /Invalid schedule rule/,
  );
});

test('SQLite upgrades v9 database to v10 with scheduled tables and pauses trigger on session delete', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-store-v10-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'server.sqlite');

  // Create current DB, downgrade to v9 by dropping v10 tables, then reopen to verify migration
  const initial = new Store(dbPath);
  const now = new Date().toISOString();
  initial.createSession({
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Main',
    kind: 'orchestrator',
    parentSessionId: null,
    cwd: dir,
    sessionFile: null,
    model: null,
    modelOverride: null,
    thinkingLevel: null,
    createdAt: now,
    updatedAt: now,
  });
  initial.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec('DROP TABLE scheduled_notifications; DROP TABLE scheduled_task_runs; DROP TABLE scheduled_tasks; PRAGMA user_version = 9;');
  raw.close();

  const upgraded = new Store(dbPath);
  t.after(() => upgraded.close());
  const sched: ScheduledTaskRecord = {
    id: '10000000-0000-4000-8000-000000000001',
    title: 'Wake me',
    mode: 'trigger',
    source: 'user',
    createdBySessionId: null,
    clientId: 'test-client',
    sessionId: '00000000-0000-4000-8000-000000000001',
    projectId: null,
    projectName: null,
    initialContext: null,
    deviceId: 'local',
    deviceName: 'local',
    cwd: dir,
    workspaceMode: 'local',
    worktreeBaseRef: null,
    model: null,
    thinkingLevel: null,
    prompt: 'check build',
    rule: { kind: 'daily', hour: 9, minute: 0 },
    naturalLanguage: '每天 09:00',
    timezone: 'Asia/Shanghai',
    status: 'active',
    nextRunAt: '2026-12-01T01:00:00.000Z',
    lastRunAt: null,
    lastRunStatus: null,
    lastRunId: null,
    lastSessionId: null,
    lastError: null,
    runCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  upgraded.createScheduledTask(sched);
  assert.equal(upgraded.listScheduledTasks().length, 1);

  // Deleting target session pauses its active trigger instead of leaving dangling active schedule
  upgraded.deleteSession('00000000-0000-4000-8000-000000000001');
  const afterDelete = upgraded.getScheduledTask(sched.id)!;
  assert.equal(afterDelete.status, 'paused');
  assert.equal(afterDelete.sessionId, null);
  assert.equal(afterDelete.nextRunAt, null);
});

test('HTTP/SSE schedule API enforces role rules, executes new_session with worktree, records runs/logs and cross-client notifications', { timeout: 30_000 }, async t => {
  const { app, cwd, model, runtime } = await createServerFixture(t, true);
  const orch = await runtime.createSession(cwd, { provider: 'echora-test', modelId: 'test' }, {
    title: 'Orch', kind: 'orchestrator', parentSessionId: null,
  });
  const worker = await runtime.createSession(cwd, { provider: 'echora-test', modelId: 'test' }, {
    title: 'Worker', kind: 'worker', parentSessionId: orch.id,
  });

  // Parse endpoint preview
  const parsedRes = await app.inject({
    method: 'POST',
    url: '/schedules/parse',
    headers,
    payload: { naturalLanguage: '每天 09:00', timezone: 'Asia/Shanghai' },
  });
  assert.equal(parsedRes.statusCode, 200);
  const parsed = parsedRes.json<{ rule: { kind: string; hour: number }; timezone: string; nextRunAt: string }>();
  assert.equal(parsed.rule.kind, 'daily');
  assert.equal(parsed.rule.hour, 9);
  assert.equal(parsed.timezone, 'Asia/Shanghai');
  assert.ok(parsed.nextRunAt);

  // Trigger on worker session is rejected with 403
  const workerReject = await app.inject({
    method: 'POST',
    url: '/schedules',
    headers,
    payload: {
      clientId: 'ui-client',
      mode: 'trigger',
      sessionId: worker.id,
      prompt: 'wake worker',
      naturalLanguage: '5分钟后',
      timezone: 'Asia/Shanghai',
    },
  });
  assert.equal(workerReject.statusCode, 403);

  // Listen to SSE schedule stream for cross-client notifications
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const streamRes = await fetch(`${address}/schedules/stream`, { headers, signal: controller.signal });
  assert.equal(streamRes.status, 200);
  const streamEvents: Array<{ type: string; data: unknown }> = [];
  const reader = streamRes.body!.getReader();
  const readLoop = (async () => {
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find(l => l.startsWith('data:'));
        if (dataLine) streamEvents.push(JSON.parse(dataLine.slice(5).trim()));
      }
    }
  })();
  t.after(() => { controller.abort(); void readLoop.catch(() => {}); });

  // Create a new_session worktree schedule
  model.enqueue({ type: 'text', text: 'Hello from fresh scheduled worktree session!' });
  const createRes = await app.inject({
    method: 'POST',
    url: '/schedules',
    headers,
    payload: {
      title: 'Daily Greeting',
      clientId: 'ui-client',
      mode: 'new_session',
      projectId: 'proj-1',
      projectName: 'Demo Project',
      cwd,
      workspaceMode: 'worktree',
      initialContext: 'You are running as a scheduled greeting job.',
      model: { provider: 'echora-test', modelId: 'test' },
      thinkingLevel: 'low',
      prompt: 'hello',
      naturalLanguage: '每天 09:00',
      timezone: 'Asia/Shanghai',
    },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const created = createRes.json<ScheduledTaskRecord>();
  assert.equal(created.mode, 'new_session');
  assert.equal(created.workspaceMode, 'worktree');
  assert.equal(created.status, 'active');

  // Pause & resume
  const pausedRes = await app.inject({ method: 'POST', url: `/schedules/${created.id}/pause`, headers });
  assert.equal(pausedRes.statusCode, 200);
  assert.equal(pausedRes.json<ScheduledTaskRecord>().status, 'paused');
  assert.equal(pausedRes.json<ScheduledTaskRecord>().nextRunAt, null);

  const resumedRes = await app.inject({ method: 'POST', url: `/schedules/${created.id}/resume`, headers });
  assert.equal(resumedRes.statusCode, 200);
  assert.equal(resumedRes.json<ScheduledTaskRecord>().status, 'active');
  assert.ok(resumedRes.json<ScheduledTaskRecord>().nextRunAt);

  // Trigger manual run_now
  const runNowRes = await app.inject({ method: 'POST', url: `/schedules/${created.id}/run`, headers });
  assert.equal(runNowRes.statusCode, 202, runNowRes.body);
  const initialRun = runNowRes.json<ScheduledTaskRunRecord>();
  assert.ok(initialRun.sessionId);
  assert.notEqual(initialRun.sessionId, orch.id);
  assert.match(initialRun.branch ?? '', /^echora\/sched-/);

  // Wait for completion + notification over SSE
  const finishedRun = await waitFor(async () => {
    const res = await app.inject({ method: 'GET', url: `/schedules/${created.id}/runs`, headers });
    const runs = res.json<ScheduledTaskRunRecord[]>();
    return runs[0]?.status === 'completed' ? runs[0] : null;
  });
  assert.equal(finishedRun.status, 'completed');
  assert.match(finishedRun.summary ?? '', /Hello from fresh scheduled worktree session!/);
  assert.ok(finishedRun.logs.length >= 4);

  // Verify initialContext + prompt were delivered to the new session
  const lastModelMsg = JSON.stringify(model.requests[0]?.messages ?? []);
  assert.match(lastModelMsg, /You are running as a scheduled greeting job/);
  assert.match(lastModelMsg, /hello/);

  // Verify cross-client notification persisted & broadcast over SSE
  await waitFor(() => streamEvents.some(e => e.type === 'schedule.notification'));
  const notifRes = await app.inject({ method: 'GET', url: '/schedules/notifications?unreadOnly=1', headers });
  const notifications = notifRes.json<ScheduledNotificationRecord[]>();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.scheduleId, created.id);
  assert.equal(notifications[0]?.status, 'completed');

  const markRead = await app.inject({ method: 'POST', url: `/schedules/notifications/${notifications[0]!.id}/read`, headers });
  assert.equal(markRead.statusCode, 200);
  assert.ok(markRead.json<ScheduledNotificationRecord>().readAt);

  // Delete schedule
  const delRes = await app.inject({ method: 'POST', url: `/schedules/${created.id}/delete`, headers });
  assert.equal(delRes.statusCode, 200);
  assert.deepEqual(delRes.json(), { id: created.id, deleted: true });
});

test('orchestrator uses built-in schedule tool (trigger mode), ends turn immediately, and wakes with preserved context when due', { timeout: 30_000 }, async t => {
  const { app, cwd, model, runtime, store } = await createServerFixture(t);
  const orch = await runtime.createSession(cwd, { provider: 'echora-test', modelId: 'test' }, {
    title: 'Orchestrator Trigger Test', kind: 'orchestrator', parentSessionId: null,
  });

  // Turn 1: orchestrator calls schedule tool with mode="trigger" (1s delay), then ends turn immediately
  model.enqueue(
    {
      type: 'tool',
      name: 'schedule',
      arguments: {
        action: 'create',
        mode: 'trigger',
        title: 'Follow-up check',
        schedule: 'in 1 second',
        timezone: 'Asia/Shanghai',
        prompt: 'Report the secret token from earlier in our conversation.',
      },
    },
    { type: 'text', text: 'Scheduled trigger created. Ending this turn now — will follow up when woken.' },
    // Turn 2: woken automatically by the trigger with full prior conversation history!
    { type: 'text', text: 'Woken by trigger! Prior secret token is ECHO-42.' },
  );

  const submitRes = await app.inject({
    method: 'POST',
    url: `/sessions/${orch.id}/prompts`,
    headers,
    payload: {
      clientId: 'orch-client',
      text: 'Remember secret token ECHO-42 and schedule a trigger for 1 second from now.',
    },
  });
  assert.equal(submitRes.statusCode, 202);
  const firstTask = submitRes.json<{ id: string }>();

  // Wait for Turn 1 to finish quickly while trigger is armed
  await waitFor(() => store.getTask(firstTask.id)?.status === 'completed');

  const schedules = store.listScheduledTasks({ sessionId: orch.id });
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0]?.mode, 'trigger');
  assert.equal(schedules[0]?.source, 'agent');
  assert.equal(schedules[0]?.createdBySessionId, orch.id);

  // Wait for the trigger to fire automatically and wake the same orchestrator session!
  await waitFor(() => {
    const tasks = store.listTasks(orch.id);
    return tasks.length >= 2 && tasks[1]?.status === 'completed';
  });

  // Confirm 3rd model request (Turn 2) still contains Turn 1's conversation context ("ECHO-42") AND the trigger prompt!
  assert.equal(model.requests.length, 3);
  const turn2Messages = JSON.stringify(model.requests[2]!.messages);
  assert.match(turn2Messages, /ECHO-42/);
  assert.match(turn2Messages, /Follow-up check/);
  assert.match(turn2Messages, /Report the secret token/);

  // Confirm schedule completed (one-shot delay) and recorded a completed run + session trigger event
  const updatedSchedule = store.getScheduledTask(schedules[0]!.id)!;
  assert.equal(updatedSchedule.status, 'completed');
  assert.equal(updatedSchedule.runCount, 1);
  assert.equal(updatedSchedule.lastRunStatus, 'completed');

  const sessionEvents = store.listEvents(orch.id, 0, 500);
  assert.ok(sessionEvents.some(e => e.type === 'scheduled_task.triggered'));
});

test('persistent scheduler survives server restart and fires persisted schedule after reopen', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-sched-restart-'));
  const cwd = join(dir, 'workspace');
  const dataDir = join(dir, 'data');
  const agentDir = join(dir, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const model = await startLocalModel();
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  t.after(async () => {
    await model.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  // Boot server #1 and create a 2-second delayed new_session schedule, then shut down server #1 immediately
  const server1 = await createServer({ dataDir, agentDir, token, logger: false });
  const createRes = await server1.app.inject({
    method: 'POST',
    url: '/schedules',
    headers,
    payload: {
      title: 'Survives Restart',
      clientId: 'restart-client',
      mode: 'new_session',
      cwd,
      model: { provider: 'echora-test', modelId: 'test' },
      prompt: 'hello after restart',
      rule: { kind: 'delay', delaySeconds: 2 },
      timezone: 'UTC',
    },
  });
  assert.equal(createRes.statusCode, 201);
  const saved = createRes.json<ScheduledTaskRecord>();
  await server1.app.close();

  // Boot server #2 on the same dataDir — scheduler must reload and fire the persisted task!
  model.enqueue({ type: 'text', text: 'Restart recovery succeeded!' });
  const server2 = await createServer({ dataDir, agentDir, token, logger: false });
  t.after(() => server2.app.close().catch(() => {}));

  const finished = await waitFor(() => {
    const runs = server2.store.listScheduledTaskRuns(saved.id, 5);
    return runs[0]?.status === 'completed' ? runs[0] : null;
  });
  assert.equal(finished.status, 'completed');
  assert.match(finished.summary ?? '', /Restart recovery succeeded!/);
  const newSession = server2.store.getSession(finished.sessionId!) as SessionRecord | undefined;
  assert.ok(newSession);
  assert.equal(newSession.cwd, await realpath(cwd));
});
