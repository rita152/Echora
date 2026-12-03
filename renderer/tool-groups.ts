import type { TranscriptEntry } from './model.js';

export type ToolEntry = Extract<TranscriptEntry, { kind: 'tool' }>;
type ActivityThinking = {
  text: string;
  finishedAt: number | null;
  precedingToolCount: number;
};
export type ToolGroupBlock = {
  kind: 'tool_group';
  id: string;
  taskId: string | null;
  startedAt: number;
  awaitingModel: boolean;
  thinking: ActivityThinking | null;
  tools: ToolEntry[];
};
type ConversationBlock = Exclude<TranscriptEntry, ToolEntry> | ToolGroupBlock;

/** Thinking and tools form one activity block until a visible reply or notice. */
export function conversationBlocks(
  entries: TranscriptEntry[],
  runningTaskId: string | null = null,
): ConversationBlock[] {
  const blocks: ConversationBlock[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'assistant' && entry.kind !== 'tool') {
      blocks.push(entry);
      continue;
    }
    const hasReply = entry.kind === 'assistant' && Boolean(entry.text.trim());
    const thinking = entry.kind === 'assistant' ? entry.thinking.trim() : '';
    if (entry.kind === 'tool' || !hasReply || thinking) {
      const previous = blocks.at(-1);
      const group: ToolGroupBlock = previous?.kind === 'tool_group' && previous.taskId === entry.taskId
        ? previous
        : {
            kind: 'tool_group',
            id: `activity:${entry.id}`,
            taskId: entry.taskId,
            startedAt: entry.startedAt,
            awaitingModel: false,
            thinking: null,
            tools: [],
          };
      if (group !== previous) blocks.push(group);
      if (entry.kind === 'tool') {
        group.thinking = null;
        group.tools.push(entry);
      }
      else if (thinking) {
        group.thinking = {
          text: thinking,
          finishedAt: entry.activityEndedAt,
          precedingToolCount: group.tools.length,
        };
      } else if (entry.activityEndedAt === null) {
        group.awaitingModel = true;
      }
    }
    if (hasReply) blocks.push(entry);
  }
  // The next model request may begin before its first assistant snapshot arrives.
  const last = blocks.findLast((block) => block.kind !== 'user');
  if (last?.kind === 'tool_group' && runningTaskId !== null && last.taskId === runningTaskId)
    last.awaitingModel = true;
  return blocks.filter((block) =>
    block.kind !== 'tool_group' ||
    block.tools.length > 0 ||
    block.thinking !== null ||
    block.awaitingModel
  );
}

export type ToolDescription = {
  icon: string;
  prefix: string;
  target: string;
  suffix: string;
} & ({ category: 'command'; command: string } | { category: 'edit' | 'read' | 'other' });

const browserActionLabels: Record<string, [string, string, string]> = {
  navigate: ['正在打开网页', '已打开网页', '打开网页失败'],
  new_tab: ['正在新建标签页', '已新建标签页', '新建标签页失败'],
  switch_tab: ['正在切换标签页', '已切换标签页', '切换标签页失败'],
  close_tab: ['正在关闭标签页', '已关闭标签页', '关闭标签页失败'],
  list_tabs: ['正在读取标签页', '已读取标签页', '读取标签页失败'],
  get_dom: ['正在读取页面 DOM', '已读取页面 DOM', '读取 DOM 失败'],
  get_accessibility_tree: ['正在读取无障碍树', '已读取无障碍树', '读取无障碍树失败'],
  screenshot: ['正在截取网页截图', '已截取网页截图', '网页截图失败'],
  click: ['正在点击页面元素', '已点击页面元素', '点击元素失败'],
  type: ['正在输入文本', '已输入文本', '输入文本失败'],
  press_key: ['正在发送按键', '已发送按键', '发送按键失败'],
  scroll: ['正在滚动页面', '已滚动页面', '滚动页面失败'],
  back: ['正在后退', '已后退', '后退失败'],
  forward: ['正在前进', '已前进', '前进失败'],
  reload: ['正在刷新页面', '已刷新页面', '刷新页面失败'],
};

