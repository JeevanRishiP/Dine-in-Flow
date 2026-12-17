import { Injectable, Optional } from '@nestjs/common';
import { withTenantContextRaw } from '../../db/client.js';
import { hashPassword } from './crypto.js';
import { BillingMode, ErrorCode, FeatureKey, PrebookFireMode, TableSharingMode } from '@dineflow/contracts';
import { domainError } from '../../common/errors/domain-error.js';
import { assertStaffOutletAccess } from '../../common/utils/outlet-scope.utils.js';
import { EntitlementsService } from '../entitlements/entitlements.service.js';

export type ManagedStaffRole =
  | 'OWNER'
  | 'MANAGER'
  | 'CAPTAIN'
  | 'KITCHEN'
  | 'CASHIER'
  | 'WAITER';

export interface StaffDirectoryItem {
  id: string;
  orgId: string;
  username: string;
  email: string;
  displayName: string;
  phone: string | null;
  role: ManagedStaffRole;
  outletId: string | null;
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface StaffDirectoryResponse {
  orgId: string;
  orgSlug: string;
  orgName: string;
  outlets: Array<{
    id: string;
    name: string;
    address: string | null;
    isActive: boolean;
  }>;
  staff: StaffDirectoryItem[];
}

export interface CreateStaffInput {
  name: string;
  username: string;
  password: string;
  role: ManagedStaffRole;
  outletId?: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface UpdateStaffInput {
  name?: string;
  username?: string;
  password?: string;
  role?: ManagedStaffRole;
  outletId?: string | null;
  phone?: string | null;
  isActive?: boolean;
}

function normalizeUsername(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!/^[a-z0-9._@-]{2,64}$/.test(clean)) {
    throw domainError(
      ErrorCode.VALIDATION_ERROR,
      'Username must be 2–64 characters using letters, numbers, dots, underscores, hyphens, or @.',
      400,
    );
  }
  return clean;
}

function assertOwnerActor(actorRole: string): void {
  if (actorRole.toUpperCase() !== 'OWNER') {
    throw domainError(
      ErrorCode.FORBIDDEN,
      'Only the Restaurant Owner can assign or change staff roles, usernames, and passwords.',
      403,
    );
  }
}

/**
 * Owner-only staff directory and credential management.
 * All credentials are hashed with Argon2id server-side and scoped by org_id + forced RLS.
 *
 * NEEDS_HUMAN_REVIEW: owner-only staff credential & role provisioning
 * Reference: ARCH §12, AGENTS §3
 */
@Injectable()
export class StaffManagementService {
  constructor(
    @Optional() private readonly entitlementsService?: EntitlementsService,
  ) {}

