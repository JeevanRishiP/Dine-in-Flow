import test from 'node:test';
import assert from 'node:assert/strict';
import { useOrderStore, computeCouponDiscountPaise } from './useOrderStore.ts';
import type { MenuItem } from '../types/index.ts';

const mockItem: MenuItem = {
  id: 'dish-paneer-tikka',
  name: 'Paneer Tikka',
  description: 'Charcoal grilled cottage cheese',
  category: 'Starters',
  pricePaise: 25000, // ₹250.00
  dietaryTag: 'VEG',
  spiceLevel: 'MEDIUM',
  cuisine: 'NORTH_INDIAN',
  isHealthy: true,
  isAvailable: true,
  rating: 4.8,
  ordersCount: 120,
  prepTimeMinutes: 15,
  imageUrl: 'https://example.com/paneer.jpg',
  modifiers: [],
};

const mockItemWithMods: MenuItem = {
  ...mockItem,
  id: 'dish-biryani',
  name: 'Hyderabadi Biryani',
  pricePaise: 35000, // ₹350.00
  modifiers: [
    {
      id: 'mod-extra-raita',
      name: 'Extra Raita',
      pricePaise: 3000, // ₹30.00
    },
  ],
};

test('useOrderStore initializes with default empty state', () => {
  const state = useOrderStore.getState();
  assert.equal(state.selectedTable, '--');
  assert.equal(state.tablePax, 2);
  assert.equal(state.activeModal, null);
  assert.equal(state.cartLines.length, 0);
  assert.equal(state.getCartSubtotalPaise(), 0);
  assert.equal(state.getCartGrandTotalPaise(), 0);
});

test('useOrderStore quickAdd & quickDecrement updates cart in integer paise', () => {
  const store = useOrderStore.getState();
  store.clearCart();

  // Add 1 Paneer Tikka (₹250 = 25000 paise)
  store.quickAdd(mockItem);
  assert.equal(useOrderStore.getState().cartLines.length, 1);
  assert.equal(useOrderStore.getState().getItemCartQty(mockItem.id), 1);
  assert.equal(useOrderStore.getState().getCartSubtotalPaise(), 25000);

  // Add another Paneer Tikka (qty should be 2, subtotal ₹500 = 50000 paise)
  store.quickAdd(mockItem);
  assert.equal(useOrderStore.getState().cartLines.length, 1);
  assert.equal(useOrderStore.getState().getItemCartQty(mockItem.id), 2);
  assert.equal(useOrderStore.getState().getCartSubtotalPaise(), 50000);

  // Decrement once (qty should be 1, subtotal 25000 paise)
  store.quickDecrement(mockItem.id);
  assert.equal(useOrderStore.getState().getItemCartQty(mockItem.id), 1);
  assert.equal(useOrderStore.getState().getCartSubtotalPaise(), 25000);

  // Decrement to zero (item should be removed)
  store.quickDecrement(mockItem.id);
  assert.equal(useOrderStore.getState().getItemCartQty(mockItem.id), 0);
  assert.equal(useOrderStore.getState().cartLines.length, 0);
  assert.equal(useOrderStore.getState().getCartSubtotalPaise(), 0);
});

