import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionRecord, TaskSummary } from '../src/domain.js';
import type { SidebarProject } from '../renderer/sidebar-state.js';
import {
  TASKS_PAGE_STORAGE_KEY,
  buildBoardCards,
  clearNewTaskDraft,
  defaultTasksPagePreferences,
  formatDueDate,
  formatTaskRelativeTime,
  loadTasksPagePreferences,
  readNewTaskDraft,
  saveTasksPagePreferences,
  saveNewTaskDraft,
  sortCardsForColumn,
  taskSummary,
} from '../renderer/tasks-state.js';

const project: SidebarProject = {
  id: '/tmp/Echora',
  path: '/tmp/Echora',
  hasSources: true,
  additionalPaths: [],
  name: 'Echora',
  collapsed: false,
  marker: { icon: '', emoji: null, color: 0 },
};

const session = (id: string, updatedAt: string): SessionRecord => ({
  id,
  title: `Session ${id}`,
  kind: 'orchestrator',
  parentSessionId: null,
  cwd: '/tmp/Echora',
  sessionFile: null,
  model: { provider: 'codex', modelId: 'gpt' },
  modelOverride: null,
  thinkingLevel: null,
  createdAt: updatedAt,
  updatedAt,
});

const task = (id: string, sessionId: string, status: TaskSummary['status'], createdAt: string): TaskSummary => ({
  id,
  sessionId,
  kind: 'prompt',
  status,
  error: null,
  createdAt,
  finishedAt: status === 'completed' ? createdAt : null,
  title: `Task ${id}`,
});

test('tasks page state persists board choices, local tasks, overrides, and draft order', () => {
  const preferences = {
    ...defaultTasksPagePreferences(),
    view: 'list' as const,
    boardMode: 'classic' as const,
    needsReview: true,
    activeProjectId: project.id,
    draftOrderByProject: { [project.id]: ['draft-2', 'draft-1'] },
    localTasks: [{
      id: 'draft-1',
      title: 'Local task',
      notes: 'Keep this note',
      status: 'draft' as const,
      projectId: project.id,
      priority: 'high' as const,
      dueDate: null,
      sessionId: null,
      taskId: null,
      draftPrompt: 'Local task',
      attention: [],
      error: null,
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
      completedAt: null,
      goal: null,
      mode: 'plan' as const,
      permission: 'workspace' as const,
      model: 'openai/gpt-6.1-sol',
      modelLabel: 'GPT-6.1 Sol',
      thinkingLevel: 'low',
      fastMode: true,
      branch: 'echora/task-test',
    }],
    overrides: {
      'session:a': { title: 'Renamed task', priority: 'urgent' as const },
    },
    pinned: ['session:a'],
  };
  const values = new Map<string, string>();
  saveTasksPagePreferences({ setItem: (key, value) => values.set(key, value) }, preferences);
  assert.equal(values.has(TASKS_PAGE_STORAGE_KEY), true);
  assert.deepEqual(loadTasksPagePreferences({ getItem: key => values.get(key) ?? null }), preferences);
});

test('runtime tasks map into columns and draft ordering is applied', () => {
  const preferences = {
    ...defaultTasksPagePreferences(),
    localTasks: [{
      id: 'draft-1',
      title: 'Draft one',
      notes: '',
      status: 'draft' as const,
      projectId: project.id,
      priority: 'none' as const,
      dueDate: null,
      sessionId: null,
      taskId: null,
      draftPrompt: 'Draft one',
      attention: [],
      error: null,
      createdAt: '2026-11-18T00:00:00.000Z',
      updatedAt: '2026-11-18T00:00:00.000Z',
      completedAt: null,
    }, {
      id: 'draft-2',
      title: 'Draft two',
      notes: '',
      status: 'draft' as const,
      projectId: project.id,
      priority: 'none' as const,
      dueDate: null,
      sessionId: null,
      taskId: null,
      draftPrompt: 'Draft two',
      attention: [],
      error: null,
      createdAt: '2026-11-19T00:00:00.000Z',
      updatedAt: '2026-11-19T00:00:00.000Z',
      completedAt: null,
      goal: null,
    }],
    draftOrderByProject: { [project.id]: ['draft-2', 'draft-1'] },
  };
  const cards = buildBoardCards({
    projects: [project],
    sessions: [session('a', '2026-11-20T00:00:00.000Z'), session('b', '2026-11-20T00:00:00.000Z')],
    tasks: [
      task('run', 'a', 'running', '2026-11-20T00:00:00.000Z'),
      task('stop', 'b', 'failed', '2026-11-20T00:00:00.000Z'),
    ],
    preferences,
  });
  const running = cards.find(card => card.sessionId === 'a');
  const failed = cards.find(card => card.sessionId === 'b');
  assert.equal(running?.status, 'inProgress');
  assert.equal(failed?.status, 'awaitingYou');
  assert.equal(running?.model, 'codex/gpt');
  assert.equal(running?.modelLabel, 'gpt');
  assert.deepEqual(sortCardsForColumn(cards, 'draft', preferences, project.id).map(card => card.id), [
    'draft-2',
    'draft-1',
  ]);
  assert.deepEqual(taskSummary(cards), { needsYou: 1, working: 1, toDo: 2, done: 0 });
});

