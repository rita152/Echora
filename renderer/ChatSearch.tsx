import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { SessionRecord } from '../src/domain.js';
import type { WorkspaceEntry } from '../src/workspace.js';
import { Icon } from './Icon';
import { workspaceRequest } from './workspace-request';
import './chat-search.css';

export type ChatSearchMode = 'chats' | 'files';
interface ChatMatch { session: SessionRecord; snippet: string | null }
type FileMatch = Pick<WorkspaceEntry, 'path' | 'kind'>;
type SearchState<T> = { status: 'loading' | 'ready'; query: string; items: T[] }
  | { status: 'error'; query: string; message: string };
type SearchRow = { kind: 'chat'; match: ChatMatch } | { kind: 'file'; match: FileMatch }
  | { kind: 'action'; action: typeof quickActions[number] };

const quickActions = [
  { id: 'new', label: 'New chat', shortcut: '⌘N', icon: 'command-new-chat' },
  { id: 'folder', label: 'Open folder', shortcut: '⌘O', icon: 'command-open-folder' },
  { id: 'files', label: 'Search files', shortcut: '⌘P', icon: 'command-search-files' },
] as const;
const chatSearchDebounceMs = 180;

export function ChatSearch({ sessions, activeSession, workspaceDirectory = '', initialMode = 'chats', onClose, onOpen, onNewChat,
  onOpenFolder, onOpenFile }: {
  /** Pinned chats followed by other active chats in update order. */
  sessions: SessionRecord[];
  activeSession: SessionRecord | null;
  workspaceDirectory?: string;
  initialMode?: ChatSearchMode;
  onClose(): void;
  onOpen(id: string): void;
  onNewChat(): void;
  onOpenFolder(): void;
  onOpenFile(file: { sessionId: string | null; cwd: string; path: string; kind: 'directory' | 'file' }): void;
}) {
  const [mode, setMode] = useState(initialMode);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [chats, setChats] = useState<SearchState<ChatMatch>>({ status: 'ready', query: '', items: [] });
  const [files, setFiles] = useState<SearchState<FileMatch>>({ status: 'ready', query: '', items: [] });
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(document.activeElement);
  const needle = query.trim();
  const workspace = activeSession?.cwd ?? workspaceDirectory;

  useEffect(() => {
    input.current!.focus();
    return () => { if (returnFocus.current instanceof HTMLElement) returnFocus.current.focus(); };
  }, []);
  useEffect(() => {
    let cancelled = false;
    if (mode === 'chats') {
      if (!needle) return;
      setChats({ status: 'loading', query: needle, items: [] });
      const timer = setTimeout(() => {
        void window.echora.request<ChatMatch[]>('GET', `/sessions/search?q=${encodeURIComponent(needle)}`)
          .then(items => { if (!cancelled) setChats({ status: 'ready', query: needle, items }); })
          .catch(cause => { if (!cancelled) setChats({ status: 'error', query: needle, message: String(cause) }); });
      }, chatSearchDebounceMs);
      return () => { cancelled = true; clearTimeout(timer); };
    } else if (!workspace) {
      setFiles({ status: 'error', query: needle, message: '当前会话没有可搜索的工作区目录' });
    } else if (!needle) {
      setFiles({ status: 'ready', query: '', items: [] });
    } else {
      setFiles({ status: 'loading', query: needle, items: [] });
      const path = workspaceRequest(activeSession?.id ?? null, workspace, 'search', { q: needle });
      const timer = setTimeout(() => {
        void window.echora.request<FileMatch[]>('GET', path)
          .then(items => { if (!cancelled) setFiles({ status: 'ready', query: needle, items }); })
          .catch(cause => { if (!cancelled) setFiles({ status: 'error', query: needle, message: String(cause) }); });
      }, chatSearchDebounceMs);
      return () => { cancelled = true; clearTimeout(timer); };
    }
    return () => { cancelled = true; };
  }, [mode, needle, activeSession?.id, workspace]);

  const chatMatches = !needle ? sessions.slice(0, 9).map(session => ({ session, snippet: null }))
    : chats.query === needle && chats.status === 'ready' ? chats.items.slice(0, 9) : [];
  const fileMatches = files.query === needle && files.status === 'ready' ? files.items : [];
  const actions = quickActions.filter(action => fuzzyIndices(action.label, needle) !== null);
  const rows: SearchRow[] = mode === 'files' ? fileMatches.map(match => ({ kind: 'file', match }))
    : [...chatMatches.map(match => ({ kind: 'chat' as const, match })), ...actions.map(action => ({ kind: 'action' as const, action }))];
  const selection = Math.min(selected, Math.max(0, rows.length - 1));
  const searchState = mode === 'chats' ? chats : files;
  const loading = !!needle && (searchState.query !== needle || searchState.status === 'loading');
  const error = searchState.query === needle && searchState.status === 'error' ? searchState.message : null;

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${selection}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selection]);

  function enterFiles() {
    setMode('files'); setQuery(''); setSelected(0);
    if (list.current) list.current.scrollTop = 0;
    input.current!.focus();
  }
  function activate(row: SearchRow) {
    if (row.kind === 'action' && row.action.id === 'files') { enterFiles(); return; }
    onClose();
    if (row.kind === 'chat') onOpen(row.match.session.id);
    else if (row.kind === 'file') onOpenFile({ sessionId: activeSession?.id ?? null, cwd: workspace, ...row.match });
    else if (row.action.id === 'new') onNewChat();
    else onOpenFolder();
  }
  function keyDown(event: KeyboardEvent) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.metaKey || event.ctrlKey) {
      const key = event.key.toLowerCase();
      if (key === 'p') { event.preventDefault(); enterFiles(); return; }
      if (key === 'n' || key === 'o') {
        event.preventDefault(); onClose();
        if (key === 'n') onNewChat(); else onOpenFolder();
        return;
      }
      const number = Number(event.key);
      if (number >= 1 && number <= 9) {
        const row = rows[number - 1];
        event.preventDefault();
        if (row?.kind === 'chat') activate(row);
      }
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setSelected(Math.max(0, Math.min(rows.length - 1, selection + (event.key === 'ArrowDown' ? 1 : -1))));
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (rows[selection]) activate(rows[selection]);
    }
    if (event.key === 'Tab') { event.preventDefault(); input.current!.focus(); }
  }

  return createPortal(<div className="chat-search-overlay" onMouseDown={event => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <section className="chat-search-panel" role="dialog" aria-modal="true" aria-label="Command menu" onKeyDown={keyDown}>
      <input ref={input} className="chat-search-input" role="combobox" aria-label={mode === 'chats' ? 'Search chats' : 'Search files'}
        aria-expanded="true" aria-controls="chat-search-results" aria-autocomplete="list"
        aria-activedescendant={rows.length ? `chat-search-row-${selection}` : undefined}
        value={query} placeholder={mode === 'chats' ? 'Search chats' : 'Search files'} onChange={event => {
          setQuery(event.target.value); setSelected(0);
          if (list.current) list.current.scrollTop = 0;
        }} />
      <div ref={list} className={`chat-search-list ${!needle && !loading ? 'initial' : ''}`} id="chat-search-results" role="listbox">
        {mode === 'files' ? <>
          {(fileMatches.length > 0 || !needle || loading || error) && <div className="chat-search-group" role="group" aria-label="Files">
            <div className="chat-search-group-header">Files</div>
            <div>
              {fileMatches.map((match, index) => {
                const name = match.path.split('/').at(-1)!;
                const directory = match.path.slice(0, Math.max(0, match.path.lastIndexOf('/')));
                return <button key={match.path} id={`chat-search-row-${index}`} data-index={index} className="chat-search-row chat-search-file"
                  role="option" aria-selected={selection === index} onMouseMove={() => setSelected(index)}
                  onMouseDown={event => event.preventDefault()} onClick={() => activate({ kind: 'file', match })}>
                  <Icon name={match.kind === 'directory' ? 'folder' : 'markdown-file-document'} />
                  <span className="chat-search-file-name"><MatchedText text={name} query={needle} /></span>
                  {directory && <small>{directory}</small>}
                </button>;
              })}
              {!fileMatches.length && <div className="chat-search-file-status" role={error ? 'alert' : 'status'}>
                {error ?? (!needle ? 'Type to search for files' : 'Loading…')}
              </div>}
            </div>
          </div>}
        </> : <>
          {(needle || chatMatches.length > 0) && <div className="chat-search-group" role="group" aria-label="Chats">
            <div className="chat-search-group-header">Chats {loading && <Icon name="search-spinner" size={12} className="spin" />}</div>
            <div>
              {chatMatches.map((match, index) => {
                const snippet = visibleSnippet(match, needle);
                return <button key={match.session.id} id={`chat-search-row-${index}`} data-index={index}
                  className={`chat-search-row chat-search-chat ${snippet ? 'with-snippet' : ''}`}
                  role="option" aria-selected={selection === index} onMouseMove={() => setSelected(index)}
                  onMouseDown={event => event.preventDefault()} onClick={() => activate({ kind: 'chat', match })}>
                  <span className="chat-search-chat-gutter" />
                  <span className="chat-search-chat-body"><span className="chat-search-chat-heading">
                    <span className="chat-search-chat-title"><MatchedText text={match.session.title} query={needle} /></span>
                    <small>{match.session.cwd.split('/').filter(Boolean).at(-1)}</small><kbd>⌘{index + 1}</kbd>
                  </span>{snippet && <span className="chat-search-snippet">{snippet}</span>}</span>
                </button>;
              })}
              {error && <div className="chat-search-error" role="alert">{error}</div>}
              {!loading && !error && needle && !chatMatches.length && <div className="chat-search-empty">No matches</div>}
            </div>
          </div>}
          {actions.length > 0 && <div className="chat-search-group" role="group" aria-label="Quick actions">
            <div className="chat-search-group-header">Quick actions</div>
            <div>{actions.map((action, offset) => {
              const index = chatMatches.length + offset;
              return <button key={action.id} id={`chat-search-row-${index}`} data-index={index}
                className="chat-search-row chat-search-action" role="option" aria-selected={selection === index}
                onMouseMove={() => setSelected(index)} onMouseDown={event => event.preventDefault()}
                onClick={() => activate({ kind: 'action', action })}>
                <Icon name={action.icon} /><span>{action.label}</span><kbd>{action.shortcut}</kbd>
              </button>;
            })}</div>
          </div>}
        </>}
      </div>
    </section>
  </div>, document.body);
}

function visibleSnippet(match: ChatMatch, query: string): string | null {
  const snippet = match.snippet?.trim().replace(/^[….]+\s*/, '');
  if (!query || !snippet || match.session.title.includes(snippet) || snippet.includes(match.session.title)) return null;
  return match.snippet;
}

function fuzzyIndices(text: string, query: string): Set<number> | null {
  const wanted = [...query.toLocaleLowerCase()];
  const indices = new Set<number>();
  if (!wanted.length) return indices;
  let next = 0;
  for (const [index, character] of [...text].entries()) {
    if (character.toLocaleLowerCase() !== wanted[next]) continue;
    indices.add(index);
    if (++next === wanted.length) return indices;
  }
  return null;
}

function MatchedText({ text, query }: { text: string; query: string }) {
  const matched = fuzzyIndices(text, query);
  if (!query || matched === null) return text;
  return [...text].map((character, index) => <span key={index} className={matched.has(index) ? '' : 'chat-search-unmatched'}>{character}</span>);
}
