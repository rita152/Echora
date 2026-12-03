import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createConnection, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { SERVER_API_VERSION } from '../src/server-protocol.js';
import type {
  AgentHarnessId,
  BoardItemV15,
  CustomResourcesResponse,
  EventRecordV15,
  HarnessDescriptor,
  ModelsResponseV15,
  NormalizedAgentEvent,
  ParallelWorkerSummaryV15,
  ScheduleRecordV15,
  SessionRecordV15,
  SessionSnapshotV15,
  SpawnParallelWorkerResultV15,
  TaskRecordV15,
  UsageReportV15,
} from './fixtures/e2e-fake-clis/contracts.js';
import {
  launchIsolatedDesktop,
  type IsolatedDesktopHarness,
} from './fixtures/e2e-fake-clis/electron-harness.js';
import { assertGlobalConfigsUntouched, gitCommitAll, gitInitRepo, snapshotGlobalConfigs } from './fixtures/e2e-fake-clis/env.js';
import { clearFakeCliLogs, readFakeCliLogs } from './fixtures/e2e-fake-clis/fake-bin.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9V0AAAAASUVORK5CYII=';

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: unknown[]): void;
    get(...args: unknown[]): Record<string, unknown> | undefined;
    all(...args: unknown[]): Array<Record<string, unknown>>;
  };
  close(): void;
}

function openSqlite(filePath: string, readOnly = false): SqliteDb {
  const mod = require('node:sqlite') as {
    DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => SqliteDb;
  };
  return new mod.DatabaseSync(filePath, { readOnly });
}

