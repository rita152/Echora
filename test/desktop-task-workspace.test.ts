import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { prepareTaskWorkspace } from '../desktop/task-workspace.js';

const run = promisify(execFile);

test('local tasks use the project checkout and worktree tasks get an isolated Git branch', async () => {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'echora-task-workspace-')));
  const project = join(temporary, 'project');
  const worktreeRoot = join(temporary, 'worktrees');
  try {
    await mkdir(project);
    await run('git', ['init', '--quiet', project]);
    await writeFile(join(project, 'README.md'), '# Project\n');
    await run('git', ['-C', project, 'add', '.']);
    await run('git', ['-C', project, '-c', 'user.name=Echora test', '-c',
      'user.email=echora@example.test', 'commit', '--quiet', '-m', 'initial']);
    const mainBranch = (await run('git', ['-C', project, 'branch', '--show-current'])).stdout.trim();
    await run('git', ['-C', project, 'checkout', '--quiet', '-b', 'feature']);
    await writeFile(join(project, 'feature.txt'), 'feature\n');
    await run('git', ['-C', project, 'add', '.']);
    await run('git', ['-C', project, '-c', 'user.name=Echora test', '-c',
      'user.email=echora@example.test', 'commit', '--quiet', '-m', 'feature']);
    await run('git', ['-C', project, 'checkout', '--quiet', mainBranch]);

    assert.deepEqual(await prepareTaskWorkspace(project, 'local', worktreeRoot), {
      cwd: project,
      branch: null,
    });
    const worktree = await prepareTaskWorkspace(project, 'worktree', worktreeRoot);
    assert.match(worktree.branch ?? '', /^echora\/task-[0-9a-f]{8}$/);
    assert.equal(await readFile(join(worktree.cwd, 'README.md'), 'utf8'), '# Project\n');
    assert.equal(
      (await run('git', ['-C', worktree.cwd, 'branch', '--show-current'])).stdout.trim(),
      worktree.branch,
    );
    const basedOnFeature = await prepareTaskWorkspace(project, 'worktree', worktreeRoot, 'feature');
    assert.equal(await readFile(join(basedOnFeature.cwd, 'feature.txt'), 'utf8'), 'feature\n');
    const customDir = join(temporary, 'custom-wt-dir');
    const custom = await prepareTaskWorkspace(project, 'worktree', worktreeRoot, 'HEAD', {
      branchName: 'custom/my-branch',
      worktreePath: customDir,
    });
    assert.equal(custom.cwd, customDir);
    assert.equal(custom.branch, 'custom/my-branch');
    const reused = await prepareTaskWorkspace(project, 'worktree', worktreeRoot, 'HEAD', {
      reusePath: customDir,
    });
    assert.equal(reused.cwd, customDir);
    assert.equal(reused.branch, 'custom/my-branch');
    assert.equal(reused.reused, true);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
