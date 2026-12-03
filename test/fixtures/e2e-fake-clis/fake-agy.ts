import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type {
  FakeCliInvocationLog,
  FakeCliScenarioRule,
  FakeMcpCallInstruction,
} from './contracts.js';

const VERSION = process.env.ECHORA_FAKE_AGY_VERSION ?? '1.5.22';
const STATE_ROOT =
  process.env.ECHORA_FAKE_AGY_STATE_DIR ??
  (process.env.ECHORA_FAKE_CLI_STATE_DIR
    ? join(process.env.ECHORA_FAKE_CLI_STATE_DIR, 'agy')
    : join(process.cwd(), '.fake-agy-state'));

interface McpServerSpec {
  name: string;
  transport: 'http' | 'stdio';
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

interface PersistedAgySession {
  sessionId: string;
  cwd: string;
  currentModeId: string;
  currentModelId: string;
  thinkingLevel: string;
  mcpServers: McpServerSpec[];
  turns: Array<{ prompt: string; reply: string; createdAt: string }>;
  cumulativeUsage?: {
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    costUsd: number;
  };
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function logInvocation(entry: FakeCliInvocationLog): void {
  try {
    ensureDir(STATE_ROOT);
    appendFileSync(join(STATE_ROOT, 'agy-invocations.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // ignore
  }
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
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

async function callMcpTool(spec: McpServerSpec, instruction: FakeMcpCallInstruction): Promise<unknown> {
  if (spec.transport === 'http' && spec.url) {
    if (!isLoopbackUrl(spec.url)) {
      throw new Error(`Offline guard blocked non-loopback MCP URL: ${spec.url}`);
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(spec.headers ?? {}),
    };
    const initResp = await fetch(spec.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'fake-agy', version: VERSION },
        },
      }),
    });
    if (!initResp.ok) {
      throw new Error(`MCP initialize HTTP ${initResp.status}: ${await initResp.text()}`);
    }
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    if (mcpSessionId) headers['mcp-session-id'] = mcpSessionId;

    await fetch(spec.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    }).catch(() => undefined);

    const callResp = await fetch(spec.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: instruction.tool, arguments: instruction.arguments },
      }),
    });
    const bodyText = await callResp.text();
    if (!callResp.ok) {
      throw new Error(`MCP tools/call HTTP ${callResp.status}: ${bodyText}`);
    }
    const parsed = parseSseOrJson(bodyText, callResp.headers.get('content-type')) as {
      result?: unknown;
      error?: unknown;
    };
    if (parsed.error) throw new Error(`MCP error: ${JSON.stringify(parsed.error)}`);
    return parsed.result ?? parsed;
  }

  if (spec.transport === 'stdio' && spec.command) {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(spec.command!, spec.args ?? [], {
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const rl = createInterface({ input: child.stdout });
      let stderr = '';
      child.stderr.on('data', chunk => {
        stderr += String(chunk);
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGKILL');
          rejectPromise(new Error(`Stdio MCP timeout: ${stderr}`));
        }
      }, 15_000);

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
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: instruction.tool, arguments: instruction.arguments },
            })}\n`,
          );
        } else if (msg.id === 2) {
          settled = true;
          clearTimeout(timer);
          child.kill();
          if (msg.error) rejectPromise(new Error(`Stdio MCP error: ${JSON.stringify(msg.error)}`));
          else resolvePromise(msg.result);
        }
      });

      child.on('error', err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectPromise(err);
        }
      });

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'fake-agy', version: VERSION },
          },
        })}\n`,
      );
    });
  }

  throw new Error(`Unsupported MCP spec: ${JSON.stringify(spec)}`);
}

function sessionFile(id: string): string {
  return join(STATE_ROOT, 'sessions', `${id}.json`);
}

function loadSession(id: string): PersistedAgySession | null {
  const path = sessionFile(id);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as PersistedAgySession;
}

function saveSession(session: PersistedAgySession): void {
  ensureDir(dirname(sessionFile(session.sessionId)));
  writeFileSync(sessionFile(session.sessionId), JSON.stringify(session, null, 2), 'utf8');
}

