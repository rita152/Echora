import { z } from 'zod';
import {
  agentHarnessIdSchema,
  agentInteractionKindSchema,
  agentInteractionQuestionSchema,
  agentPlanStepSchema,
  agentToolCategorySchema,
  fileReferenceSchema,
  type AgentHarnessId,
  type AgentInteractionKind,
  type AgentInteractionQuestion,
  type AgentPlanStep,
  type AgentToolCategory,
  type EventRecord,
  type TaskRecord,
  type TaskStatus,
} from './domain.js';

const taskSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  clientId: z.string(),
  kind: z.enum(['prompt', 'continue', 'compact']),
  text: z.string(),
  status: z.enum(['queued', 'running', 'completed', 'aborted', 'failed', 'interrupted']),
  error: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
const contentBlock = z
  .object({
    type: z.string(),
    text: z.string().optional(),
    thinking: z.string().optional(),
    data: z.string().optional(),
    mimeType: z.string().optional(),
  })
  .passthrough();
const messageSchema = z
  .object({
    role: z.string(),
    timestamp: z.number(),
    content: z.union([z.string(), z.array(contentBlock)]),
    errorMessage: z.string().optional(),
  })
  .passthrough();
const messageEvent = z.object({ message: messageSchema });
const noticeEvent = z.object({ error: z.string().optional(), message: z.string().optional() });
const displayContent = z.object({ content: z.array(contentBlock) });

const toolStart = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  args: z.unknown(),
});
const toolEnd = z.object({
  toolCallId: z.string(),
  result: z.unknown(),
  isError: z.boolean(),
});
const toolUpdate = z.object({
  toolCallId: z.string(),
  partialResult: z.unknown(),
});
const compactionEnd = z
  .object({
    aborted: z.boolean(),
    errorMessage: z.string().min(1).optional(),
    result: z.object({ summary: z.string() }).passthrough().optional(),
  })
  .refine(
    (data) => data.aborted || data.errorMessage !== undefined || data.result !== undefined,
    'Compaction end must contain a summary, cancellation, or error',
  );

const agentMessageEvent = z
  .object({
    harness: agentHarnessIdSchema.optional(),
    messageId: z.string().optional(),
    role: z.enum(['user', 'assistant', 'system']).optional(),
    text: z.string().optional(),
    thinking: z.string().optional(),
    delta: z.string().optional(),
    textDelta: z.string().optional(),
    thinkingDelta: z.string().optional(),
    content: z.union([z.string(), z.array(contentBlock)]).optional(),
    images: z
      .array(
        z
          .object({
            mimeType: z.string(),
            data: z.string(),
          })
          .passthrough(),
      )
      .optional(),
    errorMessage: z.string().optional(),
  })
  .passthrough();

const agentToolStart = z
  .object({
    harness: agentHarnessIdSchema.optional(),
    toolCallId: z.string(),
    toolName: z.string(),
    category: agentToolCategorySchema.optional(),
    args: z.unknown(),
    patch: z.string().optional(),
    parentToolCallId: z.string().optional(),
  })
  .passthrough();

const agentToolUpdate = z
  .object({
    harness: agentHarnessIdSchema.optional(),
    toolCallId: z.string(),
    partialResult: z.unknown().optional(),
    category: agentToolCategorySchema.optional(),
    patch: z.string().optional(),
    parentToolCallId: z.string().optional(),
  })
  .passthrough();

const agentToolEnd = z
  .object({
    harness: agentHarnessIdSchema.optional(),
    toolCallId: z.string(),
    result: z.unknown(),
    isError: z.boolean(),
    category: agentToolCategorySchema.optional(),
    patch: z.string().optional(),
    parentToolCallId: z.string().optional(),
  })
  .passthrough();

const agentPlanUpdated = z
  .object({
    harness: agentHarnessIdSchema.optional(),
    planId: z.string().optional(),
    title: z.string().optional(),
    steps: z.array(agentPlanStepSchema),
  })
  .passthrough();

