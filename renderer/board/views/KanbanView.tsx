import { useState, type DragEvent, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';
import type { BoardColumn, BoardItemSnapshot } from '../../../desktop/contracts.js';
import { Icon } from '../../Icon.js';
import type { SidebarProject } from '../../sidebar-state.js';
import { BoardProviderGlyph, BoardSegmentedControl, BoardStatusGlyph, extractModelProvider } from '../board-glyphs.js';
import {
  BOARD_ATTENTION_LABELS,
  BOARD_COLUMN_LABELS,
  formatBoardDueDate,
  formatBoardRelativeTime,
  projectBoardColumns,
  resolveItemProjectId,
  sortBoardItemsForColumn,
  type BoardGlobalLayout,
  type BoardMode,
} from '../board-model.js';

export function BoardCardItem({
  item,
  column,
  selected = false,
  draggable = false,
  dragging = false,
  projectLabel,
  onSelect,
  onDoubleClick,
  onContextMenu,
  onKeyDown,
  onDragStart,
  onDragEnd,
}: {
  item: BoardItemSnapshot;
  column?: BoardColumn;
  selected?: boolean;
  draggable?: boolean;
  dragging?: boolean;
  projectLabel?: string | null;
  onSelect(): void;
  onDoubleClick(): void;
  onContextMenu(event: MouseEvent): void;
  onKeyDown?(event: KeyboardEvent<HTMLButtonElement>): void;
  onDragStart?(event: DragEvent<HTMLButtonElement>): void;
  onDragEnd?(): void;
}) {
  const activeColumn = column ?? item.column;
  const provider = extractModelProvider(item.session?.model ?? item.draftConfig?.model);
  const topReason = item.attentionReasons[0];
  const pr = item.githubLink?.prNumber != null ? item.githubLink : null;
  const ciFailCount = pr?.checksSummary?.failure ?? 0;

  return (
    <button
      type="button"
      className={`board-card ${selected ? 'is-selected' : ''} ${dragging ? 'is-dragging' : ''}`}
      data-board-card-id={item.id}
      draggable={draggable}
      aria-label={`${item.title}, ${BOARD_COLUMN_LABELS[activeColumn]}`}
      aria-pressed={selected}
      onClick={onSelect}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
    >
      <span className="board-card-title-row">
        <span className="board-card-title">{item.title}</span>
        {item.goal ? (
          <span title={item.goal} style={{ color: 'var(--board-muted)', flex: 'none' }}>
            <Icon name="goal-chip" size={12} />
          </span>
        ) : null}
        {item.pinned ? (
          <span style={{ color: 'var(--board-muted)', flex: 'none' }} title="已置顶">
            <Icon name="review-pin-filled" size={12} />
          </span>
        ) : null}
      </span>

      <span className="board-card-meta">
        <BoardProviderGlyph provider={provider} />
        {projectLabel ? (
          <span className="board-pill" title={projectLabel}>{projectLabel}</span>
        ) : null}
        {item.worktree && !item.worktree.isMain ? (
          <span className="board-pill" title={item.worktree.path}>
            <Icon name="message-branch" size={11} />
            <span>{item.worktree.branch ?? 'detached'}</span>
            {item.worktree.dirtyFileCount > 0 ? <strong>·{item.worktree.dirtyFileCount}</strong> : null}
          </span>
        ) : null}
        {pr ? (
          <span
            className={`board-pill ${ciFailCount > 0 || pr.prMergeable === 'CONFLICTING' ? 'tone-danger' : pr.prState === 'OPEN' ? 'tone-review' : ''}`}
            title={pr.prTitle ?? `PR #${pr.prNumber}`}
          >
            <Icon name="pull-request" size={11} />
            <span>#{pr.prNumber}</span>
          </span>
        ) : null}
        {item.workers.total > 0 ? (
          <span className={`board-pill ${item.workers.failed > 0 ? 'tone-danger' : item.workers.running > 0 ? 'tone-warning' : ''}`}>
            <span>Worker {item.workers.running > 0 ? `${item.workers.running}/${item.workers.total}` : item.workers.total}</span>
          </span>
        ) : null}
        {topReason ? (
          <span className={`board-pill ${topReason === 'task_failed' || topReason === 'ci_failed' || topReason === 'pr_conflict' || topReason === 'verify_failed' ? 'tone-danger' : topReason === 'unseen_review' ? 'tone-review' : 'tone-warning'}`}>
            {BOARD_ATTENTION_LABELS[topReason]}
          </span>
        ) : null}
        {item.dueDate ? (
          <span className="board-pill">{formatBoardDueDate(item.dueDate)}</span>
        ) : null}
        <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {item.latestTask?.status === 'queued' ? (
            <span>启动中…</span>
          ) : (
            <span>{formatBoardRelativeTime(item.updatedAt || item.createdAt)}</span>
          )}
          <BoardStatusGlyph column={activeColumn} size={12} />
        </span>
      </span>
    </button>
  );
}

export function KanbanView({
  items,
  projects,
  activeProjectId,
  boardMode,
  globalLayout,
  needsReviewOnly,
  doneExpanded,
  revealReviewFold,
  searchQuery,
  searchInputRef,
  selectedItemId,
  onSearchChange,
  onBoardModeChange,
  onGlobalLayoutChange,
  onToggleNeedsReview,
  onToggleDoneExpanded,
  onToggleReviewFold,
  onSelectProject,
  onSelectItem,
  onDoubleClickItem,
  onContextMenu,
  onNewDraft,
  onDispatchItem,
  onMoveToColumn,
  onReorderDrafts,
  onNotify,
}: {
  items: readonly BoardItemSnapshot[];
  projects: readonly SidebarProject[];
  activeProjectId: string | null;
  boardMode: BoardMode;
  globalLayout: BoardGlobalLayout;
  needsReviewOnly: boolean;
  doneExpanded: boolean;
  revealReviewFold: boolean;
  searchQuery: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  selectedItemId: string | null;
  onSearchChange(query: string): void;
  onBoardModeChange(mode: BoardMode): void;
  onGlobalLayoutChange(layout: BoardGlobalLayout): void;
  onToggleNeedsReview(): void;
  onToggleDoneExpanded(): void;
  onToggleReviewFold(): void;
  onSelectProject(projectId: string): void;
  onSelectItem(id: string): void;
  onDoubleClickItem(item: BoardItemSnapshot): void;
  onContextMenu(item: BoardItemSnapshot, event: MouseEvent): void;
  onNewDraft(projectId: string | null): void;
  onDispatchItem(item: BoardItemSnapshot): Promise<void>;
  onMoveToColumn(item: BoardItemSnapshot, column: BoardColumn): Promise<void>;
  onReorderDrafts(orderedIds: string[]): Promise<void>;
  onNotify(message: string, tone?: 'info' | 'error'): void;
}) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropColumn, setDropColumn] = useState<BoardColumn | null>(null);

  const projectById = new Map(projects.map(p => [p.id, p]));
  const columns = projectBoardColumns(items, boardMode);

  function moveDraftWithKeyboard(item: BoardItemSnapshot, columnItems: readonly BoardItemSnapshot[], event: KeyboardEvent<HTMLButtonElement>) {
    if (item.column !== 'draft' || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const index = columnItems.findIndex(c => c.id === item.id);
    const neighborIndex = event.key === 'ArrowUp' ? index - 1 : index + 1;
    if (index < 0 || neighborIndex < 0 || neighborIndex >= columnItems.length) return;
    const ids = columnItems.map(c => c.id);
    const [removed] = ids.splice(index, 1);
    ids.splice(neighborIndex, 0, removed!);
    void onReorderDrafts(ids);
  }

  async function handleDrop(event: DragEvent, targetColumn: BoardColumn, draftItems: readonly BoardItemSnapshot[]) {
    event.preventDefault();
    setDropColumn(null);
    const id = draggingId ?? event.dataTransfer.getData('text/echora-board-item');
    setDraggingId(null);
    const item = items.find(c => c.id === id);
    if (!item) return;

    if (targetColumn === 'draft' && item.column === 'draft') {
      const overId = (event.target as HTMLElement).closest<HTMLElement>('[data-board-card-id]')?.dataset.boardCardId;
      if (overId && overId !== id) {
        const ids = draftItems.map(c => c.id);
        const fromIdx = ids.indexOf(id);
        const toIdx = ids.indexOf(overId);
        if (fromIdx >= 0 && toIdx >= 0) {
          ids.splice(fromIdx, 1);
          ids.splice(toIdx, 0, id);
          await onReorderDrafts(ids);
        }
      }
      return;
    }

    if (targetColumn === 'in_progress' && item.column === 'draft') {
      await onDispatchItem(item);
      return;
    }

    if (targetColumn === 'done') {
      await onMoveToColumn(item, 'done');
      return;
    }

    if (item.column === 'done' && targetColumn === 'draft') {
      await onMoveToColumn(item, 'draft');
      return;
    }

    onNotify(
      targetColumn === 'needs_attention'
        ? '「待介入」列由运行失败、PR 冲突或审批阻塞状态自动派生。'
        : targetColumn === 'in_review'
          ? '「待审查」列由未审查提交、工作树变更或开启中的 PR 自动派生。'
          : '请使用卡片右键菜单或详情抽屉调整此状态。',
      'info',
    );
  }

  const filterBar = (
    <div className="board-filterbar">
      <label className="board-search-input-wrap">
        <Icon name="search" size={13} />
        <input
          ref={searchInputRef}
          type="search"
          aria-label="搜索看板卡片"
          placeholder="搜索标题、分支、PR 编号… (按 / 聚焦)"
          value={searchQuery}
          onChange={e => onSearchChange(e.target.value)}
        />
      </label>
      <BoardSegmentedControl<BoardMode>
        label="看板列模式"
        value={boardMode}
        options={[
          { value: 'attention', label: 'Attention (5列)' },
          { value: 'classic', label: 'Classic (3列)' },
        ]}
        onChange={onBoardModeChange}
      />
      {activeProjectId === null ? (
        <BoardSegmentedControl<BoardGlobalLayout>
          label="全局分组方式"
          value={globalLayout}
          options={[
            { value: 'status', label: '按状态列' },
            { value: 'projects', label: '按项目泳道' },
          ]}
          onChange={onGlobalLayoutChange}
        />
      ) : null}
      <label className="board-filter-checkbox">
        <input type="checkbox" checked={needsReviewOnly} onChange={onToggleNeedsReview} />
        <span>仅看需审阅</span>
      </label>
    </div>
  );

  if (activeProjectId === null && globalLayout === 'projects') {
    const projectLanes = projects
      .map(project => ({
        project,
        cards: sortBoardItemsForColumn(
          items.filter(item => resolveItemProjectId(item, projects) === project.id),
          'needs_attention',
        ),
      }))
      .filter(entry => entry.cards.length > 0);

    return (
      <div className="board-content">
        {filterBar}
        {projectLanes.length === 0 ? (
          <div className="board-placeholder-lens">
            <Icon name="navigation-board" size={24} />
            <div>看板暂无匹配任务</div>
            <p>草稿、进行中会话、隔离工作树和待审 PR 都会自动汇聚于此。</p>
          </div>
        ) : (
          <div className="board-kanban-columns">
            {projectLanes.map(({ project, cards }) => (
              <section className="board-column" key={project.id}>
                <header className="board-column-header">
                  <button
                    type="button"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: 1, textAlign: 'left', padding: '2px 4px' }}
                    onClick={() => onSelectProject(project.id)}
                  >
                    <Icon name="folder" size={14} />
                    <h3 className="truncate">{project.name}</h3>
                    <span className="board-column-count">{cards.length}</span>
                  </button>
                  <button
                    type="button"
                    className="board-icon-btn"
                    aria-label={`在 ${project.name} 新建任务`}
                    title={`在 ${project.name} 新建任务`}
                    onClick={() => onNewDraft(project.id)}
                  >
                    <Icon name="pr-plus" size={14} />
                  </button>
                </header>
                <div className="board-column-list">
                  {cards.slice(0, 20).map(item => (
                    <BoardCardItem
                      key={item.id}
                      item={item}
                      selected={selectedItemId === item.id}
                      onSelect={() => onSelectItem(item.id)}
                      onDoubleClick={() => onDoubleClickItem(item)}
                      onContextMenu={e => onContextMenu(item, e)}
                    />
                  ))}
                  {cards.length > 20 ? (
                    <button type="button" className="board-secondary-btn" onClick={() => onSelectProject(project.id)}>
                      查看全部 {cards.length} 项
                    </button>
                  ) : null}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    );
  }

  const draftColumnItems = columns.find(c => c.id === 'draft')?.items ?? [];

  return (
    <div className="board-content">
      {filterBar}
      <div className="board-kanban-columns">
        {columns.map(col => {
          const expanded = col.id === 'done' ? doneExpanded : col.id === 'in_review' ? revealReviewFold : true;
          const cap = col.id === 'done' && !expanded
            ? 12
            : col.id === 'in_review' && !expanded
              ? 6
              : 30;
          const visible = expanded ? col.items : col.items.slice(0, cap);
          const hiddenCount = col.items.length - visible.length;
          const canDrop = col.id === 'draft' || col.id === 'in_progress' || col.id === 'done';

          return (
            <section
              key={col.id}
              className={`board-column ${dropColumn === col.id ? 'is-drop-target' : ''}`}
              onDragOver={event => {
                if (canDrop && draggingId) {
                  event.preventDefault();
                  setDropColumn(col.id);
                }
              }}
              onDragLeave={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setDropColumn(null);
                }
              }}
              onDrop={event => void handleDrop(event, col.id, draftColumnItems)}
            >
              <header className="board-column-header">
                <BoardStatusGlyph column={col.id} size={14} />
                <h3>{col.label}</h3>
                <span className="board-column-count">{col.items.length}</span>
                {col.id === 'draft' ? (
                  <button
                    type="button"
                    className="board-icon-btn"
                    style={{ marginLeft: 'auto' }}
                    aria-label="新建草稿"
                    title="新建草稿"
                    onClick={() => onNewDraft(activeProjectId)}
                  >
                    <Icon name="pr-plus" size={14} />
                  </button>
                ) : null}
              </header>
              <div className="board-column-list">
                {visible.map(item => {
                  const pId = activeProjectId === null ? resolveItemProjectId(item, projects) : null;
                  const pName = pId ? projectById.get(pId)?.name ?? null : null;
                  return (
                    <BoardCardItem
                      key={item.id}
                      item={item}
                      column={col.id}
                      projectLabel={pName}
                      selected={selectedItemId === item.id}
                      draggable={item.column === 'draft' || item.column === 'done'}
                      dragging={draggingId === item.id}
                      onSelect={() => onSelectItem(item.id)}
                      onDoubleClick={() => onDoubleClickItem(item)}
                      onContextMenu={e => onContextMenu(item, e)}
                      onKeyDown={e => moveDraftWithKeyboard(item, col.items, e)}
                      onDragStart={event => {
                        event.dataTransfer.setData('text/echora-board-item', item.id);
                        event.dataTransfer.effectAllowed = 'move';
                        setDraggingId(item.id);
                      }}
                      onDragEnd={() => {
                        setDraggingId(null);
                        setDropColumn(null);
                      }}
                    />
                  );
                })}
                {col.items.length === 0 ? (
                  <div className="board-empty-column">暂无卡片</div>
                ) : null}
                {hiddenCount > 0 ? (
                  <button
                    type="button"
                    className="board-secondary-btn"
                    onClick={col.id === 'done' ? onToggleDoneExpanded : onToggleReviewFold}
                  >
                    展开其余 {hiddenCount} 项
                  </button>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