function coerceAcpMcpServers(rawList: unknown): McpServerSpec[] {
  if (!Array.isArray(rawList)) return [];
  const specs: McpServerSpec[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = String(obj.name ?? 'mcp');
    const url = typeof obj.url === 'string' ? obj.url : undefined;
    const command = typeof obj.command === 'string' ? obj.command : undefined;
    let headers: Record<string, string> | undefined;
    if (Array.isArray(obj.headers)) {
      headers = {};
      for (const h of obj.headers as Array<{ name?: string; value?: string }>) {
        if (h?.name && typeof h.value === 'string') headers[h.name] = h.value;
      }
    } else if (typeof obj.headers === 'object' && obj.headers !== null) {
      headers = obj.headers as Record<string, string>;
    }
    let env: Record<string, string> | undefined;
    if (Array.isArray(obj.env)) {
      env = {};
      for (const e of obj.env as Array<{ name?: string; value?: string }>) {
        if (e?.name && typeof e.value === 'string') env[e.name] = e.value;
      }
    } else if (typeof obj.env === 'object' && obj.env !== null) {
      env = obj.env as Record<string, string>;
    }
    specs.push({
      name,
      transport: url ? 'http' : 'stdio',
      ...(url ? { url } : {}),
      ...(headers ? { headers } : {}),
      ...(command ? { command } : {}),
      ...(Array.isArray(obj.args) ? { args: obj.args.map(String) } : {}),
      ...(env ? { env } : {}),
    });
  }
  return specs;
}

function buildSessionCapabilities(session: PersistedAgySession) {
  return {
    modes: {
      availableModes: [
        { id: 'auto', name: 'Auto' },
        { id: 'accept-edits', name: 'Accept Edits' },
        { id: 'plan', name: 'Plan' },
      ],
      currentModeId: session.currentModeId,
    },
    models: {
      availableModels: [
        { modelId: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
        { modelId: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 Thinking' },
        { modelId: 'gpt-oss', name: 'GPT-OSS' },
      ],
      currentModelId: session.currentModelId,
    },
    configOptions: [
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
          { value: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 Thinking' },
          { value: 'gpt-oss', name: 'GPT-OSS' },
        ],
      },
    ],
  };
}

function parseInlineMcpDirective(promptText: string): FakeMcpCallInstruction | null {
  const prefixMatch = /\[fake:mcp:([a-zA-Z0-9_-]+)(?::|\])/.exec(promptText);
  if (!prefixMatch) return null;
  const tool = prefixMatch[1]!;
  if (prefixMatch[0].endsWith(']')) {
    return { tool, arguments: {} };
  }
  const start = prefixMatch.index + prefixMatch[0].length;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < promptText.length; i++) {
    const ch = promptText[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
    } else if (ch === '[') bracketDepth++;
    else if (ch === ']') {
      if (bracketDepth === 0 && braceDepth === 0) {
        end = i;
        break;
      }
      if (bracketDepth > 0) bracketDepth--;
    }
  }
  const rawPayload = end === -1 ? promptText.slice(start) : promptText.slice(start, end);
  let args: Record<string, unknown> = {};
  if (rawPayload.trim()) {
    try {
      args = JSON.parse(rawPayload) as Record<string, unknown>;
    } catch {
      args = { raw: rawPayload };
    }
  }
  return { tool, arguments: args };
}