const agentInteractionRequested = z
  .object({
    harness: agentHarnessIdSchema.optional(),
    interactionId: z.string().min(1),
    kind: agentInteractionKindSchema,
    title: z.string(),
    description: z.string().optional(),
    toolName: z.string().optional(),
    command: z.string().optional(),
    filePath: z.string().optional(),
    patch: z.string().optional(),
    diff: z.string().optional(),
    questions: z.array(agentInteractionQuestionSchema).optional(),
  })
  .passthrough();

const agentInteractionResolved = z
  .object({
    harness: agentHarnessIdSchema.optional(),
    interactionId: z.string().min(1),
    resolution: z.enum(['allowed', 'allowed_session', 'denied', 'answered', 'cancelled']).optional(),
    status: z.enum(['resolved', 'aborted', 'expired']).optional(),
    decision: z.string().optional(),
    answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    reason: z.string().optional(),
  })
  .passthrough();

export interface TranscriptImage {
  mimeType: string;
  data: string;
}

export type TranscriptEntry =
  | {
      kind: 'user';
      id: string;
      text: string;
      references: FileReference[];
      images?: TranscriptImage[];
      taskKind: TaskRecord['kind'];
    }
  | {
      kind: 'assistant';
      id: string;
      taskId: string | null;
      harness?: AgentHarnessId;
      text: string;
      thinking: string;
      streaming: boolean;
      startedAt: number;
      activityEndedAt: number | null;
    }
  | {
      kind: 'tool';
      id: string;
      toolCallId: string;
      taskId: string | null;
      harness?: AgentHarnessId;
      category?: AgentToolCategory;
      patch?: string;
      parentToolCallId?: string;
      name: string;
      args: string;
      result: string;
      status: 'running' | 'completed' | 'failed';
      startedAt: number;
      finishedAt: number | null;
    }
  | {
      kind: 'plan';
      id: string;
      planId?: string;
      taskId: string | null;
      harness?: AgentHarnessId;
      title?: string;
      steps: AgentPlanStep[];
    }
  | {
      kind: 'interaction';
      id: string;
      interactionId: string;
      taskId: string | null;
      harness?: AgentHarnessId;
      interactionKind: AgentInteractionKind;
      title: string;
      description?: string;
      toolName?: string;
      command?: string;
      filePath?: string;
      patch?: string;
      questions?: AgentInteractionQuestion[];
      status: 'pending' | 'resolved';
      resolution?: string;
      decision?: string;
      answers?: Record<string, string | string[]>;
      reason?: string;
    }
  | { kind: 'notice'; id: string; text: string; error: boolean };

function displayValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  const result = displayContent.safeParse(value);
  if (result.success) return result.data.content.map((block) => block.text ?? '').join('\n');
  return JSON.stringify(value, null, 2) ?? '';
}

function extractBlocksText(content: string | Array<z.infer<typeof contentBlock>>): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

function extractBlocksThinking(content: string | Array<z.infer<typeof contentBlock>>): string {
  if (typeof content === 'string') return '';
  return content
    .filter((block) => block.type === 'thinking')
    .map((block) => block.thinking ?? '')
    .join('');
}

export interface ConversationView {
  entries: TranscriptEntry[];
  tasks: TaskRecord[];
}

export interface ConversationSnapshot extends ConversationView {
  activeMessages: [string | null, number][];
  activeTools: [string, number][];
}

export interface ConversationHistory extends ConversationSnapshot {
  cursor: number;
  lastListUpdateId: number | null;
}

export function updatesConversationList(event: EventRecord): boolean {
  return event.type.startsWith('task.') || event.type === 'session.updated';
}

/** Keep the event log as the source of truth and resume projection at any event boundary. */
export class ConversationProjector {
  private readonly entries: TranscriptEntry[];
  private readonly tasks: Map<string, TaskRecord>;
  private readonly activeMessages: Map<string | null, number>;
  private readonly activeTools: Map<string, number>;
  private readonly activePlans = new Map<string, number>();
  private readonly activeInteractions = new Map<string, number>();
  private readonly taskEntries = new Map<string | null, number[]>();

