import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import type {
  CustomMcpTestResult,
  CustomResourcesSnapshot,
  CustomSkillContent,
} from '../src/domain.js';
import { createServer } from '../src/server.js';
import { parseCodexConfigToml, removeCodexTomlMcpServer } from '../src/toml.js';

const execFileAsync = promisify(execFile);
const token = 'e'.repeat(32);
const headers = { authorization: `Bearer ${token}` };

async function runGit(args: string[], cwd: string): Promise<void> {
  await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

async function createFixture(
  t: TestContext,
  deviceOverride?: { id?: string; allowedRoots?: string[] },
  extraOptions?: { homedir?: string; env?: NodeJS.ProcessEnv },
) {
  const root = await mkdtemp(join(tmpdir(), 'echora-custom-test-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  const home = extraOptions?.homedir ?? join(root, 'home');
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);
  const server = await createServer({
    dataDir,
    agentDir,
    token,
    homedir: home,
    env: extraOptions?.env ?? { ...process.env, PATH: '', HOME: home, ECHORA_OFFLINE_PROBE_ONLY: '1' },
    ...(deviceOverride
      ? {
          device: {
            id: deviceOverride.id ?? 'local',
            ...(deviceOverride.allowedRoots ? { allowedRoots: deviceOverride.allowedRoots } : {}),
          },
        }
      : {}),
  });
  t.after(async () => {
    await server.app.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, dataDir, agentDir, cwd, home, app: server.app };
}

test('skills lifecycle: create, import from local dir & git repo, edit, update, toggle, and remove', async (t) => {
  const { root, cwd, app } = await createFixture(t);

  // 1. Create a global skill
  const createRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/create',
    headers,
    payload: {
      scope: 'global',
      name: 'release-check',
      description: 'Pre-release verification steps',
      content: '# Release Check\nRun tests before tagging.',
    },
  });
  assert.equal(createRes.statusCode, 201);
  let snapshot = createRes.json<CustomResourcesSnapshot>();
  const created = snapshot.skills.find((s) => s.name === 'release-check');
  assert.ok(created, 'created skill should appear in snapshot');
  assert.equal(created.scope, 'global');
  assert.equal(created.enabled, true);
  assert.equal(created.active, true);
  assert.equal(created.editable, true);

  // 2. Read & edit skill content
  const readRes = await app.inject({
    method: 'GET',
    url: `/custom/skills/content?path=${encodeURIComponent(created.filePath)}`,
    headers,
  });
  assert.equal(readRes.statusCode, 200);
  const contentData = readRes.json<CustomSkillContent>();
  assert.match(contentData.content, /Run tests before tagging/);

  const updatedMarkdown = contentData.content.replace('Run tests before tagging.', 'Run check and tests before tagging.');
  const saveRes = await app.inject({
    method: 'PATCH',
    url: '/custom/skills/content',
    headers,
    payload: {
      path: created.filePath,
      content: updatedMarkdown,
    },
  });
  assert.equal(saveRes.statusCode, 200);
  assert.match(await readFile(created.filePath, 'utf8'), /Run check and tests before tagging/);

  // 3. Toggle skill off -> disabled & inactive -> toggle back on -> active
  const disableRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/toggle',
    headers,
    payload: { path: created.filePath, enabled: false, scope: 'global' },
  });
  assert.equal(disableRes.statusCode, 200);
  snapshot = disableRes.json<CustomResourcesSnapshot>();
  const disabledSkill = snapshot.skills.find((s) => s.filePath === created.filePath);
  assert.ok(disabledSkill);
  assert.equal(disabledSkill.enabled, false);
  assert.equal(disabledSkill.active, false);

  const enableRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/toggle',
    headers,
    payload: { path: created.filePath, enabled: true, scope: 'global' },
  });
  assert.equal(enableRes.statusCode, 200);
  snapshot = enableRes.json<CustomResourcesSnapshot>();
  const reenabledSkill = snapshot.skills.find((s) => s.filePath === created.filePath);
  assert.ok(reenabledSkill);
  assert.equal(reenabledSkill.enabled, true);
  assert.equal(reenabledSkill.active, true);

  // 4. Import skill from local directory into project scope & update from upstream local dir
  const localSrcDir = join(root, 'local-skill-src');
  await mkdir(localSrcDir, { recursive: true });
  await writeFile(
    join(localSrcDir, 'SKILL.md'),
    '---\nname: local-helper\ndescription: "Local helper v1"\n---\n\nVersion 1 instructions.\n',
    'utf8',
  );
  const importLocalRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/import',
    headers,
    payload: {
      scope: 'project',
      sourceType: 'local',
      source: localSrcDir,
      cwd,
    },
  });
  assert.equal(importLocalRes.statusCode, 201);
  const localImported = importLocalRes.json<{ imported: string[]; snapshot: CustomResourcesSnapshot }>();
  assert.equal(localImported.imported.length, 1);
  const projectSkill = localImported.snapshot.skills.find((s) => s.name === 'local-helper' && s.scope === 'project');
  assert.ok(projectSkill);
  assert.equal(projectSkill.origin, 'local');
  assert.equal(projectSkill.updatable, true);

  await writeFile(
    join(localSrcDir, 'SKILL.md'),
    '---\nname: local-helper\ndescription: "Local helper v2"\n---\n\nVersion 2 instructions.\n',
    'utf8',
  );
  const updateLocalRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/update',
    headers,
    payload: { path: projectSkill.filePath, cwd },
  });
  assert.equal(updateLocalRes.statusCode, 200);
  assert.match(await readFile(projectSkill.filePath, 'utf8'), /Version 2 instructions/);

  // 5. Import skill from a real git repository & update via git pull
  const gitRepoDir = join(root, 'git-skill-repo');
  await mkdir(gitRepoDir, { recursive: true });
  await runGit(['init', '-b', 'main'], gitRepoDir);
  await writeFile(
    join(gitRepoDir, 'SKILL.md'),
    '---\nname: git-reviewer\ndescription: "Git reviewer v1"\n---\n\nGit V1\n',
    'utf8',
  );
  await runGit(['add', '.'], gitRepoDir);
  await runGit(['commit', '-m', 'init skill'], gitRepoDir);

  const importGitRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/import',
    headers,
    payload: {
      scope: 'global',
      sourceType: 'git',
      source: `file://${gitRepoDir}`,
      name: 'git-reviewer',
    },
  });
  assert.equal(importGitRes.statusCode, 201);
  const gitImported = importGitRes.json<{ imported: string[]; snapshot: CustomResourcesSnapshot }>();
  const gitSkill = gitImported.snapshot.skills.find((s) => s.name === 'git-reviewer');
  assert.ok(gitSkill);
  assert.equal(gitSkill.origin, 'git');
  assert.equal(gitSkill.updatable, true);

  // Push a second commit to upstream repo and pull update
  await writeFile(
    join(gitRepoDir, 'SKILL.md'),
    '---\nname: git-reviewer\ndescription: "Git reviewer v2"\n---\n\nGit V2\n',
    'utf8',
  );
  await runGit(['add', '.'], gitRepoDir);
  await runGit(['commit', '-m', 'update skill'], gitRepoDir);

  const updateGitRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/update',
    headers,
    payload: { path: gitSkill.filePath },
  });
  assert.equal(updateGitRes.statusCode, 200);
  const updateGitBody = updateGitRes.json<{ updated: boolean; snapshot: CustomResourcesSnapshot }>();
  assert.equal(updateGitBody.updated, true);
  assert.match(await readFile(gitSkill.filePath, 'utf8'), /Git V2/);

  // 6. Remove skill
  const removeRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/remove',
    headers,
    payload: { path: created.filePath },
  });
  assert.equal(removeRes.statusCode, 200);
  const afterRemove = removeRes.json<CustomResourcesSnapshot>();
  assert.equal(afterRemove.skills.some((s) => s.filePath === created.filePath), false);
});

