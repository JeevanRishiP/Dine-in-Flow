/**
 * Pure Pricing Engine
 *
 * Computes the full order quote server-side. No floating point; all values in paise.
 * Coupon / loyalty hooks are interfaces — implemented in Phase 7.
 *
 * Key invariants (verifiable via property tests):
 *  - total = subtotal + tax - discount + tip  (never negative)
 *  - tax is rounded to nearest paise using banker's rounding
 *  - a rounding_adjustment line makes the sum exact
 *  - caps (item qty, line count) are enforced
 *
 * Reference: ARCH §8, AGENTS §2 rule 1+2
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ComboComponentConfigInput {
  component_item_id: string;
  name: string;
  full_price_paise: number;
  allow_half_portion: boolean;
  half_price_paise: number | null;
  default_quantity: number;
  is_removable: boolean;
  allow_extra_quantity: boolean;
  allow_size_change: boolean;
}

export interface ComboPlateSelectionInput {
  portion: 'FULL' | 'HALF';
  modifiers: Array<{ modifier_id: string; name: string; price_paise: number }>;
  notes?: string | null;
  diner_profile_id?: string | null;
  diner_label?: string | null;
  target_table_id?: string | null;
}

export interface ComboComponentSelectionInput {
  component_item_id: string;
  quantity: number;
  target_table_id?: string | null;
  plates: ComboPlateSelectionInput[];
}

export interface DecomposedComboItemRowSpec {
  menu_item_id: string;
  combo_component_item_id: string;
  parent_combo_item_id: string;
  combo_name: string;
  name_snapshot: string;
  portion: 'FULL' | 'HALF';
  quantity: number;
  unit_price_paise: number;
  line_total_paise: number;
  modifiers: Array<{ modifier_id: string; name: string; price_paise: number }>;
  notes: string | null;
  target_table_id: string | null;
  diner_profile_id: string | null;
  diner_label: string | null;
}

export interface ComboPricingBreakdown {
  unit_price_paise: number;
  base_combo_price_paise: number;
  size_adjustment_paise: number;
  removed_adjustment_paise: number;
  extra_items_paise: number;
  component_modifiers_paise: number;
  combo_modifiers_paise: number;
}

export interface PriceLineInput {
  menu_item_id: string;
  name_snapshot: string;
  unit_price_paise: number; // server-derived, not client-trusted
  quantity: number;
  modifiers: Array<{
    modifier_id: string;
    name: string;
    price_paise: number;
  }>;
  notes?: string | null;
  combo_fingerprint_parts?: Array<{ id: string; q: number; u: number }>;
  /** Explicit item-level GST rate override in bps (e.g. 500 = 5%, 1800 = 18%). */
  item_gst_rate_bps?: number | null;
  /** Category-level GST rate fallback in bps when item override is null. */
  category_gst_rate_bps?: number | null;
}

export interface IndianGstConfigInput {
  gstRegime: string;
  gstMode: string;
  defaultGstRateBps: number;
}

export interface IndianGstSlabBreakdown {
  rate_bps: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  tax_paise: number;
  gross_paise: number;
}

export interface IndianGstBreakdownResult {
  gst_regime: string;
  gst_mode: string;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  tax_paise: number;
  gross_after_discount_paise: number;
  slabs: IndianGstSlabBreakdown[];
}

export interface TaxConfig {
  /** 'EXCLUSIVE' = tax added on top; 'INCLUSIVE' = already embedded in price_paise */
  mode: 'EXCLUSIVE' | 'INCLUSIVE';
  /** Total GST rate in basis points, e.g. 500 = 5%, 1800 = 18% */
  rate_bps: number;
  /** HSN-derived split: e.g. [{label:'CGST', share_bps: 250}, {label:'SGST', share_bps: 250}] */
  components: Array<{ label: string; share_bps: number }>;
}

export interface DiscountHookResult {
  /** Discount amount in paise (≥ 0) */
  discount_paise: number;
  /** Human-readable description (e.g. "DINE20 — 20% off") */
  description: string;
  /** Reference to coupon/loyalty record */
  ref_type: 'COUPON' | 'LOYALTY_CREDIT' | 'MANUAL' | 'NONE';
  ref_id?: string;
}

export interface QuoteLine {
  menu_item_id: string;
  name_snapshot: string;
  unit_price_paise: number;
  quantity: number;
  line_total_paise: number;
  modifiers: Array<{ modifier_id: string; name: string; price_paise: number }>;
  notes?: string | null;
  combo_fingerprint_parts?: Array<{ id: string; q: number; u: number }>;
  item_gst_rate_bps?: number | null;
  category_gst_rate_bps?: number | null;
}

export interface TaxLine {
  label: string;
  rate_bps: number;
  amount_paise: number;
}

