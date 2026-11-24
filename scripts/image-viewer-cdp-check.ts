import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, _electron, type Browser, type ElectronApplication, type Page } from 'playwright';
import { expect } from '@playwright/test';

const output = resolve('artifacts/image-viewer-actual');
const fixture = resolve('test/fixtures/image-viewer.png');
const temporary = await mkdtemp(join(tmpdir(), 'echora-image-viewer-cdp-'));
const socket = createServer();
await new Promise<void>((resolveServer, reject) => {
  socket.once('error', reject);
  socket.listen(0, '127.0.0.1', resolveServer);
});
const address = socket.address();
assert(address && typeof address !== 'string');
const endpoint = `http://127.0.0.1:${address.port}`;
await new Promise<void>(resolveClose => socket.close(() => resolveClose()));
await mkdir(output, { recursive: true });

interface CheckResult { name: string; status: 'passed' | 'failed'; error?: string }
const report = {
  startedAt: new Date().toISOString(),
  completedAt: null as string | null,
  outcome: 'running' as 'running' | 'passed' | 'failed',
  connection: { endpoint, transport: 'chromium.connectOverCDP' },
  checks: [] as CheckResult[],
  screenshots: [] as string[],
  pageErrors: [] as string[],
};
let desktop: ElectronApplication | null = null;
let browser: Browser | null = null;
let page!: Page;

async function check(name: string, action: () => Promise<void>) {
  try {
    await action();
    report.checks.push({ name, status: 'passed' });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, status: 'failed', error: String(error) });
    throw error;
  }
}

async function capture(name: string) {
  const path = join(output, `${name}.png`);
  await page.screenshot({ path, animations: 'disabled' });
  report.screenshots.push(path);
}

async function openViewer() {
  if (await page.getByRole('dialog', { name: '图片预览', exact: true }).count()) return;
  const attachment = page.locator('.composer-attachment-preview');
  if (!(await attachment.count())) {
    await page.locator('.composer input[type=file]').setInputFiles(fixture);
  }
  await page.locator('.composer-attachment-preview').click();
  await page.getByRole('dialog', { name: '图片预览', exact: true }).waitFor();
}

async function rect(selector: string) {
  const box = await page.locator(selector).boundingBox();
  assert(box, `Missing bounds for ${selector}`);
  return box;
}

