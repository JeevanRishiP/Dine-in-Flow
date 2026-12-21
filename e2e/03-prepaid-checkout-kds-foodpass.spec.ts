import { E2E_URLS, expect, resetE2eState, test } from './fixtures';

test.describe('Spec 3 — Prepaid-Only Checkout, Pre-Table Coupon UX, Minimalist KDS & Instant Captain Food Pass', () => {
  test.beforeEach(async () => {
    await resetE2eState({
      billingMode: 'PAY_UPFRONT',
      kitchenCanMarkServed: false,
      tableSharingMode: 'PRIVATE_PARTY',
    });
  });

  test('verifies pre-table WELCOME15 UX, prepaid-only checkout lock, minimalist KDS allergy/exception card, kitchen Serve block, and instant Food Pass delivery', async ({
    e2e,
  }) => {
    // 1. Open Chef KDS & Captain Console in separate browser contexts
    const chefCtx = await e2e.createGuardedContext();
    const chefPage = await e2e.openGuardedPage(chefCtx);
    await e2e.loginStaff(chefPage, 'kitchen');

    const captainCtx = await e2e.createGuardedContext();
    const captainPage = await e2e.openGuardedPage(captainCtx);
    await e2e.loginStaff(captainPage, 'captain');

    // 2. Customer opens Customer Web -> dismisses table prompt -> tests pre-table WELCOME15 Copy & Apply
    const customerCtx = await e2e.createGuardedContext();
    const page = await e2e.openGuardedPage(customerCtx);
    await page.goto(E2E_URLS.customer, { waitUntil: 'domcontentloaded' });

    await page.locator('#booking-modal-title').waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Close modal' }).click();
    await expect(page.locator('#booking-modal-title')).toBeHidden();

    // Tap Copy & Apply / Apply WELCOME15 -> must handle gracefully (NO raw 401 crash)
    const copyApplyBtn = page.getByRole('button', { name: /Copy & Apply/i }).first();
    await expect(copyApplyBtn).toBeVisible();
    await copyApplyBtn.click();

    await expect(page.locator('body')).toContainText(/Log in or sign up to apply coupon/i);
    await expect(page.locator('body')).toContainText('WELCOME15');
    await expect(page.locator('body')).not.toContainText('401');

    // Close Auth drawer cleanly
    await page.getByRole('button', { name: /Close authentication drawer/i }).click();

    // 3. Seat customer at Table T02
    await e2e.seatAtTable(page, '2');
    await expect(page.getByRole('button', { name: /Dine-In · Table T02/i })).toBeVisible();

    // 4. Customize Paneer Butter Masala with non-default option + allergen + genuine kitchen note
    await page.getByRole('button', { name: /View Full Menu/i }).click();
    const pbmRow = page
      .locator('.menu-item-row-card')
      .filter({ hasText: 'Paneer Butter Masala' })
      .first();
    await expect(pbmRow).toBeVisible();
    await pbmRow.locator('.menu-item-main-row').click();

    // Select non-default Extra Butter / Ghee (+₹35) & Peanut Allergy
    await page.locator('.combo-addon-item-card').filter({ hasText: 'Extra Butter / Ghee' }).click();
    await page.locator('.combo-addon-item-card').filter({ hasText: 'Peanut Allergy' }).click();

    const noteInput = page.locator('input.combo-plate-name-input');
    await noteInput.fill('No cashews please');

    await page.getByRole('button', { name: /Add to Order ·/i }).click();

    // 5. Open Cart Drawer -> assert Pay at End / Cash at Counter is strictly disabled
    await page.locator('button[aria-label="View cart"]').click();
    const cartCashBtn = page.getByTestId('pay-at-end-disabled-btn');
    await expect(cartCashBtn).toBeVisible();
    await expect(cartCashBtn).toBeDisabled();

    // Initiate UPI Checkout -> verify order does NOT appear on KDS before PhonePe payment succeeds!
    const [orderRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/customer/orders') && res.request().method() === 'POST',
      ),
      page.getByRole('button', { name: /Pay ₹.*& Send to Kitchen/i }).click(),
    ]);
    expect(orderRes.status()).toBeLessThan(300);

    await expect(page.getByTestId('switch-to-cash-disabled-btn')).toBeVisible();
    await expect(page.getByTestId('switch-to-cash-disabled-btn')).toBeDisabled();

    // Assert Chef KDS has ZERO tickets for Paneer Butter Masala BEFORE payment settlement
    await expect(chefPage.locator('.kds-item-card')).toHaveCount(0);

    // 6. Complete Prepaid Payment via PhonePe Sandbox Simulator
    await page.getByRole('button', { name: /Open Sandbox Payment Simulator/i }).click();
    const [simRes] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().includes('/api/v1/dev/phonepe-sandbox/simulate') && res.status() === 200,
      ),
      page.getByRole('button', { name: /Simulate Success/i }).click(),
    ]);
    expect(simRes.ok()).toBe(true);

    // 7. Verify minimalist KDS Card appears live on Chef screen
    const kdsCard = chefPage.locator('.kds-item-card').filter({ hasText: 'Paneer Butter Masala' });
    await expect(kdsCard).toBeVisible();
    await expect(kdsCard).toContainText('1×');
    await expect(kdsCard).toContainText('Paneer Butter Masala');
    await expect(kdsCard).toContainText('Extra Butter / Ghee');
    await expect(kdsCard).toContainText('⚠️ ALLERGY: Peanut Allergy');
    await expect(kdsCard).toContainText('↳ No cashews please');
    await expect(kdsCard).not.toContainText('Add-ons:');

    // Default modifiers ("Standard defaults:"), ORD-XXXX, and Print/Void stay collapsed inside "▾ Details"
    await expect(kdsCard).not.toContainText('Standard defaults:');
    await expect(kdsCard).not.toContainText(/ORD-\d{4}/);

    await kdsCard.getByRole('button', { name: /Show details for/i }).click();
    await expect(kdsCard).toContainText('Standard defaults:');
    await expect(kdsCard).toContainText(/ORD-\d{4}/);
    await expect(kdsCard.getByRole('button', { name: /Print KOT/i })).toBeVisible();

    // 8. Chef clicks Start Cooking -> Plated & Ready
    await kdsCard.getByRole('button', { name: /Start Cooking/i }).click();
    await expect(kdsCard.getByRole('button', { name: /Plated & Ready/i })).toBeVisible();
    await kdsCard.getByRole('button', { name: /Plated & Ready/i }).click();

    // With kitchen_can_mark_served = false, Chef sees Waiting for Captain Pickup and NO Serve button
    await expect(kdsCard).toContainText('⏳ Waiting for Captain Pickup');
    await expect(kdsCard.getByRole('button', { name: /Delivered|Serve/i })).toHaveCount(0);

    // 9. Captain Console Food Pass receives dish immediately via WebSocket with badge count
    const foodPassNavBtn = captainPage.locator('button:visible', { hasText: /Food Pass/i }).first();
    await expect(foodPassNavBtn).toContainText('1');
    await foodPassNavBtn.click();

    await expect(captainPage.locator('body')).toContainText('Paneer Butter Masala');
    await captainPage.getByRole('button', { name: /✓ Delivered to Table/i }).click();
    await expect(captainPage.locator('body')).toContainText('Food Pass is Clear');

    // 10. Customer order timeline updates live to Served
    const servedSection = page.locator('section[aria-label="Served Section"]');
    if (!(await page.locator('.side-drawer-panel').filter({ hasText: /Orders/i }).isVisible().catch(() => false))) {
      await page.getByRole('button', { name: /View active table orders/i }).click();
    }
    await expect(servedSection).toBeVisible();
    await expect(servedSection).toContainText('Paneer Butter Masala');
  });
});
