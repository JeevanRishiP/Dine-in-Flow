import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCustomerGstBreakdown,
  computeOpenPostpaidBill,
  getVisibleOrderingModes,
  isCustomerFeatureEnabled,
  isPayAtEndDineIn,
  type PublicOutletConfig,
} from './outlet-config.ts';

describe('customer-web Public Outlet Config & Billing Mode Helpers', () => {
  it('hides all gated customer UI modules when outletConfig is null or feature flags are false (no hardcoded defaults)', () => {
    assert.deepEqual(getVisibleOrderingModes(null), []);
    assert.equal(isCustomerFeatureEnabled(null, 'CHEF_AI_ASSISTANT'), false);
    assert.equal(isCustomerFeatureEnabled(null, 'COUPONS_LOYALTY'), false);
    assert.equal(isCustomerFeatureEnabled(null, 'SAVED_TASTE_PROFILES'), false);

    const starterConfig: PublicOutletConfig = {
      outletId: 'outlet-1',
      outletName: 'Cafe Starter',
      billingMode: 'PAY_UPFRONT',
      features: {
        QR_DINE_IN_ORDERING: true,
        PRE_BOOK_RESERVATIONS: false,
        TAKEAWAY_ORDERING: false,
        SAVED_TASTE_PROFILES: false,
        COMPOSED_COMBOS: false,
        COUPONS_LOYALTY: false,
        CHEF_AI_ASSISTANT: false,
      },
    };

    assert.deepEqual(getVisibleOrderingModes(starterConfig), ['DINE_IN']);
    assert.equal(isCustomerFeatureEnabled(starterConfig, 'PRE_BOOK_RESERVATIONS'), false);
    assert.equal(isCustomerFeatureEnabled(starterConfig, 'TAKEAWAY_ORDERING'), false);
    assert.equal(isCustomerFeatureEnabled(starterConfig, 'COUPONS_LOYALTY'), false);
    assert.equal(isCustomerFeatureEnabled(starterConfig, 'CHEF_AI_ASSISTANT'), false);
    assert.equal(isCustomerFeatureEnabled(starterConfig, 'SAVED_TASTE_PROFILES'), false);
    assert.equal(isCustomerFeatureEnabled(starterConfig, 'COMPOSED_COMBOS'), false);
  });

  it('activates PAY_AT_END bypass ONLY for DINE_IN when billingMode is PAY_AT_END (never for PRE_BOOK or TAKEAWAY)', () => {
    const fineDiningConfig: PublicOutletConfig = {
      outletId: 'outlet-2',
      outletName: 'Royal Fine Dining',
      billingMode: 'PAY_AT_END',
      features: {
        QR_DINE_IN_ORDERING: true,
        PRE_BOOK_RESERVATIONS: true,
        TAKEAWAY_ORDERING: true,
        SAVED_TASTE_PROFILES: true,
        COMPOSED_COMBOS: true,
        COUPONS_LOYALTY: true,
        CHEF_AI_ASSISTANT: true,
      },
    };

    assert.deepEqual(getVisibleOrderingModes(fineDiningConfig), [
      'DINE_IN',
      'PRE_BOOK_DINE_IN',
      'TAKEAWAY',
    ]);
    assert.equal(isPayAtEndDineIn(fineDiningConfig, 'DINE_IN'), true);
    assert.equal(isPayAtEndDineIn(fineDiningConfig, 'PRE_BOOK_DINE_IN'), false);
    assert.equal(isPayAtEndDineIn(fineDiningConfig, 'TAKEAWAY'), false);

    const cafeConfig: PublicOutletConfig = { ...fineDiningConfig, billingMode: 'PAY_UPFRONT' };
    assert.equal(isPayAtEndDineIn(cafeConfig, 'DINE_IN'), false);
  });

  it('computes open POSTPAID_OPEN table bill strictly in integer paise excluding paid and quarantined orders', () => {
    const bill = computeOpenPostpaidBill([
      { id: 'o1', payment_status: 'POSTPAID_OPEN', order_type: 'DINE_IN', status: 'PREPARING', total_paise: 45000 },
      { id: 'o2', payment_status: 'POSTPAID_OPEN', order_type: 'DINE_IN', status: 'SERVED', total_paise: 12500 },
      { id: 'o3', payment_status: 'PAID', order_type: 'DINE_IN', status: 'SERVED', total_paise: 30000 },
      { id: 'o4', payment_status: 'PENDING', order_type: 'TAKEAWAY', status: 'AWAITING_PAYMENT', total_paise: 20000 },
      { id: 'o5', payment_status: 'POSTPAID_OPEN', order_type: 'DINE_IN', status: 'CANCELLED', total_paise: 9900 },
    ]);

    assert.deepEqual(bill.orderIds, ['o1', 'o2']);
    assert.equal(bill.count, 2);
    assert.equal(bill.totalPaise, 57500);
  });

  it('computes Indian GST breakdown across REGULAR EXCLUSIVE/INCLUSIVE and COMPOSITION/UNREGISTERED', () => {
    const incl = computeCustomerGstBreakdown(23600, {
      gstRegime: 'REGULAR',
      gstMode: 'INCLUSIVE',
      defaultGstRateBps: 1800,
    });
    assert.equal(incl.taxablePaise, 20000);
    assert.equal(incl.taxPaise, 3600);
    assert.equal(incl.cgstPaise + incl.sgstPaise, 3600);
    assert.equal(incl.totalPaise, 23600);

    const excl = computeCustomerGstBreakdown(10000, {
      gstRegime: 'REGULAR',
      gstMode: 'EXCLUSIVE',
      defaultGstRateBps: 500,
    });
    assert.equal(excl.taxPaise, 500);
    assert.equal(excl.totalPaise, 10500);

    const unreg = computeCustomerGstBreakdown(15000, {
      gstRegime: 'UNREGISTERED',
      gstMode: 'EXCLUSIVE',
      defaultGstRateBps: 1800,
    });
    assert.equal(unreg.isBillOfSupply, true);
    assert.equal(unreg.taxPaise, 0);
    assert.equal(unreg.totalPaise, 15000);
  });
});
