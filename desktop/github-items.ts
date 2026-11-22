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
} from './contracts.js';

const run = promisify(execFile);
const actorSchema = z.object({
  login: z.string().min(1),
  name: z.string().nullish(),
  avatarUrl: z.url().nullish(),
}).nullish();
const labelSchema = z.object({
  name: z.string().min(1),
  color: z.string().nullish(),
});
const labelsSchema = z.array(labelSchema).default([]);
const actorsSchema = z.array(actorSchema).default([]);
const commentsSchema = z.array(z.object({
  id: z.union([z.string(), z.number()]),
  author: actorSchema,
  body: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime().nullish(),
  url: z.url().nullish(),
})).default([]);
const reviewSchema = z.object({
  id: z.union([z.string(), z.number()]),
  author: actorSchema,
  body: z.string(),
  submittedAt: z.iso.datetime(),
  state: z.string(),
  url: z.url().nullish(),
});
const prSummarySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.url(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  author: actorSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  headRefName: z.string(),
  baseRefName: z.string(),
  labels: labelsSchema,
  comments: commentsSchema,
  reviewRequests: z.array(z.object({
    login: z.string().nullish(),
  }).passthrough()).default([]),
  assignees: actorsSchema,
});
const issueSummarySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.url(),
  state: z.enum(['OPEN', 'CLOSED']),
  stateReason: z.enum(['COMPLETED', 'NOT_PLANNED', 'REOPENED', ''])
    .nullish()
    .transform(value => value || null),
  author: actorSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullish(),
  labels: labelsSchema,
  assignees: actorsSchema,
  comments: commentsSchema,
});
const commitSchema = z.object({
  oid: z.string().min(1),
  messageHeadline: z.string(),
  committedDate: z.iso.datetime(),
  authors: z.array(z.object({ login: z.string().nullish(), name: z.string().nullish() })).default([]),
});
const fileSchema = z.object({
  path: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
const checkSchema = z.object({
  __typename: z.string().optional(),
  name: z.string().optional(),
  context: z.string().optional(),
  status: z.string().optional(),
  conclusion: z.string().nullish(),
  state: z.string().nullish(),
  detailsUrl: z.url().nullish(),
  targetUrl: z.url().nullish(),
});
const prDetailSchema = prSummarySchema.extend({
  body: z.string(),
  closedAt: z.iso.datetime().nullish(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  mergeStateStatus: z.string().nullish(),
  labels: labelsSchema,
  assignees: actorsSchema,
  reviews: z.array(reviewSchema).default([]),
  reviewDecision: z.string().nullish(),
  statusCheckRollup: z.array(checkSchema).default([]),
  commits: z.array(commitSchema).default([]),
  files: z.array(fileSchema).default([]),
});
const mergeCapabilitiesSchema = z.object({
  mergeCommitAllowed: z.boolean(),
  squashMergeAllowed: z.boolean(),
  rebaseMergeAllowed: z.boolean(),
});
const issueDetailSchema = issueSummarySchema.extend({ body: z.string() });
const reviewThreadsSchema = z.object({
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
                author: actorSchema,
              })),
            }),
          })),
        }),
      }).nullish(),
    }).nullish(),
  }),
});

function repositoryFromRemote(remote: string): { argument: string; label: string; host: string } {
  const scp = /^[^/@]+@([^:]+):(.+)$/.exec(remote);
  const url = scp ? new URL(`ssh://${scp[1]}/${scp[2]}`) : new URL(remote);
  const parts = url.pathname.replace(/\.git\/?$/, '').split('/').filter(Boolean);
  if (parts.length !== 2 || !url.hostname) throw new Error(`无法识别 Git origin 仓库：${remote}`);
  return { argument: `${url.hostname}/${parts.join('/')}`, label: parts.join('/'), host: url.hostname };
}

export async function resolveGitHubRepository(path: string): Promise<
  | { status: 'ready'; argument: string; label: string; host: string }
  | { status: 'not-repository' | 'no-origin' }