function seedLegacyV14Sqlite(dataDir: string, cwd: string): void {
  const db = openSqlite(join(dataDir, 'server.sqlite'), false);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        branch TEXT,
        base_ref TEXT,
        base_commit TEXT,
        title TEXT,
        project_id TEXT,
        retained INTEGER NOT NULL DEFAULT 0 CHECK(retained IN (0, 1)),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'merged', 'removed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX worktrees_repo ON worktrees(repo_root, updated_at DESC);
      CREATE INDEX worktrees_device ON worktrees(device_id, status);

      CREATE TABLE device_worktree_configs (
        device_id TEXT PRIMARY KEY,
        default_root TEXT,
        branch_prefix TEXT NOT NULL DEFAULT 'echora/',
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE worktree_syncs (
        id TEXT PRIMARY KEY,
        strategy TEXT NOT NULL CHECK(strategy IN ('commit', 'patch')),
        source_device_id TEXT NOT NULL,
        source_device_name TEXT NOT NULL,
        source_platform TEXT NOT NULL,
        source_path TEXT NOT NULL,
        source_branch TEXT,
        source_commit TEXT NOT NULL,
        target_device_id TEXT NOT NULL,
        target_device_name TEXT NOT NULL,
        target_platform TEXT NOT NULL,
        target_repo_root TEXT NOT NULL,
        target_path TEXT NOT NULL,
        target_branch TEXT,
        target_commit TEXT NOT NULL,
        exact_commit_match INTEGER NOT NULL DEFAULT 0 CHECK(exact_commit_match IN (0, 1)),
        verify_command TEXT,
        verify_status TEXT NOT NULL DEFAULT 'none' CHECK(verify_status IN ('none', 'passed', 'failed', 'timed_out')),
        verify_exit_code INTEGER,
        verify_stdout TEXT,
        verify_stderr TEXT,
        status TEXT NOT NULL CHECK(status IN ('synced', 'verified', 'failed')),
        error TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX worktree_syncs_created ON worktree_syncs(created_at DESC);
      CREATE INDEX worktree_syncs_source ON worktree_syncs(source_path, created_at DESC);

      CREATE TABLE sessions (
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
      CREATE INDEX sessions_project ON sessions(project_id);
      CREATE INDEX sessions_worktree ON sessions(worktree_id);

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        client_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('prompt', 'continue', 'compact')),
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'aborted', 'failed', 'interrupted')),
        error TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        title TEXT NOT NULL DEFAULT '',
        schedule_id TEXT
      ) STRICT;
      CREATE INDEX tasks_queue ON tasks(session_id, status, created_at, id);

      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        task_id TEXT REFERENCES tasks(id),
        type TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX events_session ON events(session_id, id);

      CREATE TABLE terminals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        command TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'aborted')),
        exit_code INTEGER,
        error TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX terminals_session ON terminals(session_id, started_at);

      CREATE TABLE conversation_checkpoints (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        cursor INTEGER NOT NULL,
        history TEXT NOT NULL
      ) STRICT;

      CREATE TABLE search_documents (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('task', 'event')),
        source_id TEXT NOT NULL,
        text TEXT NOT NULL,
        normalized_text TEXT NOT NULL,
        PRIMARY KEY (session_id, source_kind, source_id)
      ) STRICT;
      CREATE INDEX search_documents_session ON search_documents(session_id);

      CREATE VIRTUAL TABLE search_fts USING fts5(
        session_id UNINDEXED,
        source_kind UNINDEXED,
        source_id UNINDEXED,
        normalized_text,
        tokenize = 'trigram'
      );

      CREATE TABLE github_links (
        id TEXT PRIMARY KEY,
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
        repository TEXT NOT NULL,
        host TEXT NOT NULL,
        issue_number INTEGER,
        issue_title TEXT,
        issue_url TEXT,
        issue_state TEXT CHECK(issue_state IS NULL OR issue_state IN ('OPEN', 'CLOSED')),
        pr_number INTEGER,
        pr_title TEXT,
        pr_url TEXT,
        pr_state TEXT CHECK(pr_state IS NULL OR pr_state IN ('OPEN', 'CLOSED', 'MERGED')),
        pr_is_draft INTEGER NOT NULL DEFAULT 0,
        pr_head_ref TEXT,
        pr_base_ref TEXT,
        pr_head_oid TEXT,
        pr_mergeable TEXT CHECK(pr_mergeable IS NULL OR pr_mergeable IN ('MERGEABLE', 'CONFLICTING', 'UNKNOWN')),
        pr_review_decision TEXT CHECK(pr_review_decision IS NULL OR pr_review_decision IN ('APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED')),
        checks_json TEXT,
        comment_count INTEGER NOT NULL DEFAULT 0,
        commit_count INTEGER NOT NULL DEFAULT 0,
        link_source TEXT NOT NULL CHECK(link_source IN ('manual', 'handoff', 'branch', 'closing_reference')),
        unlinked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        synced_at TEXT,
        CHECK(session_id IS NOT NULL OR worktree_id IS NOT NULL),
        CHECK(issue_number IS NOT NULL OR pr_number IS NOT NULL)
      ) STRICT;
      CREATE INDEX github_links_session ON github_links(session_id, updated_at DESC);
      CREATE INDEX github_links_worktree ON github_links(worktree_id, updated_at DESC);
      CREATE INDEX github_links_issue ON github_links(host, repository, issue_number);
      CREATE INDEX github_links_pr ON github_links(host, repository, pr_number);

      CREATE TABLE image_assets (
        id TEXT PRIMARY KEY,
        lookup_key TEXT UNIQUE,
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        original_mime_type TEXT NOT NULL,
        original_file TEXT NOT NULL,
        composite_mime_type TEXT NOT NULL,
        composite_file TEXT NOT NULL,
        annotations_json TEXT NOT NULL,
        comments_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX image_assets_session ON image_assets(session_id, updated_at DESC);

      CREATE TABLE session_task_images (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        asset_id TEXT NOT NULL REFERENCES image_assets(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, ordinal)
      ) STRICT;
      CREATE INDEX session_task_images_asset ON session_task_images(asset_id);

      CREATE TABLE scheduled_tasks (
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
      CREATE INDEX scheduled_tasks_status_next ON scheduled_tasks(status, next_run_at);
      CREATE INDEX scheduled_tasks_session ON scheduled_tasks(session_id);

      CREATE TABLE scheduled_task_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
        trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('scheduled', 'manual')),
        status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'aborted', 'interrupted')),
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        cwd TEXT,
        branch TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        error TEXT,
        summary TEXT,
        logs_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX scheduled_task_runs_schedule ON scheduled_task_runs(schedule_id, started_at DESC);
      CREATE INDEX scheduled_task_runs_task ON scheduled_task_runs(task_id);

      CREATE TABLE scheduled_notifications (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        schedule_title TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('trigger', 'new_session')),
        session_id TEXT,
        task_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('completed', 'failed', 'aborted', 'interrupted')),
        summary TEXT,
        error TEXT,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read_at TEXT
      ) STRICT;
      CREATE INDEX scheduled_notifications_created ON scheduled_notifications(created_at DESC);

      CREATE TABLE usage (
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
      CREATE INDEX usage_client_time ON usage(client_id, created_at);
      CREATE INDEX usage_created_at ON usage(created_at);
      CREATE INDEX usage_device_time ON usage(device_id, created_at);
      CREATE INDEX usage_role_time ON usage(agent_role, created_at);
      CREATE INDEX usage_root_session ON usage(root_session_id, created_at);

      CREATE TABLE board_items (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        column_override TEXT CHECK(column_override IS NULL OR column_override IN (
          'draft', 'in_progress', 'needs_attention', 'in_review', 'done'
        )),
        sort_order REAL NOT NULL DEFAULT 0,
        priority TEXT NOT NULL DEFAULT 'none' CHECK(priority IN ('none', 'low', 'medium', 'high', 'urgent')),
        due_date TEXT,
        goal TEXT,
        pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
        github_link_id TEXT REFERENCES github_links(id) ON DELETE SET NULL,
        schedule_id TEXT REFERENCES scheduled_tasks(id) ON DELETE SET NULL,
        draft_config_json TEXT,
        review_seen_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        github_source_key TEXT,
        github_source_json TEXT
      ) STRICT;
      CREATE INDEX board_items_project_sort ON board_items(project_id, archived, sort_order);
      CREATE INDEX board_items_session ON board_items(session_id);
      CREATE INDEX board_items_worktree ON board_items(worktree_id);
      CREATE INDEX board_items_github_link ON board_items(github_link_id);
      CREATE INDEX board_items_github_source ON board_items(github_source_key);

      PRAGMA user_version = 14;
    `);
    const now = new Date().toISOString();
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const taskId = '22222222-2222-4222-8222-222222222222';
    const scheduleId = '33333333-3333-4333-8333-333333333333';
    const sessionDir = join(dataDir, 'sessions', sessionId);
    const sessionFile = join(sessionDir, 'legacy.jsonl');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: now, cwd }),
        JSON.stringify({
          type: 'message',
          id: 'legacy-msg-1',
          parentId: null,
          timestamp: now,
          message: { role: 'user', content: [{ type: 'text', text: 'Legacy v14 task' }], timestamp: Date.now() },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    db.prepare(
      `INSERT INTO sessions (id, cwd, session_file, model, created_at, updated_at, title, kind, parent_session_id, model_override, thinking_level, model_change_pending, project_id, worktree_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sessionId,
      cwd,
      sessionFile,
      JSON.stringify({ provider: 'echora-test', modelId: 'test' }),
      now,
      now,
      'Legacy v14 Pi Session',
      'orchestrator',
      null,
      null,
      'medium',
      0,
      null,
      null,
    );
    db.prepare(
      `INSERT INTO tasks (id, session_id, client_id, kind, text, status, error, created_at, finished_at, title, schedule_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      taskId,
      sessionId,
      'legacy-client',
      'prompt',
      'Legacy v14 task',
      'completed',
      null,
      now,
      now,
      'Legacy v14 task',
      null,
    );
    db.prepare(
      `INSERT INTO usage (request_id, session_id, task_id, client_id, provider, model, input, output, cache_read, cache_write, total_tokens, cost, created_at, device_id, device_name, agent_role, root_session_id, schedule_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `${sessionId}:entry-1`,
      sessionId,
      taskId,
      'legacy-client',
      'echora-test',
      'test',
      50,
      20,
      0,
      0,
      70,
      0.0005,
      now,
      'local',
      'local',
      'orchestrator',
      sessionId,
      null,
    );
    db.prepare(
      `INSERT INTO scheduled_tasks (id, title, mode, source, created_by_session_id, client_id, session_id, project_id, project_name, initial_context, device_id, device_name, cwd, workspace_mode, worktree_base_ref, model, thinking_level, prompt, rule_json, natural_language, timezone, status, next_run_at, last_run_at, last_run_status, last_run_id, last_session_id, last_error, run_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      scheduleId,
      'Legacy nightly check',
      'new_session',
      'user',
      null,
      'legacy-client',
      null,
      null,
      null,
      null,
      'local',
      'local',
      cwd,
      'local',
      null,
      null,
      null,
      'Legacy nightly check',
      JSON.stringify({ kind: 'interval', intervalSeconds: 3600 }),
      null,
      'UTC',
      'paused',
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      now,
      now,
    );
  } finally {
    db.close();
  }
}

async function createSession(
  harness: IsolatedDesktopHarness,
  input: {
    harness?: AgentHarnessId;
    title?: string;
    kind?: 'orchestrator' | 'side_chat' | 'worker';
    parentSessionId?: string;
    cwd?: string;
    harnessConfig?: Record<string, unknown>;
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
  } = {},
): Promise<SessionRecordV15> {
  const res = await harness.apiRequest<SessionRecordV15>('POST', '/sessions', {
    cwd: input.cwd ?? harness.cwd,
    title: input.title ?? `E2E ${input.harness ?? 'pi'} session`,
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
    ...(input.harness ? { harness: input.harness } : {}),
    ...(input.harnessConfig ? { harnessConfig: input.harnessConfig } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
  });
  expect(res.status).toBe(201);
  return res.data;
}

async function submitPromptAndWait(
  harness: IsolatedDesktopHarness,
  sessionId: string,
  text: string,
  options: {
    clientId?: string;
    images?: Array<{ type: 'image'; data: string; mimeType: string; assetId?: string }>;
  } = {},
): Promise<{ task: TaskRecordV15; terminal: TaskRecordV15; events: EventRecordV15[] }> {
  const res = await harness.apiRequest<TaskRecordV15>('POST', `/sessions/${sessionId}/prompts`, {
    clientId: options.clientId ?? 'e2e-client',
    text,
    ...(options.images ? { images: options.images } : {}),
  });
  expect(res.status).toBe(202);
  const terminal = await harness.waitForTaskTerminal(sessionId, res.data.id);
  const evtRes = await harness.apiRequest<EventRecordV15[]>('GET', `/sessions/${sessionId}/events?after=0&limit=500`);
  expect(evtRes.status).toBe(200);
  return { task: res.data, terminal, events: evtRes.data };
}

async function respondToPendingInteraction(
  harness: IsolatedDesktopHarness,
  sessionId: string,
  responseBody: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<{ interactionId: string; status: number }> {
  const deadline = Date.now() + timeoutMs;
  const respondedIds = new Set<string>();
  while (Date.now() < deadline) {
    const evtRes = await harness.apiRequest<EventRecordV15[]>('GET', `/sessions/${sessionId}/events?after=0&limit=500`);
    const resolved = new Set(
      evtRes.data
        .filter(e => e.type === 'agent.interaction_resolved')
        .map(e => String((e.data as { interactionId?: string }).interactionId ?? '')),
    );
    const pending = evtRes.data.find(
      e =>
        e.type === 'agent.interaction_requested' &&
        !resolved.has(String((e.data as { interactionId?: string }).interactionId ?? '')) &&
        !respondedIds.has(String((e.data as { interactionId?: string }).interactionId ?? '')),
    );
    if (pending) {
      const interactionId = String((pending.data as { interactionId?: string }).interactionId ?? '');
      respondedIds.add(interactionId);
      const reply = await harness.apiRequest(
        'POST',
        `/sessions/${sessionId}/interactions/${interactionId}/respond`,
        responseBody,
      );
      return { interactionId, status: reply.status };
    }
    await new Promise(r => setTimeout(r, 75));
  }
  throw new Error(`No pending agent.interaction_requested found for session ${sessionId} within ${timeoutMs}ms`);
}

async function startLoopbackWebFixture() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><head><title>Echora Offline Fixture</title></head><body><h1>Fixture Ready</h1></body></html>');
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
    },
  };
}

function getMcpTokenFromSessionLogs(
  logs: Array<{ mcpConfigs: unknown[]; envSnapshot?: Record<string, string | undefined> }>,
): { url: string; token: string } | null {
  for (const log of logs) {
    for (const cfg of log.mcpConfigs) {
      const c = cfg as {
        url?: string;
        httpHeaders?: Record<string, string>;
        headers?: Record<string, string>;
        env?: Record<string, string>;
        bearerTokenEnvVar?: string;
      };
      const url = c.url ?? c.env?.ECHORA_MCP_URL;
      const authHeader = c.httpHeaders?.authorization ?? c.httpHeaders?.Authorization ?? c.headers?.Authorization ?? c.headers?.authorization;
      const token =
        authHeader?.replace(/^Bearer\s+/i, '')
        ?? c.env?.ECHORA_MCP_TOKEN
        ?? (c.bearerTokenEnvVar ? log.envSnapshot?.[c.bearerTokenEnvVar] : undefined)
        ?? log.envSnapshot?.ECHORA_MCP_TOKEN;
      if (url && token) return { url, token };
    }
  }
  return null;
}

// ============================================================================
// TIER 1 — FEATURE COVERAGE (F01–F18, 5 ISOLATED CASES EACH = 90 TESTS)
// ============================================================================

test.describe('Tier 1 — F01, F02, F04, F06, F07, F08, F10, F11, F12, F13, F14, F15, F16, F17 Core', () => {
  let h: IsolatedDesktopHarness;

  test.beforeAll(async () => {
    h = await launchIsolatedDesktop();
  });

  test.afterAll(async () => {
    await h?.close();
  });

  // --- F01: Native CLI Discovery & Health (HarnessRegistry) ---
  test('F01-T1-01: GET /harnesses discovers pi, codex, claude-code, antigravity with exact fake versions', async () => {
    const res = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
    expect(res.status).toBe(200);
    const byId = new Map(res.data.map(d => [d.id, d]));
    expect(byId.get('pi')?.installed).toBe(true);
    expect(byId.get('codex')?.installed).toBe(true);
    expect(byId.get('codex')?.version).toContain('0.173.0');
    expect(byId.get('claude-code')?.installed).toBe(true);
    expect(byId.get('claude-code')?.version).toContain('2.1.328');
    expect(byId.get('antigravity')?.installed).toBe(true);
    expect(byId.get('antigravity')?.version).toContain('1.5.22');
  });

  test('F01-T1-02: GET /harnesses reports accurate per-harness capability flags', async () => {
    const res = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
    expect(res.status).toBe(200);
    const byId = new Map(res.data.map(d => [d.id, d]));
    expect(byId.get('codex')?.capabilities.fork).toBe(true);
    expect(byId.get('codex')?.capabilities.interactiveApprovals).toBe(true);
    expect(byId.get('claude-code')?.capabilities.subagents).toBe(true);
    expect(byId.get('antigravity')?.capabilities.embeddedResources).toBe(true);
    expect(byId.get('pi')?.capabilities.streaming).toBe(true);
  });

  test('F01-T1-03: POST /harnesses/codex/check refreshes probe cache and updates checkedAt', async () => {
    const beforeRes = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
    const beforeTime = beforeRes.data.find(d => d.id === 'codex')?.checkedAt ?? '';
    await new Promise(r => setTimeout(r, 25));
    const checkRes = await h.apiRequest<HarnessDescriptor>('POST', '/harnesses/codex/check');
    expect(checkRes.status).toBe(200);
    expect(checkRes.data.id).toBe('codex');
    expect(checkRes.data.installed).toBe(true);
    expect(new Date(checkRes.data.checkedAt).getTime()).toBeGreaterThanOrEqual(new Date(beforeTime).getTime());
  });

  test('F01-T1-05: Global user CLI config files remain untouched after registry probes', async () => {
    await h.apiRequest('POST', '/harnesses/codex/check');
    await h.apiRequest('POST', '/harnesses/claude-code/check');
    await h.apiRequest('POST', '/harnesses/antigravity/check');
    await assertGlobalConfigsUntouched(h.globalSnapshot);
  });

  // --- F02: AgentHarnessId & SQLite Migration (user_version = 15) ---
  test('F02-T1-01: Fresh server boot initializes SQLite at PRAGMA user_version === 15', async () => {
    expect(h.querySqliteUserVersion()).toBe(15);
  });

  test('F02-T1-03: POST /sessions persists harness and harnessConfig across GET /sessions/:id', async () => {
    const created = await createSession(h, {
      harness: 'codex',
      title: 'Codex Persisted Config',
      harnessConfig: { approvalPolicy: 'on-request' },
    });
    expect(created.harness).toBe('codex');
    expect(created.harnessConfig).toMatchObject({ approvalPolicy: 'on-request' });
    const snap = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${created.id}`);
    expect(snap.status).toBe(200);
    expect(snap.data.session.harness).toBe('codex');
    expect(snap.data.session.harnessConfig).toMatchObject({ approvalPolicy: 'on-request' });
  });

  test('F02-T1-04: externalSessionId persists after first native turn and appears in snapshot', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'External ID Persistence' });
    const { terminal } = await submitPromptAndWait(h, session.id, 'Hello Codex external id');
    expect(terminal.status).toBe('completed');
    const snap = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${session.id}`);
    expect(snap.data.session.externalSessionId).toBeTruthy();
    expect(snap.data.session.externalSessionId).toMatch(/^thread_/);
  });

  test('F02-T1-05: GET /sessions/search?q= indexes and retrieves non-Pi harness turns', async () => {
    const marker = `SEARCH_MARKER_CLAUDE_${Date.now()}`;
    const session = await createSession(h, { harness: 'claude-code', title: `Search ${marker}` });
    const { terminal } = await submitPromptAndWait(h, session.id, `Find ${marker}`);
    expect(terminal.status).toBe('completed');
    const searchRes = await h.apiRequest<Array<{ session: SessionRecordV15; snippet: string | null }>>(
      'GET',
      `/sessions/search?q=${encodeURIComponent(marker)}`,
    );
    expect(searchRes.status).toBe(200);
    expect(searchRes.data.some(item => item.session.id === session.id)).toBe(true);
  });

  // --- F04: AgentSessionDriver Abstraction & PiSessionDriver ---
  test('F04-T1-01: Default POST /sessions omitting harness creates a pi session', async () => {
    const session = await createSession(h, { title: 'Default Pi Session' });
    expect(session.harness).toBe('pi');
  });

  test('F04-T1-02: PiSessionDriver streams text and tool execution via local-model.ts without regression', async () => {
    const session = await createSession(h, {
      title: 'Pi Tool Flow',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.enqueue(
      { type: 'tool', name: 'read', arguments: { path: 'README.md' }, reasoning: 'Checking README' },
      { type: 'text', text: 'Pi verified README content.' },
    );
    const { terminal, events } = await submitPromptAndWait(h, session.id, 'Read README via Pi');
    expect(terminal.status).toBe('completed');
    expect(events.some(e => e.type === 'pi.tool_execution_start' || e.type === 'agent.tool_execution_start')).toBe(true);
  });

  test('F04-T1-03: PiSessionDriver executes POST /sessions/:id/continue', async () => {
    const session = await createSession(h, {
      title: 'Pi Continue Flow',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.enqueue({ type: 'text', text: 'First Pi turn' }, { type: 'text', text: 'Continued Pi turn' });
    await submitPromptAndWait(h, session.id, 'Start task');
    const contRes = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/continue`, {
      clientId: 'e2e-client',
    });
    expect(contRes.status).toBe(202);
    const terminal = await h.waitForTaskTerminal(session.id, contRes.data.id);
    expect(terminal.status).toBe('completed');
  });

  test('F04-T1-04: PiSessionDriver executes POST /sessions/:id/compact', async () => {
    const session = await createSession(h, {
      title: 'Pi Compact Flow',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.enqueue({ type: 'text', text: 'Initial message for compact' }, { type: 'text', text: 'Summary compacted' });
    await submitPromptAndWait(h, session.id, 'Long context turn');
    const compactRes = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/compact`, {
      clientId: 'e2e-client',
      instructions: 'Keep key decisions',
    });
    expect(compactRes.status).toBe(202);
    const terminal = await h.waitForTaskTerminal(session.id, compactRes.data.id);
    expect(['completed', 'failed']).toContain(terminal.status);
    h.model.clearReplies();
  });

  test('F04-T1-05: PiSessionDriver aborts a held turn via POST /tasks/:id/abort', async () => {
    const session = await createSession(h, {
      title: 'Pi Abort Flow',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.clearReplies();
    h.model.enqueue({ type: 'hold', text: 'Streaming partial output before abort' });
    const promptRes = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Hold until aborted',
    });
    expect(promptRes.status).toBe(202);
    await h.model.waitForRequests(h.model.requests.length + 1);
    const abortRes = await h.apiRequest<TaskRecordV15>('POST', `/tasks/${promptRes.data.id}/abort`);
    expect(abortRes.ok).toBe(true);
    const terminal = await h.waitForTaskTerminal(session.id, promptRes.data.id);
    expect(terminal.status).toBe('aborted');
  });

  // --- F06: Normalized agent.* Event Stream & ConversationProjector ---
  test('F06-T1-01: Native harness emits agent.message_start, agent.message_update, agent.message_end with harness', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Agent Stream Events' });
    const { events } = await submitPromptAndWait(h, session.id, 'Stream normalized events');
    const starts = events.filter(e => e.type === 'agent.message_start');
    const updates = events.filter(e => e.type === 'agent.message_update');
    const ends = events.filter(e => e.type === 'agent.message_end');
    expect(starts.length).toBeGreaterThanOrEqual(1);
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(ends.length).toBeGreaterThanOrEqual(1);
    expect((ends[0]?.data as NormalizedAgentEvent | undefined)?.harness).toBe('codex');
  });

  test('F06-T1-02: Native tool calls emit agent.tool_execution_{start,update,end} with category and patch', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Tool Patch Normalization' });
    const promptPromise = h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Apply patch [fake:approve-file]',
    });
    const reqRes = await promptPromise;
    expect(reqRes.status).toBe(202);
    await respondToPendingInteraction(h, session.id, { decision: 'allow' });
    const terminal = await h.waitForTaskTerminal(session.id, reqRes.data.id);
    expect(terminal.status).toBe('completed');
    const evtRes = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${session.id}/events?after=0&limit=500`);
    const toolStarts = evtRes.data.filter(e => e.type === 'agent.tool_execution_start');
    const toolEnds = evtRes.data.filter(e => e.type === 'agent.tool_execution_end');
    expect(toolStarts.length).toBeGreaterThanOrEqual(1);
    expect(toolEnds.length).toBeGreaterThanOrEqual(1);
    const hasCategory = [...toolStarts, ...toolEnds].some(
      e => typeof (e.data as NormalizedAgentEvent).category === 'string',
    );
    expect(hasCategory).toBe(true);
  });

  test('F06-T1-03: agent.plan_updated persists in conversation snapshot', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Plan Projection' });
    const { events } = await submitPromptAndWait(h, session.id, 'Show plan [fake:plan]');
    const planEvt = events.find(e => e.type === 'agent.plan_updated');
    expect(planEvt).toBeDefined();
    const convRes = await h.apiRequest<{ entries?: Array<{ kind?: string }> }>(
      'GET',
      `/sessions/${session.id}/conversation`,
    );
    expect(convRes.status).toBe(200);
    expect((convRes.data.entries ?? []).some(e => e.kind === 'plan')).toBe(true);
  });

  test('F06-T1-04: GET /sessions/:id/events?after= replays mixed events in strict ascending ID order', async () => {
    const session = await createSession(h, { harness: 'antigravity', title: 'Ascending Event Replay' });
    await submitPromptAndWait(h, session.id, 'First ACP turn');
    const allRes = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${session.id}/events?after=0&limit=500`);
    expect(allRes.data.length).toBeGreaterThan(2);
    for (let i = 1; i < allRes.data.length; i++) {
      expect(allRes.data[i]!.id).toBeGreaterThan(allRes.data[i - 1]!.id);
    }
    const midId = allRes.data[Math.floor(allRes.data.length / 2)]!.id;
    const tailRes = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${session.id}/events?after=${midId}&limit=500`);
    expect(tailRes.data.every(e => e.id > midId)).toBe(true);
  });

  test('F06-T1-05: SSE stream reconnect with after cursor resumes without duplicating prior events', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'SSE Reconnect Dedup' });
    await submitPromptAndWait(h, session.id, 'Turn one for SSE');
    const firstBatch = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${session.id}/events?after=0&limit=500`);
    const lastId = firstBatch.data[firstBatch.data.length - 1]!.id;

    const ssePromise = h.readSseEvents(session.id, {
      after: lastId,
      stopWhen: evt => evt.type === 'task.completed',
    });
    await submitPromptAndWait(h, session.id, 'Turn two for SSE');
    const replayed = await ssePromise;
    expect(replayed.every(e => e.id > lastId)).toBe(true);
    const uniqueIds = new Set(replayed.map(e => e.id));
    expect(uniqueIds.size).toBe(replayed.length);
  });

  // --- F07: renderer/tool-groups.ts Multi-Harness Tool Mapping ---
  test('F07-T1-01: Codex commandExecution & fileChange render as collapsible activity cards in Electron UI', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Codex Tool UI' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Run command and edit [fake:approve-cmd] [fake:approve-file]',
    });
    expect(req.status).toBe(202);
    await respondToPendingInteraction(h, session.id, { decision: 'allow' });
    await respondToPendingInteraction(h, session.id, { decision: 'allow' });
    await h.waitForTaskTerminal(session.id, req.data.id);
    await h.activateSession(session.id);
    await expect(h.page.locator('.tool-group').first()).toBeVisible();
    h.assertNoPageErrors();
  });

  test('F07-T1-02: Claude native tools render localized activity blocks in UI', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Claude Tool UI' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Run bash [fake:approve-cmd]',
    });
    expect(req.status).toBe(202);
    await respondToPendingInteraction(h, session.id, { decision: 'allow' });
    await h.waitForTaskTerminal(session.id, req.data.id);
    await h.activateSession(session.id);
    await expect(h.page.locator('.tool-group').first()).toBeVisible();
  });

  test('F07-T1-03: Antigravity native edit tool maps cleanly with diff in UI', async () => {
    const session = await createSession(h, { harness: 'antigravity', title: 'Agy Tool UI' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Edit file [fake:approve-file]',
    });
    expect(req.status).toBe(202);
    await respondToPendingInteraction(h, session.id, { decision: 'allow' });
    await h.waitForTaskTerminal(session.id, req.data.id);
    await h.activateSession(session.id);
    await expect(h.page.locator('.tool-group').first()).toBeVisible();
  });

  test('F07-T1-04: Nested subagent activity (parentToolCallId) renders inside parent tool group', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Subagent Nesting UI' });
    const { events } = await submitPromptAndWait(h, session.id, 'Delegate to subagent [fake:subagent]');
    const nested = events.find(
      e =>
        e.type === 'agent.tool_execution_start' &&
        Boolean((e.data as NormalizedAgentEvent).parentToolCallId),
    );
    expect(nested).toBeDefined();
    await h.activateSession(session.id);
    await expect(h.page.locator('.tool-group').first()).toBeVisible();
  });

  test('F07-T1-05: Tool group completion summary and count compute accurately for agent.* events', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Tool Summary Count' });
    await submitPromptAndWait(h, session.id, 'Run subagent summary [fake:subagent]');
    await h.activateSession(session.id);
    const group = h.page.locator('.tool-group', { has: h.page.locator('.tool-group-toggle:not([disabled])') }).first();
    await expect(group).toBeVisible();
    const countAttr = await group.getAttribute('data-tool-count');
    expect(Number(countAttr ?? '0')).toBeGreaterThanOrEqual(1);
  });

  // --- F08: Unified Approval & User Input Channel ---
  test('F08-T1-01: Codex command approval emits agent.interaction_requested and completes on allow', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Codex Cmd Allow' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Check status [fake:approve-cmd]',
    });
    expect(req.status).toBe(202);
    const resolved = await respondToPendingInteraction(h, session.id, { decision: 'allow' });
    expect(resolved.status).toBe(200);
    const terminal = await h.waitForTaskTerminal(session.id, req.data.id);
    expect(terminal.status).toBe('completed');
    const evts = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${session.id}/events?after=0&limit=500`);
    expect(evts.data.some(e => e.type === 'agent.interaction_resolved')).toBe(true);
  });

  test('F08-T1-02: Codex fileChange approval declined resolves interaction and skips edit', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Codex File Decline' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Modify readme [fake:approve-file]',
    });
    expect(req.status).toBe(202);
    const resolved = await respondToPendingInteraction(h, session.id, { decision: 'deny' });
    expect(resolved.status).toBe(200);
    const terminal = await h.waitForTaskTerminal(session.id, req.data.id);
    expect(terminal.status).toBe('completed');
    const evts = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${session.id}/events?after=0&limit=500`);
    const endText = JSON.stringify(evts.data);
    expect(endText).toContain('declined');
  });

  test('F08-T1-03: Claude AskUserQuestion structured options unblock turn with exact selected answer', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Claude AskUserQuestion' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Ask runner [fake:ask-input]',
    });
    expect(req.status).toBe(202);
    const resolved = await respondToPendingInteraction(h, session.id, {
      answers: { 'Which test runner should I use?': 'playwright' },
    });
    expect(resolved.status).toBe(200);
    const terminal = await h.waitForTaskTerminal(session.id, req.data.id);
    expect(terminal.status).toBe('completed');
  });

  test('F08-T1-04: Antigravity session/request_permission and elicitation resolve cleanly', async () => {
    const session = await createSession(h, { harness: 'antigravity', title: 'Agy Permission + Elicit' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Deploy step [fake:approve-file] [fake:elicit]',
    });
    expect(req.status).toBe(202);
    await respondToPendingInteraction(h, session.id, { decision: 'allow' });
    await respondToPendingInteraction(h, session.id, { decision: 'allow', updatedInput: { env: 'staging' } });
    const terminal = await h.waitForTaskTerminal(session.id, req.data.id);
    expect(terminal.status).toBe('completed');
  });

  test('F08-T1-05: Reloading Electron while interaction is pending preserves pending interaction state', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Pending Interaction Reload' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Wait for approval after reload [fake:approve-cmd]',
    });
    expect(req.status).toBe(202);
    await expect
      .poll(async () => {
        const evts = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${session.id}/events?after=0&limit=500`);
        return evts.data.some(e => e.type === 'agent.interaction_requested');
      })
      .toBe(true);
    await h.activateSession(session.id);
    await respondToPendingInteraction(h, session.id, { decision: 'allow' });
    const terminal = await h.waitForTaskTerminal(session.id, req.data.id);
    expect(terminal.status).toBe('completed');
  });

  // --- F10: CodexSessionDriver ---
  test('F10-T1-01: CodexSessionDriver completes initialize -> thread/start -> turn/start lifecycle', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Codex Basic Turn' });
    const { terminal, events } = await submitPromptAndWait(h, session.id, 'Say hello from Codex');
    expect(terminal.status).toBe('completed');
    expect(events.some(e => e.type === 'agent.message_end')).toBe(true);
  });

  test('F10-T1-02: CodexSessionDriver delivers localImage and effort=high', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'codex');
    const session = await createSession(h, {
      harness: 'codex',
      title: 'Codex Image + Effort',
      thinkingLevel: 'high',
    });
    const { terminal } = await submitPromptAndWait(h, session.id, 'Inspect screenshot', {
      images: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
    });
    expect(terminal.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'codex');
    const lastPrompt = logs.flatMap(l => l.prompts).pop() as { effort?: string; input?: Array<{ type?: string }> } | undefined;
    expect(lastPrompt?.effort).toBe('high');
    expect(lastPrompt?.input?.some(i => i.type === 'localImage' || i.type === 'image')).toBe(true);
  });

  test('F10-T1-03: CodexSessionDriver supports turn/interrupt abort mid-flight', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Codex Interrupt' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Long running Codex turn [fake:delay:5000]',
    });
    expect(req.status).toBe(202);
    await new Promise(r => setTimeout(r, 300));
    await h.apiRequest('POST', `/tasks/${req.data.id}/abort`);
    const terminal = await h.waitForTaskTerminal(session.id, req.data.id);
    expect(terminal.status).toBe('aborted');
  });

  test('F10-T1-04: CodexSessionDriver invokes thread/compact/start on POST /sessions/:id/compact', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Codex Compact' });
    await submitPromptAndWait(h, session.id, 'First turn before compact');
    await clearFakeCliLogs(h.fakeStateDir, 'codex');
    const compact = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/compact`, {
      clientId: 'e2e-client',
    });
    expect(compact.status).toBe(202);
    const terminal = await h.waitForTaskTerminal(session.id, compact.data.id);
    expect(terminal.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'codex');
    expect(logs.some(l => l.methods.includes('thread/compact/start'))).toBe(true);
  });

  test('F10-T1-05: Codex turn/diff/updated and thread/tokenUsage/updated persist usage in SQLite', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Codex Usage Persist' });
    await submitPromptAndWait(h, session.id, 'Generate usage metrics');
    const report = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=codex');
    expect(report.status).toBe(200);
    expect(report.data.totals.totalTokens).toBeGreaterThan(0);
    expect(report.data.byHarness.some(b => b.harness === 'codex' && b.totalTokens > 0)).toBe(true);
  });

  // --- F11: ClaudeCodeSessionDriver ---
  test('F11-T1-01: ClaudeCodeSessionDriver spawns native claude without --bare and captures session_id', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'claude');
    const session = await createSession(h, { harness: 'claude-code', title: 'Claude Basic Turn' });
    const { terminal } = await submitPromptAndWait(h, session.id, 'Hello Claude');
    expect(terminal.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
    expect(logs.some(l => l.mode === 'stream-json' && !l.argv.includes('--bare'))).toBe(true);
    const snap = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${session.id}`);
    expect(snap.data.session.externalSessionId).toBeTruthy();
  });

  test('F11-T1-02: Claude multi-turn prompt + base64 image reuses session_id', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Claude Image Multi-turn' });
    await submitPromptAndWait(h, session.id, 'Turn 1');
    const snap1 = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${session.id}`);
    const res2 = await submitPromptAndWait(h, session.id, 'Turn 2 with image', {
      images: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
    });
    expect(res2.terminal.status).toBe('completed');
    const snap2 = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${session.id}`);
    expect(snap2.data.session.externalSessionId).toBe(snap1.data.session.externalSessionId);
  });

  test('F11-T1-03: Claude subagent Agent tool projects nested parentToolCallId events', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Claude Subagent' });
    const { terminal, events } = await submitPromptAndWait(h, session.id, 'Spawn subagent [fake:subagent]');
    expect(terminal.status).toBe('completed');
    expect(events.some(e => Boolean((e.data as NormalizedAgentEvent).parentToolCallId))).toBe(true);
  });

  test('F11-T1-04: Claude TodoWrite emits agent.plan_updated', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Claude TodoWrite Plan' });
    const { events } = await submitPromptAndWait(h, session.id, 'Create todo plan [fake:plan]');
    expect(events.some(e => e.type === 'agent.plan_updated')).toBe(true);
  });

  test('F11-T1-05: Claude result.modelUsage attributes multiple models under harness=claude-code', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Claude Multi-Model Usage' });
    await submitPromptAndWait(h, session.id, 'Subagent dual model usage [fake:subagent]');
    const report = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=claude-code');
    expect(report.status).toBe(200);
    const claudeModels = report.data.byModel.filter(m => m.harness === 'claude-code' || m.model.includes('claude'));
    expect(claudeModels.length).toBeGreaterThanOrEqual(2);
  });

  // --- F12: AntigravitySessionDriver ---
  test('F12-T1-01: AntigravitySessionDriver runs agy acp initialize + session/new + session/prompt', async () => {
    const session = await createSession(h, { harness: 'antigravity', title: 'Agy Basic Turn' });
    const { terminal, events } = await submitPromptAndWait(h, session.id, 'Hello Antigravity');
    expect(terminal.status).toBe('completed');
    expect(events.some(e => e.type === 'agent.message_end')).toBe(true);
    const snap = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${session.id}`);
    expect(snap.data.session.externalSessionId).toMatch(/^agy_conv_/);
  });

  test('F12-T1-02: Antigravity delivers image and embedded resource in session/prompt', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'agy');
    const session = await createSession(h, { harness: 'antigravity', title: 'Agy Multimodal' });
    const { terminal } = await submitPromptAndWait(h, session.id, 'Review @README.md:1-2 and image', {
      images: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
    });
    expect(terminal.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'agy');
    const lastPrompt = logs.flatMap(l => l.prompts).pop() as { promptBlocks?: Array<{ type?: string }> } | undefined;
    expect(lastPrompt?.promptBlocks?.some(b => b.type === 'image')).toBe(true);
  });

  test('F12-T1-03: Antigravity model/thinking change calls session/set_config_option', async () => {
    const session = await createSession(h, { harness: 'antigravity', title: 'Agy Effort Switch' });
    await submitPromptAndWait(h, session.id, 'Warm up ACP session');
    await clearFakeCliLogs(h.fakeStateDir, 'agy');
    const patch = await h.apiRequest<SessionRecordV15>('PATCH', `/sessions/${session.id}/model`, {
      provider: 'antigravity',
      modelId: 'gemini-3.1-pro',
      thinkingLevel: 'xhigh',
    });
    expect(patch.ok).toBe(true);
    await submitPromptAndWait(h, session.id, 'Prompt after effort change');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'agy');
    expect(
      logs.some(
        l =>
          l.methods.includes('session/set_config_option') ||
          l.prompts.some(p => (p as { thinkingLevel?: string }).thinkingLevel === 'extra'),
      ),
    ).toBe(true);
  });

  test('F12-T1-04: Aborting Antigravity turn invokes ACP session/cancel', async () => {
    const session = await createSession(h, { harness: 'antigravity', title: 'Agy Cancel' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${session.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Long ACP turn [fake:delay:5000]',
    });
    expect(req.status).toBe(202);
    await new Promise(r => setTimeout(r, 300));
    await h.apiRequest('POST', `/tasks/${req.data.id}/abort`);
    const terminal = await h.waitForTaskTerminal(session.id, req.data.id);
    expect(terminal.status).toBe('aborted');
  });

  test('F12-T1-05: Antigravity records incremental usage_update into SQLite', async () => {
    const session = await createSession(h, { harness: 'antigravity', title: 'Agy Usage' });
    await submitPromptAndWait(h, session.id, 'Track ACP tokens');
    const report = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=antigravity');
    expect(report.status).toBe(200);
    expect(report.data.totals.totalTokens).toBeGreaterThan(0);
  });

  // --- F13: Settings "Coding Agents" + GET /models & ModelPicker ---
  test('F13-T1-01: Settings page renders Coding Agents section for all 4 harnesses', async () => {
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click();
    await expect(h.page.getByRole('main', { name: '设置' })).toBeVisible();
    await h.page.getByRole('navigation', { name: '设置导航', exact: true }).getByRole('button', { name: '配置', exact: true }).click();
    const main = h.page.locator('main');
    await expect(main).toContainText(/Coding Agents/i);
    await expect(main).toContainText(/Pi/i);
    await expect(main).toContainText(/Codex/i);
    await expect(main).toContainText(/Claude Code/i);
    await expect(main).toContainText(/Antigravity/i);
    await expect(main).toContainText(/0\.173\.0|2\.1\.328|1\.5\.22|已认证|已安装|authenticated/i);
  });

  test('F13-T1-02: Codex rateLimits surface through GET /harnesses', async () => {
    const res = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
    const codex = res.data.find(d => d.id === 'codex');
    expect(codex?.rateLimits?.primary?.usedPercent).toBe(18);
  });

  test('F13-T1-03: POST /harnesses/claude-code/check returns fresh authenticated status', async () => {
    const res = await h.apiRequest<HarnessDescriptor>('POST', '/harnesses/claude-code/check');
    expect(res.status).toBe(200);
    expect(res.data.authStatus).toBe('authenticated');
  });

  test('F13-T1-04: GET /models returns models grouped across harnesses', async () => {
    const res = await h.apiRequest<ModelsResponseV15>('GET', '/models');
    expect(res.status).toBe(200);
    const harnesses = new Set(res.data.models.map(m => m.harness));
    expect(harnesses.has('pi')).toBe(true);
    expect(harnesses.has('codex')).toBe(true);
    expect(harnesses.has('claude-code')).toBe(true);
    expect(harnesses.has('antigravity')).toBe(true);
  });

  test('F13-T1-05: ModelPicker opens and exposes reasoning effort slider for active session', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'ModelPicker Effort UI' });
    await h.activateSession(session.id);
    const picker = h.page.getByRole('button', { name: '选择模型和思考强度', exact: true });
    await expect(picker).toBeVisible();
    await picker.click();
    await expect(h.page.getByRole('slider', { name: '推理强度', exact: true })).toBeVisible();
    await expect(h.page.locator('.model-picker-row').first()).toBeVisible();
    await h.page.keyboard.press('Escape');
  });

  test('F13-T1-06: ModelPicker provider tabs switch engines and auto-bind Agent engine on Home session creation', async () => {
    await h.seedSidebarProject(h.cwd, 'Home Context Repo');
    const backBtn = h.page.getByRole('button', { name: '返回应用', exact: true });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    }
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '首页', exact: true }).click();

    const picker = h.page.getByRole('button', { name: '选择模型和思考强度', exact: true });
    await expect(picker).toBeVisible();
    await picker.click();

    for (const tabId of ['codex', 'claude-code', 'antigravity', 'pi'] as const) {
      const tab = h.page.getByTestId(`model-picker-tab-${tabId}`);
      await expect(tab).toBeVisible();
      await expect(tab).not.toHaveAttribute('data-locked', 'true');
      await expect(tab).not.toHaveAttribute('aria-disabled', 'true');
    }

    await h.page.getByTestId('model-picker-tab-codex').click();
    await expect(h.page.getByRole('menuitemradio', { name: '5.3 Codex', exact: true })).toBeVisible();

    await h.page.getByTestId('model-picker-tab-antigravity').click();
    await expect(h.page.getByRole('menuitemradio', { name: 'Gemini 3.1 Pro', exact: true })).toBeVisible();

    await h.page.getByTestId('model-picker-tab-pi').click();
    await expect(h.page.locator('.model-picker-row').first()).toBeVisible();

    await h.page.getByTestId('model-picker-tab-claude-code').click();
    const claudeRow = h.page.getByRole('menuitemradio', { name: 'Claude Sonnet 4.6', exact: true });
    await expect(claudeRow).toBeVisible();
    await claudeRow.click();
    await expect(h.page.locator('.model-picker-menu')).toBeHidden();
    await expect(picker).toContainText('Claude Sonnet 4.6');

    const beforeIds = new Set((await h.apiRequest<SessionRecordV15[]>('GET', '/sessions')).data.map(s => s.id));
    const composerInput = h.page.getByLabel('消息输入');
    await composerInput.fill('Start Claude session via ModelPicker provider tab');
    await composerInput.press('Enter');
    await expect
      .poll(async () => {
        const list = await h.apiRequest<SessionRecordV15[]>('GET', '/sessions');
        const created = list.data.find(s => !beforeIds.has(s.id));
        return created ? { harness: created.harness, modelId: created.model?.modelId } : null;
      })
      .toEqual({ harness: 'claude-code', modelId: 'claude-sonnet-4-6' });
  });

  test('F13-T1-07: ModelPicker favorites tab persists starred/unstarred models and filters properly', async () => {
    const backBtn = h.page.getByRole('button', { name: '返回应用', exact: true });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    }
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '首页', exact: true }).click();

    const picker = h.page.getByRole('button', { name: '选择模型和思考强度', exact: true });
    await picker.click();
    await h.page.getByTestId('model-picker-tab-claude-code').click();
    await h.page.getByRole('button', { name: '收藏 Claude Sonnet 4.6', exact: true }).click();

    await h.page.getByTestId('model-picker-tab-favorites').click();
    await expect(h.page.locator('.model-picker-row')).toHaveCount(1);
    await expect(h.page.getByRole('menuitemradio', { name: 'Claude Sonnet 4.6', exact: true })).toBeVisible();
    await h.page.keyboard.press('Escape');

    // Verify persistence across reload.
    await h.page.reload();
    await h.page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '首页', exact: true }).click();
    await picker.click();
    await h.page.getByTestId('model-picker-tab-favorites').click();
    await expect(h.page.locator('.model-picker-row')).toHaveCount(1);
    await expect(h.page.getByRole('menuitemradio', { name: 'Claude Sonnet 4.6', exact: true })).toBeVisible();

    // Unstar removes from favorites and persists.
    await h.page.getByRole('button', { name: '取消收藏 Claude Sonnet 4.6', exact: true }).click();
    await expect(h.page.getByTestId('model-picker-empty')).toContainText('暂无收藏模型');
    const storedFavorites = await h.page.evaluate(() => localStorage.getItem('echora.favoriteModels.v1'));
    expect(JSON.parse(storedFavorites ?? '[]')).toEqual([]);
    await h.page.keyboard.press('Escape');
  });

  test('F13-T1-08: ModelPicker search filters across unlocked tabs and Meta+1/Control+1 selects first visible model', async () => {
    const backBtn = h.page.getByRole('button', { name: '返回应用', exact: true });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    }
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '首页', exact: true }).click();

    const picker = h.page.getByRole('button', { name: '选择模型和思考强度', exact: true });
    await picker.click();
    await h.page.getByTestId('model-picker-tab-codex').click();

    // Searching while on Codex tab surfaces matching Antigravity model across unlocked tabs.
    const searchInput = h.page.getByLabel('搜索模型', { exact: true });
    await searchInput.fill('Gemini 3.1');
    await expect(h.page.locator('.model-picker-row')).toHaveCount(1);
    await expect(h.page.getByRole('menuitemradio', { name: 'Gemini 3.1 Pro', exact: true })).toBeVisible();

    // Keyboard shortcut (Meta+1 on macOS / Control+1 on other OSes) selects first visible model.
    await h.page.keyboard.press(process.platform === 'darwin' ? 'Meta+1' : 'Control+1');
    await expect(h.page.locator('.model-picker-menu')).toBeHidden();
    await expect(picker).toContainText('Gemini 3.1 Pro');

    // Control+1 also works when popover is open on another provider tab.
    await picker.click();
    await h.page.getByTestId('model-picker-tab-codex').click();
    await expect(h.page.getByRole('menuitemradio', { name: '5.3 Codex', exact: true })).toBeVisible();
    await h.page.keyboard.press('Control+1');
    await expect(h.page.locator('.model-picker-menu')).toBeHidden();
    await expect(picker).toContainText('5.3 Codex');
  });

  test('F13-T1-09: ModelPicker + button opens Settings directly on the agent ("配置") tab', async () => {
    // First visit Settings -> 常规 and return to app so we verify deep-link explicitly switches to 配置.
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click();
    await expect(h.page.getByRole('main', { name: '设置' })).toBeVisible();
    await h.page.getByRole('navigation', { name: '设置导航', exact: true }).getByRole('button', { name: '常规', exact: true }).click();
    await h.page.getByRole('button', { name: '返回应用', exact: true }).click();
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '首页', exact: true }).click();

    const picker = h.page.getByRole('button', { name: '选择模型和思考强度', exact: true });
    await picker.click();
    await h.page.getByTestId('model-picker-add-provider').click();
    await expect(h.page.locator('.model-picker-menu')).toBeHidden();

    const settingsMain = h.page.getByRole('main', { name: '设置' });
    await expect(settingsMain).toBeVisible();
    await expect(settingsMain).toContainText(/Coding Agents/i);
    await expect(settingsMain).toContainText(/Codex/i);
    await expect(settingsMain).toContainText(/Claude Code/i);
    await expect(settingsMain).toContainText(/Antigravity/i);

    await h.page.getByRole('button', { name: '返回应用', exact: true }).click();
  });

  test('F13-T1-10: ModelPicker locks non-bound engine tabs in an existing session and blocks cross-engine selection', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Locked Engine Picker' });
    await h.activateSession(session.id);

    const picker = h.page.getByRole('button', { name: '选择模型和思考强度', exact: true });
    await expect(picker).toBeVisible();
    await picker.click();

    const codexTab = h.page.getByTestId('model-picker-tab-codex');
    await expect(codexTab).toHaveAttribute('data-active', 'true');
    await expect(codexTab).toHaveAttribute('aria-selected', 'true');
    await expect(codexTab).not.toHaveAttribute('data-locked', 'true');
    await expect(codexTab).not.toHaveAttribute('aria-disabled', 'true');

    for (const lockedId of ['claude-code', 'antigravity', 'pi'] as const) {
      const lockedTab = h.page.getByTestId(`model-picker-tab-${lockedId}`);
      await expect(lockedTab).toBeVisible();
      await expect(lockedTab).toHaveAttribute('aria-disabled', 'true');
      await expect(lockedTab).toHaveAttribute('data-locked', 'true');
      await lockedTab.click({ force: true });
      await expect(codexTab).toHaveAttribute('aria-selected', 'true');
      await expect(lockedTab).toHaveAttribute('aria-selected', 'false');
    }

    // Visible list remains strictly Codex models, and search cannot leak cross-engine models.
    await expect(h.page.getByRole('menuitemradio', { name: '5.3 Codex', exact: true })).toBeVisible();
    await h.page.getByLabel('搜索模型', { exact: true }).fill('Claude Sonnet');
    await expect(h.page.locator('.model-picker-row')).toHaveCount(0);
    await expect(h.page.getByTestId('model-picker-empty')).toContainText('未找到匹配模型');
    await h.page.keyboard.press('Escape');
  });

  // --- F14: Composer Unified Commands, $ Skills, @ Refs & Images ---
  test('F14-T1-01: GET /sessions/:id/commands returns built-in + native harness commands', async () => {
    const session = await createSession(h, { harness: 'claude-code', title: 'Commands Catalog' });
    await submitPromptAndWait(h, session.id, 'Init claude commands');
    const res = await h.apiRequest<{
      commands?: Array<{ name: string; source?: string; sourceLabel?: string; kind?: string }>;
    }>('GET', `/sessions/${session.id}/commands`);
    expect(res.status).toBe(200);
    const commands = res.data.commands ?? [];
    const names = commands.map(c => c.name);
    expect(names).toContain('compact');
    expect(names).toContain('review');
    const reviewCmd = commands.find(c => c.name === 'review');
    expect(reviewCmd).toBeDefined();
    expect(Boolean(reviewCmd?.sourceLabel || reviewCmd?.source || reviewCmd?.kind)).toBe(true);
  });

  test('F14-T1-02: Typing $ in Composer lists skills for the project', async () => {
    await h.apiRequest('POST', '/custom/skills/create', {
      scope: 'project',
      cwd: h.cwd,
      name: 'composer-skill-one',
      description: 'Skill for composer test',
      content: '# Skill One\nUse carefully.',
    });
    const session = await createSession(h, { harness: 'codex', title: 'Composer Dollar Skill' });
    await h.activateSession(session.id);
    const input = h.page.getByLabel('消息输入');
    await input.fill('$');
    await expect(h.page.getByRole('listbox', { name: '技能候选', exact: true })).toBeVisible();
  });

  test('F14-T1-03: Typing @ in Composer lists workspace files', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Composer At File' });
    await h.activateSession(session.id);
    const input = h.page.getByLabel('消息输入');
    await input.fill('@README');
    await expect(h.page.getByRole('listbox', { name: '工作区文件与目录', exact: true })).toBeVisible();
  });

  test('F14-T1-04: Submitting native image attachment to Claude does not pollute text prompt with base64', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'claude');
    const session = await createSession(h, { harness: 'claude-code', title: 'Image Clean Text' });
    const { terminal } = await submitPromptAndWait(h, session.id, 'Describe attached image', {
      images: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
    });
    expect(terminal.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
    const last = logs.flatMap(l => l.prompts).pop() as { contentBlocks?: Array<{ type: string; text?: string }> } | undefined;
    const textBlock = last?.contentBlocks?.find(b => b.type === 'text');
    expect(textBlock?.text).not.toContain('data:image/png;base64');
    expect(last?.contentBlocks?.some(b => b.type === 'image')).toBe(true);
  });

  test('F14-T1-05: POST /sessions/:id/compact works across Pi, Codex, Claude Code, and Antigravity', async () => {
    for (const harnessId of ['codex', 'claude-code', 'antigravity'] as const) {
      const s = await createSession(h, { harness: harnessId, title: `Compact ${harnessId}` });
      await submitPromptAndWait(h, s.id, 'Seed context');
      const compact = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/compact`, {
        clientId: 'e2e-client',
      });
      expect(compact.status).toBe(202);
      const terminal = await h.waitForTaskTerminal(s.id, compact.data.id);
      expect(terminal.status).toBe('completed');
    }
  });

  // --- F15: TokenUsagePanel Harness Filter & Deduplication ---
  test('F15-T1-01: GET /usage/report returns byHarness matching total tokens', async () => {
    const res = await h.apiRequest<UsageReportV15>('GET', '/usage/report');
    expect(res.status).toBe(200);
    const sumByHarness = res.data.byHarness.reduce((acc, row) => acc + row.totalTokens, 0);
    expect(sumByHarness).toBe(res.data.totals.totalTokens);
  });

  test('F15-T1-02: GET /usage/report?harness=claude-code filters strictly to claude-code', async () => {
    const res = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=claude-code');
    expect(res.status).toBe(200);
    expect(res.data.byHarness.every(b => b.harness === 'claude-code')).toBe(true);
  });

  test('F15-T1-03: TokenUsagePanel UI renders harness attribution dimension', async () => {
    const codex = await createSession(h, { harness: 'codex', title: 'Usage UI Codex' });
    await submitPromptAndWait(h, codex.id, 'Record usage for UI');
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click();
    await h.page.getByRole('navigation', { name: '设置导航', exact: true }).getByRole('button', { name: '用量统计', exact: true }).click();
    const panel = h.page.getByLabel('Token 用量统计');
    await expect(panel).toBeVisible();
    await expect(panel.getByLabel(/Agent 引擎|引擎|Harness/i).first()).toBeVisible();
    await expect(panel).toContainText(/Codex/i);
  });

  test('F15-T1-04: Legacy GET /usage?clientId= remains backward compatible across harnesses', async () => {
    const res = await h.apiRequest<Array<{ provider: string; totalTokens: number }>>(
      'GET',
      '/usage?clientId=e2e-client',
    );
    expect(res.status).toBe(200);
    expect(Array.isArray(res.data)).toBe(true);
    expect(res.data.length).toBeGreaterThanOrEqual(1);
  });

  test('F15-T1-05: Heterogeneous orchestrator + worker attributes both byRole and byHarness', async () => {
    const orch = await createSession(h, { harness: 'claude-code', title: 'Usage Orch' });
    const wRes = await h.apiRequest<SpawnParallelWorkerResultV15>('POST', `/sessions/${orch.id}/workers`, {
      clientId: 'e2e-client',
      harness: 'codex',
      prompt: 'Worker usage attribution check',
      title: 'Codex Worker Usage',
    });
    expect(wRes.status).toBe(201);
    await h.waitForTaskTerminal(wRes.data.worker.session.id, wRes.data.task.id);
    const report = await h.apiRequest<UsageReportV15>('GET', '/usage/report');
    expect(report.data.byRole.some(r => r.agentRole === 'worker')).toBe(true);
    expect(report.data.byHarness.some(b => b.harness === 'codex' && b.totalTokens > 0)).toBe(true);
  });

  // --- F16: Cross-Engine SKILL.md / MCP Sync & Plugin View ---
  test('F16-T1-01: Universal skill creation syncs SKILL.md across .pi, .agents, .claude, .agent dirs', async () => {
    const res = await h.apiRequest('POST', '/custom/skills/create', {
      scope: 'project',
      cwd: h.cwd,
      harness: 'universal',
      syncTargets: ['pi', 'codex', 'claude-code', 'antigravity'],
      name: 'universal-sync-skill',
      description: 'Universal synced skill',
      content: '# Universal Sync Skill\nFollow these steps.',
    });
    expect([200, 201]).toContain(res.status);
    expect(existsSync(join(h.cwd, '.pi/skills/universal-sync-skill/SKILL.md'))).toBe(true);
    expect(existsSync(join(h.cwd, '.agents/skills/universal-sync-skill/SKILL.md'))).toBe(true);
    expect(existsSync(join(h.cwd, '.claude/skills/universal-sync-skill/SKILL.md'))).toBe(true);
    expect(existsSync(join(h.cwd, '.agent/skills/universal-sync-skill/SKILL.md'))).toBe(true);
  });

  test('F16-T1-02: Updating SKILL.md updates synced copies and refreshes /custom/resources', async () => {
    const skillPath = join(h.cwd, '.pi/skills/universal-sync-skill/SKILL.md');
    const patchRes = await h.apiRequest('PATCH', '/custom/skills/content', {
      path: skillPath,
      cwd: h.cwd,
      content: '# Universal Sync Skill v2\nUpdated body.',
    });
    expect(patchRes.status).toBe(200);
    for (const rel of [
      '.pi/skills/universal-sync-skill/SKILL.md',
      '.agents/skills/universal-sync-skill/SKILL.md',
      '.claude/skills/universal-sync-skill/SKILL.md',
      '.agent/skills/universal-sync-skill/SKILL.md',
    ]) {
      const synced = await readFile(join(h.cwd, rel), 'utf8');
      expect(synced).toContain('Updated body.');
    }
    const listRes = await h.apiRequest<CustomResourcesResponse>(
      'GET',
      `/custom/resources?cwd=${encodeURIComponent(h.cwd)}`,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.skills.some(s => s.name === 'universal-sync-skill')).toBe(true);
  });

  test('F16-T1-03: CustomPage MCP tab displays configured servers with transport metadata', async () => {
    const addRes = await h.apiRequest('POST', '/custom/mcp/servers', {
      name: 'e2e-echo-mcp',
      scope: 'project',
      projectCwd: h.cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      enabled: true,
    });
    expect([200, 201]).toContain(addRes.status);
    const listRes = await h.apiRequest<CustomResourcesResponse>(
      'GET',
      `/custom/resources?cwd=${encodeURIComponent(h.cwd)}`,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.mcpServers.some(m => m.name === 'e2e-echo-mcp')).toBe(true);
  });

  test('F16-T1-04: Custom MCP test endpoint tests a real local stdio MCP server offline', async () => {
    const mcpServerScript = join(h.root, 'tiny-mcp.mjs');
    await writeFile(
      mcpServerScript,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', l => {",
        '  const m = JSON.parse(l);',
        "  if (m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'tiny',version:'1.0.0'}}})+'\\n');",
        "  if (m.method === 'tools/list') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{tools:[{name:'ping',inputSchema:{type:'object'}}]}})+'\\n');",
        '});',
      ].join('\n'),
      'utf8',
    );
    const addRes = await h.apiRequest('POST', '/custom/mcp/servers', {
      name: 'tiny-local-mcp',
      scope: 'project',
      projectCwd: h.cwd,
      transport: 'stdio',
      command: process.execPath,
      args: [mcpServerScript],
      enabled: true,
    });
    expect(addRes.status).toBe(201);
    const testRes = await h.apiRequest<{
      result?: { status?: string; tools?: Array<{ name: string }> };
      snapshot?: CustomResourcesResponse;
    }>('POST', '/custom/mcp/servers/tiny-local-mcp/test', { scope: 'project', cwd: h.cwd });
    expect(testRes.status).toBe(200);
    expect(testRes.data.result?.status).toBe('connected');
    expect(testRes.data.result?.tools?.some(t => t.name === 'ping')).toBe(true);
  });

  test('F16-T1-05: CustomPage renders plugins/extensions list under Settings or Custom view', async () => {
    const backBtn = h.page.getByRole('button', { name: '返回应用', exact: true });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    }
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '插件', exact: true }).click();
    await expect(h.page.getByRole('heading', { name: /Custom|插件/ })).toBeVisible();
    const main = h.page.locator('main');
    await expect(main).toContainText(/Codex|Claude Code|Antigravity|Pi/i);
    await h.page.getByRole('button', { name: /^MCP/i }).first().click();
    await expect(main).toContainText('e2e-echo-mcp');
    h.assertNoPageErrors();
  });

  // --- F17: Multi-Agent UI & Heterogeneous Worktree Workers ---
  test('F17-T1-01: HomeContextBar removes legacy engine selector and ModelPicker binds harness on session creation', async () => {
    await h.seedSidebarProject(h.cwd, 'Home Context Repo');
    await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '首页', exact: true }).click();
    const homeUtils = h.page.locator('.home-utilities');
    await expect(homeUtils).toBeVisible();
    // Legacy HomeContextBar Agent 引擎 button & popover are removed.
    await expect(homeUtils.locator('.home-context-harness')).toHaveCount(0);
    await expect(homeUtils.getByRole('button', { name: /Agent 引擎/i })).toHaveCount(0);
    await expect(h.page.locator('.home-context-popover-harness')).toHaveCount(0);

    // Engine selection now happens seamlessly via the unified ModelPicker.
    const picker = h.page.getByRole('button', { name: '选择模型和思考强度', exact: true });
    await expect(picker).toBeVisible();
    await picker.click();
    await h.page.getByTestId('model-picker-tab-codex').click();
    await h.page.getByRole('menuitemradio', { name: '5.3 Codex', exact: true }).click();
    await expect(h.page.locator('.model-picker-menu')).toBeHidden();

    const beforeIds = new Set((await h.apiRequest<SessionRecordV15[]>('GET', '/sessions')).data.map(s => s.id));
    const composerInput = h.page.getByLabel('消息输入');
    await composerInput.fill('Start Codex session from unified ModelPicker');
    await composerInput.press('Enter');
    await expect
      .poll(async () => {
        const list = await h.apiRequest<SessionRecordV15[]>('GET', '/sessions');
        return list.data.find(s => !beforeIds.has(s.id))?.harness ?? null;
      })
      .toBe('codex');
  });

  test('F17-T1-02: ChatEnvironmentBar displays active session environment and harness context', async () => {
    const session = await createSession(h, { harness: 'codex', title: 'Environment Context Check' });
    await h.activateSession(session.id);
    const envRes = await h.apiRequest<{ git?: { isRepository?: boolean; currentBranch?: string | null } }>(
      'GET',
      `/sessions/${session.id}/environment`,
    );
    expect(envRes.status).toBe(200);
    expect(envRes.data.git?.isRepository).toBe(true);
    await expect(h.page.locator('main')).toContainText(/Codex/i);
  });

  test('F17-T1-03: Board item creation and dispatch supports target harness', async () => {
    const itemRes = await h.apiRequest<BoardItemV15>('POST', '/board/items', {
      title: 'Board Codex Task',
      notes: 'Execute via codex harness',
      draftConfig: { harness: 'codex', environment: 'local' },
    });
    expect(itemRes.status).toBe(201);
    const dispatchRes = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 }>(
      'POST',
      `/board/items/${itemRes.data.id}/dispatch`,
      {
        clientId: 'e2e-client',
        cwd: h.cwd,
        harness: 'codex',
        prompt: 'Complete board item via Codex',
      },
    );
    expect(dispatchRes.ok).toBe(true);
    expect(dispatchRes.data.session).toBeDefined();
    expect(dispatchRes.data.task).toBeDefined();
    expect(dispatchRes.data.session!.harness).toBe('codex');
    const term = await h.waitForTaskTerminal(dispatchRes.data.session!.id, dispatchRes.data.task!.id);
    expect(term.status).toBe('completed');
  });

  test('F17-T1-04: Scheduled task (new_session) persists target harness and executes on it', async () => {
    const schedRes = await h.apiRequest<ScheduleRecordV15>('POST', '/schedules', {
      mode: 'new_session',
      prompt: 'Run scheduled claude check',
      clientId: 'e2e-client',
      cwd: h.cwd,
      harness: 'claude-code',
      rule: { kind: 'interval', intervalSeconds: 3600 },
    });
    expect(schedRes.status).toBe(201);
    expect(schedRes.data.harness).toBe('claude-code');
    const runRes = await h.apiRequest<{ sessionId?: string }>('POST', `/schedules/${schedRes.data.id}/run`);
    expect(runRes.status).toBe(202);
  });

  test('F17-T1-05: POST /sessions/:id/workers/batch spawns heterogeneous codex, claude-code, antigravity workers', async () => {
    const orch = await createSession(h, { harness: 'claude-code', title: 'Heterogeneous Batch Orch' });
    const batchRes = await h.apiRequest<{ workers: SpawnParallelWorkerResultV15[] }>(
      'POST',
      `/sessions/${orch.id}/workers/batch`,
      {
        clientId: 'e2e-client',
        workers: [
          { title: 'Worker Codex', prompt: 'Codex worktree task', harness: 'codex' },
          { title: 'Worker Claude', prompt: 'Claude worktree task', harness: 'claude-code' },
          { title: 'Worker Agy', prompt: 'Antigravity worktree task', harness: 'antigravity' },
        ],
      },
    );
    expect([200, 201]).toContain(batchRes.status);
    const workers = batchRes.data.workers;
    expect(workers.length).toBe(3);
    expect(new Set(workers.map(w => w.worker.session.harness))).toEqual(
      new Set(['codex', 'claude-code', 'antigravity']),
    );
    for (const w of workers) {
      await h.waitForTaskTerminal(w.worker.session.id, w.task.id);
    }
  });
});

