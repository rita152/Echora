import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron, chromium, type Browser, type ElectronApplication, type Locator, type Page } from 'playwright';
import { expect } from '@playwright/test';
import type {} from '../desktop/contracts.js';
import type { SessionRecord, TaskRecord } from '../src/domain.js';
import { defaultSidebarPreferences, SIDEBAR_STORAGE_KEY } from '../renderer/sidebar-state.js';
import { modelConfiguration, startLocalModel } from '../test/fixtures/local-model.js';
import { cleanTemporaryDirectory } from './temporary-directory.js';

const output = resolve('artifacts/sidebar-actual');
const temporary = await realpath(await mkdtemp(join(tmpdir(), 'echora-sidebar-cdp-')));
cleanTemporaryDirectory(temporary);
const projectPath = join(temporary, 'Echora');
const emptyPath = join(temporary, 'Empty project');
const movedPath = join(temporary, 'Edited project');
const documentsPath = join(temporary, 'documents');
const multiPaths = [join(temporary, 'Source A'), join(temporary, 'Source B')];
const agentDir = join(temporary, 'agent');
const dataDir = join(temporary, 'server');
await mkdir(output, { recursive: true });
await mkdir(projectPath);
await mkdir(emptyPath);
await mkdir(movedPath);
await mkdir(documentsPath);
for (const path of multiPaths) await mkdir(path);
await mkdir(agentDir);
const model = await startLocalModel();
const run = promisify(execFile);
await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
  defaultProvider: 'echora-test', defaultModel: 'test', retry: { enabled: false }, compaction: { enabled: false },
}));
const socket = createServer();
await new Promise<void>((resolve, reject) => {
  socket.once('error', reject);
  socket.listen(0, '127.0.0.1', resolve);
});
const address = socket.address();
assert(address && typeof address !== 'string');
const endpoint = `http://127.0.0.1:${address.port}`;
await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));

interface CheckResult { name: string; status: 'passed' | 'failed'; durationMs: number; error?: string }
const report = {
  startedAt: new Date().toISOString(), completedAt: null as string | null,
  outcome: 'running' as 'running' | 'passed' | 'failed', failure: null as string | null,
  scope: 'Electron interaction checks over CDP against the listed GPUI source expectations; no native CDP or automatic native trace equivalence is claimed',
  reference: {
    project: '/Volumes/ExternalSSD/Echora', renderer: 'GPUI native', nativeControlledOverCdp: false,
    expectations: [
      { source: 'src/app/sidebar.rs::toggle_sidebar', behavior: 'Toggling hides and restores the sidebar without changing the selected chat or preferred width' },
      { source: 'src/app/sidebar.rs::sidebar_resize_handle; src/app.rs::SIDEBAR_MAX_WIDTH', behavior: 'Pointer dragging clamps sidebar width between 240 and 480 pixels at the standard viewport' },
      { source: 'src/components/sidebar.rs::header; src/components/sidebar.rs::footer', behavior: 'New conversation creates a draft; header and footer remain fixed while history scrolls; help has no destination' },
      { source: 'src/components/sidebar.rs::footer', behavior: 'The Electron footer exposes a direct Settings button using the shared gear icon and label' },
      { source: 'src/components/chat_search.rs::open; src/components/chat_search.rs::close', behavior: 'Search opens focused with a clean query; dismissal clears the query; choosing a result opens its chat' },
      { source: 'src/components/sidebar.rs::marquee_offset; src/components/sidebar.rs::start_marquee', behavior: 'Overflowing titles start scrolling after 350ms at a 28px/s base speed; short titles stay still; leaving resets the title; reduced motion suppresses scrolling' },
    ],
  },
  connection: { endpoint, transport: 'chromium.connectOverCDP', protocol: null as unknown },
  fixture: { temporary, projectPath, emptyPath, documentsPath, multiPaths, primarySessionIds: [] as string[] },
  checks: [] as CheckResult[], pageErrors: [] as string[], screenshots: [] as string[],
  hitTargets: [] as Array<{ source: string; x: number; y: number; target: string | null }>,
};
let desktop: ElectronApplication | null = null;
let browser: Browser | null = null;
let page!: Page;
let failed = false;

async function check(name: string, operation: () => Promise<void>) {
  const started = Date.now();
  try {
    await operation();
    report.checks.push({ name, status: 'passed', durationMs: Date.now() - started });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, status: 'failed', durationMs: Date.now() - started, error: String(error) });
    throw error;
  }
}

async function screenshot(name: string) {
  const file = join(output, `${name}.png`);
  await page.screenshot({ path: file, animations: 'disabled' });
  report.screenshots.push(file);
}

async function sessionIds(rows: Locator) {
  return rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-session-id')));
}

function recent(id: string) { return page.locator(`.recent-section [data-session-id="${id}"]`); }
function projectGroup() { return page.locator('.project-group').filter({ has: page.locator('.project-toggle', { hasText: 'Echora' }) }); }
function projectChat(id: string) { return projectGroup().locator(`[data-session-id="${id}"]`); }
async function createRecentChats(titles: string[], cwd = projectPath) {
  return page.evaluate(async ({ cwd, titles, storageKey, defaults }) => {
    const chats: SessionRecord[] = [];
    for (const title of titles) chats.push(await window.echora.request<SessionRecord>('POST', '/sessions', {
      cwd, title, model: { provider: 'echora-test', modelId: 'test' },
    }));
    const saved = localStorage.getItem(storageKey);
    const preferences = saved ? JSON.parse(saved) as typeof defaults : defaults;
    for (const chat of chats) preferences.assignments[chat.id] = null;
    localStorage.setItem(storageKey, JSON.stringify(preferences));
    return chats;
  }, { cwd, titles, storageKey: SIDEBAR_STORAGE_KEY, defaults: defaultSidebarPreferences() });
}
function namedProject(name: string) {
  return page.locator('.project-group').filter({ has: page.getByRole('button', { name, exact: true }) });
}
async function projectAction(name: string, action: string) {
  await page.mouse.move(900, 100);
  await expect(page.locator('.sidebar-hover-card')).toHaveCount(0);
  await namedProject(name).locator('.project-row').hover();
  await page.getByRole('button', { name: `${name}的项目操作`, exact: true }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}
async function dragBefore(source: Locator, target: Locator) {
  const sourceBox = await source.boundingBox();
  const targetBox = await target.boundingBox();
  assert(sourceBox && targetBox);
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 2, { steps: 20 });
  await page.mouse.up();
}
async function openOptions(source: '项目' | '聊天' = '聊天') {
  const trigger = page.getByRole('button', { name: `${source}侧边栏选项`, exact: true });
  await trigger.hover();
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
}
async function chooseOption(group: string, choice: string, source: '项目' | '聊天' = '聊天') {
  await openOptions(source);
  await page.getByRole('menuitem', { name: group, exact: true }).hover();
  await page.getByRole('menuitemradio', { name: choice, exact: true }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}
async function reload() {
  await page.reload();
  await expect(page.locator('.recent-section, .combined-section')).toBeVisible();
  await expect(page.locator('.global-error')).toHaveCount(0);
}

async function dragSidebar(pointerX: number, expectedWidth: number) {
  await page.mouse.move(900, 100);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => {
    const sidebar = document.querySelector('.sidebar')!.getBoundingClientRect();
    const handle = document.querySelector('.left-handle')!.getBoundingClientRect();
    return Math.abs(handle.x - sidebar.right) < 0.01;
  })).toBe(true);
  const handle = await page.locator('.left-handle').boundingBox();
  const sidebar = await page.locator('.sidebar').boundingBox();
  assert(handle && sidebar);
  const startX = Math.floor(sidebar.x + sidebar.width);
  const pointerOffset = sidebar.width - startX;
  await page.mouse.move(startX, 400);
  await page.mouse.down();
  await page.mouse.move(pointerX - pointerOffset, 400, { steps: 20 });
  await page.mouse.up();
  await expect.poll(async () => (await page.locator('.sidebar').boundingBox())!.width).toBe(expectedWidth);
}

