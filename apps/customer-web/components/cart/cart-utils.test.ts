import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveCartPayAction } from './cart-utils.ts';

describe('CartDrawer payment button click resolution', () => {
  it('returns BUSY when an order submission is already in flight', () => {
    const res = resolveCartPayAction({
      isPlacingOrder: true,
      tableRequired: false,
      matchedTableNumber: null,
    });
    assert.deepEqual(res, { kind: 'BUSY' });
  });

  it('returns REQUIRE_TABLE with guidance instead of silently failing when table is unselected (--)', () => {
    const res = resolveCartPayAction({
      isPlacingOrder: false,
      tableRequired: true,
      matchedTableNumber: null,
      validationError: '',
    });
    assert.equal(res.kind, 'REQUIRE_TABLE');
    if (res.kind === 'REQUIRE_TABLE') {
      assert.match(res.message, /enter your table number/i);
    }
  });

  it('preserves live table validation error when invalid digits were entered', () => {
    const res = resolveCartPayAction({
      isPlacingOrder: false,
      tableRequired: true,
      matchedTableNumber: null,
      validationError: 'No active table found for number 999.',
    });
    assert.deepEqual(res, {
      kind: 'REQUIRE_TABLE',
      message: 'No active table found for number 999.',
    });
  });

  it('forwards inline matched table number directly to SUBMIT without requiring separate Save click', () => {
    const res = resolveCartPayAction({
      isPlacingOrder: false,
      tableRequired: true,
      matchedTableNumber: 'T04',
      validationError: '',
    });
    assert.deepEqual(res, {
      kind: 'SUBMIT',
      checkoutTableNumber: 'T04',
    });
  });

  it('submits cleanly when table is already verified or takeaway does not require table', () => {
    const res = resolveCartPayAction({
      isPlacingOrder: false,
      tableRequired: false,
      matchedTableNumber: null,
    });
    assert.deepEqual(res, {
      kind: 'SUBMIT',
      checkoutTableNumber: undefined,
    });
  });
});
