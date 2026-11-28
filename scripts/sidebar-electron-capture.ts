import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { _electron, expect, type CDPSession, type Locator, type Page } from '@playwright/test';
import { z } from 'zod';
import type { SessionRecord } from '../src/domain.js';
import { defaultSidebarPreferences, sidebarPreferencesSchema, type SidebarPreferences } from '../renderer/sidebar-state.js';
import type {} from '../desktop/contracts.js';
import { modelConfiguration, startLocalModel } from '../test/fixtures/local-model.js';
import { assertRuntimeBuildUnchanged, buildHash, readRuntimeBuildFiles } from './build-files.js';
import { cleanTemporaryDirectory } from './temporary-directory.js';

const fixtureSchema = z.object({
  projects: z.array(z.object({ id: z.string().min(1), name: z.string().min(1),
    roots: z.array(z.object({ path: z.string().min(1) })).min(1) })),
  threads: z.array(z.object({ id: z.string().min(1), title: z.string().min(1),
    cwd: z.string().min(1), projectId: z.string().min(1).nullable(),
    createdAt: z.number().int(), updatedAt: z.number().int(), recencyAt: z.number().int().nullable() })),
  orderedThreadIds: z.array(z.string().min(1)),
}).superRefine((fixture, context) => {
  const threads = new Set(fixture.threads.map(thread => thread.id));
  const projects = new Set(fixture.projects.map(project => project.id));
  if (fixture.orderedThreadIds.length !== threads.size || new Set(fixture.orderedThreadIds).size !== threads.size
    || fixture.orderedThreadIds.some(id => !threads.has(id)))
    context.addIssue({ code: 'custom', message: 'Reference order must contain every fixture thread exactly once' });
  if (fixture.threads.some(thread => thread.projectId !== null && !projects.has(thread.projectId)))
    context.addIssue({ code: 'custom', message: 'Reference thread project must exist' });
});
const { values } = parseArgs({ options: {
  reference: { type: 'string', default: 'artifacts/sidebar-reference' },
  output: { type: 'string', default: 'artifacts/sidebar-actual' },
  scenes: { type: 'string' },
} });
const reference = resolve(values.reference!);
const output = resolve(values.output!);
const fixture = fixtureSchema.parse(JSON.parse(await readFile(join(reference, 'fixture.json'), 'utf8')));
const referenceManifest = z.object({ scenes: z.array(z.object({ name: z.string().regex(/-(light|dark)$/), capturedAt: z.string() })) })
  .parse(JSON.parse(await readFile(join(reference, 'manifest.json'), 'utf8')));
const availableScenes = [...new Set(referenceManifest.scenes.map(scene => scene.name.replace(/-(light|dark)$/, '')))];
const sceneNames = values.scenes?.split(',') ?? availableScenes;
if (sceneNames.some(name => !availableScenes.includes(name)))
  throw new Error(`Unknown sidebar scene; choose from ${availableScenes.join(', ')}`);
const temporary = await mkdtemp(join(tmpdir(), 'echora-sidebar-electron-'));
cleanTemporaryDirectory(temporary);
await mkdir(output, { recursive: true });
const environment = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
  value === undefined || key === 'ELECTRON_RUN_AS_NODE' ? [] : [[key, value]]));
const buildFiles = await readRuntimeBuildFiles();
const manifest = { capturedAt: new Date().toISOString(), completedAt: null as string | null,
  buildSha256: buildHash(buildFiles), buildFiles,
  reference, viewport: { width: 1440, height: 900, dpr: 1 },
  fixtureSynchronization: 'Temporary server.sqlite session timestamps copy native thread/list UTC epochs; page.clock.setFixedTime copies each native scene capture time. Time-sorted menus, search and activity add subsecond offsets to preserve the exported source order for equal-second timestamps.',
  capture: 'CDP Page.captureScreenshot, transparent background override; original PNG, no transforms',
  scenes: [] as Array<Record<string, unknown>> };