test('useOrderStore computes coupon discounts, 5% GST, and grand total in integer paise', () => {
  const store = useOrderStore.getState();
  store.clearCart();

  // Add 2 Paneer Tikka = 50,000 paise (₹500.00)
  store.quickAdd(mockItem);
  store.quickAdd(mockItem);

  // Configure database coupons in store (100% DB-driven)
  store.setCoupons([
    {
      code: 'ROYAL15',
      tag: '15% OFF',
      title: 'Flat 15% OFF',
      description: '15% off orders above ₹500',
      minOrderPaise: 50000,
      type: 'PERCENTAGE',
      percent: 15,
      maxDiscountPaise: 10000,
    },
  ]);

  // ROYAL15 gives 15% off orders >= 50,000 paise
  store.setAppliedCoupon('ROYAL15');
  const subtotal = useOrderStore.getState().getCartSubtotalPaise();
  assert.equal(subtotal, 50000);

  // 15% of 50000 = 7500 paise (₹75.00)
  const discount = useOrderStore.getState().getDiscountPaise();
  assert.equal(discount, 7500);

  // Net subtotal = 50000 - 7500 = 42500 paise
  const netSubtotal = useOrderStore.getState().getNetSubtotalPaise();
  assert.equal(netSubtotal, 42500);

  // 5% GST on 42500 = Math.round(42500 * 0.05) = 2125 paise (₹21.25)
  const gst = useOrderStore.getState().getGstPaise();
  assert.equal(gst, 2125);

  // Grand total = 42500 + 2125 = 44625 paise
  const grandTotal = useOrderStore.getState().getCartGrandTotalPaise();
  assert.equal(grandTotal, 44625);
});

test('computeCouponDiscountPaise enforces minimum order threshold strictly', () => {
  const coupon = {
    code: 'TEST100',
    tag: 'TAG',
    title: 'Test',
    description: 'Test',
    minOrderPaise: 50000,
    type: 'FIXED' as const,
    fixedPaise: 10000,
  };

  // Below threshold: 0 discount
  assert.equal(computeCouponDiscountPaise(coupon, 49999), 0);

  // At or above threshold: 10000 paise discount
  assert.equal(computeCouponDiscountPaise(coupon, 50000), 10000);
});

test('useOrderStore triggers customizer callback when item requires modifiers', () => {
  const store = useOrderStore.getState();
  store.clearCart();

  let customizerOpened = false;
  store.quickAdd(mockItemWithMods, () => {
    customizerOpened = true;
  });

  // Should NOT directly add item to cart, but call customizer callback
  assert.equal(customizerOpened, true);
  assert.equal(useOrderStore.getState().cartLines.length, 0);
});

test('useOrderStore manages table and modal transitions cleanly', () => {
  const store = useOrderStore.getState();

  store.setSelectedTable('T-12', 4, 'tbl-123', 'sess-456');
  assert.equal(useOrderStore.getState().selectedTable, 'T-12');
  assert.equal(useOrderStore.getState().tablePax, 4);
  assert.equal(useOrderStore.getState().activeTableId, 'tbl-123');
  assert.equal(useOrderStore.getState().activeSessionId, 'sess-456');

  store.openModal('cart');
  assert.equal(useOrderStore.getState().activeModal, 'cart');
  assert.equal(useOrderStore.getState().isCartOpen, true);

  store.closeModal();
  assert.equal(useOrderStore.getState().activeModal, null);
  assert.equal(useOrderStore.getState().isCartOpen, false);
});

test('useOrderStore manages payment modal and gateway payload state', () => {
  const store = useOrderStore.getState();

  assert.equal(store.isPaymentModalOpen, false);
  assert.equal(store.selectedPaymentMethod, 'UPI');

  store.openModal('payment');
  assert.equal(useOrderStore.getState().isPaymentModalOpen, true);
  assert.equal(useOrderStore.getState().activeModal, 'payment');

  store.setSelectedPaymentMethod('CASH');
  assert.equal(useOrderStore.getState().selectedPaymentMethod, 'CASH');

  store.setPaymentQrData({
    paymentId: 'pay-test-123',
    orderId: 'ord-test-456',
    sessionId: 'sess-789',
    qrCodeUrl: 'https://example.com/qr',
    upiString: 'upi://pay?pa=test@phonepe',
    redirectUrl: 'https://mercury-uat.phonepe.com/transact',
  });
  assert.equal(useOrderStore.getState().paymentQrData?.paymentId, 'pay-test-123');
  assert.equal(useOrderStore.getState().paymentQrData?.redirectUrl, 'https://mercury-uat.phonepe.com/transact');

  store.setPaymentSuccessData({
    paymentId: 'pay-test-123',
    totalPaise: 44625,
  });
  assert.equal(useOrderStore.getState().paymentSuccessData?.totalPaise, 44625);

  store.closeModal();
  assert.equal(useOrderStore.getState().isPaymentModalOpen, false);
});