test('MCP lifecycle: add stdio & http servers, mask secrets, test connection, list tools, toggle, and remove', async (t) => {
  const { root, cwd, app } = await createFixture(t);

  // Create a minimal real MCP stdio server script
  const stdioServerScript = join(root, 'mock-mcp-stdio.mjs');
  await writeFile(
    stdioServerScript,
    `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio-mcp', version: '1.2.3' },
        instructions: 'Use echo_ping to verify connectivity.'
      }
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'echo_ping',
            description: 'Returns pong from mock stdio MCP',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
          }
        ]
      }
    }) + '\\n');
  }
});
`,
    'utf8',
  );

  // Create a minimal real Streamable HTTP MCP server
  let receivedAuthHeader: string | undefined;
  const httpMcpServer = createHttpServer((req, res) => {
    receivedAuthHeader = req.headers.authorization;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      if (req.headers.authorization !== 'Bearer top-secret-token') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown; method?: string };
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'mock-http-mcp', version: '2.0.0' },
          },
        }));
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'remote_lookup',
                description: 'Look up remote record',
                inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
              },
            ],
          },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
    });
  });
  await new Promise<void>((resolve) => httpMcpServer.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => httpMcpServer.close(() => resolve())));
  const httpPort = (httpMcpServer.address() as AddressInfo).port;

  // 1. Add stdio MCP server in global scope
  const addStdioRes = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers',
    headers,
    payload: {
      name: 'local-demo',
      scope: 'global',
      transport: 'stdio',
      command: process.execPath,
      args: [stdioServerScript],
      exposure: 'direct',
      description: 'Local test stdio MCP',
    },
  });
  assert.equal(addStdioRes.statusCode, 201);
  let snapshot = addStdioRes.json<CustomResourcesSnapshot>();
  const stdioItem = snapshot.mcpServers.find((m) => m.name === 'local-demo');
  assert.ok(stdioItem);
  assert.equal(stdioItem.transport, 'stdio');
  assert.equal(stdioItem.status, 'unknown');

  // 2. Test stdio MCP connection & inspect discovered tools
  const testStdioRes = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/local-demo/test',
    headers,
    payload: { scope: 'global' },
  });
  assert.equal(testStdioRes.statusCode, 200);
  const testedStdio = testStdioRes.json<{ result: CustomMcpTestResult; snapshot: CustomResourcesSnapshot }>();
  assert.equal(testedStdio.result.status, 'connected');
  assert.equal(testedStdio.result.serverVersion, '1.2.3');
  assert.equal(testedStdio.result.instructions, 'Use echo_ping to verify connectivity.');
  assert.equal(testedStdio.result.tools.length, 1);
  assert.equal(testedStdio.result.tools[0]?.name, 'echo_ping');

  // 3. Add remote HTTP MCP server with Authorization header in project scope
  const addHttpRes = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers',
    headers,
    payload: {
      name: 'remote-docs',
      scope: 'project',
      transport: 'http',
      url: `http://127.0.0.1:${httpPort}/mcp`,
      headers: [
        { key: 'Authorization', value: 'Bearer top-secret-token' },
        { key: 'X-Workspace', value: 'demo' },
      ],
      projectCwd: cwd,
    },
  });
  assert.equal(addHttpRes.statusCode, 201);
  snapshot = addHttpRes.json<CustomResourcesSnapshot>();
  const httpItem = snapshot.mcpServers.find((m) => m.name === 'remote-docs');
  assert.ok(httpItem);
  assert.equal(httpItem.scope, 'project');
  const authEntry = httpItem.headers.find((h) => h.key === 'Authorization');
  assert.ok(authEntry);
  assert.equal(authEntry.secret, true);
  assert.equal(authEntry.value, '');
  assert.equal(authEntry.hasValue, true);

  // Edit HTTP server while keeping existing secret Authorization header
  const patchHttpRes = await app.inject({
    method: 'PATCH',
    url: '/custom/mcp/servers/remote-docs',
    headers,
    payload: {
      scope: 'project',
      transport: 'http',
      url: `http://127.0.0.1:${httpPort}/mcp`,
      description: 'Updated description',
      headers: [
        { key: 'Authorization', keepExisting: true },
        { key: 'X-Workspace', value: 'demo-2' },
      ],
      projectCwd: cwd,
    },
  });
  assert.equal(patchHttpRes.statusCode, 200);

  // Test HTTP server -> confirms preserved secret header was sent and tools discovered
  const testHttpRes = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/remote-docs/test',
    headers,
    payload: { scope: 'project', cwd },
  });
  assert.equal(testHttpRes.statusCode, 200);
  const testedHttp = testHttpRes.json<{ result: CustomMcpTestResult; snapshot: CustomResourcesSnapshot }>();
  assert.equal(receivedAuthHeader, 'Bearer top-secret-token');
  assert.equal(testedHttp.result.status, 'connected');
  assert.equal(testedHttp.result.hasResources, true);
  assert.equal(testedHttp.result.tools[0]?.name, 'remote_lookup');

  // 4. Toggle project override of global server & remove project server
  const toggleOverrideRes = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/local-demo/toggle',
    headers,
    payload: { enabled: false, scope: 'project', cwd },
  });
  assert.equal(toggleOverrideRes.statusCode, 200);
  const overridden = toggleOverrideRes.json<CustomResourcesSnapshot>().mcpServers.find((m) => m.name === 'local-demo');
  assert.ok(overridden);
  assert.equal(overridden.enabled, false);
  assert.equal(overridden.hasProjectOverride, true);
  assert.equal(overridden.status, 'disabled');

  const removeHttpRes = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/remote-docs/remove',
    headers,
    payload: { scope: 'project', cwd },
  });
  assert.equal(removeHttpRes.statusCode, 200);
  assert.equal(removeHttpRes.json<CustomResourcesSnapshot>().mcpServers.some((m) => m.name === 'remote-docs'), false);
});

