import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createServer } from '../src/server.js';
import { createOfflineTestEnv } from './fixtures/isolated-server.js';
import {
  decodePromptWithReferences,
  formatFileReferenceLabel,
  formatReferencesContext,
  promptWithReferences,
  type FileReference,
} from '../src/conversation.js';
import type { SlashCommandCatalog, WorkspaceWorktreeEntry } from '../src/domain.js';
import type { WorkspaceFile } from '../src/workspace.js';
import { desktopRequestSchema } from '../desktop/server-client.js';
import {
  filterSkills,
  filterSlashCommands,
  parseMentionTrigger,
  parseSkillDollarTrigger,
  parseSlashTrigger,
  resolveModelByQuery,
} from '../renderer/composer-commands.js';
import { commandsRequest } from '../renderer/workspace-request.js';

const run = promisify(execFile);

test('mention and slash parsers support line ranges, dollar skills, and model matching', () => {
  assert.deepEqual(parseMentionTrigger('check @src/server.ts:10-42'), {
    rawToken: 'src/server.ts:10-42',
    query: 'src/server.ts',
    lineStart: 10,
    lineEnd: 42,
  });
  assert.deepEqual(parseMentionTrigger('@src/app.ts#L5-L18'), {
    rawToken: 'src/app.ts#L5-L18',
    query: 'src/app.ts',
    lineStart: 5,
    lineEnd: 18,
  });
  assert.deepEqual(parseMentionTrigger('@README.md:7'), {
    rawToken: 'README.md:7',
    query: 'README.md',
    lineStart: 7,
    lineEnd: 7,
  });
  assert.deepEqual(parseMentionTrigger('@src/index.ts:12-'), {
    rawToken: 'src/index.ts:12-',
    query: 'src/index.ts',
    lineStart: 12,
  });
  assert.equal(parseMentionTrigger('hello world'), null);

  assert.equal(parseSlashTrigger('/skill:rev'), 'skill:rev');
  assert.equal(parseSlashTrigger('/compact now'), null);
  assert.equal(parseSkillDollarTrigger('run $deploy'), 'deploy');
  assert.equal(parseSkillDollarTrigger('$'), '');
  assert.equal(parseSkillDollarTrigger('cost $100 ok'), null);

  const models = [
    { provider: 'openai', modelId: 'gpt-5', name: 'GPT-5', description: 'openai/gpt-5', efforts: ['low', 'high'], defaultEffort: 'high' },
    { provider: 'deepseek', modelId: 'deepseek-chat', name: 'DeepSeek V4', description: 'deepseek/deepseek-chat', efforts: ['off'], defaultEffort: 'off' },
  ];
  assert.equal(resolveModelByQuery(models, 'openai/gpt-5')?.modelId, 'gpt-5');
  assert.equal(resolveModelByQuery(models, 'deepseek-chat')?.provider, 'deepseek');
  assert.equal(resolveModelByQuery(models, 'DeepSeek V4')?.modelId, 'deepseek-chat');
  assert.equal(resolveModelByQuery(models, 'nonexistent'), null);
});

test('snippet and line-range FileReference metadata round-trips through prompt encoding', () => {
  const refs: FileReference[] = [
    {
      path: 'src/server.ts',
      content: 'line 10\nline 11',
      kind: 'snippet',
      lineStart: 10,
      lineEnd: 11,
      language: 'typescript',
      deviceId: 'remote-mac',
      worktree: '/tmp/wt-feature',
    },
    {
      path: 'error-log',
      label: '错误堆栈',
      content: 'TypeError: boom',
      kind: 'snippet',
    },
  ];
  assert.equal(formatFileReferenceLabel(refs[0]!), 'src/server.ts:10-11');
  assert.equal(formatFileReferenceLabel(refs[1]!), '错误堆栈');
  const encoded = promptWithReferences('/skill:debug investigate this', refs);
  const decoded = decodePromptWithReferences(encoded);
  assert.equal(decoded.text, '/skill:debug investigate this');
  assert.deepEqual(decoded.references, refs);
  const formatted = formatReferencesContext(refs);
  assert.match(formatted, /path="src\/server\.ts"/);
  assert.match(formatted, /lines="10-11"/);
  assert.match(formatted, /device="remote-mac"/);
  assert.match(formatted, /worktree="\/tmp\/wt-feature"/);
});

