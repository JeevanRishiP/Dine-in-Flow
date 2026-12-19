import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConflictException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Pool, PoolClient } from 'pg';
import { ErrorCode, Permission, ROLE_PERMISSIONS } from '@dineflow/contracts';
import { RbacGuard } from '../guards/rbac.guard.js';
import { assertCustomerAccessScope } from '../utils/ownership.utils.js';
import { verifyJwt } from '../utils/jwt.utils.js';
import { TokenService } from '../../modules/auth/token.service.js';
import { StaffAuthService } from '../../modules/auth/staff-auth.service.js';
import { hashPassword } from '../../modules/auth/crypto.js';
import { PrintingController } from '../../modules/printing/printing.controller.js';
import { CustomerPrivacyController } from '../../modules/privacy/privacy.controller.js';
import { CustomerLoyaltyController } from '../../modules/loyalty/loyalty.controller.js';
import { LoyaltyService } from '../../modules/loyalty/loyalty.service.js';
import { TablesService } from '../../modules/tables/tables.service.js';
import { PaymentsService } from '../../modules/payments/payments.service.js';
import { RazorpayAdapter } from '../../modules/payments/razorpay.adapter.js';
import { OrdersService } from '../../modules/orders/orders.service.js';
import * as dbClient from '../../db/client.js';

vi.mock('../../config/config.js', () => ({
  getConfig: () => ({
    JWT_SECRET: 'test-jwt-secret-at-least-32-chars-long!',
    OTP_HMAC_PEPPER: 'test-otp-pepper-at-least-32-chars-long!',
    QR_TOKEN_SECRET: 'test-qr-secret-at-least-32-chars-long!!',
    REDIS_URL: 'redis://localhost:6380',
    DATABASE_URL: 'postgresql://dineflow_app:pass@localhost:5433/dineflow',
    NODE_ENV: 'test',
  }),
}));

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const OUTLET_A = '33333333-3333-4333-8333-333333333333';
const OUTLET_B = '44444444-4444-4444-8444-444444444444';
const TABLE_A = '55555555-5555-4555-8555-555555555555';
const TABLE_B = '66666666-6666-4666-8666-666666666666';
const STAFF_ID = '77777777-7777-4777-8777-777777777777';
const CUST_A = '88888888-8888-4888-8888-888888888888';
const CUST_B = '99999999-9999-4999-8999-999999999999';
const SESSION_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORDER_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEST_SECRET = 'test-jwt-secret-at-least-32-chars-long!';

