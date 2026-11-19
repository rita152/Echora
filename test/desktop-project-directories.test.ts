import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { prepareProjectSources, prepareProjectSourcesSchema } from '../desktop/project-directories.js';

const run = promisify(execFile);

test('project sources canonicalize and deduplicate existing directories while preserving their order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-project-sources-'));
  try {
    const first = join(root, 'first');
    const second = join(root, 'second');
    const alias = join(root, 'alias');
    await mkdir(first); await mkdir(second); await symlink(first, alias, 'dir');
    const prepared = await prepareProjectSources({ name: '', paths: [first, second, alias, join(first, '..', 'first')], createDefault: true }, join(root, 'unused'));
    assert.equal(prepared.name, 'first');
    assert.deepEqual(prepared.paths, [await realpath(first), await realpath(second)]);
    assert.deepEqual((await readdir(root)).sort(), ['alias', 'first', 'second']);
  } finally { await rm(root, { recursive: true }); }
});

test('invalid existing sources preserve their failure and never allocate a default workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-project-source-errors-'));
  try {
    const file = join(root, 'file.txt');
    const parent = join(root, 'not-created');
    await writeFile(file, 'keep me');
    await assert.rejects(prepareProjectSources({ name: 'File', paths: [file], createDefault: true }, parent), /源文件夹不是目录/);
    await assert.rejects(prepareProjectSources({ name: 'Missing', paths: [join(root, 'missing')], createDefault: true }, parent), { code: 'ENOENT' });
    assert.deepEqual(await readdir(root), ['file.txt']);
    assert.equal(await readFile(file, 'utf8'), 'keep me');
  } finally { await rm(root, { recursive: true }); }
});

test('a source-free new project creates a safe unique directory and a real Git repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-project-default-'));
  try {
    const parent = join(root, 'workspaces');
    const input = prepareProjectSourcesSchema.parse({ name: '../Name: Test', paths: [], createDefault: true });
    const first = await prepareProjectSources(input, parent);
    const second = await prepareProjectSources(input, parent);
    assert.equal(first.name, '../Name: Test');
    assert.equal(dirname(first.paths[0]!), await realpath(parent));
    assert.equal(basename(first.paths[0]!), '_Name_ Test');
    assert.equal(basename(second.paths[0]!), '_Name_ Test 2');
    assert.notEqual(first.paths[0], second.paths[0]);
    assert.equal((await run('git', ['-C', first.paths[0]!, 'rev-parse', '--git-dir'])).stdout.trim(), '.git');
    assert.equal((await run('git', ['-C', second.paths[0]!, 'rev-parse', '--git-dir'])).stdout.trim(), '.git');
    const unnamed = await prepareProjectSources({ name: '', paths: [], createDefault: true }, parent);
    assert.equal(unnamed.name, '新建项目');
    assert.equal(basename(unnamed.paths[0]!), '新建项目');
  } finally { await rm(root, { recursive: true }); }
});

test('an empty edit does not create a workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-project-empty-edit-'));
  try {
    assert.deepEqual(await prepareProjectSources({ name: 'Empty', paths: [], createDefault: false }, join(root, 'unused')), { name: 'Empty', paths: [] });
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true }); }
});

test('Git initialization failure is reported and cleans up only the newly allocated directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-project-git-failure-'));
  const previousPath = process.env.PATH;
  try {
    const parent = join(root, 'workspaces');
    const existing = join(parent, 'Keep');
    const binaries = join(root, 'bin');
    await mkdir(existing, { recursive: true }); await mkdir(binaries);
    await writeFile(join(existing, 'existing.txt'), 'existing project');
    const git = join(binaries, 'git');
    await writeFile(git, '#!/bin/sh\nprintf "repository init failed\\n" >&2\nexit 17\n');
    await chmod(git, 0o755);
    process.env.PATH = binaries;
    await assert.rejects(prepareProjectSources({ name: 'Keep', paths: [], createDefault: true }, parent), /repository init failed/);
    assert.deepEqual(await readdir(parent), ['Keep']);
    assert.equal(await readFile(join(existing, 'existing.txt'), 'utf8'), 'existing project');
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    await rm(root, { recursive: true });
  }
});

test('the IPC input boundary requires absolute source paths and explicit creation intent', () => {
  assert.equal(prepareProjectSourcesSchema.safeParse({ name: ' Project ', paths: ['/absolute/project'], createDefault: true }).success, true);
  assert.equal(prepareProjectSourcesSchema.safeParse({ name: 'Project', paths: ['relative/project'], createDefault: true }).success, false);
  assert.equal(prepareProjectSourcesSchema.safeParse({ name: 'Project', paths: ['/absolute/project'] }).success, false);
  assert.equal(prepareProjectSourcesSchema.safeParse({ name: '', paths: [], createDefault: false }).success, false);
  assert.equal(prepareProjectSourcesSchema.safeParse({ name: 'Project', paths: [], createDefault: true, parentDirectory: '/outside' }).success, false);
});
