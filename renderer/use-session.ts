import { useEffect, useRef, useState } from 'react';
import type { StreamStatus } from '../desktop/contracts.js';
import type { TaskSummary } from '../src/domain.js';
import { ConversationProjector, updatesConversationList, type ConversationView } from '../src/conversation.js';

interface SessionFeed extends ConversationView {
  id: string | null;
  loading: boolean;
  error: string | null;
  status: StreamStatus | null;
  lastListUpdateId: number | null;
  lastGitHubUpdateId: number | null;
}

interface CachedConversation {
  projector: ConversationProjector;
  cursor: number;
  lastListUpdateId: number | null;
  lastGitHubUpdateId: number | null;
}

const emptyFeed: SessionFeed = {
  id: null, entries: [], tasks: [], loading: false, error: null, status: null, lastListUpdateId: null, lastGitHubUpdateId: null,
};
const recentSessionLimit = 5;

export function isDisconnected(feed: Pick<SessionFeed, 'error' | 'loading' | 'status'>): boolean {
  return Boolean(feed.error) || (!feed.loading && feed.status?.state === 'disconnected');
}

export function streamErrorMessage(feed: Pick<SessionFeed, 'error' | 'status'>): string {
  return feed.error ?? (feed.status?.state === 'disconnected' ? feed.status.error : '');
}

export function runningTaskId(tasks: ReadonlyArray<Pick<TaskSummary, 'id' | 'status'>>): string | null {
  return tasks.find(task => task.status === 'running')?.id ?? null;
}

export function useSession(sessionId: string | null) {
  const cache = useRef(new Map<string, CachedConversation>());
  const [retry, setRetry] = useState<{ id: string; attempt: number } | null>(null);
  const [feed, setFeed] = useState(emptyFeed);
  const attempt = retry?.id === sessionId ? retry.attempt : 0;

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    const cached = cache.current.get(sessionId);
    setFeed({
      ...emptyFeed, id: sessionId, loading: !cached,
      ...cached?.projector.view(),
      lastListUpdateId: cached?.lastListUpdateId ?? null,
      lastGitHubUpdateId: cached?.lastGitHubUpdateId ?? null,
    });

    async function connect(id: string) {
      let conversation = cached;
      if (!conversation) {
        if (attempt) await window.echora.bootstrap();
        if (disposed) return;
        const history = await window.echora.loadConversation(id);
        if (disposed) return;
        conversation = {
          projector: new ConversationProjector(history),
          cursor: history.cursor,
          lastListUpdateId: history.lastListUpdateId,
          lastGitHubUpdateId: null,
        };
        setFeed({
          ...emptyFeed,
          id,
          entries: history.entries,
          tasks: history.tasks,
          lastListUpdateId: history.lastListUpdateId,
          lastGitHubUpdateId: null,
        });
      }

      cache.current.delete(id);
      cache.current.set(id, conversation);
      if (cache.current.size > recentSessionLimit) cache.current.delete(cache.current.keys().next().value!);

      const openConversation = conversation;
      unsubscribe = window.echora.subscribe(id, openConversation.cursor, (event) => {
        if (disposed || event.id <= openConversation.cursor) return;
        try {
          const changed = openConversation.projector.apply(event);
          openConversation.cursor = event.id;
          const listChanged = updatesConversationList(event);
          const githubChanged = event.type === 'session.github_updated';
          if (listChanged) openConversation.lastListUpdateId = event.id;
          if (githubChanged) openConversation.lastGitHubUpdateId = event.id;
          if (!changed && !listChanged && !githubChanged) return;
          const view = changed ? openConversation.projector.view() : {};
          const { lastListUpdateId, lastGitHubUpdateId } = openConversation;
          setFeed(current => current.id === id ? { ...current, ...view, lastListUpdateId, lastGitHubUpdateId } : current);
        } catch (error) {
          cache.current.delete(id);
          unsubscribe?.();
          setFeed(current => current.id === id ? { ...current, error: `会话事件格式错误：${String(error)}` } : current);
        }
      }, status => {
        if (!disposed) setFeed(current => current.id === id ? { ...current, status } : current);
      });
    }

    void connect(sessionId).catch(error => {
      if (!disposed) setFeed(current => current.id === sessionId ? { ...current, loading: false, error: String(error) } : current);
    });

    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [sessionId, attempt]);

  const active = feed.id === sessionId ? feed : { ...emptyFeed, loading: sessionId !== null };
  return {
    ...active,
    reconnect: () => {
      if (!sessionId) return;
      cache.current.delete(sessionId);
      setRetry(current => ({ id: sessionId, attempt: (current?.attempt ?? 0) + 1 }));
    },
  };
}