export interface OrderQuote {
  lines: QuoteLine[];
  subtotal_paise: number;
  tax_lines: TaxLine[];
  tax_paise: number;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  gst_mode: string;
  gst_regime: string;
  discount_paise: number;
  discount_description: string | null;
  tip_paise: number;
  rounding_adjustment_paise: number; // may be -1, 0, or +1 to make integer sums exact
  total_paise: number;
  currency: string;
  /** Opaque hash of (item_ids + prices + qty + modifiers) for PRICE_CHANGED detection */
  price_fingerprint: string;
}

// ─── Caps ─────────────────────────────────────────────────────────────────────

export const MAX_LINE_COUNT = 50;
export const MAX_QTY_PER_LINE = 50;
export const MAX_TIP_PAISE = 100_000_00; // ₹1,00,000 — sanity cap

export class PricingValidationError extends Error {
  constructor(
    public readonly code: 'ORDER_LIMIT_EXCEEDED' | 'VALIDATION_ERROR' | 'CART_EMPTY',
    message: string,
  ) {
    super(message);
    this.name = 'PricingValidationError';
  }
}

// ─── Rounding ─────────────────────────────────────────────────────────────────

/**
 * Banker's rounding (round-half-to-even) to avoid systematic bias.
 * Input: rational amount in paise (may be fractional).
 */
export function bankersRound(n: number): number {
  const floor = Math.floor(n);
  const frac = n - floor;
  if (Math.abs(frac - 0.5) > 1e-9) return Math.round(n);
  // Exactly 0.5 — round to even
  return floor % 2 === 0 ? floor : floor + 1;
}

// ─── Tax computation ──────────────────────────────────────────────────────────

export interface IndianGstLineInput {
  line_total_paise: number;
  item_gst_rate_bps?: number | null;
  category_gst_rate_bps?: number | null;
}

export function resolveEffectiveGstRateBps(
  line: Pick<IndianGstLineInput, 'item_gst_rate_bps' | 'category_gst_rate_bps'>,
  defaultGstRateBps: number,
): number {
  const raw =
    line.item_gst_rate_bps !== undefined && line.item_gst_rate_bps !== null
      ? Number(line.item_gst_rate_bps)
      : line.category_gst_rate_bps !== undefined && line.category_gst_rate_bps !== null
        ? Number(line.category_gst_rate_bps)
        : Number(defaultGstRateBps);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.min(2800, Math.round(raw));
}

export function computeIndianGstBreakdown(params: {
  lines: IndianGstLineInput[];
  discountPaise?: number;
  config: IndianGstConfigInput;
}): IndianGstBreakdownResult {
  const gstRegime = (params.config.gstRegime || 'REGULAR').toUpperCase();
  const gstMode = (params.config.gstMode || 'EXCLUSIVE').toUpperCase();
  const defaultRateBps = Number.isFinite(params.config.defaultGstRateBps)
    ? Math.max(0, Math.min(2800, Math.round(params.config.defaultGstRateBps)))
    : 500;

  const lineBases = params.lines.map((l) => Math.max(0, Math.round(Number(l.line_total_paise || 0))));
  const grossSubtotalPaise = lineBases.reduce((sum, v) => sum + v, 0);
  const effectiveDiscount = Math.min(
    Math.max(0, Math.round(Number(params.discountPaise || 0))),
    grossSubtotalPaise,
  );

  // Allocate cart discount proportionally in integer paise; assign rounding remainder to largest line.
  const lineDiscounts = lineBases.map(() => 0);
  if (effectiveDiscount > 0 && grossSubtotalPaise > 0 && lineBases.length > 0) {
    let allocatedSum = 0;
    let maxIdx = 0;
    for (let i = 0; i < lineBases.length; i++) {
      if (lineBases[i]! > lineBases[maxIdx]!) maxIdx = i;
      const alloc = Math.floor((effectiveDiscount * lineBases[i]!) / grossSubtotalPaise);
      lineDiscounts[i] = alloc;
      allocatedSum += alloc;
    }
    lineDiscounts[maxIdx] = (lineDiscounts[maxIdx] ?? 0) + (effectiveDiscount - allocatedSum);
  }

  // Group net line amounts by resolved GST slab; COMPOSITION / UNREGISTERED legally charge 0 tax.
  const isTaxExemptRegime = gstRegime === 'COMPOSITION' || gstRegime === 'UNREGISTERED';
  const slabTotals = new Map<number, number>();
  for (let i = 0; i < params.lines.length; i++) {
    const netAmountPaise = Math.max(0, lineBases[i]! - (lineDiscounts[i] ?? 0));
    const rateBps = isTaxExemptRegime
      ? 0
      : resolveEffectiveGstRateBps(params.lines[i]!, defaultRateBps);
    slabTotals.set(rateBps, (slabTotals.get(rateBps) ?? 0) + netAmountPaise);
  }

  const slabs: IndianGstSlabBreakdown[] = [];
  let totalTaxablePaise = 0;
  let totalCgstPaise = 0;
  let totalSgstPaise = 0;
  let totalTaxPaise = 0;
  let totalGrossPaise = 0;

  const sortedRates = Array.from(slabTotals.keys()).sort((a, b) => a - b);
  for (const rateBps of sortedRates) {
    const amountPaise = slabTotals.get(rateBps) ?? 0;
    let taxablePaise = amountPaise;
    let taxPaise = 0;
    let grossPaise = amountPaise;

    if (!isTaxExemptRegime && rateBps > 0 && amountPaise > 0) {
      if (gstMode === 'INCLUSIVE') {
        taxablePaise = Math.round((amountPaise * 10000) / (10000 + rateBps));
        taxPaise = amountPaise - taxablePaise;
        grossPaise = amountPaise;
      } else {
        taxablePaise = amountPaise;
        taxPaise = Math.round((taxablePaise * rateBps) / 10000);
        grossPaise = taxablePaise + taxPaise;
      }
    }

    const cgstPaise = Math.floor(taxPaise / 2);
    const sgstPaise = taxPaise - cgstPaise;

    slabs.push({
      rate_bps: rateBps,
      taxable_paise: taxablePaise,
      cgst_paise: cgstPaise,
      sgst_paise: sgstPaise,
      tax_paise: taxPaise,
      gross_paise: grossPaise,
    });

    totalTaxablePaise += taxablePaise;
    totalCgstPaise += cgstPaise;
    totalSgstPaise += sgstPaise;
    totalTaxPaise += taxPaise;
    totalGrossPaise += grossPaise;
  }

  return {
    gst_regime: gstRegime,
    gst_mode: gstMode,
    taxable_paise: totalTaxablePaise,
    cgst_paise: totalCgstPaise,
    sgst_paise: totalSgstPaise,
    tax_paise: totalTaxPaise,
    gross_after_discount_paise: totalGrossPaise,
    slabs,
  };
}

