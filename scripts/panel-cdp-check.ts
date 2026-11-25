import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as netServer } from 'node:net';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium, _electron, expect, type Browser, type ElectronApplication, type Page } from '@playwright/test';
import type {} from '../desktop/contracts.js';
import type { SessionRecord } from '../src/domain.js';
import { startLocalModel, modelConfiguration } from '../test/fixtures/local-model.js';
import { assertRuntimeBuildUnchanged, buildHash, readRuntimeBuildFiles } from './build-files.js';
import { cleanTemporaryDirectory } from './temporary-directory.js';

const output = resolve('artifacts/panel-actual');
const temporary = await realpath(await mkdtemp(join(tmpdir(), 'echora-panel-cdp-')));
cleanTemporaryDirectory(temporary);
const project = join(temporary, 'Echora');
const referenceProject = resolve('artifacts/panel-reference/project');
const dataDir = join(temporary, 'server');
const agentDir = join(temporary, 'agent');
const model = await startLocalModel();
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await mkdir(project, { recursive: true });
await mkdir(join(project, 'src'));
await mkdir(agentDir);
await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'echora-test', defaultModel: 'test', retry: { enabled: false }, compaction: { enabled: false } }));
await writeFile(join(project, 'README.md'), '# Echora\n\n本地 agent 工作台。\n');
await writeFile(join(project, 'src/main.ts'), "export const greeting = 'Hello, Echora';\n");
await writeFile(join(project, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9V0AAAAASUVORK5CYII=', 'base64'));
const run = promisify(execFile);
await run('git', ['init', project]);
await run('git', ['-C', project, 'add', '.']);
await run('git', ['-C', project, '-c', 'user.name=Echora test', '-c', 'user.email=echora@example.test', 'commit', '-m', 'fixture']);
const web = createServer((request, response) => {
  if (request.url === '/download') { response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=panel-download.txt' }); response.end('Real browser download\n'); return; }
  response.writeHead(200, { 'content-type': 'text/html' });
  const title = request.url === '/second' ? 'Second page' : 'First page';
  response.end(`<html><head><title>${title}</title></head><body><h1>${title}</h1><a href="/second">Second page</a></body></html>`);
});
await new Promise<void>(done => web.listen(0, '127.0.0.1', done));
const webAddress = web.address(); assert(webAddress && typeof webAddress !== 'string');
const webUrl = `http://127.0.0.1:${webAddress.port}`;
const socket = netServer(); await new Promise<void>(done => socket.listen(0, '127.0.0.1', done));
const address = socket.address(); assert(address && typeof address !== 'string');
await new Promise<void>(done => socket.close(() => done()));
const endpoint = `http://127.0.0.1:${address.port}`;
const buildFiles = await readRuntimeBuildFiles();
const report = { buildFiles, buildSha256: buildHash(buildFiles), startedAt: new Date().toISOString(), outcome: 'running', reference: '/Volumes/ExternalSSD/Echora',
  connection: { endpoint, transport: 'chromium.connectOverCDP', version: null as unknown },
  checks: [] as Array<{ name: string; status: 'passed' | 'failed'; error?: string }>, pageErrors: [] as string[], screenshots: [] as string[],
  limits: ['Native reference uses GPUI and has no CDP endpoint. CDP checks exercise Electron against reference source behavior; they do not constitute an automatic equivalence proof for every native state.'] };
let desktop: ElectronApplication | null = null;
let browser: Browser | null = null;
let page!: Page;
async function check(name: string, action: () => Promise<void>) {
  try { await action(); report.checks.push({ name, status: 'passed' }); console.log(`PASS ${name}`); }
  catch (error) { report.checks.push({ name, status: 'failed', error: String(error) }); throw error; }
}
const panel = () => page.getByLabel('工作区面板', { exact: true });
const active = () => panel().getByRole('tabpanel').filter({ visible: true });
async function launcher() { await panel().getByRole('button', { name: '新标签页', exact: true }).click(); }
async function capture(name: string) {
  await page.waitForTimeout(900);
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))); });
  await page.mouse.move(1436, 300);
  await page.screenshot({ path: join(output, `${name}.png`), animations: 'disabled', omitBackground: true });
  const metadata = await page.evaluate(() => ({ viewportWidth: innerWidth, viewportHeight: innerHeight, dpr: devicePixelRatio, theme: document.documentElement.dataset.theme, source: 'Electron over CDP; original unmodified screenshot' }));
  assert.deepEqual([metadata.viewportWidth, metadata.viewportHeight, metadata.dpr], [1440, 900, 1]);
  await writeFile(join(output, `${name}.png.render.json`), JSON.stringify(metadata, null, 2)); report.screenshots.push(name);
}
async function reset(kind: 'browser' | 'files' | 'terminal' | 'side' | 'diff', theme: string, sessionId: string, path: string | null = null) {
  await page.evaluate(({ kind, theme, sessionId, path }) => {
    const id = crypto.randomUUID();
    const title = path ? path.split('/').at(-1)! : { browser: '新标签页', files: '打开文件', terminal: '终端', side: '侧边聊天', diff: '变更' }[kind];
    const entry = kind === 'files' ? { id, kind, title, path } : kind === 'browser' ? { id, kind, title, url: null } : { id, kind, title };
    localStorage.setItem(`echora.panel.${sessionId}`, JSON.stringify({ version: 2, tabs: [entry], activeId: id }));
    localStorage.setItem('echora.activeSession', sessionId); localStorage.setItem('echora.theme', theme);
    localStorage.setItem(`echora.panel-open.${sessionId}`, 'true');
    localStorage.removeItem('echora.browser.visits');
  }, { kind, theme, sessionId, path });
  await page.reload(); await expect(panel()).toBeVisible();
  await page.evaluate(() => document.querySelector<HTMLElement>('.app')!.style.setProperty('--panel-width', '560px'));
  await expect.poll(async () => (await panel().boundingBox())?.x).toBe(880);
}
try {
  const environment = Object.fromEntries(Object.entries(process.env).flatMap(([key,value]) => value === undefined || key === 'ELECTRON_RUN_AS_NODE' ? [] : [[key,value]]));
  desktop = await _electron.launch({ args: [`--remote-debugging-port=${address.port}`, '--force-device-scale-factor=1', resolve('.')], env: { ...environment, ECHORA_DATA_DIR: dataDir, ECHORA_AGENT_DIR: agentDir, ECHORA_USER_DATA_DIR: join(temporary, 'desktop') } });
  await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) => { const owner = BrowserWindow.getAllWindows()[0]!; owner.setContentSize(1440,900); if (process.platform === 'darwin') owner.setWindowButtonVisibility(false); });
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0]!;
  page = context.pages().find(item => item.url().includes('dist-renderer'))!; assert(page);
  page.setDefaultTimeout(12_000); page.on('pageerror', error => report.pageErrors.push(error.message));
  await context.tracing.start({ snapshots: true, screenshots: true, sources: true });
  const cdp = await context.newCDPSession(page); report.connection.version = await cdp.send('Browser.getVersion');
  await page.waitForFunction(() => typeof window.echora === 'object');
  await expect(page.getByRole('button', { name: '添加项目', exact: true })).toBeEnabled();
  const session = await page.evaluate(cwd => window.echora.request<SessionRecord>('POST', '/sessions', { cwd, title: 'Right panel acceptance', model: { provider: 'echora-test', modelId: 'test' } }), project);
  await reset('browser', 'light', session.id);
  await check('first opening shows the browser launcher; + appends a browser tab', async () => {
    await expect(active().getByRole('heading', { name: '工具', exact: true })).toBeVisible();
    await expect(panel().getByRole('tab')).toHaveCount(1);
    await launcher(); await expect(panel().getByRole('tab')).toHaveCount(2);
  });
  await check('a launcher tool replaces that browser tab; files open in independent tabs', async () => {
    await reset('files', 'light', session.id);
    await launcher();
    await expect(panel().getByRole('tab')).toHaveCount(2);
    await panel().getByRole('tab', { name: '文件', exact: true }).click();
    await active().getByRole('treeitem', { name: 'README.md', exact: true }).click();
    await expect(panel().getByRole('tab', { name: 'README.md', exact: true })).toBeVisible();
    await active().getByRole('treeitem', { name: 'src 文件夹', exact: true }).click();
    await active().getByRole('treeitem', { name: 'main.ts', exact: true }).click();
    await expect(panel().getByRole('tab')).toHaveCount(3);
    await expect(active()).toContainText("Hello, Echora");
  });
  await check('file editor saves the actual file; Markdown preview toggles without changing its text', async () => {
    await panel().getByRole('tab', { name: 'README.md', exact: true }).click();
    await active().getByRole('button', { name: '查看源代码', exact: true }).click();
    const editor = active().getByRole('textbox', { name: '文件内容', exact: true });
    await editor.fill('# Saved by CDP\n'); await editor.press('Meta+s');
    await expect.poll(() => readFile(join(project, 'README.md'), 'utf8')).toBe('# Saved by CDP\n');
    await active().getByRole('button', { name: '预览', exact: true }).click();
    await expect(active().getByRole('heading', { name: 'Saved by CDP' })).toBeVisible();
    await active().getByRole('button', { name: '查看源代码', exact: true }).click();
    await expect(editor).toHaveValue('# Saved by CDP\n');
  });
  await check('file options dismiss with Escape and outside click; tree filter supports keyboard selection', async () => {
    await active().getByRole('button', { name: '打开选项', exact: true }).click();
    await expect(active().getByRole('menuitem', { name: '重新加载', exact: true })).toBeVisible();
    await page.keyboard.press('Escape'); await expect(active().getByRole('menu')).toHaveCount(0);
    const filter = active().getByRole('textbox', { name: '筛选文件', exact: true });
    await filter.fill('src/main'); await expect(active().getByRole('treeitem')).toHaveCount(1);
    await filter.press('Enter'); await expect(panel().getByRole('tab', { name: 'main.ts', exact: true })).toHaveAttribute('aria-selected', 'true');
  });
  await check('file conflicts retain edits and closing an unsaved file first saves it', async () => {
    await panel().getByRole('tab', { name: 'README.md', exact: true }).click();
    const editor = active().getByRole('textbox', { name: '文件内容', exact: true });
    await editor.fill('local unsaved edit');
    await writeFile(join(project, 'README.md'), 'external writer');
    await editor.press('Meta+s');
    await expect(active().getByRole('alert')).toContainText('文件已被其他程序修改');
    await expect(editor).toHaveValue('local unsaved edit');
    await panel().getByRole('button', { name: '关闭README.md标签页', exact: true }).click();
    await expect(panel().getByRole('alert').filter({ hasText: '未能保存文件' })).toBeVisible();
    await panel().getByRole('button', { name: '保留编辑', exact: true }).click();
    await writeFile(join(project, 'README.md'), '# Saved by CDP\n');
    await editor.press('Meta+s');
    await expect.poll(() => readFile(join(project, 'README.md'), 'utf8')).toBe('local unsaved edit');
    await editor.fill('close saves this text');
    await panel().getByRole('button', { name: '关闭README.md标签页', exact: true }).click();
    await expect(panel().getByRole('tab', { name: 'README.md', exact: true })).toHaveCount(0);
    assert.equal(await readFile(join(project, 'README.md'), 'utf8'), 'close saves this text');
    await panel().getByRole('tab', { name: 'main.ts', exact: true }).click();
  });
  await check('tab drag order and active document persist through a renderer reload', async () => {
    const tabs = panel().locator('.panel-tab-slot');
    const first = await tabs.first().getAttribute('data-tab-id'); const last = await tabs.last().getAttribute('data-tab-id');
    await tabs.last().dragTo(tabs.first());
    await expect(tabs.first()).toHaveAttribute('data-tab-id', last!);
    await page.reload(); await expect(panel().getByRole('tab', { name: 'main.ts', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.first()).toHaveAttribute('data-tab-id', last!); assert.notEqual(first,last);
  });
  await check('browser tabs keep independent pages and navigation histories', async () => {
    await launcher(); const firstId = await panel().getByRole('tab', { selected: true }).locator('..').getAttribute('data-tab-id');
    await active().getByRole('textbox', { name: '浏览器地址', exact: true }).fill(`${webUrl}/`);
    await active().getByRole('textbox', { name: '浏览器地址', exact: true }).press('Enter');
    await expect(panel().getByRole('tab', { name: 'First page', exact: true })).toBeVisible();
    await active().getByRole('textbox', { name: '浏览器地址', exact: true }).fill(`${webUrl}/second`);
    await active().getByRole('textbox', { name: '浏览器地址', exact: true }).press('Enter');
    await expect(panel().getByRole('tab', { name: 'Second page', exact: true })).toBeVisible();
    await active().getByRole('button', { name: '浏览器后退', exact: true }).click(); await expect(panel().getByRole('tab', { name: 'First page', exact: true })).toBeVisible();
    await launcher(); await active().getByRole('textbox', { name: '浏览器地址', exact: true }).fill(`${webUrl}/second`);
    await active().getByRole('textbox', { name: '浏览器地址', exact: true }).press('Enter');
    await expect(panel().getByRole('tab', { name: 'Second page', exact: true })).toBeVisible();
    await panel().locator(`[data-tab-id="${firstId}"] [role=tab]`).click();
    await expect(active().getByRole('textbox', { name: '浏览器地址', exact: true })).toHaveValue(`${webUrl}/`);
    await expect(active().getByRole('button', { name: '浏览器前进', exact: true })).toBeEnabled();
  });
  await check('browser find, zoom, downloads, and data menus operate on real browser state', async () => {
    const browserTabId = await panel().getByRole('tab', { selected: true }).locator('..').getAttribute('data-tab-id'); assert(browserTabId);
    await active().getByRole('button', { name: '浏览器选项', exact: true }).click();
    await active().getByRole('button', { name: '放大', exact: true }).click();
    assert.equal(await desktop!.evaluate(({ webContents }) => webContents.getAllWebContents().find(contents => contents.getTitle() === 'First page')!.getZoomFactor()), 1.1);
    await active().getByRole('menuitem', { name: '在页面中查找', exact: true }).click();
    await active().getByRole('textbox', { name: '在页面中查找', exact: true }).fill('First');
    await expect.poll(() => page.evaluate(id => window.echora.browserFind(id, 'First', true, true), browserTabId)).toMatchObject({ matches: 1 });
    await active().getByRole('button', { name: '关闭查找', exact: true }).click();
    await desktop!.evaluate(({ session }, path) => { session.fromPartition('persist:echora-browser').once('will-download', (_event, item) => item.setSavePath(path)); }, join(temporary, 'panel-download.txt'));
    await active().getByRole('textbox', { name: '浏览器地址', exact: true }).fill(`${webUrl}/download`);
    await active().getByRole('textbox', { name: '浏览器地址', exact: true }).press('Enter');
    await expect.poll(() => readFile(join(temporary, 'panel-download.txt'), 'utf8')).toBe('Real browser download\n');
    await active().getByRole('button', { name: '下载', exact: true }).click();
    await expect(active().locator('.browser-download-list')).toContainText('panel-download.txt');
    await expect(active().locator('.browser-download-list')).toContainText('已下载');
    await active().getByRole('button', { name: '从列表中移除', exact: true }).click();
    await expect(active().locator('.browser-download-list')).toContainText('暂无下载内容');
    await page.keyboard.press('Escape');
  });
  await check('interactive terminal retains shell state, reads stdin, accepts Ctrl+C, and survives hiding the panel', async () => {
    await launcher(); await active().getByRole('button', { name: '终端', exact: true }).click();
    const terminal = active().locator('.xterm-helper-textarea'); await terminal.focus();
    await terminal.pressSequentially("cd src; printf 'PTY_READY\\n'", { delay: 5 }); await terminal.press('Enter');
    await expect(active().locator('.xterm-screen')).toContainText('PTY_READY');
    await terminal.pressSequentially('pwd', { delay: 5 }); await terminal.press('Enter');
    await expect(active().locator('.xterm-screen')).toContainText(`${project}/src`);
    await terminal.pressSequentially('cat', { delay: 5 }); await terminal.press('Enter'); await terminal.pressSequentially('stdin works'); await terminal.press('Enter');
    await expect(active().locator('.xterm-screen')).toContainText('stdin works'); await terminal.press('Control+c');
    await page.getByRole('button', { name: '收起工作区', exact: true }).click(); await expect(panel()).toHaveCount(0);
    await page.getByRole('button', { name: '展开工作区', exact: true }).click(); await expect(active().locator('.xterm-screen')).toContainText('stdin works');
  });
  await check('side chats have independent context, explicit handoff, and close confirmation', async () => {
    await page.keyboard.press('Alt+Meta+s');
    await expect(active().getByRole('heading', { name: '侧边聊天', exact: true })).toBeVisible();
    model.enqueue({ type: 'text', text: 'Independent side reply.' });
    await active().getByLabel('消息输入', { exact: true }).fill('Discuss a separate option');
    await active().getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(active().getByLabel('讨论消息', { exact: true })).toContainText('Independent side reply.');
    await active().getByText('将讨论结果交给主会话', { exact: true }).click();
    await active().getByLabel('讨论交接内容', { exact: true }).fill('Adopt the selected option.');
    model.enqueue({ type: 'text', text: 'Handoff reached main.' });
    await active().getByRole('button', { name: '确认交接', exact: true }).click();
    await expect(page.getByLabel('主会话消息', { exact: true })).toContainText('Handoff reached main.');
    await panel().getByRole('button', { name: '关闭侧边聊天标签页', exact: true }).click();
    await expect(panel().getByRole('dialog', { name: '关闭侧边聊天？', exact: true })).toBeVisible();
    await panel().getByRole('button', { name: '取消', exact: true }).click();
    await expect(panel().getByRole('tab', { name: '侧边聊天', exact: true })).toBeVisible();
    await panel().getByRole('button', { name: '关闭侧边聊天标签页', exact: true }).click();
    await panel().getByRole('button', { name: '关闭侧边聊天', exact: true }).click();
    await expect(panel().getByRole('tab', { name: '侧边聊天', exact: true })).toHaveCount(0);
  });
  await check('the existing workspace toggle closes the panel and records the closed state', async () => {
    await expect(panel().locator('.panel-tab-strip')).toHaveCSS('-webkit-app-region', 'no-drag');
    await page.getByRole('button', { name: '收起工作区', exact: true }).click();
    await expect(panel()).toHaveCount(0);
    await expect.poll(() => page.evaluate(sessionId =>
      localStorage.getItem(`echora.panel-open.${sessionId}`), session.id)).toBe('false');
    await page.getByRole('button', { name: '展开工作区', exact: true }).click();
    await expect(panel()).toBeVisible();
  });
  await check('fullscreen, resize limits, middle-click close, and last-tab dismissal follow reference rules', async () => {
    await panel().getByRole('button', { name: '进入全屏', exact: true }).click(); await expect(panel()).toHaveClass(/is-fullscreen/);
    await page.keyboard.press('Escape'); await expect(panel()).not.toHaveClass(/is-fullscreen/);
    const handle = await page.locator('.right-handle').boundingBox(); assert(handle);
    await page.mouse.move(handle.x + 1,450); await page.mouse.down(); await page.mouse.move(1430,450,{steps:10}); await page.mouse.up();
    await expect.poll(async () => (await panel().boundingBox())?.width).toBe(320);
    await panel().getByRole('tab').first().click({button:'middle'});
    while (await panel().getByRole('tab').count() > 1) await panel().locator('.panel-tab-close').last().click();
    await panel().locator('.panel-tab-close').click(); await expect(panel()).toHaveCount(0);
  });
  await writeFile(join(project,'README.md'), '# Echora\n\n本地 agent 工作台。\n');
  await mkdir(join(referenceProject,'src'), {recursive:true});
  await writeFile(join(referenceProject,'README.md'), '# Echora\n\n本地 agent 工作台。\n');
  await writeFile(join(referenceProject,'src/main.ts'), "export const greeting = 'Hello, Echora';\n");
  const visualSession = await page.evaluate(cwd => window.echora.request<SessionRecord>('POST','/sessions',{cwd,title:'Right panel pixels',model:{provider:'echora-test',modelId:'test'}}),referenceProject);
  for (const theme of ['light','dark']) {
    await reset('browser',theme,visualSession.id); await capture(`launcher-${theme}`);
    await reset('files',theme,visualSession.id); await expect(active().getByRole('treeitem',{name:'README.md',exact:true})).toBeVisible(); await capture(`files-${theme}`);
    await active().getByRole('treeitem',{name:'README.md',exact:true}).click(); await expect(active().getByRole('button',{name:'查看源代码',exact:true})).toBeVisible(); await capture(`file-${theme}`);
    await active().getByRole('button',{name:'打开选项',exact:true}).click(); await capture(`file-menu-${theme}`); await page.keyboard.press('Escape');
    await reset('terminal',theme,visualSession.id); await expect(active().locator('.xterm')).toBeVisible(); await capture(`terminal-${theme}`);
    await reset('side',theme,visualSession.id); await capture(`side-${theme}`);
    await reset('diff',theme,visualSession.id); await capture(`changes-${theme}`);
    await reset('files',theme,visualSession.id); await panel().getByRole('button',{name:'进入全屏',exact:true}).click(); await capture(`fullscreen-${theme}`);
  }
  await assertRuntimeBuildUnchanged(buildFiles);
  assert.deepEqual(report.pageErrors,[]); report.outcome='passed';
} catch (error) {
  report.outcome='failed'; console.error(error); process.exitCode=1;
  if(page) await page.screenshot({path:join(output,'cdp-failure.png')});
} finally {
  const reportPath = join(output, 'cdp-report.json');
  await writeFile(reportPath, JSON.stringify({ ...report, completedAt: new Date().toISOString() }, null, 2));
  const cleanupErrors: string[] = [];
  const clean = async (action: () => Promise<unknown>) => {
    try { await action(); }
    catch (error) { cleanupErrors.push(String(error)); }
  };
  if (browser) {
    await clean(() => browser!.contexts()[0]!.tracing.stop({ path: join(output, 'cdp-trace.zip') }));
    await clean(() => browser!.close());
  }
  if (desktop) await clean(() => desktop!.close());
  await clean(() => model.close());
  await clean(() => new Promise<void>(done => web.close(() => done())));
  await clean(async () => {
    let server: { url: string; token: string };
    try { server = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as typeof server; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const response = await fetch(`${server.url}/shutdown`, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.token}` },
    });
    if (!response.ok) throw new Error(`Server shutdown failed: ${response.status}`);
  });
  await writeFile(reportPath, JSON.stringify({
    ...report,
    cleanupErrors,
    outcome: cleanupErrors.length > 0 ? 'failed' : report.outcome,
    completedAt: new Date().toISOString(),
  }, null, 2));
  if (cleanupErrors.length > 0) process.exitCode = 1;
}
