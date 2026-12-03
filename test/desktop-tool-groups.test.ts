import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TranscriptEntry } from '../renderer/model.js';
import {
  conversationBlocks,
  describeActivity,
  describeTool,
  describeToolGroup,
  nestGroupTools,
  type ToolEntry,
  type ToolNode,
} from '../renderer/tool-groups.js';

function countNestedTools(nodes: readonly ToolNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1 + countNestedTools(node.children);
  }
  return total;
}

function tool(id: string, name = 'read', status: ToolEntry['status'] = 'completed'): ToolEntry {
  return {
    kind: 'tool',
    id,
    toolCallId: id,
    taskId: 'task-1',
    name,
    args: JSON.stringify(
      name === 'bash' ? { command: 'npm test\n-- --run' } : { path: 'src/App.tsx' },
    ),
    result: 'real output',
    status,
    startedAt: 0,
    finishedAt: status === 'running' ? null : 1000,
  };
}
const assistant = (id: string, text: string): Extract<TranscriptEntry, { kind: 'assistant' }> => ({
  kind: 'assistant',
  id,
  taskId: 'task-1',
  text,
  thinking: '',
  streaming: false,
  startedAt: 0,
  activityEndedAt: 1000,
});

test('consecutive calls across tool-only assistant snapshots form one ordered block', () => {
  const calls = [tool('read-1'), tool('bash-1', 'bash'), tool('edit-1', 'edit'), tool('read-2')];
  const blocks = conversationBlocks([
    calls[0]!,
    assistant('tool-call-envelope', ''),
    calls[1]!,
    calls[2]!,
    calls[3]!,
  ]);
  assert.deepEqual(blocks, [
    {
      kind: 'tool_group',
      id: 'activity:read-1',
      taskId: 'task-1',
      startedAt: 0,
      awaitingModel: false,
      thinking: null,
      tools: calls,
    },
  ]);
  assert.deepEqual(describeToolGroup(calls), {
    icon: 'message-edit',
    text: '编辑了文件读取文件运行了命令',
  });
  assert.equal(calls[0]?.result, 'real output');
});

test('visible assistant text, notices, and task changes split activity', () => {
  const reply = assistant('reply', '已确认文件内容。');
  const blocks = conversationBlocks([
    tool('first'),
    reply,
    tool('second', 'bash'),
    assistant('final', '处理完成。'),
    { kind: 'notice', id: 'notice', text: '连接已恢复', error: false },
    tool('third'),
    { ...tool('fourth'), taskId: 'task-2' },
  ]);
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['tool_group', 'assistant', 'tool_group', 'assistant', 'notice', 'tool_group', 'tool_group'],
  );
  assert.deepEqual(
    blocks.map((block) =>
      block.kind === 'tool_group' ? block.tools.length : block.kind,
    ),
    [1, 'assistant', 1, 'assistant', 'notice', 1, 1],
  );
  assert.deepEqual(
    blocks.flatMap((block) => block.kind === 'tool_group' ? [describeActivity(block)?.text] : []),
    ['读取文件', '运行了命令', '读取文件', '读取文件'],
  );
});

