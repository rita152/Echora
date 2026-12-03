export interface CodexTomlMcpServer {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  http_headers?: Record<string, string>;
  bearer_token_env_var?: string;
  enabled?: boolean;
  startup_timeout_sec?: number;
  tool_timeout_sec?: number;
}

export interface CodexTomlPlugin {
  enabled?: boolean;
  [key: string]: unknown;
}

export interface ParsedCodexConfigToml {
  mcpServers: Record<string, CodexTomlMcpServer>;
  plugins: Record<string, CodexTomlPlugin>;
  errors: string[];
}

type TomlQuoteMode = null | 'single' | 'double' | 'multi-single' | 'multi-double';

interface TomlScanState {
  quoteMode: TomlQuoteMode;
  escaped: boolean;
  bracketDepth: number;
  braceDepth: number;
}

interface ScannedTomlLine {
  code: string;
  nextState: TomlScanState;
  unclosedSingleLineQuote: boolean;
  invalidQuoteRun: boolean;
}

function createInitialScanState(): TomlScanState {
  return {
    quoteMode: null,
    escaped: false,
    bracketDepth: 0,
    braceDepth: 0,
  };
}

function scanTomlLine(line: string, initialState: TomlScanState): ScannedTomlLine {
  let { quoteMode, escaped, bracketDepth, braceDepth } = initialState;
  let code = '';
  let unclosedSingleLineQuote = false;
  let invalidQuoteRun = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoteMode === 'double') {
      code += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quoteMode = null;
      }
      continue;
    }
    if (quoteMode === 'single') {
      code += ch;
      if (ch === "'") {
        quoteMode = null;
      }
      continue;
    }
    if (quoteMode === 'multi-double') {
      if (escaped) {
        code += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        code += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        let runLen = 1;
        while (i + runLen < line.length && line[i + runLen] === '"') {
          runLen++;
        }
        code += '"'.repeat(runLen);
        i += runLen - 1;
        if (runLen >= 3 && runLen <= 5) {
          quoteMode = null;
        } else if (runLen >= 6) {
          invalidQuoteRun = true;
          quoteMode = null;
        }
        continue;
      }
      code += ch;
      continue;
    }
    if (quoteMode === 'multi-single') {
      if (ch === "'") {
        let runLen = 1;
        while (i + runLen < line.length && line[i + runLen] === "'") {
          runLen++;
        }
        code += "'".repeat(runLen);
        i += runLen - 1;
        if (runLen >= 3 && runLen <= 5) {
          quoteMode = null;
        } else if (runLen >= 6) {
          invalidQuoteRun = true;
          quoteMode = null;
        }
        continue;
      }
      code += ch;
      continue;
    }

    if (ch === '#') {
      break;
    }
    if (line.startsWith('"""', i)) {
      quoteMode = 'multi-double';
      code += '"""';
      i += 2;
    } else if (line.startsWith("'''", i)) {
      quoteMode = 'multi-single';
      code += "'''";
      i += 2;
    } else if (ch === '"') {
      quoteMode = 'double';
      code += ch;
    } else if (ch === "'") {
      quoteMode = 'single';
      code += ch;
    } else {
      if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
      else if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
      code += ch;
    }
  }

  if (quoteMode === 'double' || quoteMode === 'single') {
    unclosedSingleLineQuote = true;
    quoteMode = null;
    escaped = false;
  } else if (quoteMode === 'multi-double') {
    escaped = false;
  }

  return {
    code,
    nextState: { quoteMode, escaped, bracketDepth, braceDepth },
    unclosedSingleLineQuote,
    invalidQuoteRun,
  };
}

