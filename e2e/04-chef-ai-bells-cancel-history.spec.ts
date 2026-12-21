import { E2E_STAFF_ACCOUNTS, E2E_URLS, expect, resetE2eState, test } from './fixtures';

test.describe('Spec 4 — Chef AI Multi-Item Service Call, Multi-Waiter Bell Claiming, Cancel & Request History', () => {
  test.beforeEach(async () => {
    await resetE2eState();
  });

  test('handles Chef AI multi-reason service proposal, multi-waiter Bell claim + customer status/cooldown, and cancel into Request History', async ({
    e2e,
  }) => {
    // 1. Seated customer opens Chef AI and asks for napkins and warm water
    const customerCtx = await e2e.createGuardedContext();
    const customerPage = await e2e.openGuardedPage(customerCtx);
    await customerPage.goto(E2E_URLS.customer, { waitUntil: 'domcontentloaded' });
    await e2e.seatAtTable(customerPage, '5');

    await customerPage.getByRole('button', { name: /Chef AI/i }).click();
    const aiInput = customerPage.getByPlaceholder(/Ask Chef AI anything/i);
    await expect(aiInput).toBeVisible();
    await aiInput.fill('bring napkins and warm water');

    const [aiRes] = await Promise.all([
      customerPage.waitForResponse(
        (res) => res.url().includes('/api/v1/public/ai/chat') && res.request().method() === 'POST',
      ),
      aiInput.press('Enter'),
    ]);
    expect(aiRes.status()).toBe(200);
    await expect(customerPage.locator('body')).not.toContainText(
      'One or more request fields failed validation.',
    );

    const proposalCard = customerPage.getByTestId('ai-service-call-card');
    await expect(proposalCard).toBeVisible();
    await expect(proposalCard).toContainText('Napkins');
    await expect(proposalCard).toContainText('Water');
    await expect(customerPage.getByTestId('ai-service-call-note-input')).toHaveValue(/warm water/i);

    const [createCall1Res] = await Promise.all([
      customerPage.waitForResponse(
        (res) =>
          res.url().includes('/api/v1/customer/session/service-call') &&
          res.request().method() === 'POST',
      ),
      customerPage.getByTestId('ai-service-call-send-btn').click(),
    ]);
    expect(createCall1Res.status()).toBeLessThan(300);
    const createdCall1 = await createCall1Res.json();
    const call1Id = createdCall1.id as string;
    expect(call1Id).toBeTruthy();

    // Close Chef AI sheet cleanly
    await customerPage.getByRole('button', { name: '✕' }).first().click().catch(async () => {
      await customerPage.keyboard.press('Escape');
    });

    // 2. Open two staff browser contexts (Captain + Waiter) on Bells tab
    const captainCtx = await e2e.createGuardedContext();
    const captainPage = await e2e.openGuardedPage(captainCtx);
    await e2e.loginStaff(captainPage, 'captain');
    await captainPage.locator('button:visible', { hasText: /Bells/i }).first().click();

    const waiterCtx = await e2e.createGuardedContext();
    const waiterPage = await e2e.openGuardedPage(waiterCtx);
    await e2e.loginStaff(waiterPage, 'waiter');
    await waiterPage.locator('button:visible', { hasText: /Bells/i }).first().click();

    const capNeedsAction = captainPage.getByTestId('bells-needs-action-section');
    const waiterNeedsAction = waiterPage.getByTestId('bells-needs-action-section');
    await expect(capNeedsAction.getByTestId(`staff-bell-card-${call1Id}`)).toBeVisible();
    await expect(waiterNeedsAction.getByTestId(`staff-bell-card-${call1Id}`)).toBeVisible();

    // 3. Captain clicks Acknowledge -> Waiter immediately moves call to Handled by Others + badge decrements
    await capNeedsAction
      .getByTestId(`staff-bell-card-${call1Id}`)
      .getByRole('button', { name: /^Acknowledge$/i })
      .click();

    await expect(waiterNeedsAction.getByTestId(`staff-bell-card-${call1Id}`)).toHaveCount(0);
    const waiterOthersSection = waiterPage.getByTestId('bells-handled-others-section');
    await expect(waiterOthersSection).toContainText('Handled by Others (1)');
    await expect(waiterOthersSection).toContainText(
      `Acknowledged by ${E2E_STAFF_ACCOUNTS.captain.displayName}`,
    );

    const waiterBellsBtn = waiterPage.locator('button:visible', { hasText: /Bells/i }).first();
    await expect(waiterBellsBtn).not.toContainText('(1)');

    // 4. Customer sees Concierge Bell badge + Acknowledged by Captain + Recall cooldown
    const conciergeBell = customerPage.getByTestId('header-concierge-bell-btn');
    await expect(conciergeBell).toBeVisible();
    await expect(customerPage.getByTestId('concierge-bell-count')).toHaveText('1');
    await conciergeBell.click();

    const sheet = customerPage.getByTestId('table-service-sheet');
    await expect(sheet).toBeVisible();
    const call1ActiveCard = sheet.getByTestId(`active-service-call-${call1Id}`);
    await expect(call1ActiveCard).toContainText(
      `✓ Acknowledged by ${E2E_STAFF_ACCOUNTS.captain.displayName}`,
    );
    await expect(sheet.getByTestId(`recall-countdown-${call1Id}`)).toContainText(
      /Recall available in/i,
    );

    // 5. Customer multi-selects Water + Extra Cutlery -> Send Request -> Cancels new call
    await sheet.getByRole('button', { name: /Water/i }).click();
    await sheet.getByRole('button', { name: /Extra Cutlery/i }).click();

    const [createCall2Res] = await Promise.all([
      customerPage.waitForResponse(
        (res) =>
          res.url().includes('/api/v1/customer/session/service-call') &&
          res.request().method() === 'POST',
      ),
      sheet.getByTestId('table-service-send-btn').click(),
    ]);
    expect(createCall2Res.status()).toBeLessThan(300);
    const call2Id = (await createCall2Res.json()).id as string;
    expect(call2Id).toBeTruthy();

    // Ensure staff Bells views receive call 2 before cancelling
    await expect(waiterNeedsAction.getByTestId(`staff-bell-card-${call2Id}`)).toBeVisible();

    const [cancelRes] = await Promise.all([
      customerPage.waitForResponse(
        (res) => res.url().includes(`/service-calls/${call2Id}/cancel`) && res.status() === 200,
      ),
      sheet.getByTestId(`cancel-service-call-${call2Id}`).click(),
    ]);
    expect(cancelRes.ok()).toBe(true);

    // Immediately disappears from Captain & Waiter active Bells
    await expect(waiterPage.getByTestId(`staff-bell-card-${call2Id}`)).toHaveCount(0);
    await expect(captainPage.getByTestId(`staff-bell-card-${call2Id}`)).toHaveCount(0);

    // Moves into collapsed Request History dropdown on Customer sheet and shows when expanded
    const historyToggle = sheet.getByTestId('request-history-toggle');
    await expect(historyToggle).toBeVisible();
    await expect(sheet.getByTestId('request-history-list')).toHaveCount(0);
    await historyToggle.click();

    const historyList = sheet.getByTestId('request-history-list');
    await expect(historyList).toBeVisible();
    await expect(historyList.getByTestId(`history-service-call-${call2Id}`)).toContainText(
      /Cancelled/i,
    );
  });
});
