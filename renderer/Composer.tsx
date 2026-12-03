import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Code2,
  Cpu,
  FileCode2,
  FileText,
  GitBranch,
  Image as ImageIcon,
  LoaderCircle,
  Paperclip,
  Puzzle,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import {
  checkedPromptWithReferences,
  fileReferenceKey,
  formatFileReferenceLabel,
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
import {
  filterSkills,
  filterSlashCommands,
  parseMentionTrigger,
  parseSkillDollarTrigger,
  parseSlashTrigger,
  resolveModelByQuery,
  useSlashCommandCatalog,
} from './composer-commands';
import { resolveMentionFileIcon } from './file-icons';
import { mentionIconSvg } from './mention-icons';
import { fileLanguage } from './file-language';
import type {
  AgentHarnessId,
  ImageSourceMetadata,
  SlashCommandEntry,
  SlashCommandSkill,
  WorkspaceWorktreeEntry,
} from '../desktop/contracts.js';
import type { SessionRecord } from '../src/domain.js';
import type { WorkspaceEntry, WorkspaceFile } from '../src/workspace.js';
import { harnessDisplayName, isPickerModelSelected, type PickerModel } from './harness-ui-model';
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
  deviceId?: string;
  draftKey?: string;
  busy: boolean;
  readOnly?: boolean;
  session?: SessionRecord;
  harness?: AgentHarnessId;
  onChangeHarness?(harness: AgentHarnessId): void;
  onOpenSettings?(): void;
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
type RangeEditorState = {
  mode: 'new' | 'edit';
  referenceKey?: string;
  path: string;
  worktree?: string;
  deviceId?: string;
  startLine: string;
  endLine: string;
  totalLines: number | null;
  preview: string;
  loading: boolean;
  error: string | null;
};
type SnippetEditorState = {
  referenceKey?: string;
  label: string;
  language: string;
  content: string;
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

function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|webp|gif|avif)$/i.test(path);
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

function worktreeLabel(entry: WorkspaceWorktreeEntry): string {
  const folder = entry.path.split(/[\\/]/).filter(Boolean).at(-1) || entry.path;
  if (entry.branch) return `${entry.branch} (${folder})`;
  return folder;
}

function MentionGlyph({ entry }: { entry: MentionEntry }) {
  const icon = entry.kind === 'directory' ? 'mention-folder' : resolveMentionFileIcon(entry.path);
  const svg = mentionIconSvg(icon);
  const className = entry.kind === 'directory' ? 'workspace-picker-folder-icon' : 'workspace-picker-file-icon';
  return svg
    ? <span className={className} aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} />
    : <Icon className={className} name={icon} />;
}

function CommandGlyph({ command }: { command: SlashCommandEntry }) {
  if (command.kind === 'skill') {
    return <Icon className="suggestion-leading-icon" name="skill-cube" size={16} />;
  }
  if (command.kind === 'prompt') {
    return <Icon className="suggestion-leading-icon" name="markdown-file-document" size={16} />;
  }
  if (command.kind === 'extension') {
    return <Puzzle className="suggestion-leading-icon" size={15} aria-hidden="true" />;
  }
  if (command.name === 'new') {
    return <Icon className="suggestion-leading-icon" name="new-chat" size={16} />;
  }
  if (command.name === 'continue') {
    return <Icon className="suggestion-leading-icon" name="forward" size={16} />;
  }
  if (command.name === 'compact') {
    return <Sparkles className="suggestion-leading-icon" size={15} aria-hidden="true" />;
  }
  if (command.name === 'side') {
    return <Icon className="suggestion-leading-icon" name="browser-tool-side-chat" size={16} />;
  }
  if (command.name === 'model') {
    return <Cpu className="suggestion-leading-icon" size={15} aria-hidden="true" />;
  }
  return <Icon className="suggestion-leading-icon" name="command-chat" size={16} />;
}

function commandSectionTitle(kind: SlashCommandEntry['kind']): string {
  switch (kind) {
    case 'builtin':
      return '命令';
    case 'skill':
      return '技能';
    case 'prompt':
      return '提示词模板';
    case 'extension':
      return '扩展命令';
  }
}

export function Composer(props: Props) {
  const draftKey = props.draftKey ?? props.sessionId;
  return <ComposerEditor key={draftKey} {...props} draftKey={draftKey} />;
}

