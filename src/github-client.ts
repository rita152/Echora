import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  GitHubActor,
  GitHubCheck,
  GitHubComment,
  GitHubInboxItem,
  GitHubInboxList,
  GitHubIssueDetail,
  GitHubIssueSummary,
  GitHubLabel,
  PullRequestAction,
  PullRequestDetail,
  PullRequestDiff,
  PullRequestMergeMethod,
  PullRequestReviewEvent,
  PullRequestStack,
  PullRequestStackEntry,
} from './domain.js';
import { HttpError } from './errors.js';
import {
  GitHubCredentials,
  tokenFingerprint,
  type VerifiedViewer,
} from './github-credentials.js';

const run = promisify(execFile);
const MAX_PULL_REQUEST_DIFF_BYTES = 8 * 1024 * 1024;

const REVIEW_THREADS_QUERY = `query EchoraReviewThreads($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          comments(first: 100) {
            nodes { id databaseId body createdAt updatedAt url path line author { login name avatarUrl } }
          }
        }
      }
    }
  }
}`;

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

export interface ResolvedGitHubRepository {
  status: 'ready';
  argument: string;
  label: string;
  host: string;
  owner: string;
  name: string;
  url: string;
  rootPath: string;
}

export type GitRepositoryResolution =
  | ResolvedGitHubRepository
  | { status: 'not-repository' | 'no-origin' };

export interface GitBranchStatus {
  isRepository: boolean;
  rootPath: string | null;
  currentBranch: string | null;
  dirtyFileCount: number;
}

function parseRemoteRepository(remote: string): {
  argument: string;
  label: string;
  host: string;
  owner: string;
  name: string;
  url: string;
} | null {
  const trimmed = remote.trim();
  if (!trimmed) return null;
  const scp = /^[^/@]+@([^:]+):(.+)$/.exec(trimmed);
  let parsed: URL;
  try {
    parsed = scp ? new URL(`ssh://${scp[1]}/${scp[2]}`) : new URL(trimmed);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const parts = parsed.pathname.replace(/\.git\/?$/, '').split('/').filter(Boolean);
  if (!host || parts.length !== 2) return null;
  const owner = parts[0]!;
  const name = parts[1]!;
  const label = `${owner}/${name}`;
  return {
    argument: `${host}/${label}`,
    label,
    host,
    owner,
    name,
    url: `https://${host}/${label}`,
  };
}

export async function resolveGitRepository(cwd: string): Promise<GitRepositoryResolution> {
  let rootPath: string;
  try {
    rootPath = (await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 5_000 })).stdout.trim();
  } catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 128 && /not a git repository/i.test(failure.stderr ?? '')) {
      return { status: 'not-repository' };
    }
    throw cause;
  }
  let remote: string;
  try {
    remote = (await run('git', ['-C', rootPath, 'config', '--get', 'remote.origin.url'], {
      timeout: 5_000,
    })).stdout.trim();
  } catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 1 && !failure.stderr?.trim()) return { status: 'no-origin' };
    throw cause;
  }
  const repo = parseRemoteRepository(remote);
  if (!repo) return { status: 'no-origin' };
  return { status: 'ready', ...repo, rootPath };
}

export async function readGitBranchStatus(cwd: string): Promise<GitBranchStatus> {
  let rootPath: string;
  try {
    rootPath = (await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 5_000 })).stdout.trim();
  } catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 128 && /not a git repository/i.test(failure.stderr ?? '')) {
      return { isRepository: false, rootPath: null, currentBranch: null, dirtyFileCount: 0 };
    }
    throw cause;
  }
  const [currentBranch, status] = await Promise.all([
    run('git', ['-C', rootPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 5_000 })
      .then(result => result.stdout.trim() || null)
      .catch((cause: { code?: number; stderr?: string }) => {
        if (cause.code === 1 && !cause.stderr?.trim()) return null;
        throw cause;
      }),
    run('git', ['-C', rootPath, 'status', '--porcelain=v1', '--untracked-files=normal'], {
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    }),
  ]);
  return {
    isRepository: true,
    rootPath,
    currentBranch,
    dirtyFileCount: status.stdout.split('\n').filter(Boolean).length,
  };
}

function stackEntries<T extends PullRequestStackEntry>(items: readonly T[]): Map<number, PullRequestStack> {
  const open = items.filter(item => item.state === 'OPEN');
  const byHead = new Map(open.map(item => [item.headRefName, item]));
  const children = new Map<string, T[]>();
  for (const item of open) {
    const siblings = children.get(item.baseRefName) ?? [];
    siblings.push(item);
    children.set(item.baseRefName, siblings);
  }
  const stacks = new Map<number, PullRequestStack>();
  for (const item of open) {
    let root = item;
    const seen = new Set<number>();
    while (byHead.has(root.baseRefName)) {
      const parent = byHead.get(root.baseRefName)!;
      if (parent.number === root.number || seen.has(parent.number)) break;
      seen.add(root.number);
      root = parent;
    }
    const entries: T[] = [];
    let cursor: T | undefined = root;
    const chainSeen = new Set<number>();
    while (cursor && !chainSeen.has(cursor.number)) {
      entries.push(cursor);
      chainSeen.add(cursor.number);
      const next: T[] = (children.get(cursor.headRefName) ?? [])
        .filter(candidate => !chainSeen.has(candidate.number));
      if (next.length > 1) break;
      cursor = next[0];
    }
    if (entries.length < 2) continue;
    const entryData: PullRequestStackEntry[] = entries.map(({
      number, title, url, state, isDraft, headRefName, baseRefName,
    }) => ({ number, title, url, state, isDraft, headRefName, baseRefName }));
    entries.forEach((entry, index) => {
      stacks.set(entry.number, {
        position: index + 1,
        size: entries.length,
        baseBranch: root.baseRefName,
        entries: entryData,
      });
    });
  }
  return stacks;
}

function annotateStacks<T extends PullRequestStackEntry>(
  items: readonly T[],
): Array<T & { stack?: PullRequestStack }> {
  const stacks = stackEntries(items);
  return items.map(item => {
    const stack = stacks.get(item.number);
    return stack ? { ...item, stack } : item;
  });
}

// ---------- Direct GitHub REST + GraphQL API Client ----------

const restUserSchema = z.object({
  login: z.string().min(1),
  name: z.string().nullish(),
  avatar_url: z.string().nullish(),
}).passthrough();

const restLabelSchema = z.object({
  name: z.string().min(1),
  color: z.string().nullish(),
}).passthrough();

const restPullSchema = z.object({
  number: z.number().int().positive(),
  node_id: z.string().optional(),
  title: z.string(),
  html_url: z.string(),
  state: z.enum(['open', 'closed']),
  merged_at: z.string().nullish(),
  draft: z.boolean().optional().default(false),
  user: restUserSchema.nullish(),
  created_at: z.string(),
  updated_at: z.string(),
  closed_at: z.string().nullish(),
  body: z.string().nullish(),
  head: z.object({ ref: z.string(), sha: z.string().optional().default('') }),
  base: z.object({ ref: z.string() }),
  labels: z.array(restLabelSchema).optional().default([]),
  assignees: z.array(restUserSchema).optional().default([]),
  requested_reviewers: z.array(restUserSchema).optional().default([]),
  additions: z.number().int().nonnegative().optional().default(0),
  deletions: z.number().int().nonnegative().optional().default(0),
  changed_files: z.number().int().nonnegative().optional().default(0),
  mergeable: z.boolean().nullish(),
  mergeable_state: z.string().nullish(),
  comments: z.number().int().nonnegative().optional().default(0),
  review_comments: z.number().int().nonnegative().optional().default(0),
}).passthrough();

const restIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  html_url: z.string(),
  state: z.enum(['open', 'closed']),
  state_reason: z.enum(['completed', 'not_planned', 'reopened']).nullish(),
  user: restUserSchema.nullish(),
  created_at: z.string(),
  updated_at: z.string(),
  closed_at: z.string().nullish(),
  body: z.string().nullish(),
  labels: z.array(restLabelSchema).optional().default([]),
  assignees: z.array(restUserSchema).optional().default([]),
  comments: z.number().int().nonnegative().optional().default(0),
  pull_request: z.unknown().optional(),
}).passthrough();

