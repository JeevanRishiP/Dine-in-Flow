import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool, type PoolClient } from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, '../migrations');

/**
 * RLS Harness Integration Test (Migrations 0001–latest)
 *
 * Verifies against real PostgreSQL under non-superuser `dineflow_app` (`NOBYPASSRLS`):
 * 1. Exhaustive metadata & live `row_security_active()` check on every `org_id` table.
 * 2. Real two-tenant SELECT / UPDATE / INSERT isolation across Phase 0–6 & Fix 1–5 tables.
 * 3. Default-deny fail-closed behavior when no tenant GUC is set.
 * 4. Postgres views RLS enforcement (`modifier_options`, `menu_item_modifier_groups` with `security_invoker = true`).
 * 5. Append-only grant restrictions (DELETE / UPDATE rejected with 42501).
 *
 * Reference: ARCH §6 rule 7, AGENTS §2 rule 3 & rule 6
 */
describe('RLS Harness: tenant isolation across 0001-0047', () => {
  let container: StartedPostgreSqlContainer;
  let adminPool: Pool; // Superuser — used strictly for migrations and fixture setup
  let appPool: Pool; // dineflow_app role (NOBYPASSRLS) — used for all tenant assertions

  const ORG_A = '00000000-0000-7000-8000-000000000001';
  const ORG_B = '00000000-0000-7000-8000-000000000002';

  const OUTLET_A = '00000000-0000-7000-8000-000000000101';
  const OUTLET_B = '00000000-0000-7000-8000-000000000102';

  const STAFF_A = '00000000-0000-7000-8000-000000000201';
  const STAFF_B = '00000000-0000-7000-8000-000000000202';

  const CUSTOMER_A = '00000000-0000-7000-8000-000000000301';
  const CUSTOMER_B = '00000000-0000-7000-8000-000000000302';

  const PLAN_ID = '00000000-0000-7000-8000-000000000401';

  const CAT_A = '00000000-0000-7000-8000-000000000501';
  const CAT_B = '00000000-0000-7000-8000-000000000502';

  const ITEM_A1 = '00000000-0000-7000-8000-000000000601';
  const ITEM_A2 = '00000000-0000-7000-8000-000000000602';
  const ITEM_B1 = '00000000-0000-7000-8000-000000000603';
  const ITEM_B2 = '00000000-0000-7000-8000-000000000604';

  const MOD_GROUP_A = '00000000-0000-7000-8000-000000000701';
  const MOD_GROUP_B = '00000000-0000-7000-8000-000000000702';

  const MOD_A = '00000000-0000-7000-8000-000000000801';
  const MOD_B = '00000000-0000-7000-8000-000000000802';

  const TABLE_A = '00000000-0000-7000-8000-000000000901';
  const TABLE_B = '00000000-0000-7000-8000-000000000902';

  const SESSION_A = '00000000-0000-7000-8000-000000001001';
  const SESSION_B = '00000000-0000-7000-8000-000000001002';

  const ORDER_A = '00000000-0000-7000-8000-000000001101';
  const ORDER_B = '00000000-0000-7000-8000-000000001102';

  const SHIFT_A = '00000000-0000-7000-8000-000000001201';
  const SHIFT_B = '00000000-0000-7000-8000-000000001202';

  const ROW_IDS = {
    organization_entitlements: { a: '00000000-0000-7000-8000-000000002001', b: '00000000-0000-7000-8000-000000002002' },
    dining_sections: { a: '00000000-0000-7000-8000-000000002101', b: '00000000-0000-7000-8000-000000002102' },
    kitchen_stations: { a: '00000000-0000-7000-8000-000000002201', b: '00000000-0000-7000-8000-000000002202' },
    menu_combo_components: { a: '00000000-0000-7000-8000-000000002301', b: '00000000-0000-7000-8000-000000002302' },
    outlet_alert_thresholds: { a: '00000000-0000-7000-8000-000000002401', b: '00000000-0000-7000-8000-000000002402' },
    operational_alert_acknowledgements: { a: '00000000-0000-7000-8000-000000002501', b: '00000000-0000-7000-8000-000000002502' },
    bill_splits: { a: '00000000-0000-7000-8000-000000002601', b: '00000000-0000-7000-8000-000000002602' },
    payment_tenders: { a: '00000000-0000-7000-8000-000000002701', b: '00000000-0000-7000-8000-000000002702' },
    cashier_shifts: { a: SHIFT_A, b: SHIFT_B },
    cash_drawer_movements: { a: '00000000-0000-7000-8000-000000002801', b: '00000000-0000-7000-8000-000000002802' },
    printer_profiles: { a: '00000000-0000-7000-8000-000000002901', b: '00000000-0000-7000-8000-000000002902' },
    print_jobs: { a: '00000000-0000-7000-8000-000000003001', b: '00000000-0000-7000-8000-000000003002' },
    table_session_participants: { a: '00000000-0000-7000-8000-000000003101', b: '00000000-0000-7000-8000-000000003102' },
    audit_logs: { a: '00000000-0000-7000-8000-000000003201', b: '00000000-0000-7000-8000-000000003202' },
    service_calls: { a: '00000000-0000-7000-8000-000000003301', b: '00000000-0000-7000-8000-000000003302' },
  } as const;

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

    appPool = new Pool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: 'dineflow_test',
      user: 'dineflow_app',
      password: 'testpassword',
    });

    await seedFixtures(adminPool);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    await container?.stop();
  });

  async function seedFixtures(db: Pool) {
    await db.query(
      `INSERT INTO _rls_test_items (org_id, label) VALUES ($1, $2), ($3, $4)`,
      [ORG_A, 'org-a-item', ORG_B, 'org-b-item'],
    );

    await db.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Org A Bistro', 'org-a-bistro'), ($2, 'Org B Cafe', 'org-b-cafe')`,
      [ORG_A, ORG_B],
    );

    await db.query(
      `INSERT INTO subscription_plans (id, code, name, monthly_price_paise, max_outlets, max_tables_per_outlet, max_staff_users, features)
       VALUES ($1, 'TEST_PRO', 'Test Pro', 499900, 10, 50, 50, '{"PAY_AT_END_POSTPAID": true}'::jsonb)`,
      [PLAN_ID],
    );

    await db.query(
      `INSERT INTO organization_entitlements (id, org_id, plan_id)
       VALUES ($1, $2, $3), ($4, $5, $3)`,
      [ROW_IDS.organization_entitlements.a, ORG_A, PLAN_ID, ROW_IDS.organization_entitlements.b, ORG_B],
    );

    await db.query(
      `INSERT INTO outlets (id, org_id, name, billing_mode)
       VALUES ($1, $2, 'Outlet A', 'PAY_AT_END'), ($3, $4, 'Outlet B', 'PAY_AT_END')`,
      [OUTLET_A, ORG_A, OUTLET_B, ORG_B],
    );

    await db.query(
      `INSERT INTO staff_users (id, org_id, email, password_hash, display_name)
       VALUES ($1, $2, 'owner@orga.test', 'hash-a', 'Owner A'), ($3, $4, 'owner@orgb.test', 'hash-b', 'Owner B')`,
      [STAFF_A, ORG_A, STAFF_B, ORG_B],
    );

    await db.query(
      `INSERT INTO customers (id, org_id, phone_e164, display_name)
       VALUES ($1, $2, '+919800000001', 'Customer A'), ($3, $4, '+919800000002', 'Customer B')`,
      [CUSTOMER_A, ORG_A, CUSTOMER_B, ORG_B],
    );

    await db.query(
      `INSERT INTO dining_sections (id, org_id, outlet_id, name, sort_order)
       VALUES ($1, $2, $3, 'Patio A', 1), ($4, $5, $6, 'Patio B', 1)`,
      [ROW_IDS.dining_sections.a, ORG_A, OUTLET_A, ROW_IDS.dining_sections.b, ORG_B, OUTLET_B],
    );

    await db.query(
      `INSERT INTO kitchen_stations (id, org_id, outlet_id, name, code)
       VALUES ($1, $2, $3, 'Tandoor A', 'TANDOOR'), ($4, $5, $6, 'Grill B', 'GRILL')`,
      [ROW_IDS.kitchen_stations.a, ORG_A, OUTLET_A, ROW_IDS.kitchen_stations.b, ORG_B, OUTLET_B],
    );

    await db.query(
      `INSERT INTO menu_categories (id, org_id, outlet_id, name)
       VALUES ($1, $2, $3, 'Mains A'), ($4, $5, $6, 'Mains B')`,
      [CAT_A, ORG_A, OUTLET_A, CAT_B, ORG_B, OUTLET_B],
    );

    await db.query(
      `INSERT INTO menu_items (id, org_id, outlet_id, category_id, name, price_paise, is_combo)
       VALUES
         ($1, $2, $3, $4, 'Combo A', 35000, true),
         ($5, $2, $3, $4, 'Paneer Tikka A', 20000, false),
         ($6, $7, $8, $9, 'Combo B', 40000, true),
         ($10, $7, $8, $9, 'Dal Tadka B', 18000, false)`,
      [ITEM_A1, ORG_A, OUTLET_A, CAT_A, ITEM_A2, ITEM_B1, ORG_B, OUTLET_B, CAT_B, ITEM_B2],
    );

    await db.query(
      `INSERT INTO menu_combo_components (id, org_id, outlet_id, combo_item_id, component_item_id)
       VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $10)`,
      [
        ROW_IDS.menu_combo_components.a,
        ORG_A,
        OUTLET_A,
        ITEM_A1,
        ITEM_A2,
        ROW_IDS.menu_combo_components.b,
        ORG_B,
        OUTLET_B,
        ITEM_B1,
        ITEM_B2,
      ],
    );

    await db.query(
      `INSERT INTO modifier_groups (id, org_id, outlet_id, name)
       VALUES ($1, $2, $3, 'Spice A'), ($4, $5, $6, 'Spice B')`,
      [MOD_GROUP_A, ORG_A, OUTLET_A, MOD_GROUP_B, ORG_B, OUTLET_B],
    );

    await db.query(
      `INSERT INTO modifiers (id, org_id, group_id, name, price_paise)
       VALUES ($1, $2, $3, 'Extra Hot A', 1000), ($4, $5, $6, 'Mild B', 500)`,
      [MOD_A, ORG_A, MOD_GROUP_A, MOD_B, ORG_B, MOD_GROUP_B],
    );

    await db.query(
      `INSERT INTO item_modifier_groups (item_id, group_id, org_id, sort_order)
       VALUES ($1, $2, $3, 0), ($4, $5, $6, 0)`,
      [ITEM_A2, MOD_GROUP_A, ORG_A, ITEM_B2, MOD_GROUP_B, ORG_B],
    );

    await db.query(
      `INSERT INTO tables (id, org_id, outlet_id, table_number, floor_state)
       VALUES ($1, $2, $3, 'T01', 'OCCUPIED'), ($4, $5, $6, 'T01', 'OCCUPIED')`,
      [TABLE_A, ORG_A, OUTLET_A, TABLE_B, ORG_B, OUTLET_B],
    );

    await db.query(
      `INSERT INTO table_sessions (id, org_id, outlet_id, table_id, customer_id, qr_token_version, status)
       VALUES ($1, $2, $3, $4, $5, 1, 'OPEN'), ($6, $7, $8, $9, $10, 1, 'OPEN')`,
      [SESSION_A, ORG_A, OUTLET_A, TABLE_A, CUSTOMER_A, SESSION_B, ORG_B, OUTLET_B, TABLE_B, CUSTOMER_B],
    );

    await db.query(
      `INSERT INTO table_session_participants (id, org_id, outlet_id, table_session_id, diner_key, guest_number, display_label, customer_id)
       VALUES ($1, $2, $3, $4, $5, 1, 'Guest A', $6), ($7, $8, $9, $10, $11, 1, 'Guest B', $12)`,
      [
        ROW_IDS.table_session_participants.a,
        ORG_A,
        OUTLET_A,
        SESSION_A,
        `customer:${CUSTOMER_A}`,
        CUSTOMER_A,
        ROW_IDS.table_session_participants.b,
        ORG_B,
        OUTLET_B,
        SESSION_B,
        `customer:${CUSTOMER_B}`,
        CUSTOMER_B,
      ],
    );

    await db.query(
      `INSERT INTO orders (id, org_id, outlet_id, table_id, session_id, customer_id, idempotency_key, status, payment_status, subtotal_paise, tax_paise, total_paise)
       VALUES
         ($1, $2, $3, $4, $5, $6, 'idem-a', 'CONFIRMED', 'POSTPAID_OPEN', 20000, 1000, 21000),
         ($7, $8, $9, $10, $11, $12, 'idem-b', 'CONFIRMED', 'POSTPAID_OPEN', 18000, 900, 18900)`,
      [ORDER_A, ORG_A, OUTLET_A, TABLE_A, SESSION_A, CUSTOMER_A, ORDER_B, ORG_B, OUTLET_B, TABLE_B, SESSION_B, CUSTOMER_B],
    );

    await db.query(
      `INSERT INTO bill_splits (id, org_id, outlet_id, table_session_id, split_index, label, strategy, total_paise)
       VALUES ($1, $2, $3, $4, 1, 'Split A1', 'EQUAL', 21000), ($5, $6, $7, $8, 1, 'Split B1', 'EQUAL', 18900)`,
      [ROW_IDS.bill_splits.a, ORG_A, OUTLET_A, SESSION_A, ROW_IDS.bill_splits.b, ORG_B, OUTLET_B, SESSION_B],
    );

    await db.query(
      `INSERT INTO payment_tenders (id, org_id, outlet_id, order_id, table_session_id, bill_split_id, method, amount_paise, recorded_by_staff_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'CASH', 21000, $7), ($8, $9, $10, $11, $12, $13, 'CARD', 18900, $14)`,
      [
        ROW_IDS.payment_tenders.a,
        ORG_A,
        OUTLET_A,
        ORDER_A,
        SESSION_A,
        ROW_IDS.bill_splits.a,
        STAFF_A,
        ROW_IDS.payment_tenders.b,
        ORG_B,
        OUTLET_B,
        ORDER_B,
        SESSION_B,
        ROW_IDS.bill_splits.b,
        STAFF_B,
      ],
    );

    await db.query(
      `INSERT INTO cashier_shifts (id, org_id, outlet_id, shift_number, status, opened_by_staff_id, opening_float_paise)
       VALUES ($1, $2, $3, 1, 'OPEN', $4, 50000), ($5, $6, $7, 1, 'OPEN', $8, 60000)`,
      [SHIFT_A, ORG_A, OUTLET_A, STAFF_A, SHIFT_B, ORG_B, OUTLET_B, STAFF_B],
    );

    await db.query(
      `INSERT INTO cash_drawer_movements (id, org_id, outlet_id, shift_id, movement_type, amount_paise, reason, actor_staff_id)
       VALUES ($1, $2, $3, $4, 'FLOAT_TOP_UP', 10000, 'Change A', $5), ($6, $7, $8, $9, 'SAFE_DROP', 20000, 'Drop B', $10)`,
      [
        ROW_IDS.cash_drawer_movements.a,
        ORG_A,
        OUTLET_A,
        SHIFT_A,
        STAFF_A,
        ROW_IDS.cash_drawer_movements.b,
        ORG_B,
        OUTLET_B,
        SHIFT_B,
        STAFF_B,
      ],
    );

    await db.query(
      `INSERT INTO outlet_alert_thresholds (id, org_id, outlet_id, updated_by_staff_id)
       VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
      [
        ROW_IDS.outlet_alert_thresholds.a,
        ORG_A,
        OUTLET_A,
        STAFF_A,
        ROW_IDS.outlet_alert_thresholds.b,
        ORG_B,
        OUTLET_B,
        STAFF_B,
      ],
    );

    await db.query(
      `INSERT INTO operational_alert_acknowledgements (id, org_id, outlet_id, alert_key, alert_type, severity, status, actor_staff_id)
       VALUES ($1, $2, $3, 'alert-a', 'UNSTARTED_KOT', 'WARNING', 'ACKNOWLEDGED', $4),
              ($5, $6, $7, 'alert-b', 'UNSTARTED_KOT', 'CRITICAL', 'ACKNOWLEDGED', $8)`,
      [
        ROW_IDS.operational_alert_acknowledgements.a,
        ORG_A,
        OUTLET_A,
        STAFF_A,
        ROW_IDS.operational_alert_acknowledgements.b,
        ORG_B,
        OUTLET_B,
        STAFF_B,
      ],
    );

    await db.query(
      `INSERT INTO service_calls (id, org_id, outlet_id, table_id, session_id, table_number, section, reasons, reason, status)
       VALUES ($1, $2, $3, $4, $5, 'T01', 'Main', ARRAY['Water'], 'Water', 'PENDING'),
              ($6, $7, $8, $9, $10, 'T01', 'Main', ARRAY['Cutlery'], 'Cutlery', 'PENDING')`,
      [
        ROW_IDS.service_calls.a,
        ORG_A,
        OUTLET_A,
        TABLE_A,
        SESSION_A,
        ROW_IDS.service_calls.b,
        ORG_B,
        OUTLET_B,
        TABLE_B,
        SESSION_B,
      ],
    );

    await db.query(
      `INSERT INTO printer_profiles (id, org_id, outlet_id, station_id, name, role)
       VALUES ($1, $2, $3, $4, 'Printer A', 'KITCHEN_STATION'), ($5, $6, $7, $8, 'Printer B', 'KITCHEN_STATION')`,
      [
        ROW_IDS.printer_profiles.a,
        ORG_A,
        OUTLET_A,
        ROW_IDS.kitchen_stations.a,
        ROW_IDS.printer_profiles.b,
        ORG_B,
        OUTLET_B,
        ROW_IDS.kitchen_stations.b,
      ],
    );

    await db.query(
      `INSERT INTO print_jobs (id, org_id, outlet_id, printer_profile_id, document_type, reference_type, reference_id, escpos_base64, preview_text)
       VALUES ($1, $2, $3, $4, 'GST_RECEIPT', 'ORDER', $5, 'AQID', 'Receipt A'),
              ($6, $7, $8, $9, 'GST_RECEIPT', 'ORDER', $10, 'BAUG', 'Receipt B')`,
      [
        ROW_IDS.print_jobs.a,
        ORG_A,
        OUTLET_A,
        ROW_IDS.printer_profiles.a,
        ORDER_A,
        ROW_IDS.print_jobs.b,
        ORG_B,
        OUTLET_B,
        ROW_IDS.printer_profiles.b,
        ORDER_B,
      ],
    );

    await db.query(
      `INSERT INTO audit_logs (id, org_id, actor_id, actor_type, action, resource, resource_id)
       VALUES ($1, $2, $3, 'staff', 'TEST_A', 'order', $4),
              ($5, $6, $7, 'staff', 'TEST_B', 'order', $8)`,
      [ROW_IDS.audit_logs.a, ORG_A, STAFF_A, ORDER_A, ROW_IDS.audit_logs.b, ORG_B, STAFF_B, ORDER_B],
    );
  }

  async function withAppTx<T>(
    orgId: string | null,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      if (orgId) {
        await client.query(`SELECT set_config('app.current_org_id', $1, true)`, [orgId]);
      }
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  it('0. Role hygiene: dineflow_app is non-superuser with NOBYPASSRLS', async () => {
    const { rows } = await adminPool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'dineflow_app'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.rolsuper).toBe(false);
    expect(rows[0]!.rolbypassrls).toBe(false);
  });

  it('1. Exhaustive Forced-RLS metadata & live row_security_active() across all org_id tables (0001-0047)', async () => {
    const { rows: tableRows } = await adminPool.query<{
      tablename: string;
      rlsenabled: boolean;
      rlsforced: boolean;
    }>(`
      SELECT
        c.relname AS tablename,
        c.relrowsecurity AS rlsenabled,
        c.relforcerowsecurity AS rlsforced
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE
        n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname NOT LIKE '_migrations%'
        AND EXISTS (
          SELECT 1
          FROM information_schema.columns col
          WHERE col.table_schema = 'public'
            AND col.table_name = c.relname
            AND col.column_name = 'org_id'
        )
      ORDER BY c.relname ASC
    `);

    const expectedPhaseTables = [
      'organization_entitlements',
      'kitchen_stations',
      'outlet_alert_thresholds',
      'operational_alert_acknowledgements',
      'bill_splits',
      'payment_tenders',
      'cashier_shifts',
      'cash_drawer_movements',
      'printer_profiles',
      'print_jobs',
      'table_session_participants',
      'menu_combo_components',
      'dining_sections',
      'invoice_counters',
      'service_calls',
    ];
    const discoveredNames = tableRows.map((r) => r.tablename);
    for (const tbl of expectedPhaseTables) {
      expect(discoveredNames).toContain(tbl);
    }

    const metadataViolations = tableRows.filter((r) => !r.rlsenabled || !r.rlsforced);
    expect(
      metadataViolations,
      `Tables missing ENABLE/FORCE ROW LEVEL SECURITY: ${metadataViolations.map((v) => v.tablename).join(', ')}`,
    ).toEqual([]);

    const { rows: policyRows } = await adminPool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'tenant_isolation'`,
    );
    const tablesWithPolicy = new Set(policyRows.map((p) => p.tablename));
    const missingPolicy = discoveredNames.filter((t) => !tablesWithPolicy.has(t));
    expect(missingPolicy, `Tables missing tenant_isolation policy: ${missingPolicy.join(', ')}`).toEqual([]);

    // Verify under dineflow_app that row_security_active() returns true for EVERY single org_id table
    const inactiveAsApp: string[] = [];
    const client = await appPool.connect();
    try {
      for (const tbl of discoveredNames) {
        const { rows } = await client.query<{ active: boolean }>(
          `SELECT row_security_active(to_regclass($1)) AS active`,
          [`public.${tbl}`],
        );
        if (rows[0]?.active !== true) {
          inactiveAsApp.push(tbl);
        }
      }
    } finally {
      client.release();
    }
    expect(
      inactiveAsApp,
      `Tables where row_security_active() is NOT true for dineflow_app: ${inactiveAsApp.join(', ')}`,
    ).toEqual([]);
  });

  it('2. Two-tenant SELECT/UPDATE/INSERT isolation under dineflow_app across Phase 0-6 & Fix 1-5 tables', async () => {
    const tablesToAssert: Array<{
      table: keyof typeof ROW_IDS;
      insertSql: string;
      insertParamsCrossTenant: unknown[];
      updateOrgBColumnSql?: string;
    }> = [
      {
        table: 'organization_entitlements',
        insertSql: `INSERT INTO organization_entitlements (org_id, plan_id) VALUES ($1, $2)`,
        insertParamsCrossTenant: [ORG_B, PLAN_ID],
        updateOrgBColumnSql: `UPDATE organization_entitlements SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'dining_sections',
        insertSql: `INSERT INTO dining_sections (org_id, outlet_id, name) VALUES ($1, $2, 'Cross')`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B],
        updateOrgBColumnSql: `UPDATE dining_sections SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'kitchen_stations',
        insertSql: `INSERT INTO kitchen_stations (org_id, outlet_id, name, code) VALUES ($1, $2, 'Cross', 'CROSS')`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B],
        updateOrgBColumnSql: `UPDATE kitchen_stations SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'menu_combo_components',
        insertSql: `INSERT INTO menu_combo_components (org_id, outlet_id, combo_item_id, component_item_id) VALUES ($1, $2, $3, $4)`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, ITEM_A1, ITEM_A2],
        updateOrgBColumnSql: `UPDATE menu_combo_components SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'outlet_alert_thresholds',
        insertSql: `INSERT INTO outlet_alert_thresholds (org_id, outlet_id) VALUES ($1, $2)`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B],
        updateOrgBColumnSql: `UPDATE outlet_alert_thresholds SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'operational_alert_acknowledgements',
        insertSql: `INSERT INTO operational_alert_acknowledgements (org_id, outlet_id, alert_key, alert_type, severity, status, actor_staff_id) VALUES ($1, $2, 'k-cross', 'UNSTARTED_KOT', 'WARNING', 'ACKNOWLEDGED', $3)`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, STAFF_B],
        updateOrgBColumnSql: `UPDATE operational_alert_acknowledgements SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'service_calls',
        insertSql: `INSERT INTO service_calls (org_id, outlet_id, table_id, session_id, table_number, reasons, reason, status) VALUES ($1, $2, $3, $4, 'T99', ARRAY['Water'], 'Water', 'PENDING')`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, TABLE_B, SESSION_B],
        updateOrgBColumnSql: `UPDATE service_calls SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'bill_splits',
        insertSql: `INSERT INTO bill_splits (org_id, outlet_id, table_session_id, split_index, label, strategy, total_paise) VALUES ($1, $2, $3, 9, 'Cross', 'EQUAL', 1000)`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, SESSION_B],
        updateOrgBColumnSql: `UPDATE bill_splits SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'payment_tenders',
        insertSql: `INSERT INTO payment_tenders (org_id, outlet_id, order_id, table_session_id, method, amount_paise) VALUES ($1, $2, $3, $4, 'CASH', 1000)`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, ORDER_B, SESSION_B],
      },
      {
        table: 'cashier_shifts',
        insertSql: `INSERT INTO cashier_shifts (org_id, outlet_id, shift_number, status, opened_by_staff_id) VALUES ($1, $2, 99, 'CLOSED', $3)`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, STAFF_B],
        updateOrgBColumnSql: `UPDATE cashier_shifts SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'cash_drawer_movements',
        insertSql: `INSERT INTO cash_drawer_movements (org_id, outlet_id, shift_id, movement_type, amount_paise, reason, actor_staff_id) VALUES ($1, $2, $3, 'FLOAT_TOP_UP', 500, 'Cross', $4)`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, SHIFT_B, STAFF_B],
      },
      {
        table: 'printer_profiles',
        insertSql: `INSERT INTO printer_profiles (org_id, outlet_id, name, role) VALUES ($1, $2, 'Cross Printer', 'EXPO_ALL')`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B],
        updateOrgBColumnSql: `UPDATE printer_profiles SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'print_jobs',
        insertSql: `INSERT INTO print_jobs (org_id, outlet_id, document_type, reference_type, reference_id, escpos_base64, preview_text) VALUES ($1, $2, 'GST_RECEIPT', 'ORDER', $3, 'AQ==', 'Cross')`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, ORDER_B],
        updateOrgBColumnSql: `UPDATE print_jobs SET org_id = $1 WHERE id = $2`,
      },
      {
        table: 'table_session_participants',
        insertSql: `INSERT INTO table_session_participants (org_id, outlet_id, table_session_id, diner_key, guest_number, display_label) VALUES ($1, $2, $3, 'diner:cross', 99, 'Cross Guest')`,
        insertParamsCrossTenant: [ORG_B, OUTLET_B, SESSION_B],
        updateOrgBColumnSql: `UPDATE table_session_participants SET org_id = $1 WHERE id = $2`,
      },
    ];

    for (const entry of tablesToAssert) {
      const ids = ROW_IDS[entry.table];

      // 1) SELECT as Org A returns ONLY Org A rows, and 0 rows for Org B IDs
      await withAppTx(ORG_A, async (c) => {
        const allVisible = await c.query<{ id: string; org_id: string }>(
          `SELECT id, org_id FROM ${entry.table}`,
        );
        expect(allVisible.rows.map((r) => r.org_id)).toEqual([ORG_A]);
        expect(allVisible.rows.map((r) => r.id)).toEqual([ids.a]);

        const crossLookup = await c.query(
          `SELECT id FROM ${entry.table} WHERE id = $1`,
          [ids.b],
        );
        expect(crossLookup.rows).toHaveLength(0);
      });

      // 2) Cross-tenant INSERT (org_id = ORG_B) while context is ORG_A rejects with 42501
      await expect(
        withAppTx(ORG_A, async (c) => {
          await c.query(entry.insertSql, entry.insertParamsCrossTenant);
        }),
      ).rejects.toMatchObject({ code: '42501' });

      // 3) Cross-tenant UPDATE affecting Org B row returns 0 rows; mutating Org A row's org_id -> ORG_B rejects with 42501
      if (entry.updateOrgBColumnSql) {
        await withAppTx(ORG_A, async (c) => {
          const updOther = await c.query(
            `UPDATE ${entry.table} SET updated_at = NOW() WHERE id = $1`,
            [ids.b],
          );
          expect(updOther.rowCount).toBe(0);
        });

        await expect(
          withAppTx(ORG_A, async (c) => {
            await c.query(entry.updateOrgBColumnSql!, [ORG_B, ids.a]);
          }),
        ).rejects.toMatchObject({ code: '42501' });
      }
    }

    // Legacy harness table sanity under app.current_org_id
    const harnessA = await withAppTx(ORG_A, (c) =>
      c.query<{ label: string }>(`SELECT label FROM _rls_test_items`),
    );
    expect(harnessA.rows).toEqual([{ label: 'org-a-item' }]);
  });

  it('3. Default-deny fail-closed check: NO app.current_org_id / app.org_id set returns 0 rows and rejects writes with 42501', async () => {
    const tablesToCheck = [
      '_rls_test_items',
      'organization_entitlements',
      'kitchen_stations',
      'outlet_alert_thresholds',
      'operational_alert_acknowledgements',
      'bill_splits',
      'payment_tenders',
      'cashier_shifts',
      'cash_drawer_movements',
      'printer_profiles',
      'print_jobs',
      'table_session_participants',
      'menu_combo_components',
      'invoice_counters',
      'service_calls',
    ];

    for (const tbl of tablesToCheck) {
      const res = await withAppTx(null, (c) => c.query(`SELECT * FROM ${tbl}`));
      expect(res.rows, `Expected 0 rows on ${tbl} when no org context is set`).toHaveLength(0);
    }

    await expect(
      withAppTx(null, (c) =>
        c.query(`INSERT INTO _rls_test_items (org_id, label) VALUES ($1, 'no-ctx')`, [ORG_A]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withAppTx(null, (c) =>
        c.query(
          `INSERT INTO kitchen_stations (org_id, outlet_id, name, code) VALUES ($1, $2, 'NoCtx', 'NOCTX')`,
          [ORG_A, OUTLET_A],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('4. Views RLS Check (0031/0032): modifier_options and menu_item_modifier_groups enforce security_invoker under dineflow_app', async () => {
    // Verify views enforce security_invoker = true in pg_class.reloptions
    const { rows: viewMeta } = await adminPool.query<{
      relname: string;
      reloptions: string[] | null;
    }>(
      `SELECT c.relname, c.reloptions
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind = 'v'
         AND c.relname IN ('modifier_options', 'menu_item_modifier_groups')
       ORDER BY c.relname ASC`,
    );
    expect(viewMeta).toHaveLength(2);
    for (const vm of viewMeta) {
      expect(vm.reloptions ?? []).toContain('security_invoker=true');
    }

    // With ORG_A context: views MUST return ONLY ORG_A rows (never leak ORG_B)
    const modOptsA = await withAppTx(ORG_A, (c) =>
      c.query<{ id: string; org_id: string }>(`SELECT id, org_id FROM modifier_options`),
    );
    expect(modOptsA.rows).toEqual([{ id: MOD_A, org_id: ORG_A }]);

    const itemModGroupsA = await withAppTx(ORG_A, (c) =>
      c.query<{ menu_item_id: string; org_id: string }>(
        `SELECT menu_item_id, org_id FROM menu_item_modifier_groups`,
      ),
    );
    expect(itemModGroupsA.rows).toEqual([{ menu_item_id: ITEM_A2, org_id: ORG_A }]);

    // With NO tenant context: views MUST return 0 rows
    const modOptsNoCtx = await withAppTx(null, (c) =>
      c.query(`SELECT id, org_id FROM modifier_options`),
    );
    expect(modOptsNoCtx.rows).toHaveLength(0);

    const itemModGroupsNoCtx = await withAppTx(null, (c) =>
      c.query(`SELECT menu_item_id, org_id FROM menu_item_modifier_groups`),
    );
    expect(itemModGroupsNoCtx.rows).toHaveLength(0);
  });

  it('5. Append-only grant enforcement under dineflow_app: DELETE rejected with 42501 on payment_tenders, cash_drawer_movements, print_jobs, audit_logs', async () => {
    const appendOnlyDeleteBlocked: Array<{ table: keyof typeof ROW_IDS; id: string }> = [
      { table: 'payment_tenders', id: ROW_IDS.payment_tenders.a },
      { table: 'cash_drawer_movements', id: ROW_IDS.cash_drawer_movements.a },
      { table: 'print_jobs', id: ROW_IDS.print_jobs.a },
      { table: 'audit_logs', id: ROW_IDS.audit_logs.a },
      { table: 'service_calls', id: ROW_IDS.service_calls.a },
    ];

    for (const target of appendOnlyDeleteBlocked) {
      await expect(
        withAppTx(ORG_A, (c) =>
          c.query(`DELETE FROM ${target.table} WHERE id = $1`, [target.id]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }

    // Strictly append-only tables also reject UPDATE under dineflow_app
    for (const tbl of ['payment_tenders', 'cash_drawer_movements', 'audit_logs'] as const) {
      await expect(
        withAppTx(ORG_A, (c) =>
          c.query(`UPDATE ${tbl} SET org_id = $1 WHERE id = $2`, [ORG_A, ROW_IDS[tbl].a]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('6. S5A Migration 0047 Forced-RLS & SECURITY DEFINER isolation under dineflow_app (organizations, invoice_counters, narrow helpers)', async () => {
    const { rows: orgRls } = await adminPool.query<{
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'organizations'`,
    );
    expect(orgRls[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    const client = await appPool.connect();
    try {
      const { rows: activeRows } = await client.query<{ org_active: boolean; ic_active: boolean }>(
        `SELECT row_security_active(to_regclass('public.organizations')) AS org_active,
                row_security_active(to_regclass('public.invoice_counters')) AS ic_active`,
      );
      expect(activeRows[0]).toEqual({ org_active: true, ic_active: true });
    } finally {
      client.release();
    }

    // organizations: fail-closed with no GUC and strict tenant isolation under dineflow_app
    const orgNoCtx = await withAppTx(null, (c) => c.query(`SELECT id FROM organizations`));
    expect(orgNoCtx.rows).toHaveLength(0);

    await withAppTx(ORG_A, async (c) => {
      const visible = await c.query<{ id: string }>(`SELECT id FROM organizations`);
      expect(visible.rows.map((r) => r.id)).toEqual([ORG_A]);
      const cross = await c.query<{ id: string }>(`SELECT id FROM organizations WHERE id = $1`, [ORG_B]);
      expect(cross.rows).toHaveLength(0);
    });

    // invoice_counters: tenant isolation + cross-tenant INSERT rejected (42501)
    await adminPool.query(
      `INSERT INTO invoice_counters (org_id, outlet_id, fiscal_year, last_no)
       VALUES ($1, $2, 2026, 7), ($3, $4, 2026, 42)
       ON CONFLICT (outlet_id, fiscal_year) DO NOTHING`,
      [ORG_A, OUTLET_A, ORG_B, OUTLET_B],
    );

    await withAppTx(ORG_A, async (c) => {
      const counters = await c.query<{ org_id: string; outlet_id: string; last_no: number }>(
        `SELECT org_id, outlet_id, last_no FROM invoice_counters`,
      );
      expect(counters.rows).toEqual([{ org_id: ORG_A, outlet_id: OUTLET_A, last_no: 7 }]);
    });

    await expect(
      withAppTx(ORG_A, (c) =>
        c.query(
          `INSERT INTO invoice_counters (org_id, outlet_id, fiscal_year, last_no) VALUES ($1, $2, 2027, 1)`,
          [ORG_B, OUTLET_B],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Narrow SECURITY DEFINER helpers callable as dineflow_app without exposing settings/secrets
    const loginOrg = await appPool.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM resolve_active_org_for_login(NULL, 'org-a-bistro')`,
    );
    expect(loginOrg.rows).toEqual([{ id: ORG_A, slug: 'org-a-bistro' }]);

    const summary = await appPool.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM list_organizations_summary_for_platform()`,
    );
    expect(summary.rows.map((r) => r.id).sort()).toEqual([ORG_A, ORG_B].sort());
  });
});