test('useOrderStore supports line-level increment, decrement, and table assignment', () => {
  const store = useOrderStore.getState();
  store.clearCart();

  store.quickAdd(mockItem);
  const lineId = useOrderStore.getState().cartLines[0]!.cartLineId;

  // Increment line quantity
  store.incrementCartLine(lineId);
  assert.equal(useOrderStore.getState().cartLines[0]!.quantity, 2);

  // Split plate assignment across tables
  store.assignCartLineTable(lineId, '15', 'tbl-15');
  const lines = useOrderStore.getState().cartLines;
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.quantity, 1);
  assert.equal(lines[1]!.quantity, 1);
  assert.equal(lines[1]!.targetTableNumber, '15');

  // Decrement line to removal
  store.decrementCartLine(lines[0]!.cartLineId);
  assert.equal(useOrderStore.getState().cartLines.length, 1);
});

test('useOrderStore manages smart scheduling, pre-booking and serve-later prompt snooze', () => {
  const store = useOrderStore.getState();

  // Pre-booking mode and party size
  store.setOrderType('PRE_BOOK_DINE_IN');
  store.setGuestCount(6);
  const scheduledTime = '2026-11-16T19:30:00.000Z';
  store.setScheduledFor(scheduledTime);
  store.setReservationId('res-1234-abcd');

  assert.equal(useOrderStore.getState().orderType, 'PRE_BOOK_DINE_IN');
  assert.equal(useOrderStore.getState().guestCount, 6);
  assert.equal(useOrderStore.getState().scheduledFor, scheduledTime);
  assert.equal(useOrderStore.getState().reservationId, 'res-1234-abcd');

  // Serve later snooze timestamp
  const snoozeUntil = Date.now() + 10 * 60 * 1000;
  store.setServeLaterDismissedUntil(snoozeUntil);
  assert.equal(useOrderStore.getState().serveLaterDismissedUntil, snoozeUntil);

  // Reset to regular dine-in
  store.setOrderType('DINE_IN');
  store.setScheduledFor(null);
  assert.equal(useOrderStore.getState().orderType, 'DINE_IN');
  assert.equal(useOrderStore.getState().scheduledFor, null);
});

test('useOrderStore manages omnichannel booking details and serve-later prompt', () => {
  const store = useOrderStore.getState();

  // Test setOrderMode
  store.setOrderMode('TAKEAWAY');
  assert.equal(useOrderStore.getState().orderType, 'TAKEAWAY');

  // Test setAllocatedTableNumbers
  store.setAllocatedTableNumbers(['T04', 'T05']);
  assert.deepEqual(useOrderStore.getState().allocatedTableNumbers, ['T04', 'T05']);

  // Test setBookingDetails
  const bookingIso = '2026-11-20T19:30:00.000Z';
  store.setBookingDetails({
    orderType: 'PRE_BOOK_DINE_IN',
    scheduledFor: bookingIso,
    guestCount: 8,
    reservationId: 'res-888',
    allocatedTableNumbers: ['T08', 'T09'],
  });

  const state = useOrderStore.getState();
  assert.equal(state.orderType, 'PRE_BOOK_DINE_IN');
  assert.equal(state.scheduledFor, bookingIso);
  assert.equal(state.guestCount, 8);
  assert.equal(state.reservationId, 'res-888');
  assert.deepEqual(state.allocatedTableNumbers, ['T08', 'T09']);

  // Test serveLaterPrompt setter
  store.setServeLaterPrompt({
    orderId: 'ord-123',
    itemNames: ['Gulab Jamun', 'Filter Coffee'],
    promptedAt: '2026-11-19T14:30:00.000Z',
  });
  assert.deepEqual(useOrderStore.getState().serveLaterPrompt, {
    orderId: 'ord-123',
    itemNames: ['Gulab Jamun', 'Filter Coffee'],
    promptedAt: '2026-11-19T14:30:00.000Z',
  });

  // Test clearBookingDetails resets state cleanly
  store.clearBookingDetails();
  const resetState = useOrderStore.getState();
  assert.equal(resetState.orderType, 'DINE_IN');
  assert.equal(resetState.scheduledFor, null);
  assert.equal(resetState.guestCount, 2);
  assert.equal(resetState.reservationId, null);
  assert.deepEqual(resetState.allocatedTableNumbers, []);
});

