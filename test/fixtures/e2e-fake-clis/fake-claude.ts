import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type {
  FakeCliInvocationLog,
  FakeCliScenarioRule,
  FakeMcpCallInstruction,
} from './contracts.js';

const VERSION_NUM = process.env.ECHORA_FAKE_CLAUDE_VERSION_NUM ?? '2.1.328';
const VERSION_STRING = process.env.ECHORA_FAKE_CLAUDE_VERSION ?? `${VERSION_NUM} (Claude Code)`;
const STATE_ROOT =
  process.env.ECHORA_FAKE_CLAUDE_STATE_DIR ??
  (process.env.ECHORA_FAKE_CLI_STATE_DIR
    ? join(process.env.ECHORA_FAKE_CLI_STATE_DIR, 'claude')
    : join(process.cwd(), '.fake-claude-state'));

interface McpServerSpec {
  name: string;
  transport: 'http' | 'stdio';
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

interface ModelUsageBucket {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  webSearchRequests: number;
  costUSD: number;
  contextWindow: number;
  maxOutputTokens: number;
}

interface PersistedClaudeSession {
  sessionId: string;
  cwd: string;
  model: string;
  turns: Array<{ prompt: string; reply: string; createdAt: string }>;
  totalCostUsd: number;
  cumulativeModelUsage: Record<string, ModelUsageBucket>;
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function logInvocation(entry: FakeCliInvocationLog): void {
  try {
    ensureDir(STATE_ROOT);
    appendFileSync(join(STATE_ROOT, 'claude-invocations.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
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
          clientInfo: { name: 'fake-claude', version: VERSION_NUM },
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
            clientInfo: { name: 'fake-claude', version: VERSION_NUM },
          },
        })}\n`,
      );
    });
  }

  throw new Error(`Unsupported MCP spec: ${JSON.stringify(spec)}`);
}

function normalizeMcpServerEntries(
  table: Record<string, Record<string, unknown>>,
  target: Record<string, McpServerSpec>,
): McpServerSpec[] {
  const added: McpServerSpec[] = [];
  for (const [name, cfg] of Object.entries(table)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const url = typeof cfg.url === 'string' ? cfg.url : undefined;
    const command = typeof cfg.command === 'string' ? cfg.command : undefined;
    const spec: McpServerSpec = {
      name,
      transport: url ? 'http' : 'stdio',
      ...(url ? { url } : {}),
      ...(typeof cfg.headers === 'object' && cfg.headers !== null
        ? { headers: cfg.headers as Record<string, string> }
        : {}),
      ...(command ? { command } : {}),
      ...(Array.isArray(cfg.args) ? { args: cfg.args.map(String) } : {}),
      ...(typeof cfg.env === 'object' && cfg.env !== null ? { env: cfg.env as Record<string, string> } : {}),
    };
    target[name] = spec;
    added.push(spec);
  }
  return added;
}

function parseArgs(argv: string[]) {
  let resumeId: string | null = null;
  let sessionId: string | null = null;
  let forkSession = false;
  let model = 'claude-sonnet-4-6';
  let effort = 'medium';
  let permissionMode = 'default';
  const mcpRawValues: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--resume' || arg === '-r') {
      resumeId = argv[++i] ?? null;
    } else if (arg.startsWith('--resume=')) {
      resumeId = arg.slice('--resume='.length);
    } else if (arg === '--session-id') {
      sessionId = argv[++i] ?? null;
    } else if (arg.startsWith('--session-id=')) {
      sessionId = arg.slice('--session-id='.length);
    } else if (arg === '--fork-session') {
      forkSession = true;
    } else if (arg === '--model') {
      model = argv[++i] ?? model;
    } else if (arg.startsWith('--model=')) {
      model = arg.slice('--model='.length);
    } else if (arg === '--effort') {
      effort = argv[++i] ?? effort;
    } else if (arg.startsWith('--effort=')) {
      effort = arg.slice('--effort='.length);
    } else if (arg === '--permission-mode') {
      permissionMode = argv[++i] ?? permissionMode;
    } else if (arg.startsWith('--permission-mode=')) {
      permissionMode = arg.slice('--permission-mode='.length);
    } else if (arg === '--mcp-config') {
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) {
        mcpRawValues.push(argv[++i]!);
      }
    } else if (arg.startsWith('--mcp-config=')) {
      mcpRawValues.push(arg.slice('--mcp-config='.length));
    }
  }

  const mcpServers: Record<string, McpServerSpec> = {};
  for (const raw of mcpRawValues) {
    let jsonText = raw;
    if (!raw.trim().startsWith('{') && existsSync(raw)) {
      jsonText = readFileSync(raw, 'utf8');
    }
    try {
      const parsed = JSON.parse(jsonText) as { mcpServers?: Record<string, Record<string, unknown>> };
      const table = parsed.mcpServers ?? (parsed as unknown as Record<string, Record<string, unknown>>);
      normalizeMcpServerEntries(table, mcpServers);
    } catch {
      // ignore invalid mcp-config
    }
  }

  return { resumeId, sessionId, forkSession, model, effort, permissionMode, mcpServers };
}

function sessionFile(id: string): string {
  return join(STATE_ROOT, 'sessions', `${id}.json`);
}

function loadSession(id: string): PersistedClaudeSession | null {
  const path = sessionFile(id);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as PersistedClaudeSession;
}

function saveSession(session: PersistedClaudeSession): void {
  ensureDir(dirname(sessionFile(session.sessionId)));
  writeFileSync(sessionFile(session.sessionId), JSON.stringify(session, null, 2), 'utf8');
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
  const scenarioPath = process.env.ECHORA_FAKE_CLAUDE_SCENARIO ?? process.env.ECHORA_FAKE_CLI_SCENARIO;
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
        { step: 'Inspect schema', status: 'inProgress' },
        { step: 'Write test', status: 'pending' },
      ],
    };
  }
  if (promptText.includes('[fake:approve-cmd]') && !rule.requireCommandApproval) {
    rule = {
      ...rule,
      requireCommandApproval: { command: 'git status', reason: 'Check git status' },
    };
  }
  if (promptText.includes('[fake:approve-file]') && !rule.requireFileApproval) {
    rule = {
      ...rule,
      requireFileApproval: {
        path: 'README.md',
        oldText: '# Echora E2E Repo',
        newText: '# Echora E2E Repo (Updated by Claude)',
        reason: 'Update README header',
      },
    };
  }
  if (promptText.includes('[fake:ask-input]') && !rule.requireUserInput) {
    rule = {
      ...rule,
      requireUserInput: {
        header: 'Runner',
        question: 'Which test runner should I use?',
        options: [
          { label: 'node:test', description: 'Built-in test runner' },
          { label: 'playwright', description: 'Browser/Electron E2E' },
        ],
      },
    };
  }
  if (promptText.includes('[fake:subagent]') && !rule.subagent) {
    rule = {
      ...rule,
      subagent: {
        toolName: 'Agent',
        description: 'Inspect worker',
        childToolName: 'Read',
        childArgs: { file_path: join(process.cwd(), 'README.md') },
        childReply: 'Subagent found README.',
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

function discoverSkills(cwd: string): string[] {
  const dir = join(cwd, '.claude', 'skills');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(dir, d.name, 'SKILL.md')))
    .map(d => d.name);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes('--version') || argv.includes('-v')) {
    logInvocation({
      cli: 'claude',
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
    process.stdout.write(`${VERSION_STRING}\n`);
    return;
  }

  if (argv[0] === 'auth' && argv[1] === 'status') {
    const unauth = process.env.ECHORA_FAKE_CLAUDE_AUTH === 'unauthenticated';
    const payload = unauth
      ? { loggedIn: false }
      : {
          loggedIn: true,
          authMethod: 'claude.ai',
          apiProvider: 'firstParty',
          email: 'claude-e2e@example.test',
          subscriptionType: 'max',
        };
    logInvocation({
      cli: 'claude',
      timestamp: new Date().toISOString(),
      pid: process.pid,
      cwd: process.cwd(),
      argv,
      mode: 'auth-status',
      envSnapshot: { HOME: process.env.HOME, ECHORA_FAKE_CLAUDE_AUTH: process.env.ECHORA_FAKE_CLAUDE_AUTH },
      mcpConfigs: [],
      methods: [],
      prompts: [],
    });
    if (argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
      process.stdout.write(unauth ? 'Not logged in\n' : 'Logged in as claude-e2e@example.test (max)\n');
    }
    return;
  }

  const parsed = parseArgs(argv);
  const priorSession = parsed.resumeId ? loadSession(parsed.resumeId) : null;
  const activeSessionId =
    parsed.forkSession || !parsed.resumeId
      ? parsed.sessionId ?? randomUUID()
      : parsed.resumeId;

  const session: PersistedClaudeSession = {
    sessionId: activeSessionId,
    cwd: process.cwd(),
    model: parsed.model,
    turns: priorSession ? [...priorSession.turns] : [],
    totalCostUsd: priorSession?.totalCostUsd ?? 0,
    cumulativeModelUsage: priorSession?.cumulativeModelUsage
      ? structuredClone(priorSession.cumulativeModelUsage)
      : {},
  };
  saveSession(session);

  function accumulateModelUsage(
    modelKey: string,
    inputTokens: number,
    outputTokens: number,
    cacheReadInputTokens: number,
    cacheCreationInputTokens: number,
    costUSD: number,
    maxOutputTokens = 16_384,
  ): void {
    const prev = session.cumulativeModelUsage[modelKey] ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0,
      contextWindow: 200_000,
      maxOutputTokens,
    };
    session.cumulativeModelUsage[modelKey] = {
      ...prev,
      inputTokens: prev.inputTokens + inputTokens,
      outputTokens: prev.outputTokens + outputTokens,
      cacheReadInputTokens: prev.cacheReadInputTokens + cacheReadInputTokens,
      cacheCreationInputTokens: prev.cacheCreationInputTokens + cacheCreationInputTokens,
      costUSD: Number((prev.costUSD + costUSD).toFixed(8)),
    };
  }

  function emitInterruptedResult(reason = 'Turn interrupted by user'): void {
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      duration_ms: 25,
      duration_api_ms: 0,
      num_turns: 1,
      errors: [reason],
      stop_reason: null,
      terminal_reason: 'aborted_tools',
      total_cost_usd: session.totalCostUsd,
      usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: structuredClone(session.cumulativeModelUsage),
      permission_denials: [],
      uuid: randomUUID(),
      session_id: activeSessionId,
    });
  }

  const invocationRecord: FakeCliInvocationLog = {
    cli: 'claude',
    timestamp: new Date().toISOString(),
    pid: process.pid,
    cwd: process.cwd(),
    argv,
    mode: 'stream-json',
    envSnapshot: { HOME: process.env.HOME, ECHORA_FAKE_CLAUDE_AUTH: process.env.ECHORA_FAKE_CLAUDE_AUTH },
    mcpConfigs: Object.values(parsed.mcpServers),
    methods: [],
    prompts: [],
    mcpResults: [],
    interactions: [],
  };

  function emit(frame: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  const skills = discoverSkills(process.cwd());
  const supportedCommands = [
    { name: 'compact', description: 'Compact conversation', argumentHint: '[instructions]' },
    { name: 'review', description: 'Review changes', argumentHint: '' },
    ...skills.map(s => ({ name: s, description: `Skill ${s}`, argumentHint: '' })),
  ];

  emit({
    type: 'system',
    subtype: 'init',
    cwd: process.cwd(),
    session_id: activeSessionId,
    tools: [
      'Read',
      'Edit',
      'MultiEdit',
      'Write',
      'Bash',
      'Grep',
      'Glob',
      'WebSearch',
      'Agent',
      'TodoWrite',
      'AskUserQuestion',
    ],
    mcp_servers: Object.values(parsed.mcpServers).map(s => ({
      name: s.name,
      status: 'connected',
      source: 'sdk',
    })),
    model: session.model,
    permissionMode: parsed.permissionMode,
    slash_commands: supportedCommands.map(c => c.name),
    supported_commands: supportedCommands,
    output_style: 'default',
    skills,
    plugins: [],
    agents: ['general-purpose', 'Explore'],
    apiKeySource: 'none',
    claude_code_version: VERSION_NUM,
    uuid: randomUUID(),
  });

  const pendingControlResponses = new Map<
    string,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  let currentAbortFlag = false;

  function sendControlRequest(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestId = `ctrl_${randomUUID()}`;
    return new Promise((resolvePromise, rejectPromise) => {
      pendingControlResponses.set(requestId, { resolve: resolvePromise, reject: rejectPromise });
      emit({
        type: 'control_request',
        request_id: requestId,
        request,
      });
    });
  }

  async function sleepInterruptible(ms: number): Promise<boolean> {
    const step = 25;
    let remaining = ms;
    while (remaining > 0) {
      if (currentAbortFlag) return false;
      const chunk = Math.min(step, remaining);
      await new Promise(r => setTimeout(r, chunk));
      remaining -= chunk;
    }
    return !currentAbortFlag;
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'control_response') {
      const resp = msg.response as { request_id?: string; subtype?: string; response?: Record<string, unknown>; error?: string } | undefined;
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
      const req = (msg.request ?? {}) as {
        subtype?: string;
        model?: string;
        mode?: string;
        mcpServers?: Record<string, Record<string, unknown>>;
      };
      const subtype = req.subtype ?? '';
      invocationRecord.methods.push(`control:${subtype}`);

      if (subtype === 'interrupt') {
        currentAbortFlag = true;
        for (const [id, pending] of pendingControlResponses.entries()) {
          pendingControlResponses.delete(id);
          pending.reject(new Error('Interrupted'));
        }
        emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: {} } });
        return;
      }

      if (subtype === 'set_model' && req.model) {
        session.model = req.model;
      }

      let mcpServersApplied = false;
      if (subtype === 'initialize' && req.mcpServers && typeof req.mcpServers === 'object') {
        const added = normalizeMcpServerEntries(req.mcpServers, parsed.mcpServers);
        for (const spec of added) {
          const existingIdx = invocationRecord.mcpConfigs.findIndex(
            (item) => typeof item === 'object' && item !== null && (item as { name?: string }).name === spec.name,
          );
          if (existingIdx >= 0) invocationRecord.mcpConfigs[existingIdx] = spec;
          else invocationRecord.mcpConfigs.push(spec);
        }
        mcpServersApplied = true;
      }

      const responsePayload =
        subtype === 'initialize'
          ? {
              commands: supportedCommands,
              output_style: 'default',
              available_output_styles: ['default'],
              models: [
                { value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', description: 'Default' },
                { value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', description: 'Flagship' },
              ],
              account:
                process.env.ECHORA_FAKE_CLAUDE_AUTH === 'unauthenticated'
                  ? {}
                  : { email: 'claude-e2e@example.test', subscriptionType: 'max', apiProvider: 'firstParty' },
              pending_permission_requests: [],
              pending_user_dialogs: [],
              pending_elicitation_requests: [],
              ...(mcpServersApplied ? { mcp_servers_applied: true } : {}),
            }
          : subtype === 'supported_commands'
            ? { commands: supportedCommands }
            : subtype === 'mcp_status'
              ? {
                  mcpServers: Object.values(parsed.mcpServers).map(s => ({
                    name: s.name,
                    status: 'connected',
                    tools: [],
                  })),
                }
              : {};

      emit({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response: responsePayload },
      });
      return;
    }

    if (msg.type === 'user') {
      currentAbortFlag = false;
      const inner = (msg.message ?? {}) as { content?: string | Array<Record<string, unknown>> };
      const contentBlocks = Array.isArray(inner.content)
        ? inner.content
        : [{ type: 'text', text: String(inner.content ?? '') }];
      const promptText = contentBlocks
        .map(b => (b.type === 'text' ? String(b.text ?? '') : `[${String(b.type ?? 'block')}]`))
        .join(' ');
      invocationRecord.prompts.push({ sessionId: activeSessionId, model: session.model, effort: parsed.effort, contentBlocks });

      if (process.env.ECHORA_FAKE_CLAUDE_AUTH === 'unauthenticated') {
        emit({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          duration_ms: 10,
          duration_api_ms: 0,
          num_turns: 0,
          errors: ['Claude Code is not authenticated. Run `claude auth login`.'],
          stop_reason: null,
          total_cost_usd: session.totalCostUsd,
          usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          modelUsage: {},
          permission_denials: [],
          uuid: randomUUID(),
          session_id: activeSessionId,
        });
        logInvocation(invocationRecord);
        return;
      }

      if (promptText.trim() === '/clear') {
        session.cumulativeModelUsage = {};
        session.totalCostUsd = 0;
        saveSession(session);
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
        logInvocation(invocationRecord);
        return;
      }

      const rule = loadScenarioRule(promptText);
      let suffixNotes = '';

      if (rule.delayMs && rule.delayMs > 0) {
        const ok = await sleepInterruptible(rule.delayMs);
        if (!ok) {
          emitInterruptedResult('Turn interrupted by user');
          logInvocation(invocationRecord);
          return;
        }
      }

      if (rule.emitInvalidJsonLine) {
        process.stdout.write('{broken-json-line-for-resilience-test\n');
      }

      // Thinking delta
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
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: rule.thinkingText ?? 'Analyzing workspace...' },
        },
      });
      emit({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: activeSessionId,
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      });

      // TodoWrite plan
      if (rule.planSteps) {
        const todoId = `toolu_todo_${randomUUID().slice(0, 8)}`;
        emit({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: null,
          message: {
            id: `msg_${randomUUID().slice(0, 8)}`,
            role: 'assistant',
            model: session.model,
            content: [
              {
                type: 'tool_use',
                id: todoId,
                name: 'TodoWrite',
                input: {
                  todos: rule.planSteps.map(s => ({
                    content: s.step,
                    status: s.status === 'inProgress' ? 'in_progress' : s.status,
                    activeForm: s.step,
                  })),
                },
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
            content: [{ type: 'tool_result', tool_use_id: todoId, content: 'Todos updated' }],
          },
        });
      }

      // Permission control_request (can_use_tool)
      if (rule.requireCommandApproval) {
        const bashToolId = `toolu_bash_${randomUUID().slice(0, 8)}`;
        emit({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: null,
          message: {
            id: `msg_${randomUUID().slice(0, 8)}`,
            role: 'assistant',
            model: session.model,
            content: [
              {
                type: 'tool_use',
                id: bashToolId,
                name: 'Bash',
                input: {
                  command: rule.requireCommandApproval.command,
                  description: rule.requireCommandApproval.reason ?? 'Run shell command',
                },
              },
            ],
          },
        });
        try {
          const permResp = await sendControlRequest({
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: {
              command: rule.requireCommandApproval.command,
              description: rule.requireCommandApproval.reason ?? 'Run shell command',
            },
            tool_use_id: bashToolId,
          });
          if (permResp.interrupt === true || currentAbortFlag) {
            emitInterruptedResult('Turn interrupted by user');
            logInvocation(invocationRecord);
            return;
          }
          invocationRecord.interactions?.push({ type: 'can_use_tool', permResp });
          const allowed = permResp.behavior === 'allow';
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
                  tool_use_id: bashToolId,
                  is_error: !allowed,
                  content: allowed ? 'Command completed cleanly' : String(permResp.message ?? 'Denied by user'),
                },
              ],
            },
          });
          suffixNotes += allowed ? ' [bash:allowed]' : ' [bash:denied]';
        } catch (err) {
          emitInterruptedResult(err instanceof Error ? err.message : 'Turn interrupted by user');
          logInvocation(invocationRecord);
          return;
        }
      }

      // File edit permission control_request (can_use_tool for Edit)
      if (rule.requireFileApproval) {
        const editToolId = `toolu_edit_${randomUUID().slice(0, 8)}`;
        const filePath = rule.requireFileApproval.path;
        const oldStr = rule.requireFileApproval.oldText ?? 'old';
        const newStr = rule.requireFileApproval.newText ?? 'new';
        const editInput = {
          file_path: filePath,
          old_string: oldStr,
          new_string: newStr,
        };
        emit({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: null,
          message: {
            id: `msg_${randomUUID().slice(0, 8)}`,
            role: 'assistant',
            model: session.model,
            content: [
              {
                type: 'tool_use',
                id: editToolId,
                name: 'Edit',
                input: editInput,
              },
            ],
          },
        });
        try {
          const fileResp = await sendControlRequest({
            subtype: 'can_use_tool',
            tool_name: 'Edit',
            input: editInput,
            tool_use_id: editToolId,
            decision_reason: rule.requireFileApproval.reason ?? 'Approve file edit',
          });
          if (fileResp.interrupt === true || currentAbortFlag) {
            emitInterruptedResult('Turn interrupted by user');
            logInvocation(invocationRecord);
            return;
          }
          invocationRecord.interactions?.push({ type: 'can_use_tool_file', fileResp });
          const allowed = fileResp.behavior === 'allow';
          const patch = `--- a/${filePath}\n+++ b/${filePath}\n@@ -1,1 +1,1 @@\n-${oldStr}\n+${newStr}`;
          emit({
            type: 'user',
            uuid: randomUUID(),
            session_id: activeSessionId,
            parent_tool_use_id: null,
            ...(allowed
              ? {
                  tool_use_result: {
                    filePath,
                    gitDiff: {
                      filename: filePath,
                      status: 'modified',
                      additions: 1,
                      deletions: 1,
                      changes: 2,
                      patch,
                    },
                  },
                }
              : {}),
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: editToolId,
                  is_error: !allowed,
                  content: allowed ? `Edited ${filePath}` : String(fileResp.message ?? 'File edit denied by user'),
                },
              ],
            },
          });
          suffixNotes += allowed ? ' [file:allowed]' : ' [file:denied]';
        } catch (err) {
          emitInterruptedResult(err instanceof Error ? err.message : 'Turn interrupted by user');
          logInvocation(invocationRecord);
          return;
        }
      }

      // AskUserQuestion control_request
      if (rule.requireUserInput) {
        const askId = `toolu_ask_${randomUUID().slice(0, 8)}`;
        const askInput = {
          questions: [
            {
              question: rule.requireUserInput.question,
              header: rule.requireUserInput.header ?? 'Question',
              options: rule.requireUserInput.options.map(o => ({
                label: o.label,
                description: o.description ?? '',
              })),
              multiSelect: false,
            },
          ],
        };
        try {
          const askResp = await sendControlRequest({
            subtype: 'can_use_tool',
            tool_name: 'AskUserQuestion',
            input: askInput,
            tool_use_id: askId,
          });
          if (askResp.interrupt === true || currentAbortFlag) {
            emitInterruptedResult('Turn interrupted by user');
            logInvocation(invocationRecord);
            return;
          }
          invocationRecord.interactions?.push({ type: 'AskUserQuestion', askResp });
          suffixNotes += ` [ask:${JSON.stringify(askResp.updatedInput ?? askResp)}]`;
        } catch (err) {
          emitInterruptedResult(err instanceof Error ? err.message : 'Turn interrupted by user');
          logInvocation(invocationRecord);
          return;
        }
      }

      // Subagent nesting (Agent + parent_tool_use_id)
      if (rule.subagent) {
        const subId = `toolu_sub_${randomUUID().slice(0, 8)}`;
        const childToolId = `toolu_child_${randomUUID().slice(0, 8)}`;
        emit({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: null,
          message: {
            id: `msg_${randomUUID().slice(0, 8)}`,
            role: 'assistant',
            model: session.model,
            content: [
              {
                type: 'tool_use',
                id: subId,
                name: rule.subagent.toolName ?? 'Agent',
                input: {
                  description: rule.subagent.description,
                  prompt: 'Inspect target file',
                  subagent_type: 'Explore',
                },
              },
            ],
          },
        });
        emit({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: subId,
          message: {
            id: `msg_${randomUUID().slice(0, 8)}`,
            role: 'assistant',
            model: 'claude-haiku-4-5',
            content: [
              {
                type: 'tool_use',
                id: childToolId,
                name: rule.subagent.childToolName,
                input: rule.subagent.childArgs,
              },
            ],
          },
        });
        emit({
          type: 'user',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: subId,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: childToolId, content: 'README inspected' }],
          },
        });
        emit({
          type: 'stream_event',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: subId,
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: rule.subagent.childReply },
          },
        });
        emit({
          type: 'user',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: subId, content: rule.subagent.childReply }],
          },
        });
      }

      // Host MCP Tool Call
      if (rule.mcpCall) {
        const mcpId = `toolu_mcp_${randomUUID().slice(0, 8)}`;
        const hostSpec = parsed.mcpServers['echora_host'] ?? Object.values(parsed.mcpServers)[0];
        const qualifiedName = `mcp__${hostSpec?.name ?? 'echora_host'}__${rule.mcpCall.tool}`;
        emit({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: activeSessionId,
          parent_tool_use_id: null,
          message: {
            id: `msg_${randomUUID().slice(0, 8)}`,
            role: 'assistant',
            model: session.model,
            content: [{ type: 'tool_use', id: mcpId, name: qualifiedName, input: rule.mcpCall.arguments }],
          },
        });
        if (hostSpec) {
          try {
            const mcpRes = await callMcpTool(hostSpec, rule.mcpCall);
            invocationRecord.mcpResults?.push({ tool: rule.mcpCall.tool, result: mcpRes });
            emit({
              type: 'user',
              uuid: randomUUID(),
              session_id: activeSessionId,
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: mcpId, content: JSON.stringify(mcpRes) }],
              },
            });
            suffixNotes += ` [mcp:${rule.mcpCall.tool}:ok]`;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            invocationRecord.mcpResults?.push({ tool: rule.mcpCall.tool, error: errMsg });
            emit({
              type: 'user',
              uuid: randomUUID(),
              session_id: activeSessionId,
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: mcpId, is_error: true, content: errMsg }],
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

      const finalText = (rule.replyText ?? `Claude offline reply: ${promptText}`) + suffixNotes;
      emit({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: activeSessionId,
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      });
      const split = Math.max(1, Math.floor(finalText.length / 2));
      emit({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: activeSessionId,
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: finalText.slice(0, split) } },
      });
      emit({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: activeSessionId,
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: finalText.slice(split) } },
      });
      emit({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: activeSessionId,
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 1 },
      });
      emit({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: activeSessionId,
        parent_tool_use_id: null,
        message: {
          id: `msg_${randomUUID().slice(0, 8)}`,
          role: 'assistant',
          model: session.model,
          content: [{ type: 'text', text: finalText }],
          stop_reason: 'end_turn',
        },
      });

      const usage = rule.usage ?? {
        inputTokens: 120,
        outputTokens: 45,
        cacheReadTokens: 30,
        cacheWriteTokens: 10,
        costUsd: 0.0042,
      };
      const primaryCost = usage.costUsd ?? 0.0042;
      const sec = usage.secondaryModel
        ?? (rule.subagent ? { model: 'claude-haiku-4-5', inputTokens: 40, outputTokens: 20, costUsd: 0.0011 } : undefined);
      const secCost = sec ? (sec.costUsd ?? 0.0011) : 0;
      const turnCost = primaryCost + secCost;
      session.totalCostUsd = Number((session.totalCostUsd + turnCost).toFixed(8));
      accumulateModelUsage(
        session.model,
        usage.inputTokens,
        usage.outputTokens,
        usage.cacheReadTokens ?? 0,
        usage.cacheWriteTokens ?? 0,
        primaryCost,
        16_384,
      );
      if (sec) {
        accumulateModelUsage(
          sec.model,
          sec.inputTokens,
          sec.outputTokens,
          0,
          0,
          secCost,
          8_192,
        );
      }
      session.turns.push({ prompt: promptText, reply: finalText, createdAt: new Date().toISOString() });
      saveSession(session);

      const modelUsage = structuredClone(session.cumulativeModelUsage);

      emit({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 120,
        duration_api_ms: 80,
        num_turns: 1,
        result: finalText,
        stop_reason: 'end_turn',
        total_cost_usd: session.totalCostUsd,
        usage: {
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          cache_creation_input_tokens: usage.cacheWriteTokens ?? 0,
          cache_read_input_tokens: usage.cacheReadTokens ?? 0,
        },
        modelUsage,
        permission_denials: [],
        uuid: randomUUID(),
        session_id: activeSessionId,
      });
      logInvocation(invocationRecord);
    }
  });

  rl.on('close', () => {
    logInvocation(invocationRecord);
    process.exit(0);
  });
}

void main();
