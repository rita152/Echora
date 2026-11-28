import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import type { BoardItemSnapshot } from '../../../desktop/contracts.js';
import { Icon } from '../../Icon.js';
import type { SidebarProject } from '../../sidebar-state.js';
import { BoardProviderGlyph, BoardStatusGlyph, extractModelProvider } from '../board-glyphs.js';
import {
  BOARD_ATTENTION_LABELS,
  BOARD_COLUMN_LABELS,
  BOARD_PRIORITY_LABELS,
  formatBoardDueDate,
  formatBoardRelativeTime,
  resolveItemProjectId,
  sortBoardItemsForColumn,
} from '../board-model.js';

export function ListView({
  items,
  projects,
  doneExpanded,
  searchQuery,
  searchInputRef,
  selectedItemId,
  editingId,
  onSearchChange,
  onToggleDoneExpanded,
  onSelectItem,
  onDoubleClickItem,
  onContextMenu,
  onBeginRename,
  onFinishRename,
  onCancelRename,
  onToggleDone,
  onQuickAdd,
  onBatchAction,
}: {
  items: readonly BoardItemSnapshot[];
  projects: readonly SidebarProject[];
  doneExpanded: boolean;
  searchQuery: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  selectedItemId: string | null;
  editingId: string | null;
  onSearchChange(query: string): void;
  onToggleDoneExpanded(): void;
  onSelectItem(id: string): void;
  onDoubleClickItem(item: BoardItemSnapshot): void;
  onContextMenu(item: BoardItemSnapshot, event: MouseEvent): void;
  onBeginRename(id: string): void;
  onFinishRename(id: string, title: string): void;
  onCancelRename(): void;
  onToggleDone(item: BoardItemSnapshot): void;
  onQuickAdd(title: string, openInspector: boolean): Promise<void>;
  onBatchAction(ids: string[], action: 'done' | 'archive' | 'delete'): Promise<void>;
}) {
  const [quickTitle, setQuickTitle] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const editRef = useRef<HTMLInputElement>(null);
  const projectById = new Map(projects.map(p => [p.id, p]));

  useEffect(() => {
    if (!editingId) return;
    const item = items.find(i => i.id === editingId);
    if (!item) return;
    setEditTitle(item.title);
    window.requestAnimationFrame(() => {
      editRef.current?.focus();
      editRef.current?.select();
    });
  }, [editingId]);

  useEffect(() => {
    const validIds = new Set(items.map(i => i.id));
    setCheckedIds(current => {
      const next = current.filter(id => validIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [items]);

  const attentionItems = sortBoardItemsForColumn(items.filter(i => i.column === 'needs_attention'), 'needs_attention');
  const reviewItems = sortBoardItemsForColumn(items.filter(i => i.column === 'in_review'), 'in_review');
  const inProgressItems = sortBoardItemsForColumn(items.filter(i => i.column === 'in_progress'), 'in_progress');
  const draftItems = sortBoardItemsForColumn(items.filter(i => i.column === 'draft'), 'draft');
  const doneItems = sortBoardItemsForColumn(items.filter(i => i.column === 'done'), 'done');
  const visibleDone = doneExpanded ? doneItems : doneItems.slice(0, 4);

  function toggleChecked(id: string) {
    setCheckedIds(current => current.includes(id) ? current.filter(x => x !== id) : [...current, id]);
  }

  function renderRow(item: BoardItemSnapshot) {
    const isChecked = checkedIds.includes(item.id);
    const provider = extractModelProvider(item.session?.model ?? item.draftConfig?.model);
    const pId = resolveItemProjectId(item, projects);
    const pName = pId ? projectById.get(pId)?.name : null;
    const reason = item.attentionReasons[0];

    return (
      <div
        key={item.id}
        role="listitem"
        tabIndex={0}
        aria-label={item.title}
        className={`board-list-row ${item.column === 'done' ? 'is-done' : ''} ${selectedItemId === item.id ? 'is-selected' : ''}`}
        onClick={() => onSelectItem(item.id)}
        onDoubleClick={() => onDoubleClickItem(item)}
        onContextMenu={e => onContextMenu(item, e)}
        onKeyDown={e => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'F2') {
            e.preventDefault();
            onBeginRename(item.id);
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectItem(item.id);
          }
        }}
      >
        <input
          type="checkbox"
          aria-label={`选择 ${item.title}`}
          checked={isChecked}
          onClick={e => e.stopPropagation()}
          onChange={() => toggleChecked(item.id)}
        />
        <button
          type="button"
          className="board-icon-btn"
          style={{ width: 22, height: 22 }}
          aria-label={item.column === 'done' ? '标记为未完成' : '标记为已完成'}
          onClick={e => {
            e.stopPropagation();
            onToggleDone(item);
          }}
        >
          <BoardStatusGlyph column={item.column} size={16} />
        </button>

        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
          {editingId === item.id ? (
            <input
              ref={editRef}
              aria-label="编辑任务标题"
              value={editTitle}
              style={{ flex: 1, minWidth: 0, padding: '2px 6px', borderRadius: 6, border: '1px solid var(--ref-accent)', background: 'var(--ref-surface)', color: 'var(--board-text)' }}
              onClick={e => e.stopPropagation()}
              onChange={e => setEditTitle(e.target.value)}
              onBlur={() => {
                const trimmed = editTitle.trim();
                if (trimmed && trimmed !== item.title) onFinishRename(item.id, trimmed);
                else onCancelRename();
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const trimmed = editTitle.trim();
                  if (trimmed && trimmed !== item.title) onFinishRename(item.id, trimmed);
                  else onCancelRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  onCancelRename();
                }
              }}
            />
          ) : (
            <span
              className="truncate"
              style={{ fontWeight: 500 }}
              onDoubleClick={e => {
                e.stopPropagation();
                onBeginRename(item.id);
              }}
            >
              {item.title}
            </span>
          )}
          <span style={{ fontSize: 12, color: 'var(--board-muted)', flex: 'none' }}>
            {BOARD_COLUMN_LABELS[item.column]}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }}>
          {pName ? <span className="board-pill">{pName}</span> : null}
          {item.worktree && !item.worktree.isMain ? (
            <span className="board-pill">
              <Icon name="message-branch" size={11} />
              <span>{item.worktree.branch ?? 'detached'}</span>
            </span>
          ) : null}
          {item.githubLink?.prNumber != null ? (
            <span className="board-pill tone-review">#{item.githubLink.prNumber}</span>
          ) : null}
          {reason ? (
            <span className="board-pill tone-warning">{BOARD_ATTENTION_LABELS[reason]}</span>
          ) : null}
          {item.priority !== 'none' ? (
            <span className="board-pill">{BOARD_PRIORITY_LABELS[item.priority]}</span>
          ) : null}
          {item.dueDate ? (
            <span className="board-pill">{formatBoardDueDate(item.dueDate)}</span>
          ) : null}
          <BoardProviderGlyph provider={provider} size={13} />
          <span style={{ fontSize: 11, color: 'var(--board-muted)', minWidth: 46, textAlign: 'right' }}>
            {formatBoardRelativeTime(item.updatedAt || item.createdAt)}
          </span>
        </div>
      </div>
    );
  }

  const groups = [
    { key: 'needs_attention', title: '待我介入', list: attentionItems },
    { key: 'in_review', title: '待审查', list: reviewItems },
    { key: 'in_progress', title: '执行中', list: inProgressItems },
    { key: 'draft', title: '待办 / 草稿', list: draftItems },
  ].filter(g => g.list.length > 0);

  return (
    <div className="board-content">
      <div className="board-filterbar">
        <label className="board-search-input-wrap">
          <Icon name="search" size={13} />
          <input
            ref={searchInputRef}
            type="search"
            aria-label="搜索任务列表"
            placeholder="过滤标题、分支、PR 编号… (按 / 聚焦)"
            value={searchQuery}
            onChange={e => onSearchChange(e.target.value)}
          />
        </label>
      </div>
      <div className="board-list-scroll">
        <div className="board-list-inner">
          {checkedIds.length > 0 ? (
            <div className="board-batch-bar">
              <span style={{ fontSize: 12, fontWeight: 500 }}>已选 {checkedIds.length} 项</span>
              <button type="button" className="board-secondary-btn" onClick={() => {
                void onBatchAction(checkedIds, 'done').then(() => setCheckedIds([]));
              }}>
                批量标记完成
              </button>
              <button type="button" className="board-secondary-btn" onClick={() => {
                void onBatchAction(checkedIds, 'archive').then(() => setCheckedIds([]));
              }}>
                批量归档
              </button>
              <button type="button" className="board-danger-btn" onClick={() => {
                void onBatchAction(checkedIds, 'delete').then(() => setCheckedIds([]));
              }}>
                批量删除
              </button>
              <button type="button" className="board-icon-btn" style={{ marginLeft: 'auto' }} onClick={() => setCheckedIds([])}>
                <Icon name="close-dialog" size={12} />
              </button>
            </div>
          ) : null}

          <form
            className="board-quick-add"
            onSubmit={async event => {
              event.preventDefault();
              const title = quickTitle.trim();
              if (!title) return;
              setQuickTitle('');
              await onQuickAdd(title, false);
            }}
          >
            <Icon name="pr-plus" size={14} />
            <input
              aria-label="快速新建草稿"
              placeholder="输入任务标题后按 Enter 保存草稿，或按 Tab 立即在详情中补充细节…"
              value={quickTitle}
              onChange={e => setQuickTitle(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Tab' && quickTitle.trim()) {
                  e.preventDefault();
                  const title = quickTitle.trim();
                  setQuickTitle('');
                  void onQuickAdd(title, true);
                }
              }}
            />
          </form>

          {groups.map(group => (
            <section key={group.key} role="list" aria-label={group.title}>
              <h2 className="board-list-group-title">{group.title} ({group.list.length})</h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {group.list.map(renderRow)}
              </div>
            </section>
          ))}

          {doneItems.length > 0 ? (
            <section role="list" aria-label="已完成">
              <h2 className="board-list-group-title">已完成 ({doneItems.length})</h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {visibleDone.map(renderRow)}
              </div>
              {doneItems.length > 4 ? (
                <button
                  type="button"
                  className="board-secondary-btn"
                  style={{ marginTop: 8 }}
                  onClick={onToggleDoneExpanded}
                >
                  {doneExpanded ? '收起已完成' : `显示全部 ${doneItems.length} 项已完成`}
                </button>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
