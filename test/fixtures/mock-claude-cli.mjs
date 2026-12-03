#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
const VERSION_NUM = process.env.MOCK_CLAUDE_VERSION_NUM ?? '2.1.328';
const VERSION_STRING = process.env.MOCK_CLAUDE_VERSION ?? `${VERSION_NUM} (Claude Code)`;
const STATE_DIR = process.env.MOCK_CLAUDE_STATE_DIR ?? '';

function logEvent(record) {
  const logFile = process.env.MOCK_CLAUDE_LOG_FILE || (STATE_DIR ? join(STATE_DIR, 'invocations.jsonl') : '');
  if (!logFile) return;
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // ignore logging failures in tests
  }
}

if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write(`${VERSION_STRING}\n`);
  process.exit(0);
}

if (argv[0] === 'auth' && argv[1] === 'status') {
  const unauth = process.env.MOCK_CLAUDE_AUTH === 'unauthenticated';
  const payload = unauth
    ? { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }
    : {
        loggedIn: true,
        authMethod: 'oauth_token',
        apiProvider: 'firstParty',
        configDirectory: process.env.HOME ? join(process.env.HOME, '.claude') : undefined,
      };
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    process.stdout.write(unauth ? 'Not logged in\n' : 'Logged in\n');
  }
  process.exit(0);
}

function parseCliArgs(args) {
  let resumeId = null;
  let sessionId = null;
  let forkSession = false;
  let model = 'claude-sonnet-4-6';
  let effort = 'medium';
  let permissionMode = 'default';
  const mcpConfigs = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--resume' || arg === '-r') {
      resumeId = args[++i] ?? null;
    } else if (arg.startsWith('--resume=')) {
      resumeId = arg.slice('--resume='.length);
    } else if (arg === '--session-id') {
      sessionId = args[++i] ?? null;
    } else if (arg.startsWith('--session-id=')) {
      sessionId = arg.slice('--session-id='.length);
    } else if (arg === '--fork-session') {
      forkSession = true;
    } else if (arg === '--model') {
      model = args[++i] ?? model;
    } else if (arg.startsWith('--model=')) {
      model = arg.slice('--model='.length);
    } else if (arg === '--effort') {
      effort = args[++i] ?? effort;
    } else if (arg.startsWith('--effort=')) {
      effort = arg.slice('--effort='.length);
    } else if (arg === '--permission-mode') {
      permissionMode = args[++i] ?? permissionMode;
    } else if (arg.startsWith('--permission-mode=')) {
      permissionMode = arg.slice('--permission-mode='.length);
    } else if (arg === '--mcp-config') {
      while (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        mcpConfigs.push(args[++i]);
      }
    } else if (arg.startsWith('--mcp-config=')) {
      mcpConfigs.push(arg.slice('--mcp-config='.length));
    }
  }

  const parsedMcpServers = {};
  for (const raw of mcpConfigs) {
    try {
      const jsonText = !raw.trim().startsWith('{') && existsSync(raw) ? readFileSync(raw, 'utf8') : raw;
      const parsed = JSON.parse(jsonText);
      const table = parsed.mcpServers ?? parsed;
      if (table && typeof table === 'object') {
        Object.assign(parsedMcpServers, table);
      }
    } catch {
      // ignore invalid mcp-config
    }
  }

  return { resumeId, sessionId, forkSession, model, effort, permissionMode, parsedMcpServers };
}

function sessionPath(id) {
  return STATE_DIR ? join(STATE_DIR, 'sessions', `${id}.json`) : '';
}

function loadPersistedSession(id) {
  const path = sessionPath(id);
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function savePersistedSession(session) {
  const path = sessionPath(session.sessionId);
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(session, null, 2), 'utf8');
}

const parsedArgs = parseCliArgs(argv);
const prior = parsedArgs.resumeId ? loadPersistedSession(parsedArgs.resumeId) : null;
const activeSessionId =
  parsedArgs.forkSession || !parsedArgs.resumeId
    ? (parsedArgs.sessionId ?? randomUUID())
    : parsedArgs.resumeId;

const sessionState = {
  sessionId: activeSessionId,
  model: prior?.model ?? parsedArgs.model,
  effort: parsedArgs.effort,
  turns: prior ? [...prior.turns] : [],
  cumulativeModelUsage: prior?.cumulativeModelUsage ? structuredClone(prior.cumulativeModelUsage) : {},
  mcpServers: { ...parsedArgs.parsedMcpServers },
};

