export type CartPayActionResult =
  | { kind: 'BUSY' }
  | { kind: 'REQUIRE_TABLE'; message: string }
  | { kind: 'SUBMIT'; checkoutTableNumber?: string };

/**
 * Resolves what tapping the primary Pay / Send-to-Kitchen button in CartDrawer
 * should do, so missing-table clicks prompt & focus the table input instead of
 * silently failing on an HTML-disabled button, and matched inline digits are
 * forwarded directly to `onPlaceOrder`.
 */
export function resolveCartPayAction(params: {
  isPlacingOrder: boolean;
  tableRequired: boolean;
  matchedTableNumber?: string | null;
  validationError?: string | null;
}): CartPayActionResult {
  const { isPlacingOrder, tableRequired, matchedTableNumber, validationError } = params;

  if (isPlacingOrder) {
    return { kind: 'BUSY' };
  }

  const normalizedTable = matchedTableNumber?.trim() || undefined;
  if (tableRequired && !normalizedTable) {
    return {
      kind: 'REQUIRE_TABLE',
      message:
        validationError?.trim() ||
        '🪑 Please enter your table number above (e.g. 4) to continue to payment.',
    };
  }

  return {
    kind: 'SUBMIT',
    checkoutTableNumber: normalizedTable,
  };
}
