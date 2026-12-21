import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const E2E_ORG_ID = '7762b6af-d052-4e74-b917-39e3c56e7914';
export const E2E_OUTLET_ID = '71ad00a6-d79b-4035-b563-bf9543fcfa86';
export const E2E_ORG_SLUG = 'royal-spice-bistro';

export const API_PORT = Number(process.env.E2E_API_PORT || 3100);
export const CUSTOMER_PORT = Number(process.env.E2E_CUSTOMER_PORT || 3103);
export const CONSOLE_PORT = Number(process.env.E2E_CONSOLE_PORT || 3104);

export const API_ORIGIN = `http://localhost:${API_PORT}`;
export const API_LOCALHOST_ORIGIN = `http://localhost:${API_PORT}`;
export const CUSTOMER_URL = `http://localhost:${CUSTOMER_PORT}`;
export const CONSOLE_URL = `http://localhost:${CONSOLE_PORT}`;

export const E2E_DB_NAME = process.env.E2E_DB_NAME || 'dineflow_e2e';
export const E2E_ADMIN_DB_URL =
  process.env.E2E_ADMIN_DATABASE_URL ||
  `postgresql://postgres:postgres@127.0.0.1:5433/${E2E_DB_NAME}`;
export const E2E_APP_DB_URL =
  process.env.E2E_APP_DATABASE_URL ||
  `postgresql://dineflow_app:change_me_in_env@127.0.0.1:5433/${E2E_DB_NAME}`;
export const E2E_REDIS_URL =
  process.env.E2E_REDIS_URL || 'redis://127.0.0.1:6380/1';

export const E2E_OWNER_PASSWORD =
  process.env.E2E_OWNER_PASSWORD || 'DineflowE2eOwner!2026';
export const E2E_STAFF_PASSWORD =
  process.env.E2E_STAFF_PASSWORD || 'DineflowE2eStaff!2026';

export const E2E_STAFF_ACCOUNTS = {
  owner: {
    username: 'owner',
    email: 'pilot.owner@royalspice.in',
    displayName: 'Restaurant Owner',
    role: 'OWNER',
    password: E2E_OWNER_PASSWORD,
  },
  manager: {
    username: 'manager',
    email: 'pilot.manager@royalspice.in',
    displayName: 'Anand Joshi',
    role: 'MANAGER',
    password: E2E_STAFF_PASSWORD,
  },
  captain: {
    username: 'captain',
    email: 'pilot.captain@royalspice.in',
    displayName: 'Rajesh Sharma',
    role: 'CAPTAIN',
    password: E2E_STAFF_PASSWORD,
  },
  kitchen: {
    username: 'kitchen',
    email: 'pilot.kitchen@royalspice.in',
    displayName: 'Chef Amit Roy',
    role: 'KITCHEN',
    password: E2E_STAFF_PASSWORD,
  },
  cashier: {
    username: 'cashier',
    email: 'pilot.cashier@royalspice.in',
    displayName: 'Pooja Iyer',
    role: 'CASHIER',
    password: E2E_STAFF_PASSWORD,
  },
  waiter: {
    username: 'waiter',
    email: 'pilot.waiter@royalspice.in',
    displayName: 'Suresh Kumar',
    role: 'WAITER',
    password: E2E_STAFF_PASSWORD,
  },
};

export const E2E_API_ENV = {
  NODE_ENV: 'test',
  PORT: String(API_PORT),
  HOST: '0.0.0.0',
  DATABASE_URL: E2E_APP_DB_URL,
  DIRECT_DATABASE_URL: E2E_ADMIN_DB_URL,
  REDIS_URL: E2E_REDIS_URL,
  DISABLE_RATE_LIMIT: 'true',
  OPENAPI_ENABLED: 'true',
  PHONEPE_ENV: 'SANDBOX',
  WHATSAPP_PROVIDER: 'mock',
  AI_PROVIDER: 'mock',
  ALLOW_MOCK_AI_FALLBACK: 'true',
  PAYMENT_QR_BASE_URL: CUSTOMER_URL,
  QR_BASE_URL: CUSTOMER_URL,
  ALLOWED_ORIGINS: `${CUSTOMER_URL},${CONSOLE_URL}`,
  JWT_SECRET: 'e2e_jwt_secret_key_for_dineflow_playwright_verification_only_2026',
  JWT_ACCESS_TTL: '30m',
  JWT_REFRESH_TTL: '7d',
  OTP_HMAC_PEPPER: 'e2e_otp_pepper_for_dineflow_playwright_verification_only_2026',
  QR_TOKEN_SECRET: 'e2e_qr_token_secret_for_dineflow_playwright_verification_2026',
  CUSTOMER_PAY_AT_COUNTER_ENABLED: 'false',
};

export const E2E_CUSTOMER_ENV = {
  PORT: String(CUSTOMER_PORT),
  NEXT_DIST_DIR: '.next-e2e',
  API_INTERNAL_URL: API_ORIGIN,
  NEXT_PUBLIC_API_URL: API_ORIGIN,
  NEXT_PUBLIC_DEFAULT_ORG_ID: E2E_ORG_ID,
  NEXT_PUBLIC_DEFAULT_OUTLET_ID: E2E_OUTLET_ID,
  NEXT_PUBLIC_DEFAULT_ORG_SLUG: E2E_ORG_SLUG,
};

export const E2E_CONSOLE_ENV = {
  PORT: String(CONSOLE_PORT),
  NEXT_DIST_DIR: '.next-e2e',
  API_INTERNAL_URL: API_ORIGIN,
  NEXT_PUBLIC_API_URL: API_ORIGIN,
  NEXT_PUBLIC_WS_URL: API_LOCALHOST_ORIGIN,
};

export function resolveChromiumExecutablePath(defaultExecutablePath) {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  if (defaultExecutablePath && fs.existsSync(defaultExecutablePath)) {
    return defaultExecutablePath;
  }

  const cacheRoots = [
    path.join(os.homedir(), 'Library/Caches/ms-playwright'),
    path.join(os.homedir(), '.cache/ms-playwright'),
  ];

  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('chromium-'))
      .map((d) => d.name)
      .sort()
      .reverse();

    for (const dir of dirs) {
      const candidates = [
        path.join(
          root,
          dir,
          'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        ),
        path.join(
          root,
          dir,
          'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        ),
        path.join(root, dir, 'chrome-linux/chrome'),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  return defaultExecutablePath;
}
