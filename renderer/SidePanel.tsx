import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, LoaderCircle, Send } from 'lucide-react';
import type { SessionRecord } from '../src/domain.js';
import type { BrowserBounds, BrowserState, BrowserDownload, ImageSourceMetadata } from '../desktop/contracts.js';
import { Conversation } from './Conversation';
import { Composer } from './Composer';
import { abortPendingTasks, isPending, submitSessionCommand, type ComposerImage } from './model';
import { isDisconnected, runningTaskId, streamErrorMessage, useSession } from './use-session';
import { Icon } from './Icon';
import { FilePanel, FileGlyph } from './WorkspaceFiles';
import { WorkspaceTerminal } from './WorkspaceTerminal';
import { WorkspaceChanges } from './WorkspaceChanges';
import type { OpenReviewTarget } from './ChatEnvironmentBar';
import { ImageViewer } from './ImageViewer';
import {
  defaultLocalDeviceMetadata,
  fetchImageAssetFromServer,
  getImageViewerResource,
  isImageViewerOverlayOpen,
  registerImageViewerResource,
  releaseImageViewerResource,
  useImageViewer,
  type ImageViewerResource,
} from './image-viewer-context';
import { loadPanelState, savePanelState, newImagePanelTab, newPanelTab, closePanelTab, movePanelTab, type PanelState, type PanelTab } from './panel-state';
import './panel.css';
import './workspace-browser.css';
export type { PanelTab } from './panel-state';
type PanelSession = SessionRecord | { id: string; cwd: string; kind: 'draft' };

