import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron, chromium, expect, type Browser, type CDPSession, type ElectronApplication, type Page } from '@playwright/test';
import type { SessionRecord, TaskRecord } from '../src/domain.js';
import type {} from '../desktop/contracts.js';
import { defaultSidebarPreferences } from '../renderer/sidebar-state.js';
import { modelConfiguration, startLocalModel } from '../test/fixtures/local-model.js';
import { cleanTemporaryDirectory } from './temporary-directory.js';

const output = resolve('artifacts/sidebar-search-actual');
const temporary = await realpath(await mkdtemp(join(tmpdir(), 'echora-search-cdp-')));
cleanTemporaryDirectory(temporary);
const project = join(temporary, 'Search project');
const agentDir = join(temporary, 'agent');
const dataDir = join(temporary, 'server');
await mkdir(output, { recursive: true });
await mkdir(join(project, 'src'), { recursive: true });
await mkdir(agentDir);
await writeFile(join(project, 'src', 'SidebarProjects.tsx'), 'export const sidebarSearchFixture = "Open the actual file";\n');
await writeFile(join(project, 'README.md'), 'Search project fixture\n');
const model = await startLocalModel();
await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'echora-test', defaultModel: 'test',
  retry: { enabled: false }, compaction: { enabled: false } }));
const socket = createServer();
await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
const address = socket.address();
assert(address && typeof address !== 'string');
await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
const endpoint = `http://127.0.0.1:${address.port}`;
const report = { startedAt: new Date().toISOString(), completedAt: null as string | null,
  outcome: 'running' as 'running' | 'passed' | 'failed', failure: null as string | null,
  connection: { endpoint, transport: 'chromium.connectOverCDP', protocol: null as unknown },
  fixture: { temporary, project, sessionIds: [] as string[] },
  checks: [] as Array<{ name: string; status: 'passed' | 'failed'; durationMs: number; error?: string }>,
  screenshots: [] as string[], pageErrors: [] as string[] };
let desktop: ElectronApplication | null = null;
let browser: Browser | null = null;
let page!: Page;
let cdp!: CDPSession;
let failed = false;
async function check(name: string, operation: () => Promise<void>) {
  const started = Date.now();
  try {
    await operation(); report.checks.push({ name, status: 'passed', durationMs: Date.now() - started });
    console.log(`PASS ${name}`);
  } catch (cause) {
    report.checks.push({ name, status: 'failed', durationMs: Date.now() - started, error: String(cause) });
    throw cause;
  }
}
async function screenshot(name: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const png = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
  const path = join(output, `${name}.png`);
  await writeFile(path, Buffer.from(png.data, 'base64'));
  report.screenshots.push(path);
  await writeFile(join(output, `${name}.render.json`), JSON.stringify(await page.evaluate(() => ({
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    theme: document.documentElement.dataset.theme,
    panel: document.querySelector('.chat-search-panel')?.getBoundingClientRect().toJSON() ?? null,
    input: document.querySelector('.chat-search-input')?.getAttribute('aria-label') ?? null,
    options: [...document.querySelectorAll('[role="option"]')].map(element => ({
      text: element.textContent, selected: element.getAttribute('aria-selected'), bounds: element.getBoundingClientRect().toJSON(),
    })),
  })), null, 2) + '\n');
}
const dialog = () => page.getByRole('dialog', { name: 'Command menu', exact: true });
const input = () => dialog().getByRole('combobox');
const options = () => dialog().getByRole('option');
async function openChats() {
  await page.getByRole('button', { name: '打开会话搜索', exact: true }).click();
  await expect(dialog()).toBeVisible();
  await expect(input()).toHaveAttribute('aria-label', 'Search chats');
}
async function closeSearch() { await page.keyboard.press('Escape'); await expect(dialog()).toHaveCount(0); }

