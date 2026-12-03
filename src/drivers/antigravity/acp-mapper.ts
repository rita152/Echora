import { basename, extname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AgentCapabilities,
  AvailableCommand,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  Diff,
  ElicitationContentValue,
  ElicitationPropertySchema,
  McpCapabilities,
  McpServer,
  McpServerHttp,
  McpServerStdio,
  PermissionOption,
  PlanEntry,
  PromptCapabilities,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SessionNotification,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
  ToolKind,
  Usage,
  UsageUpdate,
} from '@agentclientprotocol/sdk/unstable';
import type {
  DriverCustomMcpServer,
  DriverEventPayload,
  DriverMcpBridgeConfig,
  DriverModelInfo,
  InteractionResponse,
} from '../../agent-driver.js';
import {
  formatFileReferenceLabel,
  formatReferencesContext,
  readStoredPrompt,
  type FileReference,
} from '../../conversation.js';
import {
  defaultContinuePrompt,
  type AgentInteractionOption,
  type AgentInteractionQuestion,
  type AgentPlanStep,
  type AgentToolCategory,
  type ModelSelection,
  type SlashCommandEntry,
  type TaskImage,
  type TaskRecord,
  type ThinkingLevel,
} from '../../domain.js';

export const ANTIGRAVITY_HARNESS_ID = 'antigravity' as const;

const MIME_BY_EXTENSION: Record<string, string> = {
  '.ts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.py': 'text/x-python',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  '.html': 'text/html',
  '.css': 'text/css',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.sh': 'text/x-shellscript',
  '.sql': 'application/sql',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function inferMimeTypeFromPath(filePath: string, language?: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext && MIME_BY_EXTENSION[ext]) {
    return MIME_BY_EXTENSION[ext];
  }
  if (language) {
    const normalized = language.trim().toLowerCase();
    if (normalized === 'typescript' || normalized === 'ts') return 'text/typescript';
    if (normalized === 'javascript' || normalized === 'js') return 'text/javascript';
    if (normalized === 'json') return 'application/json';
    if (normalized === 'markdown' || normalized === 'md') return 'text/markdown';
    if (normalized === 'python' || normalized === 'py') return 'text/x-python';
  }
  return 'text/plain';
}

export function toReferenceUri(refPath: string, cwd?: string, lineStart?: number, lineEnd?: number): string {
  const absPath = isAbsolute(refPath) ? refPath : resolve(cwd ?? process.cwd(), refPath);
  const baseUri = pathToFileURL(absPath).href;
  if (lineStart !== undefined) {
    return lineEnd !== undefined && lineEnd !== lineStart
      ? `${baseUri}#L${lineStart}-L${lineEnd}`
      : `${baseUri}#L${lineStart}`;
  }
  return baseUri;
}

export function mapPromptToAcpBlocks(
  task: Pick<TaskRecord, 'kind' | 'text'>,
  images: readonly TaskImage[] = [],
  promptCapabilities?: PromptCapabilities | null,
  cwd?: string,
): ContentBlock[] {
  const decoded = readStoredPrompt(task.text);
  let mainText: string;
  if (task.kind === 'compact') {
    const trimmed = decoded.text.trim();
    mainText = trimmed ? `/compact ${trimmed}` : '/compact';
  } else if (task.kind === 'continue') {
    mainText = decoded.text.trim() ? decoded.text : defaultContinuePrompt;
  } else {
    mainText = decoded.text;
  }

  const supportsImages = promptCapabilities?.image !== false;
  const supportsEmbeddedContext = promptCapabilities?.embeddedContext !== false;
  const blocks: ContentBlock[] = [];

  if (mainText.length > 0 || (decoded.references.length === 0 && images.length === 0)) {
    blocks.push({ type: 'text', text: mainText });
  }

  const nonEmbeddedRefs: FileReference[] = [];
  for (const ref of decoded.references) {
    if (ref.kind === 'image') {
      const mimeType = ref.mimeType ?? inferMimeTypeFromPath(ref.path);
      const uri = toReferenceUri(ref.path, cwd);
      if (supportsImages) {
        blocks.push({
          type: 'image',
          data: ref.content,
          mimeType,
          uri,
        });
      } else {
        blocks.push({
          type: 'text',
          text: `[Image reference: ${formatFileReferenceLabel(ref)}]`,
        });
      }
      continue;
    }

    const mimeType = ref.mimeType ?? inferMimeTypeFromPath(ref.path, ref.language);
    const uri = toReferenceUri(ref.path, cwd, ref.lineStart, ref.lineEnd);
    if (supportsEmbeddedContext) {
      blocks.push({
        type: 'resource',
        resource: {
          uri,
          mimeType,
          text: ref.content,
        },
      });
    } else {
      blocks.push({
        type: 'resource_link',
        uri,
        name: formatFileReferenceLabel(ref) || basename(ref.path),
        mimeType,
        description: ref.label ?? ref.path,
      });
      nonEmbeddedRefs.push(ref);
    }
  }

  if (nonEmbeddedRefs.length > 0) {
    blocks.push({
      type: 'text',
      text: formatReferencesContext(nonEmbeddedRefs),
    });
  }

  for (const image of images) {
    if (supportsImages) {
      blocks.push({
        type: 'image',
        data: image.data,
        mimeType: image.mimeType,
      });
    } else {
      blocks.push({
        type: 'text',
        text: `[Attached image (${image.mimeType})]`,
      });
    }
  }

  return blocks;
}

export function buildAcpMcpServers(
  mcpBridge?: DriverMcpBridgeConfig,
  mcpCapabilities?: McpCapabilities | null,
  customMcpServers?: Record<string, DriverCustomMcpServer>,
): McpServer[] {
  const servers: McpServer[] = [];
  if (mcpBridge) {
    if (mcpCapabilities?.http === true && mcpBridge.url) {
      const server: McpServerHttp & { type: 'http' } = {
        type: 'http',
        name: 'echora_host',
        url: mcpBridge.url,
        headers: [{ name: 'Authorization', value: `Bearer ${mcpBridge.token}` }],
      };
      servers.push(server);
    } else if (mcpBridge.stdioCommand) {
      const server: McpServerStdio = {
        name: 'echora_host',
        command: mcpBridge.stdioCommand,
        args: [...mcpBridge.stdioArgs],
        env: Object.entries(mcpBridge.stdioEnv).map(([name, value]) => ({ name, value })),
      };
      servers.push(server);
    }
  }
  if (customMcpServers) {
    for (const [name, entry] of Object.entries(customMcpServers)) {
      if (name === 'echora_host') continue;
      if (entry.transport === 'http') {
        if (mcpCapabilities?.http !== true) continue;
        const server: McpServerHttp & { type: 'http' } = {
          type: 'http',
          name,
          url: entry.url,
          headers: Object.entries(entry.headers ?? {}).map(([headerName, value]) => ({
            name: headerName,
            value,
          })),
        };
        servers.push(server);
      } else {
        const server: McpServerStdio = {
          name,
          command: entry.command,
          args: [...entry.args],
          env: Object.entries(entry.env ?? {}).map(([envName, value]) => ({
            name: envName,
            value,
          })),
        };
        servers.push(server);
      }
    }
  }
  return servers;
}

