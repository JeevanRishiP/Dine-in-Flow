import { createRequire } from 'node:module';
import path from 'node:path';
import {
  test as base,
  expect,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from '@playwright/test';
import {
  API_ORIGIN,
  CONSOLE_URL,
  CUSTOMER_URL,
  E2E_ADMIN_DB_URL,
  E2E_ORG_ID,
  E2E_OUTLET_ID,
  E2E_REDIS_URL,
  E2E_STAFF_ACCOUNTS,
} from './config.mjs';

const requireFromApi = createRequire(path.resolve(process.cwd(), 'apps/api/package.json'));
const { Pool } = requireFromApi('pg');
const Redis = requireFromApi('ioredis');

export type StaffRoleKey = keyof typeof E2E_STAFF_ACCOUNTS;

export const E2E_URLS = {
  api: API_ORIGIN,
  customer: CUSTOMER_URL,
  console: CONSOLE_URL,
};

export const E2E_TENANT = {
  orgId: E2E_ORG_ID,
  outletId: E2E_OUTLET_ID,
};

export { E2E_STAFF_ACCOUNTS };

export interface ResetE2eOptions {
  tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL';
  kitchenCanMarkServed?: boolean;
  billingMode?: 'PAY_UPFRONT' | 'PAY_AT_END';
}

export async function resetE2eState(options: ResetE2eOptions = {}): Promise<void> {
  const tableSharingMode = options.tableSharingMode ?? 'PRIVATE_PARTY';
  const kitchenCanMarkServed = options.kitchenCanMarkServed ?? false;
  const billingMode = options.billingMode ?? 'PAY_UPFRONT';

  const pool = new Pool({ connectionString: E2E_ADMIN_DB_URL });
  const redis = new Redis(E2E_REDIS_URL);

  try {
    await pool.query(
      `UPDATE tables
       SET floor_state = 'AVAILABLE',
           active_session_id = NULL,
           merged_into_table_id = NULL,
           state_changed_at = now(),
           updated_at = now()
       WHERE org_id = $1 AND outlet_id = $2`,
      [E2E_ORG_ID, E2E_OUTLET_ID],
    );

    const cleanupStatements = [
      `DELETE FROM outbox_events`,
      `DELETE FROM coupon_redemptions`,
      `DELETE FROM print_jobs`,
      `DELETE FROM invoices`,
      `DELETE FROM invoice_counters`,
      `DELETE FROM payment_tenders`,
      `DELETE FROM payments`,
      `DELETE FROM webhook_inbox`,
      `DELETE FROM order_events`,
      `DELETE FROM order_items`,
      `DELETE FROM orders`,
      `DELETE FROM service_calls`,
      `DELETE FROM table_session_participants`,
      `DELETE FROM table_sessions`,
      `DELETE FROM temp_customers`,
      `DELETE FROM audit_logs`,
    ];
    for (const stmt of cleanupStatements) {
      await pool.query(stmt);
    }

    await pool.query(
      `UPDATE outlets
       SET table_sharing_mode = $1,
           kitchen_can_mark_served = $2,
           billing_mode = $3,
           is_active = true,
           updated_at = now()
       WHERE org_id = $4 AND id = $5`,
      [tableSharingMode, kitchenCanMarkServed, billingMode, E2E_ORG_ID, E2E_OUTLET_ID],
    );

    await pool.query(
      `UPDATE staff_users
       SET failed_login_attempts = 0,
           locked_until = NULL,
           updated_at = now()
       WHERE org_id = $1`,
      [E2E_ORG_ID],
    );

    await redis.flushdb();
  } finally {
    await Promise.allSettled([pool.end(), redis.quit()]);
  }
}

export interface ErrorCollector {
  pageErrors: string[];
  serverErrors: string[];
  assertClean: () => void;
}

export function createErrorCollector(): ErrorCollector {
  const pageErrors: string[] = [];
  const serverErrors: string[] = [];

  return {
    pageErrors,
    serverErrors,
    assertClean() {
      expect(pageErrors, `Uncaught pageerror(s):\n${pageErrors.join('\n')}`).toEqual([]);
      expect(serverErrors, `Unexpected HTTP 5xx response(s):\n${serverErrors.join('\n')}`).toEqual([]);
    },
  };
}

export function attachStrictGuards(page: Page, collector: ErrorCollector): Page {
  page.on('pageerror', (err) => {
    collector.pageErrors.push(`[${page.url() || 'about:blank'}] ${err?.stack || err?.message || String(err)}`);
  });
  page.on('response', (res) => {
    const status = res.status();
    if (status >= 500) {
      collector.serverErrors.push(`${status} ${res.request().method()} ${res.url()}`);
    }
  });
  return page;
}

export interface E2eHelpers {
  errorCollector: ErrorCollector;
  createGuardedContext: (options?: BrowserContextOptions) => Promise<BrowserContext>;
  openGuardedPage: (context: BrowserContext) => Promise<Page>;
  loginStaff: (page: Page, role: StaffRoleKey) => Promise<void>;
  seatAtTable: (page: Page, tableDigits: string) => Promise<void>;
}

export const test = base.extend<{ e2e: E2eHelpers }>({
  page: async ({ page, e2e }, use) => {
    // Base page uses the same shared strict guards automatically.
    void e2e;
    attachStrictGuards(page, e2e.errorCollector);
    await use(page);
  },

  e2e: async ({ browser }, use) => {
    const collector = createErrorCollector();
    const extraContexts: BrowserContext[] = [];

    const openGuardedPage = async (context: BrowserContext): Promise<Page> => {
      const p = await context.newPage();
      return attachStrictGuards(p, collector);
    };

    const createGuardedContext = async (options?: BrowserContextOptions): Promise<BrowserContext> => {
      const ctx = await browser.newContext(options);
      extraContexts.push(ctx);
      return ctx;
    };

    const loginStaff = async (page: Page, role: StaffRoleKey): Promise<void> => {
      const account = E2E_STAFF_ACCOUNTS[role];
      await page.goto(CONSOLE_URL, { waitUntil: 'networkidle' });
      const usernameInput = page.locator('input[autocomplete="username"]');
      const passwordInput = page.locator('input[type="password"]');
      await expect(usernameInput).toBeVisible();
      await usernameInput.click();
      await usernameInput.fill(account.username);
      await passwordInput.fill(account.password);
      await expect(usernameInput).toHaveValue(account.username);
      await expect(passwordInput).toHaveValue(account.password);

      const [loginRes] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes('/api/v1/auth/staff/login') && res.request().method() === 'POST',
        ),
        page.getByRole('button', { name: /Sign In to Station/i }).click(),
      ]);
      expect(loginRes.status()).toBe(200);

      if (role === 'owner') {
        await expect(page).toHaveURL(/\/(owner|staff)/);
      } else {
        await expect(page).toHaveURL(/\/staff/);
      }
    };

    const seatAtTable = async (page: Page, tableDigits: string): Promise<void> => {
      const modalTitle = page.locator('#booking-modal-title');
      if (!(await modalTitle.isVisible())) {
        const dineInBtn = page.getByRole('button', { name: /Dine-In ·/i }).first();
        await expect(dineInBtn).toBeVisible();
        await dineInBtn.click({ timeout: 1_000 }).catch(() => undefined);
        if (!(await modalTitle.isVisible())) {
          await modalTitle.waitFor({ state: 'visible', timeout: 5_000 }).catch(async () => {
            await dineInBtn.click();
          });
        }
        await expect(modalTitle).toBeVisible();
      }
      const input = page.locator('#booking-dinein-table-input');
      await expect(input).toBeVisible();
      await input.fill(tableDigits);
      await expect(input).toHaveValue(tableDigits);

      const confirmBtn = page.getByRole('button', { name: /Confirm Dine-In at/i });
      await expect(confirmBtn).toBeEnabled();

      const [openRes] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.url().includes('/api/v1/public/sessions/open-manual') &&
            res.request().method() === 'POST',
        ),
        confirmBtn.click(),
      ]);
      expect(openRes.status()).toBeLessThan(300);
      await expect(modalTitle).toBeHidden();
    };

    await use({
      errorCollector: collector,
      createGuardedContext,
      openGuardedPage,
      loginStaff,
      seatAtTable,
    });

    await Promise.allSettled(extraContexts.map((c) => c.close()));
    collector.assertClean();
  },
});

export { expect };
