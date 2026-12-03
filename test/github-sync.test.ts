import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createServer } from '../src/server.js';
import { createOfflineTestEnv } from './fixtures/isolated-server.js';
import type {
  GitHubAccountsSnapshot,
  GitHubInboxList,
  GitHubIssueDetail,
  GitHubLifecycleItem,
  PullRequestDetail,
  PullRequestDiff,
  SessionEnvironmentSnapshot,
  SessionRecord,
} from '../src/domain.js';

const run = promisify(execFile);

interface MockReviewThread {
  id: string;
  isResolved: boolean;
  comments: Array<{
    id: string;
    databaseId: number;
    body: string;
    createdAt: string;
    updatedAt: string | null;
    url: string;
    path: string;
    line: number;
    author: { login: string; name: string; avatarUrl: string };
  }>;
}

interface MockGitHubState {
  expectedToken: string;
  version: number;
  cacheHits304: number;
  requests: Array<{ method: string; url: string; ifNoneMatch: string | null }>;
  pr: {
    number: number;
    node_id: string;
    title: string;
    body: string;
    state: 'open' | 'closed';
    merged_at: string | null;
    draft: boolean;
    headRef: string;
    baseRef: string;
    headSha: string;
    mergeable: boolean;
    mergeable_state: string;
    requested_reviewers: Array<{ login: string; name: string; avatar_url: string }>;
  };
  issue: {
    number: number;
    title: string;
    body: string;
    state: 'open' | 'closed';
  };
  issueComments: Array<{ id: number; user: { login: string; name: string; avatar_url: string }; body: string; created_at: string; html_url: string }>;
  prComments: Array<{ id: number; user: { login: string; name: string; avatar_url: string }; body: string; created_at: string; html_url: string }>;
  reviews: Array<{ id: number; user: { login: string; name: string; avatar_url: string }; body: string; submitted_at: string; state: string; html_url: string }>;
  threads: MockReviewThread[];
  commits: Array<{ sha: string; message: string; authorName: string; login: string; date: string }>;
  checks: Array<{ name: string; status: string; conclusion: string | null; html_url: string }>;
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function startMockGitHub(expectedToken: string) {
  const actor = {
    login: 'octocat',
    name: 'The Octocat',
    avatar_url: 'https://avatars.example.test/octocat.png',
  };
  const reviewer = {
    login: 'alice',
    name: 'Alice',
    avatar_url: 'https://avatars.example.test/alice.png',
  };
  const state: MockGitHubState = {
    expectedToken,
    version: 1,
    cacheHits304: 0,
    requests: [],
    pr: {
      number: 42,
      node_id: 'PR_kwDO_42',
      title: 'Fix widget alignment',
      body: 'Resolves UI glitch.\n\nFixes #7',
      state: 'open',
      merged_at: null,
      draft: true,
      headRef: 'fix/issue-7',
      baseRef: 'main',
      headSha: 'abc1234deadbeef',
      mergeable: true,
      mergeable_state: 'clean',
      requested_reviewers: [],
    },
    issue: {
      number: 7,
      title: 'Widget misaligns on narrow viewport',
      body: 'Expected centered button layout.',
      state: 'open',
    },
    issueComments: [
      {
        id: 101,
        user: actor,
        body: 'Reproduced locally.',
        created_at: '2026-04-01T10:00:00Z',
        html_url: 'https://github.com/acme/widgets/issues/7#issuecomment-101',
      },
    ],
    prComments: [
      {
        id: 201,
        user: actor,
        body: 'Initial fix ready for checks.',
        created_at: '2026-04-01T11:00:00Z',
        html_url: 'https://github.com/acme/widgets/pull/42#issuecomment-201',
      },
    ],
    reviews: [],
    threads: [
      {
        id: 'PRRT_thread_1',
        isResolved: false,
        comments: [
          {
            id: 'PRRC_comment_1',
            databaseId: 301,
            body: 'Could we guard null here?',
            createdAt: '2026-04-01T11:05:00Z',
            updatedAt: null,
            url: 'https://github.com/acme/widgets/pull/42#discussion_r301',
            path: 'app.ts',
            line: 12,
            author: { login: reviewer.login, name: reviewer.name, avatarUrl: reviewer.avatar_url },
          },
        ],
      },
    ],
    commits: [
      {
        sha: 'abc1234deadbeef',
        message: 'fix: align widget container',
        authorName: 'Octocat',
        login: 'octocat',
        date: '2026-04-01T10:50:00Z',
      },
    ],
    checks: [
      {
        name: 'ci/test',
        status: 'in_progress',
        conclusion: null,
        html_url: 'https://github.com/acme/widgets/actions/runs/1',
      },
    ],
  };

  let nextId = 500;

  function makePrPayload() {
    const inlineCount = state.threads.reduce((total, thread) => total + thread.comments.length, 0);
    return {
      number: state.pr.number,
      node_id: state.pr.node_id,
      title: state.pr.title,
      html_url: `https://github.com/acme/widgets/pull/${state.pr.number}`,
      state: state.pr.state,
      merged_at: state.pr.merged_at,
      draft: state.pr.draft,
      user: actor,
      created_at: '2026-04-01T10:30:00Z',
      updated_at: `2026-04-01T12:00:${String(state.version % 60).padStart(2, '0')}Z`,
      closed_at: state.pr.state === 'closed' ? '2026-04-01T12:30:00Z' : null,
      body: state.pr.body,
      head: { ref: state.pr.headRef, sha: state.pr.headSha },
      base: { ref: state.pr.baseRef },
      labels: [{ name: 'bug', color: 'd73a4a' }],
      assignees: [actor],
      requested_reviewers: state.pr.requested_reviewers,
      additions: 14,
      deletions: 3,
      changed_files: 1,
      mergeable: state.pr.mergeable,
      mergeable_state: state.pr.mergeable_state,
      comments: state.prComments.length,
      review_comments: inlineCount,
    };
  }

  function makeIssuePayload(item: { number: number; title: string; body: string; state: 'open' | 'closed' }, isPr = false) {
    return {
      number: item.number,
      title: item.title,
      html_url: isPr
        ? `https://github.com/acme/widgets/pull/${item.number}`
        : `https://github.com/acme/widgets/issues/${item.number}`,
      state: item.state,
      state_reason: item.state === 'closed' ? 'completed' : null,
      user: actor,
      created_at: '2026-04-01T09:00:00Z',
      updated_at: `2026-04-01T12:00:${String(state.version % 60).padStart(2, '0')}Z`,
      closed_at: null,
      body: item.body,
      labels: [{ name: 'bug', color: 'd73a4a' }],
      assignees: [actor],
      comments: isPr ? state.prComments.length + state.threads.reduce((n, t) => n + t.comments.length, 0) : state.issueComments.length,
      ...(isPr ? { pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/42' } } : {}),
    };
  }

  function sendCachedJson(request: IncomingMessage, reply: ServerResponse, pathname: string, payload: unknown) {
    const etag = `W/"v${state.version}-${pathname}"`;
    const ifNoneMatch = request.headers['if-none-match'];
    if (ifNoneMatch && ifNoneMatch === etag) {
      state.cacheHits304 += 1;
      reply.writeHead(304, { etag }).end();
      return;
    }
    reply.writeHead(200, {
      'content-type': 'application/json',
      etag,
      'x-oauth-scopes': 'repo, read:org',
    }).end(JSON.stringify(payload));
  }

  const server = createHttpServer(async (request, reply) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const method = request.method ?? 'GET';
    const ifNoneMatchHeader = request.headers['if-none-match'];
    state.requests.push({
      method,
      url: `${url.pathname}${url.search}`,
      ifNoneMatch: typeof ifNoneMatchHeader === 'string' ? ifNoneMatchHeader : null,
    });

    const auth = request.headers.authorization;
    if (auth !== `Bearer ${state.expectedToken}`) {
      reply.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({
        message: `Bad credentials for token ${String(auth)}`,
      }));
      return;
    }

    if (method === 'GET' && url.pathname === '/user') {
      sendCachedJson(request, reply, url.pathname, actor);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets') {
      sendCachedJson(request, reply, url.pathname, {
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: false,
      });
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls') {
      const pulls = state.pr.state === 'open' || url.searchParams.get('state') === 'all' ? [makePrPayload()] : [];
      sendCachedJson(request, reply, url.pathname, pulls);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues') {
      // GitHub's /issues endpoint includes pull requests with `pull_request` set; client must filter them out.
      sendCachedJson(request, reply, url.pathname, [
        makeIssuePayload(state.issue, false),
        makeIssuePayload({ number: state.pr.number, title: state.pr.title, body: state.pr.body, state: state.pr.state }, true),
      ]);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/42') {
      if (request.headers.accept === 'application/vnd.github.v3.diff') {
        reply.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(
          'diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-export const ok = false;\n+export const ok = true;\n',
        );
        return;
      }
      sendCachedJson(request, reply, url.pathname, makePrPayload());
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues/7') {
      sendCachedJson(request, reply, url.pathname, makeIssuePayload(state.issue, false));
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues/42/comments') {
      sendCachedJson(request, reply, url.pathname, state.prComments);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues/7/comments') {
      sendCachedJson(request, reply, url.pathname, state.issueComments);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/42/reviews') {
      sendCachedJson(request, reply, url.pathname, state.reviews);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/42/commits') {
      sendCachedJson(request, reply, url.pathname, state.commits.map(commit => ({
        sha: commit.sha,
        commit: { message: commit.message, author: { name: commit.authorName, date: commit.date }, committer: { date: commit.date } },
        author: { login: commit.login, name: commit.authorName, avatar_url: actor.avatar_url },
      })));
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/42/files') {
      sendCachedJson(request, reply, url.pathname, [{ filename: 'app.ts', additions: 14, deletions: 3 }]);
      return;
    }
    if (method === 'GET' && url.pathname === `/repos/acme/widgets/commits/${state.pr.headSha}/check-runs`) {
      sendCachedJson(request, reply, url.pathname, { check_runs: state.checks });
      return;
    }
    if (method === 'GET' && url.pathname === `/repos/acme/widgets/commits/${state.pr.headSha}/status`) {
      sendCachedJson(request, reply, url.pathname, { statuses: [] });
      return;
    }

    if (method === 'POST' && url.pathname === '/repos/acme/widgets/issues/7/comments') {
      const body = await readJsonBody(request);
      nextId += 1;
      state.issueComments.push({
        id: nextId,
        user: actor,
        body: String(body.body ?? ''),
        created_at: '2026-04-01T12:10:00Z',
        html_url: `https://github.com/acme/widgets/issues/7#issuecomment-${nextId}`,
      });
      state.version += 1;
      reply.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: nextId }));
      return;
    }
    if (method === 'POST' && url.pathname === '/repos/acme/widgets/issues/42/comments') {
      const body = await readJsonBody(request);
      nextId += 1;
      state.prComments.push({
        id: nextId,
        user: actor,
        body: String(body.body ?? ''),
        created_at: '2026-04-01T12:11:00Z',
        html_url: `https://github.com/acme/widgets/pull/42#issuecomment-${nextId}`,
      });
      state.version += 1;
      reply.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: nextId }));
      return;
    }
    if (method === 'POST' && url.pathname === '/repos/acme/widgets/pulls/42/reviews') {
      const body = await readJsonBody(request);
      nextId += 1;
      const event = String(body.event ?? 'COMMENT');
      state.reviews.push({
        id: nextId,
        user: actor,
        body: typeof body.body === 'string' ? body.body : '',
        submitted_at: '2026-04-01T12:12:00Z',
        state: event === 'APPROVE' ? 'APPROVED' : event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED',
        html_url: `https://github.com/acme/widgets/pull/42#pullrequestreview-${nextId}`,
      });
      state.version += 1;
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: nextId }));
      return;
    }
    if (method === 'POST' && url.pathname === '/repos/acme/widgets/pulls/42/comments/301/replies') {
      const body = await readJsonBody(request);
      nextId += 1;
      state.threads[0]!.comments.push({
        id: `PRRC_comment_${nextId}`,
        databaseId: nextId,
        body: String(body.body ?? ''),
        createdAt: '2026-04-01T12:13:00Z',
        updatedAt: null,
        url: `https://github.com/acme/widgets/pull/42#discussion_r${nextId}`,
        path: 'app.ts',
        line: 12,
        author: { login: actor.login, name: actor.name, avatarUrl: actor.avatar_url },
      });
      state.version += 1;
      reply.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: nextId }));
      return;
    }
    if (method === 'POST' && url.pathname === '/repos/acme/widgets/pulls/42/requested_reviewers') {
      const body = await readJsonBody(request);
      const logins = Array.isArray(body.reviewers) ? body.reviewers.map(String) : [];
      for (const login of logins) {
        if (!state.pr.requested_reviewers.some(existing => existing.login === login)) {
          state.pr.requested_reviewers.push({ login, name: login, avatar_url: `https://avatars.example.test/${login}.png` });
        }
      }
      state.version += 1;
      reply.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(makePrPayload()));
      return;
    }
    if (method === 'PATCH' && url.pathname === '/repos/acme/widgets/pulls/42') {
      const body = await readJsonBody(request);
      state.pr.state = body.state === 'closed' ? 'closed' : 'open';
      state.version += 1;
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(makePrPayload()));
      return;
    }
    if (method === 'PUT' && url.pathname === '/repos/acme/widgets/pulls/42/merge') {
      state.pr.state = 'closed';
      state.pr.merged_at = '2026-04-01T12:30:00Z';
      state.version += 1;
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ merged: true }));
      return;
    }
    if (method === 'POST' && url.pathname === '/graphql') {
      const body = await readJsonBody(request);
      const query = String(body.query ?? '');
      if (query.includes('EchoraReviewThreads')) {
        reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: state.threads.map(thread => ({
                    id: thread.id,
                    isResolved: thread.isResolved,
                    comments: { nodes: thread.comments },
                  })),
                },
              },
            },
          },
        }));
        return;
      }
      if (query.includes('markPullRequestReadyForReview')) {
        state.pr.draft = false;
        state.version += 1;
        reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
        }));
        return;
      }
      if (query.includes('convertPullRequestToDraft')) {
        state.pr.draft = true;
        state.version += 1;
        reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } },
        }));
        return;
      }
      if (query.includes('resolveReviewThread')) {
        state.threads[0]!.isResolved = true;
        state.version += 1;
        reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          data: { resolveReviewThread: { thread: { id: state.threads[0]!.id, isResolved: true } } },
        }));
        return;
      }
      if (query.includes('unresolveReviewThread')) {
        state.threads[0]!.isResolved = false;
        state.version += 1;
        reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          data: { unresolveReviewThread: { thread: { id: state.threads[0]!.id, isResolved: false } } },
        }));
        return;
      }
    }

    reply.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ message: `Unmocked ${method} ${url.pathname}` }));
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function createGitHubRepoFixture(root: string): Promise<string> {
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  await writeFile(join(repoDir, 'app.ts'), 'export const ok = false;\n');
  await run('git', ['init', repoDir]);
  await run('git', ['-C', repoDir, 'checkout', '-b', 'fix/issue-7']);
  await run('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git']);
  await run('git', ['-C', repoDir, 'add', '.']);
  await run('git', ['-C', repoDir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'init']);
  return repoDir;
}

