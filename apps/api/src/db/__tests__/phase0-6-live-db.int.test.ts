import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { JwtService } from '@nestjs/jwt';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  CashDrawerMovementType,
  ErrorCode,
  PaymentTenderMethod,
  PrintJobStatus,
  PrinterDeliveryMode,
  PrinterRole,
  TableFloorState,
  TableSharingMode,
} from '@dineflow/contracts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, '../migrations');

/**
 * Live PostgreSQL Concurrency & State-Machine Integration Gate (Phases 0–6 & Fix 1–5)
 *
 * ZERO MOCKING: Every test executes real service code (`TablesService`, `OrdersService`,
 * `PaymentsService`, `ShiftsService`, `PrintingService`, `EntitlementsService`,
 * `KitchenSchedulerService`) and real SQL constraints against a live PostgreSQL 16
 * Testcontainer under the restricted non-superuser `dineflow_app` role (`NOBYPASSRLS`).
 */
describe('Phases 0-6 & Fix 1-5 Live PostgreSQL Integration Gate', () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: Pool;
  let appPool: Pool;

  // Dynamic service imports (loaded AFTER Testcontainer DATABASE_URL is configured)
  let getPoolFn: typeof import('../client.js')['getPool'];
  let closePoolFn: typeof import('../client.js')['closePool'];
  let withTenantContextRawFn: typeof import('../client.js')['withTenantContextRaw'];
  let tablesService: InstanceType<typeof import('../../modules/tables/tables.service.js')['TablesService']>;
  let serviceCallsService: InstanceType<typeof import('../../modules/tables/service-calls.service.js')['ServiceCallsService']>;
  let ordersService: InstanceType<typeof import('../../modules/orders/orders.service.js')['OrdersService']>;
  let paymentsService: InstanceType<typeof import('../../modules/payments/payments.service.js')['PaymentsService']>;
  let shiftsService: InstanceType<typeof import('../../modules/payments/shifts.service.js')['ShiftsService']>;
  let printingService: InstanceType<typeof import('../../modules/printing/printing.service.js')['PrintingService']>;
  let kitchenSchedulerService: InstanceType<typeof import('../../modules/orders/kitchen-scheduler.service.js')['KitchenSchedulerService']>;
  let staffAuthService: InstanceType<typeof import('../../modules/auth/staff-auth.service.js')['StaffAuthService']>;
  let aiService: InstanceType<typeof import('../../modules/ai/ai.service.js')['AiService']>;

  const ORG_ID = '10000000-0000-7000-8000-000000000001';
  const PLAN_ID = '10000000-0000-7000-8000-000000000010';
  const ENTITLEMENT_ID = '10000000-0000-7000-8000-000000000011';

  const OUTLET_PRIVATE = '10000000-0000-7000-8000-000000000101';
  const OUTLET_COMMUNAL = '10000000-0000-7000-8000-000000000102';
  const OUTLET_KITCHEN = '10000000-0000-7000-8000-000000000103';

  const STAFF_WAITER = '10000000-0000-7000-8000-000000000201';
  const STAFF_CASHIER = '10000000-0000-7000-8000-000000000202';
  const STAFF_CHEF = '10000000-0000-7000-8000-000000000203';

  const CAT_PRIVATE = '10000000-0000-7000-8000-000000000301';
  const CAT_COMMUNAL = '10000000-0000-7000-8000-000000000302';
  const CAT_KITCHEN = '10000000-0000-7000-8000-000000000303';

  const DISH_PRIVATE_1 = '10000000-0000-7000-8000-000000000401';
  const DISH_PRIVATE_2 = '10000000-0000-7000-8000-000000000402';
  const DISH_COMMUNAL_1 = '10000000-0000-7000-8000-000000000403';
  const DISH_COMMUNAL_2 = '10000000-0000-7000-8000-000000000404';
  const DISH_KITCHEN_1 = '10000000-0000-7000-8000-000000000405';

  const TABLE_T04 = '10000000-0000-7000-8000-000000000504';
  const TABLE_T07 = '10000000-0000-7000-8000-000000000507';
  const TABLE_T09 = '10000000-0000-7000-8000-000000000509';
  const TABLE_UNPAID = '10000000-0000-7000-8000-000000000510';
  const TABLE_COMMUNAL = '10000000-0000-7000-8000-000000000511';
  const TABLE_KITCHEN = '10000000-0000-7000-8000-000000000512';

  beforeAll(async () => {
    container = await new PostgreSqlContainer('pgvector/pgvector:pg16')
      .withDatabase('dineflow_test')
      .withUsername('postgres')
      .withPassword('postgres')
      .start();

    adminPool = new Pool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: 'dineflow_test',
      user: 'postgres',
      password: 'postgres',
    });

    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8');
      await adminPool.query(sql);
    }

    await adminPool.query(`ALTER ROLE dineflow_app PASSWORD 'testpassword'`);
    await adminPool.query(`GRANT CONNECT ON DATABASE dineflow_test TO dineflow_app`);
    await adminPool.query(`GRANT USAGE ON SCHEMA public TO dineflow_app`);

    const appDbUrl = `postgresql://dineflow_app:testpassword@${container.getHost()}:${container.getMappedPort(5432)}/dineflow_test`;
    process.env['NODE_ENV'] = 'test';
    process.env['DATABASE_URL'] = appDbUrl;
    process.env['REDIS_URL'] = 'redis://localhost:6379';
    process.env['JWT_SECRET'] = 'live_db_test_jwt_secret_minimum_32_characters_long';
    process.env['OTP_HMAC_PEPPER'] = 'live_db_test_otp_pepper_minimum_32_characters_long';
    process.env['QR_TOKEN_SECRET'] = 'live_db_test_qr_secret_minimum_32_characters_long';

    appPool = new Pool({ connectionString: appDbUrl });

    await seedFixtures(adminPool);

    const dbClientMod = await import('../client.js');
    getPoolFn = dbClientMod.getPool;
    closePoolFn = dbClientMod.closePool;
    withTenantContextRawFn = dbClientMod.withTenantContextRaw;

    const { TokenService } = await import('../../modules/auth/token.service.js');
    const { EntitlementsService } = await import('../../modules/entitlements/entitlements.service.js');
    const { KitchenSchedulerService } = await import('../../modules/orders/kitchen-scheduler.service.js');
    const { TablesService } = await import('../../modules/tables/tables.service.js');
    const { ServiceCallsService } = await import('../../modules/tables/service-calls.service.js');
    const { OrdersService } = await import('../../modules/orders/orders.service.js');
    const { PaymentsService } = await import('../../modules/payments/payments.service.js');
    const { ShiftsService } = await import('../../modules/payments/shifts.service.js');
    const { PrintingService } = await import('../../modules/printing/printing.service.js');
    const { StaffAuthService } = await import('../../modules/auth/staff-auth.service.js');
    const { MenuRetrievalService } = await import('../../modules/ai/menu-retrieval.service.js');
    const { AiService } = await import('../../modules/ai/ai.service.js');

    const jwtService = new JwtService({ secret: process.env['JWT_SECRET'] });
    const tokenService = new TokenService(jwtService);
    const entitlementsService = new EntitlementsService();
    kitchenSchedulerService = new KitchenSchedulerService();
    staffAuthService = new StaffAuthService(tokenService);
    aiService = new AiService(new MenuRetrievalService());

    tablesService = new TablesService(tokenService, entitlementsService);
    serviceCallsService = new ServiceCallsService();
    ordersService = new OrdersService(entitlementsService, kitchenSchedulerService);
    paymentsService = new PaymentsService();
    shiftsService = new ShiftsService();
    printingService = new PrintingService(paymentsService, shiftsService);

    // Assert app pool runs strictly as non-superuser dineflow_app with NOBYPASSRLS
    const roleCheck = await getPoolFn().query<{
      current_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleCheck.rows[0]).toEqual({
      current_user: 'dineflow_app',
      rolsuper: false,
      rolbypassrls: false,
    });
  }, 120_000);

  afterAll(async () => {
    await closePoolFn?.();
    await appPool?.end();
    await adminPool?.end();
    await container?.stop();
  });

  async function seedFixtures(db: Pool) {
    await db.query(
      `INSERT INTO subscription_plans (id, code, name, monthly_price_paise, max_outlets, max_tables_per_outlet, max_staff_users, features)
       VALUES ($1, 'LIVE_PRO', 'Live Pro Plan', 999900, 10, 50, 50, $2::jsonb)`,
      [
        PLAN_ID,
        JSON.stringify({
          QR_DINE_IN_ORDERING: true,
          PAY_AT_END_POSTPAID: true,
          SPLIT_MERGE_BILLING: true,
          MULTI_STATION_KDS: true,
          CASHIER_SHIFTS: true,
          THERMAL_PRINT_BRIDGE: true,
        }),
      ],
    );

    await db.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Live Test Hospitality', 'live-test-hosp')`,
      [ORG_ID],
    );

    await db.query(
      `INSERT INTO organization_entitlements (id, org_id, plan_id) VALUES ($1, $2, $3)`,
      [ENTITLEMENT_ID, ORG_ID, PLAN_ID],
    );

    await db.query(
      `INSERT INTO outlets (id, org_id, name, billing_mode, table_sharing_mode, gst_regime, gst_mode, default_gst_rate_bps, upi_vpa, upi_merchant_name, kitchen_can_mark_served)
       VALUES
         ($1, $4, 'Main Dining Outlet', 'PAY_AT_END', 'PRIVATE_PARTY', 'REGULAR', 'EXCLUSIVE', 500, 'main@icici', 'Main Dining', false),
         ($2, $4, 'Communal Taproom', 'PAY_AT_END', 'SHARED_COMMUNAL', 'REGULAR', 'EXCLUSIVE', 500, 'communal@icici', 'Communal Taproom', false),
         ($3, $4, 'Kitchen Serve Outlet', 'PAY_AT_END', 'PRIVATE_PARTY', 'REGULAR', 'EXCLUSIVE', 500, 'kitchen@icici', 'Kitchen Outlet', false)`,
      [OUTLET_PRIVATE, OUTLET_COMMUNAL, OUTLET_KITCHEN, ORG_ID],
    );

    await db.query(
      `INSERT INTO staff_users (id, org_id, email, password_hash, display_name)
       VALUES
         ($1, $4, 'waiter@live.test', 'hash', 'Waiter Captain'),
         ($2, $4, 'cashier@live.test', 'hash', 'Cashier Lead'),
         ($3, $4, 'chef@live.test', 'hash', 'Head Chef')`,
      [STAFF_WAITER, STAFF_CASHIER, STAFF_CHEF, ORG_ID],
    );

    await db.query(
      `INSERT INTO menu_categories (id, org_id, outlet_id, name)
       VALUES
         ($1, $4, $5, 'Mains'),
         ($2, $4, $6, 'Mains'),
         ($3, $4, $7, 'Mains')`,
      [CAT_PRIVATE, CAT_COMMUNAL, CAT_KITCHEN, ORG_ID, OUTLET_PRIVATE, OUTLET_COMMUNAL, OUTLET_KITCHEN],
    );

    await db.query(
      `INSERT INTO menu_items (id, org_id, outlet_id, category_id, name, price_paise, course_sequence, prep_time_minutes)
       VALUES
         ($1, $6, $7, $8, 'Butter Chicken', 20000, 2, 12),
         ($2, $6, $7, $8, 'Garlic Naan', 10000, 2, 6),
         ($3, $6, $9, $10, 'Guest1 Thali', 20000, 2, 15),
         ($4, $6, $9, $10, 'Guest2 Biryani', 30000, 2, 18),
         ($5, $6, $11, $12, 'Tandoori Platter', 25000, 1, 10)`,
      [
        DISH_PRIVATE_1,
        DISH_PRIVATE_2,
        DISH_COMMUNAL_1,
        DISH_COMMUNAL_2,
        DISH_KITCHEN_1,
        ORG_ID,
        OUTLET_PRIVATE,
        CAT_PRIVATE,
        OUTLET_COMMUNAL,
        CAT_COMMUNAL,
        OUTLET_KITCHEN,
        CAT_KITCHEN,
      ],
    );

    await db.query(
      `INSERT INTO tables (id, org_id, outlet_id, table_number, section, capacity, qr_token_version, floor_state)
       VALUES
         ($1, $7, $8, 'T04', 'Main Hall', 4, 1, 'AVAILABLE'),
         ($2, $7, $8, 'T07', 'Main Hall', 4, 1, 'AVAILABLE'),
         ($3, $7, $8, 'T09', 'Garden', 4, 1, 'AVAILABLE'),
         ($4, $7, $8, 'T10', 'Main Hall', 4, 1, 'AVAILABLE'),
         ($5, $7, $9, 'C01', 'Communal Long', 8, 1, 'AVAILABLE'),
         ($6, $7, $10, 'K01', 'Pass', 4, 1, 'AVAILABLE')`,
      [
        TABLE_T04,
        TABLE_T07,
        TABLE_T09,
        TABLE_UNPAID,
        TABLE_COMMUNAL,
        TABLE_KITCHEN,
        ORG_ID,
        OUTLET_PRIVATE,
        OUTLET_COMMUNAL,
        OUTLET_KITCHEN,
      ],
    );
  }

  function makeQrComposite(tableId: string, version = 1): string {
    const sig = tablesService.generateQrToken(tableId, version);
    return Buffer.from(`${tableId}:${version}:${sig}`, 'utf8').toString('base64url');
  }

  it('1. Shared Table Session + Multi-Device Switch + Multi-Table Clean (real PG constraints & resumeCustomerSession)', async () => {
    // 1a) Two anonymous devices join T04
    const dev1 = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_T04),
      pax: 2,
    });
    const dev2 = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_T04),
      pax: 1,
    });

    expect(dev1.id).toBe(dev2.id);
    expect(dev1.guestNumber).toBe(1);
    expect(dev1.dinerLabel).toBe('Guest 1');
    expect(dev2.guestNumber).toBe(2);
    expect(dev2.dinerLabel).toBe('Guest 2');
    expect(dev2.activeDeviceCount).toBe(2);

    // Assert single OPEN session row in DB & verify unique index rejects a second OPEN session on T04
    await withTenantContextRawFn(ORG_ID, async (db) => {
      const openSess = await db.query<{ id: string }>(
        `SELECT id FROM table_sessions WHERE org_id = $1 AND table_id = $2 AND status = 'OPEN'`,
        [ORG_ID, TABLE_T04],
      );
      expect(openSess.rows).toHaveLength(1);

      const parts = await db.query<{ guest_number: number; display_label: string; status: string }>(
        `SELECT guest_number, display_label, status
         FROM table_session_participants
         WHERE org_id = $1 AND table_session_id = $2 AND status = 'ACTIVE'
         ORDER BY guest_number ASC`,
        [ORG_ID, dev1.id],
      );
      expect(parts.rows).toEqual([
        { guest_number: 1, display_label: 'Guest 1', status: 'ACTIVE' },
        { guest_number: 2, display_label: 'Guest 2', status: 'ACTIVE' },
      ]);

      await expect(
        db.query(
          `INSERT INTO table_sessions (org_id, outlet_id, table_id, qr_token_version, status)
           VALUES ($1, $2, $3, 1, 'OPEN')`,
          [ORG_ID, OUTLET_PRIVATE, TABLE_T04],
        ),
      ).rejects.toMatchObject({
        code: '23505',
        constraint: 'table_sessions_one_open_per_table_idx',
      });
    });

    // 1b) Device 2 switches to T07 with 0 orders on T04 -> T04 keeps activeDeviceCount=1, T07 becomes OCCUPIED
    const dev2T07 = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_T07),
      pax: 1,
      callerTempCustomerId: dev2.tempCustomerId,
    });
    expect(dev2T07.table_id).toBe(TABLE_T07);
    expect(dev2T07.activeDeviceCount).toBe(1);

    const floorAfterT07 = await tablesService.getFloorOverview(ORG_ID, OUTLET_PRIVATE);
    const t04Floor = floorAfterT07.find((t) => t.id === TABLE_T04);
    const t07Floor = floorAfterT07.find((t) => t.id === TABLE_T07);
    expect(t04Floor?.floor_state).toBe(TableFloorState.OCCUPIED);
    expect(t04Floor?.activeDeviceCount).toBe(1);
    expect(t07Floor?.floor_state).toBe(TableFloorState.OCCUPIED);
    expect(t07Floor?.activeDeviceCount).toBe(1);

    // Device 2 switches from abandoned T07 (0 orders) to T09 -> T07 auto-closes and reverts to AVAILABLE
    const dev2T09 = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_T09),
      pax: 1,
      callerTempCustomerId: dev2.tempCustomerId,
    });
    expect(dev2T09.table_id).toBe(TABLE_T09);
    expect(dev2T09.activeDeviceCount).toBe(1);

    await withTenantContextRawFn(ORG_ID, async (db) => {
      const t07Row = await db.query<{ floor_state: string; active_session_id: string | null }>(
        `SELECT floor_state, active_session_id FROM tables WHERE id = $1 AND org_id = $2`,
        [TABLE_T07, ORG_ID],
      );
      expect(t07Row.rows[0]).toEqual({
        floor_state: TableFloorState.AVAILABLE,
        active_session_id: null,
      });

      const t07Sess = await db.query<{ status: string }>(
        `SELECT status FROM table_sessions WHERE id = $1 AND org_id = $2`,
        [dev2T07.id, ORG_ID],
      );
      expect(t07Sess.rows[0]?.status).toBe('CLOSED');
    });

    // 1c) Device 2 places orders on T09 and T04 (via target_table_id + session on T04)
    const orderT09 = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: dev2T09.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_PRIVATE_1, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      dev2.tempCustomerId!,
      'CUSTOMER',
      { tempCustomerId: dev2.tempCustomerId, sessionId: dev2T09.id },
    )) as Record<string, unknown>;

    const dev2BackAtT04 = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_T04),
      pax: 1,
      callerTempCustomerId: dev2.tempCustomerId,
    });
    const orderT04 = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: dev2BackAtT04.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_PRIVATE_2, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      dev2.tempCustomerId!,
      'CUSTOMER',
      { tempCustomerId: dev2.tempCustomerId, sessionId: dev2BackAtT04.id },
    )) as Record<string, unknown>;

    // Settle both sessions via Multi-Tender so cleanTableAndDissolve passes PAY_AT_END unpaid guard
    await paymentsService.settleMultiTender(
      ORG_ID,
      STAFF_CASHIER,
      {
        sessionId: dev2BackAtT04.id,
        tenders: [{ method: PaymentTenderMethod.CASH, amountPaise: Number(orderT04['total_paise']) }],
      },
      OUTLET_PRIVATE,
    );
    await paymentsService.settleMultiTender(
      ORG_ID,
      STAFF_CASHIER,
      {
        sessionId: dev2T09.id,
        tenders: [{ method: PaymentTenderMethod.COUNTER_UPI, amountPaise: Number(orderT09['total_paise']), referenceCode: 'UTR-T09' }],
      },
      OUTLET_PRIVATE,
    );

    // Waiter cleans T04 -> dev1 (T04-only) dissolves, dev2 stays active via T09
    const cleanT04 = await tablesService.cleanTableAndDissolve(
      ORG_ID,
      TABLE_T04,
      STAFF_WAITER,
      OUTLET_PRIVATE,
    );
    expect(cleanT04.cleaned).toBe(true);
    expect(cleanT04.dissolvedTempCustomerIds).toEqual([dev1.tempCustomerId]);
    expect(cleanT04.dissolvedTempCustomerIds).not.toContain(dev2.tempCustomerId);
    expect(cleanT04.stillActiveOtherTablesCount).toBe(1);

    const resumeAfterT04 = await tablesService.resumeCustomerSession({
      callerTempCustomerId: dev2.tempCustomerId,
    });
    expect(resumeAfterT04.active).toBe(true);
    expect(resumeAfterT04.dissolved).toBe(false);
    expect(resumeAfterT04.activeTables.map((t) => t.tableNumber)).toEqual(['T09']);

    // Waiter cleans T09 -> resumeCustomerSession flips to active: false (ALL_TABLES_CLEANED)
    const cleanT09 = await tablesService.cleanTableAndDissolve(
      ORG_ID,
      TABLE_T09,
      STAFF_WAITER,
      OUTLET_PRIVATE,
    );
    expect(cleanT09.cleaned).toBe(true);
    expect(cleanT09.dissolvedTempCustomerIds).toContain(dev2.tempCustomerId);

    const resumeAfterT09 = await tablesService.resumeCustomerSession({
      callerTempCustomerId: dev2.tempCustomerId,
    });
    expect(resumeAfterT09.active).toBe(false);
    expect(resumeAfterT09.reason).toBe('ALL_TABLES_CLEANED');
    expect(resumeAfterT09.dissolved).toBe(true);
  });

  it('2. Unpaid PAY_AT_END Clean Guard (409 UNPAID_POSTPAID_BALANCE) & SHARED_COMMUNAL guest-isolated settlement', async () => {
    // 2a) Unpaid PAY_AT_END clean guard
    const unpaidSess = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_UNPAID),
      pax: 2,
    });
    await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: unpaidSess.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_PRIVATE_1, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      unpaidSess.tempCustomerId!,
      'CUSTOMER',
      { tempCustomerId: unpaidSess.tempCustomerId, sessionId: unpaidSess.id },
    );

    await expect(
      tablesService.cleanTableAndDissolve(ORG_ID, TABLE_UNPAID, STAFF_WAITER, OUTLET_PRIVATE),
    ).rejects.toMatchObject({
      status: 409,
      code: ErrorCode.UNPAID_POSTPAID_BALANCE,
    });

    // 2b) SHARED_COMMUNAL isolation: Guest 1 & Guest 2 share C01
    const guest1 = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_COMMUNAL),
      pax: 1,
    });
    const guest2 = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_COMMUNAL),
      pax: 1,
    });
    expect(guest1.id).toBe(guest2.id);

    const g1Order = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: guest1.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_COMMUNAL_1, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      guest1.tempCustomerId!,
      'CUSTOMER',
      { tempCustomerId: guest1.tempCustomerId, sessionId: guest1.id },
    )) as Record<string, unknown>;

    const g2Order = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: guest2.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_COMMUNAL_2, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      guest2.tempCustomerId!,
      'CUSTOMER',
      { tempCustomerId: guest2.tempCustomerId, sessionId: guest2.id },
    )) as Record<string, unknown>;

    const billBefore = await paymentsService.getSessionBill(ORG_ID, guest1.id, OUTLET_COMMUNAL);
    expect(billBefore.tableSharingMode).toBe(TableSharingMode.SHARED_COMMUNAL);
    expect(billBefore.participantBills).toHaveLength(2);
    const g1Bill = billBefore.participantBills.find((b) => b.guestNumber === 1)!;
    const g2Bill = billBefore.participantBills.find((b) => b.guestNumber === 2)!;
    expect(g1Bill.orderIds).toEqual([String(g1Order['id'])]);
    expect(g2Bill.orderIds).toEqual([String(g2Order['id'])]);

    // Settle ONLY Guest 1's bill via multi-tender (CASH + COUNTER_UPI)
    const settleG1 = await paymentsService.settleMultiTender(
      ORG_ID,
      STAFF_CASHIER,
      {
        sessionId: guest1.id,
        participantId: g1Bill.participantId!,
        tenders: [
          { method: PaymentTenderMethod.CASH, amountPaise: 10000 },
          {
            method: PaymentTenderMethod.COUNTER_UPI,
            amountPaise: g1Bill.remainingBalancePaise - 10000,
            referenceCode: 'UTR-G1',
          },
        ],
      },
      OUTLET_COMMUNAL,
    );
    expect(settleG1.settledOrderIds).toEqual([String(g1Order['id'])]);

    // Verify Guest 1 PAID, Guest 2 STILL POSTPAID_OPEN, and table C01 stays OCCUPIED (NOT DIRTY)
    await withTenantContextRawFn(ORG_ID, async (db) => {
      const ordCheck = await db.query<{ id: string; payment_status: string; payment_method: string | null }>(
        `SELECT id, payment_status, payment_method FROM orders WHERE org_id = $1 AND session_id = $2 ORDER BY created_at ASC`,
        [ORG_ID, guest1.id],
      );
      expect(ordCheck.rows.find((r) => r.id === g1Order['id'])?.payment_status).toBe('PAID');
      expect(ordCheck.rows.find((r) => r.id === g2Order['id'])?.payment_status).toBe('POSTPAID_OPEN');

      const tblCheck = await db.query<{ floor_state: string }>(
        `SELECT floor_state FROM tables WHERE id = $1 AND org_id = $2`,
        [TABLE_COMMUNAL, ORG_ID],
      );
      expect(tblCheck.rows[0]?.floor_state).toBe(TableFloorState.OCCUPIED);
    });

    // Clearing Guest 1 leaves Guest 2 ACTIVE and table OCCUPIED; clearing unpaid Guest 2 throws 409
    const clearedG1 = await tablesService.clearTableParticipant(
      ORG_ID,
      TABLE_COMMUNAL,
      g1Bill.participantId!,
      STAFF_WAITER,
      OUTLET_COMMUNAL,
    );
    expect(clearedG1.activeDeviceCount).toBe(1);
    expect(clearedG1.floorState).toBe(TableFloorState.OCCUPIED);

    await expect(
      tablesService.clearTableParticipant(
        ORG_ID,
        TABLE_COMMUNAL,
        g2Bill.participantId!,
        STAFF_WAITER,
        OUTLET_COMMUNAL,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: ErrorCode.UNPAID_POSTPAID_BALANCE,
    });
  });

  it('3. One Open Cashier Shift Per Outlet Concurrency Constraint (23505 -> 409 Conflict + Z-Report Close)', async () => {
    // 3a) Prove partial unique index cashier_shifts_one_open_per_outlet_idx blocks concurrent raw OPEN inserts with 23505
    const runRawOpenShiftInsert = async (shiftNumber: number) => {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.org_id', $1, true)`, [ORG_ID]);
        const res = await client.query<{ id: string }>(
          `INSERT INTO cashier_shifts (org_id, outlet_id, shift_number, status, opened_by_staff_id, opening_float_paise)
           VALUES ($1, $2, $3, 'OPEN', $4, 50000)
           RETURNING id`,
          [ORG_ID, OUTLET_COMMUNAL, shiftNumber, STAFF_CASHIER],
        );
        await client.query('COMMIT');
        return res.rows[0]!;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    };

    const rawResults = await Promise.allSettled([
      runRawOpenShiftInsert(1),
      runRawOpenShiftInsert(2),
    ]);
    const rawFulfilled = rawResults.filter((r) => r.status === 'fulfilled');
    const rawRejected = rawResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rawFulfilled).toHaveLength(1);
    expect(rawRejected).toHaveLength(1);
    expect(rawRejected[0]!.reason).toMatchObject({
      code: '23505',
      constraint: 'cashier_shifts_one_open_per_outlet_idx',
    });

    // 3b) Concurrent ShiftsService.openShift on OUTLET_PRIVATE: exactly 1 succeeds and 1 fails with 409 Conflict
    const svcResults = await Promise.allSettled([
      shiftsService.openShift(
        ORG_ID,
        STAFF_CASHIER,
        { outletId: OUTLET_PRIVATE, openingFloatPaise: 100000 },
        OUTLET_PRIVATE,
      ),
      shiftsService.openShift(
        ORG_ID,
        STAFF_CASHIER,
        { outletId: OUTLET_PRIVATE, openingFloatPaise: 100000 },
        OUTLET_PRIVATE,
      ),
    ]);
    const svcFulfilled = svcResults.filter((r) => r.status === 'fulfilled');
    const svcRejected = svcResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(svcFulfilled).toHaveLength(1);
    expect(svcRejected).toHaveLength(1);
    expect(svcRejected[0]!.reason).toMatchObject({
      status: 409,
      code: ErrorCode.CONFLICT,
    });

    // 3c) Record drawer movement & close shift cleanly (verifying Z-Report SQL under real PG16)
    const openedShift = (svcFulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof shiftsService.openShift>>>).value;
    await shiftsService.recordDrawerMovement(
      ORG_ID,
      openedShift.shift.id,
      STAFF_CASHIER,
      {
        movementType: CashDrawerMovementType.SAFE_DROP,
        amountPaise: 10000,
        reason: 'Midday vault drop',
      },
      OUTLET_PRIVATE,
    );

    const closed = await shiftsService.closeShift(
      ORG_ID,
      openedShift.shift.id,
      STAFF_CASHIER,
      { countedCashPaise: openedShift.shift.expectedCashPaise ?? 90000 },
      OUTLET_PRIVATE,
    );
    expect(closed.shift.status).toBe('CLOSED');
    expect(closed.zReport.drawerSummary.safeDropPaise).toBe(10000);
  });

  it('4. Print Bridge FOR UPDATE SKIP LOCKED Atomicity (2 concurrent transactions claim disjoint jobs)', async () => {
    // Provision bridge printer profile & an order to generate 2 QUEUED KOT jobs
    await printingService.createPrinter(
      ORG_ID,
      STAFF_CASHIER,
      {
        outletId: OUTLET_PRIVATE,
        name: 'Bridge Expo 80mm',
        role: PrinterRole.EXPO_ALL,
        deliveryMode: PrinterDeliveryMode.LOCAL_BRIDGE_AGENT,
        isDefault: true,
        isActive: true,
      },
      OUTLET_PRIVATE,
    );

    const sess = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_T07),
      pax: 2,
    });
    const ord = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: sess.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_PRIVATE_1, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      sess.tempCustomerId!,
      'CUSTOMER',
      { tempCustomerId: sess.tempCustomerId, sessionId: sess.id },
    )) as Record<string, unknown>;
    const orderId = String(ord['id']);

    const job1 = await printingService.generateKotPrintJob(
      ORG_ID,
      STAFF_WAITER,
      { orderId, queueForBridge: true },
      OUTLET_PRIVATE,
    );
    const job2 = await printingService.generateKotPrintJob(
      ORG_ID,
      STAFF_WAITER,
      { orderId, queueForBridge: true },
      OUTLET_PRIVATE,
    );
    expect(job1.status).toBe(PrintJobStatus.QUEUED);
    expect(job2.status).toBe(PrintJobStatus.QUEUED);

    // Open TWO concurrent transactions holding row locks simultaneously via FOR UPDATE SKIP LOCKED
    const claimSql = `
      WITH next_jobs AS (
        SELECT id
        FROM print_jobs
        WHERE org_id = $1
          AND outlet_id = $2
          AND status = 'QUEUED'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE print_jobs pj
      SET status = 'CLAIMED',
          claimed_by_agent = $3,
          claimed_at = NOW(),
          updated_at = NOW()
      FROM next_jobs
      WHERE pj.id = next_jobs.id
      RETURNING pj.id, pj.claimed_by_agent
    `;

    const c1 = await appPool.connect();
    const c2 = await appPool.connect();
    try {
      await c1.query('BEGIN');
      await c1.query(`SELECT set_config('app.org_id', $1, true)`, [ORG_ID]);
      const res1 = await c1.query<{ id: string; claimed_by_agent: string }>(claimSql, [
        ORG_ID,
        OUTLET_PRIVATE,
        'bridge-agent-1',
      ]);

      // While Tx1 is STILL open & holding lock on Job 1, Tx2 runs SKIP LOCKED without blocking
      await c2.query('BEGIN');
      await c2.query(`SELECT set_config('app.org_id', $1, true)`, [ORG_ID]);
      const res2 = await c2.query<{ id: string; claimed_by_agent: string }>(claimSql, [
        ORG_ID,
        OUTLET_PRIVATE,
        'bridge-agent-2',
      ]);

      await c1.query('COMMIT');
      await c2.query('COMMIT');

      expect(res1.rows).toHaveLength(1);
      expect(res2.rows).toHaveLength(1);
      expect(res1.rows[0]!.id).toBe(job1.id);
      expect(res1.rows[0]!.claimed_by_agent).toBe('bridge-agent-1');
      expect(res2.rows[0]!.id).toBe(job2.id);
      expect(res2.rows[0]!.claimed_by_agent).toBe('bridge-agent-2');
      expect(res1.rows[0]!.id).not.toBe(res2.rows[0]!.id);
    } catch (err) {
      await c1.query('ROLLBACK').catch(() => {});
      await c2.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c1.release();
      c2.release();
    }

    // Subsequent claim finds 0 queued jobs
    const remaining = await printingService.claimPendingJobs(
      ORG_ID,
      { outletId: OUTLET_PRIVATE, agentId: 'bridge-agent-3', limit: 10 },
      OUTLET_PRIVATE,
    );
    expect(remaining).toHaveLength(0);
  });

  it('5. Kitchen Serve Role Enforcement (outlets.kitchen_can_mark_served = false -> 403, true -> 200)', async () => {
    const sess = await tablesService.openSession({
      qr_token: makeQrComposite(TABLE_KITCHEN),
      pax: 2,
    });
    const placed = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: sess.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_KITCHEN_1, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      sess.tempCustomerId!,
      'CUSTOMER',
      { tempCustomerId: sess.tempCustomerId, sessionId: sess.id },
    )) as { id: string; items: Array<{ id: string }> };

    const orderId = placed.id;
    const itemId = placed.items[0]!.id;

    // Move item CONFIRMED -> PREPARING -> READY as KITCHEN
    await ordersService.updateItemStatus(
      ORG_ID,
      orderId,
      itemId,
      { status: 'PREPARING' },
      STAFF_CHEF,
      OUTLET_KITCHEN,
      'KITCHEN',
    );
    await ordersService.updateItemStatus(
      ORG_ID,
      orderId,
      itemId,
      { status: 'READY' },
      STAFF_CHEF,
      OUTLET_KITCHEN,
      'KITCHEN',
    );

    // With kitchen_can_mark_served = false, KITCHEN cannot mark item or order SERVED (403)
    await expect(
      ordersService.updateItemStatus(
        ORG_ID,
        orderId,
        itemId,
        { status: 'SERVED' },
        STAFF_CHEF,
        OUTLET_KITCHEN,
        'KITCHEN',
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });

    await expect(
      ordersService.updateOrderStatus(
        ORG_ID,
        orderId,
        { status: 'SERVED' },
        STAFF_CHEF,
        'STAFF',
        OUTLET_KITCHEN,
        'KITCHEN',
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });

    // Enable outlets.kitchen_can_mark_served = true in real DB -> KITCHEN succeeds
    await withTenantContextRawFn(ORG_ID, async (db) => {
      await db.query(
        `UPDATE outlets SET kitchen_can_mark_served = true, updated_at = NOW() WHERE id = $1 AND org_id = $2`,
        [OUTLET_KITCHEN, ORG_ID],
      );
    });

    const servedOrder = (await ordersService.updateItemStatus(
      ORG_ID,
      orderId,
      itemId,
      { status: 'SERVED' },
      STAFF_CHEF,
      OUTLET_KITCHEN,
      'KITCHEN',
    )) as { status: string; items: Array<{ status: string; served_at: string | null }> };

    expect(servedOrder.status).toBe('SERVED');
    expect(servedOrder.items[0]!.status).toBe('SERVED');
    expect(servedOrder.items[0]!.served_at).toBeTruthy();
  });

  it('11. S5A Live Security & Financial Integrity Gate under dineflow_app (lockout, joinCode, IDOR, double-charge, DIRECT_UPI_STAFF, reservations, cross-outlet)', async () => {
    const { hashPassword } = await import('../../modules/auth/crypto.js');
    const lockoutStaffId = '10000000-0000-7000-8000-000000000991';
    const membershipId = '10000000-0000-7000-8000-000000000992';
    const tableS5aId = '10000000-0000-7000-8000-000000000599';
    const pwHash = await hashPassword('LiveStrongPass#2026');

    await adminPool.query(
      `INSERT INTO staff_users (id, org_id, username, email, password_hash, display_name, is_active)
       VALUES ($1, $2, 'lockout_mgr', 'lockout_mgr@live.test', $3, 'Lockout Tester', true)`,
      [lockoutStaffId, ORG_ID, pwHash],
    );
    await adminPool.query(
      `INSERT INTO staff_memberships (id, org_id, user_id, outlet_id, role, is_active)
       VALUES ($1, $2, $3, $4, 'MANAGER', true)`,
      [membershipId, ORG_ID, lockoutStaffId, OUTLET_PRIVATE],
    );
    await adminPool.query(
      `INSERT INTO tables (id, org_id, outlet_id, table_number, capacity, is_active, floor_state)
       VALUES ($1, $2, $3, 'T99', 4, true, 'AVAILABLE')`,
      [tableS5aId, ORG_ID, OUTLET_PRIVATE],
    );

    // 1. No hardcoded fallback passwords & persistent DB lockout after 5 failures
    for (const pw of ['1234', 'PilotLaunch2026!', 'PilotStaff2026!', 'wrong-a', 'wrong-b']) {
      await expect(
        staffAuthService.login(ORG_ID, 'lockout_mgr', pw, '127.0.0.1'),
      ).rejects.toMatchObject({ status: 401, code: ErrorCode.INVALID_CREDENTIALS });
    }
    await expect(
      staffAuthService.login(ORG_ID, 'lockout_mgr', 'LiveStrongPass#2026', '127.0.0.1'),
    ).rejects.toMatchObject({ status: 429, code: ErrorCode.RATE_LIMITED });

    // 2. Multi-device manual join without joinCode PIN gate & shared-table IDOR lockdown
    const g1Session = await tablesService.openManualSession({
      outlet_id: OUTLET_PRIVATE,
      table_number: '99',
      pax: 2,
    });

    const g2Session = await tablesService.openManualSession({
      outlet_id: OUTLET_PRIVATE,
      table_number: '99',
      pax: 1,
    });
    expect(g2Session.id).toBe(g1Session.id);
    expect(g2Session.tempCustomerId).not.toBe(g1Session.tempCustomerId);

    const g1Order = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: g1Session.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_PRIVATE_1, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      g1Session.tempCustomerId!,
      'CUSTOMER',
      { sessionId: g1Session.id, tempCustomerId: g1Session.tempCustomerId },
    )) as { id: string; total_paise: number };

    const g2Order = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: g2Session.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: DISH_PRIVATE_2, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      g2Session.tempCustomerId!,
      'CUSTOMER',
      { sessionId: g2Session.id, tempCustomerId: g2Session.tempCustomerId },
    )) as { id: string; total_paise: number };

    // Co-seated Diner 2 cannot view or snooze Diner 1's explicitly owned order
    await expect(
      ordersService.getOrder(ORG_ID, g1Order.id, {
        sessionId: g2Session.id,
        tempCustomerId: g2Session.tempCustomerId,
      }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    await expect(
      kitchenSchedulerService.snoozeServeLater(ORG_ID, g1Order.id, 10, {
        sessionId: g2Session.id,
        tempCustomerId: g2Session.tempCustomerId,
      }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // Cross-outlet staff isolation on payments
    await expect(
      paymentsService.createPayment(
        ORG_ID,
        { order_id: g1Order.id, method: 'CASH', idempotency_key: randomUUID() },
        STAFF_WAITER,
        'STAFF',
        undefined,
        OUTLET_COMMUNAL,
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // 3. Duplicate charge block (409) & DIRECT_UPI_STAFF separation inside live Z-Report
    const crypto = await import('node:crypto');
    const zOutletId = '10000000-0000-7000-8000-000000000199';
    const zTableId = '10000000-0000-7000-8000-000000000598';
    const zCatId = '10000000-0000-7000-8000-000000000399';
    const zDishId = '10000000-0000-7000-8000-000000000499';
    await adminPool.query(
      `INSERT INTO outlets (id, org_id, name, billing_mode, table_sharing_mode, gst_regime, gst_mode, default_gst_rate_bps)
       VALUES ($1, $2, 'S5A Audit Outlet', 'PAY_AT_END', 'PRIVATE_PARTY', 'REGULAR', 'EXCLUSIVE', 500)`,
      [zOutletId, ORG_ID],
    );
    await adminPool.query(
      `INSERT INTO menu_categories (id, org_id, outlet_id, name) VALUES ($1, $2, $3, 'S5A Mains')`,
      [zCatId, ORG_ID, zOutletId],
    );
    await adminPool.query(
      `INSERT INTO menu_items (id, org_id, outlet_id, category_id, name, price_paise) VALUES ($1, $2, $3, $4, 'S5A Thali', 20000)`,
      [zDishId, ORG_ID, zOutletId, zCatId],
    );
    await adminPool.query(
      `INSERT INTO tables (id, org_id, outlet_id, table_number, capacity, is_active, floor_state)
       VALUES ($1, $2, $3, 'T88', 4, true, 'AVAILABLE')`,
      [zTableId, ORG_ID, zOutletId],
    );

    const zShift = await shiftsService.openShift(
      ORG_ID,
      STAFF_CASHIER,
      { outletId: zOutletId, openingFloatPaise: 10000 },
      zOutletId,
    );
    const zSess = await tablesService.openManualSession({
      outlet_id: zOutletId,
      table_number: '88',
      pax: 2,
    });
    const zOrderCash = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: zSess.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: zDishId, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      zSess.tempCustomerId!,
      'CUSTOMER',
      { sessionId: zSess.id, tempCustomerId: zSess.tempCustomerId },
    )) as { id: string; total_paise: number };
    const zOrderUpi = (await ordersService.placeOrder(
      ORG_ID,
      {
        session_id: zSess.id,
        idempotency_key: randomUUID(),
        order_type: 'DINE_IN',
        tip_paise: 0,
        items: [{ menu_item_id: zDishId, quantity: 1, modifiers: [], portion: 'FULL' }],
      },
      zSess.tempCustomerId!,
      'CUSTOMER',
      { sessionId: zSess.id, tempCustomerId: zSess.tempCustomerId },
    )) as { id: string; total_paise: number };

    await paymentsService.createPayment(
      ORG_ID,
      { order_id: zOrderCash.id, method: 'CASH', idempotency_key: randomUUID() },
      STAFF_CASHIER,
      'STAFF',
      undefined,
      zOutletId,
    );
    await expect(
      paymentsService.createPayment(
        ORG_ID,
        { order_id: zOrderCash.id, method: 'CASH', idempotency_key: randomUUID() },
        STAFF_CASHIER,
        'STAFF',
        undefined,
        zOutletId,
      ),
    ).rejects.toMatchObject({ status: 409, code: ErrorCode.CONFLICT });

    const upiRes = await paymentsService.createPayment(
      ORG_ID,
      { order_id: zOrderUpi.id, method: 'DIRECT_UPI_STAFF', idempotency_key: randomUUID() },
      STAFF_CASHIER,
      'STAFF',
      undefined,
      zOutletId,
    );
    expect(upiRes.method).toBe('COUNTER_UPI_APPROVED');

    // Verify DIRECT_UPI_STAFF appears ONLY in counterUpiPaise and NOT in cashSalesPaise
    const zClosed = await shiftsService.closeShift(
      ORG_ID,
      zShift.shift.id,
      STAFF_CASHIER,
      { countedCashPaise: 10000 + Number(zOrderCash.total_paise) },
      zOutletId,
    );
    expect(zClosed.zReport.drawerSummary.cashSalesPaise).toBe(Number(zOrderCash.total_paise));
    expect(zClosed.zReport.tenderBreakdown.cashPaise).toBe(Number(zOrderCash.total_paise));
    expect(zClosed.zReport.tenderBreakdown.counterUpiPaise).toBe(Number(zOrderUpi.total_paise));

    // Verify cross-tenant PhonePe webhook signed with Org B saltKey targeting Org A provider_order_id is rejected
    const orgBId = '10000000-0000-7000-8000-000000000999';
    const providerOrderA = `TX_S5A_${randomUUID().slice(0, 8)}`;
    const pendingOrderA = randomUUID();
    await adminPool.query(
      `UPDATE organizations SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{payment_credentials}', '{"merchantId":"M_ORGA","saltKey":"salt_org_a_secret_key","saltIndex":1}'::jsonb) WHERE id = $1`,
      [ORG_ID],
    );
    await adminPool.query(
      `INSERT INTO organizations (id, name, slug, settings) VALUES ($1, 'Forger Cafe', 'forger-cafe', '{"payment_credentials":{"merchantId":"M_ORGB","saltKey":"salt_org_b_forged_key","saltIndex":1}}'::jsonb)`,
      [orgBId],
    );
    await adminPool.query(
      `INSERT INTO orders (id, org_id, outlet_id, table_id, session_id, idempotency_key, status, payment_status, subtotal_paise, tax_paise, total_paise)
       VALUES ($1, $2, $3, $4, $5, $6, 'AWAITING_PAYMENT', 'PENDING', 20000, 1000, 21000)`,
      [pendingOrderA, ORG_ID, OUTLET_PRIVATE, tableS5aId, g1Session.id, randomUUID()],
    );
    await adminPool.query(
      `INSERT INTO payments (org_id, order_id, idempotency_key, provider, provider_order_id, method, amount_paise, currency, status)
       VALUES ($1, $2, $3, 'phonepe', $4, 'UPI', 21000, 'INR', 'CREATED')`,
      [ORG_ID, pendingOrderA, randomUUID(), providerOrderA],
    );

    const targetLookup = await getPoolFn().query<{ org_id: string }>(
      `SELECT org_id FROM resolve_webhook_target_org('phonepe', $1)`,
      [providerOrderA],
    );
    expect(targetLookup.rows).toEqual([{ org_id: ORG_ID }]);

    const forgedResponseB64 = Buffer.from(
      JSON.stringify({
        success: true,
        code: 'PAYMENT_SUCCESS',
        data: {
          merchantTransactionId: providerOrderA,
          transactionId: 'PG_FORGED_1',
          amount: 21000,
          state: 'COMPLETED',
        },
      }),
    ).toString('base64');
    const forgedSigWithOrgB =
      crypto.createHash('sha256').update(`${forgedResponseB64}salt_org_b_forged_key`).digest('hex') + '###1';
    const rawWebhookBuf = Buffer.from(JSON.stringify({ response: forgedResponseB64 }));
    await paymentsService.handleWebhook('phonepe', rawWebhookBuf, { 'x-verify': forgedSigWithOrgB });

    const { rows: afterForgedOrder } = await adminPool.query<{ status: string; payment_status: string }>(
      `SELECT status, payment_status FROM orders WHERE id = $1`,
      [pendingOrderA],
    );
    expect(afterForgedOrder[0]).toEqual({ status: 'AWAITING_PAYMENT', payment_status: 'PENDING' });

    // Verify invoice_counters works with Forced RLS across g1/z orders
    const invoices = await withTenantContextRawFn(ORG_ID, async (db) => {
      const { rows: invRows } = await db.query<{ order_id: string }>(
        `SELECT order_id FROM invoices WHERE org_id = $1 AND order_id = ANY($2::uuid[])`,
        [ORG_ID, [zOrderCash.id, zOrderUpi.id]],
      );
      return invRows;
    });
    expect(invoices.length).toBeGreaterThanOrEqual(2);

    // Cross-outlet getPayment returns 403
    const { rows: zPayRows } = await withTenantContextRawFn(ORG_ID, (db) =>
      db.query<{ id: string }>(`SELECT id FROM payments WHERE org_id = $1 AND order_id = $2 LIMIT 1`, [
        ORG_ID,
        zOrderCash.id,
      ]),
    );
    await expect(
      paymentsService.getPayment(ORG_ID, zPayRows[0]!.id, undefined, OUTLET_COMMUNAL),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // 4. Reservations under Forced RLS + SECURITY DEFINER resolve_outlet_org
    const futureSlot = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const avail = await kitchenSchedulerService.checkAvailability(ORG_ID, {
      outlet_id: OUTLET_PRIVATE,
      guest_count: 2,
      reserved_for: futureSlot,
    });
    expect(avail.available).toBe(true);
    expect(avail.tables.length).toBeGreaterThan(0);

    const createdRes = await kitchenSchedulerService.createReservation(OUTLET_PRIVATE, {
      guest_count: 2,
      reserved_for: futureSlot,
      table_ids: [tableS5aId],
      customer_name: 'S5A Guest',
      customer_phone: '+919999000111',
    });
    expect(createdRes.status).toBe('PENDING_PAYMENT');
  });

  it('12. Live Call Waiter under dineflow_app Forced RLS: creates row, writes outlet-scoped outbox_events, lists in console, and acknowledges/resolves', async () => {
    const callSession = await tablesService.openManualSession({
      outlet_id: OUTLET_PRIVATE,
      table_number: '99',
      pax: 2,
    });

    const createdCall = await serviceCallsService.createServiceCall(
      ORG_ID,
      {
        session_id: callSession.id,
        table_id: callSession.table_id,
        reasons: ['Water', 'Cutlery / Plates'],
        message: 'Two cold water glasses please',
      },
      callSession.tempCustomerId!,
      { sessionId: callSession.id, tempCustomerId: callSession.tempCustomerId },
    );

    expect(createdCall.tableNumber).toBe('T99');
    expect(createdCall.outletId).toBe(OUTLET_PRIVATE);
    expect(createdCall.reasons).toEqual(['Water', 'Cutlery / Plates']);
    expect(createdCall.message).toBe('Two cold water glasses please');
    expect(createdCall.status).toBe('PENDING');

    // Outbox event persisted in same TX with outletId & outlet_id for KdsGateway/RealtimeService fan-out
    const { rows: outboxRows } = await withTenantContextRawFn(ORG_ID, (db) =>
      db.query<{ event_type: string; payload: Record<string, unknown> }>(
        `SELECT event_type, payload
         FROM outbox_events
         WHERE org_id = $1 AND aggregate = 'service_call' AND aggregate_id = $2
         ORDER BY created_at ASC`,
        [ORG_ID, createdCall.id],
      ),
    );
    expect(outboxRows.some((r) => r.event_type === 'service_call.created')).toBe(true);
    const createdEventPayload = outboxRows.find((r) => r.event_type === 'service_call.created')?.payload;
    expect(createdEventPayload?.['outletId']).toBe(OUTLET_PRIVATE);
    expect(createdEventPayload?.['outlet_id']).toBe(OUTLET_PRIVATE);
    expect(createdEventPayload?.['tableNumber']).toBe('T99');
    expect(createdEventPayload?.['message']).toBe('Two cold water glasses please');

    // Cross-session caller MUST be rejected with 403 FORBIDDEN
    await expect(
      serviceCallsService.createServiceCall(
        ORG_ID,
        { session_id: callSession.id, reasons: ['Water'] },
        randomUUID(),
        { sessionId: randomUUID(), tempCustomerId: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // Console active bells query returns it for matching outlet and rejects wrong outlet
    const activeBells = await serviceCallsService.listServiceCalls(ORG_ID, OUTLET_PRIVATE, {});
    expect(activeBells.some((c) => c.id === createdCall.id && c.status === 'PENDING')).toBe(true);
    await expect(
      serviceCallsService.listServiceCalls(ORG_ID, OUTLET_COMMUNAL, { outlet_id: OUTLET_PRIVATE }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // Captain/Waiter acknowledges -> stays active as ACKNOWLEDGED, then resolves -> cleared from active list
    const acked = await serviceCallsService.acknowledgeServiceCall(
      ORG_ID,
      createdCall.id,
      STAFF_WAITER,
      OUTLET_PRIVATE,
    );
    expect(acked.status).toBe('ACKNOWLEDGED');

    const resolved = await serviceCallsService.resolveServiceCall(
      ORG_ID,
      createdCall.id,
      STAFF_WAITER,
      OUTLET_PRIVATE,
    );
    expect(resolved.status).toBe('RESOLVED');

    const activeAfterResolve = await serviceCallsService.listServiceCalls(ORG_ID, OUTLET_PRIVATE, {});
    expect(activeAfterResolve.some((c) => c.id === createdCall.id)).toBe(false);

    const { rows: lifecycleEvents } = await withTenantContextRawFn(ORG_ID, (db) =>
      db.query<{ event_type: string }>(
        `SELECT event_type
         FROM outbox_events
         WHERE org_id = $1 AND aggregate = 'service_call' AND aggregate_id = $2
         ORDER BY created_at ASC`,
        [ORG_ID, createdCall.id],
      ),
    );
    expect(lifecycleEvents.map((e) => e.event_type)).toEqual([
      'service_call.created',
      'service_call.acknowledged',
      'service_call.resolved',
    ]);
  });

  it('13. Customer Service-Call History, Cancel, Communal 403 Isolation, Auto-Empty on Clean & Chef AI Read-Only Proposal under dineflow_app Forced RLS', async () => {
    const communalTableId = randomUUID();
    await adminPool.query(
      `INSERT INTO tables (id, org_id, outlet_id, table_number, section, capacity, qr_token_version, floor_state)
       VALUES ($1, $2, $3, 'C99', 'Communal Bar', 8, 1, 'AVAILABLE')`,
      [communalTableId, ORG_ID, OUTLET_COMMUNAL],
    );

    const diner1 = await tablesService.openManualSession({
      outlet_id: OUTLET_COMMUNAL,
      table_number: '99',
      pax: 1,
    });
    const diner2 = await tablesService.openManualSession({
      outlet_id: OUTLET_COMMUNAL,
      table_number: '99',
      pax: 1,
    });
    expect(diner1.id).toBe(diner2.id);
    expect(diner1.tempCustomerId).not.toBe(diner2.tempCustomerId);

    const diner1Scope = { sessionId: diner1.id, tempCustomerId: diner1.tempCustomerId };
    const diner2Scope = { sessionId: diner2.id, tempCustomerId: diner2.tempCustomerId };

    // Diner 1 creates two service calls
    const call1 = await serviceCallsService.createServiceCall(
      ORG_ID,
      { session_id: diner1.id, table_id: communalTableId, reasons: ['Water'], message: 'Cold water' },
      diner1.tempCustomerId!,
      diner1Scope,
    );
    const call2 = await serviceCallsService.createServiceCall(
      ORG_ID,
      { session_id: diner1.id, table_id: communalTableId, reasons: ['Napkins'] },
      diner1.tempCustomerId!,
      diner1Scope,
    );

    // Diner 2 on the same communal table sees ZERO of Diner 1's calls and gets 403 trying to cancel
    const diner2List = await serviceCallsService.listCustomerServiceCalls(ORG_ID, diner2Scope);
    expect(diner2List).toEqual([]);
    await expect(
      serviceCallsService.cancelServiceCall(ORG_ID, call1.id, diner2Scope),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // Diner 1 sees their own calls ordered newest first
    const diner1List = await serviceCallsService.listCustomerServiceCalls(ORG_ID, diner1Scope);
    expect(diner1List.map((c) => c.id)).toEqual([call2.id, call1.id]);

    // Diner 1 cancels call1 -> status CANCELLED + outbox event + removed from console active bells
    const cancelled = await serviceCallsService.cancelServiceCall(ORG_ID, call1.id, diner1Scope);
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.cancelledAt).toBeTruthy();

    // Cannot cancel an already-cancelled call (409)
    await expect(
      serviceCallsService.cancelServiceCall(ORG_ID, call1.id, diner1Scope),
    ).rejects.toMatchObject({ status: 409, code: ErrorCode.CONFLICT });

    const { rows: cancelOutbox } = await withTenantContextRawFn(ORG_ID, (db) =>
      db.query<{ event_type: string; payload: Record<string, unknown> }>(
        `SELECT event_type, payload
         FROM outbox_events
         WHERE org_id = $1 AND aggregate = 'service_call' AND aggregate_id = $2
         ORDER BY created_at ASC`,
        [ORG_ID, call1.id],
      ),
    );
    expect(cancelOutbox.some((r) => r.event_type === 'service_call.cancelled')).toBe(true);

    const activeConsoleBells = await serviceCallsService.listServiceCalls(ORG_ID, OUTLET_COMMUNAL, {});
    expect(activeConsoleBells.some((c) => c.id === call1.id)).toBe(false);
    expect(activeConsoleBells.some((c) => c.id === call2.id)).toBe(true);

    // Chef AI read-only waiter call proposal: returns proposedServiceCall without mutating service_calls
    const { rows: beforeAiCount } = await withTenantContextRawFn(ORG_ID, (db) =>
      db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM service_calls WHERE org_id = $1 AND session_id = $2`,
        [ORG_ID, diner1.id],
      ),
    );
    const aiReply = await aiService.chat({
      orgId: ORG_ID,
      outletId: OUTLET_COMMUNAL,
      tableSessionId: diner1.id,
      message: 'call the waiter',
    });
    expect(aiReply.proposedServiceCall).toEqual({
      reasons: ['ASSISTANCE'],
      label: 'Call Captain',
    });
    const { rows: afterAiCount } = await withTenantContextRawFn(ORG_ID, (db) =>
      db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM service_calls WHERE org_id = $1 AND session_id = $2`,
        [ORG_ID, diner1.id],
      ),
    );
    expect(afterAiCount[0]?.cnt).toBe(beforeAiCount[0]?.cnt);

    // Multi-reason canonical call, atomic staff claim conflict, unclaim, and 10-min recall against live DB
    const multiCall = await serviceCallsService.createServiceCall(
      ORG_ID,
      {
        session_id: diner1.id,
        table_id: communalTableId,
        reasons: ['WATER', 'NAPKINS'],
        note: 'Warm water please',
      },
      diner1.tempCustomerId!,
      diner1Scope,
    );
    expect(multiCall.reasons).toEqual(['WATER', 'NAPKINS']);
    expect(multiCall.reason).toBe('WATER');
    expect(multiCall.note).toBe('Warm water please');

    // First staff acknowledges call -> stores staff display name from staff_users
    const claimed = await serviceCallsService.acknowledgeServiceCall(
      ORG_ID,
      multiCall.id,
      STAFF_WAITER,
      OUTLET_COMMUNAL,
    );
    expect(claimed.status).toBe('ACKNOWLEDGED');
    expect(claimed.acknowledgedByStaffId).toBe(STAFF_WAITER);
    expect(claimed.acknowledgedByName).toBeTruthy();

    // Another staff member racing to acknowledge MUST fail with 409 ALREADY_ACKNOWLEDGED
    await expect(
      serviceCallsService.acknowledgeServiceCall(
        ORG_ID,
        multiCall.id,
        STAFF_CASHIER,
        OUTLET_COMMUNAL,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: ErrorCode.ALREADY_ACKNOWLEDGED,
    });

    // Manager unclaims back to PENDING
    const released = await serviceCallsService.unclaimServiceCall(
      ORG_ID,
      multiCall.id,
      STAFF_CASHIER,
      OUTLET_COMMUNAL,
      'MANAGER',
    );
    expect(released.status).toBe('PENDING');
    expect(released.acknowledgedByStaffId).toBeNull();
    expect(released.acknowledgedByName).toBeNull();

    // Diner 1 recall before 10 mins -> 429 RECALL_COOLDOWN; after > 10 mins -> PENDING + recallCount = 1
    await expect(
      serviceCallsService.recallServiceCall(ORG_ID, multiCall.id, diner1Scope),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RECALL_COOLDOWN,
    });

    await withTenantContextRawFn(ORG_ID, (db) =>
      db.query(
        `UPDATE service_calls SET created_at = now() - interval '11 minutes' WHERE id = $1 AND org_id = $2`,
        [multiCall.id, ORG_ID],
      ),
    );
    const recalledCall = await serviceCallsService.recallServiceCall(
      ORG_ID,
      multiCall.id,
      diner1Scope,
    );
    expect(recalledCall.status).toBe('PENDING');
    expect(recalledCall.recallCount).toBe(1);

    // Clean communal table -> Diner 1 session history automatically returns empty
    await tablesService.cleanTableAndDissolve(ORG_ID, communalTableId, STAFF_WAITER, OUTLET_COMMUNAL);
    const afterCleanList = await serviceCallsService.listCustomerServiceCalls(ORG_ID, diner1Scope);
    expect(afterCleanList).toEqual([]);
  });
});
