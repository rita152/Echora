#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const VERSION = process.env.ECHORA_FAKE_CODEX_VERSION ?? 'codex-cli 0.173.0';
const STATE_ROOT = process.env.ECHORA_FAKE_CODEX_STATE_DIR ?? join(process.cwd(), '.fake-codex-state');
const LOG_FILE = process.env.ECHORA_FAKE_CODEX_LOG ?? join(STATE_ROOT, 'invocations.jsonl');

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function logEvent(record) {
  try {
    ensureDir(dirname(LOG_FILE));
    appendFileSync(LOG_FILE, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // ignore
  }
}

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1' || parsed.hostname === '[::1]';
  } catch {
    return false;
  }
}

function parseSseOrJson(text, contentType) {
  if (contentType?.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    let lastData = null;
    for (const line of text.split(/\r?\n/)) {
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

async function callMcpTool(spec, tool, args) {
  if (spec.transport === 'http' && spec.url) {
    if (!isLoopbackUrl(spec.url)) {
      throw new Error(`Blocked non-loopback MCP URL: ${spec.url}`);
    }
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (spec.bearerTokenEnvVar && process.env[spec.bearerTokenEnvVar]) {
      headers.authorization = `Bearer ${process.env[spec.bearerTokenEnvVar]}`;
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
        params: { name: tool, arguments: args },
      }),
    });
    const bodyText = await callResp.text();
    if (!callResp.ok) {
      throw new Error(`MCP tools/call HTTP ${callResp.status}: ${bodyText}`);
    }
    const parsed = parseSseOrJson(bodyText, callResp.headers.get('content-type'));
    if (parsed.error) throw new Error(`MCP error: ${JSON.stringify(parsed.error)}`);
    if (parsed.result && parsed.result.isError) {
      throw new Error(`MCP tool error: ${JSON.stringify(parsed.result)}`);
    }
    return parsed.result ?? parsed;
  }

  if (spec.transport === 'stdio' && spec.command) {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(spec.command, spec.args ?? [], {
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const rl = createInterface({ input: child.stdout });
      let stderr = '';
      child.stderr.on('data', c => { stderr += String(c); });
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGKILL');
          rejectPromise(new Error(`Stdio MCP timeout: ${stderr}`));
        }
      }, 10_000);

      rl.on('line', line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }
        if (msg.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } })}\n`);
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

      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'fake-codex', version: '0.173.0' },
        },
      })}\n`);
    });
  }

  throw new Error(`Unsupported MCP spec: ${JSON.stringify(spec)}`);
}

