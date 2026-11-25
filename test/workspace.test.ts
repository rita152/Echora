import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { HttpError } from '../src/errors.js';
import {
  assertDeviceDirectoryAccess,
  resolveWorkspaceWorktreeMetadata,
  workspaceDiff,
  workspaceFile,
  workspaceFileWithMetadata,
  workspaceSave,
  workspaceSearch,
  workspaceSummary,
  workspaceTree,
  type ServerDevicePolicy,
} from '../src/workspace.js';

const run = promisify(execFile);

async function fixture(t: TestContext): Promise<{ root: string; cwd: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-workspace-')));
  const cwd = join(root, 'project');
  await mkdir(cwd);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, cwd };
}

function status(code: number): (error: unknown) => boolean {
  return error => error instanceof HttpError && error.statusCode === code;
}

test('reads UTF-8 and supported images while refusing traversal, escaped symlinks and binary data', async t => {
  const { root, cwd } = await fixture(t);
  await writeFile(join(cwd, 'hello.txt'), '你好，Echora\n');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await writeFile(join(cwd, 'preview.PNG'), png);
  const largeImage = Buffer.alloc(3 * 1024 * 1024, 0x5a);
  await writeFile(join(cwd, 'large.png'), largeImage);
  await writeFile(join(root, 'secret.txt'), 'outside');
  await symlink(join(root, 'secret.txt'), join(cwd, 'escaped.txt'));
  await writeFile(join(cwd, 'binary.dat'), Buffer.from([0, 1, 2]));
  await writeFile(join(cwd, 'latin.dat'), Buffer.from([0xff, 0xfe]));
  await writeFile(join(cwd, 'huge.txt'), Buffer.alloc(2 * 1024 * 1024 + 1));

  assert.deepEqual(await workspaceFile(cwd, './hello.txt'), {
    path: 'hello.txt', kind: 'text', content: '你好，Echora\n',
  });
  assert.deepEqual(await workspaceFile(cwd, 'preview.PNG'), { path: 'preview.PNG', kind: 'image', mimeType: 'image/png', data: png.toString('base64') });
  assert.deepEqual(await workspaceFile(cwd, 'large.png'), {
    path: 'large.png', kind: 'image', mimeType: 'image/png', data: largeImage.toString('base64'),
  });
  await assert.rejects(workspaceFile(cwd, '../secret.txt'), status(403));
  await assert.rejects(workspaceFile(cwd, join(root, 'secret.txt')), status(400));
  await assert.rejects(workspaceFile(cwd, 'escaped.txt'), status(403));
  await assert.rejects(workspaceFile(cwd, 'binary.dat'), status(415));
  await assert.rejects(workspaceFile(cwd, 'latin.dat'), status(415));
  await assert.rejects(workspaceFile(cwd, 'huge.txt'), status(413));
  await assert.rejects(workspaceFile(cwd, ''), status(400));
  await assert.rejects(workspaceFile(cwd, 'missing.txt'), status(404));
});

test('lists directories first and searches relative paths without traversing dependencies or symlinks', async t => {
  const { root, cwd } = await fixture(t);
  for (const directory of ['src', 'node_modules', '.git', 'dist']) await mkdir(join(cwd, directory));
  await writeFile(join(cwd, 'README.md'), 'readme');
  await writeFile(join(cwd, 'src', 'button.ts'), 'export const button = 1;');
  await writeFile(join(cwd, 'node_modules', 'hidden.ts'), 'hidden');
  await symlink(root, join(cwd, 'loop'));
  assert.deepEqual(await workspaceTree(cwd, ''), {
    path: '', entries: [
      { name: '.git', path: '.git', kind: 'directory' },
      { name: 'dist', path: 'dist', kind: 'directory' },
      { name: 'node_modules', path: 'node_modules', kind: 'directory' },
      { name: 'src', path: 'src', kind: 'directory' },
      { name: 'README.md', path: 'README.md', kind: 'file' },
    ],
  });
  assert.deepEqual(await workspaceSearch(cwd, 'BUTTON'), [{ path: 'src/button.ts', kind: 'file' }]);
  assert.deepEqual(await workspaceSearch(cwd, 'hidden'), []);
  assert.equal((await workspaceTree(cwd, 'src')).entries[0]?.path, 'src/button.ts');
  await assert.rejects(workspaceTree(cwd, 'README.md'), status(400));
});