  constructor(snapshot?: ConversationSnapshot) {
    this.entries = snapshot ? [...snapshot.entries] : [];
    this.tasks = new Map(snapshot?.tasks.map(task => [task.id, task]));
    this.activeMessages = new Map(snapshot?.activeMessages);
    this.activeTools = new Map(snapshot?.activeTools);
    this.entries.forEach((entry, index) => {
      if (
        entry.kind === 'assistant'
        || entry.kind === 'tool'
        || entry.kind === 'plan'
        || entry.kind === 'interaction'
      ) {
        this.trackTaskEntry(entry.taskId, index);
      }
      if (entry.kind === 'plan') {
        this.activePlans.set(JSON.stringify([entry.taskId, entry.planId ?? null]), index);
      } else if (entry.kind === 'interaction' && entry.status === 'pending') {
        this.activeInteractions.set(entry.interactionId, index);
      }
    });
  }

  private trackTaskEntry(taskId: string | null, index: number): void {
    const indexes = this.taskEntries.get(taskId);
    if (indexes) indexes.push(index);
    else this.taskEntries.set(taskId, [index]);
  }

  view(): ConversationView {
    return { entries: [...this.entries], tasks: [...this.tasks.values()] };
  }

  snapshot(): ConversationSnapshot {
    return { ...this.view(), activeMessages: [...this.activeMessages], activeTools: [...this.activeTools] };
  }

