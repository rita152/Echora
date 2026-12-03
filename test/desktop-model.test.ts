import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { EventRecord, ModelCatalog, SessionRecord, TaskRecord } from '../src/domain.js';
import {
  isPickerModelSelected,
  projectComposerModelState,
} from '../renderer/harness-ui-model.js';
import {
  checkedPromptWithReferences,
  collectPromptImages,
  decodePromptWithReferences,
  projectConversation,
  promptRequest,
  promptWithReferences,
  type ComposerImage,
  type DraftFileReference,
} from '../renderer/model.js';

const timestamp = '2026-11-18T00:00:00.000Z';
function task(status: TaskRecord['status'], id = 'task-1'): TaskRecord {
  return {
    id,
    sessionId: 'session-1',
    clientId: 'desktop',
    kind: 'prompt',
    text: '查看项目并运行检查。',
    status,
    error: null,
    createdAt: timestamp,
    finishedAt: status === 'queued' || status === 'running' ? null : timestamp,
  };
}
function event(
  id: number,
  type: string,
  data: unknown,
  taskId: string | null = 'task-1',
): EventRecord {
  // The server stores JSON, so optional SDK fields with undefined do not reach the desktop.
  return {
    id,
    sessionId: 'session-1',
    taskId,
    type,
    data: JSON.parse(JSON.stringify(data)),
    createdAt: timestamp,
  };
}
function pi(id: number, data: AgentSessionEvent, taskId: string | null = 'task-1'): EventRecord {
  return event(id, `pi.${data.type}`, data, taskId);
}
function message(startedAt: number, content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    timestamp: startedAt,
    content,
    api: 'openai-completions',
    provider: 'echora-test',
    model: 'test',
    stopReason: 'stop',
    usage: {
      input: 10,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 12,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

test('replayed Pi message snapshots replace streaming content and do not duplicate messages or tools', () => {
  const partial = message(10, [{ type: 'text', text: '正在检查' }]);
  const complete = message(10, [
    { type: 'thinking', thinking: '先阅读项目。' },
    { type: 'text', text: '正在检查项目。' },
    {
      type: 'toolCall',
      id: 'read-1',
      name: 'read',
      arguments: { path: 'README.md' },
    },
  ]);
  const answer = message(20, [{ type: 'text', text: '检查通过。' }]);
  const events = [
    event(1, 'task.queued', task('queued')),
    event(2, 'task.started', task('running')),
    pi(3, {
      type: 'message_start',
      message: { role: 'user', timestamp: 5, content: '查看项目并运行检查。' },
    }),
    pi(4, { type: 'message_start', message: message(10, []) }),
    pi(5, {
      type: 'message_update',
      message: partial,
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: '正在检查',
        partial,
      },
    }),
    pi(6, { type: 'message_end', message: complete }),
    pi(7, {
      type: 'tool_execution_start',
      toolCallId: 'read-1',
      toolName: 'read',
      args: { path: 'README.md' },
    }),
    pi(8, {
      type: 'tool_execution_start',
      toolCallId: 'bash-1',
      toolName: 'bash',
      args: { command: 'npm test' },
    }),
    pi(9, {
      type: 'tool_execution_update',
      toolCallId: 'bash-1',
      toolName: 'bash',
      args: { command: 'npm test' },
      partialResult: { content: [{ type: 'text', text: '正在运行…' }] },
    }),
    pi(10, {
      type: 'tool_execution_end',
      toolCallId: 'read-1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: '# Echora' }] },
      isError: false,
    }),
    pi(11, {
      type: 'tool_execution_end',
      toolCallId: 'bash-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: '测试通过' }] },
      isError: false,
    }),
    pi(12, { type: 'message_start', message: answer }),
    pi(13, { type: 'message_end', message: answer }),
    event(14, 'task.completed', task('completed')),
  ];
  const projected = projectConversation([...events.slice(0, 8), ...events]);
  assert.deepEqual(projected, projectConversation(events));
  assert.deepEqual(
    projected.entries.map((entry) => entry.kind),
    ['user', 'assistant', 'tool', 'tool', 'assistant'],
  );
  const assistants = projected.entries.filter((entry) => entry.kind === 'assistant');
  assert.deepEqual(
    assistants.map((entry) => [entry.text, entry.thinking, entry.streaming]),
    [
      ['正在检查项目。', '先阅读项目。', false],
      ['检查通过。', '', false],
    ],
  );
  const tools = projected.entries.filter((entry) => entry.kind === 'tool');
  assert.deepEqual(
    tools.map((entry) => [entry.name, entry.result, entry.status]),
    [
      ['read', '# Echora', 'completed'],
      ['bash', '测试通过', 'completed'],
    ],
  );
  assert.equal(projected.tasks.length, 1);
  assert.equal(projected.tasks[0]?.status, 'completed');
});

test('assistant replies with the same timestamp keep separate identities and streaming updates', () => {
  const first = message(10, [{ type: 'text', text: '先检查文件。' }]);
  const second = message(10, [{ type: 'text', text: '检查通过。' }]);
  const partial = message(10, [{ type: 'text', text: '检查' }]);
  const events = [
    event(1, 'task.started', task('running')),
    pi(2, { type: 'message_start', message: first }),
    pi(3, { type: 'message_end', message: first }),
    pi(4, {
      type: 'tool_execution_start',
      toolCallId: 'read-1',
      toolName: 'read',
      args: { path: 'README.md' },
    }),
    pi(5, {
      type: 'tool_execution_end',
      toolCallId: 'read-1',
      toolName: 'read',
      result: '文件内容',
      isError: false,
    }),
    pi(6, { type: 'message_start', message: message(10, []) }),
    pi(7, {
      type: 'message_update',
      message: partial,
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '检查', partial },
    }),
    pi(8, { type: 'message_end', message: second }),
  ];
  const streaming = projectConversation(events.slice(0, -1));
  const liveReplies = streaming.entries.filter((entry) => entry.kind === 'assistant');
  assert.deepEqual(
    liveReplies.map((entry) => [entry.id, entry.text, entry.streaming]),
    [
      ['assistant:2', '先检查文件。', false],
      ['assistant:6', '检查', true],
    ],
  );
  const replayed = projectConversation([...events, ...events]);
  assert.deepEqual(
    replayed.entries.map((entry) => entry.kind),
    ['user', 'assistant', 'tool', 'assistant'],
  );
  assert.deepEqual(
    replayed.entries
      .filter((entry) => entry.kind === 'assistant')
      .map((entry) => [entry.id, entry.text, entry.streaming]),
    [
      ['assistant:2', '先检查文件。', false],
      ['assistant:6', '检查通过。', false],
    ],
  );
});