test('caps search results at 50 paths', async t => {
  const { cwd } = await fixture(t);
  await Promise.all(Array.from({ length: 75 }, (_, index) => writeFile(join(cwd, `file-${index}.txt`), 'x')));
  assert.equal((await workspaceSearch(cwd, 'file')).length, 50);
});

test('summarizes workspace files without traversing dependencies or symlinks', async t => {
  const { root, cwd } = await fixture(t);
  for (const directory of ['src', 'src/nested', 'node_modules', '.git', 'dist']) await mkdir(join(cwd, directory), { recursive: true });
  await writeFile(join(cwd, 'README.md'), 'readme');
  await writeFile(join(cwd, 'src', 'button.ts'), 'button');
  await writeFile(join(cwd, 'src', 'nested', 'deep.ts'), 'deep');
  await writeFile(join(cwd, 'node_modules', 'hidden.ts'), 'hidden');
  await symlink(root, join(cwd, 'loop'));
  assert.deepEqual(await workspaceSummary(cwd), { files: 3, directories: 2, truncated: false });
});

test('file search matches ordered characters in names and relative directories', async t => {
  const { cwd } = await fixture(t);
  await mkdir(join(cwd, 'renderer'));
  await writeFile(join(cwd, 'renderer', 'SidebarProjects.tsx'), 'sidebar');
  await writeFile(join(cwd, 'renderer', 'Composer.tsx'), 'composer');
  assert.deepEqual(await workspaceSearch(cwd, 'SBPR'), [{ path: 'renderer/SidebarProjects.tsx', kind: 'file' }]);
  assert.deepEqual(await workspaceSearch(cwd, 'rnd/sbr'), [{ path: 'renderer/SidebarProjects.tsx', kind: 'file' }]);
  assert.deepEqual(await workspaceSearch(cwd, 'rbdais'), []);
});

test('diff shows staged and unstaged tracked changes under the selected directory', async t => {
  const { cwd } = await fixture(t);
  await run('git', ['init', cwd]);
  await assert.rejects(workspaceDiff(cwd), status(400));
  await mkdir(join(cwd, 'src'));
  await writeFile(join(cwd, 'src', 'tracked.txt'), 'original\n');
  await writeFile(join(cwd, 'outside.txt'), 'outside\n');
  await run('git', ['-C', cwd, 'add', '.']);
  await run('git', ['-C', cwd, '-c', 'user.name=Echora Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial']);
  await run('git', ['-C', cwd, 'config', 'color.ui', 'always']);
  await run('git', ['-C', cwd, 'config', 'diff.noprefix', 'true']);
  await run('git', ['-C', cwd, 'config', 'diff.mnemonicPrefix', 'true']);
  await writeFile(join(cwd, 'src', 'tracked.txt'), 'staged\n');
  await run('git', ['-C', cwd, 'add', 'src/tracked.txt']);
  await writeFile(join(cwd, 'src', 'tracked.txt'), 'unstaged\n');
  await writeFile(join(cwd, 'outside.txt'), 'changed outside\n');
  const { diff } = await workspaceDiff(join(cwd, 'src'));
  assert.match(diff, /\-original/);
  assert.match(diff, /\+unstaged/);
  assert.ok(!diff.includes('outside.txt'));
  assert.match(diff, /^--- a\/tracked\.txt/m);
  assert.match(diff, /^\+\+\+ b\/tracked\.txt/m);
  assert.ok(!diff.includes('\x1b['));
  const { root } = await fixture(t);
  await assert.rejects(workspaceDiff(root), status(400));
});


