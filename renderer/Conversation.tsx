import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  CircleAlert,
  Code2,
  FileText,
  Image as ImageIcon,
  LoaderCircle,
  ShieldAlert,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { ImageAssetSummary, SessionImagesSnapshot } from '../desktop/contracts.js';
import type { WorkspaceFile } from '../src/workspace.js';
import { UnifiedDiffViewer } from './components/diff/UnifiedDiffViewer';
import { harnessDisplayName } from './harness-ui-model';
import { fileReferenceKey, formatFileReferenceLabel, type TranscriptEntry } from './model';
import { AssistantMarkdown } from './AssistantMarkdown';
import { Icon } from './Icon';
import {
  createConversationScrollState,
  handleConversationScroll,
  nextAutoFollowScrollTop,
  pauseConversationFollow,
  syncConversationFollowAfterCollapse,
} from './conversation-scroll';
import {
  conversationBlocks,
  describeActivity,
  describeTool,
  nestGroupTools,
  type ToolEntry,
  type ToolGroupBlock,
  type ToolNode,
} from './tool-groups';
import {
  dataImageViewerResource,
  defaultLocalDeviceMetadata,
  getCachedImageAsset,
  ImagePreviewButton,
  subscribeImageAssetChanges,
  useImageViewer,
  type ImageViewerResource,
} from './image-viewer-context';
import { workspaceRequest } from './workspace-request';

function ToolDetailPanel({ label, text }: { label: string; text: string }) {
  return (
    <div className="tool-detail-panel">
      <div className="tool-detail-label">{label}</div>
      <div className="tool-detail-source" tabIndex={0} aria-label={label}><code>{text}</code></div>
    </div>
  );
}

function ShellToolPanel({ command, output, status, onExpand, onCollapse }: {
  command: string;
  output: string;
  status: ToolEntry['status'];
  onExpand: () => void;
  onCollapse: () => void;
}) {
  const [copyError, setCopyError] = useState<string | null>(null);
  return (
    <div className="tool-shell-panel">
      <div className="tool-detail-label">Shell</div>
      <div className="tool-shell-command">
        <details
          onToggle={(event) => {
            if (event.currentTarget.open) onExpand();
            else onCollapse();
          }}
        >
          <summary><span aria-hidden="true">$</span>{command}</summary>
        </details>
        <button
          type="button"
          className="tool-shell-copy"
          aria-label="复制命令"
          title="复制命令"
          onClick={() => {
            setCopyError(null);
            void navigator.clipboard.writeText(command).catch((cause) => setCopyError(String(cause)));
          }}
        >
          <Icon name="markdown-copy" size={14} />
        </button>
      </div>
      <div className="tool-shell-output" tabIndex={0} aria-label="命令输出">
        <pre>{output}</pre>
      </div>
      <div className={`tool-shell-status ${status}`}>
        {status === 'running' && <><LoaderCircle size={12} className="spin" />运行中</>}
        {status === 'completed' && <><Icon name="check" size={12} />成功</>}
        {status === 'failed' && <><CircleAlert size={12} />失败</>}
      </div>
      {copyError && <div className="inline-error" role="alert">{copyError}</div>}
    </div>
  );
}