test('running tasks keep unfinished replies and partial tool results live', () => {
  const reply = message(10, [{ type: 'text', text: '正在处理…' }]);
  const projected = projectConversation([
    event(1, 'task.started', task('running')),
    pi(2, {
      type: 'message_update',
      message: reply,
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: '正在处理…',
        partial: reply,
      },
    }),
    pi(3, {
      type: 'tool_execution_start',
      toolCallId: 'bash-1',
      toolName: 'bash',
      args: { command: 'npm test' },
    }),
    pi(4, {
      type: 'tool_execution_update',
      toolCallId: 'bash-1',
      toolName: 'bash',
      args: { command: 'npm test' },
      partialResult: { content: [{ type: 'text', text: '4/8' }] },
    }),
  ]);
  const assistant = projected.entries.find((entry) => entry.kind === 'assistant');
  const tool = projected.entries.find((entry) => entry.kind === 'tool');
  assert.ok(assistant?.streaming);
  assert.equal(tool?.status, 'running');
  assert.equal(tool?.result, '4/8');
});

test('interleaved tasks can reuse a provider tool call ID without sharing output or completion', () => {
  const events = [
    pi(1, {
      type: 'tool_execution_start',
      toolCallId: 'call_0',
      toolName: 'read',
      args: { path: 'first.txt' },
    }),
    pi(
      2,
      {
        type: 'tool_execution_start',
        toolCallId: 'call_0',
        toolName: 'bash',
        args: { command: 'npm test' },
      },
      'task-2',
    ),
    pi(3, {
      type: 'tool_execution_update',
      toolCallId: 'call_0',
      toolName: 'read',
      args: { path: 'first.txt' },
      partialResult: 'first partial',
    }),
    pi(
      4,
      {
        type: 'tool_execution_update',
        toolCallId: 'call_0',
        toolName: 'bash',
        args: { command: 'npm test' },
        partialResult: 'second partial',
      },
      'task-2',
    ),
    pi(5, {
      type: 'tool_execution_end',
      toolCallId: 'call_0',
      toolName: 'read',
      result: 'first complete',
      isError: false,
    }),
    pi(
      6,
      {
        type: 'tool_execution_update',
        toolCallId: 'call_0',
        toolName: 'bash',
        args: { command: 'npm test' },
        partialResult: 'second still running',
      },
      'task-2',
    ),
    pi(
      7,
      {
        type: 'tool_execution_end',
        toolCallId: 'call_0',
        toolName: 'bash',
        result: 'second failed',
        isError: true,
      },
      'task-2',
    ),
  ];
  const partial = projectConversation(events.slice(0, -1)).entries.filter(
    (entry) => entry.kind === 'tool',
  );
  assert.deepEqual(
    partial.map((entry) => [entry.id, entry.taskId, entry.result, entry.status]),
    [
      ['tool:1', 'task-1', 'first complete', 'completed'],
      ['tool:2', 'task-2', 'second still running', 'running'],
    ],
  );
  const completed = projectConversation([...events, ...events]).entries.filter(
    (entry) => entry.kind === 'tool',
  );
  assert.deepEqual(
    completed.map((entry) => [entry.id, entry.toolCallId, entry.name, entry.result, entry.status]),
    [
      ['tool:1', 'call_0', 'read', 'first complete', 'completed'],
      ['tool:2', 'call_0', 'bash', 'second failed', 'failed'],
    ],
  );
});

