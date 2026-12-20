import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCreateCouponPayload,
  mapApiCouponToUi,
  mapApiDiningSection,
} from './owner-helpers.ts';

describe('Owner Console Pure Helpers (Coupons & Dining Sections)', () => {
  it('builds strict CreateCouponDto payload for PERCENT coupon in basis points and omits zero cap', () => {
    const fixedNow = new Date('2026-11-30T10:00:00.000Z');
    const result = buildCreateCouponPayload({
      code: '  festive15 ',
      discountType: 'PERCENTAGE',
      valueInput: '15',
      minSpendRupees: '500',
      maxCapRupees: '0',
      outletId: '71ad00a6-d79b-4035-b563-bf9543fcfa86',
      validityDays: 30,
      now: fixedNow,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.deepEqual(result.payload, {
      code: 'FESTIVE15',
      type: 'PERCENT',
      value: 1500, // 15% stored as 1500 bps
      minOrderPaise: 50000,
      audience: 'ALL',
      validFrom: '2026-11-30T10:00:00.000Z',
      validTo: '2026-12-30T10:00:00.000Z',
      outlets: ['71ad00a6-d79b-4035-b563-bf9543fcfa86'],
      isActive: true,
    });
    assert.equal('maxDiscountPaise' in result.payload, false);
  });

  it('builds FLAT coupon payload in paise and includes positive maxDiscountPaise when set', () => {
    const fixedNow = new Date('2026-11-30T10:00:00.000Z');
    const result = buildCreateCouponPayload({
      code: 'FLAT100',
      discountType: 'FLAT',
      valueInput: '100',
      minSpendRupees: '799',
      maxCapRupees: '100',
      outletId: '71ad00a6-d79b-4035-b563-bf9543fcfa86',
      now: fixedNow,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.payload.type, 'FLAT');
    assert.equal(result.payload.value, 10000);
    assert.equal(result.payload.minOrderPaise, 79900);
    assert.equal(result.payload.maxDiscountPaise, 10000);
  });

  it('rejects short or invalid coupon codes and >100% percentage discounts', () => {
    const shortCode = buildCreateCouponPayload({
      code: 'AB',
      discountType: 'PERCENTAGE',
      valueInput: '10',
      minSpendRupees: '0',
      maxCapRupees: '0',
      outletId: '',
    });
    assert.equal(shortCode.ok, false);

    const over100 = buildCreateCouponPayload({
      code: 'OVER100',
      discountType: 'PERCENTAGE',
      valueInput: '120',
      minSpendRupees: '0',
      maxCapRupees: '0',
      outletId: '',
    });
    assert.equal(over100.ok, false);
  });

  it('maps API coupon rows (PERCENT bps & FLAT paise) accurately for UI display', () => {
    const pct = mapApiCouponToUi({
      id: 'c1',
      code: 'WELCOME20',
      type: 'PERCENT',
      value: 2000,
      min_order_paise: 40000,
      max_discount_paise: 15000,
      is_active: true,
      redemption_count: 4,
    });
    assert.deepEqual(pct, {
      id: 'c1',
      code: 'WELCOME20',
      discountType: 'PERCENTAGE',
      discountValue: 20,
      minOrderPaise: 40000,
      maxDiscountPaise: 15000,
      isActive: true,
      usedCount: 4,
    });

    const flat = mapApiCouponToUi({
      id: 'c2',
      code: 'SAVE100',
      type: 'FLAT',
      value: 10000,
      min_order_paise: 50000,
      max_discount_paise: null,
      is_active: false,
      redemption_count: 1,
    });
    assert.equal(flat.discountType, 'FLAT');
    assert.equal(flat.discountValue, 10000);
    assert.equal(flat.maxDiscountPaise, 0);
    assert.equal(flat.isActive, false);
  });

  it('maps API dining section row cleanly', () => {
    const sec = mapApiDiningSection({
      id: 'sec-1',
      outlet_id: 'out-1',
      name: '  Rooftop Deck ',
      sort_order: 2,
      table_count: 5,
    });
    assert.deepEqual(sec, {
      id: 'sec-1',
      outletId: 'out-1',
      name: 'Rooftop Deck',
      sortOrder: 2,
      tableCount: 5,
    });
  });
});