try {
  const environment = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
    value === undefined || key === 'ELECTRON_RUN_AS_NODE' ? [] : [[key, value]]));
  desktop = await _electron.launch({
    args: [`--remote-debugging-port=${address.port}`, '--force-device-scale-factor=1', resolve('.')],
    env: {
      ...environment,
      ECHORA_DATA_DIR: join(temporary, 'server'),
      ECHORA_AGENT_DIR: join(temporary, 'agent'),
      ECHORA_USER_DATA_DIR: join(temporary, 'desktop'),
    },
  });
  await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) => {
    const owner = BrowserWindow.getAllWindows()[0]!;
    owner.setContentSize(1440, 900);
    if (process.platform === 'darwin') owner.setWindowButtonVisibility(false);
  });
  browser = await chromium.connectOverCDP(endpoint);
  page = browser.contexts()[0]!.pages().find(candidate => candidate.url().includes('dist-renderer'))!;
  assert(page, 'CDP did not expose the Electron renderer');
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) {
      report.pageErrors.push(message.text());
    }
  });
  await page.waitForFunction(() => typeof window.echora === 'object');
  await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
  await page.evaluate(() => {
    localStorage.setItem('echora.theme', 'dark');
    document.documentElement.dataset.theme = 'dark';
  });
  await page.locator('.composer input[type=file]').setInputFiles(fixture);
  await page.locator('.composer-attachment-preview').waitFor();
  await openViewer();
  await page.waitForTimeout(350);

  await check('viewer uses the reference 1440x900 geometry', async () => {
    const title = await rect('.image-viewer-title');
    const zoom = await rect('.image-viewer-zoom');
    const open = await rect('.image-viewer-open-group');
    const download = await rect('button[aria-label="下载"]');
    const side = await rect('.image-viewer-side-open');
    const close = await rect('button[aria-label="关闭查看器"]');
    const toolbar = await rect('.image-viewer-toolbar');
    assert.deepEqual(
      [title.x, title.y, title.width, title.height],
      [90, 8, 88, 32],
    );
    for (const [actual, expected] of [
      [zoom, [1058.56, 8, 60.44, 32]],
      [open, [1125, 8, 86, 32]],
      [download, [1217, 8, 32, 32]],
      [side, [1255, 8, 139, 32]],
      [close, [1400, 8, 32, 32]],
      [toolbar, [504, 814.66, 432, 40]],
    ] as const) {
      assert.deepEqual(
        [actual.x, actual.y, actual.width, actual.height].map(value => Math.round(value * 100) / 100),
        expected,
      );
    }
    await capture('viewer-1440');
  });

  await check('zoom menu exposes the same options and geometry', async () => {
    await page.getByRole('button', { name: /^缩放 \d+%$/ }).click();
    const menu = page.getByRole('menu', { name: '缩放', exact: true });
    await expect(menu).toBeVisible();
    const box = await menu.boundingBox();
    assert(box);
    for (const [actual, expected] of [
      [box.x, 958],
      [box.y, 45],
      [box.width, 160],
      [box.height, 188],
    ] as const) assert(Math.abs(actual - expected) < 1);
    await expect(menu.getByRole('menuitemradio')).toHaveCount(6);
    await menu.getByRole('menuitemradio', { name: '50%', exact: true }).click();
    await expect(page.locator('.image-viewer-zoom')).toContainText('50%');
    await page.getByRole('button', { name: /^缩放 \d+%$/ }).click();
    await page.getByRole('menuitemradio', { name: '缩放至适合窗口', exact: true }).click();
    await expect(page.locator('.image-viewer-zoom')).not.toContainText('50%');
  });

  await check('comment mode positions a numbered inline comment', async () => {
    await page.getByRole('button', { name: '添加评论', exact: true }).click();
    const toolbar = await rect('.image-viewer-toolbar');
    assert.equal(toolbar.width, 245);
    const image = await rect('.image-viewer-image-frame');
    await page.mouse.click(image.x + image.width * 0.56, image.y + image.height * 0.45);
    const input = page.getByRole('textbox', { name: '添加评论', exact: true });
    await expect(input).toBeVisible();
    await input.fill('检查这个区域');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.getByRole('button', { name: /^评论 1:/ })).toBeVisible();
    await capture('comment');
    await page.getByRole('button', { name: '取消', exact: true }).click();
  });

  await check('annotation stays inside the full-size preview', async () => {
    await page.getByTitle('标注', { exact: true }).click();
    await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toBeVisible();
    await expect(page.getByLabel('工作区面板', { exact: true })).toHaveCount(0);
    const toolbar = await rect('.image-viewer-toolbar');
    assert(Math.abs(toolbar.width - 378) < 1);
    assert(Math.abs(toolbar.y - 814.66) < 1);
    await expect(page.getByRole('button', { name: '画笔', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await capture('annotation-overlay');
  });

  await check('annotation drawing supports undo and redo', async () => {
    const layer = page.locator('.image-viewer-interaction-layer');
    const box = await layer.boundingBox();
    assert(box);
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.35);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * 0.55, { steps: 12 });
    await page.mouse.up();
    await expect(page.locator('.image-viewer-annotations polyline')).toHaveCount(1);
    const undoButton = page.getByRole('button', { name: '撤销', exact: true });
    await expect(undoButton).toBeEnabled();
    await undoButton.click();
    await expect(page.locator('.image-viewer-annotations polyline')).toHaveCount(0);
    await page.getByRole('button', { name: '重做', exact: true }).click();
    await expect(page.locator('.image-viewer-annotations polyline')).toHaveCount(1);
  });

  await check('text and shape tools edit at image coordinates', async () => {
    const layer = page.locator('.image-viewer-interaction-layer');
    const box = await layer.boundingBox();
    assert(box);
    await page.getByRole('button', { name: '文本', exact: true }).click();
    await page.mouse.click(box.x + box.width * 0.34, box.y + box.height * 0.62);
    const input = page.getByRole('textbox', { name: '添加文本', exact: true });
    await input.fill('Review');
    await input.press('Enter');
    await expect(page.locator('.image-viewer-annotations text')).toHaveText('Review');
    await page.getByRole('button', { name: '形状', exact: true }).click();
    await page.getByRole('menuitemradio', { name: '箭头', exact: true }).click();
    await page.mouse.move(box.x + box.width * 0.42, box.y + box.height * 0.66);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.66, box.y + box.height * 0.42, { steps: 10 });
    await page.mouse.up();
    await expect(page.locator('.image-viewer-annotations g line')).toHaveCount(3);
  });

  await check('download saves a real decoded image', async () => {
    const savePath = join(temporary, 'edited-image.png');
    await desktop!.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    }, savePath);
    await page.getByRole('button', { name: '取消标注', exact: true }).click();
    await page.getByRole('dialog', { name: '图片预览', exact: true })
      .getByRole('button', { name: '下载', exact: true }).click();
    await expect.poll(async () => stat(savePath).then(() => true, () => false)).toBe(true);
    assert((await stat(savePath)).size > 100);
    assert((await readFile(savePath)).subarray(1, 4).toString() === 'PNG');
  });

  await check('erase applies a transparent brush edit to the image', async () => {
    const sourceBefore = await page.locator('.image-viewer-image').getAttribute('src');
    await page.getByRole('button', { name: '擦除', exact: true }).click();
    const toolbar = await rect('.image-viewer-toolbar');
    assert.equal(toolbar.width, 258);
    const layer = page.locator('.image-viewer-interaction-layer');
    const box = await layer.boundingBox();
    assert(box);
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.36, box.y + box.height * 0.38, { steps: 8 });
    await page.mouse.up();
    const send = page.getByRole('button', { name: '发送', exact: true });
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.locator('.image-viewer-toast[role="status"]')).toContainText('已移除涂抹区域');
    const sourceAfter = await page.locator('.image-viewer-image').getAttribute('src');
    assert.notEqual(sourceAfter, sourceBefore);
  });

  await check('resize menu uses the five reference aspect ratios', async () => {
    await page.getByRole('button', { name: '调整大小', exact: true }).click();
    const menu = page.getByRole('menu', { name: '调整大小', exact: true });
    const box = await menu.boundingBox();
    assert(box);
    assert(Math.abs(box.x - 808) < 1);
    assert(Math.abs(box.y - 661) < 1, `Resize menu y was ${box.y}`);
    assert(Math.abs(box.width - 160) < 1);
    assert(Math.abs(box.height - 150.8) < 1);
    await expect(menu.getByRole('menuitem')).toHaveCount(5);
    await menu.getByRole('menuitem', { name: /宽屏 16:9/ }).click();
    await expect(page.getByLabel('工作区面板', { exact: true })).toBeVisible();
    await expect.poll(() => page.locator('.image-viewer.is-compact .image-viewer-image').evaluate(image => {
      const element = image as HTMLImageElement;
      return Math.abs(element.naturalWidth / element.naturalHeight - 16 / 9);
    })).toBeLessThan(0.001);
    await page.getByRole('button', { name: /^关闭.*标签页$/ }).last().click();
    await openViewer();
  });

  await check('background removal updates the displayed resource', async () => {
    const sourceBefore = await page.locator('.image-viewer-image').getAttribute('src');
    await page.getByRole('button', { name: '移除背景', exact: true }).click();
    await expect(page.locator('.image-viewer-toast[role="status"]')).toContainText('已移除背景', { timeout: 20_000 });
    const sourceAfter = await page.locator('.image-viewer-image').getAttribute('src');
    assert.notEqual(sourceAfter, sourceBefore);
  });

  await check('blank backdrop and Escape dismiss the viewer', async () => {
    await page.mouse.click(20, 400);
    await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toHaveCount(0);
    await openViewer();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toHaveCount(0);
  });

  report.completedAt = new Date().toISOString();
  assert.deepEqual(report.pageErrors, []);
  report.outcome = 'passed';
  await writeFile(join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`PASS image viewer CDP checks (${report.checks.length})`);
} catch (error) {
  report.completedAt = new Date().toISOString();
  report.outcome = 'failed';
  await writeFile(join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  throw error;
} finally {
  await browser?.close();
  await desktop?.close();
  await rm(temporary, { recursive: true, force: true });
}
