import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardItemSnapshot, WorktreeSummary } from '../desktop/contracts.js';
import type { SidebarProject } from '../renderer/sidebar-state.js';
import {
  buildBoardDispatchPayload,
  buildQueueReorderEntries,
  deriveBoardLifecycle,
  getItemGitHubRef,
  moveIdInQueue,
  projectTaskQueueColumns,
  resolveItemHarness,
  resolveItemProjectId,
  summarizeBoardCounts,
} from '../renderer/board/board-model.js';

function makeProject(path: string, name: string): SidebarProject {
  return {
    id: path,
    path,
    hasSources: true,
    additionalPaths: [],
    name,
    collapsed: false,
    marker: { icon: 'folder', emoji: null, color: 0 },
  };
}

function makeSnapshot(overrides: Partial<BoardItemSnapshot> = {}): BoardItemSnapshot {
  return {
    id: 'item-1',
    projectId: null,
    title: 'Sample card',
    notes: '',
    columnOverride: null,
    sortOrder: 0,
    priority: 'none',
    dueDate: null,
    goal: null,
    pinned: false,
    archived: false,
    sessionId: null,
    worktreeId: null,
    githubLinkId: null,
    scheduleId: null,
    draftConfig: null,
    reviewSeenAt: null,
    completedAt: null,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T01:00:00.000Z',
    column: 'draft',
    derivedColumn: 'draft',
    attentionReasons: [],
    session: null,
    latestTask: null,
    workers: { total: 0, running: 0, completed: 0, failed: 0 },
    worktree: null,
    worktreeStatus: null,
    githubLink: null,
    latestSync: null,
    scheduleTitle: null,
    ...overrides,
  };
}

test('deriveBoardLifecycle follows 5-column strict priority rules', () => {
  // Running overrides failed PR / review states -> in_progress
  const running = deriveBoardLifecycle({
    columnOverride: null,
    sessionId: 's1',
    latestTask: { status: 'running', finishedAt: null },
    workers: { total: 0, running: 0, completed: 0, failed: 0 },
    worktree: null,
    worktreeStatus: null,
    githubLink: { prNumber: 1, prState: 'OPEN', prMergeable: 'CONFLICTING', prReviewDecision: null, checksSummary: null },
    latestSync: null,
    reviewSeenAt: null,
  });
  assert.equal(running.column, 'in_progress');
  assert.ok(running.attentionReasons.includes('pr_conflict'));

  // Failed / interrupted / CI failed / conflict -> needs_attention
  const failed = deriveBoardLifecycle({
    columnOverride: null,
    sessionId: 's1',
    latestTask: { status: 'completed', finishedAt: '2026-11-28T01:00:00.000Z' },
    workers: { total: 0, running: 0, completed: 0, failed: 0 },
    worktree: null,
    worktreeStatus: null,
    githubLink: {
      prNumber: 2,
      prState: 'OPEN',
      prMergeable: 'MERGEABLE',
      prReviewDecision: 'CHANGES_REQUESTED',
      checksSummary: { total: 2, success: 1, failure: 1, pending: 0, neutral: 0, skipped: 0, items: [] },
    },
    latestSync: null,
    reviewSeenAt: '2026-11-28T02:00:00.000Z',
  });
  assert.equal(failed.column, 'needs_attention');

  // Unseen completed task or dirty non-main worktree or open PR -> in_review
  const reviewDirty = deriveBoardLifecycle({
    columnOverride: null,
    sessionId: null,
    latestTask: null,
    workers: { total: 0, running: 0, completed: 0, failed: 0 },
    worktree: { isMain: false, dirtyFileCount: 2, ahead: 0 },
    worktreeStatus: 'active',
    githubLink: null,
    latestSync: null,
    reviewSeenAt: null,
  });
  assert.equal(reviewDirty.column, 'in_review');

  // Completed session already reviewed and no dirty/open PR -> done
  const seenDone = deriveBoardLifecycle({
    columnOverride: null,
    sessionId: 's1',
    latestTask: { status: 'completed', finishedAt: '2026-11-28T01:00:00.000Z' },
    workers: { total: 0, running: 0, completed: 0, failed: 0 },
    worktree: { isMain: true, dirtyFileCount: 0, ahead: 0 },
    worktreeStatus: null,
    githubLink: null,
    latestSync: null,
    reviewSeenAt: '2026-11-28T01:05:00.000Z',
  });
  assert.equal(seenDone.column, 'done');
});