test('one activity block switches from thinking to tools and back before the reply', () => {
  const thought = { ...assistant('thinking', ''), thinking: '先检查调用方。' };
  const read = tool('read');
  const next = { ...assistant('next', ''), thinking: '**核对调用结果**\n\n匹配文件路径。' };
  const running = tool('command', 'bash', 'running');
  const blank = { ...assistant('blank', ''), streaming: true, activityEndedAt: null };
  const samples = [
    { entries: [thought], title: '先检查调用方。' },
    { entries: [thought, blank], title: '先检查调用方。' },
    { entries: [thought, { ...read, status: 'running' as const, finishedAt: null }], title: '正在读取 src/App.tsx' },
    { entries: [thought, read], title: '已读取 src/App.tsx' },
    { entries: [thought, read, blank], title: '已读取 src/App.tsx' },
    { entries: [thought, read, { ...next, streaming: true, activityEndedAt: null }], title: '核对调用结果…' },
    { entries: [thought, running, next], title: '核对调用结果…' },
    { entries: [thought, read, next, running], title: '正在运行 npm test -- --run' },
  ];
  for (const { entries, title } of samples) {
    const [group, ...rest] = conversationBlocks(entries, 'task-1');
    assert.deepEqual(rest, []);
    assert.equal(group?.kind, 'tool_group');
    assert.equal(group.id, 'activity:thinking');
    const summary = describeActivity(group);
    assert.ok(summary);
    assert.equal(summary.text, title);
    assert.equal(summary.active, true);
  }

  const final = { ...assistant('reply', '处理完成。'), thinking: '整理结果。', activityEndedAt: 3600 };
  const [group, reply] = conversationBlocks([thought, read, next, tool('command', 'bash'), final]);
  assert.equal(group?.kind, 'tool_group');
  assert.deepEqual(group.tools.map((item) => item.name), ['read', 'bash']);
  assert.equal(group.thinking?.text, '整理结果。');
  const summary = describeActivity(group);
  assert.ok(summary);
  assert.equal(summary.text, '读取文件运行了命令');
  assert.equal(summary.duration, '3秒');
  assert.deepEqual(reply, final);
});

test('an empty assistant envelope anchors the live block and leaves no empty history', () => {
  const envelope = assistant('envelope', '');
  assert.deepEqual(conversationBlocks([envelope]), []);
  const [waiting] = conversationBlocks([envelope], 'task-1');
  const [calling] = conversationBlocks([envelope, tool('read', 'read', 'running')], 'task-1');
  assert.equal(waiting?.kind, 'tool_group');
  assert.equal(describeActivity(waiting), null);
  assert.equal(calling?.id, waiting.id);
  assert.equal(calling?.kind, 'tool_group');
  assert.equal(calling?.kind === 'tool_group' ? calling.tools.length : 0, 1);
});

test('running and failed calls report their real state instead of a successful summary', () => {
  const running = tool('running', 'read', 'running');
  assert.equal(describeToolGroup([tool('completed'), running]).text, '正在读取 src/App.tsx');
  const failed = tool('failed', 'edit', 'failed');
  assert.equal(describeTool(failed).prefix, '编辑失败');
  assert.equal(describeToolGroup([failed, tool('read')]).text, '读取文件 · 1 项失败');
  assert.deepEqual(describeToolGroup([failed]), { icon: 'conversation-error', text: '1 项失败' });
});

test('command labels collapse whitespace and extension calls keep their original detail', () => {
  assert.equal(describeTool(tool('command', 'bash')).target, 'npm test -- --run');
  const extension = {
    ...tool('extension', 'my_extension'),
    args: 'arbitrary extension input',
  };
  assert.equal(describeTool(extension).target, 'my_extension');
  assert.equal(describeToolGroup([extension]).text, '调用了工具');
  assert.equal(extension.args, 'arbitrary extension input');
});

test('Pi baseline tool group summary stays intact and multi-harness tools map cleanly without throwing on malformed JSON', () => {
  assert.equal(
    describeToolGroup([tool('1', 'edit'), tool('2', 'read'), tool('3', 'bash')]).text,
    '编辑了文件读取文件运行了命令',
  );

  const malformed: ToolEntry = {
    ...tool('bad', 'Read'),
    args: '{broken json',
  };
  const readDesc = describeTool(malformed);
  assert.equal(readDesc.category, 'read');
  assert.equal(readDesc.prefix, '已读取');
  assert.equal(readDesc.target, '');

  assert.deepEqual(
    describeTool({ ...tool('c1', 'Bash'), args: JSON.stringify({ command: 'pnpm test' }) }),
    { category: 'command', command: 'pnpm test', icon: 'panel-terminal', prefix: '已运行', target: 'pnpm test', suffix: '' },
  );
  assert.equal(
    describeTool({ ...tool('c2', 'run_command'), args: JSON.stringify({ CommandLine: 'git status' }) }).target,
    'git status',
  );
  assert.equal(
    describeTool({ ...tool('a1', 'edit_file'), args: JSON.stringify({ TargetFile: 'src/index.ts' }) }).target,
    'src/index.ts',
  );
  assert.deepEqual(
    describeTool({
      ...tool('fc1', 'fileChange'),
      category: 'other',
      args: JSON.stringify({ changes: [{ path: 'src/runtime.ts' }] }),
    }),
    { category: 'edit', icon: 'message-edit', prefix: '已编辑', target: 'src/runtime.ts', suffix: '' },
  );
  assert.equal(
    describeTool({ ...tool('s1', 'Grep'), args: JSON.stringify({ pattern: 'harness' }) }).target,
    'harness',
  );
  assert.equal(
    describeTool({ ...tool('m1', 'mcp__github__search_code'), args: '{}' }).prefix,
    '已调用 MCP',
  );
  assert.equal(
    describeTool({ ...tool('sub1', 'invoke_subagent'), args: JSON.stringify({ SubagentName: 'qa' }) }).target,
    'qa',
  );
});