function decodeTomlBasicString(rawBody: string, isMultiline: boolean): string {
  const body = isMultiline ? rawBody.replace(/^\r?\n/, '') : rawBody;
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= body.length) {
      out += '\\';
      break;
    }
    if (isMultiline) {
      const wsTrim = /^[ \t]*\r?\n[ \t\r\n]*/.exec(body.slice(i + 1));
      if (wsTrim) {
        i += wsTrim[0].length;
        continue;
      }
    }
    const next = body[i + 1]!;
    if (next === 'b') {
      out += '\b';
      i++;
    } else if (next === 't') {
      out += '\t';
      i++;
    } else if (next === 'n') {
      out += '\n';
      i++;
    } else if (next === 'f') {
      out += '\f';
      i++;
    } else if (next === 'r') {
      out += '\r';
      i++;
    } else if (next === '"') {
      out += '"';
      i++;
    } else if (next === '\\') {
      out += '\\';
      i++;
    } else if (next === 'u') {
      const hex = body.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 5;
      } else {
        out += '\\u';
        i++;
      }
    } else if (next === 'U') {
      const hex = body.slice(i + 2, i + 10);
      if (/^[0-9a-fA-F]{8}$/.test(hex)) {
        const cp = Number.parseInt(hex, 16);
        if (cp <= 0x10ffff) {
          out += String.fromCodePoint(cp);
          i += 9;
          continue;
        }
      }
      out += '\\U';
      i++;
    } else {
      out += `\\${next}`;
      i++;
    }
  }
  return out;
}

function unquoteTomlKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return decodeTomlBasicString(trimmed.slice(1, -1), false);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function findTableHeaderEnd(trimmed: string, isArrayTable: boolean): number {
  let i = isArrayTable ? 2 : 1;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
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
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (isArrayTable) {
      if (ch === ']' && trimmed[i + 1] === ']') {
        return trimmed.slice(i + 2).trim() === '' ? i : -1;
      }
    } else if (ch === ']') {
      return trimmed.slice(i + 1).trim() === '' ? i : -1;
    }
  }
  return -1;
}

function splitDottedPath(pathExpr: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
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
      if (current.trim()) parts.push(unquoteTomlKey(current));
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(unquoteTomlKey(current));
  return parts;
}

function findTopLevelEquals(line: string): number {
  let quoteMode: TomlQuoteMode = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoteMode === 'double') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoteMode = null;
      continue;
    }
    if (quoteMode === 'single') {
      if (ch === "'") quoteMode = null;
      continue;
    }
    if (quoteMode === 'multi-double') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        let runLen = 1;
        while (i + runLen < line.length && line[i + runLen] === '"') runLen++;
        i += runLen - 1;
        if (runLen >= 3) quoteMode = null;
      }
      continue;
    }
    if (quoteMode === 'multi-single') {
      if (ch === "'") {
        let runLen = 1;
        while (i + runLen < line.length && line[i + runLen] === "'") runLen++;
        i += runLen - 1;
        if (runLen >= 3) quoteMode = null;
      }
      continue;
    }
    if (line.startsWith('"""', i)) {
      quoteMode = 'multi-double';
      i += 2;
    } else if (line.startsWith("'''", i)) {
      quoteMode = 'multi-single';
      i += 2;
    } else if (ch === '"') {
      quoteMode = 'double';
    } else if (ch === "'") {
      quoteMode = 'single';
    } else if (ch === '=') {
      return i;
    }
  }
  return -1;
}