const inputs: Array<Record<string, unknown>> = [];

async function mouse(cdp: CDPSession, x: number, y: number, click = false) {
  const point = { x, y };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  if (click) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  inputs.push({ method: 'Input.dispatchMouseEvent', ...point, click });
}

async function click(cdp: CDPSession, locator: Locator) {
  await locator.waitFor({ state: 'attached' });
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error(`Missing bounds for ${await locator.getAttribute('aria-label')}`);
  await mouse(cdp, bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, true);
}

async function ready(page: Page) {
  await page.waitForFunction(() => typeof window.echora === 'object');
  await page.waitForFunction(() => {
    const button = document.querySelector<HTMLButtonElement>('[aria-label="新建会话"]');
    return button !== null && !button.disabled;
  });
  await page.locator('.welcome').waitFor({ state: 'hidden' });
  await page.evaluate(async () => { await document.fonts.ready; });
}

async function reset(page: Page, cdp: CDPSession, theme: string, preferences: SidebarPreferences) {
  await page.evaluate(({ theme, preferences }) => {
    localStorage.setItem('echora.theme', theme);
    localStorage.setItem('echora.sidebar.v1', JSON.stringify(preferences));
    localStorage.removeItem('echora.activeSession');
    localStorage.setItem('echora.environmentDefaultOpen', 'false');
  }, { theme, preferences });
  await page.reload();
  await ready(page);
  await click(cdp, page.getByRole('button', { name: '新聊天', exact: true }));
  await page.locator('.home-page').waitFor();
  await mouse(cdp, 1436, 300, true);
  await page.evaluate(async () => {
    const remembered = localStorage.getItem('echora.activeSession');
    if (remembered) await window.echora.request('GET', `/sessions/${remembered}`);
  });
}

async function capture(page: Page, cdp: CDPSession, name: string, stateDifferences: string[] = []) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const metadata = await page.evaluate(() => ({
    viewportWidth: innerWidth, viewportHeight: innerHeight, dpr: devicePixelRatio,
    theme: document.documentElement.dataset.theme,
    fixtureClockIso: new Date().toISOString(),
    source: 'CDP Page.captureScreenshot; no resizing, alignment, masks or excluded pixels',
  }));
  const taskState = await page.evaluate(async () => ({
    server: await window.echora.request<Array<{ sessionId: string; status: string }>>('GET', '/tasks'),
    renderedRunningSessions: [...document.querySelectorAll('[aria-label="正在运行"]')]
      .map(element => element.closest('[data-session-id]')?.getAttribute('data-session-id')),
  }));
  if (taskState.renderedRunningSessions.length || taskState.server.some(task => task.status !== 'completed')) {
    throw new Error(`Visual fixture is not idle: ${JSON.stringify(taskState)}`);
  }
  if (metadata.viewportWidth !== 1440 || metadata.viewportHeight !== 900 || metadata.dpr !== 1)
    throw new Error(`Unexpected Electron viewport: ${JSON.stringify(metadata)}`);
  await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
  await writeFile(join(output, `${name}.png`), Buffer.from(result.data, 'base64'));
  await writeFile(join(output, `${name}.png.render.json`), JSON.stringify(metadata, null, 2) + '\n');
  const geometry = await page.locator('.project-heading, .project-row, .session-item, .recent-item, .sidebar-menu, .sidebar-hover-card, .sidebar-dialog, .project-marker-picker, .project-device-menu, .project-name-field, .project-sources-list').evaluateAll(elements => elements.map(element => {
    const bounds = element.getBoundingClientRect(), style = getComputedStyle(element);
    return { className: element.className, text: element.textContent, x: bounds.x, y: bounds.y,
      width: bounds.width, height: bounds.height, font: style.font, color: style.color,
      background: style.backgroundColor, padding: style.padding, gap: style.gap };
  }));
  await writeFile(join(output, `${name}.geometry.json`), JSON.stringify(geometry, null, 2) + '\n');
  manifest.scenes.push({ name, capturedAt: new Date().toISOString(), metadata, stateDifferences });
  await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(name);
}

