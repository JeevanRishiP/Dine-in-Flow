import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import * as dbClient from '../../../db/client.js';
import * as configMod from '../../../config/config.js';
import { TablesService } from '../tables.service.js';
import { ConsoleTablesController } from '../tables.controller.js';
import { OrdersService } from '../../orders/orders.service.js';
import { PaymentsService } from '../../payments/payments.service.js';
import { ErrorCode, PaymentStatus } from '@dineflow/contracts';
import type { TokenService } from '../../auth/token.service.js';

describe('Fix Phase 1: Shared Table Sessions, Guest 1/Guest 2 Identity, Unpaid Clean Guard & Last-Item Void Auto-Cancel', () => {
  const ORG_ID = '11111111-1111-4111-8111-111111111111';
  const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
  const TABLE_ID = '33333333-3333-4333-8333-333333333333';
  const MERGED_CHILD_TABLE_ID = '33333333-3333-4333-8333-333333333334';
  const SHARED_SESSION_ID = '44444444-4444-4444-8444-444444444444';
  const TEMP_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const TEMP_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const STAFF_ID = '66666666-6666-4666-8666-666666666666';

  let txQueryMock: ReturnType<typeof vi.fn>;
  let poolQueryMock: ReturnType<typeof vi.fn>;
  let tokenServiceMock: {
    signGuestSessionToken: ReturnType<typeof vi.fn>;
    signTempCustomerToken: ReturnType<typeof vi.fn>;
    verifyTempCustomerToken: ReturnType<typeof vi.fn>;
  };
  let tablesService: TablesService;
  let consoleTablesController: ConsoleTablesController;
  let ordersService: OrdersService;
  let paymentsService: PaymentsService;

  beforeEach(() => {
    vi.restoreAllMocks();
    txQueryMock = vi.fn();
    poolQueryMock = vi.fn();

    vi.spyOn(dbClient, 'getPool').mockReturnValue({ query: poolQueryMock } as unknown as Pool);
    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (client: PoolClient) => Promise<T>) =>
        fn({ query: txQueryMock } as unknown as PoolClient),
    );
    vi.spyOn(configMod, 'getConfig').mockReturnValue({
      QR_TOKEN_SECRET: 'test_qr_secret_min_32_characters_long_123456',
      JWT_SECRET: 'test_jwt_secret_min_32_characters_long_123456',
      NODE_ENV: 'test',
    } as unknown as configMod.AppConfig);

    tokenServiceMock = {
      signGuestSessionToken: vi.fn((payload: Record<string, unknown>) =>
        JSON.stringify(payload),
      ),
      signTempCustomerToken: vi.fn((payload: Record<string, unknown>) => `tc:${payload['sub']}`),
      verifyTempCustomerToken: vi.fn(),
    };

    tablesService = new TablesService(tokenServiceMock as unknown as TokenService);
    consoleTablesController = new ConsoleTablesController(tablesService);
    ordersService = new OrdersService();
    paymentsService = new PaymentsService();
  });

  it('1. joins Phone A and Phone B into ONE shared table_session and allocates deterministic Guest 1 / Guest 2 labels', async () => {
    const qrSig = tablesService.generateQrToken(TABLE_ID, 1);
    const qrToken = `${TABLE_ID}:1:${qrSig}`;

    // Simulated stateful tables, temp_customers, table_sessions, and table_session_participants
    const createdTempIds = [TEMP_A_ID, TEMP_B_ID];
    let openSession: {
      id: string;
      org_id: string;
      outlet_id: string;
      table_id: string;
      status: string;
      pax: number;
      opened_at: string;
      customer_id: string | null;
      temp_customer_id: string | null;
    } | null = null;
    const participants: Array<{
      id: string;
      diner_key: string;
      guest_number: number;
      display_label: string;
    }> = [];

    poolQueryMock.mockResolvedValue({
      rows: [
        {
          id: TABLE_ID,
          org_id: ORG_ID,
          outlet_id: OUTLET_ID,
          qr_token_version: 1,
          is_active: true,
          table_number: 'T10',
        },
      ],
    });

    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM tables') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: TABLE_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T10',
              qr_token_version: 1,
              active_session_id: openSession?.id ?? null,
              merged_into_table_id: null,
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO temp_customers')) {
        const nextTc = createdTempIds.shift()!;
        return { rows: [{ id: nextTc }] };
      }
      if (sql.includes('FROM table_sessions') && sql.includes("status = 'OPEN'")) {
        return { rows: openSession ? [openSession] : [] };
      }
      if (sql.includes('INSERT INTO table_sessions')) {
        if (openSession) {
          throw new Error('UNIQUE_VIOLATION: table_sessions_one_open_per_table_idx');
        }
        openSession = {
          id: SHARED_SESSION_ID,
          org_id: ORG_ID,
          outlet_id: OUTLET_ID,
          table_id: TABLE_ID,
          status: 'OPEN',
          pax: Number(params[6] ?? 2),
          opened_at: '2026-12-03T12:00:00Z',
          customer_id: (params[3] as string | null) ?? null,
          temp_customer_id: (params[4] as string | null) ?? null,
        };
        return { rows: [openSession] };
      }
      if (sql.includes('FROM table_session_participants') && sql.includes('diner_key = $3')) {
        const key = String(params[2]);
        const found = participants.find((p) => p.diner_key === key);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('MAX(guest_number)')) {
        const maxNum = participants.reduce((m, p) => Math.max(m, p.guest_number), 0);
        return { rows: [{ next_num: maxNum + 1 }] };
      }
      if (sql.includes('INSERT INTO table_session_participants')) {
        const key = String(params[3]);
        const guestNum = Number(params[4]);
        const label = String(params[5]);
        if (participants.some((p) => p.guest_number === guestNum)) {
          throw new Error('UNIQUE_VIOLATION: table_session_participants_session_guest_num_uq');
        }
        const row = {
          id: `part-${guestNum}`,
          diner_key: key,
          guest_number: guestNum,
          display_label: label,
        };
        participants.push(row);
        return { rows: [row] };
      }
      return { rows: [], rowCount: 1 };
    });

    const sessionA = await tablesService.openSession({ qr_token: qrToken, pax: 2 });
    const sessionB = await tablesService.openSession({ qr_token: qrToken, pax: 2 });

    expect(sessionA.id).toBe(SHARED_SESSION_ID);
    expect(sessionB.id).toBe(SHARED_SESSION_ID);
    expect(sessionA.tempCustomerId).toBe(TEMP_A_ID);
    expect(sessionB.tempCustomerId).toBe(TEMP_B_ID);
    expect((sessionA as { guestNumber?: number; dinerLabel?: string }).guestNumber).toBe(1);
    expect((sessionA as { dinerLabel?: string }).dinerLabel).toBe('Guest 1');
    expect((sessionB as { guestNumber?: number; dinerLabel?: string }).guestNumber).toBe(2);
    expect((sessionB as { dinerLabel?: string }).dinerLabel).toBe('Guest 2');

    // Only ONE table_sessions INSERT executed
    const sessionInserts = txQueryMock.mock.calls.filter(
      ([s]: [string]) => s.includes('INSERT INTO table_sessions'),
    );
    expect(sessionInserts).toHaveLength(1);
    expect(participants.map((p) => `${p.guest_number}:${p.display_label}`)).toEqual([
      '1:Guest 1',
      '2:Guest 2',
    ]);

    // Verify merged secondary table also joins primary table's OPEN session
    const mergedSig = tablesService.generateQrToken(MERGED_CHILD_TABLE_ID, 1);
    poolQueryMock.mockResolvedValueOnce({
      rows: [
        {
          id: MERGED_CHILD_TABLE_ID,
          org_id: ORG_ID,
          outlet_id: OUTLET_ID,
          qr_token_version: 1,
          is_active: true,
          table_number: 'T11',
        },
      ],
    });
    txQueryMock.mockImplementationOnce(async (sql: string) => {
      if (sql.includes('FROM tables') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: TABLE_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T10',
              qr_token_version: 1,
              active_session_id: SHARED_SESSION_ID,
              merged_into_table_id: null,
            },
            {
              id: MERGED_CHILD_TABLE_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T11',
              qr_token_version: 1,
              active_session_id: null,
              merged_into_table_id: TABLE_ID,
            },
          ],
        };
      }
      return { rows: [] };
    });
    // Re-attach normal implementation after the 1st query inside merged transaction
    createdTempIds.push('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    const sessionC = await tablesService.openSession({
      qr_token: `${MERGED_CHILD_TABLE_ID}:1:${mergedSig}`,
      pax: 1,
    });
    expect(sessionC.id).toBe(SHARED_SESSION_ID);
    expect((sessionC as { dinerLabel?: string }).dinerLabel).toBe('Guest 3');
  });

  it('2. isolates Phone A and Phone B orders in getMyOrders while Cashier consolidated session bill sees BOTH', async () => {
    const MENU_ITEM_ID = '55555555-5555-4555-8555-555555555555';
    const ORDER_A_ID = '77777777-7777-4777-8777-777777777771';
    const ORDER_B_ID = '77777777-7777-4777-8777-777777777772';

    const storedOrders: Array<{
      id: string;
      session_id: string;
      table_id: string;
      temp_customer_id: string | null;
      customer_id: string | null;
      diner_id: string;
      diner_label: string;
      status: string;
      payment_status: string;
      subtotal_paise: number;
      tax_paise: number;
      taxable_paise: number;
      cgst_paise: number;
      sgst_paise: number;
      total_paise: number;
    }> = [];
    const participants: Array<{
      id: string;
      diner_key: string;
      guest_number: number;
      display_label: string;
    }> = [
      { id: 'p1', diner_key: `temp:${TEMP_A_ID}`, guest_number: 1, display_label: 'Guest 1' },
      { id: 'p2', diner_key: `temp:${TEMP_B_ID}`, guest_number: 2, display_label: 'Guest 2' },
    ];
    let seq = 100;

    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT id FROM orders WHERE org_id = $1 AND idempotency_key = $2')) {
        return { rows: [] };
      }
      if (sql.includes('FROM table_sessions ts') && sql.includes('LEFT JOIN outlets')) {
        return {
          rows: [
            {
              id: SHARED_SESSION_ID,
              table_id: TABLE_ID,
              outlet_id: OUTLET_ID,
              status: 'OPEN',
              customer_id: 'other-signed-in-customer-uuid', // Phone A might be signed in -> Phone B must NOT inherit!
              temp_customer_id: TEMP_A_ID,
              billing_mode: 'PAY_AT_END',
              gst_regime: 'REGULAR',
              gst_mode: 'EXCLUSIVE',
              default_gst_rate_bps: 500,
            },
          ],
        };
      }
      if (sql.includes('FROM menu_items mi') || (sql.includes('FROM menu_items') && sql.includes('price_paise'))) {
        return {
          rows: [
            {
              id: MENU_ITEM_ID,
              name: 'Butter Naan',
              price_paise: 10000,
              is_available: true,
              is_active: true,
              outlet_id: OUTLET_ID,
              course_sequence: 2,
              prep_time_minutes: 10,
            },
          ],
        };
      }
      if (sql.includes('FROM item_availability') || sql.includes('FROM modifiers')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO order_counters')) {
        seq += 1;
        return { rows: [{ last_seq: seq }] };
      }
      if (sql.includes('SELECT id FROM table_sessions WHERE id = $1')) {
        return { rows: [{ id: SHARED_SESSION_ID }] };
      }
      if (sql.includes('FROM table_session_participants') && sql.includes('diner_key = $3')) {
        const key = String(params[2]);
        const p = participants.find((row) => row.diner_key === key);
        return { rows: p ? [p] : [] };
      }
      if (sql.includes('UPDATE table_session_participants')) {
        const nextLabel = String(params[1]);
        const partId = String(params[2]);
        const target = participants.find((row) => row.id === partId);
        if (target) target.display_label = nextLabel;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO orders')) {
        const id = storedOrders.length === 0 ? ORDER_A_ID : ORDER_B_ID;
        const orderRow = {
          id,
          session_id: SHARED_SESSION_ID,
          table_id: TABLE_ID,
          customer_id: (params[4] as string | null) ?? null,
          temp_customer_id: (params[5] as string | null) ?? null,
          diner_id: String(params[15]),
          diner_label: String(params[16]),
          status: 'CONFIRMED',
          payment_status: 'POSTPAID_OPEN',
          subtotal_paise: Number(params[17]),
          tax_paise: Number(params[18]),
          taxable_paise: Number(params[19]),
          cgst_paise: Number(params[20]),
          sgst_paise: Number(params[21]),
          total_paise: Number(params[24]),
        };
        storedOrders.push(orderRow);
        return { rows: [{ id }] };
      }
      if (sql.includes('SELECT id, course_sequence, prep_time_minutes')) {
        return { rows: [{ id: MENU_ITEM_ID, course_sequence: 2, prep_time_minutes: 10 }] };
      }
      if (sql.includes('FROM orders o') && sql.includes('o.id = $1')) {
        const oid = String(params[0]);
        const ord = storedOrders.find((o) => o.id === oid);
        return { rows: ord ? [{ ...ord, table_number: 'T10', order_number: 101 }] : [] };
      }
      if (sql.includes('FROM order_items oi') && sql.includes('oi.order_id = $1')) {
        return { rows: [] };
      }
      if (sql.includes('SELECT status FROM temp_customers')) {
        return { rows: [{ status: 'ACTIVE' }] };
      }
      if (sql.includes('FROM orders o') && sql.includes('o.temp_customer_id = $2')) {
        const tcId = String(params[1]);
        const matches = storedOrders.filter((o) => o.temp_customer_id === tcId);
        return { rows: matches.map((m) => ({ ...m, table_number: 'T10' })) };
      }
      if (sql.includes('FROM order_items oi') && sql.includes('oi.order_id = ANY')) {
        return { rows: [] };
      }
      if (sql.includes('FROM table_sessions ts') && sql.includes('ts.id = $1')) {
        return {
          rows: [
            {
              id: SHARED_SESSION_ID,
              outlet_id: OUTLET_ID,
              table_id: TABLE_ID,
              table_number: 'T10',
              status: 'OPEN',
              gst_regime: 'REGULAR',
              gst_mode: 'EXCLUSIVE',
              default_gst_rate_bps: 500,
            },
          ],
        };
      }
      if (sql.includes('FROM orders o') && sql.includes('AND o.session_id = $2')) {
        return {
          rows: storedOrders.map((o) => ({
            ...o,
            order_number: 101,
            display_id: o.id === ORDER_A_ID ? 'ORD-0101' : 'ORD-0102',
            payment_method: null,
            gst_mode: 'EXCLUSIVE',
            gst_regime: 'REGULAR',
            discount_paise: 0,
            tip_paise: 0,
            created_at: new Date(),
            paid_at: null,
          })),
        };
      }
      return { rows: [], rowCount: 1 };
    });

    // Phone A supplies optional guestName "Rahul"
    const orderA = await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: SHARED_SESSION_ID,
        idempotency_key: '10000000-0000-4000-8000-000000000001',
        guestName: 'Rahul',
        items: [{ menu_item_id: MENU_ITEM_ID, quantity: 1, modifiers: [], portion: 'FULL' }],
        order_type: 'DINE_IN',
        tip_paise: 0,
      },
      TEMP_A_ID,
      'CUSTOMER',
      { sessionId: SHARED_SESSION_ID, tempCustomerId: TEMP_A_ID },
    );
    expect(orderA.diner_label).toBe('Rahul');

    // Phone B places order WITHOUT guestName -> keeps deterministic Guest 2 and NEVER inherits session.customer_id
    const orderB = await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: SHARED_SESSION_ID,
        idempotency_key: '10000000-0000-4000-8000-000000000002',
        items: [{ menu_item_id: MENU_ITEM_ID, quantity: 1, modifiers: [], portion: 'FULL' }],
        order_type: 'DINE_IN',
        tip_paise: 0,
      },
      TEMP_B_ID,
      'CUSTOMER',
      { sessionId: SHARED_SESSION_ID, tempCustomerId: TEMP_B_ID },
    );
    expect(orderB.diner_label).toBe('Guest 2');
    expect(storedOrders[1]?.customer_id).toBeNull();
    expect(storedOrders[1]?.temp_customer_id).toBe(TEMP_B_ID);

    // Phone A's getMyOrders sees ONLY Phone A's order; Phone B's sees ONLY Phone B's order
    const phoneAOrders = await ordersService.getMyOrders(ORG_ID, {
      sessionId: SHARED_SESSION_ID,
      tempCustomerId: TEMP_A_ID,
    });
    const phoneBOrders = await ordersService.getMyOrders(ORG_ID, {
      sessionId: SHARED_SESSION_ID,
      tempCustomerId: TEMP_B_ID,
    });

    expect(phoneAOrders).toHaveLength(1);
    expect(phoneAOrders[0]!['id']).toBe(ORDER_A_ID);
    expect(phoneBOrders).toHaveLength(1);
    expect(phoneBOrders[0]!['id']).toBe(ORDER_B_ID);

    // Cashier consolidated session bill sees BOTH Phone A & Phone B orders on the shared table session
    const consolidatedBill = await paymentsService.getSessionBill(
      ORG_ID,
      SHARED_SESSION_ID,
      OUTLET_ID,
    );
    expect(consolidatedBill.orders).toHaveLength(2);
    expect(consolidatedBill.totals.totalPaise).toBe(21000);
  });

  it('3. enforces UNPAID_POSTPAID_BALANCE guard on cleanTableAndDissolve and RBAC on forceWriteOff', async () => {
    const unpaidRows = [
      { id: 'ord-unpaid-1', total_paise: 45000 },
      { id: 'ord-unpaid-2', total_paise: 15000 },
    ];

    txQueryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM tables WHERE id = $1')) {
        return { rows: [{ id: TABLE_ID, org_id: ORG_ID, outlet_id: OUTLET_ID, table_number: 'T10' }] };
      }
      if (sql.includes("payment_status = 'POSTPAID_OPEN'") && sql.includes('FOR UPDATE')) {
        return { rows: unpaidRows };
      }
      return { rows: [], rowCount: 1 };
    });

    // A) Standard clean blocked with 409 UNPAID_POSTPAID_BALANCE
    await expect(
      tablesService.cleanTableAndDissolve(ORG_ID, TABLE_ID, STAFF_ID, OUTLET_ID),
    ).rejects.toMatchObject({
      code: ErrorCode.UNPAID_POSTPAID_BALANCE,
      status: 409,
      details: { unpaidOrderCount: 2, unpaidTotalPaise: 60000 },
      message:
        'Cannot clean table with unpaid Pay-at-End balance. Settle bill first or require Manager write-off.',
    });

    // B) CAPTAIN & WAITER rejected with 403 Forbidden even when sending forceWriteOff: true
    for (const role of ['CAPTAIN', 'WAITER'] as const) {
      await expect(
        consoleTablesController.cleanTable(
          { sub: STAFF_ID, org: ORG_ID, outletId: OUTLET_ID, role } as never,
          TABLE_ID,
          { forceWriteOff: true, writeOffReason: 'Trying override without permission' },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN, status: 403 });
    }

    // C) MANAGER with short reason rejected with 400
    await expect(
      consoleTablesController.cleanTable(
        { sub: STAFF_ID, org: ORG_ID, outletId: OUTLET_ID, role: 'MANAGER' } as never,
        TABLE_ID,
        { forceWriteOff: true, writeOffReason: 'no' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR, status: 400 });

    // D) MANAGER with valid reason writes off unpaid orders as CANCELLED (not BILLED) & logs POSTPAID_UNPAID_WRITE_OFF
    txQueryMock.mockClear();
    const mgrResult = await consoleTablesController.cleanTable(
      { sub: STAFF_ID, org: ORG_ID, outletId: OUTLET_ID, role: 'MANAGER' } as never,
      TABLE_ID,
      { forceWriteOff: true, writeOffReason: 'Guest left without settling ₹600 tab' },
    );

    expect(mgrResult.cleaned).toBe(true);
    const writeOffCancelUpdate = txQueryMock.mock.calls.find(
      ([s]: [string]) => s.includes("SET status = 'CANCELLED'") && s.includes('ANY($2::uuid[])'),
    );
    expect(writeOffCancelUpdate).toBeDefined();
    expect(writeOffCancelUpdate?.[1]).toEqual([ORG_ID, ['ord-unpaid-1', 'ord-unpaid-2']]);

    const writeOffAuditCall = txQueryMock.mock.calls.find(
      ([s]: [string]) => s.includes('INSERT INTO audit_logs') && s.includes("'POSTPAID_UNPAID_WRITE_OFF'"),
    );
    expect(writeOffAuditCall).toBeDefined();
    const auditMeta = JSON.parse(String(writeOffAuditCall?.[1]?.[3] ?? '{}')) as Record<string, unknown>;
    expect(auditMeta['actor_staff_id']).toBe(STAFF_ID);
    expect(auditMeta['unpaidTotalPaise']).toBe(60000);
    expect(auditMeta['writeOffReason']).toBe('Guest left without settling ₹600 tab');
  });

  it('4. auto-cancels parent order and zeroes POSTPAID_OPEN totals when voiding the last remaining item', async () => {
    const ORDER_ID = '88888888-8888-4888-8888-888888888888';
    const LAST_ITEM_ID = '99999999-9999-4999-8999-999999999999';

    poolQueryMock.mockResolvedValue({ rows: [{ org_id: ORG_ID }] });

    txQueryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM order_items oi') && sql.includes('FOR UPDATE OF o, oi')) {
        return {
          rows: [
            {
              id: LAST_ITEM_ID,
              order_id: ORDER_ID,
              menu_item_id: 'menu-1',
              name_snapshot: 'Paneer Tikka',
              status: 'CONFIRMED',
              unit_price_paise: 30000,
              quantity: 1,
              line_total_paise: 30000,
              started_at: null,
              fired_at: null,
              outlet_id: OUTLET_ID,
              order_status: 'CONFIRMED',
              payment_status: PaymentStatus.POSTPAID_OPEN,
              payment_method: 'PAY_AT_END',
              session_id: SHARED_SESSION_ID,
              subtotal_paise: 30000,
              tax_paise: 1500,
              discount_paise: 0,
              tip_paise: 500,
              total_paise: 32000,
              session_status: 'OPEN',
            },
          ],
        };
      }
      if (sql.includes('SELECT id, line_total_paise, status') && sql.includes('FROM order_items')) {
        return {
          rows: [{ id: LAST_ITEM_ID, line_total_paise: 30000, status: 'CONFIRMED' }],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const result = await ordersService.voidOrderItem(
      ORG_ID,
      ORDER_ID,
      LAST_ITEM_ID,
      { reason: 'Guest cancelled entire dish before prep' },
      STAFF_ID,
      OUTLET_ID,
    );

    expect(result.voided).toBe(true);
    expect(result.orderAutoCancelled).toBe(true);
    expect(result.updatedOrderTotals).toEqual({
      subtotalPaise: 0,
      taxPaise: 0,
      totalPaise: 0,
    });

    const zeroOrderUpdate = txQueryMock.mock.calls.find(
      ([s]: [string]) =>
        s.includes('subtotal_paise = 0') &&
        s.includes('taxable_paise = 0') &&
        s.includes('cgst_paise = 0') &&
        s.includes('sgst_paise = 0') &&
        s.includes('tax_paise = 0') &&
        s.includes('total_paise = 0') &&
        s.includes("status = 'CANCELLED'"),
    );
    expect(zeroOrderUpdate).toBeDefined();

    const autoCancelAudit = txQueryMock.mock.calls.find(
      ([s]: [string]) =>
        s.includes('INSERT INTO audit_logs') && s.includes("'ORDER_AUTO_CANCELLED_ALL_ITEMS_VOIDED'"),
    );
    expect(autoCancelAudit).toBeDefined();

    const orderUpdatedOutbox = txQueryMock.mock.calls.find(
      ([s]: [string]) => s.includes('INSERT INTO outbox_events') && s.includes("'order.updated'"),
    );
    expect(orderUpdatedOutbox).toBeDefined();

    const kdsSyncOutbox = txQueryMock.mock.calls.find(
      ([s]: [string]) => s.includes('INSERT INTO outbox_events') && s.includes("'kds.sync_required'"),
    );
    expect(kdsSyncOutbox).toBeDefined();
  });
});