function splitTopLevelItems(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let quoteMode: TomlQuoteMode = null;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quoteMode === 'double') {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoteMode = null;
      continue;
    }
    if (quoteMode === 'single') {
      current += ch;
      if (ch === "'") quoteMode = null;
      continue;
    }
    if (quoteMode === 'multi-double') {
      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        current += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        let runLen = 1;
        while (i + runLen < inner.length && inner[i + runLen] === '"') runLen++;
        current += '"'.repeat(runLen);
        i += runLen - 1;
        if (runLen >= 3) quoteMode = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (quoteMode === 'multi-single') {
      if (ch === "'") {
        let runLen = 1;
        while (i + runLen < inner.length && inner[i + runLen] === "'") runLen++;
        current += "'".repeat(runLen);
        i += runLen - 1;
        if (runLen >= 3) quoteMode = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (inner.startsWith('"""', i)) {
      quoteMode = 'multi-double';
      current += '"""';
      i += 2;
    } else if (inner.startsWith("'''", i)) {
      quoteMode = 'multi-single';
      current += "'''";
      i += 2;
    } else if (ch === '"') {
      quoteMode = 'double';
      current += ch;
    } else if (ch === "'") {
      quoteMode = 'single';
      current += ch;
    } else if (ch === '[') {
      bracketDepth++;
      current += ch;
    } else if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      current += ch;
    } else if (ch === '{') {
      braceDepth++;
      current += ch;
    } else if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
      current += ch;
    } else if (ch === ',' && bracketDepth === 0 && braceDepth === 0) {
      if (current.trim()) items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function parseTomlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^[+-]?\d+(?:_\d+)*$/.test(trimmed)) {
    return Number.parseInt(trimmed.replaceAll('_', ''), 10);
  }
  if (/^[+-]?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return Number.parseFloat(trimmed.replaceAll('_', ''));
  }
  if (trimmed.startsWith('"""') && trimmed.endsWith('"""') && trimmed.length >= 6) {
    return decodeTomlBasicString(trimmed.slice(3, -3), true);
  }
  if (trimmed.startsWith("'''") && trimmed.endsWith("'''") && trimmed.length >= 6) {
    return trimmed.slice(3, -3).replace(/^\r?\n/, '');
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return decodeTomlBasicString(trimmed.slice(1, -1), false);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelItems(inner).map((item) => parseTomlValue(item));
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    const out: Record<string, unknown> = {};
    if (!inner) return out;
    for (const part of splitTopLevelItems(inner)) {
      const eq = findTopLevelEquals(part);
      if (eq <= 0) continue;
      const key = unquoteTomlKey(part.slice(0, eq));
      const val = parseTomlValue(part.slice(eq + 1));
      out[key] = val;
    }
    return out;
  }
  return trimmed;
}

function toStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined && v !== null) result[k] = String(v);
  }
  return result;
}

