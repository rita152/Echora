import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readStoredPrompt, type ConversationHistory } from './conversation.js';
import {
  formatBoardGitHubSourceKey,
  type AgentHarnessId,
  type BoardColumn,
  type BoardGitHubSource,
  type BoardItemRecord,
  type BoardPriority,
  type DraftTaskConfig,
  type EventRecord,
  type GitHubChecksSummary,
  type GitHubLinkSource,
  type GitHubSessionLinkRecord,
  type ImageAnnotation,
  type ImageAssetSummary,
  type ImageComment,
  type ImageSourceMetadata,
  type ModelSelection,
  type ScheduleRule,
  type ScheduledNotificationRecord,
  type ScheduledRunStatus,
  type ScheduledRunTriggerKind,
  type ScheduledTaskMode,
  type ScheduledTaskRecord,
  type ScheduledTaskRunLogEntry,
  type ScheduledTaskRunRecord,
  type ScheduledTaskSource,
  type ScheduledTaskStatus,
  type SessionRecord,
  type TaskRecord,
  type TaskStatus,
  type TaskSummary,
  type TerminalRecord,
  type ThinkingLevel,
  type UsageAgentRole,
  type UsageClientBreakdown,
  type UsageDeviceBreakdown,
  type UsageHarnessBreakdown,
  type UsageQuery,
  type UsageRecord,
  type UsageReport,
  type UsageReportQuery,
  type UsageRoleBreakdown,
  type UsageSessionBreakdown,
  type UsageSummary,
  type UsageTotalsWithRequests,
  type WorktreeRecord,
  type WorktreeRecordStatus,
  type WorktreeSyncRecord,
  type WorktreeSyncStrategy,
} from './domain.js';

type Row = Record<string, unknown>;
type FinishedTaskStatus = Exclude<TaskStatus, 'queued' | 'running'>;