function splitTopLevelCommas(inner) {
  const items = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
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

function findFirstTopLevelEquals(part) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < part.length; i++) {
    const ch = part[i];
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

function parseValue(raw) {
  const t = raw.trim();
  if (t.startsWith('[') || t.startsWith('"')) {
    try { return JSON.parse(t); } catch { /* ignore */ }
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const inner = t.slice(1, -1).trim();
    const parts = inner ? splitTopLevelCommas(inner) : [];
    if (parts.length > 0 && parts.every((part) => findFirstTopLevelEquals(part) <= 0)) {
      return t;
    }
    const out = {};
    for (const part of parts) {
      const eq = findFirstTopLevelEquals(part);
      if (eq > 0) {
        const rawKey = part.slice(0, eq).trim();
        const k = rawKey.startsWith('"') && rawKey.endsWith('"')
          ? JSON.parse(rawKey)
          : rawKey.startsWith("'") && rawKey.endsWith("'")
            ? rawKey.slice(1, -1)
            : rawKey;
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
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function coerceMcpObject(name, raw) {
  const url = typeof raw.url === 'string' ? raw.url : undefined;
  const command = typeof raw.command === 'string' ? raw.command : undefined;
  return {
    name,
    transport: url ? 'http' : 'stdio',
    ...(url ? { url } : {}),
    ...(typeof raw.bearer_token_env_var === 'string' ? { bearerTokenEnvVar: raw.bearer_token_env_var } : {}),
    ...(typeof raw.http_headers === 'object' && raw.http_headers !== null ? { httpHeaders: raw.http_headers } : {}),
    ...(command ? { command } : {}),
    ...(Array.isArray(raw.args) ? { args: raw.args.map(String) } : {}),
    ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
    ...(typeof raw.env === 'object' && raw.env !== null ? { env: raw.env } : {}),
  };
}

function splitTomlKeyPath(pathExpr) {
  const parts = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < pathExpr.length; i++) {
    const ch = pathExpr[i];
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
      if (current.trim()) {
        const t = current.trim();
        parts.push(t.startsWith('"') && t.endsWith('"') ? JSON.parse(t) : t.startsWith("'") && t.endsWith("'") ? t.slice(1, -1) : t);
      }
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    const t = current.trim();
    parts.push(t.startsWith('"') && t.endsWith('"') ? JSON.parse(t) : t.startsWith("'") && t.endsWith("'") ? t.slice(1, -1) : t);
  }
  return parts;
}

function parseConfigOverrides(argv) {
  const servers = {};
  const overrides = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '-c' || arg === '--config') && i + 1 < argv.length) {
      overrides.push(argv[++i]);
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
      for (const [serverName, spec] of Object.entries(val)) {
        if (typeof spec === 'object' && spec !== null) {
          servers[serverName] = coerceMcpObject(serverName, spec);
        }
      }
      continue;
    }
    if (parts.length < 2) continue;
    const serverName = parts[1];
    const subKey = parts.length > 2 ? parts.slice(2).join('.') : undefined;
    const existing = servers[serverName] ?? { name: serverName, transport: 'stdio' };
    if (!subKey && typeof val === 'object' && val !== null) {
      Object.assign(existing, coerceMcpObject(serverName, val));
    } else if (subKey === 'url' && typeof val === 'string') {
      existing.transport = 'http';
      existing.url = val;
    } else if (subKey === 'bearer_token_env_var' && typeof val === 'string') {
      existing.bearerTokenEnvVar = val;
    } else if (subKey === 'http_headers' && typeof val === 'object' && val !== null) {
      existing.httpHeaders = val;
    } else if (subKey === 'command' && typeof val === 'string') {
      existing.transport = 'stdio';
      existing.command = val;
    } else if (subKey === 'args' && Array.isArray(val)) {
      existing.args = val.map(String);
    } else if (subKey === 'env' && typeof val === 'object' && val !== null) {
      existing.env = val;
    }
    servers[serverName] = existing;
  }
  return servers;
}

function threadPath(threadId) {
  return join(STATE_ROOT, 'threads', `${threadId}.json`);
}

function saveThread(thread) {
  ensureDir(dirname(threadPath(thread.id)));
  writeFileSync(threadPath(thread.id), JSON.stringify(thread, null, 2), 'utf8');
}

function loadThread(threadId) {
  const file = threadPath(threadId);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

function buildWireThread(t, excludeTurns) {
  return {
    id: t.id,
    sessionId: t.id,
    forkedFromId: t.forkedFromId,
    parentThreadId: null,
    preview: t.turns[0]?.inputText ?? '',
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: 'full',
    modelProvider: t.modelProvider,
    model: t.model,
    reasoningEffort: t.reasoningEffort,
    createdAt: t.createdAt,
    updatedAt: Math.floor(Date.now() / 1000),
    recencyAt: null,
    status: { type: 'idle' },
    path: threadPath(t.id),
    cwd: t.cwd,
    cliVersion: '0.173.0',
    originator: null,
    source: 'appServer',
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: excludeTurns
      ? []
      : t.turns.map(turn => ({
          id: turn.id,
          rootTurnId: null,
          items: [],
          itemsView: 'full',
          status: 'completed',
          error: null,
          startedAt: turn.startedAt,
          completedAt: turn.completedAt,
          durationMs: 10,
        })),
  };
}

function discoverSkills(cwd) {
  const skills = [];
  const dir = join(cwd, '.agents', 'skills');
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(dir, entry.name, 'SKILL.md');
      if (existsSync(skillFile)) {
        skills.push({
          name: entry.name,
          description: `Fake skill ${entry.name}`,
          path: skillFile,
          scope: 'repo',
          enabled: true,
          pluginId: null,
        });
      }
    }
  }
  return skills;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--version') || argv.includes('-V')) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (argv[0] !== 'app-server') {
    process.stderr.write(`fake-codex-app-server: unsupported args: ${argv.join(' ')}\n`);
    process.exit(1);
  }

  const mcpServers = parseConfigOverrides(argv);
  const invocation = {
    type: 'startup',
    argv,
    hasTokenInEnv: Boolean(process.env.ECHORA_MCP_TOKEN),
    mcpServers,
    requests: [],
  };
  logEvent(invocation);

  let nextServerReqId = 1;
  const pendingServerRequests = new Map();
  const activeTurns = new Map();
  let latestTurnId = null;
  let optOutMethods = new Set();
  let compactScript = [];
  if (process.env.ECHORA_FAKE_CODEX_COMPACT_SCRIPT) {
    try {
      const parsed = JSON.parse(process.env.ECHORA_FAKE_CODEX_COMPACT_SCRIPT);
      if (Array.isArray(parsed)) compactScript = parsed;
    } catch {
      // ignore invalid script
    }
  }
  let compactCallIndex = 0;

  // Codex 0.173.0 omits "jsonrpc": "2.0" on outgoing messages.
  function writeRaw(obj) {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  function sendResponse(id, result) {
    writeRaw({ id, result });
  }

  function sendError(id, code, message) {
    writeRaw({ id, error: { code, message } });
  }

  function sendNotification(method, params) {
    if (optOutMethods.has(method)) return;
    writeRaw({ method, params, emittedAtMs: Date.now() });
  }

  function sendServerRequest(method, params) {
    const reqId = `srv_${nextServerReqId++}`;
    return new Promise((resolvePromise, rejectPromise) => {
      pendingServerRequests.set(reqId, { resolve: resolvePromise, reject: rejectPromise });
      writeRaw({ id: reqId, method, params });
    });
  }

  function sendServerRequestRaw(method, params) {
    const reqId = `srv_${nextServerReqId++}`;
    return new Promise((resolvePromise) => {
      pendingServerRequests.set(reqId, {
        resolve: (result) => resolvePromise({ ok: true, result }),
        reject: (err) => resolvePromise({ ok: false, error: err }),
      });
      writeRaw({ id: reqId, method, params });
    });
  }

  async function sleepInterruptible(ms, turnState) {
    let remaining = ms;
    while (remaining > 0) {
      if (turnState?.aborted) return false;
      const chunk = Math.min(20, remaining);
      await new Promise(r => setTimeout(r, chunk));
      remaining -= chunk;
    }
    return !(turnState?.aborted ?? false);
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!msg.method && msg.id !== undefined) {
      const pending = pendingServerRequests.get(msg.id);
      if (pending) {
        pendingServerRequests.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message ?? 'Rejected');
          err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    const method = msg.method ?? '';
    const params = msg.params ?? {};
    logEvent({ type: 'rpc', method, params });

    if (method === 'initialized') {
      if (!optOutMethods.has('remoteControl/status/changed')) {
        sendNotification('remoteControl/status/changed', { enabled: false });
      }
      return;
    }

    if (method === 'initialize') {
      const optOut = params.capabilities?.optOutNotificationMethods;
      if (Array.isArray(optOut)) {
        optOutMethods = new Set(optOut.map(String));
      }
      sendResponse(msg.id, {
        userAgent: VERSION.replace('codex-cli ', 'codex-cli/'),
        codexHome: join(STATE_ROOT, 'codex-home'),
        platformFamily: 'unix',
        platformOs: process.platform === 'darwin' ? 'macos' : 'linux',
      });
      return;
    }

    if (method === 'thread/start') {
      const cfg = params.config;
      if (cfg && typeof cfg.mcp_servers === 'object' && cfg.mcp_servers !== null) {
        for (const [name, spec] of Object.entries(cfg.mcp_servers)) {
          if (typeof spec === 'object' && spec !== null) {
            mcpServers[name] = coerceMcpObject(name, spec);
          }
        }
      }
      const thread = {
        id: `thread_${randomUUID()}`,
        cwd: typeof params.cwd === 'string' ? params.cwd : process.cwd(),
        model: typeof params.model === 'string' ? params.model : 'gpt-5.3-codex',
        modelProvider: typeof params.modelProvider === 'string' ? params.modelProvider : 'openai',
        reasoningEffort: 'medium',
        approvalPolicy: params.approvalPolicy ?? 'on-request',
        forkedFromId: null,
        turns: [],
        createdAt: Math.floor(Date.now() / 1000),
      };
      saveThread(thread);
      const wireThread = buildWireThread(thread, false);
      sendResponse(msg.id, {
        thread: wireThread,
        model: thread.model,
        modelProvider: thread.modelProvider,
        serviceTier: null,
        disabledPluginIds: [],
        cwd: thread.cwd,
        instructionSources: [],
        approvalPolicy: thread.approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', writableRoots: [thread.cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        reasoningEffort: thread.reasoningEffort,
      });
      sendNotification('thread/started', { thread: wireThread });
      return;
    }

    if (method === 'thread/resume') {
      const threadId = String(params.threadId ?? '');
      const existing = loadThread(threadId);
      if (!existing) {
        sendError(msg.id, -32602, `Thread not found: ${threadId}`);
        return;
      }
      const cfg = params.config;
      if (cfg && typeof cfg.mcp_servers === 'object' && cfg.mcp_servers !== null) {
        for (const [name, spec] of Object.entries(cfg.mcp_servers)) {
          if (typeof spec === 'object' && spec !== null) {
            mcpServers[name] = coerceMcpObject(name, spec);
          }
        }
      }
      const wireThread = buildWireThread(existing, Boolean(params.excludeTurns));
      sendResponse(msg.id, {
        thread: wireThread,
        model: typeof params.model === 'string' ? params.model : existing.model,
        modelProvider: existing.modelProvider,
        serviceTier: null,
        disabledPluginIds: [],
        cwd: existing.cwd,
        instructionSources: [],
        approvalPolicy: existing.approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', writableRoots: [existing.cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        reasoningEffort: existing.reasoningEffort,
        collaborationMode: null,
        turnsBackwardsCursor: null,
        itemsBackwardsCursor: null,
      });
      return;
    }

    if (method === 'thread/fork') {
      const sourceId = String(params.threadId ?? '');
      const source = loadThread(sourceId);
      if (!source) {
        sendError(msg.id, -32602, `Thread not found: ${sourceId}`);
        return;
      }
      const forked = {
        ...source,
        id: `thread_${randomUUID()}`,
        forkedFromId: sourceId,
        turns: [...source.turns],
        createdAt: Math.floor(Date.now() / 1000),
      };
      saveThread(forked);
      const wireThread = buildWireThread(forked, Boolean(params.excludeTurns));
      sendResponse(msg.id, {
        thread: wireThread,
        model: forked.model,
        modelProvider: forked.modelProvider,
        serviceTier: null,
        disabledPluginIds: [],
        cwd: forked.cwd,
        instructionSources: [],
        approvalPolicy: forked.approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', writableRoots: [forked.cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        reasoningEffort: forked.reasoningEffort,
      });
      sendNotification('thread/started', { thread: wireThread });
      return;
    }

    if (method === 'thread/compact/start') {
      const threadId = String(params.threadId ?? '');
      const stepIdx = compactCallIndex++;
      const stepCfg = compactScript.length > 0 ? (compactScript[stepIdx] ?? null) : null;
      const turnId = typeof stepCfg?.turnId === 'string' && stepCfg.turnId ? stepCfg.turnId : `turn_${randomUUID()}`;
      const itemId = `item_compact_${randomUUID()}`;
      logEvent({ type: 'compact_turn', step: stepIdx, turnId });
      const slowCompactMs = stepCfg?.slowMs !== undefined
        ? Number(stepCfg.slowMs)
        : Number(process.env.ECHORA_FAKE_CODEX_SLOW_COMPACT_MS ?? '0');
      const lateTurnMs = stepCfg?.lateTurnMs !== undefined
        ? Number(stepCfg.lateTurnMs)
        : Number(process.env.ECHORA_FAKE_CODEX_LATE_COMPACT_TURN_MS ?? '0');
      const compactStartDelayMs = stepCfg?.startDelayMs !== undefined
        ? Number(stepCfg.startDelayMs)
        : Number(process.env.ECHORA_FAKE_CODEX_COMPACT_START_DELAY_MS ?? '0');
      const compactErrorDelayMs = stepCfg?.errorDelayMs !== undefined
        ? Number(stepCfg.errorDelayMs)
        : Number(process.env.ECHORA_FAKE_CODEX_COMPACT_ERROR_DELAY_MS ?? '0');
      const compactTurnStatus = typeof stepCfg?.turnStatus === 'string' ? stepCfg.turnStatus : 'completed';
      const compactTurnError = typeof stepCfg?.turnError === 'string'
        ? { message: stepCfg.turnError, codexErrorInfo: null, additionalDetails: null }
        : null;
      const compactTurnObj = {
        id: turnId,
        rootTurnId: null,
        items: [],
        itemsView: 'full',
        status: 'inProgress',
        error: null,
        startedAt: Math.floor(Date.now() / 1000),
        completedAt: null,
        durationMs: null,
      };
      if (stepCfg?.extraTurn && typeof stepCfg.extraTurn === 'object') {
        const extra = stepCfg.extraTurn;
        const extraTurnId = typeof extra.turnId === 'string' && extra.turnId ? extra.turnId : `turn_extra_${randomUUID()}`;
        const extraItemId = `item_compact_${randomUUID()}`;
        const extraTurnObj = {
          id: extraTurnId,
          rootTurnId: null,
          items: [],
          itemsView: 'full',
          status: 'inProgress',
          error: null,
          startedAt: Math.floor(Date.now() / 1000),
          completedAt: null,
          durationMs: null,
        };
        const extraStartMs = Number(extra.startDelayMs ?? 30);
        const extraSlowMs = Number(extra.slowMs ?? 10);
        setTimeout(() => {
          sendNotification('turn/started', { threadId, turn: extraTurnObj });
          sendNotification('item/started', { threadId, turnId: extraTurnId, startedAtMs: Date.now(), item: { type: 'contextCompaction', id: extraItemId } });
          setTimeout(() => {
            sendNotification('thread/compacted', { threadId, turnId: extraTurnId });
            sendNotification('item/completed', { threadId, turnId: extraTurnId, completedAtMs: Date.now(), item: { type: 'contextCompaction', id: extraItemId } });
            sendNotification('turn/completed', {
              threadId,
              turn: { ...extraTurnObj, status: 'completed', completedAt: Math.floor(Date.now() / 1000), durationMs: extraSlowMs },
            });
          }, extraSlowMs);
        }, extraStartMs);
      }
      if (compactErrorDelayMs > 0) {
        setTimeout(() => {
          sendError(msg.id, -32600, 'Compaction RPC rejected');
        }, compactErrorDelayMs);
        return;
      }
      const responseDelayMs = stepCfg?.responseDelayMs !== undefined ? Number(stepCfg.responseDelayMs) : 0;
      if (responseDelayMs > 0) {
        await new Promise(r => setTimeout(r, responseDelayMs));
      }
      sendResponse(msg.id, {});
      if (stepCfg?.omitNotifications) {
        return;
      }
      if (compactStartDelayMs > 0) {
        const currentCompact = { threadId, turnId, aborted: false, steeredTexts: [] };
        activeTurns.set(turnId, currentCompact);
        latestTurnId = turnId;
        void (async () => {
          await new Promise(r => setTimeout(r, compactStartDelayMs));
          if (!stepCfg?.omitTurnStarted) {
            sendNotification('turn/started', { threadId, turn: compactTurnObj });
          }
          if (!stepCfg?.omitContextCompactionItem) {
            sendNotification('item/started', { threadId, turnId, startedAtMs: Date.now(), item: { type: 'contextCompaction', id: itemId } });
          }
          if (typeof stepCfg?.emitUsageAndErrorAfterStartMs === 'number') {
            setTimeout(() => {
              sendNotification('thread/tokenUsage/updated', {
                threadId,
                turnId,
                tokenUsage: {
                  total: { totalTokens: 777, inputTokens: 700, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 77, reasoningOutputTokens: 0 },
                  last: { totalTokens: 777, inputTokens: 700, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 77, reasoningOutputTokens: 0 },
                  modelContextWindow: 200_000,
                },
              });
              sendNotification('error', {
                error: { message: 'Late compaction error', codexErrorInfo: null, additionalDetails: null, misalignment: null },
                willRetry: false,
                threadId,
                turnId,
              });
            }, stepCfg.emitUsageAndErrorAfterStartMs);
          }
          if (stepCfg?.immediateCompacted) {
            if (!stepCfg?.omitCompactedNotification) {
              sendNotification('thread/compacted', { threadId, turnId });
              sendNotification('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: { type: 'contextCompaction', id: itemId } });
            }
            sendNotification('turn/completed', {
              threadId,
              turn: { ...compactTurnObj, status: compactTurnStatus, error: compactTurnError, completedAt: Math.floor(Date.now() / 1000), durationMs: 10 },
            });
            if (activeTurns.get(turnId) === currentCompact) activeTurns.delete(turnId);
            return;
          }
          const ok = await sleepInterruptible(slowCompactMs > 0 ? slowCompactMs : 120, currentCompact);
          if (!ok) {
            sendNotification('turn/completed', {
              threadId,
              turn: { ...compactTurnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 10 },
            });
            if (activeTurns.get(turnId) === currentCompact) activeTurns.delete(turnId);
            return;
          }
          if (!stepCfg?.omitCompactedNotification) {
            sendNotification('thread/compacted', { threadId, turnId });
            sendNotification('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: { type: 'contextCompaction', id: itemId } });
          }
          sendNotification('turn/completed', {
            threadId,
            turn: { ...compactTurnObj, status: compactTurnStatus, error: compactTurnError, completedAt: Math.floor(Date.now() / 1000), durationMs: 10 },
          });
          if (activeTurns.get(turnId) === currentCompact) activeTurns.delete(turnId);
        })();
        return;
      }
      if (slowCompactMs > 0) {
        const currentCompact = { threadId, turnId, aborted: false, steeredTexts: [] };
        activeTurns.set(turnId, currentCompact);
        latestTurnId = turnId;
        sendNotification('turn/started', { threadId, turn: compactTurnObj });
        if (!stepCfg?.omitContextCompactionItem) {
          sendNotification('item/started', { threadId, turnId, startedAtMs: Date.now(), item: { type: 'contextCompaction', id: itemId } });
        }
        void (async () => {
          const ok = await sleepInterruptible(slowCompactMs, currentCompact);
          if (!ok) {
            sendNotification('turn/completed', {
              threadId,
              turn: { ...compactTurnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 10 },
            });
            if (activeTurns.get(turnId) === currentCompact) activeTurns.delete(turnId);
            return;
          }
          if (!stepCfg?.omitCompactedNotification) {
            sendNotification('thread/compacted', { threadId, turnId });
            sendNotification('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: { type: 'contextCompaction', id: itemId } });
          }
          if (stepCfg?.omitCompactedNotification) {
            sendNotification('turn/completed', {
              threadId,
              turn: { ...compactTurnObj, status: 'completed', completedAt: Math.floor(Date.now() / 1000), durationMs: 10 },
            });
          }
          if (activeTurns.get(turnId) === currentCompact) activeTurns.delete(turnId);
        })();
        return;
      }
      sendNotification('item/started', { threadId, turnId, startedAtMs: Date.now(), item: { type: 'contextCompaction', id: itemId } });
      sendNotification('thread/compacted', { threadId, turnId });
      sendNotification('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: { type: 'contextCompaction', id: itemId } });
      if (lateTurnMs > 0) {
        setTimeout(() => {
          sendNotification('turn/completed', {
            threadId,
            turn: { ...compactTurnObj, status: 'completed', completedAt: Math.floor(Date.now() / 1000), durationMs: lateTurnMs },
          });
        }, lateTurnMs);
      }
      return;
    }

    if (method === 'skills/list') {
      const cwds = Array.isArray(params.cwds) ? params.cwds.map(String) : [process.cwd()];
      sendResponse(msg.id, {
        data: cwds.map(cwd => ({
          cwd,
          skills: discoverSkills(cwd),
          errors: [],
        })),
      });
      return;
    }

    if (method === 'model/list') {
      const cursor = params.cursor ?? null;
      if (!cursor) {
        sendResponse(msg.id, {
          data: [
            {
              id: 'gpt-5.3-codex',
              model: 'gpt-5.3-codex',
              upgrade: null,
              upgradeInfo: null,
              availabilityNux: null,
              displayName: 'GPT-5.3 Codex',
              description: 'Primary Codex model',
              modelSpecialty: null,
              hidden: false,
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Fast' },
                { reasoningEffort: 'medium', description: 'Balanced' },
                { reasoningEffort: 'high', description: 'Deep' },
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
          nextCursor: 'page-2',
        });
      } else {
        sendResponse(msg.id, {
          data: [
            {
              id: 'gpt-5.1-codex-mini',
              model: 'gpt-5.1-codex-mini',
              upgrade: null,
              upgradeInfo: null,
              availabilityNux: null,
              displayName: 'GPT-5.1 Codex Mini',
              description: 'Fast lightweight Codex model',
              modelSpecialty: null,
              hidden: false,
              supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }],
              defaultReasoningEffort: 'low',
              inputModalities: ['text'],
              supportsPersonality: false,
              multiAgentVersion: null,
              additionalSpeedTiers: [],
              serviceTiers: [],
              defaultServiceTier: null,
              availableAccessPrograms: null,
              isDefault: false,
            },
          ],
          nextCursor: process.env.ECHORA_FAKE_CODEX_MODEL_CURSOR_CYCLE === '1' ? 'page-2' : null,
        });
      }
      return;
    }

    if (method === 'account/read') {
      const unauth = process.env.ECHORA_FAKE_CODEX_AUTH === 'unauthenticated';
      sendResponse(msg.id, {
        account: unauth
          ? null
          : {
              type: 'chatgpt',
              email: 'codex-test@example.test',
              planType: 'pro',
              workspaceName: 'Echora Test',
            },
        userId: unauth ? null : 'usr_fake_123',
        requiresOpenaiAuth: unauth,
      });
      return;
    }

    if (method === 'account/rateLimits/read') {
      sendResponse(msg.id, {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          limitName: 'Codex',
          normalModelSlug: null,
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
          secondary: null,
          credits: null,
          individualLimit: null,
          spendControlReached: false,
          planType: 'pro',
          rateLimitReachedType: null,
        },
        rateLimitsByLimitId: null,
        rateLimitResetCredits: null,
        accountId: 'acct_fake_123',
        rateLimitUpsell: null,
      });
      return;
    }

    if (method === 'turn/steer') {
      const expectedTurnId = String(params.expectedTurnId ?? '');
      const targetTurn = activeTurns.get(expectedTurnId);
      if (!targetTurn) {
        sendError(msg.id, -32602, `No active turn matching ${expectedTurnId}`);
        return;
      }
      const inputItems = Array.isArray(params.input) ? params.input : [];
      const steeredText = inputItems.map(i => i.text ?? '').filter(Boolean).join(' ');
      targetTurn.steeredTexts.push(steeredText);
      sendResponse(msg.id, { turnId: targetTurn.turnId });
      return;
    }

    if (method === 'turn/interrupt') {
      const targetTurnId = typeof params.turnId === 'string' && params.turnId ? params.turnId : latestTurnId;
      const targetTurn = targetTurnId ? activeTurns.get(targetTurnId) : undefined;
      if (targetTurn) {
        targetTurn.aborted = true;
      }
      for (const [reqId, pending] of pendingServerRequests.entries()) {
        pendingServerRequests.delete(reqId);
        pending.reject(new Error('Turn interrupted'));
      }
      sendResponse(msg.id, {});
      return;
    }

    if (method === 'turn/start') {
      const threadId = String(params.threadId ?? '');
      const thread = loadThread(threadId);
      if (!thread) {
        sendError(msg.id, -32602, `Thread not found: ${threadId}`);
        return;
      }

      const inputItems = Array.isArray(params.input) ? params.input : [];
      const promptText = inputItems.map(i => (typeof i.text === 'string' ? i.text : `[${i.type}]`)).join(' ');
      const imagePaths = inputItems.filter(i => i.type === 'localImage').map(i => i.path);
      const turnId = `turn_${randomUUID()}`;
      const startedAt = Math.floor(Date.now() / 1000);
      const turnObj = {
        id: turnId,
        rootTurnId: null,
        items: [],
        itemsView: 'full',
        status: 'inProgress',
        error: null,
        startedAt,
        completedAt: null,
        durationMs: null,
      };

      const delayTurnMatch = /\[scenario:delay-turn-start:(\d+)\]/.exec(promptText);
      if (delayTurnMatch) {
        await new Promise(r => setTimeout(r, Number(delayTurnMatch[1])));
      }

      const currentTurn = { threadId, turnId, aborted: false, steeredTexts: [] };
      activeTurns.set(turnId, currentTurn);
      latestTurnId = turnId;

      const startedBeforeRespMatch = /\[scenario:turn-started-before-response:(\d+)\]/.exec(promptText);
      const earlyUsageBeforeResp = promptText.includes('[scenario:early-usage-before-response]');
      const omitTurnStarted = promptText.includes('[scenario:omit-turn-started]');
      if (startedBeforeRespMatch) {
        sendNotification('turn/started', { threadId, turn: turnObj });
        if (earlyUsageBeforeResp) {
          sendNotification('thread/tokenUsage/updated', {
            threadId,
            turnId,
            tokenUsage: {
              total: { totalTokens: 321, inputTokens: 300, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 21, reasoningOutputTokens: 0 },
              last: { totalTokens: 321, inputTokens: 300, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 21, reasoningOutputTokens: 0 },
              modelContextWindow: 200_000,
            },
          });
        }
        await new Promise(r => setTimeout(r, Number(startedBeforeRespMatch[1])));
        sendResponse(msg.id, { turn: turnObj });
      } else {
        sendResponse(msg.id, { turn: turnObj });
        if (!omitTurnStarted) {
          const delayNotifMatch = /\[scenario:delay-turn-started-notif:(\d+)\]/.exec(promptText);
          if (delayNotifMatch) {
            await new Promise(r => setTimeout(r, Number(delayNotifMatch[1])));
          }
          sendNotification('turn/started', { threadId, turn: turnObj });
        }
      }

      void (async () => {
        const notes = [];
        if (params.model) notes.push(`model=${params.model}`);
        if (params.effort) notes.push(`effort=${params.effort}`);
        if (imagePaths.length > 0) notes.push(`images=${imagePaths.length}`);

        if (promptText.includes('[scenario:crash]')) {
          process.exit(137);
        }

        if (promptText.includes('[scenario:turn-fail-null-error]')) {
          sendNotification('turn/completed', {
            threadId,
            turn: {
              ...turnObj,
              status: 'failed',
              error: null,
              completedAt: Math.floor(Date.now() / 1000),
              durationMs: 10,
            },
          });
          if (activeTurns.get(turnId) === currentTurn) activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes('[scenario:turn-error]')) {
          sendNotification('error', {
            error: { message: 'Model quota exceeded', codexErrorInfo: null, additionalDetails: null, misalignment: null },
            willRetry: false,
            threadId,
            turnId,
          });
          sendNotification('turn/completed', {
            threadId,
            turn: {
              ...turnObj,
              status: 'failed',
              error: { message: 'Model quota exceeded', codexErrorInfo: null, additionalDetails: null, misalignment: null },
              completedAt: Math.floor(Date.now() / 1000),
              durationMs: 10,
            },
          });
          if (activeTurns.get(turnId) === currentTurn) activeTurns.delete(turnId);
          return;
        }

        if (promptText.includes('[scenario:invalid-json]')) {
          process.stdout.write('not-valid-json-noise-line\n');
        }

        const slowMatch = /\[scenario:slow:(\d+)\]/.exec(promptText);
        if (slowMatch) {
          const ok = await sleepInterruptible(Number(slowMatch[1]), currentTurn);
          if (!ok) {
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 25 },
            });
            if (activeTurns.get(turnId) === currentTurn) activeTurns.delete(turnId);
            return;
          }
        }

        if (promptText.includes('[scenario:reasoning-and-tools]')) {
          const rId = `item_reason_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: { type: 'reasoning', id: rId, summary: [], content: [] },
          });
          sendNotification('item/reasoning/summaryTextDelta', {
            threadId,
            turnId,
            itemId: rId,
            delta: 'Checking repo ',
            summaryIndex: 0,
          });
          sendNotification('item/reasoning/textDelta', {
            threadId,
            turnId,
            itemId: rId,
            delta: 'and running command',
            contentIndex: 0,
          });
          sendNotification('item/completed', {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { type: 'reasoning', id: rId, summary: ['Checked'], content: [] },
          });

          const cId = `item_cmd_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: {
              type: 'commandExecution',
              id: cId,
              pluginId: null,
              scriptPath: null,
              command: 'echo hello',
              cwd: thread.cwd,
              processId: 'proc-1',
              source: 'agent',
              status: 'inProgress',
              commandActions: [],
              aggregatedOutput: null,
              exitCode: null,
              durationMs: null,
            },
          });
          sendNotification('item/commandExecution/outputDelta', { threadId, turnId, itemId: cId, delta: 'hel' });
          sendNotification('item/commandExecution/outputDelta', { threadId, turnId, itemId: cId, delta: 'lo\n' });
          sendNotification('item/completed', {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: {
              type: 'commandExecution',
              id: cId,
              pluginId: null,
              scriptPath: null,
              command: 'echo hello',
              cwd: thread.cwd,
              processId: 'proc-1',
              source: 'agent',
              status: 'completed',
              commandActions: [],
              aggregatedOutput: 'hello\n',
              exitCode: 0,
              durationMs: 12,
            },
          });
        }

        if (promptText.includes('[scenario:file-patch]')) {
          const fcId = `item_fc_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: { type: 'fileChange', id: fcId, changes: [], status: 'inProgress' },
          });
          const diff = '@@ -1 +1 @@\n-old\n+new';
          sendNotification('item/fileChange/patchUpdated', {
            threadId,
            turnId,
            itemId: fcId,
            changes: [{ path: 'src/old.ts', kind: { type: 'update', move_path: 'src/renamed.ts' }, diff }],
          });
          sendNotification('turn/diff/updated', {
            threadId,
            turnId,
            diff: '--- a/src/old.ts\n+++ b/src/renamed.ts\n@@ -1 +1 @@\n-old\n+new',
          });
          // Deliberately emit changes: [] on item/completed to test patch preservation!
          sendNotification('item/completed', {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { type: 'fileChange', id: fcId, changes: [], status: 'completed' },
          });
        }

        if (promptText.includes('[scenario:plan]')) {
          sendNotification('turn/plan/updated', {
            threadId,
            turnId,
            explanation: 'Codex Refactor Plan',
            plan: [
              { step: 'Read files', status: 'completed' },
              { step: 'Apply edits', status: 'inProgress' },
              { step: 'Run tests', status: 'pending' },
            ],
          });
        }

        if (promptText.includes('[scenario:malformed-mcp]')) {
          const mId = `item_mcp_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: {
              type: 'mcpToolCall',
              id: mId,
              server: 'echora_host',
              environmentId: null,
              tool: 'broken_probe',
              status: 'inProgress',
              arguments: '{"broken": [unclosed_json',
              appContext: null,
              mcpAppUi: null,
              pluginId: null,
              readOnlyHint: true,
              result: null,
              error: null,
              durationMs: null,
            },
          });
          sendNotification('item/mcpToolCall/progress', { threadId, turnId, itemId: mId, message: 'step 1' });
          sendNotification('item/mcpToolCall/progress', { threadId, turnId, itemId: mId, message: 'step 2' });
          sendNotification('item/completed', {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: {
              type: 'mcpToolCall',
              id: mId,
              server: 'echora_host',
              environmentId: null,
              tool: 'broken_probe',
              status: 'failed',
              arguments: '{"broken": [unclosed_json',
              appContext: null,
              mcpAppUi: null,
              pluginId: null,
              readOnlyHint: true,
              result: null,
              error: { message: 'Malformed args' },
              durationMs: 4,
            },
          });
        }

        if (promptText.includes('[scenario:multi-approval-id]')) {
          const sharedItemId = 'item_shared_cmd';
          try {
            const r1 = await sendServerRequest('item/commandExecution/requestApproval', {
              kind: 'command',
              threadId,
              turnId,
              itemId: sharedItemId,
              startedAtMs: Date.now(),
              approvalId: 'approval-uuid-1',
              environmentId: null,
              reason: 'Run subcommand 1',
              command: 'ls -la',
              cwd: thread.cwd,
            });
            const r2 = await sendServerRequest('item/commandExecution/requestApproval', {
              kind: 'writeStdin',
              threadId,
              turnId,
              itemId: sharedItemId,
              startedAtMs: Date.now(),
              approvalId: 'approval-uuid-2',
              environmentId: null,
              reason: 'Send stdin confirmation',
              command: 'yes',
              cwd: thread.cwd,
            });
            notes.push(`multiApproval=${r1.decision}+${r2.decision}`);
          } catch {
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 15 },
            });
            if (activeTurns.get(turnId) === currentTurn) activeTurns.delete(turnId);
            return;
          }
        }

        if (promptText.includes('[scenario:all-interactions]')) {
          try {
            const cmdResp = await sendServerRequest('item/commandExecution/requestApproval', {
              kind: 'command',
              threadId,
              turnId,
              itemId: 'item_cmd_1',
              startedAtMs: Date.now(),
              approvalId: null,
              environmentId: null,
              reason: 'Run tests',
              command: 'npm test',
              cwd: thread.cwd,
            });
            const fileResp = await sendServerRequest('item/fileChange/requestApproval', {
              threadId,
              turnId,
              itemId: 'item_fc_1',
              startedAtMs: Date.now(),
              reason: 'Modify index.ts',
              grantRoot: thread.cwd,
            });
            const permResp = await sendServerRequest('item/permissions/requestApproval', {
              threadId,
              turnId,
              itemId: 'item_perm_1',
              environmentId: null,
              startedAtMs: Date.now(),
              cwd: thread.cwd,
              reason: 'Need network access',
              permissions: {
                network: { enabled: true },
                fileSystem: { read: [thread.cwd], write: null },
              },
            });
            const inputResp = await sendServerRequest('item/tool/requestUserInput', {
              threadId,
              turnId,
              itemId: 'item_ui_1',
              questions: [
                {
                  id: 'q1',
                  header: 'Env',
                  question: 'Select target environment',
                  isOther: false,
                  isSecret: false,
                  options: [
                    { label: 'staging', description: 'Staging env' },
                    { label: 'prod', description: 'Production env' },
                  ],
                },
              ],
              isBlocking: true,
              autoResolutionMs: null,
            });
            const elicitResp = await sendServerRequest('mcpServer/elicitation/request', {
              threadId,
              turnId,
              serverName: 'echora_host',
              environmentId: null,
              mode: 'form',
              _meta: null,
              message: 'Provide release tag',
              requestedSchema: {
                type: 'object',
                properties: { tag: { type: 'string', description: 'Release tag' } },
              },
            });
            notes.push(`interactions=${JSON.stringify({ cmdResp, fileResp, permResp, inputResp, elicitResp })}`);
          } catch {
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 20 },
            });
            if (activeTurns.get(turnId) === currentTurn) activeTurns.delete(turnId);
            return;
          }
        }

        if (promptText.includes('[scenario:approve-then-interrupt]')) {
          try {
            const resp = await sendServerRequest('item/commandExecution/requestApproval', {
              kind: 'command',
              threadId,
              turnId,
              itemId: 'item_abort_test',
              startedAtMs: Date.now(),
              approvalId: null,
              environmentId: null,
              reason: 'Wait for abort vs decline',
              command: 'sleep 10',
              cwd: thread.cwd,
            });
            // If declined instead of interrupted, turn completes normally!
            notes.push(`approvalResult=${resp.decision}`);
          } catch {
            sendNotification('turn/completed', {
              threadId,
              turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 20 },
            });
            if (activeTurns.get(turnId) === currentTurn) activeTurns.delete(turnId);
            return;
          }
        }

        if (promptText.includes('[scenario:server-resolved]')) {
          const reqId = `srv_${nextServerReqId++}`;
          const srvPromise = new Promise((resolvePromise, rejectPromise) => {
            pendingServerRequests.set(reqId, { resolve: resolvePromise, reject: rejectPromise });
            writeRaw({
              id: reqId,
              method: 'item/commandExecution/requestApproval',
              params: {
                kind: 'command',
                threadId,
                turnId,
                itemId: 'item_srv_res',
                startedAtMs: Date.now(),
                approvalId: null,
                environmentId: null,
                reason: 'Auto-resolved server-side',
                command: 'pwd',
                cwd: thread.cwd,
              },
            });
          });
          setTimeout(() => {
            const p = pendingServerRequests.get(reqId);
            if (p) {
              pendingServerRequests.delete(reqId);
              sendNotification('serverRequest/resolved', { threadId, requestId: reqId });
              p.resolve({ decision: 'accept' });
            }
          }, 40);
          await srvPromise;
          notes.push('serverResolved=ok');
        }

        const mcpMatch = /\[scenario:mcp-call:([a-zA-Z0-9_-]+):(\{[^\n]*?\})\]/.exec(promptText);
        if (mcpMatch) {
          const toolName = mcpMatch[1];
          const toolArgs = JSON.parse(mcpMatch[2]);
          const hostSpec = mcpServers.echora_host ?? Object.values(mcpServers)[0];
          const mcpItemId = `item_mcp_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: {
              type: 'mcpToolCall',
              id: mcpItemId,
              server: hostSpec?.name ?? 'echora_host',
              environmentId: null,
              tool: toolName,
              status: 'inProgress',
              arguments: toolArgs,
              appContext: null,
              mcpAppUi: null,
              pluginId: null,
              readOnlyHint: false,
              result: null,
              error: null,
              durationMs: null,
            },
          });
          try {
            if (!hostSpec) throw new Error('No echora_host MCP server configured');
            const mcpRes = await callMcpTool(hostSpec, toolName, toolArgs);
            sendNotification('item/completed', {
              threadId,
              turnId,
              completedAtMs: Date.now(),
              item: {
                type: 'mcpToolCall',
                id: mcpItemId,
                server: hostSpec.name,
                environmentId: null,
                tool: toolName,
                status: 'completed',
                arguments: toolArgs,
                appContext: null,
                mcpAppUi: null,
                pluginId: null,
                readOnlyHint: false,
                result: mcpRes,
                error: null,
                durationMs: 10,
              },
            });
            notes.push(`mcp:${toolName}=ok`);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            sendNotification('item/completed', {
              threadId,
              turnId,
              completedAtMs: Date.now(),
              item: {
                type: 'mcpToolCall',
                id: mcpItemId,
                server: hostSpec?.name ?? 'echora_host',
                environmentId: null,
                tool: toolName,
                status: 'failed',
                arguments: toolArgs,
                appContext: null,
                mcpAppUi: null,
                pluginId: null,
                readOnlyHint: false,
                result: null,
                error: { message: errMsg },
                durationMs: 10,
              },
            });
            notes.push(`mcp:${toolName}=err:${errMsg}`);
          }
        }

        if (promptText.includes('[scenario:pure-rename]')) {
          const fcRenameId = `item_fc_rename_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: { type: 'fileChange', id: fcRenameId, changes: [], status: 'inProgress' },
          });
          sendNotification('item/fileChange/patchUpdated', {
            threadId,
            turnId,
            itemId: fcRenameId,
            changes: [{ path: 'src/old_name.ts', kind: { type: 'update', move_path: 'src/new_name.ts' }, diff: '' }],
          });
          sendNotification('item/completed', {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { type: 'fileChange', id: fcRenameId, changes: [], status: 'completed' },
          });
        }

        if (promptText.includes('[scenario:overlapping-reasoning]')) {
          const rOverlapId = `item_reason_overlap_${randomUUID()}`;
          const cOverlapId = `item_cmd_overlap_${randomUUID()}`;
          sendNotification('item/started', {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: { type: 'reasoning', id: rOverlapId, summary: [], content: [] },
          });
          sendNotification('item/reasoning/summaryTextDelta', {
            threadId,
            turnId,
            itemId: rOverlapId,
            delta: 'Thinking before overlap',
            summaryIndex: 0,
          });
          sendNotification('item/started', {
            threadId,
            turnId,
            startedAtMs: Date.now(),
            item: {
              type: 'commandExecution',
              id: cOverlapId,
              pluginId: null,
              scriptPath: null,
              command: 'pwd',
              cwd: thread.cwd,
              processId: 'proc-overlap',
              source: 'agent',
              status: 'inProgress',
              commandActions: [],
              aggregatedOutput: null,
              exitCode: null,
              durationMs: null,
            },
          });
          sendNotification('item/completed', {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: {
              type: 'commandExecution',
              id: cOverlapId,
              pluginId: null,
              scriptPath: null,
              command: 'pwd',
              cwd: thread.cwd,
              processId: 'proc-overlap',
              source: 'agent',
              status: 'completed',
              commandActions: [],
              aggregatedOutput: '/tmp\n',
              exitCode: 0,
              durationMs: 5,
            },
          });
          sendNotification('item/completed', {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: { type: 'reasoning', id: rOverlapId, summary: ['Thinking before overlap'], content: [] },
          });
        }

        if (promptText.includes('[scenario:malformed-server-requests]')) {
          const rNull = await sendServerRequestRaw('item/commandExecution/requestApproval', null);
          const rBadQuestions = await sendServerRequestRaw('item/tool/requestUserInput', {
            threadId,
            turnId,
            itemId: 'bad_ui_item',
            questions: null,
            isBlocking: true,
            autoResolutionMs: null,
          });
          notes.push(`malformed=${rNull.error?.code ?? 'ok'},${rBadQuestions.error?.code ?? 'ok'}`);
        }

        if (promptText.includes('[scenario:malformed-user-input-options]')) {
          const rOptStr = await sendServerRequestRaw('item/tool/requestUserInput', {
            threadId,
            turnId,
            itemId: 'bad_opts_str',
            questions: [{ id: 'q1', question: 'Pick?', options: 'not-an-array' }],
            isBlocking: true,
            autoResolutionMs: null,
          });
          const rOptNullElem = await sendServerRequestRaw('item/tool/requestUserInput', {
            threadId,
            turnId,
            itemId: 'bad_opts_null',
            questions: [{ id: 'q1', question: 'Pick?', options: [null] }],
            isBlocking: true,
            autoResolutionMs: null,
          });
          const rOptBadLabel = await sendServerRequestRaw('item/tool/requestUserInput', {
            threadId,
            turnId,
            itemId: 'bad_opts_label',
            questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 123 }] }],
            isBlocking: true,
            autoResolutionMs: null,
          });
          const rOptBadDesc = await sendServerRequestRaw('item/tool/requestUserInput', {
            threadId,
            turnId,
            itemId: 'bad_opts_desc',
            questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'ok', description: 456 }] }],
            isBlocking: true,
            autoResolutionMs: null,
          });
          notes.push(
            `badOptions=${rOptStr.error?.code ?? 'ok'},${rOptNullElem.error?.code ?? 'ok'},${rOptBadLabel.error?.code ?? 'ok'},${rOptBadDesc.error?.code ?? 'ok'}`,
          );
        }

        if (promptText.includes('[scenario:malformed-notifications]')) {
          sendNotification('turn/started', { threadId, turn: null });
          sendNotification('turn/completed', { threadId, turn: null });
          sendNotification('item/started', { threadId, turnId, startedAtMs: Date.now(), item: null });
          sendNotification('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: null });
          sendNotification('turn/plan/updated', { threadId, turnId, explanation: 'Bad plan', plan: null });
          sendNotification('turn/diff/updated', { threadId, turnId, diff: null });
          sendNotification('error', { error: null, willRetry: false, threadId, turnId });
          sendNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: null });
        }

        if (currentTurn.aborted) {
          sendNotification('turn/completed', {
            threadId,
            turn: { ...turnObj, status: 'interrupted', completedAt: Math.floor(Date.now() / 1000), durationMs: 20 },
          });
          if (activeTurns.get(turnId) === currentTurn) activeTurns.delete(turnId);
          return;
        }

        const steeredNote = currentTurn.steeredTexts.length > 0
          ? ` steered=[${currentTurn.steeredTexts.join('|')}]`
          : '';
        const finalText = `FakeCodex: ${promptText}${notes.length ? ` (${notes.join(', ')})` : ''}${steeredNote}`;

        const msgId = `item_msg_${randomUUID()}`;
        sendNotification('item/started', {
          threadId,
          turnId,
          startedAtMs: Date.now(),
          item: {
            type: 'agentMessage',
            id: msgId,
            text: '',
            phase: 'final_answer',
            moderation: null,
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        });
        if (promptText.includes('[scenario:split-utf8]')) {
          const utf8Line = `${JSON.stringify({
            method: 'item/agentMessage/delta',
            params: { threadId, turnId, itemId: msgId, delta: '你好世界🚀' },
            emittedAtMs: Date.now(),
          })}\n`;
          const buf = Buffer.from(utf8Line, 'utf8');
          const marker = Buffer.from('世', 'utf8');
          const splitAt = buf.indexOf(marker) + 1;
          process.stdout.write(buf.subarray(0, splitAt));
          await new Promise(r => setTimeout(r, 15));
          process.stdout.write(buf.subarray(splitAt));
        } else {
          const mid = Math.max(1, Math.floor(finalText.length / 2));
          sendNotification('item/agentMessage/delta', { threadId, turnId, itemId: msgId, delta: finalText.slice(0, mid) });
          sendNotification('item/agentMessage/delta', { threadId, turnId, itemId: msgId, delta: finalText.slice(mid) });
        }
        sendNotification('item/completed', {
          threadId,
          turnId,
          completedAtMs: Date.now(),
          item: {
            type: 'agentMessage',
            id: msgId,
            text: promptText.includes('[scenario:split-utf8]') ? '你好世界🚀' : finalText,
            phase: 'final_answer',
            moderation: null,
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        });

        thread.turns.push({
          id: turnId,
          inputText: promptText,
          replyText: finalText,
          startedAt,
          completedAt: Math.floor(Date.now() / 1000),
        });
        saveThread(thread);

        if (promptText.includes('[scenario:usage-nonadjacent-and-zero-total]')) {
          const u1 = {
            total: { totalTokens: 1200, inputTokens: 1000, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 0 },
            last: { totalTokens: 0, inputTokens: 1000, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 0 },
            modelContextWindow: 200_000,
          };
          const u2 = {
            total: { totalTokens: 2450, inputTokens: 2000, cachedInputTokens: 1600, cacheWriteInputTokens: 0, outputTokens: 400, reasoningOutputTokens: 50 },
            last: { totalTokens: 1250, inputTokens: 1000, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 50 },
            modelContextWindow: 200_000,
          };
          sendNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: u1 });
          sendNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: u1 });
          sendNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: u2 });
          // Non-adjacent duplicate of u1 — must still be deduplicated!
          sendNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: u1 });
        } else if (promptText.includes('[scenario:usage-dedup]')) {
          const step1 = {
            total: { totalTokens: 150, inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 10 },
            last: { totalTokens: 150, inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 10 },
            modelContextWindow: 200_000,
          };
          const step2 = {
            total: { totalTokens: 250, inputTokens: 170, cachedInputTokens: 30, cacheWriteInputTokens: 0, outputTokens: 80, reasoningOutputTokens: 15 },
            last: { totalTokens: 100, inputTokens: 70, cachedInputTokens: 10, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 5 },
            modelContextWindow: 200_000,
          };
          sendNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: step1 });
          sendNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: step2 });
          // Duplicate emission of step2 — driver must deduplicate!
          sendNotification('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: step2 });
        } else if (!earlyUsageBeforeResp) {
          // Simulate cumulative total growing across turns while last stays per-turn
          const prevTurnCount = Math.max(0, thread.turns.length - 1);
          const lastBreakdown = {
            totalTokens: 120,
            inputTokens: 80,
            cachedInputTokens: 20,
            cacheWriteInputTokens: 0,
            outputTokens: 40,
            reasoningOutputTokens: 10,
          };
          const totalBreakdown = {
            totalTokens: lastBreakdown.totalTokens * (prevTurnCount + 1),
            inputTokens: lastBreakdown.inputTokens * (prevTurnCount + 1),
            cachedInputTokens: lastBreakdown.cachedInputTokens * (prevTurnCount + 1),
            cacheWriteInputTokens: 0,
            outputTokens: lastBreakdown.outputTokens * (prevTurnCount + 1),
            reasoningOutputTokens: 10 * (prevTurnCount + 1),
          };
          sendNotification('thread/tokenUsage/updated', {
            threadId,
            turnId,
            tokenUsage: {
              total: totalBreakdown,
              last: lastBreakdown,
              modelContextWindow: 200_000,
            },
          });
        }

        sendNotification('turn/completed', {
          threadId,
          turn: {
            ...turnObj,
            status: 'completed',
            completedAt: Math.floor(Date.now() / 1000),
            durationMs: 25,
          },
        });
        if (activeTurns.get(turnId) === currentTurn) activeTurns.delete(turnId);
      })();
      return;
    }

    if (msg.id !== undefined) {
      sendError(msg.id, -32601, `Method not found: ${method}`);
    }
  });

  rl.on('close', () => {
    process.exit(0);
  });
}

void main();
