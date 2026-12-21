import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  WAITER_SERVICE_OPTIONS,
  TABLE_SERVICE_QUICK_OPTIONS,
  toggleWaiterServiceReason,
  normalizeWaiterCallInput,
  buildWaiterCallRequestBody,
  formatWaiterCallSummary,
  normalizeCustomerServiceCallList,
  partitionServiceCalls,
  getServiceCallStatusMeta,
  formatConciergeTableHeading,
  formatServiceCallRelativeTime,
  formatCustomerServiceReasonLabel,
  getServiceCallRecallCountdown,
  buildCanonicalServiceCallRequestBody,
} from './service-call-utils.ts';

describe('Call Waiter multi-select & custom message helpers', () => {
  it('toggles multiple quick service options cleanly without duplicates', () => {
    let selected: string[] = [];
    selected = toggleWaiterServiceReason(selected, 'Water');
    selected = toggleWaiterServiceReason(selected, 'Cutlery / Plates');
    assert.deepEqual(selected, ['Water', 'Cutlery / Plates']);

    selected = toggleWaiterServiceReason(selected, 'Water');
    assert.deepEqual(selected, ['Cutlery / Plates']);
  });

  it('builds a valid payload with multi-select reasons and custom message', () => {
    const body = buildWaiterCallRequestBody({
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tableId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      selectedReasons: ['Water', 'Clean Table'],
      customMessage: '  Please bring extra warm water  ',
    });

    assert.deepEqual(body, {
      session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      table_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      reasons: ['Water', 'Clean Table'],
      reason: 'Water, Clean Table',
      message: 'Please bring extra warm water',
    });
  });

  it('allows sending custom waiter message alone without selecting quick buttons', () => {
    const body = buildWaiterCallRequestBody({
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      selectedReasons: [],
      customMessage: 'Could we get a baby high-chair?',
    });

    assert.equal(body.reason, 'Could we get a baby high-chair?');
    assert.equal(body.message, 'Could we get a baby high-chair?');
    assert.equal(body.reasons, undefined);
  });

  it('rejects empty service request when neither quick options nor message is provided', () => {
    assert.throws(
      () =>
        buildWaiterCallRequestBody({
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          selectedReasons: [],
          customMessage: '   ',
        }),
      /at least one quick option or type a message/i,
    );
  });

  it('normalizes legacy string input as well as structured multi-option summary', () => {
    assert.deepEqual(normalizeWaiterCallInput('Water'), {
      reasons: ['Water'],
      summary: 'Water',
    });
    assert.equal(
      formatWaiterCallSummary(['Water', 'Cutlery / Plates'], 'Cold please'),
      'Water, Cutlery / Plates — "Cold please"',
    );
    assert.equal(WAITER_SERVICE_OPTIONS.length, 4);
  });
});

