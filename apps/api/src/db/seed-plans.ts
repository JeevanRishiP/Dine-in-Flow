import { FeatureKey } from '@dineflow/contracts';
import { closePool, getPool, withTenantContextRaw } from './client.js';

export interface SeedPlanDefinition {
  code: string;
  name: string;
  monthlyPricePaise: number;
  maxOutlets: number;
  maxTablesPerOutlet: number;
  maxStaffUsers: number;
  features: Record<FeatureKey, boolean>;
}

function buildFeatureMap(enabled: FeatureKey[]): Record<FeatureKey, boolean> {
  const enabledSet = new Set<FeatureKey>(enabled);
  const map = {} as Record<FeatureKey, boolean>;
  for (const key of Object.values(FeatureKey)) {
    map[key] = enabledSet.has(key);
  }
  return map;
}

export const INITIAL_PLANS: SeedPlanDefinition[] = [
  {
    code: 'STARTER',
    name: 'Starter',
    monthlyPricePaise: 149900,
    maxOutlets: 1,
    maxTablesPerOutlet: 15,
    maxStaffUsers: 8,
    features: buildFeatureMap([
      FeatureKey.QR_DINE_IN_ORDERING,
      FeatureKey.SAVED_TASTE_PROFILES,
      FeatureKey.COMPOSED_COMBOS,
    ]),
  },
  {
    code: 'GROWTH',
    name: 'Growth',
    monthlyPricePaise: 349900,
    maxOutlets: 3,
    maxTablesPerOutlet: 40,
    maxStaffUsers: 25,
    features: buildFeatureMap([
      FeatureKey.QR_DINE_IN_ORDERING,
      FeatureKey.PRE_BOOK_RESERVATIONS,
      FeatureKey.TAKEAWAY_ORDERING,
      FeatureKey.PAY_AT_END_POSTPAID,
      FeatureKey.SAVED_TASTE_PROFILES,
      FeatureKey.COMPOSED_COMBOS,
      FeatureKey.COUPONS_LOYALTY,
      FeatureKey.SMART_KDS_SCHEDULER,
      FeatureKey.FLOOR_TRANSFER_MERGE,
      FeatureKey.SPLIT_MERGE_BILLING,
      FeatureKey.SHIFT_Z_REPORTS,
    ]),
  },
  {
    code: 'ENTERPRISE',
    name: 'Enterprise',
    monthlyPricePaise: 699900,
    maxOutlets: 20,
    maxTablesPerOutlet: 150,
    maxStaffUsers: 200,
    features: buildFeatureMap(Object.values(FeatureKey)),
  },
];

/**
 * Idempotently seeds subscription_plans (STARTER, GROWTH, ENTERPRISE)
 * and links any active organizations missing an entitlement row to ENTERPRISE
 * so local development retains full DB-driven feature coverage.
 */
export async function seedPlansAndEntitlements(): Promise<{
  planIdsByCode: Record<string, string>;
  linkedOrgsCount: number;
}> {
  const pool = getPool();
  const planIdsByCode: Record<string, string> = {};

  for (const plan of INITIAL_PLANS) {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO subscription_plans (
         code, name, monthly_price_paise, max_outlets, max_tables_per_outlet,
         max_staff_users, features, is_active
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, TRUE)
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name,
         monthly_price_paise = EXCLUDED.monthly_price_paise,
         max_outlets = EXCLUDED.max_outlets,
         max_tables_per_outlet = EXCLUDED.max_tables_per_outlet,
         max_staff_users = EXCLUDED.max_staff_users,
         features = EXCLUDED.features,
         is_active = TRUE,
         updated_at = NOW()
       RETURNING id`,
      [
        plan.code,
        plan.name,
        plan.monthlyPricePaise,
        plan.maxOutlets,
        plan.maxTablesPerOutlet,
        plan.maxStaffUsers,
        JSON.stringify(plan.features),
      ],
    );
    planIdsByCode[plan.code] = rows[0]!.id;
  }

  const enterprisePlanId = planIdsByCode['ENTERPRISE'];
  if (!enterprisePlanId) {
    throw new Error('Failed to seed ENTERPRISE subscription plan');
  }

  const { rows: orgRows } = await pool.query<{ id: string; slug: string }>(
    `SELECT id, slug FROM organizations WHERE is_active = TRUE`,
  );

  let linkedOrgsCount = 0;
  for (const org of orgRows) {
    const inserted = await withTenantContextRaw(org.id, async (client) => {
      const res = await client.query<{ id: string }>(
        `INSERT INTO organization_entitlements (org_id, plan_id, feature_overrides)
         VALUES ($1, $2, '{}'::jsonb)
         ON CONFLICT (org_id) DO NOTHING
         RETURNING id`,
        [org.id, enterprisePlanId],
      );
      return res.rowCount ?? 0;
    });
    if (inserted > 0) {
      linkedOrgsCount += 1;
    }
  }

  return { planIdsByCode, linkedOrgsCount };
}

const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('/seed-plans.ts') || process.argv[1].endsWith('/seed-plans.js'));

if (isMain) {
  seedPlansAndEntitlements()
    .then((result) => {
      console.log(
        `Seeded plans (${Object.keys(result.planIdsByCode).join(', ')}). Newly linked active orgs: ${result.linkedOrgsCount}.`,
      );
      return closePool();
    })
    .catch(async (err) => {
      console.error('Failed to seed plans and entitlements:', err);
      await closePool().catch(() => {});
      process.exit(1);
    });
}