test('regression: resetCheckoutState wipes stale payment data so Order #2 opens clean', () => {
  const store = useOrderStore.getState();

  // Simulate Order #1 payment completion
  store.setPaymentSuccessData({
    paymentId: 'pay-ord-1',
    totalPaise: 85000,
  });
  store.setPaymentLoading(true);
  store.setPaymentQrData({
    paymentId: 'pay-ord-1',
    qrCodeUrl: 'https://phonepe.example/qr',
    upiString: 'upi://pay?pa=test',
  });

  assert.ok(useOrderStore.getState().paymentSuccessData !== null);
  assert.equal(useOrderStore.getState().paymentLoading, true);
  assert.ok(useOrderStore.getState().paymentQrData !== null);

  // Calling resetCheckoutState (e.g., when adding dishes for Order #2 or opening fresh checkout)
  store.resetCheckoutState();

  const cleanedState = useOrderStore.getState();
  assert.equal(cleanedState.paymentSuccessData, null, 'Stale paymentSuccessData must be cleared');
  assert.equal(cleanedState.paymentLoading, false);
  assert.equal(cleanedState.paymentQrData, null, 'Stale paymentQrData must be cleared');
});

test('computeCouponDiscountPaise computes exact non-zero savings for FLAT and PERCENTAGE coupons', () => {
  // FLAT coupon: saves fixed 10000 paise (₹100) on order >= 40000 paise (₹400)
  const flatCoupon = {
    code: 'FLAT100',
    type: 'FLAT' as const,
    minOrderPaise: 40000,
    discountValue: 10000,
    fixedPaise: 10000,
  };
  assert.equal(computeCouponDiscountPaise(flatCoupon, 50000), 10000);
  assert.equal(computeCouponDiscountPaise(flatCoupon, 35000), 0); // below min order

  // PERCENTAGE coupon: saves 20% capped at 8000 paise (₹80)
  const pctCoupon = {
    code: 'FESTIVE20',
    type: 'PERCENTAGE' as const,
    minOrderPaise: 30000,
    percent: 20,
    maxDiscountPaise: 8000,
  };
  // 20% of 35000 = 7000
  assert.equal(computeCouponDiscountPaise(pctCoupon, 35000), 7000);
  // 20% of 50000 = 10000, capped at maxDiscountPaise = 8000
  assert.equal(computeCouponDiscountPaise(pctCoupon, 50000), 8000);
});

test('unauthenticated coupon apply sets pendingCouponCode and preserves cartLines & table 100%', () => {
  const store = useOrderStore.getState();
  store.clearCart();
  store.setSelectedTable('T09', 4, 'tbl-09');
  store.setOrderType('DINE_IN');
  store.quickAdd(mockItem);

  assert.equal(useOrderStore.getState().cartLines.length, 1);
  assert.equal(useOrderStore.getState().selectedTable, 'T09');

  // Customer attempts to apply coupon while unauthenticated
  store.setPendingCouponCode('WELCOME50');
  store.setIsAuthModalOpen(true);

  // Cart and table are 100% preserved
  const currentState = useOrderStore.getState();
  assert.equal(currentState.pendingCouponCode, 'WELCOME50');
  assert.equal(currentState.isAuthModalOpen, true);
  assert.equal(currentState.cartLines.length, 1);
  assert.equal(currentState.cartLines[0]!.item.id, mockItem.id);
  assert.equal(currentState.selectedTable, 'T09');
  assert.equal(currentState.orderType, 'DINE_IN');

  // Login completes: pendingCouponCode is consumed, cart and table remain intact
  store.setPendingCouponCode(null);
  store.setIsAuthModalOpen(false);
  store.setAppliedCoupon('WELCOME50');
  store.setAppliedCouponDiscountPaise(5000);

  const finalState = useOrderStore.getState();
  assert.equal(finalState.appliedCoupon, 'WELCOME50');
  assert.equal(finalState.getDiscountPaise(), 5000);
  assert.equal(finalState.cartLines.length, 1);
  assert.equal(finalState.selectedTable, 'T09');
});

