import { useState } from 'react';
import type { BoardItemSnapshot, SessionRecord } from '../../../desktop/contracts.js';
import { Icon } from '../../Icon.js';

export function BoardSideChat({
  item,
  clientId,
  onOpenSession,
  onOpenChatDraft,
  onRefreshBoard,
  onNotify,
}: {
  item: BoardItemSnapshot;
  clientId: string;
  onOpenSession(sessionId: string): void;
  onOpenChatDraft?(draft: { projectId: string | null; title: string; text: string; images: [] }): Promise<void>;
  onRefreshBoard(): Promise<void>;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [sideSessionId, setSideSessionId] = useState<string | null>(null);

  async function sendInstruction(asSideChat: boolean) {
    const trimmed = message.trim();
    if (!trimmed) return;
    setSending(true);
    try {
      if (item.sessionId && !asSideChat) {
        await window.echora.request(
          'POST',
          `/sessions/${encodeURIComponent(item.sessionId)}/prompts`,
          { clientId, text: trimmed },
        );
        setMessage('');
        onNotify('已向任务主会话追加指令。');
        await onRefreshBoard();
        return;
      }

      if (asSideChat && item.sessionId) {
        let targetSideId = sideSessionId;
        if (!targetSideId) {
          const created = await window.echora.request<SessionRecord>('POST', '/sessions', {
            cwd: item.worktree?.path ?? item.session?.cwd ?? '',
            title: `旁路讨论 · ${item.title.slice(0, 40)}`,
            kind: 'side_chat',
            parentSessionId: item.sessionId,
            projectId: item.projectId,
            worktreeId: item.worktreeId,
          });
          targetSideId = created.id;
          setSideSessionId(targetSideId);
        }
        await window.echora.request(
          'POST',
          `/sessions/${encodeURIComponent(targetSideId)}/prompts`,
          { clientId, text: trimmed },
        );
        setMessage('');
        onNotify('已发送旁路讨论，点击右侧可转入完整对话。');
        return;
      }

      if (onOpenChatDraft) {
        await onOpenChatDraft({
          projectId: item.projectId,
          title: item.title,
          text: trimmed,
          images: [],
        });
        setMessage('');
      }
    } catch (cause) {
      onNotify(String(cause), 'error');
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="board-side-chat">
      <div className="board-side-chat-header">
        <button
          type="button"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 4px' }}
          onClick={() => setExpanded(v => !v)}
        >
          <Icon name="side-chat" size={14} />
          <span>{item.sessionId ? '快速追问 / 旁路讨论' : '发起对话探讨'}</span>
          <Icon name="chevron-down" size={11} />
        </button>
        {sideSessionId || item.sessionId ? (
          <button
            type="button"
            className="board-secondary-btn"
            style={{ height: 24, fontSize: 11 }}
            onClick={() => onOpenSession(sideSessionId ?? item.sessionId!)}
          >
            转入完整对话
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div className="board-side-chat-body">
          <textarea
            rows={2}
            placeholder={item.sessionId ? '输入补充指令、代码审查意见或旁路提问…' : '输入指令内容，或转入对话草稿…'}
            value={message}
            onChange={e => setMessage(e.target.value)}
            onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && message.trim()) {
                e.preventDefault();
                void sendInstruction(false);
              }
            }}
            style={{ width: '100%', padding: 8, borderRadius: 8, border: '1px solid var(--board-border)', background: 'var(--ref-surface)', color: 'var(--board-text)', fontSize: 12, resize: 'vertical' }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            {item.sessionId ? (
              <button
                type="button"
                className="board-secondary-btn"
                disabled={sending || !message.trim()}
                onClick={() => void sendInstruction(true)}
              >
                旁路探讨
              </button>
            ) : null}
            <button
              type="button"
              className="board-primary-btn"
              disabled={sending || !message.trim()}
              onClick={() => void sendInstruction(false)}
            >
              {sending ? '发送中…' : item.sessionId ? '发送到主会话' : '带入对话草稿'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
