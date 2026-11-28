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
    db.exec('PRAGMA user_version = 14');
    db.close();
    assert.throws(() => new Store(path), /Unsupported database schema version: 14/);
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