test('nestGroupTools groups child tool calls under parents and keeps orphans at top level', () => {
  const parent = tool('call-parent', 'Task');
  const child1: ToolEntry = { ...tool('call-child-1', 'Read'), parentToolCallId: 'call-parent' };
  const child2: ToolEntry = { ...tool('call-child-2', 'Bash'), parentToolCallId: 'call-parent' };
  const orphan: ToolEntry = { ...tool('call-orphan', 'Grep'), parentToolCallId: 'missing-parent' };
  const selfRef: ToolEntry = { ...tool('call-self', 'Edit'), parentToolCallId: 'call-self' };

  const nested = nestGroupTools([parent, child1, child2, orphan, selfRef]);
  assert.equal(nested.length, 3);
  assert.equal(countNestedTools(nested), 5);
  assert.equal(nested[0]?.tool.toolCallId, 'call-parent');
  assert.deepEqual(nested[0]?.children.map((c) => c.tool.toolCallId), ['call-child-1', 'call-child-2']);
  assert.equal(nested[1]?.tool.toolCallId, 'call-orphan');
  assert.equal(nested[2]?.tool.toolCallId, 'call-self');
});

test('nestGroupTools preserves 2+ level nesting and cyclic parentToolCallId chains with zero dropped tools', () => {
  const root = tool('call-a', 'Task');
  const child: ToolEntry = { ...tool('call-b', 'Task'), parentToolCallId: 'call-a' };
  const grandchild: ToolEntry = { ...tool('call-c', 'Read'), parentToolCallId: 'call-b' };

  const deep = nestGroupTools([grandchild, child, root]);
  assert.equal(deep.length, 1);
  assert.equal(countNestedTools(deep), 3);
  assert.equal(deep[0]?.tool.toolCallId, 'call-a');
  assert.equal(deep[0]?.children[0]?.tool.toolCallId, 'call-b');
  assert.equal(deep[0]?.children[0]?.children[0]?.tool.toolCallId, 'call-c');

  const cycA: ToolEntry = { ...tool('cyc-a', 'Task'), parentToolCallId: 'cyc-b' };
  const cycB: ToolEntry = { ...tool('cyc-b', 'Bash'), parentToolCallId: 'cyc-a' };
  const cyclic = nestGroupTools([cycA, cycB]);
  assert.equal(countNestedTools(cyclic), 2);
  assert.equal(cyclic[0]?.tool.toolCallId, 'cyc-a');
  assert.equal(cyclic[0]?.children[0]?.tool.toolCallId, 'cyc-b');
});

test('conversationBlocks preserves plan and interaction entries inline without collapsing them', () => {
  const planEntry: TranscriptEntry = {
    kind: 'plan',
    id: 'plan-1',
    taskId: 'task-1',
    harness: 'codex',
    title: '实现计划',
    steps: [{ title: 'Step 1', status: 'completed' }],
  };
  const interactionEntry: TranscriptEntry = {
    kind: 'interaction',
    id: 'int-1',
    interactionId: 'int-1',
    taskId: 'task-1',
    harness: 'claude-code',
    interactionKind: 'approval',
    title: '允许运行 npm test？',
    status: 'pending',
  };
  const blocks = conversationBlocks([tool('t1', 'read'), planEntry, interactionEntry]);
  assert.deepEqual(blocks.map((b) => b.kind), ['tool_group', 'plan', 'interaction']);
});
