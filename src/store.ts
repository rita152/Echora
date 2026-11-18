import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  EventRecord,
  ModelSelection,
  SessionRecord,
  TaskRecord,
  TaskStatus,
  UsageQuery,
  UsageRecord,
  UsageSummary,
} from './domain.js';

type Row = Record<string, unknown>;
type FinishedTaskStatus = Exclude<TaskStatus, 'queued' | 'running'>;

function sessionFromRow(row: Row): SessionRecord {
  return {
    id: row.id as string,
    cwd: row.cwd as string,
    sessionFile: row.session_file as string | null,
    model: row.model === null ? null : JSON.parse(row.model as string) as ModelSelection,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function taskFromRow(row: Row): TaskRecord {
  return {
    id: row.id as string,
    sessionId: row.session_id as string,
    clientId: row.client_id as string,
    kind: row.kind as TaskRecord['kind'],
    text: row.text as string,
    status: row.status as TaskStatus,
    error: row.error as string | null,
    createdAt: row.created_at as string,
    finishedAt: row.finished_at as string | null,
  };
}

function eventFromRow(row: Row): EventRecord {
  return {
    id: row.id as number,
    sessionId: row.session_id as string,
    taskId: row.task_id as string | null,
    type: row.type as string,
    data: JSON.parse(row.data as string) as unknown,
    createdAt: row.created_at as string,
  };
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
      const { user_version: version } = this.db.prepare('PRAGMA user_version').get()!;
      if (version === 0) this.createSchema();
      else if (version !== 1) throw new Error(`Unsupported database schema version: ${version}`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private createSchema(): void {
    this.transaction(() => this.db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        session_file TEXT,
        model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        client_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('prompt', 'continue', 'compact')),
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'aborted', 'failed', 'interrupted')),
        error TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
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
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX usage_client_time ON usage(client_id, created_at);
      PRAGMA user_version = 1;
    `));
  }

  close(): void {
    this.db.close();
  }

  /** Keep a state change and its replay event in the same SQLite commit. */
  transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createSession(record: SessionRecord): SessionRecord {
    this.db.prepare(`INSERT INTO sessions
      (id, cwd, session_file, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(record.id, record.cwd, record.sessionFile, record.model === null ? null : JSON.stringify(record.model),
        record.createdAt, record.updatedAt);
    return record;
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? sessionFromRow(row) : undefined;
  }

  listSessions(): SessionRecord[] {
    return this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC, id').all().map(sessionFromRow);
  }

  updateSessionRuntime(id: string, sessionFile: string, model: ModelSelection | null): void {
    const result = this.db.prepare('UPDATE sessions SET session_file = ?, model = ?, updated_at = ? WHERE id = ?')
      .run(sessionFile, model === null ? null : JSON.stringify(model), new Date().toISOString(), id);
    if (result.changes !== 1) throw new Error(`Session does not exist: ${id}`);
  }

  createTask(record: TaskRecord): TaskRecord {
    this.db.prepare(`INSERT INTO tasks
      (id, session_id, client_id, kind, text, status, error, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.id, record.sessionId, record.clientId, record.kind, record.text,
        record.status, record.error, record.createdAt, record.finishedAt);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(record.createdAt, record.sessionId);
    return record;
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return row ? taskFromRow(row) : undefined;
  }

  listTasks(sessionId: string): TaskRecord[] {
    return this.db.prepare('SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at, rowid')
      .all(sessionId).map(taskFromRow);
  }

  nextQueuedTask(sessionId: string): TaskRecord | undefined {
    // rowid preserves submission order when several tasks share a millisecond.
    const row = this.db.prepare(`SELECT * FROM tasks
      WHERE session_id = ? AND status = 'queued' ORDER BY created_at, rowid LIMIT 1`).get(sessionId);
    return row ? taskFromRow(row) : undefined;
  }

  markTaskRunning(id: string): void {
    const result = this.db.prepare("UPDATE tasks SET status = 'running' WHERE id = ? AND status = 'queued'").run(id);
    if (result.changes !== 1) throw new Error(`Task is not queued: ${id}`);
  }

  finishTask(id: string, status: FinishedTaskStatus, error: string | null): void {
    const finishedAt = new Date().toISOString();
    const result = this.db.prepare(`UPDATE tasks SET status = ?, error = ?, finished_at = ?
      WHERE id = ? AND status IN ('queued', 'running')`).run(status, error, finishedAt, id);
    if (result.changes !== 1) throw new Error(`Task is not pending: ${id}`);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = (SELECT session_id FROM tasks WHERE id = ?)')
      .run(finishedAt, id);
  }

  recoverRunningTasks(): TaskRecord[] {
    return this.transaction(() => {
      const tasks = this.db.prepare(`UPDATE tasks
        SET status = 'interrupted', error = ?, finished_at = ? WHERE status = 'running' RETURNING *`)
        .all('Server restarted while the task was running.', new Date().toISOString())
        .map(taskFromRow);
      for (const task of tasks) this.appendEvent(task.sessionId, task.id, 'task.interrupted', task);
      return tasks;
    });
  }

  appendEvent(sessionId: string, taskId: string | null, type: string, data: unknown): EventRecord {
    const createdAt = new Date().toISOString();
    const json = JSON.stringify(data);
    if (json === undefined) throw new TypeError('Event data must be JSON serializable.');
    const result = this.db.prepare(`INSERT INTO events
      (session_id, task_id, type, data, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(sessionId, taskId, type, json, createdAt);
    return { id: Number(result.lastInsertRowid), sessionId, taskId, type, data, createdAt };
  }

  listEvents(sessionId: string, afterId: number, limit = 500): EventRecord[] {
    return this.db.prepare('SELECT * FROM events WHERE session_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(sessionId, afterId, limit).map(eventFromRow);
  }

  latestEventId(sessionId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE session_id = ?').get(sessionId)!;
    return row.id as number;
  }

  hasSessionHistory(sessionId: string): boolean {
    // message_end precedes the SDK's JSONL append. Only a checked file or
    // replayed usage proves that this session previously held persisted history.
    return this.db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND type = 'pi.history_persisted'
      UNION ALL SELECT 1 FROM usage WHERE session_id = ? LIMIT 1`).get(sessionId, sessionId) !== undefined;
  }

  hasUsageEvent(sessionId: string, requestId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND type = 'usage.recorded'
      AND json_extract(data, '$.requestId') = ? LIMIT 1`).get(sessionId, requestId) !== undefined;
  }

  insertUsage(record: UsageRecord): boolean {
    const result = this.db.prepare(`INSERT INTO usage
      (request_id, session_id, task_id, client_id, provider, model, input, output,
       cache_read, cache_write, total_tokens, cost, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`)
      .run(record.requestId, record.sessionId, record.taskId, record.clientId, record.provider, record.model,
        record.input, record.output, record.cacheRead, record.cacheWrite, record.totalTokens, record.cost, record.createdAt);
    return result.changes === 1;
  }

  usageSummary(query: UsageQuery): UsageSummary[] {
    const conditions = ['client_id = ?'];
    const params: SQLInputValue[] = [query.clientId];
    if (query.from !== undefined) { conditions.push('created_at >= ?'); params.push(query.from); }
    if (query.to !== undefined) { conditions.push('created_at <= ?'); params.push(query.to); }
    return this.db.prepare(`SELECT provider, model, COUNT(*) AS requests,
      SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cacheRead,
      SUM(cache_write) AS cacheWrite, SUM(total_tokens) AS totalTokens, SUM(cost) AS cost
      FROM usage WHERE ${conditions.join(' AND ')} GROUP BY provider, model ORDER BY provider, model`)
      .all(...params).map((row) => ({
        provider: row.provider as string,
        model: row.model as string,
        requests: row.requests as number,
        input: row.input as number,
        output: row.output as number,
        cacheRead: row.cacheRead as number,
        cacheWrite: row.cacheWrite as number,
        totalTokens: row.totalTokens as number,
        cost: row.cost as number,
      }));
  }
}