test('zero hardcoded fallback: empty DB coupon array produces zero coupons in store', () => {
  const store = useOrderStore.getState();
  store.setCoupons([]);
  assert.equal(useOrderStore.getState().coupons.length, 0);

  // Setting an unknown coupon when DB is empty results in 0 discount
  store.setAppliedCoupon('FAKE100');
  assert.equal(useOrderStore.getState().getDiscountPaise(), 0);
});

test('item without modifierGroups allows direct quickAdd to cart', () => {
  const store = useOrderStore.getState();
  store.clearCart();

  const plainItem: MenuItem = {
    ...mockItem,
    id: 'dish-plain-roti',
    name: 'Tandoori Roti',
    pricePaise: 3000,
    modifiers: [],
    modifierGroups: [],
  };

  let modalOpened = false;
  store.quickAdd(plainItem, () => {
    modalOpened = true;
  });

  assert.equal(modalOpened, false, 'Modal must NOT open for items with zero modifiers');
  assert.equal(useOrderStore.getState().cartLines.length, 1);
  assert.equal(useOrderStore.getState().cartLines[0]!.item.id, 'dish-plain-roti');
});

test('openBookingModal opens unified Dine-In / Pre-Book / Takeaway modal preselected to target tab', () => {
  const store = useOrderStore.getState();

  store.openBookingModal('DINE_IN');
  assert.equal(useOrderStore.getState().isBookingModalOpen, true);
  assert.equal(useOrderStore.getState().isTableModalOpen, false);
  assert.equal(useOrderStore.getState().bookingModalTab, 'DINE_IN');

  store.openBookingModal('PRE_BOOK_DINE_IN');
  assert.equal(useOrderStore.getState().isBookingModalOpen, true);
  assert.equal(useOrderStore.getState().bookingModalTab, 'PRE_BOOK_DINE_IN');

  store.openBookingModal('TAKEAWAY');
  assert.equal(useOrderStore.getState().isBookingModalOpen, true);
  assert.equal(useOrderStore.getState().bookingModalTab, 'TAKEAWAY');

  store.setIsBookingModalOpen(false);
  assert.equal(useOrderStore.getState().isBookingModalOpen, false);
});

test('useOrderStore respects outlet GST regime and mode (INCLUSIVE vs EXCLUSIVE vs COMPOSITION)', () => {
  const store = useOrderStore.getState();
  store.clearCart();
  store.setAppliedCoupon(null);
  store.quickAdd(mockItem); // ₹250 = 25000 paise

  // INCLUSIVE 5%: embedded tax = round(25000*10000/10500) -> 23810 taxable, 1190 tax, grand total remains 25000
  store.setOutletTaxConfig({ gstRegime: 'REGULAR', gstMode: 'INCLUSIVE', defaultGstRateBps: 500 });
  assert.equal(useOrderStore.getState().getGstPaise(), 1190);
  assert.equal(useOrderStore.getState().getCartGrandTotalPaise(), 25000);

  // COMPOSITION: 0% GST Bill of Supply
  store.setOutletTaxConfig({ gstRegime: 'COMPOSITION', gstMode: 'EXCLUSIVE', defaultGstRateBps: 1800 });
  assert.equal(useOrderStore.getState().getGstPaise(), 0);
  assert.equal(useOrderStore.getState().getCartGrandTotalPaise(), 25000);

  // Restore default REGULAR EXCLUSIVE 5%
  store.setOutletTaxConfig({ gstRegime: 'REGULAR', gstMode: 'EXCLUSIVE', defaultGstRateBps: 500 });
});

