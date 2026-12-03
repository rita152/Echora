import {
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  CircleDot,
  GitPullRequest,
  GripVertical,
  Loader2,
  Play,
  Plus,
  Square,
  Sparkles,
} from 'lucide-react';
import type { BoardItemSnapshot } from '../../../desktop/contracts.js';
import { harnessDisplayName } from '../../harness-ui-model.js';
import type { SidebarProject } from '../../sidebar-state.js';
import {
  BOARD_ATTENTION_LABELS,
  moveIdInQueue,
  resolveItemHarness,
  resolveItemProjectId,
} from '../board-model.js';
import '../board-views.css';

interface QueueBoardViewProps {
  queueItems: readonly BoardItemSnapshot[];
  activeItems: readonly BoardItemSnapshot[];
  doneItems: readonly BoardItemSnapshot[];
  projects: readonly SidebarProject[];
  showProjectBadge: boolean;
  selectedItemId: string | null;
  dispatchingIds: ReadonlySet<string>;
  runningNext: boolean;
  onSelectItem(item: BoardItemSnapshot): void;
  onQuickAdd(title: string): Promise<void>;
  onReorderQueue(orderedIds: string[]): Promise<void>;
  onDispatchItem(item: BoardItemSnapshot): Promise<void>;
  onRunNext(): Promise<void>;
  onOpenSession(sessionId: string): void;
  onStopTask?(taskId: string): Promise<void>;
}

interface CardGitHubBadge {
  kind: 'issue' | 'pull_request';
  number: number;
  draft: boolean;
  labels: string[];
}

function extractGitHubBadge(item: BoardItemSnapshot): CardGitHubBadge | null {
  if (item.githubSource) {
    return {
      kind: item.githubSource.kind,
      number: item.githubSource.number,
      draft: Boolean(item.githubSource.draft),
      labels: item.githubSource.labels ?? [],
    };
  }
  if (item.githubLink?.prNumber != null) {
    return {
      kind: 'pull_request',
      number: item.githubLink.prNumber,
      draft: Boolean(item.githubLink.prIsDraft),
      labels: [],
    };
  }
  if (item.githubLink?.issueNumber != null) {
    return {
      kind: 'issue',
      number: item.githubLink.issueNumber,
      draft: false,
      labels: [],
    };
  }
  return null;
}

function SourceBadge({ badge }: { badge: CardGitHubBadge }) {
  const isPr = badge.kind === 'pull_request';
  return (
    <>
      <span className={`qb-source-badge ${isPr ? 'is-pr' : 'is-issue'}`}>
        {isPr ? <GitPullRequest size={11} /> : <CircleDot size={11} />}
        <span>{isPr ? `PR #${badge.number}` : `Issue #${badge.number}`}</span>
      </span>
      {isPr && badge.draft ? (
        <span className="qb-source-badge is-draft">Draft</span>
      ) : null}
    </>
  );
}