test('reusing a tool call ID within a task creates a new execution and preserves the previous result', () => {
  const events = [
    pi(1, {
      type: 'tool_execution_start',
      toolCallId: 'call_0',
      toolName: 'read',
      args: { path: 'first.txt' },
    }),
    pi(2, {
      type: 'tool_execution_update',
      toolCallId: 'call_0',
      toolName: 'read',
      args: { path: 'first.txt' },
      partialResult: 'first partial',
    }),
    pi(3, {
      type: 'tool_execution_end',
      toolCallId: 'call_0',
      toolName: 'read',
      result: 'first complete',
      isError: false,
    }),
    pi(4, {
      type: 'tool_execution_start',
      toolCallId: 'call_0',
      toolName: 'read',
      args: { path: 'second.txt' },
    }),
    pi(5, {
      type: 'tool_execution_update',
      toolCallId: 'call_0',
      toolName: 'read',
      args: { path: 'second.txt' },
      partialResult: 'second partial',
    }),
    pi(6, {
      type: 'tool_execution_end',
      toolCallId: 'call_0',
      toolName: 'read',
      result: 'second complete',
      isError: false,
    }),
  ];
  const partial = projectConversation(events.slice(0, -1)).entries.filter(
    (entry) => entry.kind === 'tool',
  );
  assert.deepEqual(
    partial.map((entry) => [entry.id, JSON.parse(entry.args).path, entry.result, entry.status]),
    [
      ['tool:1', 'first.txt', 'first complete', 'completed'],
      ['tool:4', 'second.txt', 'second partial', 'running'],
    ],
  );
  const completed = projectConversation(events).entries.filter((entry) => entry.kind === 'tool');
  assert.deepEqual(
    completed.map((entry) => [entry.id, entry.toolCallId, entry.result, entry.status]),
    [
      ['tool:1', 'call_0', 'first complete', 'completed'],
      ['tool:4', 'call_0', 'second complete', 'completed'],
    ],
  );
});

test('task terminal states settle only their unfinished replies and tools while preserving partial output', () => {
  for (const status of ['completed', 'aborted', 'failed', 'interrupted'] as const) {
    const ended = {
      ...task(status),
      error:
        status === 'failed' || status === 'interrupted' ? 'Pi process exited unexpectedly' : null,
    };
    const projected = projectConversation([
      event(1, 'task.started', task('running')),
      pi(2, {
        type: 'message_start',
        message: message(10, [{ type: 'text', text: '保留这段回复' }]),
      }),
      pi(3, {
        type: 'tool_execution_start',
        toolCallId: 'finished-read',
        toolName: 'read',
        args: { path: 'README.md' },
      }),
      pi(4, {
        type: 'tool_execution_end',
        toolCallId: 'finished-read',
        toolName: 'read',
        result: '已读取',
        isError: false,
      }),
      pi(5, {
        type: 'tool_execution_start',
        toolCallId: 'pending-bash',
        toolName: 'bash',
        args: { command: 'long command' },
      }),
      pi(6, {
        type: 'tool_execution_update',
        toolCallId: 'pending-bash',
        toolName: 'bash',
        args: {},
        partialResult: 'partial output',
      }),
      pi(
        7,
        {
          type: 'message_start',
          message: message(20, [{ type: 'text', text: '另一个任务的回复' }]),
        },
        'task-2',
      ),
      pi(
        8,
        {
          type: 'tool_execution_start',
          toolCallId: 'other-task',
          toolName: 'bash',
          args: {},
        },
        'task-2',
      ),
      event(9, `task.${status}`, ended),
    ]);
    const assistants = projected.entries.filter((entry) => entry.kind === 'assistant');
    const tools = projected.entries.filter((entry) => entry.kind === 'tool');
    const assistant = assistants.find((entry) => entry.taskId === ended.id);
    const pending = tools.find((entry) => entry.toolCallId === 'pending-bash');
    const finished = tools.find((entry) => entry.toolCallId === 'finished-read');
    assert.equal(assistant?.streaming, false, status);
    assert.equal(assistant?.text, '保留这段回复');
    assert.equal(pending?.status, 'failed', status);
    assert.match(pending!.result, /^partial output\n\n/);
    assert.match(
      pending!.result,
      ended.error ? /Pi process exited unexpectedly/ : /未收到工具执行结果/,
    );
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.result, '已读取');
    assert.equal(assistants.find((entry) => entry.taskId === 'task-2')?.streaming, true);
    assert.equal(tools.find((entry) => entry.taskId === 'task-2')?.status, 'running');
  }
});

