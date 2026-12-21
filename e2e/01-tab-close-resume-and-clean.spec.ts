import { E2E_URLS, expect, resetE2eState, test } from './fixtures';

test.describe('Spec 1 — Persistent Tab-Close Session Resume & Multi-Table Waiter-Clean Closure', () => {
  test.beforeEach(async () => {
    await resetE2eState();
  });

  test('logged-out diner resumes Table T01 & cart across complete tab close and clears cleanly when Staff marks T01 Clean', async ({
    e2e,
  }) => {
    const customerCtx = await e2e.createGuardedContext();
    const tab1 = await e2e.openGuardedPage(customerCtx);

    await tab1.goto(E2E_URLS.customer, { waitUntil: 'domcontentloaded' });
    await e2e.seatAtTable(tab1, '1');

    // Verify full "Dine-In · Table T01" header and ZERO "🔑" join-code badge
    const modeHeaderBtn = tab1.getByRole('button', { name: /Dine-In · Table T01/i });
    await expect(modeHeaderBtn).toBeVisible();
    await expect(modeHeaderBtn).not.toContainText('🔑');

    // Add a non-customizable dish (Crispy Corn) or simple item to cart
    const addCrispyCorn = tab1.getByRole('button', { name: /Add Crispy Corn to order/i });
    if ((await addCrispyCorn.count()) > 0) {
      await addCrispyCorn.first().click();
    } else {
      await tab1.locator('.square-circular-add-btn').first().click();
    }
    const customizerAdd = tab1.getByRole('button', { name: /Add to Order ·/i });
    if (await customizerAdd.isVisible().catch(() => false)) {
      await customizerAdd.click();
    }

    // Verify cart badge is 1
    await expect(tab1.locator('.nav-cart-btn .cart-count-badge')).toHaveText('1');

    // Assert localStorage contains ZERO guestSessionToken JWT
    const storageCheckTab1 = await tab1.evaluate(() => {
      const localDump: Record<string, string> = {};
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i);
        if (k) localDump[k] = window.localStorage.getItem(k) || '';
      }
      const sessDump: Record<string, string> = {};
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const k = window.sessionStorage.key(i);
        if (k) sessDump[k] = window.sessionStorage.getItem(k) || '';
      }
      return { localDump, sessDump };
    });

    for (const [key, val] of Object.entries(storageCheckTab1.localDump)) {
      expect(val, `localStorage["${key}"] must NEVER store a guestSessionToken`).not.toContain(
        '"guestSessionToken"',
      );
      expect(val, `localStorage["${key}"] must NEVER store a JWT`).not.toMatch(/eyJ[A-Za-z0-9_-]+\./);
    }
    const hasSessionTokenInTab1SessionStorage = Object.values(storageCheckTab1.sessDump).some((v) =>
      v.includes('"guestSessionToken"'),
    );
    expect(hasSessionTokenInTab1SessionStorage).toBe(true);

    // Completely close Tab 1 (wiping in-memory & sessionStorage)
    await tab1.close();

    // Open brand-new Tab 2 in the SAME BrowserContext (HttpOnly df_temp_cust cookie survives)
    const tab2 = await e2e.openGuardedPage(customerCtx);
    await tab2.addInitScript(() => {
      (window as unknown as { __sawTableModalFlash?: boolean }).__sawTableModalFlash = false;
      const checkForModal = () => {
        if (
          document.getElementById('booking-modal-title') ||
          document.getElementById('table-modal-title')
        ) {
          (window as unknown as { __sawTableModalFlash?: boolean }).__sawTableModalFlash = true;
        }
      };
      const obs = new MutationObserver(() => checkForModal());
      if (document.documentElement) {
        obs.observe(document.documentElement, { childList: true, subtree: true });
      }
      document.addEventListener('DOMContentLoaded', checkForModal);
    });

    const resumePromise = tab2.waitForResponse(
      (res) => res.url().includes('/api/v1/customer/session/resume') && res.status() === 200,
    );
    await tab2.goto(E2E_URLS.customer, { waitUntil: 'domcontentloaded' });
    const resumeRes = await resumePromise;
    const resumeJson = await resumeRes.json();
    expect(resumeJson.active).toBe(true);
    expect(resumeJson.primaryTable?.tableNumber).toBe('T01');

    // Assert Table / Booking modal did NOT flash even briefly and Table T01 + cart item restored cleanly
    await expect(tab2.locator('#booking-modal-title')).toHaveCount(0);
    await expect(tab2.locator('#table-modal-title')).toHaveCount(0);
    const sawBookingModalFlash = await tab2.evaluate(
      () => Boolean((window as unknown as { __sawTableModalFlash?: boolean }).__sawTableModalFlash),
    );
    expect(sawBookingModalFlash).toBe(false);

    await expect(tab2.getByRole('button', { name: /Dine-In · Table T01/i })).toBeVisible();
    await expect(tab2.locator('.nav-cart-btn .cart-count-badge')).toHaveText('1');

    // Verify fresh guestSessionToken restored in sessionStorage while localStorage still has zero JWT
    const storageCheckTab2 = await tab2.evaluate(() => {
      const localVals = Array.from({ length: window.localStorage.length }, (_, i) => {
        const k = window.localStorage.key(i)!;
        return window.localStorage.getItem(k) || '';
      });
      const sessVals = Array.from({ length: window.sessionStorage.length }, (_, i) => {
        const k = window.sessionStorage.key(i)!;
        return window.sessionStorage.getItem(k) || '';
      });
      return { localVals, sessVals };
    });
    for (const v of storageCheckTab2.localVals) {
      expect(v).not.toContain('"guestSessionToken"');
      expect(v).not.toMatch(/eyJ[A-Za-z0-9_-]+\./);
    }
    expect(storageCheckTab2.sessVals.some((v) => v.includes('"guestSessionToken":"eyJ'))).toBe(true);

    // Staff Console (separate BrowserContext) marks Table T01 Clean
    const staffCtx = await e2e.createGuardedContext();
    const staffPage = await e2e.openGuardedPage(staffCtx);
    await e2e.loginStaff(staffPage, 'captain');

    await staffPage.locator('button:visible', { hasText: /Tables/i }).first().click();
    const t01Card = staffPage.locator('.glass-card').filter({
      has: staffPage.locator('div', { hasText: /^T01$/ }),
    });
    await expect(t01Card).toContainText('Occupied');

    const [cleanRes] = await Promise.all([
      staffPage.waitForResponse(
        (res) => res.url().includes('/clean') && res.request().method() === 'POST',
      ),
      t01Card.getByRole('button', { name: /Mark Clean/i }).click(),
    ]);
    expect(cleanRes.status()).toBeLessThan(300);
    await expect(t01Card).toContainText('Available');

    // Customer Tab 2 reflects session closure cleanly and clears stale Table T01 state
    await expect(
      tab2.getByRole('button', { name: /Dine-In · (Select Table|Table --)/i }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await expect(tab2.getByRole('button', { name: /Dine-In · Table T01/i })).toHaveCount(0);
  });
});
