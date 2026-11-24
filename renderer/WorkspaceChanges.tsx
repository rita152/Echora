import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { lifecycleStageLabel, useSessionEnvironment, type OpenReviewTarget } from './ChatEnvironmentBar';
import { Icon } from './Icon';
import { FileGlyph } from './WorkspaceFiles';
import { changedFiles, diffHunkHeader } from './workspace-diff';
import './workspace-changes.css';

const scopeLabels = { uncommitted: '未提交', unstaged: '未暂存', staged: '已暂存' } as const;

export function WorkspaceChanges({
  sessionId,
  cwd,
  showRepository = true,
  showPullRequest = true,
  lastGitHubUpdateId = null,
  onOpenFile,
  onOpenReviewItem,
}: {
  sessionId: string;
  cwd?: string;
  showRepository?: boolean;
  showPullRequest?: boolean;
  lastGitHubUpdateId?: number | null;
  onOpenFile(path: string): void;
  onOpenReviewItem?(target: OpenReviewTarget): void;
}) {
  const [scope, setScope] = useState<'uncommitted' | 'unstaged' | 'staged'>('uncommitted');
  const [patch, setPatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [treeOpen, setTreeOpen] = useState(true);
  const [wrap, setWrap] = useState(false);
  const [split, setSplit] = useState(false);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [menu, setMenu] = useState<'options' | 'jump' | 'scope' | null>(null);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const { environment } = useSessionEnvironment(sessionId, lastGitHubUpdateId, null);
  const files = useMemo(() => changedFiles(patch ?? ''), [patch]);
  const adds = files.reduce((sum, file) => sum + file.additions, 0), dels = files.reduce((sum, file) => sum + file.deletions, 0);
  useEffect(() => {
    let cancelled = false;
    setError(null); setPatch(null);
    void window.echora.request<{ diff: string }>('GET', `/sessions/${sessionId}/workspace/diff?scope=${scope}`).then(result => { if (!cancelled) setPatch(result.diff); })
      .catch(cause => { if (!cancelled) setError(String(cause)); });
    return () => { cancelled = true; };
  }, [sessionId, generation, scope]);
  useEffect(() => {
    if (!menu) return;
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(null); };
    const outside = (event: PointerEvent) => { if (!(event.target as Element).closest('.changes-popup, .changes-menu-trigger')) setMenu(null); };
    document.addEventListener('keydown', key); document.addEventListener('pointerdown', outside);
    return () => { document.removeEventListener('keydown', key); document.removeEventListener('pointerdown', outside); };
  }, [menu]);
  const allCollapsed = files.length > 0 && files.every(file => collapsed.has(file.path));
  function collapseAll() { setCollapsed(allCollapsed ? new Set() : new Set(files.map(file => file.path))); setMenu(null); }
  function jump(path: string) { root.current!.querySelector(`[data-file-index="${files.findIndex(file => file.path === path)}"]`)?.scrollIntoView({ block: 'start' }); setMenu(null); }
  function toggle(path: string) { setCollapsed(current => { const next = new Set(current); if (next.has(path)) next.delete(path); else next.add(path); return next; }); }
  const control = (label: string, icon: string, action: () => void, pressed = false) => <button aria-label={label} title={label} aria-pressed={pressed} onClick={action}><Icon name={icon} /></button>;
  return <div className="workspace-changes" ref={root}>
    <div className="changes-header">
      <div className="changes-capsule changes-source"><button className="changes-menu-trigger" aria-label="比较来源" aria-haspopup="menu" aria-expanded={menu === 'scope'} onClick={() => setMenu(value => value === 'scope' ? null : 'scope')}>{scopeLabels[scope]}<Icon name="chevron-down" size={12} /></button>{adds + dels > 0 && <span className="changes-counts"><b>+{adds}</b><i>-{dels}</i></span>}</div>
      <div className="changes-spacer" />
      <div className="changes-capsule">
        <button className="changes-menu-trigger" aria-label="“变更”选项" title="“变更”选项" aria-haspopup="menu" aria-expanded={menu === 'options'} onClick={() => setMenu(value => value === 'options' ? null : 'options')}><Icon name="review-options" /></button>
        <button className="changes-menu-trigger" aria-label="跳转到文件" title="跳转到文件" aria-haspopup="menu" aria-expanded={menu === 'jump'} onClick={() => setMenu(value => value === 'jump' ? null : 'jump')}><Icon name="review-jump" /></button>
        <div className="changes-wide-controls">
          {control('刷新', 'review-refresh', () => setGeneration(value => value + 1))}
          {control('自动换行', 'review-word-wrap', () => setWrap(value => !value), wrap)}
          {control(allCollapsed ? '展开全部差异' : '折叠全部差异', 'review-collapse-all', collapseAll)}
          {control(split ? '切换到统一差异视图' : '切换到拆分差异视图', 'review-split-diff', () => setSplit(value => !value))}
        </div>
        {files.length > 0 && control(treeOpen ? '隐藏文件' : '显示文件','pr-file-tree',() => setTreeOpen(value => !value),treeOpen)}
      </div>
    </div>
    {menu && <div className="changes-popup" role="menu" aria-label={menu === 'options' ? '变更选项' : '跳转到文件'}>
      {menu === 'scope' ? <>{(['uncommitted', 'unstaged', 'staged'] as const).map(value => <button key={value} role="menuitemradio" aria-checked={scope === value} onClick={() => { setScope(value); setMenu(null); }}>{scopeLabels[value]}{scope === value && <Icon name="check" />}</button>)}</> : menu === 'options' ? <>
        <div className="changes-compact-controls">
          <button role="menuitem" onClick={() => { setGeneration(value => value + 1); setMenu(null); }}><Icon name="review-refresh" />刷新</button>
          <button role="menuitemcheckbox" aria-checked={wrap} onClick={() => { setWrap(value => !value); setMenu(null); }}><Icon name="review-word-wrap" />自动换行{wrap && <Icon name="check" />}</button>
          <button role="menuitem" onClick={() => { setSplit(value => !value); setMenu(null); }}><Icon name="review-split-diff" />{split ? '切换到统一差异视图' : '切换到拆分差异视图'}</button>
          <button role="menuitem" onClick={collapseAll}><Icon name="review-collapse-all" />{allCollapsed ? '展开全部差异' : '折叠全部差异'}</button>
        </div>
        <button role="menuitem" onClick={() => { void navigator.clipboard.writeText(`git apply <<'ECHORA_PATCH'\n${patch ?? ''}ECHORA_PATCH\n`).catch(cause => setError(String(cause))); setMenu(null); }}><Icon name="review-copy-apply" />复制 git apply 命令</button>
      </> : <><input autoFocus aria-label="查找更改文件" placeholder="查找文件…" value={query} onChange={event => setQuery(event.target.value)} />{files.filter(file => file.path.toLowerCase().includes(query.toLowerCase())).map(file => <button key={file.path} role="menuitem" onClick={() => jump(file.path)}><FileGlyph path={file.path} />{file.path}</button>)}</>}
    </div>}
    {environment && (environment.repository || environment.links.length > 0) && (showRepository || showPullRequest) && (
      <div className="changes-env-banner" aria-label="仓库与 PR 状态">
        {showRepository && environment.repository && (
          <button
            type="button"
            className="changes-env-badge"
            onClick={() => void window.echora.openExternal(environment.repository!.url)}
          >
            <Icon name="markdown-github" size={12} />
            <span>{environment.repository.label}</span>
            {environment.git.currentBranch && <span>· {environment.git.currentBranch}</span>}
          </button>
        )}
        {showPullRequest && environment.links.map(link => (
          <button
            key={link.id}
            type="button"
            className="changes-env-badge"
            onClick={() => {
              if (onOpenReviewItem && (link.prNumber !== null || link.issueNumber !== null)) {
                onOpenReviewItem({
                  kind: link.prNumber !== null ? 'pullRequest' : 'issue',
                  repository: link.repository,
                  number: link.prNumber ?? link.issueNumber!,
                  projectPath: cwd ?? link.sessionCwd,
                });
              } else if (link.prUrl ?? link.issueUrl) {
                void window.echora.openExternal((link.prUrl ?? link.issueUrl)!);
              }
            }}
          >
            <Icon name={link.prNumber !== null ? 'pull-request' : 'review-issue'} size={12} />
            <span>{link.prNumber !== null ? `PR #${link.prNumber}` : `Issue #${link.issueNumber}`}</span>
            <span>· {lifecycleStageLabel(link.stage)}</span>
            {link.checksSummary && link.checksSummary.total > 0 && (
              <span>
                · {link.checksSummary.failure > 0
                  ? `${link.checksSummary.failure} 失败`
                  : link.checksSummary.pending > 0
                    ? `${link.checksSummary.pending} 运行中`
                    : `${link.checksSummary.success}/${link.checksSummary.total} 通过`}
              </span>
            )}
          </button>
        ))}
      </div>
    )}
    <div className="changes-body">
      <div className={`changes-diffs ${wrap ? 'wrap' : ''} ${split ? 'split' : ''}`}>
        {error && !files.length ? <div className="changes-empty changes-failed" role="alert" title={error}><h3>无法加载更改</h3><p>刷新以尝试重新加载更改</p><button onClick={() => setGeneration(value => value + 1)}>重试</button></div>
          : !files.length ? <div className="changes-empty"><Icon name="panel-review" size={64} /><h3>{patch === null ? '正在加载更改…' : '尚无文件更改'}</h3><p>此项目中的更改将显示在此处。</p></div>
          : <>{error && <div className="panel-error" role="alert">{error}</div>}{files.map((file,index) => <section className="changes-file" data-file-index={index} key={file.path}>
            <header><button aria-label={`${collapsed.has(file.path) ? '展开' : '折叠'} ${file.path}`} aria-expanded={!collapsed.has(file.path)} onClick={() => toggle(file.path)}><Icon name={collapsed.has(file.path) ? 'review-chevron-right' : 'chevron-down'} size={12} /><FileGlyph path={file.path} /><span>{file.path}</span></button><span className="changes-counts"><b>+{file.additions}</b><i>-{file.deletions}</i></span><button aria-label={`打开 ${file.path}`} onClick={() => onOpenFile(file.path)}><Icon name="review-open" /></button></header>
            {!collapsed.has(file.path) && <DiffLines lines={file.lines} split={split} />}
          </section>)}</>}
      </div>
      {treeOpen && files.length > 0 && <div className="changes-tree" role="tree" aria-label="更改文件">{files.map(file => <button role="treeitem" key={file.path} onClick={() => jump(file.path)}><FileGlyph path={file.path} /><span>{file.path}</span><b>+{file.additions}</b><i>-{file.deletions}</i></button>)}</div>}
    </div>
  </div>;
}
const diffLinesPerBlock = 64;

const DiffLines = memo(function DiffLines({ lines, split }: { lines: string[]; split: boolean }) {
  const blocks: ReactNode[][] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const [index, line] of lines.entries()) {
    if (index % diffLinesPerBlock === 0) blocks.push([]);
    const block = blocks.at(-1)!;
    const hunk = diffHunkHeader.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      block.push(<div key={index} className="changes-hunk">{line}</div>);
      continue;
    }
    const addition = line.startsWith('+');
    const deletion = line.startsWith('-');
    const meta = line.startsWith('\\');
    const previous = addition || meta ? '' : oldLine++;
    const next = deletion || meta ? '' : newLine++;
    block.push(<div key={index} className={`changes-line ${addition ? 'added' : deletion ? 'deleted' : ''}`}>
      <span className="old-line">{previous}</span><span className="new-line">{next}</span>
      <code>{line || ' '}</code>
      {split && <code className="split-copy">{deletion ? '' : line}</code>}
    </div>);
  }
  return <div className="changes-code">{blocks.map((block, index) => (
    <div key={index} className="changes-code-block" style={{ '--changes-line-count': block.length } as CSSProperties}>
      {block}
    </div>
  ))}</div>;
});