export function mapToolKindToCategory(
  kind?: ToolKind | null,
  toolName?: string | null,
  title?: string | null,
): AgentToolCategory {
  const hint = `${toolName ?? ''} ${title ?? ''}`.toLowerCase();
  if (hint.includes('subagent') || hint.includes('invoke_subagent')) {
    return 'subagent';
  }
  if (hint.includes('echora_host') || hint.startsWith('mcp__') || hint.includes('mcp ')) {
    return 'mcp';
  }
  switch (kind) {
    case 'read':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'search':
      return 'search';
    case 'execute':
      return 'command';
    case 'fetch':
      return hint.includes('browser') ? 'browser' : 'browser';
    case 'think':
    case 'switch_mode':
      return 'other';
    case 'other':
    default:
      if (hint.includes('browser')) return 'browser';
      return 'other';
  }
}

function splitLinesPreserve(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function formatUnifiedDiff(diff: Pick<Diff, 'path' | 'oldText' | 'newText'>): string {
  const oldLines = splitLinesPreserve(diff.oldText ?? '');
  const newLines = splitLinesPreserve(diff.newText ?? '');
  const headerPath = diff.path.replace(/^\/+/, '');
  const header = `--- a/${headerPath}\n+++ b/${headerPath}`;

  if (oldLines.length === 0 && newLines.length === 0) {
    return `${header}\n@@ -0,0 +0,0 @@`;
  }

  // Fallback for very large files to bound LCS memory/time.
  if (oldLines.length * newLines.length > 400_000) {
    const oldStart = oldLines.length > 0 ? 1 : 0;
    const newStart = newLines.length > 0 ? 1 : 0;
    const body = [
      ...oldLines.map(line => `-${line}`),
      ...newLines.map(line => `+${line}`),
    ];
    return `${header}\n@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@\n${body.join('\n')}`;
  }

  const m = oldLines.length;
  const n = newLines.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        row[j] = nextRow[j + 1]! + 1;
      } else {
        row[j] = Math.max(nextRow[j]!, row[j + 1]!);
      }
    }
  }

  type DiffOp = { op: ' ' | '-' | '+'; line: string; oldLineNo: number; newLineNo: number };
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ op: ' ', line: oldLines[i]!, oldLineNo: i + 1, newLineNo: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ op: '-', line: oldLines[i]!, oldLineNo: i + 1, newLineNo: j + 1 });
      i++;
    } else {
      ops.push({ op: '+', line: newLines[j]!, oldLineNo: i + 1, newLineNo: j + 1 });
      j++;
    }
  }
  while (i < m) {
    ops.push({ op: '-', line: oldLines[i]!, oldLineNo: i + 1, newLineNo: j + 1 });
    i++;
  }
  while (j < n) {
    ops.push({ op: '+', line: newLines[j]!, oldLineNo: i + 1, newLineNo: j + 1 });
    j++;
  }

  const hasChanges = ops.some(o => o.op !== ' ');
  if (!hasChanges) {
    return `${header}\n@@ -1,${m} +1,${n} @@\n${ops.map(o => ` ${o.line}`).join('\n')}`;
  }

  const contextLines = 3;
  const changedIndices = ops.flatMap((o, idx) => (o.op !== ' ' ? [idx] : []));
  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges.at(-1);
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: string[] = [];
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const oldCount = slice.filter(o => o.op !== '+').length;
    const newCount = slice.filter(o => o.op !== '-').length;
    const first = slice[0]!;
    const oldStart = oldCount === 0 ? Math.max(0, first.oldLineNo - 1) : first.oldLineNo;
    const newStart = newCount === 0 ? Math.max(0, first.newLineNo - 1) : first.newLineNo;
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const item of slice) {
      hunks.push(`${item.op}${item.line}`);
    }
  }

  return `${header}\n${hunks.join('\n')}`;
}

export function extractPatchFromToolContent(content?: readonly ToolCallContent[] | null): string | undefined {
  if (!content?.length) return undefined;
  const diffs: string[] = [];
  for (const item of content) {
    if (item.type === 'diff') {
      diffs.push(formatUnifiedDiff(item));
    }
  }
  return diffs.length > 0 ? diffs.join('\n') : undefined;
}

export function extractTextFromContentBlock(block: ContentBlock): { text?: string; fallbackText?: string } {
  switch (block.type) {
    case 'text':
      return { text: block.text };
    case 'resource':
      if ('text' in block.resource && typeof block.resource.text === 'string') {
        return { fallbackText: block.resource.text };
      }
      return { fallbackText: `[resource:${block.resource.uri}]` };
    case 'resource_link':
      return { fallbackText: `[${block.name}](${block.uri})` };
    case 'image':
      return { fallbackText: `[image:${block.mimeType}]` };
    case 'audio':
      return { fallbackText: `[audio:${block.mimeType}]` };
    default:
      return {};
  }
}

export function extractToolOutputText(
  content?: readonly ToolCallContent[] | null,
  rawOutput?: unknown,
): string {
  const parts: string[] = [];
  if (content?.length) {
    for (const item of content) {
      if (item.type === 'content') {
        const extracted = extractTextFromContentBlock(item.content);
        const text = extracted.text ?? extracted.fallbackText;
        if (text) parts.push(text);
      } else if (item.type === 'diff') {
        parts.push(formatUnifiedDiff(item));
      } else if (item.type === 'terminal') {
        parts.push(`[terminal:${item.terminalId}]`);
      } else if (item.type === 'session') {
        parts.push(`[subagent:${item.sessionId}]`);
      }
    }
  }
  if (parts.length > 0) {
    return parts.join('\n');
  }
  if (rawOutput === undefined || rawOutput === null) return '';
  if (typeof rawOutput === 'string') return rawOutput;
  return JSON.stringify(rawOutput, null, 2) ?? '';
}

function extractParentToolCallId(meta?: Record<string, unknown> | null): string | undefined {
  if (!meta) return undefined;
  const candidate = meta.parentToolCallId ?? meta.parent_tool_call_id;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
}

export function mapPlanEntriesToSteps(entries: readonly PlanEntry[]): AgentPlanStep[] {
  return entries.map((entry, idx) => {
    const id = typeof entry._meta?.id === 'string' && entry._meta.id.trim()
      ? entry._meta.id.trim()
      : `step-${idx + 1}`;
    const detail = typeof entry._meta?.detail === 'string' && entry._meta.detail.trim()
      ? entry._meta.detail.trim()
      : (entry.priority ? `priority: ${entry.priority}` : undefined);
    return {
      id,
      title: entry.content,
      status: entry.status,
      ...(detail ? { detail } : {}),
    };
  });
}