  apply(event: EventRecord): boolean {
    const { entries, tasks } = this;
    if (event.type.startsWith('task.')) {
      const task = taskSchema.parse(event.data);
      if (!tasks.has(task.id)) {
        entries.push({
          kind: 'user',
          id: `task:${task.id}`,
          ...readStoredPrompt(task.text),
          taskKind: task.kind,
        });
      }
      tasks.set(task.id, task);
      if (!isPending(task)) {
        for (const index of this.taskEntries.get(task.id) ?? []) {
          const entry = entries[index]!;
          if (entry.kind === 'assistant' && entry.streaming)
            entries[index] = {
              ...entry,
              streaming: false,
              activityEndedAt: entry.activityEndedAt ?? Date.parse(event.createdAt),
            };
          if (entry.kind === 'tool' && entry.status === 'running') {
            const reason = task.error ?? `任务${taskLabels[task.status]}，未收到工具执行结果。`;
            entries[index] = {
              ...entry,
              status: 'failed',
              result: [entry.result, reason].filter(Boolean).join('\n\n'),
              finishedAt: Date.parse(event.createdAt),
            };
          }
          if (entry.kind === 'interaction' && entry.status === 'pending') {
            entries[index] = {
              ...entry,
              status: 'resolved',
              resolution: 'cancelled',
            };
            this.activeInteractions.delete(entry.interactionId);
          }
        }
      }
      if (task.error)
        entries.push({
          kind: 'notice',
          id: `error:${event.id}`,
          text: task.error,
          error: true,
        });
      return true;
    }
    if (['pi.message_start', 'pi.message_update', 'pi.message_end'].includes(event.type)) {
      const raw = messageEvent.parse(event.data).message;
      if (raw.role === 'user') {
        if (!event.taskId || !Array.isArray(raw.content)) return false;
        const images = raw.content.flatMap((block) =>
          block.type === 'image' && block.data && block.mimeType
            ? [{ mimeType: block.mimeType, data: block.data }]
            : [],
        );
        if (!images.length) return false;
        const userIndex = entries.findIndex(
          (entry) => entry.kind === 'user' && entry.id === `task:${event.taskId}`,
        );
        if (userIndex < 0) return false;
        const existing = entries[userIndex]!;
        if (existing.kind !== 'user' || existing.images?.length === images.length) return false;
        entries[userIndex] = { ...existing, images };
        return true;
      }
      if (raw.role !== 'assistant') return false;
      // Pi timestamps can repeat within a millisecond; each start event identifies a new reply.
      const previousIndex = event.type === 'pi.message_start' ? undefined : this.activeMessages.get(event.taskId);
      const index = previousIndex ?? entries.length;
      const previous = entries[index];
      const blocks =
        typeof raw.content === 'string' ? [{ type: 'text', text: raw.content }] : raw.content;
      const timestamp = Date.parse(event.createdAt);
      const text = blocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('');
      const streaming = event.type !== 'pi.message_end';
      const entry: TranscriptEntry = {
        kind: 'assistant',
        id: previous?.kind === 'assistant' ? previous.id : `assistant:${event.id}`,
        taskId: event.taskId,
        text,
        thinking: blocks
          .filter((block) => block.type === 'thinking')
          .map((block) => block.thinking ?? '')
          .join(''),
        streaming,
        startedAt: previous?.kind === 'assistant' ? previous.startedAt : timestamp,
        activityEndedAt:
          (previous?.kind === 'assistant' ? previous.activityEndedAt : null) ??
          (text.trim() || !streaming ? timestamp : null),
      };
      if (previousIndex === undefined) {
        this.trackTaskEntry(event.taskId, index);
        entries.push(entry);
      } else entries[index] = entry;
      if (streaming) this.activeMessages.set(event.taskId, index);
      else this.activeMessages.delete(event.taskId);
      return true;
    }
    if (['agent.message_start', 'agent.message_update', 'agent.message_end'].includes(event.type)) {
      const raw = agentMessageEvent.parse(event.data);
      const role = raw.role ?? 'assistant';
      if (role === 'user') {
        if (!event.taskId) return false;
        const images: TranscriptImage[] = [
          ...(raw.images ?? []).map(img => ({ mimeType: img.mimeType, data: img.data })),
          ...(Array.isArray(raw.content)
            ? raw.content.flatMap((block) =>
                block.type === 'image' && block.data && block.mimeType
                  ? [{ mimeType: block.mimeType, data: block.data }]
                  : [],
              )
            : []),
        ];
        if (!images.length) return false;
        const userIndex = entries.findIndex(
          (entry) => entry.kind === 'user' && entry.id === `task:${event.taskId}`,
        );
        if (userIndex < 0) return false;
        const existing = entries[userIndex]!;
        if (existing.kind !== 'user' || existing.images?.length === images.length) return false;
        entries[userIndex] = { ...existing, images };
        return true;
      }
      if (role !== 'assistant') return false;
      const previousIndex = event.type === 'agent.message_start' ? undefined : this.activeMessages.get(event.taskId);
      const index = previousIndex ?? entries.length;
      const previous = entries[index];
      const prevAssistant = previous?.kind === 'assistant' ? previous : undefined;
      const timestamp = Date.parse(event.createdAt);

      let text: string;
      if (typeof raw.text === 'string') {
        text = raw.text;
      } else if (raw.content !== undefined) {
        text = extractBlocksText(raw.content);
      } else if (typeof raw.textDelta === 'string' || typeof raw.delta === 'string') {
        text = (prevAssistant?.text ?? '') + (raw.textDelta ?? raw.delta ?? '');
      } else {
        text = prevAssistant?.text ?? '';
      }

      let thinking: string;
      if (typeof raw.thinking === 'string') {
        thinking = raw.thinking;
      } else if (raw.content !== undefined && Array.isArray(raw.content)) {
        thinking = extractBlocksThinking(raw.content);
      } else if (typeof raw.thinkingDelta === 'string') {
        thinking = (prevAssistant?.thinking ?? '') + raw.thinkingDelta;
      } else {
        thinking = prevAssistant?.thinking ?? '';
      }

      const streaming = event.type !== 'agent.message_end';
      const harness = raw.harness ?? prevAssistant?.harness;
      const entry: TranscriptEntry = {
        kind: 'assistant',
        id: prevAssistant ? prevAssistant.id : `assistant:${event.id}`,
        taskId: event.taskId,
        ...(harness ? { harness } : {}),
        text,
        thinking,
        streaming,
        startedAt: prevAssistant ? prevAssistant.startedAt : timestamp,
        activityEndedAt:
          (prevAssistant ? prevAssistant.activityEndedAt : null) ??
          (text.trim() || !streaming ? timestamp : null),
      };
      if (previousIndex === undefined) {
        this.trackTaskEntry(event.taskId, index);
        entries.push(entry);
      } else {
        entries[index] = entry;
      }
      if (streaming) this.activeMessages.set(event.taskId, index);
      else this.activeMessages.delete(event.taskId);
      return true;
    }
    if (event.type === 'pi.tool_execution_start') {
      const tool = toolStart.parse(event.data);
      const key = JSON.stringify([event.taskId, tool.toolCallId]);
      this.activeTools.set(key, entries.length);
      this.trackTaskEntry(event.taskId, entries.length);
      entries.push({
        kind: 'tool',
        id: `tool:${event.id}`,
        toolCallId: tool.toolCallId,
        taskId: event.taskId,
        name: tool.toolName,
        args: displayValue(tool.args),
        result: '',
        status: 'running',
        startedAt: Date.parse(event.createdAt),
        finishedAt: null,
      });
    } else if (
      event.type === 'pi.tool_execution_update' ||
      event.type === 'pi.tool_execution_end'
    ) {
      const tool =
        event.type === 'pi.tool_execution_end'
          ? toolEnd.parse(event.data)
          : toolUpdate.parse(event.data);
      const key = JSON.stringify([event.taskId, tool.toolCallId]);
      const index = this.activeTools.get(key);
      if (index === undefined) return false;
      const entry = entries[index] as Extract<TranscriptEntry, { kind: 'tool' }>;
      const ended = 'isError' in tool;
      entries[index] = {
        ...entry,
        result: displayValue(ended ? tool.result : tool.partialResult),
        status: ended ? (tool.isError ? 'failed' : 'completed') : 'running',
        finishedAt: ended ? Date.parse(event.createdAt) : null,
      };
      if (ended) this.activeTools.delete(key);
    } else if (event.type === 'agent.tool_execution_start') {
      const tool = agentToolStart.parse(event.data);
      const key = JSON.stringify([event.taskId, tool.toolCallId]);
      this.activeTools.set(key, entries.length);
      this.trackTaskEntry(event.taskId, entries.length);
      entries.push({
        kind: 'tool',
        id: `tool:${event.id}`,
        toolCallId: tool.toolCallId,
        taskId: event.taskId,
        ...(tool.harness ? { harness: tool.harness } : {}),
        ...(tool.category ? { category: tool.category } : {}),
        ...(tool.patch !== undefined ? { patch: tool.patch } : {}),
        ...(tool.parentToolCallId ? { parentToolCallId: tool.parentToolCallId } : {}),
        name: tool.toolName,
        args: displayValue(tool.args),
        result: '',
        status: 'running',
        startedAt: Date.parse(event.createdAt),
        finishedAt: null,
      });
    } else if (
      event.type === 'agent.tool_execution_update' ||
      event.type === 'agent.tool_execution_end'
    ) {
      const tool =
        event.type === 'agent.tool_execution_end'
          ? agentToolEnd.parse(event.data)
          : agentToolUpdate.parse(event.data);
      const key = JSON.stringify([event.taskId, tool.toolCallId]);
      const index = this.activeTools.get(key);
      if (index === undefined) return false;
      const entry = entries[index] as Extract<TranscriptEntry, { kind: 'tool' }>;
      const ended = 'isError' in tool;
      const nextResult = ended
        ? displayValue(tool.result)
        : (tool.partialResult !== undefined ? displayValue(tool.partialResult) : entry.result);
      entries[index] = {
        ...entry,
        ...(tool.harness ? { harness: tool.harness } : {}),
        ...(tool.category ? { category: tool.category } : {}),
        ...(tool.patch !== undefined ? { patch: tool.patch } : {}),
        ...(tool.parentToolCallId ? { parentToolCallId: tool.parentToolCallId } : {}),
        result: nextResult,
        status: ended ? (tool.isError ? 'failed' : 'completed') : 'running',
        finishedAt: ended ? Date.parse(event.createdAt) : null,
      };
      if (ended) this.activeTools.delete(key);
    } else if (event.type === 'agent.plan_updated') {
      const plan = agentPlanUpdated.parse(event.data);
      const key = JSON.stringify([event.taskId, plan.planId ?? null]);
      const existingIndex = this.activePlans.get(key);
      if (existingIndex !== undefined) {
        const previous = entries[existingIndex];
        if (previous?.kind === 'plan') {
          entries[existingIndex] = {
            ...previous,
            ...(plan.harness ? { harness: plan.harness } : {}),
            ...(plan.title !== undefined ? { title: plan.title } : {}),
            steps: plan.steps,
          };
          return true;
        }
      }
      const index = entries.length;
      this.activePlans.set(key, index);
      this.trackTaskEntry(event.taskId, index);
      entries.push({
        kind: 'plan',
        id: `plan:${event.id}`,
        ...(plan.planId ? { planId: plan.planId } : {}),
        taskId: event.taskId,
        ...(plan.harness ? { harness: plan.harness } : {}),
        ...(plan.title !== undefined ? { title: plan.title } : {}),
        steps: plan.steps,
      });
    } else if (event.type === 'agent.interaction_requested') {
      const req = agentInteractionRequested.parse(event.data);
      const patch = req.patch ?? req.diff;
      const index = entries.length;
      this.activeInteractions.set(req.interactionId, index);
      this.trackTaskEntry(event.taskId, index);
      entries.push({
        kind: 'interaction',
        id: `interaction:${event.id}`,
        interactionId: req.interactionId,
        taskId: event.taskId,
        ...(req.harness ? { harness: req.harness } : {}),
        interactionKind: req.kind,
        title: req.title,
        ...(req.description !== undefined ? { description: req.description } : {}),
        ...(req.toolName !== undefined ? { toolName: req.toolName } : {}),
        ...(req.command !== undefined ? { command: req.command } : {}),
        ...(req.filePath !== undefined ? { filePath: req.filePath } : {}),
        ...(patch !== undefined ? { patch } : {}),
        ...(req.questions !== undefined ? { questions: req.questions } : {}),
        status: 'pending',
      });
    } else if (event.type === 'agent.interaction_resolved') {
      const res = agentInteractionResolved.parse(event.data);
      let index = this.activeInteractions.get(res.interactionId);
      if (index === undefined) {
        const found = entries.findIndex(
          (entry) => entry.kind === 'interaction' && entry.interactionId === res.interactionId,
        );
        if (found >= 0) index = found;
      }
      if (index === undefined) return false;
      const previous = entries[index];
      if (!previous || previous.kind !== 'interaction') return false;
      const resolution = res.resolution ?? (
        res.status === 'aborted' || res.status === 'expired'
          ? 'cancelled'
          : (res.decision === 'deny' ? 'denied' : 'allowed')
      );
      entries[index] = {
        ...previous,
        status: 'resolved',
        resolution,
        ...(res.decision !== undefined ? { decision: res.decision } : {}),
        ...(res.answers !== undefined ? { answers: res.answers } : {}),
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
      };
      this.activeInteractions.delete(res.interactionId);
    } else if (event.type === 'pi.compaction_end') {
      const data = compactionEnd.parse(event.data);
      entries.push({
        kind: 'notice',
        id: `event:${event.id}`,
        text: data.aborted ? '上下文压缩已取消' : (data.errorMessage ?? '上下文压缩完成'),
        error: !data.aborted && data.errorMessage !== undefined,
      });
    } else if (
      [
        'pi.compaction_start',
        'pi.auto_retry_start',
        'pi.auto_retry_end',
        'pi.extension_error',
        'pi.model_warning',
        'session.process_exited',
        'side_chat.handoff',
        'scheduled_task.triggered',
      ].includes(event.type)
    ) {
      const data = noticeEvent.parse(event.data);
      entries.push({
        kind: 'notice',
        id: `event:${event.id}`,
        text: data.error ?? data.message ?? noticeLabels[event.type] ?? event.type,
        error: !!data.error,
      });
    } else return false;
    return true;
  }
}

