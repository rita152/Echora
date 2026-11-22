import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { listPullRequests } from '../desktop/pull-requests.js';

const run = promisify(execFile);

test('pull request loading distinguishes absent repository and origin from real GitHub failures', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'echora-pull-requests-')));
  const previousPath = process.env.PATH;
  try {
    assert.deepEqual(await listPullRequests(root), { status: 'unavailable', reason: 'not-repository' });
    await run('git', ['init', '--quiet', root]);
    assert.deepEqual(await listPullRequests(root), { status: 'unavailable', reason: 'no-origin' });
    await run('git', ['-C', root, 'remote', 'add', 'origin', 'git@github.com:team/Echora.git']);
    const binaries = join(root, 'bin'); await mkdir(binaries);
    const gh = join(binaries, 'gh');
    const argumentsPath = join(root, 'arguments');
    const responsePath = join(root, 'response.json');
    const response = [{ number: 42, title: 'Sidebar alignment', url: 'https://github.com/team/Echora/pull/42', state: 'OPEN',
      isDraft: false, author: { login: 'contributor', name: 'Contributor' }, createdAt: '2026-11-17T08:00:00Z',
      updatedAt: '2026-11-18T08:00:00Z', headRefName: 'sidebar', baseRefName: 'main' }];
    await writeFile(responsePath, JSON.stringify(response));
    await writeFile(gh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argumentsPath}'\n/bin/cat '${responsePath}'\n`);
    await chmod(gh, 0o755);
    process.env.PATH = `${binaries}:${previousPath ?? ''}`;
    assert.deepEqual(await listPullRequests(root), { status: 'ready', repository: 'team/Echora', items: [{ ...response[0]!, author: 'contributor' }] });
    assert.deepEqual((await readFile(argumentsPath, 'utf8')).trim().split('\n'), [
      'pr', 'list', '--repo', 'github.com/team/Echora', '--state', 'all', '--limit', '100', '--json',
      'number,title,url,state,isDraft,author,createdAt,updatedAt,headRefName,baseRefName',
    ]);
    await run('git', ['-C', root, 'remote', 'set-url', 'origin', 'https://github.example.com/organization/Echora.git']);
    const enterprise = await listPullRequests(root);
    assert.equal(enterprise.status, 'ready');
    assert.match(await readFile(argumentsPath, 'utf8'), /github\.example\.com\/organization\/Echora/);
    await writeFile(responsePath, JSON.stringify([{ ...response[0], author: null }]));
    const deletedAuthor = await listPullRequests(root);
    assert.equal(deletedAuthor.status === 'ready' && deletedAuthor.items[0]!.author, null);
    await writeFile(gh, '#!/bin/sh\nprintf "GitHub authentication failed\\n" >&2\nexit 4\n');
    await assert.rejects(listPullRequests(root), /GitHub authentication failed/);
    await writeFile(gh, '#!/bin/sh\nprintf "not-json"\n');
    await assert.rejects(listPullRequests(root), SyntaxError);
    await assert.rejects(listPullRequests(join(root, 'missing')), /cannot change/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});
