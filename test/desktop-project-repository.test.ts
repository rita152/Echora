import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { projectRepository, projectRepositoryPathSchema } from '../desktop/project-repository.js';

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