try {
  const environment = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
    value === undefined || key === 'ELECTRON_RUN_AS_NODE' ? [] : [[key, value]]));
  desktop = await _electron.launch({
    args: [`--remote-debugging-port=${address.port}`, '--force-device-scale-factor=1', resolve('.')],
    env: { ...environment, ECHORA_DATA_DIR: dataDir, ECHORA_AGENT_DIR: agentDir,
      ECHORA_USER_DATA_DIR: join(temporary, 'desktop') },
  });
  await desktop.firstWindow();
  await desktop.evaluate(({ app, BrowserWindow }, documents) => {
    app.setPath('documents', documents);
    const owner = BrowserWindow.getAllWindows()[0]!;
    owner.setContentSize(1440, 900);
    if (process.platform === 'darwin') owner.setWindowButtonVisibility(false);
  }, documentsPath);
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0]!;
  page = context.pages().find(candidate => candidate.url().includes('dist-renderer'))!;
  assert(page, 'CDP did not expose the Electron renderer');
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('console', message => {
    if (/same key|unique.*key|duplicate key|Minified React error/i.test(message.text())) report.pageErrors.push(message.text());
  });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  const cdp = await context.newCDPSession(page);
  report.connection.protocol = await cdp.send('Browser.getVersion');
  await page.waitForFunction(() => typeof window.echora === 'object');
  await expect(page.getByRole('button', { name: '添加项目', exact: true })).toBeEnabled();
  await page.evaluate(() => localStorage.setItem('echora.theme', 'light'));
  const projectChats = await page.evaluate(async cwd => {
    const rows: SessionRecord[] = [];
    for (let index = 1; index <= 7; index++) rows.push(await window.echora.request<SessionRecord>('POST', '/sessions', {
      cwd, title: `Project chat ${index}`, model: { provider: 'echora-test', modelId: 'test' },
    }));
    for (const kind of ['side_chat', 'worker'] as const) await window.echora.request('POST', '/sessions', {
      cwd, title: `Excluded ${kind}`, kind, parentSessionId: rows[0]!.id,
      model: { provider: 'echora-test', modelId: 'test' },
    });
    return rows;
  }, projectPath);
  const primary = await createRecentChats(Array.from({ length: 7 }, (_, index) => `Sidebar chat ${index + 1}`));
  report.fixture.primarySessionIds = primary.map(session => session.id);
  await reload();

  await check('project and standalone chats sharing a directory appear in separate lists', async () => {
    await expect(projectGroup().locator('.session-item')).toHaveCount(5);
    await expect(page.locator('.recent-section .recent-item')).toHaveCount(7);
    for (const session of projectChats) await expect(recent(session.id)).toHaveCount(0);
    await expect(page.locator('.project-list')).not.toContainText('Excluded');
  });
  await check('adding an empty project creates no chat', async () => {
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '创建项目', exact: true });
    await dialog.getByLabel('项目名称', { exact: true }).fill('Empty project');
    await expect(dialog.getByLabel('项目目录', { exact: true })).toHaveCount(0);
    // Replace only the operating-system chooser; directory validation, IPC and the server stay real.
    await desktop!.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, emptyPath);
    await dialog.getByRole('button', { name: '添加', exact: true }).click();
    await expect(dialog.getByLabel('项目目录', { exact: true })).toHaveValue(emptyPath);
    await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
    await expect(page.locator('.project-toggle', { hasText: 'Empty project' })).toBeVisible();
    const sessions = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert.equal(sessions.length, 16);
  });
  await screenshot('cdp-populated-light');
  await check('sidebar list fills the space above the fixed footer', async () => {
    const footer = await page.locator('.sidebar-footer').boundingBox();
    const scroll = await page.locator('.project-list').boundingBox();
    assert(footer && scroll);
    assert.equal(footer.y, 854);
    assert.equal(footer.height, 46);
    assert.equal(scroll.y + scroll.height, footer.y);
  });
  await writeFile(join(output, 'cdp-layout.json'), `${JSON.stringify(await page.evaluate(() => {
    const selectors = ['.sidebar', '.project-list', '.project-section .project-heading', '.recent-section .project-heading',
      '.project-row', '.project-marker', '.project-name', '.session-item', '.session-item .session-title',
      '.recent-item', '.recent-item .session-title'];
    return selectors.map(selector => {
      const element = document.querySelector<HTMLElement>(selector)!;
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { selector, rect: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
        color: style.color, fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
        lineHeight: style.lineHeight, padding: style.padding, gap: style.gap };
    });
  }), null, 2)}\n`);

  await check('sidebar tooltips respect their hover delays, preserve focus and dismiss when their controls are activated', async () => {
    await page.mouse.move(900, 100);
    const input = page.getByLabel('消息输入', { exact: true });
    await input.focus();
    const tooltip = page.locator('.sidebar-tooltip');
    const bell = page.locator('.sidebar-brand button[aria-pressed]');
    await bell.hover();
    await page.waitForTimeout(100);
    assert.equal(await tooltip.count(), 0);
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('查看活动');
    await expect(tooltip.locator('kbd')).toHaveText('⌥⌘U');
    await expect(input).toBeFocused();
    await page.mouse.move(900, 100);
    await expect(tooltip).toHaveCount(0);
    await expect(input).toBeFocused();
    await bell.hover();
    await expect(tooltip).toBeVisible();
    await bell.click();
    await expect(page.getByLabel('活动视图', { exact: true })).toBeVisible();
    await expect(bell).toHaveAttribute('aria-pressed', 'true');
    await expect(tooltip).toHaveCount(0);
    await bell.click();
    await expect(page.getByLabel('活动视图', { exact: true })).toHaveCount(0);
    await expect(bell).toHaveAttribute('aria-pressed', 'false');
    await page.mouse.move(900, 100);
    await expect(tooltip).toHaveCount(0);
    const addProject = page.locator('[data-sidebar-tooltip-kind="project"][aria-label="添加项目"]');
    await addProject.hover();
    await page.waitForTimeout(100);
    assert.equal(await tooltip.count(), 0);
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText('添加新项目');
    await addProject.click();
    const dialog = page.getByRole('dialog', { name: '创建项目', exact: true });
    await expect(dialog).toBeVisible();
    await expect(tooltip).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.mouse.move(900, 100);
    await expect(tooltip).toHaveCount(0);
  });
  await check('project and thread hover cards follow their rows and remain open across the gap', async () => {
    const projectRow = projectGroup().locator('.project-row');
    await projectRow.hover();
    const card = page.locator('.project-hover-card');
    await expect(card).toBeVisible();
    const rowBox = await projectRow.boundingBox();
    const cardBox = await card.boundingBox();
    assert(rowBox && cardBox);
    assert.equal(cardBox.width, 320);
    assert.equal(cardBox.x, rowBox.x + rowBox.width + 3);
    assert.equal(cardBox.y, rowBox.y + 1);
    await card.hover();
    await page.waitForTimeout(120);
    await expect(card).toBeVisible();
    await screenshot('cdp-project-hover-light');
    await page.mouse.move(900, 100);
    await expect(card).toHaveCount(0);
    await projectGroup().locator('.session-item').first().hover();
    await expect(page.locator('.thread-hover-card')).toBeVisible();
    await page.locator('.thread-hover-card').hover();
    await page.waitForTimeout(120);
    await expect(page.locator('.thread-hover-card')).toBeVisible();
    await page.mouse.move(900, 100);
    await expect(page.locator('.thread-hover-card')).toHaveCount(0);
  });
  await check('short chat titles stay still after the marquee hover delay', async () => {
    const row = page.locator('.recent-section .recent-item').first();
    await row.hover();
    const title = row.locator('.session-title > span');
    const before = await title.boundingBox();
    assert(before);
    await page.waitForTimeout(900);
    const after = await title.boundingBox();
    assert(after);
    assert.equal(after.x, before.x);
    await page.mouse.move(900, 100);
  });

  await check('section collapse survives reload', async () => {
    for (const section of ['project-section', 'recent-section']) {
      const toggle = page.locator(`.${section} .section-toggle`).first();
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await reload();
      await expect(page.locator(`.${section} .section-toggle`).first()).toHaveAttribute('aria-expanded', 'false');
      await page.locator(`.${section} .section-toggle`).first().click();
    }
  });
  await check('project collapse and show more preserve the five-chat limit', async () => {
    await projectGroup().locator('.project-toggle').click();
    await expect(projectGroup().locator('.session-item')).toHaveCount(0);
    await reload();
    await expect(projectGroup().locator('.session-item')).toHaveCount(0);
    await projectGroup().locator('.project-toggle').click();
    await projectGroup().getByRole('button', { name: '展开显示', exact: true }).click();
    await expect(projectGroup().locator('.session-item')).toHaveCount(7);
    await projectGroup().getByRole('button', { name: '收起', exact: true }).click();
    await expect(projectGroup().locator('.session-item')).toHaveCount(5);
  });
  await check('section options use their full hit areas and Escape restores focus', async () => {
    for (const source of ['项目', '聊天']) {
      const trigger = page.getByRole('button', { name: `${source}侧边栏选项`, exact: true });
      await trigger.hover();
      const box = await trigger.boundingBox();
      assert(box);
      for (const x of [1, box.width / 2, box.width - 1]) for (const y of [1, box.height / 2, box.height - 1]) {
        report.hitTargets.push({ source, x: box.x + x, y: box.y + y,
          target: await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.outerHTML ?? null, { x: box.x + x, y: box.y + y }) });
        await page.mouse.click(box.x + x, box.y + y);
        await expect(trigger).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Escape');
        await expect(trigger).toHaveAttribute('aria-expanded', 'false');
        await expect(trigger).toBeFocused();
      }
    }
  });
  await check('project actions use the full hit area without collapsing the project', async () => {
    await projectGroup().locator('.project-row').hover();
    const trigger = page.getByRole('button', { name: 'Echora的项目操作', exact: true });
    await trigger.hover();
    const box = await trigger.boundingBox();
    assert(box);
    for (const x of [1, box.width / 2, box.width - 1]) for (const y of [1, box.height / 2, box.height - 1]) {
      await page.mouse.click(box.x + x, box.y + y);
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect(projectGroup().locator('.session-item')).toHaveCount(5);
      await page.keyboard.press('Escape');
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await expect(trigger).toBeFocused();
    }
  });
  await check('projects can be reordered by dragging and retain their order after reload', async () => {
    const groups = page.locator('.project-section .project-group');
    const before = await groups.evaluateAll(elements => elements.map(element => element.getAttribute('data-project-id')));
    await dragBefore(namedProject('Empty project').locator('.project-row'), projectGroup().locator('.project-row'));
    await expect.poll(() => groups.evaluateAll(elements => elements.map(element => element.getAttribute('data-project-id'))))
      .toEqual([emptyPath, projectPath]);
    await reload();
    await expect.poll(() => groups.evaluateAll(elements => elements.map(element => element.getAttribute('data-project-id'))))
      .toEqual([emptyPath, projectPath]);
    await dragBefore(projectGroup().locator('.project-row'), namedProject('Empty project').locator('.project-row'));
    await expect.poll(() => groups.evaluateAll(elements => elements.map(element => element.getAttribute('data-project-id')))).toEqual(before);
  });
  await check('pinning a project moves it into the fixed section and survives reload', async () => {
    await projectAction('Empty project', '固定');
    await expect(page.locator('.pinned-section').getByRole('button', { name: 'Empty project', exact: true })).toBeVisible();
    await expect(page.locator('.project-section').getByRole('button', { name: 'Empty project', exact: true })).toHaveCount(0);
    await reload();
    await expect(page.locator('.pinned-section').getByRole('button', { name: 'Empty project', exact: true })).toBeVisible();
    await projectAction('Empty project', '取消固定');
    await expect(page.locator('.project-section').getByRole('button', { name: 'Empty project', exact: true })).toBeVisible();
  });
  await check('project edits retain failed directory inputs and persist a valid new name and directory', async () => {
    await projectAction('Empty project', '编辑');
    const dialog = page.getByRole('dialog', { name: '编辑项目', exact: true });
    const missingPath = join(temporary, 'missing-project');
    await dialog.getByLabel('项目名称', { exact: true }).fill('Edited project');
    await dialog.getByLabel('项目目录', { exact: true }).fill(missingPath);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog.getByLabel('项目名称', { exact: true })).toHaveValue('Edited project');
    await expect(dialog.getByLabel('项目目录', { exact: true })).toHaveValue(missingPath);
    await dialog.getByLabel('项目目录', { exact: true }).fill(projectPath);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog.getByLabel('项目目录', { exact: true })).toHaveValue(projectPath);
    await dialog.getByLabel('项目目录', { exact: true }).fill(movedPath);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(namedProject('Edited project')).toHaveAttribute('data-project-id', movedPath);
    await reload();
    await expect(namedProject('Edited project')).toHaveAttribute('data-project-id', movedPath);
    await expect(page.locator('.global-error')).toHaveCount(0);
    await projectAction('Edited project', '编辑');
    await dialog.getByLabel('项目名称', { exact: true }).fill('Empty project');
    await dialog.getByLabel('项目目录', { exact: true }).fill(emptyPath);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(namedProject('Empty project')).toHaveAttribute('data-project-id', emptyPath);
  });
  await check('project markers support nested Escape, color selection, keyboard search and persistence', async () => {
    await projectAction('Empty project', '编辑');
    const dialog = page.getByRole('dialog', { name: '编辑项目', exact: true });
    await dialog.getByRole('button', { name: '更改项目标记', exact: true }).click();
    const picker = page.getByRole('dialog', { name: '项目标记', exact: true });
    await expect(picker).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '更改项目标记', exact: true }).click();
    await picker.getByRole('button', { name: '使用蓝色', exact: true }).click();
    await picker.getByLabel('搜索图标', { exact: true }).fill('terminal');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(picker).toHaveCount(0);
    await expect(dialog.getByLabel('项目名称', { exact: true })).toBeFocused();
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await reload();
    const marker = await page.evaluate(id => {
      const state = JSON.parse(localStorage.getItem('echora.sidebar.v1')!) as {
        projects: Array<{ id: string; marker: { icon: string; color: number; emoji: string | null } }>;
      };
      return state.projects.find(project => project.id === id)!.marker;
    }, emptyPath);
    assert.deepEqual(marker, { icon: 'terminal', emoji: null, color: 5 });
    const source = await namedProject('Empty project').locator('.project-marker .reference-icon').evaluate(element =>
      (element as HTMLElement).style.getPropertyValue('--icon-source'));
    assert(source.includes('project-marker-terminal.svg'));
  });
  await check('both section menus share grouping and persist it', async () => {
    await chooseOption('整理侧边栏', '合并显示', '项目');
    await expect(page.locator('.project-section')).toHaveCount(0);
    await expect(page.locator('.recent-section')).toHaveCount(0);
    await expect(page.locator('.combined-section .recent-item')).toHaveCount(14);
    await reload();
    await expect(page.locator('.project-section')).toHaveCount(0);
    await chooseOption('整理侧边栏', '分项目显示');
    await expect(page.locator('.project-section')).toBeVisible();
  });
  await check('recent options hide and restore the projects section', async () => {
    await openOptions();
    await page.getByRole('menuitemcheckbox', { name: '项目', exact: true }).click();
    await expect(page.locator('.project-section')).toHaveCount(0);
    await reload();
    await expect(page.locator('.project-section')).toHaveCount(0);
    await openOptions();
    await page.getByRole('menuitemcheckbox', { name: '项目', exact: true }).click();
    await expect(page.locator('.project-section')).toBeVisible();
  });
  await check('keyboard opens the sorting submenu and selects manual order', async () => {
    const trigger = page.getByRole('button', { name: '聊天侧边栏选项', exact: true });
    await trigger.focus();
    for (const key of ['Enter', 'ArrowDown', 'ArrowRight', 'ArrowDown', 'Enter']) await page.keyboard.press(key);
    await openOptions();
    await page.getByRole('menuitem', { name: '聊天排序方式', exact: true }).hover();
    await expect(page.getByRole('menuitemradio', { name: '手动排序', exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
  });
  await check('manual drag order survives reload', async () => {
    const rows = page.locator('.recent-section .recent-item');
    const before = await sessionIds(rows);
    const source = await rows.last().boundingBox();
    const target = await rows.first().boundingBox();
    assert(source && target);
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + 2, { steps: 20 });
    await page.mouse.up();
    const expected = [before.at(-1), ...before.slice(0, -1)];
    await expect.poll(() => sessionIds(rows)).toEqual(expected);
    await reload();
    await expect.poll(() => sessionIds(page.locator('.recent-section .recent-item'))).toEqual(expected);
    await chooseOption('聊天排序方式', '最近更新');
  });
  await check('double-click opens rename and saves the real session title', async () => {
    const session = primary[2]!;
    await recent(session.id).locator('.session-open').dblclick();
    const dialog = page.getByRole('dialog', { name: '重命名聊天', exact: true });
    await dialog.getByLabel('聊天名称', { exact: true }).fill('Renamed through CDP');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(recent(session.id)).toContainText('Renamed through CDP');
    const saved = await page.evaluate(id => window.echora.request<{ session: SessionRecord }>('GET', `/sessions/${id}`), session.id);
    assert.equal(saved.session.title, 'Renamed through CDP');
  });
  await check('rename cancellation preserves the title and Tab stays inside the dialog', async () => {
    const target = primary[2]!;
    await recent(target.id).locator('.session-open').dblclick();
    const dialog = page.getByRole('dialog', { name: '重命名聊天', exact: true });
    await dialog.getByLabel('聊天名称', { exact: true }).fill('Cancelled name');
    const controls = await dialog.locator('button:not(:disabled), input:not(:disabled)').count();
    for (const key of ['Tab', 'Shift+Tab']) for (let index = 0; index < controls + 2; index++) {
      await page.keyboard.press(key);
      assert(await dialog.evaluate(element => element.contains(document.activeElement)));
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(recent(target.id)).toContainText('Renamed through CDP');
    await recent(target.id).locator('.session-open').dblclick();
    await dialog.getByLabel('聊天名称', { exact: true }).fill('Cancelled by button');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const saved = await page.evaluate(id => window.echora.request<{ session: SessionRecord }>('GET', `/sessions/${id}`), target.id);
    assert.equal(saved.session.title, 'Renamed through CDP');
  });

  await check('hover pin leaves the selected chat unchanged and persists after reload', async () => {
    const selectedId = primary[2]!.id;
    const target = primary[0]!;
    await recent(target.id).hover();
    await recent(target.id).getByRole('button', { name: `置顶 ${target.title}`, exact: true }).click();
    await expect(page.locator(`.recent-section [data-session-id="${target.id}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-session-id="${selectedId}"].active`).first()).toBeVisible();
    await reload();
    await expect(page.locator(`.recent-section [data-session-id="${target.id}"]`)).toHaveCount(0);
    const pinned = page.locator(`[data-session-id="${target.id}"]`).first();
    await pinned.locator('.session-open').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click();
    await expect(recent(target.id)).toBeVisible();
  });
  await check('a background chat clears its running indicator after its task completes', async () => {
    const target = primary[0]!;
    let releaseReply!: () => void;
    const waitBeforeReply = new Promise<void>(resolve => { releaseReply = resolve; });
    const requestCount = model.requests.length;
    model.enqueue({ type: 'text', text: 'Background chat completed.', waitBeforeReply });
    await recent(target.id).locator('.session-open').click();
    await page.getByLabel('消息输入', { exact: true }).fill('Finish after I switch chats');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await model.waitForRequests(requestCount + 1);
    await expect(recent(target.id).locator('.session-status')).toHaveAttribute('aria-label', '正在运行');
    await recent(primary[2]!.id).locator('.session-open').click();
    releaseReply();
    await expect(recent(target.id).locator('.session-status')).not.toHaveAttribute('aria-label', '正在运行', { timeout: 10_000 });
    await expect(recent(target.id).locator('.sidebar-unread-dot')).toBeVisible();
    await recent(target.id).locator('.session-open').click();
    await expect(recent(target.id).locator('.sidebar-unread-dot')).toHaveCount(0);
    await recent(primary[2]!.id).locator('.session-open').click();
  });
  await check('a successful reply clears the sidebar error from an older failed task while retaining the real error in chat history', async () => {
    const target = primary[0]!;
    const failureMessage = 'Sidebar recovery acceptance provider failure';
    const recoveryMessage = 'Sidebar recovery acceptance succeeded.';
    const before = await page.evaluate(id => window.echora.request<TaskRecord[]>('GET', `/sessions/${id}/tasks`), target.id);
    const previousIds = before.map(task => task.id);
    const requestCount = model.requests.length;
    model.enqueue({ type: 'error', message: failureMessage });
    await recent(target.id).locator('.session-open').click();
    await page.getByLabel('消息输入', { exact: true }).fill('Show the intentional provider failure');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await model.waitForRequests(requestCount + 1);
    await expect.poll(() => page.evaluate(({ id, previousIds }) => window.echora.request<TaskRecord[]>('GET', `/sessions/${id}/tasks`)
      .then(tasks => tasks.find(task => !previousIds.includes(task.id))?.status), { id: target.id, previousIds })).toBe('failed');
    await page.mouse.move(900, 100);
    await expect(recent(target.id).locator('.session-status')).toHaveAttribute('aria-label', '聊天发生错误');
    await expect(recent(target.id).locator('.session-status [style*="conversation-error.svg"]')).toBeVisible();
    await expect(page.getByLabel('主会话消息')).toContainText(failureMessage);
    const failedTasks = await page.evaluate(id => window.echora.request<TaskRecord[]>('GET', `/sessions/${id}/tasks`), target.id);
    const failedIds = failedTasks.map(task => task.id);
    model.enqueue({ type: 'text', text: recoveryMessage });
    await page.getByLabel('消息输入', { exact: true }).fill('Recover with a successful reply');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await model.waitForRequests(requestCount + 2);
    await expect.poll(() => page.evaluate(({ id, failedIds }) => window.echora.request<TaskRecord[]>('GET', `/sessions/${id}/tasks`)
      .then(tasks => tasks.find(task => !failedIds.includes(task.id))?.status), { id: target.id, failedIds })).toBe('completed');
    await expect(page.getByLabel('主会话消息')).toContainText(recoveryMessage);
    await expect(recent(target.id).locator('.session-status')).not.toHaveAttribute('aria-label', '聊天发生错误');
    await expect(recent(target.id).locator('.session-status [style*="conversation-error.svg"]')).toHaveCount(0);
    await expect(page.getByLabel('主会话消息')).toContainText(failureMessage);
    const recoveredTasks = await page.evaluate(id => window.echora.request<TaskRecord[]>('GET', `/sessions/${id}/tasks`), target.id);
    assert(recoveredTasks.some(task => task.status === 'failed' && task.error?.includes(failureMessage)));
    await recent(primary[2]!.id).locator('.session-open').click();
    await expect(recent(primary[2]!.id).locator('.session-open')).toHaveAttribute('aria-current', 'page');
  });
  await check('right-click moves sidebar membership without changing the runtime directory', async () => {
    const target = primary[1]!;
    await recent(target.id).locator('.session-open').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至“Empty project”', exact: true }).click();
    const emptyGroup = page.locator('.project-group').filter({ has: page.locator('.project-toggle', { hasText: 'Empty project' }) });
    const moved = emptyGroup.locator(`[data-session-id="${target.id}"]`);
    await expect(moved).toBeVisible();
    await expect(projectGroup().locator(`[data-session-id="${target.id}"]`)).toHaveCount(0);
    await expect(recent(target.id)).toHaveCount(0);
    await reload();
    await expect(moved).toBeVisible();
    const saved = await page.evaluate(id => window.echora.request<{ session: SessionRecord }>('GET', `/sessions/${id}`), target.id);
    assert.equal(saved.session.cwd, projectPath);
    await moved.locator('.session-open').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至“无项目”', exact: true }).click();
    await expect(moved).toHaveCount(0);
    await expect(recent(target.id)).toBeVisible();
  });
  await check('hover archive does not select the row, retains the server session, and persists', async () => {
    const target = primary[3]!;
    await recent(primary[2]!.id).locator('.session-open').click();
    await recent(target.id).hover();
    await recent(target.id).getByRole('button', { name: `归档 ${target.title}`, exact: true }).click();
    await expect(page.locator(`[data-session-id="${target.id}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-session-id="${primary[2]!.id}"].active`).first()).toBeVisible();
    await reload();
    await expect(page.locator(`[data-session-id="${target.id}"]`)).toHaveCount(0);
    const sessions = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert(sessions.some(session => session.id === target.id));
  });
  await check('archived chats open in the sidebar subpage and can be restored without selecting them', async () => {
    const target = primary[3]!;
    await page.locator('.sidebar-footer .settings-button').click();
    await page.getByRole('button', { name: '管理已归档聊天', exact: true }).click();
    const archived = page.getByRole('region', { name: '已归档聊天', exact: true });
    await expect(archived).toBeVisible();
    await expect(page.getByRole('dialog', { name: '已归档聊天', exact: true })).toHaveCount(0);
    await expect(page.locator('.sidebar-brand')).toBeHidden();
    await expect(page.locator('.sidebar-footer')).toBeHidden();
    const row = archived.locator(`[data-session-id="${target.id}"]`);
    await row.hover();
    await row.getByRole('button', { name: `取消归档 ${target.title}`, exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(page.locator('.chat-header')).toContainText('Renamed through CDP');
    await page.getByRole('button', { name: '返回侧边栏', exact: true }).click();
    await expect(page.locator('.sidebar-brand')).toBeVisible();
    await expect(page.locator('.sidebar-footer')).toBeVisible();
    await expect(recent(target.id)).toBeVisible();
    await recent(target.id).hover();
    await recent(target.id).getByRole('button', { name: `归档 ${target.title}`, exact: true }).click();
    await expect(recent(target.id)).toHaveCount(0);
  });

  await check('project new chat selects its draft without creating a session', async () => {
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await projectGroup().locator('.project-row').hover();
    await page.getByRole('button', { name: '在 Echora 中开始新聊天', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    await expect(page.locator('.home-page')).toContainText('Echora');
    const after = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert.equal(after.length, before.length);
    model.enqueue({ type: 'text', text: 'Project draft confirmed.' });
    await page.getByLabel('消息输入', { exact: true }).fill('Project draft through CDP');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByLabel('主会话消息')).toContainText('Project draft confirmed.');
    const created = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert.equal(created.find(session => !before.some(old => old.id === session.id))!.cwd, projectPath);
  });
  await check('new chat shortcuts retain the current project after a send and after reload', async () => {
    await page.keyboard.press('Meta+n');
    await expect(page.locator('.home-page')).toContainText('Echora');
    await reload();
    await page.keyboard.press('Meta+n');
    await expect(page.locator('.home-page')).toContainText('Echora');
  });
  await check('recent new chat starts a projectless draft and creates only on send', async () => {
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await page.locator('.recent-section .project-heading').hover();
    await page.locator('.recent-section').getByRole('button', { name: '新聊天', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    const after = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert.equal(after.length, before.length);
    model.enqueue({ type: 'text', text: 'Projectless draft confirmed.' });
    await page.getByLabel('消息输入', { exact: true }).fill('Projectless draft through CDP');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByLabel('主会话消息')).toContainText('Projectless draft confirmed.');
    const created = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    const info = await page.evaluate(() => window.echora.bootstrap());
    assert.equal(created.find(session => !before.some(old => old.id === session.id))!.cwd, info.homeDirectory);
  });
  await check('removing a project keeps its chats in recents and persists without recreating the project', async () => {
    const target = primary[1]!;
    await recent(target.id).locator('.session-open').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至“Empty project”', exact: true }).click();
    await namedProject('Empty project').locator('.project-row').hover();
    await page.getByRole('button', { name: '在 Empty project 中开始新聊天', exact: true }).click();
    await expect(page.locator('.home-page')).toContainText('Empty project');
    await page.locator('.project-group').filter({ has: page.getByRole('button', { name: 'Empty project', exact: true }) }).locator('.project-row').hover();
    await page.getByRole('button', { name: 'Empty project的项目操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '移除项目', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '移除 Empty project？', exact: true });
    await dialog.getByRole('button', { name: '移除项目', exact: true }).click();
    await expect(page.locator('.project-toggle', { hasText: 'Empty project' })).toHaveCount(0);
    await expect(recent(target.id)).toBeVisible();
    await expect(page.locator('.home-page')).not.toContainText('Empty project');
    await reload();
    await expect(page.locator('.project-toggle', { hasText: 'Empty project' })).toHaveCount(0);
    await expect(recent(target.id)).toBeVisible();
    await expect(projectGroup().locator(`[data-session-id="${target.id}"]`)).toHaveCount(0);
  });
  await check('archiving a project archives its assigned chats and persists without deleting server history', async () => {
    const assigned = await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('echora.sidebar.v1')!) as { assignments: Record<string, string | null> };
      return state.assignments;
    });
    const projectSessionIds = Object.entries(assigned).filter(([, id]) => id === projectPath).map(([id]) => id);
    assert(projectSessionIds.length > 0);
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await projectGroup().locator('.project-row').hover();
    await page.getByRole('button', { name: 'Echora的项目操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '归档项目聊天', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `归档 ${projectSessionIds.length} 个聊天？`, exact: true });
    await dialog.getByRole('button', { name: '全部归档', exact: true }).click();
    await expect(projectGroup().locator('.session-item')).toHaveCount(0);
    for (const id of projectSessionIds) await expect(recent(id)).toHaveCount(0);
    await reload();
    await expect(projectGroup().locator('.session-item')).toHaveCount(0);
    for (const id of projectSessionIds) await expect(recent(id)).toHaveCount(0);
    const after = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert.deepEqual(after.map(session => session.id).sort(), before.map(session => session.id).sort());
  });
  await check('long histories scroll inside the sidebar and load recent chats beyond the first twenty', async () => {
    await createRecentChats(Array.from({ length: 25 }, (_, index) => `Pagination chat ${index + 1}`));
    await reload();
    await expect(page.locator('.recent-section .recent-item')).toHaveCount(20);
    const history = page.locator('.project-list');
    await expect.poll(() => history.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await history.hover();
    await page.mouse.wheel(0, 5000);
    await expect.poll(() => page.locator('.recent-section .recent-item').count()).toBeGreaterThan(20);
    await expect.poll(() => history.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const footer = await page.locator('.sidebar-footer').boundingBox();
    assert(footer);
    assert.equal(footer.y, 854);
    await screenshot('cdp-long-history-light');
  });
  await check('the scrolled header rule appears without shifting list content and disappears at the top', async () => {
    const history = page.locator('.project-list');
    await history.hover();
    await page.mouse.wheel(0, -5000);
    await expect.poll(() => history.evaluate(element => element.scrollTop)).toBe(0);
    await expect(history).not.toHaveClass(/scrolled/);
    const offset = () => history.evaluate(element => element.querySelector('.main-nav')!.getBoundingClientRect().top + element.scrollTop);
    const before = await offset();
    await page.mouse.wheel(0, 40);
    await expect(history).toHaveClass(/scrolled/);
    assert.equal(await offset(), before);
    const rule = await page.locator('.sidebar').evaluate(element => {
      const style = getComputedStyle(element, '::after');
      return { content: style.content, height: style.height, position: style.position, top: style.top };
    });
    assert.equal(rule.content, '""');
    assert.equal(rule.height, '1px');
    assert.equal(rule.position, 'absolute');
    assert.equal(rule.top, '120px');
    await page.mouse.wheel(0, -5000);
    await expect.poll(() => history.evaluate(element => element.scrollTop)).toBe(0);
    await expect(history).not.toHaveClass(/scrolled/);
    assert.equal(await page.locator('.sidebar').evaluate(element => getComputedStyle(element, '::after').content), 'none');
    const footer = await page.locator('.sidebar-footer').boundingBox();
    assert(footer);
    assert.equal(footer.y, 854);
  });
  await check('hover cards stay inside a small window at minimum and maximum sidebar widths', async () => {
    await desktop!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(980, 680));
    await page.waitForFunction(() => innerWidth === 980 && innerHeight === 680);
    for (const width of [480, 240]) {
      await page.mouse.move(900, 100);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await dragSidebar(width, width);
      await page.locator('.project-list').hover();
      await page.mouse.wheel(0, 5000);
      await expect.poll(() => page.locator('.project-list').evaluate(element =>
        element.scrollTop + element.clientHeight >= element.scrollHeight - 1)).toBe(true);
      const project = projectGroup().locator('.project-row');
      await project.scrollIntoViewIfNeeded();
      await project.hover();
      const card = page.locator('.project-hover-card');
      await expect(card).toBeVisible();
      const bounds = await card.boundingBox();
      assert(bounds);
      assert(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 980 && bounds.y + bounds.height <= 680);
      await screenshot(`cdp-small-window-sidebar-${width}`);
    }
    await desktop!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1440, 900));
    await page.waitForFunction(() => innerWidth === 1440 && innerHeight === 900);
    await page.mouse.move(900, 100);
  });
  await check('creating a project without sources initializes a real Git repository under the isolated documents directory', async () => {
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '创建项目', exact: true });
    await dialog.getByLabel('项目名称', { exact: true }).fill('Generated project');
    await expect(dialog.getByLabel('项目目录', { exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const path = join(documentsPath, 'Echora', 'Generated project');
    await expect(namedProject('Generated project')).toHaveAttribute('data-project-id', path);
    assert.equal((await run('git', ['-C', path, 'rev-parse', '--is-inside-work-tree'])).stdout.trim(), 'true');
    const after = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert.equal(after.length, before.length);
    await reload();
    await expect(namedProject('Generated project')).toHaveAttribute('data-project-id', path);
  });
  await check('multiple chosen source folders are deduplicated and persist after reload', async () => {
    await page.getByRole('button', { name: '添加项目', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '创建项目', exact: true });
    await dialog.getByLabel('项目名称', { exact: true }).fill('Multi-source project');
    await desktop!.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
    }, multiPaths);
    await dialog.getByRole('button', { name: '添加', exact: true }).click();
    await expect(dialog.locator('.project-source-row')).toHaveCount(2);
    await dialog.getByRole('button', { name: '添加文件夹', exact: true }).click();
    await expect(dialog.locator('.project-source-row')).toHaveCount(2);
    await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await reload();
    const project = await page.evaluate(id => {
      const state = JSON.parse(localStorage.getItem('echora.sidebar.v1')!) as {
        projects: Array<{ id: string; hasSources: boolean; additionalPaths: string[] }>;
      };
      return state.projects.find(project => project.id === id)!;
    }, multiPaths[0]!);
    assert.equal(project.hasSources, true);
    assert.deepEqual(project.additionalPaths, [multiPaths[1]]);
    await projectAction('Multi-source project', '编辑');
    const edit = page.getByRole('dialog', { name: '编辑项目', exact: true });
    await expect(edit.locator('.project-source-row')).toHaveCount(2);
    await expect(edit.getByLabel('项目目录', { exact: true })).toHaveValue(multiPaths[0]!);
    await expect(edit.getByLabel('源文件夹路径 2', { exact: true })).toHaveValue(multiPaths[1]!);
    await edit.getByRole('button', { name: '取消', exact: true }).click();
  });
  await check('clearing every source removes source actions and starts new chats in the home directory', async () => {
    await projectAction('Multi-source project', '编辑');
    const dialog = page.getByRole('dialog', { name: '编辑项目', exact: true });
    await dialog.getByRole('button', { name: '移除文件夹', exact: true }).first().click();
    await dialog.getByRole('button', { name: '移除文件夹', exact: true }).first().click();
    await expect(dialog.getByRole('button', { name: '选择源文件夹', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await reload();
    const project = await page.evaluate(id => {
      const state = JSON.parse(localStorage.getItem('echora.sidebar.v1')!) as {
        projects: Array<{ id: string; hasSources: boolean; additionalPaths: string[] }>;
      };
      return state.projects.find(project => project.id === id)!;
    }, multiPaths[0]!);
    assert.equal(project.hasSources, false);
    assert.deepEqual(project.additionalPaths, []);
    await namedProject('Multi-source project').locator('.project-row').hover();
    const card = page.locator('.project-hover-card');
    await expect(card).toBeVisible();
    for (const path of multiPaths) await expect(card).not.toContainText(path);
    await page.getByRole('button', { name: 'Multi-source project的项目操作', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '在 Finder 中显示', exact: true })).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    await namedProject('Multi-source project').locator('.project-row').hover();
    await page.getByRole('button', { name: '在 Multi-source project 中开始新聊天', exact: true }).click();
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    model.enqueue({ type: 'text', text: 'Source-free project confirmed.' });
    await page.getByLabel('消息输入', { exact: true }).fill('A chat after removing every project source');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByLabel('主会话消息')).toContainText('Source-free project confirmed.');
    const after = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    const created = after.find(session => !before.some(old => old.id === session.id))!;
    assert.equal(created.cwd, (await page.evaluate(() => window.echora.bootstrap())).homeDirectory);
    const assignment = await page.evaluate(id => {
      const state = JSON.parse(localStorage.getItem('echora.sidebar.v1')!) as { assignments: Record<string, string | null> };
      return state.assignments[id];
    }, created.id);
    assert.equal(assignment, multiPaths[0]);
    await screenshot('cdp-project-without-sources');
  });
  await check('the top navigation changes pages and new conversation returns to a draft without creating a chat', async () => {
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await page.getByRole('button', { name: '任务面板', exact: true }).click();
    await expect(page.getByRole('heading', { name: '任务面板', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '任务面板', exact: true })).toHaveClass(/active/);
    await page.getByRole('button', { name: 'Custom', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Custom', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Custom', exact: true })).toHaveClass(/active/);
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    assert.deepEqual((await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).map(session => session.id),
      before.map(session => session.id));
  });
  await check('Back and Forward restore a project draft and the selected conversation without creating chats', async () => {
    const [conversation] = await createRecentChats(['Navigation acceptance conversation'], multiPaths[0]!);
    await reload();
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await projectGroup().locator('.project-row').hover();
    await page.getByRole('button', { name: '在 Echora 中开始新聊天', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    await expect(page.getByRole('button', { name: '选择项目目录', exact: true })).toHaveText('Echora');
    await expect(projectGroup().locator('.project-row')).toHaveClass(/active/);
    await expect(page.getByRole('button', { name: '前进', exact: true })).toBeDisabled();
    await page.getByLabel('消息输入', { exact: true }).fill('Keep the project draft across navigation');
    await recent(conversation.id).locator('.session-open').click();
    await expect(page.locator('.chat-header')).toContainText(conversation.title);
    await expect(recent(conversation.id).locator('.session-open')).toHaveAttribute('aria-current', 'page');
    const back = page.getByRole('button', { name: '返回', exact: true });
    const forward = page.getByRole('button', { name: '前进', exact: true });
    await expect(back).toBeEnabled();
    await back.click();
    await expect(page.locator('.home-page')).toBeVisible();
    await expect(page.getByRole('button', { name: '选择项目目录', exact: true })).toHaveText('Echora');
    await expect(projectGroup().locator('.project-row')).toHaveClass(/active/);
    await expect(page.getByLabel('消息输入', { exact: true })).toHaveValue('Keep the project draft across navigation');
    await expect(page.locator('.sidebar [aria-current="page"]')).toHaveCount(0);
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(page.locator('.chat-header')).toContainText(conversation.title);
    await expect(recent(conversation.id).locator('.session-open')).toHaveAttribute('aria-current', 'page');
    await expect(forward).toBeDisabled();
    assert.deepEqual((await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).map(session => session.id),
      before.map(session => session.id));
  });
  await check('page history returns from Custom through tasks to the original project draft and supports Forward', async () => {
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await projectGroup().locator('.project-row').hover();
    await page.getByRole('button', { name: '在 Echora 中开始新聊天', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    await expect(page.getByRole('button', { name: '选择项目目录', exact: true })).toHaveText('Echora');
    await page.getByRole('button', { name: '任务面板', exact: true }).click();
    await expect(page.getByRole('heading', { name: '任务面板', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Custom', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Custom', exact: true })).toBeVisible();
    const back = page.getByRole('button', { name: '返回', exact: true });
    const forward = page.getByRole('button', { name: '前进', exact: true });
    await expect(forward).toBeDisabled();
    await back.click();
    await expect(page.getByRole('heading', { name: '任务面板', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '任务面板', exact: true })).toHaveClass(/active/);
    await back.click();
    await expect(page.locator('.home-page')).toBeVisible();
    await expect(page.getByRole('button', { name: '选择项目目录', exact: true })).toHaveText('Echora');
    await expect(projectGroup().locator('.project-row')).toHaveClass(/active/);
    await expect(page.locator('.sidebar [aria-current="page"]')).toHaveCount(0);
    await forward.click();
    await expect(page.getByRole('heading', { name: '任务面板', exact: true })).toBeVisible();
    await forward.click();
    await expect(page.getByRole('heading', { name: 'Custom', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Custom', exact: true })).toHaveClass(/active/);
    await expect(forward).toBeDisabled();
    await back.click();
    await expect(page.getByRole('heading', { name: '任务面板', exact: true })).toBeVisible();
    await back.click();
    await expect(page.locator('.home-page')).toBeVisible();
    assert.deepEqual((await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).map(session => session.id),
      before.map(session => session.id));
  });
  await check('pull requests navigation opens a real project-backed code review page and returns through history', async () => {
    const sessionsBefore = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await page.getByRole('button', { name: '拉取请求', exact: true }).click();
    await expect(page.getByRole('button', { name: '拉取请求', exact: true })).toHaveClass(/active/);
    await expect(page.getByRole('heading', { name: 'Code review', exact: true })).toBeVisible();
    await page.getByLabel('Projects', { exact: true }).selectOption(projectPath);
    await expect(page.locator('#pull-requests-page [role="status"]')).toHaveCount(0);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page.locator('#pull-requests-page')).toHaveCount(0);
    assert.deepEqual((await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).map(session => session.id),
      sessionsBefore.map(session => session.id));
  });
  await check('real pointer resizing clamps both ends and sidebar toggling preserves its width and selection', async () => {
    await dragSidebar(120, 240);
    await dragSidebar(720, 480);
    await dragSidebar(360, 360);
    const selected = await page.locator('.sidebar [aria-current="page"]').allTextContents();
    const state = await page.evaluate(() => localStorage.getItem('echora.sidebar.v1'));
    await page.getByRole('button', { name: '切换侧边栏', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '主导航', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '切换侧边栏', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '主导航', exact: true })).toBeVisible();
    await expect.poll(async () => (await page.locator('.sidebar').boundingBox())!.width).toBe(360);
    assert.equal(await page.evaluate(() => localStorage.getItem('echora.sidebar.v1')), state);
    assert.deepEqual(await page.locator('.sidebar [aria-current="page"]').allTextContents(), selected);
    await dragSidebar(240, 240);
  });
  await check('long titles wait before scrolling, reset on pointer leave and respect reduced motion', async () => {
    const longTitle = 'Long sidebar title checks the complete overflow scrolling behavior '.repeat(3);
    const [session] = await createRecentChats([longTitle], multiPaths[0]!);
    await reload();
    const row = recent(session.id);
    await row.scrollIntoViewIfNeeded();
    const title = row.locator('.session-title > span');
    await page.mouse.move(900, 100);
    const initial = await title.boundingBox();
    assert(initial);
    await row.hover();
    await page.waitForTimeout(100);
    assert.equal((await title.boundingBox())!.x, initial.x);
    await expect.poll(async () => (await title.boundingBox())!.x, { timeout: 3000 }).toBeLessThan(initial.x - 1);
    await page.mouse.move(900, 100);
    await expect.poll(async () => (await title.boundingBox())!.x).toBe(initial.x);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await row.hover();
    await page.waitForTimeout(800);
    assert.equal((await title.boundingBox())!.x, initial.x);
    await page.mouse.move(900, 100);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  });
  await check('search opens focused with a clean query, resets after Escape and opens a keyboard-selected result', async () => {
    const trigger = page.getByRole('button', { name: '打开会话搜索', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Command menu', exact: true });
    const input = dialog.getByRole('combobox', { name: 'Search chats', exact: true });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');
    await input.fill('no-sidebar-search-result-75435');
    await expect(dialog).not.toContainText('Long sidebar title');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await trigger.click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');
    await input.fill('Long sidebar title');
    await expect(dialog).toContainText('Long sidebar title');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.chat-header')).toContainText('Long sidebar title');
    await trigger.click();
    await expect(input).toHaveValue('');
    await page.mouse.click(1100, 100);
    await expect(dialog).toHaveCount(0);
  });
  await check('the fixed footer keeps help inert while settings opens directly', async () => {
    const title = await page.locator('.chat-header').innerText();
    const help = page.getByRole('button', { name: '帮助', exact: true });
    await expect(help).toBeDisabled();
    const helpBounds = await help.boundingBox();
    assert(helpBounds);
    await page.mouse.click(helpBounds.x + helpBounds.width / 2, helpBounds.y + helpBounds.height / 2);
    await expect(page.locator('.app')).not.toHaveClass(/settings-open/);
    assert.equal(await page.locator('.chat-header').innerText(), title);
    await page.locator('.sidebar-footer .settings-button').click();
    await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '返回应用', exact: true }).click();
    await expect(page.locator('.chat-header')).toContainText('Long sidebar title');
  });
  await check('dark theme preserves sidebar actions, hover cards, header and footer through scrolling', async () => {
    await page.evaluate(() => localStorage.setItem('echora.theme', 'dark'));
    await reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('.sidebar-brand')).toBeVisible();
    const beforeHeader = await page.locator('.sidebar-brand').boundingBox();
    const beforeFooter = await page.locator('.sidebar-footer').boundingBox();
    const history = page.locator('.project-list');
    await history.hover();
    await page.mouse.wheel(0, 5000);
    await expect.poll(() => history.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    assert.deepEqual(await page.locator('.sidebar-brand').boundingBox(), beforeHeader);
    assert.deepEqual(await page.locator('.sidebar-footer').boundingBox(), beforeFooter);
    await page.mouse.wheel(0, -5000);
    await expect.poll(() => history.evaluate(element => element.scrollTop)).toBe(0);
    await openOptions('项目');
    await expect(page.getByRole('menu', { name: '项目侧边栏选项', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    const group = namedProject('Multi-source project');
    await group.locator('.project-row').hover();
    await expect(page.locator('.project-hover-card')).toBeVisible();
    await page.locator('.project-hover-card').hover();
    await expect(page.locator('.project-hover-card')).toBeVisible();
    await page.mouse.move(900, 100);
    await expect(page.locator('.project-hover-card')).toHaveCount(0);
    await screenshot('cdp-completed-dark');
    await page.evaluate(() => localStorage.setItem('echora.theme', 'light'));
    await reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  });
  let sectionChat!: SessionRecord;
  await check('project hover cards resolve a real Git origin before displaying the repository row', async () => {
    await run('git', ['init', '--quiet', projectPath]);
    await run('git', ['-C', projectPath, 'remote', 'add', 'origin', 'https://github.com/sidebar-verification/Echora.git']);
    await reload();
    await projectGroup().locator('.project-row').hover();
    await expect(page.locator('.project-hover-card')).toContainText('sidebar-verification/Echora');
    await screenshot('cdp-project-repository-light');
    await page.mouse.move(900, 100);
    await expect(page.locator('.project-hover-card')).toHaveCount(0);
  });
  await check('custom sections create with the reference default name and toggle membership through the chat menu', async () => {
    sectionChat = await page.evaluate(cwd => window.echora.request<SessionRecord>('POST', '/sessions', {
      cwd, title: 'Section acceptance chat', model: { provider: 'echora-test', modelId: 'test' },
    }), projectPath);
    await reload();
    await projectChat(sectionChat.id).locator('.session-open').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '新建分区…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建分区', exact: true });
    await expect(dialog.getByLabel('分区名称', { exact: true })).toBeFocused();
    await expect(dialog.getByLabel('分区名称', { exact: true })).toHaveValue('');
    await dialog.getByRole('button', { name: '创建分区', exact: true }).click();
    const section = page.locator('.custom-section');
    await expect(section.locator('.section-toggle')).toHaveText('新分区');
    await expect(section.locator(`[data-session-id="${sectionChat.id}"]`)).toBeVisible();
    await expect(projectChat(sectionChat.id)).toHaveCount(0);
    await screenshot('cdp-custom-section-light');
    await section.locator('.session-open').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至分区“新分区”', exact: true }).click();
    await expect(projectChat(sectionChat.id)).toBeVisible();
    await expect(section).toContainText('将聊天或项目拖到这里');
    await projectChat(sectionChat.id).locator('.session-open').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至分区“新分区”', exact: true }).click();
    await section.locator(`[data-session-id="${sectionChat.id}"]`).hover();
    await section.getByRole('button', { name: `置顶 ${sectionChat.title}`, exact: true }).click();
    await expect(page.locator(`.pinned-section [data-session-id="${sectionChat.id}"]`)).toBeVisible();
    await expect(section.locator(`[data-session-id="${sectionChat.id}"]`)).toHaveCount(0);
    await page.locator(`.pinned-section [data-session-id="${sectionChat.id}"] .session-open`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至分区“新分区”', exact: true }).click();
    await expect(page.locator(`.pinned-section [data-session-id="${sectionChat.id}"]`)).toHaveCount(0);
    await expect(section.locator(`[data-session-id="${sectionChat.id}"]`)).toBeVisible();
  });
  await check('custom section editing, collapse and removal preserve chats across reload', async () => {
    const section = page.locator('.custom-section');
    await section.getByRole('button', { name: '新分区的选项', exact: true }).click();
    await page.getByRole('menuitem', { name: '编辑', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '编辑分区', exact: true });
    await dialog.getByLabel('分区名称', { exact: true }).fill('Acceptance section');
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await section.locator('.section-toggle').click();
    await reload();
    await expect(section.locator('.section-toggle')).toHaveAttribute('aria-expanded', 'false');
    await section.locator('.section-toggle').click();
    await expect(section.locator('.session-open')).toBeVisible();
    await section.getByRole('button', { name: 'Acceptance section的选项', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '全部标为已读', exact: true })).toHaveAttribute('aria-disabled', 'true');
    await page.getByRole('menuitem', { name: '在Acceptance section中新建聊天', exact: true }).click();
    await expect(page.locator('.chat-header')).toHaveCount(0);
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert(before.some(session => session.id === sectionChat.id));
    await section.getByRole('button', { name: 'Acceptance section的选项', exact: true }).click();
    await page.getByRole('menuitem', { name: '移除分区', exact: true }).click();
    await expect(section).toHaveCount(0);
    await expect(projectChat(sectionChat.id)).toBeVisible();
    const after = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert.deepEqual(after.map(session => session.id).sort(), before.map(session => session.id).sort());
  });
  await check('activity preserves priority rows after reading, restores display defaults and clears read rows', async () => {
    await page.evaluate(id => {
      const preferences = JSON.parse(localStorage.getItem('echora.sidebar.v1')!);
      preferences.unread = [id];
      localStorage.setItem('echora.sidebar.v1', JSON.stringify(preferences));
    }, sectionChat.id);
    await reload();
    const bell = page.locator('.sidebar-brand button[aria-pressed]');
    await bell.click();
    const activity = page.getByLabel('活动视图', { exact: true });
    await expect(activity).toBeVisible();
    const priorityRow = activity.locator(`[data-activity-group="priority"] [data-session-id="${sectionChat.id}"]`);
    await expect(priorityRow).toBeVisible();
    await expect(priorityRow.locator('.activity-row-source')).toContainText('Echora');
    await activity.getByRole('button', { name: '活动视图选项', exact: true }).click();
    const menu = page.getByRole('menu', { name: '活动视图选项', exact: true });
    await menu.getByRole('menuitemcheckbox', { name: '置顶', exact: true }).click();
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitemcheckbox', { name: '置顶', exact: true })).toHaveAttribute('aria-checked', 'true');
    await menu.getByRole('button', { name: '恢复默认设置', exact: true }).click();
    await expect(menu.getByRole('menuitemcheckbox', { name: '置顶', exact: true })).toHaveAttribute('aria-checked', 'false');
    await menu.getByRole('menuitem', { name: '全部标为已读', exact: true }).click();
    await expect(priorityRow).toBeVisible();
    await expect(priorityRow.locator('.sidebar-unread-dot')).toHaveCount(0);
    await screenshot('cdp-activity-read-light');
    await activity.getByRole('button', { name: '清除已读聊天', exact: true }).click();
    await expect(priorityRow).toHaveCount(0);
    await expect(activity.locator(`[data-activity-group^="day-"] [data-session-id="${sectionChat.id}"]`)).toBeVisible();
    await bell.click();
    await expect(activity).toHaveCount(0);
    await expect(projectChat(sectionChat.id)).toBeVisible();
  });
  await check('chat deletion requires a second click and removes the real chat with its sidebar state', async () => {
    await projectChat(sectionChat.id).locator('.session-open').click();
    await projectChat(sectionChat.id).locator('.session-open').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '删除聊天', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '再次点击以删除', exact: true })).toBeVisible();
    assert((await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).some(session => session.id === sectionChat.id));
    await page.getByRole('menuitem', { name: '再次点击以删除', exact: true }).click();
    await expect(projectChat(sectionChat.id)).toHaveCount(0);
    await expect.poll(async () => (await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).some(session => session.id === sectionChat.id)).toBe(false);
    await expect(page.locator('.chat-header')).toHaveCount(0);
    await expect(page.locator('.global-error')).toHaveCount(0);
    await reload();
    await expect(projectChat(sectionChat.id)).toHaveCount(0);
  });
  await check('archiving a running chat aborts its real task and removes it from the sidebar', async () => {
    const [target] = await createRecentChats(['Running archive acceptance chat']);
    await reload();
    let releaseReply!: () => void;
    const waitBeforeReply = new Promise<void>(resolve => { releaseReply = resolve; });
    const requestCount = model.requests.length;
    model.enqueue({ type: 'text', text: 'This reply is interrupted by archive.', waitBeforeReply });
    try {
      await recent(target.id).locator('.session-open').click();
      await page.getByLabel('消息输入', { exact: true }).fill('Archive while this request is running');
      await page.getByRole('button', { name: '发送消息', exact: true }).click();
      await model.waitForRequests(requestCount + 1);
      await expect(recent(target.id).locator('.session-status')).toHaveAttribute('aria-label', '正在运行');
      await recent(target.id).hover();
      await recent(target.id).getByRole('button', { name: `归档 ${target.title}`, exact: true }).click();
      await expect(recent(target.id)).toHaveCount(0);
      await expect.poll(async () => page.evaluate(id => window.echora.request<TaskRecord[]>('GET', `/sessions/${id}/tasks`)
        .then(tasks => tasks.some(task => task.status === 'aborted')), target.id)).toBe(true);
      assert((await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).some(session => session.id === target.id));
      await expect(page.locator('.global-error')).toHaveCount(0);
    } finally { releaseReply(); }
  });
  await check('renderer reports no uncaught errors', async () => assert.deepEqual(report.pageErrors, []));
  await writeFile(join(output, 'cdp-final-state.json'), `${JSON.stringify(await page.evaluate(() => ({
    sidebar: JSON.parse(localStorage.getItem('echora.sidebar.v1')!),
    activeSession: localStorage.getItem('echora.activeSession'),
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
  })), null, 2)}\n`);
  await screenshot('cdp-completed-light');
} catch (error) {
  failed = true;
  report.failure = String(error);
  console.error(error);
  if (page) await screenshot('cdp-failure');
} finally {
  report.completedAt = new Date().toISOString();
  report.outcome = failed ? 'failed' : 'passed';
  await writeFile(join(output, 'cdp-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  if (browser) {
    await browser.contexts()[0]!.tracing.stop({ path: join(output, 'cdp-trace.zip') });
    await browser.close();
  }
  if (desktop) await desktop.close();
  try {
    const server = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as { url: string; token: string };
    await fetch(`${server.url}/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${server.token}` } });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  await model.close();
}
process.exitCode = failed ? 1 : 0;
