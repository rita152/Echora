import { useCallback, useSyncExternalStore } from 'react';
import type { FileReference } from './model.js';

interface DraftContent {
  text: string;
  references: FileReference[];
}
interface ComposerDraft extends DraftContent {
  revision: number;
  pending: boolean;
}
export interface DraftSubmission extends DraftContent {
  revision: number;
}

const emptyDraft: ComposerDraft = { text: '', references: [], revision: 0, pending: false };

/** Unsent input belongs to its conversation or destination, including while its editor is unmounted. */
export class ComposerDraftStore {
  private readonly drafts = new Map<string, ComposerDraft>();
  private readonly listeners = new Map<string, Set<() => void>>();

  get(key: string): ComposerDraft {
    return this.drafts.get(key) ?? emptyDraft;
  }

  subscribe(key: string, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(key);
    };
  }

  private publish(key: string, draft: ComposerDraft): void {
    this.drafts.set(key, draft);
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  update(key: string, change: (draft: DraftContent) => DraftContent): void {
    const current = this.get(key);
    const next = change(current);
    if (next.text === current.text && next.references === current.references) return;
    this.publish(key, { ...next, revision: current.revision + 1, pending: current.pending });
  }

  beginSubmission(key: string): DraftSubmission | null {
    const current = this.get(key);
    if (current.pending || (!current.text.trim() && !current.references.length)) return null;
    this.publish(key, { ...current, pending: true });
    return { text: current.text, references: [...current.references], revision: current.revision };
  }

  finishSubmission(key: string, submitted: DraftSubmission, succeeded: boolean): void {
    const current = this.get(key);
    // Navigation can remount an editor while its request is pending. A completed
    // send clears only the input it submitted, preserving any newer edits.
    const content = succeeded && current.revision === submitted.revision
      ? { text: '', references: [] }
      : { text: current.text, references: current.references };
    this.publish(key, { ...content, revision: current.revision + 1, pending: false });
  }
}

export const composerDrafts = new ComposerDraftStore();

export function useComposerDraft(key: string) {
  const subscribe = useCallback((listener: () => void) => composerDrafts.subscribe(key, listener), [key]);
  const read = useCallback(() => composerDrafts.get(key), [key]);
  const draft = useSyncExternalStore(subscribe, read);
  const setText = (value: string | ((current: string) => string)) => composerDrafts.update(key, current => ({
    ...current, text: typeof value === 'function' ? value(current.text) : value,
  }));
  const setReferences = (value: (current: FileReference[]) => FileReference[]) => composerDrafts.update(key, current => ({
    ...current, references: value(current.references),
  }));
  return { ...draft, setText, setReferences };
}
