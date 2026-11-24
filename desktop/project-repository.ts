import { execFile } from 'node:child_process';
import { basename, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { ProjectBranchContext, ProjectRepository } from './contracts.js';

export const projectRepositoryPathSchema = z.string().min(1).max(32_768).refine(isAbsolute, '项目目录必须是绝对路径');
const run = promisify(execFile);

function remoteRepositoryLabel(remote: string): string | null {
  const normalized = remote.trim().replace(/^[^/@]+@([^:]+):(.+)$/, '$1/$2')
    .replace(/^[^:]+:\/\//, '').replace(/^[^@]+@/, '').split(/[?#]/, 1)[0]!.replace(/\.git$/i, '');
  const segments = normalized.split('/').filter(Boolean).slice(1);
  if (segments.length < 2) return null;
  return segments.slice(-2).join('/');
}

async function repositoryRoot(path: string): Promise<string | null> {
  try {
    return (await run('git', ['-C', path, 'rev-parse', '--show-toplevel'], { timeout: 5_000 })).stdout.trim();
  } catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 128 && /not a git repository/i.test(failure.stderr ?? '')) return null;
    throw cause;
  }
}

/** The card identifies the repository owning a source, including sources nested below its root. */
export async function projectRepository(path: string): Promise<ProjectRepository | null> {
  const rootPath = await repositoryRoot(path);
  if (rootPath === null) return null;
  let remote: string;
  try { remote = (await run('git', ['-C', path, 'config', '--get', 'remote.origin.url'], { timeout: 5_000 })).stdout; }
  catch (cause) {
    const failure = cause as { code?: number; stderr?: string };
    if (failure.code !== 1 || failure.stderr?.trim()) throw cause;
    return { rootPath, label: basename(rootPath) };
  }
  return { rootPath, label: remoteRepositoryLabel(remote) ?? basename(rootPath) };
}

export async function projectBranchContext(path: string): Promise<ProjectBranchContext | null> {
  const rootPath = await repositoryRoot(path);
  if (rootPath === null) return null;
  const [currentBranch, branchList, status] = await Promise.all([
    run('git', ['-C', rootPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 5_000 })
      .then(result => result.stdout.trim() || null)
      .catch((cause: { code?: number; stderr?: string }) => {
        if (cause.code === 1 && !cause.stderr?.trim()) return null;
        throw cause;
      }),
    run('git', [
      '-C', rootPath, 'for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/heads',
    ], { timeout: 5_000, maxBuffer: 1024 * 1024 }),
    run('git', ['-C', rootPath, 'status', '--porcelain=v1', '--untracked-files=normal'], {
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    }),
  ]);
  const branches = branchList.stdout.split('\n').map(branch => branch.trim()).filter(Boolean);
  return {
    currentBranch,
    branches: currentBranch ? [currentBranch, ...branches.filter(branch => branch !== currentBranch)] : branches,
    dirtyFileCount: status.stdout.split('\n').filter(Boolean).length,
  };
}

async function branchContextOrThrow(path: string): Promise<ProjectBranchContext> {
  const context = await projectBranchContext(path);
  if (!context) throw new Error('The selected project is not a Git repository.');
  return context;
}

export async function checkoutProjectBranch(
  path: string,
  branch: string,
  create: boolean,
): Promise<ProjectBranchContext> {
  await run('git', ['-C', path, 'check-ref-format', '--branch', branch], {
    timeout: 5_000,
  });
  const context = await branchContextOrThrow(path);
  if (!create && !context.branches.includes(branch)) {
    throw new Error(`Branch "${branch}" does not exist.`);
  }
  if (create && context.branches.includes(branch)) {
    throw new Error(`Branch "${branch}" already exists.`);
  }
  await run('git', ['-C', path, 'switch', ...(create ? ['-c'] : []), branch], {
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  return branchContextOrThrow(path);
}