export function QueueBoardView({
  queueItems,
  activeItems,
  doneItems,
  projects,
  showProjectBadge,
  selectedItemId,
  dispatchingIds,
  runningNext,
  onSelectItem,
  onQuickAdd,
  onReorderQueue,
  onDispatchItem,
  onRunNext,
  onOpenSession,
  onStopTask,
}: QueueBoardViewProps) {
  const [quickTitle, setQuickTitle] = useState('');
  const [addingQuick, setAddingQuick] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    targetId: string;
    position: 'before' | 'after';
  } | null>(null);

  const projectNameById = new Map(projects.map(project => [project.id, project.name]));

  function projectLabelFor(item: BoardItemSnapshot): string | null {
    if (!showProjectBadge) return null;
    const pid = resolveItemProjectId(item, projects);
    return pid ? (projectNameById.get(pid) ?? null) : null;
  }

  async function handleQuickAddSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = quickTitle.trim();
    if (!trimmed || addingQuick) return;
    setAddingQuick(true);
    try {
      await onQuickAdd(trimmed);
      setQuickTitle('');
    } finally {
      setAddingQuick(false);
    }
  }

  function handleMoveByStep(itemId: string, direction: 'up' | 'down') {
    const currentIds = queueItems.map(entry => entry.id);
    const nextIds = moveIdInQueue(currentIds, itemId, direction);
    if (nextIds.every((id, idx) => id === currentIds[idx])) return;
    void onReorderQueue(nextIds);
  }

  function handleCardKeyDown(
    item: BoardItemSnapshot,
    inQueue: boolean,
    event: KeyboardEvent<HTMLDivElement>,
  ) {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectItem(item);
      return;
    }
    if (inQueue && event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      handleMoveByStep(item.id, event.key === 'ArrowUp' ? 'up' : 'down');
    }
  }

  function handleDragStart(itemId: string, event: DragEvent<HTMLDivElement>) {
    event.dataTransfer.setData('text/echora-queue-item', itemId);
    event.dataTransfer.effectAllowed = 'move';
    setDraggingId(itemId);
  }

  function handleCardDragOver(targetId: string, event: DragEvent<HTMLDivElement>) {
    if (!draggingId || draggingId === targetId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const rect = event.currentTarget.getBoundingClientRect();
    const position: 'before' | 'after' = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    if (dropIndicator?.targetId !== targetId || dropIndicator.position !== position) {
      setDropIndicator({ targetId, position });
    }
  }

  function handleDropOnQueue(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    const sourceId = draggingId ?? event.dataTransfer.getData('text/echora-queue-item');
    const indicator = dropIndicator;
    setDraggingId(null);
    setDropIndicator(null);
    if (!sourceId || !indicator || sourceId === indicator.targetId) return;

    const orderedIds = queueItems.map(entry => entry.id);
    const fromIndex = orderedIds.indexOf(sourceId);
    const targetIndex = orderedIds.indexOf(indicator.targetId);
    if (fromIndex < 0 || targetIndex < 0) return;

    orderedIds.splice(fromIndex, 1);
    const adjustedTarget = orderedIds.indexOf(indicator.targetId);
    const insertIndex = indicator.position === 'before' ? adjustedTarget : adjustedTarget + 1;
    orderedIds.splice(insertIndex, 0, sourceId);
    void onReorderQueue(orderedIds);
  }

  function handleDragEnd() {
    setDraggingId(null);
    setDropIndicator(null);
  }

  return (
    <div className="qb-board" aria-label="任务队列看板">
      {/* Column 1: Pending Queue */}
      <section
        className="qb-column is-queue"
        aria-label="待执行队列"
        onDragOver={event => {
          if (draggingId) event.preventDefault();
        }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDropIndicator(null);
          }
        }}
        onDrop={handleDropOnQueue}
      >
        <header className="qb-column-header">
          <div className="qb-column-title-wrap">
            <span className="qb-column-dot is-queue" aria-hidden="true" />
            <h2 className="qb-column-title">待执行队列</h2>
            <span className="qb-column-count">{queueItems.length}</span>
          </div>
          <button
            type="button"
            className="qb-run-next-btn"
            disabled={queueItems.length === 0 || runningNext}
            onClick={() => void onRunNext()}
          >
            {runningNext ? (
              <Loader2 size={12} className="qb-spin" />
            ) : (
              <Play size={12} />
            )}
            <span>{runningNext ? '启动中…' : '按序执行 #1'}</span>
          </button>
        </header>

        <form className="qb-quick-add" onSubmit={event => void handleQuickAddSubmit(event)}>
          <Plus size={14} className="qb-quick-add-icon" aria-hidden="true" />
          <input
            type="text"
            aria-label="快速添加任务到队列"
            placeholder="输入任务，回车加入队列…"
            value={quickTitle}
            disabled={addingQuick}
            onChange={event => setQuickTitle(event.target.value)}
          />
          {quickTitle.trim() ? (
            <button type="submit" className="qb-quick-add-submit" disabled={addingQuick}>
              加入
            </button>
          ) : null}
        </form>

        <div className="qb-card-list" role="list" aria-label="待执行任务列表">
          {queueItems.length === 0 ? (
            <div className="qb-empty">
              <Sparkles size={18} />
              <div>暂无待执行任务 — 在上方输入任务，或连接 GitHub 自动同步 Issue / PR</div>
            </div>
          ) : (
            queueItems.map((item, index) => {
              const rank = index + 1;
              const badge = extractGitHubBadge(item);
              const projectLabel = projectLabelFor(item);
              const isSelected = selectedItemId === item.id;
              const isDispatching = dispatchingIds.has(item.id);
              const isDropBefore = dropIndicator?.targetId === item.id && dropIndicator.position === 'before';
              const isDropAfter = dropIndicator?.targetId === item.id && dropIndicator.position === 'after';
              const visibleLabels = badge?.labels.slice(0, 2) ?? [];

              return (
                <div
                  key={item.id}
                  role="listitem"
                  tabIndex={0}
                  draggable
                  data-board-card-id={item.id}
                  aria-label={`#${rank} ${item.title}`}
                  className={[
                    'qb-card',
                    isSelected ? 'is-selected' : '',
                    draggingId === item.id ? 'is-dragging' : '',
                    isDropBefore ? 'is-drop-before' : '',
                    isDropAfter ? 'is-drop-after' : '',
                  ].filter(Boolean).join(' ')}
                  onClick={() => onSelectItem(item)}
                  onKeyDown={event => handleCardKeyDown(item, true, event)}
                  onDragStart={event => handleDragStart(item.id, event)}
                  onDragOver={event => handleCardDragOver(item.id, event)}
                  onDragEnd={handleDragEnd}
                >
                  <div className="qb-card-rail" aria-hidden="true">
                    <span className={`qb-rank-badge ${rank === 1 ? 'is-first' : ''}`}>
                      #{rank}
                    </span>
                    <GripVertical size={13} className="qb-grip" />
                  </div>

                  <div className="qb-card-body">
                    {badge || projectLabel || resolveItemHarness(item) ? (
                      <div className="qb-card-top">
                        {badge ? <SourceBadge badge={badge} /> : null}
                        {(() => {
                          const itemHarness = resolveItemHarness(item);
                          return itemHarness ? (
                            <span className="qb-harness-chip" title={`引擎: ${harnessDisplayName(itemHarness)}`}>
                              {harnessDisplayName(itemHarness)}
                            </span>
                          ) : null;
                        })()}
                        {projectLabel ? (
                          <span className="qb-project-chip" title={projectLabel}>
                            {projectLabel}
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="qb-card-title">{item.title}</div>

                    {visibleLabels.length > 0 ? (
                      <div className="qb-label-row">
                        {visibleLabels.map(label => (
                          <span key={label} className="qb-label-chip" title={label}>
                            {label}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    <div className="qb-card-footer">
                      <div className="qb-order-controls">
                        <button
                          type="button"
                          className="qb-order-btn"
                          aria-label="上移顺序"
                          title="上移顺序"
                          disabled={index === 0}
                          onClick={event => {
                            event.stopPropagation();
                            handleMoveByStep(item.id, 'up');
                          }}
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          type="button"
                          className="qb-order-btn"
                          aria-label="下移顺序"
                          title="下移顺序"
                          disabled={index === queueItems.length - 1}
                          onClick={event => {
                            event.stopPropagation();
                            handleMoveByStep(item.id, 'down');
                          }}
                        >
                          <ArrowDown size={13} />
                        </button>
                      </div>

                      <button
                        type="button"
                        className={`qb-assign-btn ${rank === 1 ? 'is-primary' : ''}`}
                        disabled={isDispatching}
                        onClick={event => {
                          event.stopPropagation();
                          void onDispatchItem(item);
                        }}
                      >
                        {isDispatching ? (
                          <Loader2 size={12} className="qb-spin" />
                        ) : (
                          <Play size={11} />
                        )}
                        <span>{isDispatching ? '派发中…' : '交给 Agent'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Column 2: Active / Running */}
      <section className="qb-column" aria-label="执行中">
        <header className="qb-column-header">
          <div className="qb-column-title-wrap">
            <span className="qb-column-dot is-active" aria-hidden="true" />
            <h2 className="qb-column-title">执行中</h2>
            <span className="qb-column-count">{activeItems.length}</span>
          </div>
        </header>

        <div className="qb-card-list" role="list" aria-label="执行中任务列表">
          {activeItems.length === 0 ? (
            <div className="qb-empty">
              <div>当前没有执行中的任务</div>
            </div>
          ) : (
            activeItems.map(item => {
              const badge = extractGitHubBadge(item);
              const projectLabel = projectLabelFor(item);
              const isSelected = selectedItemId === item.id;
              const isAttention = item.column === 'needs_attention';
              const topReason = item.attentionReasons[0];
              const runningTaskId = item.latestTask?.status === 'running' || item.latestTask?.status === 'queued'
                ? item.latestTask.id
                : null;
              const isDangerReason = topReason === 'task_failed' || topReason === 'ci_failed' || topReason === 'pr_conflict';

              return (
                <div
                  key={item.id}
                  role="listitem"
                  tabIndex={0}
                  data-board-card-id={item.id}
                  aria-label={item.title}
                  className={`qb-card ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => onSelectItem(item)}
                  onKeyDown={event => handleCardKeyDown(item, false, event)}
                >
                  <div className="qb-card-body">
                    {badge || projectLabel || resolveItemHarness(item) ? (
                      <div className="qb-card-top">
                        {badge ? <SourceBadge badge={badge} /> : null}
                        {(() => {
                          const itemHarness = resolveItemHarness(item);
                          return itemHarness ? (
                            <span className="qb-harness-chip" title={`引擎: ${harnessDisplayName(itemHarness)}`}>
                              {harnessDisplayName(itemHarness)}
                            </span>
                          ) : null;
                        })()}
                        {projectLabel ? (
                          <span className="qb-project-chip" title={projectLabel}>
                            {projectLabel}
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="qb-card-title">{item.title}</div>

                    <div className="qb-card-footer">
                      {isAttention ? (
                        <span className={`qb-status-pill ${isDangerReason ? 'is-danger' : 'is-attention'}`}>
                          <span>
                            需要处理
                            {topReason ? ` · ${BOARD_ATTENTION_LABELS[topReason]}` : ''}
                          </span>
                        </span>
                      ) : (
                        <span className="qb-status-pill is-running">
                          <span className="qb-pulse-dot" aria-hidden="true" />
                          <span>Agent 执行中</span>
                        </span>
                      )}

                      <div className="qb-action-group">
                        {runningTaskId && onStopTask ? (
                          <button
                            type="button"
                            className="qb-stop-btn"
                            aria-label="停止执行"
                            title="停止执行"
                            onClick={event => {
                              event.stopPropagation();
                              void onStopTask(runningTaskId);
                            }}
                          >
                            <Square size={12} />
                          </button>
                        ) : null}
                        {item.sessionId ? (
                          <button
                            type="button"
                            className="qb-assign-btn"
                            onClick={event => {
                              event.stopPropagation();
                              onOpenSession(item.sessionId!);
                            }}
                          >
                            <span>打开对话</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Column 3: Completed & Review */}
      <section className="qb-column" aria-label="已完成">
        <header className="qb-column-header">
          <div className="qb-column-title-wrap">
            <span className="qb-column-dot is-done" aria-hidden="true" />
            <h2 className="qb-column-title">已完成</h2>
            <span className="qb-column-count">{doneItems.length}</span>
          </div>
        </header>

        <div className="qb-card-list" role="list" aria-label="已完成任务列表">
          {doneItems.length === 0 ? (
            <div className="qb-empty">
              <div>完成的任务和已合并 PR 会显示在这里</div>
            </div>
          ) : (
            doneItems.map(item => {
              const badge = extractGitHubBadge(item);
              const projectLabel = projectLabelFor(item);
              const isSelected = selectedItemId === item.id;
              const isReview = item.column === 'in_review';
              const dirtyCount = item.worktree?.dirtyFileCount ?? 0;

              let outcomeLabel = '已完成';
              let outcomeClass = 'is-done';
              if (isReview) {
                outcomeLabel = dirtyCount > 0 ? `待确认 · ${dirtyCount} 文件` : '待确认';
                outcomeClass = 'is-review';
              } else if (item.githubLink?.prState === 'MERGED' || item.githubSource?.state === 'merged') {
                outcomeLabel = '已合并';
                outcomeClass = 'is-done';
              }

              return (
                <div
                  key={item.id}
                  role="listitem"
                  tabIndex={0}
                  data-board-card-id={item.id}
                  aria-label={item.title}
                  className={`qb-card ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => onSelectItem(item)}
                  onKeyDown={event => handleCardKeyDown(item, false, event)}
                >
                  <div className="qb-card-body">
                    {badge || projectLabel || resolveItemHarness(item) ? (
                      <div className="qb-card-top">
                        {badge ? <SourceBadge badge={badge} /> : null}
                        {(() => {
                          const itemHarness = resolveItemHarness(item);
                          return itemHarness ? (
                            <span className="qb-harness-chip" title={`引擎: ${harnessDisplayName(itemHarness)}`}>
                              {harnessDisplayName(itemHarness)}
                            </span>
                          ) : null;
                        })()}
                        {projectLabel ? (
                          <span className="qb-project-chip" title={projectLabel}>
                            {projectLabel}
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="qb-card-title">{item.title}</div>

                    <div className="qb-card-footer">
                      <span className={`qb-status-pill ${outcomeClass}`}>
                        {!isReview ? <CheckCircle2 size={11} /> : null}
                        <span>{outcomeLabel}</span>
                      </span>

                      {item.sessionId ? (
                        <button
                          type="button"
                          className="qb-assign-btn"
                          onClick={event => {
                            event.stopPropagation();
                            onOpenSession(item.sessionId!);
                          }}
                        >
                          <span>打开对话</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
