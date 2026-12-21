import { E2E_STAFF_ACCOUNTS, E2E_URLS, expect, resetE2eState, test } from './fixtures';

test.describe('Spec 5 — Live Browser Security & Storage Hygiene Checks', () => {
  test.beforeEach(async () => {
    await resetE2eState();
  });

  test("rejects '1234' staff login with 401, keeps PII/tokens out of localStorage, and confirms /api/v1/health returns 200", async ({
    e2e,
    page,
    request,
  }) => {
    // 1. Direct & proxied /health endpoints return 200
    const apiHealth = await request.get(`${E2E_URLS.api}/v1/health`);
    expect(apiHealth.status()).toBe(200);
    const proxiedHealth = await request.get(`${E2E_URLS.customer}/api/v1/health`);
    expect(proxiedHealth.status()).toBe(200);

    // 2. Navigate to /staff unauthenticated -> redirects cleanly to console login (/)
    await page.goto(`${E2E_URLS.console}/staff`, { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(new RegExp(`^${E2E_URLS.console}/?$`));

    // Attempt login with legacy '1234' PIN/password -> strictly rejected with 401
    const usernameInput = page.locator('input[autocomplete="username"]');
    const passwordInput = page.locator('input[type="password"]');
    await usernameInput.fill(E2E_STAFF_ACCOUNTS.captain.username);
    await passwordInput.fill('1234');
    await expect(usernameInput).toHaveValue(E2E_STAFF_ACCOUNTS.captain.username);
    await expect(passwordInput).toHaveValue('1234');

    const [badLoginRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/auth/staff/login') && res.request().method() === 'POST',
      ),
      page.getByRole('button', { name: /Sign In to Station/i }).click(),
    ]);
    expect(badLoginRes.status()).toBe(401);
    await expect(page).toHaveURL(new RegExp(`^${E2E_URLS.console}/?$`));

    // 3. Login with real seeded staff credentials -> assert zero PII or guest tokens in console localStorage
    await e2e.loginStaff(page, 'captain');
    const consoleLocalStorage = await page.evaluate(() => {
      const dump: Record<string, string> = {};
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i);
        if (k) dump[k] = window.localStorage.getItem(k) || '';
      }
      return dump;
    });

    const staffEmails = Object.values(E2E_STAFF_ACCOUNTS).map((a) => a.email.toLowerCase());
    for (const [k, val] of Object.entries(consoleLocalStorage)) {
      const lowerVal = val.toLowerCase();
      expect(lowerVal, `console localStorage["${k}"] leaked guestSessionToken`).not.toContain(
        'guestsessiontoken',
      );
      for (const email of staffEmails) {
        expect(lowerVal, `console localStorage["${k}"] leaked staff email ${email}`).not.toContain(
          email,
        );
      }
      expect(lowerVal, `console localStorage["${k}"] leaked phone PII`).not.toMatch(/\+91\d{10}/);
    }

    // 4. Customer Web localStorage must also remain clean (zero guestSessionToken, zero staff PII)
    const custCtx = await e2e.createGuardedContext();
    const custPage = await e2e.openGuardedPage(custCtx);
    await custPage.goto(E2E_URLS.customer, { waitUntil: 'domcontentloaded' });
    await e2e.seatAtTable(custPage, '6');

    const custLocalStorage = await custPage.evaluate(() => {
      const dump: Record<string, string> = {};
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i);
        if (k) dump[k] = window.localStorage.getItem(k) || '';
      }
      return dump;
    });
    for (const [k, val] of Object.entries(custLocalStorage)) {
      expect(val, `customer localStorage["${k}"] leaked guestSessionToken`).not.toContain(
        '"guestSessionToken"',
      );
      expect(val, `customer localStorage["${k}"] leaked JWT`).not.toMatch(/eyJ[A-Za-z0-9_-]+\./);
      for (const email of staffEmails) {
        expect(val.toLowerCase()).not.toContain(email);
      }
    }
  });
});
