import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  formatBoardGitHubSourceKey,
  type BoardGitHubSyncResponse,
  type BoardItemRecord,
  type BoardItemSnapshot,
  type BoardQueueRunNextResult,
  type CheckoutPullRequestWorktreeResult,
  type CreatePullRequestResult,
  type SessionRecord,
  type WorktreeCreateResult,
} from '../src/domain.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { DriverRegistry } from '../src/drivers/registry.js';
import { PiSessionDriver } from '../src/pi-driver.js';
import type { AgentSessionDriver, DriverCallbacks, DriverModelInfo, DriverReadyInfo, DriverRunResult, DriverSessionConfig } from '../src/agent-driver.js';
import { createOfflineTestEnv } from './fixtures/isolated-server.js';

const execFileAsync = promisify(execFile);
const TOKEN = 'echora-board-test-token-at-least-32-chars!';
const HEADERS = { authorization: `Bearer ${TOKEN}` };

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return stdout.trim();
}

async function setupRepoWithRemote(tmp: string): Promise<{ repoDir: string; bareDir: string; mainBranch: string }> {
  const bareDir = join(tmp, 'remote.git');
  const repoDir = join(tmp, 'repo');
  await mkdir(bareDir, { recursive: true });
  await execFileAsync('git', ['init', '--bare', '--quiet', bareDir]);
  await mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '--quiet', repoDir]);
  await git(repoDir, 'config', 'user.name', 'Echora Test');
  await git(repoDir, 'config', 'user.email', 'echora@example.test');
  await writeFile(join(repoDir, 'README.md'), '# Repo\n');
  await git(repoDir, 'add', '.');
  await git(repoDir, 'commit', '--quiet', '-m', 'init');
  const mainBranch = await git(repoDir, 'branch', '--show-current');
  await git(repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
  await git(repoDir, 'remote', 'set-url', '--push', 'origin', bareDir);
  await git(repoDir, 'remote', 'set-url', 'origin', bareDir);
  // Keep GitHub-like remote URL on origin for repository detection, while pushing/fetching works via local config?
  // Note: resolveGitRepository parses remote.origin.url, so let's keep origin as github.com and add a push/fetch URL override if needed,
  // or push directly to bareDir via git config url.<bareDir>.insteadOf
  await git(repoDir, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  await git(repoDir, 'config', `url.${bareDir}.insteadOf`, 'https://github.com/acme/widgets.git');
  await git(repoDir, 'push', '-u', 'origin', mainBranch);
  await git(repoDir, 'checkout', '--quiet', '-b', 'feat/pr55');
  await writeFile(join(repoDir, 'pr55.txt'), 'pr55\n');
  await git(repoDir, 'add', 'pr55.txt');
  await git(repoDir, 'commit', '--quiet', '-m', 'pr55');
  await git(repoDir, 'push', '-u', 'origin', 'feat/pr55');
  await git(repoDir, 'checkout', '--quiet', mainBranch);
  return { repoDir, bareDir, mainBranch };
}

test('SQLite v12 -> v13 migration backfills session worktree/project bindings and allows worktree-only github_links', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'echora-board-v13-'));
  const dbPath = join(tmp, 'state.sqlite');
  try {
    const store = new Store(dbPath);
    const createdAt = '2026-11-28T00:00:00.000Z';
    store.upsertWorktreeRecord({
      id: 'wt-1',
      deviceId: 'local',
      repoRoot: '/tmp/proj',
      path: '/tmp/data/worktrees/proj-feat',
      branch: 'echora/feat',
      projectId: 'proj-1',
      status: 'active',
    });
    store.createSession({
      id: 'sess-1',
      title: 'Existing worktree session',
      kind: 'orchestrator',
      parentSessionId: null,
      cwd: '/tmp/data/worktrees/proj-feat',
      sessionFile: null,
      model: null,
      modelOverride: null,
      thinkingLevel: 'medium',
      createdAt,
      updatedAt: createdAt,
    });
    store.upsertGitHubLink({
      sessionId: 'sess-1',
      repository: 'acme/widgets',
      host: 'github.com',
      issueNumber: 12,
      issueTitle: 'Legacy issue',
      linkSource: 'manual',
    });
    store.close();

    // Simulate v12 DB by downgrading user_version and dropping v13 columns/tables
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
    raw.exec(`
      DROP TABLE IF EXISTS board_items;
      CREATE TABLE sessions_v12 (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        session_file TEXT,
        model TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '新会话',
        kind TEXT NOT NULL DEFAULT 'orchestrator',
        parent_session_id TEXT,
        model_override TEXT,
        thinking_level TEXT,
        model_change_pending INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      INSERT INTO sessions_v12 SELECT id, cwd, session_file, model, created_at, updated_at, title, kind, parent_session_id, model_override, thinking_level, model_change_pending FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v12 RENAME TO sessions;
      CREATE TABLE github_links_v12 (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        repository TEXT NOT NULL,
        host TEXT NOT NULL,
        issue_number INTEGER,
        issue_title TEXT,
        issue_url TEXT,
        issue_state TEXT,
        pr_number INTEGER,
        pr_title TEXT,
        pr_url TEXT,
        pr_state TEXT,
        pr_is_draft INTEGER NOT NULL DEFAULT 0,
        pr_head_ref TEXT,
        pr_base_ref TEXT,
        pr_head_oid TEXT,
        pr_mergeable TEXT,
        pr_review_decision TEXT,
        checks_json TEXT,
        comment_count INTEGER NOT NULL DEFAULT 0,
        commit_count INTEGER NOT NULL DEFAULT 0,
        link_source TEXT NOT NULL,
        unlinked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        synced_at TEXT,
        CHECK(issue_number IS NOT NULL OR pr_number IS NOT NULL)
      ) STRICT;
      INSERT INTO github_links_v12 SELECT id, session_id, repository, host, issue_number, issue_title, issue_url, issue_state, pr_number, pr_title, pr_url, pr_state, pr_is_draft, pr_head_ref, pr_base_ref, pr_head_oid, pr_mergeable, pr_review_decision, checks_json, comment_count, commit_count, link_source, unlinked, created_at, updated_at, synced_at FROM github_links;
      DROP TABLE github_links;
      ALTER TABLE github_links_v12 RENAME TO github_links;
      PRAGMA user_version = 12;
    `);
    raw.close();

    const upgraded = new Store(dbPath);
    try {
      const upgradedSession = upgraded.getSession('sess-1');
      assert.equal(upgradedSession?.worktreeId, 'wt-1');
      assert.equal(upgradedSession?.projectId, 'proj-1');
      const existingLinks = upgraded.listSessionGitHubLinks('sess-1');
      assert.equal(existingLinks.length, 1);
      assert.equal(existingLinks[0]?.worktreeId, 'wt-1');

      // Deleting the bound session preserves worktree-bound github_links with session_id = null
      upgraded.deleteSession('sess-1');
      const preserved = upgraded.listAllActiveGitHubLinks().filter(link => link.worktreeId === 'wt-1');
      assert.equal(preserved.length, 1);
      assert.equal(preserved[0]?.sessionId, null);
      assert.equal(preserved[0]?.worktreeId, 'wt-1');

      // Separate unbound worktree accepts a worktree-only github link without sessionId
      upgraded.upsertWorktreeRecord({
        id: 'wt-2',
        deviceId: 'local',
        repoRoot: '/tmp/repo',
        path: '/tmp/data/worktrees/proj-pr99',
        branch: 'feat/pr99',
        projectId: 'proj-1',
        status: 'active',
      });
      const wtOnly = upgraded.upsertGitHubLink({
        worktreeId: 'wt-2',
        repository: 'acme/widgets',
        host: 'github.com',
        prNumber: 99,
        prTitle: 'Worktree-only PR',
        prState: 'OPEN',
        linkSource: 'manual',
      });
      assert.equal(wtOnly.changed, true);
      assert.equal(wtOnly.record?.sessionId, null);
      assert.equal(wtOnly.record?.worktreeId, 'wt-2');

      // v14 columns exist and persist githubSource + canonical lookup key
      const ghBoardItem = upgraded.createBoardItem({
        projectId: 'proj-1',
        title: 'Synced GitHub Issue #12',
        githubSource: {
          host: 'github.com',
          owner: 'acme',
          repo: 'widgets',
          kind: 'issue',
          number: 12,
          url: 'https://github.com/acme/widgets/issues/12',
          state: 'open',
          author: 'octocat',
          labels: ['bug'],
          bodyPreview: 'Something is broken',
        },
      });
      const foundByKey = upgraded.getBoardItemByGitHubSourceKey(
        formatBoardGitHubSourceKey({
          host: 'github.com',
          owner: 'Acme',
          repo: 'Widgets',
          kind: 'issue',
          number: 12,
        }),
      );
      assert.equal(foundByKey?.id, ghBoardItem.id);
      assert.equal(foundByKey?.githubSource?.number, 12);
      assert.deepEqual(foundByKey?.githubSource?.labels, ['bug']);
    } finally {
      upgraded.close();
    }

    const checkVer = new DatabaseSync(dbPath);
    try {
      assert.equal(Number(checkVer.prepare('PRAGMA user_version').get()!.user_version), 15);
    } finally {
      checkVer.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Board HTTP APIs: snapshot lifecycle, external worktree attribution, dispatch, PR create & checkout', async (t: TestContext) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'echora-board-api-')));
  const agentDir = join(tmp, 'agent');
  const dataDir = join(tmp, 'data');
  await mkdir(agentDir, { recursive: true });
  const { repoDir, mainBranch } = await setupRepoWithRemote(tmp);

  let createdPrNumber = 101;
  const prs = new Map<number, {
    number: number;
    title: string;
    body: string;
    headRef: string;
    baseRef: string;
    draft: boolean;
    state: 'open' | 'closed';
  }>([
    [55, {
      number: 55,
      title: 'Fix remote branch bug',
      body: 'Closes #7',
      headRef: 'feat/pr55',
      baseRef: mainBranch,
      draft: false,
      state: 'open',
    }],
  ]);

  const mockGitHub = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && url === '/repos/acme/widgets/pulls') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { title: string; body?: string; head: string; base: string; draft?: boolean };
      const num = createdPrNumber++;
      prs.set(num, {
        number: num,
        title: body.title,
        body: body.body ?? '',
        headRef: body.head,
        baseRef: body.base,
        draft: Boolean(body.draft),
        state: 'open',
      });
      return send(201, {
        number: num,
        node_id: `PR_${num}`,
        title: body.title,
        html_url: `https://github.com/acme/widgets/pull/${num}`,
        state: 'open',
        draft: Boolean(body.draft),
        user: { login: 'octocat', name: 'Octocat', avatar_url: 'https://example.test/a.png' },
        created_at: '2026-11-28T00:00:00Z',
        updated_at: '2026-11-28T00:00:00Z',
        body: body.body ?? '',
        head: { ref: body.head, sha: 'abc1234' },
        base: { ref: body.base },
        assignees: [],
        labels: [],
        requested_reviewers: [],
      });
    }
    const prMatch = /^\/repos\/acme\/widgets\/pulls\/(\d+)$/.exec(url);
    if (req.method === 'GET' && prMatch) {
      const pr = prs.get(Number(prMatch[1]));
      if (!pr) return send(404, { message: 'Not found' });
      return send(200, {
        number: pr.number,
        node_id: `PR_${pr.number}`,
        title: pr.title,
        html_url: `https://github.com/acme/widgets/pull/${pr.number}`,
        state: pr.state,
        draft: pr.draft,
        user: { login: 'octocat', name: 'Octocat', avatar_url: 'https://example.test/a.png' },
        created_at: '2026-11-28T00:00:00Z',
        updated_at: '2026-11-28T00:00:00Z',
        body: pr.body,
        head: { ref: pr.headRef, sha: 'abc1234' },
        base: { ref: pr.baseRef },
        additions: 5,
        deletions: 1,
        changed_files: 1,
        mergeable: true,
        mergeable_state: 'clean',
        assignees: [],
        labels: [],
        requested_reviewers: [],
      });
    }
    if (req.method === 'GET' && url === '/repos/acme/widgets') {
      return send(200, { allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true });
    }
    if (req.method === 'GET' && url.startsWith('/repos/acme/widgets/pulls?')) {
      return send(200, []);
    }
    if (req.method === 'GET' && url.includes('/check-runs')) return send(200, { check_runs: [] });
    if (req.method === 'GET' && url.includes('/status')) return send(200, { statuses: [] });
    if (req.method === 'GET' && url.includes('/comments')) return send(200, []);
    if (req.method === 'GET' && url.includes('/reviews')) return send(200, []);
    if (req.method === 'GET' && url.includes('/commits')) return send(200, []);
    if (req.method === 'GET' && url.includes('/files')) return send(200, []);
    if (req.method === 'POST' && url === '/graphql') return send(200, { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
    return send(200, {});
  });
  await new Promise<void>(resolve => mockGitHub.listen(0, '127.0.0.1', resolve));
  const ghPort = (mockGitHub.address() as AddressInfo).port;

  const home = join(tmp, 'home');
  await mkdir(home, { recursive: true });
  const server = await createServer({
    dataDir,
    agentDir,
    token: TOKEN,
    homedir: home,
    env: createOfflineTestEnv(home),
    githubApiBaseUrl: `http://127.0.0.1:${ghPort}`,
    device: { id: 'local', name: 'Test', platform: 'darwin', mode: 'local', allowedRoots: [tmp] },
  });

  t.after(async () => {
    await server.app.close();
    mockGitHub.closeAllConnections();
    await new Promise<void>(resolve => mockGitHub.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  });

  // 1. Create a board draft with an image asset and a session-backed board item
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+1N8AAAAASUVORK5CYII=';
  const existingSession = await server.runtime.createSession(repoDir, null, {
    title: 'Existing session',
    kind: 'orchestrator',
    parentSessionId: null,
    projectId: 'proj-acme',
  });
  const savedImageRes = await server.app.inject({
    method: 'POST',
    url: '/images',
    headers: HEADERS,
    payload: {
      name: 'pixel.png',
      originalDataUrl: tinyPng,
      annotations: [],
      comments: [],
    },
  });
  assert.equal(savedImageRes.statusCode, 200, savedImageRes.body);
  const savedImage = savedImageRes.json<{ id: string }>();

  const draftRes = await server.app.inject({
    method: 'POST',
    url: '/board/items',
    headers: HEADERS,
    payload: {
      id: 'board-draft-1',
      title: 'Draft with image',
      notes: 'Notes from draft',
      columnOverride: 'draft',
      projectId: 'proj-acme',
      priority: 'high',
      sortOrder: 1,
      pinned: true,
      draftConfig: {
        prompt: 'Inspect @README.md',
        environment: 'worktree',
        imageAssetIds: [savedImage.id],
      },
    },
  });
  assert.equal(draftRes.statusCode, 201, draftRes.body);

  const sessionItemRes = await server.app.inject({
    method: 'POST',
    url: '/board/items',
    headers: HEADERS,
    payload: {
      projectId: 'proj-acme',
      title: existingSession.title,
      notes: 'Session card notes',
      priority: 'urgent',
      goal: 'Ship Board',
      pinned: true,
      sessionId: existingSession.id,
    },
  });
  assert.equal(sessionItemRes.statusCode, 201, sessionItemRes.body);

  const createdDraft = server.store.getBoardItem('board-draft-1');
  assert.equal(createdDraft?.draftConfig?.imageAssetIds?.length, 1);

  // File/snippet references use the same schema as conversation prompts.
  const referenceDraftRes = await server.app.inject({
    method: 'POST',
    url: '/board/items',
    headers: HEADERS,
    payload: {
      projectId: 'proj-acme',
      title: 'Reference draft',
      draftConfig: {
        prompt: 'Inspect the referenced lines',
        references: [{
          path: 'src/app.ts',
          content: 'const value = 1;',
          kind: 'snippet',
          lineStart: 1,
          lineEnd: 1,
          language: 'typescript',
        }],
      },
    },
  });
  assert.equal(referenceDraftRes.statusCode, 201, referenceDraftRes.body);
  const referenceDraft = server.store.getBoardItem(referenceDraftRes.json<BoardItemRecord>().id);
  assert.equal(referenceDraft?.draftConfig?.references?.[0]?.kind, 'snippet');
  assert.equal(referenceDraft?.draftConfig?.references?.[0]?.language, 'typescript');

  // 2. Dispatch draft into an isolated external worktree & verify snapshot derivation + project attribution
  const dispatchRes = await server.app.inject({
    method: 'POST',
    url: '/board/items/board-draft-1/dispatch',
    headers: HEADERS,
    payload: {
      clientId: 'test-client',
      cwd: repoDir,
      environment: 'worktree',
      branchName: 'echora/board-test',
    },
  });
  assert.equal(dispatchRes.statusCode, 202, dispatchRes.body);
  const dispatched = dispatchRes.json<{
    item: BoardItemRecord;
    session: SessionRecord;
    worktree: WorktreeCreateResult['worktree'];
  }>();
  assert.equal(dispatched.item.projectId, 'proj-acme');
  assert.ok(dispatched.worktree.path.includes('worktrees'));
  assert.equal(dispatched.session.worktreeId, dispatched.worktree.id);

  // Add an untracked file in the external worktree and verify diffWorktree previews untracked files + snapshot puts item in in_review
  await writeFile(join(dispatched.worktree.path, 'new-note.txt'), 'hello board\n');
  const diffRes = await server.app.inject({
    method: 'GET',
    url: `/worktrees/diff?${new URLSearchParams({ path: dispatched.worktree.path, scope: 'uncommitted' })}`,
    headers: HEADERS,
  });
  assert.equal(diffRes.statusCode, 200, diffRes.body);
  assert.match(diffRes.json<{ diff: string }>().diff, /\+\+\+ b\/new-note\.txt/);

  // Commit in worktree and create a PR via POST /github/pull-requests
  const commitRes = await server.app.inject({
    method: 'POST',
    url: '/worktrees/commit',
    headers: HEADERS,
    payload: { path: dispatched.worktree.path, message: 'Add new-note.txt', stageAll: true },
  });
  assert.equal(commitRes.statusCode, 200, commitRes.body);

  const createPrRes = await server.app.inject({
    method: 'POST',
    url: '/github/pull-requests',
    headers: HEADERS,
    payload: {
      cwd: dispatched.worktree.path,
      title: 'Add new-note.txt',
      base: mainBranch,
      head: 'echora/board-test',
      sessionId: dispatched.session.id,
      worktreeId: dispatched.worktree.id,
      boardItemId: dispatched.item.id,
      closesIssueNumber: 7,
    },
  });
  assert.equal(createPrRes.statusCode, 201, createPrRes.body);
  const prCreated = createPrRes.json<CreatePullRequestResult>();
  assert.equal(prCreated.pullRequest.number, 101);
  assert.equal(prCreated.link?.prNumber, 101);
  assert.equal(prCreated.boardItem?.githubLinkId, prCreated.link?.id);

  // Snapshot shows external worktree item under proj-acme with branch & PR #101 attached
  const snapshotRes = await server.app.inject({
    method: 'GET',
    url: `/board/snapshot?${new URLSearchParams({ projectId: 'proj-acme', repoPaths: repoDir })}`,
    headers: HEADERS,
  });
  assert.equal(snapshotRes.statusCode, 200, snapshotRes.body);
  const snapshots = snapshotRes.json<BoardItemSnapshot[]>();
  const card = snapshots.find(s => s.id === 'board-draft-1');
  assert.ok(card);
  assert.equal(card.projectId, 'proj-acme');
  assert.equal(card.worktree?.branch, 'echora/board-test');
  assert.equal(card.githubLink?.prNumber, 101);

  const sessionCard = snapshots.find(s => s.sessionId === existingSession.id);
  assert.equal(sessionCard?.notes, 'Session card notes');
  assert.equal(sessionCard?.priority, 'urgent');
  assert.equal(sessionCard?.pinned, true);

  // Archiving a session-backed card must not resurrect it as a synthetic card on refresh.
  const archiveRes = await server.app.inject({
    method: 'PATCH',
    url: `/board/items/${encodeURIComponent(dispatched.item.id)}`,
    headers: HEADERS,
    payload: { archived: true },
  });
  assert.equal(archiveRes.statusCode, 200, archiveRes.body);
  const archivedSnapshots = await server.app.inject({
    method: 'GET',
    url: `/board/snapshot?${new URLSearchParams({ repoPaths: repoDir })}`,
    headers: HEADERS,
  });
  assert.equal(archivedSnapshots.statusCode, 200, archivedSnapshots.body);
  assert.equal(
    archivedSnapshots.json<BoardItemSnapshot[]>().some(
      entry => entry.id === `session:${dispatched.session.id}` || entry.id === dispatched.item.id,
    ),
    false,
  );

  // Deleting a session-backed card archives it instead of resurrecting a synthetic card.
  const deleteSessionCardRes = await server.app.inject({
    method: 'DELETE',
    url: `/board/items/${encodeURIComponent(sessionCard.id)}?mode=delete`,
    headers: HEADERS,
  });
  assert.equal(deleteSessionCardRes.statusCode, 200, deleteSessionCardRes.body);
  assert.deepEqual(deleteSessionCardRes.json(), { deleted: false, archived: true, removedWorktree: false });
  const afterDeleteSnapshots = await server.app.inject({
    method: 'GET',
    url: `/board/snapshot?${new URLSearchParams({ repoPaths: repoDir })}`,
    headers: HEADERS,
  });
  assert.equal(afterDeleteSnapshots.statusCode, 200, afterDeleteSnapshots.body);
  assert.equal(
    afterDeleteSnapshots.json<BoardItemSnapshot[]>().some(
      entry => entry.id === sessionCard.id || entry.id === `session:${existingSession.id}`,
    ),
    false,
  );

  // 3. Checkout PR #55 to an isolated worktree without a session yet -> derives 'in_review'
  const checkoutRes = await server.app.inject({
    method: 'POST',
    url: '/github/pull-request/checkout-worktree',
    headers: HEADERS,
    payload: {
      repoPath: repoDir,
      number: 55,
      projectId: 'proj-acme',
    },
  });
  assert.equal(checkoutRes.statusCode, 201, checkoutRes.body);
  const checkedOut = checkoutRes.json<CheckoutPullRequestWorktreeResult>();
  assert.equal(checkedOut.link.sessionId, null);
  assert.equal(checkedOut.link.worktreeId, checkedOut.worktree.id);
  assert.equal(checkedOut.boardItem.worktreeId, checkedOut.worktree.id);

  const reviewSnapRes = await server.app.inject({
    method: 'GET',
    url: `/board/snapshot?${new URLSearchParams({ projectId: 'proj-acme', repoPaths: repoDir })}`,
    headers: HEADERS,
  });
  assert.equal(reviewSnapRes.statusCode, 200, reviewSnapRes.body);
  const checkedOutCard = reviewSnapRes.json<BoardItemSnapshot[]>().find(s => s.id === checkedOut.boardItem.id);
  assert.equal(checkedOutCard?.column, 'in_review');
  assert.equal(checkedOutCard?.githubLink?.prNumber, 55);

  // 4. Delete board item and remove its associated worktree cleanly
  const deleteRes = await server.app.inject({
    method: 'DELETE',
    url: `/board/items/${checkedOut.boardItem.id}?mode=delete&removeWorktree=true&forceWorktree=true&deleteBranch=true`,
    headers: HEADERS,
  });
  assert.equal(deleteRes.statusCode, 200, deleteRes.body);
  assert.deepEqual(deleteRes.json(), { deleted: true, archived: false, removedWorktree: true });
});

