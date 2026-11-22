import { z } from 'zod';

export interface ModelSelection {
  provider: string;
  modelId: string;
}

export const thinkingLevelSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export type PiThinkingLevel = z.infer<typeof thinkingLevelSchema>;

export interface ModelOption extends ModelSelection {
  name: string;
  reasoning: boolean;
  thinkingLevels: PiThinkingLevel[];
  input: Array<'text' | 'image'>;
}

export interface ModelCatalog {
  models: ModelOption[];
  defaultModel: ModelSelection | null;
  defaultThinkingLevel: PiThinkingLevel;
}

/** Used by both the HTTP boundary and direct worker callers when a continue task has no text. */
export const defaultContinuePrompt = '请继续上一次未完成的工作。';

export interface SessionRecord {
  id: string;
  title: string;
  kind: 'orchestrator' | 'side_chat' | 'worker';
  parentSessionId: string | null;
  cwd: string;
  sessionFile: string | null;
  model: ModelSelection | null;
  modelOverride: ModelSelection | null;
  thinkingLevel: PiThinkingLevel | null;
  createdAt: string;
  updatedAt: string;
}

export interface TerminalRecord {
  id: string;
  sessionId: string;
  command: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  exitCode: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type TaskKind = 'prompt' | 'continue' | 'compact';
export type TaskStatus = 'queued' | 'running' | 'completed' | 'aborted' | 'failed' | 'interrupted';

export interface TaskRecord {
  id: string;
  sessionId: string;
  clientId: string;
  kind: TaskKind;
  text: string;
  status: TaskStatus;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface TaskImage {
  type: 'image';
  data: string;
  mimeType: string;
}

export type TaskSummary = Pick<TaskRecord,
  'id' | 'sessionId' | 'kind' | 'status' | 'error' | 'createdAt' | 'finishedAt'
> & { title: string };

export interface EventRecord {
  id: number;
  sessionId: string;
  taskId: string | null;
  type: string;
  data: unknown;
  createdAt: string;
}

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface UsageRecord extends UsageTotals {
  requestId: string;
  sessionId: string;
  taskId: string;
  clientId: string;
  provider: string;
  model: string;
  createdAt: string;
}

export interface UsageQuery {
  clientId: string;
  from?: string;
  to?: string;
}

export interface UsageSummary extends UsageTotals {
  provider: string;
  model: string;
  requests: number;
}
