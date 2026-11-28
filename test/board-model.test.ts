import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardItemSnapshot, WorktreeSummary } from '../desktop/contracts.js';
import type { SidebarProject } from '../renderer/sidebar-state.js';
import {
  deriveBoardLifecycle,
  filterBoardItems,
  projectBoardColumns,
  resolveItemProjectId,
  sortBoardItemsForColumn,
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

test('filterBoardItems, projectBoardColumns, sortBoardItemsForColumn, and summarizeBoardCounts work consistently', () => {
  const projects = [makeProject('/repo/a', 'Alpha')];
  const items: BoardItemSnapshot[] = [
    makeSnapshot({ id: 'draft-2', projectId: '/repo/a', column: 'draft', sortOrder: 20, title: 'Second draft' }),
    makeSnapshot({ id: 'draft-1', projectId: '/repo/a', column: 'draft', sortOrder: 10, pinned: true, title: 'Pinned first' }),
    makeSnapshot({ id: 'attn-1', projectId: '/repo/a', column: 'needs_attention', priority: 'urgent', title: 'Fix CI' }),
    makeSnapshot({ id: 'rev-1', projectId: '/repo/a', column: 'in_review', title: 'Review PR #42' }),
    makeSnapshot({ id: 'done-1', projectId: '/repo/a', column: 'done', completedAt: '2026-11-28T05:00:00.000Z', title: 'Shipped' }),
  ];

  const sortedDrafts = sortBoardItemsForColumn(items.filter(i => i.column === 'draft'), 'draft');
  assert.deepEqual(sortedDrafts.map(i => i.id), ['draft-1', 'draft-2']);

  const attentionCols = projectBoardColumns(items, 'attention');
  assert.equal(attentionCols.length, 5);
  assert.equal(attentionCols.find(c => c.id === 'needs_attention')?.items.length, 1);
  assert.equal(attentionCols.find(c => c.id === 'in_review')?.items.length, 1);

  const classicCols = projectBoardColumns(items, 'classic');
  assert.equal(classicCols.length, 3);
  assert.equal(classicCols.find(c => c.id === 'in_progress')?.items.length, 2);

  const filtered = filterBoardItems(items, {
    projectId: '/repo/a',
    deviceId: 'all',
    quickFilter: 'needs_you',
    needsReviewOnly: false,
    searchQuery: 'CI',
    projects,
  });
  assert.deepEqual(filtered.map(i => i.id), ['attn-1']);

  const counts = summarizeBoardCounts(items, projects, [], [], []);
  assert.equal(counts.total, 5);
  assert.equal(counts.needsYou, 2);
  assert.equal(counts.byProject.get('/repo/a')?.attention, 2);
});