export function projectConversation(events: EventRecord[]): ConversationView {
  const projector = new ConversationProjector();
  const seen = new Set<number>();
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    projector.apply(event);
  }
  return projector.view();
}

const noticeLabels: Record<string, string> = {
  'pi.compaction_start': '正在压缩上下文…',
  'pi.auto_retry_start': '模型请求正在重试…',
  'pi.auto_retry_end': '模型重试结束',
  'side_chat.handoff': '讨论结果已交给主会话',
  'scheduled_task.triggered': '定时触发器已唤醒当前会话',
};

const taskLabels: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '运行中',
  completed: '已完成',
  aborted: '已停止',
  failed: '失败',
  interrupted: '已中断',
};
export function isPending(task: Pick<TaskRecord, 'status'>): boolean {
  return task.status === 'queued' || task.status === 'running';
}

export type FileReference = z.infer<typeof fileReferenceSchema>;
const referencePromptStart = '<echora_prompt>\n';
const referencePromptEnd = '\n</echora_prompt>';
const referencePromptSchema = z
  .object({
    prompt: z.string(),
    references: z.array(fileReferenceSchema),
  })
  .strict();

export function formatFileReferenceLabel(reference: Pick<FileReference, 'path' | 'lineStart' | 'lineEnd' | 'label'>): string {
  if (reference.label) return reference.label;
  if (reference.lineStart !== undefined) {
    return reference.lineEnd !== undefined && reference.lineEnd !== reference.lineStart
      ? `${reference.path}:${reference.lineStart}-${reference.lineEnd}`
      : `${reference.path}:${reference.lineStart}`;
  }
  return reference.path;
}

