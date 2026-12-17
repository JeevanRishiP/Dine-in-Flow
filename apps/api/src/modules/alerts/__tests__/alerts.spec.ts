import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Reflector } from '@nestjs/core';
import {
  ErrorCode,
  FeatureKey,
  OperationalAlertSeverity,
  OperationalAlertStatus,
  OperationalAlertType,
} from '@dineflow/contracts';
import { evaluateOperationalRedFlags, type OutletAlertThresholds } from '../alerts-engine.js';
import { AlertsService } from '../alerts.service.js';
import { AlertsController } from '../alerts.controller.js';
import { UpdateThresholdsSchema } from '../alerts.dto.js';
import { RbacGuard } from '../../../common/guards/rbac.guard.js';
import { EntitlementsService } from '../../entitlements/entitlements.service.js';
import { FeatureGuard } from '../../entitlements/feature.guard.js';

const { txQueryMock } = vi.hoisted(() => ({
  txQueryMock: vi.fn(),
}));

vi.mock('../../../db/client.js', () => ({
  withTenantContextRaw: vi.fn(
    async (_orgId: string, fn: (c: { query: typeof txQueryMock }) => unknown) =>
      fn({ query: txQueryMock }),
  ),
  getPool: vi.fn(() => ({ query: txQueryMock })),
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const STAFF_OWNER_ID = '33333333-3333-4333-8333-333333333333';
const STAFF_CHEF_ID = '44444444-4444-4444-8444-444444444444';
const STATION_A_ID = '55555555-5555-4555-8555-555555555555';
const STATION_B_ID = '66666666-6666-4666-8666-666666666666';

const BASE_THRESHOLDS: OutletAlertThresholds = {
  outletId: OUTLET_ID,
  unstartedKotMinutes: 7,
  prepSlaBreachMultiplierBps: 10000, // 1.00x
  postFireVoidSpikeCount: 3,
  postFireVoidValueSpikePaise: 100000, // ₹1,000
  prolongedOccupancyMinutes: 45,
  unclosedBillMinutes: 15,
};

describe('Phase 3: Owner Operational Red-Flag & Anti-Leakage Engine', () => {
  beforeEach(() => {
    txQueryMock.mockReset();
  });

  // ─── 1. Pure Engine Classification Rules ───────────────────────────────────

  describe('evaluateOperationalRedFlags', () => {
    const nowMs = new Date('2026-12-02T12:00:00.000Z').getTime();

    it('classifies UNSTARTED_KOT cleanly (below threshold ignored, 1x WARNING, >=2x CRITICAL)', () => {
      const result = evaluateOperationalRedFlags({
        nowMs,
        thresholds: BASE_THRESHOLDS,
        activeKots: [
          {
            itemId: 'kot-ok',
            orderId: 'ord-1',
            orderDisplayId: 'ORD-0001',
            tableId: 't1',
            tableNumber: '1',
            dishName: 'Garlic Naan',
            quantity: 1,
            itemStatus: 'CONFIRMED',
            prepTimeMinutes: 10,
            firedAt: new Date(nowMs - 5 * 60_000).toISOString(), // 5m < 7m
            startedAt: null,
            createdAt: new Date(nowMs - 5 * 60_000).toISOString(),
            stationId: STATION_A_ID,
            stationName: 'Station A',
            stationColor: '#38bdf8',
            claimedByStaffId: null,
            actorStaffName: null,
          },
          {
            itemId: 'kot-warn',
            orderId: 'ord-1',
            orderDisplayId: 'ORD-0001',
            tableId: 't1',
            tableNumber: '1',
            dishName: 'Dal Tadka',
            quantity: 1,
            itemStatus: 'CONFIRMED',
            prepTimeMinutes: 15,
            firedAt: new Date(nowMs - 9 * 60_000).toISOString(), // 9m (>=7m, <14m)
            startedAt: null,
            createdAt: new Date(nowMs - 9 * 60_000).toISOString(),
            stationId: STATION_A_ID,
            stationName: 'Station A',
            stationColor: '#38bdf8',
            claimedByStaffId: null,
            actorStaffName: null,
          },
          {
            itemId: 'kot-crit',
            orderId: 'ord-2',
            orderDisplayId: 'ORD-0002',
            tableId: 't2',
            tableNumber: '2',
            dishName: 'Paneer Tikka',
            quantity: 2,
            itemStatus: 'CONFIRMED',
            prepTimeMinutes: 15,
            firedAt: new Date(nowMs - 14 * 60_000).toISOString(), // 14m (>= 2 * 7m)
            startedAt: null,
            createdAt: new Date(nowMs - 14 * 60_000).toISOString(),
            stationId: STATION_A_ID,
            stationName: 'Station A',
            stationColor: '#38bdf8',
            claimedByStaffId: null,
            actorStaffName: null,
          },
        ],
        voidedItems: [],
        completedSamples: [],
        stations: [{ id: STATION_A_ID, name: 'Station A', colorHex: '#38bdf8' }],
        occupiedTables: [],
        acknowledgements: [],
      });

      expect(result.alerts.map((a) => [a.alertKey, a.severity])).toEqual([
        ['UNSTARTED_KOT:kot-warn', OperationalAlertSeverity.WARNING],
        ['UNSTARTED_KOT:kot-crit', OperationalAlertSeverity.CRITICAL],
      ].sort((a, b) => (a[1] === OperationalAlertSeverity.CRITICAL ? -1 : 1)));
      expect(result.summary.openWarningCount).toBe(1);
      expect(result.summary.openCriticalCount).toBe(1);
    });

    it('uses exact basis-point multiplier arithmetic for PREP_SLA_BREACH (1.20x = 12000 bps)', () => {
      const thresholds = { ...BASE_THRESHOLDS, prepSlaBreachMultiplierBps: 12000 }; // 10m dish => 12m SLA, 18m = 1.5x CRITICAL

      const result = evaluateOperationalRedFlags({
        nowMs,
        thresholds,
        activeKots: [
          {
            itemId: 'prep-ok',
            orderId: 'ord-1',
            orderDisplayId: 'ORD-0001',
            tableId: 't1',
            tableNumber: '1',
            dishName: 'Biryani',
            quantity: 1,
            itemStatus: 'PREPARING',
            prepTimeMinutes: 10,
            firedAt: null,
            startedAt: new Date(nowMs - 12 * 60_000).toISOString(), // Exact 12.0m = not > SLA
            createdAt: new Date(nowMs - 12 * 60_000).toISOString(),
            stationId: null,
            stationName: null,
            stationColor: null,
            claimedByStaffId: null,
            actorStaffName: null,
          },
          {
            itemId: 'prep-warn',
            orderId: 'ord-2',
            orderDisplayId: 'ORD-0002',
            tableId: 't2',
            tableNumber: '2',
            dishName: 'Kebab',
            quantity: 1,
            itemStatus: 'PREPARING',
            prepTimeMinutes: 10,
            firedAt: null,
            startedAt: new Date(nowMs - 13 * 60_000).toISOString(), // 13m > 12m, < 18m -> WARNING
            createdAt: new Date(nowMs - 13 * 60_000).toISOString(),
            stationId: null,
            stationName: null,
            stationColor: null,
            claimedByStaffId: null,
            actorStaffName: null,
          },
          {
            itemId: 'prep-crit',
            orderId: 'ord-3',
            orderDisplayId: 'ORD-0003',
            tableId: 't3',
            tableNumber: '3',
            dishName: 'Curry',
            quantity: 1,
            itemStatus: 'PREPARING',
            prepTimeMinutes: 10,
            firedAt: null,
            startedAt: new Date(nowMs - 18 * 60_000).toISOString(), // 18m >= 1.5 * 12m -> CRITICAL
            createdAt: new Date(nowMs - 18 * 60_000).toISOString(),
            stationId: null,
            stationName: null,
            stationColor: null,
            claimedByStaffId: null,
            actorStaffName: null,
          },
        ],
        voidedItems: [],
        completedSamples: [],
        stations: [],
        occupiedTables: [],
        acknowledgements: [],
      });

      const byKey = new Map(result.alerts.map((a) => [a.alertKey, a]));
      expect(byKey.has('PREP_SLA_BREACH:prep-ok')).toBe(false);
      expect(byKey.get('PREP_SLA_BREACH:prep-warn')?.severity).toBe(OperationalAlertSeverity.WARNING);
      expect(byKey.get('PREP_SLA_BREACH:prep-crit')?.severity).toBe(OperationalAlertSeverity.CRITICAL);
    });

    it('detects POST_FIRE_VOID items, exact integer-paise VOID_SPIKE, PROLONGED_OCCUPANCY, and UNCLOSED_BILL', () => {
      const result = evaluateOperationalRedFlags({
        nowMs,
        thresholds: { ...BASE_THRESHOLDS, postFireVoidSpikeCount: 2, postFireVoidValueSpikePaise: 70000 },
        activeKots: [],
        voidedItems: [
          {
            itemId: 'v-prefire',
            orderId: 'ord-1',
            orderDisplayId: 'ORD-0001',
            paymentStatus: 'POSTPAID_OPEN',
            tableId: 't1',
            tableNumber: '1',
            dishName: 'Masala Chai',
            quantity: 1,
            lineTotalPaise: 12000,
            voidReason: 'Pre-fire cancel',
            isPostFireVoid: false,
            voidedAt: '2026-12-02T11:10:00.000Z',
            voidedByStaffId: STAFF_CHEF_ID,
            actorStaffName: 'Chef A',
            stationId: null,
            stationName: null,
            stationColor: null,
            localDateKey: '2026-12-02',
          },
          {
            itemId: 'v-post1',
            orderId: 'ord-2',
            orderDisplayId: 'ORD-0002',
            paymentStatus: 'POSTPAID_OPEN',
            tableId: 't2',
            tableNumber: '2',
            dishName: 'Mutton Biryani',
            quantity: 1,
            lineTotalPaise: 45000,
            voidReason: 'Guest complained cold',
            isPostFireVoid: true,
            voidedAt: '2026-12-02T11:20:00.000Z',
            voidedByStaffId: STAFF_CHEF_ID,
            actorStaffName: 'Chef A',
            stationId: STATION_A_ID,
            stationName: 'Station A',
            stationColor: '#38bdf8',
            localDateKey: '2026-12-02',
          },
          {
            itemId: 'v-post2',
            orderId: 'ord-3',
            orderDisplayId: 'ORD-0003',
            paymentStatus: 'PAID',
            tableId: 't3',
            tableNumber: '3',
            dishName: 'Butter Chicken',
            quantity: 1,
            lineTotalPaise: 35000,
            voidReason: 'Spilled on pass after payment',
            isPostFireVoid: true,
            voidedAt: '2026-12-02T11:30:00.000Z',
            voidedByStaffId: STAFF_CHEF_ID,
            actorStaffName: 'Chef A',
            stationId: STATION_A_ID,
            stationName: 'Station A',
            stationColor: '#38bdf8',
            localDateKey: '2026-12-02',
          },
        ],
        completedSamples: [],
        stations: [{ id: STATION_A_ID, name: 'Station A', colorHex: '#38bdf8' }],
        occupiedTables: [
          {
            tableId: 't4',
            tableNumber: '4',
            floorState: 'OCCUPIED',
            stateChangedAt: new Date(nowMs - 50 * 60_000).toISOString(),
            activeSessionId: 'sess-4',
            openedAt: new Date(nowMs - 50 * 60_000).toISOString(), // 50m > 45m -> WARNING
          },
          {
            tableId: 't5',
            tableNumber: '5',
            floorState: 'BILL_REQUESTED',
            stateChangedAt: new Date(nowMs - 18 * 60_000).toISOString(), // 18m > 15m -> CRITICAL
            activeSessionId: 'sess-5',
            openedAt: new Date(nowMs - 60 * 60_000).toISOString(),
          },
        ],
        acknowledgements: [],
      });

      expect(result.summary.totalVoidCount).toBe(3);
      expect(result.summary.totalVoidValuePaise).toBe(92000);
      expect(result.summary.postFireVoidCount).toBe(2);
      expect(result.summary.postFireVoidValuePaise).toBe(80000);

      const keys = result.alerts.map((a) => a.alertKey);
      expect(keys).toContain('POST_FIRE_VOID:v-post1');
      expect(keys).toContain('POST_FIRE_VOID:v-post2');
      expect(keys).not.toContain('POST_FIRE_VOID:v-prefire');
      expect(keys).toContain(`VOID_SPIKE:${STAFF_CHEF_ID}:2026-12-02`);
      expect(keys).toContain('PROLONGED_OCCUPANCY:t4:sess-4');
      expect(keys).toContain('UNCLOSED_BILL:t5:sess-5');

      const billAlert = result.alerts.find((a) => a.alertType === OperationalAlertType.UNCLOSED_BILL);
      expect(billAlert?.severity).toBe(OperationalAlertSeverity.CRITICAL);
      const occAlert = result.alerts.find((a) => a.alertType === OperationalAlertType.PROLONGED_OCCUPANCY);
      expect(occAlert?.severity).toBe(OperationalAlertSeverity.WARNING);
    });

    it('computes null SLA compliance when 0 completed dishes exist, and calculates station avgPrepMinutes accurately when samples exist', () => {
      const emptyResult = evaluateOperationalRedFlags({
        nowMs,
        thresholds: BASE_THRESHOLDS,
        activeKots: [],
        voidedItems: [],
        completedSamples: [],
        stations: [{ id: STATION_A_ID, name: 'Station A', colorHex: '#38bdf8' }],
        occupiedTables: [],
        acknowledgements: [],
      });
      expect(emptyResult.summary.completedDishCount).toBe(0);
      expect(emptyResult.summary.overallSlaCompliancePct).toBeNull();
      expect(emptyResult.summary.stationMetrics[0]?.slaCompliancePct).toBeNull();
      expect(emptyResult.summary.stationMetrics[0]?.avgPrepMinutes).toBeNull();

      const populatedResult = evaluateOperationalRedFlags({
        nowMs,
        thresholds: BASE_THRESHOLDS,
        activeKots: [],
        voidedItems: [],
        completedSamples: [
          {
            itemId: 'c1',
            prepTimeMinutes: 10,
            firedAt: null,
            startedAt: '2026-12-02T11:00:00.000Z',
            readyAt: '2026-12-02T11:08:00.000Z', // 8m <= 10m (compliant)
            servedAt: null,
            createdAt: '2026-12-02T11:00:00.000Z',
            stationId: STATION_A_ID,
            stationName: 'Station A',
            stationColor: '#38bdf8',
          },
          {
            itemId: 'c2',
            prepTimeMinutes: 10,
            firedAt: null,
            startedAt: '2026-12-02T11:10:00.000Z',
            readyAt: '2026-12-02T11:22:00.000Z', // 12m > 10m (breached)
            servedAt: null,
            createdAt: '2026-12-02T11:10:00.000Z',
            stationId: STATION_A_ID,
            stationName: 'Station A',
            stationColor: '#38bdf8',
          },
          {
            itemId: 'c3',
            prepTimeMinutes: 15,
            firedAt: null,
            startedAt: '2026-12-02T11:00:00.000Z',
            readyAt: '2026-12-02T11:10:00.000Z', // 10m <= 15m (compliant)
            servedAt: null,
            createdAt: '2026-12-02T11:00:00.000Z',
            stationId: STATION_B_ID,
            stationName: 'Station B',
            stationColor: '#f59e0b',
          },
        ],
        stations: [
          { id: STATION_A_ID, name: 'Station A', colorHex: '#38bdf8' },
          { id: STATION_B_ID, name: 'Station B', colorHex: '#f59e0b' },
        ],
        occupiedTables: [],
        acknowledgements: [],
      });

      expect(populatedResult.summary.completedDishCount).toBe(3);
      expect(populatedResult.summary.overallSlaCompliancePct).toBe(67);
      const stA = populatedResult.summary.stationMetrics.find((m) => m.stationId === STATION_A_ID);
      expect(stA?.avgPrepMinutes).toBe(10);
      expect(stA?.slaCompliancePct).toBe(50);
    });
  });

  // ─── 2. RBAC & Feature Gating ──────────────────────────────────────────────

  describe('RBAC & FeatureGuard Protection', () => {
    it('blocks CASHIER, KITCHEN, WAITER, and CAPTAIN from ALERTS_READ / ALERTS_MANAGE routes while permitting OWNER and MANAGER', () => {
      const reflector = new Reflector();
      const makeCtx = (role: string, handler: unknown) =>
        ({
          getHandler: () => handler,
          getClass: () => AlertsController,
          switchToHttp: () => ({
            getRequest: () => ({
              headers: { authorization: 'Bearer mock-jwt' },
            }),
            __role: role,
          }),
        }) as never;

      for (const blockedRole of ['CASHIER', 'KITCHEN', 'WAITER', 'CAPTAIN']) {
        const tokenService = {
          verifyAccessToken: () => ({
            type: 'staff',
            sub: STAFF_CHEF_ID,
            org: ORG_ID,
            role: blockedRole,
          }),
        };
        const guard = new RbacGuard(reflector, tokenService as never);
        expect(() => guard.canActivate(makeCtx(blockedRole, AlertsController.prototype.getRedFlags))).toThrow();
        expect(() =>
          guard.canActivate(makeCtx(blockedRole, AlertsController.prototype.acknowledgeAlert)),
        ).toThrow();
        expect(() =>
          guard.canActivate(makeCtx(blockedRole, AlertsController.prototype.updateThresholds)),
        ).toThrow();
      }

      for (const allowedRole of ['OWNER', 'MANAGER']) {
        const tokenService = {
          verifyAccessToken: () => ({
            type: 'staff',
            sub: STAFF_OWNER_ID,
            org: ORG_ID,
            role: allowedRole,
          }),
        };
        const guard = new RbacGuard(reflector, tokenService as never);
        expect(guard.canActivate(makeCtx(allowedRole, AlertsController.prototype.getRedFlags))).toBe(true);
        expect(guard.canActivate(makeCtx(allowedRole, AlertsController.prototype.acknowledgeAlert))).toBe(
          true,
        );
        expect(guard.canActivate(makeCtx(allowedRole, AlertsController.prototype.updateThresholds))).toBe(
          true,
        );
      }
    });

    it('rejects AlertsController routes with 403 FEATURE_NOT_ENABLED when OWNER_RED_FLAG_ALERTS is disabled', async () => {
      txQueryMock.mockResolvedValueOnce({ rows: [] });
      const guard = new FeatureGuard(new Reflector(), new EntitlementsService());
      const ctx = {
        getHandler: () => AlertsController.prototype.getRedFlags,
        getClass: () => AlertsController,
        switchToHttp: () => ({
          getRequest: () => ({
            user: { org: ORG_ID, sub: STAFF_OWNER_ID, role: 'OWNER', type: 'staff' },
          }),
        }),
      } as never;

      await expect(guard.canActivate(ctx)).rejects.toMatchObject({
        status: 403,
        code: ErrorCode.FEATURE_NOT_ENABLED,
      });
    });
  });

  // ─── 3. Acknowledge / Resolve & Audit Log + Resolved Filtering ─────────────

  describe('AlertsService Acknowledge, Resolve & Thresholds', () => {
    it('upserts operational_alert_acknowledgements, writes audit_logs, and hides RESOLVED alerts unless include_resolved=true', async () => {
      const service = new AlertsService();
      const recordedQueries: Array<{ sql: string; params?: unknown[] }> = [];

      txQueryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
        recordedQueries.push({ sql, params });
        if (sql.includes('SELECT id FROM outlets WHERE id = $1')) {
          return { rows: [{ id: OUTLET_ID }] };
        }
        if (sql.includes('INSERT INTO operational_alert_acknowledgements')) {
          return {
            rows: [
              {
                id: 'ack-uuid-1',
                alert_key: 'UNCLOSED_BILL:t5:sess-5',
                alert_type: OperationalAlertType.UNCLOSED_BILL,
                severity: OperationalAlertSeverity.CRITICAL,
                status: 'RESOLVED',
                actor_staff_id: STAFF_OWNER_ID,
                notes: 'Settled by manager at register',
                updated_at: '2026-12-02T12:01:00.000Z',
              },
            ],
          };
        }
        return { rows: [] };
      });

      const ackRes = await service.acknowledgeAlert(
        ORG_ID,
        {
          outletId: OUTLET_ID,
          alertKey: 'UNCLOSED_BILL:t5:sess-5',
          alertType: OperationalAlertType.UNCLOSED_BILL,
          severity: OperationalAlertSeverity.CRITICAL,
          status: 'RESOLVED',
          notes: 'Settled by manager at register',
        },
        STAFF_OWNER_ID,
      );

      expect(ackRes.status).toBe('RESOLVED');
      const auditInsert = recordedQueries.find(
        (q) => q.sql.includes('INSERT INTO audit_logs') && q.params?.includes('OPERATIONAL_ALERT_RESOLVED'),
      );
      expect(auditInsert).toBeDefined();

      // Now verify getRedFlags hides resolved unless include_resolved=true
      const nowIso = '2026-12-02T12:00:00.000Z';
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('AS db_now')) {
          return {
            rows: [
              {
                id: OUTLET_ID,
                timezone: 'Asia/Kolkata',
                db_now: nowIso,
                window_start: '2026-12-02T00:00:00.000Z',
                attention_threshold_minutes: 45,
                bill_attention_threshold_minutes: 15,
              },
            ],
          };
        }
        if (sql.includes('FROM tables t')) {
          return {
            rows: [
              {
                table_id: 't5',
                table_number: '5',
                floor_state: 'BILL_REQUESTED',
                state_changed_at: '2026-12-02T11:30:00.000Z',
                active_session_id: 'sess-5',
                opened_at: '2026-12-02T10:30:00.000Z',
              },
            ],
          };
        }
        if (sql.includes('FROM operational_alert_acknowledgements a')) {
          return {
            rows: [
              {
                alert_key: 'UNCLOSED_BILL:t5:sess-5',
                status: 'RESOLVED',
                actor_staff_id: STAFF_OWNER_ID,
                actor_staff_name: 'Owner',
                notes: 'Settled by manager at register',
                updated_at: '2026-12-02T11:58:00.000Z',
              },
            ],
          };
        }
        return { rows: [] };
      });

      const hiddenFeed = await service.getRedFlags(ORG_ID, {
        outlet_id: OUTLET_ID,
        window: 'SHIFT',
        include_resolved: false,
      });
      expect(hiddenFeed.alerts).toHaveLength(0);

      const fullFeed = await service.getRedFlags(ORG_ID, {
        outlet_id: OUTLET_ID,
        window: 'SHIFT',
        include_resolved: true,
      });
      expect(fullFeed.alerts).toHaveLength(1);
      expect(fullFeed.alerts[0]?.status).toBe(OperationalAlertStatus.RESOLVED);
      expect(fullFeed.alerts[0]?.acknowledgedByName).toBe('Owner');
    });

    it('validates thresholds strictly, upserts outlet_alert_thresholds, syncs outlets, and writes ALERT_THRESHOLDS_UPDATED audit log', async () => {
      const invalid = UpdateThresholdsSchema.safeParse({
        outletId: OUTLET_ID,
        prepSlaBreachMultiplierBps: 2000, // min 5000
      });
      expect(invalid.success).toBe(false);

      const service = new AlertsService();
      const recordedQueries: Array<{ sql: string; params?: unknown[] }> = [];
      txQueryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
        recordedQueries.push({ sql, params });
        if (sql.includes('FROM outlets o')) {
          return {
            rows: [
              {
                id: OUTLET_ID,
                attention_threshold_minutes: 45,
                bill_attention_threshold_minutes: 15,
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO outlet_alert_thresholds')) {
          return {
            rows: [
              {
                id: 'thresh-uuid-1',
                unstarted_kot_minutes: 5,
                prep_sla_breach_multiplier_bps: 11500,
                post_fire_void_spike_count: 2,
                post_fire_void_value_spike_paise: '75000',
                prolonged_occupancy_minutes: 50,
                unclosed_bill_minutes: 12,
                updated_at: '2026-12-02T12:05:00.000Z',
                updated_by_staff_id: STAFF_OWNER_ID,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const updated = await service.updateThresholds(
        ORG_ID,
        {
          outletId: OUTLET_ID,
          unstartedKotMinutes: 5,
          prepSlaBreachMultiplierBps: 11500,
          postFireVoidSpikeCount: 2,
          postFireVoidValueSpikePaise: 75000,
          prolongedOccupancyMinutes: 50,
          unclosedBillMinutes: 12,
        },
        STAFF_OWNER_ID,
      );

      expect(updated.unstartedKotMinutes).toBe(5);
      expect(updated.prepSlaBreachMultiplierBps).toBe(11500);
      expect(updated.postFireVoidValueSpikePaise).toBe(75000);
      expect(updated.unclosedBillMinutes).toBe(12);

      const outletSync = recordedQueries.find((q) => q.sql.includes('UPDATE outlets'));
      expect(outletSync?.params?.slice(0, 2)).toEqual([50, 12]);

      const auditInsert = recordedQueries.find((q) =>
        q.sql.includes("'ALERT_THRESHOLDS_UPDATED'"),
      );
      expect(auditInsert).toBeDefined();
    });
  });
});