const invocation = {
  pid: process.pid,
  cwd: process.cwd(),
  argv,
  hasBareFlag: argv.includes('--bare'),
  hasStrictMcpFlag: argv.includes('--strict-mcp-config'),
  hasSettingSourcesFlag: argv.some((a) => a === '--setting-sources' || a.startsWith('--setting-sources=')),
  envClaudecodePresent: Object.prototype.hasOwnProperty.call(process.env, 'CLAUDECODE'),
  sessionId: activeSessionId,
  resumeId: parsedArgs.resumeId,
  forkSession: parsedArgs.forkSession,
  controlMethods: [],
  maxThinkingTokensHistory: [],
  initializeMcpServers: null,
  prompts: [],
};

function emit(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

const commandsList = [
  { name: 'compact', description: 'Compact conversation history', argumentHint: '[instructions]' },
  { name: 'review', description: 'Review current changes', argumentHint: '' },
  { name: 'clear', description: 'Clear conversation state', argumentHint: '' },
];

const modelsList = [
  { value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', description: 'Balanced model', supportsEffort: true },
  { value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', description: 'Flagship model', supportsEffort: true },
  { value: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5', description: 'Fast model', supportsEffort: true },
];

let initEmitted = false;
function emitSystemInit() {
  if (initEmitted) return;
  initEmitted = true;
  emit({
    type: 'system',
    subtype: 'init',
    cwd: process.cwd(),
    session_id: activeSessionId,
    tools: ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob', 'Agent', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode'],
    mcp_servers: Object.keys(sessionState.mcpServers).map((name) => ({
      name,
      status: 'connected',
      source: 'sdk',
    })),
    model: sessionState.model,
    permissionMode: parsedArgs.permissionMode,
    slash_commands: commandsList.map((c) => c.name),
    output_style: 'default',
    skills: [],
    plugins: [],
    agents: ['general-purpose', 'Explore'],
    apiKeySource: 'none',
    claude_code_version: VERSION_NUM,
    uuid: randomUUID(),
  });
}

if (process.env.MOCK_CLAUDE_EARLY_INIT === '1') {
  emitSystemInit();
}

const pendingControlResponses = new Map();
let turnAborted = false;
let turnRunning = false;
const steeredQueue = [];
const userMessageQueue = [];
let processingTurn = false;

function sendControlRequest(request) {
  const requestId = `ctrl_${randomUUID()}`;
  return new Promise((resolve, reject) => {
    pendingControlResponses.set(requestId, { resolve, reject });
    emit({
      type: 'control_request',
      request_id: requestId,
      request,
    });
  });
}

function parseSseOrJson(text, contentType) {
  if (contentType?.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    const lines = text.split(/\r?\n/);
    let lastData = null;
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

async function invokeMcpServerTool(spec, toolName, args) {
  if (spec.type === 'http' || spec.url) {
    const parsedUrl = new URL(spec.url);
    if (
      parsedUrl.hostname !== '127.0.0.1' &&
      parsedUrl.hostname !== 'localhost' &&
      parsedUrl.hostname !== '::1' &&
      parsedUrl.hostname !== '[::1]'
    ) {
      throw new Error(`Offline guard blocked non-loopback URL: ${spec.url}`);
    }
    const headers = {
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
          clientInfo: { name: 'mock-claude-cli', version: VERSION_NUM },
        },
      }),
    });
    if (!initResp.ok) {
      throw new Error(`MCP initialize failed (${initResp.status}): ${await initResp.text()}`);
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
        params: { name: toolName, arguments: args },
      }),
    });
    const text = await callResp.text();
    if (!callResp.ok) {
      throw new Error(`MCP tools/call failed (${callResp.status}): ${text}`);
    }
    const parsed = parseSseOrJson(text, callResp.headers.get('content-type'));
    if (parsed.error) {
      throw new Error(`MCP error: ${JSON.stringify(parsed.error)}`);
    }
    return parsed.result ?? parsed;
  }

  if (spec.command) {
    return new Promise((resolve, reject) => {
      const child = spawn(spec.command, spec.args ?? [], {
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const rl = createInterface({ input: child.stdout });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGKILL');
          reject(new Error(`Stdio MCP timeout: ${stderr}`));
        }
      }, 10_000);

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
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
              params: { name: toolName, arguments: args },
            })}\n`,
          );
        } else if (msg.id === 2) {
          settled = true;
          clearTimeout(timer);
          child.kill();
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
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
            clientInfo: { name: 'mock-claude-cli', version: VERSION_NUM },
          },
        })}\n`,
      );
    });
  }

  throw new Error(`Unsupported MCP server spec: ${JSON.stringify(spec)}`);
}