test('Board GitHub sync, githubImport persistence, dispatch auto-linking, and sequential queue run-next', async (t: TestContext) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'echora-board-sync-')));
  const agentDir = join(tmp, 'agent');
  const dataDir = join(tmp, 'data');
  const nonRepoDir = join(tmp, 'plain-dir');
  await mkdir(agentDir, { recursive: true });
  await mkdir(nonRepoDir, { recursive: true });
  const { repoDir, mainBranch } = await setupRepoWithRemote(tmp);

  interface MockIssue {
    number: number;
    title: string;
    body: string;
    state: 'open' | 'closed';
    labels: Array<{ name: string; color: string }>;
    updated_at: string;
  }
  interface MockPr {
    number: number;
    title: string;
    body: string;
    state: 'open' | 'closed';
    merged_at: string | null;
    draft: boolean;
    headRef: string;
    baseRef: string;
    labels: Array<{ name: string; color: string }>;
    updated_at: string;
  }

  const issues: MockIssue[] = [
    {
      number: 10,
      title: 'Fix login redirect loop',
      body: 'Users get redirected infinitely on expired cookie.',
      state: 'open',
      labels: [{ name: 'bug', color: 'd73a4a' }],
      updated_at: '2026-11-28T01:00:00Z',
    },
    {
      number: 11,
      title: 'Add keyboard shortcut for queue',
      body: 'Support Cmd+Enter to dispatch next item.',
      state: 'open',
      labels: [{ name: 'enhancement', color: 'a2eeef' }],
      updated_at: '2026-11-28T02:00:00Z',
    },
  ];
  const pulls: MockPr[] = [
    {
      number: 20,
      title: 'Refactor sidebar layout',
      body: 'Cleans up sidebar spacing.',
      state: 'open',
      merged_at: null,
      draft: true,
      headRef: 'feat/sidebar',
      baseRef: mainBranch,
      labels: [{ name: 'ui', color: '0075ca' }],
      updated_at: '2026-11-28T03:00:00Z',
    },
  ];

  const mockGitHub = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const user = { login: 'octocat', name: 'Octocat', avatar_url: 'https://example.test/a.png' };

    if (req.method === 'GET' && url.pathname === '/user') {
      return send(200, user);
    }
    if (req.method === 'GET' && url.pathname === '/repos/acme/widgets/pulls') {
      return send(200, pulls.map(pr => ({
        number: pr.number,
        node_id: `PR_${pr.number}`,
        title: pr.title,
        html_url: `https://github.com/acme/widgets/pull/${pr.number}`,
        state: pr.state,
        merged_at: pr.merged_at,
        draft: pr.draft,
        user,
        created_at: '2026-11-28T00:00:00Z',
        updated_at: pr.updated_at,
        body: pr.body,
        head: { ref: pr.headRef, sha: 'abc1234' },
        base: { ref: pr.baseRef },
        labels: pr.labels,
        assignees: [],
        requested_reviewers: [],
      })));
    }
    if (req.method === 'GET' && url.pathname === '/repos/acme/widgets/issues') {
      return send(200, issues.map(issue => ({
        number: issue.number,
        title: issue.title,
        html_url: `https://github.com/acme/widgets/issues/${issue.number}`,
        state: issue.state,
        user,
        created_at: '2026-11-28T00:00:00Z',
        updated_at: issue.updated_at,
        body: issue.body,
        labels: issue.labels,
        assignees: [],
        comments: 0,
      })));
    }
    const issueMatch = /^\/repos\/acme\/widgets\/issues\/(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && issueMatch) {
      const issue = issues.find(i => i.number === Number(issueMatch[1]));
      if (!issue) return send(404, { message: 'Not found' });
      return send(200, {
        number: issue.number,
        title: issue.title,
        html_url: `https://github.com/acme/widgets/issues/${issue.number}`,
        state: issue.state,
        user,
        created_at: '2026-11-28T00:00:00Z',
        updated_at: issue.updated_at,
        body: issue.body,
        labels: issue.labels,
        assignees: [],
        comments: 0,
      });
    }
    if (req.method === 'GET' && url.pathname.endsWith('/comments')) return send(200, []);
    return send(200, {});
  });
  await new Promise<void>(resolve => mockGitHub.listen(0, '127.0.0.1', resolve));
  const ghPort = (mockGitHub.address() as AddressInfo).port;

  const home = join(tmp, 'home');
  await mkdir(home, { recursive: true });
  const server = await createServer({
    dataDir,
    agentDir,
    token: TOKEN,
    homedir: home,
    env: createOfflineTestEnv(home),
    githubApiBaseUrl: `http://127.0.0.1:${ghPort}`,
    githubPollIntervalMs: 0,
    device: { id: 'local', name: 'Test', platform: 'darwin', mode: 'local', allowedRoots: [tmp] },
  });

  t.after(async () => {
    await server.app.close();
    mockGitHub.closeAllConnections();
    await new Promise<void>(resolve => mockGitHub.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  });

  // 1. githubImport on a draft board item (no sessionId/worktreeId) persists githubSource and dedupes
  const import1 = await server.app.inject({
    method: 'POST',
    url: '/board/items',
    headers: HEADERS,
    payload: {
      projectId: 'proj-sync',
      title: 'Fix login redirect loop',
      githubImport: { cwd: repoDir, kind: 'issue', number: 10 },
    },
  });
  assert.equal(import1.statusCode, 201, import1.body);
  const importedItem = import1.json<BoardItemRecord>();
  assert.equal(importedItem.githubSource?.kind, 'issue');
  assert.equal(importedItem.githubSource?.number, 10);
  assert.match(importedItem.githubSource?.bodyPreview ?? '', /redirected infinitely/);

  const importDuplicate = await server.app.inject({
    method: 'POST',
    url: '/board/items',
    headers: HEADERS,
    payload: {
      projectId: 'proj-sync',
      title: 'Fix login redirect loop',
      githubImport: { cwd: repoDir, kind: 'issue', number: 10 },
    },
  });
  assert.equal(importDuplicate.statusCode, 201, importDuplicate.body);
  assert.equal(importDuplicate.json<BoardItemRecord>().id, importedItem.id);

  // 2. POST /board/sync-github creates remaining open issue (#11) & PR (#20), handles non-repo gracefully
  const sync1Res = await server.app.inject({
    method: 'POST',
    url: '/board/sync-github',
    headers: HEADERS,
    payload: {
      repos: [
        { cwd: repoDir, projectId: 'proj-sync' },
        { cwd: nonRepoDir, projectId: 'proj-plain' },
      ],
    },
  });
  assert.equal(sync1Res.statusCode, 200, sync1Res.body);
  const sync1 = sync1Res.json<BoardGitHubSyncResponse>();
  assert.equal(sync1.syncedRepos, 1);
  assert.equal(sync1.created, 2); // Issue #11 and PR #20 (Issue #10 already imported)
  assert.equal(sync1.results.find(r => r.cwd === nonRepoDir)?.status, 'not-repository');
  const repoResult = sync1.results.find(r => r.cwd === repoDir);
  assert.equal(repoResult?.status, 'ok');
  assert.equal(repoResult?.openIssues, 2);
  assert.equal(repoResult?.openPullRequests, 1);

  const snap1 = (await server.app.inject({
    method: 'GET',
    url: '/board/snapshot?projectId=proj-sync',
    headers: HEADERS,
  })).json<BoardItemSnapshot[]>();
  const issue10 = snap1.find(i => i.githubSource?.kind === 'issue' && i.githubSource.number === 10)!;
  const issue11 = snap1.find(i => i.githubSource?.kind === 'issue' && i.githubSource.number === 11)!;
  const pr20 = snap1.find(i => i.githubSource?.kind === 'pull_request' && i.githubSource.number === 20)!;
  assert.ok(issue10 && issue11 && pr20);
  assert.equal(issue10.column, 'draft');
  assert.equal(issue11.column, 'draft');
  assert.equal(pr20.column, 'draft');
  assert.equal(pr20.githubSource?.draft, true);

  // 3. Reorder items & archive PR #20; re-sync preserves custom sortOrder, updates metadata, respects archive tombstone
  const reorderRes = await server.app.inject({
    method: 'POST',
    url: '/board/items/reorder',
    headers: HEADERS,
    payload: {
      entries: [
        { id: issue11.id, sortOrder: 10 },
        { id: issue10.id, sortOrder: 20 },
      ],
    },
  });
  assert.equal(reorderRes.statusCode, 200, reorderRes.body);

  const archivePrRes = await server.app.inject({
    method: 'PATCH',
    url: `/board/items/${encodeURIComponent(pr20.id)}`,
    headers: HEADERS,
    payload: { archived: true },
  });
  assert.equal(archivePrRes.statusCode, 200, archivePrRes.body);

  // Update label on issue #11 remotely and add a new issue #12 that will later close
  issues[1]!.labels.push({ name: 'priority:high', color: 'b60205' });
  issues[1]!.updated_at = '2026-11-28T04:00:00Z';
  issues.push({
    number: 12,
    title: 'Transient issue',
    body: 'Will close remotely.',
    state: 'open',
    labels: [],
    updated_at: '2026-11-28T04:10:00Z',
  });

  const sync2 = (await server.app.inject({
    method: 'POST',
    url: '/board/sync-github',
    headers: HEADERS,
    payload: { repos: [{ cwd: repoDir, projectId: 'proj-sync' }] },
  })).json<BoardGitHubSyncResponse>();
  assert.equal(sync2.created, 1); // Only #12 (PR #20 stays archived!)
  assert.equal(sync2.updated, 1); // Issue #11 labels updated

  const snap2 = (await server.app.inject({
    method: 'GET',
    url: '/board/snapshot?projectId=proj-sync',
    headers: HEADERS,
  })).json<BoardItemSnapshot[]>();
  assert.equal(snap2.some(i => i.id === pr20.id), false, 'Archived PR #20 must not be resurrected');
  const issue11After = snap2.find(i => i.id === issue11.id)!;
  assert.equal(issue11After.sortOrder, 10, 'Custom sortOrder preserved across sync');
  assert.deepEqual(issue11After.githubSource?.labels, ['enhancement', 'priority:high']);

  // 4. Close issue #12 remotely -> re-sync marks it closed + completedAt so it derives 'done'
  issues[2]!.state = 'closed';
  issues[2]!.updated_at = '2026-11-28T05:00:00Z';
  const sync3 = (await server.app.inject({
    method: 'POST',
    url: '/board/sync-github',
    headers: HEADERS,
    payload: { repos: [{ cwd: repoDir, projectId: 'proj-sync' }] },
  })).json<BoardGitHubSyncResponse>();
  assert.equal(sync3.updated, 1);

  const snap3 = (await server.app.inject({
    method: 'GET',
    url: '/board/snapshot?projectId=proj-sync',
    headers: HEADERS,
  })).json<BoardItemSnapshot[]>();
  const issue12Closed = snap3.find(i => i.githubSource?.number === 12)!;
  assert.equal(issue12Closed.githubSource?.state, 'closed');
  assert.equal(issue12Closed.column, 'done');
  assert.ok(issue12Closed.completedAt);

  // 5. POST /board/queue/run-next dispatches items in exact user-reordered sort_order (#11 first, then #10)
  //    and auto-binds githubLinkId + synthesized GitHub prompt!
  const run1Res = await server.app.inject({
    method: 'POST',
    url: '/board/queue/run-next',
    headers: HEADERS,
    payload: { projectId: 'proj-sync', clientId: 'queue-client' },
  });
  assert.equal(run1Res.statusCode, 202, run1Res.body);
  const run1 = run1Res.json<BoardQueueRunNextResult>();
  assert.equal(run1.item.id, issue11.id);
  assert.ok(run1.sessionId);
  assert.ok(run1.taskId);
  assert.ok(run1.item.githubLinkId, 'Dispatching GitHub-sourced item must auto-bind githubLinkId');
  const link1 = server.store.getGitHubLink(run1.item.githubLinkId!);
  assert.equal(link1?.issueNumber, 11);
  assert.equal(link1?.sessionId, run1.sessionId);

  const run2Res = await server.app.inject({
    method: 'POST',
    url: '/board/queue/run-next',
    headers: HEADERS,
    payload: { projectId: 'proj-sync', clientId: 'queue-client' },
  });
  assert.equal(run2Res.statusCode, 202, run2Res.body);
  const run2 = run2Res.json<BoardQueueRunNextResult>();
  assert.equal(run2.item.id, issue10.id);
  assert.ok(run2.item.githubLinkId);
  const task2 = server.store.getTask(run2.taskId);
  assert.match(task2?.text ?? '', /GitHub Issue #10/);
  assert.match(task2?.text ?? '', /https:\/\/github\.com\/acme\/widgets\/issues\/10/);
  assert.match(task2?.text ?? '', /redirected infinitely/);

  // 6. Queue is now empty (issue #12 is done) -> 404 No queued items available
  const runEmptyRes = await server.app.inject({
    method: 'POST',
    url: '/board/queue/run-next',
    headers: HEADERS,
    payload: { projectId: 'proj-sync', clientId: 'queue-client' },
  });
  assert.equal(runEmptyRes.statusCode, 404, runEmptyRes.body);
  assert.deepEqual(runEmptyRes.json(), { error: 'No queued items available' });
});

