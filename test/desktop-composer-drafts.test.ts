import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComposerDraftStore } from '../renderer/composer-drafts.js';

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