export function computeTax(subtotalPaise: number, config: TaxConfig): {
  taxLines: TaxLine[];
  totalTaxPaise: number;
} {
  const base =
    config.mode === 'INCLUSIVE'
      ? subtotalPaise - bankersRound((subtotalPaise * config.rate_bps) / (10_000 + config.rate_bps))
      : subtotalPaise;

  const rawTotal = (base * config.rate_bps) / 10_000;
  const totalTaxPaise = bankersRound(rawTotal);

  let allocated = 0;
  const taxLines: TaxLine[] = config.components.map((c, idx) => {
    const isLast = idx === config.components.length - 1;
    const share = isLast
      ? totalTaxPaise - allocated
      : bankersRound((base * c.share_bps) / 10_000);
    allocated += share;
    return { label: c.label, rate_bps: c.share_bps, amount_paise: share };
  });

  return { taxLines, totalTaxPaise };
}

// ─── Fingerprint ──────────────────────────────────────────────────────────────

/**
 * Deterministic fingerprint for PRICE_CHANGED detection.
 * If the quote fingerprint sent by the client != server's freshly-computed one,
 * return HTTP 409 with the new quote so the customer can confirm.
 *
 * Uses a stable JSON stringify (sorted keys).
 */
export function computePriceFingerprint(lines: QuoteLine[]): string {
  const canonical = lines.map((l) => ({
    id: l.menu_item_id,
    u: l.unit_price_paise,
    q: l.quantity,
    m: l.modifiers.map((m) => ({ id: m.modifier_id, p: m.price_paise })),
    ...(l.combo_fingerprint_parts ? { c: l.combo_fingerprint_parts } : {}),
  }));
  // Simple 64-bit–style FNV hash stringified for portability (no crypto overhead needed)
  const str = JSON.stringify(canonical);
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    // eslint-disable-next-line no-bitwise
    h = Math.imul(h ^ str.charCodeAt(i), 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// ─── Composed Combo Pricing (Integer Paise) ──────────────────────────────────

/**
 * Computes the server-side unit price (in integer paise) of a composed combo
 * when the customer modifies component sizes, adds customizations, adds extra
 * quantities, or removes removable items.
 *
 * Preserves existing DineFlow combo rules:
 *  - Base combo bundle price already reflects `comboDiscountBps` (default 1000 = 10% off).
 *  - Downgrading an included plate from FULL -> HALF removes the combo discount on
 *    that plate (so its contribution becomes a-la-carte half price `H`, delta = `H - F_combo`).
 *  - Removing a removable included unit deducts its combo-discounted value `F_combo`.
 *  - Adding extra units beyond `default_quantity` charges full a-la-carte (`F` or `H`).
 *  - Component modifiers & top-level combo modifiers are added at full integer `price_paise`.
 */
export function computeComboUnitPricePaise(opts: {
  baseComboPricePaise: number;
  comboDiscountBps: number;
  components: ComboComponentConfigInput[];
  selections: ComboComponentSelectionInput[];
  comboModifiersPaise?: number;
}): ComboPricingBreakdown {
  const {
    baseComboPricePaise,
    comboDiscountBps,
    components,
    selections,
    comboModifiersPaise = 0,
  } = opts;

  if (!Number.isInteger(baseComboPricePaise) || baseComboPricePaise <= 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Combo base price must be a positive integer (paise).');
  }
  if (!Number.isInteger(comboDiscountBps) || comboDiscountBps < 0 || comboDiscountBps > 10_000) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Invalid combo discount bps.');
  }
  if (!Number.isInteger(comboModifiersPaise) || comboModifiersPaise < 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Invalid combo modifiers total.');
  }

  const configMap = new Map(components.map((c) => [c.component_item_id, c]));
  const selectionMap = new Map<string, ComboComponentSelectionInput>();
  for (const sel of selections) {
    if (!configMap.has(sel.component_item_id)) {
      throw new PricingValidationError(
        'VALIDATION_ERROR',
        `Component item ${sel.component_item_id} does not belong to this combo.`,
      );
    }
    if (selectionMap.has(sel.component_item_id)) {
      throw new PricingValidationError(
        'VALIDATION_ERROR',
        `Duplicate selection for component item ${sel.component_item_id}.`,
      );
    }
    if (!Number.isInteger(sel.quantity) || sel.quantity < 0 || sel.quantity > MAX_QTY_PER_LINE) {
      throw new PricingValidationError(
        'VALIDATION_ERROR',
        `Invalid component quantity ${sel.quantity} for ${sel.component_item_id}.`,
      );
    }
    selectionMap.set(sel.component_item_id, sel);
  }

  let sizeAdjustmentPaise = 0;
  let removedAdjustmentPaise = 0;
  let extraItemsPaise = 0;
  let componentModifiersPaise = 0;
  let totalSelectedUnits = 0;

  for (const comp of components) {
    const sel = selectionMap.get(comp.component_item_id);
    const chosenQty = sel ? sel.quantity : comp.default_quantity;
    totalSelectedUnits += chosenQty;

    if (chosenQty < comp.default_quantity && !comp.is_removable) {
      throw new PricingValidationError(
        'VALIDATION_ERROR',
        `'${comp.name}' cannot be removed from this combo.`,
      );
    }
    if (chosenQty > comp.default_quantity && !comp.allow_extra_quantity) {
      throw new PricingValidationError(
        'VALIDATION_ERROR',
        `Extra quantity is not allowed for '${comp.name}' in this combo.`,
      );
    }

    const F = comp.full_price_paise;
    const F_combo = bankersRound((F * (10_000 - comboDiscountBps)) / 10_000);
    const H = comp.half_price_paise ?? Math.round((F * 0.62) / 1000) * 1000;

    if (chosenQty < comp.default_quantity) {
      const removedUnits = comp.default_quantity - chosenQty;
      removedAdjustmentPaise -= removedUnits * F_combo;
    }

    const plates: ComboPlateSelectionInput[] = sel
      ? sel.plates
      : Array.from({ length: chosenQty }, () => ({ portion: 'FULL' as const, modifiers: [] }));

    if (sel && plates.length !== chosenQty) {
      throw new PricingValidationError(
        'VALIDATION_ERROR',
        `Plate details count (${plates.length}) must match quantity (${chosenQty}) for '${comp.name}'.`,
      );
    }

    for (let idx = 0; idx < chosenQty; idx++) {
      const plate = plates[idx]!;
      if (plate.portion === 'HALF') {
        if (!comp.allow_size_change || !comp.allow_half_portion) {
          throw new PricingValidationError(
            'VALIDATION_ERROR',
            `Size change to half plate is not allowed for '${comp.name}'.`,
          );
        }
      }

      const isIncludedUnit = idx < comp.default_quantity;
      if (isIncludedUnit) {
        if (plate.portion === 'HALF') {
          // Rule 5: No combo discount on downgraded plate (actual contribution = H instead of F_combo)
          sizeAdjustmentPaise += H - F_combo;
        }
      } else {
        // Extra items beyond includedQty are charged at full a-la-carte price
        extraItemsPaise += plate.portion === 'HALF' ? H : F;
      }

      for (const mod of plate.modifiers) {
        if (!Number.isInteger(mod.price_paise) || mod.price_paise < 0) {
          throw new PricingValidationError('VALIDATION_ERROR', `Invalid modifier price for '${mod.name}'.`);
        }
        componentModifiersPaise += mod.price_paise;
      }
    }
  }

  if (components.length > 0 && totalSelectedUnits <= 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Combo must contain at least one selected item.');
  }

  const unitPricePaise =
    baseComboPricePaise +
    sizeAdjustmentPaise +
    removedAdjustmentPaise +
    extraItemsPaise +
    componentModifiersPaise +
    comboModifiersPaise;

  if (unitPricePaise <= 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Computed combo price must remain positive.');
  }

  return {
    unit_price_paise: unitPricePaise,
    base_combo_price_paise: baseComboPricePaise,
    size_adjustment_paise: sizeAdjustmentPaise,
    removed_adjustment_paise: removedAdjustmentPaise,
    extra_items_paise: extraItemsPaise,
    component_modifiers_paise: componentModifiersPaise,
    combo_modifiers_paise: comboModifiersPaise,
  };
}

export interface PaiseAllocationBucketInput<T = unknown> {
  quantity: number;
  weight_paise: number;
  payload: T;
}

export interface AllocatedPaiseBucket<T = unknown> {
  quantity: number;
  unit_price_paise: number;
  line_total_paise: number;
  payload: T;
}

/**
 * Exact integer-paise proportional allocation across variable-quantity rows using BigInt math.
 * Invariants guaranteed for all positive integer inputs:
 *  - unit_price_paise * quantity === line_total_paise (every output row)
 *  - SUM(line_total_paise) === totalTargetPaise
 */
export function allocatePaiseBucketsExact<T>(
  totalTargetPaise: number,
  buckets: PaiseAllocationBucketInput<T>[],
): AllocatedPaiseBucket<T>[] {
  if (!Number.isInteger(totalTargetPaise) || totalTargetPaise < 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Target paise total must be a non-negative integer.');
  }
  if (buckets.length === 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Cannot allocate paise across zero buckets.');
  }

  const sanitized = buckets.map((b) => {
    if (!Number.isInteger(b.quantity) || b.quantity <= 0) {
      throw new PricingValidationError('VALIDATION_ERROR', 'Bucket quantity must be a positive integer.');
    }
    const safeWeight = Number.isInteger(b.weight_paise) && b.weight_paise > 0 ? b.weight_paise : 1;
    return {
      quantity: b.quantity,
      weightPaise: BigInt(safeWeight),
      payload: b.payload,
    };
  });

  const totalWeight = sanitized.reduce((acc, b) => acc + b.weightPaise, 0n);
  const targetBig = BigInt(totalTargetPaise);

  const states = sanitized.map((b, idx) => {
    const qtyBig = BigInt(b.quantity);
    const denom = totalWeight * qtyBig;
    const num = targetBig * b.weightPaise;
    const unitBase = Number(num / denom);
    const unitRemScaled = Number(((num % denom) * 1_000_000n) / denom);
    return {
      idx,
      quantity: b.quantity,
      unitPricePaise: unitBase,
      unitRemScaled,
      payload: b.payload,
    };
  });

  let distributed = states.reduce((acc, s) => acc + s.unitPricePaise * s.quantity, 0);
  let remaining = totalTargetPaise - distributed;

  const ranked = [...states].sort((a, b) => b.unitRemScaled - a.unitRemScaled || a.idx - b.idx);
  const out = states.map((s) => ({
    quantity: s.quantity,
    unit_price_paise: s.unitPricePaise,
    line_total_paise: s.unitPricePaise * s.quantity,
    payload: s.payload,
  }));

  // First pass: bump whole buckets whose quantity fits cleanly inside remaining paise
  for (const candidate of ranked) {
    if (remaining <= 0) break;
    if (candidate.quantity <= remaining) {
      const targetRow = out[candidate.idx]!;
      targetRow.unit_price_paise += 1;
      targetRow.line_total_paise = targetRow.unit_price_paise * targetRow.quantity;
      remaining -= candidate.quantity;
    }
  }

  // Second pass (rare case where remaining < every candidate.quantity, e.g. 2x + 2x with rem=1):
  // split one highest-remainder bucket cleanly so unit_price_paise * quantity === line_total_paise stays exact.
  if (remaining > 0) {
    const splitCandidate = ranked.find((c) => c.quantity > remaining);
    if (splitCandidate) {
      const row = out[splitCandidate.idx]!;
      const highQty = remaining;
      const lowQty = row.quantity - remaining;
      const baseUnit = row.unit_price_paise;
      out.splice(
        splitCandidate.idx,
        1,
        {
          quantity: highQty,
          unit_price_paise: baseUnit + 1,
          line_total_paise: (baseUnit + 1) * highQty,
          payload: row.payload,
        },
        {
          quantity: lowQty,
          unit_price_paise: baseUnit,
          line_total_paise: baseUnit * lowQty,
          payload: row.payload,
        },
      );
      remaining = 0;
    }
  }

  distributed = out.reduce((acc, r) => acc + r.line_total_paise, 0);
  if (distributed !== totalTargetPaise) {
    throw new PricingValidationError(
      'VALIDATION_ERROR',
      `Combo paise allocation invariant mismatch (${distributed} !== ${totalTargetPaise}).`,
    );
  }

  return out;
}

/**
 * Expands a validated combo order line into individual component order_items specs,
 * preserving component portion sizes (FULL/HALF), per-component modifiers/notes/table targets,
 * and exact integer-paise subtotal equality.
 */
export function decomposeComboLineIntoOrderItems(opts: {
  parentComboItemId: string;
  comboName: string;
  comboQuantity: number;
  comboUnitPricePaise: number;
  comboDiscountBps: number;
  components: ComboComponentConfigInput[];
  selections: ComboComponentSelectionInput[];
  comboTopModifiers?: Array<{ modifier_id: string; name: string; price_paise: number }>;
  fallbackTargetTableId?: string | null;
  fallbackNotes?: string | null;
}): DecomposedComboItemRowSpec[] {
  const {
    parentComboItemId,
    comboName,
    comboQuantity,
    comboUnitPricePaise,
    comboDiscountBps,
    components,
    selections,
    comboTopModifiers = [],
    fallbackTargetTableId = null,
    fallbackNotes = null,
  } = opts;

  if (!Number.isInteger(comboQuantity) || comboQuantity <= 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Combo quantity must be a positive integer.');
  }

  const selMap = new Map(selections.map((s) => [s.component_item_id, s]));
  const buckets = new Map<
    string,
    {
      component_item_id: string;
      comp_name: string;
      portion: 'FULL' | 'HALF';
      modifiers: Array<{ modifier_id: string; name: string; price_paise: number }>;
      notes: string | null;
      target_table_id: string | null;
      diner_profile_id: string | null;
      diner_label: string | null;
      quantity: number;
      weight_paise: number;
    }
  >();

  for (const comp of components) {
    const sel = selMap.get(comp.component_item_id);
    const chosenQty = sel ? sel.quantity : comp.default_quantity;
    if (chosenQty <= 0) continue;

    const F = comp.full_price_paise;
    const F_combo = bankersRound((F * (10_000 - comboDiscountBps)) / 10_000);
    const H = comp.half_price_paise ?? Math.round((F * 0.62) / 1000) * 1000;

    const plates: ComboPlateSelectionInput[] = sel
      ? sel.plates
      : Array.from({ length: chosenQty }, () => ({ portion: 'FULL' as const, modifiers: [] }));

    for (let idx = 0; idx < chosenQty; idx++) {
      const plate = plates[idx]!;
      const isIncludedUnit = idx < comp.default_quantity;
      const baseUnitWeight = isIncludedUnit
        ? plate.portion === 'HALF'
          ? H
          : F_combo
        : plate.portion === 'HALF'
        ? H
        : F;
      const modsWeight = plate.modifiers.reduce((s, m) => s + m.price_paise, 0);
      const unitWeightPerBox = Math.max(1, baseUnitWeight + modsWeight);
      const resolvedTableId = plate.target_table_id ?? sel?.target_table_id ?? fallbackTargetTableId ?? null;
      const sortedMods = [...plate.modifiers].sort((a, b) => a.modifier_id.localeCompare(b.modifier_id));
      const trimmedPlateNotes = plate.notes?.trim() || null;

      const key = JSON.stringify([
        comp.component_item_id,
        plate.portion,
        sortedMods.map((m) => m.modifier_id),
        trimmedPlateNotes,
        resolvedTableId,
        plate.diner_profile_id ?? null,
        plate.diner_label ?? null,
      ]);

      const existing = buckets.get(key);
      if (existing) {
        existing.quantity += comboQuantity;
        existing.weight_paise += unitWeightPerBox * comboQuantity;
      } else {
        buckets.set(key, {
          component_item_id: comp.component_item_id,
          comp_name: comp.name,
          portion: plate.portion,
          modifiers: sortedMods,
          notes: trimmedPlateNotes,
          target_table_id: resolvedTableId,
          diner_profile_id: plate.diner_profile_id ?? null,
          diner_label: plate.diner_label ?? null,
          quantity: comboQuantity,
          weight_paise: unitWeightPerBox * comboQuantity,
        });
      }
    }
  }

  const bucketList = Array.from(buckets.values());
  if (bucketList.length === 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Combo must contain at least one selected item.');
  }

  // Attach any top-level combo modifiers/notes cleanly onto the first component item row
  if (comboTopModifiers.length > 0 && bucketList[0]) {
    bucketList[0].modifiers = [...bucketList[0].modifiers, ...comboTopModifiers];
    bucketList[0].weight_paise +=
      comboTopModifiers.reduce((s, m) => s + m.price_paise, 0) * comboQuantity;
  }

  const allocated = allocatePaiseBucketsExact(
    comboUnitPricePaise * comboQuantity,
    bucketList.map((b) => ({
      quantity: b.quantity,
      weight_paise: b.weight_paise,
      payload: b,
    })),
  );

  return allocated.map((row, idx) => {
    const b = row.payload;
    const isHalf = b.portion === 'HALF';
    const nameSnapshot = isHalf ? `${b.comp_name} (Half)` : b.comp_name;
    const extraFallbackNote =
      idx === 0 && fallbackNotes && !fallbackNotes.includes('||') ? fallbackNotes.trim() : '';
    const composedNote = [b.notes ? b.notes.trim() : '', extraFallbackNote]
      .filter(Boolean)
      .join(' · ');

    return {
      menu_item_id: b.component_item_id,
      combo_component_item_id: b.component_item_id,
      parent_combo_item_id: parentComboItemId,
      combo_name: comboName,
      name_snapshot: nameSnapshot,
      portion: b.portion,
      quantity: row.quantity,
      unit_price_paise: row.unit_price_paise,
      line_total_paise: row.line_total_paise,
      modifiers: b.modifiers,
      notes: composedNote || null,
      target_table_id: b.target_table_id,
      diner_profile_id: b.diner_profile_id,
      diner_label: b.diner_label,
    };
  });
}

// ─── Main engine ──────────────────────────────────────────────────────────────

export interface ComputeQuoteOptions {
  lines: PriceLineInput[];
  taxConfig: TaxConfig;
  /** Optional outlet-specific Indian GST configuration from outlets table. */
  indianGstConfig?: IndianGstConfigInput;
  /** Phase 7 hook: pass NoopDiscount until loyalty/coupons are implemented */
  discountHook?: DiscountHookResult;
  /** Tip in paise; must be ≥ 0 */
  tipPaise?: number;
  currency?: string;
}

export function computeQuote(opts: ComputeQuoteOptions): OrderQuote {
  const { lines, taxConfig, indianGstConfig, discountHook, tipPaise = 0, currency = 'INR' } = opts;

  // ── 1. Validate caps ────────────────────────────────────────────────────────
  if (lines.length === 0) throw new PricingValidationError('CART_EMPTY', 'Order must have at least one item.');
  if (lines.length > MAX_LINE_COUNT) {
    throw new PricingValidationError('ORDER_LIMIT_EXCEEDED', `Order exceeds the maximum of ${MAX_LINE_COUNT} lines.`);
  }
  for (const l of lines) {
    if (l.quantity <= 0 || !Number.isInteger(l.quantity)) {
      throw new PricingValidationError('VALIDATION_ERROR', `Invalid quantity ${l.quantity} for item ${l.menu_item_id}.`);
    }
    if (l.quantity > MAX_QTY_PER_LINE) {
      throw new PricingValidationError('ORDER_LIMIT_EXCEEDED', `Quantity ${l.quantity} exceeds max ${MAX_QTY_PER_LINE} for item ${l.menu_item_id}.`);
    }
    if (!Number.isInteger(l.unit_price_paise) || l.unit_price_paise < 0) {
      throw new PricingValidationError('VALIDATION_ERROR', `Invalid price ${l.unit_price_paise} for item ${l.menu_item_id}.`);
    }
  }
  if (!Number.isInteger(tipPaise) || tipPaise < 0) {
    throw new PricingValidationError('VALIDATION_ERROR', `Tip must be a non-negative integer (paise). Got: ${tipPaise}`);
  }
  if (tipPaise > MAX_TIP_PAISE) {
    throw new PricingValidationError('ORDER_LIMIT_EXCEEDED', `Tip exceeds maximum allowed value.`);
  }

  // ── 2. Build quote lines ────────────────────────────────────────────────────
  const quoteLines: QuoteLine[] = lines.map((l) => ({
    menu_item_id: l.menu_item_id,
    name_snapshot: l.name_snapshot,
    unit_price_paise: l.unit_price_paise,
    quantity: l.quantity,
    line_total_paise: l.unit_price_paise * l.quantity,
    modifiers: l.modifiers,
    notes: l.notes,
    ...(l.combo_fingerprint_parts ? { combo_fingerprint_parts: l.combo_fingerprint_parts } : {}),
  }));

  // ── 3. Subtotal & discount ──────────────────────────────────────────────────
  const subtotalPaise = quoteLines.reduce((s, l) => s + l.line_total_paise, 0);
  const discountPaise = discountHook?.discount_paise ?? 0;
  const discountDescription = discountHook?.description ?? null;

  // ── 4. Tax (Indian GST engine when configured; legacy TaxConfig fallback) ───
  let taxLines: TaxLine[];
  let totalTaxPaise: number;
  let taxablePaise: number;
  let cgstPaise: number;
  let sgstPaise: number;
  let gstMode: string;
  let gstRegime: string;

  if (indianGstConfig) {
    const breakdown = computeIndianGstBreakdown({
      lines: lines.map((l) => ({
        line_total_paise: l.unit_price_paise * l.quantity,
        item_gst_rate_bps: l.item_gst_rate_bps,
        category_gst_rate_bps: l.category_gst_rate_bps,
      })),
      discountPaise,
      config: indianGstConfig,
    });
    totalTaxPaise = breakdown.tax_paise;
    taxablePaise = breakdown.taxable_paise;
    cgstPaise = breakdown.cgst_paise;
    sgstPaise = breakdown.sgst_paise;
    gstMode = breakdown.gst_mode;
    gstRegime = breakdown.gst_regime;
    taxLines = [];
    for (const slab of breakdown.slabs) {
      if (slab.rate_bps > 0 && slab.tax_paise > 0) {
        const cgstBps = Math.floor(slab.rate_bps / 2);
        const sgstBps = slab.rate_bps - cgstBps;
        taxLines.push({ label: 'CGST', rate_bps: cgstBps, amount_paise: slab.cgst_paise });
        taxLines.push({ label: 'SGST', rate_bps: sgstBps, amount_paise: slab.sgst_paise });
      }
    }
  } else {
    const legacyTax = computeTax(subtotalPaise, taxConfig);
    taxLines = legacyTax.taxLines;
    totalTaxPaise = legacyTax.totalTaxPaise;
    taxablePaise =
      taxConfig.mode === 'INCLUSIVE' ? Math.max(0, subtotalPaise - totalTaxPaise) : subtotalPaise;
    cgstPaise = Math.floor(totalTaxPaise / 2);
    sgstPaise = totalTaxPaise - cgstPaise;
    gstMode = taxConfig.mode;
    gstRegime = 'REGULAR';
  }

  // ── 5. Total ────────────────────────────────────────────────────────────────
  // In INCLUSIVE or tax-exempt modes, tax is never added on top of subtotalPaise.
  const preTipTax =
    gstMode === 'INCLUSIVE' || gstRegime === 'COMPOSITION' || gstRegime === 'UNREGISTERED'
      ? 0
      : totalTaxPaise;
  const rawTotal = subtotalPaise + preTipTax - discountPaise + tipPaise;
  if (rawTotal < 0) {
    throw new PricingValidationError('VALIDATION_ERROR', 'Total cannot be negative after discount.');
  }
  const totalPaise = Math.max(0, rawTotal);

  // ── 6. Rounding adjustment (make sum exact) ─────────────────────────────────
  const computedSum = subtotalPaise + preTipTax - discountPaise + tipPaise;
  const roundingAdjustmentPaise = totalPaise - computedSum; // will be 0 for integer inputs

  // ── 7. Fingerprint ──────────────────────────────────────────────────────────
  const priceFingerprint = computePriceFingerprint(quoteLines);

  return {
    lines: quoteLines,
    subtotal_paise: subtotalPaise,
    tax_lines: taxLines,
    tax_paise: totalTaxPaise,
    taxable_paise: taxablePaise,
    cgst_paise: cgstPaise,
    sgst_paise: sgstPaise,
    gst_mode: gstMode,
    gst_regime: gstRegime,
    discount_paise: discountPaise,
    discount_description: discountDescription,
    tip_paise: tipPaise,
    rounding_adjustment_paise: roundingAdjustmentPaise,
    total_paise: totalPaise,
    currency,
    price_fingerprint: priceFingerprint,
  };
}

// ─── Noop discount (Phase 4 placeholder until Phase 7) ────────────────────────

export const NOOP_DISCOUNT: DiscountHookResult = {
  discount_paise: 0,
  description: '',
  ref_type: 'NONE',
};

// ─── Default tax config (5% GST split 2.5%+2.5%) ─────────────────────────────
// Replace with per-org/outlet tax_config table in Phase 5

export const DEFAULT_GST_CONFIG: TaxConfig = {
  mode: 'EXCLUSIVE',
  rate_bps: 500, // 5%
  components: [
    { label: 'CGST', share_bps: 250 },
    { label: 'SGST', share_bps: 250 },
  ],
};