export function SidePanel({ session, sessions, clientId, tab, tabRequest, setTab, onTabRequestHandled, onClose, refreshSessions, browserVisible, requestedFile = null, onFileRequestHandled, imageRequest = null, onImageRequestHandled, onAddToComposer, showRepository = true, showPullRequest = true, lastGitHubUpdateId = null, onOpenReviewItem }: {
  session: PanelSession; sessions: SessionRecord[]; clientId: string;
  tab: PanelTab; tabRequest: { tab: PanelTab; id: number } | null; setTab(tab: PanelTab): void;
  onTabRequestHandled(id: number): void; onClose(): void; refreshSessions(): Promise<void>;
  browserVisible: boolean;
  requestedFile?: { path: string; kind: 'file' | 'directory'; requestId: number } | null;
  onFileRequestHandled?(): void;
  imageRequest?: { resource: ImageViewerResource; requestId: number } | null;
  onImageRequestHandled?(id: number): void;
  onAddToComposer?(image: ComposerImage, sourceResource: ImageViewerResource): Promise<void> | void;
  showRepository?: boolean;
  showPullRequest?: boolean;
  lastGitHubUpdateId?: number | null;
  onOpenReviewItem?(target: OpenReviewTarget): void;
}) {
  const [state, setState] = useState<PanelState>(() => loadPanelState(localStorage, session.id, tab));
  const [fullscreen, setFullscreen] = useState(false);
  const [frozenTabWidth, setFrozenTabWidth] = useState<number | null>(null);
  const [closingSide, setClosingSide] = useState<string | null>(null);
  const [rememberClose, setRememberClose] = useState(false);
  const [repositoryAvailable, setRepositoryAvailable] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const sideMessages = useRef(new Set<string>());
  const fileStates = useRef(new Map<string, { dirty: boolean; saving: boolean; save(): Promise<boolean> }>());
  const pendingFileClose = useRef(new Set<string>());
  const [failedFileClose, setFailedFileClose] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const dragged = useRef<string | null>(null);
  const previousRequest = useRef(0);
  const previousImageRequest = useRef(0);
  const active = state.tabs.find(item => item.id === state.activeId)!;
  const current = useRef(state); current.current = state;
  useEffect(() => { let cancelled = false; void window.echora.projectRepository(session.cwd).then(repository => { if (!cancelled) setRepositoryAvailable(repository !== null); }).catch(cause => { if (!cancelled) setCloseError(String(cause)); }); return () => { cancelled = true; }; }, [session.cwd]);
  const update = useCallback((next: PanelState) => { savePanelState(localStorage, session.id, next); setState(next); }, [session.id]);
  function activate(id: string) { const item = state.tabs.find(entry => entry.id === id)!; update({ ...state, activeId: id }); setTab(item.kind); }
  function openTool(kind: Exclude<PanelTab, 'image'>, replaceId: string | null = null) {
    if (session.kind === 'draft' && (kind === 'side' || kind === 'diff')) return;
    const existing = ['files', 'diff', 'terminal'].includes(kind) ? state.tabs.find(item => item.kind === kind && (item.kind !== 'files' || item.path === null)) : null;
    const replaced = replaceId ? state.tabs.find(item => item.id === replaceId) : null;
    if (replaced?.kind === 'browser') void window.echora.browserClose(replaced.id).catch(cause => setCloseError(String(cause)));
    if (existing) {
      const tabs = replaceId ? state.tabs.filter(item => item.id !== replaceId) : state.tabs;
      update({ tabs, activeId: existing.id }); setTab(kind); setFrozenTabWidth(null);
      return;
    }
    const item = newPanelTab(kind);
    const tabs = replaceId ? state.tabs.map(old => old.id === replaceId ? item : old) : [...state.tabs, item];
    update({ tabs, activeId: item.id }); setTab(kind); setFrozenTabWidth(null);
  }
  function openFile(path: string) {
    const existing = current.current.tabs.find(item => item.kind === 'files' && item.path === path);
    if (existing) { update({ ...current.current, activeId: existing.id }); setTab('files'); return; }
    const item = { ...newPanelTab('files'), path, title: path.split('/').at(-1)! };
    const picker = current.current.tabs.find(entry => entry.id === current.current.activeId && entry.kind === 'files' && entry.path === null);
    update({ tabs: picker ? current.current.tabs.map(old => old.id === picker.id ? item : old) : [...current.current.tabs, item], activeId: item.id });
    setTab('files'); setFrozenTabWidth(null);
  }
  async function close(id: string, confirmed = false) {
    const item = current.current.tabs.find(entry => entry.id === id);
    if (!item) return;
    if (item.kind === 'files' && !confirmed) {
      const file = fileStates.current.get(id);
      if (file?.dirty) {
        pendingFileClose.current.add(id);
        if (!(await file.save())) { if (!file.saving) setFailedFileClose(id); return; }
        pendingFileClose.current.delete(id);
      }
    }
    if (item.kind === 'side' && sideMessages.current.has(id) && !confirmed && localStorage.getItem('echora.side.skipClose') !== 'true') { setClosingSide(id); setRememberClose(false); return; }
    if (item.kind === 'side') {
      const discussionId = localStorage.getItem(`echora.discussion.${id}`);
      if (discussionId) {
        try {
          await window.echora.request('POST', `/sessions/${discussionId}/delete`);
        } catch (cause) {
          if (!isMissingSession(cause)) {
            setCloseError(String(cause));
            return;
          }
        }
        try {
          await refreshSessions();
        } catch (cause) {
          setCloseError(`侧边聊天已删除，但会话列表刷新失败：${String(cause)}`);
        }
      }
      localStorage.removeItem(`echora.discussion.${id}`);
    }
    setFrozenTabWidth(strip.current?.firstElementChild?.getBoundingClientRect().width ?? null);
    if (item.kind === 'browser') void window.echora.browserClose(item.id).catch(cause => setCloseError(String(cause)));
    if (item.kind === 'terminal') void window.echora.terminalClose(item.id).catch(cause => setCloseError(String(cause)));
    fileStates.current.delete(id);
    const next = closePanelTab(current.current, id);
    if (item.kind === 'image' && !next.tabs.some(tab => tab.kind === 'image' && tab.imageId === item.imageId)) {
      releaseImageViewerResource(item.imageId);
    }
    if (!next.tabs.length) { update(next); onClose(); }
    else { update(next); setTab(next.tabs.find(entry => entry.id === next.activeId)!.kind); }
    setTabMenu(null);
  }
  function rename(id: string, title: string) {
    update({ ...current.current, tabs: current.current.tabs.map(item => item.id === id ? { ...item, title } : item) });
  }
  function updateBrowser(id: string, title: string, url: string) {
    update({ ...current.current, tabs: current.current.tabs.map(item => item.id === id && item.kind === 'browser'
      ? { ...item, title: title || item.title, url: /^https?:\/\//.test(url) ? url : item.url }
      : item) });
  }
  useEffect(() => {
    if (!state.tabs.length) { const item = newPanelTab('browser'); update({ tabs: [item], activeId: item.id }); }
  }, [state.tabs.length, update]);
  useEffect(() => {
    if (!tabRequest || tabRequest.id === previousRequest.current) return;
    previousRequest.current = tabRequest.id;
    if (tabRequest.tab !== 'image' && active && active.kind !== tabRequest.tab) openTool(tabRequest.tab);
    onTabRequestHandled(tabRequest.id);
  }, [tabRequest]);
  useEffect(() => {
    if (!imageRequest || imageRequest.requestId === previousImageRequest.current) return;
    previousImageRequest.current = imageRequest.requestId;
    const resource = imageRequest.resource;
    const currentState = current.current;
    const existing = currentState.tabs.find(item => item.kind === 'image' && item.imageId === resource.id);
    if (existing) {
      update({ ...currentState, activeId: existing.id });
    } else {
      const item = newImagePanelTab(resource.id, resource.name || '图像');
      update({ tabs: [...currentState.tabs, item], activeId: item.id });
    }
    setTab('image');
    setFrozenTabWidth(null);
    onImageRequestHandled?.(imageRequest.requestId);
  }, [imageRequest]);
  useEffect(() => {
    if (!requestedFile) return;
    if (requestedFile.kind === 'file') openFile(requestedFile.path);
    else openTool('files');
  }, [requestedFile?.requestId]);
  useEffect(() => { strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [state.activeId, state.tabs.length]);
  useEffect(() => {
    if (!tabMenu) return;
    const close = () => setTabMenu(null);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [tabMenu]);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 't') { event.preventDefault(); openTool('browser'); }
      if (event.ctrlKey && event.key === '`') { event.preventDefault(); openTool('terminal'); }
      if (event.metaKey && event.altKey && event.key.toLowerCase() === 's') { event.preventDefault(); openTool('side'); }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'g') { event.preventDefault(); openTool('diff'); }
      if (event.key === 'Escape') {
        if (isImageViewerOverlayOpen()) return;
        setTabMenu(null); setRenaming(null); setClosingSide(null); if (fullscreen) setFullscreen(false);
      }
    };
    document.addEventListener('keydown', keys);
    return () => document.removeEventListener('keydown', keys);
  }, [state, fullscreen]);
  if (!active) return null;
  return <aside className={`side-panel ${fullscreen ? 'is-fullscreen' : ''}`} aria-label="工作区面板">
    <div className="panel-card">
      <div className="panel-tab-strip" onMouseLeave={() => setFrozenTabWidth(null)}>
        <div className="panel-tabs" role="tablist" aria-label="工作区标签" ref={strip}
          style={{ width: `${(frozenTabWidth ?? 240) * state.tabs.length}px`, '--panel-tab-slot-width': `${frozenTabWidth ?? 90}px` } as CSSProperties}>
          {state.tabs.map((item, index) => <div key={item.id} data-tab-id={item.id} className={`panel-tab-slot ${state.activeId === item.id ? 'selected' : ''}`}
            draggable={renaming !== item.id} onDragStart={event => { dragged.current = item.id; event.dataTransfer.setData('text/plain', item.id); event.dataTransfer.effectAllowed = 'move'; }}
            onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }}
            onDrop={event => { event.preventDefault(); if (dragged.current) update(movePanelTab(state, dragged.current, item.id)); dragged.current = null; }}
            onContextMenu={event => { event.preventDefault(); setTabMenu({ id: item.id, x: event.clientX, y: event.clientY }); }}>
            <button role="tab" aria-label={item.kind === 'files' && item.path === null ? '文件' : item.title} aria-selected={state.activeId === item.id} tabIndex={state.activeId === item.id ? 0 : -1}
              aria-controls={`panel-content-${item.id}`} id={`panel-tab-${item.id}`} title={item.title} className={`panel-tab ${state.activeId === item.id ? 'active' : ''}`}
              onClick={() => activate(item.id)} onDoubleClick={() => { if (item.kind === 'browser') setRenaming(item.id); }}
              onMouseDown={event => { if (event.button === 1) { event.preventDefault(); close(item.id); } }}
              onKeyDown={event => {
                const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                const next = event.key === 'Home' ? state.tabs[0] : event.key === 'End' ? state.tabs.at(-1) : offset ? state.tabs[(index + offset + state.tabs.length) % state.tabs.length] : null;
                if (next) { event.preventDefault(); activate(next.id); document.getElementById(`panel-tab-${next.id}`)?.focus(); }
                if (event.key === 'Delete') close(item.id);
              }}>
              {item.kind === 'files' && item.path ? <FileGlyph path={item.path} /> : <Icon name={tabIcon(item.kind)} />}
              {renaming === item.id ? <input className="panel-tab-rename" autoFocus aria-label="标签名称" defaultValue={item.title} onClick={event => event.stopPropagation()}
                onBlur={event => { if (event.target.value.trim()) rename(item.id, event.target.value.trim()); setRenaming(null); }}
                onKeyDown={event => { event.stopPropagation(); if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') setRenaming(null); }} />
                : <span className="panel-tab-title">{item.title}</span>}
            </button>
            <button className="panel-tab-close" aria-label={`关闭${item.title}标签页`} onClick={() => close(item.id)}><Icon name="close-dialog" size={14} /></button>
          </div>)}
        </div>
        <div className="panel-new-tab"><button aria-label="新标签页" title="新标签页" onClick={() => openTool('browser')}><Icon name="browser-new-tab" /></button></div>
        <div className="panel-strip-spacer" /><span className="panel-strip-divider" />
        <button className="panel-full-view" aria-label={fullscreen ? '退出全屏' : '进入全屏'} title={fullscreen ? '退出全屏' : '进入全屏'} onClick={() => setFullscreen(value => !value)}><Icon name="panel-full-view" /></button>
      </div>
      {closeError && <PanelError error={closeError} />}
      <div className="panel-body">
        {state.tabs.map(item => <div className="panel-tool-content" key={item.id} id={`panel-content-${item.id}`} role="tabpanel" aria-labelledby={`panel-tab-${item.id}`} hidden={state.activeId !== item.id}>
          {item.kind === 'files' && <FilePanel sessionId={session.kind === 'draft' ? null : session.id} cwd={session.cwd} active={state.activeId === item.id} readOnly={session.kind === 'worker'}
            documentPath={item.path} requestedFile={requestedFile?.kind === 'directory' ? requestedFile : null} onRequestHandled={onFileRequestHandled} onOpenFile={openFile}
            onTitle={() => {}} onDocumentState={file => {
              fileStates.current.set(item.id, file);
              if (pendingFileClose.current.has(item.id) && !file.saving) {
                if (file.dirty) setFailedFileClose(item.id);
                else { pendingFileClose.current.delete(item.id); void close(item.id, true); }
              }
            }} />}
          {item.kind === 'terminal' && <WorkspaceTerminal id={item.id} sessionId={session.id} cwd={session.cwd} active={state.activeId === item.id} readOnly={session.kind === 'worker'} onTitle={title => rename(item.id, title)} />}
          {item.kind === 'diff' && (
            <WorkspaceChanges
              sessionId={session.id}
              cwd={session.cwd}
              showRepository={showRepository}
              showPullRequest={showPullRequest}
              lastGitHubUpdateId={lastGitHubUpdateId}
              onOpenFile={openFile}
              onOpenReviewItem={onOpenReviewItem}
            />
          )}
          {item.kind === 'side' && session.kind !== 'draft' && <SideChat tabId={item.id} session={session} sessions={sessions} clientId={clientId} refreshSessions={refreshSessions}
            onHasMessages={() => sideMessages.current.add(item.id)} onDiscard={() => close(item.id, true)} />}
          {item.kind === 'browser' && <BrowserPanel tabId={item.id} sessionId={session.id} sessionCwd={session.cwd} initialUrl={item.url} visible={state.activeId === item.id && browserVisible && !tabMenu} onUpdate={(title, url) => updateBrowser(item.id, title, url)}
            offersChanges={repositoryAvailable && !state.tabs.some(entry => entry.kind === 'diff')}
            sideChatAvailable={session.kind !== 'draft'}
            openTool={kind => openTool(kind, item.id)} />}
          {item.kind === 'image' && (
            <PanelImageTab
              imageId={item.imageId}
              active={state.activeId === item.id}
              readOnly={session.kind === 'worker'}
              onClose={() => close(item.id)}
              onAddToComposer={onAddToComposer}
            />
          )}
        </div>)}
      </div>
      {failedFileClose && <div className="file-close-failed" role="alert"><p>未能保存文件，保留编辑或放弃更改？</p><button onClick={() => { pendingFileClose.current.delete(failedFileClose); setFailedFileClose(null); }}>保留编辑</button><button onClick={() => { pendingFileClose.current.delete(failedFileClose); void close(failedFileClose, true); setFailedFileClose(null); }}>放弃更改并关闭</button></div>}
    </div>
    {closingSide && <div className="side-close-overlay"><div className="side-close-dialog" role="dialog" aria-modal="true" aria-label="关闭侧边聊天？">
      <h2>关闭侧边聊天？</h2><p>此侧边聊天将消失且无法恢复。确定要关闭吗？</p>
      <label><input type="checkbox" checked={rememberClose} onChange={event => setRememberClose(event.target.checked)} />不再询问</label>
      <div><button autoFocus onClick={() => setClosingSide(null)}>取消</button><button className="danger" onClick={() => { if (rememberClose) localStorage.setItem('echora.side.skipClose', 'true'); close(closingSide, true); setClosingSide(null); }}>关闭侧边聊天</button></div>
    </div></div>}
    {tabMenu && <div className="panel-tab-menu" role="menu" aria-label="标签操作" style={{ left: Math.min(tabMenu.x, innerWidth - 210), top: tabMenu.y }} onPointerDown={event => event.stopPropagation()}>
      <button role="menuitem" onClick={() => { openTool('browser'); setTabMenu(null); }}>新标签页</button>
      {state.tabs.find(item => item.id === tabMenu.id)?.kind === 'browser' && <button role="menuitem" onClick={() => { setRenaming(tabMenu.id); setTabMenu(null); }}>重命名</button>}
      <button role="menuitem" onClick={() => close(tabMenu.id)}>关闭标签页</button>
    </div>}
  </aside>;
}
function tabIcon(kind: PanelTab) { return { files: 'markdown-file-document', browser: 'panel-browser', terminal: 'panel-terminal', diff: 'panel-review', side: 'side-chat', image: 'image-viewer-headerFileIcon' }[kind]; }

