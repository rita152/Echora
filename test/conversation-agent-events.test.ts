import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConversationProjector } from '../src/conversation.js';
import type { EventRecord, TaskRecord } from '../src/domain.js';
import { Store } from '../src/store.js';

function makeEvent(id: number, taskId: string | null, type: string, data: unknown, createdAt = '2026-12-02T10:00:00.000Z'): EventRecord {
  return { id, sessionId: 'sess-1', taskId, type, data, createdAt };
}

test('ConversationProjector projects normalized agent.* messages, tools, plans, interactions, checkpoint resume, and terminal settling', () => {
  const task1: TaskRecord = {
    id: 'task-1',
    sessionId: 'sess-1',
    clientId: 'desktop',
    kind: 'prompt',
    text: 'Refactor runtime',
    status: 'running',
    error: null,
    createdAt: '2026-12-02T10:00:00.000Z',
    finishedAt: null,
  };

  const projector = new ConversationProjector();
  projector.apply(makeEvent(1, 'task-1', 'task.started', task1, '2026-12-02T10:00:00.000Z'));
  projector.apply(makeEvent(2, 'task-1', 'agent.message_start', { harness: 'codex', role: 'assistant', text: '', thinking: '' }, '2026-12-02T10:00:01.000Z'));
  projector.apply(makeEvent(3, 'task-1', 'agent.message_update', { harness: 'codex', role: 'assistant', textDelta: 'Working', thinkingDelta: 'Think' }, '2026-12-02T10:00:02.000Z'));
  projector.apply(makeEvent(4, 'task-1', 'agent.message_update', { harness: 'codex', role: 'assistant', textDelta: ' on it', thinkingDelta: 'ing' }, '2026-12-02T10:00:03.000Z'));
  projector.apply(makeEvent(5, 'task-1', 'agent.tool_execution_start', {
    harness: 'codex',
    toolCallId: 'call-1',
    toolName: 'apply_patch',
    category: 'edit',
    args: { file: 'src/runtime.ts' },
    parentToolCallId: 'parent-1',
  }, '2026-12-02T10:00:04.000Z'));
  projector.apply(makeEvent(6, 'task-1', 'agent.tool_execution_end', {
    harness: 'codex',
    toolCallId: 'call-1',
    result: 'patched',
    isError: false,
    patch: '@@ -1 +1 @@\n-old\n+new',
  }, '2026-12-02T10:00:05.000Z'));
  projector.apply(makeEvent(7, 'task-1', 'agent.plan_updated', {
    harness: 'codex',
    planId: 'plan-1',
    title: 'Execution Plan',
    steps: [
      { id: 's1', title: 'Inspect', status: 'completed' },
      { id: 's2', title: 'Edit', status: 'in_progress' },
    ],
  }, '2026-12-02T10:00:06.000Z'));
  // Plan updates in-place for same taskId + planId
  projector.apply(makeEvent(8, 'task-1', 'agent.plan_updated', {
    harness: 'codex',
    planId: 'plan-1',
    title: 'Execution Plan',
    steps: [
      { id: 's1', title: 'Inspect', status: 'completed' },
      { id: 's2', title: 'Edit', status: 'completed' },
    ],
  }, '2026-12-02T10:00:07.000Z'));
  projector.apply(makeEvent(9, 'task-1', 'agent.interaction_requested', {
    harness: 'codex',
    interactionId: 'int-1',
    kind: 'approval',
    title: 'Run tests?',
    command: 'npm test',
  }, '2026-12-02T10:00:08.000Z'));

  // Save checkpoint while interaction is still pending and message is streaming
  const checkpoint = projector.snapshot();
  const resumed = new ConversationProjector(checkpoint);

  resumed.apply(makeEvent(10, 'task-1', 'agent.interaction_resolved', {
    harness: 'codex',
    interactionId: 'int-1',
    resolution: 'allowed',
    decision: 'allow',
  }, '2026-12-02T10:00:09.000Z'));

  // Second pending interaction will be settled when task completes/aborts
  resumed.apply(makeEvent(11, 'task-1', 'agent.interaction_requested', {
    harness: 'codex',
    interactionId: 'int-2',
    kind: 'user_input',
    title: 'Clarify option',
    questions: [{ id: 'q1', prompt: 'Mode?', options: [{ id: 'a', label: 'Fast' }] }],
  }, '2026-12-02T10:00:10.000Z'));
  resumed.apply(makeEvent(12, 'task-1', 'agent.message_end', {
    harness: 'codex',
    role: 'assistant',
  }, '2026-12-02T10:00:11.000Z'));
  resumed.apply(makeEvent(13, 'task-1', 'task.aborted', {
    ...task1,
    status: 'aborted',
    finishedAt: '2026-12-02T10:00:12.000Z',
  }, '2026-12-02T10:00:12.000Z'));

  const view = resumed.view();
  assert.equal(view.entries.filter(e => e.kind === 'plan').length, 1);
  const plan = view.entries.find(e => e.kind === 'plan')!;
  assert.equal(plan.kind, 'plan');
  assert.equal(plan.steps[1]?.status, 'completed');

  const assistant = view.entries.find(e => e.kind === 'assistant')!;
  assert.equal(assistant.kind, 'assistant');
  assert.equal(assistant.harness, 'codex');
  assert.equal(assistant.text, 'Working on it');
  assert.equal(assistant.thinking, 'Thinking');
  assert.equal(assistant.streaming, false);

  const tool = view.entries.find(e => e.kind === 'tool')!;
  assert.equal(tool.kind, 'tool');
  assert.equal(tool.harness, 'codex');
  assert.equal(tool.category, 'edit');
  assert.equal(tool.parentToolCallId, 'parent-1');
  assert.match(tool.patch ?? '', /\+new/);

  const interactions = view.entries.filter(e => e.kind === 'interaction');
  assert.equal(interactions.length, 2);
  assert.equal(interactions[0]?.status, 'resolved');
  assert.equal(interactions[0]?.resolution, 'allowed');
  assert.equal(interactions[1]?.status, 'resolved');
  assert.equal(interactions[1]?.resolution, 'cancelled');
});

