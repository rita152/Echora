import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { SessionRecord } from './domain.js';
import { errorMessage } from './errors.js';

export interface WorktreeWorkerToolOptions {
  sessionKind: SessionRecord['kind'];
  invoke: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
}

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
        },
      },
    },
    workerSessionId: {
      type: 'string',
      description: 'Target worker session UUID for action="stop" or action="collect".',
    },
  },
};

export function createWorktreeWorkerToolDefinition(options: WorktreeWorkerToolOptions): ToolDefinition {
  return {
    name: 'worktree_worker',
    label: 'Worktree Worker',
    description: 'Spawn and coordinate parallel worker agents bound to isolated Git worktrees of the current repository. Only available to orchestrator sessions.',
    parameters: worktreeWorkerParameters as unknown as ToolDefinition['parameters'],
    async execute(_toolCallId, params, signal) {
      if (options.sessionKind !== 'orchestrator') {
        return {
          content: [{ type: 'text', text: 'Error: worktree_worker is only available to orchestrator sessions.' }],
          details: { error: 'Forbidden' },
          isError: true,
        };
      }
      const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
      try {
        const result = await options.invoke(args, signal);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          details: result,
        };
      } catch (cause) {
        const message = errorMessage(cause);
        return {
          content: [{ type: 'text', text: `Error: ${message}` }],
          details: { error: message },
          isError: true,
        };
      }
    },
  };
}
