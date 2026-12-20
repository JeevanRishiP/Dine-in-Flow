import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_FEATURE_KEYS,
  FEATURE_DISPLAY_META,
  formatMonthlyPricePaise,
  isFeatureEnabled,
  isPlatformAdminRole,
  type ConsoleEntitlements,
} from './entitlements-utils.ts';

describe('console-web Entitlements Helpers (entitlements-utils.test.ts)', () => {
  it('restricts platform admin detection strictly to SUPER_ADMIN and PLATFORM_ADMIN', () => {
    assert.equal(isPlatformAdminRole('SUPER_ADMIN'), true);
    assert.equal(isPlatformAdminRole('PLATFORM_ADMIN'), true);
    assert.equal(isPlatformAdminRole('super_admin'), true);
    for (const role of ['OWNER', 'MANAGER', 'CASHIER', 'KITCHEN', 'CAPTAIN', 'WAITER', '', null, undefined]) {
      assert.equal(isPlatformAdminRole(role), false);
    }
  });

  it('strictly default-denies features when entitlements are null, unloaded, or feature key is false/missing', () => {
    assert.equal(isFeatureEnabled(null, 'COUPONS_LOYALTY'), false);
    assert.equal(isFeatureEnabled(undefined, 'PAY_AT_END_POSTPAID'), false);

    const ent: ConsoleEntitlements = {
      orgId: 'org-1',
      plan: { id: 'p-1', code: 'STARTER', name: 'Starter', monthlyPricePaise: 149900 },
      features: {
        QR_DINE_IN_ORDERING: true,
        PRE_BOOK_RESERVATIONS: false,
        TAKEAWAY_ORDERING: false,
        PAY_AT_END_POSTPAID: false,
        SAVED_TASTE_PROFILES: true,
        COMPOSED_COMBOS: true,
        COUPONS_LOYALTY: false,
        CHEF_AI_ASSISTANT: false,
        SMART_KDS_SCHEDULER: false,
        FLOOR_TRANSFER_MERGE: false,
        MULTI_STATION_KDS: false,
        OWNER_RED_FLAG_ALERTS: false,
        SPLIT_MERGE_BILLING: false,
        SHIFT_Z_REPORTS: false,
        THERMAL_PRINT_BRIDGE: false,
      },
      featureOverrides: {},
      quotas: {
        maxOutlets: 1,
        maxTablesPerOutlet: 15,
        maxStaffUsers: 8,
        overrides: { maxOutlets: null, maxTablesPerOutlet: null, maxStaffUsers: null },
      },
      updatedAt: null,
    };

    assert.equal(isFeatureEnabled(ent, 'QR_DINE_IN_ORDERING'), true);
    assert.equal(isFeatureEnabled(ent, 'COUPONS_LOYALTY'), false);
    assert.equal(isFeatureEnabled(ent, 'PAY_AT_END_POSTPAID'), false);
  });

  it('defines display metadata for all 15 FeatureKeys and formats monthly prices cleanly', () => {
    assert.equal(ALL_FEATURE_KEYS.length, 15);
    for (const key of ALL_FEATURE_KEYS) {
      assert.ok(FEATURE_DISPLAY_META[key]?.label, `Missing label for ${key}`);
    }
    assert.equal(formatMonthlyPricePaise(349900), '₹3,499/mo');
  });
});