test('resolveItemProjectId attributes external worktree sessions to parent repo project', () => {
  const projects = [
    makeProject('/Users/zp/Desktop/RepoA', 'RepoA'),
    makeProject('/Users/zp/Desktop/RepoB', 'RepoB'),
  ];

  const externalWorktree: WorktreeSummary = {
    id: 'wt-1',
    repoRoot: '/Users/zp/Desktop/RepoB',
    repoLabel: 'RepoB',
    path: '/Users/zp/.echora/worktrees/RepoB-feat',
    branch: 'feat/test',
    head: 'abc123',
    headSubject: null,
    baseRef: 'main',
    baseCommit: 'abc123',
    isMain: false,
    locked: false,
    prunable: false,
    dirtyFileCount: 1,
    stagedCount: 0,
    unstagedCount: 1,
    untrackedCount: 0,
    ahead: 1,
    behind: 0,
    device: { id: 'local', name: 'Mac', platform: 'darwin', mode: 'local' },
    retained: false,
    projectId: null,
    title: null,
    changes: [],
    sessions: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  };

  const item = makeSnapshot({
    projectId: null,
    worktree: externalWorktree,
    session: {
      id: 's1',
      title: 'External worktree task',
      kind: 'orchestrator',
      parentSessionId: null,
      cwd: '/Users/zp/.echora/worktrees/RepoB-feat',
      sessionFile: null,
      model: null,
      modelOverride: null,
      thinkingLevel: null,
      projectId: null,
      worktreeId: 'wt-1',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    },
  });

  assert.equal(resolveItemProjectId(item, projects), '/Users/zp/Desktop/RepoB');
});

test('summarizeBoardCounts aggregates total, attention, and per-project open counts', () => {
  const projects = [makeProject('/repo/a', 'Alpha')];
  const items: BoardItemSnapshot[] = [
    makeSnapshot({ id: 'draft-2', projectId: '/repo/a', column: 'draft', sortOrder: 20, title: 'Second draft' }),
    makeSnapshot({ id: 'draft-1', projectId: '/repo/a', column: 'draft', sortOrder: 10, pinned: true, title: 'Pinned first' }),
    makeSnapshot({ id: 'attn-1', projectId: '/repo/a', column: 'needs_attention', priority: 'urgent', title: 'Fix CI' }),
    makeSnapshot({ id: 'rev-1', projectId: '/repo/a', column: 'in_review', title: 'Review PR #42' }),
    makeSnapshot({ id: 'done-1', projectId: '/repo/a', column: 'done', completedAt: '2026-11-28T05:00:00.000Z', title: 'Shipped' }),
  ];

  const counts = summarizeBoardCounts(items, projects);
  assert.equal(counts.total, 5);
  assert.equal(counts.needsYou, 2);
  assert.equal(counts.byProject.get('/repo/a')?.attention, 2);
  assert.equal(counts.byProject.get('/repo/a')?.open, 3);
});

