import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, FileText, LoaderCircle, Square, X } from 'lucide-react';
import { checkedPromptWithReferences, commands, type FileReference } from './model';
import { Icon } from './Icon';
import { composerDrafts, useComposerDraft } from './composer-drafts';
import { ModelPicker } from './ModelPicker';
import { useComposerModel, type ComposerModelPreference } from './composer-model';
import { resolveMentionFileIcon } from './file-icons';
import { mentionIconSvg } from './mention-icons';
import type { SessionRecord } from '../src/domain.js';
import type { WorkspaceEntry, WorkspaceFile } from '../src/workspace.js';
import { workspaceRequest } from './workspace-request';

interface Props {
  sessionId: string;
  workspaceCwd?: string;
  draftKey?: string;
  busy: boolean;
  readOnly?: boolean;
  session?: SessionRecord;
  onSubmit(text: string, references: FileReference[], preference?: ComposerModelPreference): Promise<void>;
  onStop(): Promise<void>;
}
type MentionEntry = Pick<WorkspaceEntry, 'path' | 'kind'>;
type MentionResults = { request: string; entries: MentionEntry[] } | { request: string; error: string };
const mentionResultLimit = 8;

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

function ComposerEditor({ sessionId, workspaceCwd = '', draftKey, busy, readOnly = false, session, onSubmit, onStop }: Props & { draftKey: string }) {
  const { text, references, pending, setText, setReferences } = useComposerDraft(draftKey);
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [directory, setDirectory] = useState('');
  const [mentionResults, setMentionResults] = useState<MentionResults | null>(null);
  const [addMenu, setAddMenu] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model = useComposerModel(session, setError);
  const input = useRef<HTMLTextAreaElement>(null);
  const activeMentionOption = useRef<HTMLButtonElement>(null);
  const mentionSelection = useRef(0);
  const pickerId = useId();
  const mentionQuery = /(?:^|\s)@([^\s]*)$/.exec(text)?.[1];
  const workspaceSession = sessionId || null;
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
        'GET', workspaceRequest(workspaceSession, workspaceCwd, 'file', { path: entry.path }),
      );
      if (selection !== mentionSelection.current) return;
      if (file.kind !== 'text') throw new Error('图片可在右侧预览；当前引用支持文本文件。');
      const draft = composerDrafts.get(draftKey);
      if (draft.pending || draft.text !== text) return;
      const nextText = text.replace(/@[^\s]*$/, '');
      const nextReferences = draft.references.some(item => item.path === entry.path)
        ? draft.references
        : [...draft.references, { path: entry.path, content: file.content }];
      checkedPromptWithReferences(nextText, nextReferences);
      composerDrafts.update(draftKey, () => ({ text: nextText, references: nextReferences }));
      closeSuggestions();
    } catch (cause) {
      if (selection === mentionSelection.current) setError(String(cause));
    }
  }
  async function submit() {
    const submitted = composerDrafts.beginSubmission(draftKey);
    if (!submitted) return;
    setError(null);
    try {
      await model.pending.current;
      await onSubmit(submitted.text, submitted.references, model.preference);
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
    <div className="composer-wrap">
      {error && (
        <div className="inline-error" role="alert">
          {error}
          <button aria-label="关闭输入错误" onClick={() => setError(null)}>
            <X size={13} />
          </button>
        </div>
      )}
      <div className="composer">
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
        {references.length > 0 && (
          <div className="reference-list">
            {references.map((reference) => (
              <span className="reference" key={reference.path} title={reference.content}>
                <FileText size={12} />
                {reference.path}
                <button
                  aria-label={`移除引用 ${reference.path}`}
                  onClick={() =>
                    setReferences((current) =>
                      current.filter((file) => file.path !== reference.path),
                    )
                  }
                >
                  <X size={12} />
                </button>
              </span>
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
          onChange={(event) => editText(event.target.value)}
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
              onClick={() => setAddMenu((value) => !value)}
            >
              <Icon name="add" />
            </button>
            <button
              className="permission-indicator"
              title="当前工具使用本机用户权限；权限配置将在第 3 阶段接入"
              aria-label="当前权限：完全访问"
            >
              <Icon name="permission" />
              <span>完全访问</span>
            </button>
          </div>
          <div className="composer-actions">
            <ModelPicker {...model.picker} onOpen={() => { setAddMenu(false); model.picker.onOpen(); }} />
            <button
              className="dictation-button"
              title="可使用系统听写输入"
              aria-label="系统听写说明"
              onClick={() => setError('使用系统听写快捷键，将语音输入到消息框。')}
            >
              <Icon name="dictation" />
            </button>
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
                disabled={pending || (!text.trim() && !references.length)}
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
        {addMenu && (
          <div className="context-menu">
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
    </div>
  );
}
