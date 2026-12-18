import { Injectable, Optional } from '@nestjs/common';
import * as crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTenantContextRaw, getPool } from '../../db/client.js';
import { getConfig } from '../../config/config.js';
import { domainError } from '../../common/errors/domain-error.js';
import { assertStaffOutletAccess } from '../../common/utils/outlet-scope.utils.js';
import { parseCookies } from '../../common/utils/cookie.utils.js';
import { ErrorCode, TableFloorState, TableSharingMode } from '@dineflow/contracts';
import { TokenService } from '../auth/token.service.js';
import { EntitlementsService } from '../entitlements/entitlements.service.js';
import {
  countActiveSessionDevicesInTx,
  upsertSessionParticipantInTx,
} from './session-participant.helper.js';
import type {
  CreateTableSchema,
  UpdateTableSchema,
  CreateDiningSectionSchema,
  UpdateDiningSectionSchema,
  OpenSessionSchema,
  OpenManualSessionSchema,
  UpdateFloorStateSchema,
  TransferTableSchema,
  MergeTablesSchema,
  UnmergeTablesSchema,
} from './tables.dto.js';
import type { z } from 'zod';

type CreateTableInput = z.infer<typeof CreateTableSchema>;
type UpdateTableInput = z.infer<typeof UpdateTableSchema>;
type CreateDiningSectionInput = z.infer<typeof CreateDiningSectionSchema>;
type UpdateDiningSectionInput = z.infer<typeof UpdateDiningSectionSchema>;
type OpenSessionInput = z.infer<typeof OpenSessionSchema>;
type OpenManualSessionInput = z.infer<typeof OpenManualSessionSchema>;

export function normalizeTableNumberDigits(raw: string): string {
  const digits = raw.replace(/\D/g, '').replace(/^0+/, '');
  return digits || '0';
}