> {
  try {
    await run('git', ['-C', path, 'rev-parse', '--show-toplevel'], { timeout: 5_000 });
  } catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 128 && /not a git repository/i.test(failure.stderr ?? '')) {
      return { status: 'not-repository' };
    }
    throw cause;
  }
  try {
    const remote = (await run('git', ['-C', path, 'config', '--get', 'remote.origin.url'], {
      timeout: 5_000,
    })).stdout.trim();
    return remote ? { status: 'ready', ...repositoryFromRemote(remote) } : { status: 'no-origin' };
  } catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 1 && !failure.stderr?.trim()) return { status: 'no-origin' };
    throw cause;
  }
}

async function resolveRepository(
  path: string,
): Promise<{ argument: string; label: string; host: string } | null> {
  const resolution = await resolveGitHubRepository(path);
  return resolution.status === 'ready' ? resolution : null;
}

async function requireRepository(
  path: string,
): Promise<{ argument: string; label: string; host: string }> {
  const repository = await resolveRepository(path);
  if (!repository) throw new Error('This project has no GitHub origin');
  return repository;
}

async function gh(args: string[], cwd: string): Promise<string> {
  const result = await run('gh', args, {
    cwd,
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  return result.stdout;
}

function apiArguments(repository: { host: string }, ...args: string[]): string[] {
  return ['api', ...(repository.host === 'github.com' ? [] : ['--hostname', repository.host]), ...args];
}

function actor(value: z.infer<typeof actorSchema>): GitHubActor | null {
  if (!value) return null;
  return {
    login: value.login,
    name: value.name?.trim() || null,
    avatarUrl: value.avatarUrl ?? `https://github.com/${encodeURIComponent(value.login)}.png?size=32`,
  };
}

function labels(values: z.infer<typeof labelsSchema>): GitHubLabel[] {
  return values.map(label => ({ name: label.name, color: label.color ?? null }));
}

function comments(values: z.infer<typeof commentsSchema>): GitHubComment[] {
  return values.map(comment => ({
    id: String(comment.id),
    author: actor(comment.author),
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

function reviewComments(values: z.infer<typeof prDetailSchema>['reviews']): GitHubComment[] {
  return values
    .filter(review => review.body.trim().length > 0)
    .map(review => ({
      id: `review-${review.id}`,
      author: actor(review.author),
      body: review.body,
      createdAt: review.submittedAt,
      updatedAt: null,
      url: review.url ?? null,
      kind: 'review' as const,
      path: null,
      line: null,
      reviewState:
        review.state === 'APPROVED' ||
        review.state === 'CHANGES_REQUESTED' ||
        review.state === 'COMMENTED'
          ? review.state
          : null,
      threadId: null,
      isResolved: null,
    }));
}

function checks(values: z.infer<typeof prDetailSchema>['statusCheckRollup']): GitHubCheck[] {
  return values.flatMap(check => {
    const name = check.name ?? check.context;
    if (!name) return [];
    const raw = (check.conclusion ?? check.state ?? check.status ?? '').toLowerCase();
    const status: GitHubCheck['status'] =
      ['success', 'neutral', 'skipped', 'failure', 'error', 'cancelled', 'timed_out'].includes(raw)
        ? raw === 'success' || raw === 'neutral' || raw === 'skipped'
          ? raw
          : 'failure'
        : 'pending';
    return [{
      name,
      status,
      url: check.detailsUrl ?? check.targetUrl ?? null,
    }];
  });
}

function normalizedSummary(
  item: z.infer<typeof prSummarySchema> & { stack?: PullRequestStack },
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
    actor: actor(item.author),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    headRefName: item.headRefName,
    baseRefName: item.baseRefName,
    labels: labels(item.labels),
    commentCount: item.comments.length,
    viewerInvolved,
    viewerReviewRequested,
    viewerAuthored,
    viewerAssigned,
    ...(item.stack ? { stack: item.stack } : {}),
  };
}

function normalizedIssue(
  item: z.infer<typeof issueSummarySchema>,
  repository: string,
): GitHubIssueSummary {
  return {
    kind: 'issue',
    repository,
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.state,
    stateReason: item.stateReason ?? null,
    author: actor(item.author),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    closedAt: item.closedAt ?? null,
    labels: labels(item.labels),
    assignees: item.assignees.map(actor).filter((value): value is GitHubActor => value !== null),
    commentCount: item.comments.length,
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

/** Reads pull requests and issues for one project's origin without issuing GitHub mutations. */
export async function listGitHubInbox(path: string): Promise<GitHubInboxList> {
  const repository = await resolveRepository(path);
  if (!repository) return { status: 'unavailable', reason: 'not-repository' };
  const prFields = 'number,title,url,state,isDraft,author,createdAt,updatedAt,headRefName,baseRefName,labels,comments,reviewRequests,assignees';
  const issueFields = 'number,title,url,state,stateReason,author,createdAt,updatedAt,closedAt,labels,assignees,comments';
  const prStates = ['open', 'closed', 'merged'] as const;
  const issueStates = ['open', 'closed'] as const;
  const [prResults, issueResults, viewerResult] = await Promise.all([
    Promise.allSettled(prStates.map(state => gh([
      'pr', 'list', '--repo', repository.argument, '--state', state, '--limit', '51', '--json', prFields,
    ], path))),
    Promise.allSettled(issueStates.map(state => gh([
      'issue', 'list', '--repo', repository.argument, '--state', state, '--limit', '51', '--json', issueFields,
    ], path))),
    Promise.allSettled([gh(['api', 'user', '--jq', '.login'], path)]),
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
  const dedupePullRequests = new Map<number, z.infer<typeof prSummarySchema>>();
  prResults.forEach((result, index) => {
    if (result.status !== 'fulfilled') return;
    const parsed = z.array(prSummarySchema).parse(JSON.parse(result.value));
    if (parsed.length > 50) truncated.push(`Pull requests (${prStates[index]})`);
    for (const item of parsed.slice(0, 50)) {
      if (!dedupePullRequests.has(item.number)) dedupePullRequests.set(item.number, item);
    }
  });
  const prSummaries = [...dedupePullRequests.values()];
  const pullRequests = annotateStacks(prSummaries)
    .map(item => normalizedSummary(item, repository.label, currentViewer));
  const dedupeIssues = new Map<number, z.infer<typeof issueSummarySchema>>();
  issueResults.forEach((result, index) => {
    if (result.status !== 'fulfilled') return;
    const parsed = z.array(issueSummarySchema).parse(JSON.parse(result.value));
    if (parsed.length > 50) truncated.push(`Issues (${issueStates[index]})`);
    for (const item of parsed.slice(0, 50)) {
      if (!dedupeIssues.has(item.number)) dedupeIssues.set(item.number, item);
    }
  });
  const issueItems: GitHubInboxItem[] = [...dedupeIssues.values()]
    .map(item => {
      const viewerAuthored = currentViewer !== null && item.author?.login === currentViewer;
      const viewerAssigned = currentViewer !== null
        && item.assignees.some(assignee => assignee?.login === currentViewer);
      return {
        ...normalizedIssue(item, repository.label),
        viewerInvolved: viewerAuthored || viewerAssigned
          || (currentViewer !== null && item.comments.some(comment => comment.author?.login === currentViewer)),
        viewerReviewRequested: false,
        viewerAuthored,
        viewerAssigned,
      };
    });
  return {
    status: 'ready',
    repository: repository.label,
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
  };
}

function mergeMethods(capabilities: z.infer<typeof mergeCapabilitiesSchema>): PullRequestMergeMethod[] {
  return [
    ...(capabilities.mergeCommitAllowed ? ['merge' as const] : []),
    ...(capabilities.squashMergeAllowed ? ['squash' as const] : []),
    ...(capabilities.rebaseMergeAllowed ? ['rebase' as const] : []),
  ];
}

function reviewDecision(value: string | null | undefined): PullRequestDetail['reviewDecision'] {
  return value === 'APPROVED' || value === 'CHANGES_REQUESTED' || value === 'REVIEW_REQUIRED'
    ? value
    : null;
}

export async function getPullRequest(path: string, number: number): Promise<PullRequestDetail> {
  const repository = await requireRepository(path);
  const [owner = '', name = ''] = repository.label.split('/');
  const openPullRequestFields = 'number,title,url,state,isDraft,author,createdAt,updatedAt,headRefName,baseRefName,labels,comments,reviewRequests,assignees';
  const reviewThreadQuery = `query EchoraReviewThreads($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: 100) {
          nodes {
            id
            isResolved
            comments(first: 100) {
              nodes { id databaseId body createdAt updatedAt url path line author { login avatarUrl } }
            }
          }
        }
      }
    }
  }`;
  const [raw, capabilities, reviewThreadsResult, openPullRequestsResult] = await Promise.all([
    gh(['pr', 'view', String(number), '--repo', repository.argument, '--json',
      'number,title,url,state,isDraft,author,createdAt,updatedAt,closedAt,headRefName,baseRefName,body,additions,deletions,changedFiles,comments,reviews,statusCheckRollup,mergeable,mergeStateStatus,labels,assignees,reviewDecision,commits,files',
    ], path),
    gh(['repo', 'view', repository.argument, '--json',
      'mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed',
    ], path),
    gh(['api', 'graphql',
      '-f', `query=${reviewThreadQuery}`,
      '-f', `owner=${owner}`,
      '-f', `name=${name}`,
      '-F', `number=${number}`,
    ], path).then(value => reviewThreadsSchema.parse(JSON.parse(value)))
      .then(value => ({ status: 'fulfilled' as const, value }))
      .catch(() => ({ status: 'rejected' as const })),
    gh(['pr', 'list', '--repo', repository.argument, '--state', 'open', '--limit', '100', '--json',
      openPullRequestFields,
    ], path)
      .then(value => z.array(prSummarySchema).parse(JSON.parse(value)))
      .then(value => ({ status: 'fulfilled' as const, value }))
      .catch(() => ({ status: 'rejected' as const })),
  ]);
  const item = prDetailSchema.parse(JSON.parse(raw));
  const stackCandidates = [
    ...(openPullRequestsResult.status === 'fulfilled' ? openPullRequestsResult.value : []),
    item,
  ];
  const stack = stackEntries(stackCandidates).get(item.number);
  const reviews = reviewComments(item.reviews);
  const inlineComments: GitHubComment[] = reviewThreadsResult.status === 'fulfilled'
    ? (reviewThreadsResult.value.data.repository?.pullRequest?.reviewThreads.nodes ?? [])
      .flatMap(thread => thread.comments.nodes.map(comment => ({
        id: String(comment.databaseId ?? comment.id),
        author: actor(comment.author),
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
    const reviewer = actor(review.author);
    if (reviewer) reviewers.set(reviewer.login, reviewer);
  }
  return {
    ...normalizedSummary(item, repository.label, null),
    commentCount: item.comments.length + item.reviews.length,
    body: item.body,
    closedAt: item.closedAt ?? null,
    additions: item.additions,
    deletions: item.deletions,
    changedFiles: item.changedFiles,
    mergeable: item.mergeable,
    mergeStateStatus: item.mergeStateStatus ?? null,
    mergeMethods: mergeMethods(mergeCapabilitiesSchema.parse(JSON.parse(capabilities))),
    ...(stack ? { stack } : {}),
    assignees: item.assignees.map(actor).filter((value): value is GitHubActor => value !== null),
    reviewers: [...reviewers.values()],
    reviewDecision: reviewDecision(item.reviewDecision),
    checks: checks(item.statusCheckRollup),
    commits: item.commits.map(commit => ({
      oid: commit.oid,
      headline: commit.messageHeadline,
      author:
        commit.authors.find(author => author.login)?.login ??
        commit.authors.find(author => author.name)?.name ??
        null,
      committedDate: commit.committedDate,
    })),
    commentsIncomplete: reviewThreadsResult.status === 'rejected',
    stackMetadataIncomplete: openPullRequestsResult.status === 'rejected',
    comments: [
      ...new Map([...comments(item.comments), ...reviews, ...inlineComments]
        .map(comment => [comment.id, comment]))
        .values(),
    ].sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
    files: item.files,
  };
}

export async function getPullRequestDiff(path: string, number: number): Promise<PullRequestDiff> {
  const repository = await requireRepository(path);
  const patch = await gh(['pr', 'diff', String(number), '--repo', repository.argument], path);
  const limit = 8 * 1024 * 1024;
  return {
    repository: repository.label,
    patch: patch.slice(0, limit),
    truncated: Buffer.byteLength(patch) > limit,
  };
}

export async function getGitHubIssue(path: string, number: number): Promise<GitHubIssueDetail> {
  const repository = await requireRepository(path);
  const raw = await gh(['issue', 'view', String(number), '--repo', repository.argument, '--json',
    'number,title,url,state,stateReason,author,createdAt,updatedAt,closedAt,labels,assignees,comments,body',
  ], path);
  const item = issueDetailSchema.parse(JSON.parse(raw));
  return {
    ...normalizedIssue(item, repository.label),
    body: item.body,
    comments: comments(item.comments),
  };
}

export async function applyPullRequestAction(
  path: string,
  number: number,
  action: PullRequestAction,
  method?: PullRequestMergeMethod,
): Promise<void> {
  const repository = await requireRepository(path);
  const args = action === 'merge'
    ? ['pr', 'merge', String(number), '--repo', repository.argument, `--${method ?? 'merge'}`]
    : action === 'ready'
      ? ['pr', 'ready', String(number), '--repo', repository.argument]
      : action === 'draft'
        ? ['pr', 'ready', String(number), '--repo', repository.argument, '--undo']
        : action === 'close'
          ? ['pr', 'close', String(number), '--repo', repository.argument]
          : ['pr', 'reopen', String(number), '--repo', repository.argument];
  await gh(args, path);
}

export async function addGitHubItemComment(
  path: string,
  kind: 'pullRequest' | 'issue',
  number: number,
  body: string,
): Promise<void> {
  const repository = await requireRepository(path);
  const subject = kind === 'pullRequest' ? 'pr' : 'issue';
  await gh([subject, 'comment', String(number), '--repo', repository.argument, '--body', body], path);
}

export async function submitPullRequestReview(
  path: string,
  number: number,
  event: PullRequestReviewEvent,
  body?: string,
): Promise<void> {
  const repository = await requireRepository(path);
  const args = apiArguments(repository, '--method', 'POST',
    `repos/${repository.label}/pulls/${number}/reviews`, '-f', `event=${event}`);
  const text = body?.trim();
  if (event !== 'APPROVE' && !text) {
    throw new Error('A review body is required when requesting changes or leaving a comment');
  }
  if (text) args.push('-f', `body=${text}`);
  await gh(args, path);
}

export async function replyToGitHubReviewComment(
  path: string,
  number: number,
  commentId: string,
  body: string,
): Promise<void> {
  const repository = await requireRepository(path);
  await gh(apiArguments(repository, '--method', 'POST',
    `repos/${repository.label}/pulls/${number}/comments/${commentId}/replies`, '-f', `body=${body}`), path);
}

export async function setPullRequestReviewThreadResolved(
  path: string,
  threadId: string,
  resolved: boolean,
): Promise<void> {
  const repository = await requireRepository(path);
  const operation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
  const query = `mutation EchoraSetReviewThreadResolved($threadId: ID!) {
    ${operation}(input: { threadId: $threadId }) {
      thread {
        id
        isResolved
      }
    }
  }`;
  await gh(apiArguments(repository, 'graphql', '-f', `query=${query}`, '-f', `threadId=${threadId}`), path);
}

export async function requestGitHubReviewers(
  path: string,
  number: number,
  reviewers: readonly string[],
): Promise<void> {
  const repository = await requireRepository(path);
  const unique = [...new Set(reviewers.map(login => login.trim()).filter(Boolean))];
  if (!unique.length) throw new Error('Choose at least one reviewer');
  const args = apiArguments(repository, '--method', 'POST',
    `repos/${repository.label}/pulls/${number}/requested_reviewers`);
  for (const reviewer of unique) args.push('-f', `reviewers[]=${reviewer}`);
  await gh(args, path);
}