const ToolItem = memo(function ToolItem({
  tool,
  childNodes,
  onExpand,
  onCollapse,
}: {
  tool: ToolEntry;
  childNodes?: readonly ToolNode[];
  onExpand: () => void;
  onCollapse: () => void;
}) {
  const description = describeTool(tool);
  const file =
    tool.name === 'read' ||
    tool.name === 'write' ||
    tool.name === 'edit' ||
    tool.name === 'read_file' ||
    tool.name === 'write_file' ||
    tool.name === 'edit_file' ||
    tool.name === 'apply_patch' ||
    tool.name === 'image_view' ||
    tool.name === 'Read' ||
    tool.name === 'Write' ||
    tool.name === 'Edit' ||
    tool.name === 'MultiEdit' ||
    tool.name === 'NotebookEdit';
  const output = tool.result.replace(/\r?\n$/, '');
  return (
    <details
      className={`tool-card ${tool.status}`}
      data-tool-name={tool.name}
      onToggle={(event) => {
        if (event.currentTarget.open) onExpand();
        else onCollapse();
      }}
    >
      <summary className="tool-row-summary">
        <span className="tool-row-content">
          <Icon name={description.icon} />
          <span className="tool-row-label">
            {description.prefix && <>{description.prefix} </>}
            <span className={file ? 'tool-file-target' : ''}>
              {file ? description.target.split(/[\\/]/).at(-1) : description.target}
            </span>
            {description.suffix}
          </span>
          {tool.status === 'running' && <LoaderCircle size={13} className="spin" />}
          {tool.status === 'failed' && <CircleAlert size={13} />}
        </span>
        <Icon name="settings-chevron-right" size={14} className="tool-card-chevron" />
      </summary>
      <div className={description.category === 'command' ? 'tool-details shell' : 'tool-details'}>
        {description.category === 'command'
          ? (
              <ShellToolPanel
                command={description.command}
                output={output}
                status={tool.status}
                onExpand={onExpand}
                onCollapse={onCollapse}
              />
            )
          : <ToolDetailPanel
              label="纯文本"
              text={output || (tool.status === 'running' ? '等待输出…' : '（无输出）')}
            />
        }
        {tool.patch && (
          <details
            className="tool-patch-disclosure"
            onToggle={(event) => {
              if (event.currentTarget.open) onExpand();
              else onCollapse();
            }}
          >
            <summary>查看变更补丁 (Diff)</summary>
            <div className="tool-patch-viewer">
              <UnifiedDiffViewer patch={tool.patch} defaultTreeOpen={false} />
            </div>
          </details>
        )}
        {tool.args && (
          <details
            className="tool-arguments"
            onToggle={(event) => {
              if (event.currentTarget.open) onExpand();
              else onCollapse();
            }}
          >
            <summary aria-label="查看工具参数" title="查看工具参数">
              <Icon name="markdown-code" size={12} />
            </summary>
            <ToolDetailPanel label="参数" text={tool.args} />
          </details>
        )}
        {childNodes && childNodes.length > 0 && (
          <div className="tool-subagent-children" role="group" aria-label="子代理工具调用">
            {childNodes.map((child) => (
              <ToolItem
                key={child.tool.id}
                tool={child.tool}
                childNodes={child.children}
                onExpand={onExpand}
                onCollapse={onCollapse}
              />
            ))}
          </div>
        )}
      </div>
    </details>
  );
});

function ToolGroup({
  group,
  onExpand,
  onCollapse,
}: {
  group: ToolGroupBlock;
  onExpand: () => void;
  onCollapse: () => void;
}) {
  const [disclosure, setDisclosure] = useState<'unopened' | 'open' | 'closed'>('unopened');
  const open = disclosure === 'open';
  const summary = describeActivity(group);
  if (!summary) return null;
  const nestedRoots = disclosure !== 'unopened' ? nestGroupTools(group.tools) : [];
  return (
    <section
      className={`tool-group${open ? ' expanded' : ''}${summary.active ? ' active' : ''}`}
      aria-label="模型活动"
      data-tool-count={group.tools.length}
    >
      <button
        className="tool-group-toggle"
        aria-expanded={open}
        disabled={group.tools.length === 0}
        onClick={() => {
          if (!open) {
            onExpand();
            setDisclosure('open');
          } else {
            setDisclosure('closed');
            onCollapse();
          }
        }}
      >
        {summary.icon && <Icon name={summary.icon} />}
        <span className="truncate">{summary.text}</span>
        {group.tools.length > 0 && (
          <Icon name="settings-chevron-right" size={12} className="tool-group-chevron" />
        )}
      </button>
      <div className="tool-group-body" hidden={!open}>
        {disclosure !== 'unopened' &&
          nestedRoots.map((node) => (
            <ToolItem
              key={node.tool.id}
              tool={node.tool}
              childNodes={node.children}
              onExpand={onExpand}
              onCollapse={onCollapse}
            />
          ))}
      </div>
      {summary.duration && <div className="tool-group-duration">用时 {summary.duration}</div>}
    </section>
  );
}

