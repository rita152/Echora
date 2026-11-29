import type {
  BoardAttentionReason,
  BoardColumn,
  BoardGitHubSource,
  BoardWorkerCounts,
  GitHubLifecycleItem,
  TaskSummary,
  WorktreeRecordStatus,
  WorktreeSummary,
  WorktreeSyncRecord,
} from './domain.js';

export interface BoardLifecycleInput {
  columnOverride: BoardColumn | null;
  sessionId: string | null;
  latestTask: Pick<TaskSummary, 'status' | 'finishedAt'> | null;
  workers: BoardWorkerCounts;
  worktree: Pick<WorktreeSummary, 'isMain' | 'dirtyFileCount' | 'ahead'> | null;
  worktreeStatus: WorktreeRecordStatus | null;
  githubLink: Pick<
    GitHubLifecycleItem,
    'prNumber' | 'prState' | 'prMergeable' | 'prReviewDecision' | 'checksSummary'
  > | null;
  githubSource?: Pick<BoardGitHubSource, 'kind' | 'state'> | null;
  latestSync: Pick<WorktreeSyncRecord, 'verifyStatus'> | null;
  reviewSeenAt: string | null;
}

export interface BoardLifecycleResult {
  column: BoardColumn;
  derivedColumn: BoardColumn;
  attentionReasons: BoardAttentionReason[];
}

export function deriveBoardLifecycle(input: BoardLifecycleInput): BoardLifecycleResult {
  const {
    columnOverride,
    sessionId,
    latestTask,
    workers,
    worktree,
    worktreeStatus,
    githubLink,
    githubSource,
    latestSync,
    reviewSeenAt,
  } = input;

  const attentionReasons: BoardAttentionReason[] = [];
  if (latestTask?.status === 'failed') attentionReasons.push('task_failed');
  if (latestTask?.status === 'interrupted') attentionReasons.push('task_interrupted');
  if (githubLink?.prMergeable === 'CONFLICTING') attentionReasons.push('pr_conflict');
  if ((githubLink?.checksSummary?.failure ?? 0) > 0) attentionReasons.push('ci_failed');
  if (githubLink?.prReviewDecision === 'CHANGES_REQUESTED') attentionReasons.push('changes_requested');
  if (latestSync?.verifyStatus === 'failed' || latestSync?.verifyStatus === 'timed_out') {
    attentionReasons.push('verify_failed');
  }

  const hasBlockingAttention = attentionReasons.length > 0;

  const isRunning =
    latestTask?.status === 'queued'
    || latestTask?.status === 'running'
    || workers.running > 0;

  const hasIsolatedWorktree = worktree !== null && !worktree.isMain;
  const hasDirtyIsolatedWorktree = hasIsolatedWorktree && worktree.dirtyFileCount > 0;
  const hasAheadIsolatedWorktree =
    hasIsolatedWorktree
    && worktree.ahead > 0
    && worktreeStatus !== 'merged'
    && worktreeStatus !== 'removed';
  const hasOpenPr = githubLink?.prNumber != null && githubLink.prState === 'OPEN';
  const isUnseenCompletedTask =
    latestTask?.status === 'completed'
    && (!reviewSeenAt || (latestTask.finishedAt != null && reviewSeenAt < latestTask.finishedAt));
  if (isUnseenCompletedTask && !isRunning) {
    attentionReasons.push('unseen_review');
  }

  let derivedColumn: BoardColumn;
  if (isRunning) {
    derivedColumn = 'in_progress';
  } else if (hasBlockingAttention) {
    derivedColumn = 'needs_attention';
  } else if (
    !sessionId
    && !hasDirtyIsolatedWorktree
    && !hasAheadIsolatedWorktree
    && githubLink?.prNumber == null
  ) {
    derivedColumn =
      githubSource?.state === 'closed' || githubSource?.state === 'merged'
        ? 'done'
        : 'draft';
  } else if (
    ((githubLink?.prState === 'MERGED' || githubLink?.prState === 'CLOSED') && !hasDirtyIsolatedWorktree)
    || (worktreeStatus === 'merged' && !hasDirtyIsolatedWorktree && githubLink?.prState !== 'OPEN')
  ) {
    derivedColumn = 'done';
  } else if (
    hasDirtyIsolatedWorktree
    || hasAheadIsolatedWorktree
    || hasOpenPr
    || isUnseenCompletedTask
  ) {
    derivedColumn = 'in_review';
  } else if (latestTask?.status === 'completed' || latestTask?.status === 'aborted') {
    derivedColumn = 'done';
  } else {
    derivedColumn = 'draft';
  }

  return {
    column: columnOverride ?? derivedColumn,
    derivedColumn,
    attentionReasons,
  };
}