const restCommentSchema = z.object({
  id: z.union([z.number(), z.string()]),
  user: restUserSchema.nullish(),
  body: z.string().nullish(),
  created_at: z.string(),
  updated_at: z.string().nullish(),
  html_url: z.string().nullish(),
  path: z.string().nullish(),
  line: z.number().int().nullish(),
  original_line: z.number().int().nullish(),
}).passthrough();

const restReviewSchema = z.object({
  id: z.union([z.number(), z.string()]),
  user: restUserSchema.nullish(),
  body: z.string().nullish(),
  submitted_at: z.string().nullish(),
  state: z.string(),
  html_url: z.string().nullish(),
}).passthrough();

const restCommitSchema = z.object({
  sha: z.string().min(1),
  commit: z.object({
    message: z.string(),
    author: z.object({ name: z.string().nullish(), date: z.string().nullish() }).nullish(),
    committer: z.object({ date: z.string().nullish() }).nullish(),
  }),
  author: restUserSchema.nullish(),
}).passthrough();

const restFileSchema = z.object({
  filename: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
}).passthrough();

const restCheckRunsSchema = z.object({
  check_runs: z.array(z.object({
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullish(),
    html_url: z.string().nullish(),
    details_url: z.string().nullish(),
  }).passthrough()).default([]),
});

const restCombinedStatusSchema = z.object({
  statuses: z.array(z.object({
    context: z.string(),
    state: z.string(),
    target_url: z.string().nullish(),
  }).passthrough()).default([]),
});

const restRepoSchema = z.object({
  allow_merge_commit: z.boolean().optional().default(true),
  allow_squash_merge: z.boolean().optional().default(true),
  allow_rebase_merge: z.boolean().optional().default(true),
}).passthrough();

const reviewThreadsGraphqlSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          nodes: z.array(z.object({
            id: z.string().min(1),
            isResolved: z.boolean(),
            comments: z.object({
              nodes: z.array(z.object({
                id: z.string(),
                databaseId: z.number().int().positive().nullish(),
                body: z.string(),
                createdAt: z.string(),
                updatedAt: z.string().nullish(),
                url: z.string().nullish(),
                path: z.string().nullish(),
                line: z.number().int().nullish(),
                author: z.object({
                  login: z.string().min(1),
                  name: z.string().nullish(),
                  avatarUrl: z.string().nullish(),
                }).nullish(),
              })),
            }),
          })),
        }),
      }).nullish(),
    }).nullish(),
  }).optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

function restActor(user: z.infer<typeof restUserSchema> | null | undefined, host: string): GitHubActor | null {
  if (!user) return null;
  const fallbackAvatar = host === 'github.com'
    ? `https://github.com/${encodeURIComponent(user.login)}.png?size=32`
    : `https://${host}/${encodeURIComponent(user.login)}.png?size=32`;
  return {
    login: user.login,
    name: user.name?.trim() || null,
    avatarUrl: user.avatar_url ?? fallbackAvatar,
  };
}

function mapLabels(values: z.infer<typeof restLabelSchema>[]): GitHubLabel[] {
  return values.map(label => ({ name: label.name, color: label.color ?? null }));
}

