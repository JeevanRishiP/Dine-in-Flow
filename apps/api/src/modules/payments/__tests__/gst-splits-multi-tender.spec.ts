import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Reflector } from '@nestjs/core';
import {
  BillingMode,
  BillSplitStatus,
  BillSplitStrategy,
  FeatureKey,
  GstMode,
  GstRegime,
  PaymentTenderMethod,
  Permission,
} from '@dineflow/contracts';
import {
  computeIndianGstBreakdown,
  computeQuote,
  DEFAULT_GST_CONFIG,
} from '../../orders/pricing.engine.js';
import { PaymentsService } from '../payments.service.js';
import { ConsolePaymentsController } from '../payments.controller.js';
import { PERMISSION_KEY } from '../../../common/decorators/auth.decorators.js';
import { REQUIRE_FEATURE_KEY } from '../../entitlements/require-feature.decorator.js';

const { txQueryMock, poolQueryMock } = vi.hoisted(() => ({
  txQueryMock: vi.fn(),
  poolQueryMock: vi.fn(),
}));

vi.mock('../../../db/client.js', () => ({
  withTenantContextRaw: vi.fn(
    async (_orgId: string, fn: (c: { query: typeof txQueryMock }) => unknown) =>
      fn({ query: txQueryMock }),
  ),
  getPool: vi.fn(() => ({ query: poolQueryMock })),
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID_2 = '33333333-3333-4333-8333-333333333334';
const TABLE_ID = '44444444-4444-4444-8444-444444444444';
const TABLE_ID_2 = '44444444-4444-4444-8444-444444444445';
const STAFF_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORDER_1 = '66666666-6666-4666-8666-666666666661';
const ORDER_2 = '66666666-6666-4666-8666-666666666662';
const ITEM_1 = '77777777-7777-4777-8777-777777777771';
const ITEM_2 = '77777777-7777-4777-8777-777777777772';
const ITEM_3 = '77777777-7777-4777-8777-777777777773';
const SPLIT_1 = '88888888-8888-4888-8888-888888888881';
const SPLIT_2 = '88888888-8888-4888-8888-888888888882';

describe('Phase 4: Indian GST Engine, Bill Splits, Merge & Multi-Tender Counter POS', () => {
  beforeEach(() => {
    txQueryMock.mockReset();
    poolQueryMock.mockReset();
  });

  // ── 1. Indian GST Integer-Paise Math ───────────────────────────────────────

  describe('computeIndianGstBreakdown & computeQuote', () => {
    it('computes EXCLUSIVE GST with exact cgst + sgst === tax even on odd paise', () => {
      const evenRes = computeIndianGstBreakdown({
        lines: [{ line_total_paise: 10000 }],
        config: {
          gstRegime: GstRegime.REGULAR,
          gstMode: GstMode.EXCLUSIVE,
          defaultGstRateBps: 500,
        },
      });
      expect(evenRes.taxable_paise).toBe(10000);
      expect(evenRes.tax_paise).toBe(500);
      expect(evenRes.cgst_paise).toBe(250);
      expect(evenRes.sgst_paise).toBe(250);
      expect(evenRes.cgst_paise + evenRes.sgst_paise).toBe(evenRes.tax_paise);
      expect(evenRes.gross_after_discount_paise).toBe(10500);

      // Odd tax paise (101 * 500 / 10000 = 5.05 -> 5 paise -> CGST 2 + SGST 3 = 5)
      const oddRes = computeIndianGstBreakdown({
        lines: [{ line_total_paise: 101 }],
        config: {
          gstRegime: GstRegime.REGULAR,
          gstMode: GstMode.EXCLUSIVE,
          defaultGstRateBps: 500,
        },
      });
      expect(oddRes.tax_paise).toBe(5);
      expect(oddRes.cgst_paise + oddRes.sgst_paise).toBe(oddRes.tax_paise);
      expect(oddRes.gross_after_discount_paise).toBe(106);
    });

    it('computes INCLUSIVE GST extracting taxable + tax strictly to gross_paise', () => {
      // Gross = 10500 paise (₹105) at 5% inclusive -> taxable = Math.round(10500 * 10000 / 10500) = 10000, tax = 500
      const res5 = computeIndianGstBreakdown({
        lines: [{ line_total_paise: 10500 }],
        config: {
          gstRegime: GstRegime.REGULAR,
          gstMode: GstMode.INCLUSIVE,
          defaultGstRateBps: 500,
        },
      });
      expect(res5.taxable_paise).toBe(10000);
      expect(res5.tax_paise).toBe(500);
      expect(res5.cgst_paise).toBe(250);
      expect(res5.sgst_paise).toBe(250);
      expect(res5.gross_after_discount_paise).toBe(10500);

      // Gross = 23600 paise (₹236) at 18% inclusive -> taxable = 20000, tax = 3600, total = 23600
      const res18 = computeIndianGstBreakdown({
        lines: [{ line_total_paise: 23600, item_gst_rate_bps: 1800 }],
        config: {
          gstRegime: GstRegime.REGULAR,
          gstMode: GstMode.INCLUSIVE,
          defaultGstRateBps: 500,
        },
      });
      expect(res18.taxable_paise).toBe(20000);
      expect(res18.tax_paise).toBe(3600);
      expect(res18.cgst_paise + res18.sgst_paise).toBe(3600);
      expect(res18.gross_after_discount_paise).toBe(23600);
    });

    it('forces 0 GST for COMPOSITION and UNREGISTERED regimes (Bill of Supply)', () => {
      for (const regime of [GstRegime.COMPOSITION, GstRegime.UNREGISTERED]) {
        const res = computeIndianGstBreakdown({
          lines: [
            { line_total_paise: 45000, item_gst_rate_bps: 1800 },
            { line_total_paise: 20000, category_gst_rate_bps: 500 },
          ],
          config: {
            gstRegime: regime,
            gstMode: GstMode.EXCLUSIVE,
            defaultGstRateBps: 500,
          },
        });
        expect(res.tax_paise).toBe(0);
        expect(res.cgst_paise).toBe(0);
        expect(res.sgst_paise).toBe(0);
        expect(res.taxable_paise).toBe(65000);
        expect(res.gross_after_discount_paise).toBe(65000);
      }
    });

    it('handles mixed item/category overrides + proportional discount in computeQuote', () => {
      const quote = computeQuote({
        lines: [
          {
            menu_item_id: ITEM_1,
            name_snapshot: 'Dal Tadka',
            unit_price_paise: 20000,
            quantity: 1,
            modifiers: [],
            category_gst_rate_bps: 500, // 5% -> 1000 paise
          },
          {
            menu_item_id: ITEM_2,
            name_snapshot: 'Fresh Lime Soda',
            unit_price_paise: 10000,
            quantity: 1,
            modifiers: [],
            item_gst_rate_bps: 1800, // overrides category -> 1800 paise
            category_gst_rate_bps: 500,
          },
        ],
        taxConfig: DEFAULT_GST_CONFIG,
        indianGstConfig: {
          gstRegime: GstRegime.REGULAR,
          gstMode: GstMode.EXCLUSIVE,
          defaultGstRateBps: 500,
        },
        tipPaise: 500,
      });

      expect(quote.subtotal_paise).toBe(30000);
      expect(quote.taxable_paise).toBe(30000);
      expect(quote.tax_paise).toBe(2800); // 1000 + 1800
      expect(quote.cgst_paise).toBe(1400);
      expect(quote.sgst_paise).toBe(1400);
      expect(quote.total_paise).toBe(33300); // 30000 + 2800 + 500 tip
    });
  });

  // ── 2. Controller RBAC & @RequireFeature(SPLIT_MERGE_BILLING) ─────────────

  describe('ConsolePaymentsController RBAC & Feature Gates', () => {
    it('enforces Permission & FeatureKey.SPLIT_MERGE_BILLING on split/merge endpoints and Payment permissions on POS endpoints', () => {
      const reflector = new Reflector();

      const billPerms = reflector.get<string[]>(
        PERMISSION_KEY,
        ConsolePaymentsController.prototype.getSessionBill,
      );
      expect(billPerms).toContain(Permission.PAYMENT_READ);

      const splitPerms = reflector.get<string[]>(
        PERMISSION_KEY,
        ConsolePaymentsController.prototype.createSessionBillSplits,
      );
      const splitFeatures = reflector.get<FeatureKey[]>(
        REQUIRE_FEATURE_KEY,
        ConsolePaymentsController.prototype.createSessionBillSplits,
      );
      expect(splitPerms).toContain(Permission.PAYMENT_MARK_PAID);
      expect(splitFeatures).toContain(FeatureKey.SPLIT_MERGE_BILLING);

      const mergePerms = reflector.get<string[]>(
        PERMISSION_KEY,
        ConsolePaymentsController.prototype.mergeSessionBills,
      );
      const mergeFeatures = reflector.get<FeatureKey[]>(
        REQUIRE_FEATURE_KEY,
        ConsolePaymentsController.prototype.mergeSessionBills,
      );
      expect(mergePerms).toContain(Permission.PAYMENT_MARK_PAID);
      expect(mergeFeatures).toContain(FeatureKey.SPLIT_MERGE_BILLING);

      const settlePerms = reflector.get<string[]>(
        PERMISSION_KEY,
        ConsolePaymentsController.prototype.settleMultiTender,
      );
      expect(settlePerms).toContain(Permission.PAYMENT_MARK_PAID);

      const upiPerms = reflector.get<string[]>(
        PERMISSION_KEY,
        ConsolePaymentsController.prototype.generateCounterUpiQr,
      );
      expect(upiPerms).toContain(Permission.PAYMENT_MARK_PAID);
    });
  });

  // ── 3. Bill Splits (EQUAL remainder, BY_ITEMS, CUSTOM_AMOUNT, 409) ─────────

  describe('PaymentsService.createSessionBillSplits', () => {
    function setupSessionQueries(opts: {
      totalOrdersPaise?: number;
      existingSplits?: Array<{ id: string; status: string; amount_paise: number; split_index: number }>;
      items?: Array<{ id: string; order_id: string; line_total_paise: number }>;
    }) {
      const insertedSplits: Array<unknown[]> = [];
      let splitCounter = 0;

      txQueryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM table_sessions ts')) {
          return {
            rows: [
              {
                id: SESSION_ID,
                table_id: TABLE_ID,
                outlet_id: OUTLET_ID,
                status: 'OPEN',
                opened_at: new Date(),
                table_number: 'T4',
                table_label: 'Garden 4',
                floor_state: 'BILL_REQUESTED',
                outlet_name: 'Spice House',
                billing_mode: BillingMode.PAY_AT_END,
                gst_regime: GstRegime.REGULAR,
                gst_mode: GstMode.EXCLUSIVE,
                default_gst_rate_bps: 500,
                gstin: '27AAAAA0000A1Z5',
                fssai_number: '11524001000123',
                upi_vpa: 'spice@icici',
                upi_merchant_name: 'Spice House',
              },
            ],
          };
        }
        if (sql.includes('FROM orders o')) {
          const total = opts.totalOrdersPaise ?? 100000;
          return {
            rows: [
              {
                id: ORDER_1,
                order_number: 101,
                display_id: 'ORD-0101',
                status: 'SERVED',
                payment_status: 'POSTPAID_OPEN',
                payment_method: null,
                subtotal_paise: total,
                tax_paise: 0,
                taxable_paise: total,
                cgst_paise: 0,
                sgst_paise: 0,
                gst_mode: GstMode.EXCLUSIVE,
                gst_regime: GstRegime.REGULAR,
                discount_paise: 0,
                tip_paise: 0,
                total_paise: total,
                created_at: new Date(),
                paid_at: null,
              },
            ],
          };
        }
        if (sql.includes('FROM order_items oi')) {
          return {
            rows: (opts.items ?? [
              { id: ITEM_1, order_id: ORDER_1, line_total_paise: 60000 },
              { id: ITEM_2, order_id: ORDER_1, line_total_paise: 40000 },
            ]).map((it, idx) => ({
              ...it,
              menu_item_id: ITEM_1,
              name_snapshot: `Item ${idx + 1}`,
              quantity: 1,
              unit_price_paise: it.line_total_paise,
              status: 'SERVED',
              item_gst_rate_bps: null,
              category_gst_rate_bps: 500,
            })),
          };
        }
        if (sql.includes('FROM bill_splits')) {
          if (insertedSplits.length > 0) {
            return {
              rows: insertedSplits.map((p, idx) => ({
                id: `split-${idx + 1}`,
                split_index: p[3],
                label: p[4],
                strategy: p[5],
                item_ids: p[6] ?? [],
                subtotal_paise: p[7],
                discount_paise: p[8],
                cgst_paise: p[9],
                sgst_paise: p[10],
                tax_paise: p[11],
                total_paise: p[12],
                status: 'OPEN',
                paid_at: null,
                created_at: new Date(),
              })),
            };
          }
          return {
            rows: (opts.existingSplits ?? []).map((s) => ({
              ...s,
              label: `Guest ${s.split_index}`,
              strategy: BillSplitStrategy.EQUAL,
              item_ids: [],
              subtotal_paise: s.amount_paise,
              discount_paise: 0,
              cgst_paise: 0,
              sgst_paise: 0,
              tax_paise: 0,
              total_paise: s.amount_paise,
              paid_at: s.status === 'PAID' ? new Date() : null,
              created_at: new Date(),
            })),
          };
        }
        if (sql.includes('FROM payment_tenders')) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO bill_splits')) {
          splitCounter += 1;
          insertedSplits.push(params ?? []);
          return { rows: [{ id: `split-${splitCounter}` }] };
        }
        return { rows: [] };
      });
      return insertedSplits;
    }

    it('splits 100000 paise into 3 EQUAL parts as [33334, 33333, 33333] with audit log', async () => {
      const inserted = setupSessionQueries({ totalOrdersPaise: 100000 });
      const service = new PaymentsService();

      const res = await service.createSessionBillSplits(
        ORG_ID,
        SESSION_ID,
        STAFF_ID,
        { strategy: BillSplitStrategy.EQUAL, partsCount: 3 },
        OUTLET_ID,
      );

      expect(inserted.map((p) => p[12])).toEqual([33334, 33333, 33333]);
      expect(res.splits.reduce((s, sp) => s + sp.amountPaise, 0)).toBe(100000);
      expect(
        txQueryMock.mock.calls.some(
          ([sql]) => typeof sql === 'string' && sql.includes('BILL_SPLIT_CREATED'),
        ),
      ).toBe(true);
    });

    it('rejects CUSTOM_AMOUNT splits that do not sum to remaining balance with 400', async () => {
      setupSessionQueries({ totalOrdersPaise: 100000 });
      const service = new PaymentsService();

      await expect(
        service.createSessionBillSplits(
          ORG_ID,
          SESSION_ID,
          STAFF_ID,
          { strategy: BillSplitStrategy.CUSTOM_AMOUNT, customAmountsPaise: [60000, 39000] },
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('splits BY_ITEMS proportionally across item groups summing exactly to remaining total', async () => {
      const inserted = setupSessionQueries({
        totalOrdersPaise: 105000, // e.g. 100000 items + 5% tax
        items: [
          { id: ITEM_1, order_id: ORDER_1, line_total_paise: 60000 },
          { id: ITEM_2, order_id: ORDER_1, line_total_paise: 40000 },
        ],
      });
      const service = new PaymentsService();

      await service.createSessionBillSplits(
        ORG_ID,
        SESSION_ID,
        STAFF_ID,
        {
          strategy: BillSplitStrategy.BY_ITEMS,
          itemGroups: [
            { label: 'Table Lead', itemIds: [ITEM_1] },
            { label: 'Guest', itemIds: [ITEM_2] },
          ],
        },
        OUTLET_ID,
      );

      expect(inserted.map((p) => p[12])).toEqual([63000, 42000]);
    });

    it('rejects 409 Conflict when trying to re-split after a split is already PAID', async () => {
      setupSessionQueries({
        totalOrdersPaise: 100000,
        existingSplits: [
          { id: SPLIT_1, status: BillSplitStatus.PAID, amount_paise: 50000, split_index: 1 },
          { id: SPLIT_2, status: BillSplitStatus.OPEN, amount_paise: 50000, split_index: 2 },
        ],
      });
      const service = new PaymentsService();

      await expect(
        service.createSessionBillSplits(
          ORG_ID,
          SESSION_ID,
          STAFF_ID,
          { strategy: BillSplitStrategy.EQUAL, partsCount: 2 },
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({ status: 409 });
    });
  });

  // ── 4. Multi-Tender Settlement & Counter UPI QR ────────────────────────────

  describe('PaymentsService.settleMultiTender & generateCounterUpiQr', () => {
    it('rejects multi-tender settlement when sum of tenders does not equal server bill', async () => {
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM table_sessions ts')) {
          return {
            rows: [
              {
                id: SESSION_ID,
                table_id: TABLE_ID,
                outlet_id: OUTLET_ID,
                status: 'OPEN',
                opened_at: new Date(),
                table_number: 'T1',
                table_label: 'T1',
                floor_state: 'BILL_REQUESTED',
                outlet_name: 'Spice House',
                billing_mode: BillingMode.PAY_AT_END,
                gst_regime: GstRegime.REGULAR,
                gst_mode: GstMode.EXCLUSIVE,
                default_gst_rate_bps: 500,
                gstin: null,
                fssai_number: null,
                upi_vpa: 'spice@icici',
                upi_merchant_name: 'Spice House',
              },
            ],
          };
        }
        if (sql.includes('FROM orders o')) {
          return {
            rows: [
              {
                id: ORDER_1,
                order_number: 1,
                display_id: 'ORD-0001',
                status: 'SERVED',
                payment_status: 'POSTPAID_OPEN',
                payment_method: null,
                subtotal_paise: 50000,
                tax_paise: 2500,
                taxable_paise: 50000,
                cgst_paise: 1250,
                sgst_paise: 1250,
                gst_mode: GstMode.EXCLUSIVE,
                gst_regime: GstRegime.REGULAR,
                discount_paise: 0,
                tip_paise: 0,
                total_paise: 52500,
                created_at: new Date(),
                paid_at: null,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const service = new PaymentsService();
      await expect(
        service.settleMultiTender(
          ORG_ID,
          STAFF_ID,
          {
            sessionId: SESSION_ID,
            tenders: [
              { method: PaymentTenderMethod.CASH, amountPaise: 30000 },
              { method: PaymentTenderMethod.COUNTER_UPI, amountPaise: 20000 },
            ],
          },
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({ status: 400 });

      expect(
        txQueryMock.mock.calls.some(
          ([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO payment_tenders'),
        ),
      ).toBe(false);
    });

    it('settles split #1 cleanly keeping table OCCUPIED/open, then marks orders PAID + table DIRTY on final split', async () => {
      let paidSplitsTotal = 0;
      const insertedTenders: Array<unknown[]> = [];
      let dirtyTriggered = false;

      txQueryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM bill_splits') && sql.includes('WHERE id = $1')) {
          const splitId = params?.[0];
          return {
            rows: [
              {
                id: splitId,
                outlet_id: OUTLET_ID,
                table_session_id: SESSION_ID,
                total_paise: splitId === SPLIT_1 ? 30000 : 22500,
                status: BillSplitStatus.OPEN,
              },
            ],
          };
        }
        if (sql.includes('FROM table_sessions ts')) {
          return {
            rows: [
              {
                id: SESSION_ID,
                table_id: TABLE_ID,
                outlet_id: OUTLET_ID,
                status: 'OPEN',
                opened_at: new Date(),
                table_number: 'T1',
                table_label: 'T1',
                floor_state: 'BILL_REQUESTED',
                outlet_name: 'Spice House',
                billing_mode: BillingMode.PAY_AT_END,
                gst_regime: GstRegime.REGULAR,
                gst_mode: GstMode.EXCLUSIVE,
                default_gst_rate_bps: 500,
                gstin: '27AAAAA0000A1Z5',
                fssai_number: '11524001000123',
                upi_vpa: 'spice@icici',
                upi_merchant_name: 'Spice House',
              },
            ],
          };
        }
        if (sql.includes('FROM orders o') && sql.includes('FOR UPDATE OF o')) {
          return {
            rows: [
              {
                id: ORDER_1,
                order_number: 1,
                display_id: 'ORD-0001',
                status: 'SERVED',
                payment_status: 'POSTPAID_OPEN',
                payment_method: null,
                subtotal_paise: 50000,
                tax_paise: 2500,
                taxable_paise: 50000,
                cgst_paise: 1250,
                sgst_paise: 1250,
                gst_mode: GstMode.EXCLUSIVE,
                gst_regime: GstRegime.REGULAR,
                discount_paise: 0,
                tip_paise: 0,
                total_paise: 52500,
                created_at: new Date(),
                paid_at: null,
              },
            ],
          };
        }
        if (sql.includes('FROM payment_tenders')) {
          return {
            rows:
              paidSplitsTotal > 0
                ? [
                    {
                      id: 'pt-prev-1',
                      order_id: null,
                      bill_split_id: SPLIT_1,
                      method: PaymentTenderMethod.CASH,
                      amount_paise: paidSplitsTotal,
                      reference_code: null,
                      recorded_by_staff_id: STAFF_ID,
                      created_at: new Date(),
                    },
                  ]
                : [],
          };
        }
        if (sql.includes('INSERT INTO payment_tenders')) {
          insertedTenders.push(params ?? []);
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO payments')) {
          return { rows: [{ id: 'pay-new-1' }] };
        }
        if (sql.includes('FROM invoices WHERE order_id')) {
          return { rows: [{ id: 'inv-1', invoice_ref: 'INV-1' }] };
        }
        if (sql.includes("SET floor_state = 'DIRTY'")) {
          dirtyTriggered = true;
          return { rows: [{ id: TABLE_ID, outlet_id: OUTLET_ID, table_number: 'T1' }] };
        }
        return { rows: [] };
      });

      const service = new PaymentsService();

      // 1) Settle Split 1 (₹300 = ₹200 Cash + ₹100 Counter UPI)
      const res1 = await service.settleMultiTender(
        ORG_ID,
        STAFF_ID,
        {
          billSplitId: SPLIT_1,
          tenders: [
            { method: PaymentTenderMethod.CASH, amountPaise: 20000 },
            { method: PaymentTenderMethod.COUNTER_UPI, amountPaise: 10000, referenceCode: 'UTR99' },
          ],
        },
        OUTLET_ID,
      );

      expect(res1.paidPaise).toBe(30000);
      expect(res1.remainingBalancePaise).toBe(22500);
      expect(res1.settledOrderIds).toEqual([]);
      expect(dirtyTriggered).toBe(false);
      expect(insertedTenders).toHaveLength(2);

      // 2) Settle Final Split 2 (₹225 Card)
      paidSplitsTotal = 30000;
      const res2 = await service.settleMultiTender(
        ORG_ID,
        STAFF_ID,
        {
          billSplitId: SPLIT_2,
          tenders: [{ method: PaymentTenderMethod.CARD, amountPaise: 22500 }],
        },
        OUTLET_ID,
      );

      expect(res2.paidPaise).toBe(22500);
      expect(res2.remainingBalancePaise).toBe(0);
      expect(res2.settledOrderIds).toEqual([ORDER_1]);
      expect(dirtyTriggered).toBe(true);
    });

    it('rejects UPI QR generation with 400 when outlet upi_vpa is not configured and returns exact UPI URI when configured', async () => {
      const service = new PaymentsService();

      txQueryMock.mockResolvedValueOnce({
        rows: [{ id: OUTLET_ID, name: 'Spice House', upi_vpa: null, upi_merchant_name: null }],
      });
      await expect(
        service.generateCounterUpiQr(ORG_ID, { outletId: OUTLET_ID, amountPaise: 12550 }, OUTLET_ID),
      ).rejects.toMatchObject({ status: 400 });

      txQueryMock.mockResolvedValueOnce({
        rows: [
          {
            id: OUTLET_ID,
            name: 'Spice House',
            upi_vpa: 'spicehouse@okicici',
            upi_merchant_name: 'Spice House Dining',
          },
        ],
      });
      const qr = await service.generateCounterUpiQr(
        ORG_ID,
        { outletId: OUTLET_ID, amountPaise: 12550 },
        OUTLET_ID,
      );
      expect(qr.vpa).toBe('spicehouse@okicici');
      expect(qr.amountPaise).toBe(12550);
      expect(qr.upiUri).toContain('upi://pay?');
      expect(qr.upiUri).toContain('pa=spicehouse%40okicici');
      expect(qr.upiUri).toContain('am=125.50');
      expect(qr.upiUri).toContain('cu=INR');
    });
  });

  // ── 5. Bill Merge Concurrency & Cross-Outlet Guard ─────────────────────────

  describe('PaymentsService.mergeSessionBills', () => {
    it('transfers open unpaid orders using deterministic FOR UPDATE ordering, frees source table, and writes BILLS_MERGED audit', async () => {
      let lockedOrderSql = '';
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM table_sessions') && sql.includes('FOR UPDATE')) {
          lockedOrderSql = sql;
          return {
            rows: [
              { id: SESSION_ID, table_id: TABLE_ID, outlet_id: OUTLET_ID, status: 'OPEN' },
              { id: SESSION_ID_2, table_id: TABLE_ID_2, outlet_id: OUTLET_ID, status: 'OPEN' },
            ],
          };
        }
        if (sql.includes('SELECT id') && sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
          return { rows: [{ id: ORDER_2 }] };
        }
        if (sql.includes('FROM bill_splits') && sql.includes('payment_tenders')) {
          return { rows: [{ cnt: '0' }] };
        }
        if (sql.includes('FROM table_sessions ts')) {
          return {
            rows: [
              {
                id: SESSION_ID,
                table_id: TABLE_ID,
                outlet_id: OUTLET_ID,
                status: 'OPEN',
                opened_at: new Date(),
                table_number: 'T1',
                table_label: 'T1',
                floor_state: 'OCCUPIED',
                outlet_name: 'Spice House',
                billing_mode: BillingMode.PAY_AT_END,
                gst_regime: GstRegime.REGULAR,
                gst_mode: GstMode.EXCLUSIVE,
                default_gst_rate_bps: 500,
                gstin: null,
                fssai_number: null,
                upi_vpa: null,
                upi_merchant_name: null,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const service = new PaymentsService();
      await service.mergeSessionBills(
        ORG_ID,
        SESSION_ID,
        STAFF_ID,
        { sourceSessionIds: [SESSION_ID_2] },
        OUTLET_ID,
      );

      expect(lockedOrderSql).toContain('ORDER BY id ASC');
      expect(lockedOrderSql).toContain('FOR UPDATE');
      expect(
        txQueryMock.mock.calls.some(
          ([sql]) => typeof sql === 'string' && sql.includes('BILLS_MERGED'),
        ),
      ).toBe(true);
    });
  });

  // ── 6. Cash Reconciliation UNION (No Double-Counting) ──────────────────────

  describe('PaymentsService.getCashReconciliation', () => {
    it('combines legacy CASH_PAYMENT_APPROVED audit logs with payment_tenders CASH rows cleanly', async () => {
      txQueryMock.mockResolvedValueOnce({
        rows: [
          {
            staff_id: STAFF_ID,
            staff_name: 'Riya Counter',
            total_cash_paise: '75000',
            approval_count: '3',
          },
        ],
      });
      const service = new PaymentsService();
      const report = await service.getCashReconciliation(ORG_ID, OUTLET_ID, '2026-12-02');
      const querySql = String(txQueryMock.mock.calls[0]?.[0] ?? '');
      expect(querySql).toContain("al.action = 'CASH_PAYMENT_APPROVED'");
      expect(querySql).toContain("pt.method = 'CASH'");
      expect(querySql).not.toContain('MULTI_TENDER_SETTLEMENT');
      expect(report.grandTotalCashPaise).toBe(75000);
    });
  });
});
