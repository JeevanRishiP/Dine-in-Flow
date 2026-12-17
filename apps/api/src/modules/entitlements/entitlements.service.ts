import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { BillingMode, ErrorCode, FeatureKey, TableSharingMode } from '@dineflow/contracts';
import { domainError } from '../../common/errors/domain-error.js';
import { getPool, withTenantContextRaw } from '../../db/client.js';

export type QuotaResource = 'outlets' | 'tables' | 'staff';

export interface SubscriptionPlanRecord {
  id: string;
  code: string;
  name: string;
  monthlyPricePaise: number;
  maxOutlets: number;
  maxTablesPerOutlet: number;
  maxStaffUsers: number;
  features: Record<FeatureKey, boolean>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedEntitlements {
  orgId: string;
  plan: {
    id: string;
    code: string;
    name: string;
    monthlyPricePaise: number;
  } | null;
  features: Record<FeatureKey, boolean>;
  featureOverrides: Partial<Record<FeatureKey, boolean>>;
  quotas: {
    maxOutlets: number;
    maxTablesPerOutlet: number;
    maxStaffUsers: number;
    overrides: {
      maxOutlets: number | null;
      maxTablesPerOutlet: number | null;
      maxStaffUsers: number | null;
    };
  };
  updatedAt: string | null;
}

export interface OrganizationEntitlementSummary extends ResolvedEntitlements {
  orgName: string;
  orgSlug: string;
  orgIsActive: boolean;
  usage: {
    outlets: number;
    tables: number;
    staffUsers: number;
  };
}

export interface PublicOutletConfig {
  outletId: string;
  outletName: string;
  billingMode: BillingMode;
  prebookFireMode: 'AUTO_ON_TIME' | 'ON_GUEST_CHECKIN';
  tableSharingMode: TableSharingMode;
  gstRegime: string;
  gstMode: string;
  defaultGstRateBps: number;
  gstin: string | null;
  fssaiNumber: string | null;
  features: {
    QR_DINE_IN_ORDERING: boolean;
    PRE_BOOK_RESERVATIONS: boolean;
    TAKEAWAY_ORDERING: boolean;
    SAVED_TASTE_PROFILES: boolean;
    COMPOSED_COMBOS: boolean;
    COUPONS_LOYALTY: boolean;
    CHEF_AI_ASSISTANT: boolean;
  };
}

const DEFAULT_UNLINKED_MAX_OUTLETS = 1;
const DEFAULT_UNLINKED_MAX_TABLES = 20;
const DEFAULT_UNLINKED_MAX_STAFF = 10;

const VALID_FEATURE_KEYS = new Set<string>(Object.values(FeatureKey));

function normalizeFeatureRecord(raw: unknown): Partial<Record<FeatureKey, boolean>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const normalized: Partial<Record<FeatureKey, boolean>> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (VALID_FEATURE_KEYS.has(key) && typeof val === 'boolean') {
      normalized[key as FeatureKey] = val;
    }
  }
  return normalized;
}

function buildEffectiveFeatures(
  planFeaturesRaw: unknown,
  overrideRaw: unknown,
): {
  effective: Record<FeatureKey, boolean>;
  overrides: Partial<Record<FeatureKey, boolean>>;
} {
  const planFeatures = normalizeFeatureRecord(planFeaturesRaw);
  const overrides = normalizeFeatureRecord(overrideRaw);
  const effective = {} as Record<FeatureKey, boolean>;

  for (const key of Object.values(FeatureKey)) {
    // Strict default-deny resolution: override -> plan -> false
    effective[key] = overrides[key] ?? planFeatures[key] ?? false;
  }

  return { effective, overrides };
}

