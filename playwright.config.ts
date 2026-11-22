import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  expect: { timeout: 30_000 },
  use: { baseURL: 'http://127.0.0.1:1420', headless: true, launchOptions: { executablePath: '/usr/bin/chromium' } },
  webServer: { command: 'pnpm vite --host 127.0.0.1', url: 'http://127.0.0.1:1420', reuseExistingServer: true },
});