try {
  const environment = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
    value === undefined || key === 'ELECTRON_RUN_AS_NODE' ? [] : [[key, value]]));
  desktop = await _electron.launch({ args: [`--remote-debugging-port=${address.port}`, '--force-device-scale-factor=1', resolve('.')],
    env: { ...environment, ECHORA_DATA_DIR: dataDir, ECHORA_AGENT_DIR: agentDir, ECHORA_USER_DATA_DIR: join(temporary, 'desktop') } });
  await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) => {
    const owner = BrowserWindow.getAllWindows()[0]!;
    owner.setContentSize(1440, 900);
    if (process.platform === 'darwin') owner.setWindowButtonVisibility(false);
  });
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0]!;
  page = context.pages().find(candidate => candidate.url().includes('dist-renderer'))!;
  assert(page, 'CDP did not expose the Electron renderer');
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  cdp = await context.newCDPSession(page);
  report.connection.protocol = await cdp.send('Browser.getVersion');
  await expect(page.getByRole('button', { name: '新建会话', exact: true })).toBeEnabled();
  const created = await page.evaluate(async cwd => {
    const sessions: SessionRecord[] = [];
    for (let index = 1; index <= 12; index++) sessions.push(await window.echora.request<SessionRecord>('POST', '/sessions', {
      cwd, title: `Search conversation ${index}`, model: { provider: 'echora-test', modelId: 'test' },
    }));
    return sessions;
  }, project);
  report.fixture.sessionIds = created.map(session => session.id);
  model.enqueue({ type: 'text', text: 'The navigation-body-marker confirms that stored assistant replies are searchable.' });
  const bodySession = created[0]!;
  const task = await page.evaluate(({ id }) => window.echora.request<TaskRecord>('POST', `/sessions/${id}/prompts`, {
    clientId: 'search-cdp', text: 'Give the navigation details.',
  }), bodySession);
  await expect.poll(async () => page.evaluate(async id => (await window.echora.request<TaskRecord[]>('GET', '/tasks'))
    .find(task => task.id === id)?.status, task.id), { timeout: 40_000 }).toBe('completed');
  const pinned = created[3]!;
  await page.evaluate(({ preferences, pinnedId, activeId }) => {
    localStorage.setItem('echora.theme', 'light');
    localStorage.setItem('echora.sidebar.v1', JSON.stringify({ ...preferences, pinned: [pinnedId] }));
    localStorage.setItem('echora.activeSession', activeId);
  }, { preferences: defaultSidebarPreferences(), pinnedId: pinned.id, activeId: bodySession.id });
  await page.reload();
  await expect(page.locator('.chat-header')).toContainText(bodySession.title);

  await check('the navigation rail opens settings directly', async () => {
    const settings = page.locator('.navigation-rail-settings');
    await expect(settings).toHaveAccessibleName('设置');
    await settings.click();
    await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '返回应用', exact: true }).click();
    await expect(settings).toBeVisible();
  });

  await check('search opens the reference panel with nine chats, pinned first, and three quick actions', async () => {
    await openChats();
    const bounds = await dialog().boundingBox();
    assert(bounds);
    assert.equal(bounds.width, 520); assert.equal(bounds.x, 460); assert.equal(bounds.y, 198);
    await expect(dialog().locator('.chat-search-chat')).toHaveCount(9);
    await expect(dialog().locator('.chat-search-action')).toHaveCount(3);
    await expect(options().first()).toContainText(pinned.title);
    await expect(options().first()).toHaveAttribute('aria-selected', 'true');
    await expect(input()).toBeFocused();
    await screenshot('search-empty-light');
  });
  await check('keyboard selection clamps at the ends and Enter opens the selected chat', async () => {
    await page.keyboard.press('ArrowUp');
    await expect(options().first()).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowDown');
    const title = await dialog().locator('.chat-search-chat-title').nth(1).innerText();
    await expect(options().nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(dialog()).toHaveCount(0);
    await expect(page.locator('.chat-header')).toContainText(title);
  });
  await check('Command+1 selects the first chat and Escape returns focus to the search trigger', async () => {
    await openChats(); await page.keyboard.press('Meta+1');
    await expect(page.locator('.chat-header')).toContainText(pinned.title);
    await openChats(); await closeSearch();
    await expect(page.getByRole('button', { name: '打开会话搜索', exact: true })).toBeFocused();
  });
  await check('hover selects rows while Tab keeps the text field focused', async () => {
    await openChats(); await options().nth(2).hover();
    await expect(options().nth(2)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Tab'); await expect(input()).toBeFocused();
    await closeSearch();
  });
  await check('search finds the real Pi reply and displays its snippet on a second line', async () => {
    await openChats(); await input().fill('navigation-body-marker');
    await expect(dialog().locator('.chat-search-chat')).toHaveCount(1);
    await expect(dialog().locator('.chat-search-chat-title')).toHaveText(bodySession.title);
    await expect(dialog().locator('.chat-search-snippet')).toContainText('navigation-body-marker');
    await expect(dialog().locator('.chat-search-chat')).toHaveClass(/with-snippet/);
    await screenshot('search-snippet-light');
    await page.keyboard.press('Enter');
    await expect(page.locator('.chat-header')).toContainText(bodySession.title);
  });
  await check('an unmatched query shows No matches and clears the previous result', async () => {
    await openChats(); await input().fill('navigation-body-marker');
    await input().fill('zzzz-unmatched-query');
    await expect(dialog().getByText('No matches', { exact: true })).toBeVisible();
    await expect(options()).toHaveCount(0);
    await screenshot('search-no-matches-light');
    await closeSearch();
  });
  await check('fuzzy quick action starts a draft and Open folder opens project creation', async () => {
    await openChats(); await input().fill('nwc');
    await expect(dialog().locator('.chat-search-action')).toHaveCount(1);
    await dialog().getByRole('option', { name: /New chat/ }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    await openChats(); await input().fill('opf');
    await dialog().getByRole('option', { name: /Open folder/ }).click();
    const create = page.getByRole('dialog', { name: '创建项目', exact: true });
    await expect(create).toBeVisible();
    await create.getByRole('button', { name: '取消', exact: true }).click();
  });
  await check('Command+P searches fuzzy file names and opens the actual result in the file panel', async () => {
    await openChats(); await page.keyboard.press('Meta+1');
    await page.keyboard.press('Meta+p');
    await expect(input()).toHaveAttribute('aria-label', 'Search files');
    await expect(dialog().getByText('Type to search for files', { exact: true })).toBeVisible();
    await input().fill('SBPR');
    await expect(dialog().locator('.chat-search-file')).toHaveCount(1);
    await expect(dialog().locator('.chat-search-file')).toContainText('SidebarProjects.tsx');
    await screenshot('search-files-light');
    await page.keyboard.press('Enter');
    await expect(dialog()).toHaveCount(0);
    await expect(page.locator('.files-page .file-page-main')).toContainText('Open the actual file');
  });
  await check('directory results open the directory in the file tree', async () => {
    await page.keyboard.press('Meta+p'); await input().fill('src');
    await expect(dialog().locator('.chat-search-file').first()).toContainText('src');
    await dialog().locator('.chat-search-file').first().click();
    await expect(dialog()).toHaveCount(0);
    await expect(page.locator('.files-page .workspace-file-tree')).toContainText('SidebarProjects.tsx');
  });
  await check('completed file searches with no matches collapse the Files group', async () => {
    await page.keyboard.press('Meta+p'); await input().fill('zzzz-unmatched-file');
    await expect(dialog().getByRole('group', { name: 'Files', exact: true })).toHaveCount(0);
    await expect(options()).toHaveCount(0);
    await closeSearch();
  });
  await check('a project draft searches and opens files without creating a conversation', async () => {
    const before = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    await page.getByRole('button', { name: '首页', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    await page.keyboard.press('Meta+p');
    await expect(input()).toHaveAttribute('aria-label', 'Search files');
    await input().fill('SBPR');
    await expect(dialog().locator('.chat-search-file')).toHaveCount(1);
    await dialog().locator('.chat-search-file').click();
    await expect(dialog()).toHaveCount(0);
    await expect(page.locator('.files-page .file-page-main')).toContainText('Open the actual file');
    const after = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
    assert.deepEqual(after.map(session => session.id), before.map(session => session.id));
    await screenshot('draft-file-open-light');
  });
  await check('a projectless draft reports the missing workspace instead of fabricating file results', async () => {
    await page.getByRole('button', { name: '首页', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    await page.getByRole('button', { name: '新聊天', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    await page.keyboard.press('Meta+p');
    await expect(dialog().getByRole('alert')).toHaveText('当前会话没有可搜索的工作区目录');
    await expect(options()).toHaveCount(0);
    await closeSearch();
  });
  await check('chat context menu creates a section and preserves its membership after reload', async () => {
    const row = page.locator('.project-section .session-item').first();
    const id = await row.getAttribute('data-session-id'); assert(id);
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '新建分区…', exact: true }).click();
    const create = page.getByRole('dialog', { name: '新建分区', exact: true });
    await create.getByLabel('分区名称', { exact: true }).fill('Search review');
    await create.getByRole('button', { name: '创建分区', exact: true }).click();
    const section = page.locator('.custom-section').filter({ hasText: 'Search review' });
    await expect(section.locator(`[data-session-id="${id}"]`)).toBeVisible();
    await expect(page.locator(`.project-section [data-session-id="${id}"]`)).toHaveCount(0);
    await page.reload();
    await expect(section.locator(`[data-session-id="${id}"]`)).toBeVisible();
  });
  await check('chat deletion requires a second click and removes the persisted conversation', async () => {
    const row = page.locator('.project-section .session-item').first();
    const id = await row.getAttribute('data-session-id'); assert(id);
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '删除聊天', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '再次点击以删除', exact: true })).toBeVisible();
    assert((await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).some(session => session.id === id));
    await page.getByRole('menuitem', { name: '再次点击以删除', exact: true }).click();
    await expect(page.locator(`[data-session-id="${id}"]`)).toHaveCount(0);
    assert(!(await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).some(session => session.id === id));
  });
  await check('dark mode preserves the same search geometry and keyboard behavior', async () => {
    await page.evaluate(() => localStorage.setItem('echora.theme', 'dark'));
    await page.reload(); await openChats();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const bounds = await dialog().boundingBox(); assert(bounds);
    assert.equal(bounds.width, 520); assert.equal(bounds.y, 198);
    await screenshot('search-empty-dark');
    await input().fill('navigation-body-marker');
    await expect(dialog().locator('.chat-search-snippet')).toContainText('navigation-body-marker');
    await screenshot('search-snippet-dark');
    await closeSearch();
  });
  await check('renderer completes search interactions without uncaught errors', async () => assert.deepEqual(report.pageErrors, []));
} catch (cause) {
  failed = true; report.failure = String(cause); console.error(cause);
  if (page && cdp) await screenshot('failure');
} finally {
  report.completedAt = new Date().toISOString(); report.outcome = failed ? 'failed' : 'passed';
  const cleanupErrors: string[] = [];
  const clean = async (action: () => Promise<unknown>) => {
    try { await action(); }
    catch (cause) { cleanupErrors.push(String(cause)); }
  };
  if (browser) {
    await clean(() => browser!.contexts()[0]!.tracing.stop({ path: join(output, 'cdp-trace.zip') }));
    await clean(() => browser!.close());
  }
  if (desktop) await clean(() => desktop!.close());
  await clean(async () => {
    const server = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as { url: string; token: string };
    const response = await fetch(`${server.url}/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${server.token}` } });
    if (!response.ok) throw new Error(`Server shutdown failed: ${response.status}`);
  });
  await clean(() => model.close());
  const cleanupFailed = cleanupErrors.length > 0;
  await writeFile(join(output, 'cdp-report.json'), JSON.stringify({
    ...report,
    cleanupErrors,
    outcome: cleanupFailed ? 'failed' : report.outcome,
  }, null, 2) + '\n');
  if (cleanupFailed) process.exitCode = 1;
}
process.exitCode = failed || process.exitCode === 1 ? 1 : 0;