function generateJoinCode(): string {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

function verifyJoinCode(provided: string | undefined, expected: string | null | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided.trim());
  const b = Buffer.from(expected.trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Tables Service — manages physical restaurant tables and dine-in sessions.
 *
 * QR token design:
 *   token = HMAC-SHA256(QR_TOKEN_SECRET, `${table_id}:${qr_token_version}`)
 *   → Bumping qr_token_version invalidates all existing tokens instantly.
 *   → Tokens are stateless; no DB lookup needed to verify structure.
 *
 * NEEDS_HUMAN_REVIEW: QR token validation (timing-safe compare), session open idempotency
 * Reference: ARCH §5, AGENTS §2 rule 8
 */
@Injectable()
export class TablesService {
  private static readonly UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  private readonly qrSecret: Buffer;
  private readonly appBaseUrl: string;

  constructor(
    @Optional() private readonly tokenService?: TokenService,
    @Optional() private readonly entitlementsService?: EntitlementsService,
  ) {
    const cfg = getConfig();
    this.qrSecret = Buffer.from(cfg.QR_TOKEN_SECRET, 'utf8');
    this.appBaseUrl = process.env['APP_BASE_URL'] ?? 'http://localhost:3003';
  }

  resolveCallerIdentityFromHeaders(
    cookieHeader?: string,
    authHeader?: string,
  ): {
    callerTempCustomerId?: string;
    callerCustomerId?: string;
    callerSessionId?: string;
    callerOrgId?: string;
  } {
    const cookies = parseCookies(cookieHeader);
    const rawTempCookie = cookies['df_temp_cust'];
    const tempDecoded = rawTempCookie
      ? this.tokenService?.verifyTempCustomerToken?.(rawTempCookie)
      : null;

    let callerCustomerId: string | undefined;
    let callerSessionId: string | undefined;
    let callerOrgId: string | undefined = tempDecoded?.org;
    let tokenTempCustomerId: string | undefined;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const accessDecoded = this.tokenService?.verifyAccessToken?.(authHeader.slice(7).trim());
      if (accessDecoded?.type === 'customer_access') {
        callerCustomerId = accessDecoded.sub;
        callerOrgId = accessDecoded.org;
      } else if (accessDecoded?.type === 'guest_session') {
        callerSessionId = accessDecoded.sessionId;
        callerOrgId = accessDecoded.org;
        callerCustomerId = accessDecoded.customerId;
        tokenTempCustomerId = accessDecoded.tempCustomerId;
      }
    }

    return {
      callerTempCustomerId: tempDecoded?.sub ?? tokenTempCustomerId,
      callerCustomerId,
      callerSessionId,
      callerOrgId,
    };
  }

  // ─── CRUD ────────────────────────────────────────────────────────────────────

  async listTables(orgId: string, outletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      const params: unknown[] = [orgId];
      let query = `
        SELECT id, org_id, outlet_id, table_number, capacity, section,
               qr_token_version, floor_state, state_changed_at,
               active_session_id, merged_into_table_id,
               is_active, created_at, updated_at
        FROM tables
        WHERE org_id = $1 AND is_active = true
      `;
      if (outletId) {
        params.push(outletId);
        query += ` AND outlet_id = $${params.length}`;
      }
      query += ' ORDER BY outlet_id, table_number';
      const { rows } = await db.query(query, params);
      return rows;
    });
  }

  async getTable(orgId: string, tableId: string, staffOutletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      return this.getTableInTx(orgId, tableId, db, staffOutletId);
    });
  }

  private async getTableInTx(
    orgId: string,
    tableId: string,
    db: PoolClient,
    staffOutletId?: string,
  ): Promise<Record<string, unknown>> {
    const { rows } = await db.query(
      `SELECT id, org_id, outlet_id, table_number, capacity, section,
              qr_token_version, floor_state, state_changed_at,
              active_session_id, merged_into_table_id,
              is_active, created_at, updated_at
       FROM tables WHERE id = $1 AND org_id = $2`,
      [tableId, orgId],
    );
    if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Table not found.', 404);
    assertStaffOutletAccess(staffOutletId, rows[0]['outlet_id'] as string | undefined);
    return rows[0] as Record<string, unknown>;
  }

  async createTable(orgId: string, dto: CreateTableInput) {
    return withTenantContextRaw(orgId, async (db) => {
      if (this.entitlementsService) {
        const { rows: cntRows } = await db.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM tables
           WHERE org_id = $1 AND outlet_id = $2 AND is_active = TRUE`,
          [orgId, dto.outlet_id],
        );
        await this.entitlementsService.assertQuotaAvailable(
          orgId,
          'tables',
          Number(cntRows[0]?.cnt ?? 0),
          db,
        );
      }
      const normalizedSection = dto.section?.trim() || null;
      if (normalizedSection) {
        await this.ensureDiningSectionExistsInTx(orgId, dto.outlet_id, normalizedSection, db);
      }
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO tables (org_id, outlet_id, table_number, capacity, section)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [orgId, dto.outlet_id, dto.table_number, dto.capacity, normalizedSection],
      );
      return this.getTableInTx(orgId, rows[0]!.id, db);
    });
  }

  async updateTable(orgId: string, tableId: string, dto: UpdateTableInput, staffOutletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      const existing = await this.getTableInTx(orgId, tableId, db, staffOutletId);
      const setClauses: string[] = [];
      const params: unknown[] = [orgId, tableId];
      if (dto.table_number !== undefined) { params.push(dto.table_number); setClauses.push(`table_number = $${params.length}`); }
      if (dto.capacity !== undefined)     { params.push(dto.capacity);     setClauses.push(`capacity = $${params.length}`); }
      if (dto.section !== undefined) {
        const normalizedSection = dto.section.trim() || null;
        if (normalizedSection && existing['outlet_id']) {
          await this.ensureDiningSectionExistsInTx(orgId, String(existing['outlet_id']), normalizedSection, db);
        }
        params.push(normalizedSection);
        setClauses.push(`section = $${params.length}`);
      }
      if (setClauses.length === 0) return this.getTableInTx(orgId, tableId, db, staffOutletId);

      setClauses.push(`updated_at = now()`);
      const { rowCount } = await db.query(
        `UPDATE tables SET ${setClauses.join(', ')} WHERE org_id = $1 AND id = $2`,
        params,
      );
      if (!rowCount) throw domainError(ErrorCode.NOT_FOUND, 'Table not found.', 404);
      return this.getTableInTx(orgId, tableId, db, staffOutletId);
    });
  }

  async deleteTable(orgId: string, tableId: string, staffOutletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      await this.getTableInTx(orgId, tableId, db, staffOutletId);
      const { rowCount } = await db.query(
        `UPDATE tables SET is_active = false, updated_at = now()
         WHERE org_id = $1 AND id = $2`,
        [orgId, tableId],
      );
      if (!rowCount) throw domainError(ErrorCode.NOT_FOUND, 'Table not found.', 404);
    });
  }

  // ─── Dining Sections CRUD ────────────────────────────────────────────────────

  private async ensureDiningSectionExistsInTx(
    orgId: string,
    outletId: string,
    name: string,
    db: PoolClient,
  ): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) return;
    await db.query(
      `INSERT INTO dining_sections (org_id, outlet_id, name, sort_order)
       VALUES ($1, $2, $3, 0)
       ON CONFLICT (outlet_id, lower(btrim(name))) WHERE is_active = true DO NOTHING`,
      [orgId, outletId, trimmed],
    );
  }

  async listDiningSections(orgId: string, outletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      const params: unknown[] = [orgId];
      let query = `
        SELECT ds.id, ds.org_id, ds.outlet_id, ds.name, ds.sort_order, ds.is_active,
               ds.created_at, ds.updated_at,
               (
                 SELECT COUNT(*)::int
                 FROM tables t
                 WHERE t.org_id = ds.org_id
                   AND t.outlet_id = ds.outlet_id
                   AND t.is_active = true
                   AND lower(btrim(COALESCE(t.section, ''))) = lower(btrim(ds.name))
               ) AS table_count
        FROM dining_sections ds
        WHERE ds.org_id = $1 AND ds.is_active = true
      `;
      if (outletId) {
        params.push(outletId);
        query += ` AND ds.outlet_id = $${params.length}`;
      }
      query += ' ORDER BY ds.sort_order ASC, ds.name ASC';
      const { rows } = await db.query(query, params);
      return rows;
    });
  }

  async createDiningSection(orgId: string, dto: CreateDiningSectionInput) {
    return withTenantContextRaw(orgId, async (db) => {
      const trimmedName = dto.name.trim();
      const dup = await db.query<{ id: string }>(
        `SELECT id FROM dining_sections
         WHERE org_id = $1 AND outlet_id = $2 AND is_active = true AND lower(btrim(name)) = lower($3)
         LIMIT 1`,
        [orgId, dto.outlet_id, trimmedName],
      );
      if (dup.rows[0]) {
        throw domainError(ErrorCode.CONFLICT, `Dining section "${trimmedName}" already exists for this outlet.`, 409);
      }

      const { rows } = await db.query(
        `INSERT INTO dining_sections (org_id, outlet_id, name, sort_order)
         VALUES ($1, $2, $3, $4)
         RETURNING id, org_id, outlet_id, name, sort_order, is_active, created_at, updated_at, 0::int AS table_count`,
        [orgId, dto.outlet_id, trimmedName, dto.sort_order ?? 0],
      );
      return rows[0];
    });
  }

  async updateDiningSection(
    orgId: string,
    sectionId: string,
    dto: UpdateDiningSectionInput,
    staffOutletId?: string,
  ) {
    return withTenantContextRaw(orgId, async (db) => {
      const existingRes = await db.query<{ id: string; outlet_id: string; name: string; sort_order: number }>(
        `SELECT id, outlet_id, name, sort_order
         FROM dining_sections
         WHERE id = $1 AND org_id = $2 AND is_active = true`,
        [sectionId, orgId],
      );
      const existing = existingRes.rows[0];
      if (!existing) throw domainError(ErrorCode.NOT_FOUND, 'Dining section not found.', 404);
      assertStaffOutletAccess(staffOutletId, existing.outlet_id);

      const nextName = dto.name !== undefined ? dto.name.trim() : existing.name;
      if (dto.name !== undefined && nextName.toLowerCase() !== existing.name.trim().toLowerCase()) {
        const dup = await db.query<{ id: string }>(
          `SELECT id FROM dining_sections
           WHERE org_id = $1 AND outlet_id = $2 AND is_active = true AND lower(btrim(name)) = lower($3) AND id <> $4
           LIMIT 1`,
          [orgId, existing.outlet_id, nextName, sectionId],
        );
        if (dup.rows[0]) {
          throw domainError(ErrorCode.CONFLICT, `Dining section "${nextName}" already exists for this outlet.`, 409);
        }
      }

      const setClauses: string[] = [];
      const params: unknown[] = [orgId, sectionId];
      if (dto.name !== undefined) {
        params.push(nextName);
        setClauses.push(`name = $${params.length}`);
      }
      if (dto.sort_order !== undefined) {
        params.push(dto.sort_order);
        setClauses.push(`sort_order = $${params.length}`);
      }

      if (setClauses.length > 0) {
        setClauses.push('updated_at = now()');
        await db.query(
          `UPDATE dining_sections SET ${setClauses.join(', ')} WHERE org_id = $1 AND id = $2`,
          params,
        );
      }

      // Propagate section rename to active tables assigned to this section in the same outlet
      if (dto.name !== undefined && nextName !== existing.name) {
        await db.query(
          `UPDATE tables
           SET section = $4, updated_at = now()
           WHERE org_id = $1 AND outlet_id = $2 AND is_active = true
             AND lower(btrim(COALESCE(section, ''))) = lower(btrim($3))`,
          [orgId, existing.outlet_id, existing.name, nextName],
        );
      }

      const updated = await db.query(
        `SELECT ds.id, ds.org_id, ds.outlet_id, ds.name, ds.sort_order, ds.is_active,
                ds.created_at, ds.updated_at,
                (
                  SELECT COUNT(*)::int
                  FROM tables t
                  WHERE t.org_id = ds.org_id
                    AND t.outlet_id = ds.outlet_id
                    AND t.is_active = true
                    AND lower(btrim(COALESCE(t.section, ''))) = lower(btrim(ds.name))
                ) AS table_count
         FROM dining_sections ds
         WHERE ds.org_id = $1 AND ds.id = $2`,
        [orgId, sectionId],
      );
      return updated.rows[0];
    });
  }

  async deleteDiningSection(orgId: string, sectionId: string, staffOutletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      const existingRes = await db.query<{ id: string; outlet_id: string }>(
        `SELECT id, outlet_id FROM dining_sections WHERE id = $1 AND org_id = $2 AND is_active = true`,
        [sectionId, orgId],
      );
      const existing = existingRes.rows[0];
      if (!existing) throw domainError(ErrorCode.NOT_FOUND, 'Dining section not found.', 404);
      assertStaffOutletAccess(staffOutletId, existing.outlet_id);

      await db.query(
        `UPDATE dining_sections SET is_active = false, updated_at = now()
         WHERE org_id = $1 AND id = $2`,
        [orgId, sectionId],
      );
    });
  }

  // ─── QR Tokens ───────────────────────────────────────────────────────────────

  generateQrToken(tableId: string, version: number): string {
    return crypto
      .createHmac('sha256', this.qrSecret)
      .update(`${tableId}:${version}`)
      .digest('hex');
  }

  async getTableQr(orgId: string, tableId: string, staffOutletId?: string) {
    const table = await this.getTable(orgId, tableId, staffOutletId);
    const version = table['qr_token_version'] as number;
    const token = this.generateQrToken(tableId, version);
    return {
      table_id: tableId,
      token,
      version,
      scan_url: `${this.appBaseUrl}/scan?t=${tableId}&v=${version}&sig=${token}`,
    };
  }

  async rotateQrToken(orgId: string, tableId: string, staffOutletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      await this.getTableInTx(orgId, tableId, db, staffOutletId);
      const { rows } = await db.query<{ qr_token_version: number }>(
        `UPDATE tables
         SET qr_token_version = qr_token_version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2
         RETURNING qr_token_version`,
        [orgId, tableId],
      );
      if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Table not found.', 404);
      const version = rows[0]!.qr_token_version;
      return { table_id: tableId, version, token: this.generateQrToken(tableId, version) };
    });
  }

  // ─── Sessions ────────────────────────────────────────────────────────────────

  /**
   * Open a dine-in session after customer scans QR.
   * QR token format: base64url(table_id:version:hmac_hex)
   *
   * NEEDS_HUMAN_REVIEW: timing-safe compare, cross-version token rejection
   */
  async openSession(
    dto: OpenSessionInput & { callerTempCustomerId?: string; callerCustomerId?: string },
  ) {
    const pool = getPool();
    let tableId: string | null = null;
    let version: number | null = null;
    let sig: string | null = null;

    // Check if qr_token is a base64url composite token: table_id:version:hmac_hex
    try {
      const decoded = Buffer.from(dto.qr_token, 'base64url').toString('utf8');
      const parts = decoded.split(':');
      if (parts.length === 3) {
        tableId = parts[0]!;
        version = parseInt(parts[1]!, 10);
        sig = parts[2]!;
      }
    } catch {
      // not base64url composite
    }

    if (!tableId && dto.qr_token.includes(':')) {
      const parts = dto.qr_token.split(':');
      if (parts.length === 3) {
        tableId = parts[0]!;
        version = parseInt(parts[1]!, 10);
        sig = parts[2]!;
      }
    }

    if (
      !tableId ||
      !sig ||
      version === null ||
      Number.isNaN(version) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tableId) ||
      !/^[0-9a-f]+$/i.test(sig)
    ) {
      throw domainError(
        ErrorCode.TABLE_TOKEN_INVALID,
        'Valid HMAC-signed QR token is required.',
        401,
      );
    }

    // Verify HMAC (timing-safe)
    const expected = this.generateQrToken(tableId, version);
    const expectedBuf = Buffer.from(expected, 'hex');
    const sigBuf = Buffer.from(sig, 'hex');
    const valid =
      expectedBuf.length === sigBuf.length &&
      crypto.timingSafeEqual(expectedBuf, sigBuf);
    if (!valid) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'QR token signature invalid.', 401);
    }

    // Resolve table org_id safely under dineflow_app RLS via SECURITY DEFINER helper
    const { rows } = await pool.query<{
      id: string; org_id: string; qr_token_version: number; outlet_id: string; is_active: boolean; table_number: string;
    }>(
      `SELECT id, org_id, outlet_id, qr_token_version, is_active, table_number
       FROM resolve_table_for_qr($1)`,
      [tableId],
    );
    if (!rows[0] || !rows[0].is_active) {
      throw domainError(ErrorCode.NOT_FOUND, 'Table not found.', 404);
    }
    const table = rows[0];
    if (table.qr_token_version !== version) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'QR code has been rotated. Please scan the new code.', 401);
    }

    // Open session within tenant context strictly scoped to this customer/temp-customer
    return this.openOrResumeScopedSession({
      orgId: table.org_id,
      outletId: table.outlet_id,
      tableId,
      tableNumber: table.table_number,
      qrTokenVersion: version,
      pax: dto.pax,
      callerTempCustomerId: dto.callerTempCustomerId,
      callerCustomerId: dto.callerCustomerId,
      entryMode: 'QR',
    });
  }

  private async openOrResumeScopedSession(params: {
    orgId: string;
    outletId: string;
    tableId: string;
    tableNumber: string;
    qrTokenVersion: number;
    pax: number;
    callerTempCustomerId?: string;
    callerCustomerId?: string;
    entryMode?: 'QR' | 'MANUAL';
    providedJoinCode?: string;
  }) {
    const {
      orgId,
      outletId,
      tableId,
      tableNumber,
      qrTokenVersion,
      pax,
      callerTempCustomerId,
      callerCustomerId,
      entryMode = 'QR',
      providedJoinCode,
    } = params;

    const result = await withTenantContextRaw(orgId, async (db) => {
      const hasPriorCaller = Boolean(callerCustomerId || callerTempCustomerId);
      let candidateOldTableIds: string[] = [];
      if (hasPriorCaller) {
        const preOldRes = await db.query<{ table_id: string }>(
          `SELECT DISTINCT ts.table_id
           FROM table_session_participants tsp
           JOIN table_sessions ts ON ts.id = tsp.table_session_id AND ts.org_id = tsp.org_id
           WHERE tsp.org_id = $1
             AND ts.outlet_id = $2
             AND ts.status = 'OPEN'
             AND ts.table_id <> $3::uuid
             AND tsp.status = 'ACTIVE'
             AND (
               ($4::uuid IS NOT NULL AND (tsp.customer_id = $4::uuid OR tsp.diner_key = 'customer:' || $4::text))
               OR ($5::uuid IS NOT NULL AND (tsp.temp_customer_id = $5::uuid OR tsp.diner_key = 'temp:' || $5::text))
             )`,
          [orgId, outletId, tableId, callerCustomerId ?? null, callerTempCustomerId ?? null],
        );
        candidateOldTableIds = (preOldRes?.rows ?? [])
          .map((r) => r.table_id)
          .filter((tid) => Boolean(tid && tid !== tableId));
      }

      // Lock the target table (merged parent if any) and all prior tables deterministically (ORDER BY id ASC)
      const lockTableIds = [...new Set([tableId, ...candidateOldTableIds])].sort();
      const { rows: lockedTables } = await db.query<{
        id: string;
        org_id: string;
        outlet_id: string;
        table_number: string;
        floor_state?: string | null;
        qr_token_version: number;
        active_session_id: string | null;
        merged_into_table_id: string | null;
      }>(
        candidateOldTableIds.length > 0
          ? `SELECT qr_token_version, id, org_id, outlet_id, table_number, floor_state,
                    active_session_id, merged_into_table_id
             FROM tables
             WHERE org_id = $1
               AND is_active = true
               AND (
                 id = ANY($2::uuid[])
                 OR id = (SELECT merged_into_table_id FROM tables WHERE id = $3 AND org_id = $1)
               )
             ORDER BY id ASC
             FOR UPDATE`
          : `SELECT qr_token_version, id, org_id, outlet_id, table_number, floor_state,
                    active_session_id, merged_into_table_id
             FROM tables
             WHERE org_id = $1
               AND is_active = true
               AND (
                 id = $2
                 OR id = (SELECT merged_into_table_id FROM tables WHERE id = $2 AND org_id = $1)
               )
             ORDER BY id ASC
             FOR UPDATE`,
        candidateOldTableIds.length > 0 ? [orgId, lockTableIds, tableId] : [orgId, tableId],
      );

      if (lockedTables.length === 0) {
        throw domainError(ErrorCode.NOT_FOUND, 'Table not found.', 404);
      }

      const scannedTable = lockedTables.find((t) => t.id === tableId) ?? lockedTables[0]!;
      const primaryTable = scannedTable.merged_into_table_id
        ? (lockedTables.find((t) => t.id === scannedTable.merged_into_table_id) ?? scannedTable)
        : scannedTable;
      const effectiveTableId = primaryTable.id || tableId;
      const effectiveTableNumber = primaryTable.table_number || tableNumber;
      const effectiveOutletId = primaryTable.outlet_id || outletId;
      const effectiveQrTokenVersion = primaryTable.qr_token_version ?? qrTokenVersion;

      let tempCustomerId: string | undefined;

      if (!callerCustomerId) {
        if (callerTempCustomerId) {
          const { rows: tcRows } = await db.query<{ id: string }>(
            `SELECT id FROM temp_customers
             WHERE id = $1 AND org_id = $2 AND outlet_id = $3 AND status = 'ACTIVE'`,
            [callerTempCustomerId, orgId, effectiveOutletId],
          );
          if (tcRows[0]) {
            tempCustomerId = tcRows[0].id;
            await db.query(
              `UPDATE temp_customers SET active_table_id = $1, updated_at = now()
               WHERE id = $2 AND org_id = $3`,
              [effectiveTableId, tempCustomerId, orgId],
            );
          }
        }
        if (!tempCustomerId) {
          const { rows: newTc } = await db.query<{ id: string }>(
            `INSERT INTO temp_customers (org_id, outlet_id, active_table_id, status)
             VALUES ($1, $2, $3, 'ACTIVE')
             RETURNING id`,
            [orgId, effectiveOutletId, effectiveTableId],
          );
          tempCustomerId = newTc[0]!.id;
        }

        await db.query(
          `INSERT INTO temp_customer_tables (org_id, outlet_id, temp_customer_id, table_id, status)
           VALUES ($1, $2, $3, $4, 'ACTIVE')
           ON CONFLICT (org_id, temp_customer_id, table_id)
           DO UPDATE SET status = 'ACTIVE', cleaned_at = NULL, cleaned_by = NULL, updated_at = now()`,
          [orgId, effectiveOutletId, tempCustomerId, effectiveTableId],
        );
      }

      type SessionRow = {
        id: string;
        org_id: string;
        outlet_id: string;
        table_id: string;
        status: string;
        pax: number;
        opened_at: Date | string;
        customer_id?: string | null;
        temp_customer_id?: string | null;
        join_code?: string | null;
      };

      // Shared physical table session lookup: join ANY existing OPEN session on the physical table
      const { rows: existingRows } = await db.query<SessionRow>(
        `SELECT id, org_id, outlet_id, table_id, status, pax, opened_at, customer_id, temp_customer_id, join_code
         FROM table_sessions
         WHERE table_id = $1 AND org_id = $2 AND status = 'OPEN'
         ORDER BY (id = $3::uuid) DESC NULLS LAST, opened_at DESC
         LIMIT 1
         FOR UPDATE`,
        [effectiveTableId, orgId, primaryTable.active_session_id ?? null],
      );
      let sessionRow = existingRows[0];
      let createdNewSession = false;

      if (sessionRow && entryMode === 'MANUAL') {
        // Multi-device manual join: allow diners entering an occupied table
        // number to join the shared table session seamlessly without a PIN gate,
        // while keeping every diner strictly isolated by customer/temp scope.
      }

      if (!sessionRow) {
        const generatedJoinCode = generateJoinCode();
        const { rows } = await db.query<SessionRow>(
          `INSERT INTO table_sessions (org_id, outlet_id, table_id, customer_id, temp_customer_id, qr_token_version, pax, join_code)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id, org_id, outlet_id, table_id, status, pax, opened_at, customer_id, temp_customer_id, join_code`,
          [
            orgId,
            effectiveOutletId,
            effectiveTableId,
            callerCustomerId ?? null,
            tempCustomerId ?? null,
            effectiveQrTokenVersion,
            pax,
            generatedJoinCode,
          ],
        );
        sessionRow = {
          ...rows[0]!,
          join_code: rows[0]?.join_code ?? generatedJoinCode,
        };
        createdNewSession = true;
      } else if (!sessionRow.join_code) {
        const backfilledCode = generateJoinCode();
        await db.query(
          `UPDATE table_sessions SET join_code = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
          [backfilledCode, sessionRow.id, orgId],
        );
        sessionRow = { ...sessionRow, join_code: backfilledCode };
      }

      let explicitCustomerLabel: string | null = null;
      if (callerCustomerId) {
        const { rows: custRows } = await db.query<{ display_name: string | null }>(
          `SELECT display_name FROM customers WHERE id = $1 AND org_id = $2`,
          [callerCustomerId, orgId],
        );
        explicitCustomerLabel = custRows[0]?.display_name?.trim() || null;
      }

      const participant = await upsertSessionParticipantInTx(db, {
        orgId,
        outletId: effectiveOutletId,
        sessionId: sessionRow.id,
        customerId: callerCustomerId ?? null,
        tempCustomerId: tempCustomerId ?? callerTempCustomerId ?? null,
        explicitLabel: explicitCustomerLabel,
        lockSession: false, // table + session row already locked FOR UPDATE above
      });

      const activeDeviceCount = await countActiveSessionDevicesInTx(db, orgId, sessionRow.id);

      const targetFloorState = await this.markTableOccupiedInTx(
        db,
        orgId,
        effectiveTableId,
        effectiveOutletId,
        effectiveTableNumber,
        sessionRow.id,
        true,
        activeDeviceCount,
      );

      // Atomically leave any prior OPEN tables where this caller was ACTIVE so switching tables
      // never leaves phantom device counts or abandoned OCCUPIED tables behind.
      const switchTempId = tempCustomerId ?? callerTempCustomerId ?? null;
      const switchCustId = callerCustomerId ?? null;
      const orderedOtherTables: Array<{
        id: string;
        tableId: string;
        table_number: string;
        tableNumber: string;
        sessionId: string;
        floorState: string;
      }> = [];

      if (hasPriorCaller && (switchCustId || switchTempId)) {
        const priorActiveRes = await db.query<{
          participant_id: string;
          old_session_id: string;
          old_table_id: string;
          old_table_number: string;
          old_floor_state: string | null;
          old_merged_into_table_id: string | null;
        }>(
          `SELECT tsp.id AS participant_id,
                  tsp.table_session_id AS old_session_id,
                  ts.table_id AS old_table_id,
                  t.table_number AS old_table_number,
                  t.floor_state AS old_floor_state,
                  t.merged_into_table_id AS old_merged_into_table_id
           FROM table_session_participants tsp
           JOIN table_sessions ts ON ts.id = tsp.table_session_id AND ts.org_id = tsp.org_id
           JOIN tables t ON t.id = ts.table_id AND t.org_id = ts.org_id
           WHERE tsp.org_id = $1
             AND ts.outlet_id = $2
             AND ts.status = 'OPEN'
             AND ts.id <> $3::uuid
             AND tsp.status = 'ACTIVE'
             AND (
               ($4::uuid IS NOT NULL AND (tsp.customer_id = $4::uuid OR tsp.diner_key = 'customer:' || $4::text))
               OR ($5::uuid IS NOT NULL AND (tsp.temp_customer_id = $5::uuid OR tsp.diner_key = 'temp:' || $5::text))
             )
           ORDER BY t.id ASC
           FOR UPDATE OF tsp, ts`,
          [orgId, effectiveOutletId, sessionRow.id, switchCustId, switchTempId],
        );

        const priorRows = priorActiveRes?.rows ?? [];
        const alreadyLockedIds = new Set(lockedTables.map((lt) => lt.id));
        const unlockedPriorTableIds = [
          ...new Set(
            priorRows
              .map((r) => r.old_table_id)
              .filter((tid) => Boolean(tid && !alreadyLockedIds.has(tid))),
          ),
        ].sort();
        if (unlockedPriorTableIds.length > 0) {
          await db.query(
            `SELECT id FROM tables WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
            [orgId, unlockedPriorTableIds],
          );
        }

        const seenOldSessionIds = new Set<string>();
        for (const prior of priorRows) {
          if (seenOldSessionIds.has(prior.old_session_id)) continue;
          seenOldSessionIds.add(prior.old_session_id);

          await db.query(
            `UPDATE table_session_participants
             SET status = 'CLEARED', cleared_at = now(), updated_at = now()
             WHERE org_id = $1
               AND table_session_id = $2
               AND status = 'ACTIVE'
               AND (
                 ($3::uuid IS NOT NULL AND (customer_id = $3::uuid OR diner_key = 'customer:' || $3::text))
                 OR ($4::uuid IS NOT NULL AND (temp_customer_id = $4::uuid OR diner_key = 'temp:' || $4::text))
               )`,
            [orgId, prior.old_session_id, switchCustId, switchTempId],
          );

          const remainingOrdersRes = await db.query<{ cnt: number | string }>(
            `SELECT COUNT(*)::int AS cnt
             FROM orders
             WHERE org_id = $1
               AND session_id = $2
               AND status NOT IN ('CANCELLED', 'PAYMENT_EXPIRED')`,
            [orgId, prior.old_session_id],
          );
          const remainingOrders = Number(remainingOrdersRes?.rows?.[0]?.cnt ?? 0);

          if (switchTempId) {
            const callerOrdRes = await db.query<{ cnt: number | string }>(
              `SELECT COUNT(*)::int AS cnt
               FROM orders
               WHERE org_id = $1
                 AND session_id = $2
                 AND status NOT IN ('CANCELLED', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED')
                 AND (
                   ($3::uuid IS NOT NULL AND customer_id = $3::uuid)
                   OR ($4::uuid IS NOT NULL AND temp_customer_id = $4::uuid)
                 )`,
              [orgId, prior.old_session_id, switchCustId, switchTempId],
            );
            if (Number(callerOrdRes?.rows?.[0]?.cnt ?? 0) === 0) {
              await db.query(
                `UPDATE temp_customer_tables
                 SET status = 'CLEANED', cleaned_at = now(), updated_at = now()
                 WHERE org_id = $1
                   AND temp_customer_id = $2
                   AND table_id = $3
                   AND status = 'ACTIVE'`,
                [orgId, switchTempId, prior.old_table_id],
              );
            }
          }

          const remainingDevices = await countActiveSessionDevicesInTx(db, orgId, prior.old_session_id);

          if (
            remainingDevices === 0 &&
            remainingOrders === 0 &&
            !prior.old_merged_into_table_id
          ) {
            await db.query(
              `UPDATE table_sessions
               SET status = 'CLOSED', closed_at = now(), updated_at = now()
               WHERE id = $1 AND org_id = $2 AND status = 'OPEN'`,
              [prior.old_session_id, orgId],
            );
            await db.query(
              `UPDATE tables
               SET floor_state = 'AVAILABLE',
                   active_session_id = NULL,
                   state_changed_at = now(),
                   updated_at = now()
               WHERE id = $1 AND org_id = $2`,
              [prior.old_table_id, orgId],
            );
            await db.query(
              `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
               VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
              [
                orgId,
                prior.old_table_id,
                JSON.stringify({
                  outlet_id: effectiveOutletId,
                  outletId: effectiveOutletId,
                  table_id: prior.old_table_id,
                  tableId: prior.old_table_id,
                  table_number: prior.old_table_number || null,
                  tableNumber: prior.old_table_number || null,
                  floor_state: TableFloorState.AVAILABLE,
                  floorState: TableFloorState.AVAILABLE,
                  session_id: null,
                  activeSessionId: null,
                  active_device_count: 0,
                  activeDeviceCount: 0,
                }),
              ],
            );
          } else {
            const keptFloorState = prior.old_floor_state || TableFloorState.OCCUPIED;
            await db.query(
              `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
               VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
              [
                orgId,
                prior.old_table_id,
                JSON.stringify({
                  outlet_id: effectiveOutletId,
                  outletId: effectiveOutletId,
                  table_id: prior.old_table_id,
                  tableId: prior.old_table_id,
                  table_number: prior.old_table_number || null,
                  tableNumber: prior.old_table_number || null,
                  floor_state: keptFloorState,
                  floorState: keptFloorState,
                  session_id: prior.old_session_id,
                  activeSessionId: prior.old_session_id,
                  active_device_count: remainingDevices,
                  activeDeviceCount: remainingDevices,
                }),
              ],
            );
          }
        }

        // Also return any OTHER OPEN tables where this caller actually has non-cancelled placed orders
        const otherOrderedRes = await db.query<{
          session_id: string;
          table_id: string;
          table_number: string;
          floor_state: string | null;
        }>(
          `SELECT DISTINCT ON (t.id)
                  ts.id AS session_id,
                  t.id AS table_id,
                  t.table_number,
                  t.floor_state
           FROM table_sessions ts
           JOIN tables t ON t.id = ts.table_id AND t.org_id = ts.org_id AND t.is_active = true
           WHERE ts.org_id = $1
             AND ts.outlet_id = $2
             AND ts.status = 'OPEN'
             AND ts.id <> $3::uuid
             AND EXISTS (
               SELECT 1 FROM orders o
               WHERE o.org_id = ts.org_id
                 AND o.session_id = ts.id
                 AND o.status NOT IN ('CANCELLED', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED')
                 AND (
                   ($4::uuid IS NOT NULL AND o.customer_id = $4::uuid)
                   OR ($5::uuid IS NOT NULL AND o.temp_customer_id = $5::uuid)
                 )
             )
           ORDER BY t.id ASC, ts.opened_at DESC`,
          [orgId, effectiveOutletId, sessionRow.id, switchCustId, switchTempId],
        );
        for (const r of otherOrderedRes?.rows ?? []) {
          orderedOtherTables.push({
            id: r.table_id,
            tableId: r.table_id,
            table_number: r.table_number,
            tableNumber: r.table_number,
            sessionId: r.session_id,
            floorState: r.floor_state ?? TableFloorState.OCCUPIED,
          });
        }
      }

      const activeTables = [
        {
          id: effectiveTableId,
          tableId: effectiveTableId,
          table_number: effectiveTableNumber,
          tableNumber: effectiveTableNumber,
          sessionId: sessionRow.id,
          floorState: targetFloorState,
        },
        ...orderedOtherTables,
      ];

      return {
        session: {
          ...sessionRow,
          table_number: effectiveTableNumber,
          floorState: targetFloorState,
          activeDeviceCount,
          activeTables,
          joinCode: sessionRow.join_code ?? null,
          join_code: sessionRow.join_code ?? null,
          ...(participant
            ? { guestNumber: participant.guestNumber, dinerLabel: participant.displayLabel }
            : {}),
        },
        tempCustomerId,
      };
    });

    const guestSessionToken = this.tokenService?.signGuestSessionToken({
      sub: result.session.id,
      org: result.session.org_id,
      outlet: result.session.outlet_id,
      table: result.session.table_id,
      sessionId: result.session.id,
      customerId: callerCustomerId ?? undefined,
      tempCustomerId: result.tempCustomerId,
      type: 'guest_session',
    });

    const tempCustomerToken = result.tempCustomerId
      ? this.tokenService?.signTempCustomerToken?.({
          sub: result.tempCustomerId,
          org: result.session.org_id,
          outlet: result.session.outlet_id,
        })
      : undefined;

    return {
      ...result.session,
      ...(result.tempCustomerId ? { tempCustomerId: result.tempCustomerId } : {}),
      ...(guestSessionToken ? { guestSessionToken } : {}),
      ...(tempCustomerToken ? { tempCustomerToken } : {}),
    };
  }

  /**
   * Public directory of active tables for an active outlet (table number live matching).
   * Resolves outlet via explicit outletId -> slug -> host subdomain -> DEFAULT_PUBLIC_OUTLET_ID
   * -> pilot slug in non-production environments. Returns zero PII or session state.
   */
  private extractSlugFromHost(host?: string): string | undefined {
    if (!host) return undefined;
    const hostname = host.split(':')[0]?.trim().toLowerCase() ?? '';
    if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1' || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
      return undefined;
    }
    const parts = hostname.split('.');
    if (parts.length === 2 && parts[1] === 'localhost' && parts[0]) {
      return parts[0];
    }
    if (parts.length >= 3 && parts[0] && !['www', 'api', 'app', 'customer'].includes(parts[0])) {
      return parts[0];
    }
    return undefined;
  }

  async listPublicOutletTables(
    outletId?: string,
    opts?: { slug?: string; host?: string },
  ) {
    const pool = getPool();
    let resolvedOutletId = outletId;
    let orgId: string | null = null;

    if (!resolvedOutletId) {
      const cfg = getConfig();
      const candidateSlug = opts?.slug || this.extractSlugFromHost(opts?.host);
      if (candidateSlug) {
        const { rows: slugRows } = await pool.query<{ outlet_id: string; org_id: string }>(
          `SELECT outlet_id, org_id FROM resolve_public_outlet_by_slug($1)`,
          [candidateSlug],
        );
        if (slugRows[0]) {
          resolvedOutletId = slugRows[0].outlet_id;
          orgId = slugRows[0].org_id;
        }
      } else if (cfg.DEFAULT_PUBLIC_OUTLET_ID) {
        resolvedOutletId = cfg.DEFAULT_PUBLIC_OUTLET_ID;
      } else if (cfg.NODE_ENV !== 'production') {
        const { rows: pilotRows } = await pool.query<{ outlet_id: string; org_id: string }>(
          `SELECT outlet_id, org_id FROM resolve_public_outlet_by_slug($1)`,
          ['royal-spice-bistro'],
        );
        if (pilotRows[0]) {
          resolvedOutletId = pilotRows[0].outlet_id;
          orgId = pilotRows[0].org_id;
        }
      }
    }

    if (!resolvedOutletId) {
      throw domainError(ErrorCode.OUTLET_NOT_FOUND, 'Outlet not found or inactive.', 404);
    }

    if (!orgId) {
      const { rows: orgRows } = await pool.query<{ resolve_outlet_org: string | null }>(
        `SELECT resolve_outlet_org($1) AS resolve_outlet_org`,
        [resolvedOutletId],
      );
      orgId = orgRows[0]?.resolve_outlet_org ?? null;
    }

    // In non-production, if the provided outlet ID doesn't exist in the database (e.g. stale dev ID or reseeded DB),
    // gracefully fall back to the pilot restaurant instead of throwing 404
    if (!orgId) {
      const cfg = getConfig();
      if (cfg.NODE_ENV !== 'production') {
        const { rows: pilotRows } = await pool.query<{ outlet_id: string; org_id: string }>(
          `SELECT outlet_id, org_id FROM resolve_public_outlet_by_slug($1)`,
          ['royal-spice-bistro'],
        );
        if (pilotRows[0]) {
          resolvedOutletId = pilotRows[0].outlet_id;
          orgId = pilotRows[0].org_id;
        }
      }
    }

    if (!orgId) {
      throw domainError(ErrorCode.OUTLET_NOT_FOUND, 'Outlet not found or inactive.', 404);
    }

    const { rows } = await pool.query<{
      id: string;
      org_id: string;
      outlet_id: string;
      table_number: string;
      section: string | null;
      capacity: number;
    }>(
      `SELECT id, org_id, outlet_id, table_number, section, capacity
       FROM list_public_outlet_tables($1)`,
      [resolvedOutletId],
    );

    return {
      org_id: orgId,
      outlet_id: resolvedOutletId,
      tables: rows.map((r) => ({
        id: r.id,
        table_number: r.table_number,
        numeric_number: normalizeTableNumberDigits(r.table_number),
        section: r.section,
        capacity: r.capacity,
      })),
    };
  }

  /**
   * Open or join a table session via manual numeric entry (when customer opened link
   * without an NFC/QR tag; matched against active hotel tables).
   * Currently targeted for PAY_FIRST ordering; tagged with authMode='MANUAL' for future PAY_LATER risk rules.
   */
  async openManualSession(
    dto: OpenManualSessionInput & { callerTempCustomerId?: string; callerCustomerId?: string },
    host?: string,
  ) {
    const directory = await this.listPublicOutletTables(dto.outlet_id, {
      slug: dto.slug,
      host,
    });
    const wantedDigits = normalizeTableNumberDigits(dto.table_number);
    const wantedUpper = dto.table_number.trim().toUpperCase();

    const matched = directory.tables.find(
      (t) =>
        t.table_number.toUpperCase() === wantedUpper ||
        t.numeric_number === wantedDigits,
    );
    if (!matched) {
      throw domainError(ErrorCode.NOT_FOUND, 'Wrong table number for this hotel.', 404);
    }

    const tokenVersion = await withTenantContextRaw(directory.org_id, async (db) => {
      const { rows: tRows } = await db.query<{ qr_token_version: number }>(
        `SELECT qr_token_version FROM tables WHERE id = $1 AND org_id = $2`,
        [matched.id, directory.org_id],
      );
      return tRows[0]?.qr_token_version ?? 1;
    });

    const result = await this.openOrResumeScopedSession({
      orgId: directory.org_id,
      outletId: directory.outlet_id,
      tableId: matched.id,
      tableNumber: matched.table_number,
      qrTokenVersion: tokenVersion,
      pax: dto.pax,
      callerTempCustomerId: dto.callerTempCustomerId,
      callerCustomerId: dto.callerCustomerId,
      entryMode: 'MANUAL',
      providedJoinCode: dto.join_code ?? dto.joinCode,
    });

    return {
      ...result,
      verification_mode: 'MANUAL',
    };
  }

  /**
   * Restore an active temporary guest session from HttpOnly cookie across page reloads,
   * PhonePe redirects, or cross-tab navigation. Returns { active: false, dissolved: true }
   * once Captain cleans all tables associated with this temporary customer.
   */
  async getCurrentGuestSession(tempCustomerCookie?: string) {
    if (!tempCustomerCookie) {
      return { active: false, dissolved: false };
    }
    const decoded = this.tokenService?.verifyTempCustomerToken?.(tempCustomerCookie);
    if (!decoded) {
      return { active: false, dissolved: false };
    }

    const pool = getPool();
    const { rows: activeRows } = await pool.query<{
      id: string;
      org_id: string;
      outlet_id: string;
      active_table_id: string | null;
      table_number: string | null;
    }>(`SELECT id, org_id, outlet_id, active_table_id, table_number FROM resolve_active_temp_customer($1)`, [
      decoded.sub,
    ]);
    const tc = activeRows[0];
    if (!tc) {
      return { active: false, dissolved: true };
    }

    return withTenantContextRaw(tc.org_id, async (db) => {
      const { rows: linkedTables } = await db.query<{ id: string; table_number: string }>(
        `SELECT t.id, t.table_number
         FROM temp_customer_tables tct
         JOIN tables t ON t.id = tct.table_id AND t.org_id = tct.org_id
         WHERE tct.org_id = $1 AND tct.temp_customer_id = $2 AND tct.status = 'ACTIVE'
         ORDER BY tct.created_at ASC`,
        [tc.org_id, tc.id],
      );

      let targetTableId = tc.active_table_id || linkedTables[0]?.id || null;
      let targetTableNumber = tc.table_number || linkedTables[0]?.table_number || null;

      // If current active table was cleaned while customer still has another uncleaned table,
      // automatically switch their active table pointer to the remaining open table.
      if (linkedTables.length > 0 && targetTableId && !linkedTables.some((lt) => lt.id === targetTableId)) {
        const fallback = linkedTables[0]!;
        targetTableId = fallback.id;
        targetTableNumber = fallback.table_number;
        await db.query(
          `UPDATE temp_customers SET active_table_id = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
          [targetTableId, tc.id, tc.org_id],
        );
      }

      const { rows: openSess } = await db.query<{
        id: string;
        table_id: string;
        table_number: string;
        join_code?: string | null;
      }>(
        targetTableId
          ? `SELECT ts.id, ts.table_id, t.table_number, ts.join_code
             FROM table_sessions ts
             JOIN tables t ON t.id = ts.table_id AND t.org_id = ts.org_id
             WHERE ts.org_id = $1
               AND ts.status = 'OPEN'
               AND ts.table_id = COALESCE(
                 (SELECT merged_into_table_id FROM tables WHERE id = $2 AND org_id = $1),
                 $2
               )
             ORDER BY ts.opened_at DESC
             LIMIT 1`
          : `SELECT ts.id, ts.table_id, t.table_number, ts.join_code
             FROM table_sessions ts
             JOIN tables t ON t.id = ts.table_id AND t.org_id = ts.org_id
             WHERE ts.org_id = $1
               AND ts.status = 'OPEN'
               AND (
                 ts.temp_customer_id = $2
                 OR EXISTS (
                   SELECT 1 FROM table_session_participants tsp
                   WHERE tsp.table_session_id = ts.id
                     AND tsp.org_id = ts.org_id
                     AND tsp.diner_key = 'temp:' || $2
                 )
               )
             ORDER BY ts.opened_at DESC
             LIMIT 1`,
        targetTableId ? [tc.org_id, targetTableId] : [tc.org_id, tc.id],
      );

      let sessionId = openSess[0]?.id ?? '';
      let sessionJoinCode = openSess[0]?.join_code ?? null;
      if (openSess[0]) {
        targetTableId = openSess[0].table_id;
        targetTableNumber = openSess[0].table_number;
      }
      if (!sessionId && targetTableId) {
        const { rows: tRows } = await db.query<{
          id: string;
          qr_token_version: number;
          table_number?: string;
          merged_into_table_id?: string | null;
        }>(
          `SELECT id, qr_token_version, table_number, merged_into_table_id
           FROM tables
           WHERE id = COALESCE((SELECT merged_into_table_id FROM tables WHERE id = $1 AND org_id = $2), $1)
             AND org_id = $2
           FOR UPDATE`,
          [targetTableId, tc.org_id],
        );
        const resolvedTblId = tRows[0]?.id ?? targetTableId;
        targetTableId = resolvedTblId;
        if (tRows[0]?.table_number) {
          targetTableNumber = tRows[0].table_number;
        }
        const { rows: recheckOpen } = await db.query<{ id: string; join_code?: string | null }>(
          `SELECT id, join_code FROM table_sessions WHERE table_id = $1 AND org_id = $2 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1`,
          [resolvedTblId, tc.org_id],
        );
        if (recheckOpen[0]) {
          sessionId = recheckOpen[0].id;
          sessionJoinCode = recheckOpen[0].join_code ?? sessionJoinCode;
        } else {
          sessionJoinCode = generateJoinCode();
          const { rows: createdSess } = await db.query<{ id: string }>(
            `INSERT INTO table_sessions (org_id, outlet_id, table_id, temp_customer_id, qr_token_version, pax, join_code)
             VALUES ($1, $2, $3, $4, $5, 2, $6)
             RETURNING id`,
            [tc.org_id, tc.outlet_id, resolvedTblId, tc.id, tRows[0]?.qr_token_version ?? 1, sessionJoinCode],
          );
          sessionId = createdSess[0]!.id;
          await this.markTableOccupiedInTx(
            db,
            tc.org_id,
            resolvedTblId,
            tc.outlet_id,
            tRows[0]?.table_number ?? '',
            sessionId,
            true,
          );
        }
      }

      const participant = sessionId
        ? await upsertSessionParticipantInTx(db, {
            orgId: tc.org_id,
            outletId: tc.outlet_id,
            sessionId,
            tempCustomerId: tc.id,
            lockSession: true,
          })
        : null;

      const guestSessionToken = sessionId
        ? this.tokenService?.signGuestSessionToken({
            sub: sessionId,
            org: tc.org_id,
            outlet: tc.outlet_id,
            table: targetTableId ?? '',
            sessionId,
            tempCustomerId: tc.id,
            type: 'guest_session',
          })
        : undefined;

      return {
        active: true,
        dissolved: false,
        tempCustomerId: tc.id,
        orgId: tc.org_id,
        outletId: tc.outlet_id,
        tableId: targetTableId ?? '',
        tableNumber: targetTableNumber ?? '',
        sessionId,
        joinCode: sessionJoinCode,
        join_code: sessionJoinCode,
        activeTables: linkedTables,
        ...(participant
          ? { guestNumber: participant.guestNumber, dinerLabel: participant.displayLabel }
          : {}),
        ...(guestSessionToken ? { guestSessionToken } : {}),
      };
    });
  }

  /**
   * Authoritative persistent session resume across browser refresh and full tab close.
   * Supports BOTH authenticated customer JWTs and persistent HttpOnly `df_temp_cust` cookies,
   * preserving strict per-device / per-customer privacy across shared tables.
   */
  async resumeCustomerSession(
    caller: {
      callerTempCustomerId?: string;
      callerCustomerId?: string;
      callerSessionId?: string;
      callerOrgId?: string;
    },
    orgIdHint?: string,
  ) {
    const custId = caller.callerCustomerId ?? null;
    const tempId = caller.callerTempCustomerId ?? null;
    if (!custId && !tempId) {
      return {
        active: false,
        reason: 'NO_IDENTITY' as const,
        dissolved: false,
        activeTables: [],
        orders: [],
      };
    }

    let orgId = caller.callerOrgId || (orgIdHint && TablesService.UUID_RE.test(orgIdHint) ? orgIdHint : undefined);
    let resolvedTcActive: { id: string; org_id: string; outlet_id: string; active_table_id: string | null } | null = null;

    if (tempId) {
      const pool = getPool();
      const tcRes = await pool.query<{
        id: string;
        org_id: string;
        outlet_id: string;
        active_table_id: string | null;
      }>(`SELECT id, org_id, outlet_id, active_table_id FROM resolve_active_temp_customer($1)`, [tempId]);
      resolvedTcActive = tcRes?.rows?.[0] ?? null;
      if (resolvedTcActive?.org_id) {
        orgId = resolvedTcActive.org_id;
      } else if (!custId) {
        return {
          active: false,
          reason: 'ALL_TABLES_CLEANED' as const,
          dissolved: true,
          activeTables: [],
          orders: [],
        };
      }
    }

    if (!orgId) {
      return {
        active: false,
        reason: 'ALL_TABLES_CLEANED' as const,
        dissolved: true,
        activeTables: [],
        orders: [],
      };
    }

    return withTenantContextRaw(orgId, async (db) => {
      let activeTempId = tempId;
      if (tempId && !resolvedTcActive) {
        const tcRowRes = await db.query<{ status: string }>(
          `SELECT status FROM temp_customers WHERE id = $1 AND org_id = $2`,
          [tempId, orgId],
        );
        if (tcRowRes?.rows?.[0] && tcRowRes.rows[0].status !== 'ACTIVE') {
          activeTempId = null;
          if (!custId) {
            return {
              active: false,
              reason: 'ALL_TABLES_CLEANED' as const,
              dissolved: true,
              activeTables: [],
              orders: [],
            };
          }
        }
      }

      if (custId || activeTempId) {
        await db.query(
          `UPDATE table_session_participants
           SET last_seen_at = now(), updated_at = now()
           WHERE org_id = $1
             AND status = 'ACTIVE'
             AND (
               ($2::uuid IS NOT NULL AND (customer_id = $2::uuid OR diner_key = 'customer:' || $2::text))
               OR ($3::uuid IS NOT NULL AND (temp_customer_id = $3::uuid OR diner_key = 'temp:' || $3::text))
             )`,
          [orgId, custId, activeTempId],
        );
      }

      const custKey = custId ? `customer:${custId}` : '';
      const tempKey = activeTempId ? `temp:${activeTempId}` : '';

      const { rows: openRows } = await db.query<{
        session_id: string;
        join_code?: string | null;
        outlet_id: string;
        table_id: string;
        table_number: string;
        floor_state: string | null;
        table_sharing_mode: string | null;
        opened_at: Date | string;
        guest_number: number | null;
        diner_label: string | null;
        is_primary_hint: number;
        is_active_participant: number;
        participant_last_seen_at: Date | string | null;
      }>(
        `SELECT DISTINCT ON (t.id)
           ts.id AS session_id,
           ts.join_code,
           ts.outlet_id,
           t.id AS table_id,
           t.table_number,
           t.floor_state,
           ou.table_sharing_mode,
           ts.opened_at,
           tsp.guest_number,
           tsp.display_label AS diner_label,
           CASE WHEN tc.active_table_id = t.id THEN 1 ELSE 0 END AS is_primary_hint,
           CASE WHEN tsp.id IS NOT NULL THEN 1 ELSE 0 END AS is_active_participant,
           tsp.last_seen_at AS participant_last_seen_at
         FROM table_sessions ts
         JOIN tables t ON t.id = ts.table_id AND t.org_id = ts.org_id AND t.is_active = true
         LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
         LEFT JOIN temp_customers tc ON tc.id = $3::uuid AND tc.org_id = ts.org_id AND tc.status = 'ACTIVE'
         LEFT JOIN table_session_participants tsp
           ON tsp.table_session_id = ts.id
          AND tsp.org_id = ts.org_id
          AND tsp.status = 'ACTIVE'
          AND (
            ($2::uuid IS NOT NULL AND (tsp.customer_id = $2::uuid OR tsp.diner_key = $4))
            OR ($3::uuid IS NOT NULL AND (tsp.temp_customer_id = $3::uuid OR tsp.diner_key = $5))
          )
         WHERE ts.org_id = $1
           AND ts.status = 'OPEN'
           AND (
             tsp.id IS NOT NULL
             OR EXISTS (
               SELECT 1 FROM orders o
               WHERE o.org_id = ts.org_id
                 AND o.session_id = ts.id
                 AND o.status NOT IN ('CANCELLED', 'PAYMENT_EXPIRED', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED')
                 AND (
                   ($2::uuid IS NOT NULL AND o.customer_id = $2::uuid)
                   OR ($3::uuid IS NOT NULL AND o.temp_customer_id = $3::uuid)
                 )
             )
           )
         ORDER BY t.id ASC, is_active_participant DESC, tsp.last_seen_at DESC NULLS LAST, is_primary_hint DESC, ts.opened_at DESC`,
        [orgId, custId, activeTempId, custKey, tempKey],
      );

      if (!openRows || openRows.length === 0) {
        return {
          active: false,
          reason: 'ALL_TABLES_CLEANED' as const,
          dissolved: true,
          activeTables: [],
          orders: [],
        };
      }

      const sortedTables = [...openRows].sort((a, b) => {
        const aActive = Number(a.is_active_participant ?? (a.diner_label ? 1 : 0));
        const bActive = Number(b.is_active_participant ?? (b.diner_label ? 1 : 0));
        if (bActive !== aActive) {
          return bActive - aActive;
        }
        const aSeen = a.participant_last_seen_at ? new Date(a.participant_last_seen_at).getTime() : 0;
        const bSeen = b.participant_last_seen_at ? new Date(b.participant_last_seen_at).getTime() : 0;
        if (bSeen !== aSeen) {
          return bSeen - aSeen;
        }
        if (b.is_primary_hint !== a.is_primary_hint) {
          return b.is_primary_hint - a.is_primary_hint;
        }
        return new Date(b.opened_at).getTime() - new Date(a.opened_at).getTime();
      });

      const primary = sortedTables[0]!;
      let primaryGuestNumber = primary.guest_number ? Number(primary.guest_number) : null;
      let primaryDinerLabel = primary.diner_label ?? null;
      if (!primaryDinerLabel) {
        let explicitName: string | null = null;
        if (custId) {
          const cRes = await db.query<{ display_name: string | null }>(
            `SELECT display_name FROM customers WHERE id = $1 AND org_id = $2`,
            [custId, orgId],
          );
          explicitName = cRes?.rows?.[0]?.display_name?.trim() || null;
        }
        const upserted = await upsertSessionParticipantInTx(db, {
          orgId,
          outletId: primary.outlet_id,
          sessionId: primary.session_id,
          customerId: custId,
          tempCustomerId: activeTempId,
          explicitLabel: explicitName,
          lockSession: false,
        });
        primaryGuestNumber = upserted?.guestNumber ?? primaryGuestNumber;
        primaryDinerLabel = upserted?.displayLabel ?? primaryDinerLabel;
      }

      const sessionIds = sortedTables.map((t) => t.session_id);
      const { rows: callerOrderRows } = await db.query<Record<string, unknown>>(
        `SELECT o.*, t.table_number,
                CASE
                  WHEN o.payment_status::text = 'PAID' THEN 'PAID'
                  WHEN o.payment_status::text = 'POSTPAID_OPEN' THEN 'POSTPAID_OPEN'
                  ELSE COALESCE(
                    (SELECT p.status::text FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1),
                    o.payment_status::text
                  )
                END AS payment_status,
                COALESCE(
                  (SELECT p.method::text FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1),
                  o.payment_method::text
                ) AS payment_method,
                (SELECT p.settled_at FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1) AS payment_settled_at
         FROM orders o
         LEFT JOIN tables t ON t.id = o.table_id
         WHERE o.org_id = $1
           AND o.session_id = ANY($2::uuid[])
           AND (
             ($3::uuid IS NOT NULL AND o.customer_id = $3::uuid)
             OR ($4::uuid IS NOT NULL AND o.temp_customer_id = $4::uuid)
           )
         ORDER BY o.created_at DESC`,
        [orgId, sessionIds, custId, activeTempId],
      );

      const ordersList = callerOrderRows ?? [];
      if (ordersList.length > 0) {
        const orderIds = ordersList.map((o) => String(o['id']));
        const { rows: itemRows } = await db.query<Record<string, unknown>>(
          `SELECT oi.*, tt.table_number AS target_table_number
           FROM order_items oi
           LEFT JOIN tables tt ON tt.id = oi.target_table_id
           WHERE oi.order_id = ANY($1::uuid[]) AND oi.org_id = $2
           ORDER BY oi.created_at ASC`,
          [orderIds, orgId],
        );
        const byOrder = new Map<string, Record<string, unknown>[]>();
        for (const it of itemRows ?? []) {
          const oid = String(it['order_id']);
          const arr = byOrder.get(oid) ?? [];
          arr.push(it);
          byOrder.set(oid, arr);
        }
        for (const ord of ordersList) {
          ord['items'] = byOrder.get(String(ord['id'])) ?? [];
        }
      }

      const guestToken = this.tokenService?.signGuestSessionToken?.({
        sub: primary.session_id,
        org: orgId,
        outlet: primary.outlet_id,
        table: primary.table_id,
        sessionId: primary.session_id,
        customerId: custId ?? undefined,
        tempCustomerId: activeTempId ?? undefined,
        type: 'guest_session',
      });

      const sharingMode =
        primary.table_sharing_mode === TableSharingMode.SHARED_COMMUNAL
          ? TableSharingMode.SHARED_COMMUNAL
          : TableSharingMode.PRIVATE_PARTY;

      return {
        active: true,
        reason: 'ACTIVE_SESSION' as const,
        dissolved: false,
        orgId,
        outletId: primary.outlet_id,
        tempCustomerId: activeTempId ?? undefined,
        primaryTable: {
          tableId: primary.table_id,
          tableNumber: primary.table_number,
          sessionId: primary.session_id,
          floorState: primary.floor_state ?? TableFloorState.OCCUPIED,
          joinCode: primary.join_code ?? null,
          join_code: primary.join_code ?? null,
        },
        joinCode: primary.join_code ?? null,
        join_code: primary.join_code ?? null,
        activeTables: sortedTables.map((t) => ({
          id: t.table_id,
          tableId: t.table_id,
          table_number: t.table_number,
          tableNumber: t.table_number,
          sessionId: t.session_id,
          floorState: t.floor_state ?? TableFloorState.OCCUPIED,
        })),
        dinerLabel: primaryDinerLabel,
        guestNumber: primaryGuestNumber,
        tableSharingMode: sharingMode,
        orders: ordersList,
        ...(guestToken ? { guestToken, guestSessionToken: guestToken } : {}),
      };
    });
  }

  /**
   * Floor view for Captain / Staff Console: physical tables + open sessions + uncleaned temp customer tables.
   */
  async getFloorOverview(orgId: string, outletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      const params: unknown[] = [orgId];
      let outletClause = '';
      if (outletId) {
        params.push(outletId);
        outletClause = ` AND t.outlet_id = $${params.length}`;
      }

      const { rows } = await db.query<{
        id: string;
        org_id: string;
        outlet_id: string;
        table_number: string;
        capacity: number;
        section: string | null;
        qr_token_version: number;
        floor_state: string | null;
        state_changed_at: string | null;
        active_session_id: string | null;
        merged_into_table_id: string | null;
        merged_into_table_number: string | null;
        attention_threshold_minutes: number | null;
        bill_attention_threshold_minutes: number | null;
        table_sharing_mode?: string | null;
        section_sort_order: number | null;
        open_sessions_count: string;
        active_guest_pax: string;
        active_temp_tables_count: string;
        first_opened_at: string | null;
        join_code?: string | null;
      }>(
        `SELECT t.id, t.org_id, t.outlet_id, t.table_number, t.capacity, t.section, t.qr_token_version,
                t.floor_state, t.state_changed_at, t.active_session_id, t.merged_into_table_id,
                pt.table_number AS merged_into_table_number,
                COALESCE(ou.attention_threshold_minutes, 45) AS attention_threshold_minutes,
                COALESCE(ou.bill_attention_threshold_minutes, 15) AS bill_attention_threshold_minutes,
                COALESCE(ou.table_sharing_mode, 'PRIVATE_PARTY') AS table_sharing_mode,
                COALESCE(ds.sort_order, 9999) AS section_sort_order,
                COUNT(DISTINCT ts.id) FILTER (WHERE ts.status = 'OPEN')::text AS open_sessions_count,
                COALESCE(SUM(ts.pax) FILTER (WHERE ts.status = 'OPEN'), 0)::text AS active_guest_pax,
                COUNT(DISTINCT tct.id) FILTER (WHERE tct.status = 'ACTIVE')::text AS active_temp_tables_count,
                MIN(ts.opened_at) FILTER (WHERE ts.status = 'OPEN') AS first_opened_at,
                MAX(ts.join_code) FILTER (WHERE ts.status = 'OPEN') AS join_code
         FROM tables t
         LEFT JOIN outlets ou ON ou.id = t.outlet_id AND ou.org_id = t.org_id
         LEFT JOIN tables pt ON pt.id = t.merged_into_table_id AND pt.org_id = t.org_id
         LEFT JOIN dining_sections ds
           ON ds.outlet_id = t.outlet_id
          AND ds.org_id = t.org_id
          AND LOWER(BTRIM(ds.name)) = LOWER(BTRIM(COALESCE(t.section, '')))
          AND ds.is_active = true
         LEFT JOIN table_sessions ts ON ts.table_id = t.id AND ts.org_id = t.org_id AND ts.status = 'OPEN'
         LEFT JOIN temp_customer_tables tct ON tct.table_id = t.id AND tct.org_id = t.org_id AND tct.status = 'ACTIVE'
         WHERE t.org_id = $1 AND t.is_active = true ${outletClause}
         GROUP BY t.id, pt.table_number, ou.attention_threshold_minutes, ou.bill_attention_threshold_minutes, ou.table_sharing_mode, ds.sort_order
         ORDER BY t.outlet_id, COALESCE(ds.sort_order, 9999) ASC, t.table_number ASC`,
        params,
      );

      // Zero-cron dynamic upcoming reservation check (next 60 mins or currently active)
      const resParams: unknown[] = [orgId];
      let resOutletClause = '';
      if (outletId) {
        resParams.push(outletId);
        resOutletClause = `AND outlet_id = $${resParams.length}`;
      }
      const reservationRes = await db.query<{
        id: string;
        outlet_id: string;
        assigned_table_ids: string[] | null;
        customer_name: string | null;
        party_size: number;
        reserved_for: string;
        duration_minutes: number | null;
        status: string;
      }>(
        `SELECT id, outlet_id, assigned_table_ids, customer_name,
                guest_count AS party_size,
                reserved_for, duration_minutes, status
         FROM table_reservations
         WHERE org_id = $1
           ${resOutletClause}
           AND status IN ('CONFIRMED', 'SEATED')
           AND reserved_for <= (NOW() + INTERVAL '60 minutes')
           AND (reserved_for + (GREATEST(COALESCE(duration_minutes, 90), 15) * INTERVAL '1 minute')) >= NOW()
         ORDER BY reserved_for ASC`,
        resParams,
      );

      const upcomingByTableId = new Map<
        string,
        {
          id: string;
          customer_name: string | null;
          party_size: number;
          reserved_for: string;
          duration_minutes: number;
          status: string;
        }
      >();
      for (const rsv of reservationRes?.rows ?? []) {
        for (const tid of rsv.assigned_table_ids ?? []) {
          if (!upcomingByTableId.has(tid)) {
            upcomingByTableId.set(tid, {
              id: rsv.id,
              customer_name: rsv.customer_name,
              party_size: rsv.party_size,
              reserved_for: rsv.reserved_for,
              duration_minutes: rsv.duration_minutes ?? 90,
              status: rsv.status,
            });
          }
        }
      }

      const openSessionIds = [
        ...new Set(
          rows
            .map((r) => r.active_session_id)
            .filter((sid): sid is string => Boolean(sid && TablesService.UUID_RE.test(sid))),
        ),
      ];

      const participantsBySession = new Map<
        string,
        Array<{
          id: string;
          dinerKey: string;
          guestNumber: number;
          displayLabel: string;
          status: string;
          orderCount: number;
          unpaidTotalPaise: number;
        }>
      >();

      if (openSessionIds.length > 0) {
        const partRes = await db.query<{
          id: string;
          table_session_id: string;
          diner_key: string;
          guest_number: number;
          display_label: string;
          status: string;
          customer_id: string | null;
          temp_customer_id: string | null;
        }>(
          `SELECT id, table_session_id, diner_key, guest_number, display_label, status, customer_id, temp_customer_id
           FROM table_session_participants
           WHERE org_id = $1
             AND table_session_id = ANY($2::uuid[])
             AND status = 'ACTIVE'
           ORDER BY guest_number ASC`,
          [orgId, openSessionIds],
        );

        const partRows = partRes?.rows ?? [];
        const ordStatsByKey = new Map<string, { count: number; unpaidPaise: number }>();

        if (partRows.length > 0) {
          const ordRes = await db.query<{
            session_id: string;
            customer_id: string | null;
            temp_customer_id: string | null;
            diner_id: string | null;
            payment_status: string;
            payment_method: string | null;
            total_paise: number;
          }>(
            `SELECT session_id, customer_id, temp_customer_id, diner_id,
                    payment_status, payment_method, total_paise
             FROM orders
             WHERE org_id = $1
               AND session_id = ANY($2::uuid[])
               AND status NOT IN ('CANCELLED', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')`,
            [orgId, openSessionIds],
          );

          for (const ord of ordRes?.rows ?? []) {
            const dk = ord.customer_id
              ? `customer:${ord.customer_id}`
              : ord.temp_customer_id
                ? `temp:${ord.temp_customer_id}`
                : ord.diner_id
                  ? `diner:${ord.diner_id}`
                  : '';
            if (!dk) continue;
            const mapKey = `${ord.session_id}::${dk}`;
            const cur = ordStatsByKey.get(mapKey) ?? { count: 0, unpaidPaise: 0 };
            cur.count += 1;
            const isUnpaid =
              (ord.payment_status === 'POSTPAID_OPEN' || ord.payment_status === 'AWAITING_PAYMENT') &&
              ord.payment_method !== 'CASH_APPROVED';
            if (isUnpaid) {
              cur.unpaidPaise += Number(ord.total_paise || 0);
            }
            ordStatsByKey.set(mapKey, cur);
          }
        }

        for (const p of partRows) {
          const stats = ordStatsByKey.get(`${p.table_session_id}::${p.diner_key}`) ?? {
            count: 0,
            unpaidPaise: 0,
          };
          const list = participantsBySession.get(p.table_session_id) ?? [];
          list.push({
            id: p.id,
            dinerKey: p.diner_key,
            guestNumber: Number(p.guest_number),
            displayLabel: p.display_label,
            status: p.status,
            orderCount: stats.count,
            unpaidTotalPaise: stats.unpaidPaise,
          });
          participantsBySession.set(p.table_session_id, list);
        }
      }

      const childrenByPrimaryId = new Map<
        string,
        Array<{ id: string; table_number: string; capacity: number }>
      >();
      for (const r of rows) {
        if (r.merged_into_table_id) {
          const list = childrenByPrimaryId.get(r.merged_into_table_id) ?? [];
          list.push({ id: r.id, table_number: r.table_number, capacity: r.capacity });
          childrenByPrimaryId.set(r.merged_into_table_id, list);
        }
      }

      return rows.map((r) => {
        const openSessionsCount = Number(r.open_sessions_count || 0);
        const activeTempTablesCount = Number(r.active_temp_tables_count || 0);
        const dbFloorState = (r.floor_state || TableFloorState.AVAILABLE) as TableFloorState;
        const upcomingReservation = upcomingByTableId.get(r.id) ?? null;
        const effectiveFloorState =
          dbFloorState === TableFloorState.AVAILABLE && upcomingReservation
            ? TableFloorState.RESERVED
            : dbFloorState;
        const mergedChildren = childrenByPrimaryId.get(r.id) ?? [];
        const combinedCapacity =
          r.capacity + mergedChildren.reduce((sum, child) => sum + Number(child.capacity || 0), 0);
        const activeParticipants = r.active_session_id
          ? (participantsBySession.get(r.active_session_id) ?? [])
          : [];
        const tableSharingMode =
          r.table_sharing_mode === TableSharingMode.SHARED_COMMUNAL
            ? TableSharingMode.SHARED_COMMUNAL
            : TableSharingMode.PRIVATE_PARTY;

        return {
          id: r.id,
          org_id: r.org_id,
          outlet_id: r.outlet_id,
          table_number: r.table_number,
          capacity: r.capacity,
          combined_capacity: combinedCapacity,
          section: r.section,
          section_sort_order: r.section_sort_order ?? 9999,
          qr_token_version: r.qr_token_version,
          floor_state: dbFloorState,
          effective_floor_state: effectiveFloorState,
          state_changed_at: r.state_changed_at,
          active_session_id: r.active_session_id,
          join_code: r.join_code ?? null,
          joinCode: r.join_code ?? null,
          merged_into_table_id: r.merged_into_table_id,
          merged_into_table_number: r.merged_into_table_number ?? null,
          merged_child_table_ids: mergedChildren.map((c) => c.id),
          merged_child_table_numbers: mergedChildren.map((c) => c.table_number),
          attention_threshold_minutes: Number(r.attention_threshold_minutes ?? 45),
          bill_attention_threshold_minutes: Number(r.bill_attention_threshold_minutes ?? 15),
          upcoming_reservation: upcomingReservation,
          open_sessions_count: openSessionsCount,
          active_guest_pax: Number(r.active_guest_pax || 0),
          active_temp_tables_count: activeTempTablesCount,
          table_sharing_mode: tableSharingMode,
          tableSharingMode,
          active_device_count: activeParticipants.length,
          activeDeviceCount: activeParticipants.length,
          active_participants: activeParticipants,
          activeParticipants,
          needs_cleaning:
            dbFloorState === TableFloorState.DIRTY ||
            openSessionsCount > 0 ||
            activeTempTablesCount > 0,
          first_opened_at: r.first_opened_at,
        };
      });
    });
  }

  /**
   * Captain/Waiter marks a table cleaned & ready for the next customer.
   * Marks active table links for this table CLEANED, closes open sessions on this table,
   * dissolves a temporary customer ONLY once ALL tables linked to them are cleaned,
   * archives lingering unserved/held/ready items and terminal orders,
   * and emits outbox events (table.cleaned, kds.sync_required) so KDS and Floor drop cleared table tickets.
   */
  async cleanTableAndDissolve(
    orgId: string,
    tableId: string,
    staffUserId: string,
    staffOutletId?: string,
    options?: {
      actorRole?: string;
      forceWriteOff?: boolean;
      writeOffReason?: string;
    },
  ) {
    return withTenantContextRaw(orgId, async (db) => {
      const table = await this.getTableInTx(orgId, tableId, db, staffOutletId);
      // Canonical lock acquisition order: tables ASC -> table_sessions ASC -> orders ASC
      await db.query(
        `SELECT id FROM tables
         WHERE org_id = $1 AND (id = $2 OR merged_into_table_id = $2)
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, tableId],
      );
      await db.query(
        `SELECT id FROM table_sessions
         WHERE org_id = $1 AND status = 'OPEN'
           AND (table_id = $2 OR table_id IN (SELECT id FROM tables WHERE org_id = $1 AND merged_into_table_id = $2))
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, tableId],
      );
      const tableNumber = table['table_number'] as string;
      const outletId = (table['outlet_id'] as string | undefined) ?? staffOutletId ?? null;
      const validActorUuid = TablesService.UUID_RE.test(staffUserId) ? staffUserId : null;

      // Guard against wiping tables with unsettled PAY_AT_END POSTPAID_OPEN orders (Loophole #8)
      const { rows: unpaidPostpaidRows } = await db.query<{
        id: string;
        total_paise: string | number;
      }>(
        `SELECT o.id, o.total_paise
         FROM orders o
         WHERE o.org_id = $1
           AND o.payment_status = 'POSTPAID_OPEN'
           AND o.status NOT IN ('CANCELLED', 'PAYMENT_EXPIRED', 'BILLED', 'COMPLETED')
           AND o.total_paise > 0
           AND (
             o.table_id = $2
             OR o.table_id IN (
               SELECT id FROM tables WHERE org_id = $1 AND merged_into_table_id = $2
             )
             OR o.session_id IN (
               SELECT ts.id
               FROM table_sessions ts
               WHERE ts.org_id = $1
                 AND ts.status = 'OPEN'
                 AND (
                   ts.table_id = $2
                   OR ts.table_id IN (
                     SELECT id FROM tables WHERE org_id = $1 AND merged_into_table_id = $2
                   )
                 )
             )
           )
         ORDER BY o.id ASC
         FOR UPDATE`,
        [orgId, tableId],
      );

      let writeOffSummary: {
        writtenOffOrderIds: string[];
        writtenOffTotalPaise: number;
        writeOffReason: string;
      } | null = null;

      if (unpaidPostpaidRows.length > 0) {
        const unpaidOrderIds = unpaidPostpaidRows.map((r) => r.id);
        const unpaidOrderCount = unpaidOrderIds.length;
        const unpaidTotalPaise = unpaidPostpaidRows.reduce(
          (sum, r) => sum + Number(r.total_paise || 0),
          0,
        );

        if (!options?.forceWriteOff) {
          throw domainError(
            ErrorCode.UNPAID_POSTPAID_BALANCE,
            'Cannot clean table with unpaid Pay-at-End balance. Settle bill first or require Manager write-off.',
            409,
            { unpaidOrderCount, unpaidTotalPaise },
          );
        }

        const actorRole = (options.actorRole ?? '').trim().toUpperCase();
        if (actorRole !== 'OWNER' && actorRole !== 'MANAGER') {
          throw domainError(
            ErrorCode.FORBIDDEN,
            'Only Manager or Owner can force write-off an unpaid Pay-at-End balance.',
            403,
          );
        }

        const cleanReason = (options.writeOffReason ?? '').trim();
        if (cleanReason.length < 5) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'Write-off reason must be at least 5 characters.',
            400,
          );
        }

        await db.query(
          `UPDATE orders
           SET status = 'CANCELLED', updated_at = now()
           WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgId, unpaidOrderIds],
        );

        await db.query(
          `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'POSTPAID_UNPAID_WRITE_OFF', 'table', $3, $4::jsonb)`,
          [
            orgId,
            validActorUuid,
            tableId,
            JSON.stringify({
              outlet_id: outletId,
              table_id: tableId,
              table_number: tableNumber,
              actor_staff_id: staffUserId,
              actor_role: actorRole,
              unpaidOrderIds,
              unpaidOrderCount,
              unpaidTotalPaise,
              writeOffReason: cleanReason,
            }),
          ],
        );

        writeOffSummary = {
          writtenOffOrderIds: unpaidOrderIds,
          writtenOffTotalPaise: unpaidTotalPaise,
          writeOffReason: cleanReason,
        };
      }

      // Gather every temporary customer tied to this table (ordered or currently seated here)
      const { rows: linkedTcs } = await db.query<{ temp_customer_id: string }>(
        `SELECT DISTINCT temp_customer_id FROM (
           SELECT temp_customer_id FROM temp_customer_tables
           WHERE org_id = $1 AND table_id = $2 AND status = 'ACTIVE'
           UNION
           SELECT id AS temp_customer_id FROM temp_customers
           WHERE org_id = $1 AND active_table_id = $2 AND status = 'ACTIVE'
           UNION
           SELECT temp_customer_id FROM table_sessions
           WHERE org_id = $1 AND table_id = $2 AND status = 'OPEN' AND temp_customer_id IS NOT NULL
         ) sub`,
        [orgId, tableId],
      );

      await db.query(
        `UPDATE temp_customer_tables
         SET status = 'CLEANED', cleaned_at = now(), cleaned_by = $3, updated_at = now()
         WHERE org_id = $1 AND table_id = $2 AND status = 'ACTIVE'`,
        [orgId, tableId, staffUserId],
      );

      const closeTableSessResult = await db.query<{ id: string }>(
        `WITH closed_sessions AS (
           UPDATE table_sessions
           SET status = 'CLOSED', closed_at = now(), updated_at = now()
           WHERE org_id = $1 AND table_id = $2 AND status = 'OPEN'
           RETURNING id
         ),
         cleared_participants AS (
           UPDATE table_session_participants
           SET status = 'CLEARED', cleared_at = now(), updated_at = now()
           WHERE org_id = $1
             AND status = 'ACTIVE'
             AND table_session_id IN (SELECT id FROM closed_sessions)
         )
         SELECT id FROM closed_sessions`,
        [orgId, tableId],
      );
      const closedSessionIds: string[] = (closeTableSessResult?.rows ?? []).map((r) => r.id);

      const dissolvedTempCustomerIds: string[] = [];
      let stillActiveOtherTablesCount = 0;

      for (const row of (linkedTcs ?? [])) {
        const tcId = row.temp_customer_id;
        const remResult = await db.query<{ remaining: number }>(
          `SELECT COUNT(*)::int AS remaining
           FROM temp_customer_tables
           WHERE org_id = $1 AND temp_customer_id = $2 AND status = 'ACTIVE'`,
          [orgId, tcId],
        );
        const remaining = Number(remResult?.rows?.[0]?.remaining ?? 0);
        if (remaining === 0) {
          await db.query(
            `UPDATE temp_customers
             SET status = 'DISSOLVED', dissolved_at = now(), updated_at = now()
             WHERE id = $1 AND org_id = $2 AND status = 'ACTIVE'`,
            [tcId, orgId],
          );
          const closeTcSessResult = await db.query<{ id: string }>(
            `UPDATE table_sessions
             SET status = 'CLOSED', closed_at = now(), updated_at = now()
             WHERE org_id = $1 AND temp_customer_id = $2 AND status = 'OPEN'
             RETURNING id`,
            [orgId, tcId],
          );
          for (const s of closeTcSessResult?.rows ?? []) {
            closedSessionIds.push(s.id);
          }
          dissolvedTempCustomerIds.push(tcId);
        } else {
          stillActiveOtherTablesCount += remaining;
        }
      }

      // Transition lingering unserved/held/ready/preparing items to terminal state
      const sessionParam = closedSessionIds.length > 0 ? closedSessionIds : ['00000000-0000-0000-0000-000000000000'];

      await db.query(
        `UPDATE order_items
         SET status = 'SERVED', updated_at = now()
         WHERE org_id = $1
           AND (order_id IN (SELECT id FROM orders WHERE session_id = ANY($2) OR table_id = $3) OR target_table_id = $3)
           AND status = 'READY'`,
        [orgId, sessionParam, tableId],
      );

      await db.query(
        `UPDATE order_items
         SET status = 'CANCELLED', updated_at = now()
         WHERE org_id = $1
           AND (order_id IN (SELECT id FROM orders WHERE session_id = ANY($2) OR table_id = $3) OR target_table_id = $3)
           AND status NOT IN ('SERVED', 'CANCELLED')`,
        [orgId, sessionParam, tableId],
      );

      await db.query(
        `UPDATE orders
         SET status = 'BILLED', updated_at = now()
         WHERE org_id = $1
           AND (session_id = ANY($2) OR table_id = $3)
           AND (payment_status = 'PAID' OR payment_method = 'CASH_APPROVED')
           AND status NOT IN ('BILLED', 'COMPLETED', 'CANCELLED')`,
        [orgId, sessionParam, tableId],
      );

      await db.query(
        `UPDATE orders
         SET status = 'CANCELLED', updated_at = now()
         WHERE org_id = $1
           AND (session_id = ANY($2) OR table_id = $3)
           AND status NOT IN ('BILLED', 'COMPLETED', 'CANCELLED')`,
        [orgId, sessionParam, tableId],
      );

      // Emit table.cleaned and kds.sync_required outbox events
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.cleaned', $3)`,
        [
          orgId,
          tableId,
          JSON.stringify({
            tableId,
            tableNumber,
            cleanedAt: new Date().toISOString(),
            dissolvedTempCustomerIds,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'kds', $2, 'kds.sync_required', $3)`,
        [
          orgId,
          tableId,
          JSON.stringify({
            reason: 'TABLE_CLEANED',
            tableId,
            tableNumber,
            cleanedAt: new Date().toISOString(),
          }),
        ],
      );

      // Reset primary + unmerge any merged child tables back to AVAILABLE
      const resetRes = await db.query<{ id: string; table_number: string }>(
        `UPDATE tables
         SET floor_state = 'AVAILABLE',
             active_session_id = NULL,
             merged_into_table_id = NULL,
             state_changed_at = now(),
             updated_at = now()
         WHERE org_id = $1
           AND (id = $2 OR merged_into_table_id = $2)
         RETURNING id, table_number`,
        [orgId, tableId],
      );
      const unmergedTableIds = (resetRes?.rows ?? [])
        .filter((r) => r.id !== tableId)
        .map((r) => r.id);

      if (unmergedTableIds.length > 0) {
        await db.query(
          `WITH closed_children AS (
             UPDATE table_sessions
             SET status = 'CLOSED', closed_at = now(), updated_at = now()
             WHERE org_id = $1 AND table_id = ANY($2::uuid[]) AND status = 'OPEN'
             RETURNING id
           )
           UPDATE table_session_participants
           SET status = 'CLEARED', cleared_at = now(), updated_at = now()
           WHERE org_id = $1
             AND status = 'ACTIVE'
             AND table_session_id IN (SELECT id FROM closed_children)`,
          [orgId, unmergedTableIds],
        );
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'TABLE_CLEANED', 'table', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          tableId,
          JSON.stringify({
            outlet_id: outletId,
            table_id: tableId,
            table_number: tableNumber,
            unmerged_table_ids: unmergedTableIds,
            dissolved_temp_customer_ids: dissolvedTempCustomerIds,
            ...(writeOffSummary ? { write_off: writeOffSummary } : {}),
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
        [
          orgId,
          tableId,
          JSON.stringify({
            outlet_id: outletId,
            table_id: tableId,
            table_number: tableNumber,
            floor_state: TableFloorState.AVAILABLE,
            unmerged_table_ids: unmergedTableIds,
          }),
        ],
      );

      return {
        cleaned: true,
        tableId,
        tableNumber,
        dissolvedTempCustomerIds,
        stillActiveOtherTablesCount,
        unmergedTableIds,
        ...(writeOffSummary ? { writeOff: writeOffSummary } : {}),
      };
    });
  }

  private async markTableOccupiedInTx(
    db: PoolClient,
    orgId: string,
    tableId: string,
    outletId: string,
    tableNumber: string,
    sessionId: string,
    emitOutboxEvent: boolean,
    activeDeviceCount?: number,
  ): Promise<string> {
    const updRes = await db.query<{ floor_state: string }>(
      `UPDATE tables
       SET floor_state = CASE WHEN floor_state = 'BILL_REQUESTED' THEN 'BILL_REQUESTED' ELSE 'OCCUPIED' END,
           active_session_id = $3,
           state_changed_at = CASE
             WHEN floor_state IN ('OCCUPIED', 'BILL_REQUESTED') AND active_session_id IS NOT NULL THEN state_changed_at
             ELSE now()
           END,
           updated_at = now()
       WHERE id = $1 AND org_id = $2
       RETURNING floor_state`,
      [tableId, orgId, sessionId],
    );
    const floorState = updRes?.rows?.[0]?.floor_state ?? TableFloorState.OCCUPIED;
    if (emitOutboxEvent) {
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
        [
          orgId,
          tableId,
          JSON.stringify({
            outlet_id: outletId,
            outletId,
            table_id: tableId,
            tableId,
            table_number: tableNumber || null,
            tableNumber: tableNumber || null,
            floor_state: floorState,
            floorState,
            session_id: sessionId,
            activeSessionId: sessionId,
            ...(typeof activeDeviceCount === 'number'
              ? { active_device_count: activeDeviceCount, activeDeviceCount }
              : {}),
          }),
        ],
      );
    }
    return floorState;
  }

  /**
   * Clears a single seated guest/device from a table session (`SHARED_COMMUNAL` or individual depart),
   * guarding unpaid POSTPAID_OPEN orders belonging strictly to that guest.
   * When 0 ACTIVE participants remain on the session, closes the session and moves the table to DIRTY/AVAILABLE.
   */
  async clearTableParticipant(
    orgId: string,
    tableId: string,
    participantId: string,
    staffUserId: string,
    staffOutletId?: string,
    options?: {
      actorRole?: string;
      forceWriteOff?: boolean;
      writeOffReason?: string;
    },
  ) {
    return withTenantContextRaw(orgId, async (db) => {
      const table = await this.getTableInTx(orgId, tableId, db, staffOutletId);
      // Canonical lock acquisition order: tables ASC -> table_sessions ASC -> orders ASC
      await db.query(
        `SELECT id FROM tables
         WHERE org_id = $1 AND (id = $2 OR merged_into_table_id = $2)
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, tableId],
      );
      await db.query(
        `SELECT id FROM table_sessions
         WHERE org_id = $1 AND status = 'OPEN'
           AND (table_id = $2 OR table_id IN (SELECT id FROM tables WHERE org_id = $1 AND merged_into_table_id = $2))
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, tableId],
      );
      const tableNumber = table['table_number'] as string;
      const outletId = (table['outlet_id'] as string | undefined) ?? staffOutletId ?? null;
      const validActorUuid = TablesService.UUID_RE.test(staffUserId) ? staffUserId : null;

      const { rows: partRows } = await db.query<{
        id: string;
        table_session_id: string;
        diner_key: string;
        display_label: string;
        customer_id: string | null;
        temp_customer_id: string | null;
        status: string;
      }>(
        `SELECT tsp.id, tsp.table_session_id, tsp.diner_key, tsp.display_label,
                tsp.customer_id, tsp.temp_customer_id, tsp.status
         FROM table_session_participants tsp
         JOIN table_sessions ts ON ts.id = tsp.table_session_id AND ts.org_id = tsp.org_id
         WHERE tsp.id = $1
           AND tsp.org_id = $2
           AND ts.table_id = $3
           AND ts.status = 'OPEN'
         FOR UPDATE OF tsp`,
        [participantId, orgId, tableId],
      );

      const participant = partRows[0];
      if (!participant) {
        throw domainError(ErrorCode.NOT_FOUND, 'Active guest participant not found on this table.', 404);
      }

      const dk = participant.diner_key;
      const derivedCustId =
        participant.customer_id ?? (dk.startsWith('customer:') ? dk.slice(9) : null);
      const derivedTempId =
        participant.temp_customer_id ?? (dk.startsWith('temp:') ? dk.slice(5) : null);
      const derivedDinerId = dk.startsWith('diner:') ? dk.slice(6) : null;

      const { rows: unpaidGuestOrders } = await db.query<{ id: string; total_paise: string | number }>(
        `SELECT id, total_paise
         FROM orders
         WHERE org_id = $1
           AND session_id = $2
           AND payment_status = 'POSTPAID_OPEN'
           AND status NOT IN ('CANCELLED', 'PAYMENT_EXPIRED', 'BILLED', 'COMPLETED')
           AND total_paise > 0
           AND (
             ($3::uuid IS NOT NULL AND customer_id = $3::uuid)
             OR ($4::uuid IS NOT NULL AND temp_customer_id = $4::uuid)
             OR ($5::text IS NOT NULL AND diner_id = $5::text)
           )
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, participant.table_session_id, derivedCustId, derivedTempId, derivedDinerId],
      );

      if (unpaidGuestOrders.length > 0) {
        const unpaidOrderIds = unpaidGuestOrders.map((o) => o.id);
        const unpaidTotalPaise = unpaidGuestOrders.reduce(
          (sum, o) => sum + Number(o.total_paise || 0),
          0,
        );
        if (!options?.forceWriteOff) {
          throw domainError(
            ErrorCode.UNPAID_POSTPAID_BALANCE,
            `Cannot clear ${participant.display_label} with an unpaid Pay-at-End balance. Settle their bill first or require Manager write-off.`,
            409,
            { unpaidOrderCount: unpaidOrderIds.length, unpaidTotalPaise },
          );
        }
        const actorRole = (options.actorRole ?? '').trim().toUpperCase();
        if (actorRole !== 'OWNER' && actorRole !== 'MANAGER') {
          throw domainError(
            ErrorCode.FORBIDDEN,
            'Only Manager or Owner can force write-off a guest unpaid balance.',
            403,
          );
        }
        const cleanReason = (options.writeOffReason ?? '').trim();
        if (cleanReason.length < 5) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'Write-off reason must be at least 5 characters.',
            400,
          );
        }
        await db.query(
          `UPDATE orders SET status = 'CANCELLED', updated_at = now()
           WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgId, unpaidOrderIds],
        );
        await db.query(
          `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'PARTICIPANT_UNPAID_WRITE_OFF', 'table_session_participant', $3, $4::jsonb)`,
          [
            orgId,
            validActorUuid,
            participantId,
            JSON.stringify({
              outlet_id: outletId,
              table_id: tableId,
              participant_id: participantId,
              unpaidOrderIds,
              unpaidTotalPaise,
              writeOffReason: cleanReason,
            }),
          ],
        );
      }

      await db.query(
        `UPDATE table_session_participants
         SET status = 'CLEARED', cleared_at = now(), updated_at = now()
         WHERE id = $1 AND org_id = $2`,
        [participantId, orgId],
      );

      if (derivedTempId) {
        await db.query(
          `UPDATE temp_customer_tables
           SET status = 'CLEANED', cleaned_at = now(), cleaned_by = $3, updated_at = now()
           WHERE org_id = $1 AND table_id = $2 AND temp_customer_id = $4 AND status = 'ACTIVE'`,
          [orgId, tableId, staffUserId, derivedTempId],
        );
        const remTc = await db.query<{ remaining: number }>(
          `SELECT COUNT(*)::int AS remaining
           FROM temp_customer_tables
           WHERE org_id = $1 AND temp_customer_id = $2 AND status = 'ACTIVE'`,
          [orgId, derivedTempId],
        );
        if (Number(remTc?.rows?.[0]?.remaining ?? 0) === 0) {
          await db.query(
            `UPDATE temp_customers
             SET status = 'DISSOLVED', dissolved_at = now(), updated_at = now()
             WHERE id = $1 AND org_id = $2 AND status = 'ACTIVE'`,
            [derivedTempId, orgId],
          );
        }
      }

      const remainingActiveCount = await countActiveSessionDevicesInTx(
        db,
        orgId,
        participant.table_session_id,
      );

      let nextFloorState = (table['floor_state'] as string | undefined) ?? TableFloorState.OCCUPIED;
      if (remainingActiveCount === 0) {
        const { rows: sessionOrders } = await db.query<{
          id: string;
          payment_status: string;
          status: string;
        }>(
          `SELECT id, payment_status, status
           FROM orders
           WHERE org_id = $1 AND session_id = $2 AND status != 'CANCELLED'`,
          [orgId, participant.table_session_id],
        );
        const hasAnyOrders = (sessionOrders ?? []).length > 0;
        const hasAnyUnpaid = (sessionOrders ?? []).some(
          (o) => o.payment_status === 'POSTPAID_OPEN' || o.payment_status === 'AWAITING_PAYMENT',
        );

        if (!hasAnyUnpaid) {
          nextFloorState = hasAnyOrders ? TableFloorState.DIRTY : TableFloorState.AVAILABLE;
          await db.query(
            `UPDATE table_sessions SET status = 'CLOSED', closed_at = now(), updated_at = now()
             WHERE id = $1 AND org_id = $2 AND status = 'OPEN'`,
            [participant.table_session_id, orgId],
          );
          await db.query(
            `UPDATE tables
             SET floor_state = $3,
                 active_session_id = CASE WHEN $3 = 'AVAILABLE' THEN NULL ELSE active_session_id END,
                 state_changed_at = now(),
                 updated_at = now()
             WHERE id = $1 AND org_id = $2`,
            [tableId, orgId, nextFloorState],
          );
        }
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'PARTICIPANT_CLEARED', 'table_session_participant', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          participantId,
          JSON.stringify({
            outlet_id: outletId,
            table_id: tableId,
            table_number: tableNumber,
            participant_id: participantId,
            diner_key: participant.diner_key,
            display_label: participant.display_label,
            remaining_active_devices: remainingActiveCount,
            next_floor_state: nextFloorState,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
        [
          orgId,
          tableId,
          JSON.stringify({
            outlet_id: outletId,
            outletId,
            table_id: tableId,
            tableId,
            table_number: tableNumber,
            tableNumber,
            floor_state: nextFloorState,
            floorState: nextFloorState,
            active_device_count: remainingActiveCount,
            activeDeviceCount: remainingActiveCount,
          }),
        ],
      );

      return {
        cleared: true,
        participantId,
        tableId,
        tableNumber,
        activeDeviceCount: remainingActiveCount,
        floorState: nextFloorState,
      };
    });
  }

  /**
   * Floor staff manual state transition (DIRTY / BILL_REQUESTED / OCCUPIED / AVAILABLE).
   * Propagates to merged child tables, writes audit_logs, and emits table.state_changed.
   */
  async updateFloorState(
    orgId: string,
    tableId: string,
    dto: z.infer<typeof UpdateFloorStateSchema>,
    actorId: string,
    staffOutletId?: string,
  ) {
    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<{
        id: string;
        org_id: string;
        outlet_id: string;
        table_number: string;
        floor_state: string;
        active_session_id: string | null;
        merged_into_table_id: string | null;
        is_active: boolean;
      }>(
        `SELECT id, org_id, outlet_id, table_number, floor_state,
                active_session_id, merged_into_table_id, is_active
         FROM tables
         WHERE id = $1 AND org_id = $2
         FOR UPDATE`,
        [tableId, orgId],
      );
      const table = rows[0];
      if (!table || !table.is_active) {
        throw domainError(ErrorCode.NOT_FOUND, 'Table not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, table.outlet_id);

      if (table.merged_into_table_id) {
        throw domainError(
          ErrorCode.CONFLICT,
          'This table is merged into a primary table. Update or unmerge the primary table first.',
          409,
        );
      }

      if (dto.floor_state === TableFloorState.AVAILABLE) {
        const { rows: openSessions } = await db.query<{ id: string }>(
          `SELECT id FROM table_sessions WHERE org_id = $1 AND table_id = $2 AND status = 'OPEN' LIMIT 1`,
          [orgId, tableId],
        );
        if (openSessions.length > 0 || table.active_session_id) {
          throw domainError(
            ErrorCode.CONFLICT,
            'Table has an active guest session. Use Clean Table to close the session and mark Available.',
            409,
          );
        }
      }

      const nextActiveSessionId =
        dto.floor_state === TableFloorState.AVAILABLE ? null : table.active_session_id;

      const updRes = await db.query<{
        id: string;
        table_number: string;
        floor_state: string;
        state_changed_at: string;
      }>(
        `UPDATE tables
         SET floor_state = $3,
             active_session_id = CASE WHEN $3 = 'AVAILABLE' THEN NULL ELSE active_session_id END,
             merged_into_table_id = CASE WHEN $3 = 'AVAILABLE' THEN NULL ELSE merged_into_table_id END,
             state_changed_at = now(),
             updated_at = now()
         WHERE org_id = $1 AND (id = $2 OR merged_into_table_id = $2)
         RETURNING id, table_number, floor_state, state_changed_at`,
        [orgId, tableId, dto.floor_state],
      );

      const updatedRows = updRes?.rows ?? [
        {
          id: tableId,
          table_number: table.table_number,
          floor_state: dto.floor_state,
          state_changed_at: new Date().toISOString(),
        },
      ];
      const validActorUuid = TablesService.UUID_RE.test(actorId) ? actorId : null;

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'TABLE_FLOOR_STATE_CHANGED', 'table', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          tableId,
          JSON.stringify({
            outlet_id: table.outlet_id,
            table_id: tableId,
            table_number: table.table_number,
            from_floor_state: table.floor_state,
            to_floor_state: dto.floor_state,
            affected_table_ids: updatedRows.map((r) => r.id),
            reason: dto.reason?.trim() || null,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
        [
          orgId,
          tableId,
          JSON.stringify({
            outlet_id: table.outlet_id,
            table_id: tableId,
            table_number: table.table_number,
            floor_state: dto.floor_state,
            affected_table_ids: updatedRows.map((r) => r.id),
          }),
        ],
      );

      return {
        tableId,
        tableNumber: table.table_number,
        previousFloorState: table.floor_state,
        floorState: dto.floor_state,
        activeSessionId: nextActiveSessionId,
        affectedTableIds: updatedRows.map((r) => r.id),
        stateChangedAt: updatedRows[0]?.state_changed_at ?? new Date().toISOString(),
      };
    });
  }

  /**
   * Atomically transfers an occupied table session (plus open orders, plate targets,
   * and temporary guest links) to another AVAILABLE table in the same outlet.
   * Uses deterministic ascending UUID ORDER BY id ASC FOR UPDATE locking to prevent deadlocks.
   */
  async transferTable(
    orgId: string,
    sourceTableId: string,
    dto: z.infer<typeof TransferTableSchema>,
    actorId: string,
    staffOutletId?: string,
  ) {
    if (sourceTableId === dto.targetTableId) {
      throw domainError(
        ErrorCode.VALIDATION_ERROR,
        'Source and destination tables must be different.',
        400,
      );
    }

    return withTenantContextRaw(orgId, async (db) => {
      const lockIds = [sourceTableId, dto.targetTableId].sort();
      const { rows: lockedTables } = await db.query<{
        id: string;
        org_id: string;
        outlet_id: string;
        table_number: string;
        capacity: number;
        floor_state: string;
        active_session_id: string | null;
        merged_into_table_id: string | null;
        is_active: boolean;
      }>(
        `SELECT id, org_id, outlet_id, table_number, capacity, floor_state,
                active_session_id, merged_into_table_id, is_active
         FROM tables
         WHERE org_id = $1 AND id = ANY($2::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, lockIds],
      );

      const source = lockedTables.find((t) => t.id === sourceTableId);
      const target = lockedTables.find((t) => t.id === dto.targetTableId);
      if (!source || !source.is_active) {
        throw domainError(ErrorCode.NOT_FOUND, 'Source table not found.', 404);
      }
      if (!target || !target.is_active) {
        throw domainError(ErrorCode.NOT_FOUND, 'Destination table not found.', 404);
      }
      if (source.outlet_id !== target.outlet_id) {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          'Cannot transfer a party to a table in a different outlet.',
          400,
        );
      }
      assertStaffOutletAccess(staffOutletId, source.outlet_id);

      if (source.merged_into_table_id) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Cannot transfer a merged child table directly. Transfer or unmerge the primary table first.',
          409,
        );
      }

      const { rows: sourceChildren } = await db.query<{ id: string }>(
        `SELECT id FROM tables WHERE org_id = $1 AND merged_into_table_id = $2 LIMIT 1`,
        [orgId, sourceTableId],
      );
      if (sourceChildren.length > 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Source table has merged child tables attached. Unmerge child tables before transferring.',
          409,
        );
      }

      const { rows: sourceSessions } = await db.query<{ id: string }>(
        `SELECT id
         FROM table_sessions
         WHERE org_id = $1 AND table_id = $2 AND status = 'OPEN'
         ORDER BY opened_at DESC`,
        [orgId, sourceTableId],
      );
      const activeSessionId = source.active_session_id ?? sourceSessions[0]?.id ?? null;
      if (!activeSessionId) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Source table does not have an open table session to transfer.',
          409,
        );
      }

      if (
        target.floor_state !== TableFloorState.AVAILABLE ||
        target.active_session_id !== null ||
        target.merged_into_table_id !== null
      ) {
        throw domainError(
          ErrorCode.CONFLICT,
          `Destination table ${target.table_number} is currently ${target.floor_state} and cannot accept a transfer.`,
          409,
        );
      }

      const { rows: targetOpenSessions } = await db.query<{ id: string }>(
        `SELECT id FROM table_sessions WHERE org_id = $1 AND table_id = $2 AND status = 'OPEN' LIMIT 1`,
        [orgId, dto.targetTableId],
      );
      if (targetOpenSessions.length > 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          `Destination table ${target.table_number} already has an open session.`,
          409,
        );
      }

      const { rows: conflictingReservations } = await db.query<{ id: string; reserved_for: string }>(
        `SELECT id, reserved_for
         FROM table_reservations
         WHERE org_id = $1
           AND $2 = ANY(assigned_table_ids)
           AND status IN ('CONFIRMED', 'SEATED')
           AND reserved_for <= (NOW() + INTERVAL '60 minutes')
           AND (reserved_for + (GREATEST(COALESCE(duration_minutes, 90), 15) * INTERVAL '1 minute')) >= NOW()
         LIMIT 1`,
        [orgId, dto.targetTableId],
      );
      if (conflictingReservations.length > 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          `Destination table ${target.table_number} is reserved for an upcoming booking.`,
          409,
        );
      }

      // 1. Reassign open sessions & orders cleanly
      await db.query(
        `UPDATE table_sessions
         SET table_id = $3, updated_at = now()
         WHERE org_id = $1 AND status = 'OPEN' AND (id = $2 OR table_id = $4)`,
        [orgId, activeSessionId, dto.targetTableId, sourceTableId],
      );

      const movedOrdersRes = await db.query<{ id: string }>(
        `UPDATE orders
         SET table_id = $3, updated_at = now()
         WHERE org_id = $1
           AND (session_id = $2 OR table_id = $4)
           AND status NOT IN ('CANCELLED', 'BILLED', 'COMPLETED', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')
         RETURNING id`,
        [orgId, activeSessionId, dto.targetTableId, sourceTableId],
      );
      const movedOrderIds = (movedOrdersRes?.rows ?? []).map((r) => r.id);

      await db.query(
        `UPDATE order_items oi
         SET target_table_id = $3, updated_at = now()
         FROM orders o
         WHERE oi.order_id = o.id
           AND oi.org_id = o.org_id
           AND oi.org_id = $1
           AND oi.target_table_id = $2
           AND o.status NOT IN ('CANCELLED', 'BILLED', 'COMPLETED')`,
        [orgId, sourceTableId, dto.targetTableId],
      );

      // Re-link temporary guest tracking cleanly without unique conflicts
      await db.query(
        `INSERT INTO temp_customer_tables (org_id, outlet_id, temp_customer_id, table_id, status)
         SELECT org_id, outlet_id, temp_customer_id, $2, 'ACTIVE'
         FROM temp_customer_tables
         WHERE org_id = $1 AND table_id = $3 AND status = 'ACTIVE'
         ON CONFLICT (org_id, temp_customer_id, table_id)
         DO UPDATE SET status = 'ACTIVE', cleaned_at = NULL, updated_at = now()`,
        [orgId, dto.targetTableId, sourceTableId],
      );
      await db.query(
        `UPDATE temp_customer_tables
         SET status = 'CLEANED', cleaned_at = now(), updated_at = now()
         WHERE org_id = $1 AND table_id = $2 AND status = 'ACTIVE'`,
        [orgId, sourceTableId],
      );
      await db.query(
        `UPDATE temp_customers
         SET active_table_id = $2, updated_at = now()
         WHERE org_id = $1 AND active_table_id = $3 AND status = 'ACTIVE'`,
        [orgId, dto.targetTableId, sourceTableId],
      );

      // Determine whether any non-cancelled orders were ever placed on this session
      const { rows: sessionOrderCountRows } = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM orders
         WHERE org_id = $1 AND session_id = $2 AND status <> 'CANCELLED'`,
        [orgId, activeSessionId],
      );
      const hadPlacedOrders = Number(sessionOrderCountRows[0]?.cnt ?? movedOrderIds.length) > 0;
      const targetNextState =
        source.floor_state === TableFloorState.BILL_REQUESTED
          ? TableFloorState.BILL_REQUESTED
          : TableFloorState.OCCUPIED;
      const sourceNextState = hadPlacedOrders
        ? TableFloorState.DIRTY
        : TableFloorState.AVAILABLE;

      await db.query(
        `UPDATE tables
         SET floor_state = $3,
             active_session_id = $4,
             state_changed_at = now(),
             updated_at = now()
         WHERE id = $2 AND org_id = $1`,
        [orgId, dto.targetTableId, targetNextState, activeSessionId],
      );

      await db.query(
        `UPDATE tables
         SET floor_state = $3,
             active_session_id = NULL,
             state_changed_at = now(),
             updated_at = now()
         WHERE id = $2 AND org_id = $1`,
        [orgId, sourceTableId, sourceNextState],
      );

      const validActorUuid = TablesService.UUID_RE.test(actorId) ? actorId : null;
      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'TABLE_TRANSFERRED', 'table', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          sourceTableId,
          JSON.stringify({
            outlet_id: source.outlet_id,
            from_table_id: sourceTableId,
            from_table_number: source.table_number,
            to_table_id: dto.targetTableId,
            to_table_number: target.table_number,
            session_id: activeSessionId,
            moved_order_ids: movedOrderIds,
            source_next_state: sourceNextState,
            target_next_state: targetNextState,
            reason: dto.reason?.trim() || null,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.transferred', $3::jsonb)`,
        [
          orgId,
          dto.targetTableId,
          JSON.stringify({
            outlet_id: source.outlet_id,
            from_table_id: sourceTableId,
            from_table_number: source.table_number,
            to_table_id: dto.targetTableId,
            to_table_number: target.table_number,
            session_id: activeSessionId,
            source_floor_state: sourceNextState,
            target_floor_state: targetNextState,
            moved_order_ids: movedOrderIds,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'kds', $2, 'kds.sync_required', $3::jsonb)`,
        [
          orgId,
          dto.targetTableId,
          JSON.stringify({
            reason: 'TABLE_TRANSFERRED',
            outletId: source.outlet_id,
            fromTableId: sourceTableId,
            toTableId: dto.targetTableId,
          }),
        ],
      );

      return {
        transferred: true,
        fromTableId: sourceTableId,
        fromTableNumber: source.table_number,
        toTableId: dto.targetTableId,
        toTableNumber: target.table_number,
        sessionId: activeSessionId,
        sourceFloorState: sourceNextState,
        targetFloorState: targetNextState,
        movedOrderCount: movedOrderIds.length,
      };
    });
  }

  /**
   * Merges one or more secondary tables into a primary table for large parties.
   * Consolidates any secondary open sessions/orders onto the primary table's session
   * under deterministic ascending UUID ORDER BY id ASC FOR UPDATE locking.
   */
  async mergeTables(
    orgId: string,
    primaryTableId: string,
    dto: z.infer<typeof MergeTablesSchema>,
    actorId: string,
    staffOutletId?: string,
  ) {
    const secondaryIds = Array.from(new Set(dto.secondaryTableIds));
    if (secondaryIds.length === 0) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'Select at least one secondary table to merge.', 400);
    }
    if (secondaryIds.includes(primaryTableId)) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'A table cannot be merged into itself.', 400);
    }

    return withTenantContextRaw(orgId, async (db) => {
      const lockIds = [primaryTableId, ...secondaryIds].sort();
      const { rows: lockedTables } = await db.query<{
        id: string;
        org_id: string;
        outlet_id: string;
        table_number: string;
        capacity: number;
        floor_state: string;
        active_session_id: string | null;
        merged_into_table_id: string | null;
        qr_token_version: number;
        is_active: boolean;
      }>(
        `SELECT id, org_id, outlet_id, table_number, capacity, floor_state,
                active_session_id, merged_into_table_id, qr_token_version, is_active
         FROM tables
         WHERE org_id = $1 AND id = ANY($2::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, lockIds],
      );

      const primary = lockedTables.find((t) => t.id === primaryTableId);
      if (!primary || !primary.is_active) {
        throw domainError(ErrorCode.NOT_FOUND, 'Primary table not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, primary.outlet_id);

      if (primary.merged_into_table_id) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Primary table is itself merged into another table. Merge from the root table instead.',
          409,
        );
      }
      if (primary.floor_state === TableFloorState.DIRTY) {
        throw domainError(
          ErrorCode.CONFLICT,
          `Table ${primary.table_number} is currently DIRTY. Clean it before merging tables.`,
          409,
        );
      }

      const secondaryTables = secondaryIds.map((id) => {
        const tbl = lockedTables.find((t) => t.id === id);
        if (!tbl || !tbl.is_active) {
          throw domainError(ErrorCode.NOT_FOUND, `Secondary table ${id} not found.`, 404);
        }
        if (tbl.outlet_id !== primary.outlet_id) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'Cannot merge tables across different outlets.',
            400,
          );
        }
        if (tbl.merged_into_table_id && tbl.merged_into_table_id !== primaryTableId) {
          throw domainError(
            ErrorCode.CONFLICT,
            `Table ${tbl.table_number} is already merged into another table.`,
            409,
          );
        }
        if (tbl.floor_state === TableFloorState.DIRTY) {
          throw domainError(
            ErrorCode.CONFLICT,
            `Table ${tbl.table_number} is DIRTY and must be cleaned before merging.`,
            409,
          );
        }
        return tbl;
      });

      const { rows: grandchildren } = await db.query<{ id: string }>(
        `SELECT id FROM tables WHERE org_id = $1 AND merged_into_table_id = ANY($2::uuid[]) LIMIT 1`,
        [orgId, secondaryIds],
      );
      if (grandchildren.length > 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          'One or more selected secondary tables already have merged children. Unmerge them first.',
          409,
        );
      }

      const { rows: secondaryReservations } = await db.query<{ id: string }>(
        `SELECT id
         FROM table_reservations
         WHERE org_id = $1
           AND assigned_table_ids && $2::uuid[]
           AND status IN ('CONFIRMED', 'SEATED')
           AND reserved_for <= (NOW() + INTERVAL '60 minutes')
           AND (reserved_for + (GREATEST(COALESCE(duration_minutes, 90), 15) * INTERVAL '1 minute')) >= NOW()
         LIMIT 1`,
        [orgId, secondaryIds],
      );
      if (secondaryReservations.length > 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          'One or more selected secondary tables hold an active or upcoming reservation.',
          409,
        );
      }

      const { rows: secondaryBillingRows } = await db.query<{ id: string }>(
        `SELECT ts.id
         FROM table_sessions ts
         WHERE ts.org_id = $1
           AND ts.table_id = ANY($2::uuid[])
           AND ts.status = 'OPEN'
           AND (
             EXISTS (
               SELECT 1 FROM bill_splits bs
               WHERE bs.org_id = ts.org_id
                 AND bs.table_session_id = ts.id
                 AND bs.status IN ('OPEN', 'PAID')
             )
             OR EXISTS (
               SELECT 1 FROM payment_tenders pt
               WHERE pt.org_id = ts.org_id
                 AND pt.table_session_id = ts.id
             )
           )
         LIMIT 1`,
        [orgId, secondaryIds],
      );
      if (secondaryBillingRows.length > 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Cannot merge tables whose open sessions have active bill splits or partial payments.',
          409,
        );
      }

      // Ensure primary table has an OPEN session
      let primarySessionId = primary.active_session_id;
      if (primarySessionId) {
        const { rows: openPrimaryCheck } = await db.query<{ id: string }>(
          `SELECT id FROM table_sessions WHERE org_id = $1 AND id = $2 AND status = 'OPEN' LIMIT 1`,
          [orgId, primarySessionId],
        );
        if (openPrimaryCheck.length === 0) primarySessionId = null;
      }
      if (!primarySessionId) {
        const { rows: existingPrimarySess } = await db.query<{ id: string }>(
          `SELECT id
           FROM table_sessions
           WHERE org_id = $1 AND table_id = $2 AND status = 'OPEN'
           ORDER BY opened_at DESC LIMIT 1`,
          [orgId, primaryTableId],
        );
        primarySessionId = existingPrimarySess[0]?.id ?? null;
      }

      const combinedCapacity =
        primary.capacity + secondaryTables.reduce((sum, t) => sum + Number(t.capacity || 0), 0);

      if (!primarySessionId) {
        const mergedJoinCode = generateJoinCode();
        const { rows: createdSession } = await db.query<{ id: string }>(
          `INSERT INTO table_sessions (org_id, outlet_id, table_id, qr_token_version, pax, join_code)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [orgId, primary.outlet_id, primaryTableId, primary.qr_token_version, Math.min(20, Math.max(1, combinedCapacity)), mergedJoinCode],
        );
        primarySessionId = createdSession[0]!.id;
      }

      // Consolidate secondary open orders, temp customer pointers & close redundant secondary sessions
      await db.query(
        `UPDATE orders
         SET table_id = $2, session_id = $3, updated_at = now()
         WHERE org_id = $1
           AND table_id = ANY($4::uuid[])
           AND status NOT IN ('CANCELLED', 'BILLED', 'COMPLETED', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')`,
        [orgId, primaryTableId, primarySessionId, secondaryIds],
      );

      await db.query(
        `INSERT INTO temp_customer_tables (org_id, outlet_id, temp_customer_id, table_id, status)
         SELECT org_id, outlet_id, temp_customer_id, $2, 'ACTIVE'
         FROM temp_customer_tables
         WHERE org_id = $1 AND table_id = ANY($3::uuid[]) AND status = 'ACTIVE'
         ON CONFLICT (org_id, temp_customer_id, table_id)
         DO UPDATE SET status = 'ACTIVE', cleaned_at = NULL, updated_at = now()`,
        [orgId, primaryTableId, secondaryIds],
      );
      await db.query(
        `UPDATE temp_customer_tables
         SET status = 'CLEANED', cleaned_at = now(), updated_at = now()
         WHERE org_id = $1 AND table_id = ANY($2::uuid[]) AND status = 'ACTIVE'`,
        [orgId, secondaryIds],
      );
      await db.query(
        `UPDATE temp_customers
         SET active_table_id = $2, updated_at = now()
         WHERE org_id = $1 AND active_table_id = ANY($3::uuid[]) AND status = 'ACTIVE'`,
        [orgId, primaryTableId, secondaryIds],
      );
      await db.query(
        `UPDATE table_sessions
         SET status = 'CLOSED', closed_at = now(), updated_at = now()
         WHERE org_id = $1
           AND table_id = ANY($2::uuid[])
           AND status = 'OPEN'
           AND id <> $3`,
        [orgId, secondaryIds, primarySessionId],
      );

      const mergedFloorState =
        primary.floor_state === TableFloorState.BILL_REQUESTED
          ? TableFloorState.BILL_REQUESTED
          : TableFloorState.OCCUPIED;

      await db.query(
        `UPDATE tables
         SET floor_state = $3,
             active_session_id = $4,
             state_changed_at = CASE
               WHEN floor_state IN ('OCCUPIED', 'BILL_REQUESTED') AND active_session_id IS NOT NULL THEN state_changed_at
               ELSE now()
             END,
             updated_at = now()
         WHERE id = $2 AND org_id = $1`,
        [orgId, primaryTableId, mergedFloorState, primarySessionId],
      );

      await db.query(
        `UPDATE tables
         SET merged_into_table_id = $2,
             active_session_id = $3,
             floor_state = $4,
             state_changed_at = now(),
             updated_at = now()
         WHERE org_id = $1 AND id = ANY($5::uuid[])`,
        [orgId, primaryTableId, primarySessionId, mergedFloorState, secondaryIds],
      );

      const validActorUuid = TablesService.UUID_RE.test(actorId) ? actorId : null;
      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'TABLES_MERGED', 'table', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          primaryTableId,
          JSON.stringify({
            outlet_id: primary.outlet_id,
            primary_table_id: primaryTableId,
            primary_table_number: primary.table_number,
            secondary_table_ids: secondaryIds,
            secondary_table_numbers: secondaryTables.map((t) => t.table_number),
            primary_session_id: primarySessionId,
            combined_capacity: combinedCapacity,
            reason: dto.reason?.trim() || null,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.merged', $3::jsonb)`,
        [
          orgId,
          primaryTableId,
          JSON.stringify({
            outlet_id: primary.outlet_id,
            primary_table_id: primaryTableId,
            primary_table_number: primary.table_number,
            secondary_table_ids: secondaryIds,
            secondary_table_numbers: secondaryTables.map((t) => t.table_number),
            primary_session_id: primarySessionId,
            floor_state: mergedFloorState,
            combined_capacity: combinedCapacity,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'kds', $2, 'kds.sync_required', $3::jsonb)`,
        [
          orgId,
          primaryTableId,
          JSON.stringify({
            reason: 'TABLES_MERGED',
            outletId: primary.outlet_id,
            primaryTableId,
            secondaryTableIds: secondaryIds,
          }),
        ],
      );

      return {
        merged: true,
        primaryTableId,
        primaryTableNumber: primary.table_number,
        secondaryTableIds: secondaryIds,
        secondaryTableNumbers: secondaryTables.map((t) => t.table_number),
        primarySessionId,
        floorState: mergedFloorState,
        combinedCapacity,
      };
    });
  }

  /**
   * Detaches merged secondary tables from a primary table and resets them to AVAILABLE.
   */
  async unmergeTables(
    orgId: string,
    primaryTableId: string,
    dto: z.infer<typeof UnmergeTablesSchema>,
    actorId: string,
    staffOutletId?: string,
  ) {
    return withTenantContextRaw(orgId, async (db) => {
      const { rows: lockedRows } = await db.query<{
        id: string;
        outlet_id: string;
        table_number: string;
        merged_into_table_id: string | null;
      }>(
        `SELECT id, outlet_id, table_number, merged_into_table_id
         FROM tables
         WHERE org_id = $1 AND (id = $2 OR merged_into_table_id = $2)
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, primaryTableId],
      );

      const primary = lockedRows.find((r) => r.id === primaryTableId);
      if (!primary) {
        throw domainError(ErrorCode.NOT_FOUND, 'Primary table not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, primary.outlet_id);

      const children = lockedRows.filter((r) => r.merged_into_table_id === primaryTableId);
      const requestedSet = dto.secondaryTableIds?.length ? new Set(dto.secondaryTableIds) : null;
      const toUnmerge = requestedSet
        ? children.filter((c) => requestedSet.has(c.id))
        : children;

      if (toUnmerge.length === 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          'No matching merged secondary tables found to unmerge.',
          409,
        );
      }

      const unmergedIds = toUnmerge.map((c) => c.id);
      await db.query(
        `UPDATE tables
         SET merged_into_table_id = NULL,
             active_session_id = NULL,
             floor_state = 'AVAILABLE',
             state_changed_at = now(),
             updated_at = now()
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, unmergedIds],
      );

      const validActorUuid = TablesService.UUID_RE.test(actorId) ? actorId : null;
      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'TABLES_UNMERGED', 'table', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          primaryTableId,
          JSON.stringify({
            outlet_id: primary.outlet_id,
            primary_table_id: primaryTableId,
            unmerged_table_ids: unmergedIds,
            unmerged_table_numbers: toUnmerge.map((c) => c.table_number),
            reason: dto.reason?.trim() || null,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
        [
          orgId,
          primaryTableId,
          JSON.stringify({
            outlet_id: primary.outlet_id,
            table_id: primaryTableId,
            unmerged_table_ids: unmergedIds,
            floor_state: 'AVAILABLE',
          }),
        ],
      );

      return {
        unmerged: true,
        primaryTableId,
        unmergedTableIds: unmergedIds,
        unmergedTableNumbers: toUnmerge.map((c) => c.table_number),
      };
    });
  }

  async closeSession(orgId: string, sessionId: string, staffOutletId?: string) {
    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<{ id: string; outlet_id: string }>(
        `SELECT id, outlet_id FROM table_sessions WHERE org_id = $1 AND id = $2 AND status = 'OPEN'`,
        [orgId, sessionId],
      );
      if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Open session not found.', 404);
      assertStaffOutletAccess(staffOutletId, rows[0].outlet_id);

      const { rowCount } = await db.query(
        `UPDATE table_sessions
         SET status = 'CLOSED', closed_at = now(), updated_at = now()
         WHERE org_id = $1 AND id = $2 AND status = 'OPEN'`,
        [orgId, sessionId],
      );
      if (!rowCount) throw domainError(ErrorCode.NOT_FOUND, 'Open session not found.', 404);
    });
  }
}
