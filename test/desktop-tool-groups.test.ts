import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TranscriptEntry } from '../renderer/model.js';
import {
  conversationBlocks,
  describeActivity,
  describeTool,
  describeToolGroup,
  type ToolEntry,
} from '../renderer/tool-groups.js';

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