function mockExecutionContext(
  handler: () => unknown,
  controllerClass: unknown,
  authHeader?: string,
): ExecutionContext {
  const req: { headers: Record<string, string | undefined>; user?: unknown } = {
    headers: authHeader ? { authorization: authHeader } : {},
  };
  return {
    getHandler: () => handler,
    getClass: () => controllerClass,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

describe('Phase S5A Security & Financial Integrity Remediation', () => {
  const reflector = new Reflector();
  let tokenService: TokenService;

  beforeEach(() => {
    vi.restoreAllMocks();
    tokenService = new TokenService(new JwtService({}));
  });

  // ─── 1. Auth, RBAC, Lockout & Domain-Separated JWTs ────────────────────────

  describe('1. Auth, RBAC, DB Lockout & Domain-Separated JWTs', () => {
    it('strips TENANT_MANAGE from MANAGER and denies MANAGER on printer CRUD', () => {
      expect(ROLE_PERMISSIONS['MANAGER']).not.toContain(Permission.TENANT_MANAGE);
      expect(ROLE_PERMISSIONS['OWNER']).toContain(Permission.TENANT_MANAGE);

      const guard = new RbacGuard(reflector, tokenService);
      const managerJwt = tokenService.signAccessToken({
        sub: STAFF_ID,
        org: ORG_A,
        outletId: OUTLET_A,
        role: 'MANAGER',
        type: 'staff_access',
      });
      const ownerJwt = tokenService.signAccessToken({
        sub: STAFF_ID,
        org: ORG_A,
        outletId: OUTLET_A,
        role: 'OWNER',
        type: 'staff_access',
      });

      expect(() =>
        guard.canActivate(
          mockExecutionContext(
            PrintingController.prototype.createPrinter,
            PrintingController,
            `Bearer ${managerJwt}`,
          ),
        ),
      ).toThrow();
      expect(
        guard.canActivate(
          mockExecutionContext(
            PrintingController.prototype.createPrinter,
            PrintingController,
            `Bearer ${ownerJwt}`,
          ),
        ),
      ).toBe(true);
    });

    it('blocks staff_access tokens on CUSTOMER_READ / CUSTOMER_UPDATE endpoints', () => {
      const guard = new RbacGuard(reflector, tokenService);
      const ownerJwt = tokenService.signAccessToken({
        sub: STAFF_ID,
        org: ORG_A,
        role: 'OWNER',
        type: 'staff_access',
      });

      expect(() =>
        guard.canActivate(
          mockExecutionContext(
            CustomerPrivacyController.prototype.exportMyData,
            CustomerPrivacyController,
            `Bearer ${ownerJwt}`,
          ),
        ),
      ).toThrow();
    });

    it('rejects cross-audience tokens and alg:none tokens in TokenService and verifyJwt', () => {
      const staffJwt = tokenService.signAccessToken({
        sub: STAFF_ID,
        org: ORG_A,
        role: 'OWNER',
        type: 'staff_access',
      });
      const custJwt = tokenService.signAccessToken({
        sub: CUST_A,
        org: ORG_A,
        phone: '+919876543210',
        type: 'customer_access',
      });
      const guestJwt = tokenService.signGuestSessionToken({
        sub: SESSION_1,
        org: ORG_A,
        outlet: OUTLET_A,
        table: TABLE_A,
        sessionId: SESSION_1,
        tempCustomerId: CUST_B,
        type: 'guest_session',
      });
      const preMfaJwt = tokenService.signPreMfaToken({
        sub: STAFF_ID,
        org: ORG_A,
        role: 'OWNER',
      });
      const tempCookieJwt = tokenService.signTempCustomerToken({
        sub: CUST_B,
        org: ORG_A,
        outlet: OUTLET_A,
      });

      expect(tokenService.verifyAccessToken(staffJwt)?.type).toBe('staff_access');
      expect(tokenService.verifyAccessToken(custJwt)?.type).toBe('customer_access');
      expect(tokenService.verifyAccessToken(guestJwt)?.type).toBe('guest_session');
      expect(tokenService.verifyAccessToken(preMfaJwt)).toBeNull();
      expect(tokenService.verifyAccessToken(tempCookieJwt)).toBeNull();
      expect(tokenService.verifyPreMfaToken(staffJwt)).toBeNull();
      expect(tokenService.verifyTempCustomerToken(guestJwt)).toBeNull();

      expect(verifyJwt(staffJwt, TEST_SECRET, 'staff')?.sub).toBe(STAFF_ID);
      expect(verifyJwt(staffJwt, TEST_SECRET, 'customer')).toBeNull();
      expect(verifyJwt(custJwt, TEST_SECRET, 'staff')).toBeNull();
      expect(verifyJwt(guestJwt, TEST_SECRET, 'staff')).toBeNull();
      expect(verifyJwt(guestJwt, TEST_SECRET, 'guest')?.sub).toBe(SESSION_1);

      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(
        JSON.stringify({
          sub: STAFF_ID,
          org: ORG_A,
          role: 'OWNER',
          type: 'staff_access',
          iss: 'dineflow-api',
          aud: 'staff',
        }),
      ).toString('base64url');
      expect(verifyJwt(`${header}.${body}.`, TEST_SECRET, 'staff')).toBeNull();
    });

    it('rejects hardcoded fallback passwords and enforces persistent DB lockout (5 failures -> 429)', async () => {
      const realHash = await hashPassword('DifferentStrongPass#99');
      let failedAttempts = 0;
      let lockedUntil: string | null = null;

      const tenantClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('FROM staff_users') && sql.includes('SELECT')) {
            return {
              rows: [
                {
                  id: STAFF_ID,
                  username: 'pilot-owner',
                  email: 'owner@pilot.in',
                  display_name: 'Owner',
                  password_hash: realHash,
                  is_active: true,
                  totp_enrolled_at: null,
                  failed_login_attempts: failedAttempts,
                  locked_until: lockedUntil,
                },
              ],
            };
          }
          if (sql.includes('UPDATE staff_users') && sql.includes('failed_login_attempts = COALESCE')) {
            failedAttempts += 1;
            if (failedAttempts >= 5) {
              lockedUntil = new Date(Date.now() + 15 * 60_000).toISOString();
            }
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }),
      } as unknown as PoolClient;

      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
        async (_org, fn) => fn(tenantClient),
      );

      const staffAuth = new StaffAuthService(tokenService);

      for (const pw of ['1234', 'PilotLaunch2026!', 'PilotStaff2026!', 'wrong1', 'wrong2']) {
        await expect(staffAuth.login(ORG_A, 'pilot-owner', pw, '127.0.0.1')).rejects.toMatchObject({
          status: 401,
          code: ErrorCode.INVALID_CREDENTIALS,
        });
      }

      // 6th attempt fails immediately with 429 RATE_LIMITED even with the real password
      await expect(
        staffAuth.login(ORG_A, 'pilot-owner', 'DifferentStrongPass#99', '127.0.0.1'),
      ).rejects.toMatchObject({
        status: 429,
        code: ErrorCode.RATE_LIMITED,
      });
    });

    it('ignores spoofed dto.customerId and requires verified Bearer auth on public/coupons/apply', async () => {
      const loyaltyService = {
        resolveOrgIdByOutlet: vi.fn().mockResolvedValue(ORG_A),
        validateCoupon: vi.fn().mockResolvedValue({ valid: true, discountPaise: 1000 }),
      } as unknown as LoyaltyService;
      const ctrl = new CustomerLoyaltyController(loyaltyService, tokenService);

      await expect(
        ctrl.applyCouponPublic({
          code: 'VIP10',
          outletId: OUTLET_A,
          subtotalPaise: 50000,
          customerId: CUST_A, // spoofed in body without JWT
        }),
      ).rejects.toMatchObject({ status: 401, code: ErrorCode.UNAUTHORIZED });

      await ctrl.validateCoupon({
        code: 'VIP10',
        outletId: OUTLET_A,
        subtotalPaise: 50000,
        customerId: CUST_A, // spoofed in body without JWT
      });
      expect(loyaltyService.validateCoupon).toHaveBeenCalledWith(ORG_A, {
        code: 'VIP10',
        outletId: OUTLET_A,
        subtotalPaise: 50000,
      });
    });
  });

  // ─── 2. Shared-Table IDOR, Join Code & Merge Guards ─────────────────────────

  describe('2. Shared-Table IDOR, 4-Digit Join Code & Merge Conflict Guards', () => {
    it('prevents co-seated diners from accessing orders explicitly owned by another diner', () => {
      expect(() =>
        assertCustomerAccessScope(
          { sessionId: SESSION_1, tempCustomerId: CUST_A },
          {
            session_id: SESSION_1,
            customer_id: null,
            temp_customer_id: CUST_B,
            session_customer_id: null,
            session_temp_customer_id: CUST_A,
            table_sharing_mode: 'PRIVATE_PARTY',
          },
        ),
      ).toThrow();

      expect(() =>
        assertCustomerAccessScope(
          { sessionId: SESSION_1, tempCustomerId: CUST_B },
          {
            session_id: SESSION_1,
            customer_id: null,
            temp_customer_id: null,
            session_customer_id: null,
            session_temp_customer_id: CUST_A,
            table_sharing_mode: 'SHARED_COMMUNAL',
            is_session_check: false,
          },
        ),
      ).toThrow();
    });

    it('allows multi-device manual join on an already-occupied table without joinCode while enforcing strict cross-device IDOR isolation', async () => {
      const poolQuery = vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('resolve_outlet_org')) {
          return { rows: [{ resolve_outlet_org: ORG_A }] };
        }
        if (sql.includes('list_public_outlet_tables')) {
          return {
            rows: [{ id: TABLE_A, org_id: ORG_A, outlet_id: OUTLET_A, table_number: 'T04', section: 'Main', capacity: 4 }],
          };
        }
        return { rows: [] };
      });
      vi.spyOn(dbClient, 'getPool').mockReturnValue({ query: poolQuery } as unknown as Pool);

      const tenantClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('SELECT qr_token_version, id')) {
            return {
              rows: [
                {
                  id: TABLE_A,
                  org_id: ORG_A,
                  outlet_id: OUTLET_A,
                  table_number: 'T04',
                  qr_token_version: 1,
                  active_session_id: SESSION_1,
                  merged_into_table_id: null,
                },
              ],
            };
          }
          if (sql.includes('FROM table_sessions') && sql.includes('FOR UPDATE')) {
            return {
              rows: [
                {
                  id: SESSION_1,
                  org_id: ORG_A,
                  outlet_id: OUTLET_A,
                  table_id: TABLE_A,
                  status: 'OPEN',
                  pax: 2,
                  opened_at: new Date().toISOString(),
                  customer_id: CUST_A,
                  temp_customer_id: null,
                  join_code: '4829',
                },
              ],
            };
          }
          if (sql.includes('INSERT INTO temp_customers')) {
            return { rows: [{ id: CUST_B }] };
          }
          if (sql.includes('table_session_participants') && sql.includes('SELECT')) {
            return { rows: [] };
          }
          if (sql.includes('MAX(guest_number)')) {
            return { rows: [{ next_num: 2 }] };
          }
          if (sql.includes('INSERT INTO table_session_participants')) {
            return { rows: [{ guest_number: 2, display_label: 'Guest 2' }] };
          }
          if (sql.includes('FROM tables') && sql.includes('merged_into_table_id')) {
            return { rows: [] };
          }
          return { rows: [], rowCount: 1 };
        }),
      } as unknown as PoolClient;
      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
        async (_org, fn) => fn(tenantClient),
      );

      const tablesService = new TablesService(tokenService);

      // Second diner entering occupied table number manually joins shared session without needing a PIN gate
      const joinedWithoutCode = await tablesService.openManualSession({
        outlet_id: OUTLET_A,
        table_number: '4',
        pax: 2,
      });
      expect(joinedWithoutCode.id).toBe(SESSION_1);
      expect(joinedWithoutCode.tempCustomerId).toBe(CUST_B);
      expect(joinedWithoutCode.guestNumber).toBe(2);

      // Cross-device IDOR isolation MUST still reject CUST_B accessing CUST_A's order
      expect(() =>
        assertCustomerAccessScope(
          { sessionId: SESSION_1, tempCustomerId: CUST_B },
          { session_id: SESSION_1, customer_id: CUST_A, temp_customer_id: null },
        ),
      ).toThrow();
    });

    it('rejects mergeTables with 409 CONFLICT when secondary table holds active bill splits or tenders', async () => {
      const tenantClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('FROM tables') && sql.includes('FOR UPDATE')) {
            return {
              rows: [
                {
                  id: TABLE_A,
                  org_id: ORG_A,
                  outlet_id: OUTLET_A,
                  table_number: 'T01',
                  capacity: 4,
                  floor_state: 'OCCUPIED',
                  active_session_id: SESSION_1,
                  merged_into_table_id: null,
                  qr_token_version: 1,
                  is_active: true,
                },
                {
                  id: TABLE_B,
                  org_id: ORG_A,
                  outlet_id: OUTLET_A,
                  table_number: 'T02',
                  capacity: 4,
                  floor_state: 'OCCUPIED',
                  active_session_id: 'sec-sess-1',
                  merged_into_table_id: null,
                  qr_token_version: 1,
                  is_active: true,
                },
              ],
            };
          }
          if (sql.includes('FROM tables') && sql.includes('merged_into_table_id = ANY')) {
            return { rows: [] };
          }
          if (sql.includes('FROM table_reservations')) {
            return { rows: [] };
          }
          if (sql.includes('FROM table_sessions ts') && sql.includes('bill_splits')) {
            return { rows: [{ id: 'sec-sess-1' }] };
          }
          return { rows: [] };
        }),
      } as unknown as PoolClient;
      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
        async (_org, fn) => fn(tenantClient),
      );

      const tablesService = new TablesService(tokenService);
      await expect(
        tablesService.mergeTables(
          ORG_A,
          TABLE_A,
          { secondaryTableIds: [TABLE_B], reason: 'Combine party' },
          STAFF_ID,
          OUTLET_A,
        ),
      ).rejects.toMatchObject({ status: 409, code: ErrorCode.CONFLICT });
    });
  });

  // ─── 3. Payments, Webhooks, Voids, Modifiers & Coupons ────────────────────

  describe('3. Payments, Webhooks, Voids, Modifiers & Coupons', () => {
    it('routes webhooks by resolve_webhook_target_org and rejects cross-org forged signatures', async () => {
      const inboxInserts: unknown[][] = [];
      const connectClient = {
        query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
          if (sql.includes('INSERT INTO webhook_inbox')) {
            inboxInserts.push(params ?? []);
            return { rows: [{ id: 'inbox-1', status: 'RECEIVED' }] };
          }
          return { rows: [] };
        }),
        release: vi.fn(),
      };
      const poolQuery = vi.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('resolve_webhook_target_org')) {
          return { rows: [{ org_id: ORG_A }] };
        }
        return { rows: [] };
      });
      vi.spyOn(dbClient, 'getPool').mockReturnValue({
        query: poolQuery,
        connect: vi.fn().mockResolvedValue(connectClient),
      } as unknown as Pool);

      const verifySpy = vi.spyOn(RazorpayAdapter, 'verifyWebhook').mockReturnValue({
        valid: false,
        eventId: '',
        event: {
          eventId: '',
          providerOrderId: 'order_rzp_org_a',
          status: 'PAID',
          amountPaise: 50000,
          currency: 'INR',
          raw: {},
        },
      });
      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(async (org, fn) =>
        fn({
          query: vi.fn().mockResolvedValue({
            rows: [{ settings: { payment_credentials: { merchantId: `m_${org}`, saltKey: `secret_${org}` } } }],
          }),
        } as unknown as PoolClient),
      );

      const paymentsService = new PaymentsService();
      const rawBody = Buffer.from(
        JSON.stringify({ payload: { payment: { entity: { order_id: 'order_rzp_org_a' } } } }),
      );
      await paymentsService.handleWebhook('razorpay', rawBody, { 'x-razorpay-signature': 'forged' });

      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy.mock.calls[0]?.[2]?.merchantId).toBe(`m_${ORG_A}`);
      expect(inboxInserts[0]?.[2]).toBe(false); // signature_valid = false
    });

    it('marks payment MISMATCH when polling returns different gateway amountPaise', async () => {
      const updates: string[] = [];
      const tenantClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('FROM payments p') && !sql.includes('FOR UPDATE')) {
            return {
              rows: [
                {
                  id: 'pay-1',
                  org_id: ORG_A,
                  order_id: ORDER_1,
                  status: 'CREATED',
                  provider: 'razorpay',
                  provider_order_id: 'order_rzp_1',
                  amount_paise: 50000,
                  session_id: SESSION_1,
                  customer_id: CUST_A,
                },
              ],
            };
          }
          if (sql.includes('SELECT settings FROM organizations')) {
            return { rows: [] };
          }
          if (sql.includes('SELECT id, status, amount_paise FROM payments')) {
            return { rows: [{ id: 'pay-1', status: 'CREATED', amount_paise: 50000 }] };
          }
          if (sql.includes("SET status = 'MISMATCH'")) {
            updates.push(sql);
          }
          return { rows: [] };
        }),
      } as unknown as PoolClient;
      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
        async (_org, fn) => fn(tenantClient),
      );
      vi.spyOn(RazorpayAdapter, 'fetchPayment').mockResolvedValue({
        providerOrderId: 'order_rzp_1',
        status: 'PAID',
        amountPaise: 100, // tampered Rs 1 != Rs 500
        currency: 'INR',
      });

      const paymentsService = new PaymentsService();
      const res = await paymentsService.verifyPaymentStatus(ORG_A, 'pay-1');
      expect(res.status).toBe('MISMATCH');
      expect(res.settled).toBe(false);
      expect(updates).toHaveLength(1);
    });

    it('blocks duplicate charges on PAID orders and isolates DIRECT_UPI_STAFF from CASH_APPROVED', async () => {
      let queryMode: 'PAID' | 'UPI' = 'PAID';
      const auditSqls: string[] = [];
      const orderUpdates: unknown[][] = [];
      const tenantClient = {
        query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
          if (sql.includes('SELECT id, status FROM payments')) return { rows: [] };
          if (sql.includes('SELECT o.id, o.total_paise')) {
            return {
              rows: [
                {
                  id: ORDER_1,
                  total_paise: 42000,
                  outlet_id: OUTLET_A,
                  status: 'SERVED',
                  payment_status: queryMode === 'PAID' ? 'PAID' : 'POSTPAID_OPEN',
                  payment_method: queryMode === 'PAID' ? 'CASH_APPROVED' : 'PAY_AT_END',
                  session_id: SESSION_1,
                  has_open_splits: false,
                  paid_tender_paise: '0',
                },
              ],
            };
          }
          if (sql.includes('SELECT outlet_id, payment_status')) {
            return { rows: [{ outlet_id: OUTLET_A, payment_status: 'POSTPAID_OPEN' }] };
          }
          if (sql.includes('INSERT INTO payments')) {
            return { rows: [{ id: 'pay-upi-1' }] };
          }
          if (sql.includes('UPDATE orders')) {
            orderUpdates.push(params ?? []);
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO audit_logs')) {
            auditSqls.push(sql);
          }
          return { rows: [], rowCount: 1 };
        }),
      } as unknown as PoolClient;
      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
        async (_org, fn) => fn(tenantClient),
      );

      const paymentsService = new PaymentsService();
      await expect(
        paymentsService.createPayment(
          ORG_A,
          { order_id: ORDER_1, method: 'CASH', idempotency_key: '11111111-1111-4111-8111-000000000001' },
          STAFF_ID,
          'STAFF',
          undefined,
          OUTLET_A,
        ),
      ).rejects.toMatchObject({ status: 409, code: ErrorCode.CONFLICT });

      queryMode = 'UPI';
      const res = await paymentsService.createPayment(
        ORG_A,
        {
          order_id: ORDER_1,
          method: 'DIRECT_UPI_STAFF',
          idempotency_key: '11111111-1111-4111-8111-000000000002',
        },
        STAFF_ID,
        'STAFF',
        undefined,
        OUTLET_A,
      );
      expect(res.method).toBe('COUNTER_UPI_APPROVED');
      expect(orderUpdates[0]?.[2]).toBe('COUNTER_UPI_APPROVED');
      expect(auditSqls[0]).toContain('COUNTER_UPI_PAYMENT_APPROVED');
      expect(auditSqls[0]).not.toContain('CASH_PAYMENT_APPROVED');
    });

    it('rejects duplicate modifiers and violated SINGLE/required modifier_group constraints in quoteOrder', async () => {
      const mod1 = 'cccccccc-cccc-4ccc-8ccc-000000000001';
      const mod2 = 'cccccccc-cccc-4ccc-8ccc-000000000002';
      const grpSingle = 'dddddddd-dddd-4ddd-8ddd-000000000001';

      const tenantClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('FROM table_sessions ts')) {
            return {
              rows: [
                {
                  id: SESSION_1,
                  outlet_id: OUTLET_A,
                  customer_id: CUST_A,
                  gst_regime: 'REGULAR',
                  gst_mode: 'EXCLUSIVE',
                  default_gst_rate_bps: 500,
                  table_sharing_mode: 'PRIVATE_PARTY',
                },
              ],
            };
          }
          if (sql.includes('SELECT id FROM outlets')) return { rows: [{ id: OUTLET_A }] };
          if (sql.includes('FROM menu_items')) {
            return {
              rows: [
                {
                  id: 'menu-1',
                  name: 'Curried Bowl',
                  price_paise: 30000,
                  is_available: true,
                  is_active: true,
                  outlet_id: OUTLET_A,
                  modifier_group_rules: [
                    {
                      group_id: grpSingle,
                      name: 'Spice Level',
                      selection_type: 'SINGLE',
                      min_selections: 1,
                      max_selections: 1,
                      is_required: true,
                      is_active: true,
                    },
                  ],
                },
              ],
            };
          }
          if (sql.includes('FROM item_availability')) return { rows: [] };
          if (sql.includes('FROM modifiers')) {
            return {
              rows: [
                { id: mod1, group_id: grpSingle, name: 'Mild', price_paise: 0, is_available: true },
                { id: mod2, group_id: grpSingle, name: 'Spicy', price_paise: 1000, is_available: true },
              ],
            };
          }
          if (sql.includes('FROM item_modifier_groups')) {
            return { rows: [{ item_id: 'menu-1', group_id: grpSingle }] };
          }
          return { rows: [] };
        }),
      } as unknown as PoolClient;
      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
        async (_org, fn) => fn(tenantClient),
      );

      const ordersService = new OrdersService();

      // Missing required modifier
      await expect(
        ordersService.quoteOrder(ORG_A, {
          session_id: SESSION_1,
          tip_paise: 0,
          items: [{ menu_item_id: 'menu-1', quantity: 1, modifiers: [] }],
        }),
      ).rejects.toMatchObject({ status: 400, code: ErrorCode.VALIDATION_ERROR });

      // Duplicate modifier in single item
      await expect(
        ordersService.quoteOrder(ORG_A, {
          session_id: SESSION_1,
          tip_paise: 0,
          items: [{ menu_item_id: 'menu-1', quantity: 1, modifiers: [{ modifier_id: mod1 }, { modifier_id: mod1 }] }],
        }),
      ).rejects.toMatchObject({ status: 400, code: ErrorCode.VALIDATION_ERROR });

      // Exceeds SINGLE max_selections=1
      await expect(
        ordersService.quoteOrder(ORG_A, {
          session_id: SESSION_1,
          tip_paise: 0,
          items: [{ menu_item_id: 'menu-1', quantity: 1, modifiers: [{ modifier_id: mod1 }, { modifier_id: mod2 }] }],
        }),
      ).rejects.toMatchObject({ status: 400, code: ErrorCode.VALIDATION_ERROR });
    });

    it('enforces coupon FOR UPDATE limit & refundId-keyed partial reversals in LoyaltyService', async () => {
      const loyalty = new LoyaltyService();
      const mockClient = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes('FROM coupons') && sql.includes('FOR UPDATE')) {
            return { rows: [{ id: 'cp-1', usage_limit_total: 1, usage_limit_per_customer: 1 }] };
          }
          if (sql.includes('FROM coupon_redemptions')) {
            expect(sql).toContain("o.status != 'CANCELLED'");
            return { rows: [{ count: '1' }] };
          }
          return { rows: [] };
        }),
      } as unknown as PoolClient;

      await expect(
        loyalty.recordCouponRedemption(ORG_A, 'cp-1', ORDER_1, CUST_A, 5000, mockClient),
      ).rejects.toBeInstanceOf(ConflictException);

      // Partial refund reversals keyed by distinct refundId and capped at redeemedPaise
      let cumulativeReversed = 0n;
      const insertedRefIds: string[] = [];
      const refundClient = {
        query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
          if (sql.includes('FROM orders WHERE org_id = $1 AND id = $2')) {
            return { rowCount: 1, rows: [{ customer_id: CUST_A, total_paise: 10000 }] };
          }
          if (sql.includes("entry_type = 'REDEEM'")) {
            return { rowCount: 1, rows: [{ amount_paise: '-2000' }] };
          }
          if (sql.includes("entry_type = 'REVERSAL'") && sql.includes('SELECT')) {
            return { rows: [{ reversed_paise: cumulativeReversed.toString() }] };
          }
          if (sql.includes('INSERT INTO loyalty_ledger')) {
            const amt = BigInt(String(params?.[2] ?? '0'));
            cumulativeReversed += amt;
            insertedRefIds.push(String(params?.[3] ?? ''));
            return { rowCount: 1 };
          }
          return { rows: [] };
        }),
      } as unknown as PoolClient;

      await loyalty.handleOrderRefunded(ORG_A, ORDER_1, 5000n, refundClient, 'refund-uuid-1');
      await loyalty.handleOrderRefunded(ORG_A, ORDER_1, 8000n, refundClient, 'refund-uuid-2');

      expect(insertedRefIds).toEqual(['refund-uuid-1', 'refund-uuid-2']);
      expect(cumulativeReversed).toBe(2000n); // capped at total redeemed 2000 paise (1000 + 1000)
    });

    it('acquires pg_advisory_xact_lock on idempotent createPayment and rejects settleMultiTender orderId when open bill_splits exist', async () => {
      const advisoryCalls: unknown[][] = [];
      const tenantClient = {
        query: vi.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            advisoryCalls.push(params ?? []);
            return { rows: [] };
          }
          if (sql.includes('SELECT id, status, raw_response FROM payments')) {
            return { rows: [{ id: 'pay-existing', status: 'CREATED', raw_response: {} }] };
          }
          if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
            return {
              rows: [
                {
                  id: ORDER_1,
                  outlet_id: OUTLET_A,
                  session_id: SESSION_1,
                  status: 'SERVED',
                  payment_status: 'POSTPAID_OPEN',
                  payment_method: 'PAY_AT_END',
                  total_paise: 40000,
                },
              ],
            };
          }
          if (sql.includes('FROM bill_splits') && sql.includes("status = 'OPEN'")) {
            return { rows: [{ id: 'open-split-1' }] };
          }
          return { rows: [] };
        }),
      } as unknown as PoolClient;
      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
        async (_org, fn) => fn(tenantClient),
      );

      const paymentsService = new PaymentsService();
      const replayed = await paymentsService.createPayment(
        ORG_A,
        {
          order_id: ORDER_1,
          method: 'UPI',
          idempotency_key: '11111111-1111-4111-8111-000000000099',
        },
        STAFF_ID,
        'STAFF',
        undefined,
        OUTLET_A,
      );
      expect(replayed.id).toBe('pay-existing');
      expect(advisoryCalls[0]).toEqual([`${ORG_A}:11111111-1111-4111-8111-000000000099`]);

      await expect(
        paymentsService.settleMultiTender(
          ORG_A,
          STAFF_ID,
          {
            orderId: ORDER_1,
            tenders: [{ method: 'CASH', amountPaise: 40000 }],
          },
          OUTLET_A,
        ),
      ).rejects.toMatchObject({ status: 409, code: ErrorCode.CONFLICT });
    });
  });
});