describe('Customer Web UI invariants (Prepaid-only Checkout, Join-Code Removed, Custom Call Waiter)', () => {
  const webRoot = path.resolve(import.meta.dirname, '../..');

  it('disables Pay Cash at Counter / Pay at End with Coming Soon badge in DineInCheckoutModal & CartDrawer', () => {
    const checkoutSrc = fs.readFileSync(
      path.join(webRoot, 'components/checkout/DineInCheckoutModal.tsx'),
      'utf8',
    );
    assert.match(checkoutSrc, /data-testid="checkout-cash-disabled-card"/);
    assert.match(checkoutSrc, /data-testid="switch-to-cash-disabled-btn"/);
    assert.match(checkoutSrc, /Coming Soon/);
    assert.doesNotMatch(checkoutSrc, /setSelectedPaymentMethod\('CASH'\)/);

    const cartSrc = fs.readFileSync(path.join(webRoot, 'components/cart/CartDrawer.tsx'), 'utf8');
    assert.match(cartSrc, /data-testid="pay-at-end-disabled-btn"/);
    assert.match(cartSrc, /Coming Soon/);
    assert.doesNotMatch(cartSrc, /Send Order to Kitchen \(Pay at End\)/);
  });

  it('renders full table label in header without table-join-code-badge and omits 4-digit join code prompts', () => {
    const pageSrc = fs.readFileSync(path.join(webRoot, 'app/page.tsx'), 'utf8');
    assert.doesNotMatch(pageSrc, /table-join-code-badge/);
    assert.doesNotMatch(pageSrc, /🔑/);
    assert.doesNotMatch(pageSrc, /TABLE_JOIN_CODE_REQUIRED/);

    const tableModalSrc = fs.readFileSync(
      path.join(webRoot, 'components/modals/TableModal.tsx'),
      'utf8',
    );
    assert.doesNotMatch(tableModalSrc, /joinCodeRequired/);
    assert.doesNotMatch(tableModalSrc, /4-digit Join Code/);

    const bookingModalSrc = fs.readFileSync(
      path.join(webRoot, 'components/booking/BookingFlowModal.tsx'),
      'utf8',
    );
    assert.doesNotMatch(bookingModalSrc, /joinCodeRequired/);
    assert.doesNotMatch(bookingModalSrc, /4-digit Join Code/);
  });

  it('exposes multi-select quick options and typeable custom message input in OrdersHistoryView', () => {
    const ordersSrc = fs.readFileSync(
      path.join(webRoot, 'components/orders/OrdersHistoryView.tsx'),
      'utf8',
    );
    assert.match(ordersSrc, /data-testid="waiter-custom-message-input"/);
    assert.match(ordersSrc, /placeholder="Message to waiter"/);
    assert.match(ordersSrc, /data-testid="submit-waiter-call-btn"/);
    assert.match(ordersSrc, /aria-pressed=\{isSelected\}/);
  });

  it('partitions activeCalls vs historyCalls newest first, formats status pills, and verifies TableServiceSheet + TopNavBar wiring', () => {
    const normalized = normalizeCustomerServiceCallList([
      {
        id: 'call-old-resolved',
        tableNumber: 'T01',
        reasons: ['Water'],
        reason: 'Water',
        status: 'RESOLVED',
        createdAt: '2026-12-06T11:55:00.000Z',
      },
      {
        id: 'call-active-ack',
        tableNumber: 'T01',
        reasons: ['Extra Cutlery'],
        reason: 'Extra Cutlery',
        status: 'ACKNOWLEDGED',
        createdAt: '2026-12-06T12:02:00.000Z',
      },
      {
        id: 'call-cancelled',
        tableNumber: 'T01',
        reasons: ['Napkins'],
        reason: 'Napkins',
        status: 'CANCELLED',
        createdAt: '2026-12-06T12:01:00.000Z',
      },
      {
        id: 'call-active-pending',
        tableNumber: 'T01',
        reasons: ['Clean Table'],
        reason: 'Clean Table',
        status: 'PENDING',
        createdAt: '2026-12-06T12:04:00.000Z',
      },
    ]);

    const { activeCalls, historyCalls } = partitionServiceCalls(normalized);
    assert.deepEqual(
      activeCalls.map((c) => c.id),
      ['call-active-pending', 'call-active-ack'],
    );
    assert.deepEqual(
      historyCalls.map((c) => c.id),
      ['call-cancelled', 'call-old-resolved'],
    );

    assert.equal(getServiceCallStatusMeta('PENDING').label, '⏳ Sent to Captain');
    assert.equal(getServiceCallStatusMeta('ACKNOWLEDGED').label, '✓ Captain on the way');
    assert.equal(getServiceCallStatusMeta('RESOLVED').label, '✓ Resolved');
    assert.equal(getServiceCallStatusMeta('CANCELLED').label, '✕ Cancelled');

    assert.equal(formatConciergeTableHeading('T01'), 'Table T01 · Concierge Service');
    assert.equal(formatConciergeTableHeading('Table T04'), 'Table T04 · Concierge Service');
    assert.equal(TABLE_SERVICE_QUICK_OPTIONS.length, 5);

    const now = Date.parse('2026-12-06T12:05:00.000Z');
    assert.equal(formatServiceCallRelativeTime('2026-12-06T12:04:40.000Z', now), 'Just now');
    assert.equal(formatServiceCallRelativeTime('2026-12-06T12:03:00.000Z', now), '2m ago');

    const sheetSrc = fs.readFileSync(
      path.join(webRoot, 'components/modals/TableServiceSheet.tsx'),
      'utf8',
    );
    assert.match(sheetSrc, /Request History \(/);
    assert.match(sheetSrc, /useState\(false\)/);
    assert.match(sheetSrc, /cancel-service-call-/);
    assert.match(sheetSrc, /DUPLICATE_TAP_COOLDOWN_MS/);

    const topNavSrc = fs.readFileSync(path.join(webRoot, 'components/layout/TopNavBar.tsx'), 'utf8');
    assert.match(topNavSrc, /data-testid="header-concierge-bell-btn"/);
    assert.match(topNavSrc, /concierge-breathing-dot/);
    assert.match(topNavSrc, /shouldShowConciergeBell/);

    const pageSrc = fs.readFileSync(path.join(webRoot, 'app/page.tsx'), 'utf8');
    assert.match(pageSrc, /data-testid="ai-service-call-card"/);
    assert.match(pageSrc, /Select Table First/);
    assert.doesNotMatch(pageSrc, /org_id:\s*targetOrgId/);
  });

  it('builds canonical multi-reason requests, formats acknowledgedByName status, and computes 10-min recall countdown', () => {
    const canonicalBody = buildCanonicalServiceCallRequestBody({
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tableId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      reasons: ['WATER', 'NAPKINS'],
      note: 'Warm water',
    });
    assert.deepEqual(canonicalBody, {
      session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      table_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      reasons: ['WATER', 'NAPKINS'],
      note: 'Warm water',
    });

    assert.equal(formatCustomerServiceReasonLabel('CUTLERY'), 'Extra Cutlery');
    assert.equal(
      getServiceCallStatusMeta('ACKNOWLEDGED', 'Captain Rahul').label,
      '✓ Acknowledged by Captain Rahul',
    );

    const nowMs = Date.UTC(2026, 11, 6, 12, 5, 0);
    const futureRecallAt = new Date(nowMs + 125_000).toISOString();
    assert.deepEqual(getServiceCallRecallCountdown(futureRecallAt, nowMs), {
      canRecall: false,
      remainingSeconds: 125,
      formattedCountdown: '02:05',
    });
    const pastRecallAt = new Date(nowMs - 5_000).toISOString();
    assert.deepEqual(getServiceCallRecallCountdown(pastRecallAt, nowMs), {
      canRecall: true,
      remainingSeconds: 0,
      formattedCountdown: '00:00',
    });
  });
});