export function parseCodexConfigToml(content: string): ParsedCodexConfigToml {
  const mcpServers: Record<string, CodexTomlMcpServer> = {};
  const plugins: Record<string, CodexTomlPlugin> = {};
  const errors: string[] = [];

  const lines = content.split(/\r?\n/);
  let currentPath: string[] = [];
  let scanState = createInitialScanState();
  let pendingAssignment: { sectionPath: string[]; key: string; rawValue: string; line: number } | null = null;

  const applyKeyValue = (sectionPath: string[], key: string, rawVal: string) => {
    const value = parseTomlValue(rawVal);
    if (sectionPath[0] === 'mcp_servers' && sectionPath.length >= 2) {
      const serverName = sectionPath[1]!;
      const target = (mcpServers[serverName] ??= {});
      if (sectionPath.length === 2) {
        if (key === 'command' && typeof value === 'string') target.command = value;
        else if (key === 'args' && Array.isArray(value)) target.args = value.map(String);
        else if (key === 'cwd' && typeof value === 'string') target.cwd = value;
        else if (key === 'url' && typeof value === 'string') target.url = value;
        else if (key === 'bearer_token_env_var' && typeof value === 'string') target.bearer_token_env_var = value;
        else if (key === 'enabled' && typeof value === 'boolean') target.enabled = value;
        else if (key === 'startup_timeout_sec' && typeof value === 'number') target.startup_timeout_sec = value;
        else if (key === 'tool_timeout_sec' && typeof value === 'number') target.tool_timeout_sec = value;
        else if (key === 'env') target.env = { ...target.env, ...toStringRecord(value) };
        else if (key === 'http_headers') target.http_headers = { ...target.http_headers, ...toStringRecord(value) };
      } else if (sectionPath.length === 3 && sectionPath[2] === 'env') {
        target.env ??= {};
        if (value !== undefined && value !== null) {
          target.env[key] = String(value);
        }
      } else if (sectionPath.length === 3 && sectionPath[2] === 'http_headers') {
        target.http_headers ??= {};
        if (value !== undefined && value !== null) {
          target.http_headers[key] = String(value);
        }
      }
    } else if (sectionPath[0] === 'plugins' && sectionPath.length === 2) {
      const pluginName = sectionPath[1]!;
      const target = (plugins[pluginName] ??= {});
      target[key] = value;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const { code, nextState, unclosedSingleLineQuote, invalidQuoteRun } = scanTomlLine(lines[i]!, scanState);
    if (unclosedSingleLineQuote) {
      errors.push(`Line ${i + 1}: unclosed string literal`);
      pendingAssignment = null;
      scanState = createInitialScanState();
      continue;
    }
    if (invalidQuoteRun) {
      errors.push(`Line ${i + 1}: invalid multi-line string delimiter`);
      pendingAssignment = null;
      scanState = createInitialScanState();
      continue;
    }

    if (pendingAssignment) {
      pendingAssignment.rawValue += `\n${code}`;
      if (nextState.bracketDepth < 0 || nextState.braceDepth < 0) {
        errors.push(`Line ${i + 1}: unbalanced delimiter in assignment for "${pendingAssignment.key}"`);
        pendingAssignment = null;
        scanState = createInitialScanState();
        continue;
      }
      scanState = nextState;
      if (scanState.quoteMode === null && scanState.bracketDepth === 0 && scanState.braceDepth === 0) {
        applyKeyValue(pendingAssignment.sectionPath, pendingAssignment.key, pendingAssignment.rawValue);
        pendingAssignment = null;
      }
      continue;
    }

    const cleaned = code.trim();
    if (!cleaned) {
      scanState = nextState;
      continue;
    }

    if (cleaned.startsWith('[')) {
      scanState = createInitialScanState();
      if (cleaned.startsWith('[[')) {
        const end = findTableHeaderEnd(cleaned, true);
        if (end <= 2) {
          errors.push(`Line ${i + 1}: invalid TOML table header`);
          currentPath = [];
        } else {
          currentPath = splitDottedPath(cleaned.slice(2, end));
        }
        continue;
      }
      const end = findTableHeaderEnd(cleaned, false);
      if (end <= 1) {
        errors.push(`Line ${i + 1}: invalid TOML table header`);
        currentPath = [];
        continue;
      }
      currentPath = splitDottedPath(cleaned.slice(1, end));
      if (currentPath[0] === 'mcp_servers' && currentPath.length >= 2) {
        mcpServers[currentPath[1]!] ??= {};
      } else if (currentPath[0] === 'plugins' && currentPath.length === 2) {
        plugins[currentPath[1]!] ??= {};
      }
      continue;
    }

    const eq = findTopLevelEquals(code);
    if (eq <= 0) {
      scanState = nextState;
      continue;
    }
    const rawKey = code.slice(0, eq).trim();
    const rawValue = code.slice(eq + 1).trimStart();
    const keyParts = splitDottedPath(rawKey);
    if (keyParts.length === 0) {
      scanState = nextState;
      continue;
    }
    const key = keyParts[keyParts.length - 1]!;
    const effectivePath = keyParts.length > 1 ? [...currentPath, ...keyParts.slice(0, -1)] : currentPath;

    if (nextState.bracketDepth < 0 || nextState.braceDepth < 0) {
      errors.push(`Line ${i + 1}: unbalanced delimiter in assignment for "${key}"`);
      scanState = createInitialScanState();
      continue;
    }
    if (nextState.quoteMode !== null || nextState.bracketDepth > 0 || nextState.braceDepth > 0) {
      pendingAssignment = { sectionPath: effectivePath, key, rawValue, line: i + 1 };
      scanState = nextState;
    } else {
      applyKeyValue(effectivePath, key, rawValue);
      scanState = nextState;
    }
  }

  if (pendingAssignment) {
    errors.push(`Line ${pendingAssignment.line}: unterminated assignment for "${pendingAssignment.key}"`);
    pendingAssignment = null;
  }

  return { mcpServers, plugins, errors };
}

export function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

export function formatTomlInlineValue(value: unknown): string {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlInlineValue(item)).join(', ')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    return `{ ${entries.map(([k, v]) => `${formatTomlKey(k)} = ${formatTomlInlineValue(v)}`).join(', ')} }`;
  }
  return JSON.stringify(String(value));
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

