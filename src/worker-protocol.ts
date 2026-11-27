import {
  thinkingLevelSchema,
  type ModelSelection,
  type PiThinkingLevel,
  type SessionRecord,
  type TaskImage,
  type TaskKind,
} from './domain.js';
import { z } from 'zod';
import type { Usage } from '@earendil-works/pi-ai';

const identifier = z.string().min(1);
const sessionUsageSchema = z.object({
  type: z.literal('session_usage'),
  taskId: identifier, requestId: identifier, provider: identifier, model: identifier,
  timestamp: z.iso.datetime({ offset: true }),
  usage: z.object({
    input: z.number().int().nonnegative(), output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(), cacheWrite: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(), cost: z.object({
      input: z.number().nonnegative(), output: z.number().nonnegative(),
      cacheRead: z.number().nonnegative(), cacheWrite: z.number().nonnegative(),
      total: z.number().nonnegative(),
    }).passthrough(),
  }).passthrough(),
});

export type SessionUsageEvent = Omit<z.infer<typeof sessionUsageSchema>, 'usage'> & { usage: Usage; [key: string]: unknown };
export type WorkerEvent = SessionUsageEvent | { type: string; [key: string]: unknown };

const workerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    sessionFile: identifier,
    model: z.object({ provider: identifier, modelId: identifier }).nullable(),
    thinkingLevel: thinkingLevelSchema.optional(),
  }),
  z.object({ type: z.literal('event'), event: z.object({ type: identifier }).passthrough() }),
  z.object({ type: z.literal('result'), taskId: identifier,
    status: z.enum(['completed', 'aborted', 'failed']), error: z.string().nullable() }),
  z.object({ type: z.literal('snapshot'), requestId: identifier, data: z.unknown() }),
  z.object({
    type: z.literal('model'),
    requestId: identifier,
    model: z.object({ provider: identifier, modelId: identifier }).nullable(),
    thinkingLevel: thinkingLevelSchema.nullable(),
    error: z.string().nullable(),
  }),
  z.object({
    type: z.literal('tool_request'),
    requestId: identifier,
    tool: z.enum(['schedule', 'worktree_worker']),
    args: z.record(z.string(), z.unknown()),
  }),
  z.object({ type: z.literal('fatal'), error: z.string() }),
]);

/** IPC is an external boundary, including messages sent by user extensions. */
export function parseWorkerMessage(raw: unknown): WorkerMessage {
  const message = workerMessageSchema.parse(raw);
  if (message.type === 'event' && message.event.type === 'session_usage') {
    return { type: 'event', event: sessionUsageSchema.parse(message.event) };
  }
  return message;
}

export function isSessionUsageEvent(event: WorkerEvent): event is SessionUsageEvent {
  return event.type === 'session_usage';
}

export interface WorkerConfig {
  sessionId: string;
  sessionKind?: SessionRecord['kind'];
  hasHistory: boolean;
  cwd: string;
  sessionDir: string;
  sessionFile: string | null;
  agentDir: string;
  browserBridgePath?: string;
  enableScheduleTool?: boolean;
  enableWorktreeWorkerTool?: boolean;
  model: ModelSelection | null;
  thinkingLevel?: PiThinkingLevel;
}

export type ParentCommand =
  | { type: 'initialize'; config: WorkerConfig }
  | { type: 'run'; taskId: string; kind: TaskKind; text: string; images?: TaskImage[] }
  | { type: 'abort' }
  | { type: 'snapshot'; requestId: string }
  | {
      type: 'set_model';
      requestId: string;
      provider: string;
      modelId: string;
      thinkingLevel?: PiThinkingLevel;
    }
  | {
      type: 'tool_response';
      requestId: string;
      ok: boolean;
      data?: unknown;
      error?: string;
    }
  | { type: 'shutdown' };

export type WorkerMessage =
  | {
      type: 'ready';
      sessionFile: string;
      model: ModelSelection | null;
      thinkingLevel?: PiThinkingLevel;
    }
  | { type: 'event'; event: WorkerEvent }
  | { type: 'result'; taskId: string; status: 'completed' | 'aborted' | 'failed'; error: string | null }
  | { type: 'snapshot'; requestId: string; data: unknown }
  | {
      type: 'model';
      requestId: string;
      model: ModelSelection | null;
      thinkingLevel: PiThinkingLevel | null;
      error: string | null;
    }
  | {
      type: 'tool_request';
      requestId: string;
      tool: 'schedule' | 'worktree_worker';
      args: Record<string, unknown>;
    }
  | { type: 'fatal'; error: string };
