import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Reflector } from '@nestjs/core';
import { ErrorCode, FeatureKey, PaymentStatus } from '@dineflow/contracts';
import { OrdersService } from '../orders.service.js';
import { KitchenStationsController } from '../../menu/kitchen-stations.controller.js';
import { MenuService } from '../../menu/menu.service.js';
import { EntitlementsService } from '../../entitlements/entitlements.service.js';
import { FeatureGuard } from '../../entitlements/feature.guard.js';

const { txQueryMock, poolQueryMock } = vi.hoisted(() => ({
  txQueryMock: vi.fn(),
  poolQueryMock: vi.fn(),
}));

vi.mock('../../../db/client.js', () => ({
  withTenantContextRaw: vi.fn(
    async (_orgId: string, fn: (c: { query: typeof txQueryMock }) => unknown) =>
      fn({ query: txQueryMock }),
  ),
  withTenantContext: vi.fn(
    async (_orgId: string, fn: (c: { query: typeof txQueryMock }) => unknown) =>
      fn({ query: txQueryMock }),
  ),
  getPool: vi.fn(() => ({ query: poolQueryMock })),
}));

vi.mock('../../../common/redis/redis.client.js', () => ({
  getRedis: vi.fn(() => null),
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_OUTLET_ID = '99999999-9999-4999-8999-999999999999';
const STAFF_ID = '33333333-3333-4333-8333-333333333333';
const ORDER_ID = '66666666-6666-4666-8666-666666666666';
const ITEM_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_ITEM_ID = '55555555-5555-4555-8555-555555555556';
const STATION_ID = '77777777-7777-4777-8777-777777777777';
const CATEGORY_ID = '88888888-8888-4888-8888-888888888888';

describe('Phase 2: Multi-Station KDS, 15-Min Ticket Recall & Post-Fire Item Voids', () => {
  beforeEach(() => {
    txQueryMock.mockReset();
    poolQueryMock.mockReset();
  });

  // ─── 1. Kitchen Stations Feature Gating & Cross-Outlet Validation ──────────

  describe('Kitchen Stations Entitlement Gating & Validation', () => {
    it('blocks KitchenStationsController createStation via FeatureGuard with 403 FEATURE_NOT_ENABLED when MULTI_STATION_KDS is OFF', async () => {
      txQueryMock.mockResolvedValueOnce({ rows: [] });
      const guard = new FeatureGuard(new Reflector(), new EntitlementsService());
      const ctx = {
        getHandler: () => KitchenStationsController.prototype.createStation,
        getClass: () => KitchenStationsController,
        switchToHttp: () => ({
          getRequest: () => ({
            user: { org: ORG_ID, sub: STAFF_ID, role: 'OWNER', type: 'staff' },
          }),
        }),
      } as never;

      await expect(guard.canActivate(ctx)).rejects.toMatchObject({
        status: 403,
        code: ErrorCode.FEATURE_NOT_ENABLED,
      });
    });

    it('returns empty stations array cleanly from listKitchenStations when MULTI_STATION_KDS is disabled', async () => {
      const mockEntitlements = {
        isFeatureEnabled: vi.fn(async () => false),
      };
      const menuService = new MenuService({} as never, mockEntitlements as never);

      const stations = await menuService.listKitchenStations(ORG_ID, OUTLET_ID);
      expect(stations).toEqual([]);
      expect(txQueryMock).not.toHaveBeenCalled();
    });

    it('rejects linking a menu item to a kitchen station belonging to a different outlet', async () => {
      const mockEntitlements = {
        isFeatureEnabled: vi.fn(async () => true),
      };
      const menuService = new MenuService({} as never, mockEntitlements as never);

      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM menu_categories WHERE id = $1')) {
          return {
            rows: [{ id: CATEGORY_ID, name: 'Starters', outlet_id: OUTLET_ID }],
          };
        }
        if (sql.includes('FROM kitchen_stations WHERE id = $1')) {
          return {
            rows: [{ id: STATION_ID, outlet_id: OTHER_OUTLET_ID, is_active: true }],
          };
        }
        return { rows: [] };
      });

      await expect(
        menuService.createItem(
          ORG_ID,
          {
            name: 'Smoked Tikka',
            category_id: CATEGORY_ID,
            outlet_id: OUTLET_ID,
            price_paise: 35000,
            station_id: STATION_ID,
          } as never,
          STAFF_ID,
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: ErrorCode.VALIDATION_ERROR,
      });
    });
  });

  // ─── 2. 15-Minute Ticket Recall ──────────────────────────────────────────

  describe('OrdersService.recallOrderItem', () => {
    it('recalls a recently bumped READY dish within 15m back to PREPARING and writes KDS_ITEM_RECALLED audit log', async () => {
      const ordersService = new OrdersService();
      const queries: Array<{ sql: string; params?: unknown[] }> = [];

      txQueryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('SELECT org_id FROM orders WHERE id = $1')) {
          return { rows: [{ org_id: ORG_ID }] };
        }
        if (sql.includes('FROM order_items oi') && sql.includes('FOR UPDATE OF o, oi')) {
          return {
            rows: [
              {
                id: ITEM_ID,
                order_id: ORDER_ID,
                name_snapshot: 'Butter Chicken',
                status: 'READY',
                bumped_at: '2026-12-02T10:05:00.000Z',
                ready_at: '2026-12-02T10:05:00.000Z',
                served_at: null,
                updated_at: '2026-12-02T10:05:00.000Z',
                effective_bumped_at: '2026-12-02T10:05:00.000Z',
                db_now: '2026-12-02T10:12:00.000Z', // 7 mins elapsed <= 15m
                outlet_id: OUTLET_ID,
                order_status: 'READY',
                session_status: 'OPEN',
              },
            ],
          };
        }
        if (sql.includes('FROM orders o')) {
          return { rows: [{ id: ORDER_ID, status: 'PREPARING', items: [] }] };
        }
        return { rows: [] };
      });
      poolQueryMock.mockResolvedValue({ rows: [{ org_id: ORG_ID }] });

      await ordersService.recallOrderItem(
        ORG_ID,
        ORDER_ID,
        ITEM_ID,
        { reason: 'Plating temperature drop' },
        STAFF_ID,
        OUTLET_ID,
      );

      const itemUpdate = queries.find(
        (q) => q.sql.includes('UPDATE order_items') && q.sql.includes('recalled_at = now()'),
      );
      expect(itemUpdate).toBeDefined();
      expect(itemUpdate?.sql).toContain("status = 'PREPARING'");
      expect(itemUpdate?.sql).toContain('ready_at = NULL');
      expect(itemUpdate?.sql).toContain('bumped_at = NULL');

      const orderUpdate = queries.find((q) =>
        q.sql.includes("UPDATE orders SET status = 'PREPARING'"),
      );
      expect(orderUpdate).toBeDefined();

      const recallOutbox = queries.find(
        (q) => q.sql.includes('INSERT INTO outbox_events') && q.sql.includes('kds.item_recalled'),
      );
      expect(recallOutbox).toBeDefined();

      const recallAudit = queries.find(
        (q) => q.sql.includes('INSERT INTO audit_logs') && q.sql.includes('KDS_ITEM_RECALLED'),
      );
      expect(recallAudit).toBeDefined();
    });

    it('rejects recall with 409 CONFLICT once more than 15 minutes have elapsed since bump', async () => {
      const ordersService = new OrdersService();
      poolQueryMock.mockResolvedValue({ rows: [{ org_id: ORG_ID }] });

      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM order_items oi') && sql.includes('FOR UPDATE OF o, oi')) {
          return {
            rows: [
              {
                id: ITEM_ID,
                order_id: ORDER_ID,
                name_snapshot: 'Butter Chicken',
                status: 'SERVED',
                bumped_at: '2026-12-02T10:00:00.000Z',
                ready_at: '2026-12-02T09:58:00.000Z',
                served_at: '2026-12-02T10:00:00.000Z',
                updated_at: '2026-12-02T10:00:00.000Z',
                effective_bumped_at: '2026-12-02T10:00:00.000Z',
                db_now: '2026-12-02T10:16:00.000Z', // 16 mins elapsed > 15m
                outlet_id: OUTLET_ID,
                order_status: 'SERVED',
                session_status: 'OPEN',
              },
            ],
          };
        }
        return { rows: [] };
      });

      await expect(
        ordersService.recallOrderItem(ORG_ID, ORDER_ID, ITEM_ID, {}, STAFF_ID, OUTLET_ID),
      ).rejects.toMatchObject({
        status: 409,
        code: ErrorCode.CONFLICT,
      });
    });
  });

  // ─── 3. Post-Fire Item Voids (Validation, Postpaid Recalc, Paid Refund Flag) ───

  describe('OrdersService.voidOrderItem', () => {
    it('rejects void attempts without a mandatory reason of at least 5 characters', async () => {
      const ordersService = new OrdersService();

      await expect(
        ordersService.voidOrderItem(
          ORG_ID,
          ORDER_ID,
          ITEM_ID,
          { reason: 'no' },
          STAFF_ID,
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: ErrorCode.VALIDATION_ERROR,
      });
      expect(txQueryMock).not.toHaveBeenCalled();
    });

    it('flags is_post_fire_void=true, recalculates integer-paise totals on POSTPAID_OPEN orders, and logs KDS_ITEM_VOIDED audit', async () => {
      const ordersService = new OrdersService();
      const queries: Array<{ sql: string; params?: unknown[] }> = [];
      poolQueryMock.mockResolvedValue({ rows: [{ org_id: ORG_ID }] });

      txQueryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('FROM order_items oi') && sql.includes('FOR UPDATE OF o, oi')) {
          return {
            rows: [
              {
                id: ITEM_ID,
                order_id: ORDER_ID,
                menu_item_id: 'menu-1',
                name_snapshot: 'Dal Makhani',
                status: 'PREPARING', // Already cooking -> isPostFireVoid = true
                unit_price_paise: 30000,
                quantity: 1,
                line_total_paise: 30000,
                started_at: '2026-12-02T10:02:00.000Z',
                fired_at: '2026-12-02T10:00:00.000Z',
                outlet_id: OUTLET_ID,
                order_status: 'PREPARING',
                payment_status: PaymentStatus.POSTPAID_OPEN,
                payment_method: 'PAY_AT_END',
                session_id: 'sess-1',
                subtotal_paise: 50000,
                tax_paise: 2500,
                discount_paise: 0,
                tip_paise: 0,
                total_paise: 52500,
                session_status: 'OPEN',
              },
            ],
          };
        }
        if (sql.includes('SELECT id, line_total_paise, status') && sql.includes('FROM order_items')) {
          return {
            rows: [
              { id: ITEM_ID, line_total_paise: 30000, status: 'PREPARING' },
              { id: OTHER_ITEM_ID, line_total_paise: 20000, status: 'CONFIRMED' },
            ],
          };
        }
        return { rows: [] };
      });

      const res = await ordersService.voidOrderItem(
        ORG_ID,
        ORDER_ID,
        ITEM_ID,
        { reason: 'Customer allergy update after firing' },
        STAFF_ID,
        OUTLET_ID,
      );

      expect(res).toMatchObject({
        voided: true,
        isPostFireVoid: true,
        reconciliationFlagCreated: false,
        updatedOrderTotals: {
          subtotalPaise: 20000,
          taxPaise: 1000, // 5% GST on 20000 paise
          totalPaise: 21000,
        },
      });

      const orderUpdate = queries.find((q) => q.sql.includes('SET subtotal_paise = $1'));
      expect(orderUpdate?.params?.slice(0, 3)).toEqual([20000, 1000, 21000]);

      const refundFlagInsert = queries.find((q) =>
        q.sql.includes('INSERT INTO payment_reconciliation_flags'),
      );
      expect(refundFlagInsert).toBeUndefined();

      const voidAudit = queries.find(
        (q) => q.sql.includes('INSERT INTO audit_logs') && q.sql.includes('KDS_ITEM_VOIDED'),
      );
      expect(voidAudit).toBeDefined();
    });

    it('keeps PAID order totals immutable and inserts NEEDS_REFUND into payment_reconciliation_flags on post-payment void', async () => {
      const ordersService = new OrdersService();
      const queries: Array<{ sql: string; params?: unknown[] }> = [];
      poolQueryMock.mockResolvedValue({ rows: [{ org_id: ORG_ID }] });

      txQueryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('FROM order_items oi') && sql.includes('FOR UPDATE OF o, oi')) {
          return {
            rows: [
              {
                id: ITEM_ID,
                order_id: ORDER_ID,
                menu_item_id: 'menu-1',
                name_snapshot: 'Mutton Rogan Josh',
                status: 'READY',
                unit_price_paise: 45000,
                quantity: 1,
                line_total_paise: 45000,
                started_at: '2026-12-02T10:02:00.000Z',
                fired_at: '2026-12-02T10:00:00.000Z',
                outlet_id: OUTLET_ID,
                order_status: 'READY',
                payment_status: PaymentStatus.PAID,
                payment_method: 'UPI',
                session_id: 'sess-1',
                subtotal_paise: 65000,
                tax_paise: 3250,
                discount_paise: 0,
                tip_paise: 0,
                total_paise: 68250,
                session_status: 'OPEN',
              },
            ],
          };
        }
        if (sql.includes('SELECT id, line_total_paise, status') && sql.includes('FROM order_items')) {
          return {
            rows: [
              { id: ITEM_ID, line_total_paise: 45000, status: 'READY' },
              { id: OTHER_ITEM_ID, line_total_paise: 20000, status: 'CONFIRMED' },
            ],
          };
        }
        if (sql.includes('FROM payments')) {
          return { rows: [{ id: 'pay-uuid-1' }] };
        }
        return { rows: [] };
      });

      const res = await ordersService.voidOrderItem(
        ORG_ID,
        ORDER_ID,
        ITEM_ID,
        { reason: 'Dish burnt during plating - refund guest' },
        STAFF_ID,
        OUTLET_ID,
      );

      expect(res).toMatchObject({
        voided: true,
        isPostFireVoid: true,
        reconciliationFlagCreated: true,
        updatedOrderTotals: {
          subtotalPaise: 65000,
          taxPaise: 3250,
          totalPaise: 68250,
        },
      });

      const flagInsert = queries.find((q) =>
        q.sql.includes('INSERT INTO payment_reconciliation_flags'),
      );
      expect(flagInsert).toBeDefined();
      expect(flagInsert?.sql).toContain('POST_PAYMENT_ITEM_VOID');
      expect(flagInsert?.sql).toContain('NEEDS_REFUND');
      expect(flagInsert?.params).toEqual([ORG_ID, OUTLET_ID, ORDER_ID, 'pay-uuid-1', 47250]);

      const orderTotalsMutated = queries.find((q) => q.sql.includes('SET subtotal_paise = $1'));
      expect(orderTotalsMutated).toBeUndefined();
    });
  });
});
