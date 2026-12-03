import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { agentHarnessIdSchema, type SessionRecord } from './domain.js';
import { errorMessage } from './errors.js';

export interface WorktreeWorkerToolOptions {
  sessionKind: SessionRecord['kind'];
  invoke: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
}

export const worktreeWorkerDescription =
  'Spawn and coordinate parallel worker agents bound to isolated Git worktrees of the current repository. Only available to orchestrator sessions.';

const worktreeWorkerModelInputSchema = z.object({
  provider: z.string(),
  modelId: z.string(),
}).strict();

const worktreeWorkerBatchItemSchema = z.object({
  title: z.string().optional(),
  prompt: z.string(),
  worktreeMode: z.enum(['create', 'reuse']).optional(),
  baseRef: z.string().optional(),
  branchName: z.string().optional(),
  worktreePath: z.string().optional(),
  reusePath: z.string().optional(),
  harness: agentHarnessIdSchema.optional(),
  model: worktreeWorkerModelInputSchema.nullable().optional(),
  thinkingLevel: z.string().optional(),
  harnessConfig: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

export const worktreeWorkerInputSchema = z.object({
  action: z.enum(['spawn', 'spawn_batch', 'list', 'stop', 'collect'])
    .describe('Operation: spawn a parallel worker in a Git worktree, spawn_batch for multiple workers in parallel, list workers, stop a worker, or collect a worker summary.'),
  title: z.string().optional().describe('Optional display title for the spawned worker session.'),
  prompt: z.string().optional().describe('Task instruction to execute inside the worker worktree (for action="spawn").'),
  worktreeMode: z.enum(['create', 'reuse']).optional().describe('Whether to create a new isolated Git worktree or reuse an existing one.'),
  baseRef: z.string().optional().describe('Base Git branch name or commit SHA when creating a new worktree (defaults to HEAD).'),
  branchName: z.string().optional().describe('Optional custom branch name for the new worktree.'),
  worktreePath: z.string().optional().describe('Optional custom absolute directory path for the new worktree.'),
  reusePath: z.string().optional().describe('Existing worktree absolute path when worktreeMode="reuse".'),
  harness: agentHarnessIdSchema.optional().describe('Optional coding agent harness override for the spawned worker (pi, codex, claude-code, antigravity).'),
  model: worktreeWorkerModelInputSchema.nullable().optional().describe('Optional model selection { provider, modelId } for the spawned worker.'),
  thinkingLevel: z.string().optional().describe('Optional thinking/reasoning level for the spawned worker.'),
  harnessConfig: z.record(z.string(), z.unknown()).nullable().optional().describe('Optional harness-specific configuration for the spawned worker.'),
  workers: z.array(worktreeWorkerBatchItemSchema).optional().describe('Array of worker definitions for action="spawn_batch".'),
  workerSessionId: z.string().optional().describe('Target worker session UUID for action="stop" or action="collect".'),
}).strict();

const worktreeWorkerParameters = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['spawn', 'spawn_batch', 'list', 'stop', 'collect'],
      description: 'Operation: spawn a parallel worker in a Git worktree, spawn_batch for multiple workers in parallel, list workers, stop a worker, or collect a worker summary.',
    },
    title: {
      type: 'string',
      description: 'Optional display title for the spawned worker session.',
    },
    prompt: {
      type: 'string',
      description: 'Task instruction to execute inside the worker worktree (for action="spawn").',
    },
    worktreeMode: {
      type: 'string',
      enum: ['create', 'reuse'],
      description: 'Whether to create a new isolated Git worktree or reuse an existing one.',
    },
    baseRef: {
      type: 'string',
      description: 'Base Git branch name or commit SHA when creating a new worktree (defaults to HEAD).',
    },
    branchName: {
      type: 'string',
      description: 'Optional custom branch name for the new worktree.',
    },
    worktreePath: {
      type: 'string',
      description: 'Optional custom absolute directory path for the new worktree.',
    },
    reusePath: {
      type: 'string',
      description: 'Existing worktree absolute path when worktreeMode="reuse".',
    },
    harness: {
      type: 'string',
      enum: ['pi', 'codex', 'claude-code', 'antigravity'],
      description: 'Optional coding agent harness override for the spawned worker (defaults to orchestrator harness).',
    },
    model: {
      type: 'object',
      additionalProperties: false,
      required: ['provider', 'modelId'],
      properties: {
        provider: { type: 'string' },
        modelId: { type: 'string' },
      },
      description: 'Optional model selection { provider, modelId } for the spawned worker.',
    },
    thinkingLevel: {
      type: 'string',
      description: 'Optional thinking/reasoning level for the spawned worker.',
    },
    harnessConfig: {
      type: 'object',
      additionalProperties: true,
      description: 'Optional harness-specific configuration for the spawned worker.',
    },
    workers: {
      type: 'array',
      description: 'Array of worker definitions for action="spawn_batch".',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          title: { type: 'string' },
          prompt: { type: 'string' },
          worktreeMode: { type: 'string', enum: ['create', 'reuse'] },
          baseRef: { type: 'string' },
          branchName: { type: 'string' },
          worktreePath: { type: 'string' },
          reusePath: { type: 'string' },
          harness: {
            type: 'string',
            enum: ['pi', 'codex', 'claude-code', 'antigravity'],
          },
          model: {
            type: 'object',
            additionalProperties: false,
            required: ['provider', 'modelId'],
            properties: {
              provider: { type: 'string' },
              modelId: { type: 'string' },
            },
          },
          thinkingLevel: { type: 'string' },
          harnessConfig: {
            type: 'object',
            additionalProperties: true,
          },
        },
      },
    },
    workerSessionId: {
      type: 'string',
      description: 'Target worker session UUID for action="stop" or action="collect".',
    },
  },
};

export interface WorktreeWorkerToolExecutionResult {
  content: Array<{ type: 'text'; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}

export async function executeWorktreeWorkerTool(
  options: WorktreeWorkerToolOptions,
  rawParams: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<WorktreeWorkerToolExecutionResult> {
  if (options.sessionKind !== 'orchestrator') {
    return {
      content: [{ type: 'text', text: 'Error: worktree_worker is only available to orchestrator sessions.' }],
      details: { error: 'Forbidden' },
      isError: true,
    };
  }
  const args = (rawParams && typeof rawParams === 'object' ? rawParams : {}) as Record<string, unknown>;
  try {
    const result = await options.invoke(args, signal);
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      details: (result && typeof result === 'object' ? result : { result }) as Record<string, unknown>,
    };
  } catch (cause) {
    const message = errorMessage(cause);
    return {
      content: [{ type: 'text', text: `Error: ${message}` }],
      details: { error: message },
      isError: true,
    };
  }
}

export function createWorktreeWorkerToolDefinition(options: WorktreeWorkerToolOptions): ToolDefinition {
  return {
    name: 'worktree_worker',
    label: 'Worktree Worker',
    description: worktreeWorkerDescription,
    parameters: worktreeWorkerParameters as unknown as ToolDefinition['parameters'],
    async execute(_toolCallId, params, signal) {
      return executeWorktreeWorkerTool(
        options,
        (params && typeof params === 'object' ? params : {}) as Record<string, unknown>,
        signal,
      );
    },
  };
}
