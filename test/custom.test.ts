import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

async function createFixture(t: TestContext, deviceOverride?: { id?: string; allowedRoots?: string[] }) {
  const root = await mkdtemp(join(tmpdir(), 'echora-custom-test-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
  ]);
  const server = await createServer({
    dataDir,
    agentDir,
    token,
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
  return { root, dataDir, agentDir, cwd, app: server.app };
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
