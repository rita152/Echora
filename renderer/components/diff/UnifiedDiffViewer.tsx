import { memo, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { GitHubComment } from '../../../desktop/contracts.js';
import { Icon } from '../../Icon';
import { FileGlyph } from '../../WorkspaceFiles';
import { changedFiles, diffHunkHeader } from '../../workspace-diff';
import { DiffInlineThread } from './DiffInlineThread';
import { DiffToolbar, type DiffToolbarScopeOption } from './DiffToolbar';
import '../../workspace-changes.css';
import './unified-diff.css';

export interface UnifiedDiffViewerProps {
  patch: string | null;
  loading?: boolean;
  error?: string | null;
  truncated?: boolean;
  scopes?: readonly DiffToolbarScopeOption[];
  activeScope?: string;
  onSelectScope?(scope: string): void;
  onRefresh?(): void;
  onOpenFile?(path: string): void;
  onAskAboutFile?(path: string): void;
  selectable?: boolean;
  selectedFiles?: ReadonlySet<string>;
  onToggleFileSelection?(path: string): void;
  onToggleAllFiles?(allPaths: readonly string[]): void;
  reviewComments?: readonly GitHubComment[];
  onReplyThread?(commentId: string, body: string): Promise<void>;
  onToggleThreadResolved?(threadId: string, resolved: boolean): Promise<void>;
  banner?: ReactNode;
  defaultTreeOpen?: boolean;
}

export function UnifiedDiffViewer({
  patch,
  loading = false,
  error = null,
  truncated = false,
  scopes,
  activeScope,
  onSelectScope,
  onRefresh,
  onOpenFile,
  onAskAboutFile,
  selectable = false,
  selectedFiles,
  onToggleFileSelection,
  onToggleAllFiles,
  reviewComments = [],
  onReplyThread,
  onToggleThreadResolved,
  banner,
  defaultTreeOpen = true,
}: UnifiedDiffViewerProps) {
  const [treeOpen, setTreeOpen] = useState(defaultTreeOpen);
  const [wrap, setWrap] = useState(false);
  const [split, setSplit] = useState(false);
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const [copyError, setCopyError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const files = useMemo(() => changedFiles(patch ?? ''), [patch]);
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const allCollapsed = files.length > 0 && files.every(file => collapsed.has(file.path));

  const threadsByFileLine = useMemo(() => {
    const byFile = new Map<
      string,
      Map<number, Array<{ threadId: string | null; isResolved: boolean; comments: GitHubComment[] }>>
    >();
    const threadGroups = new Map<string, GitHubComment[]>();
    for (const comment of reviewComments) {
      if (!comment.path) continue;
      const key = comment.threadId || `${comment.path}:${comment.line ?? 0}:${comment.id}`;
      const existing = threadGroups.get(key) ?? [];
      existing.push(comment);
      threadGroups.set(key, existing);
    }
    for (const comments of threadGroups.values()) {
      const first = comments[0]!;
      const filePath = first.path!;
      const line = first.line ?? 0;
      let lineMap = byFile.get(filePath);
      if (!lineMap) {
        lineMap = new Map();
        byFile.set(filePath, lineMap);
      }
      const list = lineMap.get(line) ?? [];
      list.push({
        threadId: first.threadId,
        isResolved: comments.some(c => c.isResolved === true),
        comments,
      });
      lineMap.set(line, list);
    }
    return byFile;
  }, [reviewComments]);

  function toggleCollapseAll() {
    setCollapsed(allCollapsed ? new Set() : new Set(files.map(file => file.path)));
  }

  function toggleFile(path: string) {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function jumpToFile(path: string) {
    const idx = files.findIndex(file => file.path === path);
    if (idx >= 0) {
      rootRef.current?.querySelector(`[data-file-index="${idx}"]`)?.scrollIntoView({ block: 'start' });
    }
  }

  const effectiveError = error ?? copyError;
  const selectedCount = selectedFiles ? files.filter(file => selectedFiles.has(file.path)).length : 0;

  return (
    <div className="workspace-changes udv-root" ref={rootRef}>
      <DiffToolbar
        scopes={scopes}
        activeScope={activeScope}
        onSelectScope={onSelectScope}
        files={files}
        additions={additions}
        deletions={deletions}
        patch={patch}
        wrap={wrap}
        onToggleWrap={() => setWrap(value => !value)}
        split={split}
        onToggleSplit={() => setSplit(value => !value)}
        allCollapsed={allCollapsed}
        onToggleCollapseAll={toggleCollapseAll}
        treeOpen={treeOpen}
        onToggleTree={() => setTreeOpen(value => !value)}
        onRefresh={onRefresh}
        onJumpToFile={jumpToFile}
        onCopyApplyError={setCopyError}
        selectable={selectable}
        selectedCount={selectedCount}
        onToggleSelectAll={onToggleAllFiles ? () => onToggleAllFiles(files.map(f => f.path)) : undefined}
      />

      {banner}

      {truncated && (
        <div className="udv-truncated-banner" role="status">
          差异内容过大，已截断部分输出。
        </div>
      )}

      <div className="changes-body">
        <div className={`changes-diffs ${wrap ? 'wrap' : ''} ${split ? 'split' : ''}`}>
          {effectiveError && !files.length ? (
            <div className="changes-empty changes-failed" role="alert" title={effectiveError}>
              <h3>无法加载更改</h3>
              <p>刷新以尝试重新加载更改</p>
              {onRefresh && (
                <button type="button" onClick={onRefresh}>
                  重试
                </button>
              )}
            </div>
          ) : !files.length ? (
            <div className="changes-empty">
              <Icon name="panel-review" size={64} />
              <h3>{loading || patch === null ? '正在加载更改…' : '尚无文件更改'}</h3>
              <p>此项目中的更改将显示在此处。</p>
            </div>
          ) : (
            <>
              {effectiveError && (
                <div className="panel-error" role="alert">
                  {effectiveError}
                </div>
              )}
              {files.map((file, index) => {
                const fileThreads = threadsByFileLine.get(file.path);
                return (
                  <section className="changes-file" data-file-index={index} key={file.path}>
                    <header>
                      {selectable && onToggleFileSelection && (
                        <input
                          type="checkbox"
                          className="udv-file-checkbox"
                          aria-label={`选择暂存 ${file.path}`}
                          checked={selectedFiles?.has(file.path) ?? false}
                          onChange={() => onToggleFileSelection(file.path)}
                        />
                      )}
                      <button
                        type="button"
                        aria-label={`${collapsed.has(file.path) ? '展开' : '折叠'} ${file.path}`}
                        aria-expanded={!collapsed.has(file.path)}
                        onClick={() => toggleFile(file.path)}
                      >
                        <Icon
                          name={collapsed.has(file.path) ? 'review-chevron-right' : 'chevron-down'}
                          size={12}
                        />
                        <FileGlyph path={file.path} />
                        <span>{file.path}</span>
                      </button>
                      <span className="changes-counts">
                        <b>+{file.additions}</b>
                        <i>-{file.deletions}</i>
                      </span>
                      <div className="udv-file-actions">
                        {onAskAboutFile && (
                          <button
                            type="button"
                            title="询问变更原因"
                            aria-label={`询问 ${file.path} 的变更`}
                            onClick={() => onAskAboutFile(file.path)}
                          >
                            <Icon name="side-chat" size={14} />
                          </button>
                        )}
                        {onOpenFile && (
                          <button
                            type="button"
                            aria-label={`打开 ${file.path}`}
                            title={`打开 ${file.path}`}
                            onClick={() => onOpenFile(file.path)}
                          >
                            <Icon name="review-open" />
                          </button>
                        )}
                      </div>
                    </header>
                    {!collapsed.has(file.path) && (
                      <DiffLines
                        lines={file.lines}
                        split={split}
                        threadsByLine={fileThreads}
                        onReplyThread={onReplyThread}
                        onToggleThreadResolved={onToggleThreadResolved}
                      />
                    )}
                  </section>
                );
              })}
            </>
          )}
        </div>

        {treeOpen && files.length > 0 && (
          <div className="changes-tree" role="tree" aria-label="更改文件">
            {files.map(file => (
              <button type="button" role="treeitem" key={file.path} onClick={() => jumpToFile(file.path)}>
                <FileGlyph path={file.path} />
                <span>{file.path}</span>
                <b>+{file.additions}</b>
                <i>-{file.deletions}</i>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const diffLinesPerBlock = 64;

const DiffLines = memo(function DiffLines({
  lines,
  split,
  threadsByLine,
  onReplyThread,
  onToggleThreadResolved,
}: {
  lines: string[];
  split: boolean;
  threadsByLine?: Map<number, Array<{ threadId: string | null; isResolved: boolean; comments: GitHubComment[] }>>;
  onReplyThread?(commentId: string, body: string): Promise<void>;
  onToggleThreadResolved?(threadId: string, resolved: boolean): Promise<void>;
}) {
  const blocks: ReactNode[][] = [];
  let oldLine = 0;
  let newLine = 0;
  const renderedLines = new Set<number>();

  for (const [index, line] of lines.entries()) {
    if (index % diffLinesPerBlock === 0) blocks.push([]);
    const block = blocks.at(-1)!;
    const hunk = diffHunkHeader.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      block.push(
        <div key={index} className="changes-hunk">
          {line}
        </div>,
      );
      continue;
    }
    const addition = line.startsWith('+');
    const deletion = line.startsWith('-');
    const meta = line.startsWith('\\');
    const previous = addition || meta ? '' : oldLine++;
    const next = deletion || meta ? '' : newLine++;

    if (split) {
      const text = line.slice(1);
      block.push(
        <div
          key={index}
          className={`changes-line udv-split-row ${addition ? 'added' : deletion ? 'deleted' : ''}`}
        >
          <span className="old-line">{previous}</span>
          <code className="udv-split-old">{addition ? '' : text || ' '}</code>
          <span className="new-line">{next}</span>
          <code className="udv-split-new">{deletion ? '' : text || ' '}</code>
        </div>,
      );
    } else {
      block.push(
        <div key={index} className={`changes-line ${addition ? 'added' : deletion ? 'deleted' : ''}`}>
          <span className="old-line">{previous}</span>
          <span className="new-line">{next}</span>
          <code>{line || ' '}</code>
        </div>,
      );
    }

    if (typeof next === 'number' && threadsByLine?.has(next) && !renderedLines.has(next)) {
      renderedLines.add(next);
      for (const [tIdx, thread] of threadsByLine.get(next)!.entries()) {
        block.push(
          <DiffInlineThread
            key={`thread-${next}-${tIdx}`}
            threadId={thread.threadId}
            comments={thread.comments}
            isResolved={thread.isResolved}
            onReply={onReplyThread}
            onToggleResolved={onToggleThreadResolved}
          />,
        );
      }
    }
  }

  return (
    <div className="changes-code">
      {blocks.map((block, index) => (
        <div
          key={index}
          className="changes-code-block"
          style={{ '--changes-line-count': block.length } as CSSProperties}
        >
          {block}
        </div>
      ))}
    </div>
  );
});