export function mapAvailableCommandsToSlashEntries(commands: readonly AvailableCommand[]): SlashCommandEntry[] {
  const result: SlashCommandEntry[] = [];
  const seen = new Set<string>();
  for (const cmd of commands) {
    const name = cmd.name.trim().replace(/^\/+/, '');
    if (!name) continue;
    const invocation = `/${name}`;
    const key = invocation.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      name,
      invocation,
      title: invocation,
      description: cmd.description?.trim() || 'Antigravity command',
      kind: 'extension',
      source: 'user',
      sourceLabel: 'Antigravity',
      ...(cmd.input?.hint?.trim() ? { argumentHint: cmd.input.hint.trim() } : {}),
    });
  }
  return result;
}

function flattenSelectOptions(options: SessionConfigOption): SessionConfigSelectOption[] {
  if (options.type !== 'select') return [];
  const flat: SessionConfigSelectOption[] = [];
  for (const item of options.options as Array<SessionConfigSelectOption | SessionConfigSelectGroup>) {
    if ('options' in item && Array.isArray(item.options)) {
      flat.push(...item.options);
    } else if ('value' in item) {
      flat.push(item as SessionConfigSelectOption);
    }
  }
  return flat;
}

export function findModelConfigOption(configOptions: readonly SessionConfigOption[]): SessionConfigOption | undefined {
  return configOptions.find(opt => opt.category === 'model')
    ?? configOptions.find(opt => opt.id === 'model');
}

export function findThinkingConfigOption(configOptions: readonly SessionConfigOption[]): SessionConfigOption | undefined {
  return configOptions.find(opt => opt.category === 'thought_level')
    ?? configOptions.find(opt => opt.id === 'thinking_level' || opt.id === 'thought_level');
}

export function mapAcpThinkingToEchora(value: string | null | undefined): ThinkingLevel | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === 'extra') return 'xhigh';
  return trimmed;
}

export function mapEchoraThinkingToAcp(
  level: ThinkingLevel,
  option?: SessionConfigOption,
): string {
  const normalized = level.trim();
  if (!option || option.type !== 'select') {
    return normalized === 'xhigh' ? 'extra' : normalized;
  }
  const values = new Set(flattenSelectOptions(option).map(o => o.value));
  if (normalized === 'xhigh') {
    if (values.has('xhigh')) return 'xhigh';
    if (values.has('extra')) return 'extra';
  }
  if (normalized === 'extra') {
    if (values.has('extra')) return 'extra';
    if (values.has('xhigh')) return 'xhigh';
  }
  return normalized;
}

export function extractModelInfoFromAcp(
  params: {
    configOptions?: readonly SessionConfigOption[] | null;
    models?: { currentModelId?: string | null } | null;
  },
  fallbackProvider = 'antigravity',
  previousModel?: ModelSelection | null,
): DriverModelInfo {
  const options = params.configOptions ?? [];
  const modelOpt = findModelConfigOption(options);
  const thinkingOpt = findThinkingConfigOption(options);

  let modelId: string | null = null;
  if (modelOpt && modelOpt.type === 'select' && typeof modelOpt.currentValue === 'string' && modelOpt.currentValue) {
    modelId = modelOpt.currentValue;
  } else if (typeof params.models?.currentModelId === 'string' && params.models.currentModelId) {
    modelId = params.models.currentModelId;
  }

  let thinkingLevel: ThinkingLevel | null = null;
  if (thinkingOpt && thinkingOpt.type === 'select' && typeof thinkingOpt.currentValue === 'string') {
    thinkingLevel = mapAcpThinkingToEchora(thinkingOpt.currentValue);
  }

  const provider = previousModel?.provider?.trim() || fallbackProvider;
  return {
    model: modelId ? { provider, modelId } : (previousModel ?? null),
    thinkingLevel,
  };
}

export function mapPermissionRequestToInteraction(
  interactionId: string,
  req: RequestPermissionRequest,
): Record<string, unknown> {
  const toolCall = req.toolCall;
  const rawInput = (typeof toolCall.rawInput === 'object' && toolCall.rawInput !== null)
    ? toolCall.rawInput as Record<string, unknown>
    : undefined;
  const filePath = toolCall.locations?.[0]?.path
    ?? (typeof rawInput?.path === 'string' ? rawInput.path : undefined)
    ?? (typeof rawInput?.file_path === 'string' ? rawInput.file_path : undefined);
  const command = typeof rawInput?.command === 'string'
    ? rawInput.command
    : (typeof rawInput?.cmd === 'string' ? rawInput.cmd : undefined);
  let patch = extractPatchFromToolContent(toolCall.content);
  if (!patch && filePath && (typeof rawInput?.old_text === 'string' || typeof rawInput?.new_text === 'string')) {
    patch = formatUnifiedDiff({
      path: filePath,
      oldText: typeof rawInput.old_text === 'string' ? rawInput.old_text : '',
      newText: typeof rawInput.new_text === 'string' ? rawInput.new_text : '',
    });
  }
  const toolName = toolCall.name?.trim() || toolCall.title?.trim() || toolCall.kind || 'tool';
  const title = toolCall.title?.trim() || `Approve ${toolName}`;
  const options = req.options.map(opt => ({
    id: opt.optionId,
    label: opt.name,
    kind: opt.kind,
  }));

  return {
    harness: ANTIGRAVITY_HARNESS_ID,
    interactionId,
    kind: 'approval',
    title,
    ...(toolName ? { toolName } : {}),
    ...(command ? { command } : {}),
    ...(filePath ? { filePath } : {}),
    ...(patch ? { patch } : {}),
    options,
  };
}

function pickPermissionOption(
  options: readonly PermissionOption[],
  preferredKinds: readonly PermissionOption['kind'][],
): PermissionOption | undefined {
  for (const kind of preferredKinds) {
    const match = options.find(opt => opt.kind === kind);
    if (match) return match;
  }
  return undefined;
}

