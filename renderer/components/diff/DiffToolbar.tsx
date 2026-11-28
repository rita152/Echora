import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import { FileGlyph } from '../../WorkspaceFiles';

export interface DiffToolbarScopeOption {
  id: string;
  label: string;
}

export interface DiffToolbarFileItem {
  path: string;
  additions: number;
  deletions: number;
}

export interface DiffToolbarProps {
  scopes?: readonly DiffToolbarScopeOption[];
  activeScope?: string;
  onSelectScope?(scope: string): void;
  files: readonly DiffToolbarFileItem[];
  additions: number;
  deletions: number;
  patch: string | null;
  wrap: boolean;
  onToggleWrap(): void;
  split: boolean;
  onToggleSplit(): void;
  allCollapsed: boolean;
  onToggleCollapseAll(): void;
  treeOpen: boolean;
  onToggleTree(): void;
  onRefresh?(): void;
  onJumpToFile(path: string): void;
  onCopyApplyError?(message: string): void;
  selectable?: boolean;
  selectedCount?: number;
  onToggleSelectAll?(): void;
}

export function DiffToolbar({
  scopes,
  activeScope,
  onSelectScope,
  files,
  additions,
  deletions,
  patch,
  wrap,
  onToggleWrap,
  split,
  onToggleSplit,
  allCollapsed,
  onToggleCollapseAll,
  treeOpen,
  onToggleTree,
  onRefresh,
  onJumpToFile,
  onCopyApplyError,
  selectable = false,
  selectedCount = 0,
  onToggleSelectAll,
}: DiffToolbarProps) {
  const [menu, setMenu] = useState<'options' | 'jump' | 'scope' | null>(null);
  const [query, setQuery] = useState('');
  const toolbarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!target.closest('.changes-popup, .changes-menu-trigger')) {
        setMenu(null);
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [menu]);

  const activeScopeLabel =
    scopes?.find(option => option.id === activeScope)?.label
    ?? scopes?.[0]?.label
    ?? '变更';

  const control = (label: string, icon: string, action: () => void, pressed = false) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={action}
    >
      <Icon name={icon} />
    </button>
  );

  return (
    <div ref={toolbarRef} className="udv-toolbar-root">
      <div className="changes-header">
        <div className="changes-capsule changes-source">
          {scopes && scopes.length > 0 && onSelectScope ? (
            <button
              type="button"
              className="changes-menu-trigger"
              aria-label="比较来源"
              aria-haspopup="menu"
              aria-expanded={menu === 'scope'}
              onClick={() => setMenu(value => (value === 'scope' ? null : 'scope'))}
            >
              {activeScopeLabel}
              <Icon name="chevron-down" size={12} />
            </button>
          ) : (
            <span className="udv-source-static">{activeScopeLabel}</span>
          )}
          {addsOrDelsVisible(additions, deletions) && (
            <span className="changes-counts">
              <b>+{additions}</b>
              <i>-{deletions}</i>
            </span>
          )}
        </div>
        {selectable && files.length > 0 && onToggleSelectAll && (
          <label className="udv-select-all">
            <input
              type="checkbox"
              checked={selectedCount > 0 && selectedCount === files.length}
              ref={node => {
                if (node) node.indeterminate = selectedCount > 0 && selectedCount < files.length;
              }}
              onChange={onToggleSelectAll}
            />
            <span>
              已选 {selectedCount}/{files.length}
            </span>
          </label>
        )}
        <div className="changes-spacer" />
        <div className="changes-capsule">
          <button
            type="button"
            className="changes-menu-trigger"
            aria-label="“变更”选项"
            title="“变更”选项"
            aria-haspopup="menu"
            aria-expanded={menu === 'options'}
            onClick={() => setMenu(value => (value === 'options' ? null : 'options'))}
          >
            <Icon name="review-options" />
          </button>
          <button
            type="button"
            className="changes-menu-trigger"
            aria-label="跳转到文件"
            title="跳转到文件"
            aria-haspopup="menu"
            aria-expanded={menu === 'jump'}
            onClick={() => setMenu(value => (value === 'jump' ? null : 'jump'))}
          >
            <Icon name="review-jump" />
          </button>
          <div className="changes-wide-controls">
            {onRefresh && control('刷新', 'review-refresh', onRefresh)}
            {control('自动换行', 'review-word-wrap', onToggleWrap, wrap)}
            {control(
              allCollapsed ? '展开全部差异' : '折叠全部差异',
              'review-collapse-all',
              onToggleCollapseAll,
            )}
            {control(
              split ? '切换到统一差异视图' : '切换到拆分差异视图',
              'review-split-diff',
              onToggleSplit,
              split,
            )}
          </div>
          {files.length > 0 &&
            control(treeOpen ? '隐藏文件' : '显示文件', 'pr-file-tree', onToggleTree, treeOpen)}
        </div>
      </div>

      {menu && (
        <div
          className={`changes-popup ${menu === 'scope' ? 'udv-popup-left' : ''}`}
          role="menu"
          aria-label={menu === 'options' ? '变更选项' : menu === 'scope' ? '比较来源' : '跳转到文件'}
        >
          {menu === 'scope' && scopes && onSelectScope ? (
            <>
              {scopes.map(option => (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={activeScope === option.id}
                  onClick={() => {
                    onSelectScope(option.id);
                    setMenu(null);
                  }}
                >
                  {option.label}
                  {activeScope === option.id && <Icon name="check" />}
                </button>
              ))}
            </>
          ) : menu === 'options' ? (
            <>
              <div className="changes-compact-controls">
                {onRefresh && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onRefresh();
                      setMenu(null);
                    }}
                  >
                    <Icon name="review-refresh" />
                    刷新
                  </button>
                )}
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={wrap}
                  onClick={() => {
                    onToggleWrap();
                    setMenu(null);
                  }}
                >
                  <Icon name="review-word-wrap" />
                  自动换行
                  {wrap && <Icon name="check" />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onToggleSplit();
                    setMenu(null);
                  }}
                >
                  <Icon name="review-split-diff" />
                  {split ? '切换到统一差异视图' : '切换到拆分差异视图'}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onToggleCollapseAll();
                    setMenu(null);
                  }}
                >
                  <Icon name="review-collapse-all" />
                  {allCollapsed ? '展开全部差异' : '折叠全部差异'}
                </button>
              </div>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(`git apply <<'ECHORA_PATCH'\n${patch ?? ''}ECHORA_PATCH\n`)
                    .catch(cause => onCopyApplyError?.(String(cause)));
                  setMenu(null);
                }}
              >
                <Icon name="review-copy-apply" />
                复制 git apply 命令
              </button>
            </>
          ) : (
            <>
              <input
                autoFocus
                aria-label="查找更改文件"
                placeholder="查找文件…"
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
              {files
                .filter(file => file.path.toLowerCase().includes(query.toLowerCase()))
                .map(file => (
                  <button
                    key={file.path}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onJumpToFile(file.path);
                      setMenu(null);
                    }}
                  >
                    <FileGlyph path={file.path} />
                    {file.path}
                  </button>
                ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function addsOrDelsVisible(additions: number, deletions: number): boolean {
  return additions + deletions > 0;
}
