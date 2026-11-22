import { expect, test, type Page } from '@playwright/test';

async function openEditor(page: Page) {
  const mode = page.locator('select[aria-label="Capture mode"]');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.goto('/');
    if (await mode.count()) {
      await expect(mode).toBeVisible();
      return mode;
    }
    try { await page.reload(); } catch { /* Vite can briefly reset the dev connection while compiling. */ }
  }
  await expect(mode).toBeVisible();
  return mode;
}

test('video mode exposes the safe GIF capture controls', async ({ page }) => {
  const mode = await openEditor(page);
  await mode.selectOption('video');

  const interval = page.locator('input[aria-label="GIF frame interval"]');
  await expect(interval).toHaveValue('500');
  await expect(interval).toHaveAttribute('maxlength', '7');
  await expect(page.locator('select[aria-label="Interval time scale"]')).toHaveValue('milliseconds');
  await expect(page.getByText('System audio')).toHaveCount(0);
  await expect(page.getByText('Microphone')).toHaveCount(0);
});

test('GIF interval input never accepts more than seven integers', async ({ page }) => {
  const mode = await openEditor(page);
  await mode.selectOption('video');
  const interval = page.locator('input[aria-label="GIF frame interval"]');
  await interval.fill('123456789abc');
  await expect(interval).toHaveValue('1234567');
});
