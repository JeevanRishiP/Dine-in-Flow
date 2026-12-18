import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BillingMode,
  ErrorCode,
  FeatureKey,
  Permission,
  TableFloorState,
} from '@dineflow/contracts';
import { TablesService } from '../tables.service.js';
import { ConsoleTablesController } from '../tables.controller.js';
import { OrdersService } from '../../orders/orders.service.js';
import { PaymentsService } from '../../payments/payments.service.js';
import { FeatureGuard } from '../../entitlements/feature.guard.js';
import { REQUIRE_FEATURE_KEY } from '../../entitlements/require-feature.decorator.js';
import { PERMISSION_KEY } from '../../../common/decorators/auth.decorators.js';
import { RbacGuard } from '../../../common/guards/rbac.guard.js';

const { txQueryMock, poolQueryMock } = vi.hoisted(() => ({
  txQueryMock: vi.fn(),
  poolQueryMock: vi.fn(),
}));

vi.mock('../../../db/client.js', () => ({
  getPool: vi.fn(() => ({ query: poolQueryMock })),
  withTenantContextRaw: vi.fn(
    async (_orgId: string, fn: (db: { query: typeof txQueryMock }) => Promise<unknown>) =>
      fn({ query: txQueryMock }),
  ),
}));

vi.mock('../../../config/config.js', () => ({
  getConfig: vi.fn(() => ({
    QR_TOKEN_SECRET: 'test-qr-secret-key-min-32-chars-phase-1',
    JWT_SECRET: 'test-jwt-secret-key-min-32-chars-phase-1',
  })),
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_OUTLET_ID = '22222222-2222-4222-8222-999999999999';
const TABLE_A_ID = '33333333-3333-4333-8333-000000000001';
const TABLE_B_ID = '33333333-3333-4333-8333-000000000002';
const TABLE_C_ID = '33333333-3333-4333-8333-000000000003';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const ORDER_ID = '55555555-5555-4555-8555-555555555555';
const STAFF_ID = '66666666-6666-4666-8666-666666666666';
const TEMP_CUST_ID = '77777777-7777-4777-8777-777777777777';

describe('Phase 1: Floor State Machine, Transfer, Merge & Feature Gating', () => {
  let tablesService: TablesService;
  let controller: ConsoleTablesController;
  let ordersService: OrdersService;
  let paymentsService: PaymentsService;

  beforeEach(() => {
    vi.clearAllMocks();
    const tokenService = {
      signGuestSessionToken: vi.fn().mockReturnValue('guest.jwt.token'),
      signTempCustomerToken: vi.fn().mockReturnValue('temp.cust.token'),
      verifyTempCustomerToken: vi.fn(),
    };
    tablesService = new TablesService(tokenService as never);
    controller = new ConsoleTablesController(tablesService);
    ordersService = new OrdersService({
      assertFeatureEnabled: vi.fn().mockResolvedValue(undefined),
    } as never);
    paymentsService = new PaymentsService();
  });

  describe('1. State Transitions & PAY_UPFRONT Quarantine Safety', () => {
    it('transitions table to OCCUPIED with active_session_id when QR session opens', async () => {
      const sig = tablesService.generateQrToken(TABLE_A_ID, 1);
      const qrToken = `${TABLE_A_ID}:1:${sig}`;
      poolQueryMock.mockResolvedValueOnce({
        rows: [
          {
            id: TABLE_A_ID,
            org_id: ORG_ID,
            outlet_id: OUTLET_ID,
            table_number: 'T01',
            qr_token_version: 1,
            is_active: true,
          },
        ],
      });

      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT qr_token_version')) {
          return { rows: [{ qr_token_version: 1 }] };
        }
        if (sql.includes('INSERT INTO temp_customers')) {
          return { rows: [{ id: TEMP_CUST_ID }] };
        }
        if (sql.includes('INSERT INTO temp_customer_tables')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('INSERT INTO table_sessions')) {
          return {
            rows: [
              {
                id: SESSION_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                table_id: TABLE_A_ID,
                status: 'OPEN',
                pax: 4,
                opened_at: '2026-12-02T08:00:00Z',
                customer_id: null,
                temp_customer_id: TEMP_CUST_ID,
              },
            ],
          };
        }
        if (sql.includes('UPDATE tables') && sql.includes("ELSE 'OCCUPIED'")) {
          return { rows: [{ floor_state: TableFloorState.OCCUPIED }] };
        }
        return { rows: [], rowCount: 1 };
      });

      const res = await tablesService.openSession({ qr_token: qrToken, pax: 4 });
      expect(res.id).toBe(SESSION_ID);

      const occupyUpdate = txQueryMock.mock.calls.find(
        ([sql]: [string]) =>
          sql.includes('UPDATE tables') && sql.includes("ELSE 'OCCUPIED'"),
      );
      expect(occupyUpdate).toBeDefined();
      expect(occupyUpdate?.[1]).toEqual([TABLE_A_ID, ORG_ID, SESSION_ID]);

      const stateOutbox = txQueryMock.mock.calls.find(
        ([sql, params]: [string, unknown[]]) =>
          sql.includes("'table.state_changed'") &&
          String(params?.[2] ?? '').includes('"OCCUPIED"'),
      );
      expect(stateOutbox).toBeDefined();
    });

    it('requestSessionBill transitions primary + merged child tables to BILL_REQUESTED', async () => {
      txQueryMock
        .mockResolvedValueOnce({
          rows: [
            {
              id: SESSION_ID,
              outlet_id: OUTLET_ID,
              table_id: TABLE_A_ID,
              table_number: 'T01',
              status: 'OPEN',
              customer_id: null,
              temp_customer_id: null,
              billing_mode: BillingMode.PAY_AT_END,
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ id: ORDER_ID, total_paise: 54000 }] })
        .mockResolvedValue({ rows: [], rowCount: 1 });

      const result = await ordersService.requestSessionBill(ORG_ID, SESSION_ID, STAFF_ID, {
        sessionId: SESSION_ID,
      });
      expect(result.totalPaise).toBe(54000);

      const tableUpdate = txQueryMock.mock.calls.find(
        ([sql]: [string]) =>
          sql.includes('UPDATE tables') &&
          sql.includes("floor_state = 'BILL_REQUESTED'") &&
          sql.includes('merged_into_table_id = $2'),
      );
      expect(tableUpdate).toBeDefined();
    });

    it('marks PAY_AT_END tables DIRTY upon POSTPAID_OPEN settlement, but NEVER marks PAY_UPFRONT tables DIRTY', async () => {
      // A. PAY_AT_END settlement
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT id, status FROM payments WHERE org_id = $1 AND idempotency_key = $2')) {
          return { rows: [] };
        }
        if (sql.includes('FROM orders o') && sql.includes('FOR UPDATE OF o')) {
          return {
            rows: [
              {
                id: ORDER_ID,
                total_paise: 50000,
                status: 'SERVED',
                session_id: SESSION_ID,
                customer_id: null,
                session_customer_id: null,
                temp_customer_id: null,
                session_temp_customer_id: null,
                billing_mode: BillingMode.PAY_AT_END,
              },
            ],
          };
        }
        if (sql.includes('SELECT outlet_id, payment_status')) {
          return {
            rows: [
              {
                outlet_id: OUTLET_ID,
                payment_status: 'POSTPAID_OPEN',
                customer_id: null,
                diner_profile_id: null,
                save_preferences_to_profile: false,
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO payments')) {
          return { rows: [{ id: 'pay-postpaid-1' }] };
        }
        if (sql.includes("SET floor_state = 'DIRTY'")) {
          return {
            rows: [
              { id: TABLE_A_ID, outlet_id: OUTLET_ID, table_number: 'T01' },
              { id: TABLE_B_ID, outlet_id: OUTLET_ID, table_number: 'T02' },
            ],
          };
        }
        return { rows: [], rowCount: 1 };
      });

      await paymentsService.createPayment(
        ORG_ID,
        { session_id: SESSION_ID, method: 'CASH', idempotency_key: 'idem-postpaid-1' },
        STAFF_ID,
        'STAFF',
      );

      const dirtyCall = txQueryMock.mock.calls.find(([sql]: [string]) =>
        sql.includes("SET floor_state = 'DIRTY'"),
      );
      expect(dirtyCall).toBeDefined();

      // B. PAY_UPFRONT settlement must NEVER touch DIRTY state
      vi.clearAllMocks();
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT id, status FROM payments WHERE org_id = $1 AND idempotency_key = $2')) {
          return { rows: [] };
        }
        if (sql.includes('SELECT o.id, o.total_paise')) {
          return {
            rows: [
              {
                id: ORDER_ID,
                total_paise: 32000,
                status: 'AWAITING_PAYMENT',
                session_id: SESSION_ID,
                customer_id: null,
                session_customer_id: null,
              },
            ],
          };
        }
        if (sql.includes('SELECT outlet_id, payment_status')) {
          return {
            rows: [
              {
                outlet_id: OUTLET_ID,
                payment_status: 'UNPAID',
                customer_id: null,
                diner_profile_id: null,
                save_preferences_to_profile: false,
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO payments')) {
          return { rows: [{ id: 'pay-upfront-1' }] };
        }
        return { rows: [], rowCount: 1 };
      });

      await paymentsService.createPayment(
        ORG_ID,
        { order_id: ORDER_ID, method: 'CASH', idempotency_key: 'idem-upfront-1' },
        STAFF_ID,
        'STAFF',
      );

      const upfrontDirtyCall = txQueryMock.mock.calls.find(([sql]: [string]) =>
        sql.includes("floor_state = 'DIRTY'"),
      );
      expect(upfrontDirtyCall).toBeUndefined();
    });

    it('cleanTableAndDissolve unmerges children, resets tables to AVAILABLE, and writes audit_logs', async () => {
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM tables WHERE id = $1')) {
          return {
            rows: [{ id: TABLE_A_ID, org_id: ORG_ID, outlet_id: OUTLET_ID, table_number: 'T01' }],
          };
        }
        if (sql.includes("floor_state = 'AVAILABLE'")) {
          return {
            rows: [
              { id: TABLE_A_ID, table_number: 'T01' },
              { id: TABLE_B_ID, table_number: 'T02' },
            ],
          };
        }
        return { rows: [], rowCount: 1 };
      });

      const res = await tablesService.cleanTableAndDissolve(ORG_ID, TABLE_A_ID, STAFF_ID, OUTLET_ID);
      expect(res.cleaned).toBe(true);
      expect(res.unmergedTableIds).toEqual([TABLE_B_ID]);

      const childSessionClose = txQueryMock.mock.calls.find(
        ([sql, params]: [string, unknown[]]) =>
          sql.includes('UPDATE table_sessions') &&
          sql.includes('ANY($2::uuid[])') &&
          JSON.stringify(params).includes(TABLE_B_ID),
      );
      expect(childSessionClose).toBeDefined();

      const auditCall = txQueryMock.mock.calls.find(
        ([sql, params]: [string, unknown[]]) =>
          sql.includes('INSERT INTO audit_logs') &&
          sql.includes("'TABLE_CLEANED'") &&
          params[1] === STAFF_ID,
      );
      expect(auditCall).toBeDefined();
    });

    it('updateFloorState validates transitions, blocks AVAILABLE with open session, and writes audit_logs', async () => {
      // Reject AVAILABLE while open session exists
      txQueryMock
        .mockResolvedValueOnce({
          rows: [
            {
              id: TABLE_A_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T01',
              floor_state: TableFloorState.OCCUPIED,
              active_session_id: SESSION_ID,
              merged_into_table_id: null,
              is_active: true,
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ id: SESSION_ID }] });

      await expect(
        tablesService.updateFloorState(
          ORG_ID,
          TABLE_A_ID,
          { floor_state: 'AVAILABLE' },
          STAFF_ID,
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({ status: 409 });

      // Permit OCCUPIED -> DIRTY
      vi.clearAllMocks();
      txQueryMock
        .mockResolvedValueOnce({
          rows: [
            {
              id: TABLE_A_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T01',
              floor_state: TableFloorState.OCCUPIED,
              active_session_id: SESSION_ID,
              merged_into_table_id: null,
              is_active: true,
            },
          ],
        })
        .mockResolvedValue({
          rows: [{ id: TABLE_A_ID, table_number: 'T01', floor_state: 'DIRTY', state_changed_at: '2026-12-02T09:00:00Z' }],
        });

      const updated = await tablesService.updateFloorState(
        ORG_ID,
        TABLE_A_ID,
        { floor_state: 'DIRTY', reason: 'Guests left early' },
        STAFF_ID,
        OUTLET_ID,
      );
      expect(updated.floorState).toBe('DIRTY');
      expect(
        txQueryMock.mock.calls.some(([sql]: [string]) => sql.includes("'TABLE_FLOOR_STATE_CHANGED'")),
      ).toBe(true);
    });
  });

  describe('2. Table Transfer (Deterministic Locking, Moving Entities & Conflicts)', () => {
    it('transfers session, orders, items, and temp links atomically using ORDER BY id ASC FOR UPDATE', async () => {
      // Request reverse UUID order (B -> A) to verify ascending sort locking
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('ORDER BY id ASC') && sql.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                id: TABLE_A_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                table_number: 'T01',
                capacity: 4,
                floor_state: TableFloorState.AVAILABLE,
                active_session_id: null,
                merged_into_table_id: null,
                is_active: true,
              },
              {
                id: TABLE_B_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                table_number: 'T02',
                capacity: 4,
                floor_state: TableFloorState.BILL_REQUESTED,
                active_session_id: SESSION_ID,
                merged_into_table_id: null,
                is_active: true,
              },
            ],
          };
        }
        if (sql.includes('merged_into_table_id = $2')) return { rows: [] };
        if (sql.includes('FROM table_sessions') && sql.includes('table_id = $2')) {
          if (JSON.stringify(sql).includes('ORDER BY opened_at DESC')) {
            return { rows: [{ id: SESSION_ID }] };
          }
          return { rows: [] };
        }
        if (sql.includes('FROM table_reservations')) return { rows: [] };
        if (sql.includes('UPDATE orders')) return { rows: [{ id: ORDER_ID }] };
        if (sql.includes('SELECT COUNT(*)::int AS cnt')) return { rows: [{ cnt: 1 }] };
        return { rows: [], rowCount: 1 };
      });

      const res = await tablesService.transferTable(
        ORG_ID,
        TABLE_B_ID,
        { targetTableId: TABLE_A_ID, reason: 'Near window' },
        STAFF_ID,
        OUTLET_ID,
      );

      expect(res.transferred).toBe(true);
      expect(res.fromTableNumber).toBe('T02');
      expect(res.toTableNumber).toBe('T01');
      expect(res.targetFloorState).toBe(TableFloorState.BILL_REQUESTED);
      expect(res.sourceFloorState).toBe(TableFloorState.DIRTY);
      expect(res.movedOrderCount).toBe(1);

      const lockCall = txQueryMock.mock.calls.find(([sql]: [string]) =>
        sql.includes('ORDER BY id ASC') && sql.includes('FOR UPDATE'),
      );
      expect(lockCall?.[1]?.[1]).toEqual([TABLE_A_ID, TABLE_B_ID]); // Sorted ascending!

      expect(
        txQueryMock.mock.calls.some(([sql]: [string]) => sql.includes("'TABLE_TRANSFERRED'")),
      ).toBe(true);
      expect(
        txQueryMock.mock.calls.some(([sql]: [string]) => sql.includes("'table.transferred'")),
      ).toBe(true);
      expect(
        txQueryMock.mock.calls.some(([sql]: [string]) => sql.includes("'kds.sync_required'")),
      ).toBe(true);
    });

    it('rejects 409 CONFLICT when target table is occupied/dirty or has upcoming reservation, and 400 cross-outlet', async () => {
      txQueryMock.mockResolvedValueOnce({
        rows: [
          {
            id: TABLE_A_ID,
            org_id: ORG_ID,
            outlet_id: OUTLET_ID,
            table_number: 'T01',
            capacity: 4,
            floor_state: TableFloorState.OCCUPIED,
            active_session_id: SESSION_ID,
            merged_into_table_id: null,
            is_active: true,
          },
          {
            id: TABLE_B_ID,
            org_id: ORG_ID,
            outlet_id: OUTLET_ID,
            table_number: 'T02',
            capacity: 4,
            floor_state: TableFloorState.DIRTY,
            active_session_id: null,
            merged_into_table_id: null,
            is_active: true,
          },
        ],
      })
        .mockResolvedValueOnce({ rows: [] }) // sourceChildren
        .mockResolvedValueOnce({ rows: [{ id: SESSION_ID }] }); // sourceSessions

      await expect(
        tablesService.transferTable(
          ORG_ID,
          TABLE_A_ID,
          { targetTableId: TABLE_B_ID },
          STAFF_ID,
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({ status: 409 });

      // Cross-outlet transfer -> 400
      vi.clearAllMocks();
      txQueryMock.mockResolvedValueOnce({
        rows: [
          {
            id: TABLE_A_ID,
            org_id: ORG_ID,
            outlet_id: OUTLET_ID,
            table_number: 'T01',
            floor_state: TableFloorState.OCCUPIED,
            active_session_id: SESSION_ID,
            merged_into_table_id: null,
            is_active: true,
          },
          {
            id: TABLE_B_ID,
            org_id: ORG_ID,
            outlet_id: OTHER_OUTLET_ID,
            table_number: 'T09',
            floor_state: TableFloorState.AVAILABLE,
            active_session_id: null,
            merged_into_table_id: null,
            is_active: true,
          },
        ],
      });

      await expect(
        tablesService.transferTable(
          ORG_ID,
          TABLE_A_ID,
          { targetTableId: TABLE_B_ID },
          STAFF_ID,
          OUTLET_ID,
        ),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('3. Table Merge, Unmerge & Dynamic Floor Overview', () => {
    it('merges secondary tables into primary table, consolidates orders/sessions, and supports unmerge', async () => {
      txQueryMock.mockImplementation(async (sql: string) => {
        if (sql.includes('ORDER BY id ASC') && sql.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                id: TABLE_A_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                table_number: 'T01',
                capacity: 4,
                floor_state: TableFloorState.OCCUPIED,
                active_session_id: SESSION_ID,
                merged_into_table_id: null,
                qr_token_version: 1,
                is_active: true,
              },
              {
                id: TABLE_B_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                table_number: 'T02',
                capacity: 4,
                floor_state: TableFloorState.AVAILABLE,
                active_session_id: null,
                merged_into_table_id: null,
                qr_token_version: 1,
                is_active: true,
              },
              {
                id: TABLE_C_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                table_number: 'T03',
                capacity: 2,
                floor_state: TableFloorState.OCCUPIED,
                active_session_id: '44444444-4444-4444-8444-999999999999',
                merged_into_table_id: null,
                qr_token_version: 1,
                is_active: true,
              },
            ],
          };
        }
        if (sql.includes('SELECT id FROM table_sessions WHERE org_id = $1 AND id = $2')) {
          return { rows: [{ id: SESSION_ID }] };
        }
        return { rows: [], rowCount: 1 };
      });

      const merged = await tablesService.mergeTables(
        ORG_ID,
        TABLE_A_ID,
        { secondaryTableIds: [TABLE_C_ID, TABLE_B_ID], reason: 'Large family group' },
        STAFF_ID,
        OUTLET_ID,
      );

      expect(merged.merged).toBe(true);
      expect(merged.combinedCapacity).toBe(10); // 4 + 4 + 2
      expect(merged.secondaryTableNumbers).toContain('T02');
      expect(merged.secondaryTableNumbers).toContain('T03');

      expect(
        txQueryMock.mock.calls.some(([sql]: [string]) => sql.includes("'TABLES_MERGED'")),
      ).toBe(true);
      expect(
        txQueryMock.mock.calls.some(([sql]: [string]) => sql.includes("'table.merged'")),
      ).toBe(true);

      // Unmerge T03
      vi.clearAllMocks();
      txQueryMock
        .mockResolvedValueOnce({
          rows: [
            { id: TABLE_A_ID, outlet_id: OUTLET_ID, table_number: 'T01', merged_into_table_id: null },
            { id: TABLE_B_ID, outlet_id: OUTLET_ID, table_number: 'T02', merged_into_table_id: TABLE_A_ID },
            { id: TABLE_C_ID, outlet_id: OUTLET_ID, table_number: 'T03', merged_into_table_id: TABLE_A_ID },
          ],
        })
        .mockResolvedValue({ rows: [], rowCount: 1 });

      const unmerged = await tablesService.unmergeTables(
        ORG_ID,
        TABLE_A_ID,
        { secondaryTableIds: [TABLE_C_ID] },
        STAFF_ID,
        OUTLET_ID,
      );
      expect(unmerged.unmerged).toBe(true);
      expect(unmerged.unmergedTableIds).toEqual([TABLE_C_ID]);
      expect(
        txQueryMock.mock.calls.some(([sql]: [string]) => sql.includes("'TABLES_UNMERGED'")),
      ).toBe(true);
    });

    it('getFloorOverview dynamically computes RESERVED overlay and combined merged capacity from DB rows', async () => {
      txQueryMock
        .mockResolvedValueOnce({
          rows: [
            {
              id: TABLE_A_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T01',
              capacity: 4,
              section: 'Garden Deck',
              qr_token_version: 1,
              floor_state: TableFloorState.OCCUPIED,
              state_changed_at: '2026-12-02T07:00:00Z',
              active_session_id: SESSION_ID,
              merged_into_table_id: null,
              merged_into_table_number: null,
              attention_threshold_minutes: 30,
              bill_attention_threshold_minutes: 10,
              section_sort_order: 1,
              open_sessions_count: '1',
              active_guest_pax: '6',
              active_temp_tables_count: '0',
              first_opened_at: '2026-12-02T07:00:00Z',
            },
            {
              id: TABLE_B_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T02',
              capacity: 4,
              section: 'Garden Deck',
              qr_token_version: 1,
              floor_state: TableFloorState.OCCUPIED,
              state_changed_at: '2026-12-02T07:00:00Z',
              active_session_id: SESSION_ID,
              merged_into_table_id: TABLE_A_ID,
              merged_into_table_number: 'T01',
              attention_threshold_minutes: 30,
              bill_attention_threshold_minutes: 10,
              section_sort_order: 1,
              open_sessions_count: '0',
              active_guest_pax: '0',
              active_temp_tables_count: '0',
              first_opened_at: null,
            },
            {
              id: TABLE_C_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T03',
              capacity: 2,
              section: 'Bar Counter',
              qr_token_version: 1,
              floor_state: TableFloorState.AVAILABLE,
              state_changed_at: '2026-12-02T06:00:00Z',
              active_session_id: null,
              merged_into_table_id: null,
              merged_into_table_number: null,
              attention_threshold_minutes: 30,
              bill_attention_threshold_minutes: 10,
              section_sort_order: 2,
              open_sessions_count: '0',
              active_guest_pax: '0',
              active_temp_tables_count: '0',
              first_opened_at: null,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'rsv-1',
              outlet_id: OUTLET_ID,
              assigned_table_ids: [TABLE_C_ID],
              customer_name: 'Asha',
              party_size: 2,
              reserved_for: '2026-12-02T09:00:00Z',
              duration_minutes: 90,
              status: 'CONFIRMED',
            },
          ],
        });

      const floor = await tablesService.getFloorOverview(ORG_ID, OUTLET_ID);
      expect(floor).toHaveLength(3);
      const rsvQuery = txQueryMock.mock.calls.find(([sql]) =>
        String(sql).includes('FROM table_reservations'),
      );
      expect(String(rsvQuery?.[0])).toContain('guest_count AS party_size');
      expect(String(rsvQuery?.[0])).not.toMatch(/,\s*party_size\s*,/);

      const primary = floor.find((t) => t.id === TABLE_A_ID);
      const child = floor.find((t) => t.id === TABLE_B_ID);
      const reserved = floor.find((t) => t.id === TABLE_C_ID);

      expect(primary?.combined_capacity).toBe(8);
      expect(primary?.merged_child_table_numbers).toEqual(['T02']);
      expect(primary?.attention_threshold_minutes).toBe(30);
      expect(primary?.bill_attention_threshold_minutes).toBe(10);

      expect(child?.merged_into_table_number).toBe('T01');
      expect(reserved?.floor_state).toBe(TableFloorState.AVAILABLE);
      expect(reserved?.effective_floor_state).toBe(TableFloorState.RESERVED);
      expect(reserved?.upcoming_reservation?.customer_name).toBe('Asha');
    });
  });

  describe('4. @RequireFeature(FLOOR_TRANSFER_MERGE) & RBAC Guarding', () => {
    it('enforces Permission.TABLE_FLOOR_OPS and FeatureKey.FLOOR_TRANSFER_MERGE metadata on controller routes', async () => {
      const proto = ConsoleTablesController.prototype;

      expect(Reflect.getMetadata(PERMISSION_KEY, proto.updateFloorState)).toBe(
        Permission.TABLE_FLOOR_OPS,
      );
      expect(Reflect.getMetadata(REQUIRE_FEATURE_KEY, proto.updateFloorState)).toBeUndefined();

      for (const method of ['transferTable', 'mergeTables', 'unmergeTables'] as const) {
        expect(Reflect.getMetadata(PERMISSION_KEY, proto[method])).toBe(
          Permission.TABLE_FLOOR_OPS,
        );
        expect(Reflect.getMetadata(REQUIRE_FEATURE_KEY, proto[method])).toEqual([
          FeatureKey.FLOOR_TRANSFER_MERGE,
        ]);
      }

      // FeatureGuard throws 403 FEATURE_NOT_ENABLED for STARTER orgs without FLOOR_TRANSFER_MERGE
      const reflector = {
        getAllAndOverride: vi
          .fn()
          .mockImplementation((key: string) =>
            key === REQUIRE_FEATURE_KEY ? [FeatureKey.FLOOR_TRANSFER_MERGE] : undefined,
          ),
      };
      const entSvc = {
        assertFeatureEnabled: vi.fn().mockRejectedValue({
          code: ErrorCode.FEATURE_NOT_ENABLED,
          feature: FeatureKey.FLOOR_TRANSFER_MERGE,
          status: 403,
        }),
      };
      const featureGuard = new FeatureGuard(reflector as never, entSvc as never);
      const ctx = {
        getHandler: () => proto.transferTable,
        getClass: () => ConsoleTablesController,
        switchToHttp: () => ({
          getRequest: () => ({ user: { org: ORG_ID }, params: {}, query: {}, body: {} }),
        }),
      };

      await expect(featureGuard.canActivate(ctx as never)).rejects.toMatchObject({
        status: 403,
        code: ErrorCode.FEATURE_NOT_ENABLED,
      });
    });

    it('RbacGuard allows CAPTAIN, WAITER, MANAGER, OWNER on TABLE_FLOOR_OPS and denies KITCHEN & CASHIER', () => {
      const makeCtx = (role: string) => ({
        getHandler: () => ConsoleTablesController.prototype.transferTable,
        getClass: () => ConsoleTablesController,
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { authorization: 'Bearer valid.jwt' },
            user: undefined,
          }),
        }),
      });

      const reflector = {
        getAllAndOverride: vi
          .fn()
          .mockImplementation((key: string) =>
            key === PERMISSION_KEY ? Permission.TABLE_FLOOR_OPS : undefined,
          ),
      };

      for (const role of ['OWNER', 'MANAGER', 'CAPTAIN', 'WAITER']) {
        const tokenSvc = {
          verifyAccessToken: vi.fn().mockReturnValue({ sub: STAFF_ID, org: ORG_ID, role }),
        };
        const guard = new RbacGuard(reflector as never, tokenSvc as never);
        expect(guard.canActivate(makeCtx(role) as never)).toBe(true);
      }

      for (const role of ['KITCHEN', 'CASHIER']) {
        const tokenSvc = {
          verifyAccessToken: vi.fn().mockReturnValue({ sub: STAFF_ID, org: ORG_ID, role }),
        };
        const guard = new RbacGuard(reflector as never, tokenSvc as never);
        expect(() => guard.canActivate(makeCtx(role) as never)).toThrowError(
          expect.objectContaining({ status: 403 }),
        );
      }
    });
  });
});