function serializeCodexMcpSection(name: string, entry: CodexTomlMcpServer): string {
  const key = formatTomlKey(name);
  const lines: string[] = [`[mcp_servers.${key}]`];
  if (entry.command !== undefined) lines.push(`command = ${formatTomlString(entry.command)}`);
  if (entry.args && entry.args.length > 0) {
    lines.push(`args = [${entry.args.map(formatTomlString).join(', ')}]`);
  }
  if (entry.cwd !== undefined) lines.push(`cwd = ${formatTomlString(entry.cwd)}`);
  if (entry.url !== undefined) lines.push(`url = ${formatTomlString(entry.url)}`);
  if (entry.bearer_token_env_var !== undefined) {
    lines.push(`bearer_token_env_var = ${formatTomlString(entry.bearer_token_env_var)}`);
  }
  if (entry.enabled !== undefined) lines.push(`enabled = ${entry.enabled ? 'true' : 'false'}`);
  if (entry.startup_timeout_sec !== undefined && Number.isFinite(entry.startup_timeout_sec)) {
    lines.push(`startup_timeout_sec = ${Math.round(entry.startup_timeout_sec)}`);
  }
  if (entry.tool_timeout_sec !== undefined && Number.isFinite(entry.tool_timeout_sec)) {
    lines.push(`tool_timeout_sec = ${Math.round(entry.tool_timeout_sec)}`);
  }
  if (entry.env && Object.keys(entry.env).length > 0) {
    lines.push('', `[mcp_servers.${key}.env]`);
    for (const [k, v] of Object.entries(entry.env).sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlString(v)}`);
    }
  }
  if (entry.http_headers && Object.keys(entry.http_headers).length > 0) {
    lines.push('', `[mcp_servers.${key}.http_headers]`);
    for (const [k, v] of Object.entries(entry.http_headers).sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlString(v)}`);
    }
  }
  return lines.join('\n');
}

export function removeCodexTomlMcpServer(existingText: string, name: string): { content: string; removed: boolean } {
  const lines = existingText.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  let removed = false;
  let scanState = createInitialScanState();

  for (const line of lines) {
    const startedAtTopLevel =
      scanState.quoteMode === null && scanState.bracketDepth === 0 && scanState.braceDepth === 0;
    const { code, nextState, unclosedSingleLineQuote, invalidQuoteRun } = scanTomlLine(line, scanState);
    if (
      unclosedSingleLineQuote
      || invalidQuoteRun
      || nextState.bracketDepth < 0
      || nextState.braceDepth < 0
    ) {
      scanState = createInitialScanState();
    } else {
      scanState = nextState;
    }

    if (startedAtTopLevel) {
      const cleaned = code.trim();
      if (cleaned.startsWith('[')) {
        scanState = createInitialScanState();
        if (cleaned.startsWith('[[')) {
          const end = findTableHeaderEnd(cleaned, true);
          if (end > 2) {
            skipping = false;
          }
        } else {
          const end = findTableHeaderEnd(cleaned, false);
          if (end > 1) {
            const path = splitDottedPath(cleaned.slice(1, end));
            skipping = path[0] === 'mcp_servers' && path[1] === name;
            if (skipping) removed = true;
          }
        }
      }
    }

    if (!skipping) {
      kept.push(line);
    }
  }

  const trimmed = kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return {
    content: trimmed ? `${trimmed}\n` : '',
    removed,
  };
}

export function upsertCodexTomlMcpServer(
  existingText: string,
  name: string,
  entry: CodexTomlMcpServer,
): string {
  const { content: stripped } = removeCodexTomlMcpServer(existingText, name);
  const section = serializeCodexMcpSection(name, entry);
  if (!stripped.trim()) {
    return `${section}\n`;
  }
  return `${stripped.trimEnd()}\n\n${section}\n`;
}
