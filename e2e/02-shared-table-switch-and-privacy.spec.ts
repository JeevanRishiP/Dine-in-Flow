import { E2E_URLS, expect, resetE2eState, test } from './fixtures';

test.describe('Spec 2 — Multi-Device Shared/Communal Table, Live Switch & Cross-Device Privacy', () => {
  test.beforeEach(async () => {
    await resetE2eState({ tableSharingMode: 'SHARED_COMMUNAL' });
  });

  test('Staff Floor Map updates device counts live via WebSocket across T04 -> T07 -> T09 switch and enforces order privacy on shared T04', async ({
    e2e,
  }) => {
    // 1. Staff Floor Map in separate BrowserContext
    const staffCtx = await e2e.createGuardedContext();
    const staffPage = await e2e.openGuardedPage(staffCtx);
    await e2e.loginStaff(staffPage, 'captain');
    await expect(staffPage.locator('body')).toContainText('WebSocket Live');
    await staffPage.locator('button:visible', { hasText: /Tables/i }).first().click();

    const cardForTable = (tbl: string) =>
      staffPage.locator('.glass-card').filter({
        has: staffPage.locator('div', { hasText: new RegExp(`^${tbl}$`) }),
      });

    const t04Card = cardForTable('T04');
    const t07Card = cardForTable('T07');
    const t09Card = cardForTable('T09');

    await expect(t04Card).toContainText('Available');

    // 2. Customer A selects T04 -> Staff Floor Map updates live to Occupied + 1 device
    const ctxA = await e2e.createGuardedContext();
    const pageA = await e2e.openGuardedPage(ctxA);
    await pageA.goto(E2E_URLS.customer, { waitUntil: 'domcontentloaded' });
    await e2e.seatAtTable(pageA, '4');

    await expect(t04Card).toContainText('Occupied');
    await expect(t04Card).toContainText('1 device');

    // 3. Customer B selects T04 -> Staff Floor Map updates live to 2 devices
    const ctxB = await e2e.createGuardedContext();
    const pageB = await e2e.openGuardedPage(ctxB);
    await pageB.goto(E2E_URLS.customer, { waitUntil: 'domcontentloaded' });
    await e2e.seatAtTable(pageB, '4');

    await expect(t04Card).toContainText('2 devices');

    // 4. Cross-Device Privacy check on shared T04:
    // Customer A places a real prepaid order on T04 -> Customer B must NEVER see it!
    await pageA.getByRole('button', { name: /View Full Menu/i }).click();
    const rowA = pageA.locator('.menu-item-row-card').filter({ hasText: 'Crispy Corn' }).first();
    await expect(rowA).toBeVisible();
    await rowA.locator('.menu-add-btn').click();
    const customizerAddBtn = pageA.getByRole('button', { name: /Add to Order ·/i });
    if (await customizerAddBtn.isVisible().catch(() => false)) {
      await customizerAddBtn.click();
    }
    await pageA.locator('button[aria-label="View cart"]').click();
    await pageA.getByRole('button', { name: /Pay ₹.*& Send to Kitchen/i }).click();
    await pageA.getByRole('button', { name: /Open Sandbox Payment Simulator/i }).click();
    const [simRes] = await Promise.all([
      pageA.waitForResponse(
        (res) => res.url().includes('/api/v1/dev/phonepe-sandbox/simulate') && res.status() === 200,
      ),
      pageA.getByRole('button', { name: /Simulate Success/i }).click(),
    ]);
    expect(simRes.ok()).toBe(true);

    // Wait for Customer A's order timeline to confirm Crispy Corn is in their orders
    await expect(pageA.locator('body')).toContainText('Crispy Corn');

    // Customer B opens View Table Orders on shared T04 and sees ZERO of Customer A's orders
    await pageB.getByRole('button', { name: /View active table orders/i }).click();
    const ordersDrawerB = pageB.locator('.side-drawer-panel').last();
    await expect(ordersDrawerB).toBeVisible();
    await expect(ordersDrawerB).toContainText(/No paid orders yet|0 served · 0 preparing/i);
    await expect(ordersDrawerB).not.toContainText('Crispy Corn');
    // Close orders drawer cleanly
    await ordersDrawerB.locator('button', { hasText: '✕' }).first().click();

    // 5. Customer B switches T04 -> T07 -> T09 (0 orders placed on T07)
    await e2e.seatAtTable(pageB, '7');
    await expect(t04Card).toContainText('1 device');
    await expect(t07Card).toContainText('Occupied');
    await expect(t07Card).toContainText('1 device');

    await e2e.seatAtTable(pageB, '9');
    await expect(t04Card).toContainText('1 device');
    await expect(t07Card).toContainText('Available');
    await expect(t07Card).not.toContainText('device');
    await expect(t09Card).toContainText('Occupied');
    await expect(t09Card).toContainText('1 device');

    // Assert Customer B header shows strictly "Dine-In · Table T09" (never T09 + T04 + T07)
    const bHeader = pageB.getByRole('button', { name: /Dine-In · Table T09/i });
    await expect(bHeader).toBeVisible();
    const bHeaderText = (await bHeader.textContent()) || '';
    expect(bHeaderText).toContain('Table T09');
    expect(bHeaderText).not.toContain('T04');
    expect(bHeaderText).not.toContain('T07');

    // Also verify Customer B on T09 STILL does not see Customer A's orders
    await pageB.getByRole('button', { name: /View active table orders/i }).click();
    await expect(ordersDrawerB).toBeVisible();
    await expect(ordersDrawerB).toContainText(/No paid orders yet|0 served · 0 preparing/i);
    await expect(ordersDrawerB).not.toContainText('Crispy Corn');
  });
});
