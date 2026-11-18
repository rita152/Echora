import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { SessionRecord, TaskRecord, UsageRecord } from '../src/domain.js';
import { Store } from '../src/store.js';

const createdAt = '2026-11-18T01:00:00.000Z';
function session(id = 'session-1'): SessionRecord {
  return { id, cwd: '/workspace', sessionFile: null, model: null, createdAt, updatedAt: createdAt };
}
function task(id = 'task-1', sessionId = 'session-1'): TaskRecord {
  return { id, sessionId, clientId: 'desktop', kind: 'prompt', text: 'Read README', status: 'queued',
    error: null, createdAt, finishedAt: null };
}
function usage(requestId = 'request-1', overrides: Partial<UsageRecord> = {}): UsageRecord {
  return { requestId, sessionId: 'session-1', taskId: 'task-1', clientId: 'desktop',
    provider: 'test', model: 'model-a', input: 10, output: 5, cacheRead: 2, cacheWrite: 3,
    totalTokens: 20, cost: 0.01, createdAt, ...overrides };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'echora-store-'));
  const path = join(dir, 'nested', 'state.sqlite');
  const store = new Store(path);
  return { dir, path, store };
}

test('persists Pi session metadata, durable queue order, and terminal state across reopening', () => {
  const { dir, path, store } = fixture();
  try {
    store.createSession(session());
    store.updateSessionRuntime('session-1', '/sessions/pi.jsonl', { provider: 'test', modelId: 'model-a' });
    store.createTask(task('task-z'));
    store.createTask(task('task-a'));
    assert.equal(store.nextQueuedTask('session-1')?.id, 'task-z');
    store.markTaskRunning('task-z');
    assert.equal(store.nextQueuedTask('session-1')?.id, 'task-a');
    store.finishTask('task-z', 'completed', null);
    assert.throws(() => store.markTaskRunning('task-z'), /not queued/);
    assert.throws(() => store.finishTask('task-z', 'failed', 'again'), /not pending/);
    store.close();
    const reopened = new Store(path);
    try {
      assert.equal(reopened.getSession('session-1')?.sessionFile, '/sessions/pi.jsonl');
      assert.deepEqual(reopened.getSession('session-1')?.model, { provider: 'test', modelId: 'model-a' });
      assert.equal(reopened.getTask('task-z')?.status, 'completed');
      assert.ok(reopened.getTask('task-z')?.finishedAt);
      assert.deepEqual(reopened.listTasks('session-1').map(({ id }) => id), ['task-z', 'task-a']);
      assert.equal(reopened.getSession('missing'), undefined);
      assert.equal(reopened.getTask('missing'), undefined);
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('restart recovery interrupts only running work and preserves queued tasks', () => {
  const { dir, store } = fixture();
  try {
    store.createSession(session());
    store.createTask(task('running'));
    store.markTaskRunning('running');
    store.createTask(task('queued'));
    store.createTask(task('finished'));
    store.finishTask('finished', 'aborted', null);
    const recovered = store.recoverRunningTasks();
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.id, 'running');
    assert.equal(recovered[0]?.status, 'interrupted');
    assert.match(recovered[0]!.error!, /Server restarted/);
    assert.ok(recovered[0]?.finishedAt);
    assert.equal(store.getTask('queued')?.status, 'queued');
    assert.equal(store.getTask('finished')?.status, 'aborted');
    const recoveredEvents = store.listEvents('session-1', 0);
    assert.equal(recoveredEvents.length, 1);
    assert.equal(recoveredEvents[0]!.type, 'task.interrupted');
    assert.equal(recoveredEvents[0]!.taskId, 'running');
    assert.deepEqual(store.recoverRunningTasks(), []);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('events replay after an exclusive cursor without mixing sessions', () => {
  const { dir, store } = fixture();
  try {
    store.createSession(session());
    store.createSession(session('session-2'));
    store.createTask(task());
    const first = store.appendEvent('session-1', 'task-1', 'message_update', { delta: '中文' });
    store.appendEvent('session-2', null, 'session_ready', { ready: true });
    const last = store.appendEvent('session-1', 'task-1', 'task_completed', { status: 'completed' });
    assert.equal(store.latestEventId('session-1'), last.id);
    assert.equal(store.latestEventId('missing'), 0);
    assert.equal(store.hasSessionHistory('session-1'), false);
    assert.deepEqual(store.listEvents('session-1', first.id), [last]);
    assert.deepEqual(store.listEvents('session-1', 0, 1), [first]);
    store.appendEvent('session-1', 'task-1', 'pi.message_end', { message: { role: 'user' } });
    assert.equal(store.hasSessionHistory('session-1'), false, 'SDK message_end does not prove the JSONL append succeeded');
    store.appendEvent('session-1', 'task-1', 'pi.history_persisted', {});
    assert.equal(store.hasSessionHistory('session-1'), true);
    assert.equal(store.hasSessionHistory('session-2'), false);
    assert.throws(() => store.appendEvent('session-1', null, 'bad', undefined), /JSON serializable/);
    assert.throws(() => store.createTask(task('orphan', 'missing')), /FOREIGN KEY/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('usage stays idempotent and is grouped by client, provider, model, and time range', () => {
  const { dir, store } = fixture();
  try {
    store.createSession(session());
    store.createTask(task());
    assert.equal(store.insertUsage(usage()), true);
    assert.equal(store.insertUsage(usage()), false);
    store.insertUsage(usage('request-2', { createdAt: '2026-11-19T01:00:00.000Z' }));
    store.insertUsage(usage('request-3', { clientId: 'phone' }));
    store.insertUsage(usage('request-4', { model: 'model-b' }));
    assert.deepEqual(store.usageSummary({ clientId: 'desktop', from: createdAt, to: createdAt }), [
      { provider: 'test', model: 'model-a', requests: 1, input: 10, output: 5, cacheRead: 2,
        cacheWrite: 3, totalTokens: 20, cost: 0.01 },
      { provider: 'test', model: 'model-b', requests: 1, input: 10, output: 5, cacheRead: 2,
        cacheWrite: 3, totalTokens: 20, cost: 0.01 },
    ]);
    assert.equal(store.usageSummary({ clientId: 'desktop' })[0]?.requests, 2);
    assert.equal(store.usageSummary({ clientId: 'phone' })[0]?.requests, 1);
    assert.deepEqual(store.usageSummary({ clientId: 'missing' }), []);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('refuses unknown schema versions instead of overwriting a newer database', () => {
  const { dir, path, store } = fixture();
  try {
    store.close();
    const db = new DatabaseSync(path);
    db.exec('PRAGMA user_version = 2');
    db.close();
    assert.throws(() => new Store(path), /Unsupported database schema version: 2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('commits task state with its event and rolls both back on failure', () => {
  const { dir, store } = fixture();
  try {
    store.createSession(session());
    store.createTask(task());
    assert.throws(() => store.transaction(() => {
      store.finishTask('task-1', 'completed', null);
      store.appendEvent('session-1', 'task-1', 'task.completed', store.getTask('task-1'));
      throw new Error('Interrupted transaction');
    }), /Interrupted transaction/);
    assert.equal(store.getTask('task-1')!.status, 'queued');
    assert.deepEqual(store.listEvents('session-1', 0), []);
    store.transaction(() => {
      store.finishTask('task-1', 'completed', null);
      store.appendEvent('session-1', 'task-1', 'task.completed', store.getTask('task-1'));
    });
    assert.equal(store.getTask('task-1')!.status, 'completed');
    assert.equal(store.listEvents('session-1', 0)[0]!.type, 'task.completed');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
