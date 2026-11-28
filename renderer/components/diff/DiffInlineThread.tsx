import { useState } from 'react';
import type { GitHubComment } from '../../../desktop/contracts.js';
import { AssistantMarkdown } from '../../AssistantMarkdown';

export interface DiffInlineThreadProps {
  threadId: string | null;
  comments: readonly GitHubComment[];
  isResolved: boolean;
  onReply?(commentId: string, body: string): Promise<void>;
  onToggleResolved?(threadId: string, resolved: boolean): Promise<void>;
}

export function DiffInlineThread({
  threadId,
  comments,
  isResolved,
  onReply,
  onToggleResolved,
}: DiffInlineThreadProps) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (comments.length === 0) return null;
  const replyTargetId = comments[0]!.id;

  async function submitReply() {
    if (!onReply || !replyText.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onReply(replyTargetId, replyText.trim());
      setReplyText('');
      setReplyOpen(false);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleResolved() {
    if (!threadId || !onToggleResolved) return;
    setBusy(true);
    setError(null);
    try {
      await onToggleResolved(threadId, !isResolved);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`udv-inline-thread ${isResolved ? 'is-resolved' : ''}`}>
      <div className="udv-inline-thread-header">
        <span className="udv-inline-thread-badge">
          {isResolved ? '已解决评审线程' : '行内评审'} · {comments.length} 条
        </span>
        <div className="udv-inline-thread-actions">
          {onReply && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setReplyOpen(value => !value)}
            >
              {replyOpen ? '取消回复' : '回复'}
            </button>
          )}
          {threadId && onToggleResolved && (
            <button type="button" disabled={busy} onClick={() => void handleToggleResolved()}>
              {isResolved ? '重新打开' : '标记已解决'}
            </button>
          )}
        </div>
      </div>

      <div className="udv-inline-thread-comments">
        {comments.map(comment => (
          <div key={comment.id} className="udv-inline-comment">
            <div className="udv-inline-comment-meta">
              <strong>{comment.author?.name || comment.author?.login || 'Reviewer'}</strong>
              <span>{new Date(comment.createdAt).toLocaleString()}</span>
            </div>
            <div className="udv-inline-comment-body">
              <AssistantMarkdown text={comment.body} />
            </div>
          </div>
        ))}
      </div>

      {error && (
        <div className="udv-inline-thread-error" role="alert">
          {error}
        </div>
      )}

      {replyOpen && (
        <div className="udv-inline-reply-form">
          <textarea
            rows={2}
            placeholder="输入行内评审回复…"
            value={replyText}
            onChange={event => setReplyText(event.target.value)}
          />
          <div className="udv-inline-reply-actions">
            <button
              type="button"
              disabled={busy || !replyText.trim()}
              onClick={() => void submitReply()}
            >
              发送回复
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