function loadScenarioRule(promptText: string): FakeCliScenarioRule {
  const scenarioPath = process.env.ECHORA_FAKE_AGY_SCENARIO ?? process.env.ECHORA_FAKE_CLI_SCENARIO;
  let rule: FakeCliScenarioRule = {};
  if (scenarioPath && existsSync(scenarioPath)) {
    try {
      const parsed = JSON.parse(readFileSync(scenarioPath, 'utf8')) as {
        defaultRule?: FakeCliScenarioRule;
        rules?: FakeCliScenarioRule[];
      };
      const matched = parsed.rules?.find(r => r.matchPrompt && promptText.includes(r.matchPrompt));
      rule = matched ?? parsed.defaultRule ?? {};
    } catch {
      // ignore
    }
  }

  if (promptText.includes('[fake:crash]')) {
    rule = { ...rule, exitCode: 137 };
  }
  if (promptText.includes('[fake:invalid-json]') || promptText.includes('[fake:bad-json]')) {
    rule = { ...rule, emitInvalidJsonLine: true };
  }
  if (promptText.includes('[fake:plan]') && !rule.planSteps) {
    rule = {
      ...rule,
      planSteps: [
        { step: 'Inspect file', status: 'inProgress' },
        { step: 'Apply patch', status: 'pending' },
      ],
    };
  }
  if ((promptText.includes('[fake:approve-file]') || promptText.includes('[fake:approve-cmd]')) && !rule.requireFileApproval) {
    rule = {
      ...rule,
      requireFileApproval: {
        path: 'README.md',
        oldText: '# Echora E2E Repo',
        newText: '# Echora E2E Repo (Edited by Antigravity)',
        reason: 'Edit README.md',
      },
    };
  }
  if (promptText.includes('[fake:elicit]') && !rule.requireElicitation) {
    rule = {
      ...rule,
      requireElicitation: {
        message: 'Select deployment target',
        schema: {
          type: 'object',
          properties: { env: { type: 'string', enum: ['staging', 'prod'] } },
          required: ['env'],
        },
      },
    };
  }
  if (promptText.includes('[fake:subagent]') && !rule.subagent) {
    rule = {
      ...rule,
      subagent: {
        toolName: 'invoke_subagent',
        description: 'Review changes',
        childToolName: 'read_file',
        childArgs: { path: 'README.md' },
        childReply: 'Antigravity subagent done',
      },
    };
  }
  const mcpDirective = parseInlineMcpDirective(promptText);
  if (mcpDirective && !rule.mcpCall) {
    rule = { ...rule, mcpCall: mcpDirective };
  }
  const delayMatch = /\[fake:delay:(\d+)\]/.exec(promptText);
  if (delayMatch && rule.delayMs === undefined) {
    rule = { ...rule, delayMs: Number(delayMatch[1]) };
  }
  return rule;
}

