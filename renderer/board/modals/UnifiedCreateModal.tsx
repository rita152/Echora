import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import type {
  BoardItemRecord,
  CheckoutPullRequestWorktreeResult,
  GitHubInboxItem,
  GitHubInboxList,
  RemoteDeviceSummary,
  WorktreeCreateResult,
  WorktreeRefsSnapshot,
  WorktreeSummary,
} from '../../../desktop/contracts.js';
import type { PiThinkingLevel } from '../../../src/domain.js';
import type { WorkspaceEntry, WorkspaceFile } from '../../../src/workspace.js';
import { Icon } from '../../Icon.js';
import {
  filterSkills,
  filterSlashCommands,
  parseMentionTrigger,
  parseSkillDollarTrigger,
  parseSlashTrigger,
  useSlashCommandCatalog,
} from '../../composer-commands.js';
import { useComposerModel } from '../../composer-model.js';
import { fileLanguage } from '../../file-language.js';
import { trapDialogTab } from '../../focus.js';
import {
  defaultLocalDeviceMetadata,
  ImagePreviewButton,
  isImageViewerOverlayOpen,
  persistImageAssetToServer,
  subscribeImageAssetChanges,
  urlImageViewerResource,
} from '../../image-viewer-context.js';
import { fitImageForComposer } from '../../image-viewer-editor.js';
import {
  checkedPromptWithReferences,
  fileReferenceKey,
  formatFileReferenceLabel,
  isSupportedImageMimeType,
  supportedImageMimeTypes,
  type DraftFileReference,
  type FileReference,
} from '../../model.js';
import type { SidebarProject } from '../../sidebar-state.js';
import { useDictation } from '../../use-dictation.js';
import { workspaceRequest } from '../../workspace-request.js';
import { BoardProviderGlyph } from '../board-glyphs.js';
import type { BoardCreateModeChoice } from '../BoardSidebar.js';

interface UploadedImageDraft {
  name: string;
  assetId: string;
  dataUrl: string;
}