  async listDirectory(orgId: string): Promise<StaffDirectoryResponse> {
    return withTenantContextRaw(orgId, async (client) => {
      const orgRes = await client.query<{ id: string; slug: string; name: string }>(
        `SELECT id, slug::text AS slug, name FROM organizations WHERE id = $1 LIMIT 1`,
        [orgId],
      );
      const org = orgRes.rows[0];
      if (!org) {
        throw domainError(ErrorCode.NOT_FOUND, 'Organization not found.', 404);
      }

      const outletsRes = await client.query<{
        id: string;
        name: string;
        address: string | null;
        billing_mode: string | null;
        table_sharing_mode?: string | null;
        kitchen_can_mark_served?: boolean | null;
        attention_threshold_minutes: number | null;
        bill_attention_threshold_minutes: number | null;
        gst_regime?: string | null;
        gst_mode?: string | null;
        default_gst_rate_bps?: number | null;
        gstin?: string | null;
        fssai_number?: string | null;
        upi_vpa?: string | null;
        upi_merchant_name?: string | null;
        is_active: boolean;
      }>(
        `SELECT id, name, address, billing_mode, prebook_fire_mode, table_sharing_mode,
                kitchen_can_mark_served, attention_threshold_minutes, bill_attention_threshold_minutes,
                gst_regime, gst_mode, default_gst_rate_bps, gstin, fssai_number, upi_vpa, upi_merchant_name, is_active
         FROM outlets
         WHERE org_id = $1
         ORDER BY created_at ASC, name ASC`,
        [orgId],
      );

      const staffRes = await client.query<{
        id: string;
        org_id: string;
        username: string | null;
        email: string;
        display_name: string;
        phone_e164: string | null;
        is_active: boolean;
        last_login_at: Date | null;
        created_at: Date;
        role: string | null;
        outlet_id: string | null;
      }>(
        `SELECT su.id,
                su.org_id,
                su.username::text AS username,
                su.email::text AS email,
                su.display_name,
                su.phone_e164,
                su.is_active,
                su.last_login_at,
                su.created_at,
                sm.role,
                sm.outlet_id
         FROM staff_users su
         LEFT JOIN LATERAL (
           SELECT role, outlet_id
           FROM staff_memberships m
           WHERE m.org_id = su.org_id AND m.user_id = su.id
           ORDER BY m.is_active DESC, (m.outlet_id IS NULL) DESC, m.created_at ASC
           LIMIT 1
         ) sm ON true
         WHERE su.org_id = $1
         ORDER BY
           CASE COALESCE(sm.role, 'CAPTAIN')
             WHEN 'OWNER' THEN 1
             WHEN 'MANAGER' THEN 2
             WHEN 'CAPTAIN' THEN 3
             WHEN 'KITCHEN' THEN 4
             WHEN 'CASHIER' THEN 5
             ELSE 6
           END,
           su.created_at ASC`,
        [orgId],
      );

      return {
        orgId: org.id,
        orgSlug: org.slug,
        orgName: org.name,
        outlets: outletsRes.rows.map((o) => ({
          id: o.id,
          name: o.name,
          address: o.address,
          billingMode: o.billing_mode === BillingMode.PAY_AT_END ? BillingMode.PAY_AT_END : BillingMode.PAY_UPFRONT,
          prebookFireMode:
            (o as { prebook_fire_mode?: string | null }).prebook_fire_mode === PrebookFireMode.ON_GUEST_CHECKIN
              ? PrebookFireMode.ON_GUEST_CHECKIN
              : PrebookFireMode.AUTO_ON_TIME,
          prebook_fire_mode:
            (o as { prebook_fire_mode?: string | null }).prebook_fire_mode === PrebookFireMode.ON_GUEST_CHECKIN
              ? PrebookFireMode.ON_GUEST_CHECKIN
              : PrebookFireMode.AUTO_ON_TIME,
          tableSharingMode:
            o.table_sharing_mode === TableSharingMode.SHARED_COMMUNAL
              ? TableSharingMode.SHARED_COMMUNAL
              : TableSharingMode.PRIVATE_PARTY,
          table_sharing_mode:
            o.table_sharing_mode === TableSharingMode.SHARED_COMMUNAL
              ? TableSharingMode.SHARED_COMMUNAL
              : TableSharingMode.PRIVATE_PARTY,
          kitchenCanMarkServed: Boolean(o.kitchen_can_mark_served),
          kitchen_can_mark_served: Boolean(o.kitchen_can_mark_served),
          attentionThresholdMinutes: o.attention_threshold_minutes ?? 45,
          billAttentionThresholdMinutes: o.bill_attention_threshold_minutes ?? 15,
          gstRegime: o.gst_regime ?? 'REGULAR',
          gstMode: o.gst_mode ?? 'EXCLUSIVE',
          defaultGstRateBps: Number(o.default_gst_rate_bps ?? 500),
          gstin: o.gstin ?? null,
          fssaiNumber: o.fssai_number ?? null,
          upiVpa: o.upi_vpa ?? null,
          upiMerchantName: o.upi_merchant_name ?? null,
          isActive: o.is_active,
        })),
        staff: staffRes.rows.map((row) => ({
          id: row.id,
          orgId: row.org_id,
          username: row.username || row.email.split('@')[0] || row.email,
          email: row.email,
          displayName: row.display_name,
          phone: row.phone_e164,
          role: ((row.role || 'CAPTAIN').toUpperCase() as ManagedStaffRole),
          outletId: row.outlet_id,
          isActive: row.is_active,
          lastLoginAt: row.last_login_at ? new Date(row.last_login_at).toISOString() : null,
          createdAt: new Date(row.created_at).toISOString(),
        })),
      };
    });
  }

  async createStaff(
    orgId: string,
    actorId: string,
    actorRole: string,
    input: CreateStaffInput,
  ): Promise<StaffDirectoryItem> {
    assertOwnerActor(actorRole);

    const username = normalizeUsername(input.username);
    const displayName = input.name.trim();
    if (!displayName) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'Staff name is required.', 400);
    }

    const passwordHash = await hashPassword(input.password);
    const outletId = input.outletId ?? null;
    const phone = input.phone?.trim() || null;