test('Store.listConversationEvents + ConversationProjector handles >1024 agent.message_update events without losing text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'echora-conv-agent-'));
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const now = '2026-12-02T10:00:00.000Z';
    store.createSession({
      id: 'sess-1',
      title: 'Agent stream',
      kind: 'orchestrator',
      parentSessionId: null,
      cwd: '/workspace',
      sessionFile: null,
      model: null,
      modelOverride: null,
      thinkingLevel: 'medium',
      harness: 'claude-code',
      createdAt: now,
      updatedAt: now,
    });
    store.createTask({
      id: 'task-1',
      sessionId: 'sess-1',
      clientId: 'desktop',
      kind: 'prompt',
      text: 'Stream long answer',
      status: 'running',
      error: null,
      createdAt: now,
      finishedAt: null,
    });
    store.appendEvent('sess-1', 'task-1', 'task.started', {
      id: 'task-1',
      sessionId: 'sess-1',
      clientId: 'desktop',
      kind: 'prompt',
      text: 'Stream long answer',
      status: 'running',
      error: null,
      createdAt: now,
      finishedAt: null,
    });
    store.appendEvent('sess-1', 'task-1', 'agent.message_start', {
      harness: 'claude-code',
      role: 'assistant',
      text: '',
    });
    for (let i = 0; i < 1100; i++) {
      store.appendEvent('sess-1', 'task-1', 'agent.message_update', {
        harness: 'claude-code',
        role: 'assistant',
        textDelta: `t${i} `,
      });
    }
    store.appendEvent('sess-1', 'task-1', 'agent.message_end', {
      harness: 'claude-code',
      role: 'assistant',
    });

    const cursor = store.latestEventId('sess-1');
    const projector = new ConversationProjector();
    let after = 0;
    while (after < cursor) {
      const batch = store.listConversationEvents('sess-1', after, cursor);
      for (const ev of batch.events) projector.apply(ev);
      after = batch.cursor;
    }
    const assistant = projector.view().entries.find(e => e.kind === 'assistant');
    assert.ok(assistant && assistant.kind === 'assistant');
    assert.ok(assistant.text.startsWith('t0 t1 '));
    assert.ok(assistant.text.endsWith('t1099 '));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Store.listConversationEvents preserves non-monotonic cumulative thinking alongside textDelta', () => {
  const dir = mkdtempSync(join(tmpdir(), 'echora-conv-thinking-reset-'));
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const now = '2026-12-02T10:00:00.000Z';
    store.createSession({
      id: 'sess-1',
      title: 'Thinking reset',
      kind: 'orchestrator',
      parentSessionId: null,
      cwd: '/workspace',
      sessionFile: null,
      model: null,
      modelOverride: null,
      thinkingLevel: 'medium',
      harness: 'codex',
      createdAt: now,
      updatedAt: now,
    });
    const task: TaskRecord = {
      id: 'task-1',
      sessionId: 'sess-1',
      clientId: 'desktop',
      kind: 'prompt',
      text: 'Think and answer',
      status: 'running',
      error: null,
      createdAt: now,
      finishedAt: null,
    };
    store.createTask(task);
    store.appendEvent('sess-1', 'task-1', 'task.started', task);
    store.appendEvent('sess-1', 'task-1', 'agent.message_start', {
      harness: 'codex',
      role: 'assistant',
      text: '',
      thinking: '',
    });
    const updates = [
      { harness: 'codex', role: 'assistant', textDelta: 'a', thinking: 'initial-long-thought' },
      { harness: 'codex', role: 'assistant', textDelta: 'b', thinking: 'initial-long-thought-expanded' },
      { harness: 'codex', role: 'assistant', textDelta: 'c' },
      { harness: 'codex', role: 'assistant', textDelta: 'd', thinking: 'reset' },
      { harness: 'codex', role: 'assistant', textDelta: 'e' },
    ];
    for (const payload of updates) {
      store.appendEvent('sess-1', 'task-1', 'agent.message_update', payload);
    }

    const cursor = store.latestEventId('sess-1');
    const directProjector = new ConversationProjector();
    for (const ev of store.listEvents('sess-1', 0, 500)) {
      directProjector.apply(ev);
    }
    const coalescedProjector = new ConversationProjector();
    let after = 0;
    while (after < cursor) {
      const batch = store.listConversationEvents('sess-1', after, cursor);
      for (const ev of batch.events) coalescedProjector.apply(ev);
      after = batch.cursor;
    }

    const directAssistant = directProjector.view().entries.find(e => e.kind === 'assistant');
    const coalescedAssistant = coalescedProjector.view().entries.find(e => e.kind === 'assistant');
    assert.ok(directAssistant && directAssistant.kind === 'assistant');
    assert.ok(coalescedAssistant && coalescedAssistant.kind === 'assistant');
    assert.equal(coalescedAssistant.text, directAssistant.text);
    assert.equal(coalescedAssistant.thinking, directAssistant.thinking);
    assert.equal(coalescedAssistant.text, 'abcde');
    assert.equal(coalescedAssistant.thinking, 'reset');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