export function UnifiedCreateModal({
  initialMode,
  projects,
  devices,
  initialProjectId,
  initialSendAsDraft,
  clientId,
  onClose,
  onCreatedBoardItem,
  onOpenScheduleCreate,
  onNotify,
}: {
  initialMode: BoardCreateModeChoice;
  projects: readonly SidebarProject[];
  devices: readonly RemoteDeviceSummary[];
  initialProjectId: string | null;
  initialSendAsDraft: boolean;
  clientId: string;
  onClose(): void;
  onCreatedBoardItem(itemId?: string, opts?: { openWorktreePath?: string }): Promise<void>;
  onOpenScheduleCreate(): void;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const [mode, setMode] = useState<BoardCreateModeChoice>(initialMode);
  const [projectId, setProjectId] = useState<string | null>(initialProjectId ?? projects[0]?.id ?? null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Task mode state
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [sendAsDraft, setSendAsDraft] = useState(initialSendAsDraft);
  const [sendAsGoal, setSendAsGoal] = useState(false);
  const [environment, setEnvironment] = useState<'local' | 'worktree'>('local');
  const [deviceId, setDeviceId] = useState('local');
  const [worktreeMode, setWorktreeMode] = useState<'create' | 'reuse'>('create');
  const [baseRef, setBaseRef] = useState('');
  const [branchName, setBranchName] = useState('');
  const [worktreePath, setWorktreePath] = useState('');
  const [reusePath, setReusePath] = useState('');
  const [permission, setPermission] = useState<'full' | 'workspace' | 'read-only'>('full');
  const [modelKey, setModelKey] = useState<string | null>(null);
  const [effort, setEffort] = useState('');
  const [images, setImages] = useState<UploadedImageDraft[]>([]);
  const [references, setReferences] = useState<DraftFileReference[]>([]);
  const [mentionEntries, setMentionEntries] = useState<WorkspaceEntry[]>([]);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);

  // GitHub import state
  const [ghItems, setGhItems] = useState<GitHubInboxItem[]>([]);
  const [ghLoading, setGhLoading] = useState(false);
  const [ghQuery, setGhQuery] = useState('');
  const [selectedGhKey, setSelectedGhKey] = useState<string | null>(null);
  const [checkoutOnImport, setCheckoutOnImport] = useState(true);

  // Shared worktrees & refs for selected project/device
  const [projectWorktrees, setProjectWorktrees] = useState<WorktreeSummary[]>([]);
  const [projectRefs, setProjectRefs] = useState<WorktreeRefsSnapshot | null>(null);
  const [createBoardCardForWt, setCreateBoardCardForWt] = useState(true);

  const dialogRef = useRef<HTMLElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const currentProject = projects.find(p => p.id === projectId) ?? null;
  const composerModel = useComposerModel(undefined, setError);
  const dictation = useDictation(text => {
    setPrompt(curr => `${curr}${curr && !/\s$/.test(curr) ? ' ' : ''}${text}`);
  }, setError);

  const selectedModel = modelKey
    ? composerModel.picker.models.find(m => `${m.provider}/${m.modelId}` === modelKey)
      ?? composerModel.picker.selection.model
    : composerModel.picker.selection.model;
  const selectedEffort = effort || composerModel.picker.selection.effort || 'low';

  const parsedMention = useMemo(() => parseMentionTrigger(prompt), [prompt]);
  const mentionQuery = parsedMention?.query;
  const commandQuery = useMemo(() => parseSlashTrigger(prompt), [prompt]);
  const skillQuery = useMemo(() => parseSkillDollarTrigger(prompt), [prompt]);
  const catalog = useSlashCommandCatalog({
    sessionId: null,
    cwd: currentProject?.hasSources ? currentProject.path : '',
    enabled: Boolean(currentProject?.hasSources && mode === 'task'),
  });
  const commandEntries = useMemo(
    () => (commandQuery === null ? [] : filterSlashCommands(catalog.commands, commandQuery).slice(0, 10)),
    [catalog.commands, commandQuery],
  );
  const skillEntries = useMemo(
    () => (skillQuery === null ? [] : filterSkills(catalog.skills, skillQuery).slice(0, 10)),
    [catalog.skills, skillQuery],
  );
  const visibleMentions = mentionQuery === undefined ? [] : mentionEntries.slice(0, 8);
  const suggestionCount = mentionQuery !== undefined
    ? visibleMentions.length
    : skillQuery !== null
      ? skillEntries.length
      : commandEntries.length;
  const showSuggestions = mode === 'task' && !suggestionsDismissed && Boolean(
    mentionQuery !== undefined || commandQuery !== null || skillQuery !== null,
  );

  useEffect(() => {
    if (mode === 'task') {
      window.requestAnimationFrame(() => promptRef.current?.focus());
    }
  }, [mode]);

  useEffect(() => {
    return subscribeImageAssetChanges(asset => {
      setImages(curr => curr.map(img => (img.assetId === asset.id ? { ...img, dataUrl: asset.compositeDataUrl } : img)));
      setReferences(curr => curr.map(ref => (
        ref.kind === 'image' && (ref.assetId === asset.id || ref.image?.assetId === asset.id)
          ? { ...ref, assetId: asset.id, metadata: asset.metadata }
          : ref
      )));
    });
  }, []);

  useEffect(() => {
    if (mentionQuery === undefined || !currentProject?.hasSources || mode !== 'task') {
      setMentionEntries([]);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void window.echora.request<WorkspaceEntry[]>(
        'GET',
        workspaceRequest(null, currentProject.path, 'search', { q: mentionQuery }),
      ).then(entries => {
        if (active) {
          setMentionEntries(entries);
          setSuggestionIndex(0);
        }
      }).catch(() => {});
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [currentProject?.hasSources, currentProject?.path, mentionQuery, mode]);

  useEffect(() => {
    const needWorktreeMeta = mode === 'worktree' || (mode === 'task' && environment === 'worktree');
    if (!needWorktreeMeta || !currentProject?.hasSources || !window.echora?.request) {
      setProjectWorktrees([]);
      setProjectRefs(null);
      return;
    }
    let active = true;
    const targetDevice = deviceId === 'local' ? undefined : deviceId;
    void Promise.all([
      window.echora.request<WorktreeSummary[]>('POST', '/worktrees/list', { repoPaths: [currentProject.path] }, targetDevice).catch(() => []),
      window.echora.request<WorktreeRefsSnapshot>('GET', `/worktrees/refs?${new URLSearchParams({ cwd: currentProject.path })}`, undefined, targetDevice).catch(() => null),
    ]).then(([wts, refs]) => {
      if (!active) return;
      setProjectWorktrees(wts);
      setProjectRefs(refs);
      if (!reusePath && wts.length > 0) {
        setReusePath(wts.find(w => !w.isMain)?.path ?? wts[0]!.path);
      }
    });
    return () => { active = false; };
  }, [currentProject?.hasSources, currentProject?.path, deviceId, environment, mode]);

  useEffect(() => {
    if (mode !== 'github' || !currentProject?.hasSources || !window.echora?.request) {
      setGhItems([]);
      return;
    }
    let active = true;
    setGhLoading(true);
    setError(null);
    void window.echora.request<GitHubInboxList>(
      'GET',
      `/github/inbox?${new URLSearchParams({ cwd: currentProject.path, state: 'open' })}`,
    ).then(inbox => {
      if (!active) return;
      if (inbox.status === 'ready') {
        setGhItems(inbox.items);
        if (inbox.items[0]) {
          setSelectedGhKey(`${inbox.items[0].kind}:${inbox.items[0].number}`);
        }
      } else {
        setGhItems([]);
        setError(inbox.reason === 'not-repository' ? '当前项目目录不是 Git 仓库。' : '未检测到 GitHub origin 远程仓库。');
      }
    }).catch(cause => {
      if (active) setError(String(cause));
    }).finally(() => {
      if (active) setGhLoading(false);
    });
    return () => { active = false; };
  }, [currentProject?.hasSources, currentProject?.path, mode]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isImageViewerOverlayOpen()) return;
      if (showSuggestions) {
        event.preventDefault();
        setSuggestionsDismissed(true);
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, showSuggestions]);

  async function addImages(files: readonly File[]) {
    const supported = files.filter(f => isSupportedImageMimeType(f.type));
    if (supported.length !== files.length) {
      setError('仅支持 PNG、JPEG、WebP 或 GIF 格式图片。');
    }
    for (const file of supported) {
      const rawDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error(`无法读取 ${file.name}`));
        reader.readAsDataURL(file);
      });
      const fitted = await fitImageForComposer(rawDataUrl);
      const persisted = await persistImageAssetToServer({
        name: file.name || 'clipboard.png',
        originalDataUrl: fitted.dataUrl,
        compositeDataUrl: fitted.dataUrl,
        annotations: [],
        comments: [],
        metadata: {
          origin: 'attachment',
          device: defaultLocalDeviceMetadata(),
          cwd: currentProject?.path ?? null,
          worktree: null,
          path: null,
          sourceUrl: null,
        },
        deviceId: 'local',
      });
      if (!persisted) continue;
      setImages(curr => [...curr, {
        name: persisted.name,
        assetId: persisted.id,
        dataUrl: persisted.compositeDataUrl,
      }]);
    }
  }

  async function selectMention(entry: WorkspaceEntry) {
    if (!currentProject) return;
    if (entry.kind === 'directory') {
      setPrompt(curr => curr.replace(/@[^\s]*$/, `@${entry.path}/`));
      setSuggestionsDismissed(false);
      promptRef.current?.focus();
      return;
    }
    try {
      const file = await window.echora.request<WorkspaceFile>(
        'GET',
        workspaceRequest(null, currentProject.path, 'file', {
          path: entry.path,
          includeMetadata: '1',
          ...(parsedMention?.lineStart !== undefined ? { startLine: String(parsedMention.lineStart) } : {}),
          ...(parsedMention?.lineEnd !== undefined ? { endLine: String(parsedMention.lineEnd) } : {}),
        }),
      );
      if (file.kind === 'image') {
        const rawDataUrl = `data:${file.mimeType};base64,${file.data}`;
        const persisted = await persistImageAssetToServer({
          name: file.path.split('/').at(-1) || file.path,
          originalDataUrl: rawDataUrl,
          compositeDataUrl: rawDataUrl,
          annotations: [],
          comments: [],
          metadata: {
            origin: 'mention',
            device: file.metadata?.device ?? defaultLocalDeviceMetadata(),
            cwd: file.metadata?.cwd ?? currentProject.path,
            worktree: file.metadata?.worktree ?? null,
            path: file.path,
            sourceUrl: null,
          },
          deviceId: file.metadata?.device?.id ?? 'local',
        });
        if (!persisted) return;
        setImages(curr => [...curr, { name: persisted.name, assetId: persisted.id, dataUrl: persisted.compositeDataUrl }]);
        setPrompt(curr => curr.replace(/@[^\s]*$/, ''));
        setSuggestionsDismissed(false);
        return;
      }
      const nextRef: DraftFileReference = {
        path: entry.path,
        content: file.content,
        ...(file.lineStart !== undefined ? { kind: 'snippet' as const, lineStart: file.lineStart, lineEnd: file.lineEnd } : {}),
        ...(fileLanguage(entry.path) ? { language: fileLanguage(entry.path) ?? undefined } : {}),
      };
      const key = fileReferenceKey(nextRef);
      setReferences(curr => curr.some(r => fileReferenceKey(r) === key) ? curr : [...curr, nextRef]);
      setPrompt(curr => curr.replace(/@[^\s]*$/, `@${formatFileReferenceLabel(nextRef)} `));
      setSuggestionsDismissed(false);
      promptRef.current?.focus();
    } catch (cause) {
      setError(String(cause));
    }
  }

  async function handleSubmitTask() {
    const cleanPrompt = prompt.trim();
    const cleanTitle = title.trim() || cleanPrompt.split(/\r?\n/, 1)[0]?.slice(0, 120) || images[0]?.name || '新任务';
    if (!cleanPrompt && images.length === 0 && references.length === 0 && !title.trim()) return;
    if (!sendAsDraft && deviceId !== 'local') {
      setError('远程设备派发尚未接入统一看板；请先在首页选择该设备创建会话。');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const sanitizedRefs: FileReference[] = references.map(({ image: _img, ...rest }) => rest);
      const composedPrompt = cleanPrompt || sanitizedRefs.length > 0
        ? checkedPromptWithReferences(cleanPrompt || cleanTitle, sanitizedRefs)
        : cleanTitle;
      const modelSelection = selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : null;

      const created = await window.echora.request<BoardItemRecord>('POST', '/board/items', {
        projectId,
        title: cleanTitle,
        notes: cleanTitle !== cleanPrompt ? cleanPrompt : '',
        goal: sendAsGoal ? (cleanPrompt.slice(0, 2000) || cleanTitle.slice(0, 2000)) : null,
        draftConfig: {
          prompt: composedPrompt,
          environment,
          deviceId,
          ...(environment === 'worktree' ? {
            worktreeMode,
            baseRef: baseRef.trim() || null,
            branchName: branchName.trim() || null,
            worktreePath: worktreePath.trim() || null,
            reusePath: worktreeMode === 'reuse' ? (reusePath.trim() || null) : null,
          } : {}),
          model: modelSelection,
          thinkingLevel: selectedEffort as PiThinkingLevel,
          mode: 'default',
          permission,
          imageAssetIds: images.map(img => img.assetId),
          references: sanitizedRefs,
        },
      });

      if (!sendAsDraft) {
        const targetCwd = currentProject?.path ?? '';
        if (!targetCwd && environment === 'worktree') {
          throw new Error('隔离 Worktree 派发必须先选择一个包含代码仓库的项目。');
        }
        await window.echora.dispatchBoardItem(created.id, {
          clientId,
          title: cleanTitle,
          ...(targetCwd ? { cwd: targetCwd } : {}),
          projectId,
          prompt: composedPrompt,
          environment,
          deviceId,
          ...(environment === 'worktree' ? {
            worktreeMode,
            baseRef: baseRef.trim() || undefined,
            branchName: branchName.trim() || undefined,
            worktreePath: worktreePath.trim() || undefined,
            reusePath: worktreeMode === 'reuse' ? (reusePath.trim() || undefined) : undefined,
          } : {}),
          ...(modelSelection ? { model: modelSelection } : {}),
          thinkingLevel: selectedEffort as PiThinkingLevel,
          mode: 'default',
          permission,
          sendAsGoal,
        });
        onNotify(`已派发任务：${cleanTitle}`);
      } else {
        onNotify(`已保存草稿：${cleanTitle}`);
      }
      await onCreatedBoardItem(created.id);
      onClose();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitGitHub() {
    if (!currentProject?.path || !selectedGhKey) return;
    const selected = ghItems.find(item => `${item.kind}:${item.number}` === selectedGhKey);
    if (!selected) return;
    setSubmitting(true);
    setError(null);
    try {
      if (selected.kind === 'pullRequest' && checkoutOnImport) {
        const res = await window.echora.request<CheckoutPullRequestWorktreeResult>(
          'POST',
          '/github/pull-request/checkout-worktree',
          {
            repoPath: currentProject.path,
            number: selected.number,
            projectId: currentProject.id,
          },
        );
        onNotify(`已检出 PR #${selected.number} 到 Worktree 并加入看板`);
        await onCreatedBoardItem(res.boardItem.id);
      } else {
        const created = await window.echora.request<BoardItemRecord>('POST', '/board/items', {
          projectId: currentProject.id,
          title: `${selected.kind === 'pullRequest' ? 'PR' : 'Issue'} #${selected.number}: ${selected.title}`,
          notes: selected.url,
          githubImport: {
            cwd: currentProject.path,
            kind: selected.kind,
            number: selected.number,
          },
        });
        onNotify(`已导入 ${selected.kind === 'pullRequest' ? 'PR' : 'Issue'} #${selected.number} 到看板`);
        await onCreatedBoardItem(created.id);
      }
      onClose();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitWorktree() {
    if (!currentProject?.path) {
      setError('请选择包含代码仓库的项目。');
      return;
    }
    const targetDevice = deviceId === 'local' ? undefined : deviceId;
    if (targetDevice && createBoardCardForWt) {
      setError('远程工作树暂不支持自动加入本地看板；请取消勾选“创建看板卡片”后重试。');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await window.echora.request<WorktreeCreateResult>(
        'POST',
        '/worktrees',
        {
          repoPath: currentProject.path,
          mode: worktreeMode,
          projectId: currentProject.id,
          ...(worktreeMode === 'create' ? {
            ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
            ...(branchName.trim() ? { branchName: branchName.trim() } : {}),
            ...(worktreePath.trim() ? { worktreePath: worktreePath.trim() } : {}),
          } : {
            reusePath: reusePath.trim() || undefined,
          }),
        },
        targetDevice,
      );
      let createdItemId: string | undefined;
      if (createBoardCardForWt) {
        const item = await window.echora.request<BoardItemRecord>('POST', '/board/items', {
          projectId: currentProject.id,
          title: created.worktree.branch ?? `Worktree ${created.worktree.path.split('/').pop() ?? ''}`,
          worktreeId: created.worktree.id,
        });
        createdItemId = item.id;
      }
      onNotify(`已${created.reused ? '复用' : '创建'} Worktree：${created.worktree.branch ?? created.worktree.path}`);
      await onCreatedBoardItem(createdItemId, { openWorktreePath: created.worktree.path });
      onClose();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  const filteredGh = ghItems.filter(item => {
    const q = ghQuery.trim().toLowerCase();
    if (!q) return true;
    return `#${item.number}`.includes(q) || item.title.toLowerCase().includes(q);
  });

  return (
    <div
      className="board-modal-overlay"
      role="presentation"
      onPointerDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="board-modal"
        role="dialog"
        aria-modal="true"
        aria-label="新建看板工作项"
        onKeyDown={event => {
          trapDialogTab(
            event,
            dialogRef.current,
            'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && mode === 'task') {
            event.preventDefault();
            void handleSubmitTask();
          }
        }}
      >
        <header className="board-modal-header">
          <div className="board-segmented" role="radiogroup" aria-label="创建模式">
            <button type="button" role="radio" aria-checked={mode === 'task'} className={mode === 'task' ? 'selected' : ''} onClick={() => setMode('task')}>
              快速任务
            </button>
            <button type="button" role="radio" aria-checked={mode === 'github'} className={mode === 'github' ? 'selected' : ''} onClick={() => setMode('github')}>
              从 GitHub 导入
            </button>
            <button type="button" role="radio" aria-checked={mode === 'worktree'} className={mode === 'worktree' ? 'selected' : ''} onClick={() => setMode('worktree')}>
              新建 Worktree
            </button>
            <button type="button" role="radio" aria-checked={mode === 'schedule'} className={mode === 'schedule' ? 'selected' : ''} onClick={() => setMode('schedule')}>
              定时任务
            </button>
          </div>
          <button type="button" className="board-icon-btn" aria-label="关闭" onClick={onClose}>
            <Icon name="close-dialog" size={14} />
          </button>
        </header>

        <div className="board-modal-body">
          {mode !== 'schedule' ? (
            <label className="board-field">
              <span>所属项目</span>
              <select value={projectId ?? ''} onChange={e => setProjectId(e.target.value || null)}>
                <option value="">未绑定项目</option>
                {projects.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          ) : null}

          {mode === 'task' ? (
            <>
              <label className="board-field">
                <span>标题（可选，留空自动提取首行）</span>
                <input type="text" placeholder="简短描述任务标题…" value={title} onChange={e => setTitle(e.target.value)} />
              </label>

              <div
                className="board-field"
                onDragOver={e => e.preventDefault()}
                onDrop={e => {
                  e.preventDefault();
                  void addImages(Array.from(e.dataTransfer.files));
                }}
              >
                <span>任务指令（支持 `@` 引用文件、`/` 技能、`$` Skill 与粘贴图片）</span>
                <textarea
                  ref={promptRef}
                  rows={5}
                  placeholder="详细描述需求或直接输入指令…"
                  value={prompt}
                  onChange={e => {
                    setPrompt(e.target.value);
                    setSuggestionsDismissed(false);
                    setSuggestionIndex(0);
                  }}
                  onPaste={e => {
                    const files = Array.from(e.clipboardData.files);
                    if (files.some(f => f.type.startsWith('image/'))) {
                      e.preventDefault();
                      void addImages(files);
                    }
                  }}
                  onKeyDown={e => {
                    if (!suggestionCount || !['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
                    if (e.key === 'Enter' && e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    if (e.key === 'Enter') {
                      if (mentionQuery !== undefined && visibleMentions[suggestionIndex]) {
                        void selectMention(visibleMentions[suggestionIndex]);
                      } else if (skillQuery !== null && skillEntries[suggestionIndex]) {
                        const skill = skillEntries[suggestionIndex];
                        setPrompt(curr => curr.replace(/(?:^|\s)\$[^\s]*$/, m => (m.startsWith(' ') ? ' ' : '')) + `/skill:${skill.name} `);
                        setSuggestionsDismissed(true);
                      } else if (commandEntries[suggestionIndex]) {
                        setPrompt(`${commandEntries[suggestionIndex].invocation} `);
                        setSuggestionsDismissed(true);
                      }
                      return;
                    }
                    setSuggestionIndex(curr => (curr + (e.key === 'ArrowDown' ? 1 : -1) + suggestionCount) % suggestionCount);
                  }}
                />
              </div>

              {showSuggestions ? (
                <div style={{ maxHeight: 160, overflowY: 'auto', border: '1px solid var(--board-border)', borderRadius: 8, padding: 4 }}>
                  {mentionQuery !== undefined ? visibleMentions.map((entry, idx) => (
                    <button
                      key={entry.path}
                      type="button"
                      className="board-sidebar-item"
                      style={{ background: idx === suggestionIndex ? 'var(--board-soft)' : undefined }}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => void selectMention(entry)}
                    >
                      <Icon name={entry.kind === 'directory' ? 'folder' : 'markdown-file-document'} size={13} />
                      <span className="truncate">{entry.path}</span>
                    </button>
                  )) : skillQuery !== null ? skillEntries.map((skill, idx) => (
                    <button
                      key={skill.name}
                      type="button"
                      className="board-sidebar-item"
                      style={{ background: idx === suggestionIndex ? 'var(--board-soft)' : undefined }}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => {
                        setPrompt(`/skill:${skill.name} `);
                        setSuggestionsDismissed(true);
                      }}
                    >
                      <Icon name="skill-cube" size={13} />
                      <span className="truncate">{skill.name}</span>
                    </button>
                  )) : commandEntries.map((cmd, idx) => (
                    <button
                      key={cmd.invocation}
                      type="button"
                      className="board-sidebar-item"
                      style={{ background: idx === suggestionIndex ? 'var(--board-soft)' : undefined }}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => {
                        setPrompt(`${cmd.invocation} `);
                        setSuggestionsDismissed(true);
                      }}
                    >
                      <Icon name="command-chat" size={13} />
                      <span className="truncate">{cmd.invocation}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              {images.length > 0 || references.length > 0 ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {images.map((img, idx) => (
                    <span key={`${img.assetId}-${idx}`} className="board-pill" style={{ gap: 4 }}>
                      <ImagePreviewButton
                        resource={urlImageViewerResource(`create:${img.assetId}`, img.name, img.dataUrl)}
                        ariaLabel={`预览 ${img.name}`}
                      />
                      <span>{img.name}</span>
                      <button type="button" onClick={() => setImages(curr => curr.filter((_, i) => i !== idx))}>×</button>
                    </span>
                  ))}
                  {references.map(ref => (
                    <span key={fileReferenceKey(ref)} className="board-pill">
                      <span>@{formatFileReferenceLabel(ref)}</span>
                      <button type="button" onClick={() => setReferences(curr => curr.filter(r => fileReferenceKey(r) !== fileReferenceKey(ref)))}>×</button>
                    </span>
                  ))}
                </div>
              ) : null}

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                <label className="board-field">
                  <span>执行环境</span>
                  <select value={environment} onChange={e => setEnvironment(e.target.value as 'local' | 'worktree')}>
                    <option value="local">项目主目录 (Local)</option>
                    <option value="worktree">隔离 Worktree</option>
                  </select>
                </label>
                <label className="board-field">
                  <span>权限级别</span>
                  <select value={permission} onChange={e => setPermission(e.target.value as 'full' | 'workspace' | 'read-only')}>
                    <option value="full">完全访问 (Full)</option>
                    <option value="workspace">项目内自动批准</option>
                    <option value="read-only">仅只读 / 每次询问</option>
                  </select>
                </label>
                <label className="board-field">
                  <span>模型与深度</span>
                  <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    <BoardProviderGlyph provider={selectedModel?.provider} size={13} />
                    <select
                      style={{ flex: 1, minWidth: 0 }}
                      value={selectedModel ? `${selectedModel.provider}/${selectedModel.modelId}` : ''}
                      onChange={e => {
                        const val = e.target.value || null;
                        setModelKey(val);
                        const chosen = composerModel.picker.models.find(m => `${m.provider}/${m.modelId}` === val);
                        if (chosen) setEffort(chosen.defaultEffort);
                      }}
                    >
                      {composerModel.picker.models.length === 0 ? (
                        <option value="">默认模型</option>
                      ) : null}
                      {composerModel.picker.models.map(m => (
                        <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </label>
              </div>

              {environment === 'worktree' ? (
                <div className="board-section-card">
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <label className="board-field">
                      <span>运行设备</span>
                      <select value={deviceId} onChange={e => setDeviceId(e.target.value)}>
                        {devices.length > 0 ? devices.map(d => (
                          <option key={d.id} value={d.id}>{d.mode === 'local' ? `此计算机 (${d.name})` : d.name}</option>
                        )) : <option value="local">此计算机</option>}
                      </select>
                    </label>
                    <label className="board-field">
                      <span>工作树模式</span>
                      <select value={worktreeMode} onChange={e => setWorktreeMode(e.target.value as 'create' | 'reuse')}>
                        <option value="create">创建新 Worktree</option>
                        <option value="reuse">复用已有 ({projectWorktrees.length})</option>
                      </select>
                    </label>
                  </div>
                  {worktreeMode === 'reuse' ? (
                    <label className="board-field">
                      <span>选择已有 Worktree</span>
                      <select value={reusePath} onChange={e => setReusePath(e.target.value)}>
                        {projectWorktrees.map(wt => (
                          <option key={wt.path} value={wt.path}>{wt.branch ?? wt.head?.slice(0, 8)} — {wt.path}</option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <label className="board-field">
                        <span>基准分支 / Commit</span>
                        <input type="text" placeholder={projectRefs?.currentBranch ?? 'HEAD'} value={baseRef} onChange={e => setBaseRef(e.target.value)} />
                      </label>
                      <label className="board-field">
                        <span>分支名称（可选）</span>
                        <input type="text" placeholder="留空自动生成" value={branchName} onChange={e => setBranchName(e.target.value)} />
                      </label>
                    </div>
                  )}
                </div>
              ) : null}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    ref={fileRef}
                    hidden
                    type="file"
                    accept={supportedImageMimeTypes.join(',')}
                    multiple
                    onChange={(e: ChangeEvent<HTMLInputElement>) => {
                      void addImages(Array.from(e.target.files ?? []));
                      e.target.value = '';
                    }}
                  />
                  <button type="button" className="board-secondary-btn" onClick={() => fileRef.current?.click()}>
                    <Icon name="paperclip" size={13} />
                    <span>附件图片</span>
                  </button>
                  <button type="button" className="board-secondary-btn" onClick={dictation.toggle}>
                    <Icon name="dictation" size={13} />
                    <span>{dictation.recording ? '停止语音' : '语音输入'}</span>
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <label className="board-filter-checkbox">
                    <input
                      type="checkbox"
                      checked={sendAsDraft}
                      onChange={e => {
                        setSendAsDraft(e.target.checked);
                        if (e.target.checked) setSendAsGoal(false);
                      }}
                    />
                    <span>仅保存草稿</span>
                  </label>
                  <label className="board-filter-checkbox">
                    <input
                      type="checkbox"
                      checked={sendAsGoal}
                      disabled={sendAsDraft}
                      onChange={e => setSendAsGoal(e.target.checked)}
                    />
                    <span>设为 Goal 目标</span>
                  </label>
                </div>
              </div>
            </>
          ) : null}

          {mode === 'github' ? (
            <>
              {!currentProject?.hasSources ? (
                <div style={{ fontSize: 12, color: 'var(--board-muted)' }}>请选择一个绑定了本地 Git 仓库的项目以拉取 GitHub Issue / PR。</div>
              ) : (
                <>
                  <label className="board-field">
                    <span>筛选 Issue / PR</span>
                    <input type="search" placeholder="输入编号或标题关键字…" value={ghQuery} onChange={e => setGhQuery(e.target.value)} />
                  </label>
                  <div style={{ maxHeight: 240, overflowY: 'auto', border: '1px solid var(--board-border)', borderRadius: 10 }}>
                    {ghLoading ? (
                      <div style={{ padding: 16, textAlign: 'center', fontSize: 12, color: 'var(--board-muted)' }}>加载 GitHub 列表…</div>
                    ) : filteredGh.length === 0 ? (
                      <div style={{ padding: 16, textAlign: 'center', fontSize: 12, color: 'var(--board-muted)' }}>暂无匹配的开启中 Issue / PR</div>
                    ) : filteredGh.map(item => {
                      const key = `${item.kind}:${item.number}`;
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`board-split-row ${selectedGhKey === key ? 'active' : ''}`}
                          style={{ width: '100%' }}
                          onClick={() => setSelectedGhKey(key)}
                        >
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, fontWeight: 500 }}>
                            <span className="board-pill">{item.kind === 'pullRequest' ? `PR #${item.number}` : `#${item.number}`}</span>
                            <span className="truncate">{item.title}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <label className="board-filter-checkbox">
                    <input type="checkbox" checked={checkoutOnImport} onChange={e => setCheckoutOnImport(e.target.checked)} />
                    <span>若选择 PR，自动检出到隔离 Worktree 准备审查</span>
                  </label>
                </>
              )}
            </>
          ) : null}

          {mode === 'worktree' ? (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label className="board-field">
                  <span>目标设备</span>
                  <select value={deviceId} onChange={e => setDeviceId(e.target.value)}>
                    {devices.length > 0 ? devices.map(d => (
                      <option key={d.id} value={d.id}>{d.mode === 'local' ? `此计算机 (${d.name})` : d.name}</option>
                    )) : <option value="local">此计算机</option>}
                  </select>
                </label>
                <label className="board-field">
                  <span>模式</span>
                  <select value={worktreeMode} onChange={e => setWorktreeMode(e.target.value as 'create' | 'reuse')}>
                    <option value="create">新建 Worktree</option>
                    <option value="reuse">复用现有 ({projectWorktrees.length})</option>
                  </select>
                </label>
              </div>
              {worktreeMode === 'reuse' ? (
                <label className="board-field">
                  <span>已有 Worktree</span>
                  <select value={reusePath} onChange={e => setReusePath(e.target.value)}>
                    {projectWorktrees.map(wt => (
                      <option key={wt.path} value={wt.path}>{wt.branch ?? wt.head?.slice(0, 8)} — {wt.path}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <label className="board-field">
                      <span>基准分支 / Commit</span>
                      <input type="text" placeholder={projectRefs?.currentBranch ?? 'HEAD'} value={baseRef} onChange={e => setBaseRef(e.target.value)} />
                    </label>
                    <label className="board-field">
                      <span>自定义分支名</span>
                      <input type="text" placeholder="留空自动生成" value={branchName} onChange={e => setBranchName(e.target.value)} />
                    </label>
                  </div>
                  <label className="board-field">
                    <span>Worktree 目录（可选）</span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input type="text" style={{ flex: 1 }} placeholder="使用设备默认根目录" value={worktreePath} onChange={e => setWorktreePath(e.target.value)} />
                      {deviceId === 'local' ? (
                        <button type="button" className="board-secondary-btn" onClick={async () => {
                          const picked = await window.echora.chooseDirectory();
                          if (picked) setWorktreePath(picked);
                        }}>
                          浏览
                        </button>
                      ) : null}
                    </div>
                  </label>
                </>
              )}
              <label className="board-filter-checkbox">
                <input type="checkbox" checked={createBoardCardForWt} onChange={e => setCreateBoardCardForWt(e.target.checked)} />
                <span>同时在看板创建关联任务卡片</span>
              </label>
            </>
          ) : null}

          {mode === 'schedule' ? (
            <div className="board-section-card">
              <div style={{ fontSize: 13, fontWeight: 500 }}>创建自动化定时任务</div>
              <p style={{ margin: 0, fontSize: 12, color: 'var(--board-muted)' }}>
                支持自然语言或 Cron 表达式调度、触发已有会话或开启新隔离 Worktree 会话，每次运行记录将自动回链至看板与审查视图。
              </p>
              <div>
                <button
                  type="button"
                  className="board-primary-btn"
                  onClick={() => {
                    onClose();
                    onOpenScheduleCreate();
                  }}
                >
                  打开定时任务配置编辑器
                </button>
              </div>
            </div>
          ) : null}

          {error ? <div style={{ color: 'var(--board-red)', fontSize: 12 }} role="alert">{error}</div> : null}
        </div>

        <footer className="board-modal-footer">
          <button type="button" className="board-secondary-btn" onClick={onClose}>取消</button>
          {mode === 'task' ? (
            <button
              type="button"
              className="board-primary-btn"
              disabled={submitting || (!prompt.trim() && !title.trim() && images.length === 0 && references.length === 0)}
              onClick={() => void handleSubmitTask()}
            >
              {submitting ? '处理中…' : sendAsDraft ? '保存草稿' : '创建并派发'}
            </button>
          ) : mode === 'github' ? (
            <button
              type="button"
              className="board-primary-btn"
              disabled={submitting || !selectedGhKey || !currentProject?.hasSources}
              onClick={() => void handleSubmitGitHub()}
            >
              {submitting ? '导入中…' : '导入到看板'}
            </button>
          ) : mode === 'worktree' ? (
            <button
              type="button"
              className="board-primary-btn"
              disabled={submitting || !currentProject?.hasSources}
              onClick={() => void handleSubmitWorktree()}
            >
              {submitting ? '创建中…' : '确认工作树'}
            </button>
          ) : null}
        </footer>
      </section>
    </div>
  );
}
