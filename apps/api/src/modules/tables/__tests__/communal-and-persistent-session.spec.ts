import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import * as dbClient from '../../../db/client.js';
import * as configMod from '../../../config/config.js';
import { TablesService } from '../tables.service.js';
import { PaymentsService } from '../../payments/payments.service.js';
import {
  ErrorCode,
  PaymentStatus,
  PaymentTenderMethod,
  TableFloorState,
  TableSharingMode,
} from '@dineflow/contracts';
import type { TokenService } from '../../auth/token.service.js';

describe('Fix Phase 4: Shared Communal Table Mode, Live Occupancy, Persistent Resume & Multi-Table Clean', () => {
  const ORG_ID = '11111111-1111-4111-8111-111111111111';
  const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
  const TABLE_4_ID = '33333333-3333-4333-8333-333333333304';
  const TABLE_5_ID = '33333333-3333-4333-8333-333333333305';
  const SESSION_4_ID = '44444444-4444-4444-8444-444444444404';
  const SESSION_5_ID = '44444444-4444-4444-8444-444444444405';
  const TEMP_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const TEMP_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const CUSTOMER_1_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const ORDER_1_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const ORDER_2_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
  const ITEM_1_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
  const ITEM_2_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
  const STAFF_ID = '66666666-6666-4666-8666-666666666666';
  const PAYMENT_1_ID = '77777777-7777-4777-8777-777777777701';

  let txQueryMock: ReturnType<typeof vi.fn>;
  let poolQueryMock: ReturnType<typeof vi.fn>;
  let tokenServiceMock: {
    signGuestSessionToken: ReturnType<typeof vi.fn>;
    signTempCustomerToken: ReturnType<typeof vi.fn>;
    verifyTempCustomerToken: ReturnType<typeof vi.fn>;
  };
  let tablesService: TablesService;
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
      signGuestSessionToken: vi.fn((payload: Record<string, unknown>) => JSON.stringify(payload)),
      signTempCustomerToken: vi.fn((payload: Record<string, unknown>) => `tc:${payload['sub']}`),
      verifyTempCustomerToken: vi.fn(),
    };

    tablesService = new TablesService(tokenServiceMock as unknown as TokenService);
    paymentsService = new PaymentsService();
  });

  it('1. scanning QR immediately transitions AVAILABLE -> OCCUPIED and tracks live activeDeviceCount 1 -> 2 across outbox events', async () => {
    const qrSig = tablesService.generateQrToken(TABLE_4_ID, 1);
    const qrToken = `${TABLE_4_ID}:1:${qrSig}`;

    let tableState: string = TableFloorState.AVAILABLE;
    let activeSessionId: string | null = null;
    const tempIdsToIssue = [TEMP_A_ID, TEMP_B_ID];
    const openSession = {
      id: SESSION_4_ID,
      org_id: ORG_ID,
      outlet_id: OUTLET_ID,
      table_id: TABLE_4_ID,
      table_number: 'T04',
      floor_state: TableFloorState.AVAILABLE,
      status: 'OPEN',
      pax: 2,
      opened_at: '2026-12-04T06:00:00.000Z',
      customer_id: null as string | null,
      temp_customer_id: null as string | null,
    };
    const participants: Array<{
      id: string;
      diner_key: string;
      guest_number: number;
      display_label: string;
      status: string;
    }> = [];
    const outboxEvents: Array<{ event_type: string; payload: Record<string, unknown> }> = [];

    poolQueryMock.mockResolvedValue({
      rows: [
        {
          id: TABLE_4_ID,
          org_id: ORG_ID,
          outlet_id: OUTLET_ID,
          qr_token_version: 1,
          is_active: true,
          table_number: 'T04',
          merged_into_table_id: null,
          floor_state: TableFloorState.AVAILABLE,
        },
      ],
    });

    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT qr_token_version, id, org_id, outlet_id, table_number') && sql.includes('FROM tables')) {
        return {
          rows: [
            {
              id: TABLE_4_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T04',
              is_active: true,
              merged_into_table_id: null,
              qr_token_version: 1,
              active_session_id: activeSessionId,
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO temp_customers')) {
        return { rows: [{ id: tempIdsToIssue.shift()! }] };
      }
      if (sql.includes('INSERT INTO temp_customer_tables') && sql.includes('ON CONFLICT')) {
        return { rows: [] };
      }
      if (sql.includes('FROM table_sessions') && sql.includes("status = 'OPEN'") && sql.includes('FOR UPDATE')) {
        return { rows: activeSessionId ? [{ ...openSession, floor_state: tableState }] : [] };
      }
      if (sql.includes('INSERT INTO table_sessions')) {
        activeSessionId = SESSION_4_ID;
        return { rows: [openSession] };
      }
      if (sql.includes('SELECT id, diner_key, guest_number, display_label FROM table_session_participants') && sql.includes('FOR UPDATE')) {
        const dk = String(params[1]);
        const found = participants.find((p) => p.diner_key === dk);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('FROM table_session_participants') && sql.includes('FOR UPDATE')) {
        return { rows: participants.map((p) => ({ diner_key: p.diner_key, guest_number: p.guest_number })) };
      }
      if (sql.includes('COALESCE(MAX(guest_number), 0)')) {
        return { rows: [{ next_num: participants.length + 1 }] };
      }
      if (sql.includes('INSERT INTO table_session_participants')) {
        const dk = String(params[3]);
        const guestNum = Number(params[4]);
        const label = String(params[5]);
        const row = {
          id: `tsp-${guestNum}`,
          diner_key: dk,
          guest_number: guestNum,
          display_label: label,
          status: 'ACTIVE',
        };
        participants.push(row);
        return { rows: [row] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS cnt') && sql.includes('table_session_participants')) {
        return { rows: [{ cnt: participants.filter((p) => p.status === 'ACTIVE').length }] };
      }
      if (sql.includes('UPDATE tables') && sql.includes('floor_state =')) {
        tableState = tableState === 'BILL_REQUESTED' ? 'BILL_REQUESTED' : 'OCCUPIED';
        activeSessionId = String(params[2]);
        return { rows: [{ floor_state: tableState }] };
      }
      if (sql.includes('INSERT INTO outbox_events')) {
        outboxEvents.push({
          event_type: 'table.state_changed',
          payload: JSON.parse(String(params[2])),
        });
        return { rows: [] };
      }
      if (sql.includes('UPDATE temp_customers SET active_table_id')) {
        return { rows: [] };
      }
      if (sql.includes('SELECT id, table_session_id, diner_key, guest_number')) {
        return {
          rows: participants.map((p) => ({
            id: p.id,
            table_session_id: SESSION_4_ID,
            diner_key: p.diner_key,
            guest_number: p.guest_number,
            display_label: p.display_label,
            status: p.status,
            customer_id: null,
            temp_customer_id: null,
          })),
        };
      }
      if (sql.includes('FROM tables t') && sql.includes('LEFT JOIN outlets')) {
        return {
          rows: [
            {
              id: TABLE_4_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T04',
              table_label: null,
              capacity: 4,
              qr_token_version: 1,
              section: 'Main',
              floor_state: tableState,
              state_changed_at: '2026-12-04T06:00:00.000Z',
              active_session_id: activeSessionId,
              merged_into_table_id: null,
              merged_into_table_number: null,
              merged_child_table_ids: [],
              merged_child_table_numbers: [],
              combined_capacity: 4,
              attention_threshold_minutes: 45,
              bill_attention_threshold_minutes: 15,
              table_sharing_mode: TableSharingMode.SHARED_COMMUNAL,
              open_sessions_count: activeSessionId ? 1 : 0,
              active_guest_pax: 2,
              first_opened_at: '2026-12-04T06:00:00.000Z',
              needs_cleaning: false,
              upcoming_reservation: null,
              active_device_count: participants.length,
              active_participants: participants.map((p) => ({
                id: p.id,
                dinerKey: p.diner_key,
                guestNumber: p.guest_number,
                displayLabel: p.display_label,
                status: 'ACTIVE',
                orderCount: 0,
                unpaidTotalPaise: 0,
              })),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const scan1 = await tablesService.openOrResumeScopedSession(qrToken, 2);
    expect(scan1.id).toBe(SESSION_4_ID);
    expect(scan1.activeDeviceCount).toBe(1);
    expect(scan1.dinerLabel).toBe('Guest 1');
    expect(tableState).toBe('OCCUPIED');
    expect(outboxEvents[0]?.payload['activeDeviceCount']).toBe(1);
    expect(outboxEvents[0]?.payload['floorState']).toBe('OCCUPIED');

    const scan2 = await tablesService.openOrResumeScopedSession(qrToken, 2);
    expect(scan2.id).toBe(SESSION_4_ID);
    expect(scan2.activeDeviceCount).toBe(2);
    expect(scan2.dinerLabel).toBe('Guest 2');
    expect(outboxEvents[1]?.payload['activeDeviceCount']).toBe(2);

    const floor = await tablesService.getFloorOverview(ORG_ID, OUTLET_ID);
    expect(floor[0]['table_sharing_mode']).toBe(TableSharingMode.SHARED_COMMUNAL);
    expect(floor[0]['active_device_count']).toBe(2);
    expect(Array.isArray(floor[0]['active_participants'])).toBe(true);
    expect((floor[0]['active_participants'] as unknown[]).length).toBe(2);
  });

  it('2. persistent resume keeps T05 active after cleaning T04, then returns ALL_TABLES_CLEANED only after T05 is also cleaned', async () => {
    const activeTablesSet = new Set<string>([TABLE_4_ID, TABLE_5_ID]);
    const sessionStatusMap: Record<string, 'OPEN' | 'CLOSED'> = {
      [SESSION_4_ID]: 'OPEN',
      [SESSION_5_ID]: 'OPEN',
    };
    let tempStatus: 'ACTIVE' | 'DISSOLVED' = 'ACTIVE';

    poolQueryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('resolve_active_temp_customer')) {
        if (tempStatus !== 'ACTIVE') return { rows: [] };
        return {
          rows: [
            {
              id: TEMP_A_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              active_table_id: activeTablesSet.has(TABLE_4_ID) ? TABLE_4_ID : TABLE_5_ID,
            },
          ],
        };
      }
      return { rows: [] };
    });

    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      // getTableInTx (params = [tableId, orgId])
      if (sql.includes('FROM tables WHERE id = $1 AND org_id = $2')) {
        const tid = String(params[0]);
        return {
          rows: [
            {
              id: tid,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: tid === TABLE_4_ID ? 'T04' : 'T05',
              floor_state: 'OCCUPIED',
              active_session_id: tid === TABLE_4_ID ? SESSION_4_ID : SESSION_5_ID,
              merged_into_table_id: null,
              is_active: true,
            },
          ],
        };
      }
      if (sql.includes('SELECT status FROM temp_customers')) {
        return { rows: [{ status: tempStatus }] };
      }
      if (sql.includes('SELECT o.id, o.total_paise') && sql.includes("o.payment_status = 'POSTPAID_OPEN'")) {
        return { rows: [] };
      }
      if (sql.includes('SELECT DISTINCT temp_customer_id FROM (')) {
        return { rows: tempStatus === 'ACTIVE' ? [{ temp_customer_id: TEMP_A_ID }] : [] };
      }
      if (sql.includes('UPDATE temp_customer_tables') && sql.includes("SET status = 'CLEANED'")) {
        const tid = String(params[1]);
        activeTablesSet.delete(tid);
        return { rows: [] };
      }
      if (sql.includes('WITH closed_sessions AS')) {
        const tid = String(params[1]);
        const sid = tid === TABLE_4_ID ? SESSION_4_ID : SESSION_5_ID;
        sessionStatusMap[sid] = 'CLOSED';
        return { rows: [{ id: sid }] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS remaining') && sql.includes('FROM temp_customer_tables')) {
        return { rows: [{ remaining: activeTablesSet.size }] };
      }
      if (sql.includes('UPDATE temp_customers') && sql.includes("SET status = 'DISSOLVED'")) {
        tempStatus = 'DISSOLVED';
        return { rows: [] };
      }
      if (sql.includes('UPDATE table_sessions') && sql.includes("SET status = 'CLOSED'")) {
        return { rows: [] };
      }

      // resumeCustomerSession queries:
      if (sql.includes('UPDATE table_session_participants') && sql.includes('SET last_seen_at = now()')) {
        return { rows: [] };
      }
      if (sql.includes('FROM table_sessions ts') && sql.includes("ts.status = 'OPEN'")) {
        const open = [];
        if (sessionStatusMap[SESSION_4_ID] === 'OPEN') {
          open.push({
            session_id: SESSION_4_ID,
            outlet_id: OUTLET_ID,
            table_id: TABLE_4_ID,
            table_number: 'T04',
            floor_state: 'OCCUPIED',
            table_sharing_mode: TableSharingMode.PRIVATE_PARTY,
            opened_at: '2026-12-04T06:00:00.000Z',
            guest_number: 1,
            diner_label: 'Guest 1',
            is_primary_hint: 1,
          });
        }
        if (sessionStatusMap[SESSION_5_ID] === 'OPEN') {
          open.push({
            session_id: SESSION_5_ID,
            outlet_id: OUTLET_ID,
            table_id: TABLE_5_ID,
            table_number: 'T05',
            floor_state: 'OCCUPIED',
            table_sharing_mode: TableSharingMode.PRIVATE_PARTY,
            opened_at: '2026-12-04T06:05:00.000Z',
            guest_number: 1,
            diner_label: 'Guest 1',
            is_primary_hint: 0,
          });
        }
        return { rows: open };
      }
      if (sql.includes('FROM orders o') && sql.includes('WHERE o.org_id = $1') && sql.includes('o.session_id = ANY')) {
        return {
          rows:
            sessionStatusMap[SESSION_5_ID] === 'OPEN'
              ? [
                  {
                    id: ORDER_1_ID,
                    org_id: ORG_ID,
                    outlet_id: OUTLET_ID,
                    table_id: TABLE_5_ID,
                    session_id: SESSION_5_ID,
                    temp_customer_id: TEMP_A_ID,
                    status: 'CONFIRMED',
                    payment_status: 'POSTPAID_OPEN',
                    table_number: 'T05',
                    total_paise: 52500,
                  },
                ]
              : [],
        };
      }
      if (sql.includes('FROM order_items oi')) {
        return {
          rows: [{ id: ITEM_1_ID, order_id: ORDER_1_ID, name_snapshot: 'Butter Chicken', quantity: 1, price_paise: 50000 }],
        };
      }
      return { rows: [] };
    });

    // Before cleaning either table -> T04 + T05 active
    const initialResume = await tablesService.resumeCustomerSession({ callerTempCustomerId: TEMP_A_ID });
    expect(initialResume.active).toBe(true);
    expect(initialResume.activeTables.map((t) => t.tableNumber)).toEqual(['T04', 'T05']);

    // Waiter cleans T04 only -> T05 stays active, temp customer NOT dissolved
    const cleanT4 = await tablesService.cleanTableAndDissolve(ORG_ID, TABLE_4_ID, STAFF_ID, OUTLET_ID);
    expect(cleanT4.stillActiveOtherTablesCount).toBe(1);
    expect(cleanT4.dissolvedTempCustomerIds).toEqual([]);
    expect(tempStatus).toBe('ACTIVE');

    const resumeAfterT4 = await tablesService.resumeCustomerSession({ callerTempCustomerId: TEMP_A_ID });
    expect(resumeAfterT4.active).toBe(true);
    expect(resumeAfterT4.activeTables.map((t) => t.tableNumber)).toEqual(['T05']);
    expect(resumeAfterT4.orders).toHaveLength(1);

    // Waiter cleans T05 -> temp customer dissolved cleanly -> ALL_TABLES_CLEANED
    const cleanT5 = await tablesService.cleanTableAndDissolve(ORG_ID, TABLE_5_ID, STAFF_ID, OUTLET_ID);
    expect(cleanT5.stillActiveOtherTablesCount).toBe(0);
    expect(cleanT5.dissolvedTempCustomerIds).toContain(TEMP_A_ID);
    expect(tempStatus).toBe('DISSOLVED');

    const resumeAfterT5 = await tablesService.resumeCustomerSession({ callerTempCustomerId: TEMP_A_ID });
    expect(resumeAfterT5.active).toBe(false);
    expect(resumeAfterT5.reason).toBe('ALL_TABLES_CLEANED');
    expect(resumeAfterT5.dissolved).toBe(true);
  });

  it('3. logged-in customer_id resumes active session and isolates private orders from strangers on the same table', async () => {
    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('UPDATE table_session_participants') && sql.includes('SET last_seen_at = now()')) {
        return { rows: [] };
      }
      if (sql.includes('FROM table_sessions ts') && sql.includes("ts.status = 'OPEN'")) {
        return {
          rows: [
            {
              session_id: SESSION_5_ID,
              outlet_id: OUTLET_ID,
              table_id: TABLE_5_ID,
              table_number: 'T05',
              floor_state: 'OCCUPIED',
              table_sharing_mode: TableSharingMode.SHARED_COMMUNAL,
              opened_at: '2026-12-04T06:00:00.000Z',
              guest_number: 1,
              diner_label: 'Rohan',
              is_primary_hint: 0,
            },
          ],
        };
      }
      if (sql.includes('FROM orders o') && sql.includes('WHERE o.org_id = $1') && sql.includes('o.session_id = ANY')) {
        expect(params[2]).toBe(CUSTOMER_1_ID);
        expect(params[3]).toBeNull();
        return {
          rows: [
            {
              id: ORDER_1_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_id: TABLE_5_ID,
              session_id: SESSION_5_ID,
              customer_id: CUSTOMER_1_ID,
              status: 'CONFIRMED',
              payment_status: 'POSTPAID_OPEN',
              table_number: 'T05',
              total_paise: 31500,
            },
          ],
        };
      }
      if (sql.includes('FROM order_items oi')) {
        return {
          rows: [{ id: ITEM_1_ID, order_id: ORDER_1_ID, name_snapshot: 'Paneer Tikka', quantity: 1, price_paise: 30000 }],
        };
      }
      return { rows: [] };
    });

    const resumed = await tablesService.resumeCustomerSession({
      callerCustomerId: CUSTOMER_1_ID,
      callerOrgId: ORG_ID,
    });

    expect(resumed.active).toBe(true);
    expect(resumed.dinerLabel).toBe('Rohan');
    expect(resumed.tableSharingMode).toBe(TableSharingMode.SHARED_COMMUNAL);
    expect(resumed.orders).toHaveLength(1);
    expect((resumed.orders[0] as Record<string, unknown>)['id']).toBe(ORDER_1_ID);
  });

  it('4. SHARED_COMMUNAL billing isolates Stranger 1 vs Stranger 2 bills, keeps table OCCUPIED until all guests settle & clear, and blocks unpaid Clear Guest', async () => {
    let tableState: string = TableFloorState.OCCUPIED;
    let sessionStatus: 'OPEN' | 'CLOSED' = 'OPEN';
    const orderRows = [
      {
        id: ORDER_1_ID,
        org_id: ORG_ID,
        outlet_id: OUTLET_ID,
        table_id: TABLE_5_ID,
        session_id: SESSION_5_ID,
        order_number: 401,
        display_id: 'ORD-401',
        customer_id: null as string | null,
        temp_customer_id: TEMP_A_ID,
        diner_id: 'diner-a',
        diner_label: 'Guest 1',
        status: 'CONFIRMED',
        payment_status: 'POSTPAID_OPEN',
        payment_method: null as string | null,
        subtotal_paise: 20000,
        taxable_paise: 20000,
        cgst_paise: 500,
        sgst_paise: 500,
        tax_paise: 1000,
        gst_mode: 'EXCLUSIVE',
        gst_regime: 'REGULAR',
        discount_paise: 0,
        tip_paise: 0,
        total_paise: 21000,
        created_at: new Date('2026-12-04T06:00:00.000Z'),
        paid_at: null as Date | null,
      },
      {
        id: ORDER_2_ID,
        org_id: ORG_ID,
        outlet_id: OUTLET_ID,
        table_id: TABLE_5_ID,
        session_id: SESSION_5_ID,
        order_number: 402,
        display_id: 'ORD-402',
        customer_id: null as string | null,
        temp_customer_id: TEMP_B_ID,
        diner_id: 'diner-b',
        diner_label: 'Guest 2',
        status: 'CONFIRMED',
        payment_status: 'POSTPAID_OPEN',
        payment_method: null as string | null,
        subtotal_paise: 10000,
        taxable_paise: 10000,
        cgst_paise: 250,
        sgst_paise: 250,
        tax_paise: 500,
        gst_mode: 'EXCLUSIVE',
        gst_regime: 'REGULAR',
        discount_paise: 0,
        tip_paise: 0,
        total_paise: 10500,
        created_at: new Date('2026-12-04T06:05:00.000Z'),
        paid_at: null as Date | null,
      },
    ];
    const participants = [
      {
        id: 'tsp-g1',
        table_session_id: SESSION_5_ID,
        diner_key: `temp:${TEMP_A_ID}`,
        guest_number: 1,
        display_label: 'Guest 1',
        customer_id: null,
        temp_customer_id: TEMP_A_ID,
        status: 'ACTIVE',
      },
      {
        id: 'tsp-g2',
        table_session_id: SESSION_5_ID,
        diner_key: `temp:${TEMP_B_ID}`,
        guest_number: 2,
        display_label: 'Guest 2',
        customer_id: null,
        temp_customer_id: TEMP_B_ID,
        status: 'ACTIVE',
      },
    ];
    const tenders: Array<Record<string, unknown>> = [];

    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM table_sessions ts') && sql.includes('JOIN tables t')) {
        return {
          rows: [
            {
              id: SESSION_5_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_id: TABLE_5_ID,
              status: sessionStatus,
              opened_at: new Date('2026-12-04T06:00:00.000Z'),
              table_number: 'T05',
              table_label: null,
              floor_state: tableState,
              outlet_name: 'Main',
              billing_mode: 'PAY_AT_END',
              table_sharing_mode: TableSharingMode.SHARED_COMMUNAL,
              gst_regime: 'REGULAR',
              gst_mode: 'EXCLUSIVE',
              default_gst_rate_bps: 500,
              gstin: null,
              fssai_number: null,
              upi_vpa: null,
              upi_merchant_name: null,
            },
          ],
        };
      }
      if (sql.includes('FROM orders o') && sql.includes('WHERE o.org_id = $1') && sql.includes('AND o.session_id = $2')) {
        return { rows: orderRows };
      }
      if (sql.includes('FROM order_items')) {
        return {
          rows: [
            { id: ITEM_1_ID, order_id: ORDER_1_ID, menu_item_id: 'mi-1', name_snapshot: 'Dal Makhani', quantity: 1, unit_price_paise: 20000, gst_rate_bps: 500, cgst_paise: 500, sgst_paise: 500, line_total_paise: 21000, status: 'CONFIRMED' },
            { id: ITEM_2_ID, order_id: ORDER_2_ID, menu_item_id: 'mi-2', name_snapshot: 'Masala Chai', quantity: 1, unit_price_paise: 10000, gst_rate_bps: 500, cgst_paise: 250, sgst_paise: 250, line_total_paise: 10500, status: 'CONFIRMED' },
          ],
        };
      }
      if (sql.includes('FROM table_session_participants') && sql.includes('table_session_id = $2') && !sql.includes('FOR UPDATE OF tsp')) {
        return { rows: participants };
      }
      if (sql.includes('FROM bill_splits')) return { rows: [] };
      if (sql.includes('FROM payment_tenders')) return { rows: tenders };
      if (sql.includes('FROM table_sessions ts') && sql.includes('ts.outlet_id = $2')) return { rows: [] };
      if (sql.includes('SELECT id FROM payments')) return { rows: [] };
      if (sql.includes('INSERT INTO payments')) {
        return { rows: [{ id: PAYMENT_1_ID, status: 'PAID' }] };
      }
      if (sql.includes('INSERT INTO payment_tenders')) {
        tenders.push({ id: `pt-${tenders.length + 1}`, method: params[4], amount_paise: params[5], created_at: new Date('2026-12-04T06:10:00.000Z') });
        return { rows: [{ id: `pt-${tenders.length}` }] };
      }
      if (sql.includes('UPDATE orders') && sql.includes("SET status = CASE WHEN status IN")) {
        const ids = (params[1] as string[]) ?? [];
        for (const o of orderRows) {
          if (ids.includes(o.id)) {
            o.payment_status = 'PAID';
            o.payment_method = 'MULTI_TENDER';
          }
        }
        return { rows: [] };
      }
      if (sql.includes('WITH settled_order AS')) {
        const ordId = String(params[0]);
        const settlingOrder = orderRows.find((o) => o.id === ordId);
        const remainingUnpaid = orderRows.filter((o) => o.payment_status === 'POSTPAID_OPEN').length;
        const otherActive = participants.filter((p) => {
          if (p.status !== 'ACTIVE') return false;
          if (settlingOrder?.temp_customer_id && p.temp_customer_id === settlingOrder.temp_customer_id) return false;
          return true;
        }).length;
        if (remainingUnpaid === 0 && otherActive === 0) {
          tableState = TableFloorState.DIRTY;
          return { rows: [{ id: TABLE_5_ID, outlet_id: OUTLET_ID, table_number: 'T05' }] };
        }
        return { rows: [] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS cnt') && sql.includes('table_session_participants')) {
        return { rows: [{ cnt: participants.filter((p) => p.status === 'ACTIVE').length }] };
      }
      if (sql.includes('FROM tables WHERE id = $1 AND org_id = $2')) {
        return {
          rows: [
            {
              id: TABLE_5_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_number: 'T05',
              floor_state: tableState,
              active_session_id: SESSION_5_ID,
              merged_into_table_id: null,
              is_active: true,
            },
          ],
        };
      }
      if (sql.includes('FROM table_session_participants tsp') && sql.includes('FOR UPDATE OF tsp')) {
        const pid = String(params[0]);
        const found = participants.find((p) => p.id === pid);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('FROM orders') && sql.includes("payment_status = 'POSTPAID_OPEN'") && sql.includes('customer_id = $3')) {
        const tempId = String(params[3] || '');
        const matching = orderRows.filter((o) => o.payment_status === 'POSTPAID_OPEN' && o.temp_customer_id === tempId);
        return { rows: matching };
      }
      if (sql.includes('UPDATE table_session_participants') && sql.includes("SET status = 'CLEARED'")) {
        const pid = String(params[0]);
        const p = participants.find((x) => x.id === pid);
        if (p) p.status = 'CLEARED';
        return { rows: [] };
      }
      if (sql.includes('SELECT id, payment_status, status') && sql.includes('FROM orders') && sql.includes('session_id = $2')) {
        return { rows: orderRows };
      }
      if (sql.includes("UPDATE table_sessions SET status = 'CLOSED'")) {
        sessionStatus = 'CLOSED';
        return { rows: [] };
      }
      if (sql.includes('UPDATE tables') && sql.includes('SET floor_state =')) {
        tableState = String(params[2] ?? params[1]);
        return { rows: [] };
      }
      return { rows: [] };
    });

    const bill = await paymentsService.getSessionBill(ORG_ID, SESSION_5_ID);
    expect(bill.tableSharingMode).toBe(TableSharingMode.SHARED_COMMUNAL);
    expect(bill.participantBills).toHaveLength(2);
    expect(bill.participantBills[0]!.remainingBalancePaise).toBe(21000);
    expect(bill.participantBills[1]!.remainingBalancePaise).toBe(10500);

    // 1. Settle ONLY Guest 1's bill -> Guest 2 remains POSTPAID_OPEN, table stays OCCUPIED
    const settleG1 = await paymentsService.settleMultiTender(ORG_ID, STAFF_ID, {
      sessionId: SESSION_5_ID,
      participantId: 'tsp-g1',
      tenders: [{ method: PaymentTenderMethod.CASH, amountPaise: 21000 }],
    });
    expect(settleG1.paidPaise).toBe(21000);
    expect(settleG1.remainingBalancePaise).toBe(10500);
    expect(settleG1.settledOrderIds).toEqual([ORDER_1_ID]);
    expect(orderRows[0]!.payment_status).toBe('PAID');
    expect(orderRows[1]!.payment_status).toBe('POSTPAID_OPEN');
    expect(tableState).toBe('OCCUPIED');

    // 2. Trying to clear Guest 2 before Guest 2 pays -> 409 UNPAID_POSTPAID_BALANCE
    await expect(
      tablesService.clearTableParticipant(ORG_ID, TABLE_5_ID, 'tsp-g2', STAFF_ID, OUTLET_ID),
    ).rejects.toMatchObject({ code: ErrorCode.UNPAID_POSTPAID_BALANCE, status: 409 });

    // 3. Clear Guest 1 (settled) -> Guest 2 remains ACTIVE -> table stays OCCUPIED
    const clearedG1 = await tablesService.clearTableParticipant(ORG_ID, TABLE_5_ID, 'tsp-g1', STAFF_ID, OUTLET_ID);
    expect(clearedG1.activeDeviceCount).toBe(1);
    expect(clearedG1.floorState).toBe('OCCUPIED');

    // 4. Settle Guest 2's bill -> last diner on communal table settled -> table flips DIRTY
    const settleG2 = await paymentsService.settleMultiTender(ORG_ID, STAFF_ID, {
      sessionId: SESSION_5_ID,
      participantId: 'tsp-g2',
      tenders: [{ method: PaymentTenderMethod.COUNTER_UPI, amountPaise: 10500 }],
    });
    expect(settleG2.remainingBalancePaise).toBe(0);
    expect(tableState).toBe('DIRTY');

    // 5. Clear Guest 2 -> 0 active participants remain -> stays DIRTY & closes OPEN session
    const clearedG2 = await tablesService.clearTableParticipant(ORG_ID, TABLE_5_ID, 'tsp-g2', STAFF_ID, OUTLET_ID);
    expect(clearedG2.activeDeviceCount).toBe(0);
    expect(clearedG2.floorState).toBe('DIRTY');
    expect(sessionStatus).toBe('CLOSED');
  });

  it('5. PRIVATE_PARTY billing settles combined party bill and flips table directly to DIRTY', async () => {
    let tableState: string = TableFloorState.BILL_REQUESTED;
    const orderRows = [
      {
        id: ORDER_1_ID,
        org_id: ORG_ID,
        outlet_id: OUTLET_ID,
        table_id: TABLE_4_ID,
        session_id: SESSION_4_ID,
        order_number: 501,
        display_id: 'ORD-501',
        customer_id: null,
        temp_customer_id: TEMP_A_ID,
        diner_id: 'diner-a',
        diner_label: 'Guest 1',
        status: 'CONFIRMED',
        payment_status: 'POSTPAID_OPEN',
        payment_method: null,
        subtotal_paise: 20000,
        taxable_paise: 20000,
        cgst_paise: 500,
        sgst_paise: 500,
        tax_paise: 1000,
        gst_mode: 'EXCLUSIVE',
        gst_regime: 'REGULAR',
        discount_paise: 0,
        tip_paise: 0,
        total_paise: 21000,
        created_at: new Date('2026-12-04T06:00:00.000Z'),
        paid_at: null,
      },
    ];

    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM table_sessions ts') && sql.includes('JOIN tables t')) {
        return {
          rows: [
            {
              id: SESSION_4_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              table_id: TABLE_4_ID,
              status: 'OPEN',
              opened_at: new Date('2026-12-04T06:00:00.000Z'),
              table_number: 'T04',
              table_label: null,
              floor_state: tableState,
              outlet_name: 'Main',
              billing_mode: 'PAY_AT_END',
              table_sharing_mode: TableSharingMode.PRIVATE_PARTY,
              gst_regime: 'REGULAR',
              gst_mode: 'EXCLUSIVE',
              default_gst_rate_bps: 500,
              gstin: null,
              fssai_number: null,
              upi_vpa: null,
              upi_merchant_name: null,
            },
          ],
        };
      }
      if (sql.includes('FROM orders o') && sql.includes('WHERE o.org_id = $1') && sql.includes('AND o.session_id = $2')) {
        return { rows: orderRows };
      }
      if (sql.includes('FROM order_items')) {
        return {
          rows: [
            { id: ITEM_1_ID, order_id: ORDER_1_ID, menu_item_id: 'mi-1', name_snapshot: 'Dal', quantity: 1, unit_price_paise: 20000, gst_rate_bps: 500, cgst_paise: 500, sgst_paise: 500, line_total_paise: 21000, status: 'CONFIRMED' },
          ],
        };
      }
      if (sql.includes('WITH settled_order AS')) {
        tableState = TableFloorState.DIRTY;
        return { rows: [{ id: TABLE_4_ID, outlet_id: OUTLET_ID, table_number: 'T04' }] };
      }
      if (sql.includes('FROM table_session_participants') || sql.includes('FROM bill_splits') || sql.includes('FROM payment_tenders') || sql.includes('ts.outlet_id = $2') || sql.includes('SELECT id FROM payments')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO payments')) return { rows: [{ id: PAYMENT_1_ID, status: PaymentStatus.PAID }] };
      if (sql.includes('INSERT INTO payment_tenders')) return { rows: [{ id: 'pt-1' }] };
      if (sql.includes('UPDATE orders') && sql.includes("SET status = CASE WHEN status IN")) {
        orderRows[0]!.payment_status = 'PAID';
        return { rows: [] };
      }
      return { rows: [] };
    });

    const settled = await paymentsService.settleMultiTender(ORG_ID, STAFF_ID, {
      sessionId: SESSION_4_ID,
      tenders: [{ method: PaymentTenderMethod.CARD, amountPaise: 21000 }],
    });

    expect(settled.remainingBalancePaise).toBe(0);
    expect(settled.settledOrderIds).toEqual([ORDER_1_ID]);
    expect(tableState).toBe('DIRTY');
  });

  it('6-8. switching tables atomically leaves prior empty tables, resets abandoned tables to AVAILABLE, and preserves ordered tables in resumeCustomerSession', async () => {
    const TABLE_7_ID = '33333333-3333-4333-8333-333333333307';
    const TABLE_9_ID = '33333333-3333-4333-8333-333333333309';
    const SESSION_7_ID = '44444444-4444-4444-8444-444444444407';
    const SESSION_9_ID = '44444444-4444-4444-8444-444444444409';

    interface MockTable {
      id: string;
      org_id: string;
      outlet_id: string;
      table_number: string;
      qr_token_version: number;
      is_active: boolean;
      merged_into_table_id: string | null;
      floor_state: string;
      active_session_id: string | null;
    }
    interface MockSession {
      id: string;
      org_id: string;
      outlet_id: string;
      table_id: string;
      status: string;
      pax: number;
      opened_at: string;
      customer_id: string | null;
      temp_customer_id: string | null;
    }
    interface MockParticipant {
      id: string;
      org_id: string;
      outlet_id: string;
      table_session_id: string;
      customer_id: string | null;
      temp_customer_id: string | null;
      diner_key: string;
      guest_number: number;
      display_label: string;
      status: string;
      last_seen_at: string;
    }

    const tablesState: Record<string, MockTable> = {
      [TABLE_4_ID]: {
        id: TABLE_4_ID,
        org_id: ORG_ID,
        outlet_id: OUTLET_ID,
        table_number: 'T04',
        qr_token_version: 1,
        is_active: true,
        merged_into_table_id: null,
        floor_state: TableFloorState.AVAILABLE,
        active_session_id: null,
      },
      [TABLE_7_ID]: {
        id: TABLE_7_ID,
        org_id: ORG_ID,
        outlet_id: OUTLET_ID,
        table_number: 'T07',
        qr_token_version: 1,
        is_active: true,
        merged_into_table_id: null,
        floor_state: TableFloorState.AVAILABLE,
        active_session_id: null,
      },
      [TABLE_9_ID]: {
        id: TABLE_9_ID,
        org_id: ORG_ID,
        outlet_id: OUTLET_ID,
        table_number: 'T09',
        qr_token_version: 1,
        is_active: true,
        merged_into_table_id: null,
        floor_state: TableFloorState.AVAILABLE,
        active_session_id: null,
      },
    };
    const nextSessionIdByTable: Record<string, string> = {
      [TABLE_4_ID]: SESSION_4_ID,
      [TABLE_7_ID]: SESSION_7_ID,
      [TABLE_9_ID]: SESSION_9_ID,
    };

    const sessionsState: MockSession[] = [];
    const participantsState: MockParticipant[] = [];
    const tempCustomerTablesState: Array<{ temp_customer_id: string; table_id: string; status: string }> = [];
    const ordersState: Array<{
      id: string;
      org_id: string;
      outlet_id: string;
      table_id: string;
      session_id: string;
      customer_id: string | null;
      temp_customer_id: string | null;
      status: string;
      payment_status: string;
      total_paise: number;
    }> = [];
    const outboxEvents: Array<{ event_type: string; payload: Record<string, unknown> }> = [];
    const activeTempCusts = new Map<string, { id: string; active_table_id: string | null }>();
    const tempIdsQueue = [TEMP_A_ID, TEMP_B_ID];
    let lastSeenCounter = 1;

    poolQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('resolve_active_temp_customer')) {
        const tid = String(params[0]);
        const found = activeTempCusts.get(tid);
        return {
          rows: found ? [{ id: found.id, org_id: ORG_ID, outlet_id: OUTLET_ID, active_table_id: found.active_table_id }] : [],
        };
      }
      if (sql.includes('FROM outlets WHERE id = $1')) {
        return { rows: [{ table_sharing_mode: TableSharingMode.PRIVATE_PARTY }] };
      }
      if (sql.includes('resolve_table_for_qr')) {
        const tbl = tablesState[String(params[0])];
        return { rows: tbl ? [tbl] : [] };
      }
      if (sql.includes('FROM tables') && sql.includes('id = $1')) {
        const tbl = tablesState[String(params[0])];
        return { rows: tbl ? [tbl] : [] };
      }
      return { rows: [] };
    });

    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT ts.table_id') && sql.includes('FROM table_session_participants tsp')) {
        const targetTid = String(params[2]);
        const tcId = params[4] ? String(params[4]) : null;
        const dk = tcId ? `temp:${tcId}` : null;
        const rows = participantsState
          .filter((p) => p.status === 'ACTIVE' && (p.temp_customer_id === tcId || p.diner_key === dk))
          .map((p) => sessionsState.find((s) => s.id === p.table_session_id && s.status === 'OPEN'))
          .filter((s): s is MockSession => Boolean(s && s.table_id !== targetTid))
          .map((s) => ({ table_id: s.table_id }));
        return { rows };
      }
      if (sql.includes('SELECT qr_token_version, id, org_id, outlet_id, table_number') && sql.includes('FROM tables')) {
        const ids = Array.isArray(params[1]) ? (params[1] as string[]) : [String(params[1])];
        return { rows: ids.map((id) => tablesState[id]).filter(Boolean) };
      }
      if (sql.includes('SELECT id FROM temp_customers')) {
        const found = activeTempCusts.get(String(params[0]));
        return { rows: found ? [{ id: found.id }] : [] };
      }
      if (sql.includes('UPDATE temp_customers SET active_table_id')) {
        const tc = activeTempCusts.get(String(params[1]));
        if (tc) tc.active_table_id = String(params[0]);
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO temp_customers')) {
        const id = tempIdsQueue.shift()!;
        activeTempCusts.set(id, { id, active_table_id: String(params[2]) });
        return { rows: [{ id }] };
      }
      if (sql.includes('INSERT INTO temp_customer_tables')) {
        const tcId = String(params[2]);
        const tblId = String(params[3]);
        const existing = tempCustomerTablesState.find((r) => r.temp_customer_id === tcId && r.table_id === tblId);
        if (existing) existing.status = 'ACTIVE';
        else tempCustomerTablesState.push({ temp_customer_id: tcId, table_id: tblId, status: 'ACTIVE' });
        return { rows: [] };
      }
      if (sql.includes('FROM table_sessions') && sql.includes("status = 'OPEN'") && sql.includes('ORDER BY (id = $3::uuid)')) {
        const tid = String(params[0]);
        const found = sessionsState.find((s) => s.table_id === tid && s.status === 'OPEN');
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('INSERT INTO table_sessions')) {
        const tblId = String(params[2]);
        const row: MockSession = {
          id: nextSessionIdByTable[tblId]!,
          org_id: ORG_ID,
          outlet_id: OUTLET_ID,
          table_id: tblId,
          status: 'OPEN',
          pax: Number(params[6] ?? 2),
          opened_at: new Date().toISOString(),
          customer_id: null,
          temp_customer_id: params[4] ? String(params[4]) : null,
        };
        sessionsState.push(row);
        return { rows: [row] };
      }
      if (sql.includes('SELECT id, diner_key, guest_number, display_label, customer_id, temp_customer_id, status FROM table_session_participants')) {
        const sessId = String(params[0]);
        const dk = String(params[2]);
        const found = participantsState.find((p) => p.table_session_id === sessId && p.diner_key === dk);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('UPDATE table_session_participants') && sql.includes('SET diner_key = $1')) {
        const p = participantsState.find((row) => row.id === String(params[2]));
        if (p) {
          p.status = 'ACTIVE';
          p.last_seen_at = new Date(Date.now() + lastSeenCounter++ * 1000).toISOString();
        }
        return { rows: [] };
      }
      if (sql.includes('COALESCE(MAX(guest_number), 0)')) {
        const sessId = String(params[0]);
        const maxNum = participantsState
          .filter((p) => p.table_session_id === sessId)
          .reduce((m, p) => Math.max(m, p.guest_number), 0);
        return { rows: [{ next_num: maxNum + 1 }] };
      }
      if (sql.includes('INSERT INTO table_session_participants')) {
        const sessId = String(params[2]);
        const dk = String(params[3]);
        const guestNum = Number(params[4]);
        const label = String(params[5]);
        const tcId = params[8] ? String(params[8]) : null;
        const row: MockParticipant = {
          id: `tsp-${participantsState.length + 1}`,
          org_id: ORG_ID,
          outlet_id: OUTLET_ID,
          table_session_id: sessId,
          customer_id: null,
          temp_customer_id: tcId,
          diner_key: dk,
          guest_number: guestNum,
          display_label: label,
          status: 'ACTIVE',
          last_seen_at: new Date(Date.now() + lastSeenCounter++ * 1000).toISOString(),
        };
        participantsState.push(row);
        return { rows: [row] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS cnt') && sql.includes('FROM table_session_participants')) {
        const sessId = String(params[0]);
        return {
          rows: [{ cnt: participantsState.filter((p) => p.table_session_id === sessId && p.status === 'ACTIVE').length }],
        };
      }
      if (sql.includes('UPDATE tables') && sql.includes('floor_state = CASE')) {
        const tbl = tablesState[String(params[0])]!;
        tbl.floor_state = tbl.floor_state === TableFloorState.BILL_REQUESTED ? TableFloorState.BILL_REQUESTED : TableFloorState.OCCUPIED;
        tbl.active_session_id = String(params[2]);
        return { rows: [{ floor_state: tbl.floor_state }] };
      }
      if (sql.includes('SELECT tsp.id AS participant_id') && sql.includes('FROM table_session_participants tsp')) {
        const currentSessId = String(params[2]);
        const tcId = params[4] ? String(params[4]) : null;
        const dk = tcId ? `temp:${tcId}` : null;
        const rows = participantsState
          .filter(
            (p) =>
              p.status === 'ACTIVE' &&
              p.table_session_id !== currentSessId &&
              (p.temp_customer_id === tcId || p.diner_key === dk),
          )
          .map((p) => {
            const sess = sessionsState.find((s) => s.id === p.table_session_id && s.status === 'OPEN');
            const tbl = sess ? tablesState[sess.table_id] : undefined;
            if (!sess || !tbl) return null;
            return {
              participant_id: p.id,
              old_session_id: sess.id,
              old_table_id: tbl.id,
              old_table_number: tbl.table_number,
              old_floor_state: tbl.floor_state,
              old_merged_into_table_id: tbl.merged_into_table_id,
            };
          })
          .filter(Boolean);
        return { rows };
      }
      if (sql.includes('UPDATE table_session_participants') && sql.includes("SET status = 'CLEARED'")) {
        const sessId = String(params[1]);
        const tcId = params[3] ? String(params[3]) : null;
        const dk = tcId ? `temp:${tcId}` : null;
        for (const p of participantsState) {
          if (p.table_session_id === sessId && p.status === 'ACTIVE' && (p.temp_customer_id === tcId || p.diner_key === dk)) {
            p.status = 'CLEARED';
          }
        }
        return { rows: [] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS cnt') && sql.includes('FROM orders') && !sql.includes('customer_id')) {
        const sessId = String(params[1]);
        return { rows: [{ cnt: ordersState.filter((o) => o.session_id === sessId && o.status !== 'CANCELLED').length }] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS cnt') && sql.includes('FROM orders') && sql.includes('customer_id')) {
        const sessId = String(params[1]);
        const tcId = params[3] ? String(params[3]) : null;
        return {
          rows: [
            {
              cnt: ordersState.filter(
                (o) => o.session_id === sessId && o.temp_customer_id === tcId && o.status !== 'CANCELLED',
              ).length,
            },
          ],
        };
      }
      if (sql.includes('UPDATE temp_customer_tables') && sql.includes("SET status = 'CLEANED'")) {
        const tcId = String(params[1]);
        const tblId = String(params[2]);
        for (const row of tempCustomerTablesState) {
          if (row.temp_customer_id === tcId && row.table_id === tblId) row.status = 'CLEANED';
        }
        return { rows: [] };
      }
      if (sql.includes('UPDATE table_sessions') && sql.includes("SET status = 'CLOSED'")) {
        const sess = sessionsState.find((s) => s.id === String(params[0]));
        if (sess) sess.status = 'CLOSED';
        return { rows: [] };
      }
      if (sql.includes('UPDATE tables') && sql.includes("SET floor_state = 'AVAILABLE'")) {
        const tbl = tablesState[String(params[0])]!;
        tbl.floor_state = TableFloorState.AVAILABLE;
        tbl.active_session_id = null;
        return { rows: [] };
      }
      if (sql.includes('SELECT DISTINCT ON (t.id)') && sql.includes('ts.outlet_id = $2')) {
        const currentSessId = String(params[2]);
        const tcId = params[4] ? String(params[4]) : null;
        const rows = sessionsState
          .filter(
            (s) =>
              s.status === 'OPEN' &&
              s.id !== currentSessId &&
              ordersState.some((o) => o.session_id === s.id && o.temp_customer_id === tcId && o.status !== 'CANCELLED'),
          )
          .map((s) => {
            const tbl = tablesState[s.table_id]!;
            return {
              session_id: s.id,
              table_id: tbl.id,
              table_number: tbl.table_number,
              floor_state: tbl.floor_state,
            };
          });
        return { rows };
      }
      if (sql.includes('INSERT INTO outbox_events')) {
        outboxEvents.push({
          event_type: 'table.state_changed',
          payload: JSON.parse(String(params[2])),
        });
        return { rows: [] };
      }
      if (sql.includes('FROM table_sessions ts') && sql.includes("ts.status = 'OPEN'")) {
        const tcId = params[2] ? String(params[2]) : null;
        const dk = params[4] ? String(params[4]) : null;
        const activeTc = tcId ? activeTempCusts.get(tcId) : undefined;
        const open = sessionsState
          .filter((s) => s.status === 'OPEN')
          .map((s) => {
            const tbl = tablesState[s.table_id]!;
            const activePart = participantsState.find(
              (p) => p.table_session_id === s.id && p.status === 'ACTIVE' && (p.temp_customer_id === tcId || p.diner_key === dk),
            );
            const hasOrder = ordersState.some(
              (o) => o.session_id === s.id && o.temp_customer_id === tcId && o.status !== 'CANCELLED',
            );
            if (!activePart && !hasOrder) return null;
            return {
              session_id: s.id,
              outlet_id: s.outlet_id,
              table_id: tbl.id,
              table_number: tbl.table_number,
              floor_state: tbl.floor_state,
              table_sharing_mode: TableSharingMode.PRIVATE_PARTY,
              opened_at: s.opened_at,
              guest_number: activePart?.guest_number ?? null,
              diner_label: activePart?.display_label ?? null,
              is_primary_hint: activeTc?.active_table_id === tbl.id ? 1 : 0,
              is_active_participant: activePart ? 1 : 0,
              participant_last_seen_at: activePart?.last_seen_at ?? null,
            };
          })
          .filter(Boolean)
          .sort((a, b) => {
            if (b!.is_active_participant !== a!.is_active_participant) {
              return b!.is_active_participant - a!.is_active_participant;
            }
            const aTime = a!.participant_last_seen_at ? new Date(a!.participant_last_seen_at).getTime() : 0;
            const bTime = b!.participant_last_seen_at ? new Date(b!.participant_last_seen_at).getTime() : 0;
            return bTime - aTime || b!.is_primary_hint - a!.is_primary_hint;
          });
        return { rows: open };
      }
      if (sql.includes('FROM orders o') && sql.includes('o.session_id = ANY')) {
        const tcId = params[3] ? String(params[3]) : null;
        const sessIds = (params[1] as string[]) ?? [];
        const rows = ordersState
          .filter((o) => sessIds.includes(o.session_id) && o.temp_customer_id === tcId)
          .map((o) => ({
            ...o,
            table_number: tablesState[o.table_id]?.table_number ?? 'T04',
          }));
        return { rows };
      }
      return { rows: [] };
    });

    // 1. Device A and Device B both join T04 -> activeDeviceCount becomes 2
    const qrSigT4 = tablesService.generateQrToken(TABLE_4_ID, 1);
    const qrSigT7 = tablesService.generateQrToken(TABLE_7_ID, 1);
    const qrSigT9 = tablesService.generateQrToken(TABLE_9_ID, 1);

    const devAOnT4 = await tablesService.openSession({
      qr_token: `${TABLE_4_ID}:1:${qrSigT4}`,
      pax: 2,
    });
    expect(devAOnT4.activeDeviceCount).toBe(1);

    const devBOnT4 = await tablesService.openSession({
      qr_token: `${TABLE_4_ID}:1:${qrSigT4}`,
      pax: 2,
    });
    expect(devBOnT4.activeDeviceCount).toBe(2);

    // 2. Device B switches T04 -> T07 (0 orders on T04)
    outboxEvents.length = 0;
    const devBOnT7 = await tablesService.openSession({
      qr_token: `${TABLE_7_ID}:1:${qrSigT7}`,
      pax: 2,
      callerTempCustomerId: TEMP_B_ID,
    });
    expect(devBOnT7.table_number).toBe('T07');
    expect(devBOnT7.activeDeviceCount).toBe(1);
    expect(devBOnT7.activeTables.map((t) => t.tableNumber)).toEqual(['T07']);
    // T04 keeps Device A -> OCCUPIED with activeDeviceCount = 1
    expect(tablesState[TABLE_4_ID]!.floor_state).toBe(TableFloorState.OCCUPIED);
    const t4UpdateEvt = outboxEvents.find((e) => e.payload['tableId'] === TABLE_4_ID);
    expect(t4UpdateEvt?.payload).toMatchObject({
      floorState: TableFloorState.OCCUPIED,
      activeDeviceCount: 1,
    });
    expect(participantsState.find((p) => p.temp_customer_id === TEMP_B_ID && p.table_session_id === SESSION_4_ID)?.status).toBe('CLEARED');

    // 3. Device B switches T07 -> T09 (0 orders on T07, no other devices on T07)
    outboxEvents.length = 0;
    const devBOnT9 = await tablesService.openSession({
      qr_token: `${TABLE_9_ID}:1:${qrSigT9}`,
      pax: 2,
      callerTempCustomerId: TEMP_B_ID,
    });
    expect(devBOnT9.table_number).toBe('T09');
    expect(devBOnT9.activeDeviceCount).toBe(1);
    expect(devBOnT9.activeTables.map((t) => t.tableNumber)).toEqual(['T09']);
    // Abandoned T07 automatically closed and reset to AVAILABLE with 0 devices
    expect(sessionsState.find((s) => s.id === SESSION_7_ID)?.status).toBe('CLOSED');
    expect(tablesState[TABLE_7_ID]!.floor_state).toBe(TableFloorState.AVAILABLE);
    expect(tablesState[TABLE_7_ID]!.active_session_id).toBeNull();
    const t7ReleaseEvt = outboxEvents.find((e) => e.payload['tableId'] === TABLE_7_ID);
    expect(t7ReleaseEvt?.payload).toMatchObject({
      floorState: TableFloorState.AVAILABLE,
      activeSessionId: null,
      activeDeviceCount: 0,
    });

    // resumeCustomerSession for Device B returns ONLY T09 (never T04 or T07)
    const resumedBOnlyT9 = await tablesService.resumeCustomerSession({ callerTempCustomerId: TEMP_B_ID });
    expect(resumedBOnlyT9.active).toBe(true);
    expect(resumedBOnlyT9.primaryTable?.tableNumber).toBe('T09');
    expect(resumedBOnlyT9.activeTables.map((t) => t.tableNumber)).toEqual(['T09']);

    // 4. Device B rejoins T04, places an order on T04, then switches back to T09
    await tablesService.openSession({
      qr_token: `${TABLE_4_ID}:1:${qrSigT4}`,
      pax: 2,
      callerTempCustomerId: TEMP_B_ID,
    });
    ordersState.push({
      id: ORDER_1_ID,
      org_id: ORG_ID,
      outlet_id: OUTLET_ID,
      table_id: TABLE_4_ID,
      session_id: SESSION_4_ID,
      customer_id: null,
      temp_customer_id: TEMP_B_ID,
      status: 'CONFIRMED',
      payment_status: 'POSTPAID_OPEN',
      total_paise: 15000,
    });

    const devBOrderedSwitchToT9 = await tablesService.openSession({
      qr_token: `${TABLE_9_ID}:1:${qrSigT9}`,
      pax: 2,
      callerTempCustomerId: TEMP_B_ID,
    });
    // T04 stays OCCUPIED because it still has an active order; activeTables lists [T09, T04]
    expect(tablesState[TABLE_4_ID]!.floor_state).toBe(TableFloorState.OCCUPIED);
    expect(devBOrderedSwitchToT9.activeTables.map((t) => t.tableNumber)).toEqual(['T09', 'T04']);

    const resumedBOrdered = await tablesService.resumeCustomerSession({ callerTempCustomerId: TEMP_B_ID });
    expect(resumedBOrdered.active).toBe(true);
    expect(resumedBOrdered.primaryTable?.tableNumber).toBe('T09');
    expect(resumedBOrdered.activeTables.map((t) => t.tableNumber)).toEqual(['T09', 'T04']);
  });
});
