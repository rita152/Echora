import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ContentBlock,
  type McpServer,
  type PromptResponse,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable';

const VERSION = process.env.ECHORA_MOCK_AGY_VERSION ?? '1.5.22';
const STATE_DIR = process.env.ECHORA_MOCK_AGY_STATE_DIR ?? '';
const LOG_FILE = process.env.ECHORA_MOCK_AGY_LOG_FILE ?? '';

interface StoredSession {
  sessionId: string;
  cwd: string;
  currentModeId: string;
  currentModelId: string;
  thinkingLevel: string;
  mcpServers: McpServer[];
  history: Array<{ promptText: string; replyText: string }>;
  lastCumulativeUsage?: {
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    costUsd: number;
  };
}

const memorySessions = new Map<string, StoredSession>();

function appendLog(entry: Record<string, unknown>): void {
  if (!LOG_FILE) return;
  mkdirSync(dirname(LOG_FILE), { recursive: true });
  appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`, 'utf8');
}

function sessionPath(sessionId: string): string {
  return join(STATE_DIR, `${sessionId}.json`);
}

function saveSession(session: StoredSession): void {
  memorySessions.set(session.sessionId, session);
  if (STATE_DIR) {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(sessionPath(session.sessionId), JSON.stringify(session, null, 2), 'utf8');
  }
}

function loadSession(sessionId: string): StoredSession | null {
  const mem = memorySessions.get(sessionId);
  if (mem) return mem;
  if (STATE_DIR) {
    const file = sessionPath(sessionId);
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredSession;
      memorySessions.set(sessionId, parsed);
      return parsed;
    }
  }
  return null;
}

function buildConfigOptions(session: StoredSession): SessionConfigOption[] {
  return [
    {
      id: 'thinking_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: session.thinkingLevel,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'extra', name: 'Extra' },
        { value: 'max', name: 'Max' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.currentModelId,
      options: [
        { value: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
        { value: 'gemini-3.0-flash', name: 'Gemini 3.0 Flash' },
        { value: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 Thinking' },
      ],
    },
  ];
}

function buildModes(session: StoredSession) {
  return {
    currentModeId: session.currentModeId,
    availableModes: [
      { id: 'auto', name: 'Auto' },
      { id: 'accept-edits', name: 'Accept Edits' },
      { id: 'plan', name: 'Plan' },
    ],
  };
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  } catch {
    return false;
  }
}

function parseSseOrJson(text: string, contentType: string | null): unknown {
  if (contentType?.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    const lines = text.split(/\r?\n/);
    let lastData: unknown = null;
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') {
          try {
            lastData = JSON.parse(payload);
          } catch {
            // ignore
          }
        }
      }
    }
    if (lastData !== null) return lastData;
  }
  return JSON.parse(text);
}

async function invokeMcpTool(server: McpServer, tool: string, args: Record<string, unknown>): Promise<unknown> {
  if ('type' in server && server.type === 'http') {
    if (!isLoopbackUrl(server.url)) {
      throw new Error(`Offline guard rejected non-loopback MCP URL: ${server.url}`);
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    for (const h of server.headers) {
      headers[h.name] = h.value;
    }

    const initResp = await fetch(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'mock-agy-acp', version: VERSION },
        },
      }),
    });
    if (!initResp.ok) {
      throw new Error(`MCP initialize failed: HTTP ${initResp.status}`);
    }
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    if (mcpSessionId) headers['mcp-session-id'] = mcpSessionId;

    await fetch(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    }).catch(() => undefined);

    const callResp = await fetch(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
    });
    const bodyText = await callResp.text();
    if (!callResp.ok) {
      throw new Error(`MCP tools/call failed: HTTP ${callResp.status}: ${bodyText}`);
    }
    const parsed = parseSseOrJson(bodyText, callResp.headers.get('content-type')) as {
      result?: unknown;
      error?: unknown;
    };
    if (parsed.error) {
      throw new Error(`MCP error: ${JSON.stringify(parsed.error)}`);
    }
    return parsed.result ?? parsed;
  }

  if ('command' in server) {
    return new Promise((resolve, reject) => {
      const envObj: Record<string, string> = {};
      for (const item of server.env) {
        envObj[item.name] = item.value;
      }
      const child = spawn(server.command, server.args, {
        env: { ...process.env, ...envObj },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const rl = createInterface({ input: child.stdout });
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGKILL');
          reject(new Error('Stdio MCP call timed out'));
        }
      }, 10_000);

      rl.on('line', line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: { id?: number; result?: unknown; error?: unknown };
        try {
          msg = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: unknown };
        } catch {
          return;
        }
        if (msg.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
          child.stdin.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: tool, arguments: args },
          })}\n`);
        } else if (msg.id === 2) {
          settled = true;
          clearTimeout(timer);
          child.kill();
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      });

      child.on('error', err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'mock-agy-acp', version: VERSION },
        },
      })}\n`);
    });
  }

  throw new Error(`Unsupported MCP transport: ${JSON.stringify(server)}`);
}

function summarizePromptBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .map(b => {
      if (b.type === 'text') return b.text;
      if (b.type === 'image') return `[image:${b.mimeType}]`;
      if (b.type === 'resource') return `[resource:${b.resource.uri}]`;
      if (b.type === 'resource_link') return `[resource_link:${b.uri}]`;
      return `[${b.type}]`;
    })
    .join(' ');
}

function main(): void {
  const argv = process.argv.slice(2);

  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (argv[0] === 'acp' && argv.includes('--help')) {
    process.stdout.write(
      [
        'Usage: agy acp [options]',
        '',
        'Options:',
        '  --stdio                Use stdio JSON-RPC transport (default)',
        '  --process-per-session  Serve each session from an isolated worker process',
        '  --add-dir <dir>        Additional workspace directory',
        '  --login                Interactive terminal login',
        '  -h, --help             Display help for command',
      ].join('\n') + '\n',
    );
    return;
  }

  if (argv.includes('--cwd') || argv.includes('--model')) {
    process.stderr.write(`error: unknown option in agy acp argv: ${argv.join(' ')}\n`);
    process.exit(1);
  }

  if (argv[0] !== 'acp') {
    process.stderr.write(`Unsupported subcommand: ${argv.join(' ')}\n`);
    process.exit(1);
  }

  appendLog({ type: 'spawn', argv, cwd: process.cwd() });

  const activeRuns = new Map<string, { cancelled: boolean; wake?: () => void }>();

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );

  const server = agent({ name: 'mock-agy-acp' })
    .onRequest(methods.agent.initialize, ({ params }) => {
      appendLog({ type: 'initialize', params });
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: process.env.ECHORA_MOCK_AGY_LOAD_SESSION !== 'false',
          ...(process.env.ECHORA_MOCK_AGY_RESUME_SESSION === 'true'
            ? { sessionCapabilities: { resume: {} } }
            : {}),
          promptCapabilities: {
            image: process.env.ECHORA_MOCK_AGY_IMAGE !== 'false',
            audio: false,
            embeddedContext: process.env.ECHORA_MOCK_AGY_EMBEDDED_CONTEXT !== 'false',
          },
          mcpCapabilities: {
            http: process.env.ECHORA_MOCK_AGY_MCP_HTTP !== 'false',
            sse: false,
          },
        },
        agentInfo: {
          name: 'antigravity',
          title: 'Mock Antigravity ACP',
          version: VERSION,
        },
        authMethods: [
          { id: 'oauth-personal', name: 'Google OAuth', description: 'Personal Google account' },
          { id: 'gemini-api-key', name: 'Gemini API Key', description: 'API key' },
        ],
      };
    })
    .onRequest(methods.agent.session.new, async ({ params, client }) => {
      if (process.env.ECHORA_MOCK_AGY_AUTH === 'unauthenticated') {
        throw RequestError.authRequired('Antigravity CLI is not authenticated');
      }
      const sessionId = process.env.ECHORA_MOCK_AGY_SESSION_ID ?? `agy_mock_${randomUUID()}`;
      const session: StoredSession = {
        sessionId,
        cwd: params.cwd,
        currentModeId: 'auto',
        currentModelId: 'gemini-3.1-pro',
        thinkingLevel: 'medium',
        mcpServers: params.mcpServers ?? [],
        history: [],
      };
      saveSession(session);
      appendLog({ type: 'session/new', sessionId, cwd: params.cwd, mcpServers: session.mcpServers });

      queueMicrotask(() => {
        void client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'compact', description: 'Compact conversation', input: { hint: '[instructions]' } },
              { name: 'plan', description: 'Switch to plan mode' },
              { name: 'review', description: 'Review workspace changes' },
            ],
          },
        }).catch(() => undefined);
      });

      return {
        sessionId,
        modes: buildModes(session),
        configOptions: buildConfigOptions(session),
      };
    })
    .onRequest(methods.agent.session.load, async ({ params, client }) => {
      const existing = loadSession(params.sessionId);
      if (!existing) {
        if (process.env.ECHORA_MOCK_AGY_MISSING_CODE === '-32002') {
          throw new RequestError(-32002, `Session not found: ${params.sessionId}`);
        }
        throw RequestError.invalidParams(`Conversation not found: ${params.sessionId}`);
      }
      existing.mcpServers = params.mcpServers ?? existing.mcpServers;
      saveSession(existing);
      appendLog({ type: 'session/load', sessionId: params.sessionId, mcpServers: existing.mcpServers });

      queueMicrotask(() => {
        void (async () => {
          await client.notify(methods.client.session.update, {
            sessionId: existing.sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                { name: 'compact', description: 'Compact conversation', input: { hint: '[instructions]' } },
                { name: 'plan', description: 'Switch to plan mode' },
                { name: 'review', description: 'Review workspace changes' },
              ],
            },
          });
          for (const turn of existing.history) {
            await client.notify(methods.client.session.update, {
              sessionId: existing.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: turn.replyText },
              },
            });
          }
          if (existing.lastCumulativeUsage) {
            await client.notify(methods.client.session.update, {
              sessionId: existing.sessionId,
              update: {
                sessionUpdate: 'usage_update',
                used: existing.lastCumulativeUsage.inputTokens + existing.lastCumulativeUsage.outputTokens,
                size: 1_000_000,
                cost: { amount: existing.lastCumulativeUsage.costUsd, currency: 'USD' },
                _meta: {
                  cumulative: true,
                  usage: {
                    inputTokens: existing.lastCumulativeUsage.inputTokens,
                    outputTokens: existing.lastCumulativeUsage.outputTokens,
                    cachedReadTokens: existing.lastCumulativeUsage.cachedReadTokens,
                  },
                },
              },
            });
          }
        })().catch(() => undefined);
      });

      return {
        modes: buildModes(existing),
        configOptions: buildConfigOptions(existing),
      };
    })
    .onRequest(methods.agent.session.resume, async ({ params }) => {
      const existing = loadSession(params.sessionId);
      if (!existing) {
        if (process.env.ECHORA_MOCK_AGY_MISSING_CODE === '-32002') {
          throw new RequestError(-32002, `Session not found: ${params.sessionId}`);
        }
        throw RequestError.invalidParams(`Conversation not found: ${params.sessionId}`);
      }
      existing.mcpServers = params.mcpServers ?? existing.mcpServers;
      saveSession(existing);
      appendLog({ type: 'session/resume', sessionId: params.sessionId, mcpServers: existing.mcpServers });
      return {
        modes: buildModes(existing),
        configOptions: buildConfigOptions(existing),
      };
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params, client }) => {
      const session = loadSession(params.sessionId);
      if (!session) {
        throw new RequestError(-32002, `Session not found: ${params.sessionId}`);
      }
      const value = typeof params.value === 'string' ? params.value : String(params.value);
      if (params.configId === 'model') {
        if (value === 'bad-model') {
          throw RequestError.invalidParams(`Unsupported model: ${value}`);
        }
        session.currentModelId = value;
      } else if (params.configId === 'thinking_level') {
        if (!['low', 'medium', 'high', 'extra', 'max'].includes(value)) {
          throw RequestError.invalidParams(`Unsupported thinking_level: ${value}`);
        }
        session.thinkingLevel = value;
      } else {
        throw RequestError.invalidParams(`Unknown configId: ${params.configId}`);
      }
      saveSession(session);
      appendLog({ type: 'session/set_config_option', configId: params.configId, value });
      const configOptions = buildConfigOptions(session);
      await client.notify(methods.client.session.update, {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions,
        },
      });
      return { configOptions };
    })
    .onRequest(methods.agent.session.setMode, async ({ params, client }) => {
      const session = loadSession(params.sessionId);
      if (!session) {
        throw new RequestError(-32002, `Session not found: ${params.sessionId}`);
      }
      session.currentModeId = params.modeId;
      saveSession(session);
      await client.notify(methods.client.session.update, {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: params.modeId,
        },
      });
      return {};
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      const run = activeRuns.get(params.sessionId);
      if (run) {
        run.cancelled = true;
        run.wake?.();
      }
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client, signal }) => {
      const session = loadSession(params.sessionId);
      if (!session) {
        throw new RequestError(-32002, `Session not found: ${params.sessionId}`);
      }
      const promptText = summarizePromptBlocks(params.prompt);
      appendLog({
        type: 'session/prompt',
        sessionId: params.sessionId,
        model: session.currentModelId,
        thinkingLevel: session.thinkingLevel,
        promptBlocks: params.prompt,
        promptText,
      });

      const runState = { cancelled: false, wake: undefined as (() => void) | undefined };
      activeRuns.set(session.sessionId, runState);
      const onSignalAbort = () => {
        runState.cancelled = true;
        runState.wake?.();
      };
      signal.addEventListener('abort', onSignalAbort, { once: true });

      try {
        const delayMatch = /\[mock:delay:(\d+)\]/.exec(promptText);
        if (delayMatch) {
          const ms = Number.parseInt(delayMatch[1]!, 10);
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, ms);
            runState.wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          if (runState.cancelled) {
            return { stopReason: 'cancelled' };
          }
        }

        const crashMatch = /\[mock:crash:(\d+)\]/.exec(promptText);
        if (crashMatch) {
          process.exit(Number.parseInt(crashMatch[1]!, 10) || 1);
        }

        if (promptText.includes('[mock:broken-json]')) {
          process.stdout.write('{broken-json-line-from-mock-agy\n');
        }

        if (promptText.includes('[mock:refusal]')) {
          return { stopReason: 'refusal' };
        }

        await client.notify(methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            messageId: 'msg-1',
            content: { type: 'text', text: 'Analyzing request via mock ACP...' },
          },
        });

        if (promptText.includes('[mock:plan]')) {
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'plan',
              entries: [
                { content: 'Inspect workspace', priority: 'high', status: 'completed' },
                { content: 'Apply edit', priority: 'medium', status: 'in_progress' },
              ],
            },
          });
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'plan_update',
              plan: {
                type: 'items',
                planId: 'plan-1',
                entries: [
                  { content: 'Inspect workspace', priority: 'high', status: 'completed' },
                  { content: 'Apply edit', priority: 'high', status: 'completed' },
                ],
              },
            },
          });
        }

        if (promptText.includes('[mock:tools]')) {
          const parentId = 'tc_parent_1';
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: parentId,
              title: 'Read file',
              name: 'read_file',
              kind: 'read',
              status: 'in_progress',
              rawInput: { path: join(session.cwd, 'README.md') },
            },
          });
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: parentId,
              status: 'completed',
              content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
            },
          });

          // Already completed initial tool_call with parentToolCallId & diff
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc_child_diff',
              title: 'Edit demo.ts',
              name: 'write_file',
              kind: 'edit',
              status: 'completed',
              content: [
                {
                  type: 'diff',
                  path: join(session.cwd, 'demo.ts'),
                  oldText: 'const a = 1;\n',
                  newText: 'const a = 2;\n',
                },
              ],
              _meta: { parentToolCallId: parentId },
            },
          });

          // Unseen tool_call_update
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc_unseen',
              title: 'Run echo',
              kind: 'execute',
              status: 'completed',
              rawOutput: 'echo ok',
            },
          });
        }

        let extraNotes = '';

        if (promptText.includes('[mock:permission:cancel]')) {
          const permTcId = 'tc_perm_cancel_1';
          const permCancel = new AbortController();
          const reqPromise = client.request(
            methods.client.session.requestPermission,
            {
              sessionId: session.sessionId,
              toolCall: {
                toolCallId: permTcId,
                title: 'Cancelled permission',
                name: 'edit_file',
                kind: 'edit',
              },
              options: [
                { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
              ],
            },
            { cancellationSignal: permCancel.signal, stopWaitingOnCancel: true },
          );
          await new Promise(resolve => setTimeout(resolve, 40));
          permCancel.abort();
          await reqPromise.catch(() => undefined);
          extraNotes += ' [perm-cancelled]';
        } else if (promptText.includes('[mock:permission]')) {
          const permTcId = 'tc_perm_1';
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: permTcId,
              title: 'Write config.ts',
              name: 'edit_file',
              kind: 'edit',
              status: 'pending',
              rawInput: { path: join(session.cwd, 'config.ts'), old_text: 'x=1\n', new_text: 'x=2\n' },
              locations: [{ path: join(session.cwd, 'config.ts'), line: 1 }],
            },
          });
          const permRes = await client.request(methods.client.session.requestPermission, {
            sessionId: session.sessionId,
            toolCall: {
              toolCallId: permTcId,
              title: 'Write config.ts',
              name: 'edit_file',
              kind: 'edit',
              locations: [{ path: join(session.cwd, 'config.ts'), line: 1 }],
              content: [{
                type: 'diff',
                path: join(session.cwd, 'config.ts'),
                oldText: 'x=1\n',
                newText: 'x=2\n',
              }],
            },
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
          });
          const selectedOption = permRes.outcome.outcome === 'selected' ? permRes.outcome.optionId : 'cancelled';
          const allowed = selectedOption === 'allow_once' || selectedOption === 'allow_always';
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: permTcId,
              status: allowed ? 'completed' : 'failed',
            },
          });
          extraNotes += ` [perm:${selectedOption}]`;
        }

        if (promptText.includes('[mock:elicitation:cancel]')) {
          const elicitCancel = new AbortController();
          const reqPromise = client.request(
            methods.client.elicitation.create,
            {
              sessionId: session.sessionId,
              mode: 'form',
              message: 'Cancelled elicitation',
              requestedSchema: {
                type: 'object',
                properties: {
                  confirm: { type: 'string', title: 'Confirm' },
                },
              },
            },
            { cancellationSignal: elicitCancel.signal, stopWaitingOnCancel: true },
          );
          await new Promise(resolve => setTimeout(resolve, 40));
          elicitCancel.abort();
          await reqPromise.catch(() => undefined);
          extraNotes += ' [elicit-cancelled]';
        } else if (promptText.includes('[mock:elicitation]')) {
          const elicitRes = await client.request(methods.client.elicitation.create, {
            sessionId: session.sessionId,
            mode: 'form',
            message: 'Provide deployment parameters',
            requestedSchema: {
              type: 'object',
              title: 'Deploy Options',
              properties: {
                environment: {
                  type: 'string',
                  title: 'Environment',
                  oneOf: [
                    { const: 'staging', title: 'Staging' },
                    { const: 'prod', title: 'Production' },
                  ],
                },
                dryRun: {
                  type: 'boolean',
                  title: 'Dry Run',
                  default: true,
                },
                retries: {
                  type: 'integer',
                  title: 'Retries',
                },
                tags: {
                  type: 'array',
                  title: 'Tags',
                  items: {
                    anyOf: [
                      { const: 'fast', title: 'Fast' },
                      { const: 'safe', title: 'Safe' },
                    ],
                  },
                },
              },
              required: ['environment'],
            },
          });
          extraNotes += ` [elicit:${JSON.stringify(elicitRes)}]`;
        }

        const mcpMatch = /\[mock:mcp-call:([a-zA-Z0-9_-]+):(\{[^]*?\})\]/.exec(promptText);
        if (mcpMatch) {
          const toolName = mcpMatch[1]!;
          const toolArgs = JSON.parse(mcpMatch[2]!) as Record<string, unknown>;
          const hostServer = session.mcpServers.find(s => s.name === 'echora_host') ?? session.mcpServers[0];
          if (!hostServer) {
            throw new Error('No echora_host MCP server configured in session');
          }
          const mcpResult = await invokeMcpTool(hostServer, toolName, toolArgs);
          extraNotes += ` [mcp:${toolName}:${JSON.stringify(mcpResult)}]`;
        }

        if (runState.cancelled) {
          return { stopReason: 'cancelled' };
        }

        const replyText = `Mock reply (${session.currentModelId}/${session.thinkingLevel}): ${promptText}${extraNotes}`;

        if (promptText.includes('[mock:multi-msg]')) {
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-1',
              content: { type: 'text', text: 'Part 1 ' },
            },
          });
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-2',
              content: { type: 'text', text: 'Part 2' },
            },
          });
        } else {
          const split = Math.max(1, Math.floor(replyText.length / 2));
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-1',
              content: { type: 'text', text: replyText.slice(0, split) },
            },
          });
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-1',
              content: { type: 'text', text: replyText.slice(split) },
            },
          });
        }

        const cumMatch = /\[mock:usage:cumulative:(\d+):(\d+):([0-9.]+)\]/.exec(promptText);
        const turnMatch = /\[mock:usage:turn:(\d+):(\d+):([0-9.]+)\]/.exec(promptText);
        const costOnlyRespMatch = /\[mock:usage:cost-only:([0-9.]+):response-turn:(\d+):(\d+)\]/.exec(promptText);
        let responseUsage: PromptResponse['usage'] | undefined;

        if (costOnlyRespMatch) {
          const costUsd = Number.parseFloat(costOnlyRespMatch[1]!);
          const inputTokens = Number.parseInt(costOnlyRespMatch[2]!, 10);
          const outputTokens = Number.parseInt(costOnlyRespMatch[3]!, 10);
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: inputTokens + outputTokens,
              size: 1_000_000,
              cost: { amount: costUsd, currency: 'USD' },
            },
          });
          responseUsage = {
            inputTokens,
            outputTokens,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            totalTokens: inputTokens + outputTokens,
            _meta: { cumulative: false },
          };
        } else if (cumMatch) {
          const inputTokens = Number.parseInt(cumMatch[1]!, 10);
          const outputTokens = Number.parseInt(cumMatch[2]!, 10);
          const costUsd = Number.parseFloat(cumMatch[3]!);
          session.lastCumulativeUsage = { inputTokens, outputTokens, cachedReadTokens: 10, costUsd };
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: inputTokens + outputTokens,
              size: 1_000_000,
              cost: { amount: costUsd, currency: 'USD' },
              _meta: {
                cumulative: true,
                usage: {
                  inputTokens,
                  outputTokens,
                  cachedReadTokens: 10,
                },
              },
            },
          });
          if (promptText.includes('[mock:usage:both]')) {
            responseUsage = {
              inputTokens,
              outputTokens,
              cachedReadTokens: 10,
              cachedWriteTokens: 0,
              totalTokens: inputTokens + outputTokens + 10,
              _meta: { cumulative: true },
            };
          }
        } else if (turnMatch) {
          const inputTokens = Number.parseInt(turnMatch[1]!, 10);
          const outputTokens = Number.parseInt(turnMatch[2]!, 10);
          const costUsd = Number.parseFloat(turnMatch[3]!);
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: inputTokens + outputTokens,
              size: 1_000_000,
              cost: { amount: costUsd, currency: 'USD' },
              _meta: {
                cumulative: false,
                usage: {
                  inputTokens,
                  outputTokens,
                  cachedReadTokens: 0,
                },
              },
            },
          });
        } else {
          const prev = session.lastCumulativeUsage ?? { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, costUsd: 0 };
          const next = {
            inputTokens: prev.inputTokens + 100,
            outputTokens: prev.outputTokens + 40,
            cachedReadTokens: prev.cachedReadTokens + 10,
            costUsd: Number((prev.costUsd + 0.002).toFixed(6)),
          };
          session.lastCumulativeUsage = next;
          await client.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: next.inputTokens + next.outputTokens,
              size: 1_000_000,
              cost: { amount: next.costUsd, currency: 'USD' },
              _meta: {
                cumulative: true,
                usage: {
                  inputTokens: next.inputTokens,
                  outputTokens: next.outputTokens,
                  cachedReadTokens: next.cachedReadTokens,
                },
              },
            },
          });
        }

        session.history.push({ promptText, replyText });
        saveSession(session);

        return {
          stopReason: 'end_turn',
          ...(responseUsage ? { usage: responseUsage } : {}),
        };
      } finally {
        signal.removeEventListener('abort', onSignalAbort);
        activeRuns.delete(session.sessionId);
      }
    });

  const conn = server.connect(stream);
  void conn.closed.then(() => {
    process.exit(0);
  });
}

main();
