import { useEffect, useState } from 'react';
import type { BoardColumn, BoardItemSnapshot, BoardPriority } from '../../../desktop/contracts.js';
import { Icon } from '../../Icon.js';
import type { SidebarProject } from '../../sidebar-state.js';
import { BoardProviderGlyph, BoardStatusGlyph, extractModelProvider } from '../board-glyphs.js';
import {
  BOARD_ATTENTION_LABELS,
  BOARD_PRIORITY_LABELS,
  formatBoardDueDate,
  formatBoardRelativeTime,
  resolveItemProjectId,
  type BoardInspectorTab,
  type BoardLens,
} from '../board-model.js';

export function InspectorOverviewTab({
  item,
  projects,
  onUpdateItem,
  onDispatchItem,
  onStopTask,
  onOpenSession,
  onOpenLens,
  onOpenMergeDialog,
  onSwitchTab,
  onCopyText,
  onToggleRetention,
  onNotify,
}: {
  item: BoardItemSnapshot;
  projects: readonly SidebarProject[];
  onUpdateItem(id: string, patch: Record<string, unknown>): Promise<unknown>;
  onDispatchItem(item: BoardItemSnapshot): Promise<void>;
  onStopTask?(taskId: string): Promise<void>;
  onOpenSession(sessionId: string): void;
  onOpenLens(lens: BoardLens, opts?: { worktreePath?: string; reviewTarget?: { cwd: string; kind: 'issue' | 'pullRequest'; number: number } }): void;
  onOpenMergeDialog(): void;
  onSwitchTab(tab: BoardInspectorTab): void;
  onCopyText(text: string, label: string): void;
  onToggleRetention(worktreePath: string, retained: boolean, deviceId?: string): Promise<void>;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const [notes, setNotes] = useState(item.notes);
  const [goalInput, setGoalInput] = useState(item.goal ?? '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setNotes(item.notes);
    setGoalInput(item.goal ?? '');
  }, [item.id, item.notes, item.goal]);

  const resolvedProjectId = resolveItemProjectId(item, projects);
  const project = projects.find(p => p.id === resolvedProjectId) ?? null;
  const provider = extractModelProvider(item.session?.model ?? item.draftConfig?.model);
  const pr = item.githubLink?.prNumber != null ? item.githubLink : null;
  const issue = item.githubLink?.issueNumber != null ? item.githubLink : null;

  async function savePatch(patch: Record<string, unknown>) {
    setBusy(true);
    try {
      await onUpdateItem(item.id, patch);
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="board-section-card">
        <h4>状态与操作</h4>
        {item.column === 'draft' ? (
          <>
            <div style={{ fontSize: 12, color: 'var(--board-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <BoardProviderGlyph provider={provider} size={14} />
              <span>{item.draftConfig?.environment === 'worktree' ? '隔离 Worktree 环境' : '项目本地目录'}</span>
              {item.draftConfig?.thinkingLevel ? <span>· 思考深度 {item.draftConfig.thinkingLevel}</span> : null}
            </div>
            <div className="board-property-row">
              <button
                type="button"
                className="board-primary-btn"
                disabled={busy || (!item.title.trim() && !notes.trim())}
                onClick={() => void onDispatchItem(item)}
              >
                <Icon name="review-send" size={13} />
                <span>立即派发执行</span>
              </button>
              {item.sessionId ? (
                <button type="button" className="board-secondary-btn" onClick={() => onOpenSession(item.sessionId!)}>
                  打开关联对话
                </button>
              ) : null}
            </div>
          </>
        ) : null}

        {item.column === 'in_progress' ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <BoardStatusGlyph column="in_progress" size={14} />
              <span>Agent 正在执行中（{item.workers.running > 0 ? `${item.workers.running} 个并行 Worker` : '主会话运行中'}）</span>
            </div>
            <div className="board-property-row">
              {item.latestTask?.id && onStopTask ? (
                <button type="button" className="board-danger-btn" onClick={() => void onStopTask(item.latestTask!.id)}>
                  停止当前运行
                </button>
              ) : null}
              {item.sessionId ? (
                <button type="button" className="board-primary-btn" onClick={() => onOpenSession(item.sessionId!)}>
                  打开完整对话
                </button>
              ) : null}
            </div>
          </>
        ) : null}

        {item.column === 'needs_attention' ? (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {item.attentionReasons.map(reason => (
                <span key={reason} className="board-pill tone-danger">{BOARD_ATTENTION_LABELS[reason]}</span>
              ))}
            </div>
            {item.latestTask?.error ? (
              <p style={{ margin: 0, fontSize: 12, color: 'var(--board-red)' }}>{item.latestTask.error}</p>
            ) : null}
            <div className="board-property-row">
              {item.sessionId ? (
                <button type="button" className="board-primary-btn" onClick={() => onOpenSession(item.sessionId!)}>
                  打开对话处理
                </button>
              ) : null}
              <button
                type="button"
                className="board-secondary-btn"
                disabled={busy}
                onClick={() => void savePatch({ columnOverride: 'done' })}
              >
                标记已解决 / 完成
              </button>
            </div>
          </>
        ) : null}

        {item.column === 'in_review' ? (
          <>
            <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>
              {pr
                ? `PR #${pr.prNumber} (${pr.prState}) · ${pr.prReviewDecision ?? '等待审阅'}`
                : item.worktree && item.worktree.dirtyFileCount > 0
                  ? `工作树存在 ${item.worktree.dirtyFileCount} 个未提交改动`
                  : item.worktree && item.worktree.ahead > 0
                    ? `分支领先基础分支 ${item.worktree.ahead} 个提交`
                    : '任务已完成，等待你的最终审阅确认'}
            </div>
            <div className="board-property-row">
              <button type="button" className="board-primary-btn" onClick={() => onSwitchTab('changes')}>
                <Icon name="activity" size={13} />
                <span>查看代码变更</span>
              </button>
              <button
                type="button"
                className="board-secondary-btn"
                disabled={busy}
                onClick={() => void savePatch({ markReviewed: true })}
              >
                标记已审查
              </button>
              {(item.worktree && !item.worktree.isMain) || pr ? (
                <button type="button" className="board-secondary-btn" onClick={onOpenMergeDialog}>
                  合并并清理
                </button>
              ) : null}
            </div>
          </>
        ) : null}

        {item.column === 'done' ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--board-green)' }}>
              <BoardStatusGlyph column="done" size={14} />
              <span>已完成 {item.completedAt ? `(${formatBoardRelativeTime(item.completedAt)})` : ''}</span>
            </div>
            <div className="board-property-row">
              <button
                type="button"
                className="board-secondary-btn"
                disabled={busy}
                onClick={() => void savePatch({ columnOverride: 'draft' as BoardColumn, completedAt: null })}
              >
                重新打开到待办
              </button>
              {item.worktree && !item.worktree.isMain && item.worktreeStatus !== 'removed' ? (
                <button type="button" className="board-secondary-btn" onClick={onOpenMergeDialog}>
                  清理工作树
                </button>
              ) : null}
            </div>
          </>
        ) : null}
      </div>

      <div className="board-section-card">
        <h4>属性配置</h4>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <label className="board-field">
            <span>所属项目</span>
            <select
              value={resolvedProjectId ?? ''}
              disabled={busy}
              onChange={e => void savePatch({ projectId: e.target.value || null })}
            >
              <option value="">未归属项目</option>
              {projects.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </label>
          <label className="board-field">
            <span>优先级</span>
            <select
              value={item.priority}
              disabled={busy}
              onChange={e => void savePatch({ priority: e.target.value as BoardPriority })}
            >
              {(['none', 'low', 'medium', 'high', 'urgent'] as const).map(p => (
                <option key={p} value={p}>{BOARD_PRIORITY_LABELS[p]}</option>
              ))}
            </select>
          </label>
          <label className="board-field">
            <span>截止日期 {item.dueDate ? `(${formatBoardDueDate(item.dueDate)})` : ''}</span>
            <input
              type="date"
              value={item.dueDate ? item.dueDate.slice(0, 10) : ''}
              disabled={busy}
              onChange={e => void savePatch({ dueDate: e.target.value || null })}
            />
          </label>
          <label className="board-field">
            <span>目标 / Goal</span>
            <input
              type="text"
              placeholder="设置核心目标…"
              value={goalInput}
              onChange={e => setGoalInput(e.target.value)}
              onBlur={() => {
                const next = goalInput.trim() || null;
                if (next !== (item.goal ?? null)) void savePatch({ goal: next });
              }}
            />
          </label>
        </div>
        <div className="board-property-row">
          <button
            type="button"
            className="board-secondary-btn"
            disabled={busy}
            onClick={() => void savePatch({ pinned: !item.pinned })}
          >
            <Icon name={item.pinned ? 'review-pin-filled' : 'review-pin'} size={13} />
            <span>{item.pinned ? '取消置顶' : '置顶卡片'}</span>
          </button>
          {item.columnOverride ? (
            <button
              type="button"
              className="board-secondary-btn"
              disabled={busy}
              onClick={() => void savePatch({ columnOverride: null })}
            >
              恢复自动流转
            </button>
          ) : null}
        </div>
      </div>

      <div className="board-section-card">
        <h4>备注与执行说明</h4>
        <label className="board-field">
          <textarea
            rows={4}
            placeholder="补充任务背景、验收标准或拆解思路…"
            value={notes}
            onChange={e => setNotes(e.target.value)}
            onBlur={() => {
              if (notes !== item.notes) void savePatch({ notes });
            }}
          />
        </label>
      </div>

      <div className="board-section-card">
        <h4>关联资源</h4>
        {item.session ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 500 }} className="truncate">会话: {item.session.title}</div>
              <div style={{ fontSize: 11, color: 'var(--board-muted)' }} className="truncate">{item.session.cwd}</div>
            </div>
            <button type="button" className="board-secondary-btn" onClick={() => onOpenSession(item.session!.id)}>
              打开对话
            </button>
          </div>
        ) : null}

        {item.worktree ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 4, borderTop: item.session ? '1px solid var(--board-border)' : undefined }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 500 }}>
                  工作树: {item.worktree.branch ?? 'detached'} {item.worktree.isMain ? '(主仓库)' : ''}
                </div>
                <div style={{ fontSize: 11, color: 'var(--board-muted)' }} className="truncate">{item.worktree.path}</div>
              </div>
              <div style={{ display: 'flex', gap: 4, flex: 'none' }}>
                <button
                  type="button"
                  className="board-secondary-btn"
                  onClick={() => onCopyText(item.worktree!.path, '工作树路径')}
                >
                  复制路径
                </button>
                <button
                  type="button"
                  className="board-secondary-btn"
                  onClick={() => onOpenLens('worktrees', { worktreePath: item.worktree!.path })}
                >
                  管理
                </button>
              </div>
            </div>
            {!item.worktree.isMain ? (
              <div className="board-property-row">
                <button
                  type="button"
                  className="board-secondary-btn"
                  onClick={() => void onToggleRetention(item.worktree!.path, !item.worktree!.retained, item.worktree!.device.id)}
                >
                  {item.worktree.retained ? '取消保留标记' : '标记长期保留'}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {item.githubLink ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 4, borderTop: '1px solid var(--board-border)' }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 500 }} className="truncate">
                {pr ? `PR #${pr.prNumber}: ${pr.prTitle ?? ''}` : issue ? `Issue #${issue.issueNumber}: ${issue.issueTitle ?? ''}` : item.githubLink.repository}
              </div>
              <div style={{ fontSize: 11, color: 'var(--board-muted)' }}>
                {item.githubLink.repository}
                {pr?.checksSummary ? ` · CI ${pr.checksSummary.success}/${pr.checksSummary.total}` : ''}
              </div>
            </div>
            {project?.path ? (
              <button
                type="button"
                className="board-secondary-btn"
                onClick={() => onOpenLens('review', {
                  reviewTarget: {
                    cwd: item.worktree?.repoRoot ?? project.path,
                    kind: pr ? 'pullRequest' : 'issue',
                    number: pr?.prNumber ?? issue?.issueNumber ?? 0,
                  },
                })}
              >
                审查详情
              </button>
            ) : null}
          </div>
        ) : null}

        {!item.session && !item.worktree && !item.githubLink ? (
          <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>暂无关联会话、工作树或 GitHub 链接。</div>
        ) : null}
      </div>
    </>
  );
}