test('a locally created task follows the runtime task lifecycle without duplicating its session', () => {
  const createdAt = '2026-11-20T00:00:00.000Z';
  const preferences = {
    ...defaultTasksPagePreferences(),
    localTasks: [{
      id: 'local-run',
      title: 'Local run',
      notes: '',
      status: 'inProgress' as const,
      projectId: project.id,
      priority: 'none' as const,
      dueDate: null,
      sessionId: 'c',
      taskId: 'runtime-c',
      draftPrompt: 'Local run',
      attention: [],
      error: null,
      createdAt,
      updatedAt: createdAt,
      completedAt: null,
      goal: null,
    }],
  };
  const cards = buildBoardCards({
    projects: [project],
    sessions: [session('c', createdAt)],
    tasks: [task('runtime-c', 'c', 'completed', createdAt)],
    preferences,
  });
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.id, 'local-run');
  assert.equal(cards[0]?.status, 'done');
  assert.equal(cards[0]?.taskStatus, 'completed');
  assert.equal(cards[0]?.completedAt, createdAt);
});

test('task-less chats stay off the board while hidden sessions remain suppressed', () => {
  const preferences = {
    ...defaultTasksPagePreferences(),
    hiddenSessionIds: ['hidden'],
  };
  const cards = buildBoardCards({
    projects: [project],
    sessions: [
      session('hidden', '2026-11-20T00:00:00.000Z'),
      session('visible', '2026-11-20T00:00:00.000Z'),
      session('ordinary-chat', '2026-11-20T00:00:00.000Z'),
    ],
    tasks: [
      task('hidden-task', 'hidden', 'running', '2026-11-20T00:00:00.000Z'),
      task('visible-task', 'visible', 'running', '2026-11-20T00:00:00.000Z'),
    ],
    preferences,
  });
  assert.deepEqual(cards.map(card => card.sessionId), ['visible']);
});

test('new task drafts round-trip prompt, attachments, model settings, and fast mode', () => {
  const values = new Map<string, string>();
  const draft = {
    projectId: project.id,
    prompt: 'Draft with @docs/review-tasks-parity.md',
    images: [{ name: 'screen.png', dataUrl: 'data:image/png;base64,abc' }],
    references: [{ path: 'docs/review-tasks-parity.md', content: '# Parity' }],
    sendAsDraft: true,
    sendAsGoal: false,
    environment: 'worktree' as const,
    permission: 'workspace' as const,
    model: 'anthropic/claude',
    modelLabel: 'Claude',
    effort: 'xhigh',
    fastMode: true,
  };
  saveNewTaskDraft({ setItem: (key, value) => values.set(key, value) }, draft);
  assert.deepEqual(readNewTaskDraft({ getItem: key => values.get(key) ?? null }, [project], null), draft);
  clearNewTaskDraft({ removeItem: key => { values.delete(key); } });
  assert.deepEqual(readNewTaskDraft({ getItem: key => values.get(key) ?? null }, [project], project.id), {
    projectId: project.id,
    prompt: '',
    images: [],
    references: [],
    sendAsDraft: false,
    sendAsGoal: false,
    environment: 'local',
    permission: 'full',
    model: null,
    modelLabel: null,
    effort: '',
    fastMode: false,
  });
});

test('relative and due dates use the task board wording', () => {
  assert.equal(formatTaskRelativeTime('2026-11-19T23:59:30.000Z', Date.parse('2026-11-20T00:00:00.000Z')), 'now');
  assert.equal(formatTaskRelativeTime('2026-11-19T23:30:00.000Z', Date.parse('2026-11-20T00:00:00.000Z')), '30m');
  assert.equal(formatTaskRelativeTime('2026-10-30T00:00:00.000Z', Date.parse('2026-11-20T00:00:00.000Z')), '3w');
  assert.equal(formatTaskRelativeTime('2026-10-23T00:00:00.000Z', Date.parse('2026-11-20T00:00:00.000Z')), '4w');
  assert.equal(formatTaskRelativeTime('2026-10-21T00:00:00.000Z', Date.parse('2026-11-20T00:00:00.000Z')), '1mo');
  const now = new Date(2026, 10, 20);
  assert.equal(formatDueDate('2026-11-20', now), 'Today');
  assert.equal(formatDueDate('2026-11-21', now), 'Tomorrow');
});