function mapPlanRow(row: {
  id: string;
  code: string;
  name: string;
  monthly_price_paise: string | number;
  max_outlets: number;
  max_tables_per_outlet: number;
  max_staff_users: number;
  features: unknown;
  is_active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}): SubscriptionPlanRecord {
  const fullFeatures = buildEffectiveFeatures(row.features, {}).effective;
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    monthlyPricePaise: Number(row.monthly_price_paise),
    maxOutlets: Number(row.max_outlets),
    maxTablesPerOutlet: Number(row.max_tables_per_outlet),
    maxStaffUsers: Number(row.max_staff_users),
    features: fullFeatures,
    isActive: row.is_active,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

@Injectable()
export class EntitlementsService {
  async resolveOrgIdByOutlet(outletId: string): Promise<string | null> {
    const { rows } = await getPool().query<{ org_id: string | null }>(
      `SELECT resolve_outlet_org($1) AS org_id`,
      [outletId],
    );
    return rows[0]?.org_id ?? null;
  }

  async resolveOrgEntitlements(orgId: string, client?: PoolClient): Promise<ResolvedEntitlements> {
    const runQuery = async (db: PoolClient): Promise<ResolvedEntitlements> => {
      const { rows } = await db.query<{
        org_id: string;
        plan_id: string | null;
        feature_overrides: unknown;
        max_outlets_override: number | null;
        max_tables_override: number | null;
        max_staff_override: number | null;
        updated_at: Date | string;
        plan_code: string | null;
        plan_name: string | null;
        plan_monthly_price_paise: string | number | null;
        plan_max_outlets: number | null;
        plan_max_tables_per_outlet: number | null;
        plan_max_staff_users: number | null;
        plan_features: unknown;
      }>(
        `SELECT oe.org_id, oe.plan_id, oe.feature_overrides,
                oe.max_outlets_override, oe.max_tables_override, oe.max_staff_override,
                oe.updated_at,
                sp.code AS plan_code, sp.name AS plan_name,
                sp.monthly_price_paise AS plan_monthly_price_paise,
                sp.max_outlets AS plan_max_outlets,
                sp.max_tables_per_outlet AS plan_max_tables_per_outlet,
                sp.max_staff_users AS plan_max_staff_users,
                sp.features AS plan_features
         FROM organization_entitlements oe
         LEFT JOIN subscription_plans sp ON sp.id = oe.plan_id
         WHERE oe.org_id = $1
         LIMIT 1`,
        [orgId],
      );

      const row = rows[0];
      if (!row) {
        const { effective } = buildEffectiveFeatures({}, {});
        return {
          orgId,
          plan: null,
          features: effective,
          featureOverrides: {},
          quotas: {
            maxOutlets: DEFAULT_UNLINKED_MAX_OUTLETS,
            maxTablesPerOutlet: DEFAULT_UNLINKED_MAX_TABLES,
            maxStaffUsers: DEFAULT_UNLINKED_MAX_STAFF,
            overrides: {
              maxOutlets: null,
              maxTablesPerOutlet: null,
              maxStaffUsers: null,
            },
          },
          updatedAt: null,
        };
      }

      const { effective, overrides } = buildEffectiveFeatures(
        row.plan_features,
        row.feature_overrides,
      );

      const maxOutletsOverride =
        row.max_outlets_override !== null && row.max_outlets_override !== undefined
          ? Number(row.max_outlets_override)
          : null;
      const maxTablesOverride =
        row.max_tables_override !== null && row.max_tables_override !== undefined
          ? Number(row.max_tables_override)
          : null;
      const maxStaffOverride =
        row.max_staff_override !== null && row.max_staff_override !== undefined
          ? Number(row.max_staff_override)
          : null;

      return {
        orgId,
        plan:
          row.plan_id && row.plan_code && row.plan_name
            ? {
                id: row.plan_id,
                code: row.plan_code,
                name: row.plan_name,
                monthlyPricePaise: Number(row.plan_monthly_price_paise ?? 0),
              }
            : null,
        features: effective,
        featureOverrides: overrides,
        quotas: {
          maxOutlets:
            maxOutletsOverride ??
            (row.plan_max_outlets !== null ? Number(row.plan_max_outlets) : DEFAULT_UNLINKED_MAX_OUTLETS),
          maxTablesPerOutlet:
            maxTablesOverride ??
            (row.plan_max_tables_per_outlet !== null
              ? Number(row.plan_max_tables_per_outlet)
              : DEFAULT_UNLINKED_MAX_TABLES),
          maxStaffUsers:
            maxStaffOverride ??
            (row.plan_max_staff_users !== null
              ? Number(row.plan_max_staff_users)
              : DEFAULT_UNLINKED_MAX_STAFF),
          overrides: {
            maxOutlets: maxOutletsOverride,
            maxTablesPerOutlet: maxTablesOverride,
            maxStaffUsers: maxStaffOverride,
          },
        },
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      };
    };

    if (client) {
      return runQuery(client);
    }
    return withTenantContextRaw(orgId, runQuery);
  }

  async isFeatureEnabled(
    orgId: string,
    featureKey: FeatureKey,
    client?: PoolClient,
  ): Promise<boolean> {
    const resolved = await this.resolveOrgEntitlements(orgId, client);
    return Boolean(resolved.features[featureKey]);
  }

  async assertFeatureEnabled(
    orgId: string,
    featureKey: FeatureKey,
    client?: PoolClient,
  ): Promise<void> {
    const enabled = await this.isFeatureEnabled(orgId, featureKey, client);
    if (!enabled) {
      throw domainError(
        ErrorCode.FEATURE_NOT_ENABLED,
        `Feature ${featureKey} is not enabled for this organization`,
        403,
        { feature: featureKey },
      );
    }
  }

  async assertQuotaAvailable(
    orgId: string,
    resource: QuotaResource,
    currentCount: number,
    client?: PoolClient,
  ): Promise<void> {
    const resolved = await this.resolveOrgEntitlements(orgId, client);
    const limit =
      resource === 'outlets'
        ? resolved.quotas.maxOutlets
        : resource === 'tables'
          ? resolved.quotas.maxTablesPerOutlet
          : resolved.quotas.maxStaffUsers;

    if (currentCount >= limit) {
      throw domainError(
        ErrorCode.PLAN_QUOTA_EXCEEDED,
        `Plan quota exceeded for ${resource} (limit: ${limit})`,
        403,
        { resource, limit },
      );
    }
  }

  async getPublicOutletConfig(outletId: string): Promise<PublicOutletConfig> {
    const orgId = await this.resolveOrgIdByOutlet(outletId);
    if (!orgId) {
      throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found', 404);
    }

    return withTenantContextRaw(orgId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        name: string;
        billing_mode: string;
        prebook_fire_mode?: string | null;
        table_sharing_mode?: string | null;
        gst_regime: string | null;
        gst_mode: string | null;
        default_gst_rate_bps: number | null;
        gstin: string | null;
        fssai_number: string | null;
        is_active: boolean;
      }>(
        `SELECT id, name, billing_mode, prebook_fire_mode, table_sharing_mode, gst_regime, gst_mode, default_gst_rate_bps, gstin, fssai_number, is_active
         FROM outlets
         WHERE id = $1 AND org_id = $2
         LIMIT 1`,
        [outletId, orgId],
      );

      const outlet = rows[0];
      if (!outlet || !outlet.is_active) {
        throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found', 404);
      }

      const resolved = await this.resolveOrgEntitlements(orgId, client);
      const billingMode =
        outlet.billing_mode === BillingMode.PAY_AT_END
          ? BillingMode.PAY_AT_END
          : BillingMode.PAY_UPFRONT;

      return {
        outletId: outlet.id,
        outletName: outlet.name,
        billingMode,
        prebookFireMode:
          outlet.prebook_fire_mode === 'ON_GUEST_CHECKIN' ? 'ON_GUEST_CHECKIN' : 'AUTO_ON_TIME',
        tableSharingMode:
          outlet.table_sharing_mode === TableSharingMode.SHARED_COMMUNAL
            ? TableSharingMode.SHARED_COMMUNAL
            : TableSharingMode.PRIVATE_PARTY,
        gstRegime: outlet.gst_regime ?? 'REGULAR',
        gstMode: outlet.gst_mode ?? 'EXCLUSIVE',
        defaultGstRateBps: Number(outlet.default_gst_rate_bps ?? 500),
        gstin: outlet.gstin ?? null,
        fssaiNumber: outlet.fssai_number ?? null,
        features: {
          QR_DINE_IN_ORDERING: resolved.features[FeatureKey.QR_DINE_IN_ORDERING],
          PRE_BOOK_RESERVATIONS: resolved.features[FeatureKey.PRE_BOOK_RESERVATIONS],
          TAKEAWAY_ORDERING: resolved.features[FeatureKey.TAKEAWAY_ORDERING],
          SAVED_TASTE_PROFILES: resolved.features[FeatureKey.SAVED_TASTE_PROFILES],
          COMPOSED_COMBOS: resolved.features[FeatureKey.COMPOSED_COMBOS],
          COUPONS_LOYALTY: resolved.features[FeatureKey.COUPONS_LOYALTY],
          CHEF_AI_ASSISTANT: resolved.features[FeatureKey.CHEF_AI_ASSISTANT],
        },
      };
    });
  }

  async listPlans(): Promise<SubscriptionPlanRecord[]> {
    const { rows } = await getPool().query<{
      id: string;
      code: string;
      name: string;
      monthly_price_paise: string | number;
      max_outlets: number;
      max_tables_per_outlet: number;
      max_staff_users: number;
      features: unknown;
      is_active: boolean;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, code, name, monthly_price_paise, max_outlets,
              max_tables_per_outlet, max_staff_users, features, is_active,
              created_at, updated_at
       FROM subscription_plans
       ORDER BY monthly_price_paise ASC, created_at ASC`,
    );
    return rows.map(mapPlanRow);
  }

  async createPlan(input: {
    code: string;
    name: string;
    monthlyPricePaise: number;
    maxOutlets: number;
    maxTablesPerOutlet: number;
    maxStaffUsers: number;
    features?: Partial<Record<FeatureKey, boolean>>;
    isActive?: boolean;
  }): Promise<SubscriptionPlanRecord> {
    const normalizedFeatures = buildEffectiveFeatures(input.features ?? {}, {}).effective;
    try {
      const { rows } = await getPool().query<{
        id: string;
        code: string;
        name: string;
        monthly_price_paise: string | number;
        max_outlets: number;
        max_tables_per_outlet: number;
        max_staff_users: number;
        features: unknown;
        is_active: boolean;
        created_at: Date;
        updated_at: Date;
      }>(
        `INSERT INTO subscription_plans (
           code, name, monthly_price_paise, max_outlets,
           max_tables_per_outlet, max_staff_users, features, is_active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         RETURNING id, code, name, monthly_price_paise, max_outlets,
                   max_tables_per_outlet, max_staff_users, features, is_active,
                   created_at, updated_at`,
        [
          input.code,
          input.name,
          input.monthlyPricePaise,
          input.maxOutlets,
          input.maxTablesPerOutlet,
          input.maxStaffUsers,
          JSON.stringify(normalizedFeatures),
          input.isActive ?? true,
        ],
      );
      return mapPlanRow(rows[0]!);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw domainError(
          ErrorCode.CONFLICT,
          `Subscription plan with code ${input.code} already exists`,
          409,
        );
      }
      throw err;
    }
  }

  async updatePlan(
    planId: string,
    input: {
      name?: string;
      monthlyPricePaise?: number;
      maxOutlets?: number;
      maxTablesPerOutlet?: number;
      maxStaffUsers?: number;
      features?: Partial<Record<FeatureKey, boolean>>;
      isActive?: boolean;
    },
  ): Promise<SubscriptionPlanRecord> {
    const { rows: existingRows } = await getPool().query<{ features: unknown }>(
      `SELECT features FROM subscription_plans WHERE id = $1 LIMIT 1`,
      [planId],
    );
    if (existingRows.length === 0) {
      throw domainError(ErrorCode.NOT_FOUND, 'Subscription plan not found', 404);
    }

    const sets: string[] = [];
    const params: unknown[] = [];

    if (input.name !== undefined) {
      params.push(input.name);
      sets.push(`name = $${params.length}`);
    }
    if (input.monthlyPricePaise !== undefined) {
      params.push(input.monthlyPricePaise);
      sets.push(`monthly_price_paise = $${params.length}`);
    }
    if (input.maxOutlets !== undefined) {
      params.push(input.maxOutlets);
      sets.push(`max_outlets = $${params.length}`);
    }
    if (input.maxTablesPerOutlet !== undefined) {
      params.push(input.maxTablesPerOutlet);
      sets.push(`max_tables_per_outlet = $${params.length}`);
    }
    if (input.maxStaffUsers !== undefined) {
      params.push(input.maxStaffUsers);
      sets.push(`max_staff_users = $${params.length}`);
    }
    if (input.features !== undefined) {
      const merged = buildEffectiveFeatures(
        {
          ...normalizeFeatureRecord(existingRows[0]!.features),
          ...normalizeFeatureRecord(input.features),
        },
        {},
      ).effective;
      params.push(JSON.stringify(merged));
      sets.push(`features = $${params.length}::jsonb`);
    }
    if (input.isActive !== undefined) {
      params.push(input.isActive);
      sets.push(`is_active = $${params.length}`);
    }

    sets.push(`updated_at = NOW()`);
    params.push(planId);

    const { rows } = await getPool().query<{
      id: string;
      code: string;
      name: string;
      monthly_price_paise: string | number;
      max_outlets: number;
      max_tables_per_outlet: number;
      max_staff_users: number;
      features: unknown;
      is_active: boolean;
      created_at: Date;
      updated_at: Date;
    }>(
      `UPDATE subscription_plans
       SET ${sets.join(', ')}
       WHERE id = $${params.length}
       RETURNING id, code, name, monthly_price_paise, max_outlets,
                 max_tables_per_outlet, max_staff_users, features, is_active,
                 created_at, updated_at`,
      params,
    );

    return mapPlanRow(rows[0]!);
  }

  async listOrganizationEntitlements(): Promise<OrganizationEntitlementSummary[]> {
    const { rows: orgs } = await getPool().query<{
      id: string;
      name: string;
      slug: string;
      is_active: boolean;
    }>(
      `SELECT id, name, slug, is_active
       FROM list_organizations_summary_for_platform()`,
    );

    const results: OrganizationEntitlementSummary[] = [];
    for (const org of orgs) {
      const summary = await withTenantContextRaw(org.id, async (client) => {
        const resolved = await this.resolveOrgEntitlements(org.id, client);
        const [outletsCountRes, tablesCountRes, staffCountRes] = await Promise.all([
          client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM outlets WHERE org_id = $1 AND is_active = TRUE`,
            [org.id],
          ),
          client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM tables WHERE org_id = $1 AND is_active = TRUE`,
            [org.id],
          ),
          client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM staff_users WHERE org_id = $1 AND is_active = TRUE`,
            [org.id],
          ),
        ]);

        return {
          ...resolved,
          orgName: org.name,
          orgSlug: org.slug,
          orgIsActive: org.is_active,
          usage: {
            outlets: Number(outletsCountRes.rows[0]?.cnt ?? 0),
            tables: Number(tablesCountRes.rows[0]?.cnt ?? 0),
            staffUsers: Number(staffCountRes.rows[0]?.cnt ?? 0),
          },
        };
      });
      results.push(summary);
    }

    return results;
  }

  async updateOrganizationEntitlements(
    orgId: string,
    actorStaffId: string,
    input: {
      planId?: string | null;
      featureOverrides?: Partial<Record<FeatureKey, boolean | null>>;
      maxOutletsOverride?: number | null;
      maxTablesOverride?: number | null;
      maxStaffOverride?: number | null;
    },
  ): Promise<ResolvedEntitlements> {
    if (input.planId) {
      const { rows: planRows } = await getPool().query<{ id: string }>(
        `SELECT id FROM subscription_plans WHERE id = $1 LIMIT 1`,
        [input.planId],
      );
      if (planRows.length === 0) {
        throw domainError(ErrorCode.NOT_FOUND, 'Subscription plan not found', 404);
      }
    }

    return withTenantContextRaw(orgId, async (client) => {
      const { rows: orgRows } = await client.query<{ id: string }>(
        `SELECT id FROM organizations WHERE id = $1 LIMIT 1`,
        [orgId],
      );
      if (orgRows.length === 0) {
        throw domainError(ErrorCode.NOT_FOUND, 'Organization not found', 404);
      }

      const { rows: existingRows } = await client.query<{
        id: string;
        plan_id: string | null;
        feature_overrides: unknown;
        max_outlets_override: number | null;
        max_tables_override: number | null;
        max_staff_override: number | null;
      }>(
        `SELECT id, plan_id, feature_overrides,
                max_outlets_override, max_tables_override, max_staff_override
         FROM organization_entitlements
         WHERE org_id = $1
         LIMIT 1
         FOR UPDATE`,
        [orgId],
      );

      const existing = existingRows[0];
      const nextPlanId = input.planId !== undefined ? input.planId : (existing?.plan_id ?? null);
      const nextMaxOutlets =
        input.maxOutletsOverride !== undefined
          ? input.maxOutletsOverride
          : (existing?.max_outlets_override ?? null);
      const nextMaxTables =
        input.maxTablesOverride !== undefined
          ? input.maxTablesOverride
          : (existing?.max_tables_override ?? null);
      const nextMaxStaff =
        input.maxStaffOverride !== undefined
          ? input.maxStaffOverride
          : (existing?.max_staff_override ?? null);

      const mergedOverrides: Partial<Record<FeatureKey, boolean>> = {
        ...normalizeFeatureRecord(existing?.feature_overrides),
      };
      if (input.featureOverrides) {
        for (const [key, val] of Object.entries(input.featureOverrides)) {
          if (!VALID_FEATURE_KEYS.has(key)) continue;
          const featureKey = key as FeatureKey;
          if (val === null) {
            delete mergedOverrides[featureKey];
          } else if (typeof val === 'boolean') {
            mergedOverrides[featureKey] = val;
          }
        }
      }

      const { rows: upsertedRows } = await client.query<{ id: string }>(
        `INSERT INTO organization_entitlements (
           org_id, plan_id, feature_overrides,
           max_outlets_override, max_tables_override, max_staff_override,
           updated_by_staff_id
         )
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)
         ON CONFLICT (org_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           feature_overrides = EXCLUDED.feature_overrides,
           max_outlets_override = EXCLUDED.max_outlets_override,
           max_tables_override = EXCLUDED.max_tables_override,
           max_staff_override = EXCLUDED.max_staff_override,
           updated_by_staff_id = EXCLUDED.updated_by_staff_id,
           updated_at = NOW()
         RETURNING id`,
        [
          orgId,
          nextPlanId,
          JSON.stringify(mergedOverrides),
          nextMaxOutlets,
          nextMaxTables,
          nextMaxStaff,
          actorStaffId,
        ],
      );

      await client.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'entitlements.updated', 'organization_entitlements', $3, $4::jsonb)`,
        [
          orgId,
          actorStaffId,
          upsertedRows[0]!.id,
          JSON.stringify({
            previousPlanId: existing?.plan_id ?? null,
            nextPlanId,
            featureOverrides: mergedOverrides,
            maxOutletsOverride: nextMaxOutlets,
            maxTablesOverride: nextMaxTables,
            maxStaffOverride: nextMaxStaff,
          }),
        ],
      );

      return this.resolveOrgEntitlements(orgId, client);
    });
  }
}
