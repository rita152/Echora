import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type {
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SessionRecord,
} from './domain.js';
import { errorMessage } from './errors.js';
import { describeScheduleRule, formatDateTimeInZone } from './schedule-expr.js';

export type ScheduleToolAction =
  | 'create'
  | 'list'
  | 'get'
  | 'update'
  | 'pause'
  | 'resume'
  | 'delete'
  | 'run_now'
  | 'history';

export type ScheduleToolInvoker = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

function buildScheduleToolSchema(allowTrigger: boolean) {
  const modeEnum = allowTrigger ? ['trigger', 'new_session'] : ['new_session'];
  const modeDescription = allowTrigger
    ? 'Execution mode: "trigger" binds to the current orchestrator session and wakes it with an event when due (returns immediately so you can end this turn without waiting/polling); "new_session" creates a fresh isolated session on every fire.'
    : 'Execution mode: must be "new_session" (creates a fresh isolated session on every fire).';

  return {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: ['create', 'list', 'get', 'update', 'pause', 'resume', 'delete', 'run_now', 'history'],
        description: 'Operation to perform on the Echora scheduler.',
      },
      id: {
        type: 'string',
        description: 'Scheduled task ID (required for get, update, pause, resume, delete, run_now, history).',
      },
      mode: {
        type: 'string',
        enum: modeEnum,
        description: modeDescription,
      },
      title: {
        type: 'string',
        description: 'Short human-readable name for the scheduled task.',
      },
      prompt: {
        type: 'string',
        description: 'Prompt or instructions to deliver when the schedule fires.',
      },
      schedule: {
        type: 'string',
        description: 'Natural language schedule or cron expression (e.g. "in 10 minutes", "5分钟后", "every day at 09:00", "每天 09:00", "weekdays at 09:00", "每月1号 09:00", "0 9 * * 1-5").',
      },
      rule: {
        type: 'object',
        description: 'Optional structured schedule rule instead of natural language. Kinds: once ({kind:"once", runAt}), delay ({kind:"delay", delaySeconds}), interval ({kind:"interval", intervalSeconds}), daily ({kind:"daily", hour, minute}), weekly ({kind:"weekly", daysOfWeek:[0..6], hour, minute}), monthly ({kind:"monthly", dayOfMonth, hour, minute}), cron ({kind:"cron", expression}).',
      },
      timezone: {
        type: 'string',
        description: 'IANA timezone name (e.g. "Asia/Shanghai", "America/Los_Angeles", "UTC"). Defaults to the server timezone.',
      },
      cwd: {
        type: 'string',
        description: 'Working directory for new_session mode. Defaults to the current session working directory.',
      },
      workspaceMode: {
        type: 'string',
        enum: ['local', 'worktree'],
        description: 'Workspace environment for new_session mode ("local" or isolated git "worktree").',
      },
      worktreeBaseRef: {
        type: 'string',
        description: 'Optional git base ref/branch when workspaceMode is "worktree".',
      },
      projectId: {
        type: 'string',
        description: 'Optional project identifier for new_session mode.',
      },
      projectName: {
        type: 'string',
        description: 'Optional display name of the project for new_session mode.',
      },
      initialContext: {
        type: 'string',
        description: 'Optional initial context prepended when starting each new_session run.',
      },
      deviceId: {
        type: 'string',
        description: 'Target execution device ID (defaults to the current server device).',
      },
      model: {
        type: 'object',
        additionalProperties: false,
        required: ['provider', 'modelId'],
        properties: {
          provider: { type: 'string' },
          modelId: { type: 'string' },
        },
        description: 'Optional model selection { provider, modelId } for new_session mode.',
      },
      thinkingLevel: {
        type: 'string',
        enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        description: 'Optional thinking level for new_session mode.',
      },
      status: {
        type: 'string',
        enum: ['active', 'paused', 'completed', 'error'],
        description: 'Optional status filter when action is "list".',
      },
      paused: {
        type: 'boolean',
        description: 'When true during create, creates the schedule in paused state.',
      },
      limit: {
        type: 'integer',
        description: 'Optional maximum number of runs to return for action "history".',
      },
    },
  } as const;
}

function formatScheduleLine(task: ScheduledTaskRecord): string {
  const ruleText = describeScheduleRule(task.rule, task.timezone);
  const nextText = task.nextRunAt
    ? `${formatDateTimeInZone(task.nextRunAt, task.timezone)} (${task.timezone})`
    : 'none';
  const target = task.mode === 'trigger'
    ? `session=${task.sessionId ?? 'unknown'}`
    : `cwd=${task.cwd ?? 'unknown'} (${task.workspaceMode})`;
  return `- [${task.status}] ${task.id} · "${task.title}" (${task.mode}, source=${task.source}, ${target}, rule=${ruleText}, next=${nextText}, runs=${task.runCount})`;
}

