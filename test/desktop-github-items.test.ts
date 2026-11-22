import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  addGitHubItemComment,
  applyPullRequestAction,
  getGitHubIssue,
  getPullRequest,
  getPullRequestDiff,
  listGitHubInbox,
  replyToGitHubReviewComment,
  requestGitHubReviewers,
  setPullRequestReviewThreadResolved,
  submitPullRequestReview,
} from '../desktop/github-items.js';

const actor = { login: 'rita152', name: 'Rita', avatarUrl: 'https://avatars.example/rita.png' };
const timestamp = '2026-11-18T08:00:00Z';
const run = promisify(execFile);

test('GitHub inbox reads pull requests and issues, details, diffs, and writes only explicit actions', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-github-items-')));
  const previousPath = process.env.PATH;
  try {
    await run('git', ['init', '--quiet', root]);
    await run('git', ['-C', root, 'remote', 'add', 'origin', 'git@github.com:team/Echora.git']);
    const binaries = join(root, 'bin');
    await mkdir(binaries);
    const argumentsPath = join(root, 'arguments');
    const gh = join(binaries, 'gh');
    const prSummary = {
      number: 42, title: 'Code review', url: 'https://github.com/team/Echora/pull/42',
      state: 'OPEN', isDraft: false, author: actor, createdAt: timestamp, updatedAt: timestamp,
      headRefName: 'review', baseRefName: 'main', labels: [{ name: 'ui', color: '123456' }], comments: [],
    };
    const stackedSummary = {
      ...prSummary,
      number: 43,
      title: 'Stacked review',
      url: 'https://github.com/team/Echora/pull/43',
      headRefName: 'stacked',
      baseRefName: 'review',
      labels: [],
    };
    const issueSummary = {
      number: 7, title: 'Issue', url: 'https://github.com/team/Echora/issues/7',
      state: 'CLOSED', stateReason: 'NOT_PLANNED', author: actor, createdAt: timestamp, updatedAt: timestamp,
      closedAt: null, labels: [], assignees: [], comments: [],
    };
    const prDetail = {
      ...prSummary, body: 'Description', closedAt: null, additions: 12, deletions: 3,
      changedFiles: 1, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', assignees: [],
      reviews: [{ id: 1, author: actor, body: 'Looks good', submittedAt: timestamp,
        state: 'APPROVED', url: 'https://github.com/team/Echora/pull/42#review' }],
      reviewDecision: 'APPROVED',
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'Tests', status: 'COMPLETED',
        conclusion: 'SUCCESS', detailsUrl: 'https://github.com/checks/1' }],
      commits: [{ oid: 'abcdef123456', messageHeadline: 'Implement review', committedDate: timestamp,
        authors: [{ login: 'rita152', name: 'Rita' }] }],
      files: [{ path: 'src/review.ts', additions: 12, deletions: 3 }],
    };
    const issueDetail = { ...issueSummary, body: 'Issue body' };
    const files: Record<string, unknown> = {
      'pr-list.json': [prSummary, stackedSummary],
      'issue-list.json': [issueSummary],
      'pr.json': prDetail,
      'issue.json': issueDetail,
      'repo.json': { mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false },
      'review-threads.json': {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{
                  id: 'thread-1',
                  isResolved: false,
                  comments: {
                    nodes: [{
                      id: 'review-comment-1',
                      body: 'Move this check earlier.',
                      createdAt: timestamp,
                      updatedAt: null,
                      url: 'https://github.com/team/Echora/pull/42#discussion_r1',
                      path: 'src/review.ts',
                      line: 12,
                      author: actor,
                    }],
                  },
                }],
              },
            },
          },
        },
      },
    };
    for (const [name, value] of Object.entries(files)) {
      await writeFile(join(root, name), JSON.stringify(value));
    }
    await writeFile(join(root, 'diff.patch'), 'diff --git a/src/review.ts b/src/review.ts\n');
    await writeFile(gh, `#!/bin/sh
printf '%s\\n' "$@" >> '${argumentsPath}'
case "$1 $2" in
  'pr list') /bin/cat '${join(root, 'pr-list.json')}' ;;
  'issue list') /bin/cat '${join(root, 'issue-list.json')}' ;;
  'pr view') /bin/cat '${join(root, 'pr.json')}' ;;
  'issue view') /bin/cat '${join(root, 'issue.json')}' ;;
  'repo view') /bin/cat '${join(root, 'repo.json')}' ;;
  'pr diff') /bin/cat '${join(root, 'diff.patch')}' ;;
  'api user') printf '%s\\n' rita152 ;;
  'api graphql') /bin/cat '${join(root, 'review-threads.json')}' ;;
  'pr comment'|'issue comment') printf '%s\\n' ok ;;
  'pr merge'|'pr ready'|'pr close'|'pr reopen') printf '%s\\n' ok ;;
  'api --method') printf '%s\\n' '{}' ;;
  *) printf 'unexpected gh command\\n' >&2; exit 2 ;;
esac
`);
    await chmod(gh, 0o755);
    process.env.PATH = `${binaries}:${previousPath ?? ''}`;

    const list = await listGitHubInbox(root);
    assert.equal(list.status, 'ready');
    if (list.status !== 'ready') return;
    assert.equal(list.repository, 'team/Echora');
    assert.equal(list.viewer, 'rita152');
    assert.deepEqual(list.items.map(item => item.kind), ['pullRequest', 'pullRequest', 'issue']);
    assert.equal(list.items[0]?.kind, 'pullRequest');
    if (list.items[0]?.kind === 'pullRequest') {
      assert.equal(list.items[0].actor?.name, 'Rita');
      assert.equal(list.items[0].stack?.size, 2);
      assert.equal(list.items[0].stack?.position, 1);
    }
    const closedIssue = list.items.find(item => item.kind === 'issue');
    assert.equal(closedIssue?.kind === 'issue' && closedIssue.stateReason, 'NOT_PLANNED');

    const detail = await getPullRequest(root, 42);
    assert.equal(detail.title, 'Code review');
    assert.deepEqual(detail.mergeMethods, ['merge', 'squash']);
    assert.deepEqual(detail.checks.map(check => check.status), ['success']);
    assert.equal(detail.comments[0]?.kind, 'review');
    assert.equal(detail.comments.find(comment => comment.id === 'review-comment-1')?.path, 'src/review.ts');
    const inline = detail.comments.find(comment => comment.id === 'review-comment-1');
    assert.equal(inline?.threadId, 'thread-1');
    assert.equal(inline?.isResolved, false);
    assert.equal(detail.commentsIncomplete, false);
    assert.deepEqual(detail.stack?.entries.map(entry => entry.number), [42, 43]);
    assert.deepEqual(detail.commits.map(commit => commit.oid), ['abcdef123456']);

    assert.deepEqual(await getPullRequestDiff(root, 42), {
      repository: 'team/Echora',
      patch: 'diff --git a/src/review.ts b/src/review.ts\n',
      truncated: false,
    });
    const issue = await getGitHubIssue(root, 7);
    assert.equal(issue.body, 'Issue body');
    assert.equal(issue.stateReason, 'NOT_PLANNED');

    await applyPullRequestAction(root, 42, 'merge', 'squash');
    await addGitHubItemComment(root, 'issue', 7, 'A comment');
    await submitPullRequestReview(root, 42, 'REQUEST_CHANGES', 'Please address the review.');
    await replyToGitHubReviewComment(root, 42, 'review-comment-1', 'Updated.');
    await setPullRequestReviewThreadResolved(root, 'thread-1', true);
    await requestGitHubReviewers(root, 42, ['rita152', 'reviewer2']);
    const calls = (await readFile(argumentsPath, 'utf8')).trim().split('\n');
    assert.ok(calls.includes('--squash'));
    assert.ok(calls.includes('A comment'));
    assert.ok(calls.includes('event=REQUEST_CHANGES'));
    assert.ok(calls.includes('body=Please address the review.'));
    assert.ok(calls.includes('repos/team/Echora/pulls/42/comments/review-comment-1/replies'));
    assert.ok(calls.includes('threadId=thread-1'));
    assert.ok(calls.some(value => value.includes('resolveReviewThread')));
    assert.ok(calls.includes('reviewers[]=rita152'));
    assert.ok(calls.includes('reviewers[]=reviewer2'));
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test('GitHub inbox reports truncation when a state has more than 50 items', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-github-truncation-')));
  const previousPath = process.env.PATH;
  try {
    await run('git', ['init', '--quiet', root]);
    await run('git', ['-C', root, 'remote', 'add', 'origin', 'git@github.com:team/Echora.git']);
    const binaries = join(root, 'bin');
    await mkdir(binaries);
    const gh = join(binaries, 'gh');
    const pullRequests = Array.from({ length: 51 }, (_, index) => ({
      number: index + 1,
      title: `Pull request ${index + 1}`,
      url: `https://github.com/team/Echora/pull/${index + 1}`,
      state: 'OPEN',
      isDraft: false,
      author: actor,
      createdAt: timestamp,
      updatedAt: timestamp,
      headRefName: `branch-${index + 1}`,
      baseRefName: 'main',
      labels: [],
      comments: [],
    }));
    await writeFile(join(root, 'pr-open.json'), JSON.stringify(pullRequests));
    await writeFile(join(root, 'empty.json'), '[]');
    await writeFile(gh, `#!/bin/sh
case "$1 $2" in
  'pr list')
    if [ "$6" = open ]; then /bin/cat '${join(root, 'pr-open.json')}'; else /bin/cat '${join(root, 'empty.json')}'; fi ;;
  'issue list') /bin/cat '${join(root, 'empty.json')}' ;;
  'api user') printf '%s\\n' rita152 ;;
  *) printf 'unexpected gh command\\n' >&2; exit 2 ;;
esac
`);
    await chmod(gh, 0o755);
    process.env.PATH = `${binaries}:${previousPath ?? ''}`;

    const list = await listGitHubInbox(root);
    assert.equal(list.status, 'ready');
    if (list.status !== 'ready') return;
    assert.equal(list.items.length, 50);
    assert.deepEqual(list.truncated, ['Pull requests (open)']);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});
