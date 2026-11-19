import { useEffect, useRef, useState } from 'react';
import type { PullRequestList, PullRequestSummary } from '../desktop/contracts.js';
import type { SidebarProject } from './sidebar-state';
import { Icon } from './Icon';
import './pull-requests.css';

type LoadState = { status: 'loading' } | { status: 'ready'; result: PullRequestList } | { status: 'error'; message: string };
type ListMenu = 'filter' | 'sort' | 'more';
type StatusFilter = 'ALL' | PullRequestSummary['state'];
const statuses = [{ value: 'OPEN', label: 'Open' }, { value: 'CLOSED', label: 'Closed' }, { value: 'MERGED', label: 'Merged' }] as const;

export function PullRequestsPage({ projects, selectedProjectId, onProjectChange }: {
  projects: SidebarProject[];
  selectedProjectId: string | null;
  onProjectChange(id: string): void;
}) {
  const sources = projects.filter(project => project.hasSources);
  const project = sources.find(project => project.id === selectedProjectId) ?? sources[0] ?? null;
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<StatusFilter>('OPEN');
  const [newest, setNewest] = useState(false);
  const [menu, setMenu] = useState<ListMenu | null>(null);
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null);
  const [visible, setVisible] = useState(10);
  const [openError, setOpenError] = useState<string | null>(null);
  const controls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!project) return;
    let disposed = false;
    setLoad({ status: 'loading' }); setSelectedUrl(null); setVisible(10); setOpenError(null);
    void window.echora.listPullRequests(project.path).then(result => {
      if (!disposed) setLoad({ status: 'ready', result });
    }).catch(cause => { if (!disposed) setLoad({ status: 'error', message: String(cause) }); });
    return () => { disposed = true; };
  }, [project?.path, refresh]);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => { if (!controls.current?.contains(event.target as Node)) setMenu(null); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setMenu(null); } };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [menu]);
  const result = load.status === 'ready' ? load.result : null;
  const records = result?.status === 'ready' ? result.items : [];
  const normalized = query.trim().toLowerCase();
  const rows = records.filter(item => (status === 'ALL' || item.state === status)
    && (!normalized || `${item.title} ${item.number} ${item.author ?? ''} ${item.headRefName} ${item.baseRefName} ${item.url}`.toLowerCase().includes(normalized)))
    .sort((left, right) => newest ? right.number - left.number : right.updatedAt.localeCompare(left.updatedAt));
  const selected = records.find(item => item.url === selectedUrl) ?? null;
  function clearFilters() { setQuery(''); setStatus('OPEN'); setVisible(10); setMenu(null); }
  function toggleMenu(next: ListMenu) { setMenu(current => current === next ? null : next); }
  async function openInBrowser(url: string) {
    try { await window.echora.openExternal(url); setOpenError(null); }
    catch (cause) { setOpenError(String(cause)); }
  }
  return <section id="pull-requests-page" className="pull-requests-page" aria-label="Pull requests">
    <div className="pr-list-pane">
      <header className="pr-list-header">
        <div className="pr-list-toolbar"><h1>Code review</h1>
          <div ref={controls} className="pr-list-controls">
            <button id="pr-sort" aria-label={newest ? 'Sort: Newest' : 'Sort: Recently updated'} aria-haspopup="menu" aria-expanded={menu === 'sort'} onClick={() => toggleMenu('sort')}><Icon name="review-sort" size={14} /></button>
            <button id="pr-filter" aria-label="Filter" aria-haspopup="menu" aria-expanded={menu === 'filter'} onClick={() => toggleMenu('filter')}><Icon name="review-filter" size={14} />{status !== 'OPEN' && <i />}</button>
            <button id="pr-more" aria-label="More code review actions" aria-haspopup="menu" aria-expanded={menu === 'more'} onClick={() => toggleMenu('more')}><Icon name="review-more" size={14} /></button>
            {menu && <div className="pr-list-menu" role="menu" aria-label={menu === 'filter' ? 'Filter' : menu === 'sort' ? 'Sort' : 'More code review actions'}>
              {menu === 'filter' ? <><div className="pr-menu-caption">Status</div>{statuses.map(choice => <button key={choice.value} role="menuitemcheckbox" aria-checked={status === choice.value}
                onClick={() => { setStatus(status === choice.value ? 'ALL' : choice.value); setVisible(10); setMenu(null); }}>
                <Icon name={choice.value === 'MERGED' ? 'pr-status-merged' : choice.value === 'CLOSED' ? 'pr-status-closed' : 'pr-status-open'} size={14} />
                <span>{choice.label}</span>{status === choice.value && <Icon name="check" size={14} />}</button>)}</>
                : menu === 'sort' ? [false, true].map(value => <button key={String(value)} role="menuitemradio" aria-checked={newest === value}
                  onClick={() => { setNewest(value); setMenu(null); }}><span>{value ? 'Newest' : 'Recently updated'}</span>{newest === value && <Icon name="check" size={14} />}</button>)
                  : <><button role="menuitem" disabled={!project || load.status === 'loading'} onClick={() => { setRefresh(value => value + 1); setMenu(null); }}>Refresh</button><button role="menuitem" onClick={clearFilters}>Clear filters</button></>}
            </div>}
          </div>
        </div>
        <div className="pr-list-filters">
          <label className="pr-project-picker"><Icon name="pr-menu-repository" size={12} /><select aria-label="Projects" value={project?.id ?? ''} disabled={!sources.length}
            onChange={event => onProjectChange(event.target.value)}>{!sources.length && <option value="">All projects</option>}{sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></label>
          <label className="pr-search"><Icon name="search" size={12} /><input id="pr-search" aria-label="Search pull requests" placeholder="Search" value={query} onChange={event => { setQuery(event.target.value); setVisible(10); }} />
            {query && <button id="pr-clear-search" aria-label="Clear search" onClick={() => setQuery('')}><Icon name="pr-close" size={12} /></button>}</label>
        </div>
      </header>
      <div id="pr-list-scroll" className="pr-list-scroll">
        {!project ? <div className="pr-list-empty"><p>Add a project to view pull requests.</p></div>
          : load.status === 'loading' ? <div className="pr-list-loading" role="status" aria-label="Loading code review"><Icon name="pr-spinner" size={14} className="spin" /><span /></div>
            : load.status === 'error' ? <div className="pr-list-error"><p role="alert">{load.message}</p><button id="pr-retry-list" onClick={() => setRefresh(value => value + 1)}>Try again</button></div>
              : result?.status === 'unavailable' ? <div className="pr-list-empty"><p>{result.reason === 'no-origin' ? 'This project has no origin remote.' : 'This project is not a Git repository.'}</p></div>
                : rows.length === 0 ? <div className="pr-list-empty"><p>No pull requests found</p><small>Try another filter, or clear them.</small><button id="pr-empty-clear" onClick={clearFilters}>Clear filters</button></div>
                  : <>{rows.slice(0, visible).map(item => <button className="pr-list-row" key={item.url} id={`pr-row-${item.number}`} aria-label={item.title} aria-pressed={item.url === selectedUrl}
                    onClick={() => { setSelectedUrl(item.url); setOpenError(null); }}><strong>{item.title}</strong>
                    <span className="pr-row-meta"><Icon name={statusIcon(item)} size={14} className={`pr-state-${item.isDraft ? 'draft' : item.state.toLowerCase()}`} /><Icon name="folder" size={10} />
                      <span>{result?.status === 'ready' ? result.repository.split('/').at(-1) : ''}</span><span>{item.author ?? 'Deleted user'}</span><span>·</span><time dateTime={item.updatedAt}>{relativeAge(item.updatedAt)}</time><span className="pr-row-number">#{item.number}</span></span>
                  </button>)}{rows.length > visible && <button className="pr-show-more" onClick={() => setVisible(count => count + 10)}>Show more</button>}
                    {visible > 10 && <button className="pr-show-more" onClick={() => setVisible(10)}>Show less</button>}</>}
      </div>
    </div>
    <div className={`pr-detail-pane ${selected ? 'has-selection' : ''}`}>
      {selected ? <><header className="pr-detail-toolbar"><span>#{selected.number}</span><button aria-label="Open on GitHub" onClick={() => { void openInBrowser(selected.url); }}><Icon name="pr-open-browser" size={14} />Open on GitHub</button></header>
        <article className="pr-summary"><span className={`pr-summary-status pr-state-${selected.isDraft ? 'draft' : selected.state.toLowerCase()}`}><Icon name={statusIcon(selected)} size={14} />{selected.isDraft ? 'Draft' : selected.state === 'OPEN' ? 'Open' : selected.state === 'MERGED' ? 'Merged' : 'Closed'}</span><h2>{selected.title}</h2>
          <p>{selected.author ?? 'Deleted user'} · <time dateTime={selected.updatedAt}>{relativeAge(selected.updatedAt)}</time></p>
          <div className="pr-branches"><Icon name="pr-meta-branch" size={14} /><code>{selected.headRefName}</code><span>→</span><code>{selected.baseRefName}</code></div>
          {openError && <p role="alert" className="pr-open-error">{openError}</p>}
        </article></> : <div className="pr-detail-empty"><Icon name="pr-status-open" size={24} /><p>Select a pull request</p></div>}
    </div>
  </section>;
}

function statusIcon(item: PullRequestSummary): string {
  return item.state === 'MERGED' ? 'pr-status-merged' : item.state === 'CLOSED' ? 'pr-status-closed' : item.isDraft ? 'pr-status-draft' : 'pr-status-open';
}

function relativeAge(timestamp: string): string {
  const minutes = Math.max(1, Math.floor((Date.now() - Date.parse(timestamp)) / 60_000));
  return minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
