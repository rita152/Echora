import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComposerDraftStore } from '../renderer/composer-drafts.js';
import { decodePromptWithReferences, promptRequest } from '../renderer/model.js';

test('conversation and project destination drafts retain independent text and file references', () => {
  const drafts = new ComposerDraftStore();
  const reference = { path: 'src/main.ts', content: 'export const value = 1;' };
  drafts.update('project-a', () => ({ text: 'Review this file', references: [reference] }));
  drafts.update('session-b', () => ({ text: 'A separate question', references: [] }));
  assert.equal(drafts.get('project-a').text, 'Review this file');
  assert.deepEqual(drafts.get('project-a').references, [reference]);
  assert.equal(drafts.get('session-b').text, 'A separate question');
  assert.equal(drafts.get('project-c').text, '');
});

test('a successful send clears its submitted input while a failed send retains it', () => {
  const drafts = new ComposerDraftStore();
  const reference = { path: 'notes.txt', content: 'Keep this reference on failure.' };
  drafts.update('chat', () => ({ text: 'Send me', references: [reference] }));
  const failed = drafts.beginSubmission('chat')!;
  assert.equal(drafts.beginSubmission('chat'), null);
  drafts.finishSubmission('chat', failed, false);
  assert.equal(drafts.get('chat').pending, false);
  assert.equal(drafts.get('chat').text, 'Send me');
  assert.deepEqual(drafts.get('chat').references, [reference]);
  const successful = drafts.beginSubmission('chat')!;
  drafts.finishSubmission('chat', successful, true);
  assert.equal(drafts.get('chat').text, '');
  assert.deepEqual(drafts.get('chat').references, []);
  assert.equal(drafts.get('chat').pending, false);
});

test('completion after navigation preserves newer edits and never clears a different draft', () => {
  const drafts = new ComposerDraftStore();
  drafts.update('first', () => ({ text: 'Original message', references: [] }));
  const submitted = drafts.beginSubmission('first')!;
  drafts.update('second', () => ({ text: 'Another conversation', references: [] }));
  drafts.update('first', () => ({ text: 'Next message', references: [{ path: 'next.txt', content: 'New attachment' }] }));
  drafts.finishSubmission('first', submitted, true);
  assert.equal(drafts.get('first').text, 'Next message');
  assert.equal(drafts.get('first').references[0]?.path, 'next.txt');
  assert.equal(drafts.get('second').text, 'Another conversation');
});

test('remounting subscribers observes a pending send and its later completion', () => {
  const drafts = new ComposerDraftStore();
  drafts.update('chat', () => ({ text: 'Pending message', references: [] }));
  const submitted = drafts.beginSubmission('chat')!;
  assert.equal(drafts.get('chat').pending, true);
  assert.equal(drafts.beginSubmission('chat'), null);
  let notifications = 0;
  const unsubscribe = drafts.subscribe('chat', () => notifications++);
  drafts.finishSubmission('chat', submitted, true);
  assert.equal(notifications, 1);
  assert.equal(drafts.get('chat').pending, false);
  unsubscribe();
  drafts.update('chat', () => ({ text: 'No mounted editor', references: [] }));
  assert.equal(notifications, 1);
});

test('image-only drafts can submit, retain images on failure, and clear them on success', () => {
  const drafts = new ComposerDraftStore();
  const image = {
    id: 'img-1',
    name: 'mockup.png',
    mimeType: 'image/png' as const,
    data: 'iVBORw0KGgo=',
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  };
  drafts.update('home', () => ({ text: '', references: [], images: [image] }));
  const failed = drafts.beginSubmission('home')!;
  assert.deepEqual(failed.images, [image]);
  drafts.finishSubmission('home', failed, false);
  assert.deepEqual(drafts.get('home').images, [image]);
  const succeeded = drafts.beginSubmission('home')!;
  drafts.finishSubmission('home', succeeded, true);
  assert.deepEqual(drafts.get('home').images, []);
});

test('draft text and references persist across ComposerDraftStore re-instantiation when sessionStorage is available', () => {
  const backing = new Map<string, string>();
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
    removeItem: (key: string) => { backing.delete(key); },
  };
  const first = new ComposerDraftStore(storage);
  const reference = { path: 'src/app.ts', content: 'console.log(1);' };
  first.update('session-1', () => ({ text: 'Unsent draft for Codex A', references: [reference] }));
  first.update('session-2', () => ({ text: 'Will be cleared', references: [] }));
  const submitted = first.beginSubmission('session-2')!;
  first.finishSubmission('session-2', submitted, true);

  const reloaded = new ComposerDraftStore(storage);
  assert.equal(reloaded.get('session-1').text, 'Unsent draft for Codex A');
  assert.deepEqual(reloaded.get('session-1').references, [reference]);
  assert.equal(reloaded.get('session-1').pending, false);
  assert.equal(reloaded.get('session-2').text, '');
});

test('hydrate drops malformed file references so prompt submission and decoding succeed', () => {
  const backing = new Map<string, string>();
  backing.set(
    'echora.composerDrafts.v1',
    JSON.stringify({
      s1: {
        text: 'hello',
        references: [
          { path: 'missing-content.ts' },
          { path: '' },
          { path: 'bad-kind.ts', content: 'x', kind: 'bogus' },
          { path: 'valid.ts', content: 'export const ok = true;' },
        ],
      },
    }),
  );
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
    removeItem: (key: string) => { backing.delete(key); },
  };
  const drafts = new ComposerDraftStore(storage);
  const draft = drafts.get('s1');
  assert.deepEqual(draft.references, [{ path: 'valid.ts', content: 'export const ok = true;' }]);

  const req = promptRequest(draft.text, draft.references, draft.images);
  const decoded = decodePromptWithReferences(req.text);
  assert.equal(decoded.text, 'hello');
  assert.deepEqual(decoded.references, [{ path: 'valid.ts', content: 'export const ok = true;' }]);
});

test('syncStorage omits image-backed DraftFileReference entries and writes zero base64 blobs to sessionStorage', () => {
  const backing = new Map<string, string>();
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
    removeItem: (key: string) => { backing.delete(key); },
  };
  const drafts = new ComposerDraftStore(storage);
  const base64Blob = 'B'.repeat(50_000);
  const imageRef = {
    path: 'screenshot.png',
    content: '[图片引用: screenshot.png]',
    kind: 'image' as const,
    mimeType: 'image/png' as const,
    image: {
      id: 'img-ref-1',
      name: 'screenshot.png',
      mimeType: 'image/png' as const,
      data: base64Blob,
      dataUrl: `data:image/png;base64,${base64Blob}`,
    },
  };
  const textRef = { path: 'src/index.ts', content: 'export {};' };

  drafts.update('s-img-ref', () => ({
    text: 'look at this',
    references: [imageRef, textRef],
  }));

  const raw = backing.get('echora.composerDrafts.v1');
  assert.ok(raw);
  assert.equal(raw.includes(base64Blob), false);
  assert.equal(raw.includes('dataUrl'), false);

  const parsed = JSON.parse(raw) as Record<string, { text: string; references: Array<{ path: string }> }>;
  assert.equal(parsed['s-img-ref']?.text, 'look at this');
  assert.deepEqual(parsed['s-img-ref']?.references, [textRef]);

  // Image-only reference with empty text should not write an empty entry to storage
  drafts.update('s-img-ref', () => ({
    text: '',
    references: [imageRef],
  }));
  assert.equal(backing.has('echora.composerDrafts.v1'), false);
});
