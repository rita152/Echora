import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { PullRequestList } from './contracts.js';
import { resolveGitHubRepository } from './github-items.js';

const run = promisify(execFile);
const pullRequestsSchema = z.array(z.object({
  number: z.number().int().positive(), title: z.string(), url: z.url().refine(value => /^https?:\/\//.test(value)),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']), isDraft: z.boolean(), author: z.object({ login: z.string().min(1) }).nullable(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), headRefName: z.string(), baseRefName: z.string(),
}));

/** Reads GitHub through gh using the selected project's origin; no GitHub mutation is issued. */
export async function listPullRequests(path: string): Promise<PullRequestList> {
  const resolution = await resolveGitHubRepository(path);
  if (resolution.status !== 'ready') return { status: 'unavailable', reason: resolution.status };
  const repository = resolution;
  const response = await run('gh', ['pr', 'list', '--repo', repository.argument, '--state', 'all', '--limit', '100', '--json',
    'number,title,url,state,isDraft,author,createdAt,updatedAt,headRefName,baseRefName'], {
    cwd: path, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  const records = pullRequestsSchema.parse(JSON.parse(response.stdout));
  return { status: 'ready', repository: repository.label,
    items: records.map(record => ({ ...record, author: record.author?.login ?? null })) };
}