function ComposerEditor({
  sessionId,
  workspaceCwd = '',
  deviceId,
  draftKey,
  busy,
  readOnly = false,
  session,
  harness,
  onChangeHarness,
  onOpenSettings,
  topBar,
  onSubmit,
  onStop,
}: Props & { draftKey: string }) {
  const { text, references, images, pending, setText, setReferences, setImages } = useComposerDraft(draftKey);
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [directory, setDirectory] = useState('');
  const [selectedWorktree, setSelectedWorktree] = useState<string>('');
  const [worktrees, setWorktrees] = useState<WorkspaceWorktreeEntry[]>([]);
  const [mentionResults, setMentionResults] = useState<MentionResults | null>(null);
  const [modelSubmenuOpen, setModelSubmenuOpen] = useState(false);
  const [modelSubmenuQuery, setModelSubmenuQuery] = useState('');
  const [addMenu, setAddMenu] = useState(false);
  const [imageContextMenu, setImageContextMenu] = useState<ImageContextMenuState | null>(null);
  const [rangeEditor, setRangeEditor] = useState<RangeEditorState | null>(null);
  const [snippetEditor, setSnippetEditor] = useState<SnippetEditorState | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effectiveHarness: AgentHarnessId = session?.harness ?? harness ?? 'pi';
  const model = useComposerModel(session, setError, {
    draftHarness: effectiveHarness,
    onChangeDraftHarness: onChangeHarness,
  });
  const wrapRef = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageMenuRef = useRef<HTMLDivElement>(null);
  const activeOptionRef = useRef<HTMLButtonElement>(null);
  const mentionSelection = useRef(0);
  const attachFilesRef = useRef<(files: readonly File[]) => Promise<void>>(async () => {});
  const pickerId = useId();

  const workspaceSession = sessionId || null;
  const effectiveCwd = session?.cwd || workspaceCwd;
  const viewer = useImageViewer();

  const parsedMention = useMemo(() => parseMentionTrigger(text), [text]);
  const slashQuery = useMemo(() => parseSlashTrigger(text), [text]);
  const dollarSkillQuery = useMemo(() => parseSkillDollarTrigger(text), [text]);
  const activeSkillPrefix = useMemo(() => /^\/skill:([^\s]+)(?:\s|$)/.exec(text)?.[1] ?? null, [text]);

  const showMention = !dismissed && !readOnly && !pending && !modelSubmenuOpen
    && parsedMention !== null && !!(workspaceSession || effectiveCwd);
  const showSkillMenu = !dismissed && !readOnly && !pending && !modelSubmenuOpen && !showMention
    && dollarSkillQuery !== null;
  const showCommandMenu = !dismissed && !readOnly && !pending && !showMention && !showSkillMenu
    && (modelSubmenuOpen || slashQuery !== null);

  const commandCatalog = useSlashCommandCatalog({
    sessionId: workspaceSession,
    cwd: effectiveCwd,
    harness: effectiveHarness,
    worktree: selectedWorktree || undefined,
    deviceId,
    enabled: !readOnly && (showCommandMenu || showSkillMenu || Boolean(workspaceSession || effectiveCwd)),
  });

  const mentionQuery = parsedMention?.query;
  const mentionRequest = !showMention ? null : directory
    ? workspaceRequest(workspaceSession, effectiveCwd, 'tree', {
        path: directory,
        worktree: selectedWorktree || undefined,
        deviceId,
      })
    : workspaceRequest(workspaceSession, effectiveCwd, 'search', {
        q: mentionQuery ?? '',
        worktree: selectedWorktree || undefined,
        deviceId,
      });
  const currentResults = mentionResults?.request === mentionRequest ? mentionResults : null;
  const entries = currentResults && 'entries' in currentResults ? currentResults.entries : [];
  const folderFilter = directory ? mentionQuery?.toLocaleLowerCase() : undefined;
  const visibleEntries = folderFilter
    ? entries.filter(entry => splitWorkspacePath(entry.path).name.toLocaleLowerCase().includes(folderFilter))
    : entries;
  const limitedEntries = visibleEntries.slice(0, mentionResultLimit);
  const showMentionHeading = !directory && parsedMention?.rawToken === '';

  const commandSuggestions = useMemo(() => {
    if (!showCommandMenu || modelSubmenuOpen || slashQuery === null) return [];
    return filterSlashCommands(commandCatalog.commands, slashQuery);
  }, [showCommandMenu, modelSubmenuOpen, slashQuery, commandCatalog.commands]);

  const skillSuggestions = useMemo(() => {
    if (!showSkillMenu) return [];
    return filterSkills(commandCatalog.skills, dollarSkillQuery);
  }, [showSkillMenu, dollarSkillQuery, commandCatalog.skills]);

  const modelSubmenuOptions = useMemo(() => {
    if (!modelSubmenuOpen) return [];
    const needle = modelSubmenuQuery.trim().toLocaleLowerCase();
    return model.picker.models.filter((item) => {
      if (model.picker.lockedHarness !== null && (item.harness ?? 'pi') !== model.picker.lockedHarness) {
        return false;
      }
      return !needle
        || item.name.toLocaleLowerCase().includes(needle)
        || `${item.provider}/${item.modelId}`.toLocaleLowerCase().includes(needle)
        || harnessDisplayName(item.harness).toLocaleLowerCase().includes(needle);
    });
  }, [modelSubmenuOpen, modelSubmenuQuery, model.picker.models, model.picker.lockedHarness]);

  const showCommandSections = !slashQuery && commandSuggestions.some((item) => item.kind !== 'builtin');

  const optionCount = showMention
    ? limitedEntries.length
    : modelSubmenuOpen
      ? modelSubmenuOptions.length
      : showSkillMenu
        ? skillSuggestions.length
        : commandSuggestions.length;
  const activeIndex = optionCount > 0 ? Math.min(selected, optionCount - 1) : -1;

  // Reset selected worktree when session/cwd changes
  useEffect(() => {
    setSelectedWorktree('');
  }, [workspaceSession, effectiveCwd]);

  // Load git worktrees when `@` mention menu opens
  useEffect(() => {
    if (!showMention || (!workspaceSession && !effectiveCwd)) return;
    let disposed = false;
    void window.echora
      .request<WorkspaceWorktreeEntry[]>(
        'GET',
        workspaceRequest(workspaceSession, effectiveCwd, 'worktrees', { deviceId }),
        undefined,
        deviceId,
      )
      .then((list) => {
        if (!disposed) setWorktrees(list);
      })
      .catch((cause) => {
        if (!disposed) {
          console.warn('[echora] Failed to load workspace worktrees:', cause);
          setWorktrees([]);
        }
      });
    return () => {
      disposed = true;
    };
  }, [showMention, workspaceSession, effectiveCwd, deviceId]);

  useEffect(() => {
    if (!mentionRequest) return;
    setMentionResults(null);
    let disposed = false;
    const timer = setTimeout(async () => {
      try {
        const results = directory
          ? (await window.echora.request<{ entries: WorkspaceEntry[] }>('GET', mentionRequest, undefined, deviceId)).entries
          : await window.echora.request<MentionEntry[]>('GET', mentionRequest, undefined, deviceId);
        if (!disposed) setMentionResults({ request: mentionRequest, entries: results });
      } catch (cause) {
        if (!disposed) setMentionResults({ request: mentionRequest, error: String(cause) });
      }
    }, directory ? 0 : 120);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [directory, mentionRequest, deviceId]);

  useEffect(() => {
    activeOptionRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, currentResults, commandSuggestions.length, skillSuggestions.length, modelSubmenuOpen]);

  useEffect(() => {
    if (!statusNotice) return;
    const timer = setTimeout(() => setStatusNotice(null), 2600);
    return () => clearTimeout(timer);
  }, [statusNotice]);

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
      }).catch((cause) => {
        console.warn('[echora] Failed to fit updated image asset for composer draft:', cause);
      });
    });
  }, [draftKey]);

  function closeSuggestions() {
    mentionSelection.current++;
    setDismissed(true);
    setDirectory('');
    setModelSubmenuOpen(false);
    setModelSubmenuQuery('');
  }

  function editText(value: string) {
    mentionSelection.current++;
    setText(value);
    setDismissed(false);
    setSelected(0);
    setModelSubmenuOpen(false);
    setModelSubmenuQuery('');
    if (!parseMentionTrigger(value)) setDirectory('');
  }

  function browseDirectory(path: string) {
    editText(text.replace(/@[^\s]*$/, '@'));
    setDirectory(path);
    input.current?.focus();
  }

  function upsertReference(nextRef: DraftFileReference, replaceKey?: string): DraftFileReference[] {
    const draft = composerDrafts.get(draftKey);
    const nextKey = fileReferenceKey(nextRef);
    const targetKey = replaceKey ?? nextKey;
    const exists = draft.references.some((item) => fileReferenceKey(item) === targetKey);
    return exists
      ? draft.references.map((item) => (fileReferenceKey(item) === targetKey ? nextRef : item))
      : [...draft.references, nextRef];
  }

  function chooseModelFromSubmenu(targetModel: PickerModel) {
    if (model.picker.lockedHarness !== null && (targetModel.harness ?? 'pi') !== model.picker.lockedHarness) {
      return;
    }
    model.picker.onSelectModel(targetModel);
    setText('');
    setModelSubmenuOpen(false);
    setModelSubmenuQuery('');
    setDismissed(true);
    setStatusNotice(`已切换模型为 ${targetModel.name}`);
    input.current?.focus();
  }

  function selectSlashCommand(command: SlashCommandEntry) {
    setError(null);
    if (command.kind === 'builtin' && command.name === 'model') {
      model.refresh();
      setModelSubmenuOpen(true);
      setModelSubmenuQuery('');
      setSelected(0);
      setDismissed(false);
      input.current?.focus();
      return;
    }
    editText(`${command.invocation} `);
    setDismissed(true);
    input.current?.focus();
  }

  function selectDollarSkill(skill: SlashCommandSkill) {
    setError(null);
    const stripped = text.replace(/(?:^|\s)\$[^\s]*$/, (match) => (match.startsWith(' ') ? ' ' : '')).trim();
    const next = stripped ? `/skill:${skill.name} ${stripped}` : `/skill:${skill.name} `;
    editText(next);
    setDismissed(true);
    input.current?.focus();
  }

  async function selectMention(entry: MentionEntry, explicitRange?: { startLine?: number; endLine?: number }) {
    setError(null);
    if (entry.kind === 'directory') {
      browseDirectory(entry.path);
      return;
    }
    const selection = ++mentionSelection.current;
    const requestedStart = explicitRange?.startLine ?? parsedMention?.lineStart;
    const requestedEnd = explicitRange?.endLine ?? parsedMention?.lineEnd ?? requestedStart;
    try {
      const file = await window.echora.request<WorkspaceFile>(
        'GET',
        workspaceRequest(workspaceSession, effectiveCwd, 'file', {
          path: entry.path,
          includeMetadata: '1',
          ...(requestedStart !== undefined ? { startLine: String(requestedStart) } : {}),
          ...(requestedEnd !== undefined ? { endLine: String(requestedEnd) } : {}),
          ...(selectedWorktree ? { worktree: selectedWorktree } : {}),
          ...(deviceId ? { deviceId } : {}),
        }),
        undefined,
        deviceId,
      );
      if (selection !== mentionSelection.current) return;
      const draft = composerDrafts.get(draftKey);
      if (draft.pending) return;
      if (file.kind === 'image') {
        const rawDataUrl = `data:${file.mimeType};base64,${file.data}`;
        const fitted = await fitImageForComposer(rawDataUrl);
        if (selection !== mentionSelection.current) return;
        const device = file.metadata?.device ?? defaultLocalDeviceMetadata();
        const cwd = file.metadata?.cwd ?? (selectedWorktree || effectiveCwd || null);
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
        }).catch((cause) => {
          console.warn('[echora] Failed to persist mentioned image asset:', cause);
          return null;
        });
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
        if (latestDraft.pending) return;
        const nextText = latestDraft.text.replace(/@[^\s]*$/, '');
        const mentionRef: DraftFileReference = {
          path: entry.path,
          content: `[图片引用: ${entry.path}]`,
          kind: 'image',
          mimeType: image.mimeType,
          ...(effectiveAssetId ? { assetId: effectiveAssetId } : {}),
          ...(selectedWorktree ? { worktree: selectedWorktree } : {}),
          ...(deviceId ? { deviceId } : {}),
          metadata: effectiveMetadata,
          image,
        };
        const nextReferences = latestDraft.references.some(item => item.path === entry.path && item.kind === 'image')
          ? latestDraft.references.map(item => (item.path === entry.path && item.kind === 'image' ? mentionRef : item))
          : [...latestDraft.references, mentionRef];
        checkedPromptWithReferences(nextText, nextReferences, latestDraft.images);
        composerDrafts.update(draftKey, () => ({ text: nextText, references: nextReferences }));
        closeSuggestions();
        input.current?.focus();
        return;
      }
      const nextText = draft.text.replace(/@[^\s]*$/, '');
      const hasRange = file.lineStart !== undefined;
      const language = fileLanguage(entry.path);
      const mentionRef: DraftFileReference = {
        path: entry.path,
        content: file.content,
        kind: hasRange ? 'snippet' : 'text',
        ...(file.lineStart !== undefined ? { lineStart: file.lineStart } : {}),
        ...(file.lineEnd !== undefined ? { lineEnd: file.lineEnd } : {}),
        ...(language ? { language } : {}),
        ...(selectedWorktree ? { worktree: selectedWorktree } : {}),
        ...(deviceId ? { deviceId } : {}),
      };
      const nextReferences = upsertReference(mentionRef);
      checkedPromptWithReferences(nextText, nextReferences, draft.images);
      composerDrafts.update(draftKey, () => ({ text: nextText, references: nextReferences }));
      closeSuggestions();
      input.current?.focus();
    } catch (cause) {
      if (selection === mentionSelection.current) setError(String(cause));
    }
  }

  async function openRangeEditorForPath(
    path: string,
    options: {
      mode: 'new' | 'edit';
      referenceKey?: string;
      initialStart?: number;
      initialEnd?: number;
      worktree?: string;
      deviceId?: string;
      existingContent?: string;
    },
  ) {
    setAddMenu(false);
    setSnippetEditor(null);
    const targetWorktree = options.worktree ?? (selectedWorktree || undefined);
    const targetDeviceId = options.deviceId ?? deviceId;
    const start = options.initialStart ?? 1;
    const end = options.initialEnd ?? (options.initialStart ? options.initialStart : 30);
    setRangeEditor({
      mode: options.mode,
      referenceKey: options.referenceKey,
      path,
      worktree: targetWorktree,
      deviceId: targetDeviceId,
      startLine: String(start),
      endLine: String(end),
      totalLines: null,
      preview: options.existingContent ?? '',
      loading: true,
      error: null,
    });
    try {
      const file = await window.echora.request<WorkspaceFile>(
        'GET',
        workspaceRequest(workspaceSession, effectiveCwd, 'file', {
          path,
          includeMetadata: '1',
          ...(options.initialStart !== undefined ? { startLine: String(start), endLine: String(end) } : {}),
          ...(targetWorktree ? { worktree: targetWorktree } : {}),
          ...(targetDeviceId ? { deviceId: targetDeviceId } : {}),
        }),
        undefined,
        targetDeviceId,
      );
      if (file.kind !== 'text') {
        setRangeEditor((current) =>
          current && current.path === path
            ? { ...current, loading: false, error: '该文件不是文本文件，无法指定行范围。' }
            : current,
        );
        return;
      }
      const totalLines = file.totalLines ?? file.content.replace(/\r\n/g, '\n').split('\n').length;
      const resolvedEnd = options.initialEnd ?? Math.min(totalLines, start + 29);
      const previewSlice = options.initialStart !== undefined
        ? file.content
        : file.content.replace(/\r\n/g, '\n').split('\n').slice(start - 1, resolvedEnd).join('\n');
      setRangeEditor((current) =>
        current && current.path === path
          ? {
              ...current,
              startLine: String(file.lineStart ?? start),
              endLine: String(file.lineEnd ?? resolvedEnd),
              totalLines,
              preview: previewSlice,
              loading: false,
              error: null,
            }
          : current,
      );
    } catch (cause) {
      setRangeEditor((current) =>
        current && current.path === path
          ? { ...current, loading: false, error: String(cause) }
          : current,
      );
    }
  }

  async function applyRangeEditor() {
    if (!rangeEditor) return;
    const start = Number.parseInt(rangeEditor.startLine.trim(), 10);
    const end = Number.parseInt(rangeEditor.endLine.trim(), 10);
    if (!Number.isFinite(start) || start < 1) {
      setRangeEditor((current) => (current ? { ...current, error: '起始行必须是大于 0 的整数。' } : null));
      return;
    }
    const resolvedEnd = Number.isFinite(end) ? end : start;
    if (resolvedEnd < start) {
      setRangeEditor((current) => (current ? { ...current, error: '结束行不能小于起始行。' } : null));
      return;
    }
    setRangeEditor((current) => (current ? { ...current, loading: true, error: null } : null));
    try {
      const file = await window.echora.request<WorkspaceFile>(
        'GET',
        workspaceRequest(workspaceSession, effectiveCwd, 'file', {
          path: rangeEditor.path,
          includeMetadata: '1',
          startLine: String(start),
          endLine: String(resolvedEnd),
          ...(rangeEditor.worktree ? { worktree: rangeEditor.worktree } : {}),
          ...(rangeEditor.deviceId ? { deviceId: rangeEditor.deviceId } : {}),
        }),
        undefined,
        rangeEditor.deviceId,
      );
      if (file.kind !== 'text') throw new Error('该文件不是文本文件。');
      const draft = composerDrafts.get(draftKey);
      const nextText = rangeEditor.mode === 'new' ? draft.text.replace(/@[^\s]*$/, '') : draft.text;
      const language = fileLanguage(rangeEditor.path);
      const nextRef: DraftFileReference = {
        path: rangeEditor.path,
        content: file.content,
        kind: 'snippet',
        lineStart: file.lineStart ?? start,
        lineEnd: file.lineEnd ?? resolvedEnd,
        ...(language ? { language } : {}),
        ...(rangeEditor.worktree ? { worktree: rangeEditor.worktree } : {}),
        ...(rangeEditor.deviceId ? { deviceId: rangeEditor.deviceId } : {}),
      };
      const nextReferences = upsertReference(nextRef, rangeEditor.referenceKey);
      checkedPromptWithReferences(nextText, nextReferences, draft.images);
      composerDrafts.update(draftKey, () => ({ text: nextText, references: nextReferences }));
      setRangeEditor(null);
      closeSuggestions();
      input.current?.focus();
    } catch (cause) {
      setRangeEditor((current) => (current ? { ...current, loading: false, error: String(cause) } : null));
    }
  }

  function applySnippetEditor() {
    if (!snippetEditor) return;
    const content = snippetEditor.content;
    if (!content.trim()) {
      setError('代码片段内容不能为空。');
      return;
    }
    const label = snippetEditor.label.trim() || `代码片段${snippetEditor.language ? ` (${snippetEditor.language})` : ''}`;
    const draft = composerDrafts.get(draftKey);
    const nextText = draft.text.replace(/@[^\s]*$/, '');
    const nextRef: DraftFileReference = {
      path: label,
      label,
      content,
      kind: 'snippet',
      ...(snippetEditor.language.trim() ? { language: snippetEditor.language.trim() } : {}),
      ...(selectedWorktree ? { worktree: selectedWorktree } : {}),
      ...(deviceId ? { deviceId } : {}),
    };
    try {
      const nextReferences = upsertReference(nextRef, snippetEditor.referenceKey);
      checkedPromptWithReferences(nextText, nextReferences, draft.images);
      composerDrafts.update(draftKey, () => ({ text: nextText, references: nextReferences }));
      setSnippetEditor(null);
      closeSuggestions();
      input.current?.focus();
    } catch (cause) {
      setError(String(cause));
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
            cwd: effectiveCwd || null,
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
        const existingIndex = nextReferences.findIndex(item => item.path === referencePath && item.lineStart === undefined);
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
    const dropZone = host.closest<HTMLElement>('.home-page, .workspace, .side-chat') ?? host;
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

  useEffect(() => {
    if (!addMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!wrapRef.current?.contains(event.target)) setAddMenu(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAddMenu(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [addMenu]);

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
            workspaceRequest(workspaceSession, effectiveCwd, 'file', {
              path: target.reference.path,
              includeMetadata: '1',
              ...(target.reference.worktree ? { worktree: target.reference.worktree } : {}),
            }),
            undefined,
            target.reference.deviceId ?? target.reference.metadata?.device.id,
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
    const trimmed = text.trim();
    // Handle `/model` inline command cleanly before submitting a task
    const modelCmd = /^\/model(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (modelCmd) {
      const arg = (modelCmd[1] ?? '').trim();
      model.refresh();
      if (!arg) {
        setModelSubmenuOpen(true);
        setModelSubmenuQuery('');
        setSelected(0);
        setDismissed(false);
        return;
      }
      const selectableModels = model.picker.lockedHarness !== null
        ? model.picker.models.filter((item) => (item.harness ?? 'pi') === model.picker.lockedHarness)
        : model.picker.models;
      const matched = resolveModelByQuery(selectableModels, arg);
      if (!matched) {
        setError(`未找到匹配模型「${arg}」，请从 /model 候选列表中选择。`);
        setModelSubmenuOpen(true);
        setModelSubmenuQuery(arg);
        setDismissed(false);
        return;
      }
      chooseModelFromSubmenu(matched);
      return;
    }

    const submitted = composerDrafts.beginSubmission(draftKey);
    if (!submitted) return;
    setError(null);
    try {
      await model.pending.current;
      await onSubmit(submitted.text, submitted.references, submitted.images, model.getLatestPreference());
      composerDrafts.finishSubmission(draftKey, submitted, true);
    } catch (cause) {
      composerDrafts.finishSubmission(draftKey, submitted, false);
      setError(String(cause));
    }
  }

  function acceptActiveSuggestion(): boolean {
    if (activeIndex < 0) return false;
    if (showMention) {
      const entry = limitedEntries[activeIndex];
      if (entry) void selectMention(entry);
      return true;
    }
    if (modelSubmenuOpen) {
      const chosen = modelSubmenuOptions[activeIndex];
      if (chosen) chooseModelFromSubmenu(chosen);
      return true;
    }
    if (showSkillMenu) {
      const skill = skillSuggestions[activeIndex];
      if (skill) selectDollarSkill(skill);
      return true;
    }
    if (showCommandMenu) {
      const command = commandSuggestions[activeIndex];
      if (command) {
        selectSlashCommand(command);
        return true;
      }
    }
    return false;
  }

  if (readOnly)
    return (
      <div className="readonly-note">Worker 详情只读。请在主会话中向 orchestrator 发送指令。</div>
    );

  const hasMultipleWorktrees = worktrees.length > 1;
  const activeWorktreeEntry = selectedWorktree
    ? worktrees.find((item) => item.path === selectedWorktree)
    : worktrees.find((item) => item.isCurrent);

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
      {statusNotice && !error && (
        <div className="composer-status-notice" role="status" aria-live="polite">
          <Check size={13} aria-hidden="true" />
          <span>{statusNotice}</span>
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
              {(hasMultipleWorktrees || deviceId) && (
                <div className="workspace-picker-scope-bar" role="group" aria-label="工作区与工作树范围">
                  {deviceId && deviceId !== 'local' && (
                    <span className="workspace-picker-scope-pill" title={`远端设备：${deviceId}`}>
                      设备 · {deviceId}
                    </span>
                  )}
                  {hasMultipleWorktrees && (
                    <label className="workspace-picker-worktree-select">
                      <GitBranch size={12} aria-hidden="true" />
                      <select
                        aria-label="选择工作树"
                        value={selectedWorktree || activeWorktreeEntry?.path || ''}
                        onMouseDown={(event) => event.stopPropagation()}
                        onChange={(event) => {
                          setSelectedWorktree(event.target.value);
                          setDirectory('');
                          setSelected(0);
                        }}
                      >
                        {worktrees.map((item) => (
                          <option key={item.path} value={item.path}>
                            {worktreeLabel(item)}{item.isCurrent ? ' · 当前' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              )}
              {parsedMention.lineStart !== undefined && (
                <div className="workspace-picker-range-banner">
                  <Code2 size={13} aria-hidden="true" />
                  <span>
                    已指定行范围：第 {parsedMention.lineStart}
                    {parsedMention.lineEnd && parsedMention.lineEnd !== parsedMention.lineStart
                      ? `–${parsedMention.lineEnd}`
                      : ''} 行
                  </span>
                </div>
              )}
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
                  const canPickLines = !isDirectory && !isImagePath(entry.path);
                  return (
                    <div className="workspace-picker-row" key={entry.path}>
                      <button type="button" role="option" tabIndex={-1} id={`${pickerId}-${index}`}
                        ref={active ? activeOptionRef : null} aria-selected={active} title={entry.path}
                        aria-label={`${entry.path} ${isDirectory ? '文件夹' : '项目文件'}`}
                        onMouseDown={event => event.preventDefault()}
                        onMouseMove={() => setSelected(index)} onClick={() => void selectMention(entry)}>
                        <MentionGlyph entry={entry} />
                        <span className="workspace-picker-entry">
                          <span className="workspace-picker-name truncate">{name}</span>
                          {parent && parent !== directory && <small className="truncate">{parent}</small>}
                        </span>
                        {parsedMention.lineStart !== undefined && canPickLines && (
                          <span className="workspace-picker-trailing-meta">
                            L{parsedMention.lineStart}{parsedMention.lineEnd && parsedMention.lineEnd !== parsedMention.lineStart ? `–${parsedMention.lineEnd}` : ''}
                          </span>
                        )}
                        {isDirectory && (
                          <ChevronRight className="suggestion-trailing-chevron" size={14} aria-hidden="true" />
                        )}
                      </button>
                      {canPickLines && (
                        <button
                          type="button"
                          className="workspace-picker-range-action"
                          tabIndex={-1}
                          aria-label={`选择 ${entry.path} 的行范围`}
                          title="指定行范围引用"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={(event) => {
                            event.stopPropagation();
                            void openRangeEditorForPath(entry.path, {
                              mode: 'new',
                              initialStart: parsedMention.lineStart,
                              initialEnd: parsedMention.lineEnd,
                            });
                          }}
                        >
                          行范围
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              {!limitedEntries.length && (
                <div className="workspace-picker-status" role="status">
                  {!currentResults ? '正在查找…' : 'error' in currentResults ? currentResults.error : '没有匹配的文件或目录'}
                </div>
              )}
              {showMentionHeading && (
                <div className="workspace-picker-footer-actions">
                  <button
                    type="button"
                    className="workspace-picker-quick-action"
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      closeSuggestions();
                      setSnippetEditor({ label: '', language: '', content: '' });
                    }}
                  >
                    <Code2 size={14} aria-hidden="true" />
                    <span>引用代码片段</span>
                    <small>粘贴代码或指定任意片段</small>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
        {showCommandMenu && (
          <div className="suggestions" role="listbox" aria-label="输入候选" aria-busy={commandCatalog.loading}>
            <div className="workspace-picker-scroll">
              {modelSubmenuOpen ? (
                <>
                  <button
                    type="button"
                    className="workspace-picker-parent"
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setModelSubmenuOpen(false);
                      setModelSubmenuQuery('');
                      setSelected(0);
                      input.current?.focus();
                    }}
                  >
                    <ArrowLeft size={14} aria-hidden="true" />
                    <span className="truncate">切换模型 · {harnessDisplayName(effectiveHarness)}</span>
                    <small className="suggestion-source-label">
                      {model.selection.model?.name ?? '未选择'}
                    </small>
                  </button>
                  <div className="suggestion-submenu-filter">
                    <input
                      aria-label="筛选模型"
                      placeholder="搜索模型名称或 Provider…"
                      value={modelSubmenuQuery}
                      autoFocus
                      onChange={(event) => {
                        setModelSubmenuQuery(event.target.value);
                        setSelected(0);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          setModelSubmenuOpen(false);
                          input.current?.focus();
                          return;
                        }
                        if (modelSubmenuOptions.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                          event.preventDefault();
                          setSelected((activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + modelSubmenuOptions.length) % modelSubmenuOptions.length);
                          return;
                        }
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          const chosen = modelSubmenuOptions[activeIndex];
                          if (chosen) chooseModelFromSubmenu(chosen);
                        }
                      }}
                    />
                  </div>
                  <div className="workspace-picker-list">
                    {modelSubmenuOptions.map((item, index) => {
                      const active = index === activeIndex;
                      const current = isPickerModelSelected(
                        model.selection.model,
                        item,
                        true,
                        effectiveHarness,
                      );
                      return (
                        <button
                          key={`${item.harness ?? 'pi'}/${item.provider}/${item.modelId}`}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          ref={active ? activeOptionRef : null}
                          aria-selected={active}
                          className={`suggestion-row${active ? ' selected' : ''}`}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseMove={() => setSelected(index)}
                          onClick={() => chooseModelFromSubmenu(item)}
                        >
                          <Cpu className="suggestion-leading-icon" size={15} aria-hidden="true" />
                          <span className="suggestion-name truncate">{item.name}</span>
                          <small className="suggestion-description truncate">{item.description}</small>
                          {!session && item.harness && (
                            <span className="suggestion-harness-badge">{harnessDisplayName(item.harness)}</span>
                          )}
                          <span className="suggestion-source-label">
                            {current ? <Check size={14} aria-label="当前模型" /> : item.provider}
                          </span>
                        </button>
                      );
                    })}
                    {modelSubmenuOptions.length === 0 && (
                      <div className="workspace-picker-status" role="status">
                        {model.error ? model.error : '没有可用的模型'}
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="workspace-picker-list">
                  {commandSuggestions.map((suggestion, index) => {
                    const active = index === activeIndex;
                    const previous = index > 0 ? commandSuggestions[index - 1] : null;
                    const showHeading = showCommandSections && (!previous || previous.kind !== suggestion.kind);
                    const isModelCmd = suggestion.kind === 'builtin' && suggestion.name === 'model';
                    return (
                      <div key={suggestion.invocation} className="suggestion-item-group">
                        {showHeading && (
                          <div className="workspace-picker-heading">
                            {commandSectionTitle(suggestion.kind)}
                          </div>
                        )}
                        <button
                          type="button"
                          role="option"
                          tabIndex={-1}
                          ref={active ? activeOptionRef : null}
                          aria-selected={active}
                          className={`suggestion-row${active ? ' selected' : ''}`}
                          title={`${suggestion.invocation}${suggestion.argumentHint ? ` ${suggestion.argumentHint}` : ''} — ${suggestion.description}`}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseMove={() => setSelected(index)}
                          onClick={() => selectSlashCommand(suggestion)}
                        >
                          <CommandGlyph command={suggestion} />
                          <span className="suggestion-name truncate">{suggestion.invocation}</span>
                          {suggestion.argumentHint && (
                            <span className="suggestion-arg-hint">{suggestion.argumentHint}</span>
                          )}
                          <small className="suggestion-description truncate">{suggestion.description}</small>
                          {suggestion.harness && suggestion.kind !== 'builtin' && (
                            <span className="suggestion-harness-badge">{harnessDisplayName(suggestion.harness)}</span>
                          )}
                          <span className="suggestion-source-label">{suggestion.sourceLabel}</span>
                          {isModelCmd && (
                            <ChevronRight className="suggestion-trailing-chevron" size={14} aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    );
                  })}
                  {commandSuggestions.length === 0 && (
                    <div className="workspace-picker-status" role="status">
                      {commandCatalog.loading ? '正在加载命令与技能…' : '没有匹配的命令、技能或模板'}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
        {showSkillMenu && (
          <div className="suggestions skill-suggestions" role="listbox" aria-label="技能候选" aria-busy={commandCatalog.loading}>
            <div className="workspace-picker-scroll">
              {!dollarSkillQuery && <div className="workspace-picker-heading">技能</div>}
              <div className="workspace-picker-list">
                {skillSuggestions.map((skill, index) => {
                  const active = index === activeIndex;
                  return (
                    <button
                      key={skill.filePath || skill.name}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      ref={active ? activeOptionRef : null}
                      aria-selected={active}
                      className={`suggestion-row${active ? ' selected' : ''}`}
                      title={`${skill.name} — ${skill.description}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseMove={() => setSelected(index)}
                      onClick={() => selectDollarSkill(skill)}
                    >
                      <Icon className="suggestion-leading-icon" name="skill-cube" size={16} />
                      <span className="suggestion-name truncate">{skill.name}</span>
                      <small className="suggestion-description truncate">{skill.description}</small>
                      {skill.harness && (
                        <span className="suggestion-harness-badge">{harnessDisplayName(skill.harness)}</span>
                      )}
                      <span className="suggestion-source-label">{skill.sourceLabel}</span>
                    </button>
                  );
                })}
                {skillSuggestions.length === 0 && (
                  <div className="workspace-picker-status" role="status">
                    {commandCatalog.loading ? '正在读取可用技能…' : '当前工作区没有匹配的技能'}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
        {rangeEditor && (
          <div className="composer-inline-popover" role="dialog" aria-label={`行范围引用：${rangeEditor.path}`}>
            <div className="composer-inline-popover-header">
              <div className="composer-inline-popover-title">
                <FileCode2 size={14} aria-hidden="true" />
                <span className="truncate">{rangeEditor.path}</span>
                {rangeEditor.totalLines !== null && (
                  <small>共 {rangeEditor.totalLines} 行</small>
                )}
              </div>
              <button type="button" aria-label="关闭行范围选择" onClick={() => setRangeEditor(null)}>
                <X size={14} />
              </button>
            </div>
            <div className="composer-range-controls">
              <label>
                <span>起始行</span>
                <input
                  type="number"
                  min={1}
                  max={rangeEditor.totalLines ?? undefined}
                  aria-label="起始行"
                  value={rangeEditor.startLine}
                  onChange={(event) =>
                    setRangeEditor((current) => (current ? { ...current, startLine: event.target.value, error: null } : null))
                  }
                />
              </label>
              <label>
                <span>结束行</span>
                <input
                  type="number"
                  min={1}
                  max={rangeEditor.totalLines ?? undefined}
                  aria-label="结束行"
                  value={rangeEditor.endLine}
                  onChange={(event) =>
                    setRangeEditor((current) => (current ? { ...current, endLine: event.target.value, error: null } : null))
                  }
                />
              </label>
              <button
                type="button"
                className="secondary-button composer-range-preview-btn"
                disabled={rangeEditor.loading}
                onClick={() => {
                  const start = Number.parseInt(rangeEditor.startLine, 10) || 1;
                  const end = Number.parseInt(rangeEditor.endLine, 10) || start;
                  void openRangeEditorForPath(rangeEditor.path, {
                    mode: rangeEditor.mode,
                    referenceKey: rangeEditor.referenceKey,
                    initialStart: start,
                    initialEnd: Math.max(start, end),
                    worktree: rangeEditor.worktree,
                    deviceId: rangeEditor.deviceId,
                  });
                }}
              >
                预览
              </button>
              <button
                type="button"
                className="primary-button composer-range-apply-btn"
                disabled={rangeEditor.loading}
                onClick={() => void applyRangeEditor()}
              >
                {rangeEditor.mode === 'edit' ? '更新范围' : '添加引用'}
              </button>
            </div>
            {rangeEditor.error && (
              <div className="composer-popover-error" role="alert">{rangeEditor.error}</div>
            )}
            <pre className="composer-range-preview">
              {rangeEditor.loading ? '正在读取文件内容…' : rangeEditor.preview || '（所选范围为空）'}
            </pre>
          </div>
        )}
        {snippetEditor && (
          <div className="composer-inline-popover" role="dialog" aria-label="引用代码片段">
            <div className="composer-inline-popover-header">
              <div className="composer-inline-popover-title">
                <Code2 size={14} aria-hidden="true" />
                <span>{snippetEditor.referenceKey ? '编辑代码片段' : '添加代码片段引用'}</span>
              </div>
              <button type="button" aria-label="关闭代码片段弹窗" onClick={() => setSnippetEditor(null)}>
                <X size={14} />
              </button>
            </div>
            <div className="composer-snippet-meta">
              <input
                aria-label="片段名称"
                placeholder="片段名称（如 auth-check.ts 或 错误日志）"
                value={snippetEditor.label}
                onChange={(event) =>
                  setSnippetEditor((current) => (current ? { ...current, label: event.target.value } : null))
                }
              />
              <input
                aria-label="语言"
                placeholder="语言（可选，如 ts）"
                value={snippetEditor.language}
                onChange={(event) =>
                  setSnippetEditor((current) => (current ? { ...current, language: event.target.value } : null))
                }
              />
            </div>
            <textarea
              className="composer-snippet-textarea"
              aria-label="代码片段内容"
              placeholder="在此粘贴或输入需要引用的代码片段…"
              rows={5}
              value={snippetEditor.content}
              onChange={(event) =>
                setSnippetEditor((current) => (current ? { ...current, content: event.target.value } : null))
              }
            />
            <div className="composer-inline-popover-actions">
              <button type="button" className="secondary-button" onClick={() => setSnippetEditor(null)}>
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={!snippetEditor.content.trim()}
                onClick={applySnippetEditor}
              >
                {snippetEditor.referenceKey ? '保存片段' : '添加片段'}
              </button>
            </div>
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
        {(references.length > 0 || activeSkillPrefix) && (
          <div className="reference-list">
            {activeSkillPrefix && (
              <span className="reference reference-skill" title={`调用技能 /skill:${activeSkillPrefix}`}>
                <Icon name="skill-cube" size={13} />
                <span>{activeSkillPrefix}</span>
                <button
                  type="button"
                  aria-label={`移除技能 ${activeSkillPrefix}`}
                  disabled={pending}
                  onClick={() => {
                    editText(text.replace(/^\/skill:[^\s]+\s*/, ''));
                    input.current?.focus();
                  }}
                >
                  <X size={12} />
                </button>
              </span>
            )}
            {references.map((reference) => {
              const refKey = fileReferenceKey(reference);
              const displayLabel = formatFileReferenceLabel(reference);
              const isSnippet = reference.kind === 'snippet';
              const isFileBacked = reference.kind !== 'image' && (!isSnippet || reference.lineStart !== undefined);
              return reference.kind === 'image' ? (
                <span className="reference reference-image" key={refKey} title={displayLabel}>
                  <button
                    type="button"
                    className="reference-preview-trigger"
                    aria-label={`预览 ${displayLabel}`}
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
                                workspaceRequest(workspaceSession, effectiveCwd, 'file', {
                                  path: reference.path,
                                  includeMetadata: '1',
                                  ...(reference.worktree ? { worktree: reference.worktree } : {}),
                                }),
                                undefined,
                                reference.deviceId ?? reference.metadata?.device.id,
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
                    <span>{displayLabel}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`移除引用 ${displayLabel}`}
                    disabled={pending}
                    onClick={() =>
                      setReferences((current) =>
                        current.filter((file) => fileReferenceKey(file) !== refKey),
                      )
                    }
                  >
                    <X size={12} />
                  </button>
                </span>
              ) : (
                <span
                  className={`reference${isSnippet ? ' reference-snippet' : ''}`}
                  key={refKey}
                  title={reference.content}
                >
                  <button
                    type="button"
                    className="reference-preview-trigger"
                    aria-label={`查看或编辑引用 ${displayLabel}`}
                    onClick={() => {
                      if (isFileBacked && (workspaceSession || effectiveCwd)) {
                        void openRangeEditorForPath(reference.path, {
                          mode: 'edit',
                          referenceKey: refKey,
                          initialStart: reference.lineStart,
                          initialEnd: reference.lineEnd,
                          worktree: reference.worktree,
                          deviceId: reference.deviceId,
                          existingContent: reference.content,
                        });
                      } else {
                        setRangeEditor(null);
                        setSnippetEditor({
                          referenceKey: refKey,
                          label: reference.label || reference.path,
                          language: reference.language || '',
                          content: reference.content,
                        });
                      }
                    }}
                  >
                    {isSnippet ? <Code2 size={12} /> : <FileText size={12} />}
                    <span className="truncate">{displayLabel}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`移除引用 ${displayLabel}`}
                    disabled={pending}
                    onClick={() =>
                      setReferences((current) =>
                        current.filter((file) => fileReferenceKey(file) !== refKey),
                      )
                    }
                  >
                    <X size={12} />
                  </button>
                </span>
              );
            })}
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
          onFocus={() => setActiveComposerDraftKey(draftKey)}
          onChange={(event) => editText(event.target.value)}
          onPaste={(event) => {
            const pastedFiles = Array.from(event.clipboardData?.files ?? []).filter(
              (file) => resolveImageMimeType(file) !== null,
            );
            if (!pastedFiles.length) return;
            if (!event.clipboardData?.getData('text/plain')) event.preventDefault();
            void attachFiles(pastedFiles);
          }}
          onBlur={() => {
            if (showMention && !hasMultipleWorktrees) closeSuggestions();
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && (showMention || showCommandMenu || showSkillMenu)) {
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
            if (optionCount > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              setSelected((activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + optionCount) % optionCount);
              return;
            }
            if (event.key === 'Tab' && (showMention || showCommandMenu || showSkillMenu) && activeIndex >= 0) {
              event.preventDefault();
              acceptActiveSuggestion();
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (!showMention && !modelSubmenuOpen && !showSkillMenu && !showCommandMenu) {
                void submit();
              } else if (!acceptActiveSuggestion() && !showMention && !modelSubmenuOpen && !showSkillMenu) {
                void submit();
              }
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
              title="当前工具使用本机用户权限；可在看板中按任务选择只读、工作区或完全访问权限"
              aria-label="当前权限：完全访问"
            >
              <Icon name="permission" />
              <span>完全访问</span>
            </button>
          </div>
          <div className="composer-actions">
            <ModelPicker
              {...model.picker}
              onOpen={() => {
                setAddMenu(false);
                model.refresh();
              }}
              onOpenSettings={onOpenSettings}
            />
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
          <div className="context-menu composer-add-menu" role="menu" aria-label="添加内容">
            <div className="workspace-picker-scroll">
              <div className="workspace-picker-heading">添加</div>
              <div className="workspace-picker-list">
                <button
                  type="button"
                  role="menuitem"
                  aria-label="添加图片或文件"
                  onClick={() => {
                    setAddMenu(false);
                    fileInput.current?.click();
                  }}
                >
                  <Paperclip className="suggestion-leading-icon" size={15} aria-hidden="true" />
                  <span className="suggestion-name truncate">文件和文件夹</span>
                  <small className="suggestion-description truncate">附加本地图片或文本文件</small>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  aria-label="引用文件"
                  onClick={() => {
                    editText(`${text}${text && !/\s$/.test(text) ? ' ' : ''}@`);
                    setAddMenu(false);
                    input.current?.focus();
                  }}
                >
                  <Icon className="suggestion-leading-icon" name="panel-files" size={16} />
                  <span className="suggestion-name truncate">引用工作区文件</span>
                  <small className="suggestion-description truncate">支持文件、目录、图片与 :行范围</small>
                  <span className="suggestion-source-label">@</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  aria-label="引用代码片段"
                  onClick={() => {
                    setAddMenu(false);
                    setRangeEditor(null);
                    setSnippetEditor({ label: '', language: '', content: '' });
                  }}
                >
                  <Code2 className="suggestion-leading-icon" size={15} aria-hidden="true" />
                  <span className="suggestion-name truncate">引用代码片段</span>
                  <small className="suggestion-description truncate">附加自定义代码或日志片段</small>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  aria-label="会话命令"
                  onClick={() => {
                    editText('/');
                    setAddMenu(false);
                    input.current?.focus();
                  }}
                >
                  <Icon className="suggestion-leading-icon" name="command-chat" size={16} />
                  <span className="suggestion-name truncate">斜杠命令与模板</span>
                  <small className="suggestion-description truncate">内置命令、提示词模板与扩展命令</small>
                  <span className="suggestion-source-label">/</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  aria-label="调用技能"
                  onClick={() => {
                    editText(`${text}${text && !/\s$/.test(text) ? ' ' : ''}$`);
                    setAddMenu(false);
                    input.current?.focus();
                  }}
                >
                  <Icon className="suggestion-leading-icon" name="skill-cube" size={16} />
                  <span className="suggestion-name truncate">调用技能</span>
                  <small className="suggestion-description truncate">按名称检索并启用当前会话技能</small>
                  <span className="suggestion-source-label">$</span>
                </button>
              </div>
            </div>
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