function normalizeCheckStatus(raw: string): GitHubCheck['status'] {
  const value = raw.toLowerCase();
  if (value === 'success' || value === 'neutral' || value === 'skipped') return value;
  if (['failure', 'error', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(value)) {
    return 'failure';
  }
  return 'pending';
}

function mapPrState(pr: z.infer<typeof restPullSchema>): 'OPEN' | 'CLOSED' | 'MERGED' {
  if (pr.merged_at) return 'MERGED';
  return pr.state === 'open' ? 'OPEN' : 'CLOSED';
}

function mapIssueStateReason(reason: 'completed' | 'not_planned' | 'reopened' | null | undefined): GitHubIssueSummary['stateReason'] {
  if (reason === 'completed') return 'COMPLETED';
  if (reason === 'not_planned') return 'NOT_PLANNED';
  if (reason === 'reopened') return 'REOPENED';
  return null;
}

function mapPrSummary(
  pr: z.infer<typeof restPullSchema>,
  repository: string,
  host: string,
  viewer: string | null,
  commentCountOverride?: number,
): Extract<GitHubInboxItem, { kind: 'pullRequest' }> {
  const author = restActor(pr.user, host);
  const viewerAuthored = viewer !== null && author?.login.toLowerCase() === viewer.toLowerCase();
  const viewerAssigned = viewer !== null && pr.assignees.some(assignee => assignee.login.toLowerCase() === viewer.toLowerCase());
  const viewerReviewRequested = viewer !== null
    && pr.requested_reviewers.some(reviewer => reviewer.login.toLowerCase() === viewer.toLowerCase());
  const viewerInvolved = viewerAuthored || viewerAssigned || viewerReviewRequested;
  return {
    kind: 'pullRequest',
    repository,
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    state: mapPrState(pr),
    isDraft: Boolean(pr.draft),
    author: author?.login ?? null,
    actor: author,
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    headRefName: pr.head.ref,
    baseRefName: pr.base.ref,
    headRefOid: pr.head.sha || null,
    labels: mapLabels(pr.labels),
    commentCount: commentCountOverride ?? (pr.comments + pr.review_comments),
    viewerInvolved,
    viewerReviewRequested,
    viewerAuthored,
    viewerAssigned,
  };
}

function mapIssueSummary(
  issue: z.infer<typeof restIssueSchema>,
  repository: string,
  host: string,
  viewer: string | null,
): GitHubIssueSummary {
  const author = restActor(issue.user, host);
  const assignees = issue.assignees.map(entry => restActor(entry, host)).filter((value): value is GitHubActor => value !== null);
  const viewerAuthored = viewer !== null && author?.login.toLowerCase() === viewer.toLowerCase();
  const viewerAssigned = viewer !== null && assignees.some(assignee => assignee.login.toLowerCase() === viewer.toLowerCase());
  return {
    kind: 'issue',
    repository,
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    state: issue.state === 'open' ? 'OPEN' : 'CLOSED',
    stateReason: mapIssueStateReason(issue.state_reason),
    author,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    closedAt: issue.closed_at ?? null,
    labels: mapLabels(issue.labels),
    assignees,
    commentCount: issue.comments,
    viewerInvolved: viewerAuthored || viewerAssigned,
    viewerReviewRequested: false,
    viewerAuthored,
    viewerAssigned,
  };
}

interface ETagCacheEntry {
  etag: string | null;
  data: unknown;
}

export class DirectGitHubApi {
  private readonly apiBaseUrlOverride: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly etagCache = new Map<string, ETagCacheEntry>();
  private readonly maxCacheEntries = 500;

  constructor(options: { apiBaseUrlOverride?: string | null; fetchImpl?: typeof fetch } = {}) {
    if (options.apiBaseUrlOverride) {
      const parsed = new URL(options.apiBaseUrlOverride);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('ECHORA_GITHUB_API_URL must be an HTTP or HTTPS URL');
      }
      this.apiBaseUrlOverride = parsed.href.replace(/\/+$/, '');
    } else {
      this.apiBaseUrlOverride = null;
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get hasBaseUrlOverride(): boolean {
    return this.apiBaseUrlOverride !== null;
  }

  private restUrl(host: string, path: string): string {
    const base = this.apiBaseUrlOverride
      ?? (host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`);
    return `${base}${path.startsWith('/') ? path : `/${path}`}`;
  }

  private graphqlEndpoint(host: string): string {
    if (this.apiBaseUrlOverride) return `${this.apiBaseUrlOverride}/graphql`;
    return host === 'github.com' ? 'https://api.github.com/graphql' : `https://${host}/api/graphql`;
  }

  invalidateRepository(host: string, label: string): void {
    const needle = `/repos/${label.toLowerCase()}/`;
    const hostBase = this.restUrl(host, '').toLowerCase();
    for (const key of this.etagCache.keys()) {
      const lower = key.toLowerCase();
      if (lower.includes(needle) && lower.includes(hostBase)) {
        this.etagCache.delete(key);
      }
    }
  }

  private rememberEtag(key: string, entry: ETagCacheEntry): void {
    this.etagCache.delete(key);
    this.etagCache.set(key, entry);
    if (this.etagCache.size > this.maxCacheEntries) {
      const oldest = this.etagCache.keys().next().value;
      if (oldest !== undefined) this.etagCache.delete(oldest);
    }
  }

  private sanitizeHttpError(status: number, host: string, path: string, bodyText: string, headers: Headers): HttpError {
    let apiMessage = '';
    try {
      const parsed = JSON.parse(bodyText) as { message?: unknown };
      if (typeof parsed.message === 'string') apiMessage = parsed.message.trim();
    } catch {
      // Non-JSON response body; ignore raw text to keep errors concise.
    }
    if (status === 401) {
      return new HttpError(401, `GitHub authentication failed (${host}). Check or reconfigure your GitHub token.`);
    }
    if (status === 403 || status === 429) {
      const remaining = headers.get('x-ratelimit-remaining');
      if (remaining === '0' || /rate limit/i.test(apiMessage)) {
        return new HttpError(429, `GitHub API rate limit exceeded (${host}). Configure a personal access token or wait before retrying.`);
      }
      return new HttpError(403, apiMessage ? `GitHub access denied (${host}): ${apiMessage}` : `GitHub access denied (${host}) on ${path}`);
    }
    if (status === 404) {
      return new HttpError(404, `GitHub resource not found (${path}). Check repository access and token permissions.`);
    }
    return new HttpError(status >= 400 && status < 600 ? status : 502, apiMessage || `GitHub API error (${status}) on ${path}`);
  }

  private async requestJson<T>(
    host: string,
    path: string,
    token: string | null,
    options: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH'; body?: unknown; useCache?: boolean } = {},
  ): Promise<{ data: T; headers: Headers }> {
    const method = options.method ?? 'GET';
    const url = this.restUrl(host, path);
    const cacheKey = `${tokenFingerprint(token)}:${method}:${url}`;
    const cached = method === 'GET' && options.useCache !== false ? this.etagCache.get(cacheKey) : undefined;
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'Echora-Desktop',
      'x-github-api-version': '2022-11-28',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    if (cached?.etag) headers['if-none-match'] = cached.etag;
    if (options.body !== undefined) headers['content-type'] = 'application/json';

    const response = await this.fetchImpl(url, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(25_000),
    });

    if (response.status === 304 && cached) {
      this.rememberEtag(cacheKey, cached);
      return { data: cached.data as T, headers: response.headers };
    }

    const text = await response.text();
    if (!response.ok) {
      throw this.sanitizeHttpError(response.status, host, path, text, response.headers);
    }
    const data = (text.trim() ? JSON.parse(text) : {}) as T;
    if (method === 'GET' && options.useCache !== false) {
      const etag = response.headers.get('etag');
      if (etag) this.rememberEtag(cacheKey, { etag, data });
    }
    return { data, headers: response.headers };
  }

  private async requestText(host: string, path: string, token: string | null, accept: string): Promise<string> {
    const url = this.restUrl(host, path);
    const headers: Record<string, string> = {
      accept,
      'user-agent': 'Echora-Desktop',
      'x-github-api-version': '2022-11-28',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(25_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw this.sanitizeHttpError(response.status, host, path, text, response.headers);
    }
    return text;
  }

  private async requestGraphql<T>(
    host: string,
    token: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const response = await this.fetchImpl(this.graphqlEndpoint(host), {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': 'Echora-Desktop',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(25_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw this.sanitizeHttpError(response.status, host, '/graphql', text, response.headers);
    }
    const payload = JSON.parse(text) as T & { errors?: Array<{ message: string }> };
    if (payload.errors?.length) {
      throw new HttpError(502, payload.errors.map(error => error.message).join('; '));
    }
    return payload;
  }

  async verifyViewer(host: string, token: string): Promise<VerifiedViewer> {
    const { data, headers } = await this.requestJson<unknown>(host, '/user', token, { useCache: false });
    const parsed = restUserSchema.parse(data);
    const scopesHeader = headers.get('x-oauth-scopes') ?? '';
    const scopes = scopesHeader.split(',').map(scope => scope.trim()).filter(Boolean);
    return {
      login: parsed.login,
      name: parsed.name?.trim() || null,
      avatarUrl: parsed.avatar_url ?? null,
      scopes,
    };
  }

  async listInbox(repo: ResolvedGitHubRepository, token: string | null): Promise<GitHubInboxList> {
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    const [pullsResult, issuesResult, viewerResult] = await Promise.allSettled([
      this.requestJson<unknown>(repo.host, `${prefix}/pulls?state=all&sort=updated&direction=desc&per_page=100`, token),
      this.requestJson<unknown>(repo.host, `${prefix}/issues?state=all&sort=updated&direction=desc&per_page=100`, token),
      token ? this.requestJson<unknown>(repo.host, '/user', token) : Promise.resolve(null),
    ]);

    if (pullsResult.status === 'rejected' && issuesResult.status === 'rejected') {
      throw pullsResult.reason ?? issuesResult.reason;
    }

    const viewer = viewerResult.status === 'fulfilled' && viewerResult.value
      ? restUserSchema.safeParse(viewerResult.value.data).data?.login ?? null
      : null;

    const rawPulls = pullsResult.status === 'fulfilled' ? z.array(restPullSchema).parse(pullsResult.value.data) : [];
    const rawIssuesAll = issuesResult.status === 'fulfilled' ? z.array(restIssueSchema).parse(issuesResult.value.data) : [];
    const issueCommentCounts = new Map<number, number>(rawIssuesAll.map(item => [item.number, item.comments]));

    const warnings: string[] = [];
    if (pullsResult.status === 'rejected') warnings.push(`Pull requests could not be loaded: ${String(pullsResult.reason)}`);
    if (issuesResult.status === 'rejected') warnings.push(`Issues could not be loaded: ${String(issuesResult.reason)}`);

    const truncated: string[] = [];
    if (rawPulls.length >= 100) truncated.push('Pull requests');
    if (rawIssuesAll.length >= 100) truncated.push('Issues');

    const mappedPulls = rawPulls.map(pr => mapPrSummary(pr, repo.label, repo.host, viewer, issueCommentCounts.get(pr.number)));
    const stackedPulls = annotateStacks(mappedPulls);
    const pureIssues = rawIssuesAll
      .filter(item => item.pull_request === undefined)
      .map(item => mapIssueSummary(item, repo.label, repo.host, viewer));

    return {
      status: 'ready',
      repository: repo.label,
      viewer,
      items: [...stackedPulls, ...pureIssues],
      warnings,
      truncated,
      source: 'api',
      syncedAt: new Date().toISOString(),
    };
  }

  async getPullRequest(repo: ResolvedGitHubRepository, number: number, token: string | null): Promise<PullRequestDetail> {
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

    const [
      prRes,
      repoRes,
      issueCommentsRes,
      reviewsRes,
      commitsRes,
      filesRes,
      openPullsRes,
      graphqlThreadsRes,
    ] = await Promise.all([
      this.requestJson<unknown>(repo.host, `${prefix}/pulls/${number}`, token),
      this.requestJson<unknown>(repo.host, prefix, token).catch(() => null),
      this.requestJson<unknown>(repo.host, `${prefix}/issues/${number}/comments?per_page=100`, token),
      this.requestJson<unknown>(repo.host, `${prefix}/pulls/${number}/reviews?per_page=100`, token),
      this.requestJson<unknown>(repo.host, `${prefix}/pulls/${number}/commits?per_page=100`, token),
      this.requestJson<unknown>(repo.host, `${prefix}/pulls/${number}/files?per_page=100`, token),
      this.requestJson<unknown>(repo.host, `${prefix}/pulls?state=open&per_page=100`, token)
        .then(result => ({ status: 'fulfilled' as const, value: z.array(restPullSchema).parse(result.data) }))
        .catch(() => ({ status: 'rejected' as const })),
      token
        ? this.requestGraphql<unknown>(repo.host, token, REVIEW_THREADS_QUERY, {
            owner: repo.owner,
            name: repo.name,
            number,
          })
          .then(result => ({ status: 'fulfilled' as const, value: reviewThreadsGraphqlSchema.parse(result) }))
          .catch(() => ({ status: 'rejected' as const }))
        : Promise.resolve({ status: 'rejected' as const }),
    ]);

    const pr = restPullSchema.parse(prRes.data);
    const repoMeta = repoRes ? restRepoSchema.parse(repoRes.data) : { allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true };
    const rawIssueComments = z.array(restCommentSchema).parse(issueCommentsRes.data);
    const rawReviews = z.array(restReviewSchema).parse(reviewsRes.data);
    const rawCommits = z.array(restCommitSchema).parse(commitsRes.data);
    const rawFiles = z.array(restFileSchema).parse(filesRes.data);

    let inlineComments: GitHubComment[] = [];
    let commentsIncomplete = false;
    if (graphqlThreadsRes.status === 'fulfilled') {
      inlineComments = (graphqlThreadsRes.value.data?.repository?.pullRequest?.reviewThreads.nodes ?? [])
        .flatMap(thread => thread.comments.nodes.map(comment => ({
          id: String(comment.databaseId ?? comment.id),
          author: comment.author ? {
            login: comment.author.login,
            name: comment.author.name?.trim() || null,
            avatarUrl: comment.author.avatarUrl ?? null,
          } : null,
          body: comment.body,
          createdAt: comment.createdAt,
          updatedAt: comment.updatedAt ?? null,
          url: comment.url ?? null,
          kind: 'review' as const,
          path: comment.path ?? null,
          line: comment.line ?? null,
          reviewState: null,
          threadId: thread.id,
          isResolved: thread.isResolved,
        })));
    } else {
      try {
        const restReviewComments = await this.requestJson<unknown>(
          repo.host,
          `${prefix}/pulls/${number}/comments?per_page=100`,
          token,
        );
        inlineComments = z.array(restCommentSchema).parse(restReviewComments.data).map(comment => ({
          id: String(comment.id),
          author: restActor(comment.user, repo.host),
          body: comment.body ?? '',
          createdAt: comment.created_at,
          updatedAt: comment.updated_at ?? null,
          url: comment.html_url ?? null,
          kind: 'review' as const,
          path: comment.path ?? null,
          line: comment.line ?? comment.original_line ?? null,
          reviewState: null,
          threadId: null,
          isResolved: null,
        }));
      } catch {
        commentsIncomplete = true;
      }
    }

    const headSha = pr.head.sha;
    const checksList: GitHubCheck[] = [];
    if (headSha) {
      const [checkRunsRes, statusRes] = await Promise.allSettled([
        this.requestJson<unknown>(repo.host, `${prefix}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`, token),
        this.requestJson<unknown>(repo.host, `${prefix}/commits/${encodeURIComponent(headSha)}/status`, token),
      ]);
      if (checkRunsRes.status === 'fulfilled') {
        for (const runItem of restCheckRunsSchema.parse(checkRunsRes.value.data).check_runs) {
          checksList.push({
            name: runItem.name,
            status: normalizeCheckStatus(runItem.conclusion ?? runItem.status),
            url: runItem.html_url ?? runItem.details_url ?? null,
          });
        }
      }
      if (statusRes.status === 'fulfilled') {
        for (const statusItem of restCombinedStatusSchema.parse(statusRes.value.data).statuses) {
          checksList.push({
            name: statusItem.context,
            status: normalizeCheckStatus(statusItem.state),
            url: statusItem.target_url ?? null,
          });
        }
      }
    }

    const issueComments: GitHubComment[] = rawIssueComments.map(comment => ({
      id: String(comment.id),
      author: restActor(comment.user, repo.host),
      body: comment.body ?? '',
      createdAt: comment.created_at,
      updatedAt: comment.updated_at ?? null,
      url: comment.html_url ?? null,
      kind: 'comment',
      path: null,
      line: null,
      reviewState: null,
      threadId: null,
      isResolved: null,
    }));

    const reviewBodies: GitHubComment[] = rawReviews
      .filter(review => (review.body ?? '').trim().length > 0 && review.submitted_at)
      .map(review => ({
        id: `review-${review.id}`,
        author: restActor(review.user, repo.host),
        body: review.body ?? '',
        createdAt: review.submitted_at!,
        updatedAt: null,
        url: review.html_url ?? null,
        kind: 'review',
        path: null,
        line: null,
        reviewState:
          review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED' || review.state === 'COMMENTED'
            ? review.state
            : null,
        threadId: null,
        isResolved: null,
      }));

    const reviewersMap = new Map<string, GitHubActor>();
    const latestDecisionByUser = new Map<string, string>();
    for (const review of rawReviews) {
      const reviewer = restActor(review.user, repo.host);
      if (reviewer) {
        reviewersMap.set(reviewer.login, reviewer);
        if (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED') {
          latestDecisionByUser.set(reviewer.login, review.state);
        }
      }
    }
    const decisions = [...latestDecisionByUser.values()];
    const reviewDecision: PullRequestDetail['reviewDecision'] = decisions.includes('CHANGES_REQUESTED')
      ? 'CHANGES_REQUESTED'
      : decisions.includes('APPROVED')
        ? 'APPROVED'
        : pr.requested_reviewers.length > 0
          ? 'REVIEW_REQUIRED'
          : null;

    const summary = mapPrSummary(pr, repo.label, repo.host, null);
    const stackCandidates = [
      ...(openPullsRes.status === 'fulfilled'
        ? openPullsRes.value.map(item => mapPrSummary(item, repo.label, repo.host, null))
        : []),
      summary,
    ];
    const stack = stackEntries(stackCandidates).get(pr.number);

    const mergeMethods: PullRequestMergeMethod[] = [
      ...(repoMeta.allow_merge_commit ? ['merge' as const] : []),
      ...(repoMeta.allow_squash_merge ? ['squash' as const] : []),
      ...(repoMeta.allow_rebase_merge ? ['rebase' as const] : []),
    ];

    const allComments = [
      ...new Map([...issueComments, ...reviewBodies, ...inlineComments].map(comment => [comment.id, comment])).values(),
    ].sort((left, right) => left.createdAt.localeCompare(right.createdAt));

    return {
      ...summary,
      commentCount: allComments.length,
      body: pr.body ?? '',
      closedAt: pr.closed_at ?? null,
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changed_files,
      mergeable: pr.mergeable === true ? 'MERGEABLE' : pr.mergeable === false ? 'CONFLICTING' : 'UNKNOWN',
      mergeStateStatus: pr.mergeable_state ? pr.mergeable_state.toUpperCase() : null,
      mergeMethods,
      ...(stack ? { stack } : {}),
      assignees: pr.assignees.map(entry => restActor(entry, repo.host)).filter((value): value is GitHubActor => value !== null),
      reviewers: [...reviewersMap.values()],
      reviewDecision,
      checks: checksList,
      commits: rawCommits.map(commit => ({
        oid: commit.sha,
        headline: commit.commit.message.split('\n', 1)[0] ?? '',
        author: commit.author?.login ?? commit.commit.author?.name ?? null,
        committedDate: commit.commit.committer?.date ?? commit.commit.author?.date ?? pr.updated_at,
      })),
      commentsIncomplete,
      stackMetadataIncomplete: openPullsRes.status === 'rejected',
      comments: allComments,
      files: rawFiles.map(file => ({
        path: file.filename,
        additions: file.additions,
        deletions: file.deletions,
      })),
      source: 'api',
      syncedAt: new Date().toISOString(),
    };
  }

  async getPullRequestDiff(repo: ResolvedGitHubRepository, number: number, token: string | null): Promise<PullRequestDiff> {
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    const patch = await this.requestText(repo.host, `${prefix}/pulls/${number}`, token, 'application/vnd.github.v3.diff');
    const { text, truncated } = truncateUtf8(patch, MAX_PULL_REQUEST_DIFF_BYTES);
    return {
      repository: repo.label,
      patch: text,
      truncated,
    };
  }

  async getIssue(repo: ResolvedGitHubRepository, number: number, token: string | null): Promise<GitHubIssueDetail> {
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    const [issueRes, commentsRes] = await Promise.all([
      this.requestJson<unknown>(repo.host, `${prefix}/issues/${number}`, token),
      this.requestJson<unknown>(repo.host, `${prefix}/issues/${number}/comments?per_page=100`, token),
    ]);
    const issue = restIssueSchema.parse(issueRes.data);
    const rawComments = z.array(restCommentSchema).parse(commentsRes.data);
    return {
      ...mapIssueSummary(issue, repo.label, repo.host, null),
      body: issue.body ?? '',
      comments: rawComments.map(comment => ({
        id: String(comment.id),
        author: restActor(comment.user, repo.host),
        body: comment.body ?? '',
        createdAt: comment.created_at,
        updatedAt: comment.updated_at ?? null,
        url: comment.html_url ?? null,
        kind: 'comment',
        path: null,
        line: null,
        reviewState: null,
        threadId: null,
        isResolved: null,
      })),
      source: 'api',
      syncedAt: new Date().toISOString(),
    };
  }

  async applyPullRequestAction(
    repo: ResolvedGitHubRepository,
    number: number,
    action: PullRequestAction,
    method: PullRequestMergeMethod | undefined,
    token: string,
  ): Promise<void> {
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    if (action === 'merge') {
      await this.requestJson(repo.host, `${prefix}/pulls/${number}/merge`, token, {
        method: 'PUT',
        body: { merge_method: method ?? 'merge' },
      });
    } else if (action === 'close' || action === 'reopen') {
      await this.requestJson(repo.host, `${prefix}/pulls/${number}`, token, {
        method: 'PATCH',
        body: { state: action === 'close' ? 'closed' : 'open' },
      });
    } else {
      const prRes = await this.requestJson<unknown>(repo.host, `${prefix}/pulls/${number}`, token, { useCache: false });
      const nodeId = restPullSchema.parse(prRes.data).node_id;
      if (!nodeId) throw new HttpError(502, 'Pull request node_id is missing');
      const mutation = action === 'ready'
        ? `mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`
        : `mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`;
      await this.requestGraphql(repo.host, token, mutation, { id: nodeId });
    }
    this.invalidateRepository(repo.host, repo.label);
  }

  async addComment(repo: ResolvedGitHubRepository, number: number, body: string, token: string): Promise<void> {
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    await this.requestJson(repo.host, `${prefix}/issues/${number}/comments`, token, {
      method: 'POST',
      body: { body },
    });
    this.invalidateRepository(repo.host, repo.label);
  }

  async submitReview(
    repo: ResolvedGitHubRepository,
    number: number,
    event: PullRequestReviewEvent,
    body: string | undefined,
    token: string,
  ): Promise<void> {
    const text = body?.trim();
    if (event !== 'APPROVE' && !text) {
      throw new HttpError(400, 'A review body is required when requesting changes or leaving a comment');
    }
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    await this.requestJson(repo.host, `${prefix}/pulls/${number}/reviews`, token, {
      method: 'POST',
      body: { event, ...(text ? { body: text } : {}) },
    });
    this.invalidateRepository(repo.host, repo.label);
  }

  async replyToReviewComment(
    repo: ResolvedGitHubRepository,
    number: number,
    commentId: string,
    body: string,
    token: string,
  ): Promise<void> {
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    await this.requestJson(
      repo.host,
      `${prefix}/pulls/${number}/comments/${encodeURIComponent(commentId)}/replies`,
      token,
      { method: 'POST', body: { body } },
    );
    this.invalidateRepository(repo.host, repo.label);
  }

  async setReviewThreadResolved(
    repo: ResolvedGitHubRepository,
    threadId: string,
    resolved: boolean,
    token: string,
  ): Promise<void> {
    const operation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
    const mutation = `mutation EchoraSetReviewThreadResolved($threadId: ID!) {
      ${operation}(input: { threadId: $threadId }) {
        thread { id isResolved }
      }
    }`;
    await this.requestGraphql(repo.host, token, mutation, { threadId });
    this.invalidateRepository(repo.host, repo.label);
  }

  async requestReviewers(
    repo: ResolvedGitHubRepository,
    number: number,
    reviewers: readonly string[],
    token: string,
  ): Promise<void> {
    const unique = [...new Set(reviewers.map(login => login.trim()).filter(Boolean))];
    if (!unique.length) throw new HttpError(400, 'Choose at least one reviewer');
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    await this.requestJson(repo.host, `${prefix}/pulls/${number}/requested_reviewers`, token, {
      method: 'POST',
      body: { reviewers: unique },
    });
    this.invalidateRepository(repo.host, repo.label);
  }

  async createPullRequest(
    repo: ResolvedGitHubRepository,
    input: { title: string; body?: string; head: string; base: string; draft?: boolean },
    token: string,
  ): Promise<PullRequestDetail> {
    const prefix = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    const res = await this.requestJson<unknown>(repo.host, `${prefix}/pulls`, token, {
      method: 'POST',
      body: {
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        head: input.head,
        base: input.base,
        ...(input.draft !== undefined ? { draft: input.draft } : {}),
      },
    });
    const created = restPullSchema.parse(res.data);
    this.invalidateRepository(repo.host, repo.label);
    return this.getPullRequest(repo, created.number, token);
  }
}

// ---------- gh CLI fallback adapter ----------

const ghActorSchema = z.object({
  login: z.string().min(1),
  name: z.string().nullish(),
  avatarUrl: z.url().nullish(),
}).nullish();
const ghLabelSchema = z.object({ name: z.string().min(1), color: z.string().nullish() });
const ghCommentsSchema = z.array(z.object({
  id: z.union([z.string(), z.number()]),
  author: ghActorSchema,
  body: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime().nullish(),
  url: z.url().nullish(),
})).default([]);
const ghReviewSchema = z.object({
  id: z.union([z.string(), z.number()]),
  author: ghActorSchema,
  body: z.string(),
  submittedAt: z.iso.datetime(),
  state: z.string(),
  url: z.url().nullish(),
});
const ghPrSummaryFields = 'number,title,url,state,isDraft,author,createdAt,updatedAt,headRefName,baseRefName,labels,comments,reviewRequests,assignees';
const ghPrSummarySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.url(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  author: ghActorSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  headRefName: z.string(),
  baseRefName: z.string(),
  labels: z.array(ghLabelSchema).default([]),
  comments: ghCommentsSchema,
  reviewRequests: z.array(z.object({ login: z.string().nullish() }).passthrough()).default([]),
  assignees: z.array(ghActorSchema).default([]),
});
const ghIssueSummarySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.url(),
  state: z.enum(['OPEN', 'CLOSED']),
  stateReason: z.enum(['COMPLETED', 'NOT_PLANNED', 'REOPENED', '']).nullish().transform(value => value || null),
  author: ghActorSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullish(),
  labels: z.array(ghLabelSchema).default([]),
  assignees: z.array(ghActorSchema).default([]),
  comments: ghCommentsSchema,
});
const ghPrDetailSchema = ghPrSummarySchema.extend({
  body: z.string(),
  closedAt: z.iso.datetime().nullish(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  mergeStateStatus: z.string().nullish(),
  reviews: z.array(ghReviewSchema).default([]),
  reviewDecision: z.string().nullish(),
  statusCheckRollup: z.array(z.object({
    __typename: z.string().optional(),
    name: z.string().optional(),
    context: z.string().optional(),
    status: z.string().optional(),
    conclusion: z.string().nullish(),
    state: z.string().nullish(),
    detailsUrl: z.url().nullish(),
    targetUrl: z.url().nullish(),
  })).default([]),
  commits: z.array(z.object({
    oid: z.string().min(1),
    messageHeadline: z.string(),
    committedDate: z.iso.datetime(),
    authors: z.array(z.object({ login: z.string().nullish(), name: z.string().nullish() })).default([]),
  })).default([]),
  files: z.array(z.object({
    path: z.string(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  })).default([]),
});
const ghMergeCapabilitiesSchema = z.object({
  mergeCommitAllowed: z.boolean(),
  squashMergeAllowed: z.boolean(),
  rebaseMergeAllowed: z.boolean(),
});
const ghIssueDetailSchema = ghIssueSummarySchema.extend({ body: z.string() });
const ghReviewThreadsSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          nodes: z.array(z.object({
            id: z.string().min(1),
            isResolved: z.boolean(),
            comments: z.object({
              nodes: z.array(z.object({
                id: z.string(),
                databaseId: z.number().int().positive().nullish(),
                body: z.string(),
                createdAt: z.iso.datetime(),
                updatedAt: z.iso.datetime().nullish(),
                url: z.url().nullish(),
                path: z.string().nullish(),
                line: z.number().int().nullish(),
                author: ghActorSchema,
              })),
            }),
          })),
        }),
      }).nullish(),
    }).nullish(),
  }),
});

