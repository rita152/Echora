import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type {
  FakeCliInvocationLog,
  FakeCliScenarioRule,
  FakeMcpCallInstruction,
} from './contracts.js';

const VERSION = process.env.ECHORA_FAKE_CODEX_VERSION ?? 'codex-cli 0.173.0';
const STATE_ROOT =
  process.env.ECHORA_FAKE_CODEX_STATE_DIR ??
  (process.env.ECHORA_FAKE_CLI_STATE_DIR
    ? join(process.env.ECHORA_FAKE_CLI_STATE_DIR, 'codex')
    : join(process.cwd(), '.fake-codex-state'));

interface McpServerSpec {
  name: string;
  transport: 'http' | 'stdio';
  url?: string;
  bearerTokenEnvVar?: string;
  httpHeaders?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

interface PersistedThread {
  id: string;
  cwd: string;
  model: string;
  reasoningEffort: string;
  approvalPolicy: string;
  forkedFromId: string | null;
  turns: Array<{ id: string; inputText: string; replyText: string; createdAt: string }>;
  createdAt: number;
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function logInvocation(entry: FakeCliInvocationLog): void {
  try {
    ensureDir(STATE_ROOT);
    appendFileSync(join(STATE_ROOT, 'codex-invocations.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // ignore logging failure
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
            // ignore non-json data line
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
      ...(spec.httpHeaders ?? {}),
    };
    if (spec.bearerTokenEnvVar && process.env[spec.bearerTokenEnvVar]) {
      headers['authorization'] = `Bearer ${process.env[spec.bearerTokenEnvVar]}`;
    }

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
          clientInfo: { name: 'fake-codex', version: '0.173.0' },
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
            clientInfo: { name: 'fake-codex', version: '0.173.0' },
          },
        })}\n`,
      );
    });
  }

  throw new Error(`Unsupported MCP spec: ${JSON.stringify(spec)}`);
}

function stripQuotes(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function splitTopLevelCommas(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (inDouble) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') { inDouble = true; current += ch; }
    else if (ch === "'") { inSingle = true; current += ch; }
    else if (ch === '[') { bracketDepth++; current += ch; }
    else if (ch === ']') { if (bracketDepth > 0) bracketDepth--; current += ch; }
    else if (ch === '{') { braceDepth++; current += ch; }
    else if (ch === '}') { if (braceDepth > 0) braceDepth--; current += ch; }
    else if (ch === ',' && bracketDepth === 0 && braceDepth === 0) {
      if (current.trim()) items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function findFirstTopLevelEquals(part: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < part.length; i++) {
    const ch = part[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '=') return i;
  }
  return -1;
}

function parseValue(raw: string): unknown {
  const t = raw.trim();
  if (t.startsWith('[') || t.startsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      // fall through for TOML arrays/strings
    }
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const inner = t.slice(1, -1).trim();
    const parts = inner ? splitTopLevelCommas(inner) : [];
    if (parts.length > 0 && parts.every((part) => findFirstTopLevelEquals(part) <= 0)) {
      return t;
    }
    const out: Record<string, unknown> = {};
    for (const part of parts) {
      const eq = findFirstTopLevelEquals(part);
      if (eq > 0) {
        const rawKey = part.slice(0, eq).trim();
        const k = rawKey.startsWith('"') && rawKey.endsWith('"')
          ? String(JSON.parse(rawKey))
          : stripQuotes(rawKey);
        out[k] = parseValue(part.slice(eq + 1));
      }
    }
    return out;
  }
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim();
    return inner ? splitTopLevelCommas(inner).map((item) => parseValue(item)) : [];
  }
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+$/.test(t)) return Number(t);
  return stripQuotes(t);
}

function splitTomlKeyPath(pathExpr: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const pushSegment = (raw: string) => {
    const t = raw.trim();
    if (!t) return;
    if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
      try {
        parts.push(String(JSON.parse(t)));
        return;
      } catch {
        parts.push(t.slice(1, -1));
        return;
      }
    }
    if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
      parts.push(t.slice(1, -1));
      return;
    }
    parts.push(t);
  };
  for (let i = 0; i < pathExpr.length; i++) {
    const ch = pathExpr[i]!;
    if (inDouble) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === '.') {
      pushSegment(current);
      current = '';
    } else {
      current += ch;
    }
  }
  pushSegment(current);
  return parts;
}

function parseConfigOverrides(argv: string[]): Record<string, McpServerSpec> {
  const servers: Record<string, McpServerSpec> = {};
  const overrides: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if ((arg === '-c' || arg === '--config') && i + 1 < argv.length) {
      overrides.push(argv[++i]!);
    } else if (arg.startsWith('-c') && arg.length > 2) {
      overrides.push(arg.slice(2));
    } else if (arg.startsWith('--config=')) {
      overrides.push(arg.slice('--config='.length));
    }
  }

  for (const item of overrides) {
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    const key = item.slice(0, eq).trim();
    const val = parseValue(item.slice(eq + 1));
    const parts = splitTomlKeyPath(key);
    if (parts[0] !== 'mcp_servers') continue;
    if (parts.length === 1 && typeof val === 'object' && val !== null && !Array.isArray(val)) {
      for (const existingKey of Object.keys(servers)) delete servers[existingKey];
      for (const [serverName, spec] of Object.entries(val as Record<string, unknown>)) {
        if (typeof spec === 'object' && spec !== null) {
          servers[serverName] = coerceMcpObject(serverName, spec as Record<string, unknown>);
        }
      }
      continue;
    }
    if (parts.length < 2) continue;
    const serverName = parts[1]!;
    const subKey = parts.length > 2 ? parts.slice(2).join('.') : undefined;
    const existing =
      servers[serverName] ??
      ({ name: serverName, transport: 'stdio' } satisfies McpServerSpec);
    if (!subKey && typeof val === 'object' && val !== null) {
      Object.assign(existing, coerceMcpObject(serverName, val as Record<string, unknown>));
    } else if (subKey === 'url' && typeof val === 'string') {
      existing.transport = 'http';
      existing.url = val;
    } else if (subKey === 'bearer_token_env_var' && typeof val === 'string') {
      existing.bearerTokenEnvVar = val;
    } else if (subKey === 'http_headers' && typeof val === 'object' && val !== null) {
      existing.httpHeaders = val as Record<string, string>;
    } else if (subKey === 'command' && typeof val === 'string') {
      existing.transport = 'stdio';
      existing.command = val;
    } else if (subKey === 'args' && Array.isArray(val)) {
      existing.args = val.map(String);
    } else if (subKey === 'env' && typeof val === 'object' && val !== null) {
      existing.env = val as Record<string, string>;
    }
    servers[serverName] = existing;
  }
  return servers;
}

function coerceMcpObject(name: string, raw: Record<string, unknown>): McpServerSpec {
  const url = typeof raw.url === 'string' ? raw.url : undefined;
  const command = typeof raw.command === 'string' ? raw.command : undefined;
  return {
    name,
    transport: url ? 'http' : 'stdio',
    ...(url ? { url } : {}),
    ...(typeof raw.bearer_token_env_var === 'string' ? { bearerTokenEnvVar: raw.bearer_token_env_var } : {}),
    ...(typeof raw.http_headers === 'object' && raw.http_headers !== null
      ? { httpHeaders: raw.http_headers as Record<string, string> }
      : {}),
    ...(typeof raw.headers === 'object' && raw.headers !== null
      ? { httpHeaders: raw.headers as Record<string, string> }
      : {}),
    ...(command ? { command } : {}),
    ...(Array.isArray(raw.args) ? { args: raw.args.map(String) } : {}),
    ...(typeof raw.env === 'object' && raw.env !== null ? { env: raw.env as Record<string, string> } : {}),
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
  const scenarioPath = process.env.ECHORA_FAKE_CODEX_SCENARIO ?? process.env.ECHORA_FAKE_CLI_SCENARIO;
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
      // ignore malformed scenario
    }
  }

  // Inline prompt directive support for deterministic E2E scripts
  if (promptText.includes('[fake:crash]')) {
    rule = { ...rule, exitCode: 137 };
  }
  if (promptText.includes('[fake:invalid-json]') || promptText.includes('[fake:bad-json]')) {
    rule = { ...rule, emitInvalidJsonLine: true };
  }
  if (promptText.includes('[fake:malformed-tool-args]')) {
    rule = { ...rule, emitMalformedToolArgs: true };
  }
  if (promptText.includes('[fake:plan]') && !rule.planSteps) {
    rule = {
      ...rule,
      planSteps: [
        { step: 'Inspect repository state', status: 'completed' },
        { step: 'Execute requested operation', status: 'inProgress' },
        { step: 'Verify changes', status: 'pending' },
      ],
    };
  }
  if (promptText.includes('[fake:approve-cmd]') && !rule.requireCommandApproval) {
    rule = {
      ...rule,
      requireCommandApproval: { command: 'git status --short', reason: 'Inspect git working tree' },
    };
  }
  if (promptText.includes('[fake:approve-file]') && !rule.requireFileApproval) {
    rule = {
      ...rule,
      requireFileApproval: {
        path: 'README.md',
        oldText: '# Echora E2E Repo',
        newText: '# Echora E2E Repo (Updated by Codex)',
        reason: 'Update README header',
      },
    };
  }
  if (promptText.includes('[fake:ask-input]') && !rule.requireUserInput) {
    rule = {
      ...rule,
      requireUserInput: {
        header: 'Strategy',
        question: 'Pick merge strategy?',
        options: [
          { label: 'Squash', description: 'Single commit' },
          { label: 'Merge', description: 'Preserve commits' },
        ],
      },
    };
  }
  if (promptText.includes('[fake:elicit]') && !rule.requireElicitation) {
    rule = {
      ...rule,
      requireElicitation: {
        message: 'Confirm deployment target',
        schema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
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

function threadPath(threadId: string): string {
  return join(STATE_ROOT, 'threads', `${threadId}.json`);
}

function saveThread(thread: PersistedThread): void {
  ensureDir(dirname(threadPath(thread.id)));
  writeFileSync(threadPath(thread.id), JSON.stringify(thread, null, 2), 'utf8');
}

function loadThread(threadId: string): PersistedThread | null {
  const file = threadPath(threadId);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as PersistedThread;
}

function buildWireThread(t: PersistedThread) {
  return {
    id: t.id,
    preview: t.turns[0]?.inputText ?? '',
    modelProvider: 'openai',
    createdAt: t.createdAt,
    updatedAt: Math.floor(Date.now() / 1000),
    path: threadPath(t.id),
    cwd: t.cwd,
    cliVersion: '0.173.0',
    source: 'appServer',
    turns: t.turns.map(turn => ({
      id: turn.id,
      items: [],
      status: 'completed',
      error: null,
    })),
  };
}

function discoverSkills(cwd: string): Array<{ name: string; description: string; path: string; enabled: boolean }> {
  const dirs = [join(cwd, '.agents', 'skills'), join(STATE_ROOT, 'codex-home', 'skills')];
  const skills: Array<{ name: string; description: string; path: string; enabled: boolean }> = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(dir, entry.name, 'SKILL.md');
      if (existsSync(skillFile)) {
        skills.push({
          name: entry.name,
          description: `Fake Codex skill ${entry.name}`,
          path: skillFile,
          enabled: true,
        });
      }
    }
  }
  return skills;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes('--version') || argv.includes('-V')) {
    logInvocation({
      cli: 'codex',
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

  if (argv[0] !== 'app-server') {
    process.stderr.write(`fake-codex: unsupported subcommand ${argv.join(' ')}\n`);
    process.exit(1);
  }

  const cliMcpServers = parseConfigOverrides(argv);
  const envSnapshot: Record<string, string | undefined> = {
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    ...(process.env.ECHORA_MCP_TOKEN !== undefined ? { ECHORA_MCP_TOKEN: process.env.ECHORA_MCP_TOKEN } : {}),
  };
  for (const spec of Object.values(cliMcpServers)) {
    if (spec.bearerTokenEnvVar && process.env[spec.bearerTokenEnvVar] !== undefined) {
      envSnapshot[spec.bearerTokenEnvVar] = process.env[spec.bearerTokenEnvVar];
    }
  }
  const invocationRecord: FakeCliInvocationLog = {
    cli: 'codex',
    timestamp: new Date().toISOString(),
    pid: process.pid,
    cwd: process.cwd(),
    argv,
    mode: 'app-server',
    envSnapshot,
    mcpConfigs: Object.values(cliMcpServers),
    methods: [],
    prompts: [],
    mcpResults: [],
    interactions: [],
  };

  let nextServerReqId = 1;
  const pendingServerRequests = new Map<
    string | number,
    { resolve: (res: unknown) => void; reject: (err: Error) => void }
  >();

  let activeTurn: {
    threadId: string;
    turnId: string;
    aborted: boolean;
    steeredTexts: string[];
  } | null = null;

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

  function sendServerRequest(method: string, params: unknown): Promise<unknown> {
    const reqId = `codex_srv_${nextServerReqId++}`;
    return new Promise((resolvePromise, rejectPromise) => {
      pendingServerRequests.set(reqId, { resolve: resolvePromise, reject: rejectPromise });
      writeMsg({ id: reqId, method, params });
    });
  }

  async function sleepInterruptible(ms: number): Promise<boolean> {
    const step = 25;
    let remaining = ms;
    while (remaining > 0) {
      if (activeTurn?.aborted) return false;
      const chunk = Math.min(step, remaining);
      await new Promise(r => setTimeout(r, chunk));
      remaining -= chunk;
    }
    return !(activeTurn?.aborted ?? false);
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

    // Response to a ServerRequest we sent
    if (!msg.method && msg.id !== undefined) {
      const pending = pendingServerRequests.get(msg.id);
      if (pending) {
        pendingServerRequests.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message ?? 'Client rejected server request'));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    const method = msg.method ?? '';
    const params = msg.params ?? {};
    invocationRecord.methods.push(method);

    if (method === 'initialized') {
      return;
    }

    if (method === 'initialize') {
      sendResponse(msg.id!, {
        userAgent: VERSION.replace('codex-cli ', 'codex-cli/'),
        codexHome: join(STATE_ROOT, 'codex-home'),
        platformFamily: 'unix',
        platformOs: process.platform === 'darwin' ? 'macos' : 'linux',
      });
      return;
    }

    if (method === 'thread/start') {
      const threadId = `thread_${randomUUID()}`;
      const cwd = typeof params.cwd === 'string' ? params.cwd : process.cwd();
      const model = typeof params.model === 'string' ? params.model : 'gpt-5.3-codex';
      const approvalPolicy = typeof params.approvalPolicy === 'string' ? params.approvalPolicy : 'on-request';
      const cfg = params.config as Record<string, unknown> | undefined;
      if (cfg && typeof cfg.mcp_servers === 'object' && cfg.mcp_servers !== null) {
        for (const [name, spec] of Object.entries(cfg.mcp_servers as Record<string, unknown>)) {
          if (typeof spec === 'object' && spec !== null) {
            const coerced = coerceMcpObject(name, spec as Record<string, unknown>);
            cliMcpServers[name] = coerced;
            invocationRecord.mcpConfigs.push(coerced);
            if (coerced.bearerTokenEnvVar && process.env[coerced.bearerTokenEnvVar] !== undefined) {
              invocationRecord.envSnapshot[coerced.bearerTokenEnvVar] = process.env[coerced.bearerTokenEnvVar];
            }
          }
        }
      }
      const thread: PersistedThread = {
        id: threadId,
        cwd,
        model,
        reasoningEffort: 'medium',
        approvalPolicy,
        forkedFromId: null,
        turns: [],
        createdAt: Math.floor(Date.now() / 1000),
      };
      saveThread(thread);
      const wireThread = buildWireThread(thread);
      sendResponse(msg.id!, {
        thread: wireThread,
        model: thread.model,
        modelProvider: 'openai',
        serviceTier: null,
        disabledPluginIds: [],
        cwd: thread.cwd,
        instructionSources: [],
        approvalPolicy: thread.approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
        reasoningEffort: thread.reasoningEffort,
      });
      sendNotification('thread/started', { thread: wireThread });
      return;
    }

    if (method === 'thread/resume') {
      const threadId = String(params.threadId ?? '');
      const existing = loadThread(threadId);
      if (!existing) {
        sendError(msg.id!, -32602, `Thread not found: ${threadId}`);
        return;
      }
      const wireThread = buildWireThread(existing);
      sendResponse(msg.id!, {
        thread: wireThread,
        model: existing.model,
        modelProvider: 'openai',
        serviceTier: null,
        disabledPluginIds: [],
        cwd: existing.cwd,
        instructionSources: [],
        approvalPolicy: existing.approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', writableRoots: [existing.cwd], networkAccess: false },
        reasoningEffort: existing.reasoningEffort,
      });
      return;
    }

    if (method === 'thread/fork') {
      const sourceId = String(params.threadId ?? '');
      const source = loadThread(sourceId);
      if (!source) {
        sendError(msg.id!, -32602, `Thread not found: ${sourceId}`);
        return;
      }
      const forkedId = `thread_${randomUUID()}`;
      const forked: PersistedThread = {
        ...source,
        id: forkedId,
        forkedFromId: sourceId,
        turns: [...source.turns],
        createdAt: Math.floor(Date.now() / 1000),
      };
      saveThread(forked);
      const wireThread = buildWireThread(forked);
      sendResponse(msg.id!, {
        thread: wireThread,
        model: forked.model,
        modelProvider: 'openai',
        cwd: forked.cwd,
        approvalPolicy: forked.approvalPolicy,
        reasoningEffort: forked.reasoningEffort,
      });
      sendNotification('thread/started', { thread: wireThread });
      return;
    }

    if (method === 'thread/compact/start') {
      const threadId = String(params.threadId ?? '');
      const turnId = `turn_${randomUUID()}`;
      const itemId = `item_${randomUUID()}`;
      sendResponse(msg.id!, {});
      sendNotification('item/started', { threadId, turnId, item: { type: 'contextCompaction', id: itemId } });
      sendNotification('thread/compacted', { threadId, turnId });
      sendNotification('item/completed', { threadId, turnId, item: { type: 'contextCompaction', id: itemId } });
      logInvocation(invocationRecord);
      return;
    }

    if (method === 'turn/steer') {
      const expectedTurnId = String(params.expectedTurnId ?? '');
      if (!activeTurn || activeTurn.turnId !== expectedTurnId) {
        sendError(msg.id!, -32602, `No active turn matching ${expectedTurnId}`);
        return;
      }
      const inputItems = Array.isArray(params.input) ? (params.input as Array<{ text?: string }>) : [];
      const steeredText = inputItems.map(i => i.text ?? '').filter(Boolean).join(' ');
      activeTurn.steeredTexts.push(steeredText);
      sendResponse(msg.id!, { turnId: activeTurn.turnId });
      return;
    }

    if (method === 'turn/interrupt') {
      if (activeTurn) {
        activeTurn.aborted = true;
      }
      for (const [reqId, pending] of pendingServerRequests.entries()) {
        pendingServerRequests.delete(reqId);
        pending.reject(new Error('Interrupted'));
      }
      sendResponse(msg.id!, {});
      return;
    }

    if (method === 'model/list') {
      sendResponse(msg.id!, {
        data: [
          {
            id: 'gpt-5.3-codex',
            model: 'gpt-5.3-codex',
            displayName: 'GPT-5.3 Codex',
            description: 'Offline fake Codex flagship coding model',
            hidden: false,
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast' },
              { reasoningEffort: 'medium', description: 'Balanced' },
              { reasoningEffort: 'high', description: 'Deep' },
              { reasoningEffort: 'xhigh', description: 'Maximum' },
            ],
            defaultReasoningEffort: 'medium',
            inputModalities: ['text', 'image'],
            supportsPersonality: false,
            multiAgentVersion: null,
            additionalSpeedTiers: [],
            serviceTiers: [],
            defaultServiceTier: null,
            availableAccessPrograms: null,
            isDefault: true,
          },
        ],
        nextCursor: null,
      });
      return;
    }

    if (method === 'skills/list') {
      const cwds = Array.isArray(params.cwds) ? params.cwds.map(String) : [process.cwd()];
      sendResponse(msg.id!, {
        data: cwds.map(cwd => ({ cwd, skills: discoverSkills(cwd), errors: [] })),
      });
      return;
    }

    if (method === 'account/read') {
      const unauth = process.env.ECHORA_FAKE_CODEX_AUTH === 'unauthenticated';
      sendResponse(msg.id!, {
        account: unauth
          ? null
          : {
              type: 'chatgpt',
              email: 'codex-e2e@example.test',
              planType: 'pro',
              workspaceName: 'Echora E2E',
            },
        userId: unauth ? null : 'usr_fake_codex',
        requiresOpenaiAuth: unauth,
      });
      return;
    }

    if (method === 'account/rateLimits/read') {
      sendResponse(msg.id!, {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          limitName: 'Codex',
          normalModelSlug: null,
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
          secondary: null,
          credits: null,
          individualLimit: null,
          spendControlReached: false,
          planType: 'pro',
          rateLimitReachedType: null,
        },
        rateLimitsByLimitId: null,
        rateLimitResetCredits: null,
        accountId: 'acct_fake_codex',
        rateLimitUpsell: null,
      });
      return;
    }

    if (method === 'mcpServerStatus/list') {
      sendResponse(msg.id!, {
        data: Object.values(cliMcpServers).map(s => ({
          name: s.name,
          authStatus: 'authenticated',
          tools: {},
          resources: [],
          resourceTemplates: [],
        })),
        nextCursor: null,
      });
      return;
    }

    if (method === 'turn/start') {
      if (process.env.ECHORA_FAKE_CODEX_AUTH === 'unauthenticated') {
        sendError(msg.id!, -32000, 'Codex authentication required');
        return;
      }

      const threadId = String(params.threadId ?? '');
      const thread = loadThread(threadId);
      if (!thread) {
        sendError(msg.id!, -32602, `Thread not found: ${threadId}`);
        return;
      }

      const inputItems = Array.isArray(params.input) ? (params.input as Array<Record<string, unknown>>) : [];
      const promptText = inputItems
        .map(item => (typeof item.text === 'string' ? item.text : `[${String(item.type ?? 'item')}]`))
        .join(' ');
      invocationRecord.prompts.push({ threadId, effort: params.effort ?? null, input: inputItems });

      const turnId = `turn_${randomUUID()}`;
      const startedAt = Math.floor(Date.now() / 1000);
      const turnObj = {
        id: turnId,
        rootTurnId: null,
        items: [],
        status: 'inProgress',
        error: null,
        startedAt,
        completedAt: null,
        durationMs: null,
      };
      sendResponse(msg.id!, { turn: turnObj });
      sendNotification('turn/started', { threadId, turn: turnObj });

      activeTurn = { threadId, turnId, aborted: false, steeredTexts: [] };
      const currentTurn = activeTurn;

      void (async () => {
        const rule = loadScenarioRule(promptText);
        let suffixNotes = '';

        if (rule.emitInvalidJsonLine) {
          process.stdout.write('{broken-json-line-for-resilience-test\n');
        }

        if (rule.emitMalformedToolArgs) {
          const badToolId = `item_bad_tool_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            item: {
              type: 'mcpToolCall',
              id: badToolId,
              server: 'echora_host',
              tool: 'malformed_args_probe',
              arguments: '{"broken": [unclosed_json',
              status: 'inProgress',
              result: null,
              error: null,
              durationMs: null,
            },
          });
          sendNotification('item/completed', {
            threadId,
            turnId,
            item: {
              type: 'mcpToolCall',
              id: badToolId,
              server: 'echora_host',
              tool: 'malformed_args_probe',
              arguments: '{"broken": [unclosed_json',
              status: 'failed',
              result: null,
              error: { message: 'Malformed JSON arguments' },
              durationMs: 3,
            },
          });
          suffixNotes += ' [malformed-tool-args]';
        }

        if (rule.delayMs && rule.delayMs > 0) {
          const ok = await sleepInterruptible(rule.delayMs);
          if (!ok) {
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 50 },
            });
            if (activeTurn === currentTurn) activeTurn = null;
            return;
          }
        }

        if (rule.planSteps) {
          sendNotification('turn/plan/updated', {
            threadId,
            turnId,
            explanation: 'Execution plan updated',
            plan: rule.planSteps,
          });
        }

        const reasoningId = `item_reason_${randomUUID()}`;
        sendNotification('item/started', {
          threadId,
          turnId,
          item: { type: 'reasoning', id: reasoningId, summary: [], content: [] },
        });
        sendNotification('item/reasoning/textDelta', {
          threadId,
          turnId,
          itemId: reasoningId,
          delta: rule.thinkingText ?? `Analyzing request for ${thread.cwd}`,
          contentIndex: 0,
        });
        sendNotification('item/completed', {
          threadId,
          turnId,
          item: { type: 'reasoning', id: reasoningId, summary: ['Analyzed'], content: [] },
        });

        if (rule.requireCommandApproval) {
          const cmdId = `item_cmd_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            item: {
              type: 'commandExecution',
              id: cmdId,
              pluginId: null,
              scriptPath: null,
              command: rule.requireCommandApproval.command,
              cwd: thread.cwd,
              processId: null,
              source: 'agent',
              status: 'inProgress',
              commandActions: [],
              aggregatedOutput: null,
              exitCode: null,
              durationMs: null,
            },
          });
          try {
            const resp = (await sendServerRequest('item/commandExecution/requestApproval', {
              kind: 'command',
              threadId,
              turnId,
              itemId: cmdId,
              startedAtMs: Date.now(),
              approvalId: null,
              environmentId: null,
              reason: rule.requireCommandApproval.reason ?? 'Execute command',
              command: rule.requireCommandApproval.command,
              cwd: thread.cwd,
              commandActions: [],
            })) as { decision?: string };
            invocationRecord.interactions?.push({ type: 'commandApproval', resp });
            const decision = resp?.decision ?? 'decline';
            if (decision === 'accept' || decision === 'acceptForSession') {
              sendNotification('item/commandExecution/outputDelta', {
                threadId,
                turnId,
                itemId: cmdId,
                delta: 'clean working tree\n',
              });
              sendNotification('item/completed', {
                threadId,
                turnId,
                item: {
                  type: 'commandExecution',
                  id: cmdId,
                  command: rule.requireCommandApproval.command,
                  cwd: thread.cwd,
                  source: 'agent',
                  status: 'completed',
                  aggregatedOutput: 'clean working tree\n',
                  exitCode: 0,
                  durationMs: 12,
                },
              });
              suffixNotes += ' [cmd:accepted]';
            } else {
              sendNotification('item/completed', {
                threadId,
                turnId,
                item: {
                  type: 'commandExecution',
                  id: cmdId,
                  command: rule.requireCommandApproval.command,
                  cwd: thread.cwd,
                  source: 'agent',
                  status: 'declined',
                  aggregatedOutput: null,
                  exitCode: null,
                  durationMs: 5,
                },
              });
              suffixNotes += ' [cmd:declined]';
            }
          } catch {
            if (activeTurn === currentTurn) activeTurn = null;
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 20 },
            });
            return;
          }
        }

        if (rule.requireFileApproval) {
          const fcId = `item_fc_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            item: {
              type: 'fileChange',
              id: fcId,
              changes: [
                {
                  path: rule.requireFileApproval.path,
                  kind: { type: 'update', move_path: null },
                  diff: `@@ -1 +1 @@\n-${rule.requireFileApproval.oldText ?? ''}\n+${rule.requireFileApproval.newText ?? ''}`,
                },
              ],
              status: 'inProgress',
            },
          });
          try {
            const resp = (await sendServerRequest('item/fileChange/requestApproval', {
              threadId,
              turnId,
              itemId: fcId,
              startedAtMs: Date.now(),
              reason: rule.requireFileApproval.reason ?? 'Edit file',
              grantRoot: null,
            })) as { decision?: string };
            invocationRecord.interactions?.push({ type: 'fileApproval', resp });
            const decision = resp?.decision ?? 'decline';
            if (decision === 'accept' || decision === 'acceptForSession') {
              const patchDiff = `--- a/${rule.requireFileApproval.path}\n+++ b/${rule.requireFileApproval.path}\n@@ -1 +1 @@\n-${rule.requireFileApproval.oldText ?? 'old'}\n+${rule.requireFileApproval.newText ?? 'new'}\n`;
              sendNotification('item/fileChange/patchUpdated', {
                threadId,
                turnId,
                itemId: fcId,
                changes: [
                  {
                    path: rule.requireFileApproval.path,
                    kind: { type: 'update', move_path: null },
                    diff: patchDiff,
                  },
                ],
              });
              sendNotification('turn/diff/updated', { threadId, turnId, diff: patchDiff });
              sendNotification('item/completed', {
                threadId,
                turnId,
                item: { type: 'fileChange', id: fcId, status: 'completed', changes: [] },
              });
              suffixNotes += ' [file:accepted]';
            } else {
              sendNotification('item/completed', {
                threadId,
                turnId,
                item: { type: 'fileChange', id: fcId, status: 'declined', changes: [] },
              });
              suffixNotes += ' [file:declined]';
            }
          } catch {
            if (activeTurn === currentTurn) activeTurn = null;
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 20 },
            });
            return;
          }
        }

        if (rule.requireUserInput) {
          const uiId = `item_ui_${randomUUID()}`;
          try {
            const resp = (await sendServerRequest('item/tool/requestUserInput', {
              threadId,
              turnId,
              itemId: uiId,
              questions: [
                {
                  id: 'q1',
                  header: rule.requireUserInput.header ?? 'Input',
                  question: rule.requireUserInput.question,
                  isOther: false,
                  isSecret: false,
                  options: rule.requireUserInput.options.map(o => ({
                    label: o.label,
                    description: o.description ?? '',
                  })),
                },
              ],
              isBlocking: true,
              autoResolutionMs: null,
            })) as { answers?: Record<string, { answers?: string[] }> };
            invocationRecord.interactions?.push({ type: 'userInput', resp });
            suffixNotes += ` [input:${JSON.stringify(resp?.answers ?? {})}]`;
          } catch {
            if (activeTurn === currentTurn) activeTurn = null;
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 20 },
            });
            return;
          }
        }

        if (rule.requireElicitation) {
          try {
            const resp = await sendServerRequest('mcpServer/elicitation/request', {
              threadId,
              turnId,
              serverName: 'echora_host',
              environmentId: null,
              mode: 'form',
              _meta: null,
              message: rule.requireElicitation.message,
              requestedSchema: rule.requireElicitation.schema,
            });
            invocationRecord.interactions?.push({ type: 'elicitation', resp });
            suffixNotes += ` [elicit:${JSON.stringify(resp ?? {})}]`;
          } catch {
            if (activeTurn === currentTurn) activeTurn = null;
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 20 },
            });
            return;
          }
        }

        if (rule.mcpCall) {
          const mcpItemId = `item_mcp_${randomUUID()}`;
          const hostSpec = cliMcpServers['echora_host'] ?? Object.values(cliMcpServers)[0];
          sendNotification('item/started', {
            threadId,
            turnId,
            item: {
              type: 'mcpToolCall',
              id: mcpItemId,
              server: hostSpec?.name ?? 'echora_host',
              tool: rule.mcpCall.tool,
              arguments: rule.mcpCall.arguments,
              status: 'inProgress',
              result: null,
              error: null,
              durationMs: null,
            },
          });
          if (hostSpec) {
            try {
              const mcpRes = await callMcpTool(hostSpec, rule.mcpCall);
              invocationRecord.mcpResults?.push({ tool: rule.mcpCall.tool, result: mcpRes });
              sendNotification('item/completed', {
                threadId,
                turnId,
                item: {
                  type: 'mcpToolCall',
                  id: mcpItemId,
                  server: hostSpec.name,
                  tool: rule.mcpCall.tool,
                  arguments: rule.mcpCall.arguments,
                  status: 'completed',
                  result: mcpRes,
                  error: null,
                  durationMs: 15,
                },
              });
              suffixNotes += ` [mcp:${rule.mcpCall.tool}:ok]`;
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              invocationRecord.mcpResults?.push({ tool: rule.mcpCall.tool, error: errMsg });
              sendNotification('item/completed', {
                threadId,
                turnId,
                item: {
                  type: 'mcpToolCall',
                  id: mcpItemId,
                  server: hostSpec.name,
                  tool: rule.mcpCall.tool,
                  arguments: rule.mcpCall.arguments,
                  status: 'failed',
                  result: null,
                  error: { message: errMsg },
                  durationMs: 15,
                },
              });
              suffixNotes += ` [mcp:${rule.mcpCall.tool}:err=${errMsg}]`;
            }
          }
        }

        if (rule.exitCode !== undefined && rule.exitCode !== 0) {
          logInvocation(invocationRecord);
          process.exit(rule.exitCode);
        }

        if (currentTurn.aborted) {
          sendNotification('turn/completed', {
            threadId,
            turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 30 },
          });
          if (activeTurn === currentTurn) activeTurn = null;
          return;
        }

        const steeredNote =
          currentTurn.steeredTexts.length > 0 ? ` [steered:${currentTurn.steeredTexts.join('|')}]` : '';
        const finalText =
          (rule.replyText ?? `Codex offline reply: ${promptText}`) + suffixNotes + steeredNote;

        const msgId = `item_msg_${randomUUID()}`;
        sendNotification('item/started', {
          threadId,
          turnId,
          item: { type: 'agentMessage', id: msgId, text: '', phase: 'final_answer' },
        });
        const mid = Math.max(1, Math.floor(finalText.length / 2));
        sendNotification('item/agentMessage/delta', {
          threadId,
          turnId,
          itemId: msgId,
          delta: finalText.slice(0, mid),
        });
        sendNotification('item/agentMessage/delta', {
          threadId,
          turnId,
          itemId: msgId,
          delta: finalText.slice(mid),
        });
        sendNotification('item/completed', {
          threadId,
          turnId,
          item: { type: 'agentMessage', id: msgId, text: finalText, phase: 'final_answer' },
        });

        thread.turns.push({
          id: turnId,
          inputText: promptText,
          replyText: finalText,
          createdAt: new Date().toISOString(),
        });
        saveThread(thread);

        const usage = rule.usage ?? { inputTokens: 140, outputTokens: 55, cacheReadTokens: 20, cacheWriteTokens: 0 };
        sendNotification('thread/tokenUsage/updated', {
          threadId,
          turnId,
          tokenUsage: {
            total: {
              totalTokens: usage.inputTokens + usage.outputTokens,
              inputTokens: usage.inputTokens,
              cachedInputTokens: usage.cacheReadTokens ?? 0,
              cacheWriteInputTokens: usage.cacheWriteTokens ?? 0,
              outputTokens: usage.outputTokens,
              reasoningOutputTokens: 15,
            },
            last: {
              totalTokens: usage.inputTokens + usage.outputTokens,
              inputTokens: usage.inputTokens,
              cachedInputTokens: usage.cacheReadTokens ?? 0,
              cacheWriteInputTokens: usage.cacheWriteTokens ?? 0,
              outputTokens: usage.outputTokens,
              reasoningOutputTokens: 15,
            },
            modelContextWindow: 200_000,
          },
        });

        sendNotification('turn/completed', {
          threadId,
          turn: {
            ...turnObj,
            status: 'completed',
            completedAt: Math.floor(Date.now() / 1000),
            durationMs: 42,
          },
        });
        if (activeTurn === currentTurn) activeTurn = null;
        logInvocation(invocationRecord);
      })();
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