function addCumulativeUsage(modelName, inputTokens, outputTokens, cacheRead = 0, cacheWrite = 0, costUSD = 0.01) {
  const prev = sessionState.cumulativeModelUsage[modelName] ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD: 0,
    contextWindow: 200000,
    maxOutputTokens: 16384,
    provider: 'firstParty',
    canonicalModel: modelName,
  };
  prev.inputTokens += inputTokens;
  prev.outputTokens += outputTokens;
  prev.cacheReadInputTokens += cacheRead;
  prev.cacheCreationInputTokens += cacheWrite;
  prev.costUSD = Number((prev.costUSD + costUSD).toFixed(6));
  sessionState.cumulativeModelUsage[modelName] = prev;
}

function totalCumulativeCost() {
  return Object.values(sessionState.cumulativeModelUsage).reduce((sum, item) => sum + (item.costUSD ?? 0), 0);
}

function extractPromptParts(messageContent) {
  if (typeof messageContent === 'string') {
    return { text: messageContent, textBlockCount: 1, images: [] };
  }
  if (!Array.isArray(messageContent)) {
    return { text: '', textBlockCount: 0, images: [] };
  }
  const texts = [];
  const images = [];
  for (const block of messageContent) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    } else if (block?.type === 'image') {
      images.push({
        sourceType: block.source?.type,
        mediaType: block.source?.media_type,
        dataLength: typeof block.source?.data === 'string' ? block.source.data.length : 0,
      });
    }
  }
  return { text: texts.join('\n'), textBlockCount: texts.length, images };
}

function parseMcpDirective(text) {
  const match = /\[mock:mcp_call:([a-zA-Z0-9_-]+)(?::(\{.*\}))?\]/.exec(text);
  if (!match) return null;
  let args = {};
  if (match[2]) {
    try {
      args = JSON.parse(match[2]);
    } catch {
      args = {};
    }
  }
  return { tool: match[1], args };
}