test('extensions lifecycle: install standalone & package extensions, inspect tools & commands, toggle, uninstall, and enforce device boundary', async (t) => {
  const { root, cwd, app } = await createFixture(t, { id: 'local', allowedRoots: [tmpdir()] });

  // 1. Create a local standalone extension registering a tool and a command
  const extFile = join(root, 'sample-ext.ts');
  await writeFile(
    extFile,
    `export default function (pi: any) {
  pi.registerTool({
    name: 'custom_ping',
    label: 'Custom Ping',
    description: 'Ping tool from sample extension',
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { content: [{ type: 'text', text: 'pong' }] };
    },
  });
  pi.registerCommand('hello-ext', {
    description: 'Say hello from sample extension',
    async handler() {},
  });
}
`,
    'utf8',
  );

  const installRes = await app.inject({
    method: 'POST',
    url: '/custom/extensions/install',
    headers,
    payload: { scope: 'project', source: extFile, cwd },
  });
  assert.equal(installRes.statusCode, 201);
  let snapshot = installRes.json<CustomResourcesSnapshot>();
  const ext = snapshot.extensions.find((item) => item.path === extFile);
  assert.ok(ext, 'installed extension should be listed');
  assert.equal(ext.scope, 'project');
  assert.equal(ext.enabled, true);
  assert.equal(ext.active, true);
  assert.equal(ext.tools.some((tool) => tool.name === 'custom_ping'), true);
  assert.equal(ext.commands.some((cmd) => cmd.name === 'hello-ext'), true);

  // Toggle standalone extension off and back on
  const disableRes = await app.inject({
    method: 'POST',
    url: '/custom/extensions/toggle',
    headers,
    payload: { id: ext.id, enabled: false, scope: 'project', cwd },
  });
  assert.equal(disableRes.statusCode, 200);
  const disabledExt = disableRes.json<CustomResourcesSnapshot>().extensions.find((item) => item.id === ext.id);
  assert.ok(disabledExt);
  assert.equal(disabledExt.enabled, false);
  assert.equal(disabledExt.active, false);

  const enableRes = await app.inject({
    method: 'POST',
    url: '/custom/extensions/toggle',
    headers,
    payload: { id: ext.id, enabled: true, scope: 'project', cwd },
  });
  assert.equal(enableRes.statusCode, 200);
  const reenabledExt = enableRes.json<CustomResourcesSnapshot>().extensions.find((item) => item.id === ext.id);
  assert.ok(reenabledExt);
  assert.equal(reenabledExt.enabled, true);
  assert.equal(reenabledExt.active, true);

  // Uninstall standalone extension
  const removeRes = await app.inject({
    method: 'POST',
    url: '/custom/extensions/remove',
    headers,
    payload: { id: ext.id, scope: 'project', cwd },
  });
  assert.equal(removeRes.statusCode, 200);
  assert.equal(removeRes.json<CustomResourcesSnapshot>().extensions.some((item) => item.id === ext.id), false);

  // 2. Install a local Pi package directory with package.json
  const pkgDir = join(root, 'demo-pi-pkg');
  await mkdir(join(pkgDir, 'extensions'), { recursive: true });
  await writeFile(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'demo-pi-pkg', version: '0.4.2', description: 'Demo Pi extension package' }),
    'utf8',
  );
  await writeFile(
    join(pkgDir, 'extensions', 'index.ts'),
    `export default function (pi: any) {
  pi.registerTool({
    name: 'pkg_tool',
    description: 'Tool from demo package',
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: 'ok' }] }; },
  });
}
`,
    'utf8',
  );

  const installPkgRes = await app.inject({
    method: 'POST',
    url: '/custom/extensions/install',
    headers,
    payload: { scope: 'global', source: pkgDir },
  });
  assert.equal(installPkgRes.statusCode, 201);
  snapshot = installPkgRes.json<CustomResourcesSnapshot>();
  const pkgExt = snapshot.extensions.find((item) => item.name === 'demo-pi-pkg');
  assert.ok(pkgExt);
  assert.equal(pkgExt.version, '0.4.2');
  assert.equal(pkgExt.enabled, true);
  assert.equal(pkgExt.active, true);
  assert.equal(pkgExt.tools.some((tool) => tool.name === 'pkg_tool'), true);

  // Toggle package extension off and back on
  const pkgOffRes = await app.inject({
    method: 'POST',
    url: '/custom/extensions/toggle',
    headers,
    payload: { id: pkgExt.id, enabled: false, scope: 'global' },
  });
  assert.equal(pkgOffRes.statusCode, 200);
  const pkgOff = pkgOffRes.json<CustomResourcesSnapshot>().extensions.find((item) => item.id === pkgExt.id);
  assert.ok(pkgOff);
  assert.equal(pkgOff.enabled, false);
  assert.equal(pkgOff.active, false);

  const pkgOnRes = await app.inject({
    method: 'POST',
    url: '/custom/extensions/toggle',
    headers,
    payload: { id: pkgExt.id, enabled: true, scope: 'global' },
  });
  assert.equal(pkgOnRes.statusCode, 200);
  const pkgOn = pkgOnRes.json<CustomResourcesSnapshot>().extensions.find((item) => item.id === pkgExt.id);
  assert.ok(pkgOn);
  assert.equal(pkgOn.enabled, true);
  assert.equal(pkgOn.active, true);

  // Uninstall package extension
  const pkgRemoveRes = await app.inject({
    method: 'POST',
    url: '/custom/extensions/remove',
    headers,
    payload: { id: pkgExt.id, scope: 'global' },
  });
  assert.equal(pkgRemoveRes.statusCode, 200);
  assert.equal(pkgRemoveRes.json<CustomResourcesSnapshot>().extensions.some((item) => item.id === pkgExt.id), false);

  // 3. Enforce deviceId mismatch boundary
  const wrongDeviceRes = await app.inject({
    method: 'GET',
    url: '/custom/resources?deviceId=other-device',
    headers,
  });
  assert.equal(wrongDeviceRes.statusCode, 403);
});