export function formatReferencesContext(references: readonly FileReference[]): string {
  if (!references.length) return '';
  return references
    .map((reference) => {
      const header = formatFileReferenceLabel(reference);
      const attrs = [
        `path="${reference.path}"`,
        ...(reference.kind ? [`kind="${reference.kind}"`] : []),
        ...(reference.lineStart !== undefined ? [`lines="${reference.lineStart}-${reference.lineEnd ?? reference.lineStart}"`] : []),
        ...(reference.deviceId ? [`device="${reference.deviceId}"`] : []),
        ...(reference.worktree ? [`worktree="${reference.worktree}"`] : []),
      ].join(' ');
      return `<reference ${attrs} label="${header}">\n${reference.content}\n</reference>`;
    })
    .join('\n\n');
}

export function promptWithReferences(text: string, references: FileReference[]): string {
  const prompt = text.trim();
  if (!references.length) return prompt;
  const sanitized = references.map((reference) => ({
    path: reference.path,
    content: reference.content,
    ...(reference.kind !== undefined ? { kind: reference.kind } : {}),
    ...(reference.lineStart !== undefined ? { lineStart: reference.lineStart } : {}),
    ...(reference.lineEnd !== undefined ? { lineEnd: reference.lineEnd } : {}),
    ...(reference.language !== undefined ? { language: reference.language } : {}),
    ...(reference.label !== undefined ? { label: reference.label } : {}),
    ...(reference.deviceId !== undefined ? { deviceId: reference.deviceId } : {}),
    ...(reference.worktree !== undefined ? { worktree: reference.worktree } : {}),
    ...(reference.mimeType !== undefined ? { mimeType: reference.mimeType } : {}),
    ...(reference.assetId !== undefined ? { assetId: reference.assetId } : {}),
    ...(reference.metadata !== undefined ? { metadata: reference.metadata } : {}),
  }));
  return `${referencePromptStart}${JSON.stringify({ prompt, references: sanitized })}${referencePromptEnd}`;
}

export function decodePromptWithReferences(text: string): {
  text: string;
  references: FileReference[];
} {
  if (!text.startsWith(referencePromptStart) || !text.endsWith(referencePromptEnd))
    return { text, references: [] };
  let payload: unknown;
  try {
    payload = JSON.parse(text.slice(referencePromptStart.length, -referencePromptEnd.length));
  } catch (cause) {
    if (cause instanceof SyntaxError)
      throw new Error('引用消息格式错误：无法读取引用上下文 JSON。', { cause });
    throw cause;
  }
  const parsed = referencePromptSchema.safeParse(payload);
  if (!parsed.success)
    throw new Error('引用消息格式错误：需要 prompt 文本和 references 文件列表。', {
      cause: parsed.error,
    });
  return { text: parsed.data.prompt, references: parsed.data.references };
}

export function readStoredPrompt(text: string): ReturnType<typeof decodePromptWithReferences> {
  try {
    return decodePromptWithReferences(text);
  } catch {
    // Any HTTP client can submit text that resembles a malformed wrapper;
    // keep it as literal text instead of rejecting or losing the prompt.
    return { text, references: [] };
  }
}
