import { useEffect, useRef, useState } from 'react';
import { FileText, LoaderCircle, Square, X } from 'lucide-react';
import { checkedPromptWithReferences, commands, type FileReference } from './model';
import { Icon } from './Icon';
import { composerDrafts, useComposerDraft } from './composer-drafts';
import { ModelPicker } from './ModelPicker';
import { useComposerModel, type ComposerModelPreference } from './composer-model';
import type { SessionRecord } from '../src/domain.js';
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
interface Suggestion {
  name: string;
  description: string;
  path?: string;
}
export function Composer(props: Props) {
  const draftKey = props.draftKey ?? props.sessionId;
  return <ComposerEditor key={draftKey} {...props} draftKey={draftKey} />;
}

function ComposerEditor({ sessionId, workspaceCwd = '', draftKey, busy, readOnly = false, session, onSubmit, onStop }: Props & { draftKey: string }) {
  const { text, references, pending, setText, setReferences } = useComposerDraft(draftKey);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [selected, setSelected] = useState(0);
  const [addMenu, setAddMenu] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model = useComposerModel(session, setError);
  const input = useRef<HTMLTextAreaElement>(null);
  const mention = /(?:^|\s)@([^\s]*)$/.exec(text);
  const mentionQuery = mention?.[1];
  useEffect(() => {
    let disposed = false;
    setSelected(0);
    if (/^\/[^\s]*$/.test(text)) {
      setSuggestions(
        commands
          .filter((command) => command.name.includes(text))
          .map((command) => ({ ...command })),
      );
      return;
    }
    if (mentionQuery === undefined) {
      setSuggestions([]);
      return;
    }
    const timer = setTimeout(() => {
      void window.echora
        .request<Array<{ path: string; kind: string }>>(
          'GET',
          workspaceRequest(sessionId, workspaceCwd, 'search', { q: mentionQuery }),
        )
        .then((files) => {
          if (!disposed)
            setSuggestions(
              files
                .filter((file) => file.kind === 'file')
                .slice(0, 8)
                .map((file) => ({
                  name: file.path,
                  description: '项目文件',
                  path: file.path,
                })),
            );
        })
        .catch((cause) => {
          if (!disposed) setError(String(cause));
        });
    }, 150);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [text, mentionQuery, sessionId, workspaceCwd]);

  async function selectSuggestion(suggestion: Suggestion) {
    setError(null);
    if (!suggestion.path) {
      setText(`${suggestion.name} `);
      setSuggestions([]);
      input.current?.focus();
      return;
    }
    try {
      const file = await window.echora.request<
        { kind: 'text'; content: string } | { kind: 'image' }
      >('GET', workspaceRequest(sessionId, workspaceCwd, 'file', { path: suggestion.path }));
      if (file.kind !== 'text') throw new Error('图片可在右侧预览；当前引用支持文本文件。');
      const nextReferences = references.some((item) => item.path === suggestion.path)
        ? references
        : [...references, { path: suggestion.path, content: file.content }];
      checkedPromptWithReferences(text.replace(/@[^\s]*$/, ''), nextReferences);
      setReferences(() => nextReferences);
      setText((current) => current.replace(/@[^\s]*$/, ''));
      setSuggestions([]);
      input.current?.focus();
    } catch (cause) {
      setError(String(cause));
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
        {suggestions.length > 0 && (
          <div className="suggestions" role="listbox" aria-label="输入候选">
            {suggestions.map((suggestion, index) => (
              <button
                key={suggestion.name}
                role="option"
                aria-selected={index === selected}
                className={index === selected ? 'selected' : ''}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void selectSuggestion(suggestion)}
              >
                <span>
                  {suggestion.path ? <FileText size={14} /> : <span className="slash-icon">/</span>}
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
          placeholder="随心输入"
          value={text}
          rows={2}
          disabled={pending}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') {
              setSuggestions([]);
              return;
            }
            if (suggestions.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
              event.preventDefault();
              setSelected(
                (value) =>
                  (value + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) %
                  suggestions.length,
              );
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              const suggestion = suggestions[selected];
              if (suggestion) void selectSuggestion(suggestion);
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
                setText((current) => `${current}${current && !current.endsWith(' ') ? ' ' : ''}@`);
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
                setText('/');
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
