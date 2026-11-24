import { z } from 'zod';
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
export type ConversationBlock = Exclude<TranscriptEntry, ToolEntry> | ToolGroupBlock;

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

const toolArguments = z
  .object({
    path: z.string().optional(),
    command: z.string().optional(),
    pattern: z.string().optional(),
  })
  .passthrough();

export type ToolDescription = {
  icon: string;
  prefix: string;
  target: string;
  suffix: string;
} & ({ category: 'command'; command: string } | { category: 'edit' | 'read' | 'other' });

const toolDescriptionCache = new WeakMap<ToolEntry, ToolDescription>();

export function describeTool(tool: ToolEntry): ToolDescription {
  const cached = toolDescriptionCache.get(tool);
  if (cached) return cached;
  const description = computeToolDescription(tool);
  toolDescriptionCache.set(tool, description);
  return description;
}

function computeToolDescription(tool: ToolEntry): ToolDescription {
  // Extension arguments may be scalars. Only the known Pi fields get a label;
  // the full original arguments and result remain available in the disclosure.
  let json: unknown;
  try {
    json = JSON.parse(tool.args);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    json = null;
  }
  const parsed = toolArguments.safeParse(json);
  const args = parsed.success ? parsed.data : {};
  const active = tool.status === 'running';
  const failed = tool.status === 'failed';
  if (tool.name === 'read')
    return {
      category: 'read',
      icon: 'activity-read',
      prefix: failed ? '读取失败' : active ? '正在读取' : '已读取',
      target: args.path ?? '',
      suffix: '',
    };
  if (tool.name === 'write' || tool.name === 'edit')
    return {
      category: 'edit',
      icon: 'message-edit',
      prefix: failed ? '编辑失败' : active ? '正在编辑' : '已编辑',
      target: args.path ?? '',
      suffix: '',
    };
  if (tool.name === 'ls')
    return {
      category: 'read',
      icon: 'folder',
      prefix: failed ? '列出文件失败' : active ? '正在列出' : '已列出',
      target: args.path ?? '',
      suffix: args.path ? ' 中的文件' : '文件',
    };
  if (tool.name === 'grep' || tool.name === 'find')
    return {
      category: 'read',
      icon: 'search',
      prefix: failed ? '搜索失败' : active ? '正在搜索' : '已搜索',
      target: args.pattern ?? '',
      suffix: args.path ? ` · ${args.path}` : '',
    };
  if (tool.name === 'bash') {
    const command = args.command ?? 'bash';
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
    icon: 'mcp-tool-call',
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
