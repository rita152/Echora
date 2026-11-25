import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, _electron, expect, type Browser, type ElectronApplication, type Page } from '@playwright/test';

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

  await check('composer attachment hover shows overhanging white remove badge', async () => {
    const thumb = page.locator('.composer-attachment-image');
    const remove = page.locator('.composer-attachment-remove');
    await page.mouse.move(10, 10);
    await expect(remove).toHaveCSS('opacity', '0');
    await thumb.hover();
    await page.waitForTimeout(160);
    await expect(remove).toHaveCSS('opacity', '1');
    await expect(remove).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    const thumbBox = await thumb.boundingBox();
    const removeBox = await remove.boundingBox();
    assert(thumbBox && removeBox);
    assert.deepEqual([thumbBox.width, thumbBox.height], [112, 112]);
    assert.deepEqual([removeBox.width, removeBox.height], [16, 16]);
    assert(removeBox.x + removeBox.width > thumbBox.x + thumbBox.width);
    assert(removeBox.y < thumbBox.y);
    await capture('composer-attachment-hover');
    await remove.click();
    await expect(thumb).toHaveCount(0);
    await page.locator('.composer input[type=file]').setInputFiles(fixture);
    await page.locator('.composer-attachment-preview').waitFor();
  });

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
      [toolbar, [627, 814.66, 186, 40]],
    ] as const) {
      assert.deepEqual(
        [actual.x, actual.y, actual.width, actual.height].map(value => Math.round(value * 100) / 100),
        expected,
      );
    }
    await expect(page.getByRole('button', { name: '移除背景', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '擦除', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '调整大小', exact: true })).toHaveCount(0);
    const frame = await rect('.image-viewer-image-frame');
    assert(
      frame.y + frame.height <= toolbar.y - 8,
      `Expected image bottom (${frame.y + frame.height}) above toolbar top (${toolbar.y})`,
    );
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

  await check('toolbar drag moves freely and Home resets position', async () => {
    const handle = page.locator('.image-viewer-drag-handle');
    const before = await rect('.image-viewer-toolbar');
    const hBox = await handle.boundingBox();
    assert(hBox);
    await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(hBox.x + hBox.width / 2 + 40, hBox.y + hBox.height / 2 - 140, { steps: 6 });
    await page.mouse.up();
    const moved = await rect('.image-viewer-toolbar');
    assert(before.y - moved.y > 80, `Expected toolbar to move up > 80px, moved ${before.y - moved.y}`);
    await handle.focus();
    await page.keyboard.press('Home');
    const reset = await rect('.image-viewer-toolbar');
    assert(Math.abs(reset.y - before.y) < 1);
  });

  await check('comment mode supports adding, viewing, editing, and deleting comments', async () => {
    await page.getByRole('button', { name: '添加评论', exact: true }).click();
    const toolbar = await rect('.image-viewer-toolbar');
    assert.equal(toolbar.width, 245);
    await capture('comment-mode');
    const image = await rect('.image-viewer-image-frame');
    await page.mouse.click(image.x + image.width * 0.56, image.y + image.height * 0.45);
    await expect(page.locator('.image-viewer-comment-pin.is-draft')).toHaveText('1');
    const input = page.getByRole('textbox', { name: '添加评论', exact: true });
    await expect(input).toBeVisible();
    await input.fill('检查这个区域');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const pin = page.getByRole('button', { name: /^评论 1:/ });
    await expect(pin).toBeVisible();
    await capture('comment');

    // Click pin to inspect, edit, and delete comment
    await pin.click();
    await expect(page.locator('.image-viewer-comment-card')).toContainText('检查这个区域');
    await page.getByRole('button', { name: '编辑评论', exact: true }).click();
    const editInput = page.getByRole('textbox', { name: '编辑评论', exact: true });
    await editInput.fill('已更新评论');
    await page.getByRole('button', { name: '保存评论', exact: true }).click();
    await expect(page.locator('.image-viewer-comment-card')).toContainText('已更新评论');
    await page.getByRole('button', { name: '删除评论', exact: true }).click();
    await expect(page.getByRole('button', { name: /^评论 1:/ })).toHaveCount(0);
    await page.getByRole('button', { name: '取消', exact: true }).click();
  });

  await check('annotation slider, divider, Save button, color palette, and shapes grid match reference', async () => {
    await page.getByTitle('标注', { exact: true }).click();
    await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toBeVisible();
    await expect(page.getByLabel('工作区面板', { exact: true })).toHaveCount(0);

    // Left slider sits near left window edge (x < 40)
    const slider = await rect('.image-viewer-annotation-size');
    assert(slider.x < 40, `Expected slider near left edge (x < 40), got ${slider.x}`);

    const toolbar = await rect('.image-viewer-toolbar');
    assert(Math.abs(toolbar.y - 814.66) < 1);
    await expect(page.locator('.image-viewer-toolbar-divider')).toBeVisible();
    const saveButton = page.locator('.image-viewer-save');
    await expect(saveButton).toHaveText('Save');
    await expect(saveButton).toBeDisabled();
    await expect(page.getByRole('button', { name: '画笔', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await capture('annotation-overlay');

    // Color picker popover: 14 swatches (1 custom wheel + 13 presets), centered above button, toggles closed
    const colorTrigger = page.getByRole('button', { name: '墨迹颜色', exact: true });
    await colorTrigger.click();
    const colorsMenu = page.getByRole('menu', { name: '墨迹颜色', exact: true });
    await expect(colorsMenu).toBeVisible();
    await expect(colorsMenu.locator('input[type="color"]')).toHaveCount(1);
    await expect(colorsMenu.getByRole('menuitemradio')).toHaveCount(13);
    const colorBtnBox = await colorTrigger.boundingBox();
    const colorMenuBox = await colorsMenu.boundingBox();
    assert(colorBtnBox && colorMenuBox);
    assert(
      Math.abs((colorMenuBox.x + colorMenuBox.width / 2) - (colorBtnBox.x + colorBtnBox.width / 2)) < 4,
      'Color popover is not centered above color trigger',
    );
    assert(colorMenuBox.y + colorMenuBox.height < colorBtnBox.y, 'Color popover should open above toolbar');
    await capture('annotation-colors');
    // Toggle closed by clicking trigger again
    await colorTrigger.click();
    await expect(colorsMenu).toHaveCount(0);
    // Open again and pick custom color + preset color
    await colorTrigger.click();
    await colorsMenu.locator('input[type="color"]').fill('#12ab34');
    await expect(colorsMenu.locator('.is-wheel')).toHaveClass(/is-selected/);
    await colorsMenu.getByRole('menuitemradio', { name: '颜色 #dc2626', exact: true }).click();
    await expect(colorsMenu).toHaveCount(0);

    // Shapes popover: 4x2 grid of 8 icons, centered above button, toggles closed
    const shapesTrigger = page.getByRole('button', { name: '形状', exact: true });
    await shapesTrigger.click();
    const shapesMenu = page.getByRole('menu', { name: '形状', exact: true });
    await expect(shapesMenu).toBeVisible();
    await expect(shapesMenu.getByRole('menuitemradio')).toHaveCount(8);
    const shapesBtnBox = await shapesTrigger.boundingBox();
    const shapesMenuBox = await shapesMenu.boundingBox();
    assert(shapesBtnBox && shapesMenuBox);
    assert(
      Math.abs((shapesMenuBox.x + shapesMenuBox.width / 2) - (shapesBtnBox.x + shapesBtnBox.width / 2)) < 4,
      'Shapes popover is not centered above shapes trigger',
    );
    await capture('annotation-shapes');
    // Toggle closed by clicking trigger again
    await shapesTrigger.click();
    await expect(shapesMenu).toHaveCount(0);
  });

  await check('stroke-width slider adjusts new strokes, shapes, and selected annotations', async () => {
    const slider = page.locator('.image-viewer-annotation-size');
    const sBox = await rect('.image-viewer-annotation-size');
    const layer = page.locator('.image-viewer-interaction-layer');
    const lBox = await layer.boundingBox();
    assert(lBox);

    // Top cap and bottom cap work reliably, plus left/right edge drags
    await page.mouse.click(sBox.x + sBox.width / 2, sBox.y + 6);
    await expect(slider).toHaveAttribute('aria-valuenow', '32');
    await page.mouse.click(sBox.x + sBox.width / 2, sBox.y + sBox.height - 6);
    await expect(slider).toHaveAttribute('aria-valuenow', '2');

    // Dragging from right edge up and out of bounds shows live preview bubble and hides it on release
    await page.mouse.move(sBox.x + sBox.width - 2, sBox.y + sBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(sBox.x + sBox.width + 40, sBox.y + 10, { steps: 6 });
    const preview = page.locator('.image-viewer-size-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('32px');
    await capture('slider-dragging');
    await page.mouse.up();
    await expect(preview).toHaveCount(0);
    await expect(slider).toHaveAttribute('aria-valuenow', '32');

    // Dragging from left edge down reaches min (2)
    await page.mouse.move(sBox.x + 2, sBox.y + sBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(sBox.x + 2, sBox.y + sBox.height - 6, { steps: 6 });
    await page.mouse.up();
    await expect(slider).toHaveAttribute('aria-valuenow', '2');

    // Draw thick brush stroke at max (32)
    await page.mouse.click(sBox.x + sBox.width / 2, sBox.y + 6);
    await expect(slider).toHaveAttribute('aria-valuenow', '32');
    await page.getByRole('button', { name: '画笔', exact: true }).click();
    await page.mouse.move(lBox.x + lBox.width * 0.2, lBox.y + lBox.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(lBox.x + lBox.width * 0.45, lBox.y + lBox.height * 0.25, { steps: 6 });
    await page.mouse.up();
    const maxStrokeWidth = Number(await page.locator('.image-viewer-annotations polyline').nth(0).getAttribute('stroke-width'));

    // Set slider to min (2) and draw thin brush stroke
    await page.mouse.click(sBox.x + sBox.width / 2, sBox.y + sBox.height - 6);
    await expect(slider).toHaveAttribute('aria-valuenow', '2');
    await page.mouse.move(lBox.x + lBox.width * 0.2, lBox.y + lBox.height * 0.35);
    await page.mouse.down();
    await page.mouse.move(lBox.x + lBox.width * 0.45, lBox.y + lBox.height * 0.35, { steps: 6 });
    await page.mouse.up();
    const minStrokeWidth = Number(await page.locator('.image-viewer-annotations polyline').nth(1).getAttribute('stroke-width'));
    assert(maxStrokeWidth > minStrokeWidth * 10, `Expected max (${maxStrokeWidth}) > min (${minStrokeWidth}) * 10`);

    // Draw line shape at max vs min
    await page.getByRole('button', { name: '形状', exact: true }).click();
    await page.getByRole('menuitemradio', { name: '直线', exact: true }).click();
    await page.mouse.click(sBox.x + sBox.width / 2, sBox.y + 6);
    await page.mouse.move(lBox.x + lBox.width * 0.55, lBox.y + lBox.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(lBox.x + lBox.width * 0.75, lBox.y + lBox.height * 0.25, { steps: 4 });
    await page.mouse.up();
    const maxLineWidth = Number(await page.locator('.image-viewer-annotations line').nth(0).getAttribute('stroke-width'));

    await page.mouse.click(sBox.x + sBox.width / 2, sBox.y + sBox.height - 6);
    await page.mouse.move(lBox.x + lBox.width * 0.55, lBox.y + lBox.height * 0.35);
    await page.mouse.down();
    await page.mouse.move(lBox.x + lBox.width * 0.75, lBox.y + lBox.height * 0.35, { steps: 4 });
    await page.mouse.up();
    const minLineWidth = Number(await page.locator('.image-viewer-annotations line').nth(1).getAttribute('stroke-width'));
    assert(maxLineWidth > minLineWidth * 10, `Expected max line (${maxLineWidth}) > min line (${minLineWidth}) * 10`);

    // Select thin stroke and live-update its width with the slider, then undo in one step
    await page.getByRole('button', { name: '选择', exact: true }).click();
    await page.mouse.click(lBox.x + lBox.width * 0.32, lBox.y + lBox.height * 0.35);
    await expect(page.locator('.image-viewer-selection-box')).toBeVisible();
    await page.mouse.move(sBox.x + sBox.width / 2, sBox.y + sBox.height - 6);
    await page.mouse.down();
    await page.mouse.move(sBox.x + sBox.width / 2, sBox.y + 6, { steps: 6 });
    await page.mouse.up();
    const updatedStrokeWidth = Number(await page.locator('.image-viewer-annotations polyline').nth(1).getAttribute('stroke-width'));
    assert(updatedStrokeWidth > minStrokeWidth * 10, `Expected selected stroke width (${updatedStrokeWidth}) to increase`);
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    const revertedStrokeWidth = Number(await page.locator('.image-viewer-annotations polyline').nth(1).getAttribute('stroke-width'));
    assert.equal(revertedStrokeWidth, minStrokeWidth);

    // Cancel and reopen annotation cleanly for the remaining checks
    await page.getByRole('button', { name: '取消标注', exact: true }).click();
    await page.getByTitle('标注', { exact: true }).click();
  });

  let srcBeforeCancel = '';
  let srcAfterSave = '';

  await check('annotation drawing, undo/redo, text, shapes, select/move, eraser, cancel, and Save work', async () => {
    const layer = page.locator('.image-viewer-interaction-layer');
    const box = await layer.boundingBox();
    assert(box);
    const saveButton = page.locator('.image-viewer-save');

    // Brush stroke + Undo + Redo
    await page.getByRole('button', { name: '画笔', exact: true }).click();
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.35);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * 0.55, { steps: 12 });
    await page.mouse.up();
    await expect(page.locator('.image-viewer-annotations polyline')).toHaveCount(1);
    await expect(saveButton).toBeEnabled();
    const undoButton = page.getByRole('button', { name: '撤销', exact: true });
    await expect(undoButton).toBeEnabled();
    await undoButton.click();
    await expect(page.locator('.image-viewer-annotations polyline')).toHaveCount(0);
    await expect(undoButton).toBeDisabled();
    await expect(saveButton).toBeDisabled();
    await page.getByRole('button', { name: '重做', exact: true }).click();
    await expect(page.locator('.image-viewer-annotations polyline')).toHaveCount(1);
    await expect(saveButton).toBeEnabled();

    // Text tool (Enter + blur commit)
    await page.getByRole('button', { name: '文本', exact: true }).click();
    await page.mouse.click(box.x + box.width * 0.34, box.y + box.height * 0.62);
    const input = page.getByRole('textbox', { name: '添加文本', exact: true });
    await input.fill('Review');
    await input.press('Enter');
    await expect(page.locator('.image-viewer-annotations text')).toHaveText('Review');

    await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.72);
    const blurInput = page.getByRole('textbox', { name: '添加文本', exact: true });
    await blurInput.fill('BlurCommit');
    await blurInput.blur();
    await expect(page.locator('.image-viewer-annotations text')).toHaveCount(2);

    // Shape tool (rectangle) + annotation eraser across edge (without colored preview stroke)
    await page.getByRole('button', { name: '形状', exact: true }).click();
    await page.getByRole('menuitemradio', { name: '矩形', exact: true }).click();
    await page.mouse.move(box.x + box.width * 0.42, box.y + box.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.66, box.y + box.height * 0.48, { steps: 10 });
    await page.mouse.up();
    await expect(page.locator('.image-viewer-annotations rect:not(.image-viewer-selection-box)')).toHaveCount(1);

    // Select & drag move rectangle, then delete BlurCommit text
    await page.getByRole('button', { name: '选择', exact: true }).click();
    await page.mouse.click(box.x + box.width * 0.54, box.y + box.height * 0.25);
    await expect(page.locator('.image-viewer-selection-box')).toBeVisible();
    const rectBefore = await page.locator('.image-viewer-annotations rect:not(.image-viewer-selection-box)').getAttribute('x');
    await page.mouse.move(box.x + box.width * 0.54, box.y + box.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.60, box.y + box.height * 0.28, { steps: 6 });
    await page.mouse.up();
    const rectAfter = await page.locator('.image-viewer-annotations rect:not(.image-viewer-selection-box)').getAttribute('x');
    assert.notEqual(rectAfter, rectBefore);

    // Annotation eraser sweeps across top edge of moved rectangle
    await page.getByRole('button', { name: '橡皮擦', exact: true }).click();
    await page.mouse.move(box.x + box.width * 0.54, box.y + box.height * 0.20);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.54, box.y + box.height * 0.36, { steps: 6 });
    // Ensure eraser drag does NOT render a colored brush stroke, only dashed trail
    await expect(page.locator('.image-viewer-annotation-eraser-trail')).toHaveCount(1);
    await page.mouse.up();
    await expect(page.locator('.image-viewer-annotations rect:not(.image-viewer-selection-box)')).toHaveCount(0);

    // Cancel discards unsaved annotations
    srcBeforeCancel = (await page.locator('.image-viewer-image').getAttribute('src')) ?? '';
    assert.ok(srcBeforeCancel);
    await page.getByRole('button', { name: '取消标注', exact: true }).click();
    await expect(page.locator('.image-viewer-annotations polyline')).toHaveCount(0);
    assert.equal(await page.locator('.image-viewer-image').getAttribute('src'), srcBeforeCancel);

    // Re-enter annotate, draw arrow, and Save bakes into editor.src
    await page.getByTitle('标注', { exact: true }).click();
    await page.getByRole('button', { name: '形状', exact: true }).click();
    await page.getByRole('menuitemradio', { name: '箭头', exact: true }).click();
    await page.mouse.move(box.x + box.width * 0.42, box.y + box.height * 0.66);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.66, box.y + box.height * 0.42, { steps: 10 });
    await page.mouse.up();
    await expect(page.locator('.image-viewer-annotations g line')).toHaveCount(3);
    await page.locator('.image-viewer-save').click();
    await expect(page.locator('.image-viewer-toast[role="status"]')).toContainText('已保存标注');
    srcAfterSave = (await page.locator('.image-viewer-image').getAttribute('src')) ?? '';
    assert.notEqual(srcAfterSave, srcBeforeCancel);
  });

  await check('download saves a real decoded image', async () => {
    const savePath = join(temporary, 'edited-image.png');
    await desktop!.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    }, savePath);
    await page.getByRole('dialog', { name: '图片预览', exact: true })
      .getByRole('button', { name: '下载', exact: true }).click();
    await expect.poll(async () => stat(savePath).then(() => true, () => false)).toBe(true);
    assert((await stat(savePath)).size > 100);
    assert((await readFile(savePath)).subarray(1, 4).toString() === 'PNG');
  });

  await check('side panel compact viewer keeps menus aligned', async () => {
    await page.getByRole('button', { name: '在侧面板中打开', exact: true }).click();
    await expect(page.getByLabel('工作区面板', { exact: true })).toBeVisible();
    const panelViewer = page.locator('.image-viewer.is-compact');
    await expect(panelViewer).toBeVisible();
    const panelBox = await panelViewer.boundingBox();
    assert(panelBox);
    const compactFrame = await panelViewer.locator('.image-viewer-image-frame').boundingBox();
    const compactToolbar = await panelViewer.locator('.image-viewer-toolbar').boundingBox();
    assert(compactFrame && compactToolbar);
    assert(
      compactFrame.y + compactFrame.height <= compactToolbar.y - 8,
      `Expected compact image bottom (${compactFrame.y + compactFrame.height}) above toolbar top (${compactToolbar.y})`,
    );
    await panelViewer.getByRole('button', { name: /^缩放 \d+%$/ }).click();
    const compactZoomMenu = panelViewer.getByRole('menu', { name: '缩放', exact: true });
    const czBox = await compactZoomMenu.boundingBox();
    assert(czBox);
    assert(czBox.x >= panelBox.x && czBox.x + czBox.width <= panelBox.x + panelBox.width);
    await panelViewer.getByRole('button', { name: /^缩放 \d+%$/ }).click();
    await panelViewer.getByRole('button', { name: '打开选项菜单', exact: true }).click();
    const compactOpenMenu = panelViewer.getByRole('menu', { name: '打开选项', exact: true });
    await expect(compactOpenMenu.getByRole('menuitem', { name: '复制图片', exact: true })).toBeVisible();
    const coBox = await compactOpenMenu.boundingBox();
    assert(coBox);
    assert(coBox.x >= panelBox.x && coBox.x + coBox.width <= panelBox.x + panelBox.width);

    await page.getByRole('button', { name: /^关闭.*标签页$/ }).last().click();
    await openViewer();
  });

  await check('blank backdrop and Escape dismiss the viewer', async () => {
    await page.mouse.click(20, 400);
    await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toHaveCount(0);
    await openViewer();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: '图片预览', exact: true })).toHaveCount(0);
    await page.mouse.move(10, 10);
    await expect(page.locator('.composer-attachment-remove')).toHaveCSS('opacity', '0');
  });

  await check('non-destructive vector layer re-edits, clears all, and adds to composer', async () => {
    await openViewer();
    const dialog = page.getByRole('dialog', { name: '图片预览', exact: true });
    await expect(dialog.locator('.image-viewer-image')).toHaveAttribute('src', srcAfterSave);
    await expect(dialog.getByRole('button', { name: '添加到输入区', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '清空全部标注', exact: true })).toBeVisible();

    await dialog.getByTitle('标注', { exact: true }).click();
    await expect(dialog.locator('.image-viewer-image')).toHaveAttribute('src', srcBeforeCancel);
    await expect(dialog.locator('.image-viewer-annotations g line')).toHaveCount(3);

    await dialog.getByRole('button', { name: '清空全部标注', exact: true }).click();
    await expect(dialog.locator('.image-viewer-annotations g line')).toHaveCount(0);
    await dialog.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(dialog.locator('.image-viewer-annotations g line')).toHaveCount(3);

    await dialog.getByRole('button', { name: '清空全部标注', exact: true }).click();
    await dialog.locator('.image-viewer-save').click();
    await expect(page.locator('.image-viewer-toast[role="status"]')).toContainText('已保存标注');
    await expect(dialog.locator('.image-viewer-image')).toHaveAttribute('src', srcBeforeCancel);

    await dialog.getByTitle('标注', { exact: true }).click();
    await dialog.getByRole('button', { name: '添加到输入区', exact: true }).click();
    await expect(page.locator('.image-viewer-toast[role="status"]')).toContainText('已添加到输入区');
    await expect(page.locator('.composer-attachment-preview')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  assert.deepEqual(report.pageErrors, []);
  report.outcome = 'passed';
  console.log(`PASS image viewer CDP checks (${report.checks.length})`);
} catch (error) {
  report.outcome = 'failed';
  throw error;
} finally {
  const cleanupErrors: string[] = [];
  const clean = async (action: () => Promise<unknown>) => {
    try { await action(); }
    catch (error) { cleanupErrors.push(String(error)); }
  };
  if (browser) await clean(() => browser!.close());
  if (desktop) await clean(() => desktop!.close());
  await clean(async () => {
    let server: { url: string; token: string };
    try { server = JSON.parse(await readFile(join(temporary, 'server', 'server.json'), 'utf8')) as typeof server; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const response = await fetch(`${server.url}/shutdown`, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.token}` },
    });
    if (!response.ok) throw new Error(`Server shutdown failed: ${response.status}`);
  });
  await clean(() => rm(temporary, { recursive: true, force: true }));
  await writeFile(join(output, 'report.json'), `${JSON.stringify({
    ...report,
    cleanupErrors,
    outcome: cleanupErrors.length > 0 ? 'failed' : report.outcome,
    completedAt: new Date().toISOString(),
  }, null, 2)}\n`);
  if (cleanupErrors.length > 0) process.exitCode = 1;
}