const toolDescriptionCache = new WeakMap<ToolEntry, ToolDescription>();

export function describeTool(tool: ToolEntry): ToolDescription {
  const cached = toolDescriptionCache.get(tool);
  if (cached) return cached;
  const description = computeToolDescription(tool);
  toolDescriptionCache.set(tool, description);
  return description;
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function strField(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}

function firstArrayPath(args: Record<string, unknown>, key: string): { path: string; extra: number } {
  const arr = args[key];
  if (!Array.isArray(arr) || arr.length === 0) return { path: '', extra: 0 };
  const first = arr[0];
  const path = first && typeof first === 'object' && !Array.isArray(first)
    ? strField(first as Record<string, unknown>, 'path', 'file_path')
    : '';
  return { path, extra: Math.max(0, arr.length - 1) };
}

function computeToolDescription(tool: ToolEntry): ToolDescription {
  const args = parseToolArgs(tool.args);
  const active = tool.status === 'running';
  const failed = tool.status === 'failed';
  const key = tool.name.toLowerCase();

  // Read operations (Pi, Claude, Codex, Antigravity)
  if (key === 'read' || key === 'read_file' || key === 'image_view') {
    const target = strField(args, 'file_path', 'path', 'target', 'TargetFile', 'AbsolutePath', 'File')
      || firstArrayPath(args, 'locations').path;
    return {
      category: 'read',
      icon: 'activity-read',
      prefix: failed ? '读取失败' : active ? '正在读取' : '已读取',
      target,
      suffix: '',
    };
  }

  // Edit / write / patch operations (Pi, Claude, Codex, Antigravity)
  if (
    key === 'write'
    || key === 'edit'
    || key === 'multiedit'
    || key === 'notebookedit'
    || key === 'apply_patch'
    || key === 'write_file'
    || key === 'edit_file'
    || key === 'filechange'
  ) {
    const changes = firstArrayPath(args, 'changes');
    const locations = firstArrayPath(args, 'locations');
    const target = strField(args, 'file_path', 'notebook_path', 'path', 'target', 'TargetFile', 'AbsolutePath')
      || changes.path
      || locations.path;
    const suffix = changes.extra > 0 ? ` (+${changes.extra})` : '';
    return {
      category: 'edit',
      icon: 'message-edit',
      prefix: failed ? '编辑失败' : active ? '正在编辑' : '已编辑',
      target,
      suffix,
    };
  }

  if (key === 'ls') {
    const path = strField(args, 'path', 'file_path', 'DirectoryPath');
    return {
      category: 'read',
      icon: 'folder',
      prefix: failed ? '列出文件失败' : active ? '正在列出' : '已列出',
      target: path,
      suffix: path ? ' 中的文件' : '文件',
    };
  }

  // Search / grep / glob / web search & fetch
  if (
    key === 'grep'
    || key === 'find'
    || key === 'glob'
    || key === 'websearch'
    || key === 'web_search'
    || key === 'webfetch'
  ) {
    const primary = strField(args, 'pattern', 'query', 'Query', 'url', 'path', 'SearchPath');
    const path = strField(args, 'path', 'SearchPath');
    const suffix = path && path !== primary ? ` · ${path}` : '';
    return {
      category: 'read',
      icon: 'search',
      prefix: failed ? '搜索失败' : active ? '正在搜索' : '已搜索',
      target: primary,
      suffix,
    };
  }

  // Shell / command execution
  if (
    key === 'bash'
    || key === 'run_command'
    || key === 'killshell'
    || key === 'bashoutput'
    || key === 'commandexecution'
  ) {
    const command = strField(args, 'command', 'cmd', 'CommandLine') || (key === 'bash' ? 'bash' : tool.name);
    return {
      category: 'command',
      command,
      icon: 'panel-terminal',
      prefix: failed ? '运行失败' : active ? '正在运行' : '已运行',
      target: command.replace(/\s+/g, ' ').trim(),
      suffix: '',
    };
  }

  // Browser Host MCP
  if (key === 'browser') {
    const action = strField(args, 'action');
    const label = action ? browserActionLabels[action] : undefined;
    const prefix = label
      ? (failed ? label[2] : active ? label[0] : label[1])
      : (failed ? '浏览器操作失败' : active ? '正在操作浏览器' : '已操作浏览器');
    return {
      category: 'other',
      icon: 'panel-browser',
      prefix,
      target: strField(args, 'url', 'selector'),
      suffix: '',
    };
  }

  // Subagent / delegation
  if (
    key === 'agent'
    || key === 'task'
    || key === 'invoke_subagent'
    || key === 'collabagenttoolcall'
    || key === 'subagent'
    || key.startsWith('subagent:')
    || tool.category === 'subagent'
  ) {
    const target = strField(args, 'description', 'subagent_type', 'SubagentName', 'agentPath', 'prompt', 'Task', 'model')
      || tool.name;
    return {
      category: 'other',
      icon: 'skill-cube',
      prefix: failed ? '子代理失败' : active ? '正在调用子代理' : '已调用子代理',
      target: target.replace(/\s+/g, ' ').trim().slice(0, 120),
      suffix: '',
    };
  }

  // TodoWrite
  if (key === 'todowrite') {
    return {
      category: 'other',
      icon: 'activity-read',
      prefix: failed ? '更新待办失败' : active ? '正在更新待办' : '已更新待办',
      target: '',
      suffix: '',
    };
  }

  // MCP tools (Claude mcp__* / Codex mcpToolCall / normalized mcp category)
  if (key.startsWith('mcp__') || key === 'mcptoolcall' || tool.category === 'mcp') {
    const serverName = strField(args, 'server', 'serverName');
    const remoteTool = strField(args, 'tool', 'toolName', 'name');
    const formattedName = tool.name.startsWith('mcp__')
      ? tool.name.slice(5).replace(/__/g, ' / ')
      : serverName && remoteTool
        ? `${serverName} / ${remoteTool}`
        : remoteTool || serverName || tool.name;
    return {
      category: 'other',
      icon: 'mcp-tool-call',
      prefix: failed ? '调用 MCP 失败' : active ? '正在调用 MCP' : '已调用 MCP',
      target: formattedName,
      suffix: '',
    };
  }

  // Normalized category fallbacks for unrecognized tool names
  if (tool.category === 'edit') {
    const changes = firstArrayPath(args, 'changes');
    const target = strField(args, 'file_path', 'path', 'target') || changes.path || tool.name;
    return {
      category: 'edit',
      icon: 'message-edit',
      prefix: failed ? '编辑失败' : active ? '正在编辑' : '已编辑',
      target,
      suffix: '',
    };
  }
  if (tool.category === 'read' || tool.category === 'search') {
    const target = strField(args, 'file_path', 'path', 'pattern', 'query', 'url') || tool.name;
    return {
      category: 'read',
      icon: tool.category === 'search' ? 'search' : 'activity-read',
      prefix: failed
        ? (tool.category === 'search' ? '搜索失败' : '读取失败')
        : active
          ? (tool.category === 'search' ? '正在搜索' : '正在读取')
          : (tool.category === 'search' ? '已搜索' : '已读取'),
      target,
      suffix: '',
    };
  }
  if (tool.category === 'command') {
    const command = strField(args, 'command', 'cmd') || tool.name;
    return {
      category: 'command',
      command,
      icon: 'panel-terminal',
      prefix: failed ? '运行失败' : active ? '正在运行' : '已运行',
      target: command.replace(/\s+/g, ' ').trim(),
      suffix: '',
    };
  }

  return {
    category: 'other',
    icon: tool.category === 'browser' ? 'panel-browser' : 'mcp-tool-call',
    prefix: failed ? '调用失败' : active ? '正在调用' : '已调用',
    target: tool.name,
    suffix: '',
  };
}

export function describeToolGroup(tools: ToolEntry[]): {
  icon: string;
  text: string;
} {
  const running = tools.findLast((tool) => tool.status === 'running');
  if (running) return describeToolOperation(running);
  const categories = new Set<ToolDescription['category']>();
  let failures = 0;
  for (const tool of tools) {
    if (tool.status === 'failed') failures++;
    else categories.add(describeTool(tool).category);
  }
  const completed = ([
    { category: 'edit', icon: 'message-edit', text: '编辑了文件' },
    { category: 'read', icon: 'activity-read', text: '读取文件' },
    { category: 'command', icon: 'panel-terminal', text: '运行了命令' },
    { category: 'other', icon: 'mcp-tool-call', text: '调用了工具' },
  ] as const).filter(({ category }) => categories.has(category));
  const operations = completed.map(({ text }) => text).join('');
  const failed = failures ? `${failures} 项失败` : '';
  return {
    icon: completed[0]?.icon ?? 'conversation-error',
    text: [operations, failed].filter(Boolean).join(' · '),
  };
}

function describeToolOperation(tool: ToolEntry) {
  const { icon, prefix, target, suffix } = describeTool(tool);
  return { icon, text: [prefix, target].filter(Boolean).join(' ') + suffix };
}

export function describeActivity(group: ToolGroupBlock): {
  icon: string | null;
  text: string;
  active: boolean;
  duration: string | null;
} | null {
  const { thinking, tools } = group;
  if (group.awaitingModel || thinking?.finishedAt === null || tools.some((tool) => tool.status === 'running')) {
    if (thinking?.precedingToolCount === tools.length) {
      const [line = '', nextLine] = thinking.text.split(/\r?\n/, 2);
      const firstLine = line.trimEnd();
      const heading = firstLine.match(/^\*\*([^*]+)\*\*$/)?.[1] ?? firstLine;
      const text = nextLine === undefined ? heading : `${heading}…`;
      return { icon: null, text, active: true, duration: null };
    }
    const tool = tools.at(-1);
    return tool ? { ...describeToolOperation(tool), active: true, duration: null } : null;
  }
  const finishedAt = group.tools.reduce(
    (latest, tool) => Math.max(latest, tool.finishedAt ?? latest),
    group.startedAt,
  );
  const activityFinishedAt = group.thinking?.finishedAt ?? group.startedAt;
  const seconds = Math.floor((Math.max(finishedAt, activityFinishedAt) - group.startedAt) / 1000);
  const minutes = Math.floor(seconds / 60);
  const duration = Number.isFinite(seconds) && seconds >= 1
    ? minutes ? `${minutes}分钟 ${seconds % 60}秒` : `${seconds}秒`
    : null;
  const summary = tools.length ? describeToolGroup(tools) : { icon: null, text: '思考完成' };
  return { ...summary, active: false, duration };
}

export interface ToolNode {
  tool: ToolEntry;
  children: ToolNode[];
}

export type NestedToolItem = ToolNode;

export function countNestedTools(nodes: readonly ToolNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1 + countNestedTools(node.children);
  }
  return total;
}

