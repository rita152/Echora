import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BoardItemRecord,
  BoardItemSnapshot,
  CheckoutPullRequestWorktreeResult,
  CreatePullRequestResult,
  GitHubInboxItem,
  GitHubIssueDetail,
  GitHubLifecycleItem,
  PullRequestAction,
  PullRequestDetail,
  PullRequestDiff,
  PullRequestReviewEvent,
  WorktreeCommitResult,
  WorktreeDiffResult,
  WorktreeDiffScope,
  WorktreeRefsSnapshot,
  WorktreeSummary,
} from '../../../desktop/contracts.js';
import { AssistantMarkdown } from '../../AssistantMarkdown.js';
import { lifecycleStageLabel } from '../../ChatEnvironmentBar.js';
import { UnifiedDiffViewer } from '../../components/diff/UnifiedDiffViewer.js';
import { GitHubAccountPanel } from '../../GitHubAccountPanel.js';
import { useFocusRefresh } from '../../focus.js';
import { Icon } from '../../Icon.js';
import type { SidebarProject } from '../../sidebar-state.js';
import { changedFiles } from '../../workspace-diff.js';
import {
  formatBoardRelativeTime,
  resolveItemProjectId,
  type BoardInspectorTab,
  type BoardLens,
  type BoardRouteTarget,
  type CodeReviewChatHandoff,
} from '../board-model.js';
import { MergeAndCleanupDialog } from '../modals/MergeAndCleanupDialog.js';

type ReviewSelection =
  | { source: 'local'; item: BoardItemSnapshot }
  | { source: 'github'; projectPath: string; kind: 'issue' | 'pullRequest'; number: number };

type LoadedInboxItem = GitHubInboxItem & {
  projectPath: string;
  projectName: string;
};

type KindFilter = 'all' | 'pullRequest' | 'issue';
type StateFilter = 'open' | 'closed' | 'all';
type InvolvementFilter = 'everything' | 'authored' | 'assigned' | 'reviewRequested' | 'mentioned';
type DetailTab = 'summary' | 'changes' | 'timeline';

function inboxAuthorLogin(entry: LoadedInboxItem): string {
  if (typeof entry.author === 'string') return entry.author;
  return entry.author?.login ?? ('actor' in entry ? entry.actor?.login : undefined) ?? 'ghost';
}

