import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Reflector } from '@nestjs/core';
import {
  CashDrawerMovementType,
  CashierShiftStatus,
  ErrorCode,
  FeatureKey,
  Permission,
} from '@dineflow/contracts';
import {
  buildZReportSummary,
  computeExpectedCashPaise,
  computeShiftVariancePaise,
} from '../z-report.engine.js';
import { ShiftsService } from '../shifts.service.js';
import { ConsoleShiftsController } from '../shifts.controller.js';
import { ConsoleReportsController } from '../reports.controller.js';
import { RecordDrawerMovementSchema } from '../shifts.dto.js';
import { EntitlementsService } from '../../entitlements/entitlements.service.js';
import { FeatureGuard } from '../../entitlements/feature.guard.js';
import { RbacGuard } from '../../../common/guards/rbac.guard.js';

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
const STAFF_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SHIFT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('Phase 5: Cashier Shift Float, Drawer Movements & End-of-Day Z-Reports', () => {
  beforeEach(() => {
    txQueryMock.mockReset();
    poolQueryMock.mockReset();
  });

  // ── 1. Pure Z-Report & Variance Calculation Engine ─────────────────────────

  describe('z-report.engine — Pure Integer-Paise Math', () => {
    it('computes expected cash accurately across float, cash sales, top-ups, safe drops, and petty cash', () => {
      const expected = computeExpectedCashPaise({
        openingFloatPaise: 200000, // ₹2,000
        cashSalesPaise: 345500, // ₹3,455
        floatTopUpPaise: 50000, // +₹500
        safeDropPaise: 150000, // -₹1,500
        pettyCashOutPaise: 25500, // -₹255
      });
      // 200000 + 345500 + 50000 - 150000 - 25500 = 420000 paise (₹4,200)
      expect(expected).toBe(420000);
    });

    it('computes signed shortage (-) and overage (+) shift variance accurately', () => {
      expect(computeShiftVariancePaise(420000, 420000)).toBe(0);
      expect(computeShiftVariancePaise(415000, 420000)).toBe(-5000); // Short ₹50
      expect(computeShiftVariancePaise(432500, 420000)).toBe(12500); // Over ₹125
    });

    it('builds complete Z-Report snapshot with cgst + sgst === totalTax and exact tender sums', () => {
      const report = buildZReportSummary({
        windowStartIso: '2026-12-02T04:00:00.000Z',
        windowEndIso: '2026-12-02T14:00:00.000Z',
        orders: {
          orderCount: 15,
          paidOrderCount: 13,
          postpaidOpenOrderCount: 1,
          cancelledOrderCount: 1,
          grossSalesPaise: 600000,
          discountsPaise: 30000,
          taxablePaise: 570000,
          cgstPaise: 14250,
          sgstPaise: 14250,
          totalTaxPaise: 28500,
          grandTotalCollectedPaise: 598500,
        },
        voids: {
          voidCount: 2,
          voidValuePaise: 45000,
          postFireVoidCount: 1,
          postFireVoidValuePaise: 30000,
        },
        tenders: {
          cashPaise: 200000,
          counterUpiPaise: 198500,
          cardPaise: 120000,
          onlineGatewayPaise: 80000,
        },
        drawer: {
          openingFloatPaise: 100000,
          floatTopUpPaise: 20000,
          safeDropPaise: 50000,
          pettyCashOutPaise: 10000,
          countedCashPaise: 255000,
        },
        taxRegime: {
          gstRegime: 'REGULAR',
          gstMode: 'EXCLUSIVE',
          gstin: '27AAAAA0000A1Z5',
        },
      });

      expect(report.netSalesPaise).toBe(570000);
      expect(report.cgstPaise + report.sgstPaise).toBe(report.totalTaxPaise);
      expect(report.tenderBreakdown.totalCollectedPaise).toBe(598500);
      // expected = 100000 + 200000 + 20000 - 50000 - 10000 = 260000
      expect(report.drawerSummary.expectedCashPaise).toBe(260000);
      expect(report.drawerSummary.variancePaise).toBe(-5000);
      expect(report.postFireVoidCount).toBe(1);
    });
  });

  // ── 2. Concurrency Guard & Deduplicated Cash Aggregation ───────────────────

  describe('ShiftsService — Lifecycle, Concurrency & Audit Logs', () => {
    it('opens shift #1 cleanly and writes CASHIER_SHIFT_OPENED audit log', async () => {
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM outlets')) {
          return {
            rows: [
              {
                id: OUTLET_ID,
                name: 'Spice House',
                gst_regime: 'REGULAR',
                gst_mode: 'EXCLUSIVE',
                gstin: '27AAAAA0000A1Z5',
              },
            ],
          };
        }
        if (sql.includes("status = 'OPEN'") && sql.includes('FROM cashier_shifts')) {
          return { rows: [] };
        }
        if (sql.includes('MAX(shift_number)')) {
          return { rows: [{ next_num: 1 }] };
        }
        if (sql.includes('INSERT INTO cashier_shifts')) {
          return {
            rows: [
              {
                id: SHIFT_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                shift_number: 1,
                status: CashierShiftStatus.OPEN,
                opened_by_staff_id: STAFF_ID,
                opened_at: new Date('2026-12-02T05:00:00.000Z'),
                opening_float_paise: 150000,
                opening_notes: 'Morning drawer',
                closed_by_staff_id: null,
                closed_at: null,
                expected_cash_paise: null,
                counted_cash_paise: null,
                variance_paise: null,
                closing_notes: null,
                denomination_breakdown: null,
                z_report_snapshot: null,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const svc = new ShiftsService();
      const res = await svc.openShift(
        ORG_ID,
        STAFF_ID,
        { outletId: OUTLET_ID, openingFloatPaise: 150000, notes: 'Morning drawer' },
        OUTLET_ID,
      );

      expect(res.shift.shiftNumber).toBe(1);
      expect(res.shift.status).toBe(CashierShiftStatus.OPEN);
      expect(res.shift.expectedCashPaise).toBe(150000);
      expect(
        txQueryMock.mock.calls.some(
          ([sql]) => typeof sql === 'string' && sql.includes('CASHIER_SHIFT_OPENED'),
        ),
      ).toBe(true);
    });

    it('throws 409 Conflict on Postgres 23505 unique constraint violation when opening concurrent shift', async () => {
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM outlets')) {
          return { rows: [{ id: OUTLET_ID, name: 'Spice House' }] };
        }
        if (sql.includes('MAX(shift_number)')) {
          return { rows: [{ next_num: 2 }] };
        }
        if (sql.includes('INSERT INTO cashier_shifts')) {
          const dupErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505',
          });
          throw dupErr;
        }
        return { rows: [] };
      });

      const svc = new ShiftsService();
      await expect(
        svc.openShift(ORG_ID, STAFF_ID, { outletId: OUTLET_ID, openingFloatPaise: 100000 }),
      ).rejects.toMatchObject({
        status: 409,
        code: ErrorCode.CONFLICT,
      });
    });

    it('rejects closing an already-closed shift (409) and movement on a closed shift (409)', async () => {
      txQueryMock.mockResolvedValue({
        rows: [
          {
            id: SHIFT_ID,
            org_id: ORG_ID,
            outlet_id: OUTLET_ID,
            outlet_name: 'Spice House',
            shift_number: 1,
            status: CashierShiftStatus.CLOSED,
            opened_by_staff_id: STAFF_ID,
            opened_at: new Date('2026-12-02T05:00:00.000Z'),
            opening_float_paise: 100000,
          },
        ],
      });

      const svc = new ShiftsService();
      await expect(
        svc.closeShift(ORG_ID, SHIFT_ID, STAFF_ID, { countedCashPaise: 100000 }, OUTLET_ID),
      ).rejects.toMatchObject({ status: 409 });

      await expect(
        svc.recordDrawerMovement(
          ORG_ID,
          SHIFT_ID,
          STAFF_ID,
          {
            movementType: CashDrawerMovementType.SAFE_DROP,
            amountPaise: 50000,
            reason: 'Midday bank drop',
          },
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('rejects empty or too-short drawer movement reasons via DTO and service', async () => {
      const parsedShort = RecordDrawerMovementSchema.safeParse({
        movementType: CashDrawerMovementType.PETTY_CASH_OUT,
        amountPaise: 5000,
        reason: '  hi ',
      });
      expect(parsedShort.success).toBe(false);

      const svc = new ShiftsService();
      await expect(
        svc.recordDrawerMovement(
          ORG_ID,
          SHIFT_ID,
          STAFF_ID,
          {
            movementType: CashDrawerMovementType.PETTY_CASH_OUT,
            amountPaise: 5000,
            reason: '   a  ',
          },
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('records movement & audit log on OPEN shift cleanly', async () => {
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM cashier_shifts')) {
          return {
            rows: [
              {
                id: SHIFT_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                shift_number: 1,
                status: CashierShiftStatus.OPEN,
                opened_by_staff_id: STAFF_ID,
                opened_at: new Date(),
                opening_float_paise: 100000,
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO cash_drawer_movements')) {
          return {
            rows: [
              {
                id: 'mov-1',
                shift_id: SHIFT_ID,
                movement_type: CashDrawerMovementType.SAFE_DROP,
                amount_paise: 50000,
                reason: 'Evening safe drop to vault',
                actor_staff_id: STAFF_ID,
                created_at: new Date(),
              },
            ],
          };
        }
        return { rows: [] };
      });

      const svc = new ShiftsService();
      const mov = await svc.recordDrawerMovement(
        ORG_ID,
        SHIFT_ID,
        STAFF_ID,
        {
          movementType: CashDrawerMovementType.SAFE_DROP,
          amountPaise: 50000,
          reason: 'Evening safe drop to vault',
        },
        OUTLET_ID,
      );

      expect(mov.amountPaise).toBe(50000);
      expect(mov.movementType).toBe(CashDrawerMovementType.SAFE_DROP);
      expect(
        txQueryMock.mock.calls.some(
          ([sql]) => typeof sql === 'string' && sql.includes('CASH_DRAWER_MOVEMENT'),
        ),
      ).toBe(true);
    });

    it('closes OPEN shift with deduplicated payment_tenders + CASH_PAYMENT_APPROVED cash and freezes Z-Report audit', async () => {
      const executedSqls: string[] = [];
      txQueryMock.mockImplementation(async (sql: string) => {
        executedSqls.push(sql);
        if (sql.includes('FROM cashier_shifts cs')) {
          return {
            rows: [
              {
                id: SHIFT_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                outlet_name: 'Spice House',
                gst_regime: 'REGULAR',
                gst_mode: 'EXCLUSIVE',
                gstin: '27AAAAA0000A1Z5',
                shift_number: 3,
                status: CashierShiftStatus.OPEN,
                opened_by_staff_id: STAFF_ID,
                opened_at: new Date('2026-12-02T05:00:00.000Z'),
                opening_float_paise: 100000, // ₹1,000
              },
            ],
          };
        }
        if (sql.includes('FROM cash_drawer_movements')) {
          return {
            rows: [
              {
                id: 'mov-1',
                shift_id: SHIFT_ID,
                movement_type: CashDrawerMovementType.SAFE_DROP,
                amount_paise: 50000, // -₹500
                reason: 'Afternoon drop',
                actor_staff_id: STAFF_ID,
                created_at: new Date(),
              },
            ],
          };
        }
        if (sql.includes('FROM orders o')) {
          return {
            rows: [
              {
                order_count: 8,
                paid_order_count: 7,
                postpaid_open_order_count: 1,
                cancelled_order_count: 0,
                gross_sales_paise: '300000',
                discounts_paise: '10000',
                taxable_paise: '290000',
                cgst_paise: '7250',
                sgst_paise: '7250',
                total_tax_paise: '14500',
                grand_total_collected_paise: '304500',
              },
            ],
          };
        }
        if (sql.includes('FROM order_items oi')) {
          return {
            rows: [
              {
                void_count: 1,
                void_value_paise: '25000',
                post_fire_void_count: 1,
                post_fire_void_value_paise: '25000',
              },
            ],
          };
        }
        if (sql.includes('FROM payment_tenders')) {
          return {
            rows: [
              {
                pt_cash_paise: '120000',
                pt_counter_upi_paise: '84500',
                pt_card_paise: '50000',
                pt_online_gateway_paise: '0',
              },
            ],
          };
        }
        if (sql.includes('FROM audit_logs al')) {
          return { rows: [{ legacy_cash_paise: '20000' }] };
        }
        if (sql.includes('FROM payments p')) {
          return {
            rows: [
              {
                legacy_counter_upi_paise: '0',
                legacy_card_paise: '0',
                legacy_online_paise: '30000',
              },
            ],
          };
        }
        if (sql.includes('UPDATE cashier_shifts')) {
          return {
            rows: [
              {
                id: SHIFT_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                shift_number: 3,
                status: CashierShiftStatus.CLOSED,
                opened_by_staff_id: STAFF_ID,
                opened_at: new Date('2026-12-02T05:00:00.000Z'),
                opening_float_paise: 100000,
                closed_by_staff_id: STAFF_ID,
                closed_at: new Date(),
                expected_cash_paise: 190000,
                counted_cash_paise: 188000,
                variance_paise: -2000,
                closing_notes: 'Short ₹20 due to coin shortage',
              },
            ],
          };
        }
        return { rows: [] };
      });

      const svc = new ShiftsService();
      const closed = await svc.closeShift(
        ORG_ID,
        SHIFT_ID,
        STAFF_ID,
        { countedCashPaise: 188000, notes: 'Short ₹20 due to coin shortage' },
        OUTLET_ID,
      );

      // Verify deduplication filters out provider='counter_pos' and staff CASH from legacy payments table
      const legacyPaySql = executedSqls.find((s) => s.includes('FROM payments p')) ?? '';
      expect(legacyPaySql).toContain("p.provider != 'counter_pos'");
      expect(legacyPaySql).toContain("p.provider NOT IN ('counter_pos', 'staff')");

      // Cash sales = 120000 (payment_tenders) + 20000 (CASH_PAYMENT_APPROVED) = 140000
      // Expected cash = 100000 float + 140000 cash - 50000 safe drop = 190000
      // Variance = 188000 counted - 190000 expected = -2000
      expect(closed.zReport.drawerSummary.cashSalesPaise).toBe(140000);
      expect(closed.zReport.drawerSummary.expectedCashPaise).toBe(190000);
      expect(closed.zReport.drawerSummary.variancePaise).toBe(-2000);
      expect(closed.zReport.tenderBreakdown.totalCollectedPaise).toBe(304500);
      expect(
        executedSqls.some((s) => s.includes('CASHIER_SHIFT_CLOSED')),
      ).toBe(true);
    });
  });

  // ── 3. Feature Gate (SHIFT_Z_REPORTS) & RBAC Guarding ──────────────────────

  describe('Guards — @RequireFeature(SHIFT_Z_REPORTS) & Default-Deny RBAC', () => {
    it('returns 403 FEATURE_NOT_ENABLED when SHIFT_Z_REPORTS is disabled on tenant plan', async () => {
      const reflector = new Reflector();
      const entSvc = new EntitlementsService();
      const guard = new FeatureGuard(reflector, entSvc);

      txQueryMock.mockResolvedValueOnce({
        rows: [
          {
            org_id: ORG_ID,
            plan_id: 'plan-starter',
            plan_code: 'STARTER',
            plan_name: 'Starter',
            plan_monthly_price_paise: 149900,
            plan_max_outlets: 1,
            plan_max_tables_per_outlet: 15,
            plan_max_staff_users: 8,
            plan_features: { SHIFT_Z_REPORTS: false },
            feature_overrides: {},
            max_outlets_override: null,
            max_tables_override: null,
            max_staff_override: null,
            updated_at: '2026-12-01T10:00:00Z',
          },
        ],
      });

      const ctx = {
        getHandler: () => ConsoleShiftsController.prototype.openShift,
        getClass: () => ConsoleShiftsController,
        switchToHttp: () => ({
          getRequest: () => ({
            user: { type: 'staff', org: ORG_ID },
            body: {},
            query: {},
            params: {},
          }),
        }),
      };

      await expect(guard.canActivate(ctx as never)).rejects.toMatchObject({
        status: 403,
        code: ErrorCode.FEATURE_NOT_ENABLED,
      });

      const dailyFeatures = reflector.get<FeatureKey[]>(
        'require_feature',
        ConsoleReportsController.prototype.getDailyZReport,
      );
      expect(dailyFeatures).toContain(FeatureKey.SHIFT_Z_REPORTS);
    });

    it('blocks KITCHEN and WAITER roles with 403 FORBIDDEN across shift endpoints', () => {
      const reflector = new Reflector();
      for (const role of ['KITCHEN', 'WAITER'] as const) {
        const tokenSvc = {
          verifyAccessToken: vi.fn().mockReturnValue({
            type: 'staff',
            sub: STAFF_ID,
            org: ORG_ID,
            role,
            outletId: OUTLET_ID,
          }),
        };
        const guard = new RbacGuard(reflector, tokenSvc as never);

        for (const handler of [
          ConsoleShiftsController.prototype.getActiveShift,
          ConsoleShiftsController.prototype.openShift,
          ConsoleShiftsController.prototype.closeShift,
          ConsoleReportsController.prototype.getDailyZReport,
        ]) {
          const ctx = {
            getHandler: () => handler,
            getClass: () => ConsoleShiftsController,
            switchToHttp: () => ({
              getRequest: () => ({
                headers: { authorization: 'Bearer test-token' },
              }),
            }),
          };
          expect(() => guard.canActivate(ctx as never)).toThrow();
        }
      }

      // Cashier has PAYMENT_READ, PAYMENT_MARK_PAID & REPORT_READ
      const cashierTokenSvc = {
        verifyAccessToken: vi.fn().mockReturnValue({
          type: 'staff',
          sub: STAFF_ID,
          org: ORG_ID,
          role: 'CASHIER',
          outletId: OUTLET_ID,
        }),
      };
      const cashierGuard = new RbacGuard(reflector, cashierTokenSvc as never);
      const cashierCtx = {
        getHandler: () => ConsoleShiftsController.prototype.openShift,
        getClass: () => ConsoleShiftsController,
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { authorization: 'Bearer cashier-token' },
          }),
        }),
      };
      expect(cashierGuard.canActivate(cashierCtx as never)).toBe(true);
    });
  });
});