test('cross-engine SKILL.md discovery, universal symlink sync, realpath deduplication, and harness filtering', async (t) => {
  const { cwd, home, app } = await createFixture(t);

  // 1. Create a project universal skill across pi, codex, claude-code, and antigravity
  const createUniversal = await app.inject({
    method: 'POST',
    url: '/custom/skills/create',
    headers,
    payload: {
      scope: 'project',
      cwd,
      harness: 'universal',
      syncTargets: ['pi', 'codex', 'claude-code', 'antigravity'],
      name: 'universal-review',
      description: 'Cross-engine review skill',
      content: '# Universal Review\nStep 1.',
    },
  });
  assert.equal(createUniversal.statusCode, 201, createUniversal.body);

  for (const rel of [
    '.pi/skills/universal-review/SKILL.md',
    '.agents/skills/universal-review/SKILL.md',
    '.claude/skills/universal-review/SKILL.md',
    '.agent/skills/universal-review/SKILL.md',
  ]) {
    assert.equal(existsSync(join(cwd, rel)), true, `missing synced skill at ${rel}`);
  }

  // Symlink target directories point back to canonical .pi skill
  const codexStat = await lstat(join(cwd, '.agents/skills/universal-review'));
  if (codexStat.isSymbolicLink()) {
    assert.equal(
      await realpath(join(cwd, '.agents/skills/universal-review/SKILL.md')),
      await realpath(join(cwd, '.pi/skills/universal-review/SKILL.md')),
    );
  }

  // Snapshot deduplicates universal skill into 1 canonical entry with all 4 syncedHarnesses
  const snapAll = createUniversal.json<CustomResourcesSnapshot>();
  const matching = snapAll.skills.filter((s) => s.name === 'universal-review');
  assert.equal(matching.length, 1);
  assert.equal(matching[0]!.harness, 'universal');
  assert.deepEqual(
    [...(matching[0]!.syncedHarnesses ?? [])].sort(),
    ['antigravity', 'claude-code', 'codex', 'pi'],
  );

  // 2. Patching SKILL.md updates synced copies cleanly
  const patchRes = await app.inject({
    method: 'PATCH',
    url: '/custom/skills/content',
    headers,
    payload: {
      path: join(cwd, '.pi/skills/universal-review/SKILL.md'),
      cwd,
      content: [
        '---',
        'name: universal-review',
        'description: Cross-engine review skill',
        '---',
        '',
        '# Universal Review v2',
        'Updated instructions.',
        '',
      ].join('\n'),
    },
  });
  assert.equal(patchRes.statusCode, 200);
  for (const rel of [
    '.agents/skills/universal-review/SKILL.md',
    '.claude/skills/universal-review/SKILL.md',
    '.agent/skills/universal-review/SKILL.md',
  ]) {
    const body = await readFile(join(cwd, rel), 'utf8');
    assert.match(body, /Updated instructions\./);
  }

  // 3. Create global Codex-only skill, sync it to Claude & Antigravity via POST /custom/skills/sync
  const codexCreate = await app.inject({
    method: 'POST',
    url: '/custom/skills/create',
    headers,
    payload: {
      scope: 'global',
      harness: 'codex',
      name: 'codex-helper',
      description: 'Global codex helper',
      content: '# Codex Helper\nRun checks.',
    },
  });
  assert.equal(codexCreate.statusCode, 201, codexCreate.body);
  const codexSkillPath = join(home, '.codex/skills/codex-helper/SKILL.md');
  assert.equal(existsSync(codexSkillPath), true);

  const syncRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/sync',
    headers,
    payload: {
      path: codexSkillPath,
      targets: ['claude-code', 'antigravity'],
      scope: 'global',
      cwd,
    },
  });
  assert.equal(syncRes.statusCode, 200, syncRes.body);
  assert.equal(existsSync(join(home, '.claude/skills/codex-helper/SKILL.md')), true);
  assert.equal(existsSync(join(home, '.gemini/antigravity/skills/codex-helper/SKILL.md')), true);

  // 4. Filter by ?harness=claude-code returns universal + synced skill, excludes pi-only skill
  const piOnlyCreate = await app.inject({
    method: 'POST',
    url: '/custom/skills/create',
    headers,
    payload: {
      scope: 'project',
      cwd,
      harness: 'pi',
      name: 'pi-exclusive',
      description: 'Pi only',
      content: '# Pi Only',
    },
  });
  assert.equal(piOnlyCreate.statusCode, 201);

  const claudeFiltered = await app.inject({
    method: 'GET',
    url: `/custom/resources?cwd=${encodeURIComponent(cwd)}&harness=claude-code`,
    headers,
  });
  assert.equal(claudeFiltered.statusCode, 200);
  const claudeSnap = claudeFiltered.json<CustomResourcesSnapshot>();
  assert.equal(claudeSnap.skills.some((s) => s.name === 'universal-review'), true);
  assert.equal(claudeSnap.skills.some((s) => s.name === 'codex-helper'), true);
  assert.equal(claudeSnap.skills.some((s) => s.name === 'pi-exclusive'), false);

  // 5. Reject path traversal and clean symlink-only removal safely
  const traversalRes = await app.inject({
    method: 'GET',
    url: `/custom/skills/content?path=${encodeURIComponent('../../etc/passwd')}&cwd=${encodeURIComponent(cwd)}`,
    headers,
  });
  assert.equal([403, 404].includes(traversalRes.statusCode), true);

  // Remove symlinked copy on Antigravity only via direct symlink target test: removing canonical removes symlinks
  const removeCodexRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/remove',
    headers,
    payload: { path: codexSkillPath, cwd },
  });
  assert.equal(removeCodexRes.statusCode, 200);
  assert.equal(existsSync(codexSkillPath), false);
});

