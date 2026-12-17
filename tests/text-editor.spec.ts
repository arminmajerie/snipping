import { expect, test, type Page } from '@playwright/test';

async function openEditor(page: Page) {
  const canvas = page.locator('canvas');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.goto('/');
    if (await canvas.count()) break;
    try { await page.reload(); } catch { /* Vite can briefly reset the dev connection while compiling. */ }
  }
  await expect(canvas).toBeVisible();
  return canvas;
}

test('text insertion autofocuses, grows, and resizes immediately', async ({ page }) => {
  const textTool = page.locator('button.tool-icon[aria-label="Text"]');
  for (let attempt = 0; attempt < 3 && !(await textTool.count()); attempt += 1) {
    await page.goto('/');
    if (!(await textTool.count())) { try { await page.reload(); } catch { /* retry after Vite reconnect */ } }
  }
  await expect(textTool).toBeVisible();
  await textTool.click();
  const canvas = page.locator('canvas');
  await canvas.click({ position: { x: 180, y: 120 } });
  const editor = page.locator('.text-object textarea');
  await expect(editor).toBeFocused();
  await editor.fill('This text should grow without another edit\nSecond line');
  const box = page.locator('.text-object');
  const widthBefore = (await box.boundingBox())!.width;
  const heightBefore = (await box.boundingBox())!.height;
  expect(widthBefore).toBeGreaterThan(40);
  expect(heightBefore).toBeGreaterThan(40);
  const handle = page.locator('.text-resize');
  const handleBox = (await handle.boundingBox())!;
  expect(handleBox.width).toBeGreaterThan(15);
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + 120, handleBox.y + 70);
  await page.mouse.up();
  const widthAfter = (await box.boundingBox())!.width;
  expect(widthAfter).toBeGreaterThan(widthBefore);
});

test('text box lands exactly where the canvas was clicked while zoomed', async ({ page }) => {
  const canvas = await openEditor(page);
  await expect.poll(async () => (await canvas.boundingBox())?.width ?? 0).toBeGreaterThan(400);
  const plus = page.locator('.top-controls .zoom', { hasText: '+' });
  for (let click = 0; click < 5; click += 1) await plus.click();
  await expect(page.locator('.top-controls span')).toHaveText('150%');
  await page.locator('button.tool-icon[aria-label="Text"]').click();
  const zoomedCanvasBox = (await canvas.boundingBox())!;
  const firstClick = { x: zoomedCanvasBox.x + 80, y: zoomedCanvasBox.y + 60 };
  await page.mouse.click(firstClick.x, firstClick.y);
  let box = (await page.locator('.text-object').boundingBox())!;
  expect(Math.abs(box.x - firstClick.x)).toBeLessThan(6);
  expect(Math.abs(box.y - firstClick.y)).toBeLessThan(6);

  const minus = page.locator('.top-controls .zoom', { hasText: '−' });
  for (let click = 0; click < 6; click += 1) await minus.click();
  await expect(page.locator('.top-controls span')).toHaveText('90%');
  await page.locator('button.tool-icon[aria-label="Text"]').click();
  const shrunkCanvasBox = (await canvas.boundingBox())!;
  const secondClick = { x: shrunkCanvasBox.x + 220, y: shrunkCanvasBox.y + 180 };
  await page.mouse.click(secondClick.x, secondClick.y);
  box = (await page.locator('.text-object').nth(1).boundingBox())!;
  expect(Math.abs(box.x - secondClick.x)).toBeLessThan(6);
  expect(Math.abs(box.y - secondClick.y)).toBeLessThan(6);
});

test('right-click deletes a text box and undo restores it', async ({ page }) => {
  await openEditor(page);
  await page.locator('button.tool-icon[aria-label="Text"]').click();
  await page.locator('canvas').click({ position: { x: 180, y: 120 } });
  const editor = page.locator('.text-object textarea');
  await expect(editor).toBeFocused();
  await editor.fill('delete me');
  await page.locator('.text-object').click({ button: 'right' });
  await page.locator('.text-context-menu button').click();
  await expect(page.locator('.text-object')).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect(page.locator('.text-object')).toHaveCount(1);
  await expect(page.locator('.text-object textarea')).toHaveValue('delete me');
});

test('text box chrome disappears after clicking outside', async ({ page }) => {
  await openEditor(page);
  await page.locator('button.tool-icon[aria-label="Text"]').click();
  await page.locator('canvas').click({ position: { x: 180, y: 120 } });
  const editor = page.locator('.text-object textarea');
  await expect(editor).toBeFocused();
  await editor.fill('hidden chrome');
  const box = page.locator('.text-object');
  const editingBorder = await box.evaluate(element => getComputedStyle(element).borderTopColor);
  expect(editingBorder).not.toBe('rgba(0, 0, 0, 0)');
  await expect(page.locator('.text-resize')).toBeVisible();
  await page.locator('canvas').click({ position: { x: 420, y: 320 } });
  await expect(editor).not.toBeFocused();
  const idleBorder = await box.evaluate(element => getComputedStyle(element).borderTopColor);
  expect(idleBorder).toBe('rgba(0, 0, 0, 0)');
  await expect(page.locator('.text-resize')).toBeHidden();
});

test('zoom reaches 800% and panning reaches the far edges', async ({ page }) => {
  await openEditor(page);
  const plus = page.locator('.top-controls .zoom', { hasText: '+' });
  for (let click = 0; click < 80; click += 1) await plus.click();
  await expect(page.locator('.top-controls span')).toHaveText('800%');
  const stage = page.locator('.stage');
  const overflow = await stage.evaluate(element => ({ left: element.scrollWidth - element.clientWidth, top: element.scrollHeight - element.clientHeight }));
  expect(overflow.left).toBeGreaterThan(0);
  expect(overflow.top).toBeGreaterThan(0);
  await stage.evaluate(element => { element.scrollLeft = element.scrollWidth; element.scrollTop = element.scrollHeight; });
  const endScroll = await stage.evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }));
  expect(endScroll.left).toBeGreaterThanOrEqual(overflow.left - 1);
  expect(endScroll.top).toBeGreaterThanOrEqual(overflow.top - 1);
  await stage.evaluate(element => { element.scrollLeft = Math.floor(element.scrollWidth / 2); element.scrollTop = Math.floor(element.scrollHeight / 2); });
  const beforeDrag = await stage.evaluate(element => element.scrollLeft);
  const stageBox = (await stage.boundingBox())!;
  await page.keyboard.down('Control');
  await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(stageBox.x + stageBox.width / 2 - 100, stageBox.y + stageBox.height / 2 - 80, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Control');
  const afterDrag = await stage.evaluate(element => element.scrollLeft);
  expect(Math.abs(afterDrag - beforeDrag)).toBeGreaterThan(10);
});
