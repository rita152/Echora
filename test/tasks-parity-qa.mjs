import { _electron } from 'playwright';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve('.');
const temp = await mkdtemp(join(tmpdir(), 'echora-tasks-qa-'));
const dataDir = join(temp, 'data');
const agentDir = join(temp, 'agent');
const userDir = join(temp, 'user');
const shotDir = join(temp, 'shots');
await Promise.all([
  mkdir(dataDir, { recursive: true }),
  mkdir(agentDir, { recursive: true }),
  mkdir(userDir, { recursive: true }),
  mkdir(shotDir, { recursive: true }),
]);
await writeFile(join(agentDir, 'settings.json'), '{}');
const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => (
  value !== undefined && key !== 'ELECTRON_RUN_AS_NODE'
)));
const app = await _electron.launch({
  args: ['--force-device-scale-factor=1', root],
  env: { ...env, ECHORA_DATA_DIR: dataDir, ECHORA_AGENT_DIR: agentDir, ECHORA_USER_DATA_DIR: userDir },
});

try {
  const page = await app.firstWindow();
  page.on('pageerror', error => console.error('PAGE_ERROR', error.message));
  page.on('console', message => {
    if (message.type() === 'error') console.error('CONSOLE_ERROR', message.text());
  });
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setContentSize(1389, 900);
    window.setWindowButtonVisibility(false);
  });
  await page.waitForFunction(() => Boolean(window.echora));
  const project = root;
  const sidebar = {
    version: 1,
    projects: [{
      id: project,
      path: project,
      hasSources: true,
      additionalPaths: [],
      name: 'Echora QA',
      collapsed: false,
      marker: { icon: '', emoji: null, color: 0 },
    }],
    removedProjectIds: [],
    projectsCollapsed: false,
    recentCollapsed: false,
    recentDirectory: project,
    pinnedCollapsed: false,
    combined: false,
    manualSort: false,
    projectsHidden: false,
    threadOrder: [],
    projectOrder: [project],
    pinned: [],
    pinnedProjects: [],
    archived: [],
    assignments: {},
    sections: [],
    unread: [],
    activity: { showPriority: true, showPinned: false, showScheduled: false },
  };
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  const tasks = {
    version: 1,
    view: 'kanban',
    boardMode: 'attention',
    needsReview: false,
    revealReviewFold: false,
    doneExpanded: false,
    activeProjectId: null,
    draftOrderByProject: {},
    localTasks: [{
      id: 'qa-draft',
      title: 'QA draft task',
      notes: '',
      status: 'draft',
      projectId: project,
      priority: 'none',
      dueDate: null,
      sessionId: null,
      taskId: null,
      draftPrompt: 'QA draft task',
      attention: [],
      error: null,
      createdAt,
      updatedAt: createdAt,
      completedAt: null,
      goal: null,
    }],
    overrides: {},
    pinned: [],
  };
  await page.evaluate(({ sidebar, tasks, project }) => {
    localStorage.setItem('echora.sidebar.v1', JSON.stringify(sidebar));
    localStorage.setItem('echora.tasks.page.v1', JSON.stringify(tasks));
    localStorage.removeItem('echora.tasks.newTaskDraft.v1');
    localStorage.setItem('echora.theme', 'light');
    localStorage.setItem('echora.lastWorkingDirectory.v1', project);
    localStorage.setItem('echora.lastWorkingProject.v1', project);
  }, { sidebar, tasks, project });
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
  } catch {
    await page.waitForTimeout(500);
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  await page.waitForTimeout(3000);
  await page.getByRole('button', { name: '任务面板', exact: true }).click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(shotDir, 'tasks-board.png') });
  await page.locator('.tasks-new-button').waitFor();

  const draft = page.locator('[data-task-card-id="qa-draft"]');
  await draft.click({ button: 'right' });
  const draftMenu = await page.getByRole('menu').locator('[role="menuitem"]').allTextContents();
  if (JSON.stringify(draftMenu) !== JSON.stringify(['Copy Path', 'Send as goal', 'Delete draft'])) {
    throw new Error(`Unexpected draft menu: ${JSON.stringify(draftMenu)}`);
  }
  await page.keyboard.press('Escape');

  await page.locator('.tasks-new-button').click();
  const prompt = page.getByRole('textbox', { name: 'Task prompt' });
  await prompt.fill('Persist this task draft');
  await page.getByRole('button', { name: 'Choose the project for this task' }).click();
  await page.getByRole('textbox', { name: 'Search projects' }).fill('QA');
  if (await page.getByRole('menuitemradio', { name: /Echora QA/ }).count() !== 1) {
    throw new Error('Project search did not find the seeded project');
  }
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Task options' }).click();
  await page.getByRole('menuitem', { name: 'Mode' }).click();
  await page.getByRole('menuitemradio', { name: 'Worktree' }).click();

  await page.getByRole('button', { name: /Full access/ }).click();
  await page.screenshot({ path: join(shotDir, 'tasks-permission.png') });
  const permissions = await page.getByRole('menuitemradio').allTextContents();
  for (const label of ['Ask for approval', 'Approve for me', 'Full access']) {
    if (!permissions.some(text => text.includes(label))) throw new Error(`Missing permission ${label}`);
  }
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Choose model' }).click();
  const providers = await page.getByRole('menuitem').allTextContents();
  if (!providers.length) {
    if (!await page.getByText('No models available', { exact: true }).count()) {
      throw new Error('Empty model catalog is missing its status');
    }
  } else {
    await page.getByRole('menuitem').first().click();
    if (!await page.locator('.tasks-model-submenu [role="menuitemradio"]').count()) {
      throw new Error('Model submenu is empty');
    }
    await page.keyboard.press('Escape');
  }
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Change effort, context, and speed' }).click();
  await page.getByRole('switch', { name: 'Fast mode' }).click();
  if (await page.getByRole('switch', { name: 'Fast mode' }).getAttribute('aria-checked') !== 'true') {
    throw new Error('Fast mode did not toggle');
  }
  await page.keyboard.press('Escape');
  await page.screenshot({ path: join(shotDir, 'tasks-new.png') });

  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('.tasks-new-button').click();
  if (await page.getByRole('textbox', { name: 'Task prompt' }).inputValue() !== 'Persist this task draft') {
    throw new Error('New task draft did not survive close/reopen');
  }
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('radio', { name: 'List' }).click();
  await page.screenshot({ path: join(shotDir, 'tasks-list.png') });
  if (!await page.getByRole('heading', { name: 'To do' }).count()) {
    throw new Error('List view is missing the To do group');
  }
  await page.locator('.tasks-list-row').first().focus();
  await page.keyboard.press('F2');
  await page.getByRole('dialog', { name: 'Rename task' }).waitFor();
  if (await page.getByRole('textbox', { name: 'Task title' }).inputValue() !== 'QA draft task') {
    throw new Error('Rename dialog did not load the task title');
  }
  await page.keyboard.press('Escape');
  const quickAdd = page.getByRole('textbox', { name: 'Add a task' });
  await quickAdd.fill('Quick task from QA');
  await quickAdd.press('Tab');
  await page.locator('.tasks-detail-sheet').waitFor();
  if (!await page.locator('.tasks-detail-notes').evaluate(element => element === document.activeElement)) {
    throw new Error('Quick add Tab did not focus task notes');
  }
  await page.keyboard.press('Escape');
  if (!await page.locator('.tasks-detail-sheet').count()) {
    throw new Error('Escape closed the detail while editing notes');
  }
  await page.getByRole('button', { name: 'Close task details' }).click();
  await page.locator('.tasks-list-row').first().click();
  await page.locator('.tasks-detail-sheet').waitFor();
  await page.getByRole('button', { name: 'Close task details' }).click();
  await page.getByRole('radio', { name: 'Kanban' }).click();
  await page.locator('[data-task-card-id="qa-draft"]').click();
  await page.locator('.workspace .composer').waitFor({ timeout: 20_000 });
  console.log(JSON.stringify({
    draftMenu,
    permissions,
    providers,
    listGroups: await page.locator('.tasks-list-section > h2').allTextContents(),
  }));
} finally {
  await app.close();
}