test('cross-engine native MCP TOML/JSON parsing, secret redaction, surgical sync, and read-only native plugins/hooks/rules', async (t) => {
  const { root, cwd, home, app } = await createFixture(t);

  // Populate isolated Codex, Claude, and Antigravity native configs
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(
    join(home, '.codex', 'config.toml'),
    [
      'model = "gpt-5.3-codex"',
      'approval_policy = "on-request"',
      '',
      '[mcp_servers.codex_native]',
      'command = "node"',
      'args = ["-e", "console.log(1)"]',
      'env = { API_SECRET = "codex-top-secret" }',
      '',
      '[plugins."demo-codex@openai-curated"]',
      'enabled = true',
      '',
    ].join('\n'),
    'utf8',
  );

  await writeFile(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        claude_native: {
          type: 'http',
          url: 'https://example.invalid/mcp',
          headers: { Authorization: 'Bearer claude-secret-token' },
        },
      },
    }),
    'utf8',
  );
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      enabledPlugins: { 'superpowers@claude-plugins': true },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo check' }] }] },
    }),
    'utf8',
  );

  await mkdir(join(home, '.gemini', 'config'), { recursive: true });
  await writeFile(
    join(home, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        agy_native: { command: 'node', args: ['--version'], env: { GEMINI_SECRET: 'agy-secret-val' } },
      },
    }),
    'utf8',
  );
  await mkdir(join(cwd, '.agent', 'rules'), { recursive: true });
  await writeFile(join(cwd, '.agent', 'rules', 'security.md'), '# Security Rule\nDo not leak.', 'utf8');

  // 1. Snapshot discovers all native MCPs + read-only plugins/hooks/rules and NEVER leaks secrets
  const snapRes = await app.inject({
    method: 'GET',
    url: `/custom/resources?cwd=${encodeURIComponent(cwd)}`,
    headers,
  });
  assert.equal(snapRes.statusCode, 200);
  const rawBody = snapRes.body;
  assert.equal(rawBody.includes('codex-top-secret'), false);
  assert.equal(rawBody.includes('claude-secret-token'), false);
  assert.equal(rawBody.includes('agy-secret-val'), false);

  const snap = snapRes.json<CustomResourcesSnapshot>();
  const codexNativeMcp = snap.mcpServers.find((m) => m.name === 'codex_native' && m.harness === 'codex');
  assert.ok(codexNativeMcp);
  assert.equal(codexNativeMcp.env.find((e) => e.key === 'API_SECRET')?.hasValue, true);
  assert.equal(snap.mcpServers.some((m) => m.name === 'claude_native' && m.harness === 'claude-code'), true);
  assert.equal(snap.mcpServers.some((m) => m.name === 'agy_native' && m.harness === 'antigravity'), true);

  const nativePlugin = snap.extensions.find((e) => e.kind === 'plugin' && e.harness === 'claude-code');
  const nativeHook = snap.extensions.find((e) => e.kind === 'hook' && e.harness === 'claude-code');
  const nativeRule = snap.extensions.find((e) => e.kind === 'rule' && e.harness === 'antigravity');
  assert.ok(nativePlugin && !nativePlugin.editable && !nativePlugin.removable);
  assert.ok(nativeHook && !nativeHook.editable && !nativeHook.removable);
  assert.ok(nativeRule && !nativeRule.editable && !nativeRule.removable);

  // Mutating read-only native extension/plugin/hook must return 403
  assert.equal((await app.inject({
    method: 'POST',
    url: '/custom/extensions/toggle',
    headers,
    payload: { id: nativePlugin.id, enabled: false, scope: 'global', cwd },
  })).statusCode, 403, '/custom/extensions/toggle should return 403 for read-only plugin');
  assert.equal((await app.inject({
    method: 'POST',
    url: '/custom/extensions/remove',
    headers,
    payload: { id: nativePlugin.id, scope: 'global', cwd },
  })).statusCode, 403, '/custom/extensions/remove should return 403 for read-only plugin');

  // 2. Save Echora project MCP with secret, preserve via keepExisting=true, and sync surgically to Codex/Claude/Antigravity
  await mkdir(join(cwd, '.codex'), { recursive: true });
  await writeFile(
    join(cwd, '.codex', 'config.toml'),
    'model = "gpt-5.3-codex"\napproval_policy = "on-request"\n',
    'utf8',
  );

  const addMcp = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers',
    headers,
    payload: {
      name: 'shared-mcp',
      scope: 'project',
      projectCwd: cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      env: [{ key: 'API_KEY', value: 'real-secret-999' }],
      enabled: true,
    },
  });
  assert.equal(addMcp.statusCode, 201);
  assert.equal(addMcp.body.includes('real-secret-999'), false);

  const patchMcp = await app.inject({
    method: 'PATCH',
    url: '/custom/mcp/servers/shared-mcp',
    headers,
    payload: {
      scope: 'project',
      projectCwd: cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},2000)'],
      env: [{ key: 'API_KEY', keepExisting: true }],
      enabled: true,
    },
  });
  assert.equal(patchMcp.statusCode, 200);
  const rawProjectMcp = JSON.parse(await readFile(join(cwd, '.pi', 'mcp.json'), 'utf8')) as {
    mcpServers: Record<string, { env?: Record<string, string> }>;
  };
  assert.equal(rawProjectMcp.mcpServers['shared-mcp']?.env?.API_KEY, 'real-secret-999');

  const syncMcp = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/shared-mcp/sync',
    headers,
    payload: {
      scope: 'project',
      cwd,
      targets: ['codex', 'claude-code', 'antigravity'],
    },
  });
  assert.equal(syncMcp.statusCode, 200, syncMcp.body);
  assert.equal(syncMcp.body.includes('real-secret-999'), false);

  const syncedCodexToml = await readFile(join(cwd, '.codex', 'config.toml'), 'utf8');
  assert.match(syncedCodexToml, /model = "gpt-5\.3-codex"/);
  assert.match(syncedCodexToml, /approval_policy = "on-request"/);
  assert.match(syncedCodexToml, /\[mcp_servers\.shared-mcp\]/);
  assert.equal(existsSync(join(cwd, '.mcp.json')), true);
  assert.equal(existsSync(join(cwd, '.gemini', 'mcp_config.json')), true);

  // Also test native stdio server offline via /test
  const tinyScript = join(root, 'native-tiny-mcp.mjs');
  await writeFile(
    tinyScript,
    [
      "import { createInterface } from 'node:readline';",
      "createInterface({ input: process.stdin }).on('line', (l) => {",
      '  const m = JSON.parse(l);',
      "  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'native', version: '1.0' } } }) + '\\n');",
      "  if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'native_ping', inputSchema: { type: 'object' } }] } }) + '\\n');",
      '});',
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    join(cwd, '.mcp.json'),
    JSON.stringify({ mcpServers: { claude_tiny: { command: process.execPath, args: [tinyScript] } } }),
    'utf8',
  );
  const testNative = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/claude_tiny/test',
    headers,
    payload: { scope: 'project', harness: 'claude-code', cwd },
  });
  assert.equal(testNative.statusCode, 200, testNative.body);
  const testResult = testNative.json<{ result: CustomMcpTestResult }>().result;
  assert.equal(testResult.status, 'connected');
  assert.equal(testResult.tools.some((tool) => tool.name === 'native_ping'), true);
});