test('useOrderStore supports per-combo-component table assignment and rule-checked inline updates', () => {
  const store = useOrderStore.getState();
  store.clearCart();

  const COMP_MAIN_ID = 'd4d75486-bbc6-449e-8366-f6697cc14301';
  const COMP_NAAN_ID = '6e932d71-a53b-4fff-9a1a-4ea6ea0bcd88';
  const comboMenuItem: MenuItem = {
    ...mockItem,
    id: 'cb000000-0000-4000-8000-000000000005',
    name: 'Shahi Combo',
    pricePaise: 42300,
    isCombo: true,
    comboDiscountBps: 1000,
    comboComponents: [
      {
        id: 'mcc-1',
        comboItemId: 'cb000000-0000-4000-8000-000000000005',
        componentItemId: COMP_MAIN_ID,
        defaultQuantity: 1,
        isRemovable: false,
        allowExtraQuantity: true,
        allowSizeChange: true,
        sortOrder: 0,
        menuItem: {
          id: COMP_MAIN_ID,
          name: 'Butter Chicken',
          pricePaise: 40000,
          allowHalfPortion: true,
          halfPricePaise: 25000,
          dietaryType: 'NON_VEG',
          imageUrl: null,
          isAvailable: true,
          modifierGroups: [],
        },
      },
      {
        id: 'mcc-2',
        comboItemId: 'cb000000-0000-4000-8000-000000000005',
        componentItemId: COMP_NAAN_ID,
        defaultQuantity: 1,
        isRemovable: true,
        allowExtraQuantity: true,
        allowSizeChange: false,
        sortOrder: 1,
        menuItem: {
          id: COMP_NAAN_ID,
          name: 'Butter Naan',
          pricePaise: 7000,
          allowHalfPortion: false,
          halfPricePaise: null,
          dietaryType: 'VEG',
          imageUrl: null,
          isAvailable: true,
          modifierGroups: [],
        },
      },
    ],
  };

  store.addCartLine({
    cartLineId: 'combo-line-1',
    item: comboMenuItem,
    quantity: 1,
    selectedModifiers: [],
    computedUnitPricePaise: 42300,
    computedTotalPricePaise: 42300,
    comboSelections: [
      {
        componentItemId: COMP_MAIN_ID,
        componentName: 'Butter Chicken',
        defaultQuantity: 1,
        quantity: 1,
        isRemovable: false,
        allowExtraQuantity: true,
        allowSizeChange: true,
        plates: [{ portion: 'FULL', modifierIds: [], modifiers: [] }],
      },
      {
        componentItemId: COMP_NAAN_ID,
        componentName: 'Butter Naan',
        defaultQuantity: 1,
        quantity: 1,
        isRemovable: true,
        allowExtraQuantity: true,
        allowSizeChange: false,
        plates: [{ portion: 'FULL', modifierIds: [], modifiers: [] }],
      },
    ],
  });

  // Assign Butter Naan individually to Table T08 before checkout
  store.assignComboComponentTable('combo-line-1', COMP_NAAN_ID, 'T08', 'tbl-8');
  const updated = useOrderStore.getState().cartLines[0]!;
  assert.equal(updated.comboSelections![0]!.targetTableNumber, undefined);
  assert.equal(updated.comboSelections![1]!.targetTableNumber, 'T08');
  assert.equal(updated.comboSelections![1]!.targetTableId, 'tbl-8');

  // Switch Butter Chicken to HALF portion and verify exact paise recalculation:
  // base 42300 + (H 25000 - F_combo 36000) = 31300
  const switched = updated.comboSelections!.map((s) =>
    s.componentItemId === COMP_MAIN_ID
      ? { ...s, plates: [{ portion: 'HALF' as const, modifierIds: [], modifiers: [] }] }
      : s,
  );
  store.updateComboSelectionsInCart('combo-line-1', switched);
  const afterSize = useOrderStore.getState().cartLines[0]!;
  assert.equal(afterSize.computedUnitPricePaise, 31300);
  assert.equal(afterSize.computedTotalPricePaise, 31300);
});

