import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { ConversationProjector } from '../src/conversation.js';
import type { EventRecord, SessionRecord, TaskRecord } from '../src/domain.js';
import { SERVER_API_VERSION } from '../src/server-protocol.js';
import { addSidebarProject, defaultSidebarPreferences } from '../renderer/sidebar-state.js';
import { isolatedEnvironment, modelConfiguration, startLocalModel } from './fixtures/local-model.js';

const run = promisify(execFile);

function e2eDesktopEnv(root: string, overrides: NodeJS.ProcessEnv): Record<string, string> {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.zshrc'), '# isolated e2e\n', 'utf8');
  return isolatedEnvironment({
    HOME: home,
    CODEX_HOME: join(home, '.codex'),
    ECHORA_OFFLINE_PROBE_ONLY: '1',
    ...overrides,
  });
}

function modelPause() {
  let resolve!: () => void;
  const promise = new Promise<void>(resume => { resolve = resume; });
  return { promise, resolve };
}

test('desktop displays saved projects and chats while startup requests are pending', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-sidebar-startup-'));
  const health = modelPause();
  const tasks = modelPause();
  const session: SessionRecord = {
    id: '3d590acf-dbcf-47b4-bc2a-9004f1c41153', cwd: root, title: 'Saved project chat', kind: 'orchestrator',
    parentSessionId: null, sessionFile: null, model: null, modelOverride: null, thinkingLevel: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const server = createServer(async (request, reply) => {
    let result: unknown;
    if (request.url === '/health') {
      await health.promise;
      result = { status: 'ok', apiVersion: SERVER_API_VERSION };
    } else if (request.url === '/sessions') {
      result = [session];
    } else if (request.url === '/tasks') {
      await tasks.promise;
      result = [];
    } else if (request.url === '/models') {
      result = { models: [], defaultModel: null, defaultThinkingLevel: 'off' };
    } else {
      reply.writeHead(404).end();
      return;
    }
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  });
  let desktop: ElectronApplication | null = null;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('Expected local server TCP address');
    await writeFile(join(root, 'server.json'), JSON.stringify({
      url: `http://127.0.0.1:${address.port}`, token: 'echora-sidebar-test-token-0123456789', pid: process.pid,
    }));
    desktop = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, { ECHORA_DATA_DIR: root, ECHORA_USER_DATA_DIR: join(root, 'desktop') }),
    });
    const page = await desktop.firstWindow();
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
    await page.evaluate(preferences => {
      localStorage.setItem('echora.sidebar.v1', JSON.stringify(preferences));
    }, addSidebarProject(defaultSidebarPreferences(), root, 'Saved project'));
    await page.reload();
    const sidebar = page.getByRole('complementary', { name: '主导航' });
    await expect(sidebar.getByRole('button', { name: 'Saved project', exact: true })).toBeVisible();
    const navigation = page.getByRole('navigation', { name: '应用导航', exact: true });
    expect((await navigation.boundingBox())?.width).toBe(52);
    expect((await sidebar.boundingBox())?.width).toBe(288);
    expect(await sidebar.evaluate(element => getComputedStyle(element, '::before').top)).toBe('51px');
    const sidebarToggle = page.getByRole('button', { name: '切换侧边栏', exact: true });
    const expandedToggle = await sidebarToggle.boundingBox();
    if (!expandedToggle) throw new Error('Missing expanded sidebar toggle bounds');
    await sidebarToggle.click();
    await expect(page.locator('.app')).toHaveClass(/sidebar-hidden/);
    await expect.poll(async () => Math.round((await sidebarToggle.boundingBox())?.x ?? -1)).toBe(Math.round(expandedToggle.x));
    const collapsedColors = await page.evaluate(() => ({
      rail: getComputedStyle(document.querySelector('.navigation-rail')!).backgroundColor,
      workspace: getComputedStyle(document.querySelector('.workspace')!).backgroundColor,
    }));
    expect(collapsedColors.rail).toBe(collapsedColors.workspace);
    await sidebarToggle.click();
    await expect(page.locator('.app')).not.toHaveClass(/sidebar-hidden/);
    const chat = sidebar.getByRole('button', { name: session.title, exact: true });
    await expect(chat).toHaveCount(0);
    health.resolve();
    await expect(chat).toBeVisible();
    tasks.resolve();
  } finally {
    health.resolve();
    tasks.resolve();
    await desktop?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('desktop launches a new chat in the last used working directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-launch-directory-'));
  const cwd = join(root, 'project');
  await mkdir(cwd);
  const savedSession: SessionRecord = {
    id: '57eac11a-f665-4f9e-bcbc-3d0c8121dca4',
    cwd,
    title: 'Historical chat',
    kind: 'orchestrator',
    parentSessionId: null,
    sessionFile: null,
    model: null,
    modelOverride: null,
    thinkingLevel: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  let sessions = [savedSession];
  let createdCwd: string | null = null;
  const server = createServer(async (request, reply) => {
    const body = await new Promise<string>(resolve => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(Buffer.from(chunk)));
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    let result: unknown;
    if (request.url === '/health') {
      result = { status: 'ok', apiVersion: SERVER_API_VERSION };
    } else if (request.url === '/sessions' && request.method === 'GET') {
      result = sessions;
    } else if (request.url === '/sessions' && request.method === 'POST') {
      const input = JSON.parse(body) as { cwd: string; title: string };
      createdCwd = input.cwd;
      const session: SessionRecord = {
        ...savedSession,
        id: '9a4b70e1-78c9-48ec-ae73-3385ea7e481c',
        title: input.title,
        cwd: createdCwd,
      };
      sessions = [session, ...sessions];
      result = session;
    } else if (request.url?.endsWith('/prompts')) {
      result = { id: 'prompt' };
    } else if (request.url === '/tasks') {
      result = [];
    } else if (request.url === '/models') {
      result = { models: [], defaultModel: null, defaultThinkingLevel: 'off' };
    } else {
      reply.writeHead(404).end();
      return;
    }
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  });
  let desktop: ElectronApplication | null = null;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('Expected local server TCP address');
    await writeFile(join(root, 'server.json'), JSON.stringify({
      url: `http://127.0.0.1:${address.port}`,
      token: 'echora-launch-test-token-0123456789',
      pid: process.pid,
    }));
    const environment = e2eDesktopEnv(root, {
      ECHORA_DATA_DIR: root,
      ECHORA_USER_DATA_DIR: join(root, 'desktop'),
    });

    desktop = await _electron.launch({ args: [resolve('.')], env: environment });
    let page = await desktop.firstWindow();
    await page.locator('.home-page').waitFor();
    await page.getByRole('button', { name: savedSession.title, exact: true }).click();
    await expect(page.locator('.chat-title')).toHaveText(savedSession.title);
    await page.reload();
    await expect(page.locator('.chat-title')).toHaveText(savedSession.title);
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await expect(page.locator('.home-page')).toBeVisible();
    await page.reload();
    await expect(page.locator('.home-page')).toBeVisible();
    await expect(page.locator('.chat-title')).toHaveCount(0);
    await page.getByRole('button', { name: savedSession.title, exact: true }).click();
    await expect(page.locator('.chat-title')).toHaveText(savedSession.title);
    await expect.poll(() => page.evaluate(() =>
      localStorage.getItem('echora.lastWorkingDirectory.v1'))).toBe(cwd);
    await desktop.close();

    desktop = await _electron.launch({ args: [resolve('.')], env: environment });
    page = await desktop.firstWindow();
    await expect(page.getByRole('heading', { name: /project/ })).toBeVisible();
    await expect(page.locator('.chat-title')).toHaveCount(0);
    await expect(page.getByLabel('消息输入', { exact: true })).toHaveValue('');

    await page.getByLabel('消息输入', { exact: true }).fill('Start in the previous workspace');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect.poll(() => createdCwd).toBe(cwd);
    await expect(page.locator('.chat-title')).toHaveText('Start in the previous workspace');

    await page.reload();
    await expect(page.locator('.chat-title')).toHaveText('Start in the previous workspace');
  } finally {
    await desktop?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('home context rail mirrors the ChatGPT app controls in both themes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-home-context-'));
  const project = join(root, 'Echora');
  await mkdir(project);
  await run('git', ['init', '--quiet', project]);
  await writeFile(join(project, 'README.md'), '# Echora\n');
  await run('git', ['-C', project, 'add', '.']);
  await run('git', ['-C', project, '-c', 'user.name=Echora test', '-c',
    'user.email=echora@example.test', 'commit', '--quiet', '-m', 'initial']);
  const server = createServer((request, reply) => {
    if (request.url === '/health') {
      reply.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ status: 'ok', apiVersion: SERVER_API_VERSION }));
      return;
    }
    const result = request.url === '/sessions' ? []
      : request.url === '/tasks' ? []
        : request.url === '/models' ? { models: [], defaultModel: null, defaultThinkingLevel: 'off' }
          : request.url?.startsWith('/workspace/search') ? [{ path: 'README.md', kind: 'file' }]
            : null;
    if (result === null) {
      reply.writeHead(404).end();
      return;
    }
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  });
  let desktop: ElectronApplication | null = null;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('Expected local server TCP address');
    await writeFile(join(root, 'server.json'), JSON.stringify({
      url: `http://127.0.0.1:${address.port}`,
      token: 'echora-home-context-test-token-0123456789',
      pid: process.pid,
    }));
    desktop = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, { ECHORA_DATA_DIR: root, ECHORA_USER_DATA_DIR: join(root, 'desktop') }),
    });
    const page = await desktop.firstWindow();
    await desktop.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(1440, 900);
    });
    await page.locator('.home-page').waitFor();
    await page.evaluate(preferences => {
      localStorage.setItem('echora.sidebar.v1', JSON.stringify(preferences));
      localStorage.setItem('echora.theme', 'dark');
    }, addSidebarProject(defaultSidebarPreferences(), project, 'Echora'));
    await page.reload();
    const projectGroup = page.locator('.project-group')
      .filter({ has: page.getByRole('button', { name: 'Echora', exact: true }) });
    await projectGroup.getByRole('button', { name: 'Echora', exact: true }).click();

    const rail = page.locator('.home-utilities');
    await expect(rail).toBeVisible();
    expect(await rail.boundingBox()).toMatchObject({ width: 710, height: 44 });
    await expect(rail).toHaveCSS('border-radius', '16px 16px 0px 0px');
    await expect(rail).toHaveCSS('background-color', 'rgb(40, 40, 40)');
    await expect(rail).toHaveCSS('padding', '0px 6px 4px');

    const device = page.getByRole('button', { name: '位置', exact: true });
    const projectControl = page.getByRole('button', { name: '切换项目：Echora', exact: true });
    const more = page.getByRole('button', { name: '更多设置', exact: true });
    const expectAbove = async (popover: Locator, trigger: Locator) => {
      const popoverBounds = await popover.boundingBox();
      const triggerBounds = await trigger.boundingBox();
      const railBounds = await rail.boundingBox();
      if (!popoverBounds || !triggerBounds || !railBounds) {
        throw new Error('Missing popover, trigger, or rail bounds');
      }
      const railGap = railBounds.y - (popoverBounds.y + popoverBounds.height);
      expect(railGap).toBeGreaterThanOrEqual(7);
      expect(railGap).toBeLessThanOrEqual(9);
      expect(Math.abs(popoverBounds.x - triggerBounds.x)).toBeLessThanOrEqual(1);
    };
    expect(await device.boundingBox()).toMatchObject({ width: 92, height: 28 });
    expect((await projectControl.boundingBox())?.height).toBe(28);
    expect(await more.boundingBox()).toMatchObject({ width: 28, height: 28 });
    await projectControl.hover();
    await expect(page.getByRole('button', { name: '不在项目中工作', exact: true })).toHaveCSS('opacity', '1');

    await device.click();
    const locationMenu = page.getByRole('menu', { name: '工作位置', exact: true });
    await expect(locationMenu).toBeVisible();
    await page.waitForTimeout(120);
    expect((await locationMenu.boundingBox())?.height).toBeCloseTo(74.125, 1);
    await expectAbove(locationMenu, device);
    await expect(locationMenu.getByRole('menuitemradio', { name: '此计算机', exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await expect(device).toBeFocused();

    await projectControl.click();
    const projectPicker = page.getByRole('dialog', { name: '选择项目', exact: true });
    await expect(projectPicker.getByRole('combobox', { name: '搜索项目', exact: true })).toBeFocused();
    await page.waitForTimeout(120);
    await expectAbove(projectPicker, projectControl);
    await expect(projectPicker.getByRole('option', { name: 'Echora', exact: true })).toHaveAttribute('aria-selected', 'true');
    await projectPicker.getByRole('option', { name: '新建项目', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '创建项目', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    const homeComposer = page.locator('.home-page').getByLabel('消息输入', { exact: true });
    await homeComposer.fill('@');
    await expect(page.locator('.workspace-picker')).toBeVisible();
    await expect(rail).toHaveCSS('visibility', 'hidden');
    await expect(rail).toHaveCSS('pointer-events', 'none');
    await homeComposer.fill('');
    await expect(page.locator('.workspace-picker')).toHaveCount(0);
    await expect(rail).toHaveCSS('visibility', 'visible');

    await projectControl.click();
    await projectPicker.getByRole('option', { name: '不在项目中工作', exact: true }).click();
    await expect(page.getByRole('button', { name: '选择项目', exact: true })).toHaveText('选择项目');
    await expect(page.getByRole('heading', { name: '你想让我们构建什么？', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '更多设置', exact: true })).toHaveCount(0);

    await page.reload();
    await projectGroup.getByRole('button', { name: 'Echora', exact: true }).click();
    await page.getByRole('button', { name: '更多设置', exact: true }).click();
    const moreMenu = page.getByRole('dialog', { name: '更多设置', exact: true });
    await page.waitForTimeout(120);
    expect(await moreMenu.boundingBox()).toMatchObject({ width: 260, height: 90 });
    await expectAbove(moreMenu, page.getByRole('button', { name: '更多设置', exact: true }));
    const worktree = moreMenu.getByRole('switch', { name: '新建工作树', exact: true });
    await expect(worktree).toHaveAttribute('aria-checked', 'false');
    await worktree.click();
    await expect(worktree).toHaveAttribute('aria-checked', 'true');
    await moreMenu.getByRole('button', { name: '切换分支', exact: true }).click();
    const branchMenu = page.getByRole('menu', { name: '分支', exact: true });
    await expect(branchMenu).toBeVisible();
    await page.waitForTimeout(120);
    const moreMenuBounds = await moreMenu.boundingBox();
    const branchMenuBounds = await branchMenu.boundingBox();
    expect(branchMenuBounds).toMatchObject({ width: 296 });
    expect(branchMenuBounds?.height).toBeCloseTo(280.125, 1);
    if (!moreMenuBounds || !branchMenuBounds) throw new Error('Missing menu bounds');
    expect(branchMenuBounds.x - (moreMenuBounds.x + moreMenuBounds.width)).toBeCloseTo(6, 0);
    expect(Math.abs((branchMenuBounds.y + branchMenuBounds.height) - (moreMenuBounds.y + moreMenuBounds.height))).toBeLessThanOrEqual(1);
    await branchMenu.getByRole('menuitem', { name: '创建并检出新分支…', exact: true }).click();
    const branchDialog = page.getByRole('dialog', { name: '创建并检出分支', exact: true });
    await expect(branchDialog).toBeVisible();
    await page.waitForTimeout(120);
    expect(await branchDialog.boundingBox()).toMatchObject({ width: 400, height: 187 });
    await expect(branchDialog.getByRole('textbox', { name: '分支名称', exact: true })).toHaveValue('codex/');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await expect(rail).toHaveCSS('background-color', 'rgb(245, 246, 246)');
    await expect(rail).toHaveCSS('color', 'rgb(26, 28, 31)');

    const initialRailTop = (await rail.boundingBox())!.y;
    const pixelPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9V0AAAAASUVORK5CYII=';
    await page.evaluate((base64) => {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const file = new File([bytes], 'drop-preview.png', { type: 'image/png' });
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      const composer = document.querySelector('.composer')!;
      composer.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer }));
      composer.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
      composer.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    }, pixelPngBase64);
    const attachment = page.locator('.composer-attachment-image');
    await expect(attachment).toBeVisible();
    await expect(attachment.locator('img')).toHaveAttribute('alt', 'drop-preview.png');
    expect(await attachment.boundingBox()).toMatchObject({ width: 112, height: 112 });
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeEnabled();
    expect((await rail.boundingBox())!.y).toBeLessThan(initialRailTop - 80);

    await desktop.evaluate(({ clipboard }) => clipboard.clear());
    await attachment.click({ button: 'right' });
    const imageMenu = page.getByRole('menu', { name: '图片操作', exact: true });
    await expect(imageMenu).toBeVisible();
    const imageMenuBounds = await imageMenu.boundingBox();
    if (!imageMenuBounds) throw new Error('Missing image context menu bounds');
    expect(imageMenuBounds.x).toBeGreaterThanOrEqual(0);
    expect(imageMenuBounds.y).toBeGreaterThanOrEqual(0);
    expect(imageMenuBounds.x + imageMenuBounds.width).toBeLessThanOrEqual(1440);
    expect(imageMenuBounds.y + imageMenuBounds.height).toBeLessThanOrEqual(900);
    expect(imageMenuBounds.width).toBeLessThan(110);
    expect(imageMenuBounds.height).toBeLessThanOrEqual(36);
    await page.keyboard.press('Escape');
    await expect(imageMenu).toHaveCount(0);

    await attachment.click({ button: 'right' });
    await expect(imageMenu).toBeVisible();
    await imageMenu.getByRole('menuitem', { name: '复制图片', exact: true }).click();
    await expect(imageMenu).toHaveCount(0);
    await expect.poll(() => desktop!.evaluate(({ clipboard }) => {
      const img = clipboard.readImage();
      return { empty: img.isEmpty(), size: img.getSize() };
    })).toEqual({ empty: false, size: { width: 1, height: 1 } });

    await attachment.hover();
    await page.getByRole('button', { name: '移除附件 drop-preview.png', exact: true }).click();
    await expect(attachment).toHaveCount(0);
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  } finally {
    await desktop?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('desktop connects a real server and restores workspace, terminal, conversation and side chat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-desktop-e2e-'));
  const cwd = join(root, 'project');
  const dataDir = join(root, 'server');
  const agentDir = join(root, 'agent');
  const model = await startLocalModel();
  const web = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'echora-e2e=present; SameSite=Lax' });
    response.end('<!doctype html><html><head><title>Echora browser fixture</title></head><body><h1>Browser is running</h1></body></html>');
  });
  await new Promise<void>(resolve => web.listen(0, '127.0.0.1', resolve));
  const webAddress = web.address();
  if (!webAddress || typeof webAddress === 'string') throw new Error('Expected browser fixture TCP address');
  const browserUrl = `http://127.0.0.1:${webAddress.port}/`;
  let desktop: ElectronApplication | null = null;
  let primaryError: unknown = null;
  const cleanupErrors: string[] = [];
  try {
    await mkdir(cwd);
    await mkdir(agentDir);
    await mkdir(dataDir);
    await writeFile(join(dataDir, 'server.json'), 'broken-json');
    await writeFile(join(cwd, 'greeting.txt'), 'before desktop\n');
    await writeFile(join(cwd, 'format.txt'), '\ufefffirst\r\nsecond\r\n');
    await mkdir(join(cwd, 'docs'));
    await writeFile(
      join(cwd, 'anchors.md'),
      [
        '[same document](#same-document)',
        '[guide link](docs/guide.md#使用方式)',
        '',
        '支持 `/new`、`/continue` 命令。',
        '',
        '```sh',
        'npm test',
        '```',
        '',
        '## Same document',
        '',
      ].join('\n'),
    );
    await writeFile(
      join(cwd, 'docs/guide.md'),
      '# 使用指南\n\n## 使用方式\n\n返回 [锚点文档](../anchors.md#same-document)\n',
    );
    await writeFile(join(cwd, 'example.ts'), "export const greeting: string = 'Hello';\n");
    await writeFile(join(cwd, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9V0AAAAASUVORK5CYII=', 'base64'));
    await run('git', ['init', cwd]);
    await run('git', ['-C', cwd, 'add', '.']);
    await run('git', ['-C', cwd, '-c', 'user.name=Echora test', '-c', 'user.email=echora@example.test', 'commit', '-m', 'initial']);
    const lines = Array.from({ length: 42 }, (_, index) =>
      'Sample ' + (index + 1) + ': Tool output for measuring a scrollable plain text card.');
    await writeFile(join(cwd, 'greeting.txt'), [...lines, 'after desktop', ''].join('\n'));
    const modelCatalog = modelConfiguration(model.baseUrl);
    Object.assign(modelCatalog.providers['echora-test'].models[0]!, {
      input: ['text', 'image'],
      reasoning: true,
      thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    });
    modelCatalog.providers['echora-test'].models.push({
      ...modelCatalog.providers['echora-test'].models[0]!,
      id: 'other',
      name: 'Local alternate fixture',
    });
    await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelCatalog));
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'echora-test', defaultModel: 'test', defaultThinkingLevel: 'high',
      retry: { enabled: false }, compaction: { enabled: false },
    }));
    desktop = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, {
        ECHORA_DATA_DIR: dataDir, ECHORA_AGENT_DIR: agentDir, ECHORA_USER_DATA_DIR: join(root, 'desktop'),
      }),
    });
    const page = await desktop.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (/same key|unique.*key|duplicate key|Minified React error/i.test(message.text())) pageErrors.push(message.text());
    });
    await expect.poll(async () => page.evaluate(() => typeof window.echora)).toBe('object');
    await expect(page.locator('.global-error')).toContainText('Unexpected token');
    await rm(join(dataDir, 'server.json'));
    await page.getByRole('button', { name: '重新连接', exact: true }).click();
    await expect(page.locator('.global-error')).toHaveCount(0);
    await expect.poll(async () => page.evaluate(async () => (await window.echora.bootstrap()).device.id)).toBe('local');
    expect(await page.evaluate(async () => (await window.echora.bootstrap()).clientId))
      .toBe((await readFile(join(root, 'desktop', 'client-id'), 'utf8')).trim());
    // Choosing a test directory replaces only the native chooser; the workspace API and runtime remain real.
    await desktop.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, cwd);

    try {
      await runDesktopFlow(page, desktop, cwd, browserUrl, model);
      await verifySidebarChatPlacement(page, cwd, model);
      expect(pageErrors).toEqual([]);
    } catch (error) {
      primaryError = error;
      await page.screenshot({ path: '/tmp/echora-desktop-e2e-failure.png' }).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      if (desktop) await desktop.close();
    } catch (error) {
      cleanupErrors.push(`desktop: ${String(error)}`);
    }
    try {
      const text = await readFile(join(dataDir, 'server.json'), 'utf8');
      const endpoint = JSON.parse(text) as { url: string; token: string };
      const response = await fetch(`${endpoint.url}/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${endpoint.token}` },
      });
      if (!response.ok) cleanupErrors.push(`server shutdown: HTTP ${response.status}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        cleanupErrors.push(`server: ${String(error)}`);
      }
    }
    try {
      await model.close();
    } catch (error) {
      cleanupErrors.push(`model: ${String(error)}`);
    }
    try {
      web.closeAllConnections();
      await new Promise<void>((resolve, reject) => web.close(error => error ? reject(error) : resolve()));
    } catch (error) {
      cleanupErrors.push(`web: ${String(error)}`);
    }
    try {
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(`temporary directory: ${String(error)}`);
    }
    if (primaryError === null && cleanupErrors.length > 0)
      throw new AggregateError(cleanupErrors, 'Desktop e2e cleanup failed');
    if (primaryError !== null && cleanupErrors.length > 0) {
      console.error('Desktop e2e cleanup also failed:', cleanupErrors);
    }
  }
});

async function runDesktopFlow(page: Page, desktop: ElectronApplication, cwd: string, browserUrl: string,
  model: Awaited<ReturnType<typeof startLocalModel>>): Promise<void> {
  const homeComposer = page.getByLabel('消息输入');
  await homeComposer.fill('Keep this draft until a project is selected');
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '创建项目', exact: true });
  await dialog.getByLabel('项目名称', { exact: true }).fill('Desktop project');
  await dialog.getByRole('button', { name: '添加', exact: true }).click();
  await expect(dialog.getByLabel('项目目录', { exact: true })).toHaveValue(cwd);
  await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(homeComposer).toHaveValue('');
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await expect(homeComposer).toHaveValue('Keep this draft until a project is selected');
  await page.getByRole('button', { name: '前进', exact: true }).click();
  await expect(homeComposer).toHaveValue('');
  expect(model.requests).toHaveLength(0);
  expect(await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'))).toHaveLength(0);
  const main = await page.evaluate(async path => window.echora.request<SessionRecord>('POST', '/sessions', {
    cwd: path, title: 'Desktop integration', model: { provider: 'echora-test', modelId: 'test' },
  }), cwd);
  await page.evaluate(id => localStorage.setItem('echora.activeSession', id), main.id);
  await page.reload();
  await expect(page.locator('.chat-title')).toHaveText('Desktop integration');
  const modelPicker = page.getByRole('button', { name: '选择模型和思考强度', exact: true });
  await expect(modelPicker).toContainText('Local integration fixture高');
  await modelPicker.click();
  // Unified single-view popover shows both effort slider and model list immediately on open.
  const powerSlider = page.getByRole('slider', { name: '推理强度', exact: true });
  await expect(powerSlider).toBeVisible();
  await expect(powerSlider).toHaveAttribute('aria-valuetext', '高');
  await expect(page.locator('.model-picker-row')).toHaveCount(2);
  await expect(page.getByRole('menuitem', { name: '选择模型', exact: true })).toHaveCount(0);
  await page.locator('.model-power-step').nth(3).click();
  await expect(powerSlider).toHaveAttribute('aria-valuetext', '中');
  await expect.poll(async () => (await page.evaluate(
    () => window.echora.request<SessionRecord[]>('GET', '/sessions'),
  )).find(session => session.id === main.id)?.thinkingLevel).toBe('medium');
  // Favorite toggle + Favorites tab filtering.
  await page.getByRole('button', { name: '收藏 Local alternate fixture', exact: true }).click();
  await page.getByTestId('model-picker-tab-favorites').click();
  await expect(page.locator('.model-picker-row')).toHaveCount(1);
  await expect(page.getByRole('menuitemradio', { name: 'Local alternate fixture', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '取消收藏 Local alternate fixture', exact: true }).click();
  await expect(page.getByTestId('model-picker-empty')).toBeVisible();
  await page.getByTestId('model-picker-tab-pi').click();
  await expect(page.locator('.model-picker-row')).toHaveCount(2);
  // Search input filters model rows and selecting a model closes the popover.
  const modelSearch = page.getByLabel('搜索模型', { exact: true });
  await modelSearch.fill('alternate');
  await expect(page.locator('.model-picker-row')).toHaveCount(1);
  await page.getByRole('menuitemradio', { name: 'Local alternate fixture', exact: true }).click();
  await expect(page.locator('.model-picker-menu')).toBeHidden();
  await expect(modelPicker).toContainText('Local alternate fixture中');
  await expect.poll(async () => (await page.evaluate(
    () => window.echora.request<SessionRecord[]>('GET', '/sessions'),
  )).find(session => session.id === main.id)).toMatchObject({
    model: { provider: 'echora-test', modelId: 'other' },
    modelOverride: { provider: 'echora-test', modelId: 'other' },
    thinkingLevel: 'medium',
  });
  await page.getByRole('button', { name: '展开工作区', exact: true }).click();
  await expect(page.getByRole('tab', { name: '新标签页', exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
  await expect(page.locator('.files-page')).toBeVisible();
  await expect(page.locator('.file-page-sidebar-header')).toHaveText('文件');
  const filesLayout = await page.evaluate(() => {
    const sidebar = document.querySelector('.file-page-sidebar')!;
    const tree = document.querySelector('.file-page-tree')!;
    const header = document.querySelector('.file-page-main > .file-viewer-header')!;
    const leading = document.querySelector('.titlebar-leading')!;
    const history = document.querySelector('.titlebar-history')!;
    const sidebarRect = sidebar.getBoundingClientRect();
    const treeRect = tree.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const leadingRect = leading.getBoundingClientRect();
    const historyRect = history.getBoundingClientRect();
    return {
      sidebarX: Math.round(sidebarRect.x),
      sidebarY: Math.round(sidebarRect.y),
      sidebarWidth: Math.round(sidebarRect.width),
      sidebarBeforeTop: getComputedStyle(sidebar, '::before').top,
      treeWidth: Math.round(treeRect.width),
      treeHeight: Math.round(treeRect.height),
      headerY: Math.round(headerRect.y),
      headerHeight: Math.round(headerRect.height),
      headerAppRegion: getComputedStyle(header).getPropertyValue('-webkit-app-region'),
      leadingX: Math.round(leadingRect.x),
      historyX: Math.round(historyRect.x),
    };
  });
  expect(filesLayout.sidebarX).toBe(52);
  expect(filesLayout.sidebarY).toBe(0);
  expect(filesLayout.sidebarWidth).toBe(288);
  expect(filesLayout.sidebarBeforeTop).toBe('51px');
  expect(filesLayout.treeWidth).toBe(288);
  expect(filesLayout.treeHeight).toBeGreaterThan(400);
  expect(filesLayout.headerY).toBe(0);
  expect(filesLayout.headerHeight).toBe(46);
  expect(filesLayout.headerAppRegion).toBe('drag');
  expect(filesLayout.leadingX).toBe(88);
  expect(filesLayout.historyX).toBe(266);
  const filesSidebarToggle = page.getByRole('button', { name: '切换侧边栏', exact: true });
  const toggleBounds = await filesSidebarToggle.boundingBox();
  if (!toggleBounds) throw new Error('Missing file sidebar toggle bounds');
  const togglePoint = {
    x: Math.round(toggleBounds.x + toggleBounds.width / 2),
    y: Math.round(toggleBounds.y + toggleBounds.height / 2),
  };
  await clickWindowContent(desktop, togglePoint);
  await expect(page.locator('.app')).toHaveClass(/sidebar-hidden/);
  await expect(page.locator('.file-page-sidebar')).toHaveAttribute('aria-hidden', 'true');
  expect(await page.locator('.file-page-main > .file-viewer-header').evaluate(
    element => getComputedStyle(element).getPropertyValue('-webkit-app-region'),
  )).toBe('no-drag');
  await clickWindowContent(desktop, { x: togglePoint.x + 6, y: togglePoint.y });
  await expect(page.locator('.app')).not.toHaveClass(/sidebar-hidden/);
  await expect(page.locator('.file-page-sidebar')).toHaveAttribute('aria-hidden', 'false');

  await page.getByRole('treeitem', { name: 'format.txt', exact: true }).click();
  const fileEditor = page.getByRole('textbox', { name: '文件内容', exact: true }).filter({ visible: true });
  await expect(fileEditor).toHaveValue('first\nsecond\n');
  await fileEditor.fill('first\nupdated\n');
  await expect(page.locator('.file-save-status')).toHaveText('已自动保存');
  await expect.poll(() => readFile(join(cwd, 'format.txt'), 'utf8')).toBe('\ufefffirst\r\nupdated\r\n');

  await page.getByRole('treeitem', { name: 'anchors.md', exact: true }).click();
  await expect(page.locator('.file-markdown .assistant-inline-code')).toHaveCount(2);
  await expect(page.locator('.file-markdown .assistant-code-block')).toBeVisible();
  await expect(page.locator('.file-markdown h2#same-document')).toHaveText('Same document');
  const documentUrl = page.url();
  await page.locator('.file-markdown a[href="#same-document"]').click();
  expect(page.url()).toBe(documentUrl);
  await page.locator('.file-markdown').getByRole('link', { name: 'guide link', exact: true }).click();
  await expect(page.locator('.file-markdown h2#使用方式')).toBeVisible();
  await expect(page.getByRole('treeitem', { name: 'guide.md', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.locator('.file-markdown').getByRole('link', { name: '锚点文档', exact: true }).click();
  await expect(page.locator('.file-markdown h2#same-document')).toBeVisible();
  await page.evaluate(() => {
    location.hash = 'same-document';
  });
  expect((await page.evaluate(() => window.echora.bootstrap())).device.id).toBe('local');
  await page.getByRole('treeitem', { name: 'example.ts', exact: true }).click();
  await expect(page.locator('.file-editor-highlight .hljs-keyword').first()).toBeVisible();
  expect(await page.locator('.file-editor').first().evaluate((editor) => {
    const lineNumbers = editor.querySelector<HTMLElement>('.file-line-numbers')!;
    const highlight = editor.querySelector<HTMLElement>('.file-editor-highlight')!;
    const code = editor.querySelector<HTMLElement>('.file-editor-highlight > code')!;
    const textarea = editor.querySelector<HTMLTextAreaElement>('textarea')!;
    const metrics = (element: HTMLElement) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return {
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
        top: Math.round(rect.top * 100) / 100,
      };
    };
    const base = metrics(textarea);
    return {
      fontSize: base.fontSize,
      lineHeight: base.lineHeight,
      lineNumbersMatch: JSON.stringify(metrics(lineNumbers)) === JSON.stringify(base),
      highlightMatch: JSON.stringify(metrics(highlight)) === JSON.stringify(base),
      codeMatch: JSON.stringify(metrics(code)) === JSON.stringify(base),
      leftMatch: Math.round(code.getBoundingClientRect().left * 100) === Math.round(textarea.getBoundingClientRect().left * 100),
    };
  })).toEqual({
    fontSize: '14px',
    lineHeight: '20px',
    lineNumbersMatch: true,
    highlightMatch: true,
    codeMatch: true,
    leftMatch: true,
  });
  await page.getByRole('treeitem', { name: 'greeting.txt', exact: true }).click();
  await expect(page.locator('.file-content')).toContainText('after desktop');
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await expect(page.locator('.chat-title')).toHaveText('Desktop integration');
  const composer = page.locator('.workspace').getByLabel('消息输入');
  await composer.fill('@greet');
  const picker = page.locator('.workspace-picker');
  await expect(picker).toBeVisible();
  await expect(picker.locator('.workspace-picker-heading')).toHaveCount(0);
  await expect(picker.getByRole('option')).toHaveCount(1);
  expect(await picker.evaluate((element) => {
    const menu = getComputedStyle(element);
    const option = element.querySelector('[role="option"]')!;
    const row = getComputedStyle(option);
    const menuRect = element.getBoundingClientRect();
    const composerRect = element.closest('.composer')!.getBoundingClientRect();
    return {
      border: menu.borderWidth,
      radius: menu.borderRadius,
      padding: menu.padding,
      shadow: menu.boxShadow,
      fontSize: menu.fontSize,
      fontWeight: menu.fontWeight,
      gap: Math.round((composerRect.top - menuRect.bottom) * 10_000) / 10_000,
      rowHeight: row.height,
      rowPadding: row.padding,
      rowRadius: row.borderRadius,
    };
  })).toEqual({
    border: '1px',
    radius: '20px',
    padding: '4px',
    shadow: 'none',
    fontSize: '13px',
    fontWeight: '430',
    gap: 4,
    rowHeight: '28.5625px',
    rowPadding: '5px 8px',
    rowRadius: '15px',
  });
  await page.getByRole('option', { name: 'greeting.txt 项目文件' }).click();
  await expect(page.getByLabel('移除引用 greeting.txt')).toBeVisible();
  const firstCall = modelPause();
  const secondThought = modelPause();
  const secondCall = modelPause();
  model.enqueue(
    { type: 'tool', name: 'read', arguments: { path: 'greeting.txt' }, reasoning: '**Checking the file**', waitAfterReasoning: firstCall.promise },
    {
      type: 'tool', name: 'bash',
      arguments: { command: "while [ ! -f .release-grouped-tool ]; do sleep 0.1; done; printf 'grouped-tool-output\\n'; seq 42" },
      reasoning: '**Checking the result**\n\nComparing details on another line.', waitBeforeReply: secondThought.promise,
      waitAfterReasoning: secondCall.promise,
    },
    { type: 'tool', name: 'write', arguments: { path: 'tool-summary.txt', content: 'Edited by the tool\n' } },
    { type: 'text', text: 'Desktop streamed answer with the real file.' },
  );
  await composer.fill('Read the attached greeting');
  await page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true }).click();
  await model.waitForRequests(1);
  expect(model.requests[0]).toMatchObject({ model: 'other', reasoning_effort: 'medium' });
  const transcript = page.getByLabel('主会话消息');
  const toolGroup = transcript.locator('.tool-group');
  const groupToggle = toolGroup.locator('.tool-group-toggle');
  const toolRows = toolGroup.locator('.tool-group-body > *');
  const firstTool = toolGroup.locator('.tool-card[data-tool-name="read"]');
  try {
    await expect(groupToggle).toHaveText('Checking the file');
    await expect(groupToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(groupToggle).toBeDisabled();
    const groupElement = await toolGroup.elementHandle();
    firstCall.resolve();
    await expect(toolGroup).toHaveAttribute('data-tool-count', '1');
    await groupToggle.click();
    await firstTool.locator(':scope > summary').click();
    await expect(firstTool).toHaveAttribute('open', '');
    const groupLeft = (await groupToggle.boundingBox())!.x;
    const toolLeft = (await firstTool.boundingBox())!.x;
    const outputPanel = firstTool.locator('.tool-details > .tool-detail-panel').first();
    const detailsLeft = (await outputPanel.boundingBox())!.x;
    expect(Math.round(toolLeft - groupLeft)).toBe(24);
    expect(Math.round(detailsLeft - toolLeft)).toBe(24);
    await expect(outputPanel.locator('.tool-detail-label')).toHaveText('纯文本');
    await expect(firstTool.locator('.tool-details')).toHaveCSS('padding-left', '24px');
    await expect(firstTool.locator('.tool-details')).toHaveCSS('padding-top', '4px');
    await expect(outputPanel).toHaveCSS('border-radius', '12.5px');
    await expect(toolGroup.locator('.tool-group-body')).toHaveCSS('padding-top', '12px');
    await expect(toolGroup.locator('.tool-group-body')).toHaveCSS('row-gap', '12px');
    await expect(outputPanel.locator('.tool-detail-label')).toHaveCSS('height', '36px');
    await expect(outputPanel.locator('.tool-detail-source')).toHaveCSS('max-height', '331px');
    await expect(outputPanel.locator('.tool-detail-source')).toHaveCSS('overflow-y', 'auto');
    await expect(groupToggle).toHaveText('已读取 greeting.txt');
    secondThought.resolve();
    await expect(groupToggle).toHaveText('Checking the result…');
    await expect(groupToggle.locator('.truncate')).toHaveCSS('white-space', 'nowrap');
    await expect(groupToggle.locator('.truncate')).toHaveCSS('text-overflow', 'ellipsis');
    await expect(toolRows).toHaveCount(1);
    await expect(firstTool).toBeVisible();
    await expect(toolGroup.locator('.tool-group-body')).not.toContainText(/Checking the result|Comparing details/);
    secondCall.resolve();
    await expect(groupToggle).toContainText('正在运行 while');
    await expect(toolGroup).toHaveCount(1);
    await expect(toolRows).toHaveCount(2);
    await groupToggle.click();
    await expect(groupToggle).toHaveAttribute('aria-expanded', 'false');
    expect(await groupElement!.evaluate(element => element.isConnected)).toBe(true);
  } finally {
    firstCall.resolve();
    secondThought.resolve();
    secondCall.resolve();
    await writeFile(join(cwd, '.release-grouped-tool'), '');
  }
  await expect(transcript).toContainText('Desktop streamed answer with the real file.');
  await expect(toolGroup).toHaveCount(1);
  await expect(toolGroup).toHaveAttribute('data-tool-count', '3');
  await expect(groupToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(groupToggle).toHaveText('编辑了文件读取文件运行了命令');
  await expect(groupToggle.locator('.reference-icon').first()).toHaveAttribute('style', /message-edit\.svg/);
  await page.mouse.move(0, 0);
  await expect(groupToggle.locator('.tool-group-chevron')).toHaveCSS('opacity', '0');
  await groupToggle.click();
  await expect(toolRows).toHaveCount(3);
  expect(await toolRows.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-tool-name')))).toEqual([
    'read', 'bash', 'write',
  ]);
  expect(await readFile(join(cwd, 'tool-summary.txt'), 'utf8')).toBe('Edited by the tool\n');
  await expect(toolGroup).not.toContainText('Checking the file');
  await expect(toolGroup).not.toContainText('Checking the result');
  await expect(firstTool).toHaveAttribute('open', '');
  await expect(firstTool.locator('.tool-details')).toContainText('after desktop');
  const firstSummary = firstTool.locator(':scope > summary');
  expect(await firstSummary.getAttribute('title')).toBeNull();
  const readPanel = firstTool.locator('.tool-details > .tool-detail-panel');
  const readSource = readPanel.locator('.tool-detail-source');
  const headerBox = (await groupToggle.boundingBox())!;
  const firstRowBox = (await firstSummary.boundingBox())!;
  expect(firstRowBox.y - headerBox.y - headerBox.height).toBe(12);
  expect(firstRowBox.height).toBe(21);
  const lineAdvance = await readSource.locator('code').evaluate(node => {
    const text = node.firstChild!;
    const range = document.createRange();
    const secondLine = (text.textContent ?? '').indexOf('\n') + 1;
    range.setStart(text, 0);
    range.setEnd(text, 1);
    const firstTop = range.getBoundingClientRect().top;
    range.setStart(text, secondLine);
    range.setEnd(text, secondLine + 1);
    return range.getBoundingClientRect().top - firstTop;
  });
  expect(lineAdvance).toBe(22);
  await readPanel.screenshot({ path: test.info().outputPath('generic-tool-card.png') });
  const argumentsDisclosure = firstTool.locator('.tool-arguments');
  const argumentsPanel = argumentsDisclosure.locator('.tool-detail-panel');
  const argumentsToggle = argumentsDisclosure.locator('summary[aria-label="查看工具参数"]');
  const panelBox = (await readPanel.boundingBox())!;
  const toggleBox = (await argumentsToggle.boundingBox())!;
  expect(toggleBox.x).toBe(panelBox.x);
  expect(toggleBox.y - (panelBox.y + panelBox.height)).toBe(4);
  await expect(argumentsPanel).toBeHidden();
  await argumentsToggle.click();
  await expect(argumentsPanel).toBeVisible();
  await expect(argumentsPanel.locator('.tool-detail-source')).toContainText('greeting.txt');
  await argumentsToggle.click();
  const bashTool = toolGroup.locator('.tool-card[data-tool-name="bash"]');
  const bashSummary = bashTool.locator(':scope > summary');
  const toolEnd = (await firstTool.boundingBox())!;
  expect((await bashSummary.boundingBox())!.y - toolEnd.y - toolEnd.height).toBe(12);
  await firstSummary.click();
  expect((await bashSummary.boundingBox())!.y - firstRowBox.y).toBe(33);
  await bashSummary.click();
  const bashPanel = bashTool.locator('.tool-shell-panel');
  const bashOutput = bashPanel.locator('.tool-shell-output');
  await expect(bashPanel.locator('.tool-detail-label')).toHaveText('Shell');
  await expect(bashPanel.locator('.tool-shell-command')).toContainText('seq 42');
  await expect(bashPanel.locator('.tool-shell-status')).toHaveText('成功');
  await expect(bashOutput).toHaveCSS('max-height', '144px');
  await expect(bashOutput).toContainText('grouped-tool-output');
  expect(await bashOutput.evaluate(node => node.scrollHeight)).toBeGreaterThan(144);
  await bashOutput.evaluate(node => { node.scrollTop = -node.scrollHeight; });
  expect(await bashOutput.evaluate(node => node.scrollTop)).toBeLessThan(0);
  await bashPanel.screenshot({ path: test.info().outputPath('shell-tool-card.png') });
  await groupToggle.click();
  await expect(groupToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toolGroup.locator('.tool-group-body')).toBeHidden();
  expect(JSON.stringify(model.requests[0]?.messages)).toContain('after desktop');

  await modelPicker.click();
  await page.getByRole('button', { name: '恢复默认', exact: true }).click();
  await expect(modelPicker).toContainText('Local integration fixture高');
  await expect.poll(async () => (await page.evaluate(
    () => window.echora.request<SessionRecord[]>('GET', '/sessions'),
  )).find(session => session.id === main.id)?.modelOverride).toBe(null);
  await page.keyboard.press('Escape');

  const requestsBeforeSlowResponse = model.requests.length;
  model.enqueue({ type: 'hold', text: 'A response waiting for interruption.' });
  await composer.fill('Start a slow response');
  await page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true }).click();
  await model.waitForRequests(requestsBeforeSlowResponse + 1);
  expect(model.requests.at(-1)).toMatchObject({ model: 'test', reasoning_effort: 'high' });
  await expect(page.getByLabel('主会话消息')).toContainText('A response waiting for interruption.');
  await page.locator('.workspace').getByRole('button', { name: '停止运行', exact: true }).click();
  await expect.poll(async () => page.evaluate(async id =>
    (await window.echora.request<Array<{ status: string }>>('GET', `/sessions/${id}/tasks`)).at(-1)?.status, main.id)).toBe('aborted');
  await composer.fill('/');
  await expect(page.getByRole('listbox', { name: '输入候选' })).toBeVisible();
  await page.getByRole('option').filter({ hasText: '/continue' }).click();
  model.enqueue({ type: 'text', text: 'Continued from the interrupted desktop task.' });
  const requestsBeforeContinue = model.requests.length;
  await page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByLabel('主会话消息')).toContainText('Continued from the interrupted desktop task.');
  await model.waitForRequests(requestsBeforeContinue + 1);
  expect(model.requests.at(-1)).toMatchObject({ model: 'test', reasoning_effort: 'high' });

  await addWorkspaceTool(page, '终端');
  const terminal = page.getByLabel('内置终端', { exact: true });
  await expect(terminal).toHaveAttribute('aria-busy', 'false');
  await terminal.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type("printf 'terminal-%s\\n' \"$((6*7))\"");
  await page.keyboard.press('Enter');
  await expect(terminal.locator('.xterm-rows')).toContainText('terminal-42');
  await addWorkspaceTool(page, 'Diff');
  await expect(page.getByRole('tabpanel', { name: '变更', exact: true })).toContainText('after desktop');
  await page.screenshot({ path: test.info().outputPath('desktop-workspace.png') });
  await copyFile(test.info().outputPath('desktop-workspace.png'), test.info().outputPath('echora-desktop-workspace.png'));
  await page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('treeitem', { name: 'pixel.png', exact: true }).click();
  await expect(page.getByRole('img', { name: 'pixel.png', exact: true })).toBeVisible();
  await expect.poll(async () => page.getByRole('img', { name: 'pixel.png', exact: true }).evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1);
  await page.getByRole('button', { name: '预览 pixel.png', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '返回', exact: true }).click();

  await addWorkspaceTool(page, '浏览器');
  const activeBrowser = page.locator('.panel-tool-content:not([hidden])');
  await activeBrowser.getByLabel('浏览器地址').fill(browserUrl);
  await activeBrowser.getByLabel('浏览器地址').press('Enter');
  await expect.poll(async () => desktop.evaluate(({ webContents }, url) =>
    webContents.getAllWebContents().find(contents => contents.getURL() === url)?.getTitle(), browserUrl)).toBe('Echora browser fixture');
  expect(await desktop.evaluate(async ({ webContents }, url) =>
    webContents.getAllWebContents().find(contents => contents.getURL() === url)!.executeJavaScript('typeof window.echora'), browserUrl)).toBe('undefined');
  expect(await desktop.evaluate(async ({ session }, url) =>
    (await session.fromPartition('persist:echora-browser').cookies.get({ url })).some(cookie => cookie.name === 'echora-e2e'), browserUrl)).toBe(true);
  const childCount = await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.contentView.children.length);
  await composer.fill('/new');
  await page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect.poll(() => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.contentView.children.length)).toBe(childCount - 1);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect.poll(() => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.contentView.children.length)).toBe(childCount);
  await expect(activeBrowser.getByLabel('浏览器地址')).toHaveValue(browserUrl);

  await activeBrowser.getByRole('button', { name: '浏览器选项', exact: true }).click();
  await activeBrowser.getByRole('menuitem', { name: '截取屏幕截图', exact: true }).click();
  const browserShotViewer = page.getByRole('dialog', { name: '图片预览', exact: true });
  await expect(browserShotViewer).toBeVisible();
  await browserShotViewer.getByRole('button', { name: '添加到输入区', exact: true }).click();
  await expect(page.locator('.image-viewer-toast[role="status"]')).toContainText('已添加到输入区');
  await page.keyboard.press('Escape');
  await expect(browserShotViewer).toHaveCount(0);
  await expect(page.locator('.composer-attachment-preview')).toHaveCount(1);
  await page.locator('.composer-attachment-remove').click({ force: true });
  await expect(page.locator('.composer-attachment-preview')).toHaveCount(0);

  await addWorkspaceTool(page, '讨论');
  await expect(page.locator('.side-chat').getByLabel('消息输入', { exact: true })).toBeVisible();
  model.enqueue({ type: 'text', text: 'Side chat has independent context.' });
  await page.locator('.side-chat').getByLabel('消息输入').fill('Discuss an alternative implementation');
  await page.locator('.side-chat').getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByLabel('讨论消息')).toContainText('Side chat has independent context.');
  expect(JSON.stringify(model.requests.at(-1)?.messages)).not.toContain('Read the attached greeting');
  await page.getByText('将讨论结果交给主会话', { exact: true }).click();
  await page.getByLabel('讨论交接内容').fill('Use the conclusion from our side discussion.');
  model.enqueue({ type: 'text', text: 'Main accepted the explicit discussion handoff.' });
  await page.getByRole('button', { name: '确认交接', exact: true }).click();
  await expect(page.getByLabel('主会话消息')).toContainText('Main accepted the explicit discussion handoff.');
  const all = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
  expect(all.filter(session => session.kind === 'side_chat' && session.parentSessionId === main.id)).toHaveLength(1);

  const originalIdentity = await page.evaluate(() => window.echora.bootstrap());
  const oldEndpoint = JSON.parse(await readFile(join(originalIdentity.dataDir, 'server.json'), 'utf8')) as { url: string; token: string; pid: number };
  const requestsBeforeReconnect = model.requests.length;
  await expect.poll(async () => page.evaluate(async () =>
    (await window.echora.request<Array<{ status: string }>>('GET', '/tasks'))
      .filter(task => task.status === 'running' || task.status === 'queued').length)).toBe(0);
  const tasksBeforeReconnect = await page.evaluate(() => window.echora.request<Array<{ id: string }>>('GET', '/tasks'));
  await fetch(`${oldEndpoint.url}/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${oldEndpoint.token}` } });
  await expect.poll(async () => {
    try { await readFile(join(originalIdentity.dataDir, 'server.json')); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
  }).toBe(true);
  await expect(page.locator('.workspace .stream-error')).toBeVisible();
  await page.locator('.workspace .stream-error').getByRole('button', { name: '重新连接', exact: true }).click();
  await expect(page.locator('.workspace .stream-error')).toHaveCount(0);
  await expect(page.getByLabel('主会话消息')).toContainText('Main accepted the explicit discussion handoff.');
  const newEndpoint = JSON.parse(await readFile(join(originalIdentity.dataDir, 'server.json'), 'utf8')) as { token: string; pid: number };
  expect(newEndpoint.pid).not.toBe(oldEndpoint.pid);
  expect(newEndpoint.token).not.toBe(oldEndpoint.token);
  expect(model.requests).toHaveLength(requestsBeforeReconnect);
  expect(await page.evaluate(() => window.echora.request<Array<{ id: string }>>('GET', '/tasks'))).toEqual(tasksBeforeReconnect);
  expect((await page.evaluate(() => window.echora.bootstrap())).clientId).toBe(originalIdentity.clientId);
  model.enqueue({ type: 'text', text: 'Resumed after reconnecting with the replacement server.' });
  await composer.fill('Continue after server restart');
  await page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByLabel('主会话消息')).toContainText('Resumed after reconnecting with the replacement server.');

  await page.getByRole('button', { name: '打开会话搜索', exact: true }).click();
  await page.getByRole('combobox', { name: 'Search chats', exact: true }).fill('no-matching-conversation');
  await expect(page.getByText('No matches', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Search chats', exact: true }).clear();
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.getByLabel('主会话消息')).toContainText('Desktop streamed answer with the real file.');
  await expect(page.getByLabel('主会话消息')).toContainText('Main accepted the explicit discussion handoff.');
  await expect(page.getByLabel('工作区面板', { exact: true })).toBeVisible();
  await addWorkspaceTool(page, '终端');
  const restoredTerminal = page.getByLabel('内置终端', { exact: true });
  await expect(restoredTerminal).toContainText('terminal-42');
  await restoredTerminal.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type("printf 'terminal-resume-%s\\n' \"$((40+3))\"");
  await page.keyboard.press('Enter');
  await expect(restoredTerminal.locator('.xterm-rows')).toContainText('terminal-resume-43');
  await expect(page.locator('.navigation-rail-item')).toHaveCount(6);
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Desktop project', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '待执行队列', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '执行中', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '已完成', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '切换侧边栏', exact: true })).toBeVisible();
  await expect(page.locator('.app')).not.toHaveClass(/sidebar-hidden/);
  expect(Math.round((await page.locator('.board-sidebar').boundingBox())?.x ?? 0)).toBe(52);
  expect(Math.round((await page.locator('.board-sidebar').boundingBox())?.width ?? 0)).toBe(288);
  await expect(page.locator('.board-page')).toContainText('Continue after server restart');
  await page.getByRole('button', { name: '切换侧边栏', exact: true }).click();
  await expect(page.locator('.app')).toHaveClass(/sidebar-hidden/);
  await expect(page.locator('.board-sidebar')).toBeHidden();
  await page.getByRole('button', { name: '插件', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Custom', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '切换侧边栏', exact: true })).toBeVisible();
  await expect(page.locator('.app')).toHaveClass(/sidebar-hidden/);
  await expect(page.locator('.custom-page-sidebar')).toBeHidden();
  await page.getByRole('button', { name: '切换侧边栏', exact: true }).click();
  await expect(page.locator('.app')).not.toHaveClass(/sidebar-hidden/);
  await expect(page.locator('.custom-page-sidebar')).toBeVisible();
  await expect.poll(async () => Math.round((await page.locator('.custom-page-sidebar').boundingBox())?.x ?? 0)).toBe(52);
  expect(Math.round((await page.locator('.custom-page-sidebar').boundingBox())?.width ?? 0)).toBe(288);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.locator('.reference-settings-navigation').getByRole('button', { name: '外观', exact: true }).click();
  await page.getByRole('button', { name: '深色主题', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('spinbutton', { name: '界面字号', exact: true }).fill('15');
  await page.getByRole('spinbutton', { name: '代码字体大小', exact: true }).fill('13');
  await page.getByRole('button', { name: '返回应用', exact: true }).click();

  await page.evaluate(id => localStorage.setItem('echora.activeSession', id), main.id);
  await page.reload();
  await expect(page.locator('.chat-title')).toHaveText('Desktop integration');

  const diagramPngDataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 80;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#2563eb';
    ctx.fillRect(0, 0, 120, 80);
    return canvas.toDataURL('image/png');
  });
  await writeFile(
    join(cwd, 'diagram.png'),
    Buffer.from(diagramPngDataUrl.slice('data:image/png;base64,'.length), 'base64'),
  );

  await composer.focus();
  await composer.fill('@diagram.png');
  await page.getByRole('option', { name: 'diagram.png 项目文件', exact: true }).click();
  const composerPreview = page.locator('.composer').getByRole('button', { name: '预览 diagram.png', exact: true });
  await expect(composerPreview).toBeVisible();
  await composerPreview.click();

  const diagramViewer = page.getByRole('dialog', { name: '图片预览', exact: true });
  await expect(diagramViewer).toBeVisible();
  await diagramViewer.getByRole('button', { name: 'diagram.png 的文件操作', exact: true }).click();
  const fileMenu = diagramViewer.getByRole('menu', { name: '图像操作', exact: true });
  await expect(fileMenu).toContainText('diagram.png');
  await expect(fileMenu).toContainText('路径');
  await diagramViewer.getByRole('button', { name: 'diagram.png 的文件操作', exact: true }).click();
  await expect(fileMenu).toHaveCount(0);

  await diagramViewer.getByTitle('标注', { exact: true }).click();
  await diagramViewer.getByRole('button', { name: '形状', exact: true }).click();
  await diagramViewer.getByRole('menuitemradio', { name: '矩形', exact: true }).click();
  const layerBox = (await diagramViewer.locator('.image-viewer-interaction-layer').boundingBox())!;
  expect(layerBox).toBeTruthy();
  await page.mouse.move(layerBox.x + layerBox.width * 0.25, layerBox.y + layerBox.height * 0.25);
  await page.mouse.down();
  await page.mouse.move(layerBox.x + layerBox.width * 0.75, layerBox.y + layerBox.height * 0.75, { steps: 8 });
  await page.mouse.up();
  await expect(diagramViewer.locator('.image-viewer-annotations rect:not(.image-viewer-selection-box)')).toHaveCount(1);
  await diagramViewer.locator('.image-viewer-save').click();
  await expect(page.locator('.image-viewer-toast[role="status"]')).toContainText('已保存标注');

  await diagramViewer.getByRole('button', { name: '添加评论', exact: true }).click();
  await page.mouse.click(layerBox.x + layerBox.width * 0.5, layerBox.y + layerBox.height * 0.5);
  await diagramViewer.getByLabel('添加评论', { exact: true }).fill('检查间距');
  await diagramViewer.getByRole('button', { name: '发送', exact: true }).click();
  await expect(diagramViewer.locator('.image-viewer-comment-pin')).toHaveCount(1);
  await expect(diagramViewer.getByRole('button', { name: '评论 1: 检查间距', exact: true })).toBeVisible();

  await diagramViewer.getByRole('button', { name: '在侧面板中打开', exact: true }).click();
  await expect(diagramViewer).toHaveCount(0);
  const compactDiagram = page.locator('.image-viewer.is-compact');
  await expect(compactDiagram).toBeVisible();
  await expect(compactDiagram.locator('.image-viewer-comment-pin')).toHaveText('1');

  model.enqueue({ type: 'text', text: 'Reviewed annotated diagram.' });
  await composer.fill('请查看标注图');
  await page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByLabel('主会话消息')).toContainText('Reviewed annotated diagram.');
  const lastUserContent = model.requests.at(-1)?.messages.findLast(message => message.role === 'user')?.content;
  expect(Array.isArray(lastUserContent)).toBe(true);
  const textParts = (lastUserContent as Array<{ type: string; text?: string }>)
    .filter(part => part.type === 'text')
    .map(part => part.text ?? '')
    .join('\n');
  const imageParts = (lastUserContent as Array<{ type: string; image_url?: { url: string } }>)
    .filter(part => part.type === 'image_url');
  expect(textParts).toContain('diagram.png');
  expect(textParts).not.toContain('data:image/');
  expect(textParts).not.toContain('base64');
  expect(imageParts).toHaveLength(1);
  expect(imageParts[0]?.image_url?.url).toMatch(/^data:image\/png;base64,/);

  await page.reload();
  await expect(page.getByLabel('主会话消息')).toContainText('Reviewed annotated diagram.');
  await expect(compactDiagram).toBeVisible();
  await expect(compactDiagram.getByRole('button', { name: '评论 1: 检查间距', exact: true })).toBeVisible();
  await compactDiagram.getByTitle('标注', { exact: true }).click();
  await expect(compactDiagram.locator('.image-viewer-annotations rect:not(.image-viewer-selection-box)')).toHaveCount(1);
  await page.getByRole('button', { name: /^关闭.*diagram\.png.*标签页$/ }).click();
  await expect(compactDiagram).toHaveCount(0);

  await page.getByLabel('主会话消息').getByRole('button', { name: '预览 diagram.png', exact: true }).click();
  await expect(diagramViewer).toBeVisible();
  await expect(diagramViewer.getByRole('button', { name: '评论 1: 检查间距', exact: true })).toBeVisible();
  await diagramViewer.getByTitle('标注', { exact: true }).click();
  await expect(diagramViewer.locator('.image-viewer-annotations rect:not(.image-viewer-selection-box)')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(diagramViewer).toHaveCount(0);

  const worker = await page.evaluate(async input => window.echora.request<SessionRecord>('POST', '/sessions', {
    cwd: input.cwd, parentSessionId: input.parentId, kind: 'worker', title: 'Worker inspection',
    model: { provider: 'echora-test', modelId: 'test' },
  }), { cwd, parentId: main.id });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await page.evaluate(() => ({
    ui: getComputedStyle(document.documentElement).getPropertyValue('--ui-font-size').trim(),
    code: getComputedStyle(document.documentElement).getPropertyValue('--code-font-size').trim(),
  }))).toEqual({ ui: '15px', code: '13px' });
  await page.evaluate(id => localStorage.setItem('echora.activeSession', id), worker.id);
  await page.reload();
  await expect(page.getByText('Worker 详情只读。请在主会话中向 orchestrator 发送指令。', { exact: true })).toBeVisible();
  await expect(page.locator('.workspace').getByLabel('消息输入')).toHaveCount(0);
  expect(await page.evaluate(async id => {
    try { await window.echora.request('POST', `/sessions/${id}/prompts`, { clientId: 'e2e', text: 'Rejected direct instruction' }); return 'accepted'; }
    catch (error) { return String(error); }
  }, worker.id)).toContain('read-only');

  await page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '看板', exact: true }).click();
  const boardToggle = page.getByRole('button', { name: '切换侧边栏', exact: true });
  const boardSidebar = page.locator('.board-sidebar');
  await expect(boardSidebar).toBeVisible();
  await expect(boardSidebar.getByRole('button', { name: 'GitHub 凭据', exact: true })).toBeVisible();
  await expect(boardSidebar.getByRole('button', { name: /代码审查/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '待执行队列', exact: true })).toBeVisible();
  const mainBefore = await page.locator('.board-main').boundingBox();
  await expect(boardToggle).toBeVisible();
  await boardToggle.click();
  await expect(page.locator('.app')).toHaveClass(/sidebar-hidden/);
  await expect(boardSidebar).toBeHidden();
  const mainAfter = await page.locator('.board-main').boundingBox();
  expect(mainAfter!.width).toBeGreaterThan(mainBefore!.width);
  await boardToggle.click();
  await expect(page.locator('.app')).not.toHaveClass(/sidebar-hidden/);
  await expect(boardSidebar).toBeVisible();
  await page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '首页', exact: true }).click();
  await expect(page.locator('.recent-section')).toBeVisible();
}

async function clickWindowContent(desktop: ElectronApplication, point: { x: number; y: number }): Promise<void> {
  await desktop.evaluate(({ BrowserWindow }, point) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    contents.sendInputEvent({ type: 'mouseMove', ...point });
    contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
  }, point);
}

async function verifySidebarChatPlacement(page: Page, cwd: string, model: Awaited<ReturnType<typeof startLocalModel>>) {
  const recent = page.locator('.recent-section');
  const project = page.locator('.project-group').filter({ has: page.getByRole('button', { name: 'Desktop project', exact: true }) });
  const composer = page.locator('.workspace').getByLabel('消息输入', { exact: true });
  const send = page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true });
  const openRecentDraft = () => recent.getByRole('button', { name: '新聊天', exact: true }).click();
  const openRecentOptions = () => recent.getByRole('button', { name: '聊天侧边栏选项', exact: true }).click();

  await openRecentDraft();
  await composer.fill('Standalone chat using the project folder');
  await openRecentOptions();
  await page.getByRole('menuitem', { name: '选择工作目录…', exact: true }).click();
  await expect(page.getByRole('button', { name: '选择工作目录', exact: true })).toHaveText('project');
  await expect(composer).toHaveValue('Standalone chat using the project folder');
  model.enqueue({ type: 'text', text: 'Standalone chat saved.' });
  await send.click();
  await expect(page.getByLabel('主会话消息')).toContainText('Standalone chat saved.');

  await project.locator('.project-row').hover();
  await project.getByRole('button', { name: '在 Desktop project 中开始新聊天', exact: true }).click();
  await composer.fill('Chat created through the project');
  model.enqueue({ type: 'text', text: 'Project chat saved.' });
  await send.click();
  await expect(page.getByLabel('主会话消息')).toContainText('Project chat saved.');

  const canonicalCwd = await realpath(cwd);
  const sessions = await page.evaluate(() => window.echora.request<SessionRecord[]>('GET', '/sessions'));
  const standalone = sessions.find(session => session.title === 'Standalone chat using the project folder')!;
  const bound = sessions.find(session => session.title === 'Chat created through the project')!;
  expect([standalone.cwd, bound.cwd]).toEqual([canonicalCwd, canonicalCwd]);

  await page.reload();
  const row = (id: string) => `[data-session-id="${id}"]`;
  await expect(project.locator(row(bound.id))).toBeVisible();
  await expect(recent.locator(row(bound.id))).toHaveCount(0);
  await expect(recent.locator(row(standalone.id))).toBeVisible();
  await expect(project.locator(row(standalone.id))).toHaveCount(0);
  await openRecentDraft();
  await expect(page.getByRole('button', { name: '选择工作目录', exact: true })).toHaveText('project');
  await openRecentOptions();
  await page.getByRole('menuitem', { name: '使用主目录', exact: true }).click();
  await expect(page.getByRole('button', { name: '选择项目', exact: true })).toHaveText('选择项目');
  await expect(recent.locator(row(standalone.id))).toBeVisible();
}

async function addWorkspaceTool(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: '新标签页', exact: true }).click();
  if (name === '浏览器') {
    await expect(page.getByRole('tab', { name: '新标签页', exact: true }).last()).toHaveAttribute('aria-selected', 'true');
    return;
  }
  const toolName = name === 'Diff' ? '变更' : name;
  const browserToolName = name === '讨论' ? '侧边聊天' : toolName;
  await page.getByRole('button', { name: browserToolName, exact: true }).click();
  if (name === '终端') await expect(page.getByLabel('内置终端', { exact: true })).toBeVisible();
  else await expect(page.getByRole('tab', { name: name === '讨论' ? '侧边聊天' : toolName, exact: true })).toHaveAttribute('aria-selected', 'true');
}

test('running tool groups expand without jitter and command details expand downward without hover titles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-tool-scroll-'));
  const now = new Date().toISOString();
  const session: SessionRecord = {
    id: '88d7c6b1-9275-4d85-a7f1-61b5b9e84001',
    cwd: root,
    title: 'Running tool group test',
    kind: 'orchestrator',
    parentSessionId: null,
    sessionFile: null,
    model: null,
    modelOverride: null,
    thinkingLevel: null,
    createdAt: now,
    updatedAt: now,
  };
  let task: TaskRecord = {
    id: 'task-running-1',
    sessionId: session.id,
    clientId: 'desktop',
    kind: 'prompt',
    text: '深入分析当前项目',
    status: 'running',
    error: null,
    createdAt: now,
    finishedAt: null,
  };
  const projector = new ConversationProjector();
  const events: EventRecord[] = [];
  const sseClients = new Set<ServerResponse>();
  let lastListUpdateId: number | null = null;

  const pushEvent = (type: string, data: unknown) => {
    const event: EventRecord = {
      id: events.length + 1,
      sessionId: session.id,
      taskId: task.id,
      type,
      data,
      createdAt: new Date().toISOString(),
    };
    events.push(event);
    projector.apply(event);
    if (type.startsWith('task.') || type === 'session.updated') {
      lastListUpdateId = event.id;
    }
    const payload = `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      if (!client.writableEnded) client.write(payload);
    }
  };

  pushEvent('task.queued', { ...task, status: 'queued' });
  pushEvent('task.started', task);
  for (let i = 1; i <= 24; i++) {
    const toolCallId = `bash-${i}`;
    pushEvent('pi.tool_execution_start', {
      toolCallId,
      toolName: 'bash',
      args: { command: `cd ${root} && grep -n "pattern-${i}" renderer/Conversation.tsx` },
    });
    pushEvent('pi.tool_execution_end', {
      toolCallId,
      result: `match-${i}\nline-${i}`,
      isError: false,
    });
  }
  pushEvent('pi.tool_execution_start', {
    toolCallId: 'bash-25',
    toolName: 'bash',
    args: { command: `cd ${root} && grep -n "active-command" renderer/Conversation.tsx` },
  });
  pushEvent('pi.message_start', {
    message: {
      role: 'assistant',
      timestamp: 100,
      content: [{ type: 'thinking', thinking: '**正在检查项目文件**' }],
    },
  });

  const server = createServer((request, reply) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', apiVersion: SERVER_API_VERSION }));
      return;
    }
    if (url.pathname === '/sessions') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([session]));
      return;
    }
    if (url.pathname === '/tasks') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{
        id: task.id,
        sessionId: task.sessionId,
        kind: task.kind,
        status: task.status,
        error: task.error,
        createdAt: task.createdAt,
        finishedAt: task.finishedAt,
        title: task.text,
      }]));
      return;
    }
    if (url.pathname === '/models') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: [], defaultModel: null, defaultThinkingLevel: 'off' }));
      return;
    }
    if (url.pathname === `/sessions/${session.id}/conversation`) {
      const history = { ...projector.snapshot(), cursor: events.length, lastListUpdateId };
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(history));
      return;
    }
    if (url.pathname === `/sessions/${session.id}/events/stream`) {
      const after = Number(url.searchParams.get('after') ?? '0');
      reply.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      reply.write(': connected\n\n');
      for (const event of events) {
        if (event.id > after) {
          reply.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
      }
      sseClients.add(reply);
      request.on('close', () => { sseClients.delete(reply); });
      return;
    }
    reply.writeHead(404).end();
  });

  let desktop: ElectronApplication | null = null;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('Expected local server TCP address');
    await writeFile(join(root, 'server.json'), JSON.stringify({
      url: `http://127.0.0.1:${address.port}`,
      token: 'echora-tool-scroll-test-token-0123456789',
      pid: process.pid,
    }));
    desktop = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, { ECHORA_DATA_DIR: root, ECHORA_USER_DATA_DIR: join(root, 'desktop') }),
    });
    const page = await desktop.firstWindow();
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
    await page.evaluate(id => localStorage.setItem('echora.activeSession', id), session.id);
    await page.reload();

    const transcript = page.getByLabel('主会话消息');
    const toolGroup = transcript.locator('.tool-group');
    const groupToggle = toolGroup.locator('.tool-group-toggle');
    await expect(groupToggle).toHaveText('正在检查项目文件');
    await expect.poll(() => sseClients.size).toBeGreaterThan(0);

    // Bug 1: Expanding a running tool group must not jitter or jump to the bottom on live updates.
    const initialMetrics = await transcript.evaluate(el => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(initialMetrics.scrollTop).toBe(0);
    expect(initialMetrics.scrollHeight).toBeLessThanOrEqual(initialMetrics.clientHeight + 1);
    const toggleBoxBefore = (await groupToggle.boundingBox())!;

    await groupToggle.click();
    pushEvent('pi.message_update', {
      message: {
        role: 'assistant',
        timestamp: 100,
        content: [{ type: 'thinking', thinking: '**正在检查项目文件**\n\n第一行思考内容' }],
      },
    });
    pushEvent('pi.message_update', {
      message: {
        role: 'assistant',
        timestamp: 100,
        content: [{ type: 'thinking', thinking: '**正在检查项目文件**\n\n第一行思考内容\n第二行思考内容' }],
      },
    });
    await expect(groupToggle).toHaveText('正在检查项目文件…');
    await expect(toolGroup.locator('.tool-card')).toHaveCount(25);

    const expandedMetrics = await transcript.evaluate(el => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(expandedMetrics.scrollTop).toBe(0);
    expect(expandedMetrics.scrollHeight).toBeGreaterThan(expandedMetrics.clientHeight);
    const toggleBoxAfter = (await groupToggle.boundingBox())!;
    expect(Math.abs(toggleBoxAfter.y - toggleBoxBefore.y)).toBeLessThanOrEqual(1);

    // Bug 3: Collapsed tool call rows must not expose native hover tooltip titles.
    const summaries = toolGroup.locator('.tool-row-summary');
    expect(await summaries.evaluateAll(nodes => nodes.every(node => node.getAttribute('title') === null))).toBe(true);

    // Bug 2: Scroll to bottom so auto-follow re-engages, then expand a visible command row
    // while live events stream; it must expand downward without pushing upward.
    await transcript.evaluate(el => { el.scrollTop = el.scrollHeight - el.clientHeight; });
    await expect.poll(async () => transcript.evaluate(el =>
      Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight))).toBeLessThanOrEqual(8);

    const middleCard = toolGroup.locator('.tool-card').nth(18);
    const middleSummary = middleCard.locator(':scope > summary');
    const middleBefore = (await middleSummary.boundingBox())!;
    const transcriptBox = (await transcript.boundingBox())!;
    expect(middleBefore.y).toBeGreaterThanOrEqual(transcriptBox.y);
    expect(middleBefore.y + middleBefore.height).toBeLessThanOrEqual(transcriptBox.y + transcriptBox.height);
    const scrollTopBeforeMiddle = await transcript.evaluate(el => el.scrollTop);

    await middleSummary.click();
    pushEvent('pi.message_update', {
      message: {
        role: 'assistant',
        timestamp: 100,
        content: [{ type: 'thinking', thinking: '**正在检查项目文件 — 更新中**\n\n继续排查' }],
      },
    });
    pushEvent('pi.tool_execution_update', {
      toolCallId: 'bash-25',
      partialResult: 'streaming-line-1\nstreaming-line-2\n',
    });
    await expect(middleCard).toHaveAttribute('open', '');
    await expect(groupToggle).toHaveText('正在检查项目文件 — 更新中…');

    const scrollTopAfterMiddle = await transcript.evaluate(el => el.scrollTop);
    expect(Math.abs(scrollTopAfterMiddle - scrollTopBeforeMiddle)).toBeLessThanOrEqual(1);
    const middleAfter = (await middleSummary.boundingBox())!;
    expect(Math.abs(middleAfter.y - middleBefore.y)).toBeLessThanOrEqual(1);
    const middlePanelBox = (await middleCard.locator('.tool-shell-panel').boundingBox())!;
    expect(middlePanelBox.y).toBeGreaterThanOrEqual(middleAfter.y + middleAfter.height);

    // Also test expanding the actively running last command itself and streaming output lines.
    await transcript.evaluate(el => { el.scrollTop = el.scrollHeight - el.clientHeight; });
    await expect.poll(async () => transcript.evaluate(el =>
      Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight))).toBeLessThanOrEqual(8);

    const lastCard = toolGroup.locator('.tool-card').nth(24);
    const lastSummary = lastCard.locator(':scope > summary');
    const lastBefore = (await lastSummary.boundingBox())!;
    const scrollTopBeforeLast = await transcript.evaluate(el => el.scrollTop);

    await lastSummary.click();
    pushEvent('pi.tool_execution_update', {
      toolCallId: 'bash-25',
      partialResult: 'line-1\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8',
    });
    pushEvent('pi.message_update', {
      message: {
        role: 'assistant',
        timestamp: 100,
        content: [{ type: 'thinking', thinking: '**正在检查项目文件 — 收尾**\n\n等待命令完成' }],
      },
    });
    await expect(lastCard.locator('.tool-shell-output')).toContainText('line-8');

    const scrollTopAfterLast = await transcript.evaluate(el => el.scrollTop);
    expect(Math.abs(scrollTopAfterLast - scrollTopBeforeLast)).toBeLessThanOrEqual(1);
    const lastAfter = (await lastSummary.boundingBox())!;
    expect(Math.abs(lastAfter.y - lastBefore.y)).toBeLessThanOrEqual(1);
    const lastPanelBox = (await lastCard.locator('.tool-shell-panel').boundingBox())!;
    expect(lastPanelBox.y).toBeGreaterThanOrEqual(lastAfter.y + lastAfter.height);

    // Collapse the tool group and stream a long final assistant reply; auto-follow resumes.
    await transcript.evaluate(el => { el.scrollTop = 0; });
    await groupToggle.click();
    await expect(toolGroup.locator('.tool-group-body')).toBeHidden();
    await expect.poll(async () => transcript.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);

    pushEvent('pi.tool_execution_end', {
      toolCallId: 'bash-25',
      result: 'line-1\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8',
      isError: false,
    });
    const paragraphs = Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}: detailed analysis result.`).join('\n\n');
    pushEvent('pi.message_end', {
      message: {
        role: 'assistant',
        timestamp: 100,
        content: [{ type: 'text', text: paragraphs }],
      },
    });
    task = { ...task, status: 'completed', finishedAt: new Date().toISOString() };
    pushEvent('task.completed', task);

    await expect(transcript).toContainText('Paragraph 24: detailed analysis result.');
    await expect.poll(async () => transcript.evaluate(el =>
      Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight))).toBeLessThanOrEqual(8);
    expect(await transcript.evaluate(el => el.scrollTop)).toBeGreaterThan(0);

    // Verify conversation overlaps cleanly behind the top 22px of composer with no blur/fade mask,
    // leaks no text below or beside composer, aligns horizontally, adapts to dynamic composer height,
    // and leaves the home page composer placement intact.
    const workspace = page.locator('.workspace');
    const composerWrap = workspace.locator('.chat-main > .composer-wrap');
    const workspaceBox = (await workspace.boundingBox())!;
    const transcriptBottomBox = (await transcript.boundingBox())!;
    const composerInitialBox = (await composerWrap.boundingBox())!;
    const initialOverlap = (transcriptBottomBox.y + transcriptBottomBox.height) - composerInitialBox.y;
    expect(initialOverlap).toBeGreaterThanOrEqual(18);
    expect(initialOverlap).toBeLessThanOrEqual(26);
    expect((composerInitialBox.y + composerInitialBox.height) - (transcriptBottomBox.y + transcriptBottomBox.height)).toBeGreaterThan(50);
    expect((workspaceBox.y + workspaceBox.height) - (composerInitialBox.y + composerInitialBox.height)).toBeGreaterThanOrEqual(14);
    expect((workspaceBox.y + workspaceBox.height) - (composerInitialBox.y + composerInitialBox.height)).toBeLessThanOrEqual(18);

    const maskImage = await transcript.evaluate(el => {
      const style = getComputedStyle(el);
      return style.maskImage || style.webkitMaskImage;
    });
    expect(maskImage).toBe('none');

    // Scroll so a mid-scroll paragraph straddles the composer's top edge while keeping an opaque reference above it.
    const sampleGeometry = await transcript.evaluate((el, composerTop) => {
      const paragraphs = Array.from(el.querySelectorAll('.markdown > p'));
      const maxScrollTop = el.scrollHeight - el.clientHeight;
      const desiredMid = maxScrollTop / 2;
      let bestIndex = -1;
      let bestScrollTop = 0;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (let index = 3; index < paragraphs.length; index += 1) {
        const rect = paragraphs[index]!.getBoundingClientRect();
        const candidate = el.scrollTop + (rect.top + rect.height / 2) - composerTop;
        if (candidate > 10 && candidate < maxScrollTop - 10) {
          const distance = Math.abs(candidate - desiredMid);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestIndex = index;
            bestScrollTop = candidate;
          }
        }
      }
      if (bestIndex < 3) {
        throw new Error(`Could not find a mid-scroll paragraph (maxScrollTop=${maxScrollTop})`);
      }
      el.scrollTop = bestScrollTop;
      const target = paragraphs[bestIndex]!;
      const reference = paragraphs[bestIndex - 3]!;
      const updatedElRect = el.getBoundingClientRect();
      const updatedTargetRect = target.getBoundingClientRect();
      const updatedRefRect = reference.getBoundingClientRect();
      return {
        scrollTop: el.scrollTop,
        maxScrollTop,
        elRect: { x: updatedElRect.x, y: updatedElRect.y, width: updatedElRect.width, height: updatedElRect.height, bottom: updatedElRect.bottom },
        targetRect: { x: updatedTargetRect.x, y: updatedTargetRect.y, width: updatedTargetRect.width, height: updatedTargetRect.height },
        refRect: { x: updatedRefRect.x, y: updatedRefRect.y, width: updatedRefRect.width, height: updatedRefRect.height },
      };
    }, composerInitialBox.y);
    expect(sampleGeometry.scrollTop).toBeGreaterThan(0);
    expect(sampleGeometry.scrollTop).toBeLessThan(sampleGeometry.maxScrollTop);

    const transcriptMidBox = (await transcript.boundingBox())!;
    const composerMidBox = (await composerWrap.boundingBox())!;
    expect(sampleGeometry.targetRect.x).toBeGreaterThanOrEqual(composerMidBox.x - 1);

    const workspacePngBase64 = (await workspace.screenshot({ animations: 'disabled' })).toString('base64');
    const pixelStats = await page.evaluate(async ({
      pngBase64,
      wsBox,
      trBox,
      cmpBox,
      targetBox,
      refBox,
    }) => {
      const binary = atob(pngBase64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const scaleX = bitmap.width / wsBox.width;
      const scaleY = bitmap.height / wsBox.height;

      const sampleColor = (cssX: number, cssY: number) => {
        const px = Math.max(0, Math.min(bitmap.width - 1, Math.round((cssX - wsBox.x) * scaleX)));
        const py = Math.max(0, Math.min(bitmap.height - 1, Math.round((cssY - wsBox.y) * scaleY)));
        return ctx.getImageData(px, py, 1, 1).data;
      };
      const bg = sampleColor(trBox.x + 8, trBox.y + 8);

      const maxDiffInCssRect = (x0: number, y0: number, x1: number, y1: number) => {
        const startX = Math.max(0, Math.floor((x0 - wsBox.x) * scaleX));
        const endX = Math.min(bitmap.width, Math.ceil((x1 - wsBox.x) * scaleX));
        const startY = Math.max(0, Math.floor((y0 - wsBox.y) * scaleY));
        const endY = Math.min(bitmap.height, Math.ceil((y1 - wsBox.y) * scaleY));
        if (endX <= startX || endY <= startY) return 0;
        const data = ctx.getImageData(startX, startY, endX - startX, endY - startY).data;
        let maxDiff = 0;
        for (let index = 0; index < data.length; index += 4) {
          const diff = Math.max(
            Math.abs(data[index]! - bg[0]!),
            Math.abs(data[index + 1]! - bg[1]!),
            Math.abs(data[index + 2]! - bg[2]!),
          );
          if (diff > maxDiff) maxDiff = diff;
        }
        return maxDiff;
      };

      const textStartX = targetBox.x;
      const textEndX = Math.min(targetBox.x + 220, targetBox.x + targetBox.width);
      const opaquePeakDiff = maxDiffInCssRect(refBox.x, refBox.y, Math.min(refBox.x + 220, refBox.x + refBox.width), refBox.y + refBox.height);
      const nearComposerPeakDiff = maxDiffInCssRect(textStartX, cmpBox.y - 10, textEndX, cmpBox.y - 2);
      const belowPeakDiff = maxDiffInCssRect(cmpBox.x - 8, cmpBox.y + cmpBox.height + 4, cmpBox.x + cmpBox.width + 8, wsBox.y + wsBox.height - 1);
      const leftLeakPeakDiff = maxDiffInCssRect(cmpBox.x - 10, cmpBox.y + 24, cmpBox.x - 2, cmpBox.y + cmpBox.height);

      return { opaquePeakDiff, nearComposerPeakDiff, belowPeakDiff, leftLeakPeakDiff };
    }, {
      pngBase64: workspacePngBase64,
      wsBox: workspaceBox,
      trBox: transcriptMidBox,
      cmpBox: composerMidBox,
      targetBox: sampleGeometry.targetRect,
      refBox: sampleGeometry.refRect,
    });

    expect(pixelStats.opaquePeakDiff).toBeGreaterThan(100);
    expect(pixelStats.nearComposerPeakDiff).toBeGreaterThanOrEqual(pixelStats.opaquePeakDiff * 0.85);
    expect(pixelStats.belowPeakDiff).toBeLessThan(20);
    expect(pixelStats.leftLeakPeakDiff).toBeLessThan(20);

    // Growing the composer dynamically (e.g. image attachment) keeps overlap and full bottom visibility.
    const pixelPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9V0AAAAASUVORK5CYII=';
    await composerWrap.locator('input[type="file"]').setInputFiles({
      name: 'fade-check.png',
      mimeType: 'image/png',
      buffer: Buffer.from(pixelPngBase64, 'base64'),
    });
    await expect(composerWrap.locator('.composer-attachment-image')).toBeVisible();
    const transcriptGrownBox = (await transcript.boundingBox())!;
    const composerGrownBox = (await composerWrap.boundingBox())!;
    expect(composerGrownBox.height).toBeGreaterThan(composerInitialBox.height + 80);
    const grownOverlap = (transcriptGrownBox.y + transcriptGrownBox.height) - composerGrownBox.y;
    expect(grownOverlap).toBeGreaterThanOrEqual(18);
    expect(grownOverlap).toBeLessThanOrEqual(26);
    expect((workspaceBox.y + workspaceBox.height) - (composerGrownBox.y + composerGrownBox.height)).toBeGreaterThanOrEqual(14);
    expect((workspaceBox.y + workspaceBox.height) - (composerGrownBox.y + composerGrownBox.height)).toBeLessThanOrEqual(18);

    const lastParagraphBottom = await transcript.evaluate(el => {
      el.scrollTop = el.scrollHeight - el.clientHeight;
      const last = el.querySelectorAll('.markdown > p');
      return last[last.length - 1]!.getBoundingClientRect().bottom;
    });
    expect(lastParagraphBottom).toBeLessThan(composerGrownBox.y);

    // Home page composer positioning remains unchanged.
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    const homePage = page.locator('.home-page');
    const homeComposerWrap = homePage.locator('> .composer-wrap');
    await expect(homeComposerWrap).toBeVisible();
    const homeBox = (await homePage.boundingBox())!;
    const homeComposerBox = (await homeComposerWrap.boundingBox())!;
    expect((homeBox.y + homeBox.height) - (homeComposerBox.y + homeComposerBox.height)).toBeGreaterThanOrEqual(14);
    expect((homeBox.y + homeBox.height) - (homeComposerBox.y + homeComposerBox.height)).toBeLessThanOrEqual(18);
  } finally {
    for (const client of sseClients) client.end();
    await desktop?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('sidebar thread title fade mask applies only to overflowing titles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-sidebar-title-fade-'));
  const now = new Date().toISOString();
  const shortSession: SessionRecord = {
    id: '99e8d7c6-1122-4a33-9b44-112233445501',
    cwd: root,
    title: '深入分析当前项目',
    kind: 'orchestrator',
    parentSessionId: null,
    sessionFile: null,
    model: null,
    modelOverride: null,
    thinkingLevel: null,
    createdAt: now,
    updatedAt: now,
  };
  const longSession: SessionRecord = {
    id: '99e8d7c6-1122-4a33-9b44-112233445502',
    cwd: root,
    title: '深入分析当前项目，仅仅阅读即可，不必运行命令，这是一段超出侧边栏宽度的长标题',
    kind: 'orchestrator',
    parentSessionId: null,
    sessionFile: null,
    model: null,
    modelOverride: null,
    thinkingLevel: null,
    createdAt: new Date(Date.now() - 1000).toISOString(),
    updatedAt: new Date(Date.now() - 1000).toISOString(),
  };

  const server = createServer((request, reply) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', apiVersion: SERVER_API_VERSION }));
      return;
    }
    if (url.pathname === '/sessions') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([shortSession, longSession]));
      return;
    }
    if (url.pathname === '/tasks') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([]));
      return;
    }
    if (url.pathname === '/models') {
      reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: [], defaultModel: null, defaultThinkingLevel: 'off' }));
      return;
    }
    reply.writeHead(404).end();
  });

  let desktop: ElectronApplication | null = null;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address !== 'object') throw new Error('Expected local server TCP address');
    await writeFile(join(root, 'server.json'), JSON.stringify({
      url: `http://127.0.0.1:${address.port}`,
      token: 'echora-title-fade-test-token-0123456789',
      pid: process.pid,
    }));
    desktop = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, { ECHORA_DATA_DIR: root, ECHORA_USER_DATA_DIR: join(root, 'desktop') }),
    });
    const page = await desktop.firstWindow();
    const shortRow = page.locator(`.sidebar [data-session-id="${shortSession.id}"]`);
    const longRow = page.locator(`.sidebar [data-session-id="${longSession.id}"]`);
    await expect(shortRow).toBeVisible();
    await expect(longRow).toBeVisible();

    const shortTitle = shortRow.locator('.session-title');
    const shortSpan = shortTitle.locator('> span');
    const shortBefore = (await shortSpan.boundingBox())!;
    await shortRow.hover();
    await expect(shortRow).not.toHaveAttribute('data-title-overflow', 'true');
    expect(await shortTitle.evaluate(el => {
      const style = getComputedStyle(el);
      return style.maskImage || style.webkitMaskImage;
    })).toBe('none');
    await page.waitForTimeout(500);
    expect((await shortSpan.boundingBox())!.x).toBe(shortBefore.x);

    // Keyboard focus (:focus-visible) on a short title must not apply a fade mask either.
    await page.mouse.move(900, 100);
    await page.getByRole('button', { name: '新建会话', exact: true }).focus();
    const shortOpen = shortRow.locator('.session-open');
    for (let step = 0; step < 20; step += 1) {
      await page.keyboard.press('Tab');
      if (await shortOpen.evaluate(el => document.activeElement === el)) break;
    }
    await expect(shortOpen).toBeFocused();
    await expect(shortRow).not.toHaveAttribute('data-title-overflow', 'true');
    expect(await shortTitle.evaluate(el => {
      const style = getComputedStyle(el);
      return style.maskImage || style.webkitMaskImage;
    })).toBe('none');

    // Hovering an overflowing title applies the left/right fade mask and marquee scroll.
    const longTitle = longRow.locator('.session-title');
    const longSpan = longTitle.locator('> span');
    const longBefore = (await longSpan.boundingBox())!;
    await longRow.hover();
    await expect(longRow).toHaveAttribute('data-title-overflow', 'true');
    const longMask = await longTitle.evaluate(el => {
      const style = getComputedStyle(el);
      return style.maskImage || style.webkitMaskImage;
    });
    expect(longMask).toBe('linear-gradient(90deg, rgba(0, 0, 0, 0), rgb(0, 0, 0) 12px, rgb(0, 0, 0) calc(100% - 12px), rgba(0, 0, 0, 0))');
    await expect.poll(async () => (await longSpan.boundingBox())!.x, { timeout: 3000 }).toBeLessThan(longBefore.x - 1);

    // Leaving the overflowing row clears the overflow state and removes the mask.
    await page.mouse.move(900, 100);
    await expect(longRow).not.toHaveAttribute('data-title-overflow', 'true');
    expect(await longTitle.evaluate(el => {
      const style = getComputedStyle(el);
      return style.maskImage || style.webkitMaskImage;
    })).toBe('none');
  } finally {
    await desktop?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('desktop syncs GitHub issues and PRs via Direct API, tracks Issue-to-PR session lifecycle, and updates CI status live', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-github-e2e-'));
  const rawRepoDir = join(root, 'repo');
  const dataDir = join(root, 'server');
  const agentDir = join(root, 'agent');
  const model = await startLocalModel();
  const expectedToken = 'ghp_e2e_direct_token_12345';
  let checkStatus = 'in_progress';
  let checkConclusion: string | null = null;
  let version = 1;

  const actor = {
    login: 'octocat',
    name: 'Octocat',
    avatar_url: null,
  };
  const makePr = () => ({
    number: 42,
    node_id: 'PR_e2e_42',
    title: 'Fix widget alignment',
    html_url: 'https://github.com/acme/widgets/pull/42',
    state: 'open',
    merged_at: null,
    draft: false,
    user: actor,
    created_at: '2026-04-01T10:30:00Z',
    updated_at: `2026-04-01T12:00:${String(version % 60).padStart(2, '0')}Z`,
    closed_at: null,
    body: 'Fixes #7',
    head: { ref: 'fix/issue-7', sha: 'abc1234' },
    base: { ref: 'main' },
    labels: [{ name: 'bug', color: 'd73a4a' }],
    assignees: [actor],
    requested_reviewers: [],
    additions: 4,
    deletions: 1,
    changed_files: 1,
    mergeable: true,
    mergeable_state: 'clean',
    comments: 0,
    review_comments: 0,
  });
  const makeIssue = () => ({
    number: 7,
    title: 'Widget misaligns on narrow viewport',
    html_url: 'https://github.com/acme/widgets/issues/7',
    state: 'open',
    state_reason: null,
    user: actor,
    created_at: '2026-04-01T09:00:00Z',
    updated_at: `2026-04-01T12:00:${String(version % 60).padStart(2, '0')}Z`,
    closed_at: null,
    body: 'Align widget cleanly.',
    labels: [{ name: 'bug', color: 'd73a4a' }],
    assignees: [actor],
    comments: 0,
  });

  const mockGitHub = createServer(async (request, reply) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const method = request.method ?? 'GET';
    if (request.headers.authorization !== `Bearer ${expectedToken}`) {
      reply.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'Requires authentication' }));
      return;
    }
    const sendJson = (payload: unknown) => {
      const etag = `W/"e2e-${version}-${url.pathname}"`;
      if (method === 'GET' && request.headers['if-none-match'] === etag) {
        reply.writeHead(304, { etag }).end();
        return;
      }
      reply.writeHead(200, {
        'content-type': 'application/json',
        etag,
        'x-oauth-scopes': 'repo',
      }).end(JSON.stringify(payload));
    };

    if (method === 'GET' && url.pathname === '/user') {
      sendJson(actor);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets') {
      sendJson({ allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true });
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls') {
      sendJson([makePr()]);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues') {
      sendJson([makeIssue(), { ...makeIssue(), number: 42, title: 'Fix widget alignment', pull_request: {} }]);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/42') {
      sendJson(makePr());
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/issues/7') {
      sendJson(makeIssue());
      return;
    }
    if (method === 'GET' && /^\/repos\/acme\/widgets\/issues\/(?:7|42)\/comments$/.test(url.pathname)) {
      sendJson([]);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/42/reviews') {
      sendJson([]);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/42/commits') {
      sendJson([{
        sha: 'abc1234',
        commit: { message: 'fix: align widget', author: { name: 'Octocat', date: '2026-04-01T10:30:00Z' }, committer: { date: '2026-04-01T10:30:00Z' } },
        author: actor,
      }]);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/pulls/42/files') {
      sendJson([{ filename: 'app.ts', additions: 4, deletions: 1 }]);
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/commits/abc1234/check-runs') {
      sendJson({
        check_runs: [{
          name: 'ci/test',
          status: checkStatus,
          conclusion: checkConclusion,
          html_url: 'https://github.com/acme/widgets/actions/runs/1',
        }],
      });
      return;
    }
    if (method === 'GET' && url.pathname === '/repos/acme/widgets/commits/abc1234/status') {
      sendJson({ statuses: [] });
      return;
    }
    if (method === 'POST' && url.pathname === '/graphql') {
      sendJson({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
      return;
    }
    reply.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'Not found' }));
  });

  await new Promise<void>(resolve => mockGitHub.listen(0, '127.0.0.1', resolve));
  const mockAddress = mockGitHub.address();
  if (!mockAddress || typeof mockAddress === 'string') throw new Error('Expected mock GitHub TCP address');
  const mockBaseUrl = `http://127.0.0.1:${mockAddress.port}`;

  let desktop: ElectronApplication | null = null;
  try {
    await mkdir(rawRepoDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(rawRepoDir, 'app.ts'), 'export const aligned = false;\n');
    await run('git', ['init', rawRepoDir]);
    await run('git', ['-C', rawRepoDir, 'checkout', '-b', 'fix/issue-7']);
    await run('git', ['-C', rawRepoDir, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git']);
    await run('git', ['-C', rawRepoDir, 'add', '.']);
    await run('git', ['-C', rawRepoDir, '-c', 'user.name=Octocat', '-c', 'user.email=octocat@example.test', 'commit', '-m', 'init']);
    await writeFile(join(rawRepoDir, 'app.ts'), 'export const aligned = true;\n');
    const cwd = await realpath(rawRepoDir);

    const modelCatalog = modelConfiguration(model.baseUrl);
    await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelCatalog));
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'echora-test', defaultModel: 'test', defaultThinkingLevel: 'off',
      retry: { enabled: false }, compaction: { enabled: false },
    }));

    desktop = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, {
        ECHORA_DATA_DIR: dataDir,
        ECHORA_AGENT_DIR: agentDir,
        ECHORA_USER_DATA_DIR: join(root, 'desktop'),
        ECHORA_GITHUB_API_URL: mockBaseUrl,
        ECHORA_GITHUB_POLL_MS: '150',
      }),
    });
    const page = await desktop.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (/same key|unique.*key|duplicate key|Minified React error/i.test(message.text())) pageErrors.push(message.text());
    });
    await expect.poll(async () => page.evaluate(() => typeof window.echora)).toBe('object');
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();

    await page.evaluate(preferences => {
      localStorage.setItem('echora.sidebar.v1', JSON.stringify(preferences));
    }, addSidebarProject(defaultSidebarPreferences(), cwd, 'Widgets'));
    await page.reload();
    await page.locator('.home-page').waitFor();
    await page.getByRole('button', { name: 'Widgets', exact: true }).waitFor();

    await page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '看板', exact: true }).click();
    const boardSidebar = page.locator('.board-sidebar');
    await expect(boardSidebar).toBeVisible();
    await expect(boardSidebar.getByRole('button', { name: /代码审查/ })).toHaveCount(0);
    await boardSidebar.getByRole('button', { name: 'GitHub 凭据', exact: true }).click();
    const authDialog = page.getByRole('dialog', { name: 'GitHub 账号与凭据配置', exact: true });
    await expect(authDialog).toBeVisible();
    await authDialog.getByLabel('GitHub Personal Access Token', { exact: true }).fill(expectedToken);
    await authDialog.getByRole('button', { name: '验证并保存', exact: true }).click();
    await expect(authDialog).toContainText('已验证并保存 github.com 凭据');
    await authDialog.getByRole('button', { name: '关闭', exact: true }).click();

    const queueCol = page.getByRole('region', { name: '待执行队列', exact: true });
    await expect(queueCol).toBeVisible();
    await expect(queueCol).toContainText('Fix widget alignment');
    await expect(queueCol).toContainText('Widget misaligns on narrow viewport');

    const queueCards = queueCol.locator('.qb-card');
    await expect(queueCards).toHaveCount(2);
    await expect(queueCards.nth(0)).toContainText('#1');
    await expect(queueCards.nth(1)).toContainText('#2');
    const firstTitleBefore = await queueCards.nth(0).locator('.qb-card-title').innerText();
    const secondTitleBefore = await queueCards.nth(1).locator('.qb-card-title').innerText();

    // Reorder queued GitHub items and verify the chosen resolution order persists across reload.
    await queueCards.nth(1).getByRole('button', { name: '上移顺序', exact: true }).click();
    await expect(queueCards.nth(0).locator('.qb-card-title')).toHaveText(secondTitleBefore);
    await expect(queueCards.nth(1).locator('.qb-card-title')).toHaveText(firstTitleBefore);
    await expect.poll(async () => {
      const snapshot = await page.evaluate(() =>
        window.echora.request<Array<{ title: string; column: string; sortOrder: number }>>('GET', '/board/snapshot'),
      );
      return snapshot
        .filter(entry => entry.column === 'draft')
        .sort((left, right) => left.sortOrder - right.sortOrder)
        .map(entry => entry.title);
    }).toEqual([secondTitleBefore, firstTitleBefore]);

    await page.reload();
    await page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '看板', exact: true }).click();
    const reloadedQueueCards = page.getByRole('region', { name: '待执行队列', exact: true }).locator('.qb-card');
    await expect(reloadedQueueCards).toHaveCount(2);
    await expect(reloadedQueueCards.nth(0).locator('.qb-card-title')).toHaveText(secondTitleBefore);
    await expect(reloadedQueueCards.nth(1).locator('.qb-card-title')).toHaveText(firstTitleBefore);

    await reloadedQueueCards.filter({ hasText: 'Widget misaligns on narrow viewport' }).click();
    const detailDrawer = page.locator('.board-detail-drawer');
    await expect(detailDrawer).toBeVisible();
    await expect(detailDrawer).toContainText('Direct API');
    await expect(detailDrawer).toContainText('Issue #7 · OPEN');

    model.enqueue({ type: 'text', text: 'Investigated Issue #7 and prepared fix on fix/issue-7.' });
    await detailDrawer.getByRole('button', { name: '交给 Agent', exact: true }).click();
    await detailDrawer.getByRole('button', { name: '打开完整对话', exact: true }).click();
    await expect(page.getByLabel('主会话消息')).toContainText('Investigated Issue #7 and prepared fix on fix/issue-7.');
    const conversationBeforeEnv = await page.getByLabel('主会话消息').boundingBox();
    expect(conversationBeforeEnv).not.toBeNull();

    await page.getByRole('button', { name: '切换环境面板', exact: true }).click();
    const envPanel = page.getByRole('dialog', { name: '会话环境面板', exact: true });
    await expect(envPanel).toBeVisible();
    await expect.poll(async () => {
      const conversationBox = await page.getByLabel('主会话消息').boundingBox();
      const envPanelBox = await envPanel.boundingBox();
      if (!conversationBox || !envPanelBox || !conversationBeforeEnv) return null;
      return {
        compressed: conversationBox.width < conversationBeforeEnv.width - 200,
        nonOverlapping: conversationBox.x + conversationBox.width <= envPanelBox.x + 1,
      };
    }).toEqual({ compressed: true, nonOverlapping: true });
    const envPanelStyle = await envPanel.evaluate(element => {
      const style = getComputedStyle(element);
      return { backgroundColor: style.backgroundColor, backdropFilter: style.backdropFilter };
    });
    expect(envPanelStyle.backgroundColor).toMatch(/^rgb\(/);
    expect(envPanelStyle.backdropFilter).toBe('none');
    await expect(envPanel).toContainText('acme/widgets');
    await expect(envPanel).toContainText('fix/issue-7');
    await expect(envPanel).toContainText('PR #42');
    await expect(envPanel).toContainText('CI 检查中');
    await expect(envPanel).toContainText('1 运行中');

    await page.getByRole('button', { name: '展开工作区', exact: true }).click();
    await addWorkspaceTool(page, 'Diff');
    const diffTab = page.getByRole('tabpanel', { name: '变更', exact: true });
    await expect(diffTab.locator('.changes-env-banner')).toContainText('PR #42');
    await expect(diffTab.locator('.changes-env-banner')).toContainText('CI 检查中');

    // Update remote mock CI check state and confirm automatic background sync + SSE refreshes UI live.
    checkStatus = 'completed';
    checkConclusion = 'success';
    version += 1;

    await expect(envPanel).toContainText('可合并');
    await expect(envPanel).toContainText('1/1 通过');
    await expect(diffTab.locator('.changes-env-banner')).toContainText('可合并');

    await envPanel.locator('.env-pr-item-btn').filter({ hasText: 'PR #42' }).click();

    await expect(detailDrawer).toBeVisible();
    await expect(detailDrawer).toContainText('Direct API');
    await expect(detailDrawer).toContainText('可合并');
    await expect(detailDrawer).toContainText('PR #42 · OPEN');
    await expect(detailDrawer.getByRole('button', { name: '交给 Agent', exact: true })).toBeVisible();
    expect(pageErrors).toEqual([]);
  } finally {
    await desktop?.close().catch(() => undefined);
    try {
      const serverJson = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as { url: string; token: string };
      await fetch(`${serverJson.url}/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${serverJson.token}` },
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Server may already be closed or never started.
    }
    await model.close().catch(() => undefined);
    mockGitHub.closeAllConnections();
    await new Promise<void>(resolve => mockGitHub.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('built-in browser standalone workspace, inline model URLs, fullscreen jump, Chrome cookie import, and agent CDP control', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-browser-e2e-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const model = await startLocalModel();
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl), null, 2));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'echora-test', defaultModel: 'test',
  }, null, 2));

  const webServer = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/secondary') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><head><title>Secondary Page</title></head><body><h1>Secondary Target</h1></body></html>');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html>
      <html>
        <head><title>Interactive CDP Fixture</title></head>
        <body style="margin:0;padding:16px;min-height:2400px;">
          <h1>Browser CDP Lab</h1>
          <label for="query">Search query</label>
          <input id="query" aria-label="Search query" type="text" value="" />
          <button id="apply-btn" type="button" onclick="document.getElementById('status').textContent = 'Applied: ' + document.getElementById('query').value">Apply</button>
          <a id="blank-link" href="/secondary" target="_blank">Open secondary in new tab</a>
          <div id="status">Idle</div>
        </body>
      </html>`);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    webServer.once('error', rejectListen);
    webServer.listen(0, '127.0.0.1', resolveListen);
  });
  const webAddress = webServer.address();
  if (!webAddress || typeof webAddress === 'string') throw new Error('Expected TCP address');
  const primaryUrl = `http://127.0.0.1:${webAddress.port}/`;
  const secondaryUrl = `http://127.0.0.1:${webAddress.port}/secondary`;

  let desktop: ElectronApplication | undefined;
  try {
    const app = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, {
        ECHORA_DATA_DIR: dataDir,
        ECHORA_AGENT_DIR: agentDir,
        ECHORA_USER_DATA_DIR: join(root, 'desktop'),
      }),
    });
    desktop = app;
    const page = await app.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (/same key|unique.*key|duplicate key|Minified React error/i.test(message.text())) pageErrors.push(message.text());
    });
    await expect.poll(async () => page.evaluate(() => typeof window.echora)).toBe('object');
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();

    await page.evaluate(preferences => {
      localStorage.setItem('echora.sidebar.v1', JSON.stringify(preferences));
    }, addSidebarProject(defaultSidebarPreferences(), cwd, 'BrowserLab'));
    await page.reload();
    await page.locator('.home-page').waitFor();
    await page.getByRole('button', { name: 'BrowserLab', exact: true }).click();

    // 1. Model outputs URLs -> side panel browser auto-inlines latest URL, and clicking another link opens it in side panel.
    model.enqueue({
      type: 'text',
      text: `预览地址如下：\n- [主页面](${primaryUrl})\n- [次页面](${secondaryUrl})`,
    });
    await page.locator('.home-page').getByLabel('消息输入', { exact: true }).fill('Show me preview links');
    await page.locator('.home-page').getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByLabel('主会话消息')).toContainText('预览地址如下');

    const activeSideBrowser = page.locator('.side-panel .panel-tool-content:not([hidden])');
    await expect(activeSideBrowser.getByLabel('浏览器地址', { exact: true })).toHaveValue(secondaryUrl, { timeout: 15_000 });
    await expect(activeSideBrowser.getByLabel('模型输出的网址', { exact: true })).toBeVisible();

    // Clicking a link in the assistant message opens it inline in the side panel browser.
    await page.getByLabel('主会话消息').getByRole('link', { name: '主页面', exact: true }).click();
    await expect(activeSideBrowser.getByLabel('浏览器地址', { exact: true })).toHaveValue(primaryUrl, { timeout: 15_000 });

    // 2. Fullscreen preview button in SidePanel browser jumps to standalone Browser functional area preserving the live page.
    await activeSideBrowser.getByRole('button', { name: '全屏预览', exact: true }).click();
    await expect(page.locator('.browser-page')).toBeVisible();
    await expect(page.locator('.browser-page-main .browser-page-tab-pane:not([hidden])').getByLabel('浏览器地址', { exact: true })).toHaveValue(primaryUrl);
    await expect(page.locator('.browser-page-sidebar')).toContainText('Interactive CDP Fixture');
    await expect(page.locator('.browser-page-sidebar')).toContainText('模型输出的网址');

    // 2b. Clicking a target="_blank" link inside WebContentsView opens a new tab and navigates cleanly (e.g. Bilibili cards).
    const tabsBeforeBlankClick = await page.locator('.browser-page-top-tab').count();
    await app.evaluate(async ({ webContents }, url) => {
      const target = webContents.getAllWebContents().find(contents => contents.getURL() === url);
      if (!target) throw new Error(`Expected WebContents for ${url}`);
      await target.executeJavaScript('document.getElementById("blank-link").click()');
    }, primaryUrl);
    await expect(page.locator('.browser-page-main .browser-page-tab-pane:not([hidden])').getByLabel('浏览器地址', { exact: true }))
      .toHaveValue(secondaryUrl, { timeout: 10_000 });
    await expect(page.locator('.browser-page-top-tab')).toHaveCount(tabsBeforeBlankClick + 1);
    // Close the newly opened secondary tab and verify we return to primaryUrl tab
    const openedTopTab = page.locator('.browser-page-top-tab.active');
    await openedTopTab.hover();
    await openedTopTab.locator('.browser-page-top-tab-close').click();
    await expect(page.locator('.browser-page-main .browser-page-tab-pane:not([hidden])').getByLabel('浏览器地址', { exact: true }))
      .toHaveValue(primaryUrl, { timeout: 10_000 });

    // 3. Chrome Cookie import via pasted Netscape/JSON and Chrome Extension loopback bridge.
    const activePageBrowser = page.locator('.browser-page-main .browser-page-tab-pane:not([hidden])');
    await activePageBrowser.getByRole('button', { name: '浏览器选项', exact: true }).click();
    const importMenuItem = activePageBrowser.getByRole('menuitem', { name: '导入 Chrome Cookie…', exact: true });
    await expect(importMenuItem).toBeVisible();
    const menuItemBox = await importMenuItem.boundingBox();
    expect(menuItemBox).toBeTruthy();
    expect(menuItemBox!.width).toBeGreaterThanOrEqual(180);
    expect(menuItemBox!.height).toBeLessThanOrEqual(36);
    await importMenuItem.click();
    const cookieDialog = page.getByRole('dialog', { name: '导入 Chrome Cookie', exact: true });
    await expect(cookieDialog).toBeVisible();
    await expect(cookieDialog.getByRole('tab', { name: '一键导入 Chrome', exact: true })).toHaveAttribute('aria-selected', 'true');
    await cookieDialog.getByRole('tab', { name: '导出文件 / 粘贴', exact: true }).click();

    const futureExpiry = Math.floor(Date.now() / 1000) + 7200;
    await cookieDialog.getByLabel('Cookie 文本内容', { exact: true }).fill(JSON.stringify([
      {
        name: 'imported_session',
        value: 'token-xyz',
        domain: '127.0.0.1',
        path: '/',
        secure: false,
        httpOnly: true,
        sameSite: 'lax',
        expirationDate: futureExpiry,
        hostOnly: true,
      },
    ]));
    await cookieDialog.getByRole('button', { name: '导入粘贴内容', exact: true }).click();
    await expect(cookieDialog).toContainText('已导入 1 条 Cookie');

    const storedCookies = await app.evaluate(async ({ session }, url) =>
      session.fromPartition('persist:echora-browser').cookies.get({ url }), primaryUrl);
    expect(storedCookies.some(cookie => cookie.name === 'imported_session' && cookie.value === 'token-xyz' && cookie.httpOnly === true)).toBe(true);

    // Test Chrome Bridge Extension loopback endpoint while dialog is open.
    await cookieDialog.getByRole('tab', { name: 'Chrome 桥接扩展', exact: true }).click();
    const bridgeInfo = await page.evaluate(() => window.echora.browserCookieBridgeInfo());
    expect(bridgeInfo.running).toBe(true);
    expect(bridgeInfo.url).toBeTruthy();
    expect(bridgeInfo.token).toBeTruthy();
    const bridgeRes = await fetch(`${bridgeInfo.url}/import`, {
      method: 'POST',
      headers: {
        origin: 'chrome-extension://echoratestbridgeext',
        authorization: `Bearer ${bridgeInfo.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cookies: [{
          name: 'chrome_ext_cookie',
          value: 'ext-777',
          domain: '127.0.0.1',
          path: '/',
          secure: false,
          httpOnly: false,
          expirationDate: futureExpiry,
          hostOnly: true,
        }],
      }),
    });
    expect(bridgeRes.status).toBe(200);
    await expect.poll(async () => desktop!.evaluate(async ({ session }, url) =>
      (await session.fromPartition('persist:echora-browser').cookies.get({ url }))
        .some(cookie => cookie.name === 'chrome_ext_cookie' && cookie.value === 'ext-777'), primaryUrl)).toBe(true);
    await cookieDialog.getByRole('button', { name: '关闭导入窗口', exact: true }).click();
    await expect(cookieDialog).toHaveCount(0);

    // Return to chat from standalone Browser page.
    await page.getByRole('button', { name: '返回会话', exact: true }).click();
    await expect(page.locator('.side-panel')).toBeVisible();

    // Also verify navigating directly via NavigationRail "浏览器" button works and hovering a tab reveals close button.
    await page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '浏览器', exact: true }).click();
    await expect(page.locator('.browser-page')).toBeVisible();
    const activeTopTab = page.locator('.browser-page-top-tab.active');
    await activeTopTab.hover();
    const closeTopTab = activeTopTab.locator('.browser-page-top-tab-close');
    await expect(closeTopTab).toHaveCSS('opacity', '1');
    await closeTopTab.click();
    await expect(page.locator('.browser-page-main .browser-page-tab-pane:not([hidden])').getByLabel('浏览器地址', { exact: true })).toHaveValue('');
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page.locator('.side-panel')).toBeVisible();

    // 4. Agent CDP control: navigate -> accessibility tree -> type -> click -> scroll -> dom -> screenshot -> new_tab -> list_tabs.
    model.enqueue(
      { type: 'tool', name: 'browser', arguments: { action: 'navigate', url: primaryUrl } },
      { type: 'tool', name: 'browser', arguments: { action: 'get_accessibility_tree' } },
      { type: 'tool', name: 'browser', arguments: { action: 'type', selector: '#query', text: 'hello cdp', clear: true } },
      { type: 'tool', name: 'browser', arguments: { action: 'click', selector: '#apply-btn' } },
      { type: 'tool', name: 'browser', arguments: { action: 'scroll', direction: 'down', amount: 600 } },
      { type: 'tool', name: 'browser', arguments: { action: 'get_dom', selector: '#status' } },
      { type: 'tool', name: 'browser', arguments: { action: 'screenshot' } },
      { type: 'tool', name: 'browser', arguments: { action: 'new_tab', url: secondaryUrl } },
      { type: 'text', text: 'Completed CDP browser automation.' },
    );
    await page.locator('.workspace').getByLabel('消息输入', { exact: true }).fill('Drive the built-in browser via CDP');
    await page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByLabel('主会话消息')).toContainText('Completed CDP browser automation.', { timeout: 30_000 });

    // Confirm the model actually received AX tree, DOM with updated status, scroll > 0, and screenshot image!
    const requestJson = JSON.stringify(model.requests);
    expect(requestJson).toContain('Search query');
    expect(requestJson).toContain('Applied: hello cdp');
    expect(requestJson).toContain('Captured PNG screenshot');

    // Confirm the agent's new_tab synced into the user's right side panel browser!
    await expect(page.locator('.side-panel .panel-tool-content:not([hidden])').getByLabel('浏览器地址', { exact: true }))
      .toHaveValue(secondaryUrl, { timeout: 10_000 });

    expect(pageErrors).toEqual([]);
  } finally {
    await desktop?.close().catch(() => undefined);
    try {
      const serverJson = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as { url: string; token: string };
      await fetch(`${serverJson.url}/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${serverJson.token}` },
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Server may already be closed or never started.
    }
    await model.close().catch(() => undefined);
    webServer.closeAllConnections();
    await new Promise<void>(resolveClose => webServer.close(() => resolveClose()));
    await rm(root, { recursive: true, force: true });
  }
});

test('settings page manages multi-provider API profiles and renders real token usage analytics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echora-settings-e2e-'));
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  await mkdir(cwd);
  await mkdir(dataDir);
  await mkdir(agentDir);
  const model = await startLocalModel();
  let desktop: ElectronApplication | undefined;
  try {
    const configuration = modelConfiguration(model.baseUrl);
    configuration.providers['echora-test'].models[0]!.cost.cacheWrite = 3;
    await writeFile(join(agentDir, 'models.json'), JSON.stringify(configuration));
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'echora-test',
      defaultModel: 'test',
      compaction: { enabled: false },
      retry: { enabled: false },
    }));

    const app = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, {
        ECHORA_DATA_DIR: dataDir,
        ECHORA_AGENT_DIR: agentDir,
        ECHORA_USER_DATA_DIR: join(root, 'desktop'),
      }),
    });
    desktop = app;
    const page = await app.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (/same key|unique.*key|duplicate key|Minified React error/i.test(message.text())) pageErrors.push(message.text());
    });
    await expect.poll(async () => page.evaluate(() => typeof window.echora)).toBe('object');
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();

    // Seed project & send one real prompt to record verified Pi token usage
    await page.evaluate(preferences => {
      localStorage.setItem('echora.sidebar.v1', JSON.stringify(preferences));
    }, addSidebarProject(defaultSidebarPreferences(), cwd, 'UsageLab'));
    await page.reload();
    await page.locator('.home-page').waitFor();
    await page.getByRole('button', { name: 'UsageLab', exact: true }).click();

    model.enqueue({
      type: 'text',
      text: 'Verified usage response.',
      usage: { promptTokens: 120, completionTokens: 45, cacheRead: 30, cacheWrite: 15 },
    });
    await page.locator('.home-page').getByLabel('消息输入', { exact: true }).fill('Compute token usage');
    await page.locator('.home-page').getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByLabel('主会话消息')).toContainText('Verified usage response.', { timeout: 20_000 });

    // Open Settings -> 配置 (Provider Accounts Manager)
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await expect(page.locator('.reference-settings-shell')).toBeVisible();
    await page.locator('.reference-settings-navigation').getByRole('button', { name: '配置', exact: true }).click();
    await expect(page.getByLabel('订阅与 API 管理')).toBeVisible();

    // Add first DeepSeek API Key profile
    await page.getByRole('button', { name: '添加订阅 / API Key', exact: true }).click();
    await page.getByLabel('选择模型 Provider', { exact: true }).selectOption('deepseek');
    await page.getByLabel('账号或配置名称', { exact: true }).fill('主力 DeepSeek');
    await page.getByLabel('Provider API Key', { exact: true }).fill('sk-deepseek-e2e-secret-99887766');
    await page.getByRole('button', { name: '保存并启用', exact: true }).click();

    const list = page.getByRole('list', { name: '已配置账号与 API 凭据' });
    await expect(list).toContainText('主力 DeepSeek');
    await expect(list).toContainText('sk-d…7766');
    await expect(list).toContainText('已连接');
    await expect(list).toContainText('当前选用');
    expect(await list.textContent()).not.toContain('sk-deepseek-e2e-secret-99887766');

    // Add a second profile, switch back, logout, and remove
    await page.getByRole('button', { name: '添加订阅 / API Key', exact: true }).click();
    await page.getByLabel('选择模型 Provider', { exact: true }).selectOption('deepseek');
    await page.getByLabel('账号或配置名称', { exact: true }).fill('备用 DeepSeek');
    await page.getByLabel('Provider API Key', { exact: true }).fill('sk-deepseek-backup-11223344');
    await page.getByRole('button', { name: '保存并启用', exact: true }).click();
    await expect(list).toContainText('备用 DeepSeek');

    const primaryRow = list.getByRole('listitem').filter({ hasText: '主力 DeepSeek' });
    await primaryRow.getByRole('button', { name: '切换启用', exact: true }).click();
    await expect(primaryRow).toContainText('当前选用');
    await primaryRow.getByRole('button', { name: '退出', exact: true }).click();
    await expect(primaryRow).toContainText('已退出');
    await primaryRow.getByRole('button', { name: '移除', exact: true }).click();
    await expect(list).not.toContainText('主力 DeepSeek');

    // Switch to 用量统计 (Token Usage Statistics View)
    await page.locator('.reference-settings-navigation').getByRole('button', { name: '用量统计', exact: true }).click();
    const usagePanel = page.getByLabel('Token 用量统计');
    await expect(usagePanel).toBeVisible();
    const modelTable = usagePanel.getByRole('table', { name: 'Provider 与模型 Token 明细' });
    await expect(modelTable).toContainText('echora-test');
    await expect(modelTable).toContainText('test');
    await expect(modelTable).toContainText('165'); // totalTokens = (120-30-15) + 45 + 30 + 15 = 165

    // Check time range and attribution breakdown tabs
    await usagePanel.getByRole('radio', { name: '今日', exact: true }).click();
    await expect(modelTable).toContainText('echora-test');
    await usagePanel.getByRole('tab', { name: 'Agent 角色', exact: true }).click();
    await expect(usagePanel).toContainText('主会话 (Orchestrator)');
    await usagePanel.getByRole('tab', { name: '执行设备', exact: true }).click();
    await expect(usagePanel).toContainText('此计算机');
    await usagePanel.getByRole('tab', { name: '来源客户端', exact: true }).click();
    await expect(usagePanel).toContainText('当前客户端');
    await usagePanel.getByRole('tab', { name: '跨端会话', exact: true }).click();
    await expect(usagePanel).toContainText('165');

    expect(pageErrors).toEqual([]);
  } finally {
    await desktop?.close().catch(() => undefined);
    try {
      const serverJson = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as { url: string; token: string };
      await fetch(`${serverJson.url}/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${serverJson.token}` },
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Ignore already closed server.
    }
    await model.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('custom page manages skills import/edit/toggle/remove, MCP add/test/tools, and extensions install/tools/toggle/uninstall', async () => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), 'echora-custom-e2e-'));
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'project');
  const localSkillSrc = join(root, 'external-skill');
  const extFile = join(root, 'demo-ext.ts');
  const mcpScript = join(root, 'demo-mcp.mjs');
  let desktop: ElectronApplication | undefined;

  try {
    await Promise.all([
      mkdir(dataDir, { recursive: true }),
      mkdir(agentDir, { recursive: true }),
      mkdir(cwd, { recursive: true }),
      mkdir(localSkillSrc, { recursive: true }),
    ]);
    await writeFile(
      join(localSkillSrc, 'SKILL.md'),
      '---\nname: e2e-skill\ndescription: "E2E imported skill"\n---\n\nOriginal E2E skill body.\n',
      'utf8',
    );
    await writeFile(
      extFile,
      `export default function (pi: any) {
  pi.registerTool({
    name: 'e2e_custom_tool',
    description: 'Tool registered by E2E extension',
    parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: 'ok' }] }; },
  });
  pi.registerCommand('e2e-cmd', {
    description: 'Command registered by E2E extension',
    async handler() {},
  });
}
`,
      'utf8',
    );
    await writeFile(
      mcpScript,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'e2e-mcp', version: '1.0.0' },
      }
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'e2e_mcp_echo', description: 'Echo tool from E2E MCP server', inputSchema: { type: 'object', properties: {} } }]
      }
    }) + '\\n');
  }
});
`,
      'utf8',
    );

    const app = await _electron.launch({
      args: [resolve('.')],
      env: e2eDesktopEnv(root, {
        ECHORA_DATA_DIR: dataDir,
        ECHORA_AGENT_DIR: agentDir,
        ECHORA_USER_DATA_DIR: join(root, 'desktop'),
      }),
    });
    desktop = app;
    const page = await app.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (/same key|unique.*key|duplicate key|Minified React error/i.test(message.text())) pageErrors.push(message.text());
    });
    await expect.poll(async () => page.evaluate(() => typeof window.echora)).toBe('object');
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();

    await page.evaluate(preferences => {
      localStorage.setItem('echora.sidebar.v1', JSON.stringify(preferences));
    }, addSidebarProject(defaultSidebarPreferences(), cwd, 'CustomLab'));
    await page.reload();
    await page.locator('.home-page').waitFor();

    // Open Custom page
    await page.getByRole('button', { name: '插件', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Custom', exact: true })).toBeVisible();
    await expect(page.getByLabel('执行设备与作用范围')).toBeVisible();
    await page.getByLabel('选择项目目录', { exact: true }).selectOption(cwd);

    // 1. Extensions: install local extension, verify tool & command, toggle, uninstall
    await page.getByRole('button', { name: '安装扩展', exact: true }).click();
    await page.locator('#custom-ext-scope').selectOption('project');
    await page.locator('#custom-ext-source').fill(extFile);
    await page.getByRole('button', { name: '确认安装', exact: true }).click();

    const extList = page.getByLabel('扩展列表');
    await expect(extList).toContainText('demo-ext');
    await expect(extList).toContainText('已生效');
    await expect(extList).toContainText('1 工具 · 1 命令');
    await extList.getByRole('button', { name: '工具与命令', exact: true }).click();
    await expect(extList).toContainText('e2e_custom_tool');
    await expect(extList).toContainText('/e2e-cmd');

    const extSwitch = page.getByRole('switch', { name: '启用扩展 demo-ext', exact: true });
    await extSwitch.click();
    await expect(extList).toContainText('已停用');
    await extSwitch.click();
    await expect(extList).toContainText('已生效');

    await extList.getByRole('button', { name: '卸载', exact: true }).click();
    await extList.getByRole('button', { name: '确认卸载', exact: true }).click();
    await expect(extList).not.toContainText('demo-ext');

    // 2. Skills: import from local dir, edit content, toggle, remove
    await page.locator('.custom-page-sidebar').getByRole('button', { name: '技能', exact: true }).click();
    await page.getByRole('button', { name: '导入技能', exact: true }).click();
    await page.locator('#custom-skill-scope').selectOption('project');
    await page.locator('#custom-skill-source').fill(localSkillSrc);
    await page.getByRole('button', { name: '确认导入', exact: true }).click();

    const skillList = page.getByLabel('技能列表');
    await expect(skillList).toContainText('e2e-skill');
    await expect(skillList).toContainText('已生效');

    await skillList.getByRole('button', { name: '编辑', exact: true }).click();
    const editorDialog = page.getByRole('dialog', { name: '编辑技能 e2e-skill', exact: true });
    await expect(editorDialog).toBeVisible();
    const editorTextarea = editorDialog.getByLabel('资源文件内容', { exact: true });
    await expect(editorTextarea).toHaveValue(/Original E2E skill body/);
    await editorTextarea.fill('---\nname: e2e-skill\ndescription: "E2E edited skill"\n---\n\nEdited E2E skill body.\n');
    await editorDialog.getByRole('button', { name: '保存更改', exact: true }).click();
    await expect(editorDialog).toBeHidden();
    await expect(skillList).toContainText('E2E edited skill');

    const skillSwitch = page.getByRole('switch', { name: '启用技能 e2e-skill', exact: true });
    await skillSwitch.click();
    await expect(skillList).toContainText('已停用');
    await skillSwitch.click();
    await expect(skillList).toContainText('已生效');

    await skillList.getByRole('button', { name: '移除', exact: true }).click();
    await skillList.getByRole('button', { name: '确认移除', exact: true }).click();
    await expect(skillList).not.toContainText('e2e-skill');

    // 3. MCP: add local stdio server, test connection, inspect tools, toggle, and verify in embedded settings view
    await page.locator('.custom-page-sidebar').getByRole('button', { name: 'MCP', exact: true }).click();
    await page.getByRole('button', { name: '添加 MCP', exact: true }).click();
    await page.locator('#custom-mcp-name').fill('e2e-local-mcp');
    await page.locator('#custom-mcp-scope').selectOption('global');
    await page.locator('#custom-mcp-command').fill(process.execPath);
    await page.locator('#custom-mcp-args').fill(mcpScript);
    await page.getByRole('button', { name: '保存配置', exact: true }).click();

    const mcpList = page.getByLabel('MCP 服务器列表');
    await expect(mcpList).toContainText('e2e-local-mcp');
    await mcpList.getByRole('button', { name: '测试连接', exact: true }).click();
    await expect(mcpList).toContainText('已连接 · 1 工具', { timeout: 15_000 });
    await expect(mcpList).toContainText('e2e_mcp_echo');

    // Verify embedded Custom page inside Settings -> 插件
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.locator('.reference-settings-navigation').getByRole('button', { name: '插件', exact: true }).click();
    await page.locator('.reference-embedded-tabs').getByRole('button', { name: /MCP/ }).click();
    await expect(page.getByLabel('MCP 服务器列表')).toContainText('e2e-local-mcp');
    await expect(page.getByLabel('MCP 服务器列表')).toContainText('已连接 · 1 工具');

    expect(pageErrors).toEqual([]);
  } finally {
    await desktop?.close().catch(() => undefined);
    try {
      const serverJson = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as { url: string; token: string };
      await fetch(`${serverJson.url}/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${serverJson.token}` },
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      // Ignore already closed server.
    }
    await rm(root, { recursive: true, force: true });
  }
});