test('non-Pi canonical skill removal vs symlink-only removal and project codex skill removability', async (t) => {
  const { cwd, app } = await createFixture(t);

  // 1. Create project-scoped codex-only skill -> canonical under .agents/skills/ and removable === true
  const createCanonRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/create',
    headers,
    payload: {
      scope: 'project',
      cwd,
      harness: 'codex',
      name: 'codex-canon',
      description: 'Project codex canonical skill',
      content: '# Codex Canon\nCanonical body.',
    },
  });
  assert.equal(createCanonRes.statusCode, 201, createCanonRes.body);
  const canonSnap = createCanonRes.json<CustomResourcesSnapshot>();
  const canonItem = canonSnap.skills.find((s) => s.name === 'codex-canon');
  assert.ok(canonItem, 'codex-canon should appear in snapshot');
  assert.equal(canonItem.removable, true, 'project codex skill under .agents/skills must be removable');

  const canonPath = join(cwd, '.agents/skills/codex-canon/SKILL.md');
  assert.equal(existsSync(canonPath), true);

  // 2. Sync to Pi -> creates .pi/skills/codex-canon symlink
  const syncRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/sync',
    headers,
    payload: { path: canonPath, targets: ['pi'], scope: 'project', cwd },
  });
  assert.equal(syncRes.statusCode, 200, syncRes.body);
  const piSymlinkDir = join(cwd, '.pi/skills/codex-canon');
  assert.equal((await lstat(piSymlinkDir)).isSymbolicLink(), true);

  // 3. Delete by canonical .agents/skills path -> deletes BOTH canonical dir and .pi/skills symlink
  const removeCanonRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/remove',
    headers,
    payload: { path: canonPath, cwd },
  });
  assert.equal(removeCanonRes.statusCode, 200, removeCanonRes.body);
  assert.equal(existsSync(join(cwd, '.agents/skills/codex-canon')), false, 'canonical directory must be deleted');
  assert.equal(existsSync(piSymlinkDir), false, 'synced .pi symlink must be cleaned up');

  // 4. Create another project codex skill, sync to pi & claude-code, delete ONLY via .pi symlink -> canonical & sibling survive
  const createKeepRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/create',
    headers,
    payload: {
      scope: 'project',
      cwd,
      harness: 'codex',
      name: 'codex-keep',
      description: 'Keep canonical on symlink removal',
      content: '# Codex Keep',
    },
  });
  assert.equal(createKeepRes.statusCode, 201, createKeepRes.body);
  const keepCanonPath = join(cwd, '.agents/skills/codex-keep/SKILL.md');
  const syncKeepRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/sync',
    headers,
    payload: { path: keepCanonPath, targets: ['pi', 'claude-code'], scope: 'project', cwd },
  });
  assert.equal(syncKeepRes.statusCode, 200, syncKeepRes.body);

  const removePiSymlinkRes = await app.inject({
    method: 'POST',
    url: '/custom/skills/remove',
    headers,
    payload: { path: join(cwd, '.pi/skills/codex-keep/SKILL.md'), cwd },
  });
  assert.equal(removePiSymlinkRes.statusCode, 200, removePiSymlinkRes.body);
  assert.equal(existsSync(join(cwd, '.pi/skills/codex-keep')), false, 'requested .pi symlink must be removed');
  assert.equal(existsSync(keepCanonPath), true, 'canonical .agents skill must remain intact');
  assert.equal(existsSync(join(cwd, '.claude/skills/codex-keep/SKILL.md')), true, 'sibling .claude symlink must remain intact');
});