test('useOrderStore hydrates outlet-scoped cart, booking details & multi-table guest session from localStorage across tab closes', () => {
  const OUTLET_UUID = '71ad00a6-d79b-4035-b563-bf9543fcfa86';
  const lsMap = new Map<string, string>();
  const ssMap = new Map<string, string>();
  const origWindow = (globalThis as { window?: unknown }).window;
  const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const origSessionStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;

  const mockLs = {
    getItem: (k: string) => lsMap.get(k) ?? null,
    setItem: (k: string, v: string) => lsMap.set(k, v),
    removeItem: (k: string) => lsMap.delete(k),
    key: (i: number) => Array.from(lsMap.keys())[i] ?? null,
    get length() {
      return lsMap.size;
    },
  };
  const mockSs = {
    getItem: (k: string) => ssMap.get(k) ?? null,
    setItem: (k: string, v: string) => ssMap.set(k, v),
    removeItem: (k: string) => ssMap.delete(k),
  };

  Object.assign(globalThis, {
    window: { localStorage: mockLs, sessionStorage: mockSs },
    localStorage: mockLs,
    sessionStorage: mockSs,
  });

  try {
    const store = useOrderStore.getState();
    store.clearCart();
    store.setSessionDetails({
      outletId: OUTLET_UUID,
      orgId: '7762b6af-d052-4e74-b917-39e3c56e7914',
      sessionId: 'sess-multi-1',
      tableId: 'tbl-4',
      activeTables: [
        { tableId: 'tbl-4', tableNumber: 'T04', sessionId: 'sess-multi-1' },
        { tableId: 'tbl-5', tableNumber: 'T05', sessionId: 'sess-multi-2' },
      ],
      dinerLabel: 'Guest 1',
    });
    store.quickAdd(mockItem);
    store.setBookingDetails({ orderType: 'TAKEAWAY', guestCount: 4 });

    mockLs.setItem(
      `dineflow_guest_session_v2:${OUTLET_UUID}`,
      JSON.stringify({
        sessionId: 'sess-multi-1',
        orgId: '7762b6af-d052-4e74-b917-39e3c56e7914',
        outletId: OUTLET_UUID,
        tableId: 'tbl-4',
        tableNumber: 'T04',
        guestSessionToken: 'tok-local-persist',
        dinerLabel: 'Guest 1',
        activeTables: [
          { tableId: 'tbl-4', tableNumber: 'T04', sessionId: 'sess-multi-1' },
          { tableId: 'tbl-5', tableNumber: 'T05', sessionId: 'sess-multi-2' },
        ],
      }),
    );

    // Wipe sessionStorage & in-memory Zustand fields to simulate closing tab and returning
    ssMap.clear();
    useOrderStore.setState({
      cartLines: [],
      selectedTable: '--',
      activeSessionId: '',
      activeTables: [],
      dinerLabel: null,
      orderType: 'DINE_IN',
      guestCount: 2,
      isTableVerified: false,
    });

    useOrderStore.getState().hydrateFromStorage(OUTLET_UUID);

    const restored = useOrderStore.getState();
    assert.equal(restored.cartLines.length, 1);
    assert.equal(restored.cartLines[0]!.item.id, mockItem.id);
    assert.equal(restored.activeSessionId, 'sess-multi-1');
    assert.equal(restored.selectedTable, 'T04');
    assert.equal(restored.dinerLabel, 'Guest 1');
    assert.equal(restored.activeTables.length, 2);
    assert.equal(restored.orderType, 'TAKEAWAY');
    assert.equal(restored.guestCount, 4);
    assert.equal(restored.isTableVerified, true);
  } finally {
    Object.assign(globalThis, {
      window: origWindow,
      localStorage: origLocalStorage,
      sessionStorage: origSessionStorage,
    });
  }
});
