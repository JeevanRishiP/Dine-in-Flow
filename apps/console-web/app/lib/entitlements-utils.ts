import { FeatureKey } from '@dineflow/contracts';

export interface ConsoleEntitlements {
  orgId: string;
  plan: {
    id: string;
    code: string;
    name: string;
    monthlyPricePaise: number;
  } | null;
  features: Record<FeatureKey, boolean>;
  featureOverrides: Partial<Record<FeatureKey, boolean>>;
  quotas: {
    maxOutlets: number;
    maxTablesPerOutlet: number;
    maxStaffUsers: number;
    overrides: {
      maxOutlets: number | null;
      maxTablesPerOutlet: number | null;
      maxStaffUsers: number | null;
    };
  };
  updatedAt: string | null;
}

export interface FeatureDisplayInfo {
  key: FeatureKey;
  label: string;
  description: string;
  surface: 'CUSTOMER' | 'KITCHEN' | 'FLOOR' | 'OWNER';
}

export const ALL_FEATURE_KEYS: FeatureKey[] = Object.values(FeatureKey);

export const FEATURE_DISPLAY_META: Record<FeatureKey, FeatureDisplayInfo> = {
  [FeatureKey.QR_DINE_IN_ORDERING]: {
    key: FeatureKey.QR_DINE_IN_ORDERING,
    label: 'QR Dine-In Ordering',
    description: 'Table QR scan ordering and live table cart',
    surface: 'CUSTOMER',
  },
  [FeatureKey.PRE_BOOK_RESERVATIONS]: {
    key: FeatureKey.PRE_BOOK_RESERVATIONS,
    label: 'Pre-Book Reservations',
    description: 'Advance table booking and pre-order scheduling',
    surface: 'CUSTOMER',
  },
  [FeatureKey.TAKEAWAY_ORDERING]: {
    key: FeatureKey.TAKEAWAY_ORDERING,
    label: 'Takeaway / Pickup Ordering',
    description: 'Remote self-pickup ordering flow',
    surface: 'CUSTOMER',
  },
  [FeatureKey.PAY_AT_END_POSTPAID]: {
    key: FeatureKey.PAY_AT_END_POSTPAID,
    label: 'Pay at End (Postpaid)',
    description: 'Send dine-in orders to kitchen immediately & settle table bill later',
    surface: 'OWNER',
  },
  [FeatureKey.SAVED_TASTE_PROFILES]: {
    key: FeatureKey.SAVED_TASTE_PROFILES,
    label: 'Saved Taste Profiles',
    description: 'Per-diner spice/allergen defaults across visits',
    surface: 'CUSTOMER',
  },
  [FeatureKey.COMPOSED_COMBOS]: {
    key: FeatureKey.COMPOSED_COMBOS,
    label: 'Composed Combos & Meals',
    description: 'Build-your-own meal combos with pricing delta rules',
    surface: 'CUSTOMER',
  },
  [FeatureKey.COUPONS_LOYALTY]: {
    key: FeatureKey.COUPONS_LOYALTY,
    label: 'Coupons & Loyalty Rewards',
    description: 'Promotional coupon campaigns, redemptions, and diner wallet points',
    surface: 'OWNER',
  },
  [FeatureKey.CHEF_AI_ASSISTANT]: {
    key: FeatureKey.CHEF_AI_ASSISTANT,
    label: 'Chef AI Concierge',
    description: 'AI menu Q&A, dietary guidance, and dish pairing assistant',
    surface: 'CUSTOMER',
  },
  [FeatureKey.SMART_KDS_SCHEDULER]: {
    key: FeatureKey.SMART_KDS_SCHEDULER,
    label: 'Smart KDS Pacing Scheduler',
    description: 'Course-hold and synchronized kitchen firing',
    surface: 'KITCHEN',
  },
  [FeatureKey.FLOOR_TRANSFER_MERGE]: {
    key: FeatureKey.FLOOR_TRANSFER_MERGE,
    label: 'Floor Transfer & Table Merge',
    description: 'Move/merge active table sessions and per-plate transfers',
    surface: 'FLOOR',
  },
  [FeatureKey.MULTI_STATION_KDS]: {
    key: FeatureKey.MULTI_STATION_KDS,
    label: 'Multi-Station KDS Routing',
    description: 'Dedicated Tandoor/Bar/Dessert station lanes & filters',
    surface: 'KITCHEN',
  },
  [FeatureKey.OWNER_RED_FLAG_ALERTS]: {
    key: FeatureKey.OWNER_RED_FLAG_ALERTS,
    label: 'Owner Red-Flag Alerts',
    description: 'Exception alerts for late webhooks, voids, and discrepancies',
    surface: 'OWNER',
  },
  [FeatureKey.SPLIT_MERGE_BILLING]: {
    key: FeatureKey.SPLIT_MERGE_BILLING,
    label: 'Split & Merge Billing',
    description: 'Consolidated open table bill settlement & itemized splits',
    surface: 'FLOOR',
  },
  [FeatureKey.SHIFT_Z_REPORTS]: {
    key: FeatureKey.SHIFT_Z_REPORTS,
    label: 'Shift Z-Reports & Exports',
    description: 'End-of-shift reconciliation & accounting exports',
    surface: 'OWNER',
  },
  [FeatureKey.THERMAL_PRINT_BRIDGE]: {
    key: FeatureKey.THERMAL_PRINT_BRIDGE,
    label: 'Thermal Print Bridge',
    description: 'ESC/POS KOT & bill printing bridge integration',
    surface: 'FLOOR',
  },
};

export function isPlatformAdminRole(role?: string | null): boolean {
  const upper = (role ?? '').toUpperCase();
  return upper === 'SUPER_ADMIN' || upper === 'PLATFORM_ADMIN';
}

export function isFeatureEnabled(
  entitlements: ConsoleEntitlements | null | undefined,
  featureKey: FeatureKey | string,
): boolean {
  if (!entitlements?.features) return false;
  return Boolean((entitlements.features as Record<string, boolean>)[featureKey]);
}

export function formatMonthlyPricePaise(paise: number): string {
  const rupees = Math.round(Number(paise || 0) / 100);
  return `₹${rupees.toLocaleString('en-IN')}/mo`;
}