test('projectTaskQueueColumns strictly honors queue order, groups active/done, and filters by searchQuery', () => {
  const projects = [makeProject('/repo/widgets', 'Widgets')];
  const items: BoardItemSnapshot[] = [
    makeSnapshot({
      id: 'q-later',
      projectId: '/repo/widgets',
      column: 'draft',
      sortOrder: 3000,
      pinned: true,
      title: 'Pinned but third in user queue',
      createdAt: '2026-11-28T00:01:00.000Z',
    }),
    makeSnapshot({
      id: 'q-first',
      projectId: '/repo/widgets',
      column: 'draft',
      sortOrder: 1000,
      title: 'Widget misaligns on narrow viewport',
      createdAt: '2026-11-28T00:05:00.000Z',
      githubSource: {
        host: 'github.com',
        owner: 'acme',
        repo: 'widgets',
        kind: 'issue',
        number: 7,
        url: 'https://github.com/acme/widgets/issues/7',
        state: 'open',
        labels: ['bug'],
      },
    }),
    makeSnapshot({
      id: 'q-second',
      projectId: '/repo/widgets',
      column: 'draft',
      sortOrder: 2000,
      title: 'Fix widget alignment',
      createdAt: '2026-11-28T00:02:00.000Z',
    }),
    makeSnapshot({
      id: 'run-1',
      projectId: '/repo/widgets',
      column: 'in_progress',
      title: 'Running task',
      updatedAt: '2026-11-28T04:00:00.000Z',
    }),
    makeSnapshot({
      id: 'attn-1',
      projectId: '/repo/widgets',
      column: 'needs_attention',
      title: 'Blocked task',
      updatedAt: '2026-11-28T02:00:00.000Z',
    }),
    makeSnapshot({
      id: 'done-1',
      projectId: '/repo/widgets',
      column: 'done',
      title: 'Completed task',
      updatedAt: '2026-11-28T06:00:00.000Z',
    }),
    makeSnapshot({
      id: 'review-1',
      projectId: '/repo/widgets',
      column: 'in_review',
      title: 'Pending review task',
      updatedAt: '2026-11-28T03:00:00.000Z',
    }),
    makeSnapshot({
      id: 'archived-1',
      projectId: '/repo/widgets',
      column: 'draft',
      archived: true,
      title: 'Archived item',
    }),
  ];

  const projected = projectTaskQueueColumns(items, '', projects);
  assert.deepEqual(projected.queue.map(i => i.id), ['q-first', 'q-second', 'q-later']);
  assert.deepEqual(projected.active.map(i => i.id), ['attn-1', 'run-1']);
  assert.deepEqual(projected.done.map(i => i.id), ['review-1', 'done-1']);

  const byNumber = projectTaskQueueColumns(items, '#7', projects);
  assert.deepEqual(byNumber.queue.map(i => i.id), ['q-first']);
  assert.equal(byNumber.active.length, 0);

  const byRepo = projectTaskQueueColumns(items, 'acme/widgets', projects);
  assert.deepEqual(byRepo.queue.map(i => i.id), ['q-first']);
});

