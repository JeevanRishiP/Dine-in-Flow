import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import argon2 from 'argon2';
import {
  E2E_ADMIN_DB_URL,
  E2E_ORG_ID,
  E2E_ORG_SLUG,
  E2E_OUTLET_ID,
  E2E_OWNER_PASSWORD,
  E2E_STAFF_ACCOUNTS,
  E2E_STAFF_PASSWORD,
} from './config.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const ALLERGY_GROUP_ID = '97762b6a-0000-0000-0000-00000000e2e1';
const ALLERGY_MOD_PEANUT_ID = 'f7762b6a-0000-0000-0000-00000000e2e1';
const ALLERGY_MOD_DAIRY_ID = 'f7762b6a-0000-0000-0000-00000000e2e2';

async function hashArgon2id(plain: string): Promise<string> {
  return argon2.hash(plain, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 4,
  });
}

async function main() {
  const pool = new Pool({ connectionString: E2E_ADMIN_DB_URL });
  const env = {
    ...process.env,
    DATABASE_URL: E2E_ADMIN_DB_URL,
    DIRECT_DATABASE_URL: E2E_ADMIN_DB_URL,
    PILOT_OWNER_PASSWORD: E2E_OWNER_PASSWORD,
    PILOT_STAFF_PASSWORD: E2E_STAFF_PASSWORD,
  };

  try {
    // 1. Pre-create canonical Royal Spice Bistro UUIDs so seed:pilot reuses deterministic IDs.
    await pool.query(
      `INSERT INTO organizations (id, name, slug, plan, currency, country_code, timezone, is_active)
       VALUES ($1, 'Royal Spice Bistro', $2, 'ENTERPRISE', 'INR', 'IN', 'Asia/Kolkata', true)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, plan = 'ENTERPRISE', is_active = true`,
      [E2E_ORG_ID, E2E_ORG_SLUG],
    );

    await pool.query(
      `INSERT INTO outlets (
         id, org_id, name, address, timezone, billing_mode, kitchen_can_mark_served,
         table_sharing_mode, gstin, default_gst_rate_bps, is_active
       )
       VALUES (
         $1, $2, 'Indiranagar Flagship', '100 Feet Road, Indiranagar, Bengaluru',
         'Asia/Kolkata', 'PAY_UPFRONT', false, 'PRIVATE_PARTY', '29ABCDE1234F1Z5', 500, true
       )
       ON CONFLICT (id) DO UPDATE SET
         billing_mode = 'PAY_UPFRONT',
         kitchen_can_mark_served = false,
         table_sharing_mode = 'PRIVATE_PARTY',
         is_active = true`,
      [E2E_OUTLET_ID, E2E_ORG_ID],
    );

    // 2. Run workspace seeders (pilot menu/tables/staff, plans/entitlements, customizations).
    execSync('pnpm --filter @dineflow/api exec tsx src/tools/seed-pilot-restaurant.ts', {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
    });
    execSync('pnpm --filter @dineflow/api exec tsx src/db/seed-plans.ts', {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
    });
    execSync('pnpm --filter @dineflow/api exec tsx src/db/seed-customizations.ts', {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
    });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.org_id', $1, true)`, [E2E_ORG_ID]);

      // Enforce clean outlet operational defaults for E2E specs.
      await client.query(
        `UPDATE outlets
         SET billing_mode = 'PAY_UPFRONT',
             kitchen_can_mark_served = false,
             table_sharing_mode = 'PRIVATE_PARTY',
             default_gst_rate_bps = 500,
             is_active = true
         WHERE org_id = $1 AND id = $2`,
        [E2E_ORG_ID, E2E_OUTLET_ID],
      );

      // Ensure all staff accounts use strong seeded argon2id credentials and include a WAITER account.
      for (const acc of Object.values(E2E_STAFF_ACCOUNTS)) {
        const hash = await hashArgon2id(acc.password);
        const existingUser = await client.query<{ id: string }>(
          `SELECT id FROM staff_users WHERE org_id = $1 AND (lower(username) = lower($2) OR lower(email) = lower($3)) LIMIT 1`,
          [E2E_ORG_ID, acc.username, acc.email],
        );
        let userId = existingUser.rows[0]?.id;
        if (!userId) {
          userId = crypto.randomUUID();
          await client.query(
            `INSERT INTO staff_users (
               id, org_id, username, email, password_hash, display_name,
               email_verified, is_active, failed_login_attempts, locked_until
             )
             VALUES ($1, $2, $3, $4, $5, $6, true, true, 0, NULL)`,
            [userId, E2E_ORG_ID, acc.username, acc.email, hash, acc.displayName],
          );
        } else {
          await client.query(
            `UPDATE staff_users
             SET password_hash = $1,
                 display_name = $2,
                 email = $3,
                 email_verified = true,
                 is_active = true,
                 totp_enrolled_at = NULL,
                 totp_secret_enc = NULL,
                 recovery_codes = '[]'::jsonb,
                 failed_login_attempts = 0,
                 locked_until = NULL,
                 updated_at = now()
             WHERE id = $4 AND org_id = $5`,
            [hash, acc.displayName, acc.email, userId, E2E_ORG_ID],
          );
        }

        const outletIdValue = acc.role === 'OWNER' ? null : E2E_OUTLET_ID;
        const memCheck = await client.query<{ id: string }>(
          `SELECT id FROM staff_memberships
           WHERE org_id = $1 AND user_id = $2
             AND ((outlet_id IS NULL AND $3::uuid IS NULL) OR outlet_id = $3::uuid)
           LIMIT 1`,
          [E2E_ORG_ID, userId, outletIdValue],
        );
        if (memCheck.rowCount === 0) {
          await client.query(
            `INSERT INTO staff_memberships (org_id, user_id, outlet_id, role, is_active)
             VALUES ($1, $2, $3, $4, true)`,
            [E2E_ORG_ID, userId, outletIdValue, acc.role],
          );
        } else {
          await client.query(
            `UPDATE staff_memberships SET role = $1, is_active = true WHERE id = $2 AND org_id = $3`,
            [acc.role, memCheck.rows[0]!.id, E2E_ORG_ID],
          );
        }
      }

      // Ensure WELCOME15 active coupon exists for E2E org.
      await client.query(
        `INSERT INTO coupons (
           id, org_id, code, type, value, max_discount_paise, min_order_paise,
           audience, valid_from, valid_to, is_active
         )
         VALUES (
           'c7762b6a-0000-0000-0000-000000000015', $1, 'WELCOME15', 'PERCENT', 1500, 15000, 50000,
           'ALL', now() - interval '1 day', now() + interval '365 days', true
         )
         ON CONFLICT (org_id, code) DO UPDATE SET
           type = 'PERCENT',
           value = 1500,
           max_discount_paise = 15000,
           min_order_paise = 50000,
           audience = 'ALL',
           valid_from = now() - interval '1 day',
           valid_to = now() + interval '365 days',
           is_active = true`,
        [E2E_ORG_ID],
      );

      // Ensure Paneer Butter Masala has clean default + non-default modifiers AND an ALLERGEN_AVOID group.
      const paneerRes = await client.query<{ id: string }>(
        `SELECT id FROM menu_items WHERE org_id = $1 AND outlet_id = $2 AND name = 'Paneer Butter Masala' LIMIT 1`,
        [E2E_ORG_ID, E2E_OUTLET_ID],
      );
      const paneerId = paneerRes.rows[0]?.id;
      if (paneerId) {
        await client.query(
          `INSERT INTO modifier_groups (
             id, org_id, name, name_i18n, selection_type, min_selections, max_selections,
             is_required, is_active, preference_key
           )
           VALUES (
             $1, $2, 'Allergy Safety Notes', '{"en":"Allergy Safety Notes"}'::jsonb,
             'MULTIPLE', 0, 2, false, true, 'ALLERGEN_AVOID'
           )
           ON CONFLICT (id) DO UPDATE SET
             name = 'Allergy Safety Notes',
             preference_key = 'ALLERGEN_AVOID',
             is_active = true`,
          [ALLERGY_GROUP_ID, E2E_ORG_ID],
        );

        await client.query(
          `INSERT INTO modifiers (id, org_id, group_id, name, name_i18n, price_paise, is_default, is_available, sort_order, preference_value)
           VALUES
             ($1, $3, $4, 'Peanut Allergy', '{"en":"Peanut Allergy"}'::jsonb, 0, false, true, 1, 'PEANUTS'),
             ($2, $3, $4, 'Dairy Free Prep', '{"en":"Dairy Free Prep"}'::jsonb, 0, false, true, 2, 'DAIRY')
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             is_default = false,
             is_available = true,
             preference_value = EXCLUDED.preference_value`,
          [ALLERGY_MOD_PEANUT_ID, ALLERGY_MOD_DAIRY_ID, E2E_ORG_ID, ALLERGY_GROUP_ID],
        );

        await client.query(
          `INSERT INTO item_modifier_groups (item_id, group_id, org_id, sort_order)
           VALUES ($1, $2, $3, 99)
           ON CONFLICT (item_id, group_id) DO UPDATE SET sort_order = 99`,
          [paneerId, ALLERGY_GROUP_ID, E2E_ORG_ID],
        );

        // Ensure 'Butter / Ghee Finishing' -> 'Regular' is default so non-default checks cleanly verify collapsed Details.
        await client.query(
          `UPDATE modifiers m
           SET is_default = (m.name ILIKE 'Regular%')
           FROM modifier_groups mg
           WHERE m.group_id = mg.id
             AND m.org_id = $1
             AND mg.org_id = $1
             AND mg.preference_key = 'BUTTER_FINISHING'`,
          [E2E_ORG_ID],
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('❌ E2E seed failed:', err);
  process.exit(1);
});