function PanelImageTab({
  imageId,
  active,
  readOnly,
  onClose,
  onAddToComposer,
}: {
  imageId: string;
  active: boolean;
  readOnly: boolean;
  onClose(): void;
  onAddToComposer?(image: ComposerImage, sourceResource: ImageViewerResource): Promise<void> | void;
}) {
  const [resource, setResource] = useState<ImageViewerResource | null>(() => getImageViewerResource(imageId));
  const [loading, setLoading] = useState(() => !getImageViewerResource(imageId));
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const existing = getImageViewerResource(imageId);
    if (existing) {
      setResource(existing);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void fetchImageAssetFromServer({ assetId: imageId }).then((asset) => {
      if (cancelled) return;
      if (!asset) {
        setResource(null);
        return;
      }
      const restored = registerImageViewerResource({
        id: asset.id,
        assetId: asset.id,
        lookupKey: asset.lookupKey ?? undefined,
        sessionId: asset.sessionId,
        name: asset.name,
        mimeType: asset.compositeMimeType,
        src: asset.compositeDataUrl,
        baseSrc: asset.originalDataUrl,
        annotations: asset.annotations,
        comments: asset.comments,
        metadata: asset.metadata,
        readOnly,
      });
      setResource(restored);
    }).catch((cause) => {
      if (!cancelled) setLoadError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [imageId, readOnly]);

  if (loading) {
    return <div className="center-hint"><LoaderCircle className="spin" size={16} />正在加载图片…</div>;
  }
  if (loadError) {
    return (
      <div className="panel-error" role="alert">
        <p>{loadError}</p>
        <button className="secondary-button" onClick={onClose}>关闭标签页</button>
      </div>
    );
  }
  if (!resource) {
    return (
      <div className="panel-error" role="alert">
        <p>此图片已不在当前会话中。</p>
        <button className="secondary-button" onClick={onClose}>关闭标签页</button>
      </div>
    );
  }
  return (
    <ImageViewer
      resource={readOnly ? { ...resource, readOnly: true } : resource}
      compact
      active={active}
      onAddToComposer={onAddToComposer}
    />
  );
}
function isMissingSession(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && ('statusCode' in error ? error.statusCode === 404 : /404|Session not found/i.test(String(error)));
}
function PanelError({ error, retry }: { error: string; retry?: () => void }) {
  return <div className="panel-error" role="alert"><p>{error}</p>{retry && <button className="secondary-button" onClick={retry}><Icon name="settings-refresh" size={13} />重试</button>}</div>;
}
function SideChat({ tabId, session, sessions, clientId, refreshSessions, onHasMessages, onDiscard }: {
  tabId: string; session: SessionRecord; sessions: SessionRecord[]; clientId: string; refreshSessions(): Promise<void>; onHasMessages(): void; onDiscard(): void;
}) {
  const parentId = session.kind === 'orchestrator' ? session.id : session.parentSessionId;
  const [selected, setSelected] = useState<string | null>(() => localStorage.getItem(`echora.discussion.${tabId}`));
  const [createdDiscussion, setCreatedDiscussion] = useState<SessionRecord | null>(null);
  const discussion = sessions.find(item => item.id === selected)
    ?? (createdDiscussion?.id === selected ? createdDiscussion : null);
  const [error, setError] = useState<string | null>(null);
  const creating = useRef(false);
  async function create() {
    if (creating.current) return;
    creating.current = true; setError(null);
    try {
      const created = await window.echora.request<SessionRecord>('POST', '/sessions', {
        cwd: session.cwd, kind: 'side_chat', parentSessionId: parentId, title: '侧边聊天',
        ...(session.model ? { model: session.model } : {}),
      });
      localStorage.setItem(`echora.discussion.${tabId}`, created.id);
      setCreatedDiscussion(created);
      setSelected(created.id);
      try {
        await refreshSessions();
      } catch (cause) {
        setError(`侧边聊天已创建，但会话列表刷新失败：${String(cause)}`);
      }
    } catch (cause) { setError(String(cause)); }
    finally { creating.current = false; }
  }
  useEffect(() => { if (!selected) void create(); }, []);
  function createReplacement() {
    localStorage.removeItem(`echora.discussion.${tabId}`);
    setCreatedDiscussion(null);
    setSelected(null);
    setError(null);
    void create();
  }
  return <div className="side-chat">
    {error && !discussion ? <PanelError error={error} retry={() => selected ? createReplacement() : void create()} /> : discussion
      ? <Discussion key={discussion.id} session={discussion} clientId={clientId} onNew={create} onHasMessages={onHasMessages} />
      : selected ? <div className="center-hint"><p>此侧边聊天已不存在。</p><button onClick={createReplacement}>新建侧边聊天</button><button onClick={onDiscard}>关闭标签</button></div>
        : <div className="center-hint"><LoaderCircle className="spin" size={16} />正在打开侧边聊天…</div>}
  </div>;
}
function Discussion({
  session,
  clientId,
  onNew,
  onHasMessages,
}: {
  session: SessionRecord;
  clientId: string;
  onNew(): Promise<void>;
  onHasMessages(): void;
}) {
  const feed = useSession(session.id);
  useEffect(() => { if (feed.entries.length) onHasMessages(); }, [feed.entries.length]);
  const [error, setError] = useState<string | null>(null);
  const [handoff, setHandoff] = useState('');
  const [handingOff, setHandingOff] = useState(false);
  const [handedOff, setHandedOff] = useState(false);
  return (
    <>
      {error && <PanelError error={error} />}
      {isDisconnected(feed) && (
        <PanelError
          error={streamErrorMessage(feed)}
          retry={feed.reconnect}
        />
      )}
      {!feed.loading && feed.entries.length === 0 ? <div className="side-chat-landing"><div><Icon name="side-chat" size={32} /><h3>侧边聊天</h3><p>侧边聊天使用独立上下文。</p></div></div> : <Conversation entries={feed.entries} loading={feed.loading} runningTaskId={runningTaskId(feed.tasks)} sessionId={session.id} sessionCwd={session.cwd} label="讨论" />}
      {feed.entries.length > 0 && <details className="handoff">
        <summary>
          <Send size={12} />
          将讨论结果交给主会话
        </summary>
        <textarea
          aria-label="讨论交接内容"
          placeholder="填写希望主会话采纳的结论或下一步…"
          value={handoff}
          disabled={handingOff}
          onChange={(event) => {
            setHandoff(event.target.value);
            setHandedOff(false);
          }}
        />
        <button
          className="secondary-button"
          disabled={!handoff.trim() || handingOff}
          onClick={() => {
            setHandingOff(true);
            setError(null);
            void window.echora
              .request('POST', `/sessions/${session.id}/handoff`, {
                clientId,
                text: handoff,
              })
              .then(() => {
                setHandoff('');
                setHandedOff(true);
              })
              .catch((cause) => setError(String(cause)))
              .finally(() => setHandingOff(false));
          }}
        >
          {handedOff ? <Check size={12} /> : <Send size={12} />}
          {handedOff ? '已交给主会话' : handingOff ? '正在交接…' : '确认交接'}
        </button>
      </details>}
      <Composer
        sessionId={session.id}
        busy={feed.tasks.some(isPending)}
        session={session}
        onSubmit={async (text, references, images) => {
          const command = await submitSessionCommand(session.id, clientId, text, references, images);
          if (command !== 'submitted') await onNew();
        }}
        onStop={async () => {
          await abortPendingTasks(feed.tasks);
        }}
      />
    </>
  );
}
interface BrowserVisit { url: string; title: string; visits: number }
function browserVisits(): BrowserVisit[] {
  const raw = localStorage.getItem('echora.browser.visits');
  if (!raw) return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return []; }
  return Array.isArray(value) ? value.filter((entry): entry is BrowserVisit => typeof entry === 'object' && entry !== null
    && typeof entry.url === 'string' && typeof entry.title === 'string' && typeof entry.visits === 'number') : [];
}
function BrowserPanel({ tabId, sessionId, sessionCwd, initialUrl, visible, onUpdate, openTool, offersChanges, sideChatAvailable }: {
  tabId: string; sessionId: string; sessionCwd: string; initialUrl: string | null; visible: boolean; onUpdate(title: string, url: string): void;
  openTool(kind: Exclude<PanelTab, 'image'>): void; offersChanges: boolean; sideChatAvailable: boolean;
}) {
  const viewer = useImageViewer();
  const [address, setAddress] = useState('');
  const [state, setState] = useState<BrowserState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<'options' | 'downloads' | 'clear' | null>(null);
  const [downloads, setDownloads] = useState<BrowserDownload[]>([]);
  const [zoom, setZoom] = useState(1);
  const [findResult, setFindResult] = useState({ matches: 0, activeMatch: 0 });
  const [sites, setSites] = useState(browserVisits);
  const [find, setFind] = useState<string | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const callback = useRef(onUpdate); callback.current = onUpdate;
  const lastVisit = useRef(initialUrl);
  function bounds(): BrowserBounds {
    const rect = surface.current!.getBoundingClientRect();
    return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
  }
  const apply = useCallback((next: BrowserState) => {
    if (next.tabId !== tabId) return;
    setState(next); setAddress(next.url); setError(next.error ?? null);
    callback.current(next.title || next.url || '新标签页', next.url);
    if (!next.error && /^https?:/.test(next.url)) {
      const visits = browserVisits();
      const existing = visits.find(item => item.url === next.url);
      const updated = [{ url: next.url, title: next.title || next.url, visits: (existing?.visits ?? 0) + (lastVisit.current === next.url ? 0 : 1) }, ...visits.filter(item => item.url !== next.url)].slice(0, 40);
      localStorage.setItem('echora.browser.visits', JSON.stringify(updated)); setSites(updated); lastVisit.current = next.url;
    }
  }, [tabId]);
  useEffect(() => { if (visible && !state?.url) input.current?.focus(); }, [visible]);
  useEffect(() => window.echora.onBrowserState(apply), [apply]);
  useEffect(() => { void window.echora.browserDownloads().then(setDownloads).catch(cause => setError(String(cause))); return window.echora.onBrowserDownloads(setDownloads); }, []);
  useEffect(() => {
    let cancelled = false;
    void window.echora.browserGetState(tabId).then(next => {
      if (cancelled) return;
      if (next) apply(next);
      else if (visible && initialUrl) void navigate(initialUrl);
    }).catch(cause => { if (!cancelled) setError(String(cause)); });
    return () => { cancelled = true; };
  }, [tabId, visible, apply]);
  useEffect(() => {
    if (!visible || menu || !state?.url) {
      void window.echora.browserSetBounds(tabId, sessionId, null).catch(cause => setError(String(cause))); return;
    }
    const observer = new ResizeObserver(() => { void window.echora.browserSetBounds(tabId, sessionId, bounds()).catch(cause => setError(String(cause))); });
    observer.observe(surface.current!);
    void window.echora.browserSetBounds(tabId, sessionId, bounds()).catch(cause => setError(String(cause)));
    return () => { observer.disconnect(); void window.echora.browserSetBounds(tabId, sessionId, null).catch(cause => setError(String(cause))); };
  }, [tabId, sessionId, visible, menu, state?.url, find !== null]);
  useEffect(() => {
    if (!visible) return;
    const keys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'l') { event.preventDefault(); input.current?.focus(); input.current?.select(); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'r') { event.preventDefault(); if (state?.url) void action('reload'); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); setFind(''); }
      if (event.key === 'Escape') {
        setMenu(null);
        if (find !== null) {
          setFind(null);
          void window.echora.browserStopFind(tabId).catch(cause => setError(String(cause)));
        }
      }
    };
    document.addEventListener('keydown', keys);
    return () => document.removeEventListener('keydown', keys);
  }, [visible, state, find, tabId]);
  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => { if (!(event.target as Element).closest('.browser-menu, .browser-action')) setMenu(null); };
    document.addEventListener('pointerdown', close); return () => document.removeEventListener('pointerdown', close);
  }, [menu]);
  async function navigate(value = address) {
    setError(null); setMenu(null);
    const text = value.trim();
    if (!text) return;
    const url = /^https?:\/\//i.test(text) ? text : /^(localhost|[\w.-]+\.[a-z]{2,}|127\.0\.0\.1)([:/]|$)/i.test(text)
      ? `${/^(localhost|127\.0\.0\.1)/.test(text) ? 'http' : 'https'}://${text}` : `https://www.google.com/search?q=${encodeURIComponent(text)}`;
    try { apply(await window.echora.browserNavigate({ tabId, sessionId, url, bounds: bounds() })); input.current?.blur(); }
    catch (cause) { setError(String(cause)); }
  }
  async function action(value: 'back' | 'forward' | 'reload') {
    setError(null);
    try { apply(await window.echora.browserAction(tabId, value)); } catch (cause) { setError(String(cause)); }
  }
  async function changeZoom(next: number) {
    try { setZoom(await window.echora.browserZoom(tabId, Math.min(5, Math.max(.25, next)))); }
    catch (cause) { setError(String(cause)); }
  }
  async function findText(text: string, forward: boolean, findNext: boolean) {
    try { setFindResult(await window.echora.browserFind(tabId, text, forward, findNext)); }
    catch (cause) { setError(String(cause)); }
  }
  const tools: Array<{ kind: Exclude<PanelTab, 'image'>; label: string; icon: string; shortcut: string }> = [
    ...(offersChanges ? [{ kind: 'diff' as const, label: '变更', icon: 'browser-tool-review', shortcut: '⌃⇧G' }] : []),
    { kind: 'terminal', label: '终端', icon: 'browser-tool-terminal', shortcut: '⌃`' },
    ...(sideChatAvailable ? [{ kind: 'side' as const, label: '侧边聊天', icon: 'browser-tool-side-chat', shortcut: '⌥⌘S' }] : []),
  ];
  return <div className="browser-panel">
    <form className="browser-toolbar" onSubmit={event => { event.preventDefault(); void navigate(); }}>
      <div className="browser-navigation" role="group" aria-label="导航">
        <button type="button" aria-label="浏览器后退" disabled={!state?.canGoBack} onClick={() => void action('back')}><Icon name="browser-back" /></button>
        <button type="button" aria-label="浏览器前进" disabled={!state?.canGoForward} onClick={() => void action('forward')}><Icon name="browser-forward" /></button><i />
        <button type="button" aria-label="刷新网页" disabled={!state?.url} onClick={() => void action('reload')}><Icon name="browser-reload" /></button>
      </div>
      <label className="browser-address"><input ref={input} aria-label="浏览器地址" value={address} onFocus={event => event.currentTarget.select()} onChange={event => setAddress(event.target.value)} placeholder="搜索或输入网址" />{!address && <span className="browser-address-placeholder" aria-hidden="true">搜索或输入网址</span>}</label>
      <button type="button" className="browser-action" aria-label="下载" aria-expanded={menu === 'downloads'} onClick={() => setMenu(value => value === 'downloads' ? null : 'downloads')}><Icon name="browser-downloads" /></button>
      <button type="button" className="browser-action browser-options" aria-label="浏览器选项" aria-expanded={menu === 'options'} onClick={() => setMenu(value => value === 'options' ? null : 'options')}><Icon name="browser-more" /></button>
      {menu && <div className="browser-menu" role="menu" aria-label={menu === 'downloads' ? '下载' : '浏览器选项'}>
        {menu === 'downloads' ? <div className="browser-download-list"><h3>下载</h3>{downloads.length === 0 ? <div className="browser-download-empty"><Icon name="browser-downloads" size={32} /><h4>暂无下载内容</h4><p>从内置浏览器下载的文件将显示在此处</p></div> : downloads.map(download => <div className="browser-download" key={download.id}>
          <button type="button" disabled={download.state !== 'completed'} aria-label={`打开 ${download.filename}`} onClick={() => void window.echora.openPath(download.path).catch(cause => setError(String(cause)))}><span>{download.filename}</span><small>{download.state === 'completed' ? '已下载' : download.state === 'progressing' ? `${download.totalBytes ? Math.round(download.receivedBytes / download.totalBytes * 100) + '%' : '正在开始'}` : '下载未成功'}</small></button>
          <button type="button" aria-label="在访达中显示" disabled={!download.path} onClick={() => void window.echora.revealPath(download.path).catch(cause => setError(String(cause)))}><Icon name="folder" /></button><button type="button" aria-label="从列表中移除" onClick={() => void window.echora.browserRemoveDownload(download.id).catch(cause => setError(String(cause)))}><Icon name="browser-dismiss" /></button>
        </div>)}</div> : menu === 'clear' ? <>
          <button type="button" role="menuitem" onClick={() => { void window.echora.browserClearData('cookies').catch(cause => setError(String(cause))); setMenu(null); }}>清除 Cookie</button>
          <button type="button" role="menuitem" onClick={() => { void window.echora.browserClearData('cache').catch(cause => setError(String(cause))); setMenu(null); }}>清除缓存</button>
          <button type="button" role="menuitem" onClick={() => { void window.echora.browserClearData('downloads').catch(cause => setError(String(cause))); setMenu(null); }}>删除下载历史记录</button>
        </> : <>

          <button type="button" role="menuitem" disabled={!state?.url} onClick={() => { setFind(''); setMenu(null); }}>在页面中查找</button>
          <button type="button" role="menuitem" disabled={!state?.url} onClick={() => { void window.echora.browserPrint(tabId).catch(cause => setError(String(cause))); setMenu(null); }}>打印</button>
          <hr />
          <div className="browser-zoom"><span>缩放</span><button type="button" aria-label="缩小" disabled={!state?.url} onClick={() => void changeZoom(zoom - .1)}><Icon name="browser-zoom-out" /></button><span>{Math.round(zoom * 100)}%</span><button type="button" aria-label="放大" disabled={!state?.url} onClick={() => void changeZoom(zoom + .1)}><Icon name="browser-zoom-in" /></button><button type="button" disabled={!state?.url} onClick={() => void changeZoom(1)}>重置</button></div>
          <hr />
          <button
            type="button"
            role="menuitem"
            disabled={!state?.url}
            onClick={() => {
              setMenu(null);
              void (async () => {
                try {
                  const shot = await window.echora.browserCapture(tabId);
                  const metadata: ImageSourceMetadata = {
                    origin: 'browser',
                    device: defaultLocalDeviceMetadata(),
                    cwd: sessionCwd || null,
                    worktree: null,
                    path: shot.url || null,
                    sourceUrl: shot.url || null,
                  };
                  viewer.open({
                    id: `browser-shot-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
                    sessionId: sessionId.startsWith('draft:') ? null : sessionId,
                    name: shot.fileName,
                    mimeType: shot.mimeType,
                    src: shot.dataUrl,
                    baseSrc: shot.dataUrl,
                    annotations: [],
                    comments: [],
                    metadata,
                  });
                } catch (cause) {
                  setError(String(cause));
                }
              })();
            }}
          >截取屏幕截图</button><hr />
          <button type="button" role="menuitem" onClick={() => setMenu('downloads')}>下载</button>
          <button type="button" role="menuitem" onClick={() => setMenu('clear')}>清除浏览数据<Icon name="browser-chevron-right" /></button>
        </>}

      </div>}
    </form>
    {find !== null && <form className="browser-find" onSubmit={event => { event.preventDefault(); void findText(find, true, false); }}>
      <input autoFocus aria-label="在页面中查找" value={find} onChange={event => { setFind(event.target.value); void findText(event.target.value, true, true); }} />
      <span>{findResult.activeMatch}/{findResult.matches}</span><button type="button" aria-label="上一个结果" onClick={() => void findText(find ?? '', false, false)}><Icon name="find-previous" /></button><button type="submit" aria-label="下一个匹配"><Icon name="chevron-down" /></button><button type="button" aria-label="关闭查找" onClick={() => { setFind(null); void window.echora.browserStopFind(tabId).catch(cause => setError(String(cause))); }}><Icon name="close-dialog" /></button>
    </form>}
    {error && <PanelError error={error} retry={() => void action('reload')} />}
    <div className="browser-surface" ref={surface}>
      {!state?.url && <div className="browser-new-page"><div className="browser-new-content">
        <section><h3>工具</h3><div className="browser-tool-grid">{tools.map(tool => <button key={tool.kind} onClick={() => openTool(tool.kind)} aria-label={tool.label}><Icon name={tool.icon} /><span>{tool.label}</span><kbd>{tool.shortcut}</kbd></button>)}</div></section>
        {sites.length > 0 && <section><h3>推荐</h3><div className="browser-sites">{sites.slice().sort((a,b) => b.visits - a.visits).slice(0, 6).map(site => <div className="browser-site" key={site.url}>
          <button aria-label={site.title} onClick={() => void navigate(site.url)}><Icon name="browser-site-globe" size={32} /><span className="truncate">{site.title}</span></button>
          <button className="browser-site-dismiss" aria-label={`忽略 ${site.title}`} onClick={() => { const updated = sites.filter(entry => entry.url !== site.url); setSites(updated); localStorage.setItem('echora.browser.visits', JSON.stringify(updated)); }}><Icon name="browser-dismiss" /></button>
        </div>)}</div></section>}
      </div></div>}
    </div>
  </div>;
}
