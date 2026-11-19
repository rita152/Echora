import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { PullRequestList } from './contracts.js';

const run = promisify(execFile);
const pullRequestsSchema = z.array(z.object({
  number: z.number().int().positive(), title: z.string(), url: z.url().refine(value => /^https?:\/\//.test(value)),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']), isDraft: z.boolean(), author: z.object({ login: z.string().min(1) }).nullable(),
  updatedAt: z.iso.datetime(), headRefName: z.string(), baseRefName: z.string(),
}));

function repositoryFromRemote(remote: string): { argument: string; label: string } {
  const scp = /^[^/@]+@([^:]+):(.+)$/.exec(remote);
  const url = scp ? new URL(`ssh://${scp[1]}/${scp[2]}`) : new URL(remote);
  const parts = url.pathname.replace(/\.git\/?$/, '').split('/').filter(Boolean);
  if (parts.length !== 2 || !url.hostname) throw new Error(`无法识别 Git origin 仓库：${remote}`);
  return { argument: `${url.hostname}/${parts.join('/')}`, label: parts.join('/') };
}

/** Reads GitHub through gh using the selected project's origin; no GitHub mutation is issued. */
export async function listPullRequests(path: string): Promise<PullRequestList> {
  try { await run('git', ['-C', path, 'rev-parse', '--show-toplevel'], { timeout: 5_000 }); }
  catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 128 && /not a git repository/i.test(failure.stderr ?? '')) return { status: 'unavailable', reason: 'not-repository' };
    throw cause;
  }
  let remote: string;
  try { remote = (await run('git', ['-C', path, 'config', '--get', 'remote.origin.url'], { timeout: 5_000 })).stdout.trim(); }
  catch (cause) {
    const failure = cause as { code?: number; stderr?: string };
    if (failure.code === 1 && !failure.stderr?.trim()) return { status: 'unavailable', reason: 'no-origin' };
    throw cause;
  }
  if (!remote) return { status: 'unavailable', reason: 'no-origin' };
  const repository = repositoryFromRemote(remote);
  const response = await run('gh', ['pr', 'list', '--repo', repository.argument, '--state', 'all', '--limit', '100', '--json',
    'number,title,url,state,isDraft,author,updatedAt,headRefName,baseRefName'], {
    cwd: path, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  const records = pullRequestsSchema.parse(JSON.parse(response.stdout));
  return { status: 'ready', repository: repository.label,
    items: records.map(record => ({ ...record, author: record.author?.login ?? null })) };
}
