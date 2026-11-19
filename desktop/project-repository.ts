import { execFile } from 'node:child_process';
import { basename, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { ProjectRepository } from './contracts.js';

export const projectRepositoryPathSchema = z.string().min(1).max(32_768).refine(isAbsolute, '项目目录必须是绝对路径');
const run = promisify(execFile);

function remoteRepositoryLabel(remote: string): string | null {
  const normalized = remote.trim().replace(/^[^/@]+@([^:]+):(.+)$/, '$1/$2')
    .replace(/^[^:]+:\/\//, '').replace(/^[^@]+@/, '').split(/[?#]/, 1)[0]!.replace(/\.git$/i, '');
  const segments = normalized.split('/').filter(Boolean).slice(1);
  if (segments.length < 2) return null;
  return segments.slice(-2).join('/');
}

/** The card identifies the repository owning a source, including sources nested below its root. */
export async function projectRepository(path: string): Promise<ProjectRepository | null> {
  let rootPath: string;
  try { rootPath = (await run('git', ['-C', path, 'rev-parse', '--show-toplevel'], { timeout: 5_000 })).stdout.trim(); }
  catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 128 && /not a git repository/i.test(failure.stderr ?? '')) return null;
    throw cause;
  }
  let remote: string;
  try { remote = (await run('git', ['-C', path, 'config', '--get', 'remote.origin.url'], { timeout: 5_000 })).stdout; }
  catch (cause) {
    const failure = cause as { code?: number; stderr?: string };
    if (failure.code !== 1 || failure.stderr?.trim()) throw cause;
    return { rootPath, label: basename(rootPath) };
  }
  return { rootPath, label: remoteRepositoryLabel(remote) ?? basename(rootPath) };
}
