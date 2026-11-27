import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import type { WorkspaceEntry, WorkspaceFile } from '../src/workspace.js';
import { Icon } from './Icon';
import { resolveFileGlyph } from './file-icons';
import { workspaceRequest } from './workspace-request';
import { sidebarProjectName } from './sidebar-state';
import { AssistantMarkdown } from './AssistantMarkdown';
import { highlightAssistantCode } from './assistant-code-highlight';
import {
  findMarkdownAnchorElement,
  resolveWorkspaceMarkdownLink,
} from './assistant-markdown-structure';
import { fileLanguage } from './file-language';
import { composerDrafts } from './composer-drafts';
import { checkedPromptWithReferences, fileReferenceKey, type DraftFileReference } from './model';
import { dataImageViewerResource, defaultLocalDeviceMetadata, getActiveComposerDraftKey, ImagePreviewButton } from './image-viewer-context';
import './workspace-files.css';

type RequestedFile = {
  path: string;
  kind: 'file' | 'directory';
  requestId: number;
};

type FilePanelProps = {
  sessionId: string | null;
  cwd: string;
  active: boolean;
  layout?: 'panel' | 'page';
  sidebarOpen?: boolean;
  onResizeSidebar?(event: ReactPointerEvent<HTMLDivElement>): void;
  readOnly?: boolean;
  documentPath?: string | null;
  requestedFile?: RequestedFile | null;
  onRequestHandled?(): void;
  onOpenFile?(path: string): void;
  onTitle(title: string): void;
  onDocumentState?(state: { dirty: boolean; saving: boolean; save(): Promise<boolean> }): void;
};

type TextFile = Extract<WorkspaceFile, { kind: 'text' }>;
type RetainedDraft = { file: TextFile; text: string; error: string | null };
type PendingMarkdownNavigation = { hash: string | null; line: number | null };
const detachedDrafts = new Map<string, Promise<RetainedDraft | null>>();
const pendingMarkdownNavigations = new Map<string, PendingMarkdownNavigation>();

function draftKey(sessionId: string | null, cwd: string, path: string): string {
  return JSON.stringify([sessionId, cwd, path]);
}