async function ghExec(args: string[], cwd: string): Promise<string> {
  const result = await run('gh', args, {
    cwd,
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  return result.stdout;
}

function ghApiArgs(repo: ResolvedGitHubRepository, ...args: string[]): string[] {
  return ['api', ...(repo.host === 'github.com' ? [] : ['--hostname', repo.host]), ...args];
}

function ghActor(value: z.infer<typeof ghActorSchema>): GitHubActor | null {
  if (!value) return null;
  return {
    login: value.login,
    name: value.name?.trim() || null,
    avatarUrl: value.avatarUrl ?? `https://github.com/${encodeURIComponent(value.login)}.png?size=32`,
  };
}

function ghLabels(values: z.infer<typeof ghLabelSchema>[]): GitHubLabel[] {
  return values.map(label => ({ name: label.name, color: label.color ?? null }));
}

function ghComments(values: z.infer<typeof ghCommentsSchema>): GitHubComment[] {
  return values.map(comment => ({
    id: String(comment.id),
    author: ghActor(comment.author),
    body: comment.body,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt ?? null,
    url: comment.url ?? null,
    kind: 'comment',
    path: null,
    line: null,
    reviewState: null,
    threadId: null,
    isResolved: null,
  }));
}

function ghPrSummary(
  item: z.infer<typeof ghPrSummarySchema> & { stack?: PullRequestDetail['stack'] },
  repository: string,
  viewer: string | null,
): Extract<GitHubInboxItem, { kind: 'pullRequest' }> {
  const viewerAuthored = viewer !== null && item.author?.login === viewer;
  const viewerAssigned = viewer !== null && item.assignees.some(assignee => assignee?.login === viewer);
  const viewerReviewRequested = viewer !== null
    && item.reviewRequests.some(request => request.login === viewer);
  const viewerInvolved = viewerAuthored || viewerAssigned || viewerReviewRequested
    || (viewer !== null && item.comments.some(comment => comment.author?.login === viewer));
  return {
    kind: 'pullRequest',
    repository,
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.state,
    isDraft: item.isDraft,
    author: item.author?.login ?? null,
    actor: ghActor(item.author),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    headRefName: item.headRefName,
    baseRefName: item.baseRefName,
    labels: ghLabels(item.labels),
    commentCount: item.comments.length,
    viewerInvolved,
    viewerReviewRequested,
    viewerAuthored,
    viewerAssigned,
    ...(item.stack ? { stack: item.stack } : {}),
  };
}

function ghIssueSummary(item: z.infer<typeof ghIssueSummarySchema>, repository: string): GitHubIssueSummary {
  return {
    kind: 'issue',
    repository,
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.state,
    stateReason: item.stateReason ?? null,
    author: ghActor(item.author),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    closedAt: item.closedAt ?? null,
    labels: ghLabels(item.labels),
    assignees: item.assignees.map(ghActor).filter((value): value is GitHubActor => value !== null),
    commentCount: item.comments.length,
  };
}

function isGhMissingError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export class GitHubClient {
  readonly api: DirectGitHubApi;

  constructor(
    private readonly credentials: GitHubCredentials,
    options: { apiBaseUrlOverride?: string | null; fetchImpl?: typeof fetch } = {},
  ) {
    this.api = new DirectGitHubApi(options);
  }

  private async resolveMode(host: string): Promise<{
    mode: 'api' | 'gh';
    token: string | null;
    allowApiFallback: boolean;
  }> {
    const resolved = await this.credentials.resolveToken(host);
    if (this.api.hasBaseUrlOverride) {
      return { mode: 'api', token: resolved?.token ?? null, allowApiFallback: false };
    }
    const transport = await this.credentials.getTransport();
    if (transport === 'api') return { mode: 'api', token: resolved?.token ?? null, allowApiFallback: false };
    if (transport === 'gh') return { mode: 'gh', token: null, allowApiFallback: false };
    if (resolved) return { mode: 'api', token: resolved.token, allowApiFallback: false };
    return { mode: 'gh', token: null, allowApiFallback: true };
  }

  async requireRepository(cwd: string): Promise<ResolvedGitHubRepository> {
    const resolution = await resolveGitRepository(cwd);
    if (resolution.status !== 'ready') {
      throw new HttpError(400, 'This project has no GitHub origin');
    }
    return resolution;
  }

  async listInbox(cwd: string): Promise<GitHubInboxList> {
    const repo = await resolveGitRepository(cwd);
    if (repo.status !== 'ready') return { status: 'unavailable', reason: repo.status };
    const { mode, token, allowApiFallback } = await this.resolveMode(repo.host);
    if (mode === 'api') return this.api.listInbox(repo, token);
    try {
      return await this.listInboxViaGh(repo);
    } catch (error) {
      if (allowApiFallback && isGhMissingError(error)) {
        return this.api.listInbox(repo, null);
      }
      throw error;
    }
  }

  async getPullRequest(cwd: string, number: number): Promise<PullRequestDetail> {
    const repo = await this.requireRepository(cwd);
    const { mode, token, allowApiFallback } = await this.resolveMode(repo.host);
    if (mode === 'api') return this.api.getPullRequest(repo, number, token);
    try {
      return await this.getPullRequestViaGh(repo, number);
    } catch (error) {
      if (allowApiFallback && isGhMissingError(error)) return this.api.getPullRequest(repo, number, null);
      throw error;
    }
  }

  async getPullRequestDiff(cwd: string, number: number): Promise<PullRequestDiff> {
    const repo = await this.requireRepository(cwd);
    const { mode, token, allowApiFallback } = await this.resolveMode(repo.host);
    if (mode === 'api') return this.api.getPullRequestDiff(repo, number, token);
    try {
      const patch = await ghExec(['pr', 'diff', String(number), '--repo', repo.argument], repo.rootPath);
      const { text, truncated } = truncateUtf8(patch, MAX_PULL_REQUEST_DIFF_BYTES);
      return { repository: repo.label, patch: text, truncated };
    } catch (error) {
      if (allowApiFallback && isGhMissingError(error)) return this.api.getPullRequestDiff(repo, number, null);
      throw error;
    }
  }

  async getIssue(cwd: string, number: number): Promise<GitHubIssueDetail> {
    const repo = await this.requireRepository(cwd);
    const { mode, token, allowApiFallback } = await this.resolveMode(repo.host);
    if (mode === 'api') return this.api.getIssue(repo, number, token);
    try {
      const raw = await ghExec(['issue', 'view', String(number), '--repo', repo.argument, '--json',
        'number,title,url,state,stateReason,author,createdAt,updatedAt,closedAt,labels,assignees,comments,body',
      ], repo.rootPath);
      const item = ghIssueDetailSchema.parse(JSON.parse(raw));
      return {
        ...ghIssueSummary(item, repo.label),
        body: item.body,
        comments: ghComments(item.comments),
        source: 'gh',
        syncedAt: new Date().toISOString(),
      };
    } catch (error) {
      if (allowApiFallback && isGhMissingError(error)) return this.api.getIssue(repo, number, null);
      throw error;
    }
  }

  async applyPullRequestAction(
    cwd: string,
    number: number,
    action: PullRequestAction,
    method?: PullRequestMergeMethod,
  ): Promise<void> {
    const repo = await this.requireRepository(cwd);
    const { mode, token } = await this.resolveMode(repo.host);
    if (mode === 'api') {
      if (!token && !this.api.hasBaseUrlOverride) {
        throw new HttpError(401, `Configure a GitHub token for ${repo.host} before performing write actions`);
      }
      await this.api.applyPullRequestAction(repo, number, action, method, token ?? '');
      return;
    }
    const args = action === 'merge'
      ? ['pr', 'merge', String(number), '--repo', repo.argument, `--${method ?? 'merge'}`]
      : action === 'ready'
        ? ['pr', 'ready', String(number), '--repo', repo.argument]
        : action === 'draft'
          ? ['pr', 'ready', String(number), '--repo', repo.argument, '--undo']
          : action === 'close'
            ? ['pr', 'close', String(number), '--repo', repo.argument]
            : ['pr', 'reopen', String(number), '--repo', repo.argument];
    await ghExec(args, repo.rootPath);
  }

  async addComment(cwd: string, kind: 'pullRequest' | 'issue', number: number, body: string): Promise<void> {
    const repo = await this.requireRepository(cwd);
    const { mode, token } = await this.resolveMode(repo.host);
    if (mode === 'api') {
      if (!token && !this.api.hasBaseUrlOverride) {
        throw new HttpError(401, `Configure a GitHub token for ${repo.host} before commenting`);
      }
      await this.api.addComment(repo, number, body, token ?? '');
      return;
    }
    const subject = kind === 'pullRequest' ? 'pr' : 'issue';
    await ghExec([subject, 'comment', String(number), '--repo', repo.argument, '--body', body], repo.rootPath);
  }

  async submitReview(cwd: string, number: number, event: PullRequestReviewEvent, body?: string): Promise<void> {
    const repo = await this.requireRepository(cwd);
    const { mode, token } = await this.resolveMode(repo.host);
    if (mode === 'api') {
      if (!token && !this.api.hasBaseUrlOverride) {
        throw new HttpError(401, `Configure a GitHub token for ${repo.host} before submitting a review`);
      }
      await this.api.submitReview(repo, number, event, body, token ?? '');
      return;
    }
    const text = body?.trim();
    if (event !== 'APPROVE' && !text) {
      throw new HttpError(400, 'A review body is required when requesting changes or leaving a comment');
    }
    const args = ghApiArgs(repo, '--method', 'POST', `repos/${repo.label}/pulls/${number}/reviews`, '-f', `event=${event}`);
    if (text) args.push('-f', `body=${text}`);
    await ghExec(args, repo.rootPath);
  }

  async replyToReviewComment(cwd: string, number: number, commentId: string, body: string): Promise<void> {
    const repo = await this.requireRepository(cwd);
    const { mode, token } = await this.resolveMode(repo.host);
    if (mode === 'api') {
      if (!token && !this.api.hasBaseUrlOverride) {
        throw new HttpError(401, `Configure a GitHub token for ${repo.host} before replying`);
      }
      await this.api.replyToReviewComment(repo, number, commentId, body, token ?? '');
      return;
    }
    await ghExec(
      ghApiArgs(repo, '--method', 'POST', `repos/${repo.label}/pulls/${number}/comments/${commentId}/replies`, '-f', `body=${body}`),
      repo.rootPath,
    );
  }

  async setReviewThreadResolved(cwd: string, threadId: string, resolved: boolean): Promise<void> {
    const repo = await this.requireRepository(cwd);
    const { mode, token } = await this.resolveMode(repo.host);
    if (mode === 'api') {
      if (!token && !this.api.hasBaseUrlOverride) {
        throw new HttpError(401, `Configure a GitHub token for ${repo.host} before updating review threads`);
      }
      await this.api.setReviewThreadResolved(repo, threadId, resolved, token ?? '');
      return;
    }
    const operation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
    const query = `mutation EchoraSetReviewThreadResolved($threadId: ID!) {
      ${operation}(input: { threadId: $threadId }) { thread { id isResolved } }
    }`;
    await ghExec(ghApiArgs(repo, 'graphql', '-f', `query=${query}`, '-f', `threadId=${threadId}`), repo.rootPath);
  }

  async requestReviewers(cwd: string, number: number, reviewers: readonly string[]): Promise<void> {
    const repo = await this.requireRepository(cwd);
    const { mode, token } = await this.resolveMode(repo.host);
    if (mode === 'api') {
      if (!token && !this.api.hasBaseUrlOverride) {
        throw new HttpError(401, `Configure a GitHub token for ${repo.host} before requesting reviewers`);
      }
      await this.api.requestReviewers(repo, number, reviewers, token ?? '');
      return;
    }
    const unique = [...new Set(reviewers.map(login => login.trim()).filter(Boolean))];
    if (!unique.length) throw new HttpError(400, 'Choose at least one reviewer');
    const args = ghApiArgs(repo, '--method', 'POST', `repos/${repo.label}/pulls/${number}/requested_reviewers`);
    for (const reviewer of unique) args.push('-f', `reviewers[]=${reviewer}`);
    await ghExec(args, repo.rootPath);
  }

  async pushBranch(cwd: string, branch?: string | null): Promise<string> {
    const targetBranch = branch?.trim()
      || (await run('git', ['-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 5_000 }))
        .stdout.trim();
    if (!targetBranch) {
      throw new HttpError(400, 'Cannot push from a detached HEAD without specifying a branch');
    }
    try {
      await run('git', ['-C', cwd, 'push', '-u', 'origin', targetBranch], {
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (cause) {
      const failure = cause as { stderr?: string; stdout?: string; message?: string };
      throw new HttpError(400, failure.stderr?.trim() || failure.stdout?.trim() || failure.message || 'git push failed');
    }
    return targetBranch;
  }

  async fetchPullRequestHead(cwd: string, number: number, headRefName?: string | null): Promise<string> {
    const localRef = `refs/remotes/origin/pr-${number}`;
    try {
      await run('git', ['-C', cwd, 'fetch', 'origin', `pull/${number}/head:${localRef}`], {
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return localRef;
    } catch {
      if (headRefName?.trim()) {
        const branchRef = headRefName.trim();
        const remoteTracking = `refs/remotes/origin/${branchRef}`;
        try {
          await run('git', ['-C', cwd, 'fetch', 'origin', `${branchRef}:${remoteTracking}`], {
            timeout: 60_000,
            maxBuffer: 4 * 1024 * 1024,
          });
          return remoteTracking;
        } catch (fallbackCause) {
          const failure = fallbackCause as { stderr?: string; stdout?: string; message?: string };
          throw new HttpError(400, failure.stderr?.trim() || failure.stdout?.trim() || failure.message || 'Failed to fetch PR branch');
        }
      }
      throw new HttpError(400, `Failed to fetch pull request #${number} from origin`);
    }
  }

  async createPullRequest(
    cwd: string,
    input: { title: string; body?: string; head: string; base: string; draft?: boolean },
  ): Promise<PullRequestDetail> {
    const repo = await this.requireRepository(cwd);
    const { mode, token } = await this.resolveMode(repo.host);
    if (mode === 'api') {
      if (!token && !this.api.hasBaseUrlOverride) {
        throw new HttpError(401, `Configure a GitHub token for ${repo.host} before creating a pull request`);
      }
      return this.api.createPullRequest(repo, input, token ?? '');
    }
    const args = [
      'pr', 'create', '--repo', repo.argument,
      '--title', input.title,
      '--body', input.body ?? '',
      '--head', input.head,
      '--base', input.base,
    ];
    if (input.draft) args.push('--draft');
    const urlOut = (await ghExec(args, repo.rootPath)).trim();
    const match = /\/pull\/(\d+)/.exec(urlOut);
    if (match) {
      return this.getPullRequest(cwd, Number(match[1]));
    }
    const inbox = await this.listInbox(cwd);
    if (inbox.status === 'ready') {
      const found = inbox.items.find(
        item => item.kind === 'pullRequest' && item.headRefName === input.head && item.state === 'OPEN',
      );
      if (found) return this.getPullRequest(cwd, found.number);
    }
    throw new HttpError(502, `Pull request created (${urlOut}), but failed to fetch details`);
  }

  private async listInboxViaGh(repo: ResolvedGitHubRepository): Promise<GitHubInboxList> {
    const issueFields = 'number,title,url,state,stateReason,author,createdAt,updatedAt,closedAt,labels,assignees,comments';
    const prStates = ['open', 'closed', 'merged'] as const;
    const issueStates = ['open', 'closed'] as const;
    const [prResults, issueResults, viewerResult] = await Promise.all([
      Promise.allSettled(prStates.map(state => ghExec([
        'pr', 'list', '--repo', repo.argument, '--state', state, '--limit', '51', '--json', ghPrSummaryFields,
      ], repo.rootPath))),
      Promise.allSettled(issueStates.map(state => ghExec([
        'issue', 'list', '--repo', repo.argument, '--state', state, '--limit', '51', '--json', issueFields,
      ], repo.rootPath))),
      Promise.allSettled([ghExec(ghApiArgs(repo, 'user', '--jq', '.login'), repo.rootPath)]),
    ]);
    const pullRequestFailure = prResults.find(result => result.status === 'rejected');
    const issueFailure = issueResults.find(result => result.status === 'rejected');
    if (prResults.every(result => result.status === 'rejected')
      && issueResults.every(result => result.status === 'rejected')) {
      throw pullRequestFailure?.reason ?? issueFailure?.reason;
    }
    const viewer = viewerResult[0];
    const currentViewer = viewer?.status === 'fulfilled' ? viewer.value.trim() || null : null;
    const truncated: string[] = [];
    const dedupePullRequests = new Map<number, z.infer<typeof ghPrSummarySchema>>();
    prResults.forEach((result, index) => {
      if (result.status !== 'fulfilled') return;
      const parsed = z.array(ghPrSummarySchema).parse(JSON.parse(result.value));
      if (parsed.length > 50) truncated.push(`Pull requests (${prStates[index]})`);
      for (const item of parsed.slice(0, 50)) {
        if (!dedupePullRequests.has(item.number)) dedupePullRequests.set(item.number, item);
      }
    });
    const pullRequests = annotateStacks([...dedupePullRequests.values()])
      .map(item => ghPrSummary(item, repo.label, currentViewer));

    const dedupeIssues = new Map<number, z.infer<typeof ghIssueSummarySchema>>();
    issueResults.forEach((result, index) => {
      if (result.status !== 'fulfilled') return;
      const parsed = z.array(ghIssueSummarySchema).parse(JSON.parse(result.value));
      if (parsed.length > 50) truncated.push(`Issues (${issueStates[index]})`);
      for (const item of parsed.slice(0, 50)) {
        if (!dedupeIssues.has(item.number)) dedupeIssues.set(item.number, item);
      }
    });
    const issueItems: GitHubInboxItem[] = [...dedupeIssues.values()].map(item => {
      const viewerAuthored = currentViewer !== null && item.author?.login === currentViewer;
      const viewerAssigned = currentViewer !== null
        && item.assignees.some(assignee => assignee?.login === currentViewer);
      return {
        ...ghIssueSummary(item, repo.label),
        viewerInvolved: viewerAuthored || viewerAssigned
          || (currentViewer !== null && item.comments.some(comment => comment.author?.login === currentViewer)),
        viewerReviewRequested: false,
        viewerAuthored,
        viewerAssigned,
      };
    });

    return {
      status: 'ready',
      repository: repo.label,
      viewer: currentViewer,
      items: [...pullRequests, ...issueItems],
      warnings: [
        ...(pullRequestFailure?.status === 'rejected'
          ? [`Pull requests could not be loaded: ${String(pullRequestFailure.reason)}`]
          : []),
        ...(issueFailure?.status === 'rejected'
          ? [`Issues could not be loaded: ${String(issueFailure.reason)}`]
          : []),
      ],
      truncated,
      source: 'gh',
      syncedAt: new Date().toISOString(),
    };
  }

  private async getPullRequestViaGh(repo: ResolvedGitHubRepository, number: number): Promise<PullRequestDetail> {
    const [raw, capabilities, reviewThreadsResult, openPullRequestsResult] = await Promise.all([
      ghExec(['pr', 'view', String(number), '--repo', repo.argument, '--json',
        'number,title,url,state,isDraft,author,createdAt,updatedAt,closedAt,headRefName,baseRefName,body,additions,deletions,changedFiles,comments,reviews,statusCheckRollup,mergeable,mergeStateStatus,labels,assignees,reviewDecision,commits,files',
      ], repo.rootPath),
      ghExec(['repo', 'view', repo.argument, '--json',
        'mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed',
      ], repo.rootPath),
      ghExec(ghApiArgs(repo, 'graphql',
        '-f', `query=${REVIEW_THREADS_QUERY}`,
        '-f', `owner=${repo.owner}`,
        '-f', `name=${repo.name}`,
        '-F', `number=${number}`,
      ), repo.rootPath)
        .then(value => ghReviewThreadsSchema.parse(JSON.parse(value)))
        .then(value => ({ status: 'fulfilled' as const, value }))
        .catch(() => ({ status: 'rejected' as const })),
      ghExec(['pr', 'list', '--repo', repo.argument, '--state', 'open', '--limit', '100', '--json', ghPrSummaryFields], repo.rootPath)
        .then(value => z.array(ghPrSummarySchema).parse(JSON.parse(value)))
        .then(value => ({ status: 'fulfilled' as const, value }))
        .catch(() => ({ status: 'rejected' as const })),
    ]);

    const item = ghPrDetailSchema.parse(JSON.parse(raw));
    const stackCandidates = [
      ...(openPullRequestsResult.status === 'fulfilled' ? openPullRequestsResult.value : []),
      item,
    ];
    const stack = stackEntries(stackCandidates).get(item.number);
    const reviews: GitHubComment[] = item.reviews
      .filter(review => review.body.trim().length > 0)
      .map(review => ({
        id: `review-${review.id}`,
        author: ghActor(review.author),
        body: review.body,
        createdAt: review.submittedAt,
        updatedAt: null,
        url: review.url ?? null,
        kind: 'review',
        path: null,
        line: null,
        reviewState: review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED' || review.state === 'COMMENTED'
          ? review.state
          : null,
        threadId: null,
        isResolved: null,
      }));
    const inlineComments: GitHubComment[] = reviewThreadsResult.status === 'fulfilled'
      ? (reviewThreadsResult.value.data.repository?.pullRequest?.reviewThreads.nodes ?? [])
        .flatMap(thread => thread.comments.nodes.map(comment => ({
          id: String(comment.databaseId ?? comment.id),
          author: ghActor(comment.author),
          body: comment.body,
          createdAt: comment.createdAt,
          updatedAt: comment.updatedAt ?? null,
          url: comment.url ?? null,
          kind: 'review' as const,
          path: comment.path ?? null,
          line: comment.line ?? null,
          reviewState: null,
          threadId: thread.id,
          isResolved: thread.isResolved,
        })))
      : [];
    const reviewers = new Map<string, GitHubActor>();
    for (const review of item.reviews) {
      const reviewer = ghActor(review.author);
      if (reviewer) reviewers.set(reviewer.login, reviewer);
    }
    const parsedCaps = ghMergeCapabilitiesSchema.parse(JSON.parse(capabilities));
    const mergeMethods: PullRequestMergeMethod[] = [
      ...(parsedCaps.mergeCommitAllowed ? ['merge' as const] : []),
      ...(parsedCaps.squashMergeAllowed ? ['squash' as const] : []),
      ...(parsedCaps.rebaseMergeAllowed ? ['rebase' as const] : []),
    ];
    const checks: GitHubCheck[] = item.statusCheckRollup.flatMap(check => {
      const name = check.name ?? check.context;
      if (!name) return [];
      return [{
        name,
        status: normalizeCheckStatus(check.conclusion ?? check.state ?? check.status ?? ''),
        url: check.detailsUrl ?? check.targetUrl ?? null,
      }];
    });
    const decision = item.reviewDecision === 'APPROVED' || item.reviewDecision === 'CHANGES_REQUESTED' || item.reviewDecision === 'REVIEW_REQUIRED'
      ? item.reviewDecision
      : null;

    return {
      ...ghPrSummary(item, repo.label, null),
      commentCount: item.comments.length + item.reviews.length,
      body: item.body,
      closedAt: item.closedAt ?? null,
      additions: item.additions,
      deletions: item.deletions,
      changedFiles: item.changedFiles,
      mergeable: item.mergeable,
      mergeStateStatus: item.mergeStateStatus ?? null,
      mergeMethods,
      ...(stack ? { stack } : {}),
      assignees: item.assignees.map(ghActor).filter((value): value is GitHubActor => value !== null),
      reviewers: [...reviewers.values()],
      reviewDecision: decision,
      checks,
      commits: item.commits.map(commit => ({
        oid: commit.oid,
        headline: commit.messageHeadline,
        author: commit.authors.find(author => author.login)?.login ?? commit.authors.find(author => author.name)?.name ?? null,
        committedDate: commit.committedDate,
      })),
      commentsIncomplete: reviewThreadsResult.status === 'rejected',
      stackMetadataIncomplete: openPullRequestsResult.status === 'rejected',
      comments: [
        ...new Map([...ghComments(item.comments), ...reviews, ...inlineComments].map(comment => [comment.id, comment])).values(),
      ].sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
      files: item.files,
      source: 'gh',
      syncedAt: new Date().toISOString(),
    };
  }
}