test('parseCodexConfigToml preserves section path across multi-line dotted keys and rejects unclosed single-line quotes/EOF assignments', () => {
  const dotted = parseCodexConfigToml([
    '[mcp_servers.alpha]',
    'command = "node"',
    'env.TOKEN = [',
    '  "a",',
    '  "b"',
    ']',
    'enabled = false',
  ].join('\n'));
  assert.equal(dotted.errors.length, 0);
  assert.equal(dotted.mcpServers.alpha?.command, 'node');
  assert.equal(dotted.mcpServers.alpha?.env?.TOKEN, 'a,b');
  assert.equal(dotted.mcpServers.alpha?.enabled, false);

  const malformed = parseCodexConfigToml([
    '[unclosed_header',
    'command = "oops',
    '[mcp_servers.ok]',
    'command = "node"',
    'args = [',
  ].join('\n'));
  assert.equal(malformed.mcpServers.ok?.command, 'node');
  assert.equal(malformed.mcpServers.ok?.args, undefined);
  assert.equal(malformed.errors.length, 3);

  const unclosedInArray = parseCodexConfigToml([
    '[mcp_servers.bad]',
    'args = [',
    '  "unclosed',
    '[mcp_servers.after]',
    'command = "python"',
  ].join('\n'));
  assert.equal(unclosedInArray.mcpServers.after?.command, 'python');
  assert.ok(unclosedInArray.errors.some((e) => e.includes('unclosed string literal')));
});

test('parseCodexConfigToml and removeCodexTomlMcpServer handle multi-line strings, hashes, quote runs, and line-ending backslashes', () => {
  // Challenger 4.2: multi-line basic & literal strings preserving content
  const multilineBasicAndLiteral = parseCodexConfigToml([
    '[mcp_servers.alpha]',
    'command = """',
    'node"""',
    "cwd = '''",
    "/tmp/work'''",
    'enabled = true',
  ].join('\n'));
  assert.equal(multilineBasicAndLiteral.errors.length, 0);
  assert.equal(multilineBasicAndLiteral.mcpServers.alpha?.command, 'node');
  assert.equal(multilineBasicAndLiteral.mcpServers.alpha?.cwd, '/tmp/work');
  assert.equal(multilineBasicAndLiteral.mcpServers.alpha?.enabled, true);

  // Challenger 4.3: `#` inside multi-line string must NOT be treated as comment, newlines preserved
  const multilineWithHash = parseCodexConfigToml([
    '[mcp_servers.alpha]',
    'env.NOTE = """',
    'hello # not a comment',
    'world',
    '"""',
    'enabled = false',
  ].join('\n'));
  assert.equal(multilineWithHash.errors.length, 0);
  assert.equal(multilineWithHash.mcpServers.alpha?.env?.NOTE, 'hello # not a comment\nworld\n');
  assert.equal(multilineWithHash.mcpServers.alpha?.enabled, false);

  // Challenger 4.4: odd inner `"` before closing `"""` + `# [comment`
  const innerQuoteAndComment = parseCodexConfigToml([
    '[mcp_servers.alpha]',
    'env.MSG = """say "hi """ # [comment',
    'command = "node"',
  ].join('\n'));
  assert.equal(innerQuoteAndComment.errors.length, 0);
  assert.equal(innerQuoteAndComment.mcpServers.alpha?.env?.MSG, 'say "hi ');
  assert.equal(innerQuoteAndComment.mcpServers.alpha?.command, 'node');

  // Challenger 4.5: 4-quote closing run `""""` (embedded `"` + closing `"""`)
  const fourQuoteRun = parseCodexConfigToml([
    '[mcp_servers.alpha]',
    'env.Q = """a""""',
    'command = "node"',
  ].join('\n'));
  assert.equal(fourQuoteRun.errors.length, 0);
  assert.equal(fourQuoteRun.mcpServers.alpha?.env?.Q, 'a"');
  assert.equal(fourQuoteRun.mcpServers.alpha?.command, 'node');

  // Multi-line array with inline comments and multi-line string elements
  const multilineArray = parseCodexConfigToml([
    '[mcp_servers.alpha]',
    'args = [',
    '  "a", # comment',
    '  """b, "c" """',
    ']',
  ].join('\n'));
  assert.equal(multilineArray.errors.length, 0);
  assert.deepEqual(multilineArray.mcpServers.alpha?.args, ['a', 'b, "c" ']);

  // Line-ending backslash inside """ trimming whitespace and newlines without escaping closing """
  const lineEndingBackslash = parseCodexConfigToml([
    '[mcp_servers.alpha]',
    'env.TRIM = """hello \\',
    '  """',
    'enabled = true',
  ].join('\n'));
  assert.equal(lineEndingBackslash.errors.length, 0);
  assert.equal(lineEndingBackslash.mcpServers.alpha?.env?.TRIM, 'hello ');
  assert.equal(lineEndingBackslash.mcpServers.alpha?.enabled, true);

  // removeCodexTomlMcpServer must ignore `[mcp_servers.*]` text inside multi-line strings
  const tomlWithFakeSection = [
    '[mcp_servers.alpha]',
    'env.NOTE = """',
    '[mcp_servers.beta]',
    '"""',
    '',
    '[mcp_servers.beta]',
    'command = "python"',
    '',
  ].join('\n');

  const removedBeta = removeCodexTomlMcpServer(tomlWithFakeSection, 'beta');
  assert.equal(removedBeta.removed, true);
  assert.ok(removedBeta.content.includes('[mcp_servers.alpha]'));
  assert.ok(removedBeta.content.includes('env.NOTE = """\n[mcp_servers.beta]\n"""'));
  assert.equal(removedBeta.content.includes('command = "python"'), false);

  const removedAlpha = removeCodexTomlMcpServer(tomlWithFakeSection, 'alpha');
  assert.equal(removedAlpha.removed, true);
  assert.equal(removedAlpha.content.includes('[mcp_servers.alpha]'), false);
  assert.ok(removedAlpha.content.includes('[mcp_servers.beta]\ncommand = "python"'));
});

