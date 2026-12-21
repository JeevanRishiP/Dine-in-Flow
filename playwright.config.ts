import { defineConfig, chromium } from '@playwright/test';
import {
  API_PORT,
  CONSOLE_URL,
  CUSTOMER_URL,
  E2E_API_ENV,
  E2E_CONSOLE_ENV,
  E2E_CUSTOMER_ENV,
  resolveChromiumExecutablePath,
} from './e2e/config.mjs';

const executablePath = resolveChromiumExecutablePath(chromium.executablePath());

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  retries: 0,
  timeout: 75_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [['list']],
  use: {
    baseURL: CUSTOMER_URL,
    headless: true,
    launchOptions: {
      ...(executablePath ? { executablePath } : {}),
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  webServer: [
    {
      command: 'pnpm --filter @dineflow/api exec node dist/main.js',
      url: `http://127.0.0.1:${API_PORT}/v1/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...process.env,
        ...E2E_API_ENV,
      },
    },
    {
      command: `pnpm --filter @dineflow/customer-web exec next dev -p ${new URL(CUSTOMER_URL).port}`,
      url: CUSTOMER_URL,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...process.env,
        ...E2E_CUSTOMER_ENV,
      },
    },
    {
      command: `pnpm --filter @dineflow/console-web exec next dev -p ${new URL(CONSOLE_URL).port}`,
      url: CONSOLE_URL,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...process.env,
        ...E2E_CONSOLE_ENV,
      },
    },
  ],
});