    try {
      return await withTenantContextRaw(orgId, async (client) => {
        const orgRes = await client.query<{ slug: string }>(
          `SELECT slug::text AS slug FROM organizations WHERE id = $1 LIMIT 1`,
          [orgId],
        );
        const orgSlug = orgRes.rows[0]?.slug || 'restaurant';

        if (outletId) {
          const outletCheck = await client.query<{ id: string }>(
            `SELECT id FROM outlets WHERE id = $1 AND org_id = $2 LIMIT 1`,
            [outletId, orgId],
          );
          if (!outletCheck.rows[0]) {
            throw domainError(ErrorCode.NOT_FOUND, 'Selected hotel/outlet was not found in this organization.', 404);
          }
        }

        if (this.entitlementsService) {
          const { rows: staffCountRows } = await client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM staff_users
             WHERE org_id = $1 AND is_active = TRUE`,
            [orgId],
          );
          await this.entitlementsService.assertQuotaAvailable(
            orgId,
            'staff',
            Number(staffCountRows[0]?.cnt ?? 0),
            client,
          );
        }

        const internalEmail =
          input.email?.trim().toLowerCase() ||
          (username.includes('@') ? username : `${username}@${orgSlug}.staff.local`);

        const insertedUser = await client.query<{
          id: string;
          org_id: string;
          username: string;
          email: string;
          display_name: string;
          phone_e164: string | null;
          is_active: boolean;
          created_at: Date;
        }>(
          `INSERT INTO staff_users
             (org_id, username, email, password_hash, display_name, phone_e164, is_active, email_verified)
           VALUES ($1, $2, $3, $4, $5, $6, true, true)
           RETURNING id, org_id, username::text AS username, email::text AS email,
                     display_name, phone_e164, is_active, created_at`,
          [orgId, username, internalEmail, passwordHash, displayName, phone],
        );
        const created = insertedUser.rows[0]!;

        await client.query(
          `INSERT INTO staff_memberships (org_id, user_id, outlet_id, role, is_active)
           VALUES ($1, $2, $3, $4, true)`,
          [orgId, created.id, outletId, input.role],
        );

        await client.query(
          `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'staff.created', 'staff_user', $3, $4::jsonb)`,
          [
            orgId,
            actorId,
            created.id,
            JSON.stringify({ role: input.role, outletId, username: created.username }),
          ],
        );

        return {
          id: created.id,
          orgId: created.org_id,
          username: created.username,
          email: created.email,
          displayName: created.display_name,
          phone: created.phone_e164,
          role: input.role,
          outletId,
          isActive: created.is_active,
          lastLoginAt: null,
          createdAt: new Date(created.created_at).toISOString(),
        };
      });
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw domainError(
          ErrorCode.CONFLICT,
          'That username or email is already assigned to another staff member.',
          409,
        );
      }
      throw err;
    }
  }

  async updateStaff(
    orgId: string,
    actorId: string,
    actorRole: string,
    targetStaffId: string,
    input: UpdateStaffInput,
  ): Promise<StaffDirectoryItem> {
    assertOwnerActor(actorRole);

    const cleanUsername = input.username !== undefined ? normalizeUsername(input.username) : undefined;
    const cleanName = input.name !== undefined ? input.name.trim() : undefined;
    if (cleanName !== undefined && !cleanName) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'Staff name cannot be empty.', 400);
    }
    const newPasswordHash =
      input.password !== undefined ? await hashPassword(input.password) : undefined;

    try {
      return await withTenantContextRaw(orgId, async (client) => {
        const existingRes = await client.query<{
          id: string;
          username: string | null;
          email: string;
          display_name: string;
          phone_e164: string | null;
          is_active: boolean;
          last_login_at: Date | null;
          created_at: Date;
          role: string | null;
          outlet_id: string | null;
        }>(
          `SELECT su.id,
                  su.username::text AS username,
                  su.email::text AS email,
                  su.display_name,
                  su.phone_e164,
                  su.is_active,
                  su.last_login_at,
                  su.created_at,
                  sm.role,
                  sm.outlet_id
           FROM staff_users su
           LEFT JOIN LATERAL (
             SELECT role, outlet_id
             FROM staff_memberships m
             WHERE m.org_id = su.org_id AND m.user_id = su.id
             ORDER BY m.is_active DESC, (m.outlet_id IS NULL) DESC, m.created_at ASC
             LIMIT 1
           ) sm ON true
           WHERE su.org_id = $1 AND su.id = $2
           LIMIT 1`,
          [orgId, targetStaffId],
        );

        const existing = existingRes.rows[0];
        if (!existing) {
          throw domainError(ErrorCode.NOT_FOUND, 'Staff member not found.', 404);
        }

        const currentRole = ((existing.role || 'CAPTAIN').toUpperCase() as ManagedStaffRole);
        const nextRole = input.role ?? currentRole;
        const nextActive = input.isActive ?? existing.is_active;

        // Prevent leaving the organization without an active OWNER
        if (currentRole === 'OWNER' && (nextRole !== 'OWNER' || !nextActive)) {
          const otherOwners = await client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt
             FROM staff_memberships sm
             JOIN staff_users su ON su.id = sm.user_id AND su.org_id = sm.org_id
             WHERE sm.org_id = $1
               AND sm.role = 'OWNER'
               AND sm.is_active = true
               AND su.is_active = true
               AND su.id <> $2`,
            [orgId, targetStaffId],
          );
          if ((otherOwners.rows[0]?.cnt ?? 0) === 0) {
            throw domainError(
              ErrorCode.CONFLICT,
              'Cannot remove or deactivate the only active Owner account.',
              409,
            );
          }
        }

        const nextOutletId = input.outletId === undefined ? existing.outlet_id : input.outletId;
        if (nextOutletId) {
          const outletCheck = await client.query<{ id: string }>(
            `SELECT id FROM outlets WHERE id = $1 AND org_id = $2 LIMIT 1`,
            [nextOutletId, orgId],
          );
          if (!outletCheck.rows[0]) {
            throw domainError(ErrorCode.NOT_FOUND, 'Selected hotel/outlet was not found.', 404);
          }
        }

        const nextUsername = cleanUsername ?? existing.username ?? existing.email.split('@')[0]!;
        const nextName = cleanName ?? existing.display_name;
        const nextPhone = input.phone === undefined ? existing.phone_e164 : (input.phone?.trim() || null);

        const updatedUser = await client.query<{
          id: string;
          username: string;
          email: string;
          display_name: string;
          phone_e164: string | null;
          is_active: boolean;
          last_login_at: Date | null;
          created_at: Date;
        }>(
          `UPDATE staff_users
           SET username = $1,
               display_name = $2,
               phone_e164 = $3,
               is_active = $4,
               password_hash = COALESCE($5, password_hash),
               updated_at = now()
           WHERE org_id = $6 AND id = $7
           RETURNING id, username::text AS username, email::text AS email,
                     display_name, phone_e164, is_active, last_login_at, created_at`,
          [nextUsername, nextName, nextPhone, nextActive, newPasswordHash ?? null, orgId, targetStaffId],
        );

        const updatedMembership = await client.query(
          `UPDATE staff_memberships
           SET role = $1, outlet_id = $2, is_active = $3, updated_at = now()
           WHERE org_id = $4 AND user_id = $5`,
          [nextRole, nextOutletId, nextActive, orgId, targetStaffId],
        );

        if ((updatedMembership.rowCount ?? 0) === 0) {
          await client.query(
            `INSERT INTO staff_memberships (org_id, user_id, outlet_id, role, is_active)
             VALUES ($1, $2, $3, $4, $5)`,
            [orgId, targetStaffId, nextOutletId, nextRole, nextActive],
          );
        }

        if (newPasswordHash || input.role !== undefined || input.outletId !== undefined || input.isActive === false) {
          await client.query(
            `UPDATE staff_refresh_tokens
             SET is_revoked = true
             WHERE org_id = $1 AND user_id = $2 AND is_revoked = false`,
            [orgId, targetStaffId],
          );
        }

        await client.query(
          `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'staff.updated', 'staff_user', $3, $4::jsonb)`,
          [
            orgId,
            actorId,
            targetStaffId,
            JSON.stringify({
              role: nextRole,
              outletId: nextOutletId,
              isActive: nextActive,
              passwordChanged: Boolean(newPasswordHash),
            }),
          ],
        );

        const row = updatedUser.rows[0]!;
        return {
          id: row.id,
          orgId,
          username: row.username,
          email: row.email,
          displayName: row.display_name,
          phone: row.phone_e164,
          role: nextRole,
          outletId: nextOutletId,
          isActive: row.is_active,
          lastLoginAt: row.last_login_at ? new Date(row.last_login_at).toISOString() : null,
          createdAt: new Date(row.created_at).toISOString(),
        };
      });
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw domainError(
          ErrorCode.CONFLICT,
          'That username is already assigned to another staff member.',
          409,
        );
      }
      throw err;
    }
  }

  async deactivateStaff(
    orgId: string,
    actorId: string,
    actorRole: string,
    targetStaffId: string,
  ): Promise<{ deactivated: true; id: string }> {
    assertOwnerActor(actorRole);
    if (actorId === targetStaffId) {
      throw domainError(ErrorCode.CONFLICT, 'You cannot deactivate your own Owner account.', 409);
    }

    return withTenantContextRaw(orgId, async (client) => {
      const res = await client.query<{ id: string }>(
        `UPDATE staff_users
         SET is_active = false, updated_at = now()
         WHERE org_id = $1 AND id = $2
         RETURNING id`,
        [orgId, targetStaffId],
      );
      if (!res.rows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Staff member not found.', 404);
      }

      await client.query(
        `UPDATE staff_memberships SET is_active = false, updated_at = now()
         WHERE org_id = $1 AND user_id = $2`,
        [orgId, targetStaffId],
      );
      await client.query(
        `UPDATE staff_refresh_tokens SET is_revoked = true
         WHERE org_id = $1 AND user_id = $2 AND is_revoked = false`,
        [orgId, targetStaffId],
      );
      await client.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'staff.deactivated', 'staff_user', $3, '{}'::jsonb)`,
        [orgId, actorId, targetStaffId],
      );
      return { deactivated: true, id: targetStaffId };
    });
  }

  // ─── Outlets & Organization Management ─────────────────────────────────────

  async listOutlets(orgId: string, staffOutletId?: string) {
    return withTenantContextRaw(orgId, async (client) => {
      const params: unknown[] = [orgId];
      let outletClause = '';
      if (staffOutletId) {
        params.push(staffOutletId);
        outletClause = `AND id = $${params.length}`;
      }
      const res = await client.query(
        `SELECT id, org_id, name, address, timezone, settings, billing_mode, prebook_fire_mode,
                prebook_fire_mode AS "prebookFireMode",
                table_sharing_mode, table_sharing_mode AS "tableSharingMode",
                COALESCE(kitchen_can_mark_served, FALSE) AS kitchen_can_mark_served,
                COALESCE(kitchen_can_mark_served, FALSE) AS "kitchenCanMarkServed",
                attention_threshold_minutes, bill_attention_threshold_minutes,
                gst_regime, gst_mode, default_gst_rate_bps, gstin, fssai_number, upi_vpa, upi_merchant_name,
                is_active, created_at, updated_at
         FROM outlets
         WHERE org_id = $1 ${outletClause}
         ORDER BY name ASC`,
        params,
      );
      return res.rows;
    });
  }

  async getOutlet(orgId: string, outletId: string, staffOutletId?: string) {
    assertStaffOutletAccess(staffOutletId, outletId);
    return withTenantContextRaw(orgId, async (client) => {
      const res = await client.query(
        `SELECT id, org_id, name, address, timezone, settings, billing_mode, prebook_fire_mode,
                prebook_fire_mode AS "prebookFireMode",
                table_sharing_mode, table_sharing_mode AS "tableSharingMode",
                COALESCE(kitchen_can_mark_served, FALSE) AS kitchen_can_mark_served,
                COALESCE(kitchen_can_mark_served, FALSE) AS "kitchenCanMarkServed",
                attention_threshold_minutes, bill_attention_threshold_minutes,
                gst_regime, gst_mode, default_gst_rate_bps, gstin, fssai_number, upi_vpa, upi_merchant_name,
                is_active, created_at, updated_at
         FROM outlets
         WHERE org_id = $1 AND id = $2`,
        [orgId, outletId],
      );
      if (!res.rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);
      return res.rows[0];
    });
  }

  async createOutlet(
    orgId: string,
    actorId: string,
    input: {
      name: string;
      address?: string;
      timezone?: string;
      settings?: Record<string, unknown>;
      billing_mode?: BillingMode;
      billingMode?: BillingMode;
      prebook_fire_mode?: PrebookFireMode;
      prebookFireMode?: PrebookFireMode;
      table_sharing_mode?: TableSharingMode;
      tableSharingMode?: TableSharingMode;
      kitchen_can_mark_served?: boolean;
      kitchenCanMarkServed?: boolean;
      attention_threshold_minutes?: number;
      attentionThresholdMinutes?: number;
      bill_attention_threshold_minutes?: number;
      billAttentionThresholdMinutes?: number;
      gst_regime?: string;
      gstRegime?: string;
      gst_mode?: string;
      gstMode?: string;
      default_gst_rate_bps?: number;
      defaultGstRateBps?: number;
      gstin?: string | null;
      fssai_number?: string | null;
      fssaiNumber?: string | null;
      upi_vpa?: string | null;
      upiVpa?: string | null;
      upi_merchant_name?: string | null;
      upiMerchantName?: string | null;
    },
  ) {
    return withTenantContextRaw(orgId, async (client) => {
      if (this.entitlementsService) {
        const { rows: outletCountRows } = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM outlets
           WHERE org_id = $1 AND is_active = TRUE`,
          [orgId],
        );
        await this.entitlementsService.assertQuotaAvailable(
          orgId,
          'outlets',
          Number(outletCountRows[0]?.cnt ?? 0),
          client,
        );
      }

      const billingMode = input.billingMode ?? input.billing_mode ?? BillingMode.PAY_UPFRONT;
      const prebookFireMode =
        input.prebookFireMode ?? input.prebook_fire_mode ?? PrebookFireMode.AUTO_ON_TIME;
      const tableSharingMode =
        input.tableSharingMode ?? input.table_sharing_mode ?? TableSharingMode.PRIVATE_PARTY;
      const kitchenCanMarkServed = Boolean(
        input.kitchenCanMarkServed ?? input.kitchen_can_mark_served ?? false,
      );
      if (billingMode === BillingMode.PAY_AT_END && this.entitlementsService) {
        await this.entitlementsService.assertFeatureEnabled(
          orgId,
          FeatureKey.PAY_AT_END_POSTPAID,
          client,
        );
      }

      const attentionThresholdMinutes =
        input.attentionThresholdMinutes ?? input.attention_threshold_minutes ?? 45;
      const billAttentionThresholdMinutes =
        input.billAttentionThresholdMinutes ?? input.bill_attention_threshold_minutes ?? 15;
      const gstRegime = input.gstRegime ?? input.gst_regime ?? 'REGULAR';
      const gstMode = input.gstMode ?? input.gst_mode ?? 'EXCLUSIVE';
      const defaultGstRateBps = input.defaultGstRateBps ?? input.default_gst_rate_bps ?? 500;
      const gstin = input.gstin ? input.gstin.trim().toUpperCase() : null;
      const fssaiNumber = (input.fssaiNumber ?? input.fssai_number)?.trim() || null;
      const upiVpa = (input.upiVpa ?? input.upi_vpa)?.trim() || null;
      const upiMerchantName = (input.upiMerchantName ?? input.upi_merchant_name)?.trim() || null;

      const res = await client.query(
        `INSERT INTO outlets (
           org_id, name, address, timezone, settings, billing_mode, prebook_fire_mode, table_sharing_mode,
           kitchen_can_mark_served, attention_threshold_minutes, bill_attention_threshold_minutes,
           gst_regime, gst_mode, default_gst_rate_bps, gstin, fssai_number, upi_vpa, upi_merchant_name,
           is_active
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, true)
         RETURNING id, org_id, name, address, timezone, settings, billing_mode, prebook_fire_mode,
                   prebook_fire_mode AS "prebookFireMode",
                   table_sharing_mode, table_sharing_mode AS "tableSharingMode",
                   COALESCE(kitchen_can_mark_served, FALSE) AS kitchen_can_mark_served,
                   COALESCE(kitchen_can_mark_served, FALSE) AS "kitchenCanMarkServed",
                   attention_threshold_minutes, bill_attention_threshold_minutes,
                   gst_regime, gst_mode, default_gst_rate_bps, gstin, fssai_number, upi_vpa, upi_merchant_name,
                   is_active, created_at, updated_at`,
        [
          orgId,
          input.name.trim(),
          input.address?.trim() || null,
          input.timezone || 'Asia/Kolkata',
          JSON.stringify(input.settings || {}),
          billingMode,
          prebookFireMode,
          tableSharingMode,
          kitchenCanMarkServed,
          attentionThresholdMinutes,
          billAttentionThresholdMinutes,
          gstRegime,
          gstMode,
          defaultGstRateBps,
          gstin,
          fssaiNumber,
          upiVpa,
          upiMerchantName,
        ],
      );
      await client.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'outlet.created', 'outlet', $3, $4::jsonb)`,
        [orgId, actorId, res.rows[0]!.id, JSON.stringify(input)],
      );
      return res.rows[0];
    });
  }

  async updateOutlet(
    orgId: string,
    actorId: string,
    outletId: string,
    input: {
      name?: string;
      address?: string;
      timezone?: string;
      settings?: Record<string, unknown>;
      billing_mode?: BillingMode;
      billingMode?: BillingMode;
      prebook_fire_mode?: PrebookFireMode;
      prebookFireMode?: PrebookFireMode;
      table_sharing_mode?: TableSharingMode;
      tableSharingMode?: TableSharingMode;
      kitchen_can_mark_served?: boolean;
      kitchenCanMarkServed?: boolean;
      attention_threshold_minutes?: number;
      attentionThresholdMinutes?: number;
      bill_attention_threshold_minutes?: number;
      billAttentionThresholdMinutes?: number;
      gst_regime?: string;
      gstRegime?: string;
      gst_mode?: string;
      gstMode?: string;
      default_gst_rate_bps?: number;
      defaultGstRateBps?: number;
      gstin?: string | null;
      fssai_number?: string | null;
      fssaiNumber?: string | null;
      upi_vpa?: string | null;
      upiVpa?: string | null;
      upi_merchant_name?: string | null;
      upiMerchantName?: string | null;
      isActive?: boolean;
    },
    actorRole?: string,
    staffOutletId?: string,
  ) {
    assertStaffOutletAccess(staffOutletId, outletId);
    if (actorRole && actorRole !== 'OWNER' && actorRole !== 'SUPER_ADMIN') {
      const touchesSensitiveBillingOrCompliance =
        input.billingMode !== undefined ||
        input.billing_mode !== undefined ||
        input.gstRegime !== undefined ||
        input.gst_regime !== undefined ||
        input.gstMode !== undefined ||
        input.gst_mode !== undefined ||
        input.defaultGstRateBps !== undefined ||
        input.default_gst_rate_bps !== undefined ||
        input.gstin !== undefined ||
        input.fssaiNumber !== undefined ||
        input.fssai_number !== undefined ||
        input.upiVpa !== undefined ||
        input.upi_vpa !== undefined ||
        input.upiMerchantName !== undefined ||
        input.upi_merchant_name !== undefined ||
        input.isActive !== undefined;
      if (touchesSensitiveBillingOrCompliance) {
        throw domainError(
          ErrorCode.FORBIDDEN,
          'Only organization owners may modify GST, FSSAI, payout UPI, billing mode, or outlet active status.',
          403,
        );
      }
    }
    return withTenantContextRaw(orgId, async (client) => {
      await this.getOutlet(orgId, outletId);
      const requestedBillingMode = input.billingMode ?? input.billing_mode;
      if (requestedBillingMode === BillingMode.PAY_AT_END && this.entitlementsService) {
        await this.entitlementsService.assertFeatureEnabled(
          orgId,
          FeatureKey.PAY_AT_END_POSTPAID,
          client,
        );
      }

      const sets: string[] = [];
      const params: unknown[] = [orgId, outletId];
      let taxConfigChanged = false;
      let serviceSettingChanged = false;

      if (input.name !== undefined) {
        params.push(input.name.trim());
        sets.push(`name = $${params.length}`);
      }
      if (input.address !== undefined) {
        params.push(input.address ? input.address.trim() : null);
        sets.push(`address = $${params.length}`);
      }
      if (input.timezone !== undefined) {
        params.push(input.timezone);
        sets.push(`timezone = $${params.length}`);
      }
      if (input.settings !== undefined) {
        params.push(JSON.stringify(input.settings));
        sets.push(`settings = $${params.length}::jsonb`);
      }
      if (requestedBillingMode !== undefined) {
        params.push(requestedBillingMode);
        sets.push(`billing_mode = $${params.length}`);
      }
      const requestedPrebookFireMode = input.prebookFireMode ?? input.prebook_fire_mode;
      if (requestedPrebookFireMode !== undefined) {
        params.push(requestedPrebookFireMode);
        sets.push(`prebook_fire_mode = $${params.length}`);
      }
      const requestedTableSharingMode = input.tableSharingMode ?? input.table_sharing_mode;
      if (requestedTableSharingMode !== undefined) {
        params.push(requestedTableSharingMode);
        sets.push(`table_sharing_mode = $${params.length}`);
        serviceSettingChanged = true;
      }
      const requestedKitchenCanMarkServed =
        input.kitchenCanMarkServed ?? input.kitchen_can_mark_served;
      if (requestedKitchenCanMarkServed !== undefined) {
        params.push(Boolean(requestedKitchenCanMarkServed));
        sets.push(`kitchen_can_mark_served = $${params.length}`);
        serviceSettingChanged = true;
      }
      const requestedAttentionThreshold =
        input.attentionThresholdMinutes ?? input.attention_threshold_minutes;
      if (requestedAttentionThreshold !== undefined) {
        params.push(requestedAttentionThreshold);
        sets.push(`attention_threshold_minutes = $${params.length}`);
      }
      const requestedBillThreshold =
        input.billAttentionThresholdMinutes ?? input.bill_attention_threshold_minutes;
      if (requestedBillThreshold !== undefined) {
        params.push(requestedBillThreshold);
        sets.push(`bill_attention_threshold_minutes = $${params.length}`);
      }
      const requestedGstRegime = input.gstRegime ?? input.gst_regime;
      if (requestedGstRegime !== undefined) {
        params.push(requestedGstRegime);
        sets.push(`gst_regime = $${params.length}`);
        taxConfigChanged = true;
      }
      const requestedGstMode = input.gstMode ?? input.gst_mode;
      if (requestedGstMode !== undefined) {
        params.push(requestedGstMode);
        sets.push(`gst_mode = $${params.length}`);
        taxConfigChanged = true;
      }
      const requestedDefaultGstRateBps =
        input.defaultGstRateBps ?? input.default_gst_rate_bps;
      if (requestedDefaultGstRateBps !== undefined) {
        params.push(requestedDefaultGstRateBps);
        sets.push(`default_gst_rate_bps = $${params.length}`);
        taxConfigChanged = true;
      }
      if (input.gstin !== undefined) {
        params.push(input.gstin ? input.gstin.trim().toUpperCase() : null);
        sets.push(`gstin = $${params.length}`);
        taxConfigChanged = true;
      }
      const hasFssaiUpdate = input.fssaiNumber !== undefined || input.fssai_number !== undefined;
      if (hasFssaiUpdate) {
        const val = input.fssaiNumber !== undefined ? input.fssaiNumber : input.fssai_number;
        params.push(val ? val.trim() : null);
        sets.push(`fssai_number = $${params.length}`);
        taxConfigChanged = true;
      }
      const hasUpiVpaUpdate = input.upiVpa !== undefined || input.upi_vpa !== undefined;
      if (hasUpiVpaUpdate) {
        const val = input.upiVpa !== undefined ? input.upiVpa : input.upi_vpa;
        params.push(val ? val.trim() : null);
        sets.push(`upi_vpa = $${params.length}`);
        taxConfigChanged = true;
      }
      const hasUpiNameUpdate =
        input.upiMerchantName !== undefined || input.upi_merchant_name !== undefined;
      if (hasUpiNameUpdate) {
        const val =
          input.upiMerchantName !== undefined ? input.upiMerchantName : input.upi_merchant_name;
        params.push(val ? val.trim() : null);
        sets.push(`upi_merchant_name = $${params.length}`);
        taxConfigChanged = true;
      }
      if (input.isActive !== undefined) {
        params.push(input.isActive);
        sets.push(`is_active = $${params.length}`);
      }

      if (sets.length > 0) {
        sets.push(`updated_at = now()`);
        await client.query(
          `UPDATE outlets SET ${sets.join(', ')} WHERE org_id = $1 AND id = $2`,
          params,
        );
        await client.query(
          `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'outlet.updated', 'outlet', $3, $4::jsonb)`,
          [orgId, actorId, outletId, JSON.stringify(input)],
        );
        if (serviceSettingChanged) {
          await client.query(
            `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
             VALUES ($1, $2, 'staff', 'OUTLET_SETTINGS_UPDATED', 'outlet', $3, $4::jsonb)`,
            [orgId, actorId, outletId, JSON.stringify(input)],
          );
        }
        if (taxConfigChanged) {
          await client.query(
            `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
             VALUES ($1, $2, 'staff', 'OUTLET_TAX_CONFIG_UPDATED', 'outlet', $3, $4::jsonb)`,
            [orgId, actorId, outletId, JSON.stringify(input)],
          );
        }
      }
      return this.getOutlet(orgId, outletId);
    });
  }

  async getOrganization(orgId: string) {
    return withTenantContextRaw(orgId, async (client) => {
      const res = await client.query(
        `SELECT id, name, slug, plan, currency, country_code, timezone, settings, is_active, created_at, updated_at
         FROM organizations
         WHERE id = $1`,
        [orgId],
      );
      if (!res.rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Organization not found.', 404);
      return res.rows[0];
    });
  }

  async updateOrganization(
    orgId: string,
    actorId: string,
    input: { name?: string; settings?: Record<string, unknown> },
  ) {
    return withTenantContextRaw(orgId, async (client) => {
      await this.getOrganization(orgId);
      const sets: string[] = [];
      const params: unknown[] = [orgId];

      if (input.name !== undefined) {
        params.push(input.name.trim());
        sets.push(`name = $${params.length}`);
      }
      if (input.settings !== undefined) {
        params.push(JSON.stringify(input.settings));
        sets.push(`settings = settings || $${params.length}::jsonb`);
      }

      if (sets.length > 0) {
        sets.push(`updated_at = now()`);
        await client.query(
          `UPDATE organizations SET ${sets.join(', ')} WHERE id = $1`,
          params,
        );
        await client.query(
          `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'organization.updated', 'organization', $1, $3::jsonb)`,
          [orgId, actorId, JSON.stringify(input)],
        );
      }
      return this.getOrganization(orgId);
    });
  }
}