test('removeCodexTomlMcpServer recovers cleanly after stray unmatched closing delimiters before [mcp_servers.target]', () => {
  const withStrayBracket = [
    '[mcp_servers.first]',
    'args = ["ok"]]',
    '',
    '[mcp_servers.target]',
    'command = "node"',
    '',
    '[mcp_servers.after]',
    'command = "python"',
    '',
  ].join('\n');

  const bracketRes = removeCodexTomlMcpServer(withStrayBracket, 'target');
  assert.equal(bracketRes.removed, true);
  assert.ok(bracketRes.content.includes('[mcp_servers.first]'));
  assert.equal(bracketRes.content.includes('[mcp_servers.target]'), false);
  assert.equal(bracketRes.content.includes('command = "node"'), false);
  assert.ok(bracketRes.content.includes('[mcp_servers.after]\ncommand = "python"'));

  const withStrayBrace = [
    '[mcp_servers.first]',
    'env = { A = "1" }}',
    '',
    '[mcp_servers.target]',
    'command = "node"',
    'args = ["ok"]]',
    '',
    '[mcp_servers.after]',
    'command = "python"',
    '',
  ].join('\n');

  const braceRes = removeCodexTomlMcpServer(withStrayBrace, 'target');
  assert.equal(braceRes.removed, true);
  assert.ok(braceRes.content.includes('[mcp_servers.first]'));
  assert.equal(braceRes.content.includes('[mcp_servers.target]'), false);
  assert.equal(braceRes.content.includes('command = "node"'), false);
  assert.ok(braceRes.content.includes('[mcp_servers.after]\ncommand = "python"'));
});

test('installExtension expands ~ against isolated homedir and syncMcpServer handles enabled: false safely for Claude/Antigravity', async (t) => {
  const { root, cwd, home, app } = await createFixture(t, { id: 'local', allowedRoots: [tmpdir()] });

  // 1. installExtension("~/home-ext.ts") resolves against isolated `this.home`
  const homeExtPath = join(home, 'home-ext.ts');
  await writeFile(
    homeExtPath,
    `export default function (pi: any) {
  pi.registerTool({
    name: 'home_ping',
    description: 'Home extension tool',
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: 'ok' }] }; },
  });
}
`,
    'utf8',
  );
  const installHomeExt = await app.inject({
    method: 'POST',
    url: '/custom/extensions/install',
    headers,
    payload: { scope: 'global', source: '~/home-ext.ts' },
  });
  assert.equal(installHomeExt.statusCode, 201, installHomeExt.body);
  const extItem = installHomeExt.json<CustomResourcesSnapshot>().extensions.find(e => e.path === homeExtPath);
  assert.ok(extItem, 'extension installed via ~/ must resolve to isolated home');
  assert.equal(extItem.tools.some(tool => tool.name === 'home_ping'), true);

  // 2. Create enabled MCP server, sync to codex/claude-code/antigravity, then disable and re-sync
  const addRes = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers',
    headers,
    payload: {
      name: 'toggle-sync-srv',
      scope: 'project',
      projectCwd: cwd,
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', '1'],
      enabled: true,
    },
  });
  assert.equal(addRes.statusCode, 201, addRes.body);

  const syncEnabled = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/toggle-sync-srv/sync',
    headers,
    payload: { scope: 'project', cwd, targets: ['codex', 'claude-code', 'antigravity'] },
  });
  assert.equal(syncEnabled.statusCode, 200, syncEnabled.body);
  assert.equal(
    Boolean((JSON.parse(await readFile(join(cwd, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> }).mcpServers?.['toggle-sync-srv']),
    true,
  );
  assert.equal(
    Boolean((JSON.parse(await readFile(join(cwd, '.gemini', 'mcp_config.json'), 'utf8')) as { mcpServers?: Record<string, unknown> }).mcpServers?.['toggle-sync-srv']),
    true,
  );

  // Also test global ~/.claude.json cleanup when global disabled server is synced
  const addGlobalDisabled = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers',
    headers,
    payload: {
      name: 'global-disabled-srv',
      scope: 'global',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', '1'],
      enabled: false,
    },
  });
  assert.equal(addGlobalDisabled.statusCode, 201, addGlobalDisabled.body);
  const syncGlobalDisabled = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/global-disabled-srv/sync',
    headers,
    payload: { scope: 'global', targets: ['codex', 'claude-code', 'antigravity'] },
  });
  assert.equal(syncGlobalDisabled.statusCode, 200, syncGlobalDisabled.body);
  assert.equal(existsSync(join(home, '.claude.json')), false, 'disabled global server must not create active entry in ~/.claude.json');
  assert.equal(existsSync(join(home, '.gemini', 'config', 'mcp_config.json')), false, 'disabled global server must not create active entry in ~/.gemini/config/mcp_config.json');

  // Toggle project server off and re-sync -> Codex gets enabled = false, Claude & Antigravity remove active entries!
  const toggleOff = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/toggle-sync-srv/toggle',
    headers,
    payload: { enabled: false, scope: 'project', cwd },
  });
  assert.equal(toggleOff.statusCode, 200, toggleOff.body);

  const syncDisabled = await app.inject({
    method: 'POST',
    url: '/custom/mcp/servers/toggle-sync-srv/sync',
    headers,
    payload: { scope: 'project', cwd, targets: ['codex', 'claude-code', 'antigravity'] },
  });
  assert.equal(syncDisabled.statusCode, 200, syncDisabled.body);

  const codexParsed = parseCodexConfigToml(await readFile(join(cwd, '.codex', 'config.toml'), 'utf8'));
  assert.equal(codexParsed.mcpServers['toggle-sync-srv']?.enabled, false);
  const claudeAfter = JSON.parse(await readFile(join(cwd, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
  assert.equal('toggle-sync-srv' in (claudeAfter.mcpServers ?? {}), false, 'disabled server must be removed from .mcp.json');
  const agyAfter = JSON.parse(await readFile(join(cwd, '.gemini', 'mcp_config.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
  assert.equal('toggle-sync-srv' in (agyAfter.mcpServers ?? {}), false, 'disabled server must be removed from .gemini/mcp_config.json');
  assert.ok(root);
});
