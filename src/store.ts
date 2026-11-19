import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readStoredPrompt, type ConversationHistory } from './conversation.js';
import type {
  EventRecord,
  ModelSelection,
  SessionRecord,
  TaskRecord,
  TaskStatus,
  TaskSummary,
  TerminalRecord,
  UsageQuery,
  UsageRecord,
  UsageSummary,
} from './domain.js';

type Row = Record<string, unknown>;
type FinishedTaskStatus = Exclude<TaskStatus, 'queued' | 'running'>;

function sessionFromRow(row: Row): SessionRecord {
  return {
    id: row.id as string,
    title: row.title as string,
    kind: row.kind as SessionRecord['kind'],
    parentSessionId: row.parent_session_id as string | null,
    cwd: row.cwd as string,
    sessionFile: row.session_file as string | null,
    model: row.model === null ? null : JSON.parse(row.model as string) as ModelSelection,
    modelOverride: row.model_override === null ? null : JSON.parse(row.model_override as string) as ModelSelection,
    thinkingLevel: row.thinking_level as SessionRecord['thinkingLevel'],
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function terminalFromRow(row: Row): TerminalRecord {
  return {
    id: row.id as string, sessionId: row.session_id as string, command: row.command as string,
    status: row.status as TerminalRecord['status'], exitCode: row.exit_code as number | null,
    error: row.error as string | null, startedAt: row.started_at as string, finishedAt: row.finished_at as string | null,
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

function taskTitle(text: string): string {
  const prompt = readStoredPrompt(text);
  const title = prompt.text.trim() || (prompt.references.length
    ? '引用文件：' + prompt.references.map(reference => reference.path).join('、')
    : '压缩上下文');
  return title.length <= 160 ? title : title.slice(0, 159).replace(/[\uD800-\uDBFF]$/, '') + '…';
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

function normalizeSearchText(text: string): string {
  return text.toLocaleLowerCase();
}

function searchableMessageText(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const message = (data as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null) return null;
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== 'user' && role !== 'assistant') return null;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  return content
    .flatMap(block => {
      if (typeof block !== 'object' || block === null) return [];
      const candidate = block as { type?: unknown; text?: unknown };
      return candidate.type === 'text' && typeof candidate.text === 'string' ? [candidate.text] : [];
    })
    .join('');
}

function searchSnippet(text: string, needle: string): string {
  const position = normalizeSearchText(text).indexOf(normalizeSearchText(needle));
  const start = Math.max(0, position - 48);
  const end = Math.min(text.length, Math.max(0, position) + needle.length + 100);
  return `${start ? '…' : ''}${text.slice(start, end).replaceAll(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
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
      else if (version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== 6 && version !== 7) {
        throw new Error(`Unsupported database schema version: ${version}`);
      }
      if (version === 0 || version === 1) this.migrateDesktopSchema();
      if (version === 0 || version === 1 || version === 2) this.migrateModelPreferences();
      if (version < 4) this.migrateConversationCheckpoints();
      if (version < 5) this.migrateSearchDocuments();
      if (version < 6) this.migrateTaskTitles();
      if (version < 7) this.migrateSearchIndex();
      this.db.function('has_visible_text', { deterministic: true },
        value => typeof value === 'string' && /\S/.test(value) ? 1 : 0);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrateSearchIndex(): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE VIRTUAL TABLE search_fts USING fts5(
          session_id UNINDEXED,
          source_kind UNINDEXED,
          source_id UNINDEXED,
          normalized_text,
          tokenize = 'trigram'
        );
        INSERT INTO search_fts (rowid, session_id, source_kind, source_id, normalized_text)
          SELECT rowid, session_id, source_kind, source_id, normalized_text FROM search_documents;
        PRAGMA user_version = 7;
      `);
    });
  }

  private migrateTaskTitles(): void {
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get()) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN title TEXT NOT NULL DEFAULT ''");
        const update = this.db.prepare('UPDATE tasks SET title = ? WHERE id = ?');
        for (const row of this.db.prepare('SELECT id, text FROM tasks').iterate()) {
          update.run(taskTitle(row.text as string), row.id as string);
        }
      }
      this.db.exec('PRAGMA user_version = 6');
    });
  }

  private migrateSearchDocuments(): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE search_documents (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          source_kind TEXT NOT NULL CHECK(source_kind IN ('task', 'event')),
          source_id TEXT NOT NULL,
          text TEXT NOT NULL,
          normalized_text TEXT NOT NULL,
          PRIMARY KEY (session_id, source_kind, source_id)
        ) STRICT;
        CREATE INDEX search_documents_session ON search_documents(session_id);
        PRAGMA user_version = 5;
      `);
      const insert = this.db.prepare(`INSERT INTO search_documents
        (session_id, source_kind, source_id, text, normalized_text) VALUES (?, ?, ?, ?, ?)`);
      const hasTasks = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'`).get() !== undefined;
      const tasks = hasTasks ? this.db.prepare('SELECT id, session_id, text FROM tasks').all() : [];
      for (const row of tasks) {
        insert.run(row.session_id as string, 'task', row.id as string, row.text as string,
          normalizeSearchText(row.text as string));
      }
      const hasEvents = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'`).get() !== undefined;
      const events = hasEvents
        ? this.db.prepare('SELECT id, session_id, data FROM events WHERE type = ?').all('pi.message_end')
        : [];
      for (const row of events) {
        const text = searchableMessageText(JSON.parse(row.data as string) as unknown);
        if (text === null) continue;
        insert.run(row.session_id as string, 'event', String(row.id), text, normalizeSearchText(text));
      }
    });
  }

  private migrateConversationCheckpoints(): void {
    this.transaction(() => this.db.exec(`
      CREATE TABLE conversation_checkpoints (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        cursor INTEGER NOT NULL,
        history TEXT NOT NULL
      ) STRICT;
      PRAGMA user_version = 4;
    `));
  }

  private migrateModelPreferences(): void {
    this.transaction(() => this.db.exec(`
      ALTER TABLE sessions ADD COLUMN model_override TEXT;
      ALTER TABLE sessions ADD COLUMN thinking_level TEXT
        CHECK(thinking_level IN ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'));
      ALTER TABLE sessions ADD COLUMN model_change_pending INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version = 3;
    `));
  }

  private migrateDesktopSchema(): void {
    this.transaction(() => this.db.exec(`
      ALTER TABLE sessions ADD COLUMN title TEXT NOT NULL DEFAULT '新会话';
      ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'orchestrator'
        CHECK(kind IN ('orchestrator', 'side_chat', 'worker'));
      ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id);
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
      PRAGMA user_version = 2;
    `));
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
      (id, cwd, session_file, model, model_override, thinking_level, created_at, updated_at, title, kind, parent_session_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.id, record.cwd, record.sessionFile,
        record.model === null ? null : JSON.stringify(record.model),
        record.modelOverride === null ? null : JSON.stringify(record.modelOverride),
        record.thinkingLevel, record.createdAt, record.updatedAt, record.title, record.kind,
        record.parentSessionId);
    return record;
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? sessionFromRow(row) : undefined;
  }

  listSessions(): SessionRecord[] {
    return this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC, id').all().map(sessionFromRow);
  }

  private indexSearchDocument(sessionId: string, sourceKind: 'task' | 'event', sourceId: string, text: string): void {
    const result = this.db.prepare(`INSERT INTO search_documents
      (session_id, source_kind, source_id, text, normalized_text) VALUES (?, ?, ?, ?, ?)`)
      .run(sessionId, sourceKind, sourceId, text, normalizeSearchText(text));
    this.db.prepare(`INSERT INTO search_fts
      (rowid, session_id, source_kind, source_id, normalized_text) VALUES (?, ?, ?, ?, ?)`)
      .run(Number(result.lastInsertRowid), sessionId, sourceKind, sourceId, normalizeSearchText(text));
  }

  searchSessions(query: string): Array<{ session: SessionRecord; snippet: string | null }> {
    const needle = query.trim();
    if (!needle) return this.listSessions().filter(session => session.kind === 'orchestrator')
      .slice(0, 50).map(session => ({ session, snippet: null }));
    const normalizedNeedle = normalizeSearchText(needle);
    const sessions = this.db.prepare(`
      SELECT * FROM sessions WHERE kind = 'orchestrator' ORDER BY updated_at DESC, id
    `).all().map(sessionFromRow);
    const sessionById = new Map(sessions.map(session => [session.id, session]));
    const matches = new Map<string, { session: SessionRecord; snippet: string | null }>();
    const contentRows = ([...normalizedNeedle].length >= 3
      ? this.db.prepare(`
        SELECT documents.session_id, documents.text
        FROM search_fts
        JOIN search_documents documents ON documents.rowid = search_fts.rowid
        JOIN sessions ON sessions.id = documents.session_id
        WHERE search_fts MATCH ? AND sessions.kind = 'orchestrator'
        ORDER BY sessions.updated_at DESC, documents.rowid DESC
        LIMIT 1000
      `).all(`"${normalizedNeedle.replaceAll('"', '""')}"`)
      : this.db.prepare(`
        SELECT documents.session_id, documents.text
        FROM search_documents documents
        JOIN sessions ON sessions.id = documents.session_id
        WHERE sessions.kind = 'orchestrator' AND instr(documents.normalized_text, ?) > 0
        ORDER BY sessions.updated_at DESC, documents.rowid DESC
        LIMIT 1000
      `).all(normalizedNeedle)) as Array<{ session_id: string; text: string }>;
    for (const row of contentRows) {
      if (matches.has(row.session_id)) continue;
      const session = sessionById.get(row.session_id)!;
      matches.set(row.session_id, { session, snippet: searchSnippet(row.text, needle) });
    }
    for (const session of sessions) {
      if (matches.size >= 50) break;
      const title = normalizeSearchText(session.title);
      if (title.includes(normalizedNeedle) && !matches.has(session.id)) {
        matches.set(session.id, { session, snippet: null });
      }
    }
    return [...matches.values()]
      .sort((left, right) =>
        right.session.updatedAt.localeCompare(left.session.updatedAt) || left.session.id.localeCompare(right.session.id))
      .slice(0, 50);
  }

  deleteSession(id: string): string[] {
    return this.transaction(() => {
      const rows = this.db.prepare(`WITH RECURSIVE descendants(id, depth) AS (
        SELECT id, 0 FROM sessions WHERE id = ?
        UNION ALL SELECT sessions.id, descendants.depth + 1 FROM sessions
          JOIN descendants ON sessions.parent_session_id = descendants.id
      ) SELECT id FROM descendants ORDER BY depth DESC`).all(id);
      const deletedIds = rows.map(row => row.id as string);
      if (deletedIds.length) {
        const placeholders = deletedIds.map(() => '?').join(', ');
        this.db.prepare(`DELETE FROM search_fts WHERE session_id IN (${placeholders})`).run(...deletedIds);
      }
      for (const sessionId of deletedIds) {
        this.db.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId);
        this.db.prepare('DELETE FROM usage WHERE session_id = ?').run(sessionId);
        this.db.prepare('DELETE FROM tasks WHERE session_id = ?').run(sessionId);
        this.db.prepare('DELETE FROM terminals WHERE session_id = ?').run(sessionId);
        this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      }
      return deletedIds;
    });
  }

  renameSession(id: string, title: string): SessionRecord {
    const row = this.db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? RETURNING *')
      .get(title, new Date().toISOString(), id);
    if (!row) throw new Error(`Session does not exist: ${id}`);
    return sessionFromRow(row);
  }

  updateSessionModel(
    id: string,
    model: ModelSelection,
    thinkingLevel: SessionRecord['thinkingLevel'],
    modelOverride: ModelSelection | null,
  ): SessionRecord {
    const row = this.db.prepare(`UPDATE sessions
      SET model = ?, model_override = ?, thinking_level = ?, model_change_pending = 1, updated_at = ?
      WHERE id = ? RETURNING *`)
      .get(
        JSON.stringify(model),
        modelOverride === null ? null : JSON.stringify(modelOverride),
        thinkingLevel,
        new Date().toISOString(),
        id,
      );
    if (!row) throw new Error(`Session does not exist: ${id}`);
    return sessionFromRow(row);
  }

  pendingSessionModel(id: string): { model: ModelSelection; thinkingLevel: SessionRecord['thinkingLevel'] } | null {
    const row = this.db.prepare('SELECT model, thinking_level FROM sessions WHERE id = ? AND model_change_pending = 1').get(id);
    return row ? { model: JSON.parse(row.model as string) as ModelSelection, thinkingLevel: row.thinking_level as SessionRecord['thinkingLevel'] } : null;
  }

  confirmSessionModel(id: string, model: ModelSelection, thinkingLevel: SessionRecord['thinkingLevel']): void {
    this.db.prepare(`UPDATE sessions SET model_change_pending = 0
      WHERE id = ? AND model = ? AND thinking_level IS ?`)
      .run(id, JSON.stringify(model), thinkingLevel);
  }

  cancelSessionModelChange(
    id: string,
    pending: { model: ModelSelection; thinkingLevel: SessionRecord['thinkingLevel'] },
    applied: { model: ModelSelection | null; thinkingLevel: SessionRecord['thinkingLevel'] },
  ): SessionRecord | undefined {
    const row = this.db.prepare(`UPDATE sessions
      SET model_change_pending = 0, model = ?, model_override = NULL, thinking_level = ?
      WHERE id = ? AND model_change_pending = 1 AND model = ? AND thinking_level IS ?
      RETURNING *`).get(
      applied.model === null ? null : JSON.stringify(applied.model), applied.thinkingLevel,
      id, JSON.stringify(pending.model), pending.thinkingLevel,
    );
    return row ? sessionFromRow(row) : undefined;
  }

  updateSessionRuntime(
    id: string,
    sessionFile: string,
    model: ModelSelection | null,
    thinkingLevel: SessionRecord['thinkingLevel'],
  ): void {
    const result = this.db.prepare(`UPDATE sessions
      SET session_file = ?, model = CASE WHEN model_change_pending = 0 THEN ? ELSE model END,
        thinking_level = CASE WHEN model_change_pending = 0 THEN ? ELSE thinking_level END, updated_at = ?
      WHERE id = ?`)
      .run(
        sessionFile,
        model === null ? null : JSON.stringify(model),
        thinkingLevel,
        new Date().toISOString(),
        id,
      );
    if (result.changes !== 1) throw new Error(`Session does not exist: ${id}`);
  }

  createTask(record: TaskRecord): TaskRecord {
    this.db.prepare(`INSERT INTO tasks
      (id, session_id, client_id, kind, text, title, status, error, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.id, record.sessionId, record.clientId, record.kind, record.text, taskTitle(record.text),
        record.status, record.error, record.createdAt, record.finishedAt);
    this.indexSearchDocument(record.sessionId, 'task', record.id, record.text);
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

  listAllTasks(): TaskRecord[] {
    return this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC').all().map(taskFromRow);
  }

  listTaskSummaries(): TaskSummary[] {
    return this.db.prepare(`SELECT id, session_id, kind, title, status, error, created_at, finished_at
      FROM tasks ORDER BY created_at DESC, rowid DESC`).all().map(row => ({
      id: row.id as string,
      sessionId: row.session_id as string,
      kind: row.kind as TaskSummary['kind'],
      title: row.title as string,
      status: row.status as TaskStatus,
      error: row.error as string | null,
      createdAt: row.created_at as string,
      finishedAt: row.finished_at as string | null,
    }));
  }

  createTerminal(record: TerminalRecord): void {
    this.db.prepare(`INSERT INTO terminals
      (id, session_id, command, status, exit_code, error, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.id, record.sessionId, record.command, record.status, record.exitCode, record.error, record.startedAt, record.finishedAt);
  }

  getTerminal(id: string): TerminalRecord | undefined {
    const row = this.db.prepare('SELECT * FROM terminals WHERE id = ?').get(id);
    return row ? terminalFromRow(row) : undefined;
  }

  listTerminals(sessionId: string): TerminalRecord[] {
    return this.db.prepare('SELECT * FROM terminals WHERE session_id = ? ORDER BY started_at, rowid').all(sessionId).map(terminalFromRow);
  }

  finishTerminal(id: string, status: Exclude<TerminalRecord['status'], 'running'>, exitCode: number | null, error: string | null): TerminalRecord {
    const row = this.db.prepare(`UPDATE terminals SET status = ?, exit_code = ?, error = ?, finished_at = ?
      WHERE id = ? AND status = 'running' RETURNING *`).get(status, exitCode, error, new Date().toISOString(), id);
    if (!row) throw new Error(`Terminal is not running: ${id}`);
    return terminalFromRow(row);
  }

  recoverTerminals(): TerminalRecord[] {
    return this.transaction(() => {
      const records = this.db.prepare(`UPDATE terminals SET status = 'aborted', error = 'Server restarted while the terminal was running.',
        finished_at = ? WHERE status = 'running' RETURNING *`).all(new Date().toISOString()).map(terminalFromRow);
      for (const record of records) this.appendEvent(record.sessionId, null, 'terminal.exited', { ...record, terminalId: record.id });
      return records;
    });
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
    const id = Number(result.lastInsertRowid);
    const searchable = type === 'pi.message_end' ? searchableMessageText(data) : null;
    if (searchable !== null) this.indexSearchDocument(sessionId, 'event', String(id), searchable);
    return { id, sessionId, taskId, type, data, createdAt };
  }

  listEvents(sessionId: string, afterId: number, limit = 500): EventRecord[] {
    return this.db.prepare('SELECT * FROM events WHERE session_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(sessionId, afterId, limit).map(eventFromRow);
  }

  getConversationCheckpoint(sessionId: string): ConversationHistory | undefined {
    const row = this.db.prepare('SELECT history FROM conversation_checkpoints WHERE session_id = ?').get(sessionId);
    return row && JSON.parse(row.history as string) as ConversationHistory;
  }

  saveConversationCheckpoint(sessionId: string, history: ConversationHistory): void {
    this.db.prepare(`
      INSERT INTO conversation_checkpoints (session_id, cursor, history) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET cursor = excluded.cursor, history = excluded.history
      WHERE excluded.cursor > conversation_checkpoints.cursor
    `).run(sessionId, history.cursor, JSON.stringify(history));
  }

  listConversationEvents(sessionId: string, afterId: number, throughId: number): {
    events: EventRecord[]; cursor: number;
  } {
    const headers = this.db.prepare(`
      SELECT id, type, task_id FROM events WHERE session_id = ? AND id > ? AND id <= ?
      ORDER BY id LIMIT 1024
    `).all(sessionId, afterId, throughId) as Array<{ id: number; type: string; task_id: string | null }>;
    const read = this.db.prepare('SELECT * FROM events WHERE id = ?');
    const firstAssistant = this.db.prepare(`
      SELECT id FROM events WHERE session_id = ? AND id >= ? AND id <= ?
        AND json_extract(data, '$.message.role') = 'assistant' ORDER BY id LIMIT 1
    `);
    const lastAssistant = this.db.prepare(`
      SELECT id FROM events WHERE session_id = ? AND id >= ? AND id <= ?
        AND json_extract(data, '$.message.role') = 'assistant' ORDER BY id DESC LIMIT 1
    `);
    const firstVisible = this.db.prepare(`
      SELECT id FROM events WHERE session_id = ? AND id > ? AND id < ?
        AND json_extract(data, '$.message.role') = 'assistant'
        AND CASE json_type(data, '$.message.content')
          WHEN 'text' THEN has_visible_text(json_extract(data, '$.message.content'))
          WHEN 'array' THEN EXISTS (
            SELECT 1 FROM json_each(events.data, '$.message.content')
            WHERE json_extract(value, '$.type') = 'text' AND has_visible_text(json_extract(value, '$.text'))
          )
        END
      ORDER BY id LIMIT 1
    `);
    const events: EventRecord[] = [];
    for (let index = 0; index < headers.length;) {
      const first = headers[index]!;
      if (first.type !== 'pi.message_update') {
        events.push(eventFromRow(read.get(first.id)!));
        index++;
        continue;
      }
      let end = index + 1;
      while (headers[end]?.type === first.type && headers[end]?.task_id === first.task_id) end++;
      if (end - index <= 3) {
        for (; index < end; index++) events.push(eventFromRow(read.get(headers[index]!.id)!));
        continue;
      }
      const last = headers[end - 1]!;
      index = end;
      const opening = firstAssistant.get(sessionId, first.id, last.id)?.id as number | undefined;
      if (opening === undefined) continue;
      events.push(eventFromRow(read.get(opening)!));
      const closing = lastAssistant.get(sessionId, opening, last.id)!.id as number;
      if (opening === closing) continue;
      // A run can change the reply's identity, first visible text time, and final content.
      const visible = firstVisible.get(sessionId, opening, closing)?.id as number | undefined;
      if (visible !== undefined) events.push(eventFromRow(read.get(visible)!));
      events.push(eventFromRow(read.get(closing)!));
    }
    return { events, cursor: headers.at(-1)?.id ?? throughId };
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