test('compaction completion, cancellation and errors use the real Pi event fields', () => {
  const result = projectConversation([
    pi(1, {
      type: 'compaction_end',
      reason: 'manual',
      result: {
        summary: '保留项目目标。',
        firstKeptEntryId: 'entry-1',
        tokensBefore: 100,
      },
      aborted: false,
      willRetry: false,
    }),
    pi(2, {
      type: 'compaction_end',
      reason: 'manual',
      result: undefined,
      aborted: true,
      willRetry: false,
    }),
    pi(3, {
      type: 'compaction_end',
      reason: 'overflow',
      result: undefined,
      aborted: false,
      willRetry: false,
      errorMessage: 'Compaction failed: provider unavailable',
    }),
  ]);
  assert.deepEqual(result.entries, [
    { kind: 'notice', id: 'event:1', text: '上下文压缩完成', error: false },
    { kind: 'notice', id: 'event:2', text: '上下文压缩已取消', error: false },
    {
      kind: 'notice',
      id: 'event:3',
      text: 'Compaction failed: provider unavailable',
      error: true,
    },
  ]);
  assert.throws(
    () => projectConversation([event(1, 'pi.compaction_end', { aborted: false })]),
    /summary, cancellation, or error/,
  );
});

test('references preserve every selected file and its path alongside the submitted instruction', () => {
  const references = [
    { path: 'src/配置 "local".ts', content: 'export const target = "本机";\n' },
    { path: 'docs/usage.md', content: '# 使用方式\n第二行' },
  ];
  const content = promptWithReferences('  对比两个配置。  ', references);
  assert.deepEqual(decodePromptWithReferences(content), {
    text: '对比两个配置。',
    references,
  });
  const projected = projectConversation([
    event(1, 'task.queued', { ...task('queued'), text: content }),
  ]);
  assert.deepEqual(projected.entries[0], {
    kind: 'user',
    id: 'task:task-1',
    taskKind: 'prompt',
    text: '对比两个配置。',
    references,
  });
  assert.equal(
    projected.tasks[0]?.text,
    content,
    'the task keeps the prompt and selected file contents sent to Pi',
  );
  assert.equal(promptWithReferences('  仅发送指令  ', []), '仅发送指令');
  assert.deepEqual(
    decodePromptWithReferences(promptWithReferences('', [{ path: 'empty.txt', content: '' }])),
    {
      text: '',
      references: [{ path: 'empty.txt', content: '' }],
    },
  );
});

test('submission rejects references that serialize beyond the prompt limit', () => {
  assert.throws(
    () => checkedPromptWithReferences('读取日志', [{ path: 'log.txt', content: 'x'.repeat(1_000_000) }]),
    /1,000,000 字符上限/,
  );
});

