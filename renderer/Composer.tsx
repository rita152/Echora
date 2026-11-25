import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, FileText, Image as ImageIcon, LoaderCircle, Paperclip, Square, X } from 'lucide-react';
import {
  checkedPromptWithReferences,
  commands,
  isSupportedImageMimeType,
  maxAttachmentImages,
  supportedImageMimeTypes,
  type ComposerImage,
  type DraftFileReference,
  type SupportedImageMimeType,
} from './model';
import { Icon } from './Icon';
import { composerDrafts, useComposerDraft } from './composer-drafts';
import { ModelPicker } from './ModelPicker';
import { useComposerModel, type ComposerModelPreference } from './composer-model';
import { resolveMentionFileIcon } from './file-icons';
import { mentionIconSvg } from './mention-icons';
import type { ImageSourceMetadata } from '../desktop/contracts.js';
import type { SessionRecord } from '../src/domain.js';
import type { WorkspaceEntry, WorkspaceFile } from '../src/workspace.js';
import { workspaceRequest } from './workspace-request';
import {
  composerImageViewerResource,
  defaultLocalDeviceMetadata,
  getActiveComposerDraftKey,
  getCachedImageAsset,
  ImagePreviewButton,
  persistImageAssetToServer,
  setActiveComposerDraftKey,
  subscribeImageAssetChanges,
  useImageViewer,
  type ImageViewerResource,
} from './image-viewer-context';
import { downloadedImageName, fitImageForComposer, fitImageForExport, flattenImage } from './image-viewer-editor';

interface Props {
  sessionId: string;
  workspaceCwd?: string;
  draftKey?: string;
  busy: boolean;
  readOnly?: boolean;
  session?: SessionRecord;
  topBar?: ReactNode;
  onSubmit(
    text: string,
    references: DraftFileReference[],
    images: ComposerImage[],
    preference?: ComposerModelPreference,
  ): Promise<void>;
  onStop(): Promise<void>;
}
type MentionEntry = Pick<WorkspaceEntry, 'path' | 'kind'>;
type MentionResults = { request: string; entries: MentionEntry[] } | { request: string; error: string };
type ComposerImageMenuTarget =
  | { kind: 'attachment'; image: ComposerImage }
  | { kind: 'reference'; reference: DraftFileReference };
type ImageContextMenuState = {
  x: number;
  y: number;
  left: number;
  top: number;
  target: ComposerImageMenuTarget;
};
const mentionResultLimit = 8;
const maxTextAttachmentBytes = 1_000_000;
const imageExtensionTypes: Record<string, SupportedImageMimeType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};
let attachmentSequence = 0;

function resolveImageMimeType(file: File): SupportedImageMimeType | null {
  const type = file.type.toLowerCase();
  if (isSupportedImageMimeType(type)) return type;
  const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
  return imageExtensionTypes[extension] ?? null;
}