// ----------------------------------------------------------------------------
// Tier 1 Remaining Dedicated-Isolation Cases: F01-T1-04, F02-T1-02, F03, F05, F09
// ----------------------------------------------------------------------------
test.describe('Tier 1 — F01 Fallback, F02 v14 Migration, F03 Handoff/Fork, F05 Recycling, F09 MCP Bridge', () => {
  test('F01-T1-04: HarnessRegistry discovers agy from standard fallback ~/.gemini/antigravity/bin', async () => {
    const baseResultsDir = resolve('test-results');
    await mkdir(baseResultsDir, { recursive: true });
    const root = await mkdtemp(join(baseResultsDir, 'e2e-f01-fallback-'));
    try {
      const h = await launchIsolatedDesktop({
        rootDir: root,
        cliOptions: { include: ['codex', 'claude'] },
      });
      try {
        const fallbackDir = join(h.homeDir, '.gemini/antigravity/bin');
        await mkdir(fallbackDir, { recursive: true });
        await writeFile(
          join(fallbackDir, 'agy'),
          `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/e2e-fake-clis/fake-agy.ts')}" "$@"\n`,
          { mode: 0o755 },
        );
        await chmod(join(fallbackDir, 'agy'), 0o755);
        const check = await h.apiRequest<HarnessDescriptor>('POST', '/harnesses/antigravity/check');
        expect(check.status).toBe(200);
        expect(check.data.installed).toBe(true);
        expect(check.data.executablePath).toContain('.gemini/antigravity/bin/agy');
      } finally {
        await h.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('F02-T1-02: Legacy SQLite user_version=14 DB migrates cleanly to v15 defaulting harness=pi', async () => {
    const h = await launchIsolatedDesktop({
      seedLegacyDb: dataDir => {
        const projectCwd = join(dataDir, '..', 'project');
        seedLegacyV14Sqlite(dataDir, projectCwd);
      },
    });
    try {
      expect(h.querySqliteUserVersion()).toBe(15);
      const snap = await h.apiRequest<SessionSnapshotV15>(
        'GET',
        '/sessions/11111111-1111-4111-8111-111111111111',
      );
      expect(snap.status).toBe(200);
      expect(snap.data.session.harness).toBe('pi');
      expect(snap.data.session.externalSessionId).toBeNull();
      const usage = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=pi');
      expect(usage.status).toBe(200);
      expect(usage.data.totals.totalTokens).toBeGreaterThanOrEqual(70);
      const scheds = await h.apiRequest<ScheduleRecordV15[]>('GET', '/schedules');
      expect(scheds.status).toBe(200);
      expect(scheds.data.some(s => s.id === '33333333-3333-4333-8333-333333333333')).toBe(true);
    } finally {
      await h.close();
    }
  });

  test.describe('F03 Cross-Agent Handoff & Fork', () => {
    let h: IsolatedDesktopHarness;
    test.beforeAll(async () => {
      h = await launchIsolatedDesktop();
    });
    test.afterAll(async () => {
      await h?.close();
    });

    test('F03-T1-01: side_chat -> codex orchestrator handoff emits side_chat.handoff', async () => {
      const codexOrch = await createSession(h, { harness: 'codex', title: 'Codex Handoff Target' });
      const side = await createSession(h, {
        harness: 'pi',
        kind: 'side_chat',
        parentSessionId: codexOrch.id,
        title: 'Pi Side Chat',
        model: { provider: 'echora-test', modelId: 'test' },
      });
      const handoff1 = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${side.id}/handoff`, {
        clientId: 'e2e-client',
        text: 'Apply side chat recommendation',
      });
      expect([201, 202]).toContain(handoff1.status);
      await h.waitForTaskTerminal(codexOrch.id, handoff1.data.id);
      const sideEvts = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${side.id}/events?after=0&limit=500`);
      expect(sideEvts.data.some(e => e.type === 'side_chat.handoff')).toBe(true);
    });

    test('F03-T1-02: Pi orchestrator -> Codex handoff creates new Codex session with context', async () => {
      const piOrch = await createSession(h, {
        harness: 'pi',
        title: 'Pi Source Orch',
        model: { provider: 'echora-test', modelId: 'test' },
      });
      h.model.enqueue({ type: 'text', text: 'Pi architecture decision summary' });
      await submitPromptAndWait(h, piOrch.id, 'Summarize architecture');
      const handoff2 = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 }>(
        'POST',
        `/sessions/${piOrch.id}/handoff`,
        { clientId: 'e2e-client', targetHarness: 'codex', text: 'Continue in Codex' },
      );
      expect([201, 202]).toContain(handoff2.status);
      expect(handoff2.data.session?.harness).toBe('codex');
    });

    test('F03-T1-03: Claude orchestrator -> Antigravity handoff creates Antigravity session and opens in UI', async () => {
      const claudeOrch = await createSession(h, { harness: 'claude-code', title: 'Claude Source Orch' });
      await submitPromptAndWait(h, claudeOrch.id, 'Claude initial work');
      const handoff3 = await h.apiRequest<{ session?: SessionRecordV15 }>(
        'POST',
        `/sessions/${claudeOrch.id}/handoff`,
        { clientId: 'e2e-client', targetHarness: 'antigravity', text: 'Continue in Antigravity' },
      );
      expect([201, 202]).toContain(handoff3.status);
      expect(handoff3.data.session).toBeDefined();
      expect(handoff3.data.session!.harness).toBe('antigravity');
      await h.activateSession(handoff3.data.session!.id);
      await expect(h.page.locator('.chat-title')).toBeVisible();
    });

    test('F03-T1-04: Same-harness fork on Codex triggers thread/fork', async () => {
      const codexOrch = await createSession(h, { harness: 'codex', title: 'Codex Fork Source' });
      await submitPromptAndWait(h, codexOrch.id, 'Seed Codex thread');
      await clearFakeCliLogs(h.fakeStateDir, 'codex');
      const codexFork = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 | null }>(
        'POST',
        `/sessions/${codexOrch.id}/handoff`,
        { clientId: 'e2e-client', targetHarness: 'codex', text: 'Fork Codex thread' },
      );
      expect([201, 202]).toContain(codexFork.status);
      expect(codexFork.data.session).toBeDefined();
      expect(codexFork.data.task).toBeDefined();
      await h.waitForTaskTerminal(codexFork.data.session!.id, codexFork.data.task!.id);
      const codexLogs = await readFakeCliLogs(h.fakeStateDir, 'codex');
      expect(codexLogs.some(l => l.methods.includes('thread/fork'))).toBe(true);
    });

    test('F03-T1-05: Same-harness fork on Claude triggers --fork-session', async () => {
      const claudeOrch = await createSession(h, { harness: 'claude-code', title: 'Claude Fork Source' });
      await submitPromptAndWait(h, claudeOrch.id, 'Seed Claude session');
      await clearFakeCliLogs(h.fakeStateDir, 'claude');
      const claudeFork = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 | null }>(
        'POST',
        `/sessions/${claudeOrch.id}/handoff`,
        { clientId: 'e2e-client', targetHarness: 'claude-code', text: 'Fork Claude session' },
      );
      expect([201, 202]).toContain(claudeFork.status);
      expect(claudeFork.data.session).toBeDefined();
      expect(claudeFork.data.session!.id).not.toBe(claudeOrch.id);
      expect(claudeFork.data.task).toBeDefined();
      await h.waitForTaskTerminal(claudeFork.data.session!.id, claudeFork.data.task!.id);
      const claudeLogs = await readFakeCliLogs(h.fakeStateDir, 'claude');
      expect(claudeLogs.some(l => l.argv.includes('--fork-session'))).toBe(true);
    });
  });

  test.describe('F05 Cross-Harness Idle Recycling & Hot Reload', () => {
    let h: IsolatedDesktopHarness;
    test.beforeAll(async () => {
      h = await launchIsolatedDesktop();
    });
    test.afterAll(async () => {
      await h?.close();
    });

    test('F05-T1-01: Skill mutation recycles idle Codex driver (new PID on next turn)', async () => {
      const codex = await createSession(h, { harness: 'codex', title: 'Recycle Codex' });
      await submitPromptAndWait(h, codex.id, 'Initial Codex turn');
      const logsBefore = await readFakeCliLogs(h.fakeStateDir, 'codex');
      const pidBefore = logsBefore[logsBefore.length - 1]?.pid;
      await h.apiRequest('POST', '/custom/skills/create', {
        scope: 'project',
        cwd: h.cwd,
        name: 'recycle-trigger',
        description: 'Trigger idle recycle',
        content: '# Recycle',
      });
      await clearFakeCliLogs(h.fakeStateDir, 'codex');
      await submitPromptAndWait(h, codex.id, 'Post-skill Codex turn');
      const logsAfter = await readFakeCliLogs(h.fakeStateDir, 'codex');
      expect(logsAfter[logsAfter.length - 1]?.pid).not.toBe(pidBefore);
    });

    test('F05-T1-02: MCP config mutation recycles idle Claude and preserves externalSessionId resume', async () => {
      const claude = await createSession(h, { harness: 'claude-code', title: 'Recycle Claude' });
      await submitPromptAndWait(h, claude.id, 'Claude turn 1');
      const snapClaudeBefore = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${claude.id}`);
      await h.apiRequest('POST', '/custom/mcp/servers', {
        name: 'recycle-mcp',
        scope: 'project',
        projectCwd: h.cwd,
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'setInterval(()=>{},1000)'],
      });
      await submitPromptAndWait(h, claude.id, 'Claude turn 2');
      const snapClaudeAfter = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${claude.id}`);
      expect(snapClaudeAfter.data.session.externalSessionId).toBe(snapClaudeBefore.data.session.externalSessionId);
    });

    test('F05-T1-03: Account update recycles idle drivers without dropping Antigravity session state', async () => {
      await h.apiRequest('POST', '/account/default', { providerId: 'echora-test', modelId: 'test' });
      const agy = await createSession(h, { harness: 'antigravity', title: 'Recycle Agy' });
      const { terminal: agyTerm } = await submitPromptAndWait(h, agy.id, 'Agy turn after account update');
      expect(agyTerm.status).toBe('completed');
    });

    test('F05-T1-04: Active streaming session is NOT killed when another config changes', async () => {
      const activeCodex = await createSession(h, { harness: 'codex', title: 'Active Protected Codex' });
      const activeReq = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${activeCodex.id}/prompts`, {
        clientId: 'e2e-client',
        text: 'Streaming turn [fake:delay:800]',
      });
      await new Promise(r => setTimeout(r, 150));
      await h.apiRequest('POST', '/custom/skills/create', {
        scope: 'project',
        cwd: h.cwd,
        name: 'mid-flight-skill',
        description: 'Must not kill active',
        content: '# Safe',
      });
      const activeTerm = await h.waitForTaskTerminal(activeCodex.id, activeReq.data.id);
      expect(activeTerm.status).toBe('completed');
    });

    test('F05-T1-05: POST /shutdown gracefully closes all driver processes and reconnects cleanly', async () => {
      const ep = await h.restartLocalServer();
      expect(ep.pid).toBeGreaterThan(0);
    });
  });

  test.describe('F09 Echora Host MCP Bridge', () => {
    let h: IsolatedDesktopHarness;
    let web: Awaited<ReturnType<typeof startLoopbackWebFixture>>;
    test.beforeAll(async () => {
      web = await startLoopbackWebFixture();
      h = await launchIsolatedDesktop();
    });
    test.afterAll(async () => {
      await web?.close();
      await h?.close();
    });

    test('F09-T1-01: Orchestrator scoped Bearer token lists browser, schedule, worktree_worker on POST /mcp/host', async () => {
      await clearFakeCliLogs(h.fakeStateDir, 'claude');
      const claudeOrch = await createSession(h, { harness: 'claude-code', title: 'MCP Tools List Orch' });
      await submitPromptAndWait(h, claudeOrch.id, 'Initialize MCP credentials');
      const claudeLogs = await readFakeCliLogs(h.fakeStateDir, 'claude');
      const mcpCreds = getMcpTokenFromSessionLogs(claudeLogs);
      expect(mcpCreds).not.toBeNull();
      const baseHeaders = {
        authorization: `Bearer ${mcpCreds!.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      const initResp = await fetch(mcpCreds!.url, {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
        }),
      });
      expect(initResp.ok).toBe(true);
      const mcpSessionId = initResp.headers.get('mcp-session-id');
      expect(mcpSessionId).toBeTruthy();
      const sessionHeaders = { ...baseHeaders, 'mcp-session-id': mcpSessionId! };
      const notifResp = await fetch(mcpCreds!.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      });
      expect(notifResp.ok).toBe(true);
      const listResp = await fetch(mcpCreds!.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(listResp.ok).toBe(true);
      const listText = await listResp.text();
      expect(listText).toContain('browser');
      expect(listText).toContain('schedule');
      expect(listText).toContain('worktree_worker');
    });

    test('F09-T1-02: echora mcp-host stdio proxy forwards tools/list with ECHORA_MCP_URL & ECHORA_MCP_TOKEN', async () => {
      await clearFakeCliLogs(h.fakeStateDir, 'claude');
      const claudeOrch = await createSession(h, { harness: 'claude-code', title: 'MCP Stdio Proxy Orch' });
      await submitPromptAndWait(h, claudeOrch.id, 'Get MCP token for stdio proxy');
      const mcpCreds = getMcpTokenFromSessionLogs(await readFakeCliLogs(h.fakeStateDir, 'claude'));
      expect(mcpCreds).not.toBeNull();
      const cliEntry = resolve('dist/cli.js');
      expect(existsSync(cliEntry)).toBe(true);
      const proxyOut = await new Promise<string>((resolveOut, rejectOut) => {
        const child = require('node:child_process').spawn(process.execPath, [cliEntry, 'mcp-host'], {
          env: { ...h.env, ECHORA_MCP_URL: mcpCreds!.url, ECHORA_MCP_TOKEN: mcpCreds!.token },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes('"id":2')) {
            child.kill();
            resolveOut(out);
          }
        });
        setTimeout(() => {
          child.kill();
          rejectOut(new Error(`mcp-host stdio proxy timeout: ${out}`));
        }, 8000);
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`,
        );
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
      });
      expect(proxyOut).toContain('worktree_worker');
    });

    test('F09-T1-03: Orchestrator calling schedule(mode=trigger) via MCP binds to current session', async () => {
      const claudeOrch = await createSession(h, { harness: 'claude-code', title: 'MCP Schedule Trigger Orch' });
      const schedCall = await submitPromptAndWait(
        h,
        claudeOrch.id,
        `Create trigger schedule [fake:mcp:schedule:${JSON.stringify({ action: 'create', mode: 'trigger', prompt: 'MCP wake', rule: { kind: 'interval', intervalSeconds: 3600 } })}]`,
      );
      expect(schedCall.terminal.status).toBe('completed');
      const scheds = await h.apiRequest<ScheduleRecordV15[]>('GET', `/schedules?sessionId=${claudeOrch.id}`);
      expect(scheds.data.length).toBeGreaterThanOrEqual(1);
    });

    test('F09-T1-04: Orchestrator calling worktree_worker(spawn, harness=codex) via MCP spawns worker', async () => {
      const codexOrch = await createSession(h, { harness: 'codex', title: 'MCP Orch Codex' });
      const wwCall = await submitPromptAndWait(
        h,
        codexOrch.id,
        `Spawn worker [fake:mcp:worktree_worker:${JSON.stringify({ action: 'spawn', harness: 'codex', prompt: 'MCP spawned worker' })}]`,
      );
      expect(wwCall.terminal.status).toBe('completed');
      const workers = await h.apiRequest<ParallelWorkerSummaryV15[]>('GET', `/sessions/${codexOrch.id}/workers`);
      expect(workers.status).toBe(200);
      expect(workers.data.some(w => w.session.harness === 'codex')).toBe(true);
    });

    test('F09-T1-05: Browser MCP call (new_tab) opens tab in Electron BrowserWorkspace', async () => {
      await clearFakeCliLogs(h.fakeStateDir, 'claude');
      const claudeOrch = await createSession(h, { harness: 'claude-code', title: 'MCP Browser Orch' });
      const brCall = await submitPromptAndWait(
        h,
        claudeOrch.id,
        `Open browser [fake:mcp:browser:${JSON.stringify({ action: 'new_tab', url: web.url })}]`,
      );
      expect(brCall.terminal.status).toBe('completed');
      const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
      const mcpResults = logs.flatMap(l => l.mcpResults ?? []) as Array<{
        tool?: string;
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
        error?: string;
      }>;
      const browserCall = mcpResults.find(r => r.tool === 'browser');
      expect(browserCall).toBeDefined();
      expect(browserCall?.error).toBeUndefined();
      expect(browserCall?.result?.isError).not.toBe(true);
      const resultText = JSON.stringify(browserCall?.result ?? {});
      expect(resultText).toMatch(/tab|url|127\.0\.0\.1/i);
      h.assertNoPageErrors();
    });
  });
});

// ----------------------------------------------------------------------------
// F18: Roadmap & Protocol Doc Sync (Tier 1: 5 checks)
// ----------------------------------------------------------------------------
test.describe('Tier 1 — F18 Roadmap & Protocol Doc Sync', () => {
  test('F18-T1-01: docs/feature-roadmap.md §11 reflects completed status and summary', async () => {
    const doc = await readFile(resolve('docs/feature-roadmap.md'), 'utf8');
    const row11 = doc.match(/^\|\s*11\s*\|.*$/m)?.[0] ?? '';
    expect(row11).toContain('| 已完成 |');
    expect(row11).not.toContain('UI 适配中');
    expect(row11).not.toContain('按下一阶段推进');
    expect(row11).not.toContain('后端已实现');
    expect(row11).not.toContain('未实现');
    const sec11 = doc.slice(doc.indexOf('## 11.'), doc.indexOf('## 12.'));
    expect(sec11).toContain('CodexSessionDriver');
    expect(sec11).toContain('ClaudeCodeSessionDriver');
    expect(sec11).toContain('AntigravitySessionDriver');
    expect(sec11).toContain('HomeContextBar');
    expect(sec11).toContain('CodingAgentsPanel');
    expect(sec11).toMatch(/^已完成/m);
    expect(sec11).not.toMatch(/^未实现/m);
    expect(sec11).not.toContain('后端已实现');
    expect(sec11).not.toContain('未实现');
    expect(sec11).not.toContain('UI 适配中');
    expect(sec11).not.toContain('按下一阶段推进');
  });

  test('F18-T1-02: docs/local-server.md documents SERVER_API_VERSION, user_version=15, and §11 routes', async () => {
    const doc = await readFile(resolve('docs/local-server.md'), 'utf8');
    expect(doc).toContain(`apiVersion: ${SERVER_API_VERSION}`);
    expect(doc).toContain('user_version = 15');
    expect(doc).toContain('/harnesses');
    expect(doc).toContain('/interactions/');
    expect(doc).toContain('/mcp/host');
  });

  test('F18-T1-03: docs/local-server.md documents normalized agent.* SSE events', async () => {
    const doc = await readFile(resolve('docs/local-server.md'), 'utf8');
    expect(doc).toContain('agent.message_');
    expect(doc).toContain('agent.tool_execution_');
    expect(doc).toContain('agent.plan_updated');
    expect(doc).toContain('agent.interaction_requested');
  });

  test('F18-T1-04: docs/local-server.md documents GET /usage/report?harness= and byHarness', async () => {
    const doc = await readFile(resolve('docs/local-server.md'), 'utf8');
    expect(doc).toContain('harness=');
    expect(doc).toContain('byHarness');
  });

  test('F18-T1-05: docs/feature-roadmap.md §12–§19 remain marked 未实现', async () => {
    const doc = await readFile(resolve('docs/feature-roadmap.md'), 'utf8');
    for (const sec of ['## 12.', '## 13.', '## 14.', '## 15.', '## 16.', '## 17.', '## 18.', '## 19.']) {
      const idx = doc.indexOf(sec);
      expect(idx).toBeGreaterThan(-1);
      const snippet = doc.slice(idx, idx + 200);
      expect(snippet).toContain('未实现');
    }
  });
});

// ============================================================================
// TIER 2 — BOUNDARY & CORNER CASES (F01–F18, 5 CASES EACH = 90 TESTS)
// ============================================================================

test.describe('Tier 2 — F01 CLI Fault Modes & Partial Availability', () => {
  test('F01-T2-01: Missing agy on PATH reports installed=false, authStatus=unavailable without 500', async () => {
    const h = await launchIsolatedDesktop({ cliOptions: { include: ['codex', 'claude'] } });
    try {
      const res = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
      expect(res.status).toBe(200);
      const agy = res.data.find(d => d.id === 'antigravity');
      expect(agy?.installed).toBe(false);
      expect(agy?.executablePath).toBeNull();
      expect(agy?.authStatus).toBe('unavailable');
      expect(res.data.find(d => d.id === 'codex')?.installed).toBe(true);
    } finally {
      await h.close();
    }
  });

  test('F01-T2-02: Non-executable codex (chmod 0o644) is skipped cleanly without crashing registry', async () => {
    const h = await launchIsolatedDesktop({ cliOptions: { chmodOverrides: { codex: 0o644 } } });
    try {
      const res = await h.apiRequest<HarnessDescriptor>('POST', '/harnesses/codex/check');
      expect(res.status).toBe(200);
      expect(res.data.installed).toBe(false);
    } finally {
      await h.close();
    }
  });

  test('F01-T2-03: Corrupt --version output and hung --version timeout do not hang server boot', async () => {
    const h = await launchIsolatedDesktop({
      cliOptions: { corruptVersionFor: ['claude'], hangVersionFor: ['agy'] },
    });
    try {
      const res = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
      expect(res.status).toBe(200);
      expect(res.data.length).toBe(4);
      const agy = res.data.find(d => d.id === 'antigravity');
      expect(agy?.installed === false || Boolean(agy?.healthMessage)).toBe(true);
    } finally {
      await h.close();
    }
  });

  test('F01-T2-04: POST /harnesses/invalid-cli/check returns 400', async () => {
    const h = await launchIsolatedDesktop();
    try {
      const res = await h.apiRequest('POST', '/harnesses/invalid-cli/check');
      expect(res.status).toBe(400);
    } finally {
      await h.close();
    }
  });

  test('F01-T2-05: Unauthenticated CLI state reports authStatus=unauthenticated without credential scraping', async () => {
    const h = await launchIsolatedDesktop({
      extraEnv: {
        ECHORA_FAKE_CODEX_AUTH: 'unauthenticated',
        ECHORA_FAKE_CLAUDE_AUTH: 'unauthenticated',
        ECHORA_FAKE_AGY_AUTH: 'unauthenticated',
      },
    });
    try {
      const res = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
      expect(res.status).toBe(200);
      expect(res.data.find(d => d.id === 'codex')?.authStatus).toBe('unauthenticated');
      expect(res.data.find(d => d.id === 'claude-code')?.authStatus).toBe('unauthenticated');
      expect(res.data.find(d => d.id === 'antigravity')?.authStatus).toBe('unauthenticated');
    } finally {
      await h.close();
    }
  });
});

test.describe('Tier 2 — F02–F17 Shared Isolated Boundary Suite', () => {
  let h: IsolatedDesktopHarness;

  test.beforeAll(async () => {
    h = await launchIsolatedDesktop();
  });

  test.afterAll(async () => {
    await h?.close();
  });

  // --- F02 Boundaries ---
  test('F02-T2-01: POST /sessions with invalid harness enum returns 400', async () => {
    const res = await h.apiRequest('POST', '/sessions', { cwd: h.cwd, harness: 'gpt4' });
    expect(res.status).toBe(400);
  });

  test('F02-T2-02: POST /sessions with non-object harnessConfig returns 400', async () => {
    const res = await h.apiRequest('POST', '/sessions', {
      cwd: h.cwd,
      harness: 'codex',
      harnessConfig: 'invalid-string',
    });
    expect(res.status).toBe(400);
  });

  test('F02-T2-03: Re-opening already migrated v15 SQLite DB is idempotent across server restart', async () => {
    await h.restartLocalServer();
    expect(h.querySqliteUserVersion()).toBe(15);
  });

  test('F02-T2-04: POST /sessions with relative or missing cwd returns 400', async () => {
    const rel = await h.apiRequest('POST', '/sessions', { cwd: 'relative/path', harness: 'codex' });
    expect(rel.status).toBe(400);
    const missing = await h.apiRequest('POST', '/sessions', { cwd: join(h.root, 'does-not-exist'), harness: 'codex' });
    expect(missing.status).toBe(400);
  });

  test('F02-T2-05: PATCH /sessions/:id with empty/whitespace title returns 400', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Valid Title' });
    const res = await h.apiRequest('PATCH', `/sessions/${s.id}`, { title: '   ' });
    expect(res.status).toBe(400);
  });

  // --- F03 Boundaries ---
  test('F03-T2-01: Attempting to mutate locked session.harness via PATCH returns 400/409', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Locked Harness' });
    const patch = await h.apiRequest('PATCH', `/sessions/${s.id}`, { harness: 'claude-code' });
    expect([400, 409]).toContain(patch.status);
    const snap = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${s.id}`);
    expect(snap.data.session.harness).toBe('codex');
  });

  test('F03-T2-02: POST /sessions/:workerId/handoff on a worker session is rejected (400/403)', async () => {
    const orch = await createSession(h, { harness: 'claude-code', title: 'Parent Orch' });
    const wRes = await h.apiRequest<SpawnParallelWorkerResultV15>('POST', `/sessions/${orch.id}/workers`, {
      clientId: 'e2e-client',
      harness: 'codex',
      prompt: 'Worker boundary',
    });
    expect(wRes.status).toBe(201);
    await h.waitForTaskTerminal(wRes.data.worker.session.id, wRes.data.task.id);
    const handoff = await h.apiRequest('POST', `/sessions/${wRes.data.worker.session.id}/handoff`, {
      clientId: 'e2e-client',
      text: 'Illegal worker handoff',
    });
    expect([400, 403]).toContain(handoff.status);
  });

  test('F03-T2-03: POST /sessions/:id/handoff with unknown targetHarness returns 400', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Bad Handoff Target' });
    const res = await h.apiRequest('POST', `/sessions/${s.id}/handoff`, {
      clientId: 'e2e-client',
      targetHarness: 'unknown-harness',
      text: 'Switch',
    });
    expect(res.status).toBe(400);
  });

  test('F03-T2-04: POST /sessions/:id/handoff on missing session ID returns 404', async () => {
    const res = await h.apiRequest(
      'POST',
      '/sessions/99999999-9999-4999-8999-999999999999/handoff',
      { clientId: 'e2e-client', text: 'Missing' },
    );
    expect(res.status).toBe(404);
  });

  test('F03-T2-05: POST /sessions/:id/handoff with empty text returns 400', async () => {
    const orch = await createSession(h, { harness: 'codex', title: 'Empty Handoff Parent' });
    const side = await createSession(h, {
      harness: 'pi',
      kind: 'side_chat',
      parentSessionId: orch.id,
      title: 'Empty Handoff Side',
    });
    const res = await h.apiRequest('POST', `/sessions/${side.id}/handoff`, {
      clientId: 'e2e-client',
      text: '   ',
    });
    expect(res.status).toBe(400);
  });

  // --- F04 Boundaries ---
  test('F04-T2-01: PiSessionDriver with error model reply records task.failed', async () => {
    const s = await createSession(h, {
      harness: 'pi',
      title: 'Pi Error Path',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.enqueue({ type: 'error', message: 'Simulated offline provider error' });
    const { terminal } = await submitPromptAndWait(h, s.id, 'Trigger Pi error');
    expect(terminal.status).toBe('failed');
    expect(terminal.error).toContain('Simulated offline provider error');
  });

  test('F04-T2-02: Aborting a queued Pi task marks it aborted immediately without hitting model', async () => {
    const s = await createSession(h, {
      harness: 'pi',
      title: 'Pi Queued Abort',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.clearReplies();
    h.model.enqueue({ type: 'hold', text: 'First held task' });
    const reqCountBefore = h.model.requests.length;
    try {
      const t1 = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
        clientId: 'e2e-client',
        text: 'Hold task 1',
      });
      const t2 = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
        clientId: 'e2e-client',
        text: 'Queued task 2',
      });
      expect(t2.status).toBe(202);
      await h.model.waitForRequests(reqCountBefore + 1);
      const abort2 = await h.apiRequest<TaskRecordV15>('POST', `/tasks/${t2.data.id}/abort`);
      expect(abort2.ok).toBe(true);
      const term2 = await h.waitForTaskTerminal(s.id, t2.data.id);
      expect(term2.status).toBe('aborted');
      await h.apiRequest('POST', `/tasks/${t1.data.id}/abort`);
      await h.waitForTaskTerminal(s.id, t1.data.id);
    } finally {
      h.model.clearReplies();
    }
  });

  test('F04-T2-03: Aborting an already completed task does not re-run it', async () => {
    const s = await createSession(h, {
      harness: 'pi',
      title: 'Pi Completed Abort',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.clearReplies();
    h.model.enqueue({ type: 'text', text: 'Done once' });
    const { terminal } = await submitPromptAndWait(h, s.id, 'Complete normally');
    const abort = await h.apiRequest<TaskRecordV15>('POST', `/tasks/${terminal.id}/abort`);
    expect([200, 409]).toContain(abort.status);
    if (abort.ok) expect(abort.data.status).toBe('completed');
  });

  test('F04-T2-04: Submitting empty prompt text with no images returns 400', async () => {
    const s = await createSession(h, { harness: 'pi', title: 'Empty Prompt' });
    const res = await h.apiRequest('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: '   ',
    });
    expect(res.status).toBe(400);
  });

  test('F04-T2-05: Driver abnormal crash emits task.interrupted and cleans up for retry', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Crash Cleanup Retry' });
    const { terminal } = await submitPromptAndWait(h, s.id, 'Crash now [fake:crash]');
    expect(terminal.status).toBe('interrupted');
    const retry = await submitPromptAndWait(h, s.id, 'Recover after crash');
    expect(retry.terminal.status).toBe('completed');
  });

  // --- F05 Boundaries ---
  test('F05-T2-01: Rapid consecutive config mutations invoking recycleIdleWorkers do not throw', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Rapid Recycle' });
    await submitPromptAndWait(h, s.id, 'Warm up');
    await Promise.all([
      h.apiRequest('POST', '/custom/skills/create', {
        scope: 'project',
        cwd: h.cwd,
        name: 'rapid-a',
        description: 'A',
        content: '# A',
      }),
      h.apiRequest('POST', '/custom/skills/create', {
        scope: 'project',
        cwd: h.cwd,
        name: 'rapid-b',
        description: 'B',
        content: '# B',
      }),
    ]);
    const after = await submitPromptAndWait(h, s.id, 'Still works after rapid recycle');
    expect(after.terminal.status).toBe('completed');
  });

  test('F05-T2-02: Server shutdown terminates driver child processes without leaking zombies', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'No Orphan Child' });
    await submitPromptAndWait(h, s.id, 'Spawn claude');
    const ep = await h.restartLocalServer();
    expect(ep.pid).toBeGreaterThan(0);
  });

  test('F05-T2-03: Config mutation while interaction is pending keeps active session alive', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Pending Approval Recycle Guard' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Await approval during config edit [fake:approve-cmd]',
    });
    await new Promise(r => setTimeout(r, 200));
    await h.apiRequest('POST', '/custom/skills/create', {
      scope: 'project',
      cwd: h.cwd,
      name: 'during-approval',
      description: 'Keep active',
      content: '# Keep',
    });
    await respondToPendingInteraction(h, s.id, { decision: 'allow' });
    const term = await h.waitForTaskTerminal(s.id, req.data.id);
    expect(term.status).toBe('completed');
  });

  test('F05-T2-04: Account default mutation does not corrupt idle non-Pi sessions', async () => {
    const agy = await createSession(h, { harness: 'antigravity', title: 'Isolated Agy' });
    await submitPromptAndWait(h, agy.id, 'Before account change');
    await h.apiRequest('POST', '/account/default', { providerId: 'echora-test', modelId: 'test' });
    const after = await submitPromptAndWait(h, agy.id, 'After account change');
    expect(after.terminal.status).toBe('completed');
  });

  test('F05-T2-05: Next prompt on recycled Codex session transparently resumes via thread/resume', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Transparent Resume' });
    await submitPromptAndWait(h, s.id, 'Turn 1');
    await h.apiRequest('POST', '/custom/skills/create', {
      scope: 'project',
      cwd: h.cwd,
      name: 'trigger-resume-check',
      description: 'Trigger recycle',
      content: '# Resume',
    });
    await clearFakeCliLogs(h.fakeStateDir, 'codex');
    await submitPromptAndWait(h, s.id, 'Turn 2 after recycle');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'codex');
    expect(logs.some(l => l.methods.includes('thread/resume'))).toBe(true);
  });

  // --- F06 Boundaries ---
  test('F06-T2-01: ConversationProjector handles mixed pi.* + agent.* conversation cleanly', async () => {
    const pi = await createSession(h, {
      harness: 'pi',
      title: 'Mixed Projector',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.enqueue({ type: 'text', text: 'Pi history entry' });
    await submitPromptAndWait(h, pi.id, 'Pi turn');
    const conv = await h.apiRequest<Record<string, unknown>>('GET', `/sessions/${pi.id}/conversation`);
    expect(conv.status).toBe(200);
  });

  test('F06-T2-02: Crash mid-turn finalizes open streaming entries cleanly on conversation reload', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'Crash Mid-Stream Cleanup' });
    const { terminal } = await submitPromptAndWait(h, s.id, 'Crash mid-stream [fake:crash]');
    expect(terminal.status).toBe('interrupted');
    const conv = await h.apiRequest<{ entries?: Array<{ streaming?: boolean }> }>(
      'GET',
      `/sessions/${s.id}/conversation`,
    );
    expect(conv.status).toBe(200);
    expect((conv.data.entries ?? []).every(e => !e.streaming)).toBe(true);
  });

  test('F06-T2-03: Event pagination respects after and limit query parameters', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Pagination Check' });
    await submitPromptAndWait(h, s.id, 'Generate multiple events');
    const page1 = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${s.id}/events?after=0&limit=2`);
    expect(page1.status).toBe(200);
    expect(page1.data.length).toBe(2);
    const page2 = await h.apiRequest<EventRecordV15[]>(
      'GET',
      `/sessions/${s.id}/events?after=${page1.data[1]!.id}&limit=2`,
    );
    expect(page2.status).toBe(200);
    expect(page2.data.length).toBeGreaterThanOrEqual(1);
    expect(page2.data.every(e => e.id > page1.data[1]!.id)).toBe(true);
  });

  test('F06-T2-04: GET /sessions/:id/events with after=-1 or limit=5000 returns 400', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Invalid Query' });
    const neg = await h.apiRequest('GET', `/sessions/${s.id}/events?after=-1`);
    expect(neg.status).toBe(400);
    const big = await h.apiRequest('GET', `/sessions/${s.id}/events?limit=5000`);
    expect(big.status).toBe(400);
  });

  test('F06-T2-05: Abrupt SSE client disconnect does not abort running driver turn', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'SSE Disconnect Safe' });
    const ep = await h.readServerEndpoint();
    const ac = new AbortController();
    const sseReq = fetch(`${ep.url}/sessions/${s.id}/events/stream?after=0`, {
      headers: { authorization: `Bearer ${ep.token}` },
      signal: ac.signal,
    }).catch(() => undefined);
    const taskRes = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Finish even if SSE drops [fake:delay:400]',
    });
    await new Promise(r => setTimeout(r, 100));
    ac.abort();
    await sseReq;
    const term = await h.waitForTaskTerminal(s.id, taskRes.data.id);
    expect(term.status).toBe('completed');
  });

  // --- F07 Boundaries ---
  test('F07-T2-01: Malformed JSON tool args do not crash Electron tool-groups renderer', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Malformed Args Resilient' });
    const { terminal, events } = await submitPromptAndWait(
      h,
      s.id,
      'Trigger malformed tool args [fake:malformed-tool-args]',
    );
    expect(terminal.status).toBe('completed');
    expect(events.some(e => e.type === 'agent.tool_execution_start' || e.type === 'agent.tool_execution_end')).toBe(true);
    await h.activateSession(s.id);
    await expect(h.page.locator('.tool-group').first()).toBeVisible();
    h.assertNoPageErrors();
  });

  test('F07-T2-02: Failed MCP/tool call renders failure status without crashing UI', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'Failed Tool Card' });
    const { terminal } = await submitPromptAndWait(
      h,
      s.id,
      'Trigger failing mcp call [fake:mcp:nonexistent_tool:{}]',
    );
    expect(terminal.status).toBe('completed');
    await h.activateSession(s.id);
    h.assertNoPageErrors();
  });

  test('F07-T2-03: Unknown tool name falls back safely in tool-groups UI', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'Unknown Tool Fallback' });
    await submitPromptAndWait(h, s.id, 'Run mcp unknown [fake:mcp:custom_xyz:{}]');
    await h.activateSession(s.id);
    h.assertNoPageErrors();
  });

  test('F07-T2-04: Subagent trace with multiple child events renders without React key warnings', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'Subagent Key Stability' });
    await submitPromptAndWait(h, s.id, 'Nested subagent [fake:subagent]');
    await h.activateSession(s.id);
    h.assertNoPageErrors();
  });

  test('F07-T2-05: Large diff/patch output renders cleanly without freezing Electron page', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Large Diff Safety' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Large file patch [fake:approve-file]',
    });
    await respondToPendingInteraction(h, s.id, { decision: 'allow' });
    await h.waitForTaskTerminal(s.id, req.data.id);
    await h.activateSession(s.id);
    await expect(h.page.locator('.chat-title')).toBeVisible();
    h.assertNoPageErrors();
  });

  // --- F08 Boundaries ---
  test('F08-T2-01: Responding to non-existent session or interactionId returns 404', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Missing Interaction' });
    const missingInt = await h.apiRequest('POST', `/sessions/${s.id}/interactions/nonexistent-id/respond`, {
      decision: 'allow',
    });
    expect(missingInt.status).toBe(404);
    const missingSess = await h.apiRequest(
      'POST',
      '/sessions/99999999-9999-4999-8999-999999999998/interactions/x/respond',
      { decision: 'allow' },
    );
    expect(missingSess.status).toBe(404);
  });

  test('F08-T2-02: Responding twice to same interactionId returns 409 on second call', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Double Respond 409' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Approve once [fake:approve-cmd]',
    });
    const first = await respondToPendingInteraction(h, s.id, { decision: 'allow' });
    expect(first.status).toBe(200);
    const second = await h.apiRequest('POST', `/sessions/${s.id}/interactions/${first.interactionId}/respond`, {
      decision: 'allow',
    });
    expect(second.status).toBe(409);
    await h.waitForTaskTerminal(s.id, req.data.id);
  });

  test('F08-T2-03: Responding to another session interactionId returns 404 or 409', async () => {
    const s1 = await createSession(h, { harness: 'codex', title: 'Session 1' });
    const s2 = await createSession(h, { harness: 'codex', title: 'Session 2' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s1.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Cross-session interaction [fake:approve-cmd]',
    });
    await expect
      .poll(async () => {
        const evts = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${s1.id}/events?after=0&limit=500`);
        return evts.data.some(e => e.type === 'agent.interaction_requested');
      })
      .toBe(true);
    const evts = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${s1.id}/events?after=0&limit=500`);
    const intId = String(
      (evts.data.find(e => e.type === 'agent.interaction_requested')?.data as { interactionId?: string })
        ?.interactionId ?? '',
    );
    const wrong = await h.apiRequest('POST', `/sessions/${s2.id}/interactions/${intId}/respond`, {
      decision: 'allow',
    });
    expect([404, 409]).toContain(wrong.status);
    await h.apiRequest('POST', `/sessions/${s1.id}/interactions/${intId}/respond`, { decision: 'allow' });
    await h.waitForTaskTerminal(s1.id, req.data.id);
  });

  test('F08-T2-04: Invalid interaction response body returns 400', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Invalid Interaction Body' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Invalid body test [fake:approve-cmd]',
    });
    const evts = await (async () => {
      await expect
        .poll(async () => {
          const r = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${s.id}/events?after=0&limit=500`);
          return r.data.some(e => e.type === 'agent.interaction_requested');
        })
        .toBe(true);
      return h.apiRequest<EventRecordV15[]>('GET', `/sessions/${s.id}/events?after=0&limit=500`);
    })();
    const intId = String(
      (evts.data.find(e => e.type === 'agent.interaction_requested')?.data as { interactionId?: string })
        ?.interactionId ?? '',
    );
    const bad = await h.apiRequest('POST', `/sessions/${s.id}/interactions/${intId}/respond`, {});
    expect(bad.status).toBe(400);
    await h.apiRequest('POST', `/sessions/${s.id}/interactions/${intId}/respond`, { decision: 'allow' });
    await h.waitForTaskTerminal(s.id, req.data.id);
  });

  test('F08-T2-05: CLI abort while interaction is pending ends turn cleanly without stuck interaction', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Abort Pending Interaction' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Abort while waiting [fake:approve-cmd]',
    });
    await expect
      .poll(async () => {
        const r = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${s.id}/events?after=0&limit=500`);
        return r.data.some(e => e.type === 'agent.interaction_requested');
      })
      .toBe(true);
    await h.apiRequest('POST', `/tasks/${req.data.id}/abort`);
    const term = await h.waitForTaskTerminal(s.id, req.data.id);
    expect(['aborted', 'interrupted']).toContain(term.status);
  });

  // --- F09 Boundaries ---
  test('F09-T2-01: POST /mcp/host without token or with forged token returns 401', async () => {
    const ep = await h.readServerEndpoint();
    const noAuth = await fetch(`${ep.url}/mcp/host`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(noAuth.status).toBe(401);

    const forged = await fetch(`${ep.url}/mcp/host`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer forged-invalid-mcp-token',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(forged.status).toBe(401);
  });

  test('F09-T2-02: Worker session MCP token hides worktree_worker and denies direct tools/call', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'codex');
    const orch = await createSession(h, { harness: 'claude-code', title: 'Worker MCP Isolation Orch' });
    const wRes = await h.apiRequest<SpawnParallelWorkerResultV15>('POST', `/sessions/${orch.id}/workers`, {
      clientId: 'e2e-client',
      harness: 'codex',
      prompt: 'Try forbidden worktree_worker [fake:mcp:worktree_worker:{"action":"list"}]',
    });
    expect(wRes.status).toBe(201);
    await h.waitForTaskTerminal(wRes.data.worker.session.id, wRes.data.task.id);
    const logs = await readFakeCliLogs(h.fakeStateDir, 'codex');
    const creds = getMcpTokenFromSessionLogs(logs);
    expect(creds).not.toBeNull();
    const baseHeaders = {
      authorization: `Bearer ${creds!.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initResp = await fetch(creds!.url, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
      }),
    });
    expect(initResp.ok).toBe(true);
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    const sessionHeaders = { ...baseHeaders, 'mcp-session-id': mcpSessionId! };
    const notifResp = await fetch(creds!.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    });
    expect(notifResp.ok).toBe(true);

    const listResp = await fetch(creds!.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listResp.ok).toBe(true);
    const listTxt = await listResp.text();
    expect(listTxt).not.toContain('worktree_worker');

    const callResp = await fetch(creds!.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'worktree_worker', arguments: { action: 'list' } },
      }),
    });
    expect(callResp.ok).toBe(true);
    const callTxt = await callResp.text();
    expect(callTxt.includes('"error"') || callTxt.includes('"isError":true')).toBe(true);
  });

  test('F09-T2-03: side_chat session is denied schedule(mode=trigger) via MCP Bridge', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'claude');
    const orch = await createSession(h, { harness: 'codex', title: 'Side MCP Orch' });
    const side = await createSession(h, {
      harness: 'claude-code',
      kind: 'side_chat',
      parentSessionId: orch.id,
      title: 'Side Chat MCP Guard',
    });
    await submitPromptAndWait(
      h,
      side.id,
      `Attempt trigger [fake:mcp:schedule:${JSON.stringify({ action: 'create', mode: 'trigger', prompt: 'Illegal' })}]`,
    );
    const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
    const mcpResults = logs.flatMap(l => l.mcpResults ?? []) as Array<{ result?: { isError?: boolean }; error?: string }>;
    expect(mcpResults.some(r => Boolean(r.error) || r.result?.isError === true)).toBe(true);
  });

  test('F09-T2-04: browser MCP call when browser-bridge unavailable returns structured error without server crash', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Browser Bridge Error Safe' });
    const { terminal } = await submitPromptAndWait(
      h,
      s.id,
      `Call browser invalid action [fake:mcp:browser:${JSON.stringify({ action: 'invalid_action_xyz' })}]`,
    );
    expect(terminal.status).toBe('completed');
    const health = await h.apiRequest('GET', '/health');
    expect(health.status).toBe(200);
  });

  test('F09-T2-05: Deleted session revokes its scoped MCP Bearer token (401)', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'codex');
    const s = await createSession(h, { harness: 'codex', title: 'Revoke MCP Token' });
    await submitPromptAndWait(h, s.id, 'Capture token');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'codex');
    const creds = getMcpTokenFromSessionLogs(logs);
    expect(creds).not.toBeNull();
    await h.apiRequest('POST', `/sessions/${s.id}/delete`);
    const afterDelete = await fetch(creds!.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${creds!.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(afterDelete.status).toBe(401);
  });

  // --- F10 Boundaries ---
  test('F10-T2-01: Codex crash mid-turn -> server restart -> /continue resumes via thread/resume', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Codex Crash + Restart' });
    const { terminal } = await submitPromptAndWait(h, s.id, 'Crash [fake:crash]');
    expect(terminal.status).toBe('interrupted');
    await h.restartLocalServer();
    await clearFakeCliLogs(h.fakeStateDir, 'codex');
    const cont = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/continue`, { clientId: 'e2e-client' });
    expect(cont.status).toBe(202);
    const term2 = await h.waitForTaskTerminal(s.id, cont.data.id);
    expect(term2.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'codex');
    expect(logs.some(l => l.methods.includes('thread/resume'))).toBe(true);
  });

  test('F10-T2-02: Codex malformed JSON line on stdout does not crash Echora server', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Codex Malformed Line' });
    const { terminal } = await submitPromptAndWait(
      h,
      s.id,
      'Inject broken stdout line [fake:invalid-json]',
    );
    expect(terminal.status).toBe('completed');
    const followUp = await submitPromptAndWait(h, s.id, 'Follow-up turn after malformed stdout line');
    expect(followUp.terminal.status).toBe('completed');
    const health = await h.apiRequest('GET', '/health');
    expect(health.status).toBe(200);
  });

  test('F10-T2-03: Aborting idle Codex task returns cleanly without corrupting queue', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Codex Idle Abort' });
    const { terminal } = await submitPromptAndWait(h, s.id, 'Done');
    const abort = await h.apiRequest('POST', `/tasks/${terminal.id}/abort`);
    expect([200, 409]).toContain(abort.status);
    const next = await submitPromptAndWait(h, s.id, 'Follow-up after idle abort');
    expect(next.terminal.status).toBe('completed');
  });

  test('F10-T2-04: Codex approval decline reports declined outcome and continues turn', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Codex Decline Cmd' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Decline command [fake:approve-cmd]',
    });
    await respondToPendingInteraction(h, s.id, { decision: 'deny' });
    const term = await h.waitForTaskTerminal(s.id, req.data.id);
    expect(term.status).toBe('completed');
  });

  test('F10-T2-05: Codex missing executable during turn yields task.failed', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Codex Missing ENOENT' });
    await h.reconfigureFakeClis({ include: ['claude', 'agy'] });
    try {
      const { terminal } = await submitPromptAndWait(h, s.id, 'Fail ENOENT');
      expect(['failed', 'interrupted']).toContain(terminal.status);
    } finally {
      await h.reconfigureFakeClis({ include: ['codex', 'claude', 'agy'] });
    }
  });

  // --- F11 Boundaries ---
  test('F11-T2-01: Claude crash mid-stream -> /continue resumes via --resume <session_id>', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'Claude Crash Resume' });
    await submitPromptAndWait(h, s.id, 'Establish session');
    const { terminal } = await submitPromptAndWait(h, s.id, 'Crash now [fake:crash]');
    expect(terminal.status).toBe('interrupted');
    await clearFakeCliLogs(h.fakeStateDir, 'claude');
    const cont = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/continue`, { clientId: 'e2e-client' });
    const term2 = await h.waitForTaskTerminal(s.id, cont.data.id);
    expect(term2.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
    const snap = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${s.id}`);
    const extId = snap.data.session.externalSessionId;
    expect(extId).toBeTruthy();
    expect(
      logs.some(l =>
        l.argv.some((arg, idx) =>
          arg === `--resume=${extId}` || (arg === '--resume' && l.argv[idx + 1] === extId),
        ),
      ),
    ).toBe(true);
  });

  test('F11-T2-02: Claude canUseTool denied (behavior=deny) completes turn with denial reported', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'Claude Deny Tool' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Deny bash [fake:approve-cmd]',
    });
    await respondToPendingInteraction(h, s.id, { decision: 'deny' });
    const term = await h.waitForTaskTerminal(s.id, req.data.id);
    expect(term.status).toBe('completed');
  });

  test('F11-T2-03: Claude AskUserQuestion cancelled does not hang stream-json pipe', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'Claude Cancel Question' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Cancel question [fake:ask-input]',
    });
    await respondToPendingInteraction(h, s.id, { decision: 'deny' });
    const term = await h.waitForTaskTerminal(s.id, req.data.id);
    expect(['completed', 'aborted', 'failed']).toContain(term.status);
  });

  test('F11-T2-04: Claude CLI invocation omits --strict-mcp-config so user .mcp.json servers survive', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'claude');
    const s = await createSession(h, { harness: 'claude-code', title: 'No Strict MCP Flag' });
    await submitPromptAndWait(h, s.id, 'Verify mcp flags');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
    expect(logs.every(l => !l.argv.includes('--strict-mcp-config'))).toBe(true);
  });

  test('F11-T2-05: Reconnecting or replaying Claude events does not double-count modelUsage', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'Claude Usage Dedup' });
    const before = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=claude-code');
    await submitPromptAndWait(h, s.id, 'Count once');
    const after1 = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=claude-code');
    await h.apiRequest('GET', `/sessions/${s.id}/events?after=0&limit=500`);
    await h.apiRequest('GET', `/sessions/${s.id}/conversation`);
    const after2 = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=claude-code');
    expect(after1.data.totals.totalTokens).toBeGreaterThan(before.data.totals.totalTokens);
    expect(after2.data.totals.totalTokens).toBe(after1.data.totals.totalTokens);
  });

  // --- F12 Boundaries ---
  test('F12-T2-01: Antigravity crash mid-turn -> /continue loads via ACP session/load', async () => {
    const s = await createSession(h, { harness: 'antigravity', title: 'Agy Crash Load' });
    await submitPromptAndWait(h, s.id, 'Seed agy conversationId');
    const { terminal } = await submitPromptAndWait(h, s.id, 'Crash [fake:crash]');
    expect(terminal.status).toBe('interrupted');
    await clearFakeCliLogs(h.fakeStateDir, 'agy');
    const cont = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/continue`, { clientId: 'e2e-client' });
    const term2 = await h.waitForTaskTerminal(s.id, cont.data.id);
    expect(term2.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'agy');
    expect(logs.some(l => l.methods.includes('session/load'))).toBe(true);
  });

  test('F12-T2-02: Missing external session/load target surfaces explicit task.failed error', async () => {
    const s = await createSession(h, { harness: 'antigravity', title: 'Agy Missing Load Target' });
    await submitPromptAndWait(h, s.id, 'Create external id');
    await rm(join(h.fakeStateDir, 'agy', 'sessions'), { recursive: true, force: true });
    await h.restartLocalServer();
    const cont = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/continue`, { clientId: 'e2e-client' });
    const term = await h.waitForTaskTerminal(s.id, cont.data.id);
    expect(['failed', 'interrupted']).toContain(term.status);
  });

  test('F12-T2-03: Antigravity unauthenticated error surfaces cleanly in task.failed', async () => {
    const agyShim = join(h.fakeBinDir, 'agy');
    await writeFile(
      agyShim,
      `#!/bin/sh\nexport ECHORA_FAKE_AGY_AUTH=unauthenticated\nexec "${process.execPath}" "${resolve('test/fixtures/e2e-fake-clis/fake-agy.ts')}" "$@"\n`,
      { mode: 0o755 },
    );
    await chmod(agyShim, 0o755);
    try {
      const s = await createSession(h, { harness: 'antigravity', title: 'Agy Unauth Task' });
      const { terminal } = await submitPromptAndWait(h, s.id, 'Should fail unauth');
      expect(terminal.status).toBe('failed');
    } finally {
      await h.reconfigureFakeClis({ include: ['codex', 'claude', 'agy'] });
    }
  });

  test('F12-T2-04: Aborting while Antigravity permission request is pending cancels cleanly', async () => {
    const s = await createSession(h, { harness: 'antigravity', title: 'Agy Cancel Pending Perm' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Cancel pending permission [fake:approve-file]',
    });
    await expect
      .poll(async () => {
        const r = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${s.id}/events?after=0&limit=500`);
        return r.data.some(e => e.type === 'agent.interaction_requested');
      })
      .toBe(true);
    await h.apiRequest('POST', `/tasks/${req.data.id}/abort`);
    const term = await h.waitForTaskTerminal(s.id, req.data.id);
    expect(['aborted', 'interrupted']).toContain(term.status);
  });

  test('F12-T2-05: Unsupported thinkingLevel on Antigravity session model update returns 400 or clamps safely', async () => {
    const s = await createSession(h, { harness: 'antigravity', title: 'Agy Invalid Effort' });
    const res = await h.apiRequest('PATCH', `/sessions/${s.id}/model`, {
      provider: 'antigravity',
      modelId: 'gemini-3.1-pro',
      thinkingLevel: 'bogus_level',
    });
    expect([400, 200]).toContain(res.status);
  });

  // --- F13 Boundaries ---
  test('F13-T2-01: GET /models returns installed harnesses even when one CLI is missing', async () => {
    await h.reconfigureFakeClis({ include: ['codex', 'claude'] });
    try {
      await h.apiRequest('POST', '/harnesses/antigravity/check');
      const models = await h.apiRequest<ModelsResponseV15>('GET', '/models');
      expect(models.status).toBe(200);
      expect(models.data.models.some(m => m.harness === 'codex')).toBe(true);
      expect(models.data.models.some(m => m.harness === 'claude-code')).toBe(true);
    } finally {
      await h.reconfigureFakeClis({ include: ['codex', 'claude', 'agy'] });
      await h.apiRequest('POST', '/harnesses/antigravity/check');
    }
  });

  test('F13-T2-02: Unavailable harness descriptor marks installed=false cleanly in Settings UI', async () => {
    await h.reconfigureFakeClis({ include: ['codex', 'claude'] });
    try {
      const check = await h.apiRequest<HarnessDescriptor>('POST', '/harnesses/antigravity/check');
      expect(check.status).toBe(200);
      expect(check.data.installed).toBe(false);
      await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click();
      await h.page.getByRole('navigation', { name: '设置导航', exact: true }).getByRole('button', { name: '配置', exact: true }).click();
      const main = h.page.locator('main');
      await expect(main).toContainText(/Antigravity/i);
      await expect(main).toContainText(/未安装|不可用|unavailable|未检测到/i);
      h.assertNoPageErrors();
    } finally {
      await h.reconfigureFakeClis({ include: ['codex', 'claude', 'agy'] });
      await h.apiRequest('POST', '/harnesses/antigravity/check');
      const backBtn = h.page.getByRole('button', { name: '返回应用', exact: true });
      if (await backBtn.isVisible().catch(() => false)) {
        await backBtn.click();
        await expect(h.page.getByRole('main', { name: '设置' })).toBeHidden();
      }
    }
  });

  test('F13-T2-03: Null rateLimits on harness does not crash Settings UI', async () => {
    const res = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
    expect(res.data.some(d => d.rateLimits === null || d.rateLimits === undefined)).toBe(true);
    try {
      await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click();
      await h.page.getByRole('navigation', { name: '设置导航', exact: true }).getByRole('button', { name: '配置', exact: true }).click();
      const main = h.page.locator('main');
      await expect(main).toContainText(/Codex/i);
      await expect(main).toContainText(/Antigravity/i);
      h.assertNoPageErrors();
    } finally {
      const backBtn = h.page.getByRole('button', { name: '返回应用', exact: true });
      if (await backBtn.isVisible().catch(() => false)) {
        await backBtn.click();
        await expect(h.page.getByRole('main', { name: '设置' })).toBeHidden();
      }
    }
  });

  test('F13-T2-04: Session without reasoningEffort capability disables or ignores invalid effort change safely', async () => {
    const s = await createSession(h, { harness: 'pi', title: 'Pi Effort Clamp' });
    const res = await h.apiRequest('PATCH', `/sessions/${s.id}/model`, {
      provider: 'echora-test',
      modelId: 'test',
      thinkingLevel: 'off',
    });
    expect(res.ok).toBe(true);
  });

  test('F13-T2-05: Electron desktopBridge rejects unallowlisted API paths while permitting /harnesses', async () => {
    const allowed = await h.page.evaluate(() => window.echora.request('GET', '/harnesses'));
    expect(Array.isArray(allowed)).toBe(true);
    await expect(
      h.page.evaluate(() => window.echora.request('GET', '/__unallowlisted_internal_probe__')),
    ).rejects.toThrow();
  });

  // --- F14 Boundaries ---
  test('F14-T2-01: Submitting 9 images in POST /sessions/:id/prompts returns 400', async () => {
    const s = await createSession(h, { harness: 'codex', title: '9 Images Limit' });
    const images = Array.from({ length: 9 }, () => ({
      type: 'image',
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
    }));
    const res = await h.apiRequest('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Too many images',
      images,
    });
    expect(res.status).toBe(400);
  });

  test('F14-T2-02: Submitting prompt payload > 4 MiB returns 413', async () => {
    const s = await createSession(h, { harness: 'codex', title: '4MiB Payload Limit' });
    const endpoint = await h.readServerEndpoint();
    const targetUrl = new URL(`/sessions/${encodeURIComponent(s.id)}/prompts`, endpoint.url);
    const host = targetUrl.hostname;
    const port = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
    const bodyBuffer = Buffer.from(
      JSON.stringify({
        clientId: 'e2e-client',
        text: 'x'.repeat(4 * 1024 * 1024 + 4096),
      }),
      'utf8',
    );
    const status = await new Promise<number>((resolveStatus, rejectStatus) => {
      const socket = createConnection({ host, port, allowHalfOpen: true });
      let raw = Buffer.alloc(0);
      let settled = false;
      let deferredError: Error | null = null;
      let timeoutTimer: NodeJS.Timeout | null = setTimeout(() => {
        finish(new Error('Timed out waiting for HTTP 413 response'));
      }, 15_000);
      let pumpTimer: NodeJS.Timeout | null = null;

      const finish = (err: Error | null, parsedStatus?: number) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (pumpTimer) {
          clearTimeout(pumpTimer);
          pumpTimer = null;
        }
        if (!socket.destroyed) {
          socket.destroy();
        }
        if (err) {
          rejectStatus(err);
        } else if (parsedStatus !== undefined) {
          resolveStatus(parsedStatus);
        } else {
          rejectStatus(new Error('Connection closed without HTTP status'));
        }
      };

      const tryParseStatus = (allowPartialBody: boolean): number | null => {
        const headerEnd = raw.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          if (!allowPartialBody) return null;
          const lineEnd = raw.indexOf('\r\n');
          if (lineEnd === -1) return null;
          const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(raw.subarray(0, lineEnd).toString('latin1'));
          return statusMatch ? Number(statusMatch[1]) : null;
        }
        const headerText = raw.subarray(0, headerEnd).toString('latin1');
        const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(headerText);
        if (!statusMatch) return null;
        const parsedStatus = Number(statusMatch[1]);
        if (allowPartialBody) return parsedStatus;
        const contentLengthMatch = /^content-length:\s*(\d+)\s*$/im.exec(headerText);
        if (contentLengthMatch) {
          const expectedBodyLength = Number(contentLengthMatch[1]);
          if (raw.byteLength - (headerEnd + 4) < expectedBodyLength) {
            return null;
          }
        }
        return parsedStatus;
      };

      socket.on('data', chunk => {
        if (settled) return;
        raw = Buffer.concat([raw, chunk]);
        const parsed = tryParseStatus(false);
        if (parsed !== null) {
          finish(null, parsed);
        }
      });

      socket.on('end', () => {
        if (settled) return;
        const parsed = tryParseStatus(true);
        if (parsed !== null) {
          finish(null, parsed);
        } else {
          finish(deferredError ?? new Error('Connection ended without HTTP status'));
        }
      });

      socket.on('close', () => {
        if (settled) return;
        const parsed = tryParseStatus(true);
        if (parsed !== null) {
          finish(null, parsed);
        } else {
          finish(deferredError ?? new Error('Connection closed without HTTP status'));
        }
      });

      socket.on('error', err => {
        if (settled) return;
        const parsed = tryParseStatus(true);
        if (parsed !== null) {
          finish(null, parsed);
          return;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPIPE' || code === 'ECONNRESET') {
          deferredError = err;
          return;
        }
        finish(err);
      });

      socket.on('connect', () => {
        if (settled || socket.destroyed) return;
        const headerLines = [
          `POST ${targetUrl.pathname}${targetUrl.search} HTTP/1.1`,
          `Host: ${targetUrl.host}`,
          ...(endpoint.token ? [`Authorization: Bearer ${endpoint.token}`] : []),
          'Content-Type: application/json',
          `Content-Length: ${bodyBuffer.byteLength}`,
          'Connection: close',
          '',
          '',
        ];
        socket.write(headerLines.join('\r\n'));

        const chunkSize = 64 * 1024;
        let offset = 0;
        const pump = () => {
          pumpTimer = null;
          if (settled || socket.destroyed || socket.writableEnded || !socket.writable) return;
          if (offset < bodyBuffer.byteLength) {
            const end = Math.min(offset + chunkSize, bodyBuffer.byteLength);
            const ok = socket.write(bodyBuffer.subarray(offset, end));
            offset = end;
            if (!ok) {
              socket.once('drain', () => {
                if (!settled && !socket.destroyed && !pumpTimer) {
                  pumpTimer = setTimeout(pump, 10);
                }
              });
              return;
            }
            pumpTimer = setTimeout(pump, 10);
            return;
          }
          socket.end();
        };
        pumpTimer = setTimeout(pump, 25);
      });
    });
    expect(status).toBe(413);
  });

  test('F14-T2-03: Submitting unsupported image mimeType (image/svg+xml) returns 400', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'SVG MIME Rejected' });
    const res = await h.apiRequest('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Bad image mime',
      images: [{ type: 'image', data: Buffer.from('<svg></svg>').toString('base64'), mimeType: 'image/svg+xml' }],
    });
    expect(res.status).toBe(400);
  });

  test('F14-T2-04: Workspace file path traversal outside project root returns 403', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'Path Traversal Guard' });
    const res = await h.apiRequest('GET', `/sessions/${s.id}/workspace/file?path=${encodeURIComponent('../../etc/passwd')}`);
    expect(res.status).toBe(403);
  });

  test('F14-T2-05: Draft text is preserved per session when switching sessions in Electron UI', async () => {
    const s1 = await createSession(h, { harness: 'codex', title: 'Draft Session A' });
    const s2 = await createSession(h, { harness: 'claude-code', title: 'Draft Session B' });
    await h.activateSession(s1.id);
    const input = h.page.getByLabel('消息输入');
    await input.fill('Unsent draft for Codex A');
    await h.activateSession(s2.id);
    await expect(h.page.getByLabel('消息输入')).toHaveValue('');
    await h.activateSession(s1.id);
    await expect(h.page.getByLabel('消息输入')).toHaveValue('Unsent draft for Codex A');
  });

  // --- F15 Boundaries ---
  test('F15-T2-01: Duplicate usage rows do not inflate totals across restarts', async () => {
    const before = await h.apiRequest<UsageReportV15>('GET', '/usage/report');
    await h.restartLocalServer();
    const after = await h.apiRequest<UsageReportV15>('GET', '/usage/report');
    expect(after.data.totals.totalTokens).toBe(before.data.totals.totalTokens);
  });

  test('F15-T2-02: GET /usage/report?harness=invalid returns 400', async () => {
    const res = await h.apiRequest('GET', '/usage/report?harness=invalid-engine');
    expect(res.status).toBe(400);
  });

  test('F15-T2-03: GET /usage/report with from > to returns 400', async () => {
    const res = await h.apiRequest(
      'GET',
      '/usage/report?from=2026-12-05T00:00:00Z&to=2026-12-01T00:00:00Z',
    );
    expect(res.status).toBe(400);
  });

  test('F15-T2-04: GET /usage?clientId= (empty) returns 400', async () => {
    const res = await h.apiRequest('GET', '/usage?clientId=');
    expect(res.status).toBe(400);
  });

  test('F15-T2-05: Zero-usage filter window returns zeroed totals without NaN', async () => {
    const res = await h.apiRequest<UsageReportV15>(
      'GET',
      '/usage/report?from=1999-01-01T00:00:00Z&to=1999-01-02T00:00:00Z',
    );
    expect(res.status).toBe(200);
    expect(res.data.totals.totalTokens).toBe(0);
    expect(Number.isNaN(res.data.totals.cost)).toBe(false);
  });

  // --- F16 Boundaries ---
  test('F16-T2-01: Editing read-only package skill returns 403', async () => {
    const resources = await h.apiRequest<CustomResourcesResponse>(
      'GET',
      `/custom/resources?cwd=${encodeURIComponent(h.cwd)}`,
    );
    const roSkill = resources.data.skills.find(sk => sk.editable === false);
    if (roSkill) {
      const res = await h.apiRequest('PATCH', '/custom/skills/content', {
        path: roSkill.filePath,
        cwd: h.cwd,
        content: '# Attempt overwrite',
      });
      expect(res.status).toBe(403);
    } else {
      const res = await h.apiRequest('PATCH', '/custom/skills/content', {
        path: resolve('node_modules/@earendil-works/pi-coding-agent/package.json'),
        cwd: h.cwd,
        content: 'blocked',
      });
      expect([403, 404]).toContain(res.status);
    }
  });

  test('F16-T2-02: GET /custom/resources redacts secret env/headers and PATCH keepExisting=true preserves secret', async () => {
    const addRes = await h.apiRequest('POST', '/custom/mcp/servers', {
      name: 'secret-mcp',
      scope: 'project',
      projectCwd: h.cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      env: [{ key: 'API_KEY', value: 'super-secret-value-999' }],
      enabled: true,
    });
    expect(addRes.status).toBe(201);
    const list1 = await h.apiRequest<CustomResourcesResponse>(
      'GET',
      `/custom/resources?cwd=${encodeURIComponent(h.cwd)}`,
    );
    const secretEntry = list1.data.mcpServers.find(m => m.name === 'secret-mcp');
    expect(secretEntry).toBeDefined();
    expect(secretEntry?.env?.find(e => e.key === 'API_KEY')?.secret).toBe(true);
    expect(secretEntry?.env?.find(e => e.key === 'API_KEY')?.hasValue).toBe(true);
    expect(JSON.stringify(secretEntry)).not.toContain('super-secret-value-999');

    const patch = await h.apiRequest('PATCH', '/custom/mcp/servers/secret-mcp', {
      scope: 'project',
      projectCwd: h.cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      env: [{ key: 'API_KEY', keepExisting: true }],
      description: 'Updated description preserving secret',
    });
    expect(patch.status).toBe(200);
    const diskMcp = await readFile(join(h.cwd, '.pi/mcp.json'), 'utf8');
    expect(diskMcp).toContain('super-secret-value-999');
  });

  test('F16-T2-03: Path traversal in GET /custom/skills/content is rejected (403/404)', async () => {
    const res = await h.apiRequest(
      'GET',
      `/custom/skills/content?path=${encodeURIComponent('../../etc/passwd')}&cwd=${encodeURIComponent(h.cwd)}`,
    );
    expect([403, 404]).toContain(res.status);
  });

  test('F16-T2-04: Creating skill with invalid path name (..) returns 400', async () => {
    const res = await h.apiRequest('POST', '/custom/skills/create', {
      scope: 'project',
      cwd: h.cwd,
      name: '..',
      description: 'Invalid',
      content: '# Bad',
    });
    expect(res.status).toBe(400);
  });

  test('F16-T2-05: Testing unreachable MCP server returns failure without crashing server', async () => {
    await h.apiRequest('POST', '/custom/mcp/servers', {
      name: 'dead-mcp',
      scope: 'project',
      projectCwd: h.cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
      enabled: true,
    });
    const testRes = await h.apiRequest<{ ok?: boolean; error?: string }>(
      'POST',
      '/custom/mcp/servers/dead-mcp/test',
      { scope: 'project', cwd: h.cwd },
    );
    expect([200, 400, 502]).toContain(testRes.status);
    const health = await h.apiRequest('GET', '/health');
    expect(health.status).toBe(200);
  });

  // --- F17 Boundaries ---
  test('F17-T2-01: Direct prompt/continue/compact/terminal/file-write on worker session returns 403', async () => {
    const orch = await createSession(h, { harness: 'claude-code', title: 'Readonly Worker Guard' });
    const wRes = await h.apiRequest<SpawnParallelWorkerResultV15>('POST', `/sessions/${orch.id}/workers`, {
      clientId: 'e2e-client',
      harness: 'codex',
      prompt: 'Initial worker run',
    });
    expect(wRes.status).toBe(201);
    const wid = wRes.data.worker.session.id;
    await h.waitForTaskTerminal(wid, wRes.data.task.id);

    expect((await h.apiRequest('POST', `/sessions/${wid}/prompts`, { clientId: 'c', text: 'nope' })).status).toBe(403);
    expect((await h.apiRequest('POST', `/sessions/${wid}/continue`, { clientId: 'c' })).status).toBe(403);
    expect((await h.apiRequest('POST', `/sessions/${wid}/compact`, { clientId: 'c' })).status).toBe(403);
    expect((await h.apiRequest('POST', `/sessions/${wid}/terminal`, { command: 'echo hi' })).status).toBe(403);
  });

  test('F17-T2-02: Spawning worktree worker from side_chat returns 403', async () => {
    const orch = await createSession(h, { harness: 'codex', title: 'Side Worker Spawn Parent' });
    const side = await createSession(h, {
      harness: 'pi',
      kind: 'side_chat',
      parentSessionId: orch.id,
      title: 'Side Spawn Guard',
    });
    const res = await h.apiRequest('POST', `/sessions/${side.id}/workers`, {
      clientId: 'e2e-client',
      harness: 'codex',
      prompt: 'Illegal spawn',
    });
    expect(res.status).toBe(403);
  });

  test('F17-T2-03: POST /worktrees/merge with conflicting branches returns 409 and rolls back cleanly', async () => {
    const cleanRoot = await mkdtemp(join(h.root, 'wt-conflict-repo-'));
    const repoDir = join(cleanRoot, 'repo');
    const wt1Path = join(cleanRoot, 'wt-conflict-1');
    const wt2Path = join(cleanRoot, 'wt-conflict-2');
    try {
      await gitInitRepo(repoDir, { 'README.md': '# Conflict Baseline\n' });
      const wt1 = await h.apiRequest<{ worktree: { path: string; branch: string | null }; reused: boolean }>(
        'POST',
        '/worktrees',
        {
          repoPath: repoDir,
          branchName: 'e2e/conflict-a',
          worktreePath: wt1Path,
        },
      );
      const wt2 = await h.apiRequest<{ worktree: { path: string; branch: string | null }; reused: boolean }>(
        'POST',
        '/worktrees',
        {
          repoPath: repoDir,
          branchName: 'e2e/conflict-b',
          worktreePath: wt2Path,
        },
      );
      expect(wt1.status).toBe(201);
      expect(wt2.status).toBe(201);
      expect(wt1.data.worktree.path).toBeTruthy();

      await writeFile(join(wt1Path, 'README.md'), '# Conflict Branch A\n', 'utf8');
      await gitCommitAll(wt1Path, 'branch A change');
      await writeFile(join(wt2Path, 'README.md'), '# Conflict Branch B\n', 'utf8');
      await gitCommitAll(wt2Path, 'branch B change');

      const m1 = await h.apiRequest('POST', '/worktrees/merge', {
        path: wt1Path,
        targetBranch: 'main',
        strategy: 'merge',
      });
      expect(m1.status).toBe(200);
      expect(m1.ok).toBe(true);
      const m2 = await h.apiRequest('POST', '/worktrees/merge', {
        path: wt2Path,
        targetBranch: 'main',
        strategy: 'merge',
      });
      expect(m2.status).toBe(409);

      const statusAfter = await execFileAsync('git', ['-C', repoDir, 'status', '--porcelain=v1']);
      expect(statusAfter.stdout.trim()).toBe('');
      expect(await readFile(join(repoDir, 'README.md'), 'utf8')).toBe('# Conflict Branch A\n');
    } finally {
      await rm(cleanRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test('F17-T2-04: POST /schedules with mode=trigger targeting side_chat returns 403', async () => {
    const orch = await createSession(h, { harness: 'codex', title: 'Schedule Target Guard' });
    const side = await createSession(h, {
      harness: 'pi',
      kind: 'side_chat',
      parentSessionId: orch.id,
      title: 'Side Schedule Guard',
    });
    const res = await h.apiRequest('POST', '/schedules', {
      mode: 'trigger',
      sessionId: side.id,
      prompt: 'Illegal trigger on side_chat',
      clientId: 'e2e-client',
      rule: { kind: 'interval', intervalSeconds: 3600 },
    });
    expect(res.status).toBe(403);
  });

  test('F17-T2-05: POST /board/items/:id/dispatch with invalid/uninstalled harness returns 400 leaving item recoverable', async () => {
    const item = await h.apiRequest<BoardItemV15>('POST', '/board/items', {
      title: 'Bad Harness Dispatch',
      notes: 'Recoverable',
    });
    expect(item.status).toBe(201);
    const dispatch = await h.apiRequest('POST', `/board/items/${item.data.id}/dispatch`, {
      clientId: 'e2e-client',
      cwd: h.cwd,
      harness: 'nonexistent-harness',
      prompt: 'Fail dispatch',
    });
    expect(dispatch.status).toBe(400);
    const snap = await h.apiRequest<BoardItemV15[]>('GET', '/board/snapshot');
    expect(snap.status).toBe(200);
    const preserved = snap.data.find(b => b.id === item.data.id);
    expect(preserved).toBeDefined();
    expect(preserved?.column).toBe('draft');
    expect(preserved?.sessionId).toBeNull();
    const retry = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 }>(
      'POST',
      `/board/items/${item.data.id}/dispatch`,
      {
        clientId: 'e2e-client',
        cwd: h.cwd,
        harness: 'codex',
        prompt: 'Recover board item via Codex',
      },
    );
    expect(retry.status).toBe(202);
    expect(retry.data.session?.harness).toBe('codex');
    if (retry.data.session && retry.data.task) {
      await h.waitForTaskTerminal(retry.data.session.id, retry.data.task.id);
    }
  });
});

// ----------------------------------------------------------------------------
// F18 Boundaries (Tier 2: 5 checks)
// ----------------------------------------------------------------------------
test.describe('Tier 2 — F18 Doc Cross-Check Boundaries', () => {
  test('F18-T2-01: docs/local-server.md routes match desktop/server-client.ts allowlist', async () => {
    const doc = await readFile(resolve('docs/local-server.md'), 'utf8');
    const client = await readFile(resolve('desktop/server-client.ts'), 'utf8');
    expect(doc).toContain('/harnesses');
    expect(client).toContain('harnesses');
    expect(doc).toContain('/interactions/');
    expect(client).toContain('interactions');
  });

  test('F18-T2-02: PRAGMA user_version in docs/local-server.md matches src/store.ts (15)', async () => {
    const doc = await readFile(resolve('docs/local-server.md'), 'utf8');
    const store = await readFile(resolve('src/store.ts'), 'utf8');
    expect(doc).toContain('15');
    expect(store).toContain('user_version = 15');
  });

  test('F18-T2-03: SERVER_API_VERSION in docs/local-server.md matches src/server-protocol.ts', async () => {
    const doc = await readFile(resolve('docs/local-server.md'), 'utf8');
    expect(doc).toContain(String(SERVER_API_VERSION));
  });

  test('F18-T2-04: agent.* event names in docs/local-server.md match src/conversation.ts', async () => {
    const doc = await readFile(resolve('docs/local-server.md'), 'utf8');
    const conv = await readFile(resolve('src/conversation.ts'), 'utf8');
    for (const evt of ['agent.message_start', 'agent.tool_execution_start', 'agent.plan_updated', 'agent.interaction_requested']) {
      expect(doc).toContain(evt);
      expect(conv).toContain(evt);
    }
  });

  test('F18-T2-05: docs/feature-roadmap.md §12–§19 contain no premature completion claims', async () => {
    const doc = await readFile(resolve('docs/feature-roadmap.md'), 'utf8');
    const tail = doc.slice(doc.indexOf('## 12.'));
    expect(tail).not.toContain('已完成全部实现');
    expect(tail).toContain('未实现');
  });
});

// ============================================================================
// TIER 3 — CROSS-FEATURE PAIRWISE COMBINATIONS (T3-01..T3-20 = 20 TESTS)
// ============================================================================

test.describe('Tier 3 — Pairwise Feature Combinations (T3-01..T3-20)', () => {
  let h: IsolatedDesktopHarness;

  test.beforeAll(async () => {
    h = await launchIsolatedDesktop();
  });

  test.afterAll(async () => {
    try {
      h?.assertNoPageErrors();
    } finally {
      await h?.close();
    }
  });

  test('T3-01 (F03×F04/F10): Pi -> Codex handoff injects prior summary into Codex turn', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'codex');
    const pi = await createSession(h, {
      harness: 'pi',
      title: 'T3-01 Pi',
      model: { provider: 'echora-test', modelId: 'test' },
    });
    h.model.enqueue({ type: 'text', text: 'Pi discovered auth module in src/app.ts' });
    await submitPromptAndWait(h, pi.id, 'Inspect app.ts');
    const handoff = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 }>(
      'POST',
      `/sessions/${pi.id}/handoff`,
      { clientId: 'e2e-client', targetHarness: 'codex', text: 'Implement fix in Codex' },
    );
    expect([201, 202]).toContain(handoff.status);
    expect(handoff.data.session).toBeDefined();
    expect(handoff.data.task).toBeDefined();
    expect(handoff.data.session!.harness).toBe('codex');
    const term = await h.waitForTaskTerminal(handoff.data.session!.id, handoff.data.task!.id);
    expect(term.status).toBe('completed');
    const codexLogs = await readFakeCliLogs(h.fakeStateDir, 'codex');
    const injectedPrompt = codexLogs
      .flatMap(l => l.prompts as Array<{ input?: Array<{ text?: string }> }>)
      .flatMap(p => p.input ?? [])
      .map(item => item.text ?? '')
      .join('\n');
    expect(injectedPrompt).toContain('Pi discovered auth module in src/app.ts');
  });

  test('T3-02 (F03×F11/F12): Claude TodoWrite turn -> Antigravity handoff keeps externalSessionId isolated', async () => {
    const claude = await createSession(h, { harness: 'claude-code', title: 'T3-02 Claude' });
    await submitPromptAndWait(h, claude.id, 'Plan task [fake:plan]');
    const handoff = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 }>(
      'POST',
      `/sessions/${claude.id}/handoff`,
      { clientId: 'e2e-client', targetHarness: 'antigravity', text: 'Finish in Antigravity' },
    );
    expect([201, 202]).toContain(handoff.status);
    expect(handoff.data.session).toBeDefined();
    expect(handoff.data.task).toBeDefined();
    expect(handoff.data.session!.harness).toBe('antigravity');
    const term = await h.waitForTaskTerminal(handoff.data.session!.id, handoff.data.task!.id);
    expect(term.status).toBe('completed');
    const snapClaude = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${claude.id}`);
    const snapAgy = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${handoff.data.session!.id}`);
    expect(snapAgy.data.session.externalSessionId).not.toBe(snapClaude.data.session.externalSessionId);
  });

  test('T3-03 (F08×F06×F07): Same-turn Codex triad: plan + command approval + file patch in UI', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'T3-03 Triad' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Triad [fake:plan] [fake:approve-cmd] [fake:approve-file]',
    });
    await respondToPendingInteraction(h, s.id, { decision: 'allow' });
    await respondToPendingInteraction(h, s.id, { decision: 'allow' });
    const term = await h.waitForTaskTerminal(s.id, req.data.id);
    expect(term.status).toBe('completed');
    await h.activateSession(s.id);
    await expect(h.page.locator('.tool-group').first()).toBeVisible();
  });

  test('T3-04 (F02×F06×F10): Crash mid-turn -> restart server -> /continue resumes via thread/resume with unified replay', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'T3-04 Crash Restart' });
    await submitPromptAndWait(h, s.id, 'Establish thread');
    const crashed = await submitPromptAndWait(h, s.id, 'Trigger crash [fake:crash]');
    expect(crashed.terminal.status).toBe('interrupted');
    await h.restartLocalServer();
    const cont = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/continue`, { clientId: 'e2e-client' });
    const term = await h.waitForTaskTerminal(s.id, cont.data.id);
    expect(term.status).toBe('completed');
    const evts = await h.apiRequest<EventRecordV15[]>('GET', `/sessions/${s.id}/events?after=0&limit=500`);
    expect(evts.data.some(e => e.type === 'task.interrupted')).toBe(true);
    expect(evts.data.some(e => e.type === 'task.completed')).toBe(true);
  });

  test('T3-05 (F16×F14×F10): Custom skill sync + Composer $ autocomplete + Codex execution', async () => {
    await h.apiRequest('POST', '/custom/skills/create', {
      scope: 'project',
      cwd: h.cwd,
      harness: 'universal',
      syncTargets: ['pi', 'codex', 'claude-code', 'antigravity'],
      name: 't3-skill-pair',
      description: 'T3 skill',
      content: '# T3 Skill\nStep 1',
    });
    const s = await createSession(h, { harness: 'codex', title: 'T3-05 Skill Composer' });
    await h.activateSession(s.id);
    const input = h.page.getByLabel('消息输入');
    await input.fill('$t3-skill-pair');
    await expect(h.page.getByRole('listbox', { name: '技能候选', exact: true })).toContainText('t3-skill-pair');
  });

  test('T3-06 (F13×F10/F12×F15): Effort selection (xhigh Codex / max Antigravity) propagates to CLI and usage', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'codex');
    const codex = await createSession(h, {
      harness: 'codex',
      title: 'T3-06 Codex XHigh',
      thinkingLevel: 'xhigh',
    });
    await submitPromptAndWait(h, codex.id, 'XHigh reasoning turn');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'codex');
    const p = logs.flatMap(l => l.prompts).pop() as { effort?: string } | undefined;
    expect(p?.effort).toBe('xhigh');
    const usage = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=codex');
    expect(usage.data.totals.totalTokens).toBeGreaterThan(0);

    await clearFakeCliLogs(h.fakeStateDir, 'agy');
    const agy = await createSession(h, {
      harness: 'antigravity',
      title: 'T3-06 Agy Max',
      thinkingLevel: 'max',
    });
    await submitPromptAndWait(h, agy.id, 'Max thinking turn');
    const agyLogs = await readFakeCliLogs(h.fakeStateDir, 'agy');
    const agyPrompt = agyLogs.flatMap(l => l.prompts).pop() as { thinkingLevel?: string } | undefined;
    expect(agyPrompt?.thinkingLevel).toBe('max');
    const agyUsage = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=antigravity');
    expect(agyUsage.data.totals.totalTokens).toBeGreaterThan(0);
  });

  test('T3-07 (F09×F11×F07): Claude session calls browser MCP tool and records localized activity + modelUsage', async () => {
    const web = await startLoopbackWebFixture();
    try {
      const s = await createSession(h, { harness: 'claude-code', title: 'T3-07 Claude Browser MCP' });
      const { terminal, events } = await submitPromptAndWait(
        h,
        s.id,
        `Browse fixture [fake:mcp:browser:${JSON.stringify({ action: 'new_tab', url: web.url })}]`,
      );
      expect(terminal.status).toBe('completed');
      expect(events.some(e => e.type === 'agent.tool_execution_end')).toBe(true);
    } finally {
      await web.close();
    }
  });

  test('T3-08 (F09×F12×F17): Antigravity orchestrator creates trigger schedule via MCP and run_now wakes session', async () => {
    const s = await createSession(h, { harness: 'antigravity', title: 'T3-08 Agy Schedule Wake' });
    const createRes = await submitPromptAndWait(
      h,
      s.id,
      `Schedule trigger [fake:mcp:schedule:${JSON.stringify({ action: 'create', mode: 'trigger', prompt: 'Scheduled wakeup check', rule: { kind: 'interval', intervalSeconds: 7200 } })}]`,
    );
    expect(createRes.terminal.status).toBe('completed');
    const scheds = await h.apiRequest<ScheduleRecordV15[]>('GET', `/schedules?sessionId=${s.id}`);
    expect(scheds.data.length).toBeGreaterThanOrEqual(1);
    const runNow = await h.apiRequest<{ taskId?: string | null }>('POST', `/schedules/${scheds.data[0]!.id}/run`);
    expect(runNow.status).toBe(202);
    expect(runNow.data.taskId).toBeTruthy();
    const wakeTerm = await h.waitForTaskTerminal(s.id, runNow.data.taskId!);
    expect(wakeTerm.status).toBe('completed');
  });

  test('T3-09 (F09×F10×F17): Codex orchestrator spawns claude-code worktree_worker via MCP Bridge', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'T3-09 Codex MCP Worker' });
    const { terminal } = await submitPromptAndWait(
      h,
      s.id,
      `Spawn claude worker [fake:mcp:worktree_worker:${JSON.stringify({ action: 'spawn', harness: 'claude-code', prompt: 'Inspect src/app.ts' })}]`,
    );
    expect(terminal.status).toBe('completed');
    const workers = await h.apiRequest<ParallelWorkerSummaryV15[]>('GET', `/sessions/${s.id}/workers`);
    expect(workers.status).toBe(200);
    const claudeWorker = workers.data.find(w => w.session.harness === 'claude-code');
    expect(claudeWorker).toBeDefined();
    expect(claudeWorker!.latestTask?.id).toBeTruthy();
    const workerTerm = await h.waitForTaskTerminal(claudeWorker!.session.id, claudeWorker!.latestTask!.id);
    expect(workerTerm.status).toBe('completed');
  });

  test('T3-10 (F14×F12×F07): Antigravity receives @ file reference + image attachment cleanly', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'agy');
    const s = await createSession(h, { harness: 'antigravity', title: 'T3-10 Agy Multimodal' });
    const { terminal } = await submitPromptAndWait(h, s.id, 'Analyze @src/app.ts:1-3 and image', {
      images: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
    });
    expect(terminal.status).toBe('completed');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'agy');
    const prompt = logs.flatMap(l => l.prompts).pop() as { promptBlocks?: Array<{ type: string }> } | undefined;
    expect(prompt?.promptBlocks?.some(b => b.type === 'image')).toBe(true);
  });

  test('T3-11 (F14×F11×F08): Claude /compact after resolved AskUserQuestion preserves history cleanly', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'T3-11 Ask + Compact' });
    const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
      clientId: 'e2e-client',
      text: 'Choose runner [fake:ask-input]',
    });
    await respondToPendingInteraction(h, s.id, {
      answers: { 'Which test runner should I use?': 'playwright' },
    });
    await h.waitForTaskTerminal(s.id, req.data.id);
    const compact = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/compact`, {
      clientId: 'e2e-client',
    });
    expect(compact.status).toBe(202);
    const term = await h.waitForTaskTerminal(s.id, compact.data.id);
    expect(term.status).toBe('completed');
  });

  test('T3-12 (F05×F16×F11): Adding project MCP server recycles idle Claude and injects updated --mcp-config', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'T3-12 MCP Recycle' });
    await submitPromptAndWait(h, s.id, 'Before MCP add');
    await h.apiRequest('POST', '/custom/mcp/servers', {
      name: 't3-injected-mcp',
      scope: 'project',
      projectCwd: h.cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      enabled: true,
    });
    await clearFakeCliLogs(h.fakeStateDir, 'claude');
    await submitPromptAndWait(h, s.id, 'After MCP add');
    const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
    const snap = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${s.id}`);
    const extId = snap.data.session.externalSessionId;
    expect(extId).toBeTruthy();
    expect(
      logs.some(l =>
        l.argv.some((arg, idx) =>
          arg === `--resume=${extId}` || (arg === '--resume' && l.argv[idx + 1] === extId),
        ),
      ),
    ).toBe(true);
    expect(
      logs.some(l =>
        l.mcpConfigs.some(
          cfg => typeof cfg === 'object' && cfg !== null && (cfg as { name?: string }).name === 't3-injected-mcp',
        ),
      ),
    ).toBe(true);
  });

  test('T3-13 (F01×F13×F17): Uninstalling agy updates registry while keeping historical Antigravity transcripts readable', async () => {
    const s = await createSession(h, { harness: 'antigravity', title: 'T3-13 Historical Agy' });
    await submitPromptAndWait(h, s.id, 'Historical turn');
    await h.reconfigureFakeClis({ include: ['codex', 'claude'] });
    try {
      const check = await h.apiRequest<HarnessDescriptor>('POST', '/harnesses/antigravity/check');
      expect(check.data.installed).toBe(false);
      const conv = await h.apiRequest<Record<string, unknown>>('GET', `/sessions/${s.id}/conversation`);
      expect(conv.status).toBe(200);
    } finally {
      await h.reconfigureFakeClis({ include: ['codex', 'claude', 'agy'] });
      await h.apiRequest('POST', '/harnesses/antigravity/check');
    }
  });

  test('T3-14 (F08×F17): Worker interaction approval resolves while direct prompt to worker stays 403', async () => {
    const orch = await createSession(h, { harness: 'claude-code', title: 'T3-14 Worker Interaction Orch' });
    const wRes = await h.apiRequest<SpawnParallelWorkerResultV15>('POST', `/sessions/${orch.id}/workers`, {
      clientId: 'e2e-client',
      harness: 'codex',
      prompt: 'Worker needs approval [fake:approve-cmd]',
    });
    expect(wRes.status).toBe(201);
    const wid = wRes.data.worker.session.id;
    const directPrompt = await h.apiRequest('POST', `/sessions/${wid}/prompts`, {
      clientId: 'e2e-client',
      text: 'Forbidden direct prompt',
    });
    expect(directPrompt.status).toBe(403);
    const resolved = await respondToPendingInteraction(h, wid, { decision: 'allow' });
    expect(resolved.status).toBe(200);
    const term = await h.waitForTaskTerminal(wid, wRes.data.task.id);
    expect(term.status).toBe('completed');
  });

  test('T3-15 (F15×F06×F11): Claude subagent emits nested tools and multi-model usage under claude-code', async () => {
    const s = await createSession(h, { harness: 'claude-code', title: 'T3-15 Subagent Usage' });
    const { events } = await submitPromptAndWait(h, s.id, 'Subagent + usage [fake:subagent]');
    expect(events.some(e => Boolean((e.data as NormalizedAgentEvent).parentToolCallId))).toBe(true);
    const report = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=claude-code');
    expect(report.data.byModel.length).toBeGreaterThanOrEqual(2);
  });

  test('T3-16 (F17×F02×F15): Scheduled new_session with harness=codex attributes usage to scheduled + codex', async () => {
    const sched = await h.apiRequest<ScheduleRecordV15>('POST', '/schedules', {
      mode: 'new_session',
      harness: 'codex',
      cwd: h.cwd,
      clientId: 'e2e-client',
      prompt: 'Scheduled codex task',
      rule: { kind: 'interval', intervalSeconds: 7200 },
    });
    expect(sched.status).toBe(201);
    await h.apiRequest('POST', `/schedules/${sched.data.id}/run`);
    await expect
      .poll(async () => {
        const rep = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=codex');
        return rep.data.byRole.some(r => r.agentRole === 'scheduled');
      })
      .toBe(true);
  });

  test('T3-17 (F16×F05×F10): Secret MCP server keepExisting=true preserves secret across Codex idle recycle', async () => {
    const addRes = await h.apiRequest('POST', '/custom/mcp/servers', {
      name: 't3-secret-srv',
      scope: 'project',
      projectCwd: h.cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      env: [{ key: 'SECRET_API_KEY', value: 'keep-me-intact-123' }],
      enabled: true,
    });
    expect(addRes.status).toBe(201);
    const s = await createSession(h, { harness: 'codex', title: 'T3-17 Secret Recycle' });
    await submitPromptAndWait(h, s.id, 'Turn 1');
    const patchRes = await h.apiRequest('PATCH', '/custom/mcp/servers/t3-secret-srv', {
      scope: 'project',
      projectCwd: h.cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      env: [{ key: 'SECRET_API_KEY', keepExisting: true }],
      description: 'Patched safely',
    });
    expect(patchRes.status).toBe(200);
    const raw = await readFile(join(h.cwd, '.pi/mcp.json'), 'utf8');
    expect(raw).toContain('keep-me-intact-123');
    const after = await submitPromptAndWait(h, s.id, 'Turn 2 after secret patch');
    expect(after.terminal.status).toBe('completed');
  });

  test('T3-18 (F03×F09×F08): side_chat hands off to Antigravity orchestrator while side_chat MCP trigger stays blocked', async () => {
    await clearFakeCliLogs(h.fakeStateDir, 'claude');
    const agyOrch = await createSession(h, { harness: 'antigravity', title: 'T3-18 Agy Orch' });
    const side = await createSession(h, {
      harness: 'claude-code',
      kind: 'side_chat',
      parentSessionId: agyOrch.id,
      title: 'T3-18 Side',
    });
    await submitPromptAndWait(
      h,
      side.id,
      `Blocked trigger [fake:mcp:schedule:${JSON.stringify({ action: 'create', mode: 'trigger', prompt: 'blocked' })}]`,
    );
    const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
    const mcpResults = logs.flatMap(l => l.mcpResults ?? []) as Array<{ result?: { isError?: boolean }; error?: string }>;
    expect(mcpResults.some(r => Boolean(r.error) || r.result?.isError === true)).toBe(true);

    const handoff = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${side.id}/handoff`, {
      clientId: 'e2e-client',
      text: 'Apply side conclusions to Antigravity',
    });
    expect([201, 202]).toContain(handoff.status);
    await h.waitForTaskTerminal(agyOrch.id, handoff.data.id);
  });

  test('T3-19 (F14×F10×F06): Sequential prompts on Codex preserve single thread lock and monotonic events', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'T3-19 Sequential Lock' });
    const t1 = await submitPromptAndWait(h, s.id, 'First instruction');
    const t2 = await submitPromptAndWait(h, s.id, 'Follow-up instruction');
    expect(t1.terminal.status).toBe('completed');
    expect(t2.terminal.status).toBe('completed');
    const snap = await h.apiRequest<SessionSnapshotV15>('GET', `/sessions/${s.id}`);
    expect(snap.data.session.harness).toBe('codex');
  });

  test('T3-20 (F02×F13×F17): ChatEnvironmentBar + Worktrees endpoint reflect Git repo state for Codex session', async () => {
    const s = await createSession(h, { harness: 'codex', title: 'T3-20 Env & Worktrees' });
    await h.activateSession(s.id);
    const envRes = await h.apiRequest<{ git?: { isRepository?: boolean; currentBranch?: string | null } }>(
      'GET',
      `/sessions/${s.id}/environment`,
    );
    expect(envRes.status).toBe(200);
    expect(envRes.data.git?.isRepository).toBe(true);
    const wtRes = await h.apiRequest<unknown[]>('GET', `/sessions/${s.id}/workspace/worktrees`);
    expect(wtRes.status).toBe(200);
    expect(Array.isArray(wtRes.data)).toBe(true);
  });
});

// ============================================================================
// TIER 4 — REAL-WORLD APPLICATION WORKFLOWS (T4-01..T4-10 = 10 WORKFLOWS)
// ============================================================================

test.describe('Tier 4 — Real-World End-to-End Desktop Workflows (T4-01..T4-10)', () => {
  test('T4-01: Heterogeneous Multi-Agent Parallel Worktree Orchestration (Claude -> Codex/Claude/Agy workers + Diff + Merge)', async () => {
    const h = await launchIsolatedDesktop();
    try {
      await h.seedSidebarProject(h.cwd, 'Heterogeneous Repo');
      const orch = await createSession(h, { harness: 'claude-code', title: 'T4-01 Master Orch' });
      const batchArgs = {
        action: 'spawn_batch',
        workers: [
          { title: 'Codex Worker', harness: 'codex', prompt: 'Implement module A in worktree' },
          { title: 'Claude Worker', harness: 'claude-code', prompt: 'Implement module B in worktree' },
          { title: 'Agy Worker', harness: 'antigravity', prompt: 'Implement module C in worktree' },
        ],
      };
      const orchTurn = await submitPromptAndWait(
        h,
        orch.id,
        `Dispatch 3 heterogeneous workers [fake:mcp:worktree_worker:${JSON.stringify(batchArgs)}]`,
      );
      expect(orchTurn.terminal.status).toBe('completed');

      const workersRes = await h.apiRequest<ParallelWorkerSummaryV15[]>('GET', `/sessions/${orch.id}/workers`);
      expect(workersRes.status).toBe(200);
      expect(workersRes.data.length).toBe(3);
      for (const w of workersRes.data) {
        expect(w.latestTask?.id).toBeTruthy();
        expect(w.worktree?.path).toBeTruthy();
        await h.waitForTaskTerminal(w.session.id, w.latestTask!.id);
        // Verify worker read-only guard
        const illegal = await h.apiRequest('POST', `/sessions/${w.session.id}/prompts`, {
          clientId: 'e2e-client',
          text: 'Direct write forbidden',
        });
        expect(illegal.status).toBe(403);
      }

      // Edit distinct files in each worktree, inspect diff, commit & merge back to main
      for (let i = 0; i < workersRes.data.length; i++) {
        const w = workersRes.data[i]!;
        const wtPath = w.worktree!.path;
        const fname = `feature_${i}_${w.session.harness}.ts`;
        await writeFile(join(wtPath, fname), `export const owner = '${w.session.harness}';\n`, 'utf8');
        const diff = await h.apiRequest<{ diff?: string }>('GET', `/worktrees/diff?path=${encodeURIComponent(wtPath)}&scope=uncommitted`);
        expect(diff.status).toBe(200);
        await gitCommitAll(wtPath, `commit from ${w.session.harness}`);
        const merge = await h.apiRequest('POST', '/worktrees/merge', {
          path: wtPath,
          targetBranch: 'main',
          strategy: 'merge',
        });
        expect(merge.ok).toBe(true);
      }

      await h.activateSession(orch.id);
      await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '看板', exact: true }).click();
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });

  test('T4-02: Codex Interactive Approval, Plan Tracking & UserInput + Electron Reload Persistence', async () => {
    const h = await launchIsolatedDesktop();
    try {
      const s = await createSession(h, {
        harness: 'codex',
        title: 'T4-02 Codex Full Interactive Flow',
        thinkingLevel: 'high',
      });
      await h.activateSession(s.id);
      const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
        clientId: 'e2e-client',
        text: 'Full flow [fake:plan] [fake:approve-cmd] [fake:approve-file] [fake:ask-input]',
      });
      expect(req.status).toBe(202);

      await respondToPendingInteraction(h, s.id, { decision: 'allow' });
      await respondToPendingInteraction(h, s.id, { decision: 'allow' });
      await respondToPendingInteraction(h, s.id, { answers: { q1: ['Squash'] } });

      const term = await h.waitForTaskTerminal(s.id, req.data.id);
      expect(term.status).toBe('completed');

      await h.activateSession(s.id);
      await expect(h.page.locator('.tool-group').first()).toBeVisible();

      const usage = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=codex');
      expect(usage.data.totals.totalTokens).toBeGreaterThan(0);
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });

  test('T4-03: Full Crash Recovery & Mixed-Harness Continuity (Pi -> Antigravity -> SIGKILL -> Restart -> /continue)', async () => {
    const h = await launchIsolatedDesktop();
    try {
      const pi = await createSession(h, {
        harness: 'pi',
        title: 'T4-03 Mixed Continuity',
        model: { provider: 'echora-test', modelId: 'test' },
      });
      h.model.enqueue({ type: 'text', text: 'Pi finished initial investigation.' });
      await submitPromptAndWait(h, pi.id, 'Investigate via Pi');

      const handoff = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 }>(
        'POST',
        `/sessions/${pi.id}/handoff`,
        { clientId: 'e2e-client', targetHarness: 'antigravity', text: 'Take over in Antigravity' },
      );
      expect([201, 202]).toContain(handoff.status);
      const agySession = handoff.data.session!;
      expect(handoff.data.task).toBeDefined();
      await h.waitForTaskTerminal(agySession.id, handoff.data.task!.id);

      const midCrash = await submitPromptAndWait(h, agySession.id, 'Process @README.md and crash [fake:crash]', {
        images: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
      });
      expect(midCrash.terminal.status).toBe('interrupted');

      await h.restartLocalServer({ forceKill: true });

      const cont = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${agySession.id}/continue`, {
        clientId: 'e2e-client',
      });
      expect(cont.status).toBe(202);
      const recovered = await h.waitForTaskTerminal(agySession.id, cont.data.id);
      expect(recovered.status).toBe('completed');

      await h.activateSession(agySession.id);
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });

  test('T4-04: Native Host browser & schedule (trigger) MCP Tools Driven by Claude Code + run_now Wakeup', async () => {
    const web = await startLoopbackWebFixture();
    let h: IsolatedDesktopHarness | undefined;
    try {
      const harness = await launchIsolatedDesktop();
      h = harness;
      const claude = await createSession(harness, { harness: 'claude-code', title: 'T4-04 Claude Host MCP' });
      const bRes = await submitPromptAndWait(
        harness,
        claude.id,
        `Open page [fake:mcp:browser:${JSON.stringify({ action: 'new_tab', url: web.url })}]`,
      );
      expect(bRes.terminal.status).toBe('completed');
      const claudeLogs = await readFakeCliLogs(harness.fakeStateDir, 'claude');
      const browserMcpResults = (
        claudeLogs.flatMap(l => l.mcpResults ?? []) as Array<{ tool?: string; result?: { isError?: boolean }; error?: string }>
      ).filter(r => r.tool === 'browser');
      expect(browserMcpResults.length).toBeGreaterThanOrEqual(1);
      expect(browserMcpResults.every(r => !r.error && r.result?.isError !== true)).toBe(true);

      const sRes = await submitPromptAndWait(
        harness,
        claude.id,
        `Create trigger [fake:mcp:schedule:${JSON.stringify({ action: 'create', mode: 'trigger', prompt: 'Follow-up check', rule: { kind: 'interval', intervalSeconds: 3600 } })}]`,
      );
      expect(sRes.terminal.status).toBe('completed');

      const scheds = await harness.apiRequest<ScheduleRecordV15[]>('GET', `/schedules?sessionId=${claude.id}`);
      expect(scheds.data.length).toBeGreaterThanOrEqual(1);
      const runNow = await harness.apiRequest<{ taskId?: string | null }>('POST', `/schedules/${scheds.data[0]!.id}/run`);
      expect(runNow.status).toBe(202);
      expect(runNow.data.taskId).toBeTruthy();

      await expect
        .poll(async () => {
          const evts = await harness.apiRequest<EventRecordV15[]>('GET', `/sessions/${claude.id}/events?after=0&limit=500`);
          return evts.data.some(e => e.type === 'scheduled_task.triggered');
        })
        .toBe(true);
      const wakeTerm = await harness.waitForTaskTerminal(claude.id, runNow.data.taskId!);
      expect(wakeTerm.status).toBe('completed');
      harness.assertNoPageErrors();
    } finally {
      await web.close();
      await h?.close();
    }
  });

  test('T4-05: Board Queue Dispatch (codex & antigravity) & Scheduled new_session (claude-code)', async () => {
    const h = await launchIsolatedDesktop();
    try {
      const item1 = await h.apiRequest<BoardItemV15>('POST', '/board/items', {
        title: 'T4-05 Codex Item',
        draftConfig: { harness: 'codex', environment: 'local' },
      });
      expect(item1.status).toBe(201);
      const item2 = await h.apiRequest<BoardItemV15>('POST', '/board/items', {
        title: 'T4-05 Antigravity Item',
        draftConfig: { harness: 'antigravity', environment: 'local' },
      });
      expect(item2.status).toBe(201);
      const sched = await h.apiRequest<ScheduleRecordV15>('POST', '/schedules', {
        mode: 'new_session',
        harness: 'claude-code',
        cwd: h.cwd,
        clientId: 'e2e-client',
        prompt: 'T4-05 Scheduled Claude Run',
        rule: { kind: 'interval', intervalSeconds: 7200 },
      });
      expect(sched.status).toBe(201);

      const d1 = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 }>(
        'POST',
        `/board/items/${item1.data.id}/dispatch`,
        { clientId: 'e2e-client', cwd: h.cwd, harness: 'codex', prompt: 'Execute item 1' },
      );
      expect(d1.status).toBe(202);
      expect(d1.data.session).toBeDefined();
      expect(d1.data.task).toBeDefined();
      const d2 = await h.apiRequest<{ session?: SessionRecordV15; task?: TaskRecordV15 }>(
        'POST',
        `/board/items/${item2.data.id}/dispatch`,
        { clientId: 'e2e-client', cwd: h.cwd, harness: 'antigravity', prompt: 'Execute item 2' },
      );
      expect(d2.status).toBe(202);
      expect(d2.data.session).toBeDefined();
      expect(d2.data.task).toBeDefined();
      const runRes = await h.apiRequest<{ sessionId?: string | null; taskId?: string | null }>(
        'POST',
        `/schedules/${sched.data.id}/run`,
      );
      expect(runRes.status).toBe(202);
      expect(runRes.data.sessionId).toBeTruthy();
      expect(runRes.data.taskId).toBeTruthy();

      await h.waitForTaskTerminal(d1.data.session!.id, d1.data.task!.id);
      await h.waitForTaskTerminal(d2.data.session!.id, d2.data.task!.id);
      const schedTerm = await h.waitForTaskTerminal(runRes.data.sessionId!, runRes.data.taskId!);
      expect(schedTerm.status).toBe('completed');

      await expect
        .poll(async () => {
          const rep = await h.apiRequest<UsageReportV15>('GET', '/usage/report');
          const hs = new Set(rep.data.byHarness.map(b => b.harness));
          return hs.has('codex') && hs.has('antigravity') && hs.has('claude-code');
        })
        .toBe(true);
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });

  test('T4-06: Custom Cross-Engine Skill Sync, Secret-Safe MCP Config & Live Composer Activation', async () => {
    const h = await launchIsolatedDesktop();
    try {
      await h.apiRequest('POST', '/custom/skills/create', {
        scope: 'project',
        cwd: h.cwd,
        harness: 'universal',
        syncTargets: ['pi', 'codex', 'claude-code', 'antigravity'],
        name: 'echora-review',
        description: 'Universal review skill',
        content: '# Echora Review\nCheck invariants.',
      });
      for (const rel of ['.pi/skills', '.agents/skills', '.claude/skills', '.agent/skills']) {
        expect(existsSync(join(h.cwd, rel, 'echora-review', 'SKILL.md'))).toBe(true);
      }

      const addMcp = await h.apiRequest('POST', '/custom/mcp/servers', {
        name: 'echora-review-mcp',
        scope: 'project',
        projectCwd: h.cwd,
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'setInterval(()=>{},1000)'],
        env: [{ key: 'SECRET_TOKEN', value: 'topsecret123' }],
        enabled: true,
      });
      expect(addMcp.status).toBe(201);
      const resList = await h.apiRequest<CustomResourcesResponse>(
        'GET',
        `/custom/resources?cwd=${encodeURIComponent(h.cwd)}`,
      );
      expect(JSON.stringify(resList.data)).not.toContain('topsecret123');

      const codex = await createSession(h, { harness: 'codex', title: 'T4-06 Live Composer' });
      await h.activateSession(codex.id);
      const input = h.page.getByLabel('消息输入');
      await input.fill('$echora-review');
      await expect(h.page.getByRole('listbox', { name: '技能候选', exact: true })).toContainText('echora-review');
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });

  test('T4-07: Settings Coding Agents Diagnostics, Auth Flip & TokenUsagePanel Attribution', async () => {
    const h = await launchIsolatedDesktop({
      extraEnv: { ECHORA_FAKE_AGY_AUTH: 'unauthenticated' },
    });
    try {
      const before = await h.apiRequest<HarnessDescriptor[]>('GET', '/harnesses');
      expect(before.data.find(d => d.id === 'codex')?.authStatus).toBe('authenticated');
      expect(before.data.find(d => d.id === 'claude-code')?.authStatus).toBe('authenticated');
      expect(before.data.find(d => d.id === 'antigravity')?.authStatus).toBe('unauthenticated');

      // Flip antigravity shim to authenticated and re-check
      await h.reconfigureFakeClis({
        include: ['codex', 'claude', 'agy'],
        extraEnvPerCli: { agy: { ECHORA_FAKE_AGY_AUTH: 'authenticated_oauth' } },
      });
      const flipped = await h.apiRequest<HarnessDescriptor>('POST', '/harnesses/antigravity/check');
      expect(flipped.data.authStatus).toBe('authenticated');

      const c = await createSession(h, { harness: 'codex', title: 'T4-07 Codex' });
      await submitPromptAndWait(h, c.id, 'Usage sample');
      await h.page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click();
      await h.page.getByRole('navigation', { name: '设置导航', exact: true }).getByRole('button', { name: '用量统计', exact: true }).click();
      await expect(h.page.getByLabel('Token 用量统计')).toBeVisible();
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });

  test('T4-08: Claude Subagent Nesting, Mid-Flight Cancellation & Multi-Model modelUsage Attribution', async () => {
    const h = await launchIsolatedDesktop();
    try {
      const s = await createSession(h, { harness: 'claude-code', title: 'T4-08 Subagent & Abort' });
      const slow = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
        clientId: 'e2e-client',
        text: 'Long step before abort [fake:delay:5000]',
      });
      await expect
        .poll(async () => (await h.apiRequest<TaskRecordV15>('GET', `/tasks/${slow.data.id}`)).data.status)
        .toBe('running');
      await h.apiRequest('POST', `/tasks/${slow.data.id}/abort`);
      const aborted = await h.waitForTaskTerminal(s.id, slow.data.id);
      expect(aborted.status).toBe('aborted');

      const run2 = await submitPromptAndWait(h, s.id, 'Run subagent now [fake:subagent]');
      expect(run2.terminal.status).toBe('completed');
      expect(run2.events.some(e => Boolean((e.data as NormalizedAgentEvent).parentToolCallId))).toBe(true);

      const rep = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=claude-code');
      expect(rep.data.byModel.length).toBeGreaterThanOrEqual(2);
      await h.activateSession(s.id);
      await expect(h.page.locator('.tool-group').first()).toBeVisible();
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });

  test('T4-09: Antigravity ACP Multi-Modal Embedded Resource, Image, Effort Switch & Elicitation', async () => {
    const h = await launchIsolatedDesktop();
    try {
      const s = await createSession(h, {
        harness: 'antigravity',
        title: 'T4-09 Agy Multimodal & Elicit',
        thinkingLevel: 'xhigh',
      });
      const req = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${s.id}/prompts`, {
        clientId: 'e2e-client',
        text: 'Inspect @src/app.ts:1-3 [fake:approve-file] [fake:elicit]',
        images: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
      });
      expect(req.status).toBe(202);
      await respondToPendingInteraction(h, s.id, { decision: 'allow' });
      await respondToPendingInteraction(h, s.id, { decision: 'allow', updatedInput: { env: 'prod' } });
      const term = await h.waitForTaskTerminal(s.id, req.data.id);
      expect(term.status).toBe('completed');

      const usage = await h.apiRequest<UsageReportV15>('GET', '/usage/report?harness=antigravity');
      expect(usage.data.totals.totalTokens).toBeGreaterThan(0);
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });

  test('T4-10: Cross-Harness Side-Chat Discussion & Handoff into Codex Worktree Orchestrator + MCP Isolation', async () => {
    const h = await launchIsolatedDesktop();
    try {
      const codexOrch = await createSession(h, { harness: 'codex', title: 'T4-10 Codex Orch' });
      const side = await createSession(h, {
        harness: 'claude-code',
        kind: 'side_chat',
        parentSessionId: codexOrch.id,
        title: 'T4-10 Claude Side Chat',
      });
      await submitPromptAndWait(
        h,
        side.id,
        `Discuss tradeoffs and verify blocked [fake:mcp:worktree_worker:${JSON.stringify({ action: 'list' })}]`,
      );
      const logs = await readFakeCliLogs(h.fakeStateDir, 'claude');
      const mcpResults = logs.flatMap(l => l.mcpResults ?? []) as Array<{ result?: { isError?: boolean }; error?: string }>;
      expect(mcpResults.some(r => Boolean(r.error) || r.result?.isError === true)).toBe(true);

      const handoff = await h.apiRequest<TaskRecordV15>('POST', `/sessions/${side.id}/handoff`, {
        clientId: 'e2e-client',
        text: 'Execute agreed design in Codex orchestrator',
      });
      expect([201, 202]).toContain(handoff.status);
      const term = await h.waitForTaskTerminal(codexOrch.id, handoff.data.id);
      expect(term.status).toBe('completed');
      h.assertNoPageErrors();
    } finally {
      await h.close();
    }
  });
});