test('buildQueueReorderEntries and moveIdInQueue produce deterministic 1000-spaced queue positions', () => {
  assert.deepEqual(buildQueueReorderEntries(['a', 'b', 'c']), [
    { id: 'a', sortOrder: 1000 },
    { id: 'b', sortOrder: 2000 },
    { id: 'c', sortOrder: 3000 },
  ]);

  const initial = ['a', 'b', 'c', 'd'];
  assert.deepEqual(moveIdInQueue(initial, 'c', 'top'), ['c', 'a', 'b', 'd']);
  assert.deepEqual(moveIdInQueue(initial, 'c', 'up'), ['a', 'c', 'b', 'd']);
  assert.deepEqual(moveIdInQueue(initial, 'b', 'down'), ['a', 'c', 'b', 'd']);
  assert.deepEqual(moveIdInQueue(initial, 'a', 'up'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveIdInQueue(initial, 'd', 'down'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(moveIdInQueue(initial, 'missing', 'top'), ['a', 'b', 'c', 'd']);
  // Original array is never mutated
  assert.deepEqual(initial, ['a', 'b', 'c', 'd']);
});

test('getItemGitHubRef normalizes githubSource and githubLink metadata', () => {
  const localItem = makeSnapshot({ id: 'local' });
  assert.equal(getItemGitHubRef(localItem), null);

  const issueItem = makeSnapshot({
    id: 'gh-issue',
    githubSource: {
      host: 'github.com',
      owner: 'acme',
      repo: 'widgets',
      kind: 'issue',
      number: 7,
      url: 'https://github.com/acme/widgets/issues/7',
      state: 'open',
      labels: ['bug', 'ui'],
    },
  });
  assert.deepEqual(getItemGitHubRef(issueItem), {
    kind: 'issue',
    number: 7,
    state: 'open',
    url: 'https://github.com/acme/widgets/issues/7',
    repoLabel: 'acme/widgets',
    labels: ['bug', 'ui'],
    draft: undefined,
    mergeable: null,
    ciState: null,
  });

  const linkedPrItem = makeSnapshot({
    id: 'gh-pr',
    githubSource: {
      host: 'github.com',
      owner: 'acme',
      repo: 'widgets',
      kind: 'pull_request',
      number: 42,
      url: 'https://github.com/acme/widgets/pull/42',
      state: 'open',
      draft: true,
      labels: ['enhancement'],
    },
    githubLink: {
      id: 'link-42',
      sessionId: 's1',
      sessionTitle: 'PR session',
      sessionKind: 'orchestrator',
      sessionCwd: '/repo/widgets',
      branch: 'fix/issue-7',
      dirtyFileCount: 0,
      taskStatus: 'completed',
      taskTitle: 'Fix widget alignment',
      worktreeId: null,
      repository: 'acme/widgets',
      host: 'github.com',
      issueNumber: 7,
      issueTitle: 'Issue 7',
      issueUrl: 'https://github.com/acme/widgets/issues/7',
      issueState: 'OPEN',
      prNumber: 42,
      prTitle: 'Fix widget alignment',
      prUrl: 'https://github.com/acme/widgets/pull/42',
      prState: 'OPEN',
      prIsDraft: false,
      prHeadRef: 'fix/issue-7',
      prBaseRef: 'main',
      prHeadOid: 'abc1234',
      prMergeable: 'MERGEABLE',
      prReviewDecision: null,
      checksSummary: { total: 2, success: 2, failure: 0, pending: 0, neutral: 0, skipped: 0, items: [] },
      commentCount: 0,
      commitCount: 1,
      stage: 'ready_to_merge',
      linkSource: 'handoff',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T01:00:00.000Z',
      syncedAt: '2026-11-28T01:00:00.000Z',
    },
  });
  assert.deepEqual(getItemGitHubRef(linkedPrItem), {
    kind: 'pull_request',
    number: 42,
    state: 'open',
    url: 'https://github.com/acme/widgets/pull/42',
    repoLabel: 'acme/widgets',
    labels: ['enhancement'],
    draft: true,
    mergeable: 'MERGEABLE',
    ciState: 'success',
  });
});

test('board-model preserves harness in search, resolution, and dispatch payload (M2 Caveat #2)', () => {
  const queuedCodex = makeSnapshot({
    id: 'q-codex',
    title: 'Refactor parser',
    notes: 'Use strict Zod schema',
    draftConfig: {
      prompt: 'Refactor parser carefully',
      environment: 'worktree',
      deviceId: 'remote-mac',
      worktreeMode: 'create',
      branchName: 'feat/parser',
      harness: 'codex',
      model: { provider: 'openai', modelId: 'gpt-5-codex' },
      thinkingLevel: 'xhigh',
      mode: 'plan',
      permission: 'workspace',
    },
  });
  const runningClaude = makeSnapshot({
    id: 'r-claude',
    title: 'Audit auth',
    column: 'in_progress',
    sessionId: 'sess-claude',
    session: {
      id: 'sess-claude',
      title: 'Audit auth',
      kind: 'orchestrator',
      parentSessionId: null,
      cwd: '/repo/a',
      sessionFile: null,
      harness: 'claude-code',
      model: null,
      modelOverride: null,
      thinkingLevel: null,
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    },
  });

  assert.equal(resolveItemHarness(queuedCodex), 'codex');
  assert.equal(resolveItemHarness(runningClaude), 'claude-code');
  assert.equal(resolveItemHarness(makeSnapshot()), null);

  const filteredClaude = projectTaskQueueColumns([queuedCodex, runningClaude], 'claude-code');
  assert.deepEqual(filteredClaude.active.map((i) => i.id), ['r-claude']);
  assert.equal(filteredClaude.queue.length, 0);

  const payload = buildBoardDispatchPayload(queuedCodex, {
    clientId: 'desktop-1',
    cwd: '/repo/a',
    projectId: '/repo/a',
  });
  assert.deepEqual(payload, {
    clientId: 'desktop-1',
    title: 'Refactor parser',
    cwd: '/repo/a',
    projectId: '/repo/a',
    prompt: 'Refactor parser carefully',
    environment: 'worktree',
    deviceId: 'remote-mac',
    harness: 'codex',
    model: { provider: 'openai', modelId: 'gpt-5-codex' },
    thinkingLevel: 'xhigh',
    worktreeMode: 'create',
    branchName: 'feat/parser',
    mode: 'plan',
    permission: 'workspace',
  });
});
