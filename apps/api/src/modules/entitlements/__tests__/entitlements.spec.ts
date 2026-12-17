import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FeatureKey, ErrorCode, BillingMode } from '@dineflow/contracts';
import { EntitlementsService } from '../entitlements.service.js';
import { FeatureGuard } from '../feature.guard.js';
import { StaffManagementService } from '../../auth/staff-management.service.js';
import { TablesService } from '../../tables/tables.service.js';
import { AllExceptionsFilter } from '../../../common/filters/all-exceptions.filter.js';

const { txQueryMock, poolQueryMock } = vi.hoisted(() => ({
  txQueryMock: vi.fn(),
  poolQueryMock: vi.fn(),
}));

vi.mock('../../../db/client.js', () => ({
  withTenantContextRaw: vi.fn(async (_orgId: string, fn: (c: { query: typeof txQueryMock }) => unknown) =>
    fn({ query: txQueryMock }),
  ),
  getPool: vi.fn(() => ({ query: poolQueryMock })),
  closePool: vi.fn(),
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const STAFF_ID = '33333333-3333-4333-8333-333333333333';

describe('EntitlementsService, FeatureGuard & Plan Quotas', () => {
  beforeEach(() => {
    txQueryMock.mockReset();
    poolQueryMock.mockReset();
  });

  it('resolves plan defaults + per-tenant ON/OFF overrides + strict default-deny for missing/unknown keys', async () => {
    const svc = new EntitlementsService();
    txQueryMock.mockResolvedValueOnce({
      rows: [
        {
          org_id: ORG_ID,
          plan_id: 'plan-1',
          plan_code: 'GROWTH',
          plan_name: 'Growth',
          plan_monthly_price_paise: '349900',
          plan_max_outlets: 3,
          plan_max_tables_per_outlet: 40,
          plan_max_staff_users: 25,
          plan_features: {
            QR_DINE_IN_ORDERING: true,
            PRE_BOOK_RESERVATIONS: true,
            COUPONS_LOYALTY: true,
            CHEF_AI_ASSISTANT: false,
            UNKNOWN_LEGACY_KEY: true,
          },
          feature_overrides: {
            CHEF_AI_ASSISTANT: true,
            COUPONS_LOYALTY: false,
          },
          max_outlets_override: null,
          max_tables_override: 60,
          max_staff_override: null,
          updated_at: '2026-12-01T10:00:00Z',
        },
      ],
    });

    const resolved = await svc.resolveOrgEntitlements(ORG_ID);
    expect(resolved.plan?.code).toBe('GROWTH');
    expect(resolved.features[FeatureKey.QR_DINE_IN_ORDERING]).toBe(true);
    expect(resolved.features[FeatureKey.PRE_BOOK_RESERVATIONS]).toBe(true);
    // Override ON overrides plan false
    expect(resolved.features[FeatureKey.CHEF_AI_ASSISTANT]).toBe(true);
    // Override OFF overrides plan true
    expect(resolved.features[FeatureKey.COUPONS_LOYALTY]).toBe(false);
    // Unmentioned feature defaults strictly to false
    expect(resolved.features[FeatureKey.THERMAL_PRINT_BRIDGE]).toBe(false);
    // Unknown keys are ignored
    expect((resolved.features as Record<string, boolean>)['UNKNOWN_LEGACY_KEY']).toBeUndefined();
    // Quota override wins over plan default
    expect(resolved.quotas.maxOutlets).toBe(3);
    expect(resolved.quotas.maxTablesPerOutlet).toBe(60);
    expect(resolved.quotas.maxStaffUsers).toBe(25);
  });

  it('strictly default-denies all 15 features when an org has no organization_entitlements row', async () => {
    const svc = new EntitlementsService();
    txQueryMock.mockResolvedValueOnce({ rows: [] });

    const resolved = await svc.resolveOrgEntitlements(ORG_ID);
    expect(resolved.plan).toBeNull();
    for (const key of Object.values(FeatureKey)) {
      expect(resolved.features[key]).toBe(false);
    }
  });

  it('assertFeatureEnabled throws 403 FEATURE_NOT_ENABLED and AllExceptionsFilter preserves top-level feature', async () => {
    const svc = new EntitlementsService();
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
          plan_features: { QR_DINE_IN_ORDERING: true },
          feature_overrides: {},
          max_outlets_override: null,
          max_tables_override: null,
          max_staff_override: null,
          updated_at: '2026-12-01T10:00:00Z',
        },
      ],
    });

    let caught: unknown;
    try {
      await svc.assertFeatureEnabled(ORG_ID, FeatureKey.CHEF_AI_ASSISTANT);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({
      status: 403,
      code: ErrorCode.FEATURE_NOT_ENABLED,
      details: { feature: FeatureKey.CHEF_AI_ASSISTANT },
    });

    const filter = new AllExceptionsFilter();
    let capturedStatus = 0;
    let capturedBody: Record<string, unknown> = {};
    const mockHost = {
      switchToHttp: () => ({
        getRequest: () => ({ headers: { 'x-request-id': 'req-1' } }),
        getResponse: () => ({
          status(s: number) {
            capturedStatus = s;
            return this;
          },
          header() {
            return this;
          },
          send(payload: Record<string, unknown>) {
            capturedBody = payload;
          },
        }),
      }),
    };
    filter.catch(caught, mockHost as never);
    expect(capturedStatus).toBe(403);
    expect(capturedBody['code']).toBe('FEATURE_NOT_ENABLED');
    expect(capturedBody['feature']).toBe(FeatureKey.CHEF_AI_ASSISTANT);
  });

  it('FeatureGuard blocks disabled features for authenticated and @Public outlet routes with 403 FEATURE_NOT_ENABLED', async () => {
    const svc = new EntitlementsService();
    const reflector = {
      getAllAndOverride: vi.fn().mockReturnValue([FeatureKey.PRE_BOOK_RESERVATIONS]),
    };
    const guard = new FeatureGuard(reflector as never, svc);

    // Public route passing body.outlet_id -> resolve_outlet_org -> resolves features
    poolQueryMock.mockResolvedValueOnce({ rows: [{ org_id: ORG_ID }] });
    txQueryMock.mockResolvedValueOnce({
      rows: [
        {
          org_id: ORG_ID,
          plan_id: 'p1',
          plan_code: 'STARTER',
          plan_name: 'Starter',
          plan_monthly_price_paise: 149900,
          plan_max_outlets: 1,
          plan_max_tables_per_outlet: 15,
          plan_max_staff_users: 8,
          plan_features: { QR_DINE_IN_ORDERING: true, PRE_BOOK_RESERVATIONS: false },
          feature_overrides: {},
          max_outlets_override: null,
          max_tables_override: null,
          max_staff_override: null,
          updated_at: '2026-12-01T10:00:00Z',
        },
      ],
    });

    const publicCtx = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => ({ body: { outlet_id: OUTLET_ID }, query: {}, params: {} }),
      }),
    };

    await expect(guard.canActivate(publicCtx as never)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FEATURE_NOT_ENABLED,
      details: { feature: FeatureKey.PRE_BOOK_RESERVATIONS },
    });
  });

  it('FeatureGuard allows requests when @RequireFeature is enabled via override', async () => {
    const svc = new EntitlementsService();
    const reflector = {
      getAllAndOverride: vi.fn().mockReturnValue([FeatureKey.CHEF_AI_ASSISTANT]),
    };
    const guard = new FeatureGuard(reflector as never, svc);

    txQueryMock.mockResolvedValueOnce({
      rows: [
        {
          org_id: ORG_ID,
          plan_id: 'p1',
          plan_code: 'STARTER',
          plan_name: 'Starter',
          plan_monthly_price_paise: 149900,
          plan_max_outlets: 1,
          plan_max_tables_per_outlet: 15,
          plan_max_staff_users: 8,
          plan_features: { CHEF_AI_ASSISTANT: false },
          feature_overrides: { CHEF_AI_ASSISTANT: true },
          max_outlets_override: null,
          max_tables_override: null,
          max_staff_override: null,
          updated_at: '2026-12-01T10:00:00Z',
        },
      ],
    });

    const staffCtx = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => ({ user: { type: 'staff', org: ORG_ID }, body: {}, query: {}, params: {} }),
      }),
    };

    await expect(guard.canActivate(staffCtx as never)).resolves.toBe(true);
  });

  it('enforces maxOutlets, maxTablesPerOutlet, and maxStaffUsers quotas with 403 PLAN_QUOTA_EXCEEDED', async () => {
    const entSvc = new EntitlementsService();
    vi.spyOn(entSvc, 'resolveOrgEntitlements').mockResolvedValue({
      orgId: ORG_ID,
      plan: { id: 'p1', code: 'STARTER', name: 'Starter', monthlyPricePaise: 149900 },
      features: {} as Record<FeatureKey, boolean>,
      featureOverrides: {},
      quotas: {
        maxOutlets: 1,
        maxTablesPerOutlet: 2,
        maxStaffUsers: 3,
        overrides: { maxOutlets: null, maxTablesPerOutlet: null, maxStaffUsers: null },
      },
      updatedAt: null,
    });

    // 1. Outlet quota exceeded inside StaffManagementService.createOutlet
    const staffMgmt = new StaffManagementService(entSvc);
    txQueryMock.mockResolvedValueOnce({ rows: [{ cnt: '1' }] });
    await expect(
      staffMgmt.createOutlet(ORG_ID, STAFF_ID, { name: 'Branch 2' }),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.PLAN_QUOTA_EXCEEDED,
      details: { resource: 'outlets', limit: 1 },
    });

    // 2. Table quota exceeded inside TablesService.createTable
    const tablesSvc = new TablesService(undefined, entSvc);
    txQueryMock.mockResolvedValueOnce({ rows: [{ cnt: '2' }] });
    await expect(
      tablesSvc.createTable(ORG_ID, { outlet_id: OUTLET_ID, table_number: 'T03', capacity: 4 }),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.PLAN_QUOTA_EXCEEDED,
      details: { resource: 'tables', limit: 2 },
    });

    // 3. Staff quota exceeded inside StaffManagementService.createStaff
    txQueryMock
      .mockResolvedValueOnce({ rows: [{ slug: 'pilot' }] }) // org check
      .mockResolvedValueOnce({ rows: [{ cnt: '3' }] }); // active staff count check
    await expect(
      staffMgmt.createStaff(ORG_ID, STAFF_ID, 'OWNER', {
        name: 'Waiter 4',
        username: 'waiter4',
        password: 'password123',
        role: 'WAITER',
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.PLAN_QUOTA_EXCEEDED,
      details: { resource: 'staff', limit: 3 },
    });
  });

  it('blocks switching an outlet to PAY_AT_END when PAY_AT_END_POSTPAID is disabled', async () => {
    const entSvc = new EntitlementsService();
    vi.spyOn(entSvc, 'resolveOrgEntitlements').mockResolvedValue({
      orgId: ORG_ID,
      plan: { id: 'p1', code: 'STARTER', name: 'Starter', monthlyPricePaise: 149900 },
      features: {
        ...Object.fromEntries(Object.values(FeatureKey).map((k) => [k, false])),
        PAY_AT_END_POSTPAID: false,
      } as Record<FeatureKey, boolean>,
      featureOverrides: {},
      quotas: {
        maxOutlets: 1,
        maxTablesPerOutlet: 15,
        maxStaffUsers: 8,
        overrides: { maxOutlets: null, maxTablesPerOutlet: null, maxStaffUsers: null },
      },
      updatedAt: null,
    });

    const staffMgmt = new StaffManagementService(entSvc);
    // getOutlet returns outlet
    txQueryMock.mockResolvedValueOnce({
      rows: [{ id: OUTLET_ID, org_id: ORG_ID, name: 'Main', billing_mode: BillingMode.PAY_UPFRONT }],
    });

    await expect(
      staffMgmt.updateOutlet(ORG_ID, STAFF_ID, OUTLET_ID, {
        billingMode: BillingMode.PAY_AT_END,
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FEATURE_NOT_ENABLED,
      details: { feature: FeatureKey.PAY_AT_END_POSTPAID },
    });
  });

  it('writes an immutable audit_logs entry whenever updateOrganizationEntitlements changes plan or overrides', async () => {
    const svc = new EntitlementsService();
    poolQueryMock
      .mockResolvedValueOnce({ rows: [{ id: 'plan-ent-uuid' }] }); // plan exists

    txQueryMock
      .mockResolvedValueOnce({ rows: [{ id: ORG_ID }] }) // org exists (inside tenant context for Forced RLS)
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'ent-row-1',
            plan_id: 'plan-starter',
            feature_overrides: { CHEF_AI_ASSISTANT: false },
            max_outlets_override: null,
            max_tables_override: null,
            max_staff_override: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'ent-row-1' }] }) // upsert organization_entitlements
      .mockResolvedValueOnce({ rows: [] }) // INSERT INTO audit_logs
      .mockResolvedValueOnce({
        rows: [
          {
            org_id: ORG_ID,
            plan_id: 'plan-ent-uuid',
            plan_code: 'ENTERPRISE',
            plan_name: 'Enterprise',
            plan_monthly_price_paise: 699900,
            plan_max_outlets: 20,
            plan_max_tables_per_outlet: 150,
            plan_max_staff_users: 200,
            plan_features: { CHEF_AI_ASSISTANT: true, PAY_AT_END_POSTPAID: true },
            feature_overrides: { CHEF_AI_ASSISTANT: true },
            max_outlets_override: null,
            max_tables_override: null,
            max_staff_override: null,
            updated_at: '2026-12-01T12:00:00Z',
          },
        ],
      });

    const updated = await svc.updateOrganizationEntitlements(ORG_ID, STAFF_ID, {
      planId: 'plan-ent-uuid',
      featureOverrides: { CHEF_AI_ASSISTANT: true },
    });

    expect(updated.plan?.code).toBe('ENTERPRISE');
    expect(updated.features[FeatureKey.CHEF_AI_ASSISTANT]).toBe(true);
    const auditCall = txQueryMock.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO audit_logs'),
    );
    expect(auditCall).toBeDefined();
    expect(auditCall?.[1]).toEqual([
      ORG_ID,
      STAFF_ID,
      'ent-row-1',
      expect.stringContaining('plan-ent-uuid'),
    ]);
  });
});
