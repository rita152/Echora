import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  EventRecord,
  ModelSelection,
  ParsedSchedulePreview,
  PiThinkingLevel,
  ScheduleRule,
  ScheduleStreamEvent,
  ScheduledNotificationRecord,
  ScheduledRunStatus,
  ScheduledRunTriggerKind,
  ScheduledTaskMode,
  ScheduledTaskRecord,
  ScheduledTaskRunLogEntry,
  ScheduledTaskRunRecord,
  ScheduledTaskSource,
  ScheduledTaskStatus,
  SessionRecord,
  TaskRecord,
} from './domain.js';
import { HttpError, errorMessage } from './errors.js';
import {
  computeNextRunAt,
  describeScheduleRule,
  formatDateTimeInZone,
  isRecurringRule,
  normalizeScheduleRule,
  normalizeTimeZone,
  parseNaturalSchedule,
  previewUpcomingRuns,
} from './schedule-expr.js';
import type { Runtime } from './runtime.js';
import type { Store } from './store.js';
import type { WorktreeService } from './worktree.js';
import { assertDeviceDirectoryAccess, type ServerDevicePolicy } from './workspace.js';

const execFileAsync = promisify(execFile);
const MAX_TIMER_DELAY_MS = 60_000;
const RECURRING_OVERDUE_CATCHUP_MS = 60_000;

export interface CreateScheduledTaskInput {
  title?: string;
  mode: ScheduledTaskMode;
  source?: ScheduledTaskSource;
  createdBySessionId?: string | null;
  clientId: string;
  sessionId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  initialContext?: string | null;
  deviceId?: string;
  deviceName?: string;
  cwd?: string | null;
  workspaceMode?: 'local' | 'worktree';
  worktreeBaseRef?: string | null;
  model?: ModelSelection | null;
  thinkingLevel?: PiThinkingLevel | null;
  prompt: string;
  rule?: ScheduleRule;
  naturalLanguage?: string | null;
  timezone?: string;
  status?: 'active' | 'paused';
}

export interface UpdateScheduledTaskInput {
  title?: string;
  mode?: ScheduledTaskMode;
  sessionId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  initialContext?: string | null;
  deviceId?: string;
  deviceName?: string;
  cwd?: string | null;
  workspaceMode?: 'local' | 'worktree';
  worktreeBaseRef?: string | null;
  model?: ModelSelection | null;
  thinkingLevel?: PiThinkingLevel | null;
  prompt?: string;
  rule?: ScheduleRule;
  naturalLanguage?: string | null;
  timezone?: string;
  status?: 'active' | 'paused';
}

export interface SchedulerCallerContext {
  callerSessionId?: string;
  callerSessionKind?: SessionRecord['kind'];
  source: ScheduledTaskSource;
  clientId: string;
}

export interface SchedulerServiceOptions {
  dataDir: string;
  device: ServerDevicePolicy;
  worktreeService?: WorktreeService;
  now?: () => Date;
}

function logEntry(message: string, level: ScheduledTaskRunLogEntry['level'] = 'info'): ScheduledTaskRunLogEntry {
  return { timestamp: new Date().toISOString(), level, message };
}

function defaultTitle(prompt: string, mode: ScheduledTaskMode): string {
  const firstLine = prompt.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (firstLine) {
    return firstLine.length <= 80 ? firstLine : `${firstLine.slice(0, 79)}…`;
  }
  return mode === 'trigger' ? '定时触发器' : '定时新会话任务';
}

