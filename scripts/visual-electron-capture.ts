import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { _electron, type Page } from '@playwright/test';
import type {} from '../desktop/contracts.js';
import { modelConfiguration, startLocalModel } from '../test/fixtures/local-model.js';
import { assertRuntimeBuildUnchanged, buildHash, readRuntimeBuildFiles } from './build-files.js';
import { cleanTemporaryDirectory } from './temporary-directory.js';

const { values } = parseArgs({ options: {
  output: { type: 'string', default: 'artifacts/visual-actual' },
  reference: { type: 'string', default: 'artifacts/visual-reference' },
  compare: { type: 'boolean', default: false },
  workspace: { type: 'boolean', default: false },
} });
const output = resolve(values.output!);
const reference = resolve(values.reference!);
const temporary = await mkdtemp(join(tmpdir(), 'echora-electron-visual-'));
cleanTemporaryDirectory(temporary);
await mkdir(output, { recursive: true });
const environment = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
  value === undefined || key === 'ELECTRON_RUN_AS_NODE' ? [] : [[key, value]]));
const buildFiles = await readRuntimeBuildFiles();
const manifest: { capturedAt: string; completedAt: string | null; electronVersion: string | null;
  buildSha256: string; buildFiles: typeof buildFiles; scenes: Array<Record<string, unknown>> } = {
  capturedAt: new Date().toISOString(), completedAt: null, electronVersion: null, buildFiles,
  buildSha256: buildHash(buildFiles), scenes: [],
};
const command = promisify(execFile);

async function capture(page: Page, name: string, stateDifferences: string[] = []) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.mouse.move(1436, 300);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const metadata = await page.evaluate(() => ({
    viewportWidth: innerWidth, viewportHeight: innerHeight, dpr: devicePixelRatio,
    theme: document.documentElement.dataset.theme,
    source: 'Chromium page.screenshot omitBackground=true; no resizing, alignment or masks',
  }));
  if (metadata.viewportWidth !== 1440 || metadata.viewportHeight !== 900 || metadata.dpr !== 1) {
    throw new Error(`Unexpected Electron capture viewport: ${JSON.stringify(metadata)}`);
  }
  const path = join(output, `${name}.png`);
  await page.screenshot({ path, omitBackground: true, animations: 'disabled' });
  await writeFile(`${path}.render.json`, `${JSON.stringify(metadata, null, 2)}\n`);
  if (name.startsWith('home-')) {
    const typography = await page.evaluate(() => ['body', '#root', '.navigation-rail-item', 'h1', '.reference-icon'].map(selector => {
      const element = document.querySelector(selector);
      if (!element) return { selector, missing: true };
      const style = getComputedStyle(element);
      return { selector, fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
        lineHeight: style.lineHeight, maskImage: style.maskImage, text: element.textContent };
    }));
    await writeFile(join(output, `${name}.typography.json`), `${JSON.stringify(typography, null, 2)}\n`);
  }
  if (name.startsWith('settings-appearance-')) {
    const previews = await page.locator('.reference-theme-options img').evaluateAll(elements => elements.map(element => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return { source: (element as HTMLImageElement).src, border: style.border, background: style.background,
        objectFit: style.objectFit, width: style.width, height: style.height,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
    }));
    await writeFile(join(output, `${name}.previews.json`), `${JSON.stringify(previews, null, 2)}\n`);
  }
  const scene: Record<string, unknown> = { name, metadata, path, stateDifferences };
  if (values.compare) {
    const result = await command('python3', ['scripts/visual-compare.py', '--reference', join(reference, `${name}.png`),
      '--actual', path, '--output', join(output, 'comparison', name), '--report-only']);
    scene.metrics = JSON.parse(result.stdout);
  }
  manifest.scenes.push(scene);
  await writeFile(join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(name, scene.metrics ?? 'captured');
}

