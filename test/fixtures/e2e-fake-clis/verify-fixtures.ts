import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { access, constants, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import {
  assertGlobalConfigsUntouched,
  createIsolatedE2eEnv,
  gitInitRepo,
  snapshotGlobalConfigs,
} from './env.js';
import { installFakeCliBinaries, readFakeCliLogs } from './fake-bin.js';

const execFileAsync = promisify(execFile);

interface JsonRpcLine {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function startMockHttpMcpServer(expectedToken: string) {
  const calls: Array<{ method: string; tool?: string; args?: unknown; auth?: string }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const msg = JSON.parse(raw) as { id?: number; method: string; params?: { name?: string; arguments?: unknown } };
    if (msg.method === 'initialize') {
      calls.push({ method: msg.method, auth });
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mock-mcp-sess-1' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'echora_host_mock', version: '1.0.0' },
          },
        }),
      );
      return;
    }
    if (msg.method === 'notifications/initialized') {
      calls.push({ method: msg.method, auth });
      res.writeHead(202).end();
      return;
    }
    if (msg.method === 'tools/call') {
      calls.push({
        method: msg.method,
        tool: msg.params?.name,
        args: msg.params?.arguments,
        auth,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: msg.params?.name }) }],
            isError: false,
          },
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp/host`,
    calls,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
    },
  };
}

class StdioJsonRpcPeer {
  readonly proc;
  readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly invalidJsonLines: string[] = [];
  private nextId = 1;
  private pending = new Map<string | number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private serverRequests: Array<{ id: string | number; method: string; params: Record<string, unknown> }> = [];
  private requestHandler?: (req: { id: string | number; method: string; params: Record<string, unknown> }) => Record<string, unknown> | Promise<Record<string, unknown>>;

  constructor(
    bin: string,
    args: string[],
    env: Record<string, string>,
    cwd: string,
    onServerRequest?: (req: { id: string | number; method: string; params: Record<string, unknown> }) => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) {
    this.requestHandler = onServerRequest;
    this.proc = spawn(bin, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = createInterface({ input: this.proc.stdout });
    rl.on('line', async line => {
      const t = line.trim();
      if (!t || !t.startsWith('{')) return;
      let msg: JsonRpcLine;
      try {
        msg = JSON.parse(t) as JsonRpcLine;
      } catch {
        this.invalidJsonLines.push(t);
        return;
      }
      if (msg.method && msg.id !== undefined) {
        this.serverRequests.push({ id: msg.id, method: msg.method, params: msg.params ?? {} });
        if (this.requestHandler) {
          const result = await this.requestHandler({ id: msg.id, method: msg.method, params: msg.params ?? {} });
          this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
        }
        return;
      }
      if (msg.method) {
        this.notifications.push({ method: msg.method, params: msg.params ?? {} });
        return;
      }
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
          else p.resolve(msg.result ?? {});
        }
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  get handledServerRequests() {
    return this.serverRequests;
  }

  async waitForExit(): Promise<number | null> {
    return new Promise(resolveExit => {
      if (this.proc.exitCode !== null) {
        resolveExit(this.proc.exitCode);
        return;
      }
      this.proc.once('exit', code => resolveExit(code));
    });
  }

  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

async function verifyCodex(bin: string, env: Record<string, string>, cwd: string, mcpUrl: string, mcpToken: string) {
  const ver = await execFileAsync(bin, ['--version'], { env, cwd });
  assert.equal(ver.stdout.trim(), 'codex-cli 0.173.0');

  const peer = new StdioJsonRpcPeer(
    bin,
    [
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      `mcp_servers.echora_host.url="${mcpUrl}"`,
      '-c',
      'mcp_servers.echora_host.bearer_token_env_var="ECHORA_TEST_MCP_TOKEN"',
    ],
    { ...env, ECHORA_TEST_MCP_TOKEN: mcpToken },
    cwd,
    req => {
      if (req.method === 'item/commandExecution/requestApproval') return { decision: 'accept' };
      if (req.method === 'item/fileChange/requestApproval') return { decision: 'accept' };
      if (req.method === 'item/tool/requestUserInput') return { answers: { q1: { answers: ['Squash'] } } };
      if (req.method === 'mcpServer/elicitation/request') return { action: 'accept', content: { target: 'prod' }, _meta: null };
      return {};
    },
  );

  const init = await peer.request('initialize', {
    clientInfo: { name: 'verify-fixtures', version: '1.0.0' },
    capabilities: { experimentalApi: true },
  });
  assert.equal(init.userAgent, 'codex-cli/0.173.0');
  peer.notify('initialized');

  const models = await peer.request('model/list');
  assert.ok(Array.isArray(models.data) && models.data.length >= 1);

  const acct = await peer.request('account/read');
  assert.equal(acct.requiresOpenaiAuth, false);

  const limits = await peer.request('account/rateLimits/read');
  assert.equal(limits.ordinaryUsageAllowed, true);

  const startRes = await peer.request('thread/start', { cwd, model: 'gpt-5.3-codex', approvalPolicy: 'on-request' });
  const threadId = (startRes.thread as { id: string }).id;
  assert.ok(threadId.startsWith('thread_'));

  await peer.request('turn/start', {
    threadId,
    effort: 'high',
    input: [
      {
        type: 'text',
        text: '[fake:plan] [fake:approve-cmd] [fake:approve-file] [fake:ask-input] [fake:elicit] [fake:mcp:browser:{"action":"new_tab","tags":["alpha","beta"]}]',
      },
    ],
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (peer.notifications.some(n => n.method === 'turn/completed')) break;
    await new Promise(r => setTimeout(r, 25));
  }

  const methods = peer.notifications.map(n => n.method);
  assert.ok(methods.includes('turn/plan/updated'));
  assert.ok(methods.includes('item/reasoning/textDelta'));
  assert.ok(methods.includes('item/fileChange/patchUpdated'));
  assert.ok(methods.includes('turn/diff/updated'));
  assert.ok(methods.includes('item/agentMessage/delta'));
  assert.ok(methods.includes('thread/tokenUsage/updated'));
  assert.ok(methods.includes('turn/completed'));
  assert.equal(peer.handledServerRequests.length, 4);

  const forkRes = await peer.request('thread/fork', { threadId });
  assert.notEqual((forkRes.thread as { id: string }).id, threadId);

  await peer.request('thread/compact/start', { threadId });
  const compactDeadline = Date.now() + 3_000;
  while (Date.now() < compactDeadline) {
    if (peer.notifications.some(n => n.method === 'thread/compacted')) break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(peer.notifications.some(n => n.method === 'thread/compacted'));

  // Crash -> restart -> thread/resume
  await peer.request('turn/start', { threadId, input: [{ type: 'text', text: '[fake:crash]' }] });
  const exitCode = await peer.waitForExit();
  assert.equal(exitCode, 137);

  const peer2 = new StdioJsonRpcPeer(bin, ['app-server', '--listen', 'stdio://'], env, cwd);
  await peer2.request('initialize', { clientInfo: { name: 'verify-fixtures', version: '1.0.0' }, capabilities: null });
  peer2.notify('initialized');
  const resumed = await peer2.request('thread/resume', { threadId });
  assert.equal((resumed.thread as { id: string }).id, threadId);
  peer2.close();

  // Unauthenticated check
  const peerUnauth = new StdioJsonRpcPeer(
    bin,
    ['app-server', '--listen', 'stdio://'],
    { ...env, ECHORA_FAKE_CODEX_AUTH: 'unauthenticated' },
    cwd,
  );
  await peerUnauth.request('initialize', { clientInfo: { name: 'verify', version: '1.0.0' }, capabilities: null });
  const unauthAcct = await peerUnauth.request('account/read');
  assert.equal(unauthAcct.requiresOpenaiAuth, true);
  peerUnauth.close();
}

async function verifyClaude(bin: string, env: Record<string, string>, cwd: string, mcpUrl: string, mcpToken: string) {
  const ver = await execFileAsync(bin, ['--version'], { env, cwd });
  assert.equal(ver.stdout.trim(), '2.1.328 (Claude Code)');

  const authOk = await execFileAsync(bin, ['auth', 'status', '--json'], { env, cwd });
  assert.equal((JSON.parse(authOk.stdout) as { loggedIn: boolean }).loggedIn, true);

  const authNo = await execFileAsync(bin, ['auth', 'status', '--json'], {
    env: { ...env, ECHORA_FAKE_CLAUDE_AUTH: 'unauthenticated' },
    cwd,
  });
  assert.equal((JSON.parse(authNo.stdout) as { loggedIn: boolean }).loggedIn, false);

  const mcpConfig = JSON.stringify({
    mcpServers: {
      echora_host: {
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: `Bearer ${mcpToken}` },
      },
    },
  });

  const proc = spawn(
    bin,
    [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--forward-subagent-text',
      '--permission-prompts',
      'host',
      '--mcp-config',
      mcpConfig,
    ],
    { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const frames: Array<Record<string, unknown>> = [];
  const invalidJsonLines: string[] = [];
  const rl = createInterface({ input: proc.stdout });
  rl.on('line', line => {
    const t = line.trim();
    if (!t) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(t) as Record<string, unknown>;
    } catch {
      invalidJsonLines.push(t);
      return;
    }
    frames.push(frame);
    if (frame.type === 'control_request') {
      const reqId = String(frame.request_id);
      const inner = frame.request as { tool_name?: string; input?: Record<string, unknown> };
      if (inner.tool_name === 'AskUserQuestion') {
        proc.stdin.write(
          `${JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: reqId,
              response: {
                behavior: 'allow',
                updatedInput: { ...(inner.input ?? {}), answers: { 'Which test runner should I use?': 'playwright' } },
              },
            },
          })}\n`,
        );
      } else {
        proc.stdin.write(
          `${JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: reqId,
              response: { behavior: 'allow', updatedInput: inner.input ?? {} },
            },
          })}\n`,
        );
      }
    }
  });

  proc.stdin.write(
    `${JSON.stringify({
      type: 'control_request',
      request_id: 'init_1',
      request: { subtype: 'initialize' },
    })}\n`,
  );
  proc.stdin.write(
    `${JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[fake:plan] [fake:approve-cmd] [fake:approve-file] [fake:ask-input] [fake:subagent] [fake:mcp:schedule:{"action":"list"}]',
          },
        ],
      },
    })}\n`,
  );

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (frames.some(f => f.type === 'result')) break;
    await new Promise(r => setTimeout(r, 25));
  }

  const initFrame = frames.find(f => f.type === 'system' && f.subtype === 'init');
  assert.ok(initFrame && typeof initFrame.session_id === 'string');
  const sessionId = String(initFrame.session_id);
  assert.ok(frames.some(f => f.type === 'stream_event'));
  assert.ok(frames.some(f => f.parent_tool_use_id !== null && f.parent_tool_use_id !== undefined));
  assert.ok(
    frames.some(
      f => f.type === 'control_request' && (f.request as { tool_name?: string })?.tool_name === 'Edit',
    ),
    'Expected fake-claude to emit Edit can_use_tool control_request on [fake:approve-file]',
  );
  const resultFrame = frames.find(f => f.type === 'result') as { modelUsage?: Record<string, { inputTokens: number }> } | undefined;
  assert.ok(resultFrame?.modelUsage && Object.keys(resultFrame.modelUsage).length >= 2);
  const turn1ModelTokens = Object.values(resultFrame.modelUsage)[0]!.inputTokens;

  // Nested JSON array MCP payload (T4-01 spawn_batch regression test)
  const framesBeforeBatch = frames.length;
  const spawnBatchPayload = {
    action: 'spawn_batch',
    workers: [
      { title: 'Codex Worker', harness: 'codex', prompt: 'Implement module A [x]' },
      { title: 'Claude Worker', harness: 'claude-code', prompt: 'Implement module B' },
    ],
  };
  proc.stdin.write(
    `${JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `[fake:mcp:worktree_worker:${JSON.stringify(spawnBatchPayload)}]`,
          },
        ],
      },
    })}\n`,
  );
  const batchDeadline = Date.now() + 10_000;
  while (Date.now() < batchDeadline) {
    if (frames.slice(framesBeforeBatch).some(f => f.type === 'result')) break;
    await new Promise(r => setTimeout(r, 25));
  }
  const batchResult = frames.slice(framesBeforeBatch).find(f => f.type === 'result') as { modelUsage?: Record<string, { inputTokens: number }> } | undefined;
  assert.ok(batchResult);
  const turn2ModelTokens = Object.values(batchResult.modelUsage ?? {})[0]?.inputTokens ?? 0;
  assert.ok(turn2ModelTokens > turn1ModelTokens, `Expected cumulative modelUsage on Turn 2 (${turn2ModelTokens} > ${turn1ModelTokens})`);

  // Broken stdout JSON line resilience check ([fake:invalid-json])
  const framesBeforeInvalid = frames.length;
  proc.stdin.write(
    `${JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Resilience check [fake:invalid-json]' }],
      },
    })}\n`,
  );
  const invalidDeadline = Date.now() + 10_000;
  while (Date.now() < invalidDeadline) {
    if (frames.slice(framesBeforeInvalid).some(f => f.type === 'result')) break;
    await new Promise(r => setTimeout(r, 25));
  }
  const invalidResult = frames.slice(framesBeforeInvalid).find(f => f.type === 'result');
  assert.ok(invalidResult && invalidResult.subtype === 'success' && invalidResult.is_error === false);
  assert.ok(
    invalidJsonLines.includes('{broken-json-line-for-resilience-test'),
    'Expected fake-claude to emit {broken-json-line-for-resilience-test on [fake:invalid-json]',
  );

  // Mid-interaction interrupt check (control_request interrupted -> terminal error_during_execution result)
  const interruptProc = spawn(
    bin,
    ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--permission-prompts', 'host'],
    { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const interruptFrames: Array<Record<string, unknown>> = [];
  let sentInterrupt = false;
  createInterface({ input: interruptProc.stdout }).on('line', l => {
    const t = l.trim();
    if (!t) return;
    try {
      const f = JSON.parse(t) as Record<string, unknown>;
      interruptFrames.push(f);
      if (f.type === 'control_request' && !sentInterrupt) {
        sentInterrupt = true;
        interruptProc.stdin.write(
          `${JSON.stringify({ type: 'control_request', request_id: 'int_1', request: { subtype: 'interrupt' } })}\n`,
        );
      }
    } catch {
      // ignore
    }
  });
  interruptProc.stdin.write(
    `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'Interrupt mid approval [fake:approve-cmd]' }] },
    })}\n`,
  );
  const intDeadline = Date.now() + 5_000;
  while (Date.now() < intDeadline) {
    if (interruptFrames.some(f => f.type === 'result')) break;
    await new Promise(r => setTimeout(r, 20));
  }
  const intResult = interruptFrames.find(f => f.type === 'result');
  assert.ok(intResult && intResult.subtype === 'error_during_execution' && intResult.is_error === true, 'Expected terminal error result after mid-interaction interrupt');
  interruptProc.stdin.end();
  interruptProc.kill();

  // Crash -> resume -> fork
  proc.stdin.write(
    `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '[fake:crash]' }] },
    })}\n`,
  );
  const crashCode = await new Promise<number | null>(r => proc.once('exit', code => r(code)));
  assert.equal(crashCode, 137);

  const resumedProc = spawn(
    bin,
    [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--resume',
      sessionId,
      '--fork-session',
    ],
    { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const forkedInit = await new Promise<Record<string, unknown>>(resolveInit => {
    const rl2 = createInterface({ input: resumedProc.stdout });
    rl2.on('line', l => {
      const f = JSON.parse(l) as Record<string, unknown>;
      if (f.type === 'system' && f.subtype === 'init') resolveInit(f);
    });
  });
  assert.notEqual(forkedInit.session_id, sessionId);
  resumedProc.stdin.end();
  resumedProc.kill();
}

async function verifyAgy(bin: string, env: Record<string, string>, cwd: string, mcpUrl: string, mcpToken: string) {
  const ver = await execFileAsync(bin, ['--version'], { env, cwd });
  assert.equal(ver.stdout.trim(), '1.5.22');

  const modelsOut = await execFileAsync(bin, ['models'], { env, cwd });
  assert.ok((JSON.parse(modelsOut.stdout) as { models: unknown[] }).models.length >= 1);

  const peer = new StdioJsonRpcPeer(bin, ['acp', '--process-per-session'], env, cwd, req => {
    if (req.method === 'session/request_permission') {
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
    }
    if (req.method === 'elicitation/create') {
      return { action: 'accept', content: { env: 'staging' } };
    }
    return {};
  });

  const init = await peer.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
    clientInfo: { name: 'verify-fixtures', version: '1.0.0' },
  });
  assert.equal(init.protocolVersion, 1);

  const sess = await peer.request('session/new', {
    cwd,
    mcpServers: [
      {
        name: 'echora_host',
        type: 'http',
        url: mcpUrl,
        headers: [{ name: 'Authorization', value: `Bearer ${mcpToken}` }],
      },
    ],
  });
  const sessionId = String(sess.sessionId);
  assert.ok(sessionId.startsWith('agy_conv_'));

  await peer.request('session/set_mode', { sessionId, modeId: 'accept-edits' });
  await peer.request('session/set_config_option', { sessionId, configId: 'thinking_level', value: 'extra' });

  const promptRes = await peer.request('session/prompt', {
    sessionId,
    prompt: [
      {
        type: 'text',
        text: '[fake:plan] [fake:approve-file] [fake:elicit] [fake:subagent] [fake:mcp:worktree_worker:{"action":"list"}]',
      },
      {
        type: 'resource',
        resource: { uri: 'file:///README.md', mimeType: 'text/markdown', text: '# Echora' },
      },
    ],
  });
  assert.equal(promptRes.stopReason, 'end_turn');

  const updateTypes = peer.notifications
    .filter(n => n.method === 'session/update')
    .map(n => (n.params.update as { sessionUpdate?: string })?.sessionUpdate);
  assert.ok(updateTypes.includes('agent_thought_chunk'));
  assert.ok(updateTypes.includes('plan'));
  assert.ok(updateTypes.includes('tool_call'));
  assert.ok(updateTypes.includes('tool_call_update'));
  assert.ok(updateTypes.includes('agent_message_chunk'));
  assert.ok(updateTypes.includes('usage_update'));
  assert.equal(peer.handledServerRequests.length, 2);

  // Broken stdout JSON line resilience check ([fake:invalid-json]) + Turn 2 cumulative usage_update check
  const invalidPromptRes = await peer.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'Resilience check [fake:invalid-json]' }],
  });
  assert.equal(invalidPromptRes.stopReason, 'end_turn');
  const usageUpdates = peer.notifications
    .filter(n => n.method === 'session/update' && (n.params.update as { sessionUpdate?: string })?.sessionUpdate === 'usage_update')
    .map(n => n.params.update as { used: number; _meta?: { cumulative?: boolean } });
  assert.ok(usageUpdates.length >= 2);
  assert.equal(usageUpdates[1]!._meta?.cumulative, true);
  assert.ok(usageUpdates[1]!.used > usageUpdates[0]!.used, `Expected Turn 2 cumulative usage_update to increment (${usageUpdates[1]!.used} > ${usageUpdates[0]!.used})`);
  assert.ok(
    peer.invalidJsonLines.includes('{broken-json-line-for-resilience-test'),
    'Expected fake-agy to emit {broken-json-line-for-resilience-test on [fake:invalid-json]',
  );

  // Crash -> restart -> session/load
  peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '[fake:crash]' }] }).catch(() => undefined);
  const exitCode = await peer.waitForExit();
  assert.equal(exitCode, 137);

  const peer2 = new StdioJsonRpcPeer(bin, ['acp', '--process-per-session'], env, cwd);
  await peer2.request('initialize', { protocolVersion: 1, clientInfo: { name: 'verify', version: '1.0.0' } });
  const loaded = await peer2.request('session/load', { sessionId, cwd, mcpServers: [] });
  assert.ok(loaded.modes);
  peer2.close();

  // Unauthenticated check
  const peerUnauth = new StdioJsonRpcPeer(
    bin,
    ['acp', '--process-per-session'],
    { ...env, ECHORA_FAKE_AGY_AUTH: 'unauthenticated' },
    cwd,
  );
  await peerUnauth.request('initialize', { protocolVersion: 1, clientInfo: { name: 'verify', version: '1.0.0' } });
  await assert.rejects(() => peerUnauth.request('session/new', { cwd, mcpServers: [] }), /not authenticated|-32000/);
  peerUnauth.close();
}

async function main(): Promise<void> {
  const resultsDir = resolve('test-results');
  await mkdir(resultsDir, { recursive: true });
  const root = await mkdtemp(join(resultsDir, 'verify-fixtures-'));
  const globalBefore = await snapshotGlobalConfigs();
  const mcpToken = 'echora-verify-mcp-token';
  const mockMcp = await startMockHttpMcpServer(mcpToken);

  try {
    const cwd = join(root, 'repo');
    const binDir = join(root, 'bin');
    await gitInitRepo(cwd, { 'README.md': '# Verify Fixtures\n' });
    const { env, fakeStateDir } = await createIsolatedE2eEnv(root, binDir);
    const installed = await installFakeCliBinaries(binDir, fakeStateDir);

    await verifyCodex(installed.binaries.codex!, env, cwd, mockMcp.url, mcpToken);
    await verifyClaude(installed.binaries.claude!, env, cwd, mockMcp.url, mcpToken);
    await verifyAgy(installed.binaries.agy!, env, cwd, mockMcp.url, mcpToken);

    // Verify all 3 fake CLIs actually executed loopback MCP tools/call (including nested JSON arrays)
    const toolCalls = mockMcp.calls.filter(c => c.method === 'tools/call');
    const toolNames = toolCalls.map(c => c.tool);
    assert.ok(toolNames.includes('browser'));
    assert.ok(toolNames.includes('schedule'));
    assert.ok(toolNames.includes('worktree_worker'));
    const codexBrowserCall = toolCalls.find(c => c.tool === 'browser');
    assert.deepEqual((codexBrowserCall?.args as { tags?: unknown })?.tags, ['alpha', 'beta']);
    const batchCall = toolCalls.find(
      c => c.tool === 'worktree_worker' && (c.args as { action?: string })?.action === 'spawn_batch',
    );
    assert.ok(batchCall, 'Expected worktree_worker spawn_batch MCP call with parsed nested workers array');
    const batchWorkers = (batchCall.args as { workers?: Array<{ harness?: string }> }).workers;
    assert.ok(Array.isArray(batchWorkers) && batchWorkers.length === 2);
    assert.equal(batchWorkers[0]?.harness, 'codex');
    assert.equal(batchWorkers[1]?.harness, 'claude-code');

    // Verify JSONL invocation logs exist for all 3 CLIs
    assert.ok((await readFakeCliLogs(fakeStateDir, 'codex')).length >= 2);
    assert.ok((await readFakeCliLogs(fakeStateDir, 'claude')).length >= 3);
    assert.ok((await readFakeCliLogs(fakeStateDir, 'agy')).length >= 3);

    // Verify selective omission & chmod 0o644 & corrupt version
    await installFakeCliBinaries(binDir, fakeStateDir, {
      include: ['codex', 'claude'],
      chmodOverrides: { codex: 0o644 },
      corruptVersionFor: ['claude'],
    });
    await assert.rejects(() => access(join(binDir, 'agy'), constants.F_OK));
    const codexStat = await stat(join(binDir, 'codex'));
    assert.equal(codexStat.mode & 0o777, 0o644);
    const corruptOut = await execFileAsync(join(binDir, 'claude'), ['--version'], { env, cwd });
    assert.equal(corruptOut.stdout.trim(), 'CORRUPT_VERSION_NOT_SEMVER');

    await assertGlobalConfigsUntouched(globalBefore);
    console.log('verify-fixtures: ALL CHECKS PASSED (codex, claude, agy, MCP loopback, isolation)');
  } finally {
    await mockMcp.close();
    await rm(root, { recursive: true, force: true });
  }
}

void main();
