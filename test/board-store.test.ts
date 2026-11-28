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
import type {
  BoardItemRecord,
  BoardItemSnapshot,
  CheckoutPullRequestWorktreeResult,
  CreatePullRequestResult,
  SessionRecord,
  WorktreeCreateResult,
} from '../src/domain.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';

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
      const preserved = upgraded.listWorktreeGitHubLinks('wt-1');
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
    } finally {
      upgraded.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Board HTTP APIs: snapshot lifecycle, external worktree attribution, dispatch, migrate-local, PR create & checkout', async (t: TestContext) => {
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

  const server = await createServer({
    dataDir,
    agentDir,
    token: TOKEN,
    githubApiBaseUrl: `http://127.0.0.1:${ghPort}`,
    device: { id: 'local', name: 'Test', platform: 'darwin', mode: 'local', allowedRoots: [tmp] },
  });

  t.after(async () => {
    await server.app.close();
    mockGitHub.closeAllConnections();
    await new Promise<void>(resolve => mockGitHub.close(() => resolve()));
    await rm(tmp, { recursive: true, force: true });
  });

  // 1. Create a board draft with image migration & legacy override stripping
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+1N8AAAAASUVORK5CYII=';
  const legacySession = await server.runtime.createSession(repoDir, null, {
    title: 'Legacy session',
    kind: 'orchestrator',
    parentSessionId: null,
    projectId: 'proj-acme',
  });
  const migrateRes = await server.app.inject({
    method: 'POST',
    url: '/board/migrate-local',
    headers: HEADERS,
    payload: {
      localTasks: [{
        id: 'legacy-draft-1',
        title: 'Legacy draft with image',
        notes: 'Notes from v1',
        status: 'draft',
        projectId: 'proj-acme',
        priority: 'high',
        draftPrompt: 'Inspect @README.md',
        draftEnvironment: 'worktree',
        draftImages: [{ name: 'pixel.png', dataUrl: tinyPng }],
      }],
      overrides: {
        [`session:${legacySession.id}`]: {
          notes: 'Recovered note despite session: prefix',
          priority: 'urgent',
          goal: 'Ship Board',
        },
      },
      draftOrderByProject: { 'proj-acme': ['legacy-draft-1'] },
      pinned: [`session:${legacySession.id}`, 'legacy-draft-1'],
    },
  });
  assert.equal(migrateRes.statusCode, 200, migrateRes.body);
  assert.deepEqual(migrateRes.json(), { imported: 1, skipped: 0, updatedOverrides: 1 });

  // Re-running migration is idempotent
  const migrateAgain = await server.app.inject({
    method: 'POST',
    url: '/board/migrate-local',
    headers: HEADERS,
    payload: {
      localTasks: [{ id: 'legacy-draft-1', title: 'Legacy draft with image' }],
    },
  });
  assert.equal(migrateAgain.json<{ imported: number; skipped: number }>().imported, 0);
  assert.equal(migrateAgain.json<{ imported: number; skipped: number }>().skipped, 1);

  const migratedItem = server.store.getBoardItem('legacy-draft-1');
  assert.equal(migratedItem?.draftConfig?.imageAssetIds?.length, 1);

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
    url: '/board/items/legacy-draft-1/dispatch',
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
  const card = snapshots.find(s => s.id === 'legacy-draft-1');
  assert.ok(card);
  assert.equal(card.projectId, 'proj-acme');
  assert.equal(card.worktree?.branch, 'echora/board-test');
  assert.equal(card.githubLink?.prNumber, 101);

  const recoveredSessionCard = snapshots.find(s => s.sessionId === legacySession.id);
  assert.equal(recoveredSessionCard?.notes, 'Recovered note despite session: prefix');
  assert.equal(recoveredSessionCard?.priority, 'urgent');
  assert.equal(recoveredSessionCard?.pinned, true);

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
    url: `/board/items/${encodeURIComponent(recoveredSessionCard.id)}?mode=delete`,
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
      entry => entry.id === recoveredSessionCard.id || entry.id === `session:${legacySession.id}`,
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
