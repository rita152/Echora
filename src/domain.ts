export interface ModelSelection {
  provider: string;
  modelId: string;
}

/** Used by both the HTTP boundary and direct worker callers when a continue task has no text. */
export const defaultContinuePrompt = '请继续上一次未完成的工作。';

export interface SessionRecord {
  id: string;
  cwd: string;
  sessionFile: string | null;
  model: ModelSelection | null;
  createdAt: string;
  updatedAt: string;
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

export interface EventRecord {
  id: number;
  sessionId: string;
  taskId: string | null;
  type: string;
  data: unknown;
  createdAt: string;
}

export interface UsageRecord {
  requestId: string;
  sessionId: string;
  taskId: string;
  clientId: string;
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  createdAt: string;
}

export interface UsageQuery {
  clientId: string;
  from?: string;
  to?: string;
}

export interface UsageSummary {
  provider: string;
  model: string;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}