function editorText(content: string): string {
  return content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function serializeEditorText(text: string, baseline: string): string {
  const lineEnding = baseline.includes('\r\n') ? '\r\n' : baseline.includes('\r') ? '\r' : '\n';
  const bom = baseline.startsWith('\uFEFF') ? '\uFEFF' : '';
  return bom + text.replaceAll('\n', lineEnding);
}

function markdownPath(path: string | null | undefined): boolean {
  return /\.(md|markdown)$/i.test(path ?? '');
}

function parentDirectories(path: string, kind: WorkspaceEntry['kind']): string[] {
  const parts = path.split('/').filter(Boolean);
  if (kind === 'file') parts.pop();
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

function treeRows(
  directories: Record<string, WorkspaceEntry[]>,
  expanded: Set<string>,
  path = '',
  depth = 0,
  ancestors = new Set<string>(),
): Array<{ entry: WorkspaceEntry; depth: number; ancestorPaths: string[] }> {
  if (ancestors.has(path)) return [];
  const nextAncestors = new Set([...ancestors, path]);
  return (directories[path] ?? []).filter(entry =>
    entry.kind !== 'directory' || !['.git', 'node_modules', 'dist'].includes(entry.name),
  ).flatMap((entry) => [
    {
      entry,
      depth,
      ancestorPaths: [...nextAncestors].filter(Boolean),
    },
    ...(entry.kind === 'directory' && expanded.has(entry.path)
      ? treeRows(directories, expanded, entry.path, depth + 1, nextAncestors)
      : []),
  ]);
}

export function FileGlyph({ path }: { path: string }) {
  const glyph = resolveFileGlyph(path);
  return (
    <span
      className="file-type-glyph"
      style={
        {
          '--file-icon-light': glyph.light,
          '--file-icon-dark': glyph.dark,
        } as CSSProperties
      }
    >
      <Icon name={glyph.icon} />
    </span>
  );
}

export function FilePanel({
  sessionId,
  cwd,
  active,
  layout = 'panel',
  sidebarOpen = true,
  onResizeSidebar,
  readOnly = false,
  documentPath,
  requestedFile = null,
  onRequestHandled,
  onOpenFile,
  onTitle,
  onDocumentState,
}: FilePanelProps) {
  const [directories, setDirectories] = useState<Record<string, WorkspaceEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [treeOpen, setTreeOpen] = useState(true);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<WorkspaceEntry[]>([]);
  const [searching, setSearching] = useState(false);
  const [currentPath, setCurrentPath] = useState<string | null>(documentPath ?? null);
  const [file, setFile] = useState<TextFile | null>(null);
  const [text, setText] = useState('');
  const [image, setImage] = useState<Extract<WorkspaceFile, { kind: 'image' }> | null>(null);
  const [preview, setPreview] = useState(() => markdownPath(documentPath));
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const lastSaveError = useRef<string | null>(null);
  const [openMenu, setOpenMenu] = useState(false);
  const [selectedRow, setSelectedRow] = useState(0);
  const [lineScrollTop, setLineScrollTop] = useState(0);
  const [lineScrollLeft, setLineScrollLeft] = useState(0);
  const [editorViewportHeight, setEditorViewportHeight] = useState(0);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [codeSelection, setCodeSelection] = useState<{ lineStart: number; lineEnd: number; content: string } | null>(null);
  const [quoteStatus, setQuoteStatus] = useState<string | null>(null);
  const menuAnchor = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const contentElement = useRef<HTMLDivElement>(null);
  const previewElement = useRef<HTMLDivElement>(null);
  const cleanText = useMemo(() => file ? editorText(file.content) : '', [file]);
  const dirty = file !== null && text !== cleanText;
  const highlightedText = useMemo(
    () => file && !preview ? highlightAssistantCode(text, fileLanguage(currentPath)) : null,
    [text, currentPath, file, preview],
  );
  const [error, setError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [loadingTree, setLoadingTree] = useState(true);
  const [generation, setGeneration] = useState(0);
  const [fileGeneration, setFileGeneration] = useState(0);
  const treeRequest = useRef(0);
  const fileRequest = useRef(0);
  const handledRequest = useRef<number | null>(null);
  const mounted = useRef(true);
  const saveChain = useRef<Promise<boolean>>(Promise.resolve(true));
  const currentSaveState = useRef({
    sessionId,
    cwd,
    file,
    text,
    readOnly,
  });
  currentSaveState.current = { sessionId, cwd, file, text, readOnly };

  useEffect(() => {
    if (documentPath === undefined || documentPath === currentPath) return;
    let cancelled = false;
    void save().then(saved => {
      if (saved && !cancelled) setCurrentPath(documentPath);
    });
    return () => { cancelled = true; };
  }, [documentPath]);

  async function fetchTreeEntries(paths: string[]) {
    return Promise.all(
      paths.map(async (path) => ({
        path,
        entries: (
          await window.echora.request<{ entries: WorkspaceEntry[] }>(
            'GET',
            workspaceRequest(sessionId, cwd, 'tree', { path }),
          )
        ).entries,
      })),
    );
  }

  function mergeDirectories(loaded: Array<{ path: string; entries: WorkspaceEntry[] }>) {
    setDirectories((current) => ({
      ...current,
      ...Object.fromEntries(loaded.map((item) => [item.path, item.entries])),
    }));
  }

  function resetScrollPositions() {
    setLineScrollTop(0);
    setLineScrollLeft(0);
    if (editor.current) {
      editor.current.scrollTop = 0;
      editor.current.scrollLeft = 0;
    }
    if (contentElement.current) {
      contentElement.current.scrollTop = 0;
      contentElement.current.scrollLeft = 0;
    }
  }

  useEffect(() => {
    const request = ++treeRequest.current;
    setLoadingTree(true);
    setError(null);
    void window.echora
      .request<{ entries: WorkspaceEntry[] }>('GET', workspaceRequest(sessionId, cwd, 'tree'))
      .then((result) => {
        if (request !== treeRequest.current) return;
        setDirectories({ '': result.entries });
        setExpanded(new Set());
      })
      .catch((cause) => {
        if (request === treeRequest.current) setError(String(cause));
      })
      .finally(() => {
        if (request === treeRequest.current) setLoadingTree(false);
      });
    return () => {
      treeRequest.current += 1;
    };
  }, [sessionId, cwd, generation]);

  useEffect(() => {
    if (currentPath === null) {
      setFile(null);
      return;
    }
    const request = ++fileRequest.current;
    setFileError(null);
    setSaveError(null);
    lastSaveError.current = null;
    const key = draftKey(sessionId, cwd, currentPath);
    const pending = detachedDrafts.get(key);
    const load = async () => {
      const retained = await pending;
      if (request !== fileRequest.current) return;
      if (retained) {
        detachedDrafts.delete(key);
        setImage(null);
        setFile(retained.file);
        setText(retained.text);
        setSaveError(retained.error);
        setSavedAt(null);
        lastSaveError.current = retained.error;
        resetScrollPositions();
        onTitle(retained.file.path);
        return;
      }
      const result = await window.echora.request<WorkspaceFile>(
        'GET', workspaceRequest(sessionId, cwd, 'file', { path: currentPath, includeMetadata: '1' }),
      );
      if (request !== fileRequest.current) return;
      if (result.kind === 'image') {
        setFile(null);
        setImage(result);
        resetScrollPositions();
        onTitle(result.path);
        return;
      }
      setImage(null);
      setFile(result);
      setText(editorText(result.content));
      setSavedAt(null);
      resetScrollPositions();
      onTitle(result.path);
    };
    void load().catch((cause) => {
      if (request === fileRequest.current) setFileError(String(cause));
    });
    return () => {
      fileRequest.current += 1;
    };
  }, [currentPath, sessionId, cwd, fileGeneration]);

  useEffect(() => {
    if (!requestedFile || !active || loadingTree || handledRequest.current === requestedFile.requestId) {
      return;
    }
    let cancelled = false;
    const request = ++treeRequest.current;
    const paths = parentDirectories(requestedFile.path, requestedFile.kind);
    const reveal = async () => {
      const loaded = await fetchTreeEntries(paths);
      if (cancelled || request !== treeRequest.current) return;
      mergeDirectories(loaded);
      setExpanded((current) => new Set([...current, ...paths]));
      setTreeOpen(true);
      setQuery('');
      if (requestedFile.kind === 'file' && requestedFile.path !== currentPath && !(await save())) return;
      if (cancelled || request !== treeRequest.current) return;
      if (requestedFile.kind === 'file') setCurrentPath(requestedFile.path);
      handledRequest.current = requestedFile.requestId;
      onRequestHandled?.();
    };
    void reveal().catch((cause) => {
      if (!cancelled) setError(String(cause));
    });
    return () => {
      cancelled = true;
    };
  }, [requestedFile?.requestId, active, loadingTree, sessionId, cwd]);

  useEffect(() => {
    setSearchError(null);
    if (!query.trim()) {
      setMatches([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void window.echora
        .request<Array<Pick<WorkspaceEntry, 'path' | 'kind'>>>(
          'GET',
          workspaceRequest(sessionId, cwd, 'search', { q: query }),
        )
        .then((result) => {
          if (!cancelled) {
            setMatches(result.map((entry) => ({
              ...entry,
              name: entry.path.split('/').at(-1)!,
            })));
          }
        })
        .catch((cause) => {
          if (!cancelled) setSearchError(String(cause));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, sessionId, cwd, generation]);

  async function loadDirectories(paths: string[]): Promise<Array<{ path: string; entries: WorkspaceEntry[] }> | null> {
    const missing = paths.filter((path) => !directories[path]);
    if (!missing.length) return [];
    const request = treeRequest.current;
    const loaded = await fetchTreeEntries(missing);
    if (request !== treeRequest.current) return null;
    mergeDirectories(loaded);
    return loaded;
  }

  async function chooseEntry(entry: WorkspaceEntry) {
    setError(null);
    if (entry.kind === 'directory') {
      if (!query.trim() && expanded.has(entry.path)) {
        setExpanded((current) => {
          const next = new Set(current);
          next.delete(entry.path);
          return next;
        });
        return;
      }
      const paths = parentDirectories(entry.path, 'file').concat(entry.path);
      try {
        if (await loadDirectories(paths)) {
          setExpanded((current) => new Set([...current, ...paths]));
          setQuery('');
        }
      } catch (cause) {
        setError(String(cause));
      }
      return;
    }
    if (onOpenFile) onOpenFile(entry.path);
    else if (await save()) setCurrentPath(entry.path);
  }

  function persistLatest(): Promise<boolean> {
    const saveState = currentSaveState.current;
    if (saveState.readOnly || !saveState.file || editorText(saveState.file.content) === saveState.text) return Promise.resolve(true);
    const submitted = saveState.text;
    const expectedContent = saveState.file.content;
    const path = saveState.file.path;
    const session = saveState.sessionId;
    const directory = saveState.cwd;
    lastSaveError.current = null;
    if (mounted.current) {
      setSaving(true);
      setSaveError(null);
    }
    return window.echora.request<Extract<WorkspaceFile, { kind: 'text' }>>('PATCH',
      `${session === null ? '' : `/sessions/${session}`}/workspace/file`,
      {
        ...(session === null ? { cwd: directory } : {}),
        path,
        content: serializeEditorText(submitted, expectedContent),
        expectedContent,
      })
      .then((saved) => {
        if (currentSaveState.current.file?.path === path) {
          currentSaveState.current.file = saved;
        }
        if (mounted.current) {
          setFile(saved);
          setSavedAt(new Date());
        }
        return true;
      })
      .catch((cause) => {
        const message = String(cause);
        lastSaveError.current = message;
        if (mounted.current) setSaveError(message);
        return false;
      })
      .finally(() => {
        if (mounted.current) setSaving(false);
      });
  }

  function save(): Promise<boolean> {
    const operation = saveChain.current.catch(() => false).then(persistLatest);
    saveChain.current = operation.then(() => true, () => false);
    return operation;
  }

  useEffect(() => {
    mounted.current = true;
    const flush = () => { void save(); };
    window.addEventListener('beforeunload', flush);
    return () => {
      mounted.current = false;
      window.removeEventListener('beforeunload', flush);
      const current = currentSaveState.current;
      if (!current.file || current.readOnly || editorText(current.file.content) === current.text) return;
      const key = draftKey(current.sessionId, current.cwd, current.file.path);
      const operation = lastSaveError.current ? saveChain.current : save();
      const retained = operation.then(() => {
        const { file, text } = currentSaveState.current;
        if (!file || editorText(file.content) === text) {
          detachedDrafts.delete(key);
          return null;
        }
        return { file, text, error: lastSaveError.current };
      });
      detachedDrafts.set(key, retained);
    };
  }, []);

  useEffect(() => {
    const measure = () => {
      setEditorViewportHeight(editor.current?.clientHeight ?? 0);
      setLineScrollTop(editor.current?.scrollTop ?? 0);
      setLineScrollLeft(editor.current?.scrollLeft ?? 0);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [file?.path, preview]);

  useEffect(() => {
    onDocumentState?.({ dirty, saving, save });
  }, [dirty, saving, text, file]);
  useEffect(() => {
    if (!dirty || readOnly || saving || saveError) return;
    const timer = setTimeout(() => { void save(); }, 650);
    return () => clearTimeout(timer);
  }, [text, dirty, readOnly, saving, saveError]);
  useEffect(() => { setPreview(markdownPath(currentPath)); }, [currentPath]);
  function applyPendingNavigation(path: string) {
    const key = draftKey(sessionId, cwd, path);
    const pending = pendingMarkdownNavigations.get(key);
    if (!pending) return;
    pendingMarkdownNavigations.delete(key);
    if (preview && pending.hash) {
      findMarkdownAnchorElement(previewElement.current, pending.hash)?.scrollIntoView({ block: 'start' });
    } else if (!preview && pending.line !== null && editor.current) {
      const nextScrollTop = Math.max(0, (pending.line - 1) * lineHeight);
      editor.current.scrollTop = nextScrollTop;
      setLineScrollTop(nextScrollTop);
    }
  }
  useEffect(() => {
    if (!file || file.path !== currentPath) return;
    applyPendingNavigation(file.path);
  }, [file?.path, currentPath, text, preview, sessionId, cwd, active]);
  async function activateMarkdownLink(href: string) {
    const resolved = resolveWorkspaceMarkdownLink(href, currentPath, cwd);
    if (!resolved) return;
    if (resolved.kind === 'external') {
      setLinkError(null);
      try {
        await window.echora.openExternal(resolved.url);
      } catch (cause) {
        setLinkError(String(cause));
      }
      return;
    }
    if (resolved.kind === 'anchor') {
      setLinkError(null);
      findMarkdownAnchorElement(previewElement.current, resolved.hash)?.scrollIntoView({ block: 'start' });
      return;
    }
    setLinkError(null);
    setError(null);
    if (!(await save())) return;
    const parents = parentDirectories(resolved.path, 'file');
    let nextDirectories = directories;
    try {
      const loaded = await loadDirectories(parents);
      if (loaded) {
        nextDirectories = {
          ...nextDirectories,
          ...Object.fromEntries(loaded.map((item) => [item.path, item.entries])),
        };
      }
    } catch {
      // Still navigate to the target file even if expanding intermediate directories fails.
    }
    if (parents.length) {
      setExpanded((current) => new Set([...current, ...parents]));
    }
    const parentDir = parents.at(-1) ?? '';
    const matchingEntry = nextDirectories[parentDir]?.find((entry) => entry.path === resolved.path);
    if (matchingEntry?.kind === 'directory') {
      await chooseEntry(matchingEntry);
      return;
    }
    const key = draftKey(sessionId, cwd, resolved.path);
    if (resolved.hash || resolved.line !== null) {
      pendingMarkdownNavigations.set(key, { hash: resolved.hash, line: resolved.line });
    } else {
      pendingMarkdownNavigations.delete(key);
    }
    if (query) setQuery('');
    if (onOpenFile) {
      onOpenFile(resolved.path);
      if (resolved.path === currentPath) applyPendingNavigation(resolved.path);
    } else if (resolved.path === currentPath) {
      applyPendingNavigation(resolved.path);
    } else {
      setCurrentPath(resolved.path);
    }
  }
  useEffect(() => {
    if (!active || !currentPath || dirty || saving) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void window.echora.request<WorkspaceFile>('GET', workspaceRequest(sessionId, cwd, 'file', { path: currentPath, includeMetadata: '1' })).then(next => {
        if (cancelled) return;
        setFileError(null);
        if (next.kind === 'text' && next.content !== file?.content) {
          setFile(next);
          setText(editorText(next.content));
          setImage(null);
          setSaveError(null);
        }
        else if (next.kind === 'image') {
          setImage(current => current && current.path === next.path && current.mimeType === next.mimeType && current.data === next.data ? current : next);
        }
      }).catch(cause => { if (!cancelled) setFileError(String(cause)); });
    }, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [active, currentPath, dirty, saving, file?.content]);

  useEffect(() => {
    if (!active) return;
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save(); }
      if (event.key === 'Escape') setOpenMenu(false);
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [active]);
  useEffect(() => {
    if (!openMenu) return;
    const outside = (event: PointerEvent) => { if (!menuAnchor.current!.contains(event.target as Node)) setOpenMenu(false); };
    document.addEventListener('pointerdown', outside); return () => document.removeEventListener('pointerdown', outside);
  }, [openMenu]);
  async function openIn(target: 'default' | 'terminal' | 'folder' | 'reload') {
    setOpenMenu(false); setError(null);
    if (!currentPath) return;
    try {
      const absolute = `${cwd}/${currentPath}`;
      if (target === 'default') await window.echora.openPath(absolute);
      else if (target === 'terminal') await window.echora.openInTerminal(absolute.slice(0, absolute.lastIndexOf('/')));
      else if (target === 'folder') await window.echora.revealPath(absolute);
      else if (!dirty || window.confirm('重新加载会丢弃此文件的未保存编辑。继续吗？')) {
        setFileGeneration(value => value + 1);
      }
    } catch (cause) { setError(String(cause)); }
  }

  function updateEditorSelection(target: HTMLTextAreaElement) {
    const start = target.selectionStart;
    const end = target.selectionEnd;
    if (start === end) {
      setCodeSelection(null);
      return;
    }
    const lineStart = target.value.slice(0, start).split('\n').length;
    const lineEnd = target.value.slice(0, end).split('\n').length;
    const lines = target.value.split('\n');
    const selectedLines = lines.slice(lineStart - 1, lineEnd).join('\n');
    if (!selectedLines.trim()) {
      setCodeSelection(null);
      return;
    }
    setCodeSelection({ lineStart, lineEnd, content: selectedLines });
  }

  function quoteSelectionToComposer() {
    if (!file || !codeSelection) return;
    const targetDraftKey = getActiveComposerDraftKey() ?? sessionId;
    if (!targetDraftKey) return;
    const currentDraft = composerDrafts.get(targetDraftKey);
    if (currentDraft.pending) return;
    const nextRef: DraftFileReference = {
      path: file.path,
      content: codeSelection.content,
      kind: 'snippet',
      lineStart: codeSelection.lineStart,
      lineEnd: codeSelection.lineEnd,
      ...(fileLanguage(file.path) ? { language: fileLanguage(file.path) ?? undefined } : {}),
    };
    const nextKey = fileReferenceKey(nextRef);
    const nextReferences = currentDraft.references.some((item) => fileReferenceKey(item) === nextKey)
      ? currentDraft.references.map((item) => (fileReferenceKey(item) === nextKey ? nextRef : item))
      : [...currentDraft.references, nextRef];
    try {
      checkedPromptWithReferences(currentDraft.text, nextReferences, currentDraft.images);
      composerDrafts.update(targetDraftKey, (draft) => ({ ...draft, references: nextReferences }));
      setQuoteStatus(`已引用 L${codeSelection.lineStart}${codeSelection.lineEnd !== codeSelection.lineStart ? `–${codeSelection.lineEnd}` : ''}`);
      window.setTimeout(() => setQuoteStatus(null), 2000);
    } catch (cause) {
      setError(String(cause));
    }
  }

  const rows = useMemo(() => query.trim()
    ? matches.map((entry) => ({ entry, depth: 0, ancestorPaths: [] }))
    : treeRows(directories, expanded), [query, matches, directories, expanded]);
  const crumbs = currentPath
    ? [sidebarProjectName(cwd), ...currentPath.split('/')]
    : [];
  const lineHeight = 20;
  const totalLines = useMemo(() => text.split('\n').length, [text]);
  const firstVisibleLine = Math.max(1, Math.floor(lineScrollTop / lineHeight) + 1);
  const visibleLineCount = Math.max(1, Math.ceil((editorViewportHeight || 600) / lineHeight) + 2);
  const lastVisibleLine = Math.min(totalLines, firstVisibleLine + visibleLineCount - 1);
  const visibleLineNumbers = Array.from(
    { length: lastVisibleLine - firstVisibleLine + 1 },
    (_, index) => firstVisibleLine + index,
  );
  const saveStatus = file
    ? readOnly
      ? '只读'
      : saving
        ? '正在自动保存…'
        : dirty
          ? '等待自动保存…'
          : savedAt
            ? '已自动保存'
            : ''
    : '';
  const errorMessage = saveError || fileError || searchError || error;
  const workspaceLabel = sidebarProjectName(cwd);
  const viewerHeader = (
    <div className="file-viewer-header">
      <nav className="file-breadcrumb" aria-label="文件路径" title={currentPath ?? (layout === 'page' ? workspaceLabel : '/')}>
        {!crumbs.length
          ? (layout === 'page' ? <span>{workspaceLabel || '/'}</span> : '/')
          : crumbs.map((crumb, index) => (
              <span key={`${index}:${crumb}`}>
                {index > 0 && <Icon name="review-chevron-right" size={14} />}
                <span>{crumb}</span>
              </span>
            ))}
      </nav>
      {saveStatus && (
        <span
          className="file-save-status"
          role="status"
          aria-live="polite"
          title={savedAt ? `自动保存于 ${savedAt.toLocaleTimeString()}` : undefined}
        >
          {saveStatus}
        </span>
      )}
      <div className="file-header-spacer" />
      {file && !preview && codeSelection && (getActiveComposerDraftKey() || sessionId) && (
        <button
          type="button"
          className="file-preview-toggle"
          aria-label={`引用 ${file.path} 第 ${codeSelection.lineStart} 到 ${codeSelection.lineEnd} 行到输入区`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={quoteSelectionToComposer}
        >
          {quoteStatus ?? `引用 L${codeSelection.lineStart}${codeSelection.lineEnd !== codeSelection.lineStart ? `–${codeSelection.lineEnd}` : ''}`}
        </button>
      )}
      {file && markdownPath(file.path) && (
        <button
          className="file-preview-toggle"
          aria-label={preview ? '查看源代码' : '预览'}
          onClick={() => setPreview(value => !value)}
        >
          {preview ? '查看源代码' : '预览'}
        </button>
      )}
      {layout === 'panel' && (
        <button
          className="file-tree-toggle"
          aria-label="切换文件树"
          aria-pressed={treeOpen}
          onClick={() => setTreeOpen((value) => !value)}
        >
          <Icon name="pr-file-tree" size={18} />
        </button>
      )}
      {currentPath && (
        <div className="file-open-anchor" ref={menuAnchor}>
          <div className="file-open-split">
            <button aria-label="在默认应用中打开" onClick={() => void openIn('default')}>
              <Icon name="review-open" />打开
            </button>
            <button aria-label="打开选项" aria-haspopup="menu" aria-expanded={openMenu} onClick={() => setOpenMenu(value => !value)}>
              <Icon name="chevron-down" size={14} />
            </button>
          </div>
          {openMenu && (
            <div className="file-open-menu" role="menu" aria-label="打开选项">
              <button role="menuitem" onClick={() => void openIn('default')}><Icon name="review-open" />默认应用</button>
              <button role="menuitem" onClick={() => void openIn('terminal')}><Icon name="panel-terminal" />终端</button>
              <hr />
              <button role="menuitem" onClick={() => void openIn('folder')}><Icon name="folder" />在文件夹中打开</button>
              <button role="menuitem" onClick={() => void openIn('reload')}><Icon name="settings-refresh" />重新加载</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
  const fileTree = (
    <div className={`workspace-file-tree ${layout === 'page' ? 'file-page-tree' : ''}`}>
      <label className="file-filter">
        <Icon name="search" />
        <input
          aria-label="筛选文件"
          placeholder="搜索工作区文件…"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setSelectedRow(0); }}
          onKeyDown={event => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setSelectedRow(value => Math.min(rows.length - 1, Math.max(0, value + (event.key === 'ArrowDown' ? 1 : -1))));
            }
            if (event.key === 'Enter' && rows[selectedRow]) {
              event.preventDefault();
              void chooseEntry(rows[selectedRow]!.entry);
            }
          }}
        />
        {query && (
          <button aria-label="清除文件筛选" onClick={() => setQuery('')}>
            <Icon name="close-dialog" size={14} />
          </button>
        )}
      </label>
      <div className="file-list" role="tree" aria-label="工作区目录树">
        {rows.map(({ entry, depth, ancestorPaths }, rowIndex) => (
          <button
            className={`file-row ${currentPath === entry.path || (query && rowIndex === selectedRow) ? 'selected' : ''}`}
            key={entry.path}
            role="treeitem"
            aria-label={entry.kind === 'directory' ? `${entry.name} 文件夹` : entry.name}
            aria-level={depth + 1}
            aria-selected={currentPath === entry.path}
            aria-expanded={entry.kind === 'directory' ? expanded.has(entry.path) : undefined}
            onClick={() => { setSelectedRow(rowIndex); void chooseEntry(entry); }}
            onKeyDown={event => {
              const target = event.currentTarget;
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const next = event.key === 'ArrowDown' ? target.nextElementSibling : target.previousElementSibling;
                (next as HTMLElement | null)?.focus();
              }
              if (event.key === 'ArrowRight' && entry.kind === 'directory' && !expanded.has(entry.path)) {
                event.preventDefault();
                void chooseEntry(entry);
              }
              if (event.key === 'ArrowLeft' && entry.kind === 'directory' && expanded.has(entry.path)) {
                event.preventDefault();
                void chooseEntry(entry);
              }
            }}
          >
            {Array.from({ length: depth }, (_, index) => (
              <span
                key={index}
                className={`file-tree-guide ${currentPath?.startsWith(`${ancestorPaths[index]}/`) ? 'visible' : ''}`}
              />
            ))}
            {entry.kind === 'directory' ? (
              <span className="file-folder-chevron">
                <Icon name={expanded.has(entry.path) ? 'chevron-down' : 'settings-chevron-right'} size={12} />
              </span>
            ) : (
              <FileGlyph path={entry.path} />
            )}
            <span className="file-row-label">{entry.name}</span>
          </button>
        ))}
        {!rows.length && (
          <p className="file-tree-hint">
            {loadingTree || searching ? '正在加载…' : query ? '没有匹配的文件' : '空目录'}
          </p>
        )}
      </div>
      {query && (
        <div className="file-search-count">
          {searching ? '正在搜索…' : `${matches.length} 个结果`}
        </div>
      )}
    </div>
  );
  const viewerContent = (
    <div className="file-content" ref={contentElement}>
      {file ? (
        preview ? (
          <AssistantMarkdown
            className="file-markdown"
            containerRef={previewElement}
            preserveHanInlineCode
            sessionId={sessionId}
            workspaceCwd={cwd}
            documentPath={currentPath}
            text={text}
            onActivateLink={(href) => {
              void activateMarkdownLink(href);
            }}
          />
        ) : (
          <div className="file-editor">
            <div className="file-line-numbers" aria-hidden="true">
              <div style={{ transform: `translateY(-${lineScrollTop % lineHeight}px)` }}>
                {visibleLineNumbers.map(line => <div key={line}>{line}</div>)}
              </div>
            </div>
            <div className="file-editor-main">
              <pre className="file-editor-highlight" aria-hidden="true">
                <code style={{ transform: `translate(${-lineScrollLeft}px, ${-lineScrollTop}px)` }}>
                  {highlightedText}
                  {'\n'}
                </code>
              </pre>
              <textarea
                ref={editor}
                aria-label="文件内容"
                readOnly={readOnly}
                spellCheck={false}
                value={text}
                onChange={event => {
                  setText(event.target.value);
                  setLineScrollTop(event.currentTarget.scrollTop);
                  setLineScrollLeft(event.currentTarget.scrollLeft);
                  setSaveError(null);
                  setSavedAt(null);
                  lastSaveError.current = null;
                }}
                onScroll={event => {
                  setLineScrollTop(event.currentTarget.scrollTop);
                  setLineScrollLeft(event.currentTarget.scrollLeft);
                }}
                onSelect={event => updateEditorSelection(event.currentTarget)}
                onMouseUp={event => updateEditorSelection(event.currentTarget)}
                onKeyUp={event => updateEditorSelection(event.currentTarget)}
              />
            </div>
          </div>
        )
      ) : image ? (
        <div className="file-image">
          {(() => {
            const device = image.metadata?.device ?? defaultLocalDeviceMetadata();
            const resolvedCwd = image.metadata?.cwd ?? cwd;
            const lookupKey = `session:${sessionId ?? 'draft'}:workspace:${device.id}:${resolvedCwd}:${image.path}`;
            return (
              <ImagePreviewButton
                resource={dataImageViewerResource(
                  lookupKey,
                  image.path,
                  image.mimeType,
                  image.data,
                  {
                    lookupKey,
                    sessionId,
                    readOnly,
                    metadata: image.metadata ?? {
                      origin: 'workspace',
                      device,
                      cwd: resolvedCwd || null,
                      worktree: null,
                      path: image.path,
                      sourceUrl: null,
                    },
                  },
                )}
                className="file-image-preview"
                ariaLabel={`预览 ${image.path}`}
              />
            );
          })()}
        </div>
      ) : (
        <div className="file-empty">
          <Icon name="panel-files" size={32} />
          <h3>选择一个文件</h3>
          <p>从左侧文件树打开文件进行预览或编辑</p>
        </div>
      )}
    </div>
  );
  const issue = errorMessage && (
    <div className="panel-error" role="alert">
      <p>{errorMessage}</p>
      <button
        className="secondary-button"
        onClick={() => {
          if (saveError) void save();
          else if (fileError && !dirty) setFileGeneration(value => value + 1);
          else setGeneration(value => value + 1);
        }}
      >
        <Icon name="settings-refresh" size={13} />
        重试
      </button>
    </div>
  );

  if (layout === 'page') {
    return (
      <div className="file-panel files-page">
        <aside
          className="file-page-sidebar"
          aria-label="工作区文件"
          aria-hidden={!sidebarOpen}
          inert={!sidebarOpen}
        >
          <header className="file-page-sidebar-header">
            <h1>文件</h1>
          </header>
          {fileTree}
        </aside>
        <div
          className="resize-handle file-page-resize-handle"
          onPointerDown={onResizeSidebar}
        />
        <section className="file-page-main" aria-label="文件详情">
          {viewerHeader}
          {issue}
          {linkError && <div className="inline-error" role="alert">{linkError}</div>}
          {viewerContent}
        </section>
      </div>
    );
  }

  return (
    <div className="file-panel">
      {viewerHeader}
      {issue}
      {linkError && <div className="inline-error" role="alert">{linkError}</div>}
      <div className="file-workspace">
        {viewerContent}
        {treeOpen && fileTree}
      </div>
    </div>
  );
}
