import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  checkoutProjectBranch,
  projectBranchContext,
  projectRepository,
  projectRepositoryPathSchema,
} from '../desktop/project-repository.js';

const run = promisify(execFile);

test('project repository cards use origin owner/repository or the repository folder, including nested sources', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-repository-')));
  try {
    assert.equal(await projectRepository(root), null);
    await run('git', ['init', '--quiet', root]);
    assert.deepEqual(await projectRepository(root), { label: basename(root), rootPath: root });
    const nested = join(root, 'source'); await mkdir(nested);
    await run('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/rita152/Echora.git']);
    assert.deepEqual(await projectRepository(nested), { label: 'rita152/Echora', rootPath: root });
    await run('git', ['-C', root, 'remote', 'set-url', 'origin', 'git@github.com:team/Workspace.git']);
    assert.deepEqual(await projectRepository(root), { label: 'team/Workspace', rootPath: root });
    await assert.rejects(projectRepository(join(root, 'missing')), /cannot change/);
    assert.throws(() => projectRepositoryPathSchema.parse('relative/project'), /项目目录必须是绝对路径/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project branch context reports the checked-out branch, local branches, and dirty files', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-branches-')));
  try {
    assert.equal(await projectBranchContext(root), null);
    await run('git', ['init', '--quiet', root]);
    await writeFile(join(root, 'README.md'), '# Project\n');
    await run('git', ['-C', root, 'add', '.']);
    await run('git', ['-C', root, '-c', 'user.name=Echora test', '-c',
      'user.email=echora@example.test', 'commit', '--quiet', '-m', 'initial']);
    const mainBranch = (await run('git', ['-C', root, 'branch', '--show-current'])).stdout.trim();
    await run('git', ['-C', root, 'checkout', '-q', '-b', 'feature']);
    await run('git', ['-C', root, 'checkout', '-q', mainBranch]);
    await writeFile(join(root, 'untracked.txt'), 'dirty\n');

    const context = await projectBranchContext(root);
    assert.ok(context);
    assert.equal(context.currentBranch, mainBranch);
    assert.deepEqual(context.branches, [mainBranch, 'feature']);
    assert.equal(context.dirtyFileCount, 1);
    const checkedOut = await checkoutProjectBranch(root, 'feature', false);
    assert.equal(checkedOut.currentBranch, 'feature');
    const created = await checkoutProjectBranch(root, 'codex/test-branch', true);
    assert.equal(created.currentBranch, 'codex/test-branch');
  } finally { await rm(root, { recursive: true, force: true }); }
});
