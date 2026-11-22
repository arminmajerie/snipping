import { expect, test } from '@playwright/test';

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