test('plain prompts and incomplete reference markers remain text while complete invalid messages report their cause', () => {
  for (const text of [
    '普通用户描述。',
    '<echora_prompt>\n{"prompt":"尚未输入完整"}',
    '正文提到了 <echora_prompt> 标记。',
    '<file_context path="src/index.ts">旧任务保留原文</file_context>',
  ]) {
    assert.deepEqual(decodePromptWithReferences(text), {
      text,
      references: [],
    });
    assert.deepEqual(
      projectConversation([event(1, 'task.queued', { ...task('queued'), text })]).entries[0],
      {
        kind: 'user',
        id: 'task:task-1',
        taskKind: 'prompt',
        text,
        references: [],
      },
    );
  }
  assert.throws(
    () => decodePromptWithReferences('<echora_prompt>\ninvalid JSON\n</echora_prompt>'),
    /引用消息格式错误：无法读取引用上下文 JSON/,
  );
  const malformed = '<echora_prompt>\ninvalid JSON\n</echora_prompt>';
  assert.deepEqual(
    projectConversation([event(1, 'task.queued', { ...task('queued'), text: malformed })]).entries[0],
    {
      kind: 'user',
      id: 'task:task-1',
      taskKind: 'prompt',
      text: malformed,
      references: [],
    },
  );
  for (const payload of [
    null,
    { prompt: '测试' },
    { prompt: '测试', references: [{ path: 'test.txt' }] },
    { prompt: '测试', references: [], unexpected: true },
  ]) {
    assert.throws(
      () =>
        decodePromptWithReferences(`<echora_prompt>\n${JSON.stringify(payload)}\n</echora_prompt>`),
      /引用消息格式错误：需要 prompt 文本和 references 文件列表/,
    );
  }
});