function formatRunLine(run: ScheduledTaskRunRecord): string {
  const parts = [
    `- [${run.status}] run=${run.id} (${run.triggerKind}) started=${run.startedAt}`,
    run.finishedAt ? `finished=${run.finishedAt}` : 'in-progress',
    run.sessionId ? `session=${run.sessionId}` : null,
    run.branch ? `branch=${run.branch}` : null,
    run.error ? `error=${run.error}` : null,
    run.summary ? `summary=${run.summary}` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function formatScheduleToolResult(action: string, data: unknown): string {
  if (action === 'list' && Array.isArray(data)) {
    const items = data as ScheduledTaskRecord[];
    if (items.length === 0) return 'No scheduled tasks found.';
    return `Scheduled tasks (${items.length}):\n${items.map(formatScheduleLine).join('\n')}`;
  }
  if (action === 'get' && data && typeof data === 'object' && 'schedule' in data) {
    const { schedule, runs } = data as { schedule: ScheduledTaskRecord; runs: ScheduledTaskRunRecord[] };
    const header = formatScheduleLine(schedule);
    const runText = runs.length
      ? `\nRecent runs (${runs.length}):\n${runs.map(formatRunLine).join('\n')}`
      : '\nNo runs recorded yet.';
    return `${header}\nPrompt: ${schedule.prompt}${runText}`;
  }
  if (action === 'history' && Array.isArray(data)) {
    const runs = data as ScheduledTaskRunRecord[];
    if (runs.length === 0) return 'No runs recorded for this schedule.';
    return `Run history (${runs.length}):\n${runs.map(formatRunLine).join('\n')}`;
  }
  if (action === 'delete' && data && typeof data === 'object' && 'id' in data) {
    return `Deleted scheduled task ${(data as { id: string }).id}.`;
  }
  if (action === 'run_now' && data && typeof data === 'object' && 'scheduleId' in data) {
    const run = data as ScheduledTaskRunRecord;
    return `Triggered immediate run:\n${formatRunLine(run)}`;
  }
  if (data && typeof data === 'object' && 'id' in data && 'mode' in data && 'rule' in data) {
    const task = data as ScheduledTaskRecord;
    const prefix = action === 'create'
      ? (task.mode === 'trigger'
        ? 'Created session trigger schedule (bound to current orchestrator session; you can finish this turn now and will be woken automatically when due):'
        : 'Created new_session schedule:')
      : `Schedule ${action}d:`;
    return `${prefix}\n${formatScheduleLine(task)}`;
  }
  return JSON.stringify(data, null, 2);
}

export function createScheduleToolDefinition(options: {
  sessionId: string;
  sessionKind: SessionRecord['kind'];
  cwd: string;
  invoke: ScheduleToolInvoker;
}): ToolDefinition {
  const allowTrigger = options.sessionKind === 'orchestrator';
  const description = allowTrigger
    ? [
        'Manage persistent scheduled tasks on Echora\'s always-on scheduler (shared with the Tasks UI).',
        'Supports two explicit modes:',
        '(1) mode="trigger": binds to your current orchestrator session and returns immediately; when due, the server delivers an event and wakes this session with full existing context so you can finish your turn without sleeping or polling.',
        '(2) mode="new_session": creates a fresh independent session with the chosen project/cwd/worktree, initialContext, model, and prompt every time it fires.',
        'Supports exact datetimes, delays, fixed intervals, daily/weekly/monthly recurrences, 5-field cron expressions, and natural language with timezone preservation.',
      ].join(' ')
    : [
        'Manage persistent scheduled tasks (new_session mode) on Echora\'s always-on scheduler.',
        'Each fire creates a fresh independent session with the configured working directory/worktree, initialContext, model, and prompt.',
        'Supports exact datetimes, delays, fixed intervals, daily/weekly/monthly recurrences, 5-field cron expressions, and natural language with timezone preservation.',
      ].join(' ');

  const promptGuidelines = allowTrigger
    ? [
        'Always explicitly specify mode="trigger" (wake current orchestrator session later) or mode="new_session" (start a fresh session each run) when calling schedule with action="create".',
        'After creating a "trigger" schedule, end your current turn immediately instead of using sleep/wait or polling loops; Echora will wake this session automatically when the trigger fires.',
        'Preserve the user\'s timezone (IANA format like "Asia/Shanghai") whenever specified.',
      ]
    : [
        'Always specify mode="new_session" when calling schedule with action="create".',
        'Preserve the user\'s timezone (IANA format like "Asia/Shanghai") whenever specified.',
      ];

  return {
    name: 'schedule',
    label: 'Scheduled Tasks',
    description,
    promptSnippet: allowTrigger
      ? 'Create, query, update, pause, resume, or delete persistent scheduled tasks (mode: "trigger" for current session or "new_session" for isolated sessions)'
      : 'Create, query, update, pause, resume, or delete persistent new_session scheduled tasks',
    promptGuidelines,
    parameters: buildScheduleToolSchema(allowTrigger) as unknown as ToolDefinition['parameters'],
    executionMode: 'sequential',
    async execute(_toolCallId, rawParams, signal) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const action = typeof params.action === 'string' ? params.action : '';
      try {
        if (!allowTrigger && params.mode === 'trigger') {
          throw new Error('Scheduled trigger mode is only available to orchestrator sessions.');
        }
        const data = await options.invoke(params, signal);
        return {
          content: [{ type: 'text', text: formatScheduleToolResult(action, data) }],
          details: { action, data },
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: errorMessage(error) }],
          details: { action, error: errorMessage(error) },
          isError: true,
        };
      }
    },
  };
}