export function mapInteractionResponseToPermission(
  response: InteractionResponse,
  options: readonly PermissionOption[],
): RequestPermissionResponse {
  const decision = response.decision;
  if (decision === 'cancel') {
    return { outcome: { outcome: 'cancelled' } };
  }
  if (decision === 'deny') {
    const option = pickPermissionOption(options, ['reject_once', 'reject_always']);
    if (!option) {
      return { outcome: { outcome: 'cancelled' } };
    }
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  if (decision === 'allow_session') {
    const option = pickPermissionOption(options, ['allow_always', 'allow_once']) ?? options[0];
    if (!option) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  if (decision === 'allow' || response.updatedInput !== undefined || response.answers !== undefined) {
    const explicitOptionId = typeof response.updatedInput?.optionId === 'string'
      ? response.updatedInput.optionId
      : undefined;
    const explicit = explicitOptionId ? options.find(o => o.optionId === explicitOptionId) : undefined;
    const option = explicit ?? pickPermissionOption(options, ['allow_once', 'allow_always']) ?? options[0];
    if (!option) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

function mapPropertyOptions(prop: ElicitationPropertySchema): {
  options?: AgentInteractionOption[];
  multiSelect?: boolean;
  allowFreeText?: boolean;
} {
  if (prop.type === 'boolean') {
    return {
      options: [
        { id: 'true', label: 'Yes' },
        { id: 'false', label: 'No' },
      ],
      multiSelect: false,
      allowFreeText: false,
    };
  }
  if (prop.type === 'string') {
    const strProp = prop as Extract<ElicitationPropertySchema, { type: 'string' }>;
    if (Array.isArray(strProp.oneOf) && strProp.oneOf.length > 0) {
      return {
        options: strProp.oneOf.map(o => ({
          id: o.const,
          label: o.title,
          ...(o.description ? { description: o.description } : {}),
        })),
        multiSelect: false,
        allowFreeText: false,
      };
    }
    if (Array.isArray(strProp.enum) && strProp.enum.length > 0) {
      return {
        options: strProp.enum.map(v => ({ id: v, label: v })),
        multiSelect: false,
        allowFreeText: false,
      };
    }
    return { allowFreeText: true };
  }
  if (prop.type === 'array') {
    const arrProp = prop as Extract<ElicitationPropertySchema, { type: 'array' }>;
    const items = arrProp.items as { enum?: unknown; anyOf?: unknown } | undefined;
    if (items && Array.isArray(items.anyOf)) {
      return {
        options: (items.anyOf as Array<{ const: string; title: string; description?: string | null }>).map(o => ({
          id: o.const,
          label: o.title,
          ...(o.description ? { description: o.description } : {}),
        })),
        multiSelect: true,
        allowFreeText: false,
      };
    }
    if (items && Array.isArray(items.enum)) {
      return {
        options: (items.enum as string[]).map(v => ({ id: v, label: v })),
        multiSelect: true,
        allowFreeText: false,
      };
    }
    return { multiSelect: true, allowFreeText: true };
  }
  return { allowFreeText: true };
}

export function mapElicitationRequestToInteraction(
  interactionId: string,
  req: CreateElicitationRequest,
): Record<string, unknown> {
  if (req.mode === 'url') {
    const url = typeof (req as { url?: unknown }).url === 'string' ? (req as { url: string }).url : '';
    return {
      harness: ANTIGRAVITY_HARNESS_ID,
      interactionId,
      kind: 'elicitation',
      title: 'Authorization Required',
      description: url ? `${req.message}\n${url}` : req.message,
      questions: [
        {
          id: 'action',
          prompt: req.message,
          header: 'Authorization',
          options: [
            { id: 'accept', label: 'Completed' },
            { id: 'decline', label: 'Decline' },
          ],
          multiSelect: false,
          allowFreeText: false,
        } satisfies AgentInteractionQuestion,
      ],
    };
  }

  const formReq = req as Extract<CreateElicitationRequest, { mode: 'form' }>;
  const schema = formReq.requestedSchema;
  const required = new Set(schema?.required ?? []);
  const properties = schema?.properties ?? {};
  const questions: AgentInteractionQuestion[] = Object.entries(properties).map(([key, prop]) => {
    const mappedOpts = mapPropertyOptions(prop);
    const title = typeof prop.title === 'string' && prop.title.trim() ? prop.title.trim() : key;
    const desc = typeof prop.description === 'string' && prop.description.trim() ? prop.description.trim() : undefined;
    const promptText = desc ?? title;
    const rawDefault = (prop as { default?: unknown }).default;
    let defaultValue: string | undefined;
    if (rawDefault !== undefined && rawDefault !== null) {
      defaultValue = Array.isArray(rawDefault) ? rawDefault.map(String).join(', ') : String(rawDefault);
    }
    return {
      id: key,
      prompt: required.has(key) ? promptText : `${promptText} (optional)`,
      header: title,
      ...(mappedOpts.options ? { options: mappedOpts.options } : {}),
      ...(mappedOpts.multiSelect !== undefined ? { multiSelect: mappedOpts.multiSelect } : {}),
      ...(mappedOpts.allowFreeText !== undefined ? { allowFreeText: mappedOpts.allowFreeText } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
  });

  if (questions.length === 0) {
    questions.push({
      id: 'response',
      prompt: req.message,
      header: schema?.title?.trim() || 'Input',
      allowFreeText: true,
    });
  }

  return {
    harness: ANTIGRAVITY_HARNESS_ID,
    interactionId,
    kind: 'elicitation',
    title: schema?.title?.trim() || 'Input Required',
    description: req.message,
    questions,
  };
}

function coerceElicitationValue(
  rawValue: unknown,
  prop?: ElicitationPropertySchema,
): ElicitationContentValue | undefined {
  if (rawValue === undefined || rawValue === null) return undefined;
  if (!prop) {
    if (typeof rawValue === 'boolean' || typeof rawValue === 'number' || typeof rawValue === 'string') {
      return rawValue;
    }
    if (Array.isArray(rawValue)) return rawValue.map(String);
    return String(rawValue);
  }
  switch (prop.type) {
    case 'boolean': {
      if (typeof rawValue === 'boolean') return rawValue;
      const str = (Array.isArray(rawValue) ? String(rawValue[0] ?? '') : String(rawValue)).trim().toLowerCase();
      if (['true', '1', 'yes', 'y', 'on'].includes(str)) return true;
      if (['false', '0', 'no', 'n', 'off'].includes(str)) return false;
      return Boolean(str);
    }
    case 'integer': {
      const str = Array.isArray(rawValue) ? String(rawValue[0] ?? '') : String(rawValue);
      const parsed = typeof rawValue === 'number' ? Math.trunc(rawValue) : Number.parseInt(str, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    case 'number': {
      const str = Array.isArray(rawValue) ? String(rawValue[0] ?? '') : String(rawValue);
      const parsed = typeof rawValue === 'number' ? rawValue : Number(str);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    case 'array': {
      if (Array.isArray(rawValue)) return rawValue.map(String);
      return String(rawValue).split(',').map(s => s.trim()).filter(Boolean);
    }
    case 'string':
    default:
      return Array.isArray(rawValue) ? String(rawValue[0] ?? '') : String(rawValue);
  }
}

export function mapInteractionResponseToElicitation(
  response: InteractionResponse,
  req: CreateElicitationRequest,
): CreateElicitationResponse {
  if (response.decision === 'cancel') {
    return { action: 'cancel' };
  }
  if (response.decision === 'deny') {
    return { action: 'decline' };
  }
  if (req.mode === 'url') {
    const actionAnswer = response.answers?.action;
    if (actionAnswer === 'decline' || (Array.isArray(actionAnswer) && actionAnswer[0] === 'decline')) {
      return { action: 'decline' };
    }
    return { action: 'accept' };
  }

  const formReq = req as Extract<CreateElicitationRequest, { mode: 'form' }>;
  const properties = formReq.requestedSchema?.properties ?? {};
  const source: Record<string, unknown> = {
    ...(response.answers ?? {}),
    ...(response.updatedInput ?? {}),
  };
  const content: Record<string, ElicitationContentValue> = {};
  for (const [key, val] of Object.entries(source)) {
    const coerced = coerceElicitationValue(val, properties[key]);
    if (coerced !== undefined) {
      content[key] = coerced;
    }
  }
  return { action: 'accept', content };
}

export interface UsageSnapshot {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

function finiteNonNeg(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function extractMetaUsage(meta?: Record<string, unknown> | null): {
  snapshot: Partial<UsageSnapshot> | null;
  cumulative?: boolean;
} {
  if (!meta) return { snapshot: null };
  const rawUsage = typeof meta.usage === 'object' && meta.usage !== null
    ? meta.usage as Record<string, unknown>
    : null;
  const cumulative = typeof meta.cumulative === 'boolean'
    ? meta.cumulative
    : (meta.usageScope === 'turn' ? false : meta.usageScope === 'session' ? true : undefined);
  if (!rawUsage) return { snapshot: null, cumulative };

  const input = rawUsage.inputTokens !== undefined || rawUsage.input !== undefined
    ? finiteNonNeg(rawUsage.inputTokens ?? rawUsage.input)
    : undefined;
  const output = rawUsage.outputTokens !== undefined || rawUsage.output !== undefined
    ? finiteNonNeg(rawUsage.outputTokens ?? rawUsage.output)
    : undefined;
  const cacheRead = rawUsage.cachedReadTokens !== undefined || rawUsage.cacheRead !== undefined
    ? finiteNonNeg(rawUsage.cachedReadTokens ?? rawUsage.cacheRead)
    : undefined;
  const cacheWrite = rawUsage.cachedWriteTokens !== undefined || rawUsage.cacheWrite !== undefined
    ? finiteNonNeg(rawUsage.cachedWriteTokens ?? rawUsage.cacheWrite)
    : undefined;
  const thoughtTokens = rawUsage.thoughtTokens !== undefined ? finiteNonNeg(rawUsage.thoughtTokens) : 0;
  const rawTotalTokens = rawUsage.totalTokens !== undefined ? finiteNonNeg(rawUsage.totalTokens) : undefined;
  const componentSum = (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + thoughtTokens;
  const totalTokens = rawTotalTokens !== undefined && (rawTotalTokens > 0 || componentSum === 0)
    ? rawTotalTokens
    : (input !== undefined || output !== undefined || cacheRead !== undefined || cacheWrite !== undefined || thoughtTokens > 0
      ? componentSum
      : undefined);

  return {
    snapshot: {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output: output + thoughtTokens } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    },
    cumulative,
  };
}

export class AcpUsageTracker {
  private highWater: UsageSnapshot = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
  private activeTaskId: string | null = null;
  private turnDelta: UsageSnapshot = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
  private turnReading: UsageSnapshot = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
  private turnMode: 'turn' | 'cumulative' | null = null;
  private turnSawTokenUsageUpdate = false;
  private turnSawCostUpdate = false;
  private turnCount = 0;

  beginTurn(taskId: string): void {
    this.activeTaskId = taskId;
    this.turnDelta = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: 0,
    };
    this.turnReading = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: 0,
    };
    this.turnMode = null;
    this.turnSawTokenUsageUpdate = false;
    this.turnSawCostUpdate = false;
    this.turnCount++;
  }

  private applyCumulativeReading(reading: Partial<UsageSnapshot>): void {
    const nextInput = reading.input ?? this.highWater.input;
    const nextOutput = reading.output ?? this.highWater.output;
    const nextCacheRead = reading.cacheRead ?? this.highWater.cacheRead;
    const nextCacheWrite = reading.cacheWrite ?? this.highWater.cacheWrite;
    const nextComponentTotal = nextInput + nextOutput + nextCacheRead + nextCacheWrite;
    const nextTotal = (reading.totalTokens !== undefined && (reading.totalTokens > 0 || nextComponentTotal === 0))
      ? reading.totalTokens
      : nextComponentTotal;
    const nextCost = reading.cost ?? this.highWater.cost;

    const dInput = Math.max(0, nextInput - this.highWater.input);
    const dOutput = Math.max(0, nextOutput - this.highWater.output);
    const dCacheRead = Math.max(0, nextCacheRead - this.highWater.cacheRead);
    const dCacheWrite = Math.max(0, nextCacheWrite - this.highWater.cacheWrite);
    const dTotal = Math.max(0, nextTotal - this.highWater.totalTokens);
    const dCost = Math.max(0, nextCost - this.highWater.cost);

    this.highWater = {
      input: Math.max(this.highWater.input, nextInput),
      output: Math.max(this.highWater.output, nextOutput),
      cacheRead: Math.max(this.highWater.cacheRead, nextCacheRead),
      cacheWrite: Math.max(this.highWater.cacheWrite, nextCacheWrite),
      totalTokens: Math.max(this.highWater.totalTokens, nextTotal),
      cost: Math.max(this.highWater.cost, nextCost),
    };

    if (this.activeTaskId) {
      this.turnDelta.input += dInput;
      this.turnDelta.output += dOutput;
      this.turnDelta.cacheRead += dCacheRead;
      this.turnDelta.cacheWrite += dCacheWrite;
      this.turnDelta.totalTokens += dTotal;
      this.turnDelta.cost += dCost;
    }
  }

  private applyTurnModeReading(reading: Partial<UsageSnapshot>): void {
    const nextInput = reading.input ?? this.turnReading.input;
    const nextOutput = reading.output ?? this.turnReading.output;
    const nextCacheRead = reading.cacheRead ?? this.turnReading.cacheRead;
    const nextCacheWrite = reading.cacheWrite ?? this.turnReading.cacheWrite;
    const nextComponentTotal = nextInput + nextOutput + nextCacheRead + nextCacheWrite;
    const nextTotal = (reading.totalTokens !== undefined && (reading.totalTokens > 0 || nextComponentTotal === 0))
      ? finiteNonNeg(reading.totalTokens)
      : nextComponentTotal;
    const nextCost = reading.cost ?? this.turnReading.cost;

    const dInput = Math.max(0, nextInput - this.turnReading.input);
    const dOutput = Math.max(0, nextOutput - this.turnReading.output);
    const dCacheRead = Math.max(0, nextCacheRead - this.turnReading.cacheRead);
    const dCacheWrite = Math.max(0, nextCacheWrite - this.turnReading.cacheWrite);
    const dTotal = Math.max(0, nextTotal - this.turnReading.totalTokens);
    const dCost = Math.max(0, nextCost - this.turnReading.cost);

    this.turnReading = {
      input: Math.max(this.turnReading.input, nextInput),
      output: Math.max(this.turnReading.output, nextOutput),
      cacheRead: Math.max(this.turnReading.cacheRead, nextCacheRead),
      cacheWrite: Math.max(this.turnReading.cacheWrite, nextCacheWrite),
      totalTokens: Math.max(this.turnReading.totalTokens, nextTotal),
      cost: Math.max(this.turnReading.cost, nextCost),
    };

    this.highWater = {
      input: this.highWater.input + dInput,
      output: this.highWater.output + dOutput,
      cacheRead: this.highWater.cacheRead + dCacheRead,
      cacheWrite: this.highWater.cacheWrite + dCacheWrite,
      totalTokens: this.highWater.totalTokens + dTotal,
      cost: this.highWater.cost + dCost,
    };

    if (this.activeTaskId) {
      this.turnDelta.input += dInput;
      this.turnDelta.output += dOutput;
      this.turnDelta.cacheRead += dCacheRead;
      this.turnDelta.cacheWrite += dCacheWrite;
      this.turnDelta.totalTokens += dTotal;
      this.turnDelta.cost += dCost;
    }
  }

  recordUsageUpdate(update: UsageUpdate): void {
    const { snapshot, cumulative } = extractMetaUsage(update._meta);
    const costAmount = update.cost ? finiteNonNeg(update.cost.amount) : undefined;

    if (cumulative === false) {
      if (snapshot) {
        if (this.activeTaskId) {
          this.turnMode = 'turn';
          this.turnSawTokenUsageUpdate = true;
        }
        this.applyTurnModeReading({
          ...snapshot,
          ...(costAmount !== undefined ? { cost: costAmount } : {}),
        });
      } else if (costAmount !== undefined) {
        this.applyTurnModeReading({ cost: costAmount });
      }
      if (this.activeTaskId && costAmount !== undefined) {
        this.turnSawCostUpdate = true;
      }
      return;
    }

    // Cost in ACP UsageUpdate is session-cumulative per spec.
    // Tokens in _meta.usage may be cumulative across turns or turn-scoped.
    if (snapshot) {
      const readingTotal = snapshot.totalTokens ?? (
        (snapshot.input ?? 0) + (snapshot.output ?? 0) + (snapshot.cacheRead ?? 0) + (snapshot.cacheWrite ?? 0)
      );
      if (cumulative === undefined && this.turnMode === null && readingTotal === 0) {
        // Defer turn-mode detection on an initial 0-token usage_update until a non-zero
        // token reading or PromptResponse.usage arrives; still track cumulative cost if present.
        if (costAmount !== undefined) {
          this.applyCumulativeReading({ cost: costAmount });
          if (this.activeTaskId) {
            this.turnSawCostUpdate = true;
          }
        }
        return;
      }
      const shouldUseTurnMode = this.turnMode === 'turn' || (
        this.turnMode !== 'cumulative'
        && cumulative !== true
        && Boolean(this.activeTaskId)
        && !this.turnSawTokenUsageUpdate
        && this.turnCount > 1
        && readingTotal > 0
        && readingTotal < this.highWater.totalTokens
      );
      if (shouldUseTurnMode) {
        // Smaller than prior cumulative high-water on a new turn (or already in turn mode) => per-turn counts.
        if (this.activeTaskId) {
          this.turnMode = 'turn';
        }
        this.applyTurnModeReading(snapshot);
        if (costAmount !== undefined) {
          this.applyCumulativeReading({ cost: costAmount });
        }
      } else {
        if (this.activeTaskId && !this.turnMode) {
          this.turnMode = 'cumulative';
        }
        this.applyCumulativeReading({
          ...snapshot,
          ...(costAmount !== undefined ? { cost: costAmount } : {}),
        });
      }
      if (this.activeTaskId) {
        this.turnSawTokenUsageUpdate = true;
        if (costAmount !== undefined) {
          this.turnSawCostUpdate = true;
        }
      }
      return;
    }

    if (costAmount !== undefined) {
      this.applyCumulativeReading({ cost: costAmount });
      if (this.activeTaskId) {
        this.turnSawCostUpdate = true;
      }
    }
  }

  recordPromptResponseUsage(
    usage?: Usage | null,
    meta?: Record<string, unknown> | null,
  ): void {
    if (!usage) return;
    const thought = finiteNonNeg(usage.thoughtTokens);
    const input = finiteNonNeg(usage.inputTokens);
    const output = finiteNonNeg(usage.outputTokens) + thought;
    const cacheRead = finiteNonNeg(usage.cachedReadTokens);
    const cacheWrite = finiteNonNeg(usage.cachedWriteTokens);
    const componentSum = input + output + cacheRead + cacheWrite;
    const rawTotal = finiteNonNeg(usage.totalTokens);
    const snapshot: Partial<UsageSnapshot> = {
      input,
      output,
      cacheRead,
      cacheWrite,
      ...(rawTotal > 0 ? { totalTokens: rawTotal } : (componentSum === 0 ? { totalTokens: 0 } : {})),
    };
    const metaScope = meta?.usageScope ?? usage._meta?.usageScope;
    const explicitCumulative = typeof meta?.cumulative === 'boolean'
      ? meta.cumulative
      : (typeof usage._meta?.cumulative === 'boolean' ? usage._meta.cumulative : undefined);

    if (this.turnMode === 'turn') {
      this.applyTurnModeReading(snapshot);
      return;
    }

    if (explicitCumulative === false || metaScope === 'turn') {
      if (!this.turnSawTokenUsageUpdate) {
        if (this.activeTaskId) {
          this.turnMode = 'turn';
        }
        this.applyTurnModeReading(snapshot);
      }
      return;
    }

    // If usage_update already arrived during this turn with identical/higher values,
    // applyCumulativeReading naturally yields 0 extra delta and avoids double-counting.
    const readingTotal = snapshot.totalTokens ?? componentSum;
    if (
      explicitCumulative !== true
      && !this.turnSawTokenUsageUpdate
      && this.turnCount > 1
      && readingTotal > 0
      && readingTotal < this.highWater.totalTokens
    ) {
      if (this.activeTaskId) {
        this.turnMode = 'turn';
      }
      this.applyTurnModeReading(snapshot);
      return;
    }
    if (this.activeTaskId && !this.turnMode) {
      this.turnMode = 'cumulative';
    }
    this.applyCumulativeReading(snapshot);
  }

  finishTurn(
    model: ModelSelection | null,
    fallbackProvider = 'antigravity',
  ): Extract<DriverEventPayload, { type: 'session_usage' }> | null {
    const taskId = this.activeTaskId;
    this.activeTaskId = null;
    this.turnMode = null;
    this.turnSawTokenUsageUpdate = false;
    this.turnSawCostUpdate = false;
    this.turnReading = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: 0,
    };
    if (!taskId) return null;

    const delta = this.turnDelta;
    const componentTotal = delta.input + delta.output + delta.cacheRead + delta.cacheWrite;
    const computedTotal = Math.max(delta.totalTokens, componentTotal);
    if (computedTotal === 0 && delta.cost === 0) {
      return null;
    }

    return {
      type: 'session_usage',
      requestId: `agy:${taskId}`,
      taskId,
      provider: model?.provider || fallbackProvider,
      model: model?.modelId || 'antigravity',
      timestamp: new Date().toISOString(),
      usage: {
        input: delta.input,
        output: delta.output,
        cacheRead: delta.cacheRead,
        cacheWrite: delta.cacheWrite,
        totalTokens: computedTotal,
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: delta.cost,
        },
      },
    };
  }
}

interface ActiveToolState {
  toolCallId: string;
  toolName: string;
  category: AgentToolCategory;
  patch?: string;
  parentToolCallId?: string;
  lastOutput?: string;
  ended: boolean;
}

export interface AcpUpdateCallbacks {
  emit: (event: DriverEventPayload) => void;
  onCommandsUpdated?: (commands: SlashCommandEntry[]) => void;
  onConfigOptionsUpdated?: (configOptions: SessionConfigOption[]) => void;
  onModeUpdated?: (modeId: string) => void;
  usageTracker: AcpUsageTracker;
}

export class AcpTurnTracker {
  private activeMessage: {
    messageId: string;
    text: string;
    thinking: string;
  } | null = null;
  private messageSeq = 0;
  private readonly tools = new Map<string, ActiveToolState>();
  private emitSessionUpdates = true;

  setEmitSessionUpdates(enabled: boolean): void {
    this.emitSessionUpdates = enabled;
  }

  resetForNewTurn(): void {
    this.flushOpenMessage();
    this.tools.clear();
  }

  flushOpenMessage(): void {
    if (!this.activeMessage) return;
    const msg = this.activeMessage;
    this.activeMessage = null;
    this.emitFn?.({
      type: 'normalized',
      eventType: 'agent.message_end',
      data: {
        harness: ANTIGRAVITY_HARNESS_ID,
        messageId: msg.messageId,
        role: 'assistant',
        text: msg.text,
        ...(msg.thinking ? { thinking: msg.thinking } : {}),
      },
    });
  }

  private emitFn: ((event: DriverEventPayload) => void) | null = null;

  handleNotification(
    notification: SessionNotification,
    callbacks: AcpUpdateCallbacks,
  ): void {
    this.emitFn = callbacks.emit;
    const update = notification.update;

    switch (update.sessionUpdate) {
      case 'available_commands_update':
        callbacks.onCommandsUpdated?.(mapAvailableCommandsToSlashEntries(update.availableCommands));
        return;

      case 'config_option_update':
        callbacks.onConfigOptionsUpdated?.(update.configOptions);
        return;

      case 'current_mode_update':
        callbacks.onModeUpdated?.(update.currentModeId);
        return;

      case 'usage_update':
        callbacks.usageTracker.recordUsageUpdate(update);
        return;

      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (!this.emitSessionUpdates) return;
        const isThought = update.sessionUpdate === 'agent_thought_chunk';
        const extracted = extractTextFromContentBlock(update.content);
        const piece = extracted.text ?? extracted.fallbackText ?? '';
        if (!piece) return;

        const incomingId = update.messageId?.trim() || this.activeMessage?.messageId || `agy-msg-${++this.messageSeq}`;
        if (this.activeMessage && this.activeMessage.messageId !== incomingId) {
          this.flushOpenMessage();
        }
        if (!this.activeMessage) {
          this.activeMessage = {
            messageId: incomingId,
            text: '',
            thinking: '',
          };
          callbacks.emit({
            type: 'normalized',
            eventType: 'agent.message_start',
            data: {
              harness: ANTIGRAVITY_HARNESS_ID,
              messageId: incomingId,
              role: 'assistant',
            },
          });
        }
        if (isThought) {
          this.activeMessage.thinking += piece;
          callbacks.emit({
            type: 'normalized',
            eventType: 'agent.message_update',
            data: {
              harness: ANTIGRAVITY_HARNESS_ID,
              messageId: this.activeMessage.messageId,
              role: 'assistant',
              thinkingDelta: piece,
            },
          });
        } else {
          this.activeMessage.text += piece;
          callbacks.emit({
            type: 'normalized',
            eventType: 'agent.message_update',
            data: {
              harness: ANTIGRAVITY_HARNESS_ID,
              messageId: this.activeMessage.messageId,
              role: 'assistant',
              textDelta: piece,
            },
          });
        }
        return;
      }

      case 'tool_call': {
        if (!this.emitSessionUpdates) return;
        this.flushOpenMessage();
        this.handleToolCall(update, callbacks.emit);
        return;
      }

      case 'tool_call_update': {
        if (!this.emitSessionUpdates) return;
        this.handleToolCallUpdate(update, callbacks.emit);
        return;
      }

      case 'plan': {
        if (!this.emitSessionUpdates) return;
        callbacks.emit({
          type: 'normalized',
          eventType: 'agent.plan_updated',
          data: {
            harness: ANTIGRAVITY_HARNESS_ID,
            steps: mapPlanEntriesToSteps(update.entries),
          },
        });
        return;
      }

      case 'plan_update': {
        if (!this.emitSessionUpdates) return;
        if (update.plan.type === 'items') {
          callbacks.emit({
            type: 'normalized',
            eventType: 'agent.plan_updated',
            data: {
              harness: ANTIGRAVITY_HARNESS_ID,
              planId: update.plan.planId,
              steps: mapPlanEntriesToSteps(update.plan.entries),
            },
          });
        } else if (update.plan.type === 'markdown') {
          const steps = parseMarkdownPlanToSteps(update.plan.content);
          callbacks.emit({
            type: 'normalized',
            eventType: 'agent.plan_updated',
            data: {
              harness: ANTIGRAVITY_HARNESS_ID,
              planId: update.plan.planId,
              ...(update.plan.path ? { title: update.plan.path } : {}),
              steps,
            },
          });
        }
        return;
      }

      default:
        return;
    }
  }

  private handleToolCall(
    tc: ToolCall,
    emit: (event: DriverEventPayload) => void,
  ): void {
    const toolName = tc.name?.trim() || tc.title?.trim() || tc.kind || 'tool';
    const category = mapToolKindToCategory(tc.kind, tc.name, tc.title);
    const patch = extractPatchFromToolContent(tc.content);
    const parentToolCallId = extractParentToolCallId(tc._meta);
    const outputText = extractToolOutputText(tc.content, tc.rawOutput);
    const args = tc.rawInput ?? (tc.locations?.length ? { locations: tc.locations, title: tc.title } : { title: tc.title });

    const existing = this.tools.get(tc.toolCallId);
    if (!existing) {
      const state: ActiveToolState = {
        toolCallId: tc.toolCallId,
        toolName,
        category,
        ...(patch ? { patch } : {}),
        ...(parentToolCallId ? { parentToolCallId } : {}),
        ...(outputText ? { lastOutput: outputText } : {}),
        ended: false,
      };
      this.tools.set(tc.toolCallId, state);
      emit({
        type: 'normalized',
        eventType: 'agent.tool_execution_start',
        data: {
          harness: ANTIGRAVITY_HARNESS_ID,
          toolCallId: tc.toolCallId,
          toolName,
          category,
          args,
          ...(patch ? { patch } : {}),
          ...(parentToolCallId ? { parentToolCallId } : {}),
        },
      });
    } else if (!existing.ended && outputText) {
      existing.lastOutput = outputText;
    }

    const state = this.tools.get(tc.toolCallId)!;
    if ((tc.status === 'completed' || tc.status === 'failed') && !state.ended) {
      state.ended = true;
      const result = outputText || state.lastOutput || '';
      emit({
        type: 'normalized',
        eventType: 'agent.tool_execution_end',
        data: {
          harness: ANTIGRAVITY_HARNESS_ID,
          toolCallId: tc.toolCallId,
          result,
          isError: tc.status === 'failed',
          category: state.category,
          ...(state.patch ? { patch: state.patch } : {}),
          ...(state.parentToolCallId ? { parentToolCallId: state.parentToolCallId } : {}),
        },
      });
    }
  }

  private handleToolCallUpdate(
    update: ToolCallUpdate,
    emit: (event: DriverEventPayload) => void,
  ): void {
    let state = this.tools.get(update.toolCallId);
    const patch = extractPatchFromToolContent(update.content);
    const parentToolCallId = extractParentToolCallId(update._meta);
    const outputText = extractToolOutputText(update.content, update.rawOutput);

    if (!state) {
      const toolName = update.name?.trim() || update.title?.trim() || update.kind || 'tool';
      const category = mapToolKindToCategory(update.kind, update.name, update.title);
      state = {
        toolCallId: update.toolCallId,
        toolName,
        category,
        ...(patch ? { patch } : {}),
        ...(parentToolCallId ? { parentToolCallId } : {}),
        ...(outputText ? { lastOutput: outputText } : {}),
        ended: false,
      };
      this.tools.set(update.toolCallId, state);
      emit({
        type: 'normalized',
        eventType: 'agent.tool_execution_start',
        data: {
          harness: ANTIGRAVITY_HARNESS_ID,
          toolCallId: update.toolCallId,
          toolName,
          category,
          args: update.rawInput ?? (update.locations?.length ? { locations: update.locations } : { title: update.title ?? toolName }),
          ...(patch ? { patch } : {}),
          ...(parentToolCallId ? { parentToolCallId } : {}),
        },
      });
    } else {
      if (update.kind) {
        state.category = mapToolKindToCategory(update.kind, update.name ?? state.toolName, update.title);
      }
      if (patch) state.patch = patch;
      if (parentToolCallId) state.parentToolCallId = parentToolCallId;
      if (!state.ended && outputText) state.lastOutput = outputText;
    }

    if (state.ended) return;

    if (update.status === 'completed' || update.status === 'failed') {
      state.ended = true;
      const result = outputText || state.lastOutput || '';
      emit({
        type: 'normalized',
        eventType: 'agent.tool_execution_end',
        data: {
          harness: ANTIGRAVITY_HARNESS_ID,
          toolCallId: update.toolCallId,
          result,
          isError: update.status === 'failed',
          category: state.category,
          ...(state.patch ? { patch: state.patch } : {}),
          ...(state.parentToolCallId ? { parentToolCallId: state.parentToolCallId } : {}),
        },
      });
      return;
    }

    const partialResult = outputText;
    emit({
      type: 'normalized',
      eventType: 'agent.tool_execution_update',
      data: {
        harness: ANTIGRAVITY_HARNESS_ID,
        toolCallId: update.toolCallId,
        ...(partialResult ? { partialResult } : {}),
        category: state.category,
        ...(state.patch ? { patch: state.patch } : {}),
        ...(state.parentToolCallId ? { parentToolCallId: state.parentToolCallId } : {}),
      },
    });
  }
}

function parseMarkdownPlanToSteps(markdown: string): AgentPlanStep[] {
  const steps: AgentPlanStep[] = [];
  const lines = markdown.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const checkboxMatch = /^[-*]\s+\[( |x|X|\/|-)\]\s+(.+)$/.exec(trimmed);
    if (checkboxMatch) {
      const marker = checkboxMatch[1]!.toLowerCase();
      const status: AgentPlanStep['status'] = marker === 'x'
        ? 'completed'
        : marker === '/'
          ? 'in_progress'
          : marker === '-'
            ? 'skipped'
            : 'pending';
      steps.push({
        id: `step-${steps.length + 1}`,
        title: checkboxMatch[2]!.trim(),
        status,
      });
    }
  }
  if (steps.length === 0 && markdown.trim()) {
    steps.push({
      id: 'step-1',
      title: markdown.trim().split(/\r?\n/)[0]!.slice(0, 120),
      status: 'in_progress',
      detail: markdown.trim(),
    });
  }
  return steps;
}

export function mapStopReasonToRunResult(response: PromptResponse, aborted: boolean): {
  status: 'completed' | 'aborted' | 'failed';
  error: string | null;
} {
  if (aborted || response.stopReason === 'cancelled') {
    return { status: 'aborted', error: null };
  }
  if (response.stopReason === 'refusal') {
    return { status: 'failed', error: 'Antigravity refused the prompt' };
  }
  return { status: 'completed', error: null };
}

export function buildCapabilitiesFromAgent(agentCapabilities?: AgentCapabilities | null) {
  return {
    streaming: true,
    resume: agentCapabilities?.loadSession !== false || Boolean(agentCapabilities?.sessionCapabilities?.resume),
    fork: Boolean((agentCapabilities?.sessionCapabilities as { fork?: unknown } | null | undefined)?.fork),
    images: agentCapabilities?.promptCapabilities?.image !== false,
    embeddedResources: agentCapabilities?.promptCapabilities?.embeddedContext !== false,
    reasoningEffort: true,
    mcp: true,
    subagents: Boolean(agentCapabilities?.sessionCapabilities && 'subagents' in agentCapabilities.sessionCapabilities),
    interactiveApprovals: true,
    userInput: true,
  };
}