export function nestGroupTools(tools: readonly ToolEntry[]): ToolNode[] {
  const ids = new Set(tools.map((item) => item.toolCallId));
  const childrenByParent = new Map<string, ToolEntry[]>();
  const initialRoots: ToolEntry[] = [];

  for (const item of tools) {
    if (item.parentToolCallId && item.parentToolCallId !== item.toolCallId && ids.has(item.parentToolCallId)) {
      const list = childrenByParent.get(item.parentToolCallId) ?? [];
      list.push(item);
      childrenByParent.set(item.parentToolCallId, list);
    } else {
      initialRoots.push(item);
    }
  }

  const visited = new Set<ToolEntry>();
  const buildNode = (entry: ToolEntry): ToolNode => {
    visited.add(entry);
    const directChildren = childrenByParent.get(entry.toolCallId) ?? [];
    const childNodes: ToolNode[] = [];
    for (const child of directChildren) {
      if (visited.has(child)) continue;
      childNodes.push(buildNode(child));
    }
    return {
      tool: entry,
      children: childNodes,
    };
  };

  const result: ToolNode[] = [];
  for (const root of initialRoots) {
    if (visited.has(root)) continue;
    result.push(buildNode(root));
  }

  // Promote any remaining cycle members that were unreachable from initialRoots
  for (const item of tools) {
    if (visited.has(item)) continue;
    result.push(buildNode(item));
  }

  return result;
}