async function apiJson<T>(url: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, data: (text ? JSON.parse(text) : {}) as T };
}

test('github credentials storage redacts tokens, sets 0600 permissions, and sanitizes auth errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-github-creds-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await mkdir(agentDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const secretToken = 'ghp_super_secret_token_do_not_leak_123456';
  const mock = await startMockGitHub(secretToken);
  const server = await createServer({
    dataDir,
    agentDir,
    homedir: home,
    env: createOfflineTestEnv(home),
    githubApiBaseUrl: mock.baseUrl,
    githubPollIntervalMs: 0,
  });
  try {
    const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });

    const badSave = await apiJson<{ error: string }>(baseUrl, server.token, 'POST', '/github/accounts/token', {
      host: 'github.com',
      token: 'wrong_token_secret_abc',
      label: 'personal',
    });
    assert.equal(badSave.status, 401);
    assert.equal(badSave.data.error.includes('wrong_token_secret_abc'), false);
    assert.match(badSave.data.error, /authentication failed/i);

    const saved = await apiJson<GitHubAccountsSnapshot>(baseUrl, server.token, 'POST', '/github/accounts/token', {
      host: 'github.com',
      token: secretToken,
      label: 'work',
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.hosts.length, 1);
    assert.equal(saved.data.hosts[0]!.login, 'octocat');
    assert.equal(saved.data.hosts[0]!.label, 'work');
    assert.equal(saved.data.hosts[0]!.source, 'token');
    assert.equal(saved.data.hosts[0]!.hasStoredToken, true);
    assert.equal(JSON.stringify(saved.data).includes(secretToken), false);

    const credPath = join(dataDir, 'github-credentials.json');
    const credStat = await stat(credPath);
    assert.equal(credStat.mode & 0o777, 0o600);
    const credText = await readFile(credPath, 'utf8');
    assert.equal(credText.includes(secretToken), true);

    const updatedPrefs = await apiJson<GitHubAccountsSnapshot>(baseUrl, server.token, 'PATCH', '/github/preferences', {
      transport: 'api',
      autoRefreshSeconds: 15,
    });
    assert.equal(updatedPrefs.status, 200);
    assert.equal(updatedPrefs.data.transport, 'api');
    assert.equal(updatedPrefs.data.autoRefreshSeconds, 15);

    const loggedOut = await apiJson<GitHubAccountsSnapshot>(baseUrl, server.token, 'POST', '/github/accounts/logout', {
      host: 'github.com',
    });
    assert.equal(loggedOut.status, 200);
    assert.equal(loggedOut.data.hosts[0]?.hasStoredToken, false);
    assert.notEqual(loggedOut.data.hosts[0]?.source, 'token');
  } finally {
    await server.app.close();
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Direct GitHub API supports ETag 304 caching, full review mutations, and cache invalidation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-github-api-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await mkdir(agentDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const repoDir = await createGitHubRepoFixture(root);
  const secretToken = 'ghp_api_test_token_123456';
  const mock = await startMockGitHub(secretToken);
  const server = await createServer({
    dataDir,
    agentDir,
    homedir: home,
    env: createOfflineTestEnv(home),
    githubApiBaseUrl: mock.baseUrl,
    githubPollIntervalMs: 0,
  });
  try {
    const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    await apiJson(baseUrl, server.token, 'POST', '/github/accounts/token', { host: 'github.com', token: secretToken });
    await apiJson(baseUrl, server.token, 'PATCH', '/github/preferences', { transport: 'api' });

    const inbox1 = await apiJson<GitHubInboxList>(baseUrl, server.token, 'GET', `/github/inbox?cwd=${encodeURIComponent(repoDir)}`);
    assert.equal(inbox1.status, 200);
    assert.equal(inbox1.data.status, 'ready');
    assert.equal(inbox1.data.source, 'api');
    assert.equal(inbox1.data.viewer, 'octocat');
    assert.equal(inbox1.data.items.length, 2);
    assert.equal(inbox1.data.items.filter(i => i.kind === 'issue').length, 1);
    assert.equal(inbox1.data.items.filter(i => i.kind === 'pullRequest').length, 1);

    const hitsBefore = mock.state.cacheHits304;
    const inbox2 = await apiJson<GitHubInboxList>(baseUrl, server.token, 'GET', `/github/inbox?cwd=${encodeURIComponent(repoDir)}`);
    assert.equal(inbox2.status, 200);
    assert.ok(mock.state.cacheHits304 > hitsBefore, 'Expected conditional ETag 304 cache hits on repeat GET');

    const issueRes = await apiJson<GitHubIssueDetail>(baseUrl, server.token, 'GET', `/github/issue?cwd=${encodeURIComponent(repoDir)}&number=7`);
    assert.equal(issueRes.status, 200);
    assert.equal(issueRes.data.number, 7);
    assert.equal(issueRes.data.source, 'api');

    const diffRes = await apiJson<PullRequestDiff>(baseUrl, server.token, 'GET', `/github/pull-request/diff?cwd=${encodeURIComponent(repoDir)}&number=42`);
    assert.equal(diffRes.status, 200);
    assert.match(diffRes.data.patch, /\+export const ok = true;/);

    assert.equal((await apiJson(baseUrl, server.token, 'POST', '/github/comment', {
      cwd: repoDir,
      kind: 'pullRequest',
      number: 42,
      body: 'Adding integration test feedback',
    })).status, 200);
    assert.equal((await apiJson(baseUrl, server.token, 'POST', '/github/review/submit', {
      cwd: repoDir,
      number: 42,
      event: 'APPROVE',
      body: 'LGTM!',
    })).status, 200);
    assert.equal((await apiJson(baseUrl, server.token, 'POST', '/github/review/reply', {
      cwd: repoDir,
      number: 42,
      commentId: '301',
      body: 'Added null guard.',
    })).status, 200);
    assert.equal((await apiJson(baseUrl, server.token, 'POST', '/github/review/thread', {
      cwd: repoDir,
      threadId: 'PRRT_thread_1',
      resolved: true,
    })).status, 200);
    assert.equal((await apiJson(baseUrl, server.token, 'POST', '/github/review/request', {
      cwd: repoDir,
      number: 42,
      reviewers: ['bob'],
    })).status, 200);

    const prAfterMutations = await apiJson<PullRequestDetail>(
      baseUrl,
      server.token,
      'GET',
      `/github/pull-request?cwd=${encodeURIComponent(repoDir)}&number=42`,
    );
    assert.equal(prAfterMutations.status, 200);
    assert.equal(prAfterMutations.data.commentsIncomplete, false);
    assert.equal(prAfterMutations.data.reviewDecision, 'APPROVED');
    assert.ok(prAfterMutations.data.comments.some(comment => comment.body.includes('Adding integration test feedback')));
    assert.ok(prAfterMutations.data.comments.some(comment => comment.body.includes('Added null guard.') && comment.isResolved === true));
    assert.equal(mock.state.pr.requested_reviewers.some(reviewer => reviewer.login === 'bob'), true);

    await apiJson(baseUrl, server.token, 'POST', '/github/pull-request/action', {
      cwd: repoDir,
      number: 42,
      action: 'ready',
    });
    await apiJson(baseUrl, server.token, 'POST', '/github/pull-request/action', {
      cwd: repoDir,
      number: 42,
      action: 'merge',
      method: 'squash',
    });
    const prMerged = await apiJson<PullRequestDetail>(
      baseUrl,
      server.token,
      'GET',
      `/github/pull-request?cwd=${encodeURIComponent(repoDir)}&number=42`,
    );
    assert.equal(prMerged.data.isDraft, false);
    assert.equal(prMerged.data.state, 'MERGED');
  } finally {
    await server.app.close();
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Lifecycle correlation, SSE background updates, worker protection, and unlink tombstones', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-github-lifecycle-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  await mkdir(agentDir, { recursive: true });
  await mkdir(home, { recursive: true });
  const repoDir = await createGitHubRepoFixture(root);
  const secretToken = 'ghp_lifecycle_token_123456';
  const mock = await startMockGitHub(secretToken);
  const server = await createServer({
    dataDir,
    agentDir,
    homedir: home,
    env: createOfflineTestEnv(home),
    githubApiBaseUrl: mock.baseUrl,
    githubPollIntervalMs: 60,
  });
  const sseAbort = new AbortController();
  const sseEvents: string[] = [];

  try {
    const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    await apiJson(baseUrl, server.token, 'POST', '/github/accounts/token', { host: 'github.com', token: secretToken });
    await apiJson(baseUrl, server.token, 'PATCH', '/github/preferences', { transport: 'api' });

    const created = await apiJson<SessionRecord>(baseUrl, server.token, 'POST', '/sessions', {
      cwd: repoDir,
      title: 'Fix Issue #7',
    });
    assert.equal(created.status, 201);
    const session = created.data;

    const workerSession = await apiJson<SessionRecord>(baseUrl, server.token, 'POST', '/sessions', {
      cwd: repoDir,
      title: 'Read-only worker',
      kind: 'worker',
      parentSessionId: session.id,
    });
    assert.equal(workerSession.status, 201);

    const workerLinkAttempt = await apiJson<{ error: string }>(
      baseUrl,
      server.token,
      'POST',
      `/sessions/${workerSession.data.id}/github/links`,
      { kind: 'issue', number: 7, linkSource: 'manual' },
    );
    assert.equal(workerLinkAttempt.status, 403);

    const streamResponse = await fetch(`${baseUrl}/sessions/${session.id}/events/stream`, {
      headers: { authorization: `Bearer ${server.token}` },
      signal: sseAbort.signal,
    });
    assert.equal(streamResponse.status, 200);
    const reader = streamResponse.body!.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (const chunk of buffer.split('\n\n')) {
          if (chunk.includes('event: session.github_updated')) {
            sseEvents.push(chunk);
          }
        }
        buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
      }
    })().catch(() => undefined);

    // Link Issue #7 from handoff; branch fix/issue-7 + Fixes #7 PR #42 should auto-correlate into the same link.
    mock.state.pr.draft = false;
    mock.state.version += 1;
    const env1 = await apiJson<SessionEnvironmentSnapshot>(
      baseUrl,
      server.token,
      'POST',
      `/sessions/${session.id}/github/links`,
      { kind: 'issue', number: 7, linkSource: 'handoff' },
    );
    assert.equal(env1.status, 200);
    assert.equal(env1.data.repository?.label, 'acme/widgets');
    assert.equal(env1.data.git.currentBranch, 'fix/issue-7');
    assert.equal(env1.data.links.length, 1);
    assert.equal(env1.data.links[0]!.issueNumber, 7);
    assert.equal(env1.data.links[0]!.prNumber, 42);
    assert.equal(env1.data.links[0]!.stage, 'checks_pending');

    // Simulate CI passing and a new commit arriving remotely; background poll should update DB & push SSE event.
    mock.state.checks = [{
      name: 'ci/test',
      status: 'completed',
      conclusion: 'success',
      html_url: 'https://github.com/acme/widgets/actions/runs/1',
    }];
    mock.state.commits.push({
      sha: 'def567890',
      message: 'chore: polish alignment',
      authorName: 'Octocat',
      login: 'octocat',
      date: '2026-04-01T12:20:00Z',
    });
    mock.state.version += 1;

    const deadline = Date.now() + 5_000;
    let updatedEnv: SessionEnvironmentSnapshot | null = null;
    while (Date.now() < deadline) {
      const current = await apiJson<SessionEnvironmentSnapshot>(
        baseUrl,
        server.token,
        'GET',
        `/sessions/${session.id}/environment`,
      );
      if (current.data.links[0]?.stage === 'ready_to_merge' && current.data.links[0]?.commitCount === 2 && sseEvents.length > 0) {
        updatedEnv = current.data;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.ok(updatedEnv, 'Expected background polling to push session.github_updated and advance lifecycle stage to ready_to_merge');
    assert.equal(updatedEnv.links[0]!.checksSummary?.success, 1);

    const repoLinks = await apiJson<GitHubLifecycleItem[]>(
      baseUrl,
      server.token,
      'GET',
      `/github/links?cwd=${encodeURIComponent(repoDir)}`,
    );
    assert.equal(repoLinks.status, 200);
    assert.equal(repoLinks.data.length, 1);
    assert.equal(repoLinks.data[0]!.sessionId, session.id);
    assert.equal(repoLinks.data[0]!.stage, 'ready_to_merge');

    // Manual unlink must write a tombstone so automatic polling does not resurrect the correlation.
    const linkId = updatedEnv.links[0]!.id;
    const unlinked = await apiJson<SessionEnvironmentSnapshot>(
      baseUrl,
      server.token,
      'POST',
      `/sessions/${session.id}/github/links/${encodeURIComponent(linkId)}/unlink`,
    );
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.data.links.length, 0);

    await new Promise(resolve => setTimeout(resolve, 180));
    const afterPoll = await apiJson<SessionEnvironmentSnapshot>(
      baseUrl,
      server.token,
      'GET',
      `/sessions/${session.id}/environment?refresh=1`,
    );
    assert.equal(afterPoll.data.links.length, 0, 'Unlink tombstone must prevent auto-relinking');

    // Manual re-link overrides tombstone.
    const relinked = await apiJson<SessionEnvironmentSnapshot>(
      baseUrl,
      server.token,
      'POST',
      `/sessions/${session.id}/github/links`,
      { urlOrRef: 'https://github.com/acme/widgets/pull/42', linkSource: 'manual' },
    );
    assert.equal(relinked.status, 200);
    assert.equal(relinked.data.links.length, 1);
    assert.equal(relinked.data.links[0]!.prNumber, 42);
    assert.equal(relinked.data.links[0]!.issueNumber, 7);
  } finally {
    sseAbort.abort();
    await server.app.close();
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});
