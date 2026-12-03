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
  return { id, title: '新会话', kind: 'orchestrator', parentSessionId: null,
    cwd: '/workspace', sessionFile: null, model: null, modelOverride: null, thinkingLevel: 'off',
    createdAt, updatedAt: createdAt };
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

test('chat search finds titles and conversation text while excluding child sessions and tool payloads', () => {
  const { dir, store } = fixture();
  try {
    store.createSession({ ...session('title'), title: 'Sidebar Layout' });
    store.createSession({ ...session('body'), title: 'Discuss the work' });
    store.createSession({ ...session('unicode'), title: 'Ärger Protokoll' });
    store.createSession({ ...session('child'), title: 'Sidebar child', kind: 'side_chat', parentSessionId: 'body' });
    store.createTask({ ...task('body-task', 'body'), text: 'Investigate command palette behavior' });
    store.appendEvent('body', 'body-task', 'pi.message_end', { message: { role: 'assistant', content: [
      { type: 'text', text: 'The sidebar supports ' }, { type: 'text', text: 'keyboard navigation.' },
      { type: 'toolCall', id: 'tool', name: 'read', arguments: { path: 'secret-marker' } },
    ] } });
    store.appendEvent('body', 'body-task', 'pi.message_end', { message: { role: 'user', content: 'Search plain message content' } });
    store.appendEvent('body', 'body-task', 'pi.message_end', { message: { role: 'assistant', content: '记录：Ärger 调试内容' } });
    store.appendEvent('body', 'body-task', 'pi.message_end', { message: { role: 'toolResult', content: [{ type: 'text', text: 'secret-marker' }] } });
    assert.deepEqual(store.searchSessions('SIDEBAR').map(match => match.session.id).sort(), ['body', 'title']);
    assert.equal(store.searchSessions('command palette')[0]?.session.id, 'body');
    assert.match(store.searchSessions('supports keyboard')[0]!.snippet!, /supports keyboard navigation/);
    assert.equal(store.searchSessions('plain message')[0]?.session.id, 'body');
    assert.equal(store.searchSessions('ärger protokoll')[0]?.session.id, 'unicode');
    assert.equal(store.searchSessions('ÄRGER 调试')[0]?.session.id, 'body');
    assert.equal(store.searchSessions('调试')[0]?.session.id, 'body');
    assert.deepEqual(store.searchSessions('secret-marker'), []);
    assert.deepEqual(store.searchSessions('does not exist'), []);
    assert.ok(store.searchSessions('   ').every(match => match.session.kind === 'orchestrator' && match.snippet === null));
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('rebuilds the FTS index when upgrading a version 6 database', () => {
  const { dir, path, store } = fixture();
  try {
    store.createSession(session());
    store.createTask({ ...task(), text: '可检索的旧任务' });
    store.close();
    const old = new DatabaseSync(path);
    old.exec('DROP TABLE search_fts; PRAGMA user_version = 6');
    old.close();
    const upgraded = new Store(path);
    try {
      assert.equal(upgraded.searchSessions('可检索的旧任务')[0]?.session.id, 'session-1');
    } finally { upgraded.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deleting a conversation removes child conversations and their records in one commit', () => {
  const { dir, store } = fixture();
  try {
    store.createSession(session());
    store.createSession({ ...session('child'), kind: 'worker', parentSessionId: 'session-1' });
    store.createSession(session('unrelated'));
    store.createTask(task());
    store.createTask(task('child-task', 'child'));
    store.appendEvent('child', 'child-task', 'pi.message_end', { message: { role: 'assistant', content: 'remove me' } });
    store.insertUsage(usage());
    store.createTerminal({ id: 'terminal', sessionId: 'child', command: 'pwd', status: 'completed',
      exitCode: 0, error: null, startedAt: createdAt, finishedAt: createdAt });
    assert.deepEqual(store.deleteSession('session-1'), ['child', 'session-1']);
    assert.deepEqual(store.listSessions().map(session => session.id), ['unrelated']);
    assert.deepEqual(store.listTaskSummaries(), []);
    assert.deepEqual(store.listEvents('child', 0), []);
    assert.deepEqual(store.listTerminals('child'), []);
    assert.deepEqual(store.usageSummary({ clientId: 'desktop' }), []);
    assert.deepEqual(store.deleteSession('missing'), []);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('persists Pi session metadata, durable queue order, and terminal state across reopening', () => {
  const { dir, path, store } = fixture();
  try {
    store.createSession(session());
    store.updateSessionRuntime('session-1', '/sessions/pi.jsonl', { provider: 'test', modelId: 'model-a' }, 'high');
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
      assert.equal(reopened.getSession('session-1')?.thinkingLevel, 'high');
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
    db.exec('PRAGMA user_version = 16');
    db.close();
    assert.throws(() => new Store(path), /Unsupported database schema version: 16/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('persists github_links lifecycle, merges issue and PR onto one link, respects unlink tombstones, and upgrades v7', () => {
  const { dir, path, store } = fixture();
  try {
    store.createSession(session());
    store.close();
    const v7 = new DatabaseSync(path);
    v7.exec('DROP TABLE github_links; PRAGMA user_version = 7');
    v7.close();

    const upgraded = new Store(path);
    try {
      const first = upgraded.upsertGitHubLink({
        sessionId: 'session-1',
        repository: 'team/Echora',
        host: 'github.com',
        issueNumber: 7,
        issueTitle: 'Fix login bug',
        issueUrl: 'https://github.com/team/Echora/issues/7',
        issueState: 'OPEN',
        linkSource: 'handoff',
        syncedAt: createdAt,
      });
      assert.equal(first.changed, true);
      assert.equal(first.record?.issueNumber, 7);
      assert.equal(first.record?.prNumber, null);

      const merged = upgraded.upsertGitHubLink({
        sessionId: 'session-1',
        repository: 'team/Echora',
        host: 'github.com',
        prNumber: 42,
        prTitle: 'Fix login bug (#7)',
        prUrl: 'https://github.com/team/Echora/pull/42',
        prState: 'OPEN',
        prHeadRef: 'fix/login',
        prBaseRef: 'main',
        linkSource: 'branch',
        checksSummary: {
          total: 1,
          success: 0,
          failure: 0,
          pending: 1,
          neutral: 0,
          skipped: 0,
          items: [{ name: 'ci', status: 'pending', url: null }],
        },
        syncedAt: createdAt,
      });
      assert.equal(merged.changed, true);
      assert.equal(merged.record?.id, first.record?.id);
      assert.equal(merged.record?.issueNumber, 7);
      assert.equal(merged.record?.prNumber, 42);
      assert.equal(merged.record?.linkSource, 'handoff');

      const identical = upgraded.upsertGitHubLink({
        sessionId: 'session-1',
        repository: 'team/Echora',
        host: 'github.com',
        prNumber: 42,
        prState: 'OPEN',
        linkSource: 'branch',
        syncedAt: '2026-11-18T02:00:00.000Z',
      });
      assert.equal(identical.changed, false);

      assert.equal(upgraded.listSessionGitHubLinks('session-1').length, 1);
      assert.equal(upgraded.listRepositoryGitHubLinks('team/echora', 'github.com').length, 1);
      assert.equal(upgraded.unlinkGitHubLink('session-1', first.record!.id), true);
      assert.equal(upgraded.listSessionGitHubLinks('session-1').length, 0);

      const autoIgnored = upgraded.upsertGitHubLink({
        sessionId: 'session-1',
        repository: 'team/Echora',
        host: 'github.com',
        prNumber: 42,
        linkSource: 'branch',
      });
      assert.equal(autoIgnored.changed, false);
      assert.equal(autoIgnored.record, null);

      const manualReenabled = upgraded.upsertGitHubLink({
        sessionId: 'session-1',
        repository: 'team/Echora',
        host: 'github.com',
        issueNumber: 7,
        prNumber: 42,
        linkSource: 'manual',
      });
      assert.equal(manualReenabled.changed, true);
      assert.equal(upgraded.listSessionGitHubLinks('session-1').length, 1);

      upgraded.deleteSession('session-1');
      assert.equal(upgraded.listAllActiveGitHubLinks().length, 0);
    } finally {
      upgraded.close();
    }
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

test('upgrades v8 to v9 image_assets schema, preserves original file on update, and cleans up exclusive assets on delete', () => {
  const { dir, path, store } = fixture();
  try {
    store.createSession(session('session-1'));
    store.createTask(task('task-1', 'session-1'));
    store.close();
    const v8 = new DatabaseSync(path);
    v8.exec('DROP TABLE session_task_images; DROP TABLE image_assets; PRAGMA user_version = 8');
    v8.close();

    const upgraded = new Store(path);
    try {
      const metadata = {
        origin: 'mention' as const,
        device: { id: 'local', name: 'MacBook', platform: 'darwin', mode: 'local' as const },
        cwd: '/workspace',
        worktree: null,
        path: 'screens/mock.png',
        sourceUrl: null,
      };
      const created = upgraded.upsertImageAsset({
        id: 'asset-1',
        lookupKey: 'mention:local:/workspace:screens/mock.png',
        sessionId: 'session-1',
        name: 'mock.png',
        originalMimeType: 'image/png',
        originalFile: 'original.png',
        compositeMimeType: 'image/png',
        compositeFile: 'composite-1.png',
        annotations: [{
          id: 'shape-1',
          kind: 'shape',
          shape: 'rectangle',
          color: '#dc2626',
          width: 4,
          start: { x: 10, y: 10 },
          end: { x: 40, y: 40 },
        }],
        comments: [{ id: 'comment-1', x: 15, y: 15, text: 'Pin note' }],
        metadata,
      });
      assert.equal(created.originalFile, 'original.png');
      assert.equal(created.compositeFile, 'composite-1.png');

      const updated = upgraded.upsertImageAsset({
        id: 'asset-1',
        lookupKey: 'mention:local:/workspace:screens/mock.png',
        sessionId: 'session-1',
        name: 'mock.png',
        compositeMimeType: 'image/png',
        compositeFile: 'original.png',
        annotations: [],
        comments: [{ id: 'comment-1', x: 15, y: 15, text: 'Updated pin note' }],
        metadata,
      });
      assert.equal(updated.originalFile, 'original.png');
      assert.deepEqual(updated.annotations, []);
      assert.equal(updated.comments[0]?.text, 'Updated pin note');

      upgraded.bindTaskImageAssets('session-1', 'task-1', [{ ordinal: 0, assetId: 'asset-1' }]);
      assert.equal(upgraded.listSessionImageAssetRows('session-1').length, 1);
      assert.deepEqual(upgraded.listSessionTaskImages('session-1'), [
        { taskId: 'task-1', ordinal: 0, assetId: 'asset-1' },
      ]);
      assert.deepEqual(upgraded.listSessionExclusiveImageAssetIds(new Set(['session-1'])), ['asset-1']);

      upgraded.deleteSession('session-1');
      assert.equal(upgraded.getImageAssetRow('asset-1'), undefined);
      assert.deepEqual(upgraded.listSessionImageAssetRows('session-1'), []);
    } finally {
      upgraded.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('usageReport aggregates by client, provider+model, agent role, device, and cross-client session continuation', () => {
  const { dir, store } = fixture();
  try {
    store.createSession({ ...session('orch-1'), title: '跨端并行任务' });
    store.createSession({ ...session('worker-1'), title: 'Worker A', kind: 'worker', parentSessionId: 'orch-1' });
    store.createSession({ ...session('side-1'), title: 'Side Chat', kind: 'side_chat', parentSessionId: 'orch-1' });

    store.createTask({ ...task('t-orch-desktop', 'orch-1'), clientId: 'desktop-1' });
    store.createTask({ ...task('t-orch-phone', 'orch-1'), clientId: 'phone-1' });
    store.createTask({ ...task('t-worker', 'worker-1'), clientId: 'desktop-1' });
    store.createTask({ ...task('t-side', 'side-1'), clientId: 'phone-1' });
    store.createTask({ ...task('t-sched', 'orch-1'), clientId: 'desktop-1' }, { scheduleId: 'sched-42' });

    store.insertUsage(usage('req-1', {
      sessionId: 'orch-1', taskId: 't-orch-desktop', clientId: 'desktop-1',
      provider: 'anthropic', model: 'claude-sonnet', input: 100, output: 40, cacheRead: 20, cacheWrite: 10, totalTokens: 170, cost: 0.02,
      deviceId: 'local', deviceName: 'MacBook',
    }));
    store.insertUsage(usage('req-2', {
      sessionId: 'orch-1', taskId: 't-orch-phone', clientId: 'phone-1',
      provider: 'anthropic', model: 'claude-sonnet', input: 50, output: 20, cacheRead: 30, cacheWrite: 0, totalTokens: 100, cost: 0.01,
      deviceId: 'local', deviceName: 'MacBook', createdAt: '2026-11-18T02:00:00.000Z',
    }));
    store.insertUsage(usage('req-3', {
      sessionId: 'worker-1', taskId: 't-worker', clientId: 'desktop-1',
      provider: 'openai-codex', model: 'gpt-5-codex', input: 200, output: 80, cacheRead: 50, cacheWrite: 0, totalTokens: 330, cost: 0.05,
      deviceId: 'remote-linux', deviceName: 'Linux Builder', createdAt: '2026-11-18T03:00:00.000Z',
    }));
    store.insertUsage(usage('req-4', {
      sessionId: 'side-1', taskId: 't-side', clientId: 'phone-1',
      provider: 'deepseek', model: 'deepseek-reasoner', input: 30, output: 15, cacheRead: 5, cacheWrite: 0, totalTokens: 50, cost: 0.005,
      deviceId: 'local', deviceName: 'MacBook', createdAt: '2026-11-18T04:00:00.000Z',
    }));
    store.insertUsage(usage('req-5', {
      sessionId: 'orch-1', taskId: 't-sched', clientId: 'desktop-1',
      provider: 'anthropic', model: 'claude-sonnet', input: 60, output: 30, cacheRead: 10, cacheWrite: 5, totalTokens: 105, cost: 0.015,
      deviceId: 'local', deviceName: 'MacBook', createdAt: '2026-11-18T05:00:00.000Z',
    }));

    const full = store.usageReport();
    assert.equal(full.totals.requests, 5);
    assert.equal(full.totals.totalTokens, 755);
    assert.equal(full.totals.cacheRead, 115);
    assert.equal(full.totals.cacheWrite, 15);
    assert.deepEqual(full.availableClients, ['desktop-1', 'phone-1']);
    assert.deepEqual(full.byRole.map(r => r.agentRole).sort(), ['orchestrator', 'scheduled', 'side_chat', 'worker']);
    assert.equal(full.byRole.find(r => r.agentRole === 'scheduled')?.totalTokens, 105);
    assert.equal(full.byRole.find(r => r.agentRole === 'worker')?.totalTokens, 330);
    assert.equal(full.byRole.find(r => r.agentRole === 'side_chat')?.totalTokens, 50);
    assert.equal(full.byDevice.length, 2);
    assert.equal(full.bySession.length, 1);
    assert.equal(full.bySession[0]?.rootSessionId, 'orch-1');
    assert.equal(full.bySession[0]?.crossClient, true);
    assert.equal(full.bySession[0]?.multiAgent, true);
    assert.deepEqual(full.bySession[0]?.clientIds, ['desktop-1', 'phone-1']);

    const desktopOnly = store.usageReport({ clientId: 'desktop-1' });
    assert.equal(desktopOnly.totals.requests, 3);
    assert.equal(desktopOnly.totals.totalTokens, 605);

    const scheduledOnly = store.usageReport({ agentRole: 'scheduled' });
    assert.equal(scheduledOnly.totals.requests, 1);
    assert.equal(scheduledOnly.totals.totalTokens, 105);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('migrates v14 database to v15 with harness columns, widened thinking_level CHECK, and usage backfill', () => {
  const { dir, path, store } = fixture();
  try {
    store.close();
    const db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
    db.exec(`
      CREATE TABLE sessions_v14 (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        session_file TEXT,
        model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '新会话',
        kind TEXT NOT NULL DEFAULT 'orchestrator' CHECK(kind IN ('orchestrator', 'side_chat', 'worker')),
        parent_session_id TEXT REFERENCES sessions(id),
        model_override TEXT,
        thinking_level TEXT CHECK(thinking_level IN ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
        model_change_pending INTEGER NOT NULL DEFAULT 0,
        project_id TEXT,
        worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL
      ) STRICT;
      DROP TABLE sessions;
      ALTER TABLE sessions_v14 RENAME TO sessions;
      INSERT INTO sessions (id, cwd, session_file, model, created_at, updated_at, title, kind, parent_session_id, thinking_level)
      VALUES ('v14-sess', '/workspace', NULL, NULL, '${createdAt}', '${createdAt}', 'Legacy Pi', 'orchestrator', NULL, 'medium');

      CREATE TABLE scheduled_tasks_v14 (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('trigger', 'new_session')),
        source TEXT NOT NULL CHECK(source IN ('user', 'agent')),
        created_by_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        client_id TEXT NOT NULL,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        project_id TEXT,
        project_name TEXT,
        initial_context TEXT,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        cwd TEXT,
        workspace_mode TEXT NOT NULL DEFAULT 'local' CHECK(workspace_mode IN ('local', 'worktree')),
        worktree_base_ref TEXT,
        model TEXT,
        thinking_level TEXT CHECK(thinking_level IS NULL OR thinking_level IN ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
        prompt TEXT NOT NULL,
        rule_json TEXT NOT NULL,
        natural_language TEXT,
        timezone TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'paused', 'completed', 'error')),
        next_run_at TEXT,
        last_run_at TEXT,
        last_run_status TEXT CHECK(last_run_status IS NULL OR last_run_status IN ('running', 'completed', 'failed', 'aborted', 'interrupted')),
        last_run_id TEXT,
        last_session_id TEXT,
        last_error TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      DROP TABLE scheduled_tasks;
      ALTER TABLE scheduled_tasks_v14 RENAME TO scheduled_tasks;
      INSERT INTO scheduled_tasks (
        id, title, mode, source, created_by_session_id, client_id, session_id,
        device_id, device_name, cwd, workspace_mode, thinking_level, prompt, rule_json, timezone,
        status, run_count, created_at, updated_at
      ) VALUES (
        'v14-sched', 'Legacy Schedule', 'trigger', 'user', NULL, 'desktop', 'v14-sess',
        'local', 'local', '/workspace', 'local', 'low', 'ping', '{"kind":"daily","hour":9,"minute":0}', 'UTC',
        'paused', 0, '${createdAt}', '${createdAt}'
      );

      CREATE TABLE usage_v14 (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        task_id TEXT NOT NULL REFERENCES tasks(id),
        client_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        cost REAL NOT NULL,
        created_at TEXT NOT NULL,
        device_id TEXT NOT NULL DEFAULT 'local',
        device_name TEXT NOT NULL DEFAULT 'local',
        agent_role TEXT NOT NULL DEFAULT 'orchestrator' CHECK(agent_role IN ('orchestrator', 'worker', 'side_chat', 'scheduled')),
        root_session_id TEXT,
        schedule_id TEXT
      ) STRICT;
      DROP TABLE usage;
      ALTER TABLE usage_v14 RENAME TO usage;
      INSERT INTO tasks (id, session_id, client_id, kind, text, title, status, error, created_at, finished_at)
      VALUES ('v14-task', 'v14-sess', 'desktop', 'prompt', 'hi', 'hi', 'completed', NULL, '${createdAt}', '${createdAt}');
      INSERT INTO usage (
        request_id, session_id, task_id, client_id, provider, model, input, output,
        cache_read, cache_write, total_tokens, cost, created_at, root_session_id
      ) VALUES (
        'v14-req', 'v14-sess', 'v14-task', 'desktop', 'anthropic', 'claude', 10, 5, 0, 0, 15, 0.01, '${createdAt}', 'v14-sess'
      );
      PRAGMA user_version = 14;
    `);
    db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;');
    db.close();

    const upgraded = new Store(path);
    try {
      const verify = new DatabaseSync(path);
      assert.equal(Number(verify.prepare('PRAGMA user_version').get()!.user_version), 15);
      verify.close();

      const legacySession = upgraded.getSession('v14-sess');
      assert.equal(legacySession?.harness, 'pi');
      assert.equal(legacySession?.externalSessionId, null);
      assert.equal(legacySession?.harnessConfig, null);

      const legacySchedule = upgraded.getScheduledTask('v14-sched');
      assert.equal(legacySchedule?.harness, 'pi');

      const report = upgraded.usageReport();
      assert.equal(report.byHarness?.[0]?.harness, 'pi');
      assert.equal(report.byHarness?.[0]?.totalTokens, 15);

      // Widened thinking_level CHECK accepts custom non-Pi effort tiers
      const codexSession = upgraded.createSession({
        ...session('codex-sess'),
        harness: 'codex',
        externalSessionId: 'thread-123',
        harnessConfig: { approvalMode: 'on-request' },
        thinkingLevel: 'ultra',
      });
      assert.equal(codexSession.harness, 'codex');
      assert.equal(codexSession.externalSessionId, 'thread-123');
      assert.deepEqual(codexSession.harnessConfig, { approvalMode: 'on-request' });
      assert.equal(upgraded.getSession('codex-sess')?.thinkingLevel, 'ultra');

      const sched = upgraded.createScheduledTask({
        ...legacySchedule!,
        id: 'codex-sched',
        sessionId: null,
        mode: 'new_session',
        harness: 'codex',
        thinkingLevel: 'ultra',
      });
      assert.equal(sched.harness, 'codex');
      assert.equal(upgraded.getScheduledTask('codex-sched')?.thinkingLevel, 'ultra');
    } finally {
      upgraded.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('generalizes FTS search, listConversationEvents coalescing, history/summary/interaction queries, and harness usage reporting', () => {
  const { dir, store } = fixture();
  try {
    store.createSession({ ...session('codex-1'), title: 'Codex Session', harness: 'codex' });
    store.createSession({ ...session('claude-1'), title: 'Claude Session', harness: 'claude-code' });
    store.createTask({ ...task('t-codex', 'codex-1'), text: 'Initial prompt' });
    store.createTask({ ...task('t-claude', 'claude-1'), text: 'Claude prompt' });

    assert.equal(store.hasSessionHistory('codex-1'), false);
    assert.equal(store.hasSessionHistory('claude-1'), false);

    // Delta-only agent.message_update (> 3 events) must coalesce without losing streamed tokens
    for (const [idx, chunk] of ['Hello', ', ', 'multi', '-', 'harness', ' ', 'world!'].entries()) {
      store.appendEvent('codex-1', 't-codex', 'agent.message_update', {
        harness: 'codex',
        messageId: 'msg-1',
        role: 'assistant',
        delta: chunk,
        ...(idx === 0 ? { thinkingDelta: 'Plan: ' } : {}),
        ...(idx === 2 ? { thinkingDelta: 'step 1' } : {}),
      });
    }
    const coalesced = store.listConversationEvents('codex-1', 0, store.latestEventId('codex-1'));
    assert.ok(coalesced.events.length <= 3, `Expected coalesced <= 3 events, got ${coalesced.events.length}`);
    const combinedText = coalesced.events
      .map(e => {
        const d = e.data as { text?: string; textDelta?: string; delta?: string };
        return d.text ?? d.textDelta ?? d.delta ?? '';
      })
      .join('');
    const combinedThinking = coalesced.events
      .map(e => {
        const d = e.data as { thinking?: string; thinkingDelta?: string };
        return d.thinking ?? d.thinkingDelta ?? '';
      })
      .join('');
    assert.equal(combinedText, 'Hello, multi-harness world!');
    assert.equal(combinedThinking, 'Plan: step 1');

    // agent.message_end indexing + summary + hasSessionHistory
    store.appendEvent('codex-1', 't-codex', 'agent.message_end', {
      harness: 'codex',
      role: 'assistant',
      text: 'Completed normalized multi-harness refactor successfully.',
    });
    store.appendEvent('claude-1', 't-claude', 'agent.message_end', {
      harness: 'claude-code',
      role: 'assistant',
      content: [{ type: 'text', text: 'Claude finished nested tool inspection.' }],
    });
    assert.equal(store.hasSessionHistory('codex-1'), true);
    assert.equal(store.hasSessionHistory('claude-1'), true);
    assert.equal(store.latestAssistantSummaryForTask('codex-1', 't-codex'), 'Completed normalized multi-harness refactor successfully.');
    assert.equal(store.latestAssistantSummaryForTask('claude-1', 't-claude'), 'Claude finished nested tool inspection.');
    assert.equal(store.searchSessions('normalized multi-harness')[0]?.session.id, 'codex-1');
    assert.equal(store.searchSessions('nested tool inspection')[0]?.session.id, 'claude-1');

    // hasInteractionEvent
    assert.equal(store.hasInteractionEvent('codex-1', 'int-1'), false);
    store.appendEvent('codex-1', 't-codex', 'agent.interaction_requested', {
      harness: 'codex',
      interactionId: 'int-1',
      kind: 'approval',
      title: 'Run shell command',
    });
    assert.equal(store.hasInteractionEvent('codex-1', 'int-1'), true);

    // Usage deduplication across raw/prefixed requestId + harness attribution & filtering
    assert.equal(store.insertUsage(usage('codex-1:turn-1', {
      sessionId: 'codex-1', taskId: 't-codex', provider: 'openai', model: 'gpt-5-codex', totalTokens: 120, harness: 'codex',
    })), true);
    assert.equal(store.insertUsage(usage('codex-1:turn-1', {
      sessionId: 'codex-1', taskId: 't-codex', provider: 'openai', model: 'gpt-5-codex', totalTokens: 120, harness: 'codex',
    })), false);
    store.insertUsage(usage('claude-1:turn-1', {
      sessionId: 'claude-1', taskId: 't-claude', provider: 'anthropic', model: 'claude-sonnet', totalTokens: 80, harness: 'claude-code',
    }));
    store.appendEvent('codex-1', 't-codex', 'usage.recorded', { requestId: 'turn-1' });
    assert.equal(store.hasUsageEvent('codex-1', 'turn-1'), true);
    assert.equal(store.hasUsageEvent('codex-1', 'codex-1:turn-1'), true);

    const allUsage = store.usageReport();
    assert.equal(allUsage.totals.totalTokens, 200);
    assert.deepEqual(allUsage.byHarness?.map(h => [h.harness, h.totalTokens]), [
      ['codex', 120],
      ['claude-code', 80],
    ]);

    const codexOnly = store.usageReport({ harness: 'codex' });
    assert.equal(codexOnly.totals.totalTokens, 120);
    assert.equal(codexOnly.totals.requests, 1);
    assert.equal(codexOnly.byHarness?.length, 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