for (const theme of ['light', 'dark'] as const) {
  const dataDir = join(temporary, theme, 'server');
  const agentDir = join(temporary, theme, 'agent');
  const model = values.workspace ? await startLocalModel() : null;
  if (model) {
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'echora-test', defaultModel: 'test',
      retry: { enabled: false }, compaction: { enabled: false } }));
  }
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
    await page.waitForFunction(() => typeof window.echora === 'object');
    await page.evaluate(value => { localStorage.setItem('echora.theme', value); localStorage.removeItem('echora.activeSession'); }, theme);
    await page.reload();
    await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor({ state: 'visible' });
    await page.waitForFunction(() => !(document.querySelector('button[aria-label="新建会话"]') as HTMLButtonElement).disabled);
    manifest.electronVersion = await desktop.evaluate(() => process.versions.electron);
    await capture(page, `home-${theme}`, ['原生模型标签为“6.1 Sol 轻度”，Electron 展示真实 Pi 配置的“Pi 默认模型”。']);
    await page.getByRole('button', { name: '任务面板', exact: true }).click();
    await page.locator('.tasks-page').waitFor();
    await capture(page, `tasks-${theme}`);
    await page.getByRole('navigation', { name: '应用导航', exact: true }).getByRole('button', { name: '插件', exact: true }).click();
    await capture(page, `custom-plugins-${theme}`);
    await page.locator('.custom-page-sidebar').getByRole('button', { name: '技能', exact: true }).click();
    await capture(page, `custom-skills-${theme}`, ['原生展示 5 个 Codex 系统技能；Pi 当前未选择会话，展示资源空态。']);
    await page.locator('.navigation-rail-settings').click();
    await page.locator('.reference-settings-navigation').getByRole('button', { name: '常规', exact: true }).click();
    await capture(page, `settings-general-${theme}`, ['原生包含后台关闭、引导、Repo、PR 和 Editor 开关；Electron 展示本阶段已实现的 Pi 行为及尚未接入的禁用状态。']);
    await page.locator('.reference-settings-navigation').getByRole('button', { name: '外观', exact: true }).click();
    await capture(page, `settings-appearance-${theme}`);
    if (model) {
      await page.getByRole('button', { name: '返回应用', exact: true }).click();
      const cwd = join(reference, 'project');
      await desktop.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      }, cwd);
      await page.getByRole('button', { name: '新建会话', exact: true }).click();
      await page.getByRole('button', { name: '添加项目', exact: true }).click();
      await page.getByRole('dialog').getByLabel('新会话名称').fill('深入分析当前项目');
      await page.getByRole('dialog').getByRole('button', { name: '创建会话', exact: true }).click();
      await page.getByRole('button', { name: '收起工作区', exact: true }).click();
      await page.getByRole('treeitem', { name: 'README.md', exact: true }).waitFor();
      const handle = await page.locator('.right-handle').boundingBox();
      if (!handle) throw new Error('Expected the workspace resize handle');
      await page.mouse.move(handle.x + handle.width / 2, 450);
      await page.mouse.down();
      await page.mouse.move(880, 450);
      await page.mouse.up();
      await capture(page, `files-${theme}`, [
        '原生 fixture 直接打开项目而没有会话；Electron 需要选择真实会话。',
        '项目文件和工作区宽度 560px 相同，Electron 导航保留真实项目与会话。',
      ]);
      await page.getByRole('button', { name: '展开工作区', exact: true }).click();
      model.enqueue(
        { type: 'tool', name: 'read', arguments: { path: 'README.md' },
          text: '我会从仓库结构、核心运行链路和协议适配层逐项核对。' },
        { type: 'tool', name: 'bash', arguments: { command: "printf 'Echora workspace inspected\\n'" } },
        { type: 'text', text: '分析完成，关键链路已经核对。' },
      );
      await page.locator('.workspace').getByLabel('消息输入').fill('深入分析当前项目');
      await page.locator('.workspace').getByRole('button', { name: '发送消息', exact: true }).click();
      await page.getByLabel('主会话消息').getByText('分析完成，关键链路已经核对。', { exact: true }).waitFor();
      await page.waitForFunction(async () => (await window.echora.request<Array<{ status: string }>>('GET', '/tasks'))
        .every(task => task.status !== 'queued' && task.status !== 'running'));
      await page.getByLabel('主会话消息').locator('.tool-group[data-tool-count="2"] .tool-group-toggle').click();
      await capture(page, `conversation-${theme}`, [
        '用户与助手文本、工具类别相同；Electron 经本地 HTTP 模型 fixture 实际执行 Pi read/bash 工具，并展开连续工具组。',
        '原生 fixture 没有持久会话；Electron 导航展示真实会话和本地 fixture 模型名称。',
      ]);
    }
  } finally {
    await desktop.close();
    if (model) await model.close();
    let endpoint: { url: string; token: string } | null = null;
    try { endpoint = JSON.parse(await readFile(join(dataDir, 'server.json'), 'utf8')) as { url: string; token: string }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (endpoint) {
      await fetch(`${endpoint.url}/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${endpoint.token}` } });
    }
  }
}
await assertRuntimeBuildUnchanged(buildFiles);
manifest.completedAt = new Date().toISOString();
await writeFile(join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