function hasFileTransfer(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

function readImageAttachment(file: File, mimeType: SupportedImageMimeType): Promise<ComposerImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? '');
      const comma = raw.indexOf(',');
      if (comma < 0) {
        reject(new Error(`无法读取图片 ${file.name}`));
        return;
      }
      const data = raw.slice(comma + 1);
      if (!data) {
        reject(new Error(`图片 ${file.name} 内容为空`));
        return;
      }
      resolve({
        id: `img-${Date.now()}-${++attachmentSequence}`,
        name: file.name || `image.${mimeType.split('/')[1]}`,
        mimeType,
        data,
        dataUrl: `data:${mimeType};base64,${data}`,
      });
    };
    reader.onerror = () => reject(reader.error ?? new Error(`无法读取图片 ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function readTextAttachment(file: File): Promise<string | null> {
  if (file.size > maxTextAttachmentBytes) {
    throw new Error(`文本附件 ${file.name} 超过 1 MB 上限。`);
  }
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const probeLength = Math.min(bytes.length, 8192);
  for (let index = 0; index < probeLength; index += 1) {
    if (bytes[index] === 0) return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function splitWorkspacePath(path: string) {
  const lastSlash = path.lastIndexOf('/');
  return { name: path.slice(lastSlash + 1), parent: path.slice(0, Math.max(lastSlash, 0)) };
}

function MentionGlyph({ entry }: { entry: MentionEntry }) {
  const icon = entry.kind === 'directory' ? 'mention-folder' : resolveMentionFileIcon(entry.path);
  const svg = mentionIconSvg(icon);
  const className = entry.kind === 'directory' ? 'workspace-picker-folder-icon' : 'workspace-picker-file-icon';
  return svg
    ? <span className={className} aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} />
    : <Icon className={className} name={icon} />;
}

export function Composer(props: Props) {
  const draftKey = props.draftKey ?? props.sessionId;
  return <ComposerEditor key={draftKey} {...props} draftKey={draftKey} />;
}

function ComposerEditor({
  sessionId,
  workspaceCwd = '',
  draftKey,
  busy,
  readOnly = false,
  session,
  topBar,
  onSubmit,
  onStop,
}: Props & { draftKey: string }) {
  const { text, references, images, pending, setText, setReferences, setImages } = useComposerDraft(draftKey);
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [directory, setDirectory] = useState('');
  const [mentionResults, setMentionResults] = useState<MentionResults | null>(null);
  const [addMenu, setAddMenu] = useState(false);
  const [imageContextMenu, setImageContextMenu] = useState<ImageContextMenuState | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model = useComposerModel(session, setError);
  const wrapRef = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageMenuRef = useRef<HTMLDivElement>(null);
  const activeMentionOption = useRef<HTMLButtonElement>(null);
  const mentionSelection = useRef(0);
  const attachFilesRef = useRef<(files: readonly File[]) => Promise<void>>(async () => {});
  const pickerId = useId();
  const mentionQuery = /(?:^|\s)@([^\s]*)$/.exec(text)?.[1];
  const workspaceSession = sessionId || null;
  const viewer = useImageViewer();
  const showMention = !dismissed && !readOnly && !pending && mentionQuery !== undefined && !!(workspaceSession || workspaceCwd);
  const mentionRequest = !showMention ? null : directory
    ? workspaceRequest(workspaceSession, workspaceCwd, 'tree', { path: directory })
    : workspaceRequest(workspaceSession, workspaceCwd, 'search', { q: mentionQuery });
  const currentResults = mentionResults?.request === mentionRequest ? mentionResults : null;
  const entries = currentResults && 'entries' in currentResults ? currentResults.entries : [];
  const folderFilter = directory ? mentionQuery?.toLocaleLowerCase() : undefined;
  const visibleEntries = folderFilter
    ? entries.filter(entry => splitWorkspacePath(entry.path).name.toLocaleLowerCase().includes(folderFilter))
    : entries;
  const limitedEntries = visibleEntries.slice(0, mentionResultLimit);
  const showMentionHeading = !directory && mentionQuery === '';
  const commandSuggestions = !dismissed && /^\/[^\s]*$/.test(text)
    ? commands.filter(command => command.name.includes(text)) : [];
  const optionCount = showMention ? limitedEntries.length : commandSuggestions.length;
  const activeIndex = Math.min(selected, optionCount - 1);

  useEffect(() => {
    if (!mentionRequest) return;
    setMentionResults(null);
    let disposed = false;
    const timer = setTimeout(async () => {
      try {
        const results = directory
          ? (await window.echora.request<{ entries: WorkspaceEntry[] }>('GET', mentionRequest)).entries
          : await window.echora.request<MentionEntry[]>('GET', mentionRequest);
        if (!disposed) setMentionResults({ request: mentionRequest, entries: results });
      } catch (cause) {
        if (!disposed) setMentionResults({ request: mentionRequest, error: String(cause) });
      }
    }, directory ? 0 : 150);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [directory, mentionRequest]);

  useEffect(() => {
    activeMentionOption.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, currentResults]);

  useEffect(() => {
    if (readOnly) return;
    setActiveComposerDraftKey(draftKey);
    return () => {
      if (getActiveComposerDraftKey() === draftKey) {
        setActiveComposerDraftKey(null);
      }
    };
  }, [draftKey, readOnly]);

  useEffect(() => {
    return subscribeImageAssetChanges((asset) => {
      const currentDraft = composerDrafts.get(draftKey);
      if (currentDraft.pending) return;
      const matchesImage = currentDraft.images.some(item => item.assetId === asset.id || item.id === asset.id);
      const matchesReference = currentDraft.references.some(ref =>
        ref.kind === 'image' && (ref.assetId === asset.id || ref.image?.assetId === asset.id || ref.image?.id === asset.id));
      if (!matchesImage && !matchesReference) return;

      void fitImageForComposer(asset.compositeDataUrl).then((fitted) => {
        const latest = composerDrafts.get(draftKey);
        if (latest.pending) return;
        let changed = false;
        const nextImages = latest.images.map((item) => {
          if (item.assetId !== asset.id && item.id !== asset.id) return item;
          changed = true;
          return {
            ...item,
            assetId: asset.id,
            mimeType: fitted.mimeType,
            data: fitted.data,
            dataUrl: fitted.dataUrl,
            baseDataUrl: asset.originalDataUrl,
            annotations: asset.annotations,
            comments: asset.comments,
            metadata: asset.metadata,
          };
        });
        const nextReferences = latest.references.map((reference) => {
          if (reference.kind !== 'image' || !reference.image) return reference;
          if (reference.assetId !== asset.id && reference.image.assetId !== asset.id && reference.image.id !== asset.id) {
            return reference;
          }
          changed = true;
          return {
            ...reference,
            assetId: asset.id,
            mimeType: fitted.mimeType,
            metadata: asset.metadata,
            image: {
              ...reference.image,
              assetId: asset.id,
              mimeType: fitted.mimeType,
              data: fitted.data,
              dataUrl: fitted.dataUrl,
              baseDataUrl: asset.originalDataUrl,
              annotations: asset.annotations,
              comments: asset.comments,
              metadata: asset.metadata,
            },
          };
        });
        if (changed) {
          composerDrafts.update(draftKey, draft => ({
            ...draft,
            references: nextReferences,
            images: nextImages,
          }));
        }
      }).catch(() => undefined);
    });
  }, [draftKey]);

  function closeSuggestions() {
    mentionSelection.current++;
    setDismissed(true);
    setDirectory('');
  }

  function editText(value: string) {
    mentionSelection.current++;
    setText(value);
    setDismissed(false);
    setSelected(0);
    if (!/(?:^|\s)@[^\s]*$/.test(value)) setDirectory('');
  }

  function browseDirectory(path: string) {
    editText(text.replace(/@[^\s]*$/, '@'));
    setDirectory(path);
    input.current?.focus();
  }

  async function selectMention(entry: MentionEntry) {
    setError(null);
    if (entry.kind === 'directory') {
      browseDirectory(entry.path);
      return;
    }
    const selection = ++mentionSelection.current;
    try {
      const file = await window.echora.request<WorkspaceFile>(
        'GET',
        workspaceRequest(workspaceSession, workspaceCwd, 'file', { path: entry.path, includeMetadata: '1' }),
      );
      if (selection !== mentionSelection.current) return;
      const draft = composerDrafts.get(draftKey);
      if (draft.pending || draft.text !== text) return;
      if (file.kind === 'image') {
        const rawDataUrl = `data:${file.mimeType};base64,${file.data}`;
        const fitted = await fitImageForComposer(rawDataUrl);
        if (selection !== mentionSelection.current) return;
        const device = file.metadata?.device ?? defaultLocalDeviceMetadata();
        const cwd = file.metadata?.cwd ?? (session?.cwd || workspaceCwd || null);
        const metadata: ImageSourceMetadata = {
          origin: 'mention',
          device,
          cwd,
          worktree: file.metadata?.worktree ?? null,
          path: file.path,
          sourceUrl: null,
        };
        const lookupKey = `session:${workspaceSession ?? 'draft'}:mention:${device.id}:${cwd ?? ''}:${file.path}`;
        const persisted = await persistImageAssetToServer({
          lookupKey,
          sessionId: workspaceSession,
          name: file.path.split('/').at(-1) || file.path,
          originalDataUrl: rawDataUrl,
          compositeDataUrl: rawDataUrl,
          annotations: [],
          comments: [],
          metadata,
          deviceId: device.id,
        }).catch(() => null);
        if (selection !== mentionSelection.current) return;
        const effectiveComposite = persisted && persisted.annotations.length > 0
          ? await fitImageForComposer(persisted.compositeDataUrl)
          : fitted;
        const effectiveAssetId = persisted?.id;
        const effectiveMetadata = persisted?.metadata ?? metadata;
        const image: ComposerImage = {
          id: effectiveAssetId ?? `mention-${Date.now()}-${++attachmentSequence}`,
          ...(effectiveAssetId ? { assetId: effectiveAssetId } : {}),
          name: file.path.split('/').at(-1) || file.path,
          mimeType: effectiveComposite.mimeType,
          data: effectiveComposite.data,
          dataUrl: effectiveComposite.dataUrl,
          baseDataUrl: persisted?.originalDataUrl ?? rawDataUrl,
          annotations: persisted?.annotations ?? [],
          comments: persisted?.comments ?? [],
          metadata: effectiveMetadata,
        };
        const latestDraft = composerDrafts.get(draftKey);
        if (latestDraft.pending || latestDraft.text !== text) return;
        const nextText = text.replace(/@[^\s]*$/, '');
        const mentionRef: DraftFileReference = {
          path: entry.path,
          content: `[图片引用: ${entry.path}]`,
          kind: 'image',
          mimeType: image.mimeType,
          ...(effectiveAssetId ? { assetId: effectiveAssetId } : {}),
          metadata: effectiveMetadata,
          image,
        };
        const nextReferences = latestDraft.references.some(item => item.path === entry.path)
          ? latestDraft.references.map(item => (item.path === entry.path ? mentionRef : item))
          : [...latestDraft.references, mentionRef];
        checkedPromptWithReferences(nextText, nextReferences, latestDraft.images);
        composerDrafts.update(draftKey, () => ({ text: nextText, references: nextReferences }));
        closeSuggestions();
        return;
      }
      const nextText = text.replace(/@[^\s]*$/, '');
      const nextReferences = draft.references.some(item => item.path === entry.path)
        ? draft.references
        : [...draft.references, { path: entry.path, content: file.content }];
      checkedPromptWithReferences(nextText, nextReferences, draft.images);
      composerDrafts.update(draftKey, () => ({ text: nextText, references: nextReferences }));
      closeSuggestions();
    } catch (cause) {
      if (selection === mentionSelection.current) setError(String(cause));
    }
  }
  async function attachFiles(files: readonly File[]) {
    if (!files.length || readOnly || pending) return;
    setError(null);
    setAddMenu(false);
    const currentDraft = composerDrafts.get(draftKey);
    const nextImages = [...currentDraft.images];
    const nextReferences = [...currentDraft.references];
    const warnings: string[] = [];

    for (const file of files) {
      const imageMimeType = resolveImageMimeType(file);
      if (imageMimeType) {
        if (nextImages.length >= maxAttachmentImages) {
          warnings.push(`单次最多上传 ${maxAttachmentImages} 张图片附件。`);
          continue;
        }
        try {
          const image = await readImageAttachment(file, imageMimeType);
          image.metadata = {
            origin: 'attachment',
            device: defaultLocalDeviceMetadata(),
            cwd: session?.cwd || workspaceCwd || null,
            worktree: null,
            path: image.name,
            sourceUrl: null,
          };
          const candidateImages = [...nextImages, image];
          checkedPromptWithReferences(currentDraft.text, nextReferences, candidateImages);
          nextImages.push(image);
        } catch (cause) {
          warnings.push(cause instanceof Error ? cause.message : String(cause));
        }
        continue;
      }

      try {
        const textContent = await readTextAttachment(file);
        if (textContent === null) {
          warnings.push('仅支持 PNG、JPEG、WebP、GIF 图片或纯文本文件。');
          continue;
        }
        const referencePath = file.name || 'attachment.txt';
        const existingIndex = nextReferences.findIndex(item => item.path === referencePath);
        const candidateReferences = existingIndex >= 0
          ? nextReferences.map((item, index) => (index === existingIndex ? { path: referencePath, content: textContent } : item))
          : [...nextReferences, { path: referencePath, content: textContent }];
        checkedPromptWithReferences(currentDraft.text, candidateReferences, nextImages);
        nextReferences.splice(0, nextReferences.length, ...candidateReferences);
      } catch (cause) {
        warnings.push(cause instanceof Error ? cause.message : String(cause));
      }
    }

    if (
      nextImages.length !== currentDraft.images.length
      || nextReferences.length !== currentDraft.references.length
      || nextReferences.some((item, index) => item !== currentDraft.references[index])
    ) {
      composerDrafts.update(draftKey, draft => ({
        text: draft.text,
        references: nextReferences,
        images: nextImages,
      }));
      input.current?.focus();
    }
    if (warnings.length > 0) {
      setError([...new Set(warnings)].join(' '));
    }
  }
  attachFilesRef.current = attachFiles;

  useEffect(() => {
    if (readOnly) return;
    const host = wrapRef.current;
    if (!host) return;
    const dropZone = host.closest<HTMLElement>('.home-page, .workspace, .side-chat, .cr-side-chat-dock') ?? host;
    let dragDepth = 0;

    const handleDragEnter = (event: DragEvent) => {
      if (!hasFileTransfer(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth += 1;
      setDragActive(true);
    };
    const handleDragOver = (event: DragEvent) => {
      if (!hasFileTransfer(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      setDragActive(true);
    };
    const handleDragLeave = (event: DragEvent) => {
      if (!hasFileTransfer(event.dataTransfer)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDragActive(false);
    };
    const handleDrop = (event: DragEvent) => {
      if (!hasFileTransfer(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepth = 0;
      setDragActive(false);
      const dropped = Array.from(event.dataTransfer?.files ?? []);
      if (dropped.length) void attachFilesRef.current(dropped);
    };
    const handleWindowReset = () => {
      dragDepth = 0;
      setDragActive(false);
    };

    dropZone.addEventListener('dragenter', handleDragEnter);
    dropZone.addEventListener('dragover', handleDragOver);
    dropZone.addEventListener('dragleave', handleDragLeave);
    dropZone.addEventListener('drop', handleDrop);
    window.addEventListener('dragend', handleWindowReset);
    window.addEventListener('blur', handleWindowReset);
    return () => {
      dropZone.removeEventListener('dragenter', handleDragEnter);
      dropZone.removeEventListener('dragover', handleDragOver);
      dropZone.removeEventListener('dragleave', handleDragLeave);
      dropZone.removeEventListener('drop', handleDrop);
      window.removeEventListener('dragend', handleWindowReset);
      window.removeEventListener('blur', handleWindowReset);
    };
  }, [readOnly, draftKey]);

  useEffect(() => {
    if (!imageContextMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !imageMenuRef.current?.contains(event.target)) {
        setImageContextMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setImageContextMenu(null);
      }
    };
    const handleDismiss = () => setImageContextMenu(null);
    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleDismiss);
    window.addEventListener('resize', handleDismiss);
    window.addEventListener('scroll', handleDismiss, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleDismiss);
      window.removeEventListener('resize', handleDismiss);
      window.removeEventListener('scroll', handleDismiss, true);
    };
  }, [imageContextMenu]);

  useLayoutEffect(() => {
    if (!imageContextMenu || !imageMenuRef.current) return;
    const rect = imageMenuRef.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(imageContextMenu.x, window.innerWidth - rect.width - 8));
    const top = imageContextMenu.y + rect.height + 8 <= window.innerHeight
      ? Math.max(8, imageContextMenu.y)
      : Math.max(8, imageContextMenu.y - rect.height);
    if (left !== imageContextMenu.left || top !== imageContextMenu.top) {
      setImageContextMenu((current) => (current ? { ...current, left, top } : null));
    }
  }, [imageContextMenu?.x, imageContextMenu?.y]);

  function openImageContextMenu(event: ReactMouseEvent, target: ComposerImageMenuTarget) {
    event.preventDefault();
    event.stopPropagation();
    setAddMenu(false);
    setImageContextMenu({
      x: event.clientX,
      y: event.clientY,
      left: Math.max(8, Math.min(event.clientX, window.innerWidth - 120)),
      top: Math.max(8, Math.min(event.clientY, window.innerHeight - 40)),
      target,
    });
  }

  async function copyComposerImage(target: ComposerImageMenuTarget) {
    setImageContextMenu(null);
    setError(null);
    try {
      let src: string;
      let name: string;
      if (target.kind === 'attachment') {
        const cached = getCachedImageAsset({
          assetId: target.image.assetId ?? target.image.id,
          lookupKey: `composer:${target.image.id}`,
        });
        src = cached?.compositeDataUrl || target.image.dataUrl;
        name = cached?.name || target.image.name;
      } else {
        const lookupKey = target.reference.metadata
          ? `session:${workspaceSession ?? 'draft'}:mention:${target.reference.metadata.device.id}:${target.reference.metadata.cwd ?? ''}:${target.reference.path}`
          : undefined;
        const cached = getCachedImageAsset({
          assetId: target.reference.assetId ?? target.reference.image?.assetId,
          lookupKey,
        });
        const cachedSrc = cached?.compositeDataUrl || target.reference.image?.dataUrl;
        if (cachedSrc) {
          src = cachedSrc;
        } else {
          const loaded = await window.echora.request<WorkspaceFile>(
            'GET',
            workspaceRequest(workspaceSession, workspaceCwd, 'file', { path: target.reference.path, includeMetadata: '1' }),
            undefined,
            target.reference.metadata?.device.id,
          );
          if (loaded.kind !== 'image') throw new Error('引用目标不是图片文件');
          src = `data:${loaded.mimeType};base64,${loaded.data}`;
        }
        name = cached?.name || target.reference.image?.name || target.reference.path.split('/').at(-1) || target.reference.path;
      }
      const flattened = await flattenImage(src, []);
      const dataUrl = await fitImageForExport(flattened);
      const mimeType = dataUrl.startsWith('data:image/jpeg;') ? 'image/jpeg' : 'image/png';
      await window.echora.copyImage({
        dataUrl,
        fileName: downloadedImageName(name, mimeType),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function submit() {
    setImageContextMenu(null);
    const submitted = composerDrafts.beginSubmission(draftKey);
    if (!submitted) return;
    setError(null);
    try {
      await model.pending.current;
      await onSubmit(submitted.text, submitted.references, submitted.images, model.preference);
      composerDrafts.finishSubmission(draftKey, submitted, true);
    } catch (cause) {
      composerDrafts.finishSubmission(draftKey, submitted, false);
      setError(String(cause));
    }
  }
  if (readOnly)
    return (
      <div className="readonly-note">Worker 详情只读。请在主会话中向 orchestrator 发送指令。</div>
    );
  return (
    <div ref={wrapRef} className="composer-wrap">
      {error && (
        <div className="inline-error" role="alert">
          {error}
          <button aria-label="关闭输入错误" onClick={() => setError(null)}>
            <X size={13} />
          </button>
        </div>
      )}
      {topBar}
      <div className={`composer${dragActive ? ' is-drag-active' : ''}`}>
        {dragActive && (
          <div className="composer-drop-hint" aria-live="polite">
            <Paperclip size={14} aria-hidden="true" />
            <span>松开以添加附件</span>
          </div>
        )}
        {showMention && (
          <div className="workspace-picker">
            <div className="workspace-picker-scroll">
              {showMentionHeading && <div className="workspace-picker-heading">文件和文件夹</div>}
              {directory && (
                <button className="workspace-picker-parent" title={directory} type="button"
                  tabIndex={-1} aria-label={`返回上一级目录（当前为 ${directory}）`}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => browseDirectory(splitWorkspacePath(directory).parent)}>
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span className="truncate">{directory}</span>
                </button>
              )}
              <div className="workspace-picker-list" id={pickerId} role="listbox" aria-label="工作区文件与目录"
                aria-busy={!currentResults}>
                {limitedEntries.map((entry, index) => {
                  const { name, parent } = splitWorkspacePath(entry.path);
                  const active = index === activeIndex;
                  const isDirectory = entry.kind === 'directory';
                  return (
                    <button type="button" role="option" tabIndex={-1} id={`${pickerId}-${index}`} key={entry.path}
                      ref={active ? activeMentionOption : null} aria-selected={active} title={entry.path}
                      aria-label={`${entry.path} ${isDirectory ? '文件夹' : '项目文件'}`}
                      onMouseDown={event => event.preventDefault()}
                      onMouseMove={() => setSelected(index)} onClick={() => void selectMention(entry)}>
                      <MentionGlyph entry={entry} />
                      <span className="workspace-picker-entry">
                        <span className="workspace-picker-name truncate">{name}</span>
                        {parent && parent !== directory && <small className="truncate">{parent}</small>}
                      </span>
                    </button>
                  );
                })}
              </div>
              {!limitedEntries.length && (
                <div className="workspace-picker-status" role="status">
                  {!currentResults ? '正在查找…' : 'error' in currentResults ? currentResults.error : '没有匹配的文件或目录'}
                </div>
              )}
            </div>
          </div>
        )}
        {commandSuggestions.length > 0 && (
          <div className="suggestions" role="listbox" aria-label="输入候选">
            {commandSuggestions.map((suggestion, index) => (
              <button
                key={suggestion.name}
                role="option"
                aria-selected={index === activeIndex}
                className={index === activeIndex ? 'selected' : ''}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => editText(`${suggestion.name} `)}
              >
                <span>
                  <span className="slash-icon">/</span>
                  {suggestion.name}
                </span>
                <small>{suggestion.description}</small>
              </button>
            ))}
          </div>
        )}
        {images.length > 0 && (
          <div className="composer-attachments" role="list" aria-label="图片附件">
            {images.map((image) => (
              <div className="composer-attachment-image" role="listitem" key={image.id} title={image.name}>
                <ImagePreviewButton
                  resource={composerImageViewerResource(image, { sessionId: workspaceSession })}
                  className="composer-attachment-preview"
                  ariaLabel={`预览 ${image.name}`}
                  onContextMenu={(event) => openImageContextMenu(event, { kind: 'attachment', image })}
                />
                <button
                  type="button"
                  className="composer-attachment-remove"
                  aria-label={`移除附件 ${image.name}`}
                  disabled={pending}
                  onClick={() =>
                    setImages((current) => current.filter((item) => item.id !== image.id))
                  }
                >
                  <X size={10} strokeWidth={2.5} />
                </button>
              </div>
            ))}
          </div>
        )}
        {references.length > 0 && (
          <div className="reference-list">
            {references.map((reference) => (
              reference.kind === 'image' ? (
                <span className="reference reference-image" key={reference.path} title={reference.path}>
                  <button
                    type="button"
                    className="reference-preview-trigger"
                    aria-label={`预览 ${reference.path}`}
                    onContextMenu={(event) => openImageContextMenu(event, { kind: 'reference', reference })}
                    onClick={() => {
                      const lookupKey = reference.metadata
                        ? `session:${workspaceSession ?? 'draft'}:mention:${reference.metadata.device.id}:${reference.metadata.cwd ?? ''}:${reference.path}`
                        : undefined;
                      const viewerResource: ImageViewerResource = reference.image
                        ? {
                            ...composerImageViewerResource(reference.image, {
                              sessionId: workspaceSession,
                              lookupKey,
                            }),
                            assetId: reference.assetId ?? reference.image.assetId,
                          }
                        : {
                            id: `mention:${reference.path}`,
                            assetId: reference.assetId,
                            lookupKey,
                            sessionId: workspaceSession,
                            name: reference.path.split('/').at(-1) || reference.path,
                            mimeType: reference.mimeType ?? 'image/png',
                            src: '',
                            metadata: reference.metadata,
                            load: async () => {
                              const loaded = await window.echora.request<WorkspaceFile>(
                                'GET',
                                workspaceRequest(workspaceSession, workspaceCwd, 'file', { path: reference.path, includeMetadata: '1' }),
                                undefined,
                                reference.metadata?.device.id,
                              );
                              if (loaded.kind !== 'image') throw new Error('引用目标不是图片文件');
                              return {
                                src: `data:${loaded.mimeType};base64,${loaded.data}`,
                                mimeType: loaded.mimeType,
                                metadata: loaded.metadata,
                              };
                            },
                          };
                      viewer.open(viewerResource);
                    }}
                  >
                    <ImageIcon size={12} />
                    <span>{reference.path}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`移除引用 ${reference.path}`}
                    disabled={pending}
                    onClick={() =>
                      setReferences((current) =>
                        current.filter((file) => file.path !== reference.path),
                      )
                    }
                  >
                    <X size={12} />
                  </button>
                </span>
              ) : (
                <span className="reference" key={reference.path} title={reference.content}>
                  <FileText size={12} />
                  {reference.path}
                  <button
                    aria-label={`移除引用 ${reference.path}`}
                    disabled={pending}
                    onClick={() =>
                      setReferences((current) =>
                        current.filter((file) => file.path !== reference.path),
                      )
                    }
                  >
                    <X size={12} />
                  </button>
                </span>
              )
            ))}
          </div>
        )}
        <textarea
          ref={input}
          aria-label="消息输入"
          aria-controls={showMention ? pickerId : undefined}
          aria-activedescendant={showMention && activeIndex >= 0 ? `${pickerId}-${activeIndex}` : undefined}
          placeholder="随心输入"
          value={text}
          rows={2}
          disabled={pending}
          onFocus={() => { if (!readOnly) setActiveComposerDraftKey(draftKey); }}
          onChange={(event) => editText(event.target.value)}
          onPaste={(event) => {
            const pastedFiles = Array.from(event.clipboardData?.files ?? []).filter(
              (file) => resolveImageMimeType(file) !== null,
            );
            if (!pastedFiles.length) return;
            if (!event.clipboardData?.getData('text/plain')) event.preventDefault();
            void attachFiles(pastedFiles);
          }}
          onBlur={() => { if (showMention) closeSuggestions(); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && (showMention || commandSuggestions.length)) {
              event.preventDefault();
              closeSuggestions();
              return;
            }
            if (showMention && directory && !mentionQuery && event.key === 'ArrowLeft' &&
                event.currentTarget.selectionStart === text.length) {
              event.preventDefault();
              browseDirectory(splitWorkspacePath(directory).parent);
              return;
            }
            if (optionCount && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
              event.preventDefault();
              setSelected((activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + optionCount) % optionCount);
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              const entry = limitedEntries[activeIndex];
              const command = commandSuggestions[activeIndex];
              if (showMention) {
                if (entry) void selectMention(entry);
              } else if (command) editText(`${command.name} `);
              else void submit();
            }
          }}
        />
        <div className="composer-bottom">
          <div className="composer-tools">
            <button
              aria-label="添加内容"
              title="添加文件等内容"
              onClick={() => {
                setImageContextMenu(null);
                setAddMenu((value) => !value);
              }}
            >
              <Icon name="add" />
            </button>
            <button
              className="permission-indicator"
              title="当前工具使用本机用户权限；权限配置将在第 11 阶段接入"
              aria-label="当前权限：完全访问"
            >
              <Icon name="permission" />
              <span>完全访问</span>
            </button>
          </div>
          <div className="composer-actions">
            <ModelPicker {...model.picker} onOpen={() => { setAddMenu(false); model.picker.onOpen(); }} />
            {busy ? (
              <button
                className="stop-button"
                aria-label="停止运行"
                onClick={() => {
                  void onStop().catch((cause) => setError(String(cause)));
                }}
              >
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button
                className="send-button"
                aria-label="发送消息"
                disabled={pending || (!text.trim() && !references.length && !images.length)}
                onClick={() => void submit()}
              >
                {pending ? (
                  <LoaderCircle size={17} className="spin" />
                ) : (
                  <Icon name="dictation-send" size={16} />
                )}
              </button>
            )}
          </div>
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          accept={`${supportedImageMimeTypes.join(',')},text/*,.md,.json,.ts,.tsx,.js,.jsx,.py,.css,.html,.yml,.yaml,.txt,.csv,.log`}
          onChange={(event) => {
            const picked = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (picked.length) void attachFiles(picked);
          }}
        />
        {addMenu && (
          <div className="context-menu">
            <button
              aria-label="添加图片或文件"
              onClick={() => {
                setAddMenu(false);
                fileInput.current?.click();
              }}
            >
              <Paperclip size={15} aria-hidden="true" />
              添加图片或文件
            </button>
            <button
              aria-label="引用文件"
              onClick={() => {
                editText(`${text}${text && !/\s$/.test(text) ? ' ' : ''}@`);
                setAddMenu(false);
                input.current?.focus();
              }}
            >
              <Icon name="panel-files" />
              引用文件
            </button>
            <button
              aria-label="会话命令"
              onClick={() => {
                editText('/');
                setAddMenu(false);
                input.current?.focus();
              }}
            >
              <Icon name="command-chat" />
              会话命令
            </button>
          </div>
        )}
      </div>
      {imageContextMenu && createPortal(
        <div
          ref={imageMenuRef}
          className="composer-image-menu"
          role="menu"
          aria-label="图片操作"
          style={{ left: imageContextMenu.left, top: imageContextMenu.top }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => void copyComposerImage(imageContextMenu.target)}
          >
            <span>复制图片</span>
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}