test('server discovers skills, prompt templates, extension commands, line ranges, and git worktrees', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-composer-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  const repoDir = join(root, 'repo');
  const worktreeDir = join(root, 'repo-wt');
  const outsideDir = join(root, 'outside');
  await mkdir(home, { recursive: true });

  await mkdir(join(agentDir, 'skills', 'global-lint'), { recursive: true });
  await mkdir(join(agentDir, 'prompts'), { recursive: true });
  await mkdir(join(repoDir, '.pi', 'skills', 'project-deploy'), { recursive: true });
  await mkdir(join(repoDir, '.pi', 'prompts'), { recursive: true });
  await mkdir(join(repoDir, '.pi', 'extensions'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  await writeFile(
    join(agentDir, 'skills', 'global-lint', 'SKILL.md'),
    '---\nname: global-lint\ndescription: Run global lint checks\n---\nCheck lint rules.\n',
    'utf8',
  );
  await writeFile(
    join(agentDir, 'prompts', 'explain.md'),
    '---\ndescription: Explain a target symbol\n---\nExplain $1 in detail for $2.\n',
    'utf8',
  );
  await writeFile(
    join(repoDir, '.pi', 'skills', 'project-deploy', 'SKILL.md'),
    '---\nname: project-deploy\ndescription: Deploy this repository\n---\nRun deploy script.\n',
    'utf8',
  );
  await writeFile(
    join(repoDir, '.pi', 'prompts', 'review-pr.md'),
    '---\ndescription: Review changes\nargument-hint: "<branch>"\n---\nReview changes against $ARGUMENTS.\n',
    'utf8',
  );
  await writeFile(
    join(repoDir, '.pi', 'extensions', 'hello-cmd.js'),
    `export default function (pi) {
      pi.registerCommand('hello-ext', {
        description: 'Say hello from extension',
        async handler() {},
      });
    }\n`,
    'utf8',
  );
  await writeFile(
    join(repoDir, 'sample.ts'),
    ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n'),
    'utf8',
  );

  await run('git', ['init', '-b', 'main'], { cwd: repoDir });
  await run('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await run('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await run('git', ['add', 'sample.ts'], { cwd: repoDir });
  await run('git', ['commit', '-m', 'init'], { cwd: repoDir });
  await run('git', ['worktree', 'add', '-b', 'feature/wt', worktreeDir], { cwd: repoDir });
  await writeFile(
    join(worktreeDir, 'wt-only.txt'),
    'alpha\nbeta\ngamma\ndelta\n',
    'utf8',
  );

  const server = await createServer({
    dataDir,
    agentDir,
    homedir: home,
    env: createOfflineTestEnv(home),
    device: { id: 'local', name: 'Local Test', platform: process.platform, mode: 'local' },
  });
  const headers = { authorization: `Bearer ${server.token}`, host: '127.0.0.1:4317' };

  try {
    // 1. Dynamic slash command discovery on workspace before session creation
    const cmdRes = await server.app.inject({
      method: 'GET',
      url: `/workspace/commands?cwd=${encodeURIComponent(repoDir)}`,
      headers,
    });
    assert.equal(cmdRes.statusCode, 200);
    const catalog = cmdRes.json() as SlashCommandCatalog;
    assert.ok(catalog.commands.some((c) => c.invocation === '/model' && c.kind === 'builtin'));
    const projectSkill = catalog.commands.find((c) => c.invocation === '/skill:project-deploy');
    assert.ok(projectSkill, 'should discover project skill');
    assert.equal(projectSkill.kind, 'skill');
    assert.equal(projectSkill.source, 'project');

    const globalSkill = catalog.commands.find((c) => c.invocation === '/skill:global-lint');
    assert.ok(globalSkill, 'should discover global user skill');
    assert.equal(globalSkill.source, 'user');

    const explainTemplate = catalog.commands.find((c) => c.invocation === '/explain');
    assert.ok(explainTemplate, 'should discover user prompt template');
    assert.equal(explainTemplate.kind, 'prompt');
    assert.equal(explainTemplate.argumentHint, '<arg1> <arg2>');

    const reviewTemplate = catalog.commands.find((c) => c.invocation === '/review-pr');
    assert.ok(reviewTemplate, 'should discover project prompt template');
    assert.equal(reviewTemplate.kind, 'prompt');

    const extCommand = catalog.commands.find((c) => c.invocation === '/hello-ext');
    assert.ok(extCommand, 'should discover extension registered command');
    assert.equal(extCommand.kind, 'extension');
    assert.equal(extCommand.description, 'Say hello from extension');

    // Filter helpers work across all sources
    assert.equal(filterSlashCommands(catalog.commands, 'hello-ext')[0]?.invocation, '/hello-ext');
    assert.equal(filterSkills(catalog.skills, 'deploy')[0]?.name, 'project-deploy');

    // 2. Line-range file reading
    const rangeRes = await server.app.inject({
      method: 'GET',
      url: `/workspace/file?cwd=${encodeURIComponent(repoDir)}&path=sample.ts&startLine=2&endLine=4&includeMetadata=1`,
      headers,
    });
    assert.equal(rangeRes.statusCode, 200);
    const rangedFile = rangeRes.json() as Extract<WorkspaceFile, { kind: 'text' }>;
    assert.equal(rangedFile.kind, 'text');
    assert.equal(rangedFile.content, 'line 2\nline 3\nline 4');
    assert.equal(rangedFile.lineStart, 2);
    assert.equal(rangedFile.lineEnd, 4);
    assert.equal(rangedFile.totalLines, 5);

    const invalidRange = await server.app.inject({
      method: 'GET',
      url: `/workspace/file?cwd=${encodeURIComponent(repoDir)}&path=sample.ts&startLine=99&endLine=100`,
      headers,
    });
    assert.equal(invalidRange.statusCode, 400);

    // 3. Worktree listing and worktree-scoped search & file read
    const wtRes = await server.app.inject({
      method: 'GET',
      url: `/workspace/worktrees?cwd=${encodeURIComponent(repoDir)}`,
      headers,
    });
    assert.equal(wtRes.statusCode, 200);
    const worktrees = wtRes.json() as WorkspaceWorktreeEntry[];
    assert.equal(worktrees.length, 2);
    const resolvedWt = await realpath(worktreeDir);
    assert.ok(worktrees.some((wt) => wt.path === resolvedWt && wt.branch === 'feature/wt'));

    const wtSearch = await server.app.inject({
      method: 'GET',
      url: `/workspace/search?cwd=${encodeURIComponent(repoDir)}&worktree=${encodeURIComponent(worktreeDir)}&q=wt-only`,
      headers,
    });
    assert.equal(wtSearch.statusCode, 200);
    assert.deepEqual(wtSearch.json(), [{ path: 'wt-only.txt', kind: 'file' }]);

    const wtFile = await server.app.inject({
      method: 'GET',
      url: `/workspace/file?cwd=${encodeURIComponent(repoDir)}&worktree=${encodeURIComponent(worktreeDir)}&path=wt-only.txt&startLine=2&endLine=3`,
      headers,
    });
    assert.equal(wtFile.statusCode, 200);
    assert.equal((wtFile.json() as Extract<WorkspaceFile, { kind: 'text' }>).content, 'beta\ngamma');

    // Reject unrelated worktree directory outside git repo worktree list
    const forbiddenWt = await server.app.inject({
      method: 'GET',
      url: `/workspace/search?cwd=${encodeURIComponent(repoDir)}&worktree=${encodeURIComponent(outsideDir)}&q=`,
      headers,
    });
    assert.equal(forbiddenWt.statusCode, 403);

    // Reject mismatched deviceId
    const forbiddenDevice = await server.app.inject({
      method: 'GET',
      url: `/workspace/commands?cwd=${encodeURIComponent(repoDir)}&deviceId=other-device`,
      headers,
    });
    assert.equal(forbiddenDevice.statusCode, 403);

    // 4. Desktop IPC allowlist accepts the new endpoints
    assert.ok(desktopRequestSchema.safeParse({ method: 'GET', path: '/workspace/commands?cwd=%2Ftmp' }).success);
    assert.ok(desktopRequestSchema.safeParse({ method: 'GET', path: '/workspace/worktrees?cwd=%2Ftmp' }).success);
    assert.ok(desktopRequestSchema.safeParse({ method: 'GET', path: '/sessions/abc/commands' }).success);
    assert.ok(desktopRequestSchema.safeParse({ method: 'GET', path: '/sessions/abc/workspace/worktrees' }).success);
  } finally {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('discoverSlashCommands and GET /sessions/:id/commands surface cross-engine $ skills before Turn 1 with realpath deduplication', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'echora-cross-cmds-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const home = join(root, 'home');
  const cwd = join(root, 'repo');

  await Promise.all([
    mkdir(join(cwd, '.pi', 'skills', 'shared-skill'), { recursive: true }),
    mkdir(join(cwd, '.agents', 'skills', 'codex-only'), { recursive: true }),
    mkdir(join(cwd, '.claude', 'skills', 'claude-only'), { recursive: true }),
    mkdir(join(cwd, '.agent', 'skills', 'agy-only'), { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);

  await writeFile(
    join(cwd, '.pi', 'skills', 'shared-skill', 'SKILL.md'),
    '---\nname: shared-skill\ndescription: Shared across harnesses\n---\n\nShared body\n',
    'utf8',
  );
  // Create symlink (or skip if EPERM) from .agents/skills/shared-skill -> .pi/skills/shared-skill
  try {
    await symlink(
      join(cwd, '.pi', 'skills', 'shared-skill'),
      join(cwd, '.agents', 'skills', 'shared-skill'),
      'dir',
    );
  } catch {
    // ignore symlink unsupported in test env
  }
  await writeFile(
    join(cwd, '.agents', 'skills', 'codex-only', 'SKILL.md'),
    '---\nname: codex-only\ndescription: Codex native skill\n---\n\nCodex body\n',
    'utf8',
  );
  await writeFile(
    join(cwd, '.claude', 'skills', 'claude-only', 'SKILL.md'),
    '---\nname: claude-only\ndescription: Claude native skill\n---\n\nClaude body\n',
    'utf8',
  );
  await writeFile(
    join(cwd, '.agent', 'skills', 'agy-only', 'SKILL.md'),
    '---\nname: agy-only\ndescription: Antigravity native skill\n---\n\nAgy body\n',
    'utf8',
  );

  const server = await createServer({
    dataDir,
    agentDir,
    homedir: home,
    env: { ...process.env, PATH: '', HOME: home, ECHORA_OFFLINE_PROBE_ONLY: '1' },
  });
  const headers = { authorization: `Bearer ${server.token}`, host: '127.0.0.1:4317' };
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Workspace commands before session creation
  const wsRes = await server.app.inject({
    method: 'GET',
    url: `/workspace/commands?cwd=${encodeURIComponent(cwd)}&harness=codex`,
    headers,
  });
  assert.equal(wsRes.statusCode, 200);
  const wsCatalog = wsRes.json<SlashCommandCatalog>();
  assert.equal(wsCatalog.harness, 'codex');
  assert.equal(wsCatalog.skills.filter((s) => s.name === 'shared-skill').length, 1);
  assert.equal(wsCatalog.skills.some((s) => s.name === 'codex-only' && s.harness === 'codex'), true);
  assert.equal(wsCatalog.skills.some((s) => s.name === 'claude-only' && s.harness === 'claude-code'), true);
  assert.equal(wsCatalog.skills.some((s) => s.name === 'agy-only' && s.harness === 'antigravity'), true);

  // 2. Unstarted Codex session (before Turn 1) surfaces built-ins + cross-engine $ skills immediately
  const sessRes = await server.app.inject({
    method: 'POST',
    url: '/sessions',
    headers,
    payload: { cwd, harness: 'codex', title: 'Pre-Turn-1 Commands' },
  });
  assert.equal(sessRes.statusCode, 201);
  const sessionId = (sessRes.json() as { id: string }).id;

  const sessCmds = await server.app.inject({
    method: 'GET',
    url: `/sessions/${sessionId}/commands`,
    headers,
  });
  assert.equal(sessCmds.statusCode, 200);
  const catalog = sessCmds.json<SlashCommandCatalog>();
  assert.equal(catalog.harness, 'codex');
  assert.ok(catalog.commands.some((c) => c.invocation === '/new' && c.kind === 'builtin'));
  assert.ok(catalog.commands.some((c) => c.invocation === '/model' && c.kind === 'builtin'));
  assert.ok(catalog.skills.some((s) => s.name === 'codex-only'));
  assert.ok(catalog.skills.some((s) => s.name === 'shared-skill'));
  const lstatShared = await lstat(join(cwd, '.pi', 'skills', 'shared-skill')).catch(() => null);
  assert.ok(lstatShared);
});

test('commandsRequest includes harness for Home draft and omits it for locked active sessions', () => {
  assert.equal(
    commandsRequest(null, '/repo/app', { harness: 'codex', deviceId: 'local' }),
    '/workspace/commands?cwd=%2Frepo%2Fapp&deviceId=local&harness=codex',
  );
  assert.equal(
    commandsRequest('sess-123', '/repo/app', { harness: 'codex', worktree: 'wt-1' }),
    '/sessions/sess-123/commands?worktree=wt-1',
  );
});
