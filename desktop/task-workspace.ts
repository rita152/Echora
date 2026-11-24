import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { TaskWorkspace } from './contracts.js';

const run = promisify(execFile);

export async function prepareTaskWorkspace(
  projectPath: string,
  environment: 'local' | 'worktree',
  worktreeRoot: string,
  baseRef = 'HEAD',
): Promise<TaskWorkspace> {
  if (environment === 'local') return { cwd: projectPath, branch: null };
  let root: string;
  try {
    root = (await run('git', ['-C', projectPath, 'rev-parse', '--show-toplevel'], {
      timeout: 10_000,
    })).stdout.trim();
  } catch (cause) {
    const error = new Error('Worktree mode requires a Git project.');
    error.cause = cause;
    throw error;
  }
  if (!root) throw new Error('Worktree mode requires a Git project.');
  const id = randomUUID().slice(0, 8);
  const branch = `echora/task-${id}`;
  const projectName = basename(root).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const cwd = join(worktreeRoot, `${projectName}-${id}`);
  await mkdir(worktreeRoot, { recursive: true, mode: 0o700 });
  try {
    await run('git', ['-C', root, 'worktree', 'add', '-b', branch, cwd, baseRef], {
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (cause) {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
    throw cause;
  }
  return { cwd, branch };
}