test('image attachments validate count and payload limits and project onto user transcript entries', () => {
  const sampleImage = (index: number) => ({
    id: `img-${index}`,
    name: `shot-${index}.png`,
    mimeType: 'image/png' as const,
    data: 'iVBORw0KGgo=',
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  });
  assert.equal(checkedPromptWithReferences('', [], [sampleImage(1)]), '请查看附件图片：shot-1.png');
  assert.throws(
    () => checkedPromptWithReferences('太多图', [], Array.from({ length: 9 }, (_, index) => sampleImage(index))),
    /单次最多上传 8 张图片附件/,
  );
  const oversized = { ...sampleImage(1), data: 'A'.repeat(4 * 1024 * 1024) };
  assert.throws(
    () => checkedPromptWithReferences('大图', [], [oversized]),
    /超过 4 MiB 上限/,
  );

  const projected = projectConversation([
    event(1, 'task.queued', { ...task('queued'), text: '帮我看下这张截图' }),
    pi(2, {
      type: 'message_start',
      message: {
        role: 'user',
        timestamp: 5,
        content: [
          { type: 'text', text: '帮我看下这张截图' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        ],
      },
    }),
  ]);
  assert.deepEqual(projected.entries[0], {
    kind: 'user',
    id: 'task:task-1',
    taskKind: 'prompt',
    text: '帮我看下这张截图',
    references: [],
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
  });
});

test('mention image references preserve metadata without serializing image bytes into prompt text and deduplicate composer attachments', () => {
  const image: ComposerImage = {
    id: 'img-ref-1',
    assetId: 'asset-1',
    name: 'mock.png',
    mimeType: 'image/png',
    data: 'iVBORw0KGgo=',
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  };
  const mentionRef: DraftFileReference = {
    path: 'assets/mock.png',
    content: '[图片引用: assets/mock.png]',
    kind: 'image',
    mimeType: 'image/png',
    assetId: 'asset-1',
    metadata: {
      origin: 'mention',
      device: { id: 'local', name: 'MacBook', platform: 'darwin', mode: 'local' },
      cwd: '/workspace',
      worktree: { isWorktree: false, rootPath: '/workspace', mainRepositoryPath: '/workspace', branch: 'main' },
      path: 'assets/mock.png',
      sourceUrl: null,
    },
    image,
  };
  const combined = collectPromptImages([mentionRef], [{ ...image, id: 'img-dup' }]);
  assert.equal(combined.length, 1);

  const req = promptRequest('', [mentionRef], []);
  assert.equal(req.text.includes('base64'), false);
  assert.equal(req.text.includes('iVBORw0KGgo'), false);
  assert.deepEqual(req.images, [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=', assetId: 'asset-1' }]);

  const decoded = decodePromptWithReferences(req.text);
  assert.equal(decoded.references[0]?.kind, 'image');
  assert.equal(decoded.references[0]?.assetId, 'asset-1');
  assert.equal(decoded.references[0]?.metadata?.worktree?.branch, 'main');
  assert.equal('image' in decoded.references[0]!, false);
});

test('projectComposerModelState groups models on Home draft and locks active sessions to session.harness', () => {
  const catalog: ModelCatalog = {
    defaultModel: { provider: 'anthropic', modelId: 'claude-sonnet', harness: 'pi' },
    defaultThinkingLevel: 'medium',
    models: [
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet',
        name: 'Claude Sonnet',
        harness: 'pi',
        reasoning: true,
        thinkingLevels: ['low', 'medium', 'high'],
        input: ['text', 'image'],
      },
      {
        provider: 'openai',
        modelId: 'gpt-5-codex',
        name: 'GPT-5 Codex',
        harness: 'codex',
        reasoning: true,
        thinkingLevels: ['low', 'medium', 'high'],
        effortLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'xhigh',
        input: ['text'],
      },
    ],
    byHarness: {
      pi: {
        models: [
          {
            provider: 'anthropic',
            modelId: 'claude-sonnet',
            name: 'Claude Sonnet',
            harness: 'pi',
            reasoning: true,
            thinkingLevels: ['low', 'medium', 'high'],
            input: ['text', 'image'],
          },
        ],
        defaultModel: { provider: 'anthropic', modelId: 'claude-sonnet', harness: 'pi' },
        defaultThinkingLevel: 'medium',
      },
      codex: {
        models: [
          {
            provider: 'openai',
            modelId: 'gpt-5-codex',
            name: 'GPT-5 Codex',
            harness: 'codex',
            reasoning: true,
            thinkingLevels: ['low', 'medium', 'high'],
            effortLevels: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'xhigh',
            input: ['text'],
          },
        ],
        defaultModel: { provider: 'openai', modelId: 'gpt-5-codex', harness: 'codex' },
        defaultThinkingLevel: 'xhigh',
      },
    },
  };

  const draft = projectComposerModelState({
    catalog,
    session: undefined,
    draftHarness: 'codex',
    optimistic: null,
    confirmed: null,
    stored: null,
  });
  assert.equal(draft.activeHarness, 'codex');
  assert.equal(draft.groups?.length, 2);
  assert.equal(draft.selection.model?.modelId, 'gpt-5-codex');
  assert.deepEqual(draft.selection.model?.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(draft.selection.effort, 'xhigh');

  const lockedSession: SessionRecord = {
    id: 's1',
    title: 'Pi Session',
    kind: 'orchestrator',
    parentSessionId: null,
    cwd: '/repo',
    sessionFile: null,
    harness: 'pi',
    model: { provider: 'anthropic', modelId: 'claude-sonnet' },
    modelOverride: null,
    thinkingLevel: 'medium',
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const active = projectComposerModelState({
    catalog,
    session: lockedSession,
    draftHarness: 'codex',
    optimistic: null,
    confirmed: null,
    stored: null,
  });
  assert.equal(active.activeHarness, 'pi');
  assert.equal(active.groups, undefined);
  assert.deepEqual(active.models.map((m) => m.modelId), ['claude-sonnet']);
});

test('isPickerModelSelected prevents cross-harness highlight collisions for shared provider/modelId', () => {
  const sharedCatalog: ModelCatalog = {
    defaultModel: { provider: 'anthropic', modelId: 'claude-sonnet-4-6', harness: 'pi' },
    defaultThinkingLevel: 'medium',
    models: [
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        harness: 'pi',
        reasoning: true,
        thinkingLevels: ['low', 'medium', 'high'],
        input: ['text'],
      },
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        harness: 'claude-code',
        reasoning: true,
        thinkingLevels: ['low', 'medium', 'high'],
        effortLevels: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
        input: ['text'],
      },
    ],
  };

  const draft = projectComposerModelState({
    catalog: sharedCatalog,
    session: undefined,
    draftHarness: 'claude-code',
    optimistic: {
      model: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
      thinkingLevel: 'high',
      explicit: true,
      harness: 'claude-code',
    },
    confirmed: null,
    stored: null,
  });

  const checkedHarnesses = draft.models
    .filter((item) => isPickerModelSelected(draft.selection.model, item, draft.selection.explicit, draft.activeHarness))
    .map((item) => item.harness);
  assert.deepEqual(checkedHarnesses, ['claude-code']);

  // Also works when selected model omits harness if fallbackHarness is provided
  assert.equal(
    isPickerModelSelected(
      { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
      { provider: 'anthropic', modelId: 'claude-sonnet-4-6', harness: 'pi' },
      true,
      'claude-code',
    ),
    false,
  );
  assert.equal(
    isPickerModelSelected(
      { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
      { provider: 'anthropic', modelId: 'claude-sonnet-4-6', harness: 'claude-code' },
      true,
      'claude-code',
    ),
    true,
  );
});