test('editing checks the disk baseline, persists UTF-8, and refuses images or escaped paths', async t => {
  const { root, cwd } = await fixture(t);
  await writeFile(join(cwd, 'edit.txt'), 'before');
  assert.deepEqual(await workspaceSave(cwd, 'edit.txt', '你好', 'before'), {
    kind: 'text', path: 'edit.txt', content: '你好',
  });
  assert.equal((await workspaceFile(cwd, 'edit.txt') as { content: string }).content, '你好');
  await writeFile(join(cwd, 'edit.txt'), 'external change');
  await assert.rejects(workspaceSave(cwd, 'edit.txt', 'overwrite', '你好'), status(409));
  assert.equal((await workspaceFile(cwd, 'edit.txt') as { content: string }).content, 'external change');
  await writeFile(join(cwd, 'image.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  await assert.rejects(workspaceSave(cwd, 'image.png', 'text', ''), status(415));
  await writeFile(join(root, 'outside.txt'), 'outside');
  await symlink(join(root, 'outside.txt'), join(cwd, 'escape.txt'));
  await assert.rejects(workspaceSave(cwd, 'escape.txt', 'changed', 'outside'), status(403));
});

test('preserves CRLF and a UTF-8 BOM in the exact workspace edit baseline', async t => {
  const { cwd } = await fixture(t);
  await writeFile(join(cwd, 'windows.txt'), Buffer.from('\ufefffirst\r\nsecond\r\n', 'utf8'));
  const opened = await workspaceFile(cwd, 'windows.txt');
  assert.deepEqual(opened, {
    path: 'windows.txt', kind: 'text', content: '\ufefffirst\r\nsecond\r\n',
  });
  await workspaceSave(cwd, 'windows.txt', '\ufefffirst\r\nsecond\r\nthird\r\n', opened.content);
  assert.equal(await readFile(join(cwd, 'windows.txt'), 'utf8'), '\ufefffirst\r\nsecond\r\nthird\r\n');
  await writeFile(join(cwd, 'windows.txt'), 'first\nsecond\nthird\n');
  await assert.rejects(workspaceSave(cwd, 'windows.txt', 'next', '\ufefffirst\r\nsecond\r\nthird\r\n'), status(409));
});

test('serializes concurrent saves and returns a conflict for the stale editor', async t => {
  const { cwd } = await fixture(t);
  await writeFile(join(cwd, 'race.txt'), 'base');
  const results = await Promise.allSettled([
    workspaceSave(cwd, 'race.txt', 'first', 'base'),
    workspaceSave(cwd, 'race.txt', 'second', 'base'),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(rejected?.status === 'rejected' && status(409)(rejected.reason));
  assert.match((await workspaceFile(cwd, 'race.txt') as { content: string }).content, /^(first|second)$/);
});

test('saves files whose basename is near NAME_MAX', async t => {
  const { cwd } = await fixture(t);
  const path = `${'a'.repeat(240)}.txt`;
  await writeFile(join(cwd, path), 'before');
  assert.equal((await workspaceSave(cwd, path, 'after', 'before')).content, 'after');
  assert.equal((await workspaceFile(cwd, path) as { content: string }).content, 'after');
});

test('resolves worktree metadata, enforces device root policy, and attaches image metadata when requested', async t => {
  const { root, cwd } = await fixture(t);
  await run('git', ['init', '-b', 'main'], { cwd });
  await run('git', ['config', 'user.email', 'test@echora.local'], { cwd });
  await run('git', ['config', 'user.name', 'Test'], { cwd });
  await mkdir(join(cwd, 'assets'));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await writeFile(join(cwd, 'assets/ui.png'), png);
  await run('git', ['add', 'assets/ui.png'], { cwd });
  await run('git', ['commit', '-m', 'init'], { cwd });

  const worktreeDir = join(root, 'wt-feature');
  await run('git', ['worktree', 'add', '-b', 'feat/image-meta', worktreeDir], { cwd });

  const mainMeta = await resolveWorkspaceWorktreeMetadata(cwd);
  assert.deepEqual(mainMeta, {
    isWorktree: false,
    rootPath: cwd,
    mainRepositoryPath: cwd,
    branch: 'main',
  });

  const wtMeta = await resolveWorkspaceWorktreeMetadata(worktreeDir);
  assert.deepEqual(wtMeta, {
    isWorktree: true,
    rootPath: worktreeDir,
    mainRepositoryPath: cwd,
    branch: 'feat/image-meta',
  });

  const device: ServerDevicePolicy = {
    id: 'device-1',
    name: 'Workstation',
    platform: 'darwin',
    mode: 'device',
    allowedRoots: [worktreeDir],
  };
  await assert.rejects(assertDeviceDirectoryAccess(worktreeDir, device, 'other-device'), status(403));
  await assert.rejects(assertDeviceDirectoryAccess(cwd, device, 'device-1'), status(403));
  assert.equal(await assertDeviceDirectoryAccess(worktreeDir, device, 'device-1'), worktreeDir);

  const plain = await workspaceFile(worktreeDir, 'assets/ui.png');
  assert.equal('metadata' in plain, false);

  const enriched = await workspaceFileWithMetadata(worktreeDir, 'assets/ui.png', device, 'mention');
  assert.equal(enriched.kind, 'image');
  assert.deepEqual(enriched.metadata, {
    origin: 'mention',
    device: { id: 'device-1', name: 'Workstation', platform: 'darwin', mode: 'device' },
    cwd: worktreeDir,
    worktree: wtMeta,
    path: 'assets/ui.png',
    sourceUrl: null,
  });
});