test('Board dispatch honors draftConfig.harness, dispatch override without model leakage, invalid harness rollback, and queue run-next', async (t: TestContext) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'echora-board-harness-')));
  const agentDir = join(tmp, 'agent');
  const dataDir = join(tmp, 'data');
  await mkdir(agentDir, { recursive: true });
  const { repoDir } = await setupRepoWithRemote(tmp);

  class FakeBoardDriver implements AgentSessionDriver {
    available = false;
    modelSelection: DriverModelInfo = { model: null, thinkingLevel: null };
    constructor(
      readonly harness: 'codex' | 'claude-code',
      private readonly callbacks: DriverCallbacks,
    ) {}
    async initialize(config: DriverSessionConfig): Promise<DriverReadyInfo> {
      this.available = true;
      this.modelSelection = { model: config.model, thinkingLevel: config.thinkingLevel ?? 'medium' };
      return { sessionFile: null, externalSessionId: `${this.harness}-board`, model: config.model, thinkingLevel: this.modelSelection.thinkingLevel };
    }
    async run(task: { text: string }): Promise<DriverRunResult> {
      this.callbacks.onEvent({
        type: 'normalized',
        eventType: 'agent.message_end',
        data: { harness: this.harness, role: 'assistant', text: `${this.harness}: ${task.text}` },
      });
      return { status: 'completed', error: null };
    }
    async steer(): Promise<void> {}
    abort(): void {}
    async compact(): Promise<DriverRunResult> { return { status: 'completed', error: null }; }
    async setModel(model: NonNullable<DriverSessionConfig['model']>): Promise<DriverModelInfo> { return { model, thinkingLevel: null }; }
    async snapshot(): Promise<unknown> { return {}; }
    async respondInteraction(): Promise<void> {}
    async listCommands(): Promise<null> { return null; }
    async close(): Promise<void> { this.available = false; }
  }

  const driverRegistry = new DriverRegistry();
  driverRegistry.registerDriver('pi', callbacks => new PiSessionDriver(callbacks));
  driverRegistry.registerDriver('codex', callbacks => new FakeBoardDriver('codex', callbacks));
  driverRegistry.registerDriver('claude-code', callbacks => new FakeBoardDriver('claude-code', callbacks));

  const home = join(tmp, 'home');
  await mkdir(home, { recursive: true });
  const server = await createServer({
    dataDir,
    agentDir,
    token: TOKEN,
    homedir: home,
    env: createOfflineTestEnv(home),
    driverRegistry,
  });
  t.after(async () => {
    await server.app.close();
    await rm(tmp, { recursive: true, force: true });
  });

  // 1. Draft with draftConfig.harness='codex' & non-Pi thinkingLevel='ultra' -> dispatch inherits both
  const item1Res = await server.app.inject({
    method: 'POST',
    url: '/board/items',
    headers: HEADERS,
    payload: {
      projectId: 'proj-h',
      title: 'Codex Board Item',
      sortOrder: 1,
      draftConfig: {
        prompt: 'Implement feature X',
        environment: 'worktree',
        harness: 'codex',
        model: { provider: 'openai', modelId: 'gpt-5-codex' },
        thinkingLevel: 'ultra',
      },
    },
  });
  assert.equal(item1Res.statusCode, 201, item1Res.body);
  const item1 = item1Res.json<BoardItemRecord>();

  // Invalid harness on dispatch returns 400 and creates NO worktree or session
  const wtBefore = server.store.listWorktreeRecords({ status: 'active' }).length;
  const badDispatch = await server.app.inject({
    method: 'POST',
    url: `/board/items/${item1.id}/dispatch`,
    headers: HEADERS,
    payload: { clientId: 'board-cli', cwd: repoDir, harness: 'nonexistent-harness' },
  });
  assert.equal(badDispatch.statusCode, 400);
  assert.equal(server.store.getBoardItem(item1.id)?.sessionId, null);
  assert.equal(server.store.listWorktreeRecords({ status: 'active' }).length, wtBefore);

  // Valid dispatch inherits draftConfig.harness='codex' & thinkingLevel='ultra'
  const okDispatch = await server.app.inject({
    method: 'POST',
    url: `/board/items/${item1.id}/dispatch`,
    headers: HEADERS,
    payload: { clientId: 'board-cli', cwd: repoDir },
  });
  assert.equal(okDispatch.statusCode, 202, okDispatch.body);
  const dispatched1 = okDispatch.json<{ item: BoardItemRecord; session: SessionRecord }>();
  assert.equal(dispatched1.session.harness, 'codex');
  assert.equal(dispatched1.session.thinkingLevel, 'ultra');
  assert.deepEqual(dispatched1.session.model, { provider: 'openai', modelId: 'gpt-5-codex' });

  // Attempting to change harness of already-dispatched item returns 400
  const changeHarnessRes = await server.app.inject({
    method: 'POST',
    url: `/board/items/${item1.id}/dispatch`,
    headers: HEADERS,
    payload: { clientId: 'board-cli', cwd: repoDir, harness: 'claude-code', prompt: 'Follow up' },
  });
  assert.equal(changeHarnessRes.statusCode, 400);

  // 2. Dispatch override ('codex' -> 'claude-code') must NOT leak draftConfig.model or thinkingLevel
  const item2Res = await server.app.inject({
    method: 'POST',
    url: '/board/items',
    headers: HEADERS,
    payload: {
      projectId: 'proj-h',
      title: 'Override Harness Item',
      sortOrder: 2,
      draftConfig: {
        prompt: 'Audit repo',
        harness: 'codex',
        model: { provider: 'openai', modelId: 'gpt-5-codex' },
        thinkingLevel: 'ultra',
      },
    },
  });
  assert.equal(item2Res.statusCode, 201);
  const item2 = item2Res.json<BoardItemRecord>();

  const overrideRes = await server.app.inject({
    method: 'POST',
    url: `/board/items/${item2.id}/dispatch`,
    headers: HEADERS,
    payload: { clientId: 'board-cli', cwd: repoDir, harness: 'claude-code' },
  });
  assert.equal(overrideRes.statusCode, 202, overrideRes.body);
  const dispatched2 = overrideRes.json<{ session: SessionRecord }>();
  assert.equal(dispatched2.session.harness, 'claude-code');
  assert.equal(dispatched2.session.model, null, 'draftConfig.model from codex must not leak to claude-code');
  assert.equal(dispatched2.session.thinkingLevel, null);

  // 3. Queue run-next honors draftConfig.harness
  const item3Res = await server.app.inject({
    method: 'POST',
    url: '/board/items',
    headers: HEADERS,
    payload: {
      projectId: 'proj-h',
      title: 'Queued Codex Item',
      sortOrder: 3,
      draftConfig: {
        prompt: 'Queued prompt',
        harness: 'codex',
      },
    },
  });
  assert.equal(item3Res.statusCode, 201);
  const runNextRes = await server.app.inject({
    method: 'POST',
    url: '/board/queue/run-next',
    headers: HEADERS,
    payload: { projectId: 'proj-h', clientId: 'queue-cli', cwd: repoDir },
  });
  assert.equal(runNextRes.statusCode, 202, runNextRes.body);
  const runNext = runNextRes.json<BoardQueueRunNextResult>();
  assert.equal(server.store.getSession(runNext.sessionId)?.harness, 'codex');
});