async function runUserTurn(userMsg) {
  turnRunning = true;
  turnAborted = false;
  steeredQueue.length = 0;

  emitSystemInit();

  const { text: promptText, textBlockCount, images } = extractPromptParts(userMsg.message?.content);
  invocation.prompts.push({ text: promptText, textBlockCount, imageCount: images.length, images });

  if (promptText.includes('[mock:crash]')) {
    logEvent(invocation);
    process.exit(1);
  }

  if (promptText.includes('[mock:no_stream_multi]')) {
    const readId = `toolu_ns_read_${randomUUID().slice(0, 8)}`;
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_no_stream_1_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [
          { type: 'text', text: 'First step: reading file.' },
          { type: 'tool_use', id: readId, name: 'Read', input: { file_path: 'README.md' } },
        ],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: readId, content: 'README contents' }],
      },
    });
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_no_stream_2_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [{ type: 'text', text: 'Second step: final answer.' }],
      },
    });
    addCumulativeUsage(sessionState.model, 100, 50, 20, 10, 0.012);
    sessionState.turns.push({ prompt: promptText, reply: 'Second step: final answer.' });
    savePersistedSession(sessionState);
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 25,
      duration_api_ms: 15,
      num_turns: 1,
      result: 'Second step: final answer.',
      stop_reason: 'end_turn',
      total_cost_usd: totalCumulativeCost(),
      usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 20 },
      modelUsage: structuredClone(sessionState.cumulativeModelUsage),
      permission_denials: [],
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    logEvent(invocation);
    turnRunning = false;
    return;
  }

  if (promptText.includes('[mock:mixed_same_text]')) {
    const streamedMsgId = `msg_mixed_s1_${randomUUID().slice(0, 6)}`;
    const nonStreamedMsgId = `msg_mixed_ns2_${randomUUID().slice(0, 6)}`;
    const readId = `toolu_mixed_read_${randomUUID().slice(0, 8)}`;

    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: {
        type: 'message_start',
        message: { id: streamedMsgId, type: 'message', role: 'assistant', model: sessionState.model, content: [] },
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK.' } },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_stop', index: 0 },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'message_stop' },
    });
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: streamedMsgId,
        role: 'assistant',
        model: sessionState.model,
        content: [
          { type: 'text', text: 'OK.' },
          { type: 'tool_use', id: readId, name: 'Read', input: { file_path: 'README.md' } },
        ],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: readId, content: 'README contents' }],
      },
    });
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: nonStreamedMsgId,
        role: 'assistant',
        model: sessionState.model,
        content: [{ type: 'text', text: 'OK.' }],
      },
    });
    addCumulativeUsage(sessionState.model, 80, 30, 0, 0, 0.008);
    sessionState.turns.push({ prompt: promptText, reply: 'OK.' });
    savePersistedSession(sessionState);
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 25,
      duration_api_ms: 15,
      num_turns: 1,
      result: 'OK.',
      stop_reason: 'end_turn',
      total_cost_usd: totalCumulativeCost(),
      usage: { input_tokens: 80, output_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: structuredClone(sessionState.cumulativeModelUsage),
      permission_denials: [],
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    logEvent(invocation);
    turnRunning = false;
    return;
  }

  if (promptText.includes('[mock:stream_no_msgid]')) {
    const summaryMsgId = `msg_after_noid_${randomUUID().slice(0, 6)}`;
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: {
        type: 'message_start',
        message: { type: 'message', role: 'assistant', model: sessionState.model, content: [] },
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Synth thinking' } },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_stop', index: 0 },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'OK.' } },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_stop', index: 1 },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'message_stop' },
    });
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: summaryMsgId,
        role: 'assistant',
        model: sessionState.model,
        content: [
          { type: 'thinking', thinking: 'Synth thinking' },
          { type: 'text', text: 'OK.' },
        ],
      },
    });
    addCumulativeUsage(sessionState.model, 60, 20, 0, 0, 0.006);
    sessionState.turns.push({ prompt: promptText, reply: 'OK.' });
    savePersistedSession(sessionState);
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 20,
      duration_api_ms: 10,
      num_turns: 1,
      result: 'OK.',
      stop_reason: 'end_turn',
      total_cost_usd: totalCumulativeCost(),
      usage: { input_tokens: 60, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: structuredClone(sessionState.cumulativeModelUsage),
      permission_denials: [],
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    logEvent(invocation);
    turnRunning = false;
    return;
  }

  if (promptText.includes('[mock:tool_only_stream]')) {
    const toolOnlyMsgId = `msg_tool_only_${randomUUID().slice(0, 6)}`;
    const readId = `toolu_to_read_${randomUUID().slice(0, 8)}`;
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: {
        type: 'message_start',
        message: { id: toolOnlyMsgId, type: 'message', role: 'assistant', model: sessionState.model, content: [] },
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: readId, name: 'Read', input: {} },
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"file_path":"package.json"}' },
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_stop', index: 0 },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      event: { type: 'message_stop' },
    });
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: toolOnlyMsgId,
        role: 'assistant',
        model: sessionState.model,
        content: [{ type: 'tool_use', id: readId, name: 'Read', input: { file_path: 'package.json' } }],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: readId, content: '{}' }],
      },
    });
    addCumulativeUsage(sessionState.model, 50, 20, 0, 0, 0.005);
    sessionState.turns.push({ prompt: promptText, reply: '' });
    savePersistedSession(sessionState);
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 20,
      duration_api_ms: 10,
      num_turns: 1,
      result: '',
      stop_reason: 'tool_use',
      total_cost_usd: totalCumulativeCost(),
      usage: { input_tokens: 50, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: structuredClone(sessionState.cumulativeModelUsage),
      permission_denials: [],
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    logEvent(invocation);
    turnRunning = false;
    return;
  }

  if (promptText.trim() === '/clear') {
    sessionState.cumulativeModelUsage = {};
    savePersistedSession(sessionState);
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 10,
      duration_api_ms: 0,
      num_turns: 1,
      result: 'Session cleared',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: {},
      permission_denials: [],
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    logEvent(invocation);
    turnRunning = false;
    return;
  }

  if (promptText.trimStart().startsWith('/compact')) {
    emit({
      type: 'system',
      subtype: 'status',
      status: 'compacting',
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    emit({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: {
        trigger: 'manual',
        pre_tokens: 2400,
        post_tokens: 450,
        duration_ms: 25,
      },
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    emit({
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'success',
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    addCumulativeUsage(sessionState.model, 40, 15, 0, 0, 0.004);
    savePersistedSession(sessionState);
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 25,
      duration_api_ms: 15,
      num_turns: 1,
      result: `Compacted: ${promptText.trim()}`,
      stop_reason: 'end_turn',
      total_cost_usd: totalCumulativeCost(),
      usage: { input_tokens: 40, output_tokens: 15, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: structuredClone(sessionState.cumulativeModelUsage),
      permission_denials: [],
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    logEvent(invocation);
    turnRunning = false;
    return;
  }

  if (promptText.includes('[mock:error]')) {
    addCumulativeUsage(sessionState.model, 10, 5, 0, 0, 0.001);
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      duration_ms: 15,
      duration_api_ms: 10,
      num_turns: 1,
      errors: ['Simulated execution failure'],
      stop_reason: null,
      total_cost_usd: totalCumulativeCost(),
      usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: structuredClone(sessionState.cumulativeModelUsage),
      permission_denials: [],
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    logEvent(invocation);
    turnRunning = false;
    return;
  }

  if (promptText.includes('[mock:slow]')) {
    for (let elapsed = 0; elapsed < 600; elapsed += 20) {
      if (turnAborted) {
        emit({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          duration_ms: elapsed,
          duration_api_ms: 0,
          num_turns: 1,
          errors: ['Turn interrupted by user'],
          stop_reason: null,
          terminal_reason: 'aborted_tools',
          total_cost_usd: totalCumulativeCost(),
          usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          modelUsage: structuredClone(sessionState.cumulativeModelUsage),
          permission_denials: [],
          uuid: randomUUID(),
          session_id: activeSessionId,
        });
        logEvent(invocation);
        turnRunning = false;
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const notes = [];
  if (promptText.includes('[mock:image]')) {
    notes.push(`images=${images.length}:${images.map((i) => `${i.sourceType}/${i.mediaType}:${i.dataLength}`).join(',')}`);
  }

  if (promptText.includes('[mock:todowrite]')) {
    const todoId = `toolu_todo_${randomUUID().slice(0, 8)}`;
    const todos = [
      { content: 'Inspect Claude SDK contracts', status: 'completed', activeForm: 'Inspecting contracts' },
      { content: 'Implement ClaudeCodeSessionDriver', status: 'in_progress', activeForm: 'Implementing driver' },
      { content: 'Verify offline test suite', status: 'pending', activeForm: 'Running offline tests' },
    ];
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_todo_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [{ type: 'tool_use', id: todoId, name: 'TodoWrite', input: { todos } }],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: todoId, content: 'Todos updated' }],
      },
    });
  }

  if (promptText.includes('[mock:edit]')) {
    const editId = `toolu_edit_${randomUUID().slice(0, 8)}`;
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_edit_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [
          {
            type: 'tool_use',
            id: editId,
            name: 'Edit',
            input: { file_path: 'src/example.ts', old_string: 'old', new_string: 'new' },
          },
        ],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      tool_use_result: {
        filePath: 'src/example.ts',
        gitDiff: {
          filename: 'src/example.ts',
          status: 'modified',
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: '--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1,1 +1,1 @@\n-old\n+new',
        },
      },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: editId, content: 'Edited src/example.ts' }],
      },
    });
  }

  if (promptText.includes('[mock:subagent]')) {
    const agentToolId = `toolu_agent_${randomUUID().slice(0, 8)}`;
    const childReadId = `toolu_child_read_${randomUUID().slice(0, 8)}`;
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_agent_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [
          {
            type: 'tool_use',
            id: agentToolId,
            name: 'Agent',
            input: { description: 'Inspect module', prompt: 'Check module files', subagent_type: 'Explore' },
          },
        ],
      },
    });
    emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'subtask-1',
      tool_use_id: agentToolId,
      description: 'Inspect module',
      subagent_type: 'Explore',
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Subagent scanning files...' },
      },
    });
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      message: {
        id: `msg_sub_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [{ type: 'tool_use', id: childReadId, name: 'Read', input: { file_path: 'README.md' } }],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: childReadId, content: 'README contents' }],
      },
    });
    emit({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'subtask-1',
      tool_use_id: agentToolId,
      description: 'Subagent finished reading README.md',
      usage: { total_tokens: 45, tool_uses: 1, duration_ms: 20 },
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: agentToolId, content: 'Subagent report complete' }],
      },
    });
    addCumulativeUsage('claude-haiku-4-5', 25, 20, 0, 0, 0.002);
  }

  if (promptText.includes('[mock:subagent_dedup_todo]')) {
    const mainTodoId = `toolu_main_todo_${randomUUID().slice(0, 8)}`;
    const agentToolId = `toolu_agent_dedup_${randomUUID().slice(0, 8)}`;
    const subMsgId = `msg_sub_stream_${randomUUID().slice(0, 6)}`;
    const subTodoId = `toolu_sub_todo_${randomUUID().slice(0, 8)}`;

    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_main_todo_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [
          {
            type: 'tool_use',
            id: mainTodoId,
            name: 'TodoWrite',
            input: { todos: [{ content: 'Main agent plan step', status: 'in_progress', activeForm: 'Working main' }] },
          },
        ],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: mainTodoId, content: 'Todos updated' }],
      },
    });

    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_agent_dedup_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [
          {
            type: 'tool_use',
            id: agentToolId,
            name: 'Agent',
            input: { description: 'Subagent with stream dedup and todo', prompt: 'Inspect', subagent_type: 'Explore' },
          },
        ],
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      event: {
        type: 'message_start',
        message: { id: subMsgId, type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [] },
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'SubChunk1 ' },
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'SubChunk2' },
      },
    });
    emit({
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      event: { type: 'message_stop' },
    });
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      message: {
        id: subMsgId,
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [
          { type: 'text', text: 'SubChunk1 SubChunk2' },
          {
            type: 'tool_use',
            id: subTodoId,
            name: 'TodoWrite',
            input: { todos: [{ content: 'Subagent internal step', status: 'in_progress', activeForm: 'Working sub' }] },
          },
        ],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: agentToolId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: subTodoId, content: 'Sub todos updated' }],
      },
    });
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: agentToolId, content: 'Subagent done' }],
      },
    });
  }

  if (promptText.includes('[mock:approval]')) {
    const bashId = `toolu_bash_${randomUUID().slice(0, 8)}`;
    const bashInput = { command: 'echo hello-approval', description: 'Run echo test command' };
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_bash_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [{ type: 'tool_use', id: bashId, name: 'Bash', input: bashInput }],
      },
    });
    emit({
      type: 'tool_progress',
      tool_use_id: bashId,
      tool_name: 'Bash',
      parent_tool_use_id: null,
      elapsed_time_seconds: 0.2,
      description: 'Awaiting permission',
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
    try {
      const resp = await sendControlRequest({
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: bashInput,
        tool_use_id: bashId,
        permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }],
      });
      if (resp.interrupt === true || turnAborted) {
        emit({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          duration_ms: 20,
          duration_api_ms: 0,
          num_turns: 1,
          errors: ['Turn interrupted by user'],
          stop_reason: null,
          terminal_reason: 'aborted_tools',
          total_cost_usd: totalCumulativeCost(),
          usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          modelUsage: structuredClone(sessionState.cumulativeModelUsage),
          permission_denials: [],
          uuid: randomUUID(),
          session_id: activeSessionId,
        });
        logEvent(invocation);
        turnRunning = false;
        return;
      }
      const allowed = resp.behavior === 'allow';
      emit({
        type: 'user',
        uuid: randomUUID(),
        session_id: activeSessionId,
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: bashId,
              is_error: !allowed,
              content: allowed
                ? `Bash allowed (${resp.decisionClassification ?? 'ok'})`
                : `Bash denied: ${resp.message ?? 'denied'}`,
            },
          ],
        },
      });
      notes.push(allowed ? `bash:allowed:${resp.decisionClassification ?? ''}` : `bash:denied:${resp.message ?? ''}`);
    } catch (err) {
      emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        duration_ms: 20,
        duration_api_ms: 0,
        num_turns: 1,
        errors: [err.message || 'Turn interrupted by user'],
        stop_reason: null,
        terminal_reason: 'aborted_tools',
        total_cost_usd: totalCumulativeCost(),
        usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        modelUsage: structuredClone(sessionState.cumulativeModelUsage),
        permission_denials: [],
        uuid: randomUUID(),
        session_id: activeSessionId,
      });
      logEvent(invocation);
      turnRunning = false;
      return;
    }
  }

  if (promptText.includes('[mock:ask]')) {
    const askId = `toolu_ask_${randomUUID().slice(0, 8)}`;
    const askInput = {
      questions: [
        {
          question: 'Which environment should we target?',
          header: 'Target Env',
          options: [
            { label: 'Staging', description: 'Pre-production' },
            { label: 'Production', description: 'Live cluster' },
          ],
          multiSelect: false,
        },
        {
          question: 'Select modules to verify',
          header: 'Modules',
          options: [
            { label: 'Driver', description: 'Claude driver' },
            { label: 'Probe', description: 'Claude probe' },
          ],
          multiSelect: true,
        },
      ],
    };
    const resp = await sendControlRequest({
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: askInput,
      tool_use_id: askId,
    });
    notes.push(`ask=${JSON.stringify(resp.updatedInput?.answers ?? {})}`);
  }

  if (promptText.includes('[mock:exitplan]')) {
    const exitPlanId = `toolu_plan_${randomUUID().slice(0, 8)}`;
    const resp = await sendControlRequest({
      subtype: 'can_use_tool',
      tool_name: 'ExitPlanMode',
      input: { plan: '1. Implement driver\n2. Run tests' },
      tool_use_id: exitPlanId,
    });
    notes.push(`exitplan=${resp.behavior}`);
  }

  if (promptText.includes('[mock:host_mcp_perm]')) {
    const mcpPermId = `toolu_mcp_${randomUUID().slice(0, 8)}`;
    const resp = await sendControlRequest({
      subtype: 'can_use_tool',
      tool_name: 'mcp__echora_host__browser',
      input: { action: 'tabs' },
      tool_use_id: mcpPermId,
    });
    notes.push(`host_mcp_perm=${resp.behavior}`);
  }

  const mcpDirective = parseMcpDirective(promptText);
  if (mcpDirective) {
    const spec = sessionState.mcpServers.echora_host;
    if (!spec) {
      throw new Error('echora_host MCP server was not injected via initialize or --mcp-config');
    }
    const mcpCallId = `toolu_mcp_call_${randomUUID().slice(0, 8)}`;
    const fullToolName = `mcp__echora_host__${mcpDirective.tool}`;
    emit({
      type: 'assistant',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        id: `msg_mcp_${randomUUID().slice(0, 6)}`,
        role: 'assistant',
        model: sessionState.model,
        content: [{ type: 'tool_use', id: mcpCallId, name: fullToolName, input: mcpDirective.args }],
      },
    });
    let mcpOut;
    let isErr = false;
    try {
      mcpOut = await invokeMcpServerTool(spec, mcpDirective.tool, mcpDirective.args);
      if (mcpOut && typeof mcpOut === 'object' && mcpOut.isError === true) {
        isErr = true;
      }
    } catch (err) {
      isErr = true;
      mcpOut = { error: err.message };
    }
    emit({
      type: 'user',
      uuid: randomUUID(),
      session_id: activeSessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: mcpCallId, is_error: isErr, content: JSON.stringify(mcpOut) }],
      },
    });
    notes.push(`mcp=${JSON.stringify(mcpOut)}`);
  }

  if (steeredQueue.length > 0) {
    notes.push(`steered=${steeredQueue.join('|')}`);
  }
  if (prior && prior.turns.length > 0) {
    notes.push(`priorTurns=${prior.turns.length}`);
  }
  if (promptText.includes('[mock:multimodel]')) {
    addCumulativeUsage('claude-opus-4-6', 30, 15, 0, 0, 0.015);
  }

  const replyText = [
    `MockClaude(${sessionState.model},effort=${sessionState.effort}): ${promptText}`,
    ...notes,
  ].join(' | ');
  const thinkingText = `Thinking about: ${promptText.slice(0, 60)}`;
  const msgId = `msg_${randomUUID().slice(0, 8)}`;

  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: {
      type: 'message_start',
      message: { id: msgId, type: 'message', role: 'assistant', model: sessionState.model, content: [] },
    },
  });
  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  });
  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinkingText } },
  });
  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: { type: 'content_block_stop', index: 0 },
  });
  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  });
  const split = Math.max(1, Math.floor(replyText.length / 2));
  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: replyText.slice(0, split) } },
  });
  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: replyText.slice(split) } },
  });
  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: { type: 'content_block_stop', index: 1 },
  });
  emit({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    event: { type: 'message_stop' },
  });

  // Also emit the completed assistant message (same message.id) so driver deduplication is exercised!
  emit({
    type: 'assistant',
    uuid: randomUUID(),
    session_id: activeSessionId,
    parent_tool_use_id: null,
    message: {
      id: msgId,
      role: 'assistant',
      model: sessionState.model,
      content: [
        { type: 'thinking', thinking: thinkingText },
        { type: 'text', text: replyText },
      ],
    },
  });

  const usageMatch = /\[mock:usage:(\d+):(\d+):(\d+):(\d+):([0-9.]+)\]/.exec(promptText);
  const uIn = usageMatch ? Number(usageMatch[1]) : 100;
  const uOut = usageMatch ? Number(usageMatch[2]) : 50;
  const uCacheRead = usageMatch ? Number(usageMatch[3]) : 20;
  const uCacheWrite = usageMatch ? Number(usageMatch[4]) : 10;
  const uCost = usageMatch ? Number(usageMatch[5]) : 0.012;

  addCumulativeUsage(sessionState.model, uIn, uOut, uCacheRead, uCacheWrite, uCost);
  sessionState.turns.push({ prompt: promptText, reply: replyText });
  savePersistedSession(sessionState);

  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 40,
    duration_api_ms: 25,
    num_turns: 1,
    result: replyText,
    stop_reason: 'end_turn',
    total_cost_usd: totalCumulativeCost(),
    usage: { input_tokens: uIn, output_tokens: uOut, cache_creation_input_tokens: uCacheWrite, cache_read_input_tokens: uCacheRead },
    modelUsage: structuredClone(sessionState.cumulativeModelUsage),
    permission_denials: [],
    uuid: randomUUID(),
    session_id: activeSessionId,
  });

  logEvent(invocation);
  turnRunning = false;
}

async function drainUserQueue() {
  if (processingTurn) return;
  processingTurn = true;
  try {
    while (userMessageQueue.length > 0) {
      const next = userMessageQueue.shift();
      await runUserTurn(next);
    }
  } finally {
    processingTurn = false;
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.type === 'control_response') {
    const resp = msg.response;
    if (resp?.request_id) {
      const pending = pendingControlResponses.get(resp.request_id);
      if (pending) {
        pendingControlResponses.delete(resp.request_id);
        if (resp.subtype === 'error') {
          pending.reject(new Error(resp.error ?? 'control_response error'));
        } else {
          pending.resolve(resp.response ?? {});
        }
      }
    }
    return;
  }

  if (msg.type === 'control_request') {
    const requestId = String(msg.request_id ?? '');
    const req = msg.request ?? {};
    const subtype = String(req.subtype ?? '');
    invocation.controlMethods.push(subtype);

    if (subtype === 'initialize') {
      if (req.mcpServers && typeof req.mcpServers === 'object') {
        invocation.initializeMcpServers = req.mcpServers;
        Object.assign(sessionState.mcpServers, req.mcpServers);
      }
      logEvent(invocation);
      emit({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: {
            commands: commandsList,
            agents: [{ name: 'general-purpose', description: 'General agent' }],
            output_style: 'default',
            available_output_styles: ['default'],
            models: modelsList,
            account:
              process.env.MOCK_CLAUDE_AUTH === 'unauthenticated'
                ? {}
                : { email: 'mock-claude@example.test', subscriptionType: 'max', apiProvider: 'firstParty' },
            mcp_servers_applied: true,
            claude_code_version: VERSION_NUM,
          },
        },
      });
      return;
    }

    if (subtype === 'set_model') {
      if (typeof req.model === 'string' && req.model) {
        sessionState.model = req.model;
      }
      savePersistedSession(sessionState);
      logEvent(invocation);
      emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: {} } });
      return;
    }

    if (subtype === 'apply_flag_settings') {
      if (req.settings && Object.prototype.hasOwnProperty.call(req.settings, 'effortLevel')) {
        sessionState.effort = req.settings.effortLevel === null ? 'off' : String(req.settings.effortLevel);
      }
      savePersistedSession(sessionState);
      logEvent(invocation);
      emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: {} } });
      return;
    }

    if (subtype === 'set_max_thinking_tokens') {
      invocation.maxThinkingTokensHistory.push(req.max_thinking_tokens ?? null);
      logEvent(invocation);
      emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: {} } });
      return;
    }

    if (subtype === 'interrupt') {
      turnAborted = true;
      for (const [id, pending] of pendingControlResponses.entries()) {
        pendingControlResponses.delete(id);
        pending.reject(new Error('Interrupted'));
      }
      logEvent(invocation);
      emit({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response: { still_queued: [] } },
      });
      return;
    }

    if (subtype === 'supported_commands') {
      emit({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response: { commands: commandsList } },
      });
      return;
    }

    if (subtype === 'mcp_status') {
      emit({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: {
            mcpServers: Object.keys(sessionState.mcpServers).map((name) => ({
              name,
              status: 'connected',
              tools: [],
            })),
          },
        },
      });
      return;
    }

    emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: {} } });
    return;
  }

  if (msg.type === 'user') {
    if (turnRunning && msg.priority === 'now') {
      const { text } = extractPromptParts(msg.message?.content);
      steeredQueue.push(text);
      return;
    }
    userMessageQueue.push(msg);
    void drainUserQueue();
  }
});

rl.on('close', () => {
  logEvent(invocation);
  process.exit(0);
});
