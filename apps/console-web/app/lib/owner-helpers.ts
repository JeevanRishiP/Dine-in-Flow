import type { Coupon } from './restaurant-db';

export interface DiningSection {
  id: string;
  outletId: string;
  name: string;
  sortOrder: number;
  tableCount: number;
}

export interface CreateCouponPayload {
  code: string;
  type: 'PERCENT' | 'FLAT';
  value: number;
  maxDiscountPaise?: number;
  minOrderPaise: number;
  audience: 'ALL';
  validFrom: string;
  validTo: string;
  outlets: string[];
  isActive: boolean;
}

export type BuildCouponResult =
  | { ok: true; payload: CreateCouponPayload }
  | { ok: false; error: string };

/**
 * Converts Owner Console coupon form inputs into the strict Zod payload expected by
 * `POST /api/v1/console/coupons` (`CreateCouponSchema`).
 * - `PERCENT` stores basis points (`15%` -> `1500`).
 * - `FLAT` stores integer paise (`₹100` -> `10000`).
 */
export function buildCreateCouponPayload(input: {
  code: string;
  discountType: 'FLAT' | 'PERCENTAGE';
  valueInput: string;
  minSpendRupees: string;
  maxCapRupees: string;
  outletId: string;
  validityDays?: number;
  now?: Date;
}): BuildCouponResult {
  const codeUpper = input.code.trim().toUpperCase();
  if (codeUpper.length < 3 || codeUpper.length > 30 || !/^[A-Z0-9_-]+$/.test(codeUpper)) {
    return {
      ok: false,
      error: 'Coupon code must be 3–30 characters (letters, numbers, _ or -)',
    };
  }

  const valNum = Number.parseFloat(input.valueInput);
  if (!Number.isFinite(valNum) || valNum <= 0) {
    return { ok: false, error: 'Please enter a valid positive discount value' };
  }

  if (input.discountType === 'PERCENTAGE' && valNum > 100) {
    return { ok: false, error: 'Percentage discount cannot exceed 100%' };
  }

  const value = Math.round(valNum * 100);
  if (value < 1) {
    return { ok: false, error: 'Discount value is too small' };
  }

  const minSpendNum = Number.parseFloat(input.minSpendRupees || '0');
  if (!Number.isFinite(minSpendNum) || minSpendNum < 0) {
    return { ok: false, error: 'Min spend must be 0 or higher' };
  }
  const minOrderPaise = Math.round(minSpendNum * 100);

  const maxCapNum = Number.parseFloat(input.maxCapRupees || '0');
  const maxDiscountPaise =
    Number.isFinite(maxCapNum) && maxCapNum > 0 ? Math.round(maxCapNum * 100) : undefined;

  const now = input.now ?? new Date();
  const validityDays = input.validityDays && input.validityDays > 0 ? input.validityDays : 365;
  const validToDate = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);

  const payload: CreateCouponPayload = {
    code: codeUpper,
    type: input.discountType === 'FLAT' ? 'FLAT' : 'PERCENT',
    value,
    minOrderPaise,
    audience: 'ALL',
    validFrom: now.toISOString(),
    validTo: validToDate.toISOString(),
    outlets: input.outletId ? [input.outletId] : [],
    isActive: true,
  };

  if (maxDiscountPaise !== undefined) {
    payload.maxDiscountPaise = maxDiscountPaise;
  }

  return { ok: true, payload };
}

/** Maps a DB row returned by `GET /api/v1/console/coupons` to the Owner Console `Coupon` type. */
export function mapApiCouponToUi(row: Record<string, unknown>): Coupon {
  const rawType = String(row['type'] ?? row['discount_type'] ?? 'PERCENT').toUpperCase();
  const isFlat = rawType === 'FLAT';
  const rawVal = Number(
    row['value'] ?? row['discount_value'] ?? row['fixed_paise'] ?? row['percent'] ?? 0,
  );

  return {
    id: String(row['id'] ?? ''),
    code: String(row['code'] ?? ''),
    discountType: isFlat ? 'FLAT' : 'PERCENTAGE',
    discountValue: isFlat ? rawVal : Math.round(rawVal / 100),
    minOrderPaise: Number(row['min_order_paise'] ?? 0),
    maxDiscountPaise: Number(row['max_discount_paise'] ?? 0),
    isActive: Boolean(row['is_active']),
    usedCount: Number(row['redemption_count'] ?? row['used_count'] ?? 0),
  };
}

export function mapApiDiningSection(row: Record<string, unknown>): DiningSection {
  return {
    id: String(row['id'] ?? ''),
    outletId: String(row['outlet_id'] ?? row['outletId'] ?? ''),
    name: String(row['name'] ?? '').trim(),
    sortOrder: Number(row['sort_order'] ?? row['sortOrder'] ?? 0),
    tableCount: Number(row['table_count'] ?? row['tableCount'] ?? 0),
  };
}