type PlanEntry = Extract<TranscriptEntry, { kind: 'plan' }>;
type InteractionEntry = Extract<TranscriptEntry, { kind: 'interaction' }>;

function planStepStatusLabel(status: PlanEntry['steps'][number]['status']): string {
  switch (status) {
    case 'completed':
      return '已完成';
    case 'in_progress':
      return '进行中';
    case 'failed':
      return '失败';
    case 'skipped':
      return '已跳过';
    case 'cancelled':
      return '已取消';
    default:
      return '待执行';
  }
}

function PlanCard({ entry }: { entry: PlanEntry }) {
  const completedCount = entry.steps.filter((s) => s.status === 'completed').length;
  return (
    <section className="agent-plan-card" aria-label={entry.title || '执行计划'}>
      <header className="agent-plan-header">
        <div className="agent-plan-title-row">
          <Sparkles size={14} />
          <span className="agent-plan-title">{entry.title || '执行计划'}</span>
          {entry.harness && (
            <span className="agent-card-harness-badge">{harnessDisplayName(entry.harness)}</span>
          )}
        </div>
        <span className="agent-plan-progress">
          {completedCount}/{entry.steps.length}
        </span>
      </header>
      <ol className="agent-plan-steps">
        {entry.steps.map((step, index) => (
          <li key={step.id ?? `${entry.id}:${index}`} className={`agent-plan-step ${step.status}`}>
            <span className="agent-plan-step-icon" aria-hidden="true">
              {step.status === 'completed' ? (
                <CheckCircle2 size={14} />
              ) : step.status === 'in_progress' ? (
                <LoaderCircle size={14} className="spin" />
              ) : step.status === 'failed' ? (
                <XCircle size={14} />
              ) : (
                <Circle size={14} />
              )}
            </span>
            <div className="agent-plan-step-body">
              <div className="agent-plan-step-line">
                <span className="agent-plan-step-title">{step.title}</span>
                <span className="agent-plan-step-status">{planStepStatusLabel(step.status)}</span>
              </div>
              {step.detail && <div className="agent-plan-step-detail">{step.detail}</div>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function interactionDecisionLabel(decision?: string, resolution?: string): string {
  const value = decision || resolution || '';
  switch (value) {
    case 'allow':
      return '已允许';
    case 'allow_session':
      return '本会话已允许';
    case 'deny':
      return '已拒绝';
    case 'cancel':
      return '已取消';
    default:
      return value ? `已响应 (${value})` : '已响应';
  }
}

function InteractionCard({
  entry,
  sessionId,
  clientId,
  readOnly,
  onResponded,
}: {
  entry: InteractionEntry;
  sessionId?: string;
  clientId: string;
  readOnly: boolean;
  onResponded?: () => void;
}) {
  const questions = entry.questions ?? [];
  const [answers, setAnswers] = useState<Record<string, string | string[]>>(() => {
    const initial: Record<string, string | string[]> = {};
    for (const q of questions) {
      if (q.defaultValue !== undefined) {
        initial[q.id] = q.multiSelect ? [q.defaultValue] : q.defaultValue;
      } else if (q.multiSelect) {
        initial[q.id] = [];
      } else {
        initial[q.id] = '';
      }
    }
    return initial;
  });
  const [otherInputs, setOtherInputs] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submitResponse(payload: {
    decision?: 'allow' | 'allow_session' | 'deny' | 'cancel';
    answers?: Record<string, string | string[]>;
  }) {
    if (!sessionId || readOnly || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await window.echora.request(
        'POST',
        `/sessions/${encodeURIComponent(sessionId)}/interactions/${encodeURIComponent(entry.interactionId)}/respond`,
        {
          clientId,
          ...payload,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      );
      onResponded?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmitQuestions(event: React.FormEvent) {
    event.preventDefault();
    const finalAnswers: Record<string, string | string[]> = {};
    for (const q of questions) {
      const val = answers[q.id];
      const other = otherInputs[q.id]?.trim();
      if (q.multiSelect) {
        const list = Array.isArray(val) ? [...val] : [];
        if (other && list.includes('__other__')) {
          finalAnswers[q.id] = [...list.filter((v) => v !== '__other__'), other];
        } else {
          finalAnswers[q.id] = list.filter((v) => v !== '__other__');
        }
      } else if (val === '__other__') {
        finalAnswers[q.id] = other || '';
      } else if (typeof val === 'string') {
        finalAnswers[q.id] = val;
      } else {
        finalAnswers[q.id] = '';
      }
    }
    void submitResponse({ decision: 'allow', answers: finalAnswers });
  }

  const resolved = entry.status === 'resolved';
  return (
    <section
      className={`agent-interaction-card ${entry.interactionKind} ${entry.status}`}
      data-interaction-id={entry.interactionId}
      data-status={entry.status}
      aria-label={entry.title || '需要用户确认'}
    >
      <header className="agent-interaction-header">
        <div className="agent-interaction-title-row">
          <ShieldAlert size={15} />
          <span className="agent-interaction-title">{entry.title}</span>
          {entry.harness && (
            <span className="agent-card-harness-badge">{harnessDisplayName(entry.harness)}</span>
          )}
        </div>
        <span className={`agent-interaction-status-pill ${entry.status}`}>
          {resolved ? interactionDecisionLabel(entry.decision, entry.resolution) : '等待确认'}
        </span>
      </header>

      {entry.description && <p className="agent-interaction-desc">{entry.description}</p>}

      {(entry.toolName || entry.command || entry.filePath) && (
        <div className="agent-interaction-meta">
          {entry.toolName && <span>工具: <code>{entry.toolName}</code></span>}
          {entry.filePath && <span>文件: <code>{entry.filePath}</code></span>}
          {entry.command && (
            <pre className="agent-interaction-command"><code>$ {entry.command}</code></pre>
          )}
        </div>
      )}

      {entry.patch && (
        <details className="tool-patch-disclosure">
          <summary>查看待确认变更补丁 (Diff)</summary>
          <div className="tool-patch-viewer">
            <UnifiedDiffViewer patch={entry.patch} defaultTreeOpen={false} />
          </div>
        </details>
      )}

      {resolved ? (
        <div className="agent-interaction-resolved-summary">
          {entry.reason && <span>原因: {entry.reason}</span>}
          {entry.answers && Object.keys(entry.answers).length > 0 && (
            <div className="agent-interaction-answers-summary">
              {Object.entries(entry.answers).map(([qid, ans]) => (
                <div key={qid}>
                  <strong>{qid}:</strong>{' '}
                  {Array.isArray(ans) ? ans.join(', ') : ans}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : questions.length > 0 ? (
        <form className="agent-interaction-form" onSubmit={handleSubmitQuestions}>
          {questions.map((q) => {
            const options = q.options ?? [];
            const current = answers[q.id];
            const showFreeText = options.length === 0 || q.allowFreeText;
            return (
              <fieldset key={q.id} className="agent-interaction-question">
                <legend>
                  {q.header ? <span className="agent-interaction-q-header">{q.header} · </span> : null}
                  {q.prompt}
                </legend>
                {options.length > 0 && (
                  <div className="agent-interaction-options">
                    {options.map((opt) => {
                      const checked = q.multiSelect
                        ? Array.isArray(current) && current.includes(opt.id)
                        : current === opt.id;
                      return (
                        <label key={opt.id} className="agent-interaction-option">
                          <input
                            type={q.multiSelect ? 'checkbox' : 'radio'}
                            name={`q-${entry.interactionId}-${q.id}`}
                            checked={checked}
                            disabled={readOnly || submitting}
                            onChange={(e) => {
                              setAnswers((prev) => {
                                if (q.multiSelect) {
                                  const list = Array.isArray(prev[q.id]) ? [...(prev[q.id] as string[])] : [];
                                  const next = e.target.checked
                                    ? Array.from(new Set([...list, opt.id]))
                                    : list.filter((item) => item !== opt.id);
                                  return { ...prev, [q.id]: next };
                                }
                                return { ...prev, [q.id]: opt.id };
                              });
                            }}
                          />
                          <span>
                            <strong>{opt.label}</strong>
                            {opt.description && <small> — {opt.description}</small>}
                          </span>
                        </label>
                      );
                    })}
                    {q.allowFreeText && (
                      <label className="agent-interaction-option">
                        <input
                          type={q.multiSelect ? 'checkbox' : 'radio'}
                          name={`q-${entry.interactionId}-${q.id}`}
                          checked={
                            q.multiSelect
                              ? Array.isArray(current) && current.includes('__other__')
                              : current === '__other__'
                          }
                          disabled={readOnly || submitting}
                          onChange={(e) => {
                            setAnswers((prev) => {
                              if (q.multiSelect) {
                                const list = Array.isArray(prev[q.id]) ? [...(prev[q.id] as string[])] : [];
                                const next = e.target.checked
                                  ? Array.from(new Set([...list, '__other__']))
                                  : list.filter((item) => item !== '__other__');
                                return { ...prev, [q.id]: next };
                              }
                              return { ...prev, [q.id]: '__other__' };
                            });
                          }}
                        />
                        <span>自定义输入</span>
                      </label>
                    )}
                  </div>
                )}
                {(options.length === 0 || (showFreeText && (q.multiSelect ? Array.isArray(current) && current.includes('__other__') : current === '__other__'))) && (
                  <input
                    className="agent-interaction-text-input"
                    type={q.secret ? 'password' : 'text'}
                    autoComplete="off"
                    value={
                      options.length === 0
                        ? (typeof current === 'string' ? current : '')
                        : (otherInputs[q.id] ?? '')
                    }
                    placeholder={q.secret ? '输入敏感凭据（不会明文回显）' : '输入回答…'}
                    disabled={readOnly || submitting}
                    onChange={(e) => {
                      const nextValue = e.target.value;
                      if (options.length === 0) {
                        setAnswers((prev) => ({ ...prev, [q.id]: nextValue }));
                      } else {
                        setOtherInputs((prev) => ({ ...prev, [q.id]: nextValue }));
                      }
                    }}
                  />
                )}
              </fieldset>
            );
          })}
          <div className="agent-interaction-actions">
            <button type="submit" className="primary-btn" disabled={readOnly || submitting || !sessionId}>
              {submitting ? '提交中…' : '提交回答'}
            </button>
            <button
              type="button"
              className="secondary-btn"
              disabled={readOnly || submitting || !sessionId}
              onClick={() => void submitResponse({ decision: 'cancel' })}
            >
              取消
            </button>
          </div>
        </form>
      ) : (
        <div className="agent-interaction-approval-box">
          <input
            type="text"
            className="agent-interaction-text-input"
            value={reason}
            placeholder="可选：填写拒绝或备注原因…"
            disabled={readOnly || submitting}
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="agent-interaction-actions">
            <button
              type="button"
              className="primary-btn"
              disabled={readOnly || submitting || !sessionId}
              onClick={() => void submitResponse({ decision: 'allow' })}
            >
              允许
            </button>
            <button
              type="button"
              className="secondary-btn"
              disabled={readOnly || submitting || !sessionId}
              onClick={() => void submitResponse({ decision: 'allow_session' })}
            >
              本会话始终允许
            </button>
            <button
              type="button"
              className="danger-btn"
              disabled={readOnly || submitting || !sessionId}
              onClick={() => void submitResponse({ decision: 'deny' })}
            >
              拒绝
            </button>
            <button
              type="button"
              className="secondary-btn"
              disabled={readOnly || submitting || !sessionId}
              onClick={() => void submitResponse({ decision: 'cancel' })}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}

export const Conversation = memo(function Conversation({
  entries,
  loading,
  runningTaskId,
  sessionId,
  sessionCwd,
  clientId = 'desktop',
  readOnly = false,
  label = '主会话',
  onOpenUrl,
  onInteractionResponded,
}: {
  entries: TranscriptEntry[];
  loading: boolean;
  runningTaskId: string | null;
  sessionId?: string;
  sessionCwd?: string;
  clientId?: string;
  readOnly?: boolean;
  label?: string;
  onOpenUrl?(url: string): void;
  onInteractionResponded?(): void;
}) {
  const viewer = useImageViewer();
  const scroll = useRef<HTMLDivElement>(null);
  const scrollState = useRef(createConversationScrollState());
  const initializedUsers = useRef(false);
  const lastUserEntryId = useRef<string | null>(null);
  const [collapseSync, setCollapseSync] = useState(0);
  const [sessionImages, setSessionImages] = useState<SessionImagesSnapshot | null>(null);
  const [, setAssetVersion] = useState(0);
  const userEntryCount = entries.filter(entry => entry.kind === 'user').length;

  useEffect(() => {
    if (!sessionId) {
      setSessionImages(null);
      return;
    }
    let cancelled = false;
    void window.echora.request<SessionImagesSnapshot>(
      'GET',
      `/sessions/${encodeURIComponent(sessionId)}/images`,
    ).then((snapshot) => {
      if (!cancelled) setSessionImages(snapshot);
    }).catch((cause) => {
      if (!cancelled) console.warn('[echora] Failed to load session images:', cause);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, userEntryCount]);

  useEffect(() => {
    return subscribeImageAssetChanges((asset) => {
      if (sessionId && asset.sessionId && asset.sessionId !== sessionId) return;
      setAssetVersion(version => version + 1);
      setSessionImages((current) => {
        if (!current) return current;
        const summary: ImageAssetSummary & { compositeDataUrl?: string } = {
          id: asset.id,
          lookupKey: asset.lookupKey,
          sessionId: asset.sessionId,
          name: asset.name,
          originalMimeType: asset.originalMimeType,
          compositeMimeType: asset.compositeMimeType,
          annotations: asset.annotations,
          comments: asset.comments,
          metadata: asset.metadata,
          createdAt: asset.createdAt,
          updatedAt: asset.updatedAt,
          compositeDataUrl: asset.compositeDataUrl,
        };
        const exists = current.assets.some(item => item.id === asset.id);
        return {
          ...current,
          assets: exists
            ? current.assets.map(item => (item.id === asset.id ? summary : item))
            : [summary, ...current.assets],
        };
      });
    });
  }, [sessionId]);

  const handleExpand = useCallback(() => {
    pauseConversationFollow(scrollState.current);
  }, []);

  const handleCollapse = useCallback(() => {
    setCollapseSync((count) => count + 1);
  }, []);

  useLayoutEffect(() => {
    if (loading || !scroll.current) return;
    const latestUserId = entries.findLast((entry) => entry.kind === 'user')?.id ?? null;
    if (!initializedUsers.current) {
      initializedUsers.current = true;
      lastUserEntryId.current = latestUserId;
    } else if (latestUserId !== null && latestUserId !== lastUserEntryId.current) {
      lastUserEntryId.current = latestUserId;
      scrollState.current.follow = true;
    }
    const target = nextAutoFollowScrollTop(scrollState.current, scroll.current);
    if (target !== null) {
      scroll.current.scrollTop = target;
      const actual = scroll.current.scrollTop;
      scrollState.current.programmaticScrollTop = actual;
      scrollState.current.lastScrollTop = actual;
    }
  }, [entries, loading]);

  useLayoutEffect(() => {
    if (collapseSync === 0 || !scroll.current) return;
    syncConversationFollowAfterCollapse(scrollState.current, scroll.current);
  }, [collapseSync]);

  return (
    <div
      className="conversation"
      ref={scroll}
      onScroll={() => {
        if (scroll.current) handleConversationScroll(scrollState.current, scroll.current);
      }}
      aria-label={`${label}消息`}
    >
      {loading ? (
        <div className="center-hint">
          <LoaderCircle className="spin" size={18} /> 正在恢复会话…
        </div>
      ) : entries.length === 0 ? (
        <div className="chat-empty">
          <div className="empty-symbol">
            <Sparkles size={25} strokeWidth={1.4} />
          </div>
          <h2>从一个想法开始</h2>
          <p>
            描述目标，让 agent 和你一起完成。
            <br />
            执行过程、工具结果和回复会在这里显示。
          </p>
          <div className="hint-pills">
            <span>/ 命令</span>
            <span>@ 项目文件</span>
            <span>↵ 发送</span>
          </div>
        </div>
      ) : (
        <div className="message-list">
          {conversationBlocks(entries, runningTaskId).map((entry) => {
            if (entry.kind === 'user')
              return (
                <article className="message user-message" key={entry.id}>
                  <div className="message-label">
                    你
                    {entry.taskKind === 'compact'
                      ? ' · 压缩上下文'
                      : entry.taskKind === 'continue'
                        ? ' · 继续'
                        : ''}
                  </div>
                  {entry.images && entry.images.length > 0 && (
                    <div className="user-message-images" aria-label="附件图片">
                      {entry.images.map((image, index) => {
                        const taskId = entry.id.startsWith('task:') ? entry.id.slice('task:'.length) : null;
                        const binding = taskId
                          ? sessionImages?.taskImages.find(item => item.taskId === taskId && item.ordinal === index)
                          : undefined;
                        const lookupKey = taskId ? `task:${taskId}:${index}` : undefined;
                        const assetSummary = (binding
                          ? sessionImages?.assets.find(item => item.id === binding.assetId)
                          : undefined)
                          ?? (lookupKey
                            ? sessionImages?.assets.find(item => item.lookupKey === lookupKey)
                            : undefined);
                        const cached = getCachedImageAsset({ assetId: assetSummary?.id, lookupKey });
                        const resource = dataImageViewerResource(
                          assetSummary?.id ?? `${entry.id}:${index}`,
                          assetSummary?.name ?? `附件图片 ${index + 1}`,
                          image.mimeType,
                          image.data,
                          {
                            assetId: assetSummary?.id,
                            lookupKey,
                            sessionId: sessionId ?? null,
                            baseSrc: cached?.originalDataUrl ?? `data:${image.mimeType};base64,${image.data}`,
                            annotations: cached?.annotations ?? assetSummary?.annotations,
                            comments: cached?.comments ?? assetSummary?.comments,
                            metadata: cached?.metadata ?? assetSummary?.metadata ?? {
                              origin: 'message',
                              device: defaultLocalDeviceMetadata(),
                              cwd: sessionCwd ?? null,
                              worktree: null,
                              path: null,
                              sourceUrl: null,
                            },
                            readOnly,
                          },
                        );
                        const composite = cached?.compositeDataUrl ?? assetSummary?.compositeDataUrl;
                        if (composite) resource.src = composite;
                        return (
                          <ImagePreviewButton
                            key={`${entry.id}:img:${index}`}
                            resource={resource}
                            className="user-message-image"
                            ariaLabel={`预览附件图片 ${index + 1}`}
                          />
                        );
                      })}
                    </div>
                  )}
                  {entry.text && <div className="user-bubble">{entry.text}</div>}
                  {!entry.text && !entry.references.length && !entry.images?.length && (
                    <div className="user-bubble">压缩当前上下文</div>
                  )}
                  {entry.references.length > 0 && (
                    <div className="message-references">
                      {entry.references.map((reference) => {
                        const refKey = fileReferenceKey(reference);
                        const displayLabel = formatFileReferenceLabel(reference);
                        return reference.kind === 'image' ? (
                          <button
                            type="button"
                            key={refKey}
                            className="message-reference message-reference-image"
                            aria-label={`预览 ${displayLabel}`}
                            onClick={() => {
                              const matchedAsset = reference.assetId
                                ? sessionImages?.assets.find(item => item.id === reference.assetId)
                                : sessionImages?.assets.find(item => item.metadata.path === reference.path);
                              const cached = getCachedImageAsset({
                                assetId: reference.assetId ?? matchedAsset?.id,
                                lookupKey: matchedAsset?.lookupKey ?? undefined,
                              });
                              const effectiveAssetId = reference.assetId ?? matchedAsset?.id;
                              const effectiveCwd = reference.metadata?.cwd ?? sessionCwd ?? '';
                              const effectiveDeviceId = reference.deviceId ?? reference.metadata?.device.id;
                              const viewerResource: ImageViewerResource = {
                                id: effectiveAssetId ?? `msg-ref:${entry.id}:${reference.path}`,
                                ...(effectiveAssetId ? { assetId: effectiveAssetId } : {}),
                                ...(matchedAsset?.lookupKey ? { lookupKey: matchedAsset.lookupKey } : {}),
                                sessionId: sessionId ?? null,
                                name: reference.path.split('/').at(-1) || reference.path,
                                mimeType: cached?.compositeMimeType ?? reference.mimeType ?? 'image/png',
                                src: cached?.compositeDataUrl ?? matchedAsset?.compositeDataUrl ?? '',
                                baseSrc: cached?.originalDataUrl,
                                annotations: cached?.annotations ?? matchedAsset?.annotations,
                                comments: cached?.comments ?? matchedAsset?.comments,
                                metadata: cached?.metadata ?? matchedAsset?.metadata ?? reference.metadata ?? {
                                  origin: 'mention',
                                  device: defaultLocalDeviceMetadata(),
                                  cwd: sessionCwd ?? null,
                                  worktree: null,
                                  path: reference.path,
                                  sourceUrl: null,
                                },
                                readOnly,
                                load: effectiveAssetId
                                  ? undefined
                                  : async () => {
                                      const loaded = await window.echora.request<WorkspaceFile>(
                                        'GET',
                                        workspaceRequest(sessionId ?? null, effectiveCwd, 'file', {
                                          path: reference.path,
                                          includeMetadata: '1',
                                          ...(reference.worktree ? { worktree: reference.worktree } : {}),
                                        }),
                                        undefined,
                                        effectiveDeviceId,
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
                        ) : (
                          <details
                            key={refKey}
                            className="message-reference"
                            onToggle={(event) => {
                              if (event.currentTarget.open) handleExpand();
                              else handleCollapse();
                            }}
                          >
                            <summary>
                              {reference.kind === 'snippet' ? <Code2 size={12} /> : <FileText size={12} />}
                              <span>{displayLabel}</span>
                            </summary>
                            <pre>{reference.content}</pre>
                          </details>
                        );
                      })}
                    </div>
                  )}
                </article>
              );
            if (entry.kind === 'assistant')
              return (
                <article className="message assistant-message" key={entry.id}>
                  <div className="message-label">
                    <span className="agent-mark">✳</span> Echora{' '}
                    {entry.streaming && <span className="live-dot" />}
                  </div>
                  <AssistantMarkdown
                    text={entry.text}
                    sessionId={sessionId ?? null}
                    workspaceCwd={sessionCwd}
                    onActivateLink={onOpenUrl
                      ? (href) => {
                          if (/^https?:\/\//i.test(href)) {
                            onOpenUrl(href);
                          }
                        }
                      : undefined}
                  />
                </article>
              );
            if (entry.kind === 'tool_group')
              return (
                <ToolGroup
                  key={entry.id}
                  group={entry}
                  onExpand={handleExpand}
                  onCollapse={handleCollapse}
                />
              );
            if (entry.kind === 'plan')
              return <PlanCard key={entry.id} entry={entry} />;
            if (entry.kind === 'interaction')
              return (
                <InteractionCard
                  key={entry.id}
                  entry={entry}
                  sessionId={sessionId}
                  clientId={clientId}
                  readOnly={readOnly}
                  onResponded={onInteractionResponded}
                />
              );
            if (entry.kind === 'notice')
              return (
                <div key={entry.id} className={`event-notice ${entry.error ? 'error' : ''}`}>
                  <CircleAlert size={13} />
                  <span>{entry.text}</span>
                </div>
              );
            return null;
          })}
        </div>
      )}
    </div>
  );
});