export function CodeReviewView({
  items,
  worktrees,
  projects,
  activeProjectId,
  requestedReviewTarget,
  onClearRequestedReview,
  onRefreshBoard,
  onOpenSession,
  onOpenChatDraft,
  onInspectBoardItem,
  onOpenLens,
  onNotify,
}: {
  items: readonly BoardItemSnapshot[];
  worktrees: readonly WorktreeSummary[];
  projects: readonly SidebarProject[];
  activeProjectId: string | null;
  requestedReviewTarget: BoardRouteTarget['reviewTarget'];
  onClearRequestedReview(): void;
  onRefreshBoard(): Promise<void>;
  onOpenSession(sessionId: string): void;
  onOpenChatDraft(draft: CodeReviewChatHandoff | { projectId: string | null; title: string; text: string; images: [] }): Promise<void>;
  onInspectBoardItem(itemId: string, tab?: BoardInspectorTab): void;
  onOpenLens(lens: BoardLens, opts?: { worktreePath?: string }): void;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const sourceProjects = useMemo(() => {
    const withGit = projects.filter(p => p.hasSources);
    if (activeProjectId) return withGit.filter(p => p.id === activeProjectId);
    return withGit;
  }, [activeProjectId, projects]);

  const [inboxItems, setInboxItems] = useState<LoadedInboxItem[]>([]);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [autoRefreshSeconds, setAutoRefreshSeconds] = useState(30);

  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [stateFilter, setStateFilter] = useState<StateFilter>('open');
  const [involvementFilter, setInvolvementFilter] = useState<InvolvementFilter>('everything');
  const [query, setQuery] = useState('');
  const [pageSize, setPageSize] = useState(25);
  const [accountsOpen, setAccountsOpen] = useState(false);

  const [selection, setSelection] = useState<ReviewSelection | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>('summary');

  // Local worktree review state
  const [localScope, setLocalScope] = useState<WorktreeDiffScope>('uncommitted');
  const [localDiff, setLocalDiff] = useState<WorktreeDiffResult | null>(null);
  const [localDiffLoading, setLocalDiffLoading] = useState(false);
  const [localDiffError, setLocalDiffError] = useState<string | null>(null);
  const [localSelectedFiles, setLocalSelectedFiles] = useState<Set<string>>(() => new Set());
  const [localCommitMsg, setLocalCommitMsg] = useState('');
  const [localPrOpen, setLocalPrOpen] = useState(false);
  const [localPrTitle, setLocalPrTitle] = useState('');
  const [localPrBase, setLocalPrBase] = useState('main');
  const [localRefs, setLocalRefs] = useState<WorktreeRefsSnapshot | null>(null);

  // GitHub item detail state
  const [ghDetail, setGhDetail] = useState<PullRequestDetail | GitHubIssueDetail | null>(null);
  const [ghDetailLoading, setGhDetailLoading] = useState(false);
  const [ghDetailError, setGhDetailError] = useState<string | null>(null);
  const [ghDiff, setGhDiff] = useState<PullRequestDiff | null>(null);
  const [ghDiffLoading, setGhDiffLoading] = useState(false);
  const [repoLinks, setRepoLinks] = useState<GitHubLifecycleItem[]>([]);

  // Review & Comment actions state
  const [newComment, setNewComment] = useState('');
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewEvent, setReviewEvent] = useState<PullRequestReviewEvent>('COMMENT');
  const [reviewBody, setReviewBody] = useState('');
  const [reviewerInput, setReviewerInput] = useState('');
  const [sidePrompt, setSidePrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [mergeDialogItem, setMergeDialogItem] = useState<{ item?: BoardItemSnapshot | null; prNumber?: number | null; repoPath: string; worktreePath?: string | null; headBranch?: string | null; baseBranch?: string | null; deviceId?: string } | null>(null);

  // Section A: Local pending review items (board items in `in_review` or local dirty worktrees)
  const localReviewItems = useMemo(() => {
    const list: BoardItemSnapshot[] = [];
    const coveredPaths = new Set<string>();
    for (const item of items) {
      if (item.archived) continue;
      if (activeProjectId && resolveItemProjectId(item, projects) !== activeProjectId) continue;
      const isLocalReview =
        item.column === 'in_review'
        || Boolean(item.worktree && !item.worktree.isMain && (item.worktree.dirtyFileCount > 0 || item.worktree.ahead > 0));
      if (isLocalReview) {
        list.push(item);
        if (item.worktree?.path) coveredPaths.add(item.worktree.path);
      }
    }
    // Also surface dirty isolated worktrees even if not yet linked to a card snapshot
    for (const wt of worktrees) {
      if (wt.isMain || coveredPaths.has(wt.path)) continue;
      if (wt.dirtyFileCount === 0 && wt.ahead === 0) continue;
      if (activeProjectId && wt.projectId !== activeProjectId && !projects.some(p => p.id === activeProjectId && p.path === wt.repoRoot)) {
        continue;
      }
      list.push({
        id: `worktree:${wt.id}`,
        projectId: wt.projectId,
        title: wt.title || wt.branch || wt.repoLabel,
        notes: '',
        columnOverride: null,
        sortOrder: 0,
        priority: 'none',
        dueDate: null,
        goal: null,
        pinned: false,
        archived: false,
        sessionId: wt.sessions[0]?.sessionId ?? null,
        worktreeId: wt.id,
        githubLinkId: null,
        scheduleId: null,
        draftConfig: null,
        reviewSeenAt: null,
        completedAt: null,
        createdAt: wt.createdAt ?? '',
        updatedAt: wt.updatedAt ?? '',
        column: 'in_review',
        derivedColumn: 'in_review',
        attentionReasons: [],
        session: null,
        latestTask: null,
        workers: { total: 0, running: 0, completed: 0, failed: 0 },
        worktree: wt,
        worktreeStatus: 'active',
        githubLink: null,
        latestSync: null,
        scheduleTitle: null,
        synthetic: true,
      });
    }
    return list;
  }, [activeProjectId, items, projects, worktrees]);

  const loadInbox = useCallback(async () => {
    if (sourceProjects.length === 0 || !window.echora?.listGitHubInbox) {
      setInboxItems([]);
      return;
    }
    setInboxLoading(true);
    setInboxError(null);
    try {
      const settled = await Promise.allSettled(
        sourceProjects.map(async proj => ({
          project: proj,
          data: await window.echora.listGitHubInbox(proj.path),
        })),
      );
      const merged = new Map<string, LoadedInboxItem>();
      const errors: string[] = [];

      for (const res of settled) {
        if (res.status === 'rejected') {
          errors.push(String(res.reason));
          continue;
        }
        const { project, data } = res.value;
        if (data.status !== 'ready') continue;
        for (const entry of data.items) {
          const key = `${entry.repository}:${entry.kind}:${entry.number}`;
          if (!merged.has(key)) {
            merged.set(key, {
              ...entry,
              projectPath: project.path,
              projectName: project.name,
            });
          }
        }
      }
      setInboxItems([...merged.values()]);
      if (errors.length > 0 && merged.size === 0) {
        setInboxError(errors.join('; '));
      }
    } finally {
      setInboxLoading(false);
    }
  }, [sourceProjects]);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  useEffect(() => {
    let active = true;
    void window.echora.request<{ autoRefreshSeconds: number }>('GET', '/github/accounts')
      .then(snapshot => {
        if (active) setAutoRefreshSeconds(snapshot.autoRefreshSeconds);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  useFocusRefresh(() => {
    void loadInbox();
  }, autoRefreshSeconds > 0 ? autoRefreshSeconds * 1000 : 0);

  useEffect(() => {
    if (!requestedReviewTarget) return;
    setSelection({
      source: 'github',
      projectPath: requestedReviewTarget.cwd,
      kind: requestedReviewTarget.kind,
      number: requestedReviewTarget.number,
    });
    setDetailTab('summary');
    onClearRequestedReview();
  }, [onClearRequestedReview, requestedReviewTarget]);

  const filteredInbox = useMemo(() => {
    const q = query.trim().toLowerCase();
    return inboxItems.filter(entry => {
      if (kindFilter !== 'all' && entry.kind !== kindFilter) return false;
      if (stateFilter === 'open' && entry.state !== 'OPEN') return false;
      if (stateFilter === 'closed' && entry.state === 'OPEN') return false;
      if (involvementFilter === 'authored' && !entry.viewerAuthored) return false;
      if (involvementFilter === 'assigned' && !entry.viewerAssigned) return false;
      if (involvementFilter === 'reviewRequested' && !entry.viewerReviewRequested) return false;
      if (involvementFilter === 'mentioned' && !entry.viewerInvolved) return false;
      if (q) {
        const hay = [`#${entry.number}`, entry.title, entry.repository, inboxAuthorLogin(entry)].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [inboxItems, involvementFilter, kindFilter, query, stateFilter]);

  // Default initial selection if nothing selected
  useEffect(() => {
    if (selection) return;
    if (localReviewItems[0]) {
      setSelection({ source: 'local', item: localReviewItems[0] });
    } else if (filteredInbox[0]) {
      setSelection({
        source: 'github',
        projectPath: filteredInbox[0].projectPath,
        kind: filteredInbox[0].kind,
        number: filteredInbox[0].number,
      });
    }
  }, [filteredInbox, localReviewItems, selection]);

  // Load Local Review Diff & Refs
  const localItem = selection?.source === 'local'
    ? (items.find(i => i.id === selection.item.id) ?? selection.item)
    : null;
  const localCwd = localItem?.worktree?.path ?? localItem?.session?.cwd ?? '';
  const localWorktreePath = localItem?.worktree?.path ?? null;
  const localSessionId = localItem?.sessionId ?? null;
  const localDeviceId = localItem?.worktree?.device.id === 'local' ? undefined : localItem?.worktree?.device.id;

  const loadLocalDiff = useCallback(async () => {
    if ((!localWorktreePath && !localSessionId) || !localCwd || !window.echora?.request) {
      setLocalDiff(null);
      return;
    }
    setLocalDiffLoading(true);
    setLocalDiffError(null);
    try {
      if (localWorktreePath) {
        const res = await window.echora.request<WorktreeDiffResult>(
          'GET',
          `/worktrees/diff?${new URLSearchParams({ path: localWorktreePath, scope: localScope })}`,
          undefined,
          localDeviceId,
        );
        setLocalDiff(res);
      } else if (localSessionId) {
        const wsScope = localScope === 'staged' || localScope === 'unstaged' ? localScope : 'uncommitted';
        const res = await window.echora.request<{ diff: string }>(
          'GET',
          `/sessions/${encodeURIComponent(localSessionId)}/workspace/diff?scope=${wsScope}`,
        );
        setLocalDiff({ path: localCwd, scope: localScope, baseRef: 'HEAD', branch: null, changes: [], diff: res.diff });
      }
    } catch (cause) {
      setLocalDiffError(String(cause));
    } finally {
      setLocalDiffLoading(false);
    }
  }, [localCwd, localDeviceId, localScope, localSessionId, localWorktreePath]);

  useEffect(() => {
    if (selection?.source !== 'local') return;
    setLocalSelectedFiles(new Set());
    setLocalPrTitle(localItem?.title ?? '');
    setLocalPrOpen(false);
    setLocalCommitMsg('');
    if (localCwd && window.echora?.request) {
      void window.echora.request<WorktreeRefsSnapshot>(
        'GET',
        `/worktrees/refs?${new URLSearchParams({ cwd: localCwd })}`,
        undefined,
        localDeviceId,
      ).then(r => {
        setLocalRefs(r);
        if (r.branches.some(b => b.name === 'main')) setLocalPrBase('main');
        else if (r.branches.some(b => b.name === 'master')) setLocalPrBase('master');
        else if (r.branches[0]?.name) setLocalPrBase(r.branches[0].name);
      }).catch(() => {});
    }
  }, [localCwd, localDeviceId, localItem?.id, localItem?.title, selection?.source]);

  useEffect(() => {
    if (selection?.source === 'local') void loadLocalDiff();
  }, [loadLocalDiff, selection?.source]);

  // Load GitHub Detail & Diff
  const loadGitHubDetail = useCallback(async () => {
    if (selection?.source !== 'github') return;
    setGhDetailLoading(true);
    setGhDetailError(null);
    try {
      const [detail, links] = await Promise.all([
        selection.kind === 'pullRequest'
          ? window.echora.getPullRequest(selection.projectPath, selection.number)
          : window.echora.getGitHubIssue(selection.projectPath, selection.number),
        window.echora.request<GitHubLifecycleItem[]>(
          'GET',
          `/github/links?${new URLSearchParams({ cwd: selection.projectPath })}`,
        ).catch(() => []),
      ]);
      setGhDetail(detail);
      setRepoLinks(links);
      if (detail.kind === 'pullRequest') {
        setGhDiffLoading(true);
        window.echora.getPullRequestDiff(selection.projectPath, detail.number)
          .then(setGhDiff)
          .catch(() => setGhDiff(null))
          .finally(() => setGhDiffLoading(false));
      } else {
        setGhDiff(null);
      }
    } catch (cause) {
      setGhDetailError(String(cause));
    } finally {
      setGhDetailLoading(false);
    }
  }, [selection]);

  useEffect(() => {
    void loadGitHubDetail();
  }, [loadGitHubDetail]);

  const matchedBoardItemForGh = useMemo(() => {
    if (selection?.source !== 'github') return null;
    const repository = ghDetail?.repository.toLowerCase();
    return items.find(item => {
      const link = item.githubLink;
      if (!link) return false;
      if (repository && link.repository.toLowerCase() !== repository) return false;
      return selection.kind === 'pullRequest'
        ? link.prNumber === selection.number
        : link.issueNumber === selection.number;
    }) ?? null;
  }, [ghDetail?.repository, items, selection]);

  const linkedWorktreeForGh = useMemo(() => {
    if (matchedBoardItemForGh?.worktree) return matchedBoardItemForGh.worktree;
    if (selection?.source === 'github' && ghDetail?.kind === 'pullRequest') {
      return worktrees.find(w => (
        (w.repoRoot === selection.projectPath || w.path === selection.projectPath)
        && (w.branch === ghDetail.headRefName || w.branch === `echora/pr-${ghDetail.number}`)
      )) ?? null;
    }
    return null;
  }, [ghDetail, matchedBoardItemForGh, selection, worktrees]);

  async function handleCheckoutPrWorktree() {
    if (selection?.source !== 'github' || selection.kind !== 'pullRequest') return;
    setBusy(true);
    try {
      const res = await window.echora.request<CheckoutPullRequestWorktreeResult>(
        'POST',
        '/github/pull-request/checkout-worktree',
        {
          repoPath: selection.projectPath,
          number: selection.number,
          projectId: projects.find(p => p.path === selection.projectPath)?.id ?? null,
        },
      );
      onNotify(`已检出 PR #${selection.number} 到工作树 ${res.worktree.branch ?? res.worktree.path}`);
      await onRefreshBoard();
      onOpenLens('worktrees', { worktreePath: res.worktree.path });
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddGhToBoard() {
    if (selection?.source !== 'github' || !ghDetail) return;
    setBusy(true);
    try {
      const created = await window.echora.request<BoardItemRecord>('POST', '/board/items', {
        projectId: projects.find(p => p.path === selection.projectPath)?.id ?? null,
        title: `${selection.kind === 'pullRequest' ? 'PR' : 'Issue'} #${selection.number}: ${ghDetail.title}`,
        notes: ghDetail.url,
        githubImport: {
          cwd: selection.projectPath,
          kind: selection.kind,
          number: selection.number,
        },
      });
      onNotify(`已加入看板：#${selection.number}`);
      await onRefreshBoard();
      onInspectBoardItem(created.id, 'overview');
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handlePostComment() {
    if (selection?.source !== 'github' || !newComment.trim()) return;
    setBusy(true);
    try {
      await window.echora.addGitHubItemComment(selection.projectPath, selection.kind, selection.number, newComment.trim());
      setNewComment('');
      onNotify('评论已发布');
      await loadGitHubDetail();
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitReview() {
    if (selection?.source !== 'github' || selection.kind !== 'pullRequest') return;
    if (reviewEvent !== 'APPROVE' && !reviewBody.trim()) {
      onNotify('Request Changes 或 Comment 需要填写意见正文。', 'error');
      return;
    }
    setBusy(true);
    try {
      await window.echora.submitPullRequestReview(selection.projectPath, selection.number, reviewEvent, reviewBody.trim() || undefined);
      setReviewOpen(false);
      setReviewBody('');
      onNotify('审查意见已提交');
      await Promise.all([loadGitHubDetail(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handlePrAction(action: PullRequestAction) {
    if (selection?.source !== 'github' || selection.kind !== 'pullRequest') return;
    setBusy(true);
    try {
      await window.echora.applyPullRequestAction(selection.projectPath, selection.number, action);
      onNotify(`PR #${selection.number} 操作完成 (${action})`);
      await Promise.all([loadGitHubDetail(), loadInbox(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestReviewers() {
    if (selection?.source !== 'github' || selection.kind !== 'pullRequest' || !reviewerInput.trim()) return;
    const logins = reviewerInput.split(/[\s,]+/).map(s => s.trim().replace(/^@/, '')).filter(Boolean);
    if (!logins.length) return;
    setBusy(true);
    try {
      await window.echora.requestGitHubReviewers(selection.projectPath, selection.number, logins);
      setReviewerInput('');
      onNotify(`已邀请审阅者：${logins.join(', ')}`);
      await loadGitHubDetail();
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleLocalCommit(selectedOnly: boolean) {
    if (!localCwd || !localCommitMsg.trim()) return;
    const changedPaths = changedFiles(localDiff?.diff ?? '').map(file => file.path);
    const files = selectedOnly ? [...localSelectedFiles].filter(path => changedPaths.includes(path)) : undefined;
    if (selectedOnly && (!files || files.length === 0)) {
      onNotify('请先勾选要提交的文件。', 'error');
      return;
    }
    setBusy(true);
    try {
      const res = await window.echora.request<WorktreeCommitResult>(
        'POST',
        '/worktrees/commit',
        { path: localCwd, message: localCommitMsg.trim(), ...(files ? { files } : { stageAll: true }) },
        localDeviceId,
      );
      setLocalCommitMsg('');
      setLocalSelectedFiles(new Set());
      onNotify(`已提交 ${res.committedFiles} 个文件`);
      await Promise.all([loadLocalDiff(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleLocalCreatePr() {
    if (!localItem || !localCwd || !localPrTitle.trim() || !localPrBase.trim()) return;
    setBusy(true);
    try {
      const res = await window.echora.request<CreatePullRequestResult>(
        'POST',
        '/github/pull-requests',
        {
          cwd: localCwd,
          title: localPrTitle.trim(),
          base: localPrBase.trim(),
          ...(localItem.worktree?.branch ? { head: localItem.worktree.branch } : {}),
          push: true,
          sessionId: localItem.sessionId,
          worktreeId: localItem.worktreeId,
          boardItemId: localItem.id.startsWith('worktree:') ? null : localItem.id,
          projectId: localItem.projectId,
        },
        localDeviceId,
      );
      setLocalPrOpen(false);
      onNotify(`已推送分支并创建 PR #${res.pullRequest.number}`);
      await Promise.all([loadInbox(), onRefreshBoard()]);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  const prDetail = ghDetail?.kind === 'pullRequest' ? ghDetail : null;
  const reviewProjectPath = selection?.source === 'github' ? selection.projectPath : null;
  const reviewNumber = prDetail?.number ?? null;
  const reviewComments = useMemo(
    () => prDetail?.comments.filter(comment => comment.kind === 'review') ?? [],
    [prDetail?.comments],
  );
  const handleReplyThread = useCallback(async (commentId: string, body: string) => {
    if (!reviewProjectPath || reviewNumber === null) return;
    await window.echora.replyToGitHubReviewComment(reviewProjectPath, reviewNumber, commentId, body);
    await loadGitHubDetail();
  }, [loadGitHubDetail, reviewNumber, reviewProjectPath]);
  const handleToggleThreadResolved = useCallback(async (threadId: string, resolved: boolean) => {
    if (!reviewProjectPath || reviewNumber === null) return;
    await window.echora.setPullRequestReviewThreadResolved(reviewProjectPath, threadId, resolved);
    await loadGitHubDetail();
  }, [loadGitHubDetail, reviewNumber, reviewProjectPath]);

  function buildHandoffPayload(text: string): CodeReviewChatHandoff | null {
    if (!ghDetail || selection?.source !== 'github') return null;
    const proj = projects.find(p => p.path === selection.projectPath) ?? null;
    const noun = ghDetail.kind === 'issue' ? 'Issue' : 'PR';
    return {
      projectId: proj?.id ?? null,
      projectPath: selection.projectPath,
      repository: ghDetail.repository,
      title: `Review ${noun} #${ghDetail.number}`,
      text,
      ...(ghDetail.kind === 'issue'
        ? { issue: { number: ghDetail.number, title: ghDetail.title, url: ghDetail.url } }
        : {
            pullRequest: {
              number: ghDetail.number,
              title: ghDetail.title,
              url: ghDetail.url,
              headRefName: ghDetail.headRefName,
              baseRefName: ghDetail.baseRefName,
            },
          }),
    };
  }

  return (
    <div className="board-content">
      <div className="board-filterbar">
        <label className="board-search-input-wrap">
          <Icon name="search" size={13} />
          <input
            type="search"
            aria-label="搜索审查条目"
            placeholder="搜索 PR / Issue 标题、编号、作者…"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </label>
        <div className="board-segmented" role="radiogroup" aria-label="类型过滤">
          {([['all', '全部'], ['pullRequest', 'PR'], ['issue', 'Issue']] as const).map(([val, label]) => (
            <button key={val} type="button" role="radio" aria-checked={kindFilter === val} className={kindFilter === val ? 'selected' : ''} onClick={() => setKindFilter(val)}>
              {label}
            </button>
          ))}
        </div>
        <select
          aria-label="PR 状态"
          value={stateFilter}
          onChange={e => setStateFilter(e.target.value as StateFilter)}
          style={{ height: 28, padding: '0 8px', borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }}
        >
          <option value="open">开启中 (Open)</option>
          <option value="closed">已关闭 / 合并</option>
          <option value="all">全部状态</option>
        </select>
        <select
          aria-label="参与角色过滤"
          value={involvementFilter}
          onChange={e => setInvolvementFilter(e.target.value as InvolvementFilter)}
          style={{ height: 28, padding: '0 8px', borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }}
        >
          <option value="everything">全部关联</option>
          <option value="reviewRequested">待我审阅</option>
          <option value="authored">我发起的</option>
          <option value="assigned">指派给我的</option>
          <option value="mentioned">提及我的</option>
        </select>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <button type="button" className="board-secondary-btn" onClick={() => setAccountsOpen(true)}>
            GitHub 凭据
          </button>
          <button type="button" className="board-secondary-btn" disabled={inboxLoading} onClick={() => void loadInbox()}>
            <Icon name="settings-refresh" size={13} />
            <span>刷新收件箱</span>
          </button>
        </div>
      </div>

      <div className="board-split-view">
        <div className="board-split-list" role="list" aria-label="代码审查条目列表">
          <div style={{ padding: '8px 12px', fontSize: 11, fontWeight: 600, color: 'var(--board-muted)', background: 'var(--ref-sidebar-surface)', borderBottom: '1px solid var(--board-border)' }}>
            Section A · 本地待审查与未推送分支 ({localReviewItems.length})
          </div>
          {localReviewItems.length === 0 ? (
            <div style={{ padding: '10px 14px', fontSize: 12, color: 'var(--board-muted)' }}>暂无本地待审查的工作树变更。</div>
          ) : localReviewItems.map(item => {
            const active = selection?.source === 'local' && selection.item.id === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className={`board-split-row ${active ? 'active' : ''}`}
                onClick={() => setSelection({ source: 'local', item })}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="board-pill tone-review">本地</span>
                  <strong style={{ fontSize: 12, flex: 1 }} className="truncate">{item.title}</strong>
                </div>
                <div style={{ fontSize: 11, color: 'var(--board-muted)', display: 'flex', gap: 6 }}>
                  <span>{item.worktree?.branch ?? '工作区'}</span>
                  {item.worktree?.dirtyFileCount ? <span>· {item.worktree.dirtyFileCount} 改动</span> : null}
                  {item.worktree?.ahead ? <span>· ↑{item.worktree.ahead}</span> : null}
                </div>
              </button>
            );
          })}

          <div style={{ padding: '8px 12px', fontSize: 11, fontWeight: 600, color: 'var(--board-muted)', background: 'var(--ref-sidebar-surface)', borderTop: '1px solid var(--board-border)', borderBottom: '1px solid var(--board-border)' }}>
            Section B · GitHub 审查收件箱 ({filteredInbox.length})
          </div>
          {inboxError ? (
            <div style={{ padding: 12, fontSize: 12, color: 'var(--board-red)' }}>{inboxError}</div>
          ) : inboxLoading && inboxItems.length === 0 ? (
            <div style={{ padding: 14, fontSize: 12, color: 'var(--board-muted)' }}>加载 GitHub 收件箱…</div>
          ) : filteredInbox.length === 0 ? (
            <div style={{ padding: 14, fontSize: 12, color: 'var(--board-muted)' }}>暂无匹配的 GitHub Issue / PR。</div>
          ) : (
            <>
              {filteredInbox.slice(0, pageSize).map(entry => {
                const active = selection?.source === 'github'
                  && selection.projectPath === entry.projectPath
                  && selection.kind === entry.kind
                  && selection.number === entry.number;
                return (
                  <button
                    key={`${entry.repository}:${entry.kind}:${entry.number}`}
                    type="button"
                    role="listitem"
                    className={`board-split-row ${active ? 'active' : ''}`}
                    onClick={() => {
                      setSelection({
                        source: 'github',
                        projectPath: entry.projectPath,
                        kind: entry.kind,
                        number: entry.number,
                      });
                      setDetailTab('summary');
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className={`board-pill ${entry.state === 'OPEN' ? 'tone-review' : ''}`}>
                        {entry.kind === 'pullRequest' ? `PR #${entry.number}` : `#${entry.number}`}
                      </span>
                      <strong style={{ fontSize: 12, flex: 1 }} className="truncate">{entry.title}</strong>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--board-muted)', display: 'flex', gap: 6 }}>
                      <span>{entry.projectName}</span>
                      <span>· @{inboxAuthorLogin(entry)}</span>
                      <span>· {formatBoardRelativeTime(entry.updatedAt)}</span>
                    </div>
                  </button>
                );
              })}
              {filteredInbox.length > pageSize ? (
                <button type="button" className="board-secondary-btn" style={{ margin: 10 }} onClick={() => setPageSize(s => s + 25)}>
                  加载更多 ({filteredInbox.length - pageSize} 项)
                </button>
              ) : null}
            </>
          )}
        </div>

        <div className="board-split-detail">
          {!selection ? (
            <div className="board-placeholder-lens">
              <Icon name="pull-request" size={24} />
              <div>选择左侧本地变更或 GitHub PR 开始审查</div>
            </div>
          ) : selection.source === 'local' && localItem ? (
            <>
              <header style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 16 }}>{localItem.title}</h2>
                  <div style={{ fontSize: 12, color: 'var(--board-muted)', marginTop: 2 }}>
                    {localItem.worktree?.branch ?? '工作区'} · {localCwd}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {!localItem.id.startsWith('worktree:') ? (
                    <>
                      <button type="button" className="board-secondary-btn" onClick={() => onInspectBoardItem(localItem.id, 'changes')}>
                        看板检查器
                      </button>
                      <button
                        type="button"
                        className="board-secondary-btn"
                        onClick={() => void window.echora.request('PATCH', `/board/items/${encodeURIComponent(localItem.id)}`, { markReviewed: true }).then(() => {
                          onNotify('已标记为已审阅');
                          return onRefreshBoard();
                        })}
                      >
                        标记已审阅
                      </button>
                    </>
                  ) : null}
                  {localItem.sessionId ? (
                    <button type="button" className="board-secondary-btn" onClick={() => onOpenSession(localItem.sessionId!)}>
                      打开对话
                    </button>
                  ) : null}
                  {localItem.worktree && !localItem.worktree.isMain ? (
                    <>
                      <button type="button" className="board-secondary-btn" onClick={() => setLocalPrOpen(v => !v)}>
                        {localPrOpen ? '取消创建 PR' : '一键创建 PR'}
                      </button>
                      <button
                        type="button"
                        className="board-primary-btn"
                        onClick={() => setMergeDialogItem({
                          item: localItem.id.startsWith('worktree:') ? null : localItem,
                          worktreePath: localItem.worktree!.path,
                          repoPath: localItem.worktree!.repoRoot,
                          headBranch: localItem.worktree!.branch,
                          deviceId: localItem.worktree!.device.id === 'local' ? undefined : localItem.worktree!.device.id,
                        })}
                      >
                        合并并清理
                      </button>
                    </>
                  ) : null}
                </div>
              </header>

              {localPrOpen ? (
                <div className="board-section-card">
                  <h4>推送并发起 Pull Request</h4>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: 8 }}>
                    <label className="board-field">
                      <span>PR 标题</span>
                      <input type="text" value={localPrTitle} onChange={e => setLocalPrTitle(e.target.value)} />
                    </label>
                    <label className="board-field">
                      <span>基准分支</span>
                      <input type="text" list="cr-local-bases" value={localPrBase} onChange={e => setLocalPrBase(e.target.value)} />
                      <datalist id="cr-local-bases">
                        {(localRefs?.branches ?? []).map(b => <option key={b.name} value={b.name} />)}
                      </datalist>
                    </label>
                  </div>
                  <button type="button" className="board-primary-btn" style={{ alignSelf: 'flex-start' }} disabled={busy || !localPrTitle.trim()} onClick={() => void handleLocalCreatePr()}>
                    推送并创建 PR
                  </button>
                </div>
              ) : null}

              <div className="board-section-card" style={{ gap: 6 }}>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    type="text"
                    placeholder="提交到本地分支 Commit 信息…"
                    value={localCommitMsg}
                    onChange={e => setLocalCommitMsg(e.target.value)}
                    style={{ flex: 1, padding: '5px 9px', borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }}
                  />
                  <button type="button" className="board-secondary-btn" disabled={busy || !localCommitMsg.trim() || localSelectedFiles.size === 0} onClick={() => void handleLocalCommit(true)}>
                    提交已选 ({localSelectedFiles.size})
                  </button>
                  <button type="button" className="board-primary-btn" disabled={busy || !localCommitMsg.trim()} onClick={() => void handleLocalCommit(false)}>
                    全部提交
                  </button>
                </div>
              </div>

              <div style={{ flex: 1, minHeight: 340, border: '1px solid var(--board-border)', borderRadius: 10, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                <UnifiedDiffViewer
                  patch={localDiff?.diff ?? ''}
                  loading={localDiffLoading}
                  error={localDiffError}
                  scopes={localItem.worktree ? [
                    { id: 'uncommitted', label: '未提交' },
                    { id: 'staged', label: '已暂存' },
                    { id: 'unstaged', label: '未暂存' },
                    { id: 'base', label: '相对主分支' },
                  ] : undefined}
                  activeScope={localItem.worktree ? localScope : undefined}
                  onSelectScope={s => setLocalScope(s as WorktreeDiffScope)}
                  onRefresh={() => void loadLocalDiff()}
                  selectable
                  selectedFiles={localSelectedFiles}
                  onToggleFileSelection={path => setLocalSelectedFiles(curr => {
                    const next = new Set(curr);
                    if (next.has(path)) next.delete(path);
                    else next.add(path);
                    return next;
                  })}
                  onToggleAllFiles={paths => setLocalSelectedFiles(curr => (paths.every(p => curr.has(p)) ? new Set() : new Set(paths)))}
                />
              </div>
            </>
          ) : ghDetailLoading && !ghDetail ? (
            <div className="board-placeholder-lens"><div>正在加载 GitHub 详情…</div></div>
          ) : ghDetailError && !ghDetail ? (
            <div className="board-placeholder-lens" style={{ color: 'var(--board-red)' }}><div>加载失败：{ghDetailError}</div></div>
          ) : ghDetail && selection.source === 'github' ? (
            <>
              <header style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`board-pill ${ghDetail.state === 'OPEN' ? 'tone-review' : ghDetail.state === 'MERGED' ? 'tone-success' : ''}`}>
                      #{ghDetail.number} · {ghDetail.state}
                    </span>
                    {prDetail?.reviewDecision ? <span className="board-pill">{prDetail.reviewDecision}</span> : null}
                    <span className="board-pill">{ghDetail.source === 'api' ? 'Direct API' : 'gh CLI'}</span>
                    <span style={{ fontSize: 12, color: 'var(--board-muted)' }}>{ghDetail.repository}</span>
                  </div>
                  <h2 style={{ margin: '4px 0 0', fontSize: 16 }}>{ghDetail.title}</h2>
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {selection.kind === 'pullRequest' ? (
                    <button type="button" className="board-primary-btn" disabled={busy} onClick={() => void handleCheckoutPrWorktree()}>
                      检出到 Worktree
                    </button>
                  ) : null}
                  {matchedBoardItemForGh ? (
                    <button type="button" className="board-secondary-btn" onClick={() => onInspectBoardItem(matchedBoardItemForGh.id, 'overview')}>
                      在看板检查
                    </button>
                  ) : (
                    <button type="button" className="board-secondary-btn" disabled={busy} onClick={() => void handleAddGhToBoard()}>
                      加入看板
                    </button>
                  )}
                  <button
                    type="button"
                    className="board-secondary-btn"
                    onClick={() => {
                      const handoff = buildHandoffPayload(
                        `请协助处理 ${ghDetail.repository} #${ghDetail.number}: ${ghDetail.title}\n${ghDetail.url}`,
                      );
                      if (handoff) void onOpenChatDraft(handoff);
                    }}
                  >
                    发送到 Agent
                  </button>
                  <button type="button" className="board-secondary-btn" onClick={() => void window.echora.openExternal(ghDetail.url)}>
                    在 GitHub 打开
                  </button>
                  {prDetail && prDetail.state === 'OPEN' ? (
                    <button type="button" className="board-secondary-btn" onClick={() => setReviewOpen(v => !v)}>
                      提交审查 (Review)
                    </button>
                  ) : null}
                  {prDetail && prDetail.state === 'OPEN' ? (
                    <button
                      type="button"
                      className="board-secondary-btn"
                      onClick={() => setMergeDialogItem({
                        item: matchedBoardItemForGh,
                        prNumber: prDetail.number,
                        repoPath: selection.projectPath,
                        worktreePath: linkedWorktreeForGh?.path ?? null,
                        headBranch: prDetail.headRefName,
                        baseBranch: prDetail.baseRefName,
                        deviceId: linkedWorktreeForGh?.device.id === 'local' ? undefined : linkedWorktreeForGh?.device.id,
                      })}
                    >
                      {linkedWorktreeForGh ? '合并并清理' : '合并 PR'}
                    </button>
                  ) : null}
                </div>
              </header>

              {reviewOpen && prDetail ? (
                <div className="board-section-card">
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select value={reviewEvent} onChange={e => setReviewEvent(e.target.value as PullRequestReviewEvent)} style={{ height: 28, padding: '0 8px', borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }}>
                      <option value="APPROVE">Approve (通过)</option>
                      <option value="COMMENT">Comment (评论)</option>
                      <option value="REQUEST_CHANGES">Request Changes (需修改)</option>
                    </select>
                    {prDetail.isDraft ? (
                      <button type="button" className="board-secondary-btn" disabled={busy} onClick={() => void handlePrAction('ready')}>转为 Ready</button>
                    ) : (
                      <button type="button" className="board-secondary-btn" disabled={busy} onClick={() => void handlePrAction('draft')}>转为草稿</button>
                    )}
                    <button type="button" className="board-danger-btn" disabled={busy} onClick={() => void handlePrAction(prDetail.state === 'OPEN' ? 'close' : 'reopen')}>
                      {prDetail.state === 'OPEN' ? '关闭 PR' : '重新打开'}
                    </button>
                  </div>
                  <textarea rows={3} placeholder="输入审查意见正文…" value={reviewBody} onChange={e => setReviewBody(e.target.value)} style={{ padding: 8, borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }} />
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <input type="text" placeholder="邀请 Reviewer (逗号分隔)" value={reviewerInput} onChange={e => setReviewerInput(e.target.value)} style={{ height: 26, padding: '0 8px', borderRadius: 7, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }} />
                      <button type="button" className="board-secondary-btn" disabled={busy || !reviewerInput.trim()} onClick={() => void handleRequestReviewers()}>邀请</button>
                    </div>
                    <button type="button" className="board-primary-btn" disabled={busy} onClick={() => void handleSubmitReview()}>提交 Review</button>
                  </div>
                </div>
              ) : null}

              <div className="board-segmented" style={{ alignSelf: 'flex-start' }} role="tablist">
                <button type="button" role="tab" aria-selected={detailTab === 'summary'} className={detailTab === 'summary' ? 'selected' : ''} onClick={() => setDetailTab('summary')}>概览与讨论</button>
                {prDetail ? (
                  <button type="button" role="tab" aria-selected={detailTab === 'changes'} className={detailTab === 'changes' ? 'selected' : ''} onClick={() => setDetailTab('changes')}>
                    代码变更 (+{prDetail.additions}/-{prDetail.deletions})
                  </button>
                ) : null}
                <button type="button" role="tab" aria-selected={detailTab === 'timeline'} className={detailTab === 'timeline' ? 'selected' : ''} onClick={() => setDetailTab('timeline')}>时间线</button>
              </div>

              {detailTab === 'changes' && prDetail ? (
                <div style={{ flex: 1, minHeight: 360, border: '1px solid var(--board-border)', borderRadius: 10, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                  <UnifiedDiffViewer
                    patch={ghDiff?.patch ?? ''}
                    loading={ghDiffLoading}
                    truncated={ghDiff?.truncated}
                    reviewComments={reviewComments}
                    onRefresh={() => void loadGitHubDetail()}
                    onReplyThread={handleReplyThread}
                    onToggleThreadResolved={handleToggleThreadResolved}
                  />
                </div>
              ) : detailTab === 'timeline' ? (
                <div className="board-section-card">
                  <h4>提交与活动时间线</h4>
                  {prDetail ? prDetail.commits.map(c => (
                    <div key={c.oid} style={{ fontSize: 12, padding: '4px 0', borderBottom: '1px solid var(--board-border)' }}>
                      <code>{c.oid.slice(0, 7)}</code> {c.headline} <span style={{ color: 'var(--board-muted)' }}>· {c.author ?? ''}</span>
                    </div>
                  )) : null}
                  {ghDetail.comments.map(c => (
                    <div key={c.id} style={{ fontSize: 12, padding: '6px 0', borderBottom: '1px solid var(--board-border)' }}>
                      <strong>@{c.author?.login ?? 'ghost'}</strong> ({formatBoardRelativeTime(c.createdAt)}): {c.body.slice(0, 240)}
                    </div>
                  ))}
                </div>
              ) : (
                <>
                  <div className="board-section-card">
                    <AssistantMarkdown text={ghDetail.body.trim() || '_暂无正文说明_'} />
                  </div>

                  {prDetail && prDetail.checks.length > 0 ? (
                    <div className="board-section-card">
                      <h4>CI 检查 ({prDetail.checks.length})</h4>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {prDetail.checks.map(chk => (
                          <span key={chk.name} className={`board-pill ${chk.status === 'failure' ? 'tone-danger' : chk.status === 'success' ? 'tone-success' : 'tone-warning'}`}>
                            {chk.name}: {chk.status}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {repoLinks.filter(l => (selection.kind === 'pullRequest' ? l.prNumber === selection.number : l.issueNumber === selection.number)).length > 0 ? (
                    <div className="board-section-card">
                      <h4>关联会话</h4>
                      {repoLinks
                        .filter(l => (selection.kind === 'pullRequest' ? l.prNumber === selection.number : l.issueNumber === selection.number))
                        .map(link => (
                          <div key={link.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <span style={{ fontSize: 12 }}>
                              {link.sessionTitle} · {lifecycleStageLabel(link.stage)}
                              {link.prNumber != null ? ` · PR #${link.prNumber} · ${link.prState}` : ''}
                            </span>
                            {link.sessionId ? (
                              <button type="button" className="board-secondary-btn" onClick={() => onOpenSession(link.sessionId!)}>打开对话</button>
                            ) : null}
                          </div>
                        ))}
                    </div>
                  ) : null}

                  <div className="board-section-card">
                    <h4>评论 ({ghDetail.comments.length})</h4>
                    {ghDetail.comments.map(c => (
                      <div key={c.id} style={{ padding: '6px 0', borderBottom: '1px solid var(--board-border)', fontSize: 12 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--board-muted)', fontSize: 11 }}>
                          <span>@{c.author?.login ?? 'ghost'}</span>
                          <span>{formatBoardRelativeTime(c.createdAt)}</span>
                        </div>
                        <AssistantMarkdown text={c.body} />
                      </div>
                    ))}
                    <div style={{ display: 'flex', gap: 6 }}>
                      <textarea rows={2} placeholder="撰写 GitHub 评论…" value={newComment} onChange={e => setNewComment(e.target.value)} style={{ flex: 1, padding: 8, borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }} />
                      <button type="button" className="board-primary-btn" disabled={busy || !newComment.trim()} onClick={() => void handlePostComment()}>发送评论</button>
                    </div>
                  </div>
                </>
              )}

              <div className="board-section-card" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <input
                  type="text"
                  placeholder={`让 Agent 协助分析或处理 #${ghDetail.number}…`}
                  value={sidePrompt}
                  onChange={e => setSidePrompt(e.target.value)}
                  style={{ flex: 1, padding: '6px 9px', borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-settings-control)', color: 'var(--board-text)', fontSize: 12 }}
                />
                <button
                  type="button"
                  className="board-secondary-btn"
                  disabled={!sidePrompt.trim()}
                  onClick={() => {
                    const handoff = buildHandoffPayload(
                      `${sidePrompt.trim()}\n\n${ghDetail.repository} #${ghDetail.number}\n${ghDetail.url}`,
                    );
                    if (handoff) void onOpenChatDraft(handoff);
                    setSidePrompt('');
                  }}
                >
                  带入对话执行
                </button>
              </div>
            </>
          ) : null}
        </div>
      </div>

      {accountsOpen ? (
        <div className="board-modal-overlay" role="presentation" onPointerDown={e => { if (e.target === e.currentTarget) setAccountsOpen(false); }}>
          <section className="board-modal" role="dialog" aria-modal="true" aria-label="GitHub 账号与凭据配置">
            <header className="board-modal-header">
              <strong>GitHub 账号与连接配置</strong>
              <button type="button" className="board-icon-btn" aria-label="关闭" onClick={() => setAccountsOpen(false)}><Icon name="close-dialog" size={14} /></button>
            </header>
            <div className="board-modal-body">
              <GitHubAccountPanel onUpdated={() => { void loadInbox(); }} />
            </div>
          </section>
        </div>
      ) : null}

      {mergeDialogItem ? (
        <MergeAndCleanupDialog
          item={mergeDialogItem.item}
          prNumber={mergeDialogItem.prNumber}
          repoPath={mergeDialogItem.repoPath}
          worktreePath={mergeDialogItem.worktreePath}
          headBranch={mergeDialogItem.headBranch}
          baseBranch={mergeDialogItem.baseBranch}
          deviceId={mergeDialogItem.deviceId}
          onClose={() => setMergeDialogItem(null)}
          onCompleted={async () => {
            await Promise.all([loadInbox(), loadGitHubDetail(), onRefreshBoard()]);
          }}
          onNotify={onNotify}
        />
      ) : null}
    </div>
  );
}