function sessionFromRow(row: Row): SessionRecord {
  const harnessConfigRaw = row.harness_config_json as string | null | undefined;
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
    projectId: row.project_id as string | null,
    worktreeId: row.worktree_id as string | null,
    harness: (row.harness as AgentHarnessId | undefined) ?? 'pi',
    externalSessionId: (row.external_session_id as string | null | undefined) ?? null,
    harnessConfig: harnessConfigRaw ? JSON.parse(harnessConfigRaw) as Record<string, unknown> : null,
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

function taskSummaryFromRow(row: Row): TaskSummary {
  return {
    id: row.id as string,
    sessionId: row.session_id as string,
    kind: row.kind as TaskSummary['kind'],
    title: row.title as string,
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

function extractMessageText(content: unknown): string | null {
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

function searchableMessageText(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as { message?: unknown; role?: unknown; text?: unknown; content?: unknown };
  if (typeof record.message === 'object' && record.message !== null) {
    const { role, content } = record.message as { role?: unknown; content?: unknown };
    if (role !== 'user' && role !== 'assistant') return null;
    return extractMessageText(content);
  }
  if (record.role === 'user' || record.role === 'assistant') {
    if (typeof record.text === 'string') return record.text;
    if (record.content !== undefined) return extractMessageText(record.content);
  }
  return null;
}

function usageTotalsFromRow(row: Row): UsageTotalsWithRequests {
  return {
    requests: Number(row.requests ?? 0),
    input: Number(row.input ?? 0),
    output: Number(row.output ?? 0),
    cacheRead: Number(row.cacheRead ?? 0),
    cacheWrite: Number(row.cacheWrite ?? 0),
    totalTokens: Number(row.totalTokens ?? 0),
    cost: Number(row.cost ?? 0),
  };
}

function parseCsvColumn(value: unknown): string[] {
  return typeof value === 'string' && value ? value.split(',').filter(Boolean).sort() : [];
}

function searchSnippet(text: string, needle: string): string {
  const position = normalizeSearchText(text).indexOf(normalizeSearchText(needle));
  const start = Math.max(0, position - 48);
  const end = Math.min(text.length, Math.max(0, position) + needle.length + 100);
  return `${start ? '…' : ''}${text.slice(start, end).replaceAll(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
}

export interface UpsertGitHubLinkInput {
  id?: string;
  sessionId?: string | null;
  worktreeId?: string | null;
  repository: string;
  host: string;
  issueNumber?: number | null;
  issueTitle?: string | null;
  issueUrl?: string | null;
  issueState?: 'OPEN' | 'CLOSED' | null;
  prNumber?: number | null;
  prTitle?: string | null;
  prUrl?: string | null;
  prState?: 'OPEN' | 'CLOSED' | 'MERGED' | null;
  prIsDraft?: boolean;
  prHeadRef?: string | null;
  prBaseRef?: string | null;
  prHeadOid?: string | null;
  prMergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  prReviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  checksSummary?: GitHubChecksSummary | null;
  commentCount?: number;
  commitCount?: number;
  linkSource: GitHubLinkSource;
  syncedAt?: string | null;
}

function gitHubLinkFromRow(row: Row): GitHubSessionLinkRecord {
  const checksRaw = row.checks_json as string | null;
  return {
    id: row.id as string,
    sessionId: row.session_id as string | null,
    worktreeId: row.worktree_id as string | null,
    repository: row.repository as string,
    host: row.host as string,
    issueNumber: row.issue_number as number | null,
    issueTitle: row.issue_title as string | null,
    issueUrl: row.issue_url as string | null,
    issueState: row.issue_state as GitHubSessionLinkRecord['issueState'],
    prNumber: row.pr_number as number | null,
    prTitle: row.pr_title as string | null,
    prUrl: row.pr_url as string | null,
    prState: row.pr_state as GitHubSessionLinkRecord['prState'],
    prIsDraft: Boolean(row.pr_is_draft),
    prHeadRef: row.pr_head_ref as string | null,
    prBaseRef: row.pr_base_ref as string | null,
    prHeadOid: row.pr_head_oid as string | null,
    prMergeable: row.pr_mergeable as GitHubSessionLinkRecord['prMergeable'],
    prReviewDecision: row.pr_review_decision as GitHubSessionLinkRecord['prReviewDecision'],
    checksSummary: checksRaw === null ? null : JSON.parse(checksRaw) as GitHubChecksSummary,
    commentCount: row.comment_count as number,
    commitCount: row.commit_count as number,
    linkSource: row.link_source as GitHubLinkSource,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    syncedAt: row.synced_at as string | null,
  };
}

function boardItemFromRow(row: Row): BoardItemRecord {
  const draftRaw = row.draft_config_json as string | null;
  const githubSourceRaw = row.github_source_json as string | null;
  return {
    id: row.id as string,
    projectId: row.project_id as string | null,
    title: row.title as string,
    notes: row.notes as string,
    columnOverride: row.column_override as BoardColumn | null,
    sortOrder: row.sort_order as number,
    priority: row.priority as BoardPriority,
    dueDate: row.due_date as string | null,
    goal: row.goal as string | null,
    pinned: Boolean(row.pinned),
    archived: Boolean(row.archived),
    sessionId: row.session_id as string | null,
    worktreeId: row.worktree_id as string | null,
    githubLinkId: row.github_link_id as string | null,
    githubSource: githubSourceRaw === null ? null : JSON.parse(githubSourceRaw) as BoardGitHubSource,
    scheduleId: row.schedule_id as string | null,
    draftConfig: draftRaw === null ? null : JSON.parse(draftRaw) as DraftTaskConfig,
    reviewSeenAt: row.review_seen_at as string | null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    completedAt: row.completed_at as string | null,
  };
}

function linkSourcePriority(source: GitHubLinkSource): number {
  if (source === 'manual') return 4;
  if (source === 'handoff') return 3;
  if (source === 'closing_reference') return 2;
  return 1;
}

export interface StoredImageAssetRow {
  id: string;
  lookupKey: string | null;
  sessionId: string | null;
  name: string;
  originalMimeType: string;
  originalFile: string;
  compositeMimeType: string;
  compositeFile: string;
  annotations: ImageAnnotation[];
  comments: ImageComment[];
  metadata: ImageSourceMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertImageAssetInput {
  id: string;
  lookupKey?: string | null;
  sessionId?: string | null;
  name: string;
  originalMimeType?: string;
  originalFile?: string;
  compositeMimeType: string;
  compositeFile: string;
  annotations: ImageAnnotation[];
  comments: ImageComment[];
  metadata: ImageSourceMetadata;
}

function imageAssetRowFromDb(row: Row): StoredImageAssetRow {
  return {
    id: row.id as string,
    lookupKey: row.lookup_key as string | null,
    sessionId: row.session_id as string | null,
    name: row.name as string,
    originalMimeType: row.original_mime_type as string,
    originalFile: row.original_file as string,
    compositeMimeType: row.composite_mime_type as string,
    compositeFile: row.composite_file as string,
    annotations: JSON.parse(row.annotations_json as string) as ImageAnnotation[],
    comments: JSON.parse(row.comments_json as string) as ImageComment[],
    metadata: JSON.parse(row.metadata_json as string) as ImageSourceMetadata,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

export function toImageAssetSummary(row: StoredImageAssetRow): ImageAssetSummary {
  return {
    id: row.id,
    lookupKey: row.lookupKey,
    sessionId: row.sessionId,
    name: row.name,
    originalMimeType: row.originalMimeType,
    compositeMimeType: row.compositeMimeType,
    annotations: row.annotations,
    comments: row.comments,
    metadata: row.metadata,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function scheduledTaskFromRow(row: Row): ScheduledTaskRecord {
  return {
    id: row.id as string,
    title: row.title as string,
    mode: row.mode as ScheduledTaskMode,
    source: row.source as ScheduledTaskSource,
    createdBySessionId: row.created_by_session_id as string | null,
    clientId: row.client_id as string,
    sessionId: row.session_id as string | null,
    projectId: row.project_id as string | null,
    projectName: row.project_name as string | null,
    initialContext: row.initial_context as string | null,
    deviceId: row.device_id as string,
    deviceName: row.device_name as string,
    cwd: row.cwd as string | null,
    workspaceMode: row.workspace_mode as 'local' | 'worktree',
    worktreeBaseRef: row.worktree_base_ref as string | null,
    model: row.model === null ? null : JSON.parse(row.model as string) as ModelSelection,
    thinkingLevel: row.thinking_level as ThinkingLevel | null,
    harness: (row.harness as AgentHarnessId | null | undefined) ?? null,
    prompt: row.prompt as string,
    rule: JSON.parse(row.rule_json as string) as ScheduleRule,
    naturalLanguage: row.natural_language as string | null,
    timezone: row.timezone as string,
    status: row.status as ScheduledTaskStatus,
    nextRunAt: row.next_run_at as string | null,
    lastRunAt: row.last_run_at as string | null,
    lastRunStatus: row.last_run_status as ScheduledRunStatus | null,
    lastRunId: row.last_run_id as string | null,
    lastSessionId: row.last_session_id as string | null,
    lastError: row.last_error as string | null,
    runCount: row.run_count as number,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function scheduledTaskRunFromRow(row: Row): ScheduledTaskRunRecord {
  return {
    id: row.id as string,
    scheduleId: row.schedule_id as string,
    triggerKind: row.trigger_kind as ScheduledRunTriggerKind,
    status: row.status as ScheduledRunStatus,
    sessionId: row.session_id as string | null,
    taskId: row.task_id as string | null,
    cwd: row.cwd as string | null,
    branch: row.branch as string | null,
    startedAt: row.started_at as string,
    finishedAt: row.finished_at as string | null,
    error: row.error as string | null,
    summary: row.summary as string | null,
    logs: JSON.parse(row.logs_json as string) as ScheduledTaskRunLogEntry[],
  };
}

function scheduledNotificationFromRow(row: Row): ScheduledNotificationRecord {
  return {
    id: row.id as string,
    scheduleId: row.schedule_id as string,
    runId: row.run_id as string,
    scheduleTitle: row.schedule_title as string,
    mode: row.mode as ScheduledTaskMode,
    sessionId: row.session_id as string | null,
    taskId: row.task_id as string | null,
    status: row.status as ScheduledNotificationRecord['status'],
    summary: row.summary as string | null,
    error: row.error as string | null,
    deviceId: row.device_id as string,
    deviceName: row.device_name as string,
    createdAt: row.created_at as string,
    readAt: row.read_at as string | null,
  };
}

export interface StoredDeviceWorktreeConfig {
  deviceId: string;
  defaultRoot: string | null;
  branchPrefix: string;
  updatedAt: string;
}

function deviceWorktreeConfigFromRow(row: Row): StoredDeviceWorktreeConfig {
  return {
    deviceId: row.device_id as string,
    defaultRoot: row.default_root as string | null,
    branchPrefix: row.branch_prefix as string,
    updatedAt: row.updated_at as string,
  };
}

function worktreeRecordFromRow(row: Row): WorktreeRecord {
  return {
    id: row.id as string,
    deviceId: row.device_id as string,
    repoRoot: row.repo_root as string,
    path: row.path as string,
    branch: row.branch as string | null,
    baseRef: row.base_ref as string | null,
    baseCommit: row.base_commit as string | null,
    title: row.title as string | null,
    projectId: row.project_id as string | null,
    retained: Boolean(row.retained),
    status: row.status as WorktreeRecordStatus,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function worktreeSyncRecordFromRow(row: Row): WorktreeSyncRecord {
  return {
    id: row.id as string,
    strategy: row.strategy as WorktreeSyncStrategy,
    sourceDeviceId: row.source_device_id as string,
    sourceDeviceName: row.source_device_name as string,
    sourcePlatform: row.source_platform as string,
    sourcePath: row.source_path as string,
    sourceBranch: row.source_branch as string | null,
    sourceCommit: row.source_commit as string,
    targetDeviceId: row.target_device_id as string,
    targetDeviceName: row.target_device_name as string,
    targetPlatform: row.target_platform as string,
    targetRepoRoot: row.target_repo_root as string,
    targetPath: row.target_path as string,
    targetBranch: row.target_branch as string | null,
    targetCommit: row.target_commit as string,
    exactCommitMatch: Boolean(row.exact_commit_match),
    verifyCommand: row.verify_command as string | null,
    verifyStatus: row.verify_status as WorktreeSyncRecord['verifyStatus'],
    verifyExitCode: row.verify_exit_code as number | null,
    verifyStdout: row.verify_stdout as string | null,
    verifyStderr: row.verify_stderr as string | null,
    status: row.status as WorktreeSyncRecord['status'],
    error: row.error as string | null,
    createdAt: row.created_at as string,
    finishedAt: row.finished_at as string | null,
  };
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
      const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
      if (version === 0) this.createSchema();
      else if (version < 1 || version > 15) {
        throw new Error(`Unsupported database schema version: ${version}`);
      }
      if (version < 2) this.migrateDesktopSchema();
      if (version < 3) this.migrateModelPreferences();
      if (version < 4) this.migrateConversationCheckpoints();
      if (version < 5) this.migrateSearchDocuments();
      if (version < 6) this.migrateTaskTitles();
      if (version < 7) this.migrateSearchIndex();
      if (version < 8) this.migrateGitHubLinks();
      if (version < 9) this.migrateImageAssets();
      if (version < 10) this.migrateScheduledTasks();
      if (version < 11) this.migrateWorktrees();
      if (version < 12) this.migrateUsageAttribution();
      if (version < 13) this.migrateBoardSchema();
      if (version < 14) this.migrateBoardGitHubSource();
      if (version < 15) this.migrateMultiHarness();
      this.db.function('has_visible_text', { deterministic: true },
        value => typeof value === 'string' && /\S/.test(value) ? 1 : 0);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private hasTable(name: string): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  }

  private tableColumns(table: string): Set<string> {
    return new Set(
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(col => col.name),
    );
  }

  private migrateBoardSchema(): void {
    const hasSessions = this.hasTable('sessions');
    const hasWorktrees = this.hasTable('worktrees');
    const hasGitHubLinks = this.hasTable('github_links');

    let rebuildGitHubLinks = false;
    if (hasGitHubLinks) {
      const ghCols = this.db.prepare('PRAGMA table_info(github_links)').all() as Array<{ name: string; notnull: number }>;
      const hasWorktreeId = ghCols.some(col => col.name === 'worktree_id');
      const sessionCol = ghCols.find(col => col.name === 'session_id');
      if (!hasWorktreeId || sessionCol?.notnull !== 0) {
        rebuildGitHubLinks = true;
      }
    }

    if (rebuildGitHubLinks) {
      this.db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
    }
    try {
      this.transaction(() => {
        if (hasSessions) {
          const sessionCols = this.tableColumns('sessions');
          if (!sessionCols.has('project_id')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN project_id TEXT');
          }
          if (!sessionCols.has('worktree_id')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL');
          }
          this.db.exec(`
            CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_id);
            CREATE INDEX IF NOT EXISTS sessions_worktree ON sessions(worktree_id);
          `);
          if (hasWorktrees) {
            this.db.exec(`
              UPDATE sessions
              SET
                worktree_id = COALESCE(
                  worktree_id,
                  (SELECT w.id FROM worktrees w WHERE w.path = sessions.cwd LIMIT 1)
                ),
                project_id = COALESCE(
                  project_id,
                  (SELECT w.project_id FROM worktrees w WHERE w.path = sessions.cwd LIMIT 1)
                )
              WHERE worktree_id IS NULL OR project_id IS NULL;
            `);
          }
        }

        if (rebuildGitHubLinks) {
          this.db.exec(`
            CREATE TABLE github_links_v13 (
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
            INSERT INTO github_links_v13 (
              id, session_id, worktree_id, repository, host,
              issue_number, issue_title, issue_url, issue_state,
              pr_number, pr_title, pr_url, pr_state, pr_is_draft,
              pr_head_ref, pr_base_ref, pr_head_oid, pr_mergeable, pr_review_decision,
              checks_json, comment_count, commit_count, link_source, unlinked,
              created_at, updated_at, synced_at
            )
            SELECT
              gl.id,
              gl.session_id,
              ${hasSessions ? '(SELECT s.worktree_id FROM sessions s WHERE s.id = gl.session_id)' : 'NULL'},
              gl.repository, gl.host,
              gl.issue_number, gl.issue_title, gl.issue_url, gl.issue_state,
              gl.pr_number, gl.pr_title, gl.pr_url, gl.pr_state, gl.pr_is_draft,
              gl.pr_head_ref, gl.pr_base_ref, gl.pr_head_oid, gl.pr_mergeable, gl.pr_review_decision,
              gl.checks_json, gl.comment_count, gl.commit_count, gl.link_source, gl.unlinked,
              gl.created_at, gl.updated_at, gl.synced_at
            FROM github_links gl;
            DROP TABLE github_links;
            ALTER TABLE github_links_v13 RENAME TO github_links;
            CREATE INDEX IF NOT EXISTS github_links_session ON github_links(session_id, updated_at DESC);
            CREATE INDEX IF NOT EXISTS github_links_worktree ON github_links(worktree_id, updated_at DESC);
            CREATE INDEX IF NOT EXISTS github_links_issue ON github_links(host, repository, issue_number);
            CREATE INDEX IF NOT EXISTS github_links_pr ON github_links(host, repository, pr_number);
          `);
        } else if (hasGitHubLinks) {
          this.db.exec(`
            CREATE INDEX IF NOT EXISTS github_links_session ON github_links(session_id, updated_at DESC);
            CREATE INDEX IF NOT EXISTS github_links_worktree ON github_links(worktree_id, updated_at DESC);
          `);
        }

        this.db.exec(`
          CREATE TABLE IF NOT EXISTS board_items (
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
            completed_at TEXT
          ) STRICT;
          CREATE INDEX IF NOT EXISTS board_items_project_sort ON board_items(project_id, archived, sort_order);
          CREATE INDEX IF NOT EXISTS board_items_session ON board_items(session_id);
          CREATE INDEX IF NOT EXISTS board_items_worktree ON board_items(worktree_id);
          CREATE INDEX IF NOT EXISTS board_items_github_link ON board_items(github_link_id);
          PRAGMA user_version = 13;
        `);
      });
    } finally {
      if (rebuildGitHubLinks) {
        this.db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;');
      }
    }
  }

  private migrateBoardGitHubSource(): void {
    this.transaction(() => {
      if (this.hasTable('board_items')) {
        const cols = this.tableColumns('board_items');
        if (!cols.has('github_source_key')) {
          this.db.exec('ALTER TABLE board_items ADD COLUMN github_source_key TEXT');
        }
        if (!cols.has('github_source_json')) {
          this.db.exec('ALTER TABLE board_items ADD COLUMN github_source_json TEXT');
        }
        this.db.exec('CREATE INDEX IF NOT EXISTS board_items_github_source ON board_items(github_source_key)');
      }
      this.db.exec('PRAGMA user_version = 14;');
    });
  }

  private migrateMultiHarness(): void {
    const hasSessions = this.hasTable('sessions');
    const hasScheduledTasks = this.hasTable('scheduled_tasks');
    const hasUsage = this.hasTable('usage');
    const needsRebuild = hasSessions || hasScheduledTasks;

    if (needsRebuild) {
      this.db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
    }
    try {
      this.transaction(() => {
        if (hasSessions) {
          const cols = this.tableColumns('sessions');
          const harnessExpr = cols.has('harness')
            ? "COALESCE(NULLIF(trim(harness), ''), 'pi')"
            : "'pi'";
          const externalIdExpr = cols.has('external_session_id') ? 'external_session_id' : 'NULL';
          const harnessConfigExpr = cols.has('harness_config_json') ? 'harness_config_json' : 'NULL';
          this.db.exec(`
            CREATE TABLE sessions_v15 (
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
              thinking_level TEXT CHECK(thinking_level IS NULL OR length(trim(thinking_level)) > 0),
              model_change_pending INTEGER NOT NULL DEFAULT 0,
              project_id TEXT,
              worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
              harness TEXT NOT NULL DEFAULT 'pi' CHECK(harness IN ('pi', 'codex', 'claude-code', 'antigravity')),
              external_session_id TEXT,
              harness_config_json TEXT
            ) STRICT;
            INSERT INTO sessions_v15 (
              id, cwd, session_file, model, created_at, updated_at,
              title, kind, parent_session_id, model_override, thinking_level, model_change_pending,
              project_id, worktree_id, harness, external_session_id, harness_config_json
            )
            SELECT
              id, cwd, session_file, model, created_at, updated_at,
              title, kind, parent_session_id, model_override, thinking_level, model_change_pending,
              project_id, worktree_id, ${harnessExpr}, ${externalIdExpr}, ${harnessConfigExpr}
            FROM sessions;
            DROP TABLE sessions;
            ALTER TABLE sessions_v15 RENAME TO sessions;
            CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_id);
            CREATE INDEX IF NOT EXISTS sessions_worktree ON sessions(worktree_id);
            CREATE INDEX IF NOT EXISTS sessions_harness ON sessions(harness);
          `);
        }

        if (hasScheduledTasks) {
          const cols = this.tableColumns('scheduled_tasks');
          const harnessExpr = cols.has('harness')
            ? "COALESCE(NULLIF(trim(harness), ''), 'pi')"
            : "'pi'";
          this.db.exec(`
            CREATE TABLE scheduled_tasks_v15 (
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
              thinking_level TEXT CHECK(thinking_level IS NULL OR length(trim(thinking_level)) > 0),
              harness TEXT CHECK(harness IS NULL OR harness IN ('pi', 'codex', 'claude-code', 'antigravity')),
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
            INSERT INTO scheduled_tasks_v15 (
              id, title, mode, source, created_by_session_id, client_id,
              session_id, project_id, project_name, initial_context,
              device_id, device_name, cwd, workspace_mode, worktree_base_ref,
              model, thinking_level, harness, prompt, rule_json, natural_language, timezone,
              status, next_run_at, last_run_at, last_run_status, last_run_id,
              last_session_id, last_error, run_count, created_at, updated_at
            )
            SELECT
              id, title, mode, source, created_by_session_id, client_id,
              session_id, project_id, project_name, initial_context,
              device_id, device_name, cwd, workspace_mode, worktree_base_ref,
              model, thinking_level, ${harnessExpr}, prompt, rule_json, natural_language, timezone,
              status, next_run_at, last_run_at, last_run_status, last_run_id,
              last_session_id, last_error, run_count, created_at, updated_at
            FROM scheduled_tasks;
            DROP TABLE scheduled_tasks;
            ALTER TABLE scheduled_tasks_v15 RENAME TO scheduled_tasks;
            CREATE INDEX IF NOT EXISTS scheduled_tasks_status_next ON scheduled_tasks(status, next_run_at);
            CREATE INDEX IF NOT EXISTS scheduled_tasks_session ON scheduled_tasks(session_id);
          `);
        }

        if (hasUsage) {
          const usageCols = this.tableColumns('usage');
          if (!usageCols.has('harness')) {
            this.db.exec(`
              ALTER TABLE usage ADD COLUMN harness TEXT NOT NULL DEFAULT 'pi'
                CHECK(harness IN ('pi', 'codex', 'claude-code', 'antigravity'));
            `);
          }
          if (hasSessions) {
            this.db.exec(`
              UPDATE usage
              SET harness = COALESCE((SELECT s.harness FROM sessions s WHERE s.id = usage.session_id), 'pi');
            `);
          }
          this.db.exec('CREATE INDEX IF NOT EXISTS usage_harness_time ON usage(harness, created_at);');
        }

        this.db.exec('PRAGMA user_version = 15;');
      });
    } finally {
      if (needsRebuild) {
        this.db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;');
      }
    }
  }

  private migrateUsageAttribution(): void {
    this.transaction(() => {
      if (this.hasTable('tasks') && !this.tableColumns('tasks').has('schedule_id')) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN schedule_id TEXT');
      }
      if (this.hasTable('usage')) {
        const usageCols = this.tableColumns('usage');
        if (!usageCols.has('device_id')) {
          this.db.exec("ALTER TABLE usage ADD COLUMN device_id TEXT NOT NULL DEFAULT 'local'");
        }
        if (!usageCols.has('device_name')) {
          this.db.exec("ALTER TABLE usage ADD COLUMN device_name TEXT NOT NULL DEFAULT 'local'");
        }
        if (!usageCols.has('agent_role')) {
          this.db.exec("ALTER TABLE usage ADD COLUMN agent_role TEXT NOT NULL DEFAULT 'orchestrator' CHECK(agent_role IN ('orchestrator', 'worker', 'side_chat', 'scheduled'))");
        }
        if (!usageCols.has('root_session_id')) {
          this.db.exec('ALTER TABLE usage ADD COLUMN root_session_id TEXT');
        }
        if (!usageCols.has('schedule_id')) {
          this.db.exec('ALTER TABLE usage ADD COLUMN schedule_id TEXT');
        }
        this.db.exec(`
          UPDATE usage
          SET
            root_session_id = COALESCE(
              (SELECT COALESCE(s.parent_session_id, s.id) FROM sessions s WHERE s.id = usage.session_id),
              usage.session_id
            ),
            schedule_id = COALESCE(
              usage.schedule_id,
              (SELECT r.schedule_id FROM scheduled_task_runs r WHERE r.task_id = usage.task_id ORDER BY r.started_at DESC LIMIT 1)
            ),
            agent_role = CASE
              WHEN EXISTS (SELECT 1 FROM scheduled_task_runs r WHERE r.task_id = usage.task_id) THEN 'scheduled'
              ELSE COALESCE((SELECT s.kind FROM sessions s WHERE s.id = usage.session_id), 'orchestrator')
            END;
          CREATE INDEX IF NOT EXISTS usage_created_at ON usage(created_at);
          CREATE INDEX IF NOT EXISTS usage_device_time ON usage(device_id, created_at);
          CREATE INDEX IF NOT EXISTS usage_role_time ON usage(agent_role, created_at);
          CREATE INDEX IF NOT EXISTS usage_root_session ON usage(root_session_id, created_at);
        `);
      }
      this.db.exec('PRAGMA user_version = 12');
    });
  }

  private migrateWorktrees(): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS device_worktree_configs (
          device_id TEXT PRIMARY KEY,
          default_root TEXT,
          branch_prefix TEXT NOT NULL DEFAULT 'echora/',
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS worktrees (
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
        CREATE INDEX IF NOT EXISTS worktrees_repo ON worktrees(repo_root, updated_at DESC);
        CREATE INDEX IF NOT EXISTS worktrees_device ON worktrees(device_id, status);
        CREATE TABLE IF NOT EXISTS worktree_syncs (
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
        CREATE INDEX IF NOT EXISTS worktree_syncs_created ON worktree_syncs(created_at DESC);
        CREATE INDEX IF NOT EXISTS worktree_syncs_source ON worktree_syncs(source_path, created_at DESC);
        PRAGMA user_version = 11;
      `);
    });
  }

  private migrateScheduledTasks(): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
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
        CREATE INDEX IF NOT EXISTS scheduled_tasks_status_next ON scheduled_tasks(status, next_run_at);
        CREATE INDEX IF NOT EXISTS scheduled_tasks_session ON scheduled_tasks(session_id);
        CREATE TABLE IF NOT EXISTS scheduled_task_runs (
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
        CREATE INDEX IF NOT EXISTS scheduled_task_runs_schedule ON scheduled_task_runs(schedule_id, started_at DESC);
        CREATE INDEX IF NOT EXISTS scheduled_task_runs_task ON scheduled_task_runs(task_id);
        CREATE TABLE IF NOT EXISTS scheduled_notifications (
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
        CREATE INDEX IF NOT EXISTS scheduled_notifications_created ON scheduled_notifications(created_at DESC);
        PRAGMA user_version = 10;
      `);
    });
  }

  private migrateImageAssets(): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS image_assets (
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
        CREATE INDEX IF NOT EXISTS image_assets_session ON image_assets(session_id, updated_at DESC);
        CREATE TABLE IF NOT EXISTS session_task_images (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL,
          asset_id TEXT NOT NULL REFERENCES image_assets(id) ON DELETE CASCADE,
          PRIMARY KEY (task_id, ordinal)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS session_task_images_asset ON session_task_images(asset_id);
        PRAGMA user_version = 9;
      `);
    });
  }

  private migrateGitHubLinks(): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS github_links (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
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
          CHECK(issue_number IS NOT NULL OR pr_number IS NOT NULL)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS github_links_session ON github_links(session_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS github_links_issue ON github_links(host, repository, issue_number);
        CREATE INDEX IF NOT EXISTS github_links_pr ON github_links(host, repository, pr_number);
        PRAGMA user_version = 8;
      `);
    });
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
      if (this.hasTable('tasks')) {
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
      const tasks = this.hasTable('tasks') ? this.db.prepare('SELECT id, session_id, text FROM tasks').all() : [];
      for (const row of tasks) {
        insert.run(row.session_id as string, 'task', row.id as string, row.text as string,
          normalizeSearchText(row.text as string));
      }
      const events = this.hasTable('events')
        ? this.db.prepare("SELECT id, session_id, data FROM events WHERE type IN ('pi.message_end', 'agent.message_end')").all()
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
    const projectId = record.projectId ?? null;
    const worktreeId = record.worktreeId ?? null;
    const harness: AgentHarnessId = record.harness ?? 'pi';
    const externalSessionId = record.externalSessionId ?? null;
    const harnessConfig = record.harnessConfig ?? null;
    this.db.prepare(`INSERT INTO sessions
      (id, cwd, session_file, model, model_override, thinking_level, project_id, worktree_id, harness, external_session_id, harness_config_json, created_at, updated_at, title, kind, parent_session_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        record.id,
        record.cwd,
        record.sessionFile,
        record.model === null ? null : JSON.stringify(record.model),
        record.modelOverride === null ? null : JSON.stringify(record.modelOverride),
        record.thinkingLevel,
        projectId,
        worktreeId,
        harness,
        externalSessionId,
        harnessConfig === null ? null : JSON.stringify(harnessConfig),
        record.createdAt,
        record.updatedAt,
        record.title,
        record.kind,
        record.parentSessionId,
      );
    return { ...record, projectId, worktreeId, harness, externalSessionId, harnessConfig };
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? sessionFromRow(row) : undefined;
  }

  listSessions(): SessionRecord[] {
    return this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC, id').all().map(sessionFromRow);
  }

  private indexSearchDocument(sessionId: string, sourceKind: 'task' | 'event', sourceId: string, text: string): void {
    const normalized = normalizeSearchText(text);
    const result = this.db.prepare(`INSERT INTO search_documents
      (session_id, source_kind, source_id, text, normalized_text) VALUES (?, ?, ?, ?, ?)`)
      .run(sessionId, sourceKind, sourceId, text, normalized);
    this.db.prepare(`INSERT INTO search_fts
      (rowid, session_id, source_kind, source_id, normalized_text) VALUES (?, ?, ?, ?, ?)`)
      .run(Number(result.lastInsertRowid), sessionId, sourceKind, sourceId, normalized);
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

  sessionDescendantIds(id: string): string[] {
    return this.db.prepare(`WITH RECURSIVE descendants(id, depth) AS (
      SELECT id, 0 FROM sessions WHERE id = ?
      UNION ALL SELECT sessions.id, descendants.depth + 1 FROM sessions
        JOIN descendants ON sessions.parent_session_id = descendants.id
    ) SELECT id FROM descendants ORDER BY depth DESC`).all(id).map(row => row.id as string);
  }

  deleteSession(id: string): string[] {
    return this.transaction(() => {
      const deletedIds = this.sessionDescendantIds(id);
      if (deletedIds.length) {
        const placeholders = deletedIds.map(() => '?').join(', ');
        this.db.prepare(`DELETE FROM search_fts WHERE session_id IN (${placeholders})`).run(...deletedIds);
        this.db.prepare(`DELETE FROM session_task_images WHERE task_id IN (SELECT id FROM tasks WHERE session_id IN (${placeholders}))`).run(...deletedIds);
        this.db.prepare(`DELETE FROM image_assets
          WHERE session_id IN (${placeholders})
            AND id NOT IN (
              SELECT sti.asset_id FROM session_task_images sti
              JOIN tasks t ON t.id = sti.task_id
              WHERE t.session_id NOT IN (${placeholders})
            )`).run(...deletedIds, ...deletedIds);
        this.db.prepare(`UPDATE image_assets SET session_id = NULL WHERE session_id IN (${placeholders})`).run(...deletedIds);
        const pausedAt = new Date().toISOString();
        this.db.prepare(`UPDATE scheduled_tasks
          SET status = 'paused', next_run_at = NULL, last_error = 'Target session was deleted.', updated_at = ?
          WHERE mode = 'trigger' AND session_id IN (${placeholders}) AND status = 'active'`).run(pausedAt, ...deletedIds);
      }
      for (const sessionId of deletedIds) {
        this.db.prepare('DELETE FROM github_links WHERE session_id = ? AND worktree_id IS NULL').run(sessionId);
        this.db.prepare('UPDATE github_links SET session_id = NULL WHERE session_id = ? AND worktree_id IS NOT NULL').run(sessionId);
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
    sessionFile: string | null,
    model: ModelSelection | null,
    thinkingLevel: SessionRecord['thinkingLevel'],
    externalSessionId?: string | null,
  ): void {
    const updateExternal = externalSessionId !== undefined;
    const result = this.db.prepare(`UPDATE sessions
      SET session_file = ?,
        external_session_id = CASE WHEN ? THEN ? ELSE external_session_id END,
        model = CASE WHEN model_change_pending = 0 THEN ? ELSE model END,
        thinking_level = CASE WHEN model_change_pending = 0 THEN ? ELSE thinking_level END,
        updated_at = ?
      WHERE id = ?`)
      .run(
        sessionFile,
        updateExternal ? 1 : 0,
        externalSessionId ?? null,
        model === null ? null : JSON.stringify(model),
        thinkingLevel,
        new Date().toISOString(),
        id,
      );
    if (result.changes !== 1) throw new Error(`Session does not exist: ${id}`);
  }

  updateSessionExternalId(id: string, externalSessionId: string | null): void {
    const result = this.db.prepare('UPDATE sessions SET external_session_id = ?, updated_at = ? WHERE id = ?')
      .run(externalSessionId, new Date().toISOString(), id);
    if (result.changes !== 1) throw new Error(`Session does not exist: ${id}`);
  }

  updateSessionExternalIdAndHarnessConfig(
    id: string,
    externalSessionId: string | null,
    harnessConfig: Record<string, unknown> | null,
  ): void {
    const result = this.db.prepare(
      'UPDATE sessions SET external_session_id = ?, harness_config_json = ?, updated_at = ? WHERE id = ?',
    ).run(
      externalSessionId,
      harnessConfig === null ? null : JSON.stringify(harnessConfig),
      new Date().toISOString(),
      id,
    );
    if (result.changes !== 1) throw new Error(`Session does not exist: ${id}`);
  }

  createTask(record: TaskRecord, meta?: { scheduleId?: string | null }): TaskRecord {
    this.db.prepare(`INSERT INTO tasks
      (id, session_id, client_id, kind, text, title, status, error, created_at, finished_at, schedule_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.id, record.sessionId, record.clientId, record.kind, record.text, taskTitle(record.text),
        record.status, record.error, record.createdAt, record.finishedAt, meta?.scheduleId ?? null);
    this.indexSearchDocument(record.sessionId, 'task', record.id, record.text);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(record.createdAt, record.sessionId);
    return record;
  }

  getTaskScheduleId(taskId: string): string | null {
    const row = this.db.prepare('SELECT schedule_id FROM tasks WHERE id = ?').get(taskId) as { schedule_id?: string | null } | undefined;
    if (row?.schedule_id) return row.schedule_id;
    const run = this.db.prepare('SELECT schedule_id FROM scheduled_task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1')
      .get(taskId) as { schedule_id?: string | null } | undefined;
    return run?.schedule_id ?? null;
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return row ? taskFromRow(row) : undefined;
  }

  listTasks(sessionId: string): TaskRecord[] {
    return this.db.prepare('SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at, rowid')
      .all(sessionId).map(taskFromRow);
  }

  listTaskSummaries(): TaskSummary[] {
    return this.db.prepare(`SELECT id, session_id, kind, title, status, error, created_at, finished_at
      FROM tasks ORDER BY created_at DESC, rowid DESC`).all().map(taskSummaryFromRow);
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
    const searchable = type === 'pi.message_end' || type === 'agent.message_end'
      ? searchableMessageText(data)
      : null;
    if (searchable !== null) this.indexSearchDocument(sessionId, 'event', String(id), searchable);
    return { id, sessionId, taskId, type, data, createdAt };
  }

  listEvents(sessionId: string, afterId: number, limit = 500): EventRecord[] {
    return this.db.prepare('SELECT * FROM events WHERE session_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(sessionId, afterId, limit).map(eventFromRow);
  }

  latestMessageEvents(sessionId: string, limit = 50): EventRecord[] {
    return this.db.prepare(`SELECT * FROM events
      WHERE session_id = ? AND type IN ('pi.message_end', 'agent.message_end')
      ORDER BY id DESC LIMIT ?`)
      .all(sessionId, limit).map(eventFromRow).reverse();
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
      if (first.type !== 'pi.message_update' && first.type !== 'agent.message_update') {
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
      if (first.type === 'agent.message_update') {
        const runRows = headers.slice(index, end).map(h => eventFromRow(read.get(h.id)!));
        index = end;
        const subRuns: EventRecord[][] = [];
        for (const row of runRows) {
          const data = typeof row.data === 'object' && row.data !== null ? row.data as Record<string, unknown> : {};
          const role = typeof data.role === 'string'
            ? data.role
            : (typeof data.message === 'object' && data.message !== null
              ? (data.message as { role?: unknown }).role
              : 'assistant');
          if (role !== 'assistant') continue;
          const messageId = typeof data.messageId === 'string' ? data.messageId : undefined;
          const currentGroup = subRuns.at(-1);
          const currentMsgId = currentGroup?.[0] && typeof currentGroup[0].data === 'object' && currentGroup[0].data !== null
            ? (currentGroup[0].data as { messageId?: unknown }).messageId as string | undefined
            : undefined;
          if (!currentGroup || (messageId && currentMsgId && messageId !== currentMsgId)) {
            subRuns.push([row]);
          } else {
            currentGroup.push(row);
          }
        }
        for (const subRun of subRuns) {
          if (subRun.length <= 3) {
            events.push(...subRun);
            continue;
          }
          let accText = '';
          let accThinking = '';
          let hasDeltaOnly = false;
          let hasCumulativeText = false;
          let cumulativeThinking = false;
          let firstVisibleIndex = -1;
          const prefixText: string[] = [];
          const prefixThinking: string[] = [];
          const prefixCumulativeThinking: boolean[] = [];
          for (let i = 0; i < subRun.length; i++) {
            const d = (typeof subRun[i]!.data === 'object' && subRun[i]!.data !== null
              ? subRun[i]!.data
              : {}) as Record<string, unknown>;
            if (typeof d.text === 'string') {
              accText = d.text;
              hasCumulativeText = true;
            } else if (typeof d.message === 'object' && d.message !== null) {
              accText = extractMessageText((d.message as { content?: unknown }).content) ?? accText;
              hasCumulativeText = true;
            } else if (typeof d.textDelta === 'string') {
              accText += d.textDelta;
              hasDeltaOnly = true;
            } else if (typeof d.delta === 'string') {
              accText += d.delta;
              hasDeltaOnly = true;
            }
            if (typeof d.thinking === 'string') {
              accThinking = d.thinking;
              cumulativeThinking = true;
            } else if (typeof d.thinkingDelta === 'string') {
              accThinking += d.thinkingDelta;
              hasDeltaOnly = true;
            }
            prefixText.push(accText);
            prefixThinking.push(accThinking);
            prefixCumulativeThinking.push(cumulativeThinking);
            if (firstVisibleIndex < 0 && i > 0 && i < subRun.length - 1 && /\S/.test(accText)) {
              firstVisibleIndex = i;
            }
          }
          const opening = subRun[0]!;
          const closing = subRun[subRun.length - 1]!;
          if (!hasDeltaOnly) {
            events.push(opening);
            if (firstVisibleIndex > 0) events.push(subRun[firstVisibleIndex]!);
            events.push(closing);
          } else if (hasCumulativeText) {
            const withCumulative = (
              raw: unknown,
              text: string,
              thinking: string,
              useCumulativeThinking: boolean,
            ): Record<string, unknown> => {
              const base = typeof raw === 'object' && raw !== null ? { ...(raw as Record<string, unknown>) } : {};
              delete base.delta;
              delete base.textDelta;
              delete base.thinkingDelta;
              base.text = text;
              if (thinking || useCumulativeThinking) base.thinking = thinking;
              else delete base.thinking;
              return base;
            };
            events.push(opening);
            if (firstVisibleIndex > 0) {
              const mid = subRun[firstVisibleIndex]!;
              events.push({
                ...mid,
                data: withCumulative(
                  mid.data,
                  prefixText[firstVisibleIndex]!,
                  prefixThinking[firstVisibleIndex]!,
                  prefixCumulativeThinking[firstVisibleIndex]!,
                ),
              });
            }
            events.push({
              ...closing,
              data: withCumulative(closing.data, accText, accThinking, cumulativeThinking),
            });
          } else {
            // Pure delta-only run: preserve deltas without introducing cumulative `text`
            // so runs spanning a 1024-event batch boundary never overwrite earlier batches.
            // If cumulative `thinking` was emitted, preserve the latest cumulative `thinking`
            // so resets/overrides are not dropped by monotonic delta slicing.
            const withDeltaSlice = (
              raw: unknown,
              textDelta: string,
              thinkingSlice: { mode: 'cumulative'; value: string } | { mode: 'delta'; value: string },
            ): Record<string, unknown> => {
              const base = typeof raw === 'object' && raw !== null ? { ...(raw as Record<string, unknown>) } : {};
              delete base.delta;
              delete base.textDelta;
              delete base.thinkingDelta;
              delete base.text;
              delete base.thinking;
              if (textDelta) base.textDelta = textDelta;
              if (thinkingSlice.mode === 'cumulative') {
                base.thinking = thinkingSlice.value;
              } else if (thinkingSlice.value) {
                base.thinkingDelta = thinkingSlice.value;
              }
              return base;
            };
            events.push(opening);
            let emittedTextLen = prefixText[0]!.length;
            let emittedThinkingLen = prefixCumulativeThinking[0] ? 0 : prefixThinking[0]!.length;
            if (firstVisibleIndex > 0) {
              const mid = subRun[firstVisibleIndex]!;
              const midText = prefixText[firstVisibleIndex]!;
              const midThinking = prefixThinking[firstVisibleIndex]!;
              const midCumulativeThinking = prefixCumulativeThinking[firstVisibleIndex]!;
              events.push({
                ...mid,
                data: withDeltaSlice(
                  mid.data,
                  midText.slice(emittedTextLen),
                  midCumulativeThinking
                    ? { mode: 'cumulative', value: midThinking }
                    : { mode: 'delta', value: midThinking.slice(emittedThinkingLen) },
                ),
              });
              emittedTextLen = midText.length;
              emittedThinkingLen = midCumulativeThinking ? 0 : midThinking.length;
            }
            events.push({
              ...closing,
              data: withDeltaSlice(
                closing.data,
                accText.slice(emittedTextLen),
                cumulativeThinking
                  ? { mode: 'cumulative', value: accThinking }
                  : { mode: 'delta', value: accThinking.slice(emittedThinkingLen) },
              ),
            });
          }
        }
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
    // pi.message_end precedes the SDK's JSONL append. Only a persisted history
    // event, non-Pi agent message/external ID, or replayed usage proves history.
    return this.db.prepare(`SELECT 1 FROM events
      WHERE session_id = ? AND type IN ('pi.history_persisted', 'agent.history_persisted', 'agent.message_end')
      UNION ALL SELECT 1 FROM sessions WHERE id = ? AND external_session_id IS NOT NULL
      UNION ALL SELECT 1 FROM usage WHERE session_id = ?
      LIMIT 1`).get(sessionId, sessionId, sessionId) !== undefined;
  }

  hasUsageEvent(sessionId: string, requestId: string): boolean {
    const unprefixed = requestId.startsWith(`${sessionId}:`) ? requestId.slice(sessionId.length + 1) : requestId;
    const prefixed = `${sessionId}:${unprefixed}`;
    return this.db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND type = 'usage.recorded'
      AND json_extract(data, '$.requestId') IN (?, ?) LIMIT 1`).get(sessionId, unprefixed, prefixed) !== undefined;
  }

  hasInteractionEvent(sessionId: string, interactionId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM events
      WHERE session_id = ?
        AND type IN ('agent.interaction_requested', 'agent.interaction_resolved')
        AND json_extract(data, '$.interactionId') = ?
      LIMIT 1`).get(sessionId, interactionId) !== undefined;
  }

  insertUsage(record: UsageRecord): boolean {
    const session = this.getSession(record.sessionId);
    const harness: AgentHarnessId = record.harness ?? session?.harness ?? 'pi';
    const scheduleId = record.scheduleId !== undefined
      ? record.scheduleId
      : this.getTaskScheduleId(record.taskId);
    const agentRole: UsageAgentRole = record.agentRole
      ?? (scheduleId ? 'scheduled' : (session?.kind ?? 'orchestrator'));
    const rootSessionId = record.rootSessionId !== undefined
      ? record.rootSessionId
      : (session?.parentSessionId ?? record.sessionId);
    const deviceId = record.deviceId?.trim() || 'local';
    const deviceName = record.deviceName?.trim() || deviceId;

    const result = this.db.prepare(`INSERT INTO usage
      (request_id, session_id, task_id, client_id, provider, model, input, output,
       cache_read, cache_write, total_tokens, cost, created_at,
       harness, device_id, device_name, agent_role, root_session_id, schedule_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`)
      .run(
        record.requestId,
        record.sessionId,
        record.taskId,
        record.clientId,
        record.provider,
        record.model,
        record.input,
        record.output,
        record.cacheRead,
        record.cacheWrite,
        record.totalTokens,
        record.cost,
        record.createdAt,
        harness,
        deviceId,
        deviceName,
        agentRole,
        rootSessionId,
        scheduleId,
      );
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

  usageReport(query: UsageReportQuery = {}): UsageReport {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.clientId !== undefined) { conditions.push('u.client_id = ?'); params.push(query.clientId); }
    if (query.from !== undefined) { conditions.push('u.created_at >= ?'); params.push(query.from); }
    if (query.to !== undefined) { conditions.push('u.created_at <= ?'); params.push(query.to); }
    if (query.deviceId !== undefined) { conditions.push('u.device_id = ?'); params.push(query.deviceId); }
    if (query.agentRole !== undefined) { conditions.push('u.agent_role = ?'); params.push(query.agentRole); }
    if (query.harness !== undefined) { conditions.push('u.harness = ?'); params.push(query.harness); }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const totalsRow = this.db.prepare(`SELECT COUNT(*) AS requests,
      COALESCE(SUM(u.input), 0) AS input,
      COALESCE(SUM(u.output), 0) AS output,
      COALESCE(SUM(u.cache_read), 0) AS cacheRead,
      COALESCE(SUM(u.cache_write), 0) AS cacheWrite,
      COALESCE(SUM(u.total_tokens), 0) AS totalTokens,
      COALESCE(SUM(u.cost), 0) AS cost
      FROM usage u ${whereClause}`).get(...params)!;

    const totals: UsageTotalsWithRequests = usageTotalsFromRow(totalsRow);

    const byModel: UsageSummary[] = this.db.prepare(`SELECT u.provider, u.model, COUNT(*) AS requests,
      SUM(u.input) AS input, SUM(u.output) AS output, SUM(u.cache_read) AS cacheRead,
      SUM(u.cache_write) AS cacheWrite, SUM(u.total_tokens) AS totalTokens, SUM(u.cost) AS cost
      FROM usage u ${whereClause}
      GROUP BY u.provider, u.model
      ORDER BY totalTokens DESC, u.provider, u.model`).all(...params).map((row) => ({
      provider: row.provider as string,
      model: row.model as string,
      ...usageTotalsFromRow(row),
    }));

    const byHarness: UsageHarnessBreakdown[] = this.db.prepare(`SELECT u.harness AS harness, COUNT(*) AS requests,
      SUM(u.input) AS input, SUM(u.output) AS output, SUM(u.cache_read) AS cacheRead,
      SUM(u.cache_write) AS cacheWrite, SUM(u.total_tokens) AS totalTokens, SUM(u.cost) AS cost
      FROM usage u ${whereClause}
      GROUP BY u.harness
      ORDER BY totalTokens DESC, u.harness ASC`).all(...params).map((row) => ({
      harness: (row.harness as AgentHarnessId | undefined) ?? 'pi',
      ...usageTotalsFromRow(row),
    }));

    const byRole: UsageRoleBreakdown[] = this.db.prepare(`SELECT u.agent_role AS agentRole, COUNT(*) AS requests,
      SUM(u.input) AS input, SUM(u.output) AS output, SUM(u.cache_read) AS cacheRead,
      SUM(u.cache_write) AS cacheWrite, SUM(u.total_tokens) AS totalTokens, SUM(u.cost) AS cost
      FROM usage u ${whereClause}
      GROUP BY u.agent_role
      ORDER BY totalTokens DESC, u.agent_role`).all(...params).map((row) => ({
      agentRole: row.agentRole as UsageAgentRole,
      ...usageTotalsFromRow(row),
    }));

    const byDevice: UsageDeviceBreakdown[] = this.db.prepare(`SELECT u.device_id AS deviceId,
      MAX(u.device_name) AS deviceName, COUNT(*) AS requests,
      SUM(u.input) AS input, SUM(u.output) AS output, SUM(u.cache_read) AS cacheRead,
      SUM(u.cache_write) AS cacheWrite, SUM(u.total_tokens) AS totalTokens, SUM(u.cost) AS cost
      FROM usage u ${whereClause}
      GROUP BY u.device_id
      ORDER BY totalTokens DESC, u.device_id`).all(...params).map((row) => ({
      deviceId: row.deviceId as string,
      deviceName: (row.deviceName as string | null) ?? (row.deviceId as string),
      ...usageTotalsFromRow(row),
    }));

    const clientRows = this.db.prepare(`SELECT u.client_id AS clientId,
      COUNT(*) AS requests,
      COUNT(DISTINCT COALESCE(u.root_session_id, u.session_id)) AS sessions,
      SUM(u.input) AS input, SUM(u.output) AS output, SUM(u.cache_read) AS cacheRead,
      SUM(u.cache_write) AS cacheWrite, SUM(u.total_tokens) AS totalTokens, SUM(u.cost) AS cost,
      MAX(u.created_at) AS lastUsedAt,
      GROUP_CONCAT(DISTINCT u.device_name) AS deviceNames,
      GROUP_CONCAT(DISTINCT u.agent_role) AS roles
      FROM usage u ${whereClause}
      GROUP BY u.client_id
      ORDER BY totalTokens DESC, u.client_id`).all(...params);

    const byClient: UsageClientBreakdown[] = clientRows.map((row) => ({
      clientId: row.clientId as string,
      sessions: Number(row.sessions ?? 0),
      ...usageTotalsFromRow(row),
      lastUsedAt: (row.lastUsedAt as string | null) ?? null,
      devices: parseCsvColumn(row.deviceNames),
      roles: parseCsvColumn(row.roles) as UsageAgentRole[],
    }));

    const sessionRows = this.db.prepare(`SELECT COALESCE(u.root_session_id, u.session_id) AS rootSessionId,
      COALESCE(rs.title, s.title, '未命名会话') AS title,
      COUNT(*) AS requests,
      SUM(u.input) AS input, SUM(u.output) AS output, SUM(u.cache_read) AS cacheRead,
      SUM(u.cache_write) AS cacheWrite, SUM(u.total_tokens) AS totalTokens, SUM(u.cost) AS cost,
      MAX(u.created_at) AS lastUsedAt,
      GROUP_CONCAT(DISTINCT u.client_id) AS clientIds,
      GROUP_CONCAT(DISTINCT u.device_name) AS deviceNames,
      GROUP_CONCAT(DISTINCT u.agent_role) AS roles
      FROM usage u
      LEFT JOIN sessions rs ON rs.id = COALESCE(u.root_session_id, u.session_id)
      LEFT JOIN sessions s ON s.id = u.session_id
      ${whereClause}
      GROUP BY COALESCE(u.root_session_id, u.session_id)
      ORDER BY lastUsedAt DESC, totalTokens DESC
      LIMIT 30`).all(...params);

    const bySession: UsageSessionBreakdown[] = sessionRows.map((row) => {
      const clientIds = parseCsvColumn(row.clientIds);
      const devices = parseCsvColumn(row.deviceNames);
      const roles = parseCsvColumn(row.roles) as UsageAgentRole[];
      return {
        rootSessionId: row.rootSessionId as string,
        title: (row.title as string | null) ?? '未命名会话',
        ...usageTotalsFromRow(row),
        lastUsedAt: (row.lastUsedAt as string | null) ?? null,
        clientIds,
        devices,
        roles,
        crossClient: clientIds.length > 1,
        multiAgent: roles.length > 1 || roles.some(r => r !== 'orchestrator'),
      };
    });

    const availableClients = (this.db.prepare('SELECT DISTINCT client_id FROM usage ORDER BY client_id').all() as Array<{ client_id: string }>)
      .map(r => r.client_id);
    const availableDevices = (this.db.prepare('SELECT device_id, MAX(device_name) AS device_name FROM usage GROUP BY device_id ORDER BY device_id').all() as Array<{ device_id: string; device_name: string }>)
      .map(r => ({ id: r.device_id, name: r.device_name || r.device_id }));

    return {
      totals,
      byModel,
      byHarness,
      byRole,
      byDevice,
      byClient,
      bySession,
      availableClients,
      availableDevices,
    };
  }

  listLatestTasksBySession(): Map<string, TaskSummary> {
    const rows = this.db.prepare(`SELECT id, session_id, kind, title, status, error, created_at, finished_at
      FROM tasks ORDER BY created_at DESC, rowid DESC`).all();
    const map = new Map<string, TaskSummary>();
    for (const row of rows) {
      const sessionId = row.session_id as string;
      if (map.has(sessionId)) continue;
      map.set(sessionId, taskSummaryFromRow(row));
    }
    return map;
  }

  getLatestTaskSummary(sessionId: string): TaskSummary | null {
    const row = this.db.prepare(`SELECT id, session_id, kind, title, status, error, created_at, finished_at
      FROM tasks WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(sessionId);
    return row ? taskSummaryFromRow(row) : null;
  }

  upsertGitHubLink(input: UpsertGitHubLinkInput): { record: GitHubSessionLinkRecord | null; changed: boolean } {
    const sessionId = input.sessionId ?? null;
    const worktreeId = input.worktreeId ?? null;
    if (sessionId === null && worktreeId === null) {
      throw new Error('GitHub link requires a sessionId or worktreeId');
    }
    const issueNumber = input.issueNumber ?? null;
    const prNumber = input.prNumber ?? null;
    if (issueNumber === null && prNumber === null) {
      throw new Error('GitHub link requires an issueNumber or prNumber');
    }
    const host = input.host.trim().toLowerCase() || 'github.com';
    const repository = input.repository.trim();
    const isAuto = input.linkSource === 'branch' || input.linkSource === 'closing_reference';

    return this.transaction(() => {
      const scopeClauses: string[] = [];
      const scopeParams: SQLInputValue[] = [];
      if (sessionId !== null) {
        scopeClauses.push('session_id = ?');
        scopeParams.push(sessionId);
      }
      if (worktreeId !== null) {
        scopeClauses.push('worktree_id = ?');
        scopeParams.push(worktreeId);
      }
      const rows = this.db.prepare(`SELECT * FROM github_links
        WHERE (${scopeClauses.join(' OR ')}) AND LOWER(host) = LOWER(?) AND LOWER(repository) = LOWER(?)
        ORDER BY updated_at DESC, rowid DESC`)
        .all(...scopeParams, host, repository) as Array<Row & { unlinked: number }>;

      if (isAuto) {
        const unlinkedConflict = rows.some(row => row.unlinked === 1 && (
          (issueNumber !== null && prNumber !== null
            && ((row.issue_number === issueNumber && (row.pr_number === prNumber || row.pr_number === null))
              || (row.pr_number === prNumber && (row.issue_number === issueNumber || row.issue_number === null))))
          || (issueNumber !== null && prNumber === null && row.issue_number === issueNumber)
          || (prNumber !== null && issueNumber === null && row.pr_number === prNumber)
        ));
        if (unlinkedConflict) return { record: null, changed: false };
      }

      const active = rows.filter(row => row.unlinked === 0);
      let existing: (Row & { unlinked: number }) | undefined;

      if (issueNumber !== null && prNumber !== null) {
        existing = active.find(row => row.issue_number === issueNumber && row.pr_number === prNumber)
          ?? active.find(row => row.issue_number === issueNumber && row.pr_number === null)
          ?? active.find(row => row.pr_number === prNumber && row.issue_number === null);
      } else if (issueNumber !== null) {
        existing = active.find(row => row.issue_number === issueNumber && row.pr_number === null)
          ?? active.find(row => row.issue_number === issueNumber);
      } else {
        existing = active.find(row => row.pr_number === prNumber);
        if (!existing) {
          const issueOnlyRows = active.filter(row => row.pr_number === null && row.issue_number !== null);
          if (issueOnlyRows.length === 1) existing = issueOnlyRows[0];
        }
      }

      if (!existing && !isAuto) {
        existing = rows.find(row => row.unlinked === 1 && (
          (issueNumber !== null && prNumber !== null && row.issue_number === issueNumber && row.pr_number === prNumber)
          || (issueNumber !== null && prNumber === null && row.issue_number === issueNumber && row.pr_number === null)
          || (prNumber !== null && issueNumber === null && row.pr_number === prNumber && row.issue_number === null)
        ));
      }

      const now = new Date().toISOString();
      const checksJson = input.checksSummary !== undefined
        ? (input.checksSummary === null ? null : JSON.stringify(input.checksSummary))
        : undefined;

      if (!existing) {
        const id = input.id ?? randomUUID();
        const syncedAt = input.syncedAt ?? null;
        this.db.prepare(`INSERT INTO github_links (
          id, session_id, worktree_id, repository, host,
          issue_number, issue_title, issue_url, issue_state,
          pr_number, pr_title, pr_url, pr_state, pr_is_draft,
          pr_head_ref, pr_base_ref, pr_head_oid, pr_mergeable, pr_review_decision,
          checks_json, comment_count, commit_count, link_source, unlinked,
          created_at, updated_at, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`).run(
          id, sessionId, worktreeId, repository, host,
          issueNumber, input.issueTitle ?? null, input.issueUrl ?? null, input.issueState ?? null,
          prNumber, input.prTitle ?? null, input.prUrl ?? null, input.prState ?? null, input.prIsDraft ? 1 : 0,
          input.prHeadRef ?? null, input.prBaseRef ?? null, input.prHeadOid ?? null,
          input.prMergeable ?? null, input.prReviewDecision ?? null,
          checksJson ?? null, input.commentCount ?? 0, input.commitCount ?? 0,
          input.linkSource, now, now, syncedAt,
        );
        const inserted = this.db.prepare('SELECT * FROM github_links WHERE id = ?').get(id)!;
        return { record: gitHubLinkFromRow(inserted), changed: true };
      }

      const prev = gitHubLinkFromRow(existing);
      const nextSessionId = sessionId ?? prev.sessionId;
      const nextWorktreeId = worktreeId ?? prev.worktreeId ?? null;
      const nextIssueNumber = issueNumber ?? prev.issueNumber;
      const nextIssueTitle = input.issueTitle !== undefined ? input.issueTitle : prev.issueTitle;
      const nextIssueUrl = input.issueUrl !== undefined ? input.issueUrl : prev.issueUrl;
      const nextIssueState = input.issueState !== undefined ? input.issueState : prev.issueState;
      const nextPrNumber = prNumber ?? prev.prNumber;
      const nextPrTitle = input.prTitle !== undefined ? input.prTitle : prev.prTitle;
      const nextPrUrl = input.prUrl !== undefined ? input.prUrl : prev.prUrl;
      const nextPrState = input.prState !== undefined ? input.prState : prev.prState;
      const nextPrIsDraft = input.prIsDraft !== undefined ? input.prIsDraft : prev.prIsDraft;
      const nextPrHeadRef = input.prHeadRef !== undefined ? input.prHeadRef : prev.prHeadRef;
      const nextPrBaseRef = input.prBaseRef !== undefined ? input.prBaseRef : prev.prBaseRef;
      const nextPrHeadOid = input.prHeadOid !== undefined ? input.prHeadOid : prev.prHeadOid;
      const nextPrMergeable = input.prMergeable !== undefined ? input.prMergeable : prev.prMergeable;
      const nextPrReviewDecision = input.prReviewDecision !== undefined ? input.prReviewDecision : prev.prReviewDecision;
      const nextChecksJson = checksJson !== undefined ? checksJson : (existing.checks_json as string | null);
      const nextCommentCount = input.commentCount !== undefined ? input.commentCount : prev.commentCount;
      const nextCommitCount = input.commitCount !== undefined ? input.commitCount : prev.commitCount;
      const nextLinkSource = linkSourcePriority(input.linkSource) >= linkSourcePriority(prev.linkSource)
        ? input.linkSource
        : prev.linkSource;
      const nextSyncedAt = input.syncedAt !== undefined ? input.syncedAt : prev.syncedAt;

      const substantiveChanged = existing.unlinked === 1
        || nextSessionId !== prev.sessionId
        || nextWorktreeId !== (prev.worktreeId ?? null)
        || repository !== prev.repository
        || host !== prev.host
        || nextIssueNumber !== prev.issueNumber
        || nextIssueTitle !== prev.issueTitle
        || nextIssueUrl !== prev.issueUrl
        || nextIssueState !== prev.issueState
        || nextPrNumber !== prev.prNumber
        || nextPrTitle !== prev.prTitle
        || nextPrUrl !== prev.prUrl
        || nextPrState !== prev.prState
        || nextPrIsDraft !== prev.prIsDraft
        || nextPrHeadRef !== prev.prHeadRef
        || nextPrBaseRef !== prev.prBaseRef
        || nextPrHeadOid !== prev.prHeadOid
        || nextPrMergeable !== prev.prMergeable
        || nextPrReviewDecision !== prev.prReviewDecision
        || nextChecksJson !== (existing.checks_json as string | null)
        || nextCommentCount !== prev.commentCount
        || nextCommitCount !== prev.commitCount
        || nextLinkSource !== prev.linkSource;

      const updatedAt = substantiveChanged ? now : prev.updatedAt;
      this.db.prepare(`UPDATE github_links SET
        session_id = ?, worktree_id = ?,
        repository = ?, host = ?,
        issue_number = ?, issue_title = ?, issue_url = ?, issue_state = ?,
        pr_number = ?, pr_title = ?, pr_url = ?, pr_state = ?, pr_is_draft = ?,
        pr_head_ref = ?, pr_base_ref = ?, pr_head_oid = ?, pr_mergeable = ?, pr_review_decision = ?,
        checks_json = ?, comment_count = ?, commit_count = ?,
        link_source = ?, unlinked = 0, updated_at = ?, synced_at = ?
        WHERE id = ?`).run(
        nextSessionId, nextWorktreeId,
        repository, host,
        nextIssueNumber, nextIssueTitle, nextIssueUrl, nextIssueState,
        nextPrNumber, nextPrTitle, nextPrUrl, nextPrState, nextPrIsDraft ? 1 : 0,
        nextPrHeadRef, nextPrBaseRef, nextPrHeadOid, nextPrMergeable, nextPrReviewDecision,
        nextChecksJson, nextCommentCount, nextCommitCount,
        nextLinkSource, updatedAt, nextSyncedAt, prev.id,
      );
      const updated = this.db.prepare('SELECT * FROM github_links WHERE id = ?').get(prev.id)!;
      return { record: gitHubLinkFromRow(updated), changed: substantiveChanged };
    });
  }

  getGitHubLink(id: string): GitHubSessionLinkRecord | undefined {
    const row = this.db.prepare('SELECT * FROM github_links WHERE id = ? AND unlinked = 0').get(id);
    return row ? gitHubLinkFromRow(row) : undefined;
  }

  listSessionGitHubLinks(sessionId: string): GitHubSessionLinkRecord[] {
    return this.db.prepare(`SELECT * FROM github_links
      WHERE session_id = ? AND unlinked = 0
      ORDER BY updated_at DESC, rowid DESC`)
      .all(sessionId)
      .map(gitHubLinkFromRow);
  }

  bindGitHubLinkSession(linkId: string, sessionId: string, worktreeId?: string | null): GitHubSessionLinkRecord | undefined {
    const existing = this.getGitHubLink(linkId);
    if (!existing) return undefined;
    const nextWorktreeId = worktreeId !== undefined ? worktreeId : (existing.worktreeId ?? null);
    const row = this.db.prepare(`UPDATE github_links
      SET session_id = ?, worktree_id = ?, updated_at = ?
      WHERE id = ? RETURNING *`)
      .get(sessionId, nextWorktreeId, new Date().toISOString(), linkId);
    return row ? gitHubLinkFromRow(row) : undefined;
  }

  listRepositoryGitHubLinks(repository: string, host?: string): GitHubSessionLinkRecord[] {
    if (host) {
      return this.db.prepare(`SELECT * FROM github_links
        WHERE LOWER(repository) = LOWER(?) AND LOWER(host) = LOWER(?) AND unlinked = 0
        ORDER BY updated_at DESC, rowid DESC`)
        .all(repository, host)
        .map(gitHubLinkFromRow);
    }
    return this.db.prepare(`SELECT * FROM github_links
      WHERE LOWER(repository) = LOWER(?) AND unlinked = 0
      ORDER BY updated_at DESC, rowid DESC`)
      .all(repository)
      .map(gitHubLinkFromRow);
  }

  listAllActiveGitHubLinks(): GitHubSessionLinkRecord[] {
    return this.db.prepare(`SELECT * FROM github_links
      WHERE unlinked = 0
      ORDER BY updated_at DESC, rowid DESC`)
      .all()
      .map(gitHubLinkFromRow);
  }

  unlinkGitHubLink(sessionId: string, linkId: string): boolean {
    const result = this.db.prepare(`UPDATE github_links SET unlinked = 1, updated_at = ?
      WHERE id = ? AND session_id = ? AND unlinked = 0`)
      .run(new Date().toISOString(), linkId, sessionId);
    return result.changes === 1;
  }

  getImageAssetRow(id: string): StoredImageAssetRow | undefined {
    const row = this.db.prepare('SELECT * FROM image_assets WHERE id = ?').get(id);
    return row ? imageAssetRowFromDb(row) : undefined;
  }

  getImageAssetRowByLookupKey(lookupKey: string): StoredImageAssetRow | undefined {
    const row = this.db.prepare('SELECT * FROM image_assets WHERE lookup_key = ?').get(lookupKey);
    return row ? imageAssetRowFromDb(row) : undefined;
  }

  upsertImageAsset(input: UpsertImageAssetInput): StoredImageAssetRow {
    return this.transaction(() => {
      const lookupKey = input.lookupKey ?? null;
      const byId = this.db.prepare('SELECT * FROM image_assets WHERE id = ?').get(input.id);
      const byLookup = !byId && lookupKey
        ? this.db.prepare('SELECT * FROM image_assets WHERE lookup_key = ?').get(lookupKey)
        : undefined;
      const existingRow = byId ?? byLookup;
      const now = new Date().toISOString();

      if (!existingRow) {
        if (!input.originalMimeType || !input.originalFile) {
          throw new Error('New image asset requires original image data');
        }
        this.db.prepare(`INSERT INTO image_assets (
          id, lookup_key, session_id, name,
          original_mime_type, original_file,
          composite_mime_type, composite_file,
          annotations_json, comments_json, metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          input.id,
          lookupKey,
          input.sessionId ?? null,
          input.name,
          input.originalMimeType,
          input.originalFile,
          input.compositeMimeType,
          input.compositeFile,
          JSON.stringify(input.annotations),
          JSON.stringify(input.comments),
          JSON.stringify(input.metadata),
          now,
          now,
        );
        return imageAssetRowFromDb(this.db.prepare('SELECT * FROM image_assets WHERE id = ?').get(input.id)!);
      }

      const existing = imageAssetRowFromDb(existingRow);
      const nextSessionId = existing.sessionId ?? input.sessionId ?? null;
      // A lookup key is a stable dedupe hint, not an ownership transfer. Keep
      // this asset's key (or none) instead of violating another asset's key.
      const lookupOwner = !existing.lookupKey && lookupKey
        ? this.db.prepare('SELECT id FROM image_assets WHERE lookup_key = ? AND id <> ?').get(lookupKey, existing.id)
        : undefined;
      const nextLookupKey = existing.lookupKey ?? (lookupOwner ? null : lookupKey);
      this.db.prepare(`UPDATE image_assets SET
        lookup_key = ?,
        session_id = ?,
        name = ?,
        composite_mime_type = ?,
        composite_file = ?,
        annotations_json = ?,
        comments_json = ?,
        metadata_json = ?,
        updated_at = ?
        WHERE id = ?`).run(
        nextLookupKey,
        nextSessionId,
        input.name,
        input.compositeMimeType,
        input.compositeFile,
        JSON.stringify(input.annotations),
        JSON.stringify(input.comments),
        JSON.stringify(input.metadata),
        now,
        existing.id,
      );
      return imageAssetRowFromDb(this.db.prepare('SELECT * FROM image_assets WHERE id = ?').get(existing.id)!);
    });
  }

  bindTaskImageAssets(
    sessionId: string,
    taskId: string,
    bindings: ReadonlyArray<{ ordinal: number; assetId: string }>,
  ): void {
    if (!bindings.length) return;
    this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO session_task_images (task_id, ordinal, asset_id)
        VALUES (?, ?, ?) ON CONFLICT(task_id, ordinal) DO UPDATE SET asset_id = excluded.asset_id`);
      const claimSession = this.db.prepare(`UPDATE image_assets SET session_id = ? WHERE id = ? AND session_id IS NULL`);
      for (const binding of bindings) {
        if (!this.db.prepare('SELECT 1 FROM image_assets WHERE id = ?').get(binding.assetId)) continue;
        insert.run(taskId, binding.ordinal, binding.assetId);
        claimSession.run(sessionId, binding.assetId);
      }
    });
  }

  listSessionImageAssetRows(sessionId: string): StoredImageAssetRow[] {
    return this.db.prepare(`
      SELECT DISTINCT ia.*
      FROM image_assets ia
      LEFT JOIN session_task_images sti ON sti.asset_id = ia.id
      LEFT JOIN tasks t ON t.id = sti.task_id
      WHERE ia.session_id = ? OR t.session_id = ?
      ORDER BY ia.updated_at DESC, ia.id
    `).all(sessionId, sessionId).map(imageAssetRowFromDb);
  }

  listSessionTaskImages(sessionId: string): Array<{ taskId: string; ordinal: number; assetId: string }> {
    return this.db.prepare(`
      SELECT sti.task_id, sti.ordinal, sti.asset_id
      FROM session_task_images sti
      JOIN tasks t ON t.id = sti.task_id
      WHERE t.session_id = ?
      ORDER BY t.created_at, sti.ordinal
    `).all(sessionId).map(row => ({
      taskId: row.task_id as string,
      ordinal: row.ordinal as number,
      assetId: row.asset_id as string,
    }));
  }

  listSessionExclusiveImageAssetIds(sessionIds: ReadonlySet<string>): string[] {
    const ids = [...sessionIds];
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return this.db.prepare(`
      SELECT id FROM image_assets
      WHERE session_id IN (${placeholders})
        AND id NOT IN (
          SELECT sti.asset_id FROM session_task_images sti
          JOIN tasks t ON t.id = sti.task_id
          WHERE t.session_id NOT IN (${placeholders})
        )
    `).all(...ids, ...ids).map(row => row.id as string);
  }

  createScheduledTask(record: ScheduledTaskRecord): ScheduledTaskRecord {
    const harness = record.harness ?? null;
    this.db.prepare(`INSERT INTO scheduled_tasks (
      id, title, mode, source, created_by_session_id, client_id,
      session_id, project_id, project_name, initial_context,
      device_id, device_name, cwd, workspace_mode, worktree_base_ref,
      model, thinking_level, harness, prompt, rule_json, natural_language, timezone,
      status, next_run_at, last_run_at, last_run_status, last_run_id, last_session_id,
      last_error, run_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id,
      record.title,
      record.mode,
      record.source,
      record.createdBySessionId,
      record.clientId,
      record.sessionId,
      record.projectId,
      record.projectName,
      record.initialContext,
      record.deviceId,
      record.deviceName,
      record.cwd,
      record.workspaceMode,
      record.worktreeBaseRef,
      record.model === null ? null : JSON.stringify(record.model),
      record.thinkingLevel,
      harness,
      record.prompt,
      JSON.stringify(record.rule),
      record.naturalLanguage,
      record.timezone,
      record.status,
      record.nextRunAt,
      record.lastRunAt,
      record.lastRunStatus,
      record.lastRunId,
      record.lastSessionId,
      record.lastError,
      record.runCount,
      record.createdAt,
      record.updatedAt,
    );
    return { ...record, harness };
  }

  getScheduledTask(id: string): ScheduledTaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id);
    return row ? scheduledTaskFromRow(row) : undefined;
  }

  listScheduledTasks(filters?: {
    mode?: ScheduledTaskMode;
    status?: ScheduledTaskStatus;
    sessionId?: string;
    projectId?: string;
    source?: ScheduledTaskSource;
  }): ScheduledTaskRecord[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filters?.mode) { conditions.push('mode = ?'); params.push(filters.mode); }
    if (filters?.status) { conditions.push('status = ?'); params.push(filters.status); }
    if (filters?.sessionId) { conditions.push('session_id = ?'); params.push(filters.sessionId); }
    if (filters?.projectId) { conditions.push('project_id = ?'); params.push(filters.projectId); }
    if (filters?.source) { conditions.push('source = ?'); params.push(filters.source); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM scheduled_tasks ${where}
      ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'error' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
        COALESCE(next_run_at, '9999-12-31T23:59:59.999Z') ASC, updated_at DESC`)
      .all(...params)
      .map(scheduledTaskFromRow);
  }

  updateScheduledTask(record: ScheduledTaskRecord): ScheduledTaskRecord {
    const harness = record.harness ?? null;
    const result = this.db.prepare(`UPDATE scheduled_tasks SET
      title = ?, mode = ?, source = ?, created_by_session_id = ?, client_id = ?,
      session_id = ?, project_id = ?, project_name = ?, initial_context = ?,
      device_id = ?, device_name = ?, cwd = ?, workspace_mode = ?, worktree_base_ref = ?,
      model = ?, thinking_level = ?, harness = ?, prompt = ?, rule_json = ?, natural_language = ?, timezone = ?,
      status = ?, next_run_at = ?, last_run_at = ?, last_run_status = ?, last_run_id = ?,
      last_session_id = ?, last_error = ?, run_count = ?, updated_at = ?
      WHERE id = ?`).run(
      record.title,
      record.mode,
      record.source,
      record.createdBySessionId,
      record.clientId,
      record.sessionId,
      record.projectId,
      record.projectName,
      record.initialContext,
      record.deviceId,
      record.deviceName,
      record.cwd,
      record.workspaceMode,
      record.worktreeBaseRef,
      record.model === null ? null : JSON.stringify(record.model),
      record.thinkingLevel,
      harness,
      record.prompt,
      JSON.stringify(record.rule),
      record.naturalLanguage,
      record.timezone,
      record.status,
      record.nextRunAt,
      record.lastRunAt,
      record.lastRunStatus,
      record.lastRunId,
      record.lastSessionId,
      record.lastError,
      record.runCount,
      record.updatedAt,
      record.id,
    );
    if (result.changes !== 1) throw new Error(`Scheduled task does not exist: ${record.id}`);
    return { ...record, harness };
  }

  deleteScheduledTask(id: string): boolean {
    const result = this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
    return result.changes === 1;
  }

  createScheduledTaskRun(run: ScheduledTaskRunRecord): ScheduledTaskRunRecord {
    this.db.prepare(`INSERT INTO scheduled_task_runs (
      id, schedule_id, trigger_kind, status, session_id, task_id,
      cwd, branch, started_at, finished_at, error, summary, logs_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.id,
      run.scheduleId,
      run.triggerKind,
      run.status,
      run.sessionId,
      run.taskId,
      run.cwd,
      run.branch,
      run.startedAt,
      run.finishedAt,
      run.error,
      run.summary,
      JSON.stringify(run.logs),
    );
    return run;
  }

  getScheduledTaskRun(id: string): ScheduledTaskRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM scheduled_task_runs WHERE id = ?').get(id);
    return row ? scheduledTaskRunFromRow(row) : undefined;
  }

  getScheduledTaskRunByTaskId(taskId: string): ScheduledTaskRunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM scheduled_task_runs WHERE task_id = ?').get(taskId);
    return row ? scheduledTaskRunFromRow(row) : undefined;
  }

  listScheduledTaskRuns(scheduleId: string, limit = 50): ScheduledTaskRunRecord[] {
    return this.db.prepare(`SELECT * FROM scheduled_task_runs
      WHERE schedule_id = ?
      ORDER BY started_at DESC, rowid DESC
      LIMIT ?`).all(scheduleId, limit).map(scheduledTaskRunFromRow);
  }

  listRunningScheduledTaskRuns(): ScheduledTaskRunRecord[] {
    return this.db.prepare(`SELECT * FROM scheduled_task_runs WHERE status = 'running'
      ORDER BY started_at ASC`).all().map(scheduledTaskRunFromRow);
  }

  updateScheduledTaskRun(run: ScheduledTaskRunRecord): ScheduledTaskRunRecord {
    const result = this.db.prepare(`UPDATE scheduled_task_runs SET
      status = ?, session_id = ?, task_id = ?, cwd = ?, branch = ?,
      finished_at = ?, error = ?, summary = ?, logs_json = ?
      WHERE id = ?`).run(
      run.status,
      run.sessionId,
      run.taskId,
      run.cwd,
      run.branch,
      run.finishedAt,
      run.error,
      run.summary,
      JSON.stringify(run.logs),
      run.id,
    );
    if (result.changes !== 1) throw new Error(`Scheduled task run does not exist: ${run.id}`);
    return run;
  }

  createScheduledNotification(record: ScheduledNotificationRecord): ScheduledNotificationRecord {
    this.db.prepare(`INSERT INTO scheduled_notifications (
      id, schedule_id, run_id, schedule_title, mode, session_id, task_id,
      status, summary, error, device_id, device_name, created_at, read_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id,
      record.scheduleId,
      record.runId,
      record.scheduleTitle,
      record.mode,
      record.sessionId,
      record.taskId,
      record.status,
      record.summary,
      record.error,
      record.deviceId,
      record.deviceName,
      record.createdAt,
      record.readAt,
    );
    // Keep bounded notification history (latest 500 records)
    this.db.prepare(`DELETE FROM scheduled_notifications WHERE id NOT IN (
      SELECT id FROM scheduled_notifications ORDER BY created_at DESC, rowid DESC LIMIT 500
    )`).run();
    return record;
  }

  listScheduledNotifications(options?: { unreadOnly?: boolean; limit?: number }): ScheduledNotificationRecord[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
    const where = options?.unreadOnly ? 'WHERE read_at IS NULL' : '';
    return this.db.prepare(`SELECT * FROM scheduled_notifications ${where}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(limit).map(scheduledNotificationFromRow);
  }

  markScheduledNotificationRead(id: string): ScheduledNotificationRecord | undefined {
    const row = this.db.prepare(`UPDATE scheduled_notifications
      SET read_at = COALESCE(read_at, ?)
      WHERE id = ? RETURNING *`).get(new Date().toISOString(), id);
    return row ? scheduledNotificationFromRow(row) : undefined;
  }

  markAllScheduledNotificationsRead(): number {
    const result = this.db.prepare(`UPDATE scheduled_notifications SET read_at = ? WHERE read_at IS NULL`)
      .run(new Date().toISOString());
    return Number(result.changes);
  }

  latestAssistantSummaryForTask(sessionId: string, taskId: string): string | null {
    const row = this.db.prepare(`SELECT data FROM events
      WHERE session_id = ? AND task_id = ? AND type IN ('pi.message_end', 'agent.message_end')
      ORDER BY id DESC LIMIT 1`).get(sessionId, taskId);
    if (!row) return null;
    const parsed = JSON.parse(row.data as string) as {
      message?: { role?: string; content?: unknown };
      role?: string;
      text?: unknown;
      content?: unknown;
    };
    let text: string | null = null;
    if (parsed.message?.role === 'assistant') {
      text = extractMessageText(parsed.message.content);
    } else if (parsed.role === 'assistant') {
      text = typeof parsed.text === 'string'
        ? parsed.text
        : (parsed.content !== undefined ? extractMessageText(parsed.content) : null);
    }
    if (!text) return null;
    const trimmed = text.trim().replace(/\s+/g, ' ');
    if (!trimmed) return null;
    return trimmed.length <= 240 ? trimmed : `${trimmed.slice(0, 239)}…`;
  }

  getDeviceWorktreeConfig(deviceId: string): StoredDeviceWorktreeConfig | undefined {
    const row = this.db.prepare('SELECT * FROM device_worktree_configs WHERE device_id = ?').get(deviceId);
    return row ? deviceWorktreeConfigFromRow(row) : undefined;
  }

  upsertDeviceWorktreeConfig(config: StoredDeviceWorktreeConfig): StoredDeviceWorktreeConfig {
    this.db.prepare(`INSERT INTO device_worktree_configs (device_id, default_root, branch_prefix, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        default_root = excluded.default_root,
        branch_prefix = excluded.branch_prefix,
        updated_at = excluded.updated_at`).run(
      config.deviceId,
      config.defaultRoot,
      config.branchPrefix,
      config.updatedAt,
    );
    return config;
  }

  upsertWorktreeRecord(input: {
    id?: string;
    deviceId: string;
    repoRoot: string;
    path: string;
    branch: string | null;
    baseRef?: string | null;
    baseCommit?: string | null;
    title?: string | null;
    projectId?: string | null;
    retained?: boolean;
    status?: WorktreeRecordStatus;
  }): WorktreeRecord {
    const existing = this.getWorktreeByPath(input.path);
    const now = new Date().toISOString();
    const record: WorktreeRecord = {
      id: existing?.id ?? input.id ?? randomUUID(),
      deviceId: input.deviceId,
      repoRoot: input.repoRoot,
      path: input.path,
      branch: input.branch,
      baseRef: input.baseRef !== undefined ? input.baseRef : (existing?.baseRef ?? null),
      baseCommit: input.baseCommit !== undefined ? input.baseCommit : (existing?.baseCommit ?? null),
      title: input.title !== undefined ? input.title : (existing?.title ?? null),
      projectId: input.projectId !== undefined ? input.projectId : (existing?.projectId ?? null),
      retained: input.retained !== undefined ? input.retained : (existing?.retained ?? false),
      status: input.status ?? existing?.status ?? 'active',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.db.prepare(`INSERT INTO worktrees (
      id, device_id, repo_root, path, branch, base_ref, base_commit,
      title, project_id, retained, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      device_id = excluded.device_id,
      repo_root = excluded.repo_root,
      branch = excluded.branch,
      base_ref = excluded.base_ref,
      base_commit = excluded.base_commit,
      title = excluded.title,
      project_id = excluded.project_id,
      retained = excluded.retained,
      status = excluded.status,
      updated_at = excluded.updated_at`).run(
      record.id,
      record.deviceId,
      record.repoRoot,
      record.path,
      record.branch,
      record.baseRef,
      record.baseCommit,
      record.title,
      record.projectId,
      record.retained ? 1 : 0,
      record.status,
      record.createdAt,
      record.updatedAt,
    );
    return record;
  }

  getWorktreeByPath(path: string): WorktreeRecord | undefined {
    const row = this.db.prepare('SELECT * FROM worktrees WHERE path = ?').get(path);
    return row ? worktreeRecordFromRow(row) : undefined;
  }

  getWorktreeById(id: string): WorktreeRecord | undefined {
    const row = this.db.prepare('SELECT * FROM worktrees WHERE id = ?').get(id);
    return row ? worktreeRecordFromRow(row) : undefined;
  }

  listWorktreeRecords(filter?: { deviceId?: string; repoRoot?: string; status?: WorktreeRecordStatus }): WorktreeRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.deviceId) { clauses.push('device_id = ?'); params.push(filter.deviceId); }
    if (filter?.repoRoot) { clauses.push('repo_root = ?'); params.push(filter.repoRoot); }
    if (filter?.status) { clauses.push('status = ?'); params.push(filter.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM worktrees ${where} ORDER BY updated_at DESC, rowid DESC`)
      .all(...params).map(worktreeRecordFromRow);
  }

  markWorktreeStatus(path: string, status: WorktreeRecordStatus): WorktreeRecord | undefined {
    const row = this.db.prepare(`UPDATE worktrees SET status = ?, updated_at = ? WHERE path = ? RETURNING *`)
      .get(status, new Date().toISOString(), path);
    return row ? worktreeRecordFromRow(row) : undefined;
  }

  deleteWorktreeRecord(path: string): boolean {
    return this.transaction(() => {
      const wt = this.db.prepare('SELECT id FROM worktrees WHERE path = ?').get(path) as { id?: string } | undefined;
      if (wt?.id) {
        this.db.prepare('DELETE FROM github_links WHERE worktree_id = ? AND session_id IS NULL').run(wt.id);
      }
      const result = this.db.prepare('DELETE FROM worktrees WHERE path = ?').run(path);
      return Number(result.changes) > 0;
    });
  }

  listChildSessions(parentSessionId: string, kind?: SessionRecord['kind']): SessionRecord[] {
    if (kind) {
      return this.db.prepare('SELECT * FROM sessions WHERE parent_session_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC')
        .all(parentSessionId, kind).map(sessionFromRow);
    }
    return this.db.prepare('SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(parentSessionId).map(sessionFromRow);
  }

  createWorktreeSyncRecord(record: WorktreeSyncRecord): WorktreeSyncRecord {
    this.db.prepare(`INSERT INTO worktree_syncs (
      id, strategy, source_device_id, source_device_name, source_platform,
      source_path, source_branch, source_commit,
      target_device_id, target_device_name, target_platform,
      target_repo_root, target_path, target_branch, target_commit,
      exact_commit_match, verify_command, verify_status, verify_exit_code,
      verify_stdout, verify_stderr, status, error, created_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id,
      record.strategy,
      record.sourceDeviceId,
      record.sourceDeviceName,
      record.sourcePlatform,
      record.sourcePath,
      record.sourceBranch,
      record.sourceCommit,
      record.targetDeviceId,
      record.targetDeviceName,
      record.targetPlatform,
      record.targetRepoRoot,
      record.targetPath,
      record.targetBranch,
      record.targetCommit,
      record.exactCommitMatch ? 1 : 0,
      record.verifyCommand,
      record.verifyStatus,
      record.verifyExitCode,
      record.verifyStdout,
      record.verifyStderr,
      record.status,
      record.error,
      record.createdAt,
      record.finishedAt,
    );
    this.db.prepare(`DELETE FROM worktree_syncs WHERE id NOT IN (
      SELECT id FROM worktree_syncs ORDER BY created_at DESC, rowid DESC LIMIT 300
    )`).run();
    return record;
  }

  listWorktreeSyncRecords(options?: { sourcePath?: string; commit?: string; limit?: number }): WorktreeSyncRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (options?.sourcePath) {
      clauses.push('(source_path = ? OR target_path = ?)');
      params.push(options.sourcePath, options.sourcePath);
    }
    if (options?.commit) {
      clauses.push('(source_commit = ? OR target_commit = ?)');
      params.push(options.commit, options.commit);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
    params.push(limit);
    return this.db.prepare(`SELECT * FROM worktree_syncs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params).map(worktreeSyncRecordFromRow);
  }

  createBoardItem(input: {
    id?: string;
    projectId?: string | null;
    title: string;
    notes?: string;
    columnOverride?: BoardColumn | null;
    sortOrder?: number;
    priority?: BoardPriority;
    dueDate?: string | null;
    goal?: string | null;
    pinned?: boolean;
    archived?: boolean;
    sessionId?: string | null;
    worktreeId?: string | null;
    githubLinkId?: string | null;
    githubSource?: BoardGitHubSource | null;
    scheduleId?: string | null;
    draftConfig?: DraftTaskConfig | null;
    reviewSeenAt?: string | null;
    createdAt?: string;
    updatedAt?: string;
    completedAt?: string | null;
  }): BoardItemRecord {
    const now = new Date().toISOString();
    const githubSource = input.githubSource ?? null;
    const githubSourceKey = githubSource ? formatBoardGitHubSourceKey(githubSource) : null;
    const record: BoardItemRecord = {
      id: input.id ?? randomUUID(),
      projectId: input.projectId ?? null,
      title: input.title,
      notes: input.notes ?? '',
      columnOverride: input.columnOverride ?? null,
      sortOrder: input.sortOrder ?? 0,
      priority: input.priority ?? 'none',
      dueDate: input.dueDate ?? null,
      goal: input.goal ?? null,
      pinned: input.pinned ?? false,
      archived: input.archived ?? false,
      sessionId: input.sessionId ?? null,
      worktreeId: input.worktreeId ?? null,
      githubLinkId: input.githubLinkId ?? null,
      githubSource,
      scheduleId: input.scheduleId ?? null,
      draftConfig: input.draftConfig ?? null,
      reviewSeenAt: input.reviewSeenAt ?? null,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
      completedAt: input.completedAt ?? null,
    };
    this.db.prepare(`INSERT INTO board_items (
      id, project_id, title, notes, column_override, sort_order, priority, due_date, goal,
      pinned, archived, session_id, worktree_id, github_link_id, github_source_key, github_source_json,
      schedule_id, draft_config_json, review_seen_at, created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id,
      record.projectId,
      record.title,
      record.notes,
      record.columnOverride,
      record.sortOrder,
      record.priority,
      record.dueDate,
      record.goal,
      record.pinned ? 1 : 0,
      record.archived ? 1 : 0,
      record.sessionId,
      record.worktreeId,
      record.githubLinkId,
      githubSourceKey,
      githubSource === null ? null : JSON.stringify(githubSource),
      record.scheduleId,
      record.draftConfig === null ? null : JSON.stringify(record.draftConfig),
      record.reviewSeenAt,
      record.createdAt,
      record.updatedAt,
      record.completedAt,
    );
    return record;
  }

  getBoardItem(id: string): BoardItemRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_items WHERE id = ?').get(id);
    return row ? boardItemFromRow(row) : undefined;
  }

  getBoardItemBySessionId(sessionId: string): BoardItemRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_items WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1').get(sessionId);
    return row ? boardItemFromRow(row) : undefined;
  }

  getBoardItemByWorktreeId(worktreeId: string): BoardItemRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_items WHERE worktree_id = ? ORDER BY updated_at DESC LIMIT 1').get(worktreeId);
    return row ? boardItemFromRow(row) : undefined;
  }

  getBoardItemByGitHubLinkId(githubLinkId: string): BoardItemRecord | undefined {
    const row = this.db.prepare('SELECT * FROM board_items WHERE github_link_id = ? ORDER BY updated_at DESC LIMIT 1').get(githubLinkId);
    return row ? boardItemFromRow(row) : undefined;
  }

  getBoardItemByGitHubSourceKey(sourceKey: string): BoardItemRecord | undefined {
    const row = this.db.prepare(
      'SELECT * FROM board_items WHERE github_source_key = ? ORDER BY archived ASC, updated_at DESC, rowid DESC LIMIT 1',
    ).get(sourceKey);
    return row ? boardItemFromRow(row) : undefined;
  }

  getMaxBoardItemSortOrder(projectId?: string | null): number {
    const row = projectId
      ? this.db.prepare('SELECT MAX(sort_order) AS max_sort FROM board_items WHERE archived = 0 AND project_id = ?').get(projectId)
      : this.db.prepare('SELECT MAX(sort_order) AS max_sort FROM board_items WHERE archived = 0').get();
    const value = row?.max_sort;
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  listBoardItems(options?: { projectId?: string | null; includeArchived?: boolean }): BoardItemRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (!options?.includeArchived) {
      clauses.push('archived = 0');
    }
    if (options?.projectId !== undefined) {
      if (options.projectId === null) clauses.push('project_id IS NULL');
      else {
        clauses.push('project_id = ?');
        params.push(options.projectId);
      }
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM board_items ${where} ORDER BY sort_order ASC, updated_at DESC, rowid DESC`)
      .all(...params)
      .map(boardItemFromRow);
  }

  updateBoardItem(id: string, patch: {
    projectId?: string | null;
    title?: string;
    notes?: string;
    columnOverride?: BoardColumn | null;
    sortOrder?: number;
    priority?: BoardPriority;
    dueDate?: string | null;
    goal?: string | null;
    pinned?: boolean;
    archived?: boolean;
    sessionId?: string | null;
    worktreeId?: string | null;
    githubLinkId?: string | null;
    githubSource?: BoardGitHubSource | null;
    scheduleId?: string | null;
    draftConfig?: DraftTaskConfig | null;
    reviewSeenAt?: string | null;
    completedAt?: string | null;
    updatedAt?: string;
  }): BoardItemRecord | undefined {
    const existing = this.getBoardItem(id);
    if (!existing) return undefined;
    const nextGitHubSource = patch.githubSource !== undefined ? patch.githubSource : (existing.githubSource ?? null);
    const nextGitHubSourceKey = nextGitHubSource ? formatBoardGitHubSourceKey(nextGitHubSource) : null;
    const next: BoardItemRecord = {
      ...existing,
      projectId: patch.projectId !== undefined ? patch.projectId : existing.projectId,
      title: patch.title !== undefined ? patch.title : existing.title,
      notes: patch.notes !== undefined ? patch.notes : existing.notes,
      columnOverride: patch.columnOverride !== undefined ? patch.columnOverride : existing.columnOverride,
      sortOrder: patch.sortOrder !== undefined ? patch.sortOrder : existing.sortOrder,
      priority: patch.priority !== undefined ? patch.priority : existing.priority,
      dueDate: patch.dueDate !== undefined ? patch.dueDate : existing.dueDate,
      goal: patch.goal !== undefined ? patch.goal : existing.goal,
      pinned: patch.pinned !== undefined ? patch.pinned : existing.pinned,
      archived: patch.archived !== undefined ? patch.archived : existing.archived,
      sessionId: patch.sessionId !== undefined ? patch.sessionId : existing.sessionId,
      worktreeId: patch.worktreeId !== undefined ? patch.worktreeId : existing.worktreeId,
      githubLinkId: patch.githubLinkId !== undefined ? patch.githubLinkId : existing.githubLinkId,
      githubSource: nextGitHubSource,
      scheduleId: patch.scheduleId !== undefined ? patch.scheduleId : existing.scheduleId,
      draftConfig: patch.draftConfig !== undefined ? patch.draftConfig : existing.draftConfig,
      reviewSeenAt: patch.reviewSeenAt !== undefined ? patch.reviewSeenAt : existing.reviewSeenAt,
      completedAt: patch.completedAt !== undefined ? patch.completedAt : existing.completedAt,
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
    this.db.prepare(`UPDATE board_items SET
      project_id = ?, title = ?, notes = ?, column_override = ?, sort_order = ?,
      priority = ?, due_date = ?, goal = ?, pinned = ?, archived = ?,
      session_id = ?, worktree_id = ?, github_link_id = ?, github_source_key = ?, github_source_json = ?,
      schedule_id = ?, draft_config_json = ?, review_seen_at = ?, updated_at = ?, completed_at = ?
      WHERE id = ?`).run(
      next.projectId,
      next.title,
      next.notes,
      next.columnOverride,
      next.sortOrder,
      next.priority,
      next.dueDate,
      next.goal,
      next.pinned ? 1 : 0,
      next.archived ? 1 : 0,
      next.sessionId,
      next.worktreeId,
      next.githubLinkId,
      nextGitHubSourceKey,
      nextGitHubSource === null ? null : JSON.stringify(nextGitHubSource),
      next.scheduleId,
      next.draftConfig === null ? null : JSON.stringify(next.draftConfig),
      next.reviewSeenAt,
      next.updatedAt,
      next.completedAt,
      id,
    );
    return next;
  }

  reorderBoardItems(entries: ReadonlyArray<{ id: string; sortOrder: number }>): BoardItemRecord[] {
    if (!entries.length) return [];
    const now = new Date().toISOString();
    const updated: BoardItemRecord[] = [];
    this.transaction(() => {
      const stmt = this.db.prepare('UPDATE board_items SET sort_order = ?, updated_at = ? WHERE id = ? RETURNING *');
      for (const entry of entries) {
        const row = stmt.get(entry.sortOrder, now, entry.id);
        if (row) updated.push(boardItemFromRow(row));
      }
    });
    return updated;
  }

  deleteBoardItem(id: string): boolean {
    const result = this.db.prepare('DELETE FROM board_items WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}
