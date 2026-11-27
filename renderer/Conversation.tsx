import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleAlert, Code2, FileText, Image as ImageIcon, LoaderCircle, Sparkles } from 'lucide-react';
import type { ImageAssetSummary, SessionImagesSnapshot } from '../desktop/contracts.js';
import type { WorkspaceFile } from '../src/workspace.js';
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
  type ToolEntry,
  type ToolGroupBlock,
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
  onExpand,
  onCollapse,
}: {
  tool: ToolEntry;
  onExpand: () => void;
  onCollapse: () => void;
}) {
  const description = describeTool(tool);
  const file = tool.name === 'read' || tool.name === 'write' || tool.name === 'edit';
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
          group.tools.map((tool) => (
            <ToolItem key={tool.id} tool={tool} onExpand={onExpand} onCollapse={onCollapse} />
          ))}
      </div>
      {summary.duration && <div className="tool-group-duration">用时 {summary.duration}</div>}
    </section>
  );
}

export const Conversation = memo(function Conversation({
  entries,
  loading,
  runningTaskId,
  sessionId,
  sessionCwd,
  readOnly = false,
  label = '主会话',
  onOpenUrl,
}: {
  entries: TranscriptEntry[];
  loading: boolean;
  runningTaskId: string | null;
  sessionId?: string;
  sessionCwd?: string;
  readOnly?: boolean;
  label?: string;
  onOpenUrl?(url: string): void;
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
    if (!sessionId || typeof window === 'undefined' || !window.echora) {
      setSessionImages(null);
      return;
    }
    let cancelled = false;
    void window.echora.request<SessionImagesSnapshot>(
      'GET',
      `/sessions/${encodeURIComponent(sessionId)}/images`,
    ).then((snapshot) => {
      if (!cancelled) setSessionImages(snapshot);
    }).catch(() => undefined);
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
                        if (cached?.compositeDataUrl || assetSummary?.compositeDataUrl) {
                          resource.src = cached?.compositeDataUrl ?? assetSummary!.compositeDataUrl!;
                        }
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
            return (
              <div key={entry.id} className={`event-notice ${entry.error ? 'error' : ''}`}>
                <CircleAlert size={13} />
                <span>{entry.text}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