for (const theme of ['light', 'dark']) {
  const dataDir = join(temporary, theme, 'server');
  const agentDir = join(temporary, theme, 'agent');
  await mkdir(agentDir, { recursive: true });
  const model = await startLocalModel();
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'echora-test', defaultModel: 'test',
    retry: { enabled: false }, compaction: { enabled: false } }));
  const desktop = await _electron.launch({ args: ['--force-device-scale-factor=1', resolve('.')], env: {
    ...environment, ECHORA_DATA_DIR: dataDir, ECHORA_AGENT_DIR: agentDir,
    ECHORA_USER_DATA_DIR: join(temporary, theme, 'desktop'),
  } });
  try {
    const page = await desktop.firstWindow();
    await desktop.evaluate(({ BrowserWindow }) => {
      const owner = BrowserWindow.getAllWindows()[0]!;
      owner.setContentSize(1440, 900);
      if (process.platform === 'darwin') owner.setWindowButtonVisibility(false);
    });
    const cdp = await page.context().newCDPSession(page);
    await ready(page);
    if (sceneNames.includes('empty')) {
      await reset(page, cdp, theme, defaultSidebarPreferences());
      await page.clock.setFixedTime(new Date(referenceManifest.scenes.find(scene => scene.name === `empty-${theme}`)!.capturedAt));
      await capture(page, cdp, `empty-${theme}`);
    }
    const created = new Map<string, SessionRecord>();
    for (const thread of fixture.threads) {
      const session = await page.evaluate(thread => window.echora.request<SessionRecord>('POST', '/sessions', {
        cwd: thread.cwd, title: thread.title,
      }), thread);
      created.set(thread.id, session);
      model.enqueue({ type: 'text', text: 'Sidebar verification fixture.' });
      await page.evaluate(({ id, title }) => window.echora.request('POST', `/sessions/${id}/prompts`, {
        clientId: 'sidebar-visual-fixture', text: title,
      }), { id: session.id, title: thread.title });
      await expect.poll(() => page.evaluate(async id => {
        const tasks = await window.echora.request<Array<{ status: string }>>('GET', `/sessions/${id}/tasks`);
        if (tasks.some(task => ['failed', 'aborted', 'interrupted'].includes(task.status))) throw new Error('Sidebar visual fixture failed');
        return tasks[0]?.status;
      }, session.id), { timeout: 40_000 }).toBe('completed');
    }
    const nativeProjectPaths = new Map(fixture.projects.map(project => [project.id, project.roots[0]!.path]));
    const preferences = sidebarPreferencesSchema.parse({ ...defaultSidebarPreferences(), manualSort: true,
      projects: fixture.projects.map(project => ({ id: project.roots[0]!.path, path: project.roots[0]!.path,
        additionalPaths: [], hasSources: true, name: project.name, collapsed: false, marker: { icon: '', emoji: null, color: 0 } })),
      projectOrder: fixture.projects.map(project => project.roots[0]!.path),
      threadOrder: fixture.orderedThreadIds.map(id => created.get(id)!.id),
      assignments: Object.fromEntries(fixture.threads.map(thread => [created.get(thread.id)!.id,
        thread.projectId === null ? null : nativeProjectPaths.get(thread.projectId)!])),
    });
    function synchronizeTimestamps(scene: string) {
      const database = new DatabaseSync(join(dataDir, 'server.sqlite'));
      try {
        database.exec('PRAGMA busy_timeout=5000');
        const update = database.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?');
        for (const thread of fixture.threads) {
          const offset = ['sort-menu', 'search-empty', 'search-actions', 'activity', 'activity-options', 'activity-bell-tooltip'].includes(scene)
            ? fixture.orderedThreadIds.length - fixture.orderedThreadIds.indexOf(thread.id) : 0;
          update.run(new Date(thread.createdAt * 1000).toISOString(), new Date(thread.updatedAt * 1000 + offset).toISOString(), created.get(thread.id)!.id);
        }
      } finally { database.close(); }
    }
    for (const scene of sceneNames.filter(name => name !== 'empty')) {
      const next = structuredClone(preferences);
      if (scene === 'projects-collapsed') next.projectsCollapsed = true;
      if (scene === 'recent-collapsed') next.recentCollapsed = true;
      if (scene === 'project-collapsed') next.projects[0]!.collapsed = true;
      if (scene === 'combined') next.combined = true;
      if (scene === 'projects-hidden') next.projectsHidden = true;
      if (scene === 'sort-menu') next.manualSort = false;
      synchronizeTimestamps(scene);
      await reset(page, cdp, theme, next);
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await page.clock.setFixedTime(new Date(referenceManifest.scenes.find(referenceScene => referenceScene.name === `${scene}-${theme}`)!.capturedAt));
      const echora = page.locator('.project-group').filter({ has: page.getByRole('button', { name: 'Echora', exact: true }) }).first();
      if (scene === 'nav-tasks' || scene === 'nav-plugins' || scene === 'nav-pull-requests') {
        const label = scene === 'nav-plugins' ? '插件' : '看板';
        await click(cdp, page.getByRole('button', { name: label, exact: true }));
        await expect(page.getByRole('button', { name: label, exact: true })).toHaveClass(/active/);
        if (scene === 'nav-pull-requests') {
          await click(cdp, page.locator('.board-sidebar').getByRole('button', { name: /代码审查/ }));
        }
      }
      if (scene === 'sidebar-collapsed') {
        await click(cdp, page.getByRole('button', { name: '切换侧边栏', exact: true }));
        await page.waitForTimeout(450);
      }
      if (scene === 'profile-menu') {
        await click(cdp, page.locator('.navigation-rail-settings'));
        await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
      }
      if (scene === 'search-empty' || scene === 'search-actions') {
        await click(cdp, page.getByRole('button', { name: '打开会话搜索', exact: true }));
        await page.getByRole('dialog', { name: 'Command menu', exact: true }).waitFor();
        if (scene === 'search-actions') {
          await page.getByRole('combobox', { name: 'Search chats', exact: true }).fill('New chat');
          await page.getByText('No matches', { exact: true }).waitFor();
          await page.getByRole('option').first().waitFor();
        }
      }
      if (scene === 'activity' || scene === 'activity-options' || scene === 'activity-bell-tooltip') {
        await click(cdp, page.getByRole('button', { name: '任务动态', exact: true }));
        await page.locator('.sidebar-activity-list').waitFor();
        if (scene === 'activity-options') {
          await click(cdp, page.getByRole('button', { name: '活动视图选项', exact: true }));
          await page.getByRole('menu', { name: '活动视图选项', exact: true }).waitFor();
        }
        if (scene === 'activity-bell-tooltip') {
          await mouse(cdp, 900, 100);
          await page.getByRole('button', { name: '任务动态', exact: true }).hover();
          await page.locator('.sidebar-tooltip').waitFor({ state: 'visible' });
        }
      }
      if (scene === 'show-more') await click(cdp, page.getByRole('button', { name: '展开显示', exact: true }));
      if (scene === 'options-menu' || scene === 'sort-menu' || scene === 'organize-menu') {
        await click(cdp, page.getByRole('button', { name: '项目侧边栏选项', exact: true }));
        await page.getByRole('menu', { name: '项目侧边栏选项', exact: true }).waitFor();
      }
      if (scene === 'sort-menu' || scene === 'organize-menu') {
        const label = scene === 'sort-menu' ? '聊天排序方式' : '整理侧边栏';
        await click(cdp, page.getByRole('menuitem', { name: label, exact: true }));
        await page.getByRole('menu', { name: label, exact: true }).waitFor();
      }
      if (scene === 'project-menu') {
        await click(cdp, page.getByRole('button', { name: 'Echora的项目操作', exact: true, includeHidden: true }));
        await page.getByRole('menu', { name: 'Echora的项目操作', exact: true }).waitFor();
      }
      if (scene === 'project-create' || scene === 'project-device') {
        await click(cdp, page.getByRole('button', { name: '添加项目', exact: true }));
        await page.getByRole('dialog').waitFor();
        if (scene === 'project-device') {
          await click(cdp, page.getByRole('button', { name: '项目所在设备', exact: true }));
          await page.getByRole('menu', { name: '项目所在设备', exact: true }).waitFor();
        }
      }
      if (['project-edit', 'project-marker-icons', 'project-marker-emoji'].includes(scene)) {
        await click(cdp, page.getByRole('button', { name: 'Echora的项目操作', exact: true, includeHidden: true }));
        await click(cdp, page.getByRole('menuitem', { name: '编辑', exact: true }));
        await page.getByRole('dialog', { name: '编辑项目', exact: true }).waitFor();
        if (scene !== 'project-edit') {
          await click(cdp, page.getByRole('button', { name: '更改项目标记', exact: true }));
          await page.getByRole('dialog', { name: '项目标记', exact: true }).waitFor();
          if (scene === 'project-marker-emoji') await click(cdp, page.getByRole('button', { name: '表情符号', exact: true }));
        }
      }
      if (scene === 'thread-rename') {
        const label = echora.getByRole('button', { name: '优化左侧边栏交互', exact: true });
        const bounds = (await label.boundingBox())!;
        for (const clickCount of [1, 2]) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount, x: bounds.x + 60, y: bounds.y + 15 });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount, x: bounds.x + 60, y: bounds.y + 15 });
        }
        await page.getByRole('dialog', { name: '重命名聊天', exact: true }).waitFor();
      }
      if (scene === 'recent-options-menu') {
        await click(cdp, page.getByRole('button', { name: '聊天侧边栏选项', exact: true }));
        await page.getByRole('menu', { name: '聊天侧边栏选项', exact: true }).waitFor();
      }
      if (scene === 'project-hover' || scene === 'thread-hover') {
        const row = scene === 'project-hover' ? echora.locator('.project-row')
          : echora.locator('.session-item').filter({ has: page.getByRole('button', { name: '优化左侧边栏交互', exact: true }) });
        const bounds = (await row.boundingBox())!;
        await mouse(cdp, bounds.x + 60, bounds.y + 15);
        await page.getByRole('tooltip').waitFor();
        const card = (await page.getByRole('tooltip').boundingBox())!;
        await mouse(cdp, card.x + 3, card.y + 20);
        await page.getByRole('tooltip').waitFor();
      } else if (scene !== 'activity-bell-tooltip') await mouse(cdp, 1436, 300);
      if (scene === 'selected') {
        await click(cdp, echora.getByRole('button', { name: '优化左侧边栏交互', exact: true }));
        await page.locator('.chat-header').waitFor();
        await mouse(cdp, 1436, 300, true);
      }
      await capture(page, cdp, `${scene}-${theme}`);
    }
    if (model.requests.length !== fixture.threads.length) throw new Error('Sidebar capture sent an unexpected number of fixture model requests');
  } finally {
    await desktop.close();
    await model.close();
    const endpoint = await readFile(join(dataDir, 'server.json'), 'utf8')
      .then(content => JSON.parse(content) as { url: string; token: string })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    if (endpoint) {
      await fetch(`${endpoint.url}/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${endpoint.token}` } });
    }
  }
}
await assertRuntimeBuildUnchanged(buildFiles);
manifest.completedAt = new Date().toISOString();
await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
await writeFile(join(output, 'cdp-inputs.json'), JSON.stringify(inputs, null, 2) + '\n');