const SUPPORTED_AUTH_STATES = new Set([
  'authenticated',
  'authenticated_oauth',
  'authenticated_enterprise',
  'authenticated_api_key',
  'authenticated_adc',
  'unauthenticated',
]);

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes('--version') || argv.includes('-V')) {
    logInvocation({
      cli: 'agy',
      timestamp: new Date().toISOString(),
      pid: process.pid,
      cwd: process.cwd(),
      argv,
      mode: 'version',
      envSnapshot: { HOME: process.env.HOME },
      mcpConfigs: [],
      methods: [],
      prompts: [],
    });
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (argv[0] === 'models') {
    process.stdout.write(
      `${JSON.stringify({
        models: [
          { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro' },
          { id: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 Thinking' },
          { id: 'gpt-oss', name: 'GPT-OSS' },
        ],
      })}\n`,
    );
    return;
  }

  if (argv[0] === 'agent' || argv[0] === 'agents') {
    process.stdout.write(`${JSON.stringify({ agents: [{ name: 'default', description: 'Antigravity default' }] })}\n`);
    return;
  }

  if (argv[0] === 'usage') {
    process.stdout.write(
      `${JSON.stringify({
        authState: process.env.ECHORA_FAKE_AGY_AUTH ?? 'authenticated_oauth',
        remainingPercent: 84,
      })}\n`,
    );
    return;
  }

  if (argv[0] !== 'acp') {
    process.stderr.write(`fake-agy: unsupported command ${argv.join(' ')}\n`);
    process.exit(1);
  }

  if (argv.slice(1).some(arg => arg === '--help' || arg === '-h')) {
    process.stdout.write(
      'Usage: agy acp [options]\n\nOptions:\n  --process-per-session  Run one ACP worker per session\n  -h, --help             Display help\n',
    );
    return;
  }

  let authState = process.env.ECHORA_FAKE_AGY_AUTH ?? 'authenticated_oauth';
  if (!SUPPORTED_AUTH_STATES.has(authState)) authState = 'authenticated_oauth';

  const invocationRecord: FakeCliInvocationLog = {
    cli: 'agy',
    timestamp: new Date().toISOString(),
    pid: process.pid,
    cwd: process.cwd(),
    argv,
    mode: 'acp',
    envSnapshot: { HOME: process.env.HOME, ECHORA_FAKE_AGY_AUTH: authState },
    mcpConfigs: [],
    methods: [],
    prompts: [],
    mcpResults: [],
    interactions: [],
  };

  let nextReqId = 1;
  const pendingClientRequests = new Map<
    string | number,
    { resolve: (res: unknown) => void; reject: (err: Error) => void }
  >();
  let activePrompt: { sessionId: string; cancelled: boolean } | null = null;

  function writeMsg(msg: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  }

  function sendResponse(id: string | number, result: unknown): void {
    writeMsg({ id, result });
  }

  function sendError(id: string | number, code: number, message: string): void {
    writeMsg({ id, error: { code, message } });
  }

  function sendNotification(method: string, params: unknown): void {
    writeMsg({ method, params });
  }

  function sendClientRequest(method: string, params: unknown): Promise<unknown> {
    const id = `agy_req_${nextReqId++}`;
    return new Promise((resolvePromise, rejectPromise) => {
      pendingClientRequests.set(id, { resolve: resolvePromise, reject: rejectPromise });
      writeMsg({ id, method, params });
    });
  }

  async function sleepInterruptible(ms: number): Promise<boolean> {
    const step = 25;
    let remaining = ms;
    while (remaining > 0) {
      if (activePrompt?.cancelled) return false;
      const chunk = Math.min(step, remaining);
      await new Promise(r => setTimeout(r, chunk));
      remaining -= chunk;
    }
    return !(activePrompt?.cancelled ?? false);
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: {
      id?: string | number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      msg = JSON.parse(trimmed) as typeof msg;
    } catch {
      return;
    }

    if (!msg.method && msg.id !== undefined) {
      const pending = pendingClientRequests.get(msg.id);
      if (pending) {
        pendingClientRequests.delete(msg.id);
        if (msg.error) pending.reject(new Error(msg.error.message ?? 'Client rejected ACP request'));
        else pending.resolve(msg.result);
      }
      return;
    }

    const method = msg.method ?? '';
    const params = msg.params ?? {};
    invocationRecord.methods.push(method);

    if (method === 'initialize') {
      sendResponse(msg.id!, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
        },
        agentInfo: { name: 'antigravity', title: 'Antigravity CLI', version: VERSION },
        authMethods: [
          { id: 'oauth-personal', name: 'Google OAuth' },
          { id: 'gemini-api-key', name: 'Gemini API Key' },
          { id: 'enterprise', name: 'Gemini Enterprise' },
          { id: 'adc', name: 'GCP ADC' },
        ],
      });
      return;
    }

    if (method === 'authenticate') {
      const methodId = String(params.methodId ?? 'oauth-personal');
      if (process.env.ECHORA_FAKE_AGY_AUTH === 'unauthenticated' && methodId === 'fail') {
        sendError(msg.id!, -32000, 'Authentication failed');
        return;
      }
      if (methodId === 'gemini-api-key') authState = 'authenticated_api_key';
      else if (methodId === 'enterprise') authState = 'authenticated_enterprise';
      else if (methodId === 'adc') authState = 'authenticated_adc';
      else authState = 'authenticated_oauth';
      sendResponse(msg.id!, {});
      return;
    }

    if (method === 'session/new') {
      if (authState === 'unauthenticated') {
        sendError(msg.id!, -32000, 'Antigravity CLI is not authenticated');
        return;
      }
      const sessionId = `agy_conv_${randomUUID()}`;
      const cwd = typeof params.cwd === 'string' ? params.cwd : process.cwd();
      const mcpServers = coerceAcpMcpServers(params.mcpServers);
      invocationRecord.mcpConfigs.push(...mcpServers);
      const session: PersistedAgySession = {
        sessionId,
        cwd,
        currentModeId: 'auto',
        currentModelId: 'gemini-3.1-pro',
        thinkingLevel: 'medium',
        mcpServers,
        turns: [],
      };
      saveSession(session);
      const caps = buildSessionCapabilities(session);
      sendResponse(msg.id!, { sessionId, ...caps });
      sendNotification('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'compact', description: 'Compact conversation' },
            { name: 'plan', description: 'Switch to plan mode' },
          ],
        },
      });
      return;
    }

    if (method === 'session/load') {
      const sessionId = String(params.sessionId ?? '');
      const existing = loadSession(sessionId);
      if (!existing) {
        sendError(msg.id!, -32602, `Conversation not found: ${sessionId}`);
        return;
      }
      if (Array.isArray(params.mcpServers)) {
        existing.mcpServers = coerceAcpMcpServers(params.mcpServers);
        invocationRecord.mcpConfigs.push(...existing.mcpServers);
        saveSession(existing);
      }
      const caps = buildSessionCapabilities(existing);
      if (existing.cumulativeUsage) {
        sendNotification('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: existing.cumulativeUsage.inputTokens + existing.cumulativeUsage.outputTokens,
            size: 1_000_000,
            cost: { amount: existing.cumulativeUsage.costUsd, currency: 'USD' },
            _meta: {
              cumulative: true,
              usage: {
                inputTokens: existing.cumulativeUsage.inputTokens,
                outputTokens: existing.cumulativeUsage.outputTokens,
                cachedReadTokens: existing.cumulativeUsage.cachedReadTokens,
              },
            },
          },
        });
      }
      sendResponse(msg.id!, caps);
      return;
    }

    if (method === 'session/set_mode') {
      const sessionId = String(params.sessionId ?? '');
      const modeId = String(params.modeId ?? '');
      const existing = loadSession(sessionId);
      if (!existing) {
        sendError(msg.id!, -32602, `Session not found: ${sessionId}`);
        return;
      }
      if (!['auto', 'accept-edits', 'plan'].includes(modeId)) {
        sendError(msg.id!, -32602, `Unsupported mode: ${modeId}`);
        return;
      }
      existing.currentModeId = modeId;
      saveSession(existing);
      sendNotification('session/update', {
        sessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId: modeId },
      });
      sendResponse(msg.id!, {});
      return;
    }

    if (method === 'session/set_config_option') {
      const sessionId = String(params.sessionId ?? '');
      const configId = String(params.configId ?? '');
      const value = String(params.value ?? '');
      const existing = loadSession(sessionId);
      if (!existing) {
        sendError(msg.id!, -32602, `Session not found: ${sessionId}`);
        return;
      }
      if (configId === 'thinking_level') {
        if (!['low', 'medium', 'high', 'extra', 'max'].includes(value)) {
          sendError(msg.id!, -32602, `Unsupported thinking_level: ${value}`);
          return;
        }
        existing.thinkingLevel = value;
      } else if (configId === 'model') {
        existing.currentModelId = value;
      } else {
        sendError(msg.id!, -32602, `Unknown config option: ${configId}`);
        return;
      }
      saveSession(existing);
      const caps = buildSessionCapabilities(existing);
      sendNotification('session/update', {
        sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions: caps.configOptions },
      });
      sendResponse(msg.id!, { configOptions: caps.configOptions });
      return;
    }

    if (method === 'session/cancel') {
      if (activePrompt) {
        activePrompt.cancelled = true;
      }
      for (const [id, pending] of pendingClientRequests.entries()) {
        pendingClientRequests.delete(id);
        pending.reject(new Error('Cancelled'));
      }
      if (msg.id !== undefined) sendResponse(msg.id, {});
      return;
    }

    if (method === 'session/prompt') {
      const sessionId = String(params.sessionId ?? '');
      const session = loadSession(sessionId);
      if (!session) {
        sendError(msg.id!, -32602, `Session not found: ${sessionId}`);
        return;
      }
      const promptBlocks = Array.isArray(params.prompt) ? (params.prompt as Array<Record<string, unknown>>) : [];
      const promptText = promptBlocks
        .map(b => {
          if (b.type === 'text') return String(b.text ?? '');
          if (b.type === 'resource') {
            const res = b.resource as { uri?: string } | undefined;
            return `[resource:${res?.uri ?? ''}]`;
          }
          return `[${String(b.type ?? 'block')}]`;
        })
        .join(' ');
      invocationRecord.prompts.push({
        sessionId,
        model: session.currentModelId,
        thinkingLevel: session.thinkingLevel,
        promptBlocks,
      });

      const currentRun = { sessionId, cancelled: false };
      activePrompt = currentRun;
      const rule = loadScenarioRule(promptText);
      let suffixNotes = '';

      if (rule.delayMs && rule.delayMs > 0) {
        const ok = await sleepInterruptible(rule.delayMs);
        if (!ok) {
          if (activePrompt === currentRun) activePrompt = null;
          sendResponse(msg.id!, { stopReason: 'cancelled' });
          logInvocation(invocationRecord);
          return;
        }
      }

      if (rule.emitInvalidJsonLine) {
        process.stdout.write('{broken-json-line-for-resilience-test\n');
      }

      // Thought chunk
      sendNotification('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: rule.thinkingText ?? 'Planning ACP execution...' },
        },
      });

      // Plan
      if (rule.planSteps) {
        sendNotification('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'plan',
            entries: rule.planSteps.map(s => ({
              content: s.step,
              priority: 'high',
              status: s.status === 'inProgress' ? 'in_progress' : s.status,
            })),
          },
        });
      }

      // File / permission request
      if (rule.requireFileApproval) {
        const tcId = `tc_${randomUUID().slice(0, 8)}`;
        sendNotification('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: tcId,
            title: `Edit ${rule.requireFileApproval.path}`,
            kind: 'edit',
            status: 'pending',
            rawInput: {
              path: rule.requireFileApproval.path,
              old_text: rule.requireFileApproval.oldText ?? '',
              new_text: rule.requireFileApproval.newText ?? '',
            },
            locations: [{ path: join(session.cwd, rule.requireFileApproval.path), line: 1 }],
          },
        });
        try {
          const permResp = (await sendClientRequest('session/request_permission', {
            sessionId,
            toolCall: { toolCallId: tcId, title: `Edit ${rule.requireFileApproval.path}`, kind: 'edit' },
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
              { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
            ],
          })) as { outcome?: { outcome?: string; optionId?: string } };
          invocationRecord.interactions?.push({ type: 'permission', permResp });
          const selected = permResp?.outcome?.outcome === 'selected' ? permResp.outcome.optionId : 'cancelled';
          const allowed = selected === 'allow_once' || selected === 'allow_always';
          sendNotification('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: tcId,
              status: allowed ? 'completed' : 'failed',
              content: allowed
                ? [
                    {
                      type: 'diff',
                      path: join(session.cwd, rule.requireFileApproval.path),
                      oldText: rule.requireFileApproval.oldText ?? '',
                      newText: rule.requireFileApproval.newText ?? '',
                    },
                  ]
                : [],
            },
          });
          suffixNotes += allowed ? ' [perm:allowed]' : ' [perm:denied]';
        } catch {
          if (activePrompt === currentRun) activePrompt = null;
          sendResponse(msg.id!, { stopReason: 'cancelled' });
          logInvocation(invocationRecord);
          return;
        }
      }

      // Elicitation
      if (rule.requireElicitation) {
        try {
          const elicitResp = await sendClientRequest('elicitation/create', {
            sessionId,
            mode: 'form',
            message: rule.requireElicitation.message,
            requestedSchema: rule.requireElicitation.schema,
          });
          invocationRecord.interactions?.push({ type: 'elicitation', elicitResp });
          suffixNotes += ` [elicit:${JSON.stringify(elicitResp ?? {})}]`;
        } catch {
          if (activePrompt === currentRun) activePrompt = null;
          sendResponse(msg.id!, { stopReason: 'cancelled' });
          logInvocation(invocationRecord);
          return;
        }
      }

      // Subagent
      if (rule.subagent) {
        const parentTc = `tc_sub_${randomUUID().slice(0, 8)}`;
        const childTc = `tc_child_${randomUUID().slice(0, 8)}`;
        sendNotification('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: parentTc,
            title: rule.subagent.description,
            kind: 'other',
            status: 'in_progress',
            rawInput: { tool: rule.subagent.toolName ?? 'invoke_subagent' },
          },
        });
        sendNotification('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: childTc,
            title: rule.subagent.childToolName,
            kind: 'read',
            status: 'completed',
            rawInput: rule.subagent.childArgs,
            _meta: { parentToolCallId: parentTc },
          },
        });
        sendNotification('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: parentTc,
            status: 'completed',
          },
        });
      }

      // Host MCP Tool Call
      if (rule.mcpCall) {
        const hostSpec = session.mcpServers.find(s => s.name === 'echora_host') ?? session.mcpServers[0];
        const mcpTcId = `tc_mcp_${randomUUID().slice(0, 8)}`;
        sendNotification('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: mcpTcId,
            title: `MCP ${rule.mcpCall.tool}`,
            kind: 'other',
            status: 'in_progress',
            rawInput: rule.mcpCall.arguments,
          },
        });
        if (hostSpec) {
          try {
            const mcpRes = await callMcpTool(hostSpec, rule.mcpCall);
            invocationRecord.mcpResults?.push({ tool: rule.mcpCall.tool, result: mcpRes });
            sendNotification('session/update', {
              sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: mcpTcId,
                status: 'completed',
                content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(mcpRes) } }],
              },
            });
            suffixNotes += ` [mcp:${rule.mcpCall.tool}:ok]`;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            invocationRecord.mcpResults?.push({ tool: rule.mcpCall.tool, error: errMsg });
            sendNotification('session/update', {
              sessionId,
              update: { sessionUpdate: 'tool_call_update', toolCallId: mcpTcId, status: 'failed' },
            });
            suffixNotes += ` [mcp:${rule.mcpCall.tool}:err=${errMsg}]`;
          }
        }
      }

      if (rule.exitCode !== undefined && rule.exitCode !== 0) {
        logInvocation(invocationRecord);
        process.exit(rule.exitCode);
      }

      if (currentRun.cancelled) {
        if (activePrompt === currentRun) activePrompt = null;
        sendResponse(msg.id!, { stopReason: 'cancelled' });
        logInvocation(invocationRecord);
        return;
      }

      const finalText = (rule.replyText ?? `Antigravity offline reply: ${promptText}`) + suffixNotes;
      const split = Math.max(1, Math.floor(finalText.length / 2));
      sendNotification('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: finalText.slice(0, split) } },
      });
      sendNotification('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: finalText.slice(split) } },
      });

      const usage = rule.usage ?? { inputTokens: 130, outputTokens: 50, cacheReadTokens: 20, costUsd: 0.0025 };
      const prevCum = session.cumulativeUsage ?? { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, costUsd: 0 };
      const nextCum = {
        inputTokens: prevCum.inputTokens + usage.inputTokens,
        outputTokens: prevCum.outputTokens + usage.outputTokens,
        cachedReadTokens: prevCum.cachedReadTokens + (usage.cacheReadTokens ?? 0),
        costUsd: Number((prevCum.costUsd + (usage.costUsd ?? 0.0025)).toFixed(8)),
      };
      session.cumulativeUsage = nextCum;
      sendNotification('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'usage_update',
          used: nextCum.inputTokens + nextCum.outputTokens,
          size: 1_000_000,
          cost: { amount: nextCum.costUsd, currency: 'USD' },
          _meta: {
            cumulative: true,
            usage: {
              inputTokens: nextCum.inputTokens,
              outputTokens: nextCum.outputTokens,
              cachedReadTokens: nextCum.cachedReadTokens,
            },
          },
        },
      });

      session.turns.push({ prompt: promptText, reply: finalText, createdAt: new Date().toISOString() });
      saveSession(session);
      if (activePrompt === currentRun) activePrompt = null;
      sendResponse(msg.id!, { stopReason: 'end_turn' });
      logInvocation(invocationRecord);
      return;
    }

    if (msg.id !== undefined) {
      sendError(msg.id, -32601, `Method not found: ${method}`);
    }
  });

  rl.on('close', () => {
    logInvocation(invocationRecord);
    process.exit(0);
  });
}

void main();