async function createScheduledWorktree(
  projectPath: string,
  worktreeRoot: string,
  baseRef = 'HEAD',
): Promise<{ cwd: string; branch: string }> {
  let root: string;
  try {
    root = (await execFileAsync('git', ['-C', projectPath, 'rev-parse', '--show-toplevel'], {
      timeout: 10_000,
    })).stdout.trim();
  } catch (cause) {
    const error = new HttpError(400, `Worktree mode requires a Git repository: ${errorMessage(cause)}`);
    error.cause = cause;
    throw error;
  }
  if (!root) {
    throw new HttpError(400, 'Worktree mode requires a Git repository');
  }
  const shortId = randomUUID().slice(0, 8);
  const branch = `echora/sched-${shortId}`;
  const projectName = basename(root).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const cwd = join(worktreeRoot, `${projectName}-sched-${shortId}`);
  await mkdir(worktreeRoot, { recursive: true, mode: 0o700 });
  try {
    await execFileAsync('git', ['-C', root, 'worktree', 'add', '-b', branch, cwd, baseRef || 'HEAD'], {
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (cause) {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
    throw new Error(`Failed to create git worktree: ${errorMessage(cause)}`);
  }
  return { cwd, branch };
}

export class SchedulerService {
  readonly streamEvents = new EventEmitter();
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private closed = false;
  private tickRunning = false;
  private tickRequested = false;
  private streamSeq = 0;
  private readonly inFlightSchedules = new Set<string>();
  private readonly pendingRuns = new Set<Promise<void>>();
  private readonly onRuntimeGlobalEvent: (event: EventRecord) => void;
  private readonly nowFn: () => Date;

  constructor(
    private readonly store: Store,
    private readonly runtime: Runtime,
    private readonly options: SchedulerServiceOptions,
  ) {
    this.streamEvents.setMaxListeners(0);
    this.nowFn = options.now ?? (() => new Date());
    this.onRuntimeGlobalEvent = (event) => {
      if (!event.taskId) return;
      if (
        event.type === 'task.completed'
        || event.type === 'task.failed'
        || event.type === 'task.aborted'
        || event.type === 'task.interrupted'
      ) {
        this.handleRuntimeTaskFinished(event.data as TaskRecord);
      }
    };
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.runtime.globalEvents.on('event', this.onRuntimeGlobalEvent);
    this.recoverInterruptedRuns();
    this.reconcileSchedulesOnStart();
    this.armNextTimer();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.runtime.globalEvents.off('event', this.onRuntimeGlobalEvent);
    await Promise.allSettled([...this.pendingRuns]);
    this.streamEvents.removeAllListeners();
  }

  private emitStream(type: ScheduleStreamEvent['type'], data: unknown): ScheduleStreamEvent {
    const event: ScheduleStreamEvent = {
      id: ++this.streamSeq,
      type,
      data,
      createdAt: new Date().toISOString(),
    };
    this.streamEvents.emit('event', event);
    return event;
  }

  parseSchedule(input: { naturalLanguage?: string; rule?: ScheduleRule; timezone?: string }): ParsedSchedulePreview {
    const now = this.nowFn();
    let tz: string;
    try {
      tz = normalizeTimeZone(input.timezone);
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
    if (input.naturalLanguage?.trim()) {
      try {
        return parseNaturalSchedule(input.naturalLanguage, tz, now);
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }
    if (input.rule) {
      try {
        const normalized = normalizeScheduleRule(input.rule, now);
        const upcomingRuns = previewUpcomingRuns(normalized, tz, 3, now);
        return {
          rule: normalized,
          timezone: tz,
          description: describeScheduleRule(normalized, tz),
          nextRunAt: upcomingRuns[0] ?? null,
          upcomingRuns,
        };
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }
    throw new HttpError(400, 'Either rule or naturalLanguage must be provided');
  }

  private resolveRuleAndTimeZone(
    rule: ScheduleRule | undefined,
    naturalLanguage: string | null | undefined,
    timezone: string | undefined,
  ): { rule: ScheduleRule; naturalLanguage: string | null; timezone: string } {
    const now = this.nowFn();
    let tz: string;
    try {
      tz = normalizeTimeZone(timezone);
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
    if (rule) {
      try {
        return {
          rule: normalizeScheduleRule(rule, now),
          naturalLanguage: naturalLanguage?.trim() || null,
          timezone: tz,
        };
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }
    if (naturalLanguage?.trim()) {
      try {
        const parsed = parseNaturalSchedule(naturalLanguage, tz, now);
        return {
          rule: parsed.rule,
          naturalLanguage: naturalLanguage.trim(),
          timezone: parsed.timezone,
        };
      } catch (error) {
        throw new HttpError(400, errorMessage(error));
      }
    }
    throw new HttpError(400, 'Schedule requires either a structured rule or a naturalLanguage expression');
  }

  private validateTriggerRoleAndSession(
    sessionId: string | null | undefined,
    caller?: SchedulerCallerContext,
  ): SessionRecord {
    // Role restriction: trigger is ONLY available to orchestrator sessions.
    if (caller?.callerSessionKind && caller.callerSessionKind !== 'orchestrator') {
      throw new HttpError(403, 'Scheduled trigger mode is only available to orchestrator sessions');
    }
    let resolvedSessionId = sessionId ?? null;
    if (caller?.source === 'agent' && caller.callerSessionId) {
      if (resolvedSessionId && resolvedSessionId !== caller.callerSessionId) {
        throw new HttpError(403, 'Orchestrator trigger schedules are automatically bound to the current session');
      }
      resolvedSessionId = caller.callerSessionId;
    }
    if (!resolvedSessionId) {
      throw new HttpError(400, 'Trigger schedule requires a target orchestrator sessionId');
    }
    const target = this.store.getSession(resolvedSessionId);
    if (!target) {
      throw new HttpError(404, `Target session not found: ${resolvedSessionId}`);
    }
    if (target.kind !== 'orchestrator') {
      throw new HttpError(403, 'Scheduled trigger mode can only target orchestrator sessions');
    }
    return target;
  }

  private async validateNewSessionDirectory(
    cwd: string | null | undefined,
    deviceId: string,
  ): Promise<string> {
    if (!cwd?.trim()) {
      throw new HttpError(400, 'new_session schedule requires a working directory (cwd)');
    }
    if (deviceId === this.options.device.id || deviceId === 'local') {
      return assertDeviceDirectoryAccess(cwd, this.options.device, deviceId, (cause) => {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return new HttpError(400, `Working directory not found: ${cwd}`);
        if (code === 'ENOTDIR') return new HttpError(400, `Working path is not a directory: ${cwd}`);
        if (code === 'EACCES' || code === 'EPERM') return new HttpError(403, `Cannot access working directory: ${cwd}`);
        return cause;
      });
    }
    return cwd.trim();
  }

  async create(
    input: CreateScheduledTaskInput,
    caller?: SchedulerCallerContext,
  ): Promise<ScheduledTaskRecord> {
    const prompt = input.prompt.trim();
    if (!prompt) throw new HttpError(400, 'Prompt cannot be empty');

    const source: ScheduledTaskSource = caller?.source ?? input.source ?? 'user';
    const clientId = caller?.clientId ?? input.clientId;
    const resolved = this.resolveRuleAndTimeZone(input.rule, input.naturalLanguage, input.timezone);
    const now = this.nowFn();
    const nowIso = now.toISOString();

    let sessionId: string | null = null;
    let cwd: string | null = null;
    let deviceId = input.deviceId?.trim() || this.options.device.id;
    let deviceName = input.deviceName?.trim()
      || (deviceId === this.options.device.id ? this.options.device.name : deviceId);
    let workspaceMode: 'local' | 'worktree' = input.workspaceMode ?? 'local';
    let worktreeBaseRef: string | null = input.worktreeBaseRef?.trim() || null;
    let projectId: string | null = input.projectId ?? null;
    let projectName: string | null = input.projectName?.trim() || null;
    let initialContext: string | null = input.initialContext?.trim() || null;
    let model: ModelSelection | null = input.model ?? null;
    let thinkingLevel: PiThinkingLevel | null = input.thinkingLevel ?? null;

    if (input.mode === 'trigger') {
      const target = this.validateTriggerRoleAndSession(input.sessionId, caller);
      sessionId = target.id;
      cwd = target.cwd;
      workspaceMode = 'local';
      worktreeBaseRef = null;
      model = target.model;
      thinkingLevel = target.thinkingLevel;
      deviceId = this.options.device.id;
      deviceName = this.options.device.name;
    } else {
      cwd = await this.validateNewSessionDirectory(input.cwd, deviceId);
      if (!projectName && cwd) {
        projectName = basename(cwd);
      }
    }

    const desiredStatus: ScheduledTaskStatus = input.status === 'paused' ? 'paused' : 'active';
    let nextRunAt: string | null = null;
    if (desiredStatus === 'active') {
      nextRunAt = computeNextRunAt(resolved.rule, resolved.timezone, now);
      if (!nextRunAt) {
        throw new HttpError(400, 'The specified schedule time is already in the past');
      }
    }

    const record: ScheduledTaskRecord = {
      id: randomUUID(),
      title: input.title?.trim() || defaultTitle(prompt, input.mode),
      mode: input.mode,
      source,
      createdBySessionId: caller?.callerSessionId ?? input.createdBySessionId ?? null,
      clientId,
      sessionId,
      projectId,
      projectName,
      initialContext,
      deviceId,
      deviceName,
      cwd,
      workspaceMode,
      worktreeBaseRef,
      model,
      thinkingLevel,
      prompt,
      rule: resolved.rule,
      naturalLanguage: resolved.naturalLanguage,
      timezone: resolved.timezone,
      status: desiredStatus,
      nextRunAt,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunId: null,
      lastSessionId: sessionId,
      lastError: null,
      runCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.store.createScheduledTask(record);
    this.emitStream('schedule.created', record);
    this.armNextTimer();
    return record;
  }

  list(filters?: {
    mode?: ScheduledTaskMode;
    status?: ScheduledTaskStatus;
    sessionId?: string;
    projectId?: string;
    source?: ScheduledTaskSource;
  }): ScheduledTaskRecord[] {
    return this.store.listScheduledTasks(filters);
  }

  get(id: string): ScheduledTaskRecord {
    const record = this.store.getScheduledTask(id);
    if (!record) throw new HttpError(404, `Scheduled task not found: ${id}`);
    return record;
  }

  async update(
    id: string,
    patch: UpdateScheduledTaskInput,
    caller?: SchedulerCallerContext,
  ): Promise<ScheduledTaskRecord> {
    const existing = this.get(id);
    const nextMode = patch.mode ?? existing.mode;
    const now = this.nowFn();

    if (nextMode === 'trigger' && caller?.callerSessionKind && caller.callerSessionKind !== 'orchestrator') {
      throw new HttpError(403, 'Scheduled trigger mode is only available to orchestrator sessions');
    }
    if (existing.mode === 'trigger' && caller?.callerSessionKind && caller.callerSessionKind !== 'orchestrator') {
      throw new HttpError(403, 'Only orchestrator sessions can modify trigger schedules');
    }

    const scheduleChanged = patch.rule !== undefined
      || patch.naturalLanguage !== undefined
      || patch.timezone !== undefined;
    const resolved = scheduleChanged
      ? this.resolveRuleAndTimeZone(
          patch.rule ?? (patch.naturalLanguage !== undefined ? undefined : existing.rule),
          patch.naturalLanguage !== undefined ? patch.naturalLanguage : existing.naturalLanguage,
          patch.timezone ?? existing.timezone,
        )
      : { rule: existing.rule, naturalLanguage: existing.naturalLanguage, timezone: existing.timezone };

    const prompt = patch.prompt !== undefined ? patch.prompt.trim() : existing.prompt;
    if (!prompt) throw new HttpError(400, 'Prompt cannot be empty');

    let sessionId = patch.sessionId !== undefined ? patch.sessionId : existing.sessionId;
    let cwd = patch.cwd !== undefined ? patch.cwd : existing.cwd;
    let deviceId = patch.deviceId !== undefined ? patch.deviceId.trim() : existing.deviceId;
    let deviceName = patch.deviceName !== undefined
      ? patch.deviceName.trim()
      : (deviceId === this.options.device.id ? this.options.device.name : existing.deviceName);
    let workspaceMode = patch.workspaceMode ?? existing.workspaceMode;
    let worktreeBaseRef = patch.worktreeBaseRef !== undefined
      ? (patch.worktreeBaseRef?.trim() || null)
      : existing.worktreeBaseRef;

    if (nextMode === 'trigger') {
      const target = this.validateTriggerRoleAndSession(sessionId, caller);
      sessionId = target.id;
      cwd = target.cwd;
      workspaceMode = 'local';
      worktreeBaseRef = null;
    } else {
      sessionId = null;
      cwd = await this.validateNewSessionDirectory(cwd, deviceId);
    }

    const nextStatus: ScheduledTaskStatus = patch.status
      ?? (existing.status === 'completed' && scheduleChanged ? 'active' : existing.status);

    let nextRunAt = existing.nextRunAt;
    if (nextStatus === 'active') {
      if (scheduleChanged || existing.status !== 'active' || !existing.nextRunAt) {
        // Re-arm delay rules relative to now if edited/re-activated
        const effectiveRule = resolved.rule.kind === 'delay'
          ? normalizeScheduleRule({ kind: 'delay', delaySeconds: resolved.rule.delaySeconds }, now)
          : resolved.rule;
        resolved.rule = effectiveRule;
        nextRunAt = computeNextRunAt(effectiveRule, resolved.timezone, now);
        if (!nextRunAt) {
          throw new HttpError(400, 'The updated schedule time is already in the past');
        }
      }
    } else {
      nextRunAt = null;
    }

    const updated: ScheduledTaskRecord = {
      ...existing,
      title: patch.title !== undefined ? (patch.title.trim() || defaultTitle(prompt, nextMode)) : existing.title,
      mode: nextMode,
      sessionId,
      projectId: patch.projectId !== undefined ? patch.projectId : existing.projectId,
      projectName: patch.projectName !== undefined
        ? (patch.projectName?.trim() || null)
        : existing.projectName,
      initialContext: patch.initialContext !== undefined
        ? (patch.initialContext?.trim() || null)
        : existing.initialContext,
      deviceId,
      deviceName,
      cwd,
      workspaceMode,
      worktreeBaseRef,
      model: patch.model !== undefined ? patch.model : existing.model,
      thinkingLevel: patch.thinkingLevel !== undefined ? patch.thinkingLevel : existing.thinkingLevel,
      prompt,
      rule: resolved.rule,
      naturalLanguage: resolved.naturalLanguage,
      timezone: resolved.timezone,
      status: nextStatus,
      nextRunAt,
      lastError: nextStatus === 'active' ? null : existing.lastError,
      updatedAt: now.toISOString(),
    };

    this.store.updateScheduledTask(updated);
    this.emitStream('schedule.updated', updated);
    this.armNextTimer();
    return updated;
  }

  pause(id: string, caller?: SchedulerCallerContext): ScheduledTaskRecord {
    const existing = this.get(id);
    if (existing.mode === 'trigger' && caller?.callerSessionKind && caller.callerSessionKind !== 'orchestrator') {
      throw new HttpError(403, 'Only orchestrator sessions can pause trigger schedules');
    }
    const updated: ScheduledTaskRecord = {
      ...existing,
      status: 'paused',
      nextRunAt: null,
      updatedAt: this.nowFn().toISOString(),
    };
    this.store.updateScheduledTask(updated);
    this.emitStream('schedule.updated', updated);
    this.armNextTimer();
    return updated;
  }

  resume(id: string, caller?: SchedulerCallerContext): ScheduledTaskRecord {
    const existing = this.get(id);
    if (existing.mode === 'trigger') {
      this.validateTriggerRoleAndSession(existing.sessionId, caller);
    }
    const now = this.nowFn();
    const rule = existing.rule.kind === 'delay'
      ? normalizeScheduleRule({ kind: 'delay', delaySeconds: existing.rule.delaySeconds }, now)
      : existing.rule;
    const nextRunAt = computeNextRunAt(rule, existing.timezone, now);
    if (!nextRunAt) {
      throw new HttpError(400, 'Cannot resume a one-time schedule whose scheduled time has already passed; update its time first');
    }
    const updated: ScheduledTaskRecord = {
      ...existing,
      rule,
      status: 'active',
      nextRunAt,
      lastError: null,
      updatedAt: now.toISOString(),
    };
    this.store.updateScheduledTask(updated);
    this.emitStream('schedule.updated', updated);
    this.armNextTimer();
    return updated;
  }

  delete(id: string, caller?: SchedulerCallerContext): { id: string; deleted: true } {
    const existing = this.get(id);
    if (existing.mode === 'trigger' && caller?.callerSessionKind && caller.callerSessionKind !== 'orchestrator') {
      throw new HttpError(403, 'Only orchestrator sessions can delete trigger schedules');
    }
    this.store.deleteScheduledTask(id);
    this.emitStream('schedule.deleted', { id });
    this.armNextTimer();
    return { id, deleted: true };
  }

  async runNow(id: string, caller?: SchedulerCallerContext): Promise<ScheduledTaskRunRecord> {
    const existing = this.get(id);
    if (existing.mode === 'trigger' && caller?.callerSessionKind && caller.callerSessionKind !== 'orchestrator') {
      throw new HttpError(403, 'Only orchestrator sessions can trigger this schedule');
    }
    return this.executeSchedule(existing.id, 'manual');
  }

  listRuns(scheduleId: string, limit = 50): ScheduledTaskRunRecord[] {
    this.get(scheduleId);
    return this.store.listScheduledTaskRuns(scheduleId, limit);
  }

  getRun(scheduleId: string, runId: string): ScheduledTaskRunRecord {
    this.get(scheduleId);
    const run = this.store.getScheduledTaskRun(runId);
    if (!run || run.scheduleId !== scheduleId) {
      throw new HttpError(404, `Scheduled task run not found: ${runId}`);
    }
    return run;
  }

  listNotifications(options?: { unreadOnly?: boolean; limit?: number }): ScheduledNotificationRecord[] {
    return this.store.listScheduledNotifications(options);
  }

  markNotificationRead(id: string): ScheduledNotificationRecord {
    const updated = this.store.markScheduledNotificationRead(id);
    if (!updated) throw new HttpError(404, `Notification not found: ${id}`);
    return updated;
  }

  markAllNotificationsRead(): { updated: number } {
    return { updated: this.store.markAllScheduledNotificationsRead() };
  }

  private recoverInterruptedRuns(): void {
    const runningRuns = this.store.listRunningScheduledTaskRuns();
    const nowIso = this.nowFn().toISOString();
    for (const run of runningRuns) {
      const task = run.taskId ? this.store.getTask(run.taskId) : undefined;
      if (task && (task.status === 'queued' || task.status === 'running')) {
        // Runtime will resume queued tasks and emit completion events later.
        continue;
      }
      const finalStatus: Exclude<ScheduledRunStatus, 'running'> =
        task?.status === 'completed'
          ? 'completed'
          : task?.status === 'failed'
            ? 'failed'
            : task?.status === 'aborted'
              ? 'aborted'
              : 'interrupted';
      const error = task?.error ?? (finalStatus === 'interrupted' ? 'Server restarted while the scheduled run was in progress.' : null);
      const summary = finalStatus === 'completed' && run.sessionId && run.taskId
        ? this.store.latestAssistantSummaryForTask(run.sessionId, run.taskId)
        : null;
      const updatedRun: ScheduledTaskRunRecord = {
        ...run,
        status: finalStatus,
        finishedAt: task?.finishedAt ?? nowIso,
        error,
        summary,
        logs: [
          ...run.logs,
          logEntry(
            finalStatus === 'completed'
              ? 'Recovered completed task result after server restart.'
              : `Run marked ${finalStatus} after server restart${error ? `: ${error}` : '.'}`,
            finalStatus === 'completed' ? 'info' : 'warn',
          ),
        ],
      };
      this.store.updateScheduledTaskRun(updatedRun);
      const schedule = this.store.getScheduledTask(run.scheduleId);
      if (schedule && schedule.lastRunId === run.id) {
        this.store.updateScheduledTask({
          ...schedule,
          lastRunStatus: finalStatus,
          lastError: error,
          updatedAt: nowIso,
        });
      }
    }
  }

  private reconcileSchedulesOnStart(): void {
    const now = this.nowFn();
    const nowMs = now.getTime();
    const activeSchedules = this.store.listScheduledTasks({ status: 'active' });
    for (const schedule of activeSchedules) {
      if (!schedule.nextRunAt) {
        const computed = computeNextRunAt(schedule.rule, schedule.timezone, now);
        if (computed) {
          this.store.updateScheduledTask({ ...schedule, nextRunAt: computed, updatedAt: now.toISOString() });
        } else {
          this.store.updateScheduledTask({ ...schedule, status: 'completed', nextRunAt: null, updatedAt: now.toISOString() });
        }
        continue;
      }
      const nextMs = Date.parse(schedule.nextRunAt);
      if (Number.isNaN(nextMs)) {
        const computed = computeNextRunAt(schedule.rule, schedule.timezone, now);
        this.store.updateScheduledTask({
          ...schedule,
          status: computed ? 'active' : 'completed',
          nextRunAt: computed,
          updatedAt: now.toISOString(),
        });
        continue;
      }
      // If a recurring schedule missed its slot by more than 60s while server was offline,
      // advance cleanly to the next future slot instead of bursting missed runs.
      if (isRecurringRule(schedule.rule) && nowMs - nextMs > RECURRING_OVERDUE_CATCHUP_MS) {
        const nextFuture = computeNextRunAt(schedule.rule, schedule.timezone, now);
        this.store.updateScheduledTask({
          ...schedule,
          nextRunAt: nextFuture,
          status: nextFuture ? 'active' : 'completed',
          updatedAt: now.toISOString(),
        });
      }
    }
  }

  private armNextTimer(): void {
    if (!this.started || this.closed) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const activeSchedules = this.store.listScheduledTasks({ status: 'active' });
    let earliestMs = Number.POSITIVE_INFINITY;
    for (const schedule of activeSchedules) {
      if (!schedule.nextRunAt || this.inFlightSchedules.has(schedule.id)) continue;
      const ms = Date.parse(schedule.nextRunAt);
      if (!Number.isNaN(ms) && ms < earliestMs) {
        earliestMs = ms;
      }
    }
    if (!Number.isFinite(earliestMs)) return;
    const delayMs = Math.max(0, Math.min(MAX_TIMER_DELAY_MS, earliestMs - this.nowFn().getTime()));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delayMs);
  }

  private async tick(): Promise<void> {
    if (this.closed) return;
    if (this.tickRunning) {
      this.tickRequested = true;
      return;
    }
    this.tickRunning = true;
    try {
      const nowMs = this.nowFn().getTime();
      const due = this.store.listScheduledTasks({ status: 'active' }).filter(schedule => {
        if (!schedule.nextRunAt || this.inFlightSchedules.has(schedule.id)) return false;
        const ms = Date.parse(schedule.nextRunAt);
        return !Number.isNaN(ms) && ms <= nowMs;
      });
      for (const schedule of due) {
        if (this.closed) break;
        const promise = this.executeSchedule(schedule.id, 'scheduled').then(() => undefined, () => undefined);
        this.trackPendingRun(promise);
      }
    } finally {
      this.tickRunning = false;
      if (this.tickRequested && !this.closed) {
        this.tickRequested = false;
        void this.tick();
      } else {
        this.armNextTimer();
      }
    }
  }

  private trackPendingRun(promise: Promise<void>): void {
    this.pendingRuns.add(promise);
    void promise.finally(() => {
      this.pendingRuns.delete(promise);
    });
  }

  private async executeSchedule(
    scheduleId: string,
    triggerKind: ScheduledRunTriggerKind,
  ): Promise<ScheduledTaskRunRecord> {
    const schedule = this.get(scheduleId);
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const runId = randomUUID();

    this.inFlightSchedules.add(scheduleId);
    const logs: ScheduledTaskRunLogEntry[] = [
      logEntry(
        `Starting ${triggerKind} run for "${schedule.title}" (mode=${schedule.mode}, tz=${schedule.timezone}).`,
      ),
    ];

    let run: ScheduledTaskRunRecord = {
      id: runId,
      scheduleId: schedule.id,
      triggerKind,
      status: 'running',
      sessionId: schedule.mode === 'trigger' ? schedule.sessionId : null,
      taskId: null,
      cwd: schedule.cwd,
      branch: null,
      startedAt: nowIso,
      finishedAt: null,
      error: null,
      summary: null,
      logs,
    };

    // Advance schedule metadata BEFORE launching async work so recurring timers cannot double-fire.
    let nextRunAt = schedule.nextRunAt;
    let nextStatus: ScheduledTaskStatus = schedule.status;
    if (triggerKind === 'scheduled') {
      if (isRecurringRule(schedule.rule)) {
        nextRunAt = computeNextRunAt(schedule.rule, schedule.timezone, now);
        nextStatus = nextRunAt ? 'active' : 'completed';
      } else {
        nextRunAt = null;
        nextStatus = 'completed';
      }
    }

    const updatedBeforeRun: ScheduledTaskRecord = {
      ...schedule,
      status: nextStatus,
      nextRunAt,
      lastRunAt: nowIso,
      lastRunStatus: 'running',
      lastRunId: runId,
      lastError: null,
      runCount: schedule.runCount + 1,
      updatedAt: nowIso,
    };

    this.store.transaction(() => {
      this.store.createScheduledTaskRun(run);
      this.store.updateScheduledTask(updatedBeforeRun);
    });
    this.emitStream('schedule.updated', updatedBeforeRun);
    this.emitStream('schedule.run_started', run);
    this.armNextTimer();

    try {
      if (schedule.mode === 'trigger') {
        if (!schedule.sessionId) {
          throw new Error('Trigger schedule has no target session');
        }
        const targetSession = this.store.getSession(schedule.sessionId);
        if (!targetSession) {
          throw new Error(`Target orchestrator session no longer exists: ${schedule.sessionId}`);
        }
        if (targetSession.kind !== 'orchestrator') {
          throw new Error(`Target session ${targetSession.id} is not an orchestrator`);
        }

        const localTimeLabel = formatDateTimeInZone(nowIso, schedule.timezone);
        logs.push(logEntry(`Delivering trigger event to orchestrator session ${targetSession.id} (${localTimeLabel} ${schedule.timezone}).`));

        const triggerNotice = `定时触发器「${schedule.title}」已到期（${localTimeLabel} ${schedule.timezone}），唤醒当前会话。`;
        const triggerEvent = this.store.appendEvent(targetSession.id, null, 'scheduled_task.triggered', {
          scheduleId: schedule.id,
          runId,
          title: schedule.title,
          triggerKind,
          timezone: schedule.timezone,
          triggeredAt: nowIso,
          message: triggerNotice,
        });
        this.runtime.events.emit(targetSession.id, triggerEvent);

        const triggerPrompt = [
          `[定时触发器唤醒 · ${schedule.title}]`,
          `触发时间：${localTimeLabel} (${schedule.timezone})`,
          `调度 ID：${schedule.id}`,
          '',
          schedule.prompt,
        ].join('\n');

        const submittedTask = this.runtime.submit(
          targetSession.id,
          schedule.clientId,
          'prompt',
          triggerPrompt,
          [],
          { scheduleId: schedule.id },
        );
        logs.push(logEntry(`Queued wake-up prompt task ${submittedTask.id} on session ${targetSession.id}.`));

        run = {
          ...run,
          sessionId: targetSession.id,
          taskId: submittedTask.id,
          cwd: targetSession.cwd,
          logs: [...logs],
        };
        this.store.updateScheduledTaskRun(run);
        const latestSchedule = this.store.getScheduledTask(schedule.id);
        if (latestSchedule) {
          const synced: ScheduledTaskRecord = {
            ...latestSchedule,
            lastSessionId: targetSession.id,
            updatedAt: new Date().toISOString(),
          };
          this.store.updateScheduledTask(synced);
          this.emitStream('schedule.updated', synced);
        }
        this.emitStream('schedule.run_updated', run);
      } else {
        // new_session mode
        if (!schedule.cwd) {
          throw new Error('new_session schedule has no working directory configured');
        }
        let effectiveCwd = await this.validateNewSessionDirectory(schedule.cwd, schedule.deviceId);
        let branch: string | null = null;
        if (schedule.workspaceMode === 'worktree') {
          logs.push(logEntry(`Creating isolated git worktree from ${effectiveCwd} (base=${schedule.worktreeBaseRef ?? 'HEAD'}).`));
          if (this.options.worktreeService) {
            const created = await this.options.worktreeService.createOrReuseWorktree({
              repoPath: effectiveCwd,
              mode: 'create',
              baseRef: schedule.worktreeBaseRef ?? 'HEAD',
              branchName: `echora/sched-${randomUUID().slice(0, 8)}`,
              title: schedule.title,
              projectId: schedule.projectId,
            });
            effectiveCwd = created.worktree.path;
            branch = created.worktree.branch;
          } else {
            const worktree = await createScheduledWorktree(
              effectiveCwd,
              join(this.options.dataDir, 'worktrees'),
              schedule.worktreeBaseRef ?? 'HEAD',
            );
            effectiveCwd = worktree.cwd;
            branch = worktree.branch;
          }
          logs.push(logEntry(`Created worktree ${effectiveCwd} on branch ${branch}.`));
        }

        const localTimeLabel = formatDateTimeInZone(nowIso, schedule.timezone);
        const sessionTitle = `${schedule.title} · ${localTimeLabel.slice(5, 16)}`;
        const createdSession = await this.runtime.createSession(
          effectiveCwd,
          schedule.model,
          { title: sessionTitle, kind: 'orchestrator', parentSessionId: null },
          {
            thinkingLevel: schedule.thinkingLevel ?? undefined,
            modelOverride: schedule.model,
          },
        );
        logs.push(logEntry(`Created new orchestrator session ${createdSession.id} in ${effectiveCwd}.`));

        const triggerEvent = this.store.appendEvent(createdSession.id, null, 'scheduled_task.triggered', {
          scheduleId: schedule.id,
          runId,
          title: schedule.title,
          triggerKind,
          timezone: schedule.timezone,
          triggeredAt: nowIso,
          message: `由定时任务「${schedule.title}」创建新会话（${localTimeLabel} ${schedule.timezone}）。`,
        });
        this.runtime.events.emit(createdSession.id, triggerEvent);

        const initialPrompt = schedule.initialContext?.trim()
          ? `${schedule.initialContext.trim()}\n\n${schedule.prompt}`
          : schedule.prompt;

        const submittedTask = this.runtime.submit(
          createdSession.id,
          schedule.clientId,
          'prompt',
          initialPrompt,
          [],
          { scheduleId: schedule.id },
        );
        logs.push(logEntry(`Submitted initial prompt task ${submittedTask.id} to session ${createdSession.id}.`));

        run = {
          ...run,
          sessionId: createdSession.id,
          taskId: submittedTask.id,
          cwd: effectiveCwd,
          branch,
          logs: [...logs],
        };
        this.store.updateScheduledTaskRun(run);
        const latestSchedule = this.store.getScheduledTask(schedule.id);
        if (latestSchedule) {
          const synced: ScheduledTaskRecord = {
            ...latestSchedule,
            lastSessionId: createdSession.id,
            updatedAt: new Date().toISOString(),
          };
          this.store.updateScheduledTask(synced);
          this.emitStream('schedule.updated', synced);
        }
        this.emitStream('schedule.run_updated', run);
      }

      // If the runtime task already finished synchronously/fast before we stored taskId, reconcile now.
      if (run.taskId) {
        const maybeFinished = this.store.getTask(run.taskId);
        if (maybeFinished && maybeFinished.status !== 'queued' && maybeFinished.status !== 'running') {
          this.handleRuntimeTaskFinished(maybeFinished);
        }
      }
      return this.store.getScheduledTaskRun(run.id) ?? run;
    } catch (error) {
      const message = errorMessage(error);
      const finishedAt = new Date().toISOString();
      logs.push(logEntry(`Scheduled run failed before execution: ${message}`, 'error'));
      const failedRun: ScheduledTaskRunRecord = {
        ...run,
        status: 'failed',
        finishedAt,
        error: message,
        logs: [...logs],
      };
      this.store.updateScheduledTaskRun(failedRun);
      const latestSchedule = this.store.getScheduledTask(schedule.id);
      if (latestSchedule) {
        const failedSchedule: ScheduledTaskRecord = {
          ...latestSchedule,
          status: latestSchedule.mode === 'trigger' && message.includes('no longer exists')
            ? 'error'
            : latestSchedule.status,
          nextRunAt: latestSchedule.mode === 'trigger' && message.includes('no longer exists')
            ? null
            : latestSchedule.nextRunAt,
          lastRunStatus: 'failed',
          lastError: message,
          updatedAt: finishedAt,
        };
        this.store.updateScheduledTask(failedSchedule);
        this.emitStream('schedule.updated', failedSchedule);
      }
      this.emitStream('schedule.run_failed', failedRun);
      this.publishNotification(latestSchedule ?? schedule, failedRun);
      return failedRun;
    } finally {
      this.inFlightSchedules.delete(scheduleId);
      this.armNextTimer();
    }
  }

  private handleRuntimeTaskFinished(task: TaskRecord): void {
    const run = this.store.getScheduledTaskRunByTaskId(task.id);
    if (!run || run.status !== 'running') return;
    const status: Exclude<ScheduledRunStatus, 'running'> =
      task.status === 'completed'
        ? 'completed'
        : task.status === 'aborted'
          ? 'aborted'
          : task.status === 'interrupted'
            ? 'interrupted'
            : 'failed';
    const finishedAt = task.finishedAt ?? new Date().toISOString();
    const summary = status === 'completed' && run.sessionId
      ? this.store.latestAssistantSummaryForTask(run.sessionId, task.id)
      : null;
    const nextLogs: ScheduledTaskRunLogEntry[] = [
      ...run.logs,
      logEntry(
        status === 'completed'
          ? `Task ${task.id} completed.${summary ? ` Summary: ${summary}` : ''}`
          : `Task ${task.id} ended with status "${status}"${task.error ? `: ${task.error}` : '.'}`,
        status === 'completed' ? 'info' : 'error',
      ),
    ];
    const finishedRun: ScheduledTaskRunRecord = {
      ...run,
      status,
      finishedAt,
      error: task.error,
      summary,
      logs: nextLogs,
    };
    this.store.updateScheduledTaskRun(finishedRun);

    const schedule = this.store.getScheduledTask(run.scheduleId);
    if (schedule) {
      const updatedSchedule: ScheduledTaskRecord = {
        ...schedule,
        lastRunStatus: status,
        lastError: task.error,
        lastSessionId: run.sessionId ?? schedule.lastSessionId,
        updatedAt: finishedAt,
      };
      this.store.updateScheduledTask(updatedSchedule);
      this.emitStream('schedule.updated', updatedSchedule);
      this.emitStream(status === 'completed' ? 'schedule.run_completed' : 'schedule.run_failed', finishedRun);
      this.publishNotification(updatedSchedule, finishedRun);
    } else {
      this.emitStream(status === 'completed' ? 'schedule.run_completed' : 'schedule.run_failed', finishedRun);
    }
  }

  private publishNotification(
    schedule: ScheduledTaskRecord,
    run: ScheduledTaskRunRecord,
  ): ScheduledNotificationRecord {
    const status = run.status === 'running' ? 'failed' : run.status;
    const notification: ScheduledNotificationRecord = {
      id: randomUUID(),
      scheduleId: schedule.id,
      runId: run.id,
      scheduleTitle: schedule.title,
      mode: schedule.mode,
      sessionId: run.sessionId,
      taskId: run.taskId,
      status,
      summary: run.summary,
      error: run.error,
      deviceId: schedule.deviceId,
      deviceName: schedule.deviceName,
      createdAt: run.finishedAt ?? new Date().toISOString(),
      readAt: null,
    };
    this.store.createScheduledNotification(notification);
    this.emitStream('schedule.notification', notification);
    return notification;
  }

  async handleToolCall(
    caller: SchedulerCallerContext,
    rawArgs: Record<string, unknown>,
  ): Promise<unknown> {
    const action = typeof rawArgs.action === 'string' ? rawArgs.action : '';
    switch (action) {
      case 'create': {
        const mode = rawArgs.mode;
        if (mode !== 'trigger' && mode !== 'new_session') {
          throw new HttpError(400, 'mode must be explicitly set to "trigger" or "new_session"');
        }
        if (mode === 'trigger' && caller.callerSessionKind !== 'orchestrator') {
          throw new HttpError(403, 'Scheduled trigger mode is only available to orchestrator sessions');
        }
        const prompt = typeof rawArgs.prompt === 'string' ? rawArgs.prompt : '';
        const session = caller.callerSessionId ? this.store.getSession(caller.callerSessionId) : undefined;
        return this.create({
          title: typeof rawArgs.title === 'string' ? rawArgs.title : undefined,
          mode,
          source: 'agent',
          createdBySessionId: caller.callerSessionId ?? null,
          clientId: caller.clientId,
          sessionId: mode === 'trigger'
            ? (typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId : caller.callerSessionId ?? null)
            : null,
          projectId: typeof rawArgs.projectId === 'string' ? rawArgs.projectId : null,
          projectName: typeof rawArgs.projectName === 'string' ? rawArgs.projectName : null,
          initialContext: typeof rawArgs.initialContext === 'string' ? rawArgs.initialContext : null,
          deviceId: typeof rawArgs.deviceId === 'string' ? rawArgs.deviceId : undefined,
          cwd: typeof rawArgs.cwd === 'string'
            ? rawArgs.cwd
            : (mode === 'new_session' ? session?.cwd ?? null : null),
          workspaceMode: rawArgs.workspaceMode === 'worktree' ? 'worktree' : 'local',
          worktreeBaseRef: typeof rawArgs.worktreeBaseRef === 'string' ? rawArgs.worktreeBaseRef : null,
          model: isModelSelection(rawArgs.model) ? rawArgs.model : null,
          thinkingLevel: typeof rawArgs.thinkingLevel === 'string'
            ? rawArgs.thinkingLevel as PiThinkingLevel
            : null,
          prompt,
          rule: rawArgs.rule as ScheduleRule | undefined,
          naturalLanguage: typeof rawArgs.schedule === 'string'
            ? rawArgs.schedule
            : (typeof rawArgs.naturalLanguage === 'string' ? rawArgs.naturalLanguage : null),
          timezone: typeof rawArgs.timezone === 'string' ? rawArgs.timezone : undefined,
          status: rawArgs.paused === true ? 'paused' : 'active',
        }, caller);
      }
      case 'list': {
        const mode = rawArgs.mode === 'trigger' || rawArgs.mode === 'new_session' ? rawArgs.mode : undefined;
        const status = rawArgs.status === 'active' || rawArgs.status === 'paused'
          || rawArgs.status === 'completed' || rawArgs.status === 'error'
          ? rawArgs.status
          : undefined;
        const list = this.list({ mode, status });
        // Hide trigger schedules from non-orchestrator workers if desired, or let list return new_session only for worker
        return caller.callerSessionKind === 'worker'
          ? list.filter(item => item.mode !== 'trigger')
          : list;
      }
      case 'get': {
        const id = requireString(rawArgs.id, 'id');
        const record = this.get(id);
        if (record.mode === 'trigger' && caller.callerSessionKind === 'worker') {
          throw new HttpError(403, 'Worker sessions cannot access trigger schedules');
        }
        return {
          schedule: record,
          runs: this.store.listScheduledTaskRuns(id, 10),
        };
      }
      case 'update': {
        const id = requireString(rawArgs.id, 'id');
        return this.update(id, {
          title: typeof rawArgs.title === 'string' ? rawArgs.title : undefined,
          mode: rawArgs.mode === 'trigger' || rawArgs.mode === 'new_session' ? rawArgs.mode : undefined,
          prompt: typeof rawArgs.prompt === 'string' ? rawArgs.prompt : undefined,
          initialContext: rawArgs.initialContext === null || typeof rawArgs.initialContext === 'string'
            ? rawArgs.initialContext
            : undefined,
          cwd: typeof rawArgs.cwd === 'string' ? rawArgs.cwd : undefined,
          workspaceMode: rawArgs.workspaceMode === 'worktree' || rawArgs.workspaceMode === 'local'
            ? rawArgs.workspaceMode
            : undefined,
          worktreeBaseRef: rawArgs.worktreeBaseRef === null || typeof rawArgs.worktreeBaseRef === 'string'
            ? rawArgs.worktreeBaseRef
            : undefined,
          model: rawArgs.model === null
            ? null
            : isModelSelection(rawArgs.model)
              ? rawArgs.model
              : undefined,
          thinkingLevel: rawArgs.thinkingLevel === null
            ? null
            : typeof rawArgs.thinkingLevel === 'string'
              ? rawArgs.thinkingLevel as PiThinkingLevel
              : undefined,
          rule: rawArgs.rule as ScheduleRule | undefined,
          naturalLanguage: typeof rawArgs.schedule === 'string'
            ? rawArgs.schedule
            : (typeof rawArgs.naturalLanguage === 'string' ? rawArgs.naturalLanguage : undefined),
          timezone: typeof rawArgs.timezone === 'string' ? rawArgs.timezone : undefined,
        }, caller);
      }
      case 'pause': {
        return this.pause(requireString(rawArgs.id, 'id'), caller);
      }
      case 'resume': {
        return this.resume(requireString(rawArgs.id, 'id'), caller);
      }
      case 'delete': {
        return this.delete(requireString(rawArgs.id, 'id'), caller);
      }
      case 'run_now': {
        return this.runNow(requireString(rawArgs.id, 'id'), caller);
      }
      case 'history': {
        const id = requireString(rawArgs.id, 'id');
        const record = this.get(id);
        if (record.mode === 'trigger' && caller.callerSessionKind === 'worker') {
          throw new HttpError(403, 'Worker sessions cannot access trigger schedules');
        }
        const limit = typeof rawArgs.limit === 'number' && Number.isInteger(rawArgs.limit)
          ? Math.max(1, Math.min(100, rawArgs.limit))
          : 20;
        return this.listRuns(id, limit);
      }
      default:
        throw new HttpError(400, `Unsupported schedule action: "${action}". Use one of: create, list, get, update, pause, resume, delete, run_now, history.`);
    }
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, `${field} is required`);
  }
  return value.trim();
}

function isModelSelection(value: unknown): value is ModelSelection {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.provider === 'string' && candidate.provider.trim().length > 0
    && typeof candidate.modelId === 'string' && candidate.modelId.trim().length > 0;
}
