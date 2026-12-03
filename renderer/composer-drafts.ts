import { useCallback, useSyncExternalStore } from 'react';
import { fileReferenceSchema } from '../src/domain.js';
import type { ComposerImage, DraftFileReference, FileReference } from './model.js';

interface DraftContent {
  text: string;
  references: DraftFileReference[];
  images: ComposerImage[];
}
type DraftUpdate = {
  text: string;
  references: DraftFileReference[];
  images?: ComposerImage[];
};
interface ComposerDraft extends DraftContent {
  revision: number;
  pending: boolean;
}
interface DraftSubmission extends DraftContent {
  revision: number;
}

const emptyDraft: ComposerDraft = { text: '', references: [], images: [], revision: 0, pending: false };
const COMPOSER_DRAFTS_STORAGE_KEY = 'echora.composerDrafts.v1';

interface PersistedComposerDraft {
  text: string;
  references: FileReference[];
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultDraftStorage(): DraftStorage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function parsePersistedFileReference(value: unknown): FileReference | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { image: _image, ...rest } = value as Record<string, unknown>;
  const parsed = fileReferenceSchema.safeParse(rest);
  return parsed.success ? parsed.data : null;
}

function stripTransientReferenceFields(reference: DraftFileReference): FileReference {
  const { image: _image, ...rest } = reference;
  return rest;
}

/** Unsent input belongs to its conversation or destination, including while its editor is unmounted. */
export class ComposerDraftStore {
  private readonly drafts = new Map<string, ComposerDraft>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly storage: DraftStorage | null;

  constructor(storage: DraftStorage | null = defaultDraftStorage()) {
    this.storage = storage;
    this.hydrate();
  }

  private hydrate(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value !== 'object' || value === null) continue;
        const entry = value as Record<string, unknown>;
        const text = typeof entry.text === 'string' ? entry.text : '';
        const references = Array.isArray(entry.references)
          ? entry.references
              .map(parsePersistedFileReference)
              .filter((ref): ref is FileReference => ref !== null)
          : [];
        if (text.length > 0 || references.length > 0) {
          this.drafts.set(key, { text, references, images: [], revision: 0, pending: false });
        }
      }
    } catch {
      // Ignore storage read/parse errors so in-memory drafts continue working cleanly.
    }
  }

  private syncStorage(): void {
    if (!this.storage) return;
    try {
      const serialized: Record<string, PersistedComposerDraft> = {};
      for (const [key, draft] of this.drafts.entries()) {
        // Omit image-backed references from sessionStorage (consistent with draft.images)
        // so base64 image payloads cannot exhaust storage quota for text drafts.
        const references = draft.references
          .filter(ref => ref.kind !== 'image' && ref.image === undefined)
          .map(stripTransientReferenceFields);
        if (draft.text.length > 0 || references.length > 0) {
          serialized[key] = { text: draft.text, references };
        }
      }
      if (Object.keys(serialized).length === 0) {
        this.storage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
      } else {
        this.storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(serialized));
      }
    } catch {
      // Ignore quota/security storage errors.
    }
  }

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
    this.syncStorage();
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  update(key: string, change: (draft: DraftContent) => DraftUpdate): void {
    const current = this.get(key);
    const updated = change(current);
    const next: DraftContent = {
      text: updated.text,
      references: updated.references,
      images: updated.images ?? current.images,
    };
    if (
      next.text === current.text
      && next.references === current.references
      && next.images === current.images
    ) return;
    this.publish(key, { ...next, revision: current.revision + 1, pending: current.pending });
  }

  beginSubmission(key: string): DraftSubmission | null {
    const current = this.get(key);
    if (current.pending || (!current.text.trim() && !current.references.length && !current.images.length)) {
      return null;
    }
    this.publish(key, { ...current, pending: true });
    return {
      text: current.text,
      references: [...current.references],
      images: [...current.images],
      revision: current.revision,
    };
  }

  finishSubmission(key: string, submitted: DraftSubmission, succeeded: boolean): void {
    const current = this.get(key);
    // Navigation can remount an editor while its request is pending. A completed
    // send clears only the input it submitted, preserving any newer edits.
    const content = succeeded && current.revision === submitted.revision
      ? { text: '', references: [], images: [] }
      : { text: current.text, references: current.references, images: current.images };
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
  const setReferences = (value: (current: DraftFileReference[]) => DraftFileReference[]) => composerDrafts.update(key, current => ({
    ...current, references: value(current.references),
  }));
  const setImages = (value: (current: ComposerImage[]) => ComposerImage[]) => composerDrafts.update(key, current => ({
    ...current, images: value(current.images),
  }));
  return { ...draft, setText, setReferences, setImages };
}
