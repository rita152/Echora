import assert from 'node:assert/strict';
import test from 'node:test';
import { changedFiles } from '../renderer/workspace-diff.js';

test('changed file headers support spaces, deletions, renames, and binary diffs', () => {
  const patch = [
    'diff --git a/docs/user guide.md b/docs/user guide.md',
    '--- a/docs/user guide.md\t',
    '+++ b/docs/user guide.md\t',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/deleted name.txt b/deleted name.txt',
    '--- a/deleted name.txt\t',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-gone',
    'diff --git "a/files/图像\\t旧.png" "b/files/图像\\t旧.png"',
    'Binary files "a/files/图像\\t旧.png" and "b/files/图像\\t旧.png" differ',
    'diff --git a/rename old.txt "b/new\\tname.txt"',
    'similarity index 100%',
    'rename from rename old.txt',
    'rename to "new\\tname.txt"',
  ].join('\n');

  assert.deepEqual(changedFiles(patch).map(file => file.path), [
    'docs/user guide.md',
    'deleted name.txt',
    'files/图像\t旧.png',
    'new\tname.txt',
  ]);
});

test('diff rendering keeps content that begins with file-header markers', () => {
  const patch = [
    'diff --git a/note.txt b/note.txt',
    '--- a/note.txt',
    '+++ b/note.txt',
    '@@ -1,2 +1,2 @@',
    '--- this is deleted content',
    '+++ this is added content',
    ' context',
  ].join('\n');
  const file = changedFiles(patch)[0];
  assert.deepEqual(file?.lines, [
    '@@ -1,2 +1,2 @@',
    '--- this is deleted content',
    '+++ this is added content',
    ' context',
  ]);
  assert.equal(file?.additions, 1);
  assert.equal(file?.deletions, 1);
});
