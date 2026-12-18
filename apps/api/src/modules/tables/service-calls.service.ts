import { Injectable } from '@nestjs/common';
import { ZodValidationException } from 'nestjs-zod';
import { ErrorCode } from '@dineflow/contracts';
import type { PoolClient } from 'pg';
import { domainError } from '../../common/errors/domain-error.js';
import { assertStaffOutletAccess, resolveScopedOutletId } from '../../common/utils/outlet-scope.utils.js';
import { assertCustomerAccessScope, type CustomerAccessScope } from '../../common/utils/ownership.utils.js';
import { pgUuid } from '../../common/utils/zod.utils.js';
import { withTenantContextRaw } from '../../db/client.js';
import {
  CreateServiceCallSchema,
  CustomerServiceCallsQuerySchema,
  SERVICE_CALL_REASONS,
  type CreateServiceCallDto,
  type CustomerServiceCallsQueryDto,
  type ServiceCallsQueryDto,
} from './service-calls.dto.js';

export type ServiceCallStatus = 'PENDING' | 'ACKNOWLEDGED' | 'RESOLVED' | 'CANCELLED';

const RECALL_COOLDOWN_SECONDS = 600;
const CANONICAL_REASON_SET = new Set<string>(SERVICE_CALL_REASONS);

export interface ServiceCallRecord {
  id: string;
  orgId: string;
  outletId: string;
  tableId: string;
  sessionId: string | null;
  tableNumber: string;
  section: string;
  dinerLabel: string | null;
  reasons: string[];
  reason: string;
  message: string | null;
  note: string | null;
  status: ServiceCallStatus;
  acknowledgedByStaffId: string | null;
  acknowledgedByName: string | null;
  acknowledgedAt: string | null;
  recallCount: number;
  recalledAt: string | null;
  canRecallAt: string | null;
  resolvedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ServiceCallDbRow {
  id: string;
  org_id: string;
  outlet_id: string;
  table_id: string;
  session_id: string | null;
  table_number: string;
  section: string | null;
  customer_id: string | null;
  temp_customer_id: string | null;
  diner_label: string | null;
  reasons: string[] | null;
  reason: string;
  message: string | null;
  status: ServiceCallStatus;
  acknowledged_by_staff_id: string | null;
  acknowledged_by_name?: string | null;
  acknowledged_at: Date | string | null;
  recall_count?: number | null;
  recalled_at?: Date | string | null;
  resolved_by_staff_id: string | null;
  resolved_at: Date | string | null;
  cancelled_at?: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function mapServiceCallRow(row: ServiceCallDbRow): ServiceCallRecord {
  const reasons = Array.isArray(row.reasons)
    ? row.reasons.map((item) => item.trim()).filter(Boolean)
    : [];
  if (reasons.length === 0 && row.reason?.trim()) {
    reasons.push(row.reason.trim());
  }
  const createdAt = toIsoString(row.created_at) ?? new Date().toISOString();
  const recalledAt = toIsoString(row.recalled_at);
  const recallBaseMs = new Date(recalledAt ?? createdAt).getTime();
  const canRecallAt =
    (row.status === 'PENDING' || row.status === 'ACKNOWLEDGED') && Number.isFinite(recallBaseMs)
      ? new Date(recallBaseMs + RECALL_COOLDOWN_SECONDS * 1000).toISOString()
      : null;

  return {
    id: row.id,
    orgId: row.org_id,
    outletId: row.outlet_id,
    tableId: row.table_id,
    sessionId: row.session_id,
    tableNumber: row.table_number,
    section: row.section?.trim() || 'Main',
    dinerLabel: row.diner_label ?? null,
    reasons,
    reason: row.reason,
    message: row.message ?? null,
    note: row.message ?? null,
    status: row.status,
    acknowledgedByStaffId: row.acknowledged_by_staff_id ?? null,
    acknowledgedByName: row.acknowledged_by_name?.trim() || null,
    acknowledgedAt: toIsoString(row.acknowledged_at),
    recallCount: Math.max(0, Number(row.recall_count ?? 0) || 0),
    recalledAt,
    canRecallAt,
    resolvedAt: toIsoString(row.resolved_at),
    cancelledAt: toIsoString(row.cancelled_at),
    createdAt,
    updatedAt: toIsoString(row.updated_at) ?? createdAt,
  };
}

function buildServiceCallOutboxPayload(record: ServiceCallRecord): Record<string, unknown> {
  return {
    id: record.id,
    orgId: record.orgId,
    outletId: record.outletId,
    outlet_id: record.outletId,
    tableId: record.tableId,
    table_id: record.tableId,
    tableNumber: record.tableNumber,
    table_number: record.tableNumber,
    section: record.section,
    sessionId: record.sessionId,
    session_id: record.sessionId,
    dinerLabel: record.dinerLabel,
    reasons: record.reasons,
    reason: record.reason,
    message: record.message,
    note: record.note,
    status: record.status,
    acknowledgedByStaffId: record.acknowledgedByStaffId,
    acknowledgedByName: record.acknowledgedByName,
    acknowledgedAt: record.acknowledgedAt,
    recallCount: record.recallCount,
    recalledAt: record.recalledAt,
    canRecallAt: record.canRecallAt,
    resolvedAt: record.resolvedAt,
    cancelledAt: record.cancelledAt,
    createdAt: record.createdAt,
  };
}

function parseUuidOrThrow(rawId: string, label: string): string {
  const parsed = pgUuid().safeParse(rawId);
  if (!parsed.success) {
    throw domainError(ErrorCode.VALIDATION_ERROR, `Invalid ${label} ID format.`, 400);
  }
  return parsed.data;
}

function normalizeReasonsAndMessage(dto: CreateServiceCallDto): {
  reasons: string[];
  reason: string;
  message: string | null;
} {
  const deduped = new Set<string>();
  for (const item of dto.reasons ?? []) {
    const trimmed = item.trim();
    if (trimmed) deduped.add(trimmed.slice(0, 80));
  }
  const explicitReason = dto.reason?.trim() ?? '';
  if (deduped.size === 0 && explicitReason) {
    deduped.add(explicitReason.slice(0, 80));
  }

  const trimmedNote = dto.note?.trim() ?? '';
  const trimmedMessage = dto.message?.trim() ?? '';
  const message = (trimmedNote || trimmedMessage)
    ? (trimmedNote ? trimmedNote.slice(0, 160) : trimmedMessage.slice(0, 300))
    : null;

  if (deduped.size === 0 && message) {
    deduped.add('ASSISTANCE');
  }

  const reasons = [...deduped];
  const isAllCanonical =
    reasons.length > 0 && reasons.every((item) => CANONICAL_REASON_SET.has(item));
  const reasonSummary = (
    isAllCanonical
      ? reasons[0]
      : explicitReason || (reasons.length > 0 ? reasons.join(', ') : null) || message || 'ASSISTANCE'
  )!.slice(0, 160);

  return {
    reasons,
    reason: reasonSummary,
    message,
  };
}

@Injectable()
export class ServiceCallsService {
  /**
   * Creates a real-time table service call (e.g., Water, Cutlery, custom note)
   * scoped strictly to an open table session that the caller belongs to.
   * Writes an `outbox_events` row in the same transaction so Captain/Waiter
   * consoles receive the alert live over Socket.IO.
   */
  async createServiceCall(
    orgId: string,
    dto: CreateServiceCallDto,
    _actorId: string,
    accessScope: CustomerAccessScope,
  ): Promise<ServiceCallRecord> {
    const parsedDto = CreateServiceCallSchema.safeParse(dto);
    if (!parsedDto.success) {
      throw new ZodValidationException(parsedDto.error);
    }
    const validDto = parsedDto.data;
    const sessionId = validDto.session_id ?? validDto.sessionId;
    if (!sessionId) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'session_id is required.', 400);
    }
    const requestedTableId = validDto.table_id ?? validDto.tableId;
    const normalized = normalizeReasonsAndMessage(validDto);

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: sessionRows } = await db.query<{
        session_id: string;
        org_id: string;
        outlet_id: string;
        table_id: string;
        status: string;
        customer_id: string | null;
        temp_customer_id: string | null;
        table_number: string;
        section: string | null;
      }>(
        `SELECT ts.id AS session_id,
                ts.org_id,
                ts.outlet_id,
                ts.table_id,
                ts.status,
                ts.customer_id,
                ts.temp_customer_id,
                t.table_number,
                t.section
         FROM table_sessions ts
         JOIN tables t ON t.id = ts.table_id AND t.org_id = ts.org_id
         WHERE ts.id = $1::uuid AND ts.org_id = $2::uuid
         FOR UPDATE OF ts`,
        [sessionId, orgId],
      );

      const session = sessionRows[0];
      if (!session) {
        throw domainError(ErrorCode.NOT_FOUND, 'Table session not found.', 404);
      }
      if (session.status !== 'OPEN') {
        throw domainError(ErrorCode.CONFLICT, 'Table session is already closed.', 409);
      }
      if (requestedTableId && requestedTableId !== session.table_id) {
        throw domainError(ErrorCode.FORBIDDEN, 'Table does not match the active session.', 403);
      }

      const callerCustomerId = accessScope.customerId ?? null;
      const callerTempCustomerId = accessScope.tempCustomerId ?? null;

      // Reject guest tokens bound to a different session before checking participant rows.
      if (accessScope.sessionId && accessScope.sessionId !== session.session_id) {
        throw domainError(ErrorCode.FORBIDDEN, 'Access denied for this table session.', 403);
      }

      let dinerLabel: string | null = null;
      let isActiveParticipant = false;
      if (callerCustomerId || callerTempCustomerId) {
        const { rows: partRows } = await db.query<{ display_label: string | null }>(
          `SELECT display_label
           FROM table_session_participants
           WHERE org_id = $1::uuid
             AND table_session_id = $2::uuid
             AND status = 'ACTIVE'
             AND (
               ($3::uuid IS NOT NULL AND (customer_id = $3::uuid OR diner_key = 'customer:' || $3::text))
               OR ($4::uuid IS NOT NULL AND (temp_customer_id = $4::uuid OR diner_key = 'temp:' || $4::text))
             )
           LIMIT 1`,
          [orgId, session.session_id, callerCustomerId, callerTempCustomerId],
        );
        if (partRows[0]) {
          isActiveParticipant = true;
          dinerLabel = partRows[0].display_label ?? null;
        }
      }

      if (!isActiveParticipant) {
        assertCustomerAccessScope(accessScope, {
          customer_id: session.customer_id,
          temp_customer_id: session.temp_customer_id,
          session_id: session.session_id,
          is_session_check: true,
        });
      }

      const { rows: insertedRows } = await db.query<ServiceCallDbRow>(
        `INSERT INTO service_calls (
           org_id,
           outlet_id,
           table_id,
           session_id,
           table_number,
           section,
           customer_id,
           temp_customer_id,
           diner_label,
           reasons,
           reason,
           message,
           status
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7::uuid, $8::uuid, $9, $10::text[], $11, $12, 'PENDING')
         RETURNING *`,
        [
          orgId,
          session.outlet_id,
          session.table_id,
          session.session_id,
          session.table_number,
          session.section ?? 'Main',
          callerCustomerId,
          callerTempCustomerId,
          dinerLabel,
          normalized.reasons,
          normalized.reason,
          normalized.message,
        ],
      );

      const inserted = insertedRows[0];
      if (!inserted) {
        throw domainError(ErrorCode.INTERNAL_ERROR, 'Failed to create service call.', 500);
      }
      const created = mapServiceCallRow(inserted);
      await this.writeOutboxEvent(db, orgId, created.id, 'service_call.created', created);
      return created;
    });
  }

  /**
   * Lists all service calls for the caller's OPEN table session(s), strictly scoped
   * to the caller (`customer_id` / `temp_customer_id`, or `session_id` only for legacy
   * unattributed rows in non-communal outlets). Returns empty once session closes.
   */
  async listCustomerServiceCalls(
    orgId: string,
    accessScope: CustomerAccessScope,
    query: CustomerServiceCallsQueryDto = {},
  ): Promise<ServiceCallRecord[]> {
    const parsedQuery = CustomerServiceCallsQuerySchema.safeParse(query ?? {});
    if (!parsedQuery.success) {
      throw new ZodValidationException(parsedQuery.error);
    }

    const requestedSessionId = parsedQuery.data.session_id ?? parsedQuery.data.sessionId ?? null;
    const callerCustomerId = accessScope.customerId ?? null;
    const callerTempCustomerId = accessScope.tempCustomerId ?? null;
    const scopeSessionId = accessScope.sessionId ?? null;

    if (!callerCustomerId && !callerTempCustomerId && !scopeSessionId) {
      return [];
    }

    return withTenantContextRaw(orgId, async (db) => {
      if (requestedSessionId) {
        const { rows: sRows } = await db.query<{
          id: string;
          customer_id: string | null;
          temp_customer_id: string | null;
          status: string;
          table_sharing_mode: string | null;
          is_participant: boolean;
        }>(
          `SELECT ts.id,
                  ts.customer_id,
                  ts.temp_customer_id,
                  ts.status,
                  ou.table_sharing_mode,
                  EXISTS (
                    SELECT 1 FROM table_session_participants tsp
                    WHERE tsp.org_id = ts.org_id
                      AND tsp.table_session_id = ts.id
                      AND tsp.status = 'ACTIVE'
                      AND (
                        ($3::uuid IS NOT NULL AND (tsp.customer_id = $3::uuid OR tsp.diner_key = 'customer:' || $3::text))
                        OR ($4::uuid IS NOT NULL AND (tsp.temp_customer_id = $4::uuid OR tsp.diner_key = 'temp:' || $4::text))
                      )
                  ) AS is_participant
           FROM table_sessions ts
           LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
           WHERE ts.id = $1::uuid AND ts.org_id = $2::uuid`,
          [requestedSessionId, orgId, callerCustomerId, callerTempCustomerId],
        );
        const sess = sRows[0];
        if (!sess) {
          return [];
        }
        if (!sess.is_participant) {
          assertCustomerAccessScope(accessScope, {
            session_id: sess.id,
            session_customer_id: sess.customer_id,
            session_temp_customer_id: sess.temp_customer_id,
            table_sharing_mode: sess.table_sharing_mode,
            is_session_check: true,
          });
        }
        if (sess.status !== 'OPEN') {
          return [];
        }
      }

      const { rows } = await db.query<ServiceCallDbRow>(
        `SELECT sc.*
         FROM service_calls sc
         JOIN table_sessions ts ON ts.id = sc.session_id AND ts.org_id = sc.org_id
         LEFT JOIN outlets ou ON ou.id = sc.outlet_id AND ou.org_id = sc.org_id
         WHERE sc.org_id = $1::uuid
           AND ts.status = 'OPEN'
           AND ($2::uuid IS NULL OR sc.session_id = $2::uuid)
           AND (
             ($3::uuid IS NOT NULL AND sc.customer_id = $3::uuid)
             OR ($4::uuid IS NOT NULL AND sc.temp_customer_id = $4::uuid)
             OR (
               sc.customer_id IS NULL
               AND sc.temp_customer_id IS NULL
               AND COALESCE(ou.table_sharing_mode, 'PRIVATE_PARTY') <> 'SHARED_COMMUNAL'
               AND (
                 ($5::uuid IS NOT NULL AND sc.session_id = $5::uuid)
                 OR ($3::uuid IS NOT NULL AND ts.customer_id = $3::uuid)
                 OR ($4::uuid IS NOT NULL AND ts.temp_customer_id = $4::uuid)
               )
             )
           )
           AND NOT EXISTS (
             SELECT 1
             FROM table_session_participants tsp_cleared
             WHERE tsp_cleared.org_id = sc.org_id
               AND tsp_cleared.table_session_id = sc.session_id
               AND tsp_cleared.status <> 'ACTIVE'
               AND (
                 ($3::uuid IS NOT NULL AND (tsp_cleared.customer_id = $3::uuid OR tsp_cleared.diner_key = 'customer:' || $3::text))
                 OR ($4::uuid IS NOT NULL AND (tsp_cleared.temp_customer_id = $4::uuid OR tsp_cleared.diner_key = 'temp:' || $4::text))
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM table_session_participants tsp_active
                 WHERE tsp_active.org_id = sc.org_id
                   AND tsp_active.table_session_id = sc.session_id
                   AND tsp_active.status = 'ACTIVE'
                   AND (
                     ($3::uuid IS NOT NULL AND (tsp_active.customer_id = $3::uuid OR tsp_active.diner_key = 'customer:' || $3::text))
                     OR ($4::uuid IS NOT NULL AND (tsp_active.temp_customer_id = $4::uuid OR tsp_active.diner_key = 'temp:' || $4::text))
                   )
               )
           )
         ORDER BY sc.created_at DESC
         LIMIT 100`,
        [orgId, requestedSessionId, callerCustomerId, callerTempCustomerId, scopeSessionId],
      );

      return rows.map(mapServiceCallRow);
    });
  }

  /**
   * Cancels an active service call belonging to the caller.
   * Locks the row FOR UPDATE, enforces caller ownership via assertCustomerAccessScope,
   * verifies cancellable status (PENDING/OPEN/ACKNOWLEDGED), and emits `service_call.cancelled`
   * to outbox_events in the same transaction so Captain/Waiter Bells update immediately.
   */
  async cancelServiceCall(
    orgId: string,
    rawCallId: string,
    accessScope: CustomerAccessScope,
  ): Promise<ServiceCallRecord> {
    const callId = parseUuidOrThrow(rawCallId, 'service call');

    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<
        ServiceCallDbRow & {
          session_customer_id: string | null;
          session_temp_customer_id: string | null;
          session_status: string | null;
          table_sharing_mode: string | null;
        }
      >(
        `SELECT sc.*,
                ts.customer_id AS session_customer_id,
                ts.temp_customer_id AS session_temp_customer_id,
                ts.status AS session_status,
                ou.table_sharing_mode
         FROM service_calls sc
         LEFT JOIN table_sessions ts ON ts.id = sc.session_id AND ts.org_id = sc.org_id
         LEFT JOIN outlets ou ON ou.id = sc.outlet_id AND ou.org_id = sc.org_id
         WHERE sc.id = $1::uuid AND sc.org_id = $2::uuid
         FOR UPDATE OF sc`,
        [callId, orgId],
      );

      const existing = rows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }

      assertCustomerAccessScope(accessScope, {
        session_id: existing.session_id,
        customer_id: existing.customer_id,
        temp_customer_id: existing.temp_customer_id,
        session_customer_id: existing.session_customer_id,
        session_temp_customer_id: existing.session_temp_customer_id,
        table_sharing_mode: existing.table_sharing_mode,
        is_session_check: false,
      });

      if (existing.session_status && existing.session_status !== 'OPEN') {
        throw domainError(ErrorCode.CONFLICT, 'Table session is already closed.', 409);
      }
      if (existing.status === 'RESOLVED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call is already resolved.', 409);
      }
      if (existing.status === 'CANCELLED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call is already cancelled.', 409);
      }
      const statusUpper = String(existing.status).toUpperCase();
      if (statusUpper !== 'PENDING' && statusUpper !== 'OPEN' && statusUpper !== 'ACKNOWLEDGED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call cannot be cancelled in its current state.', 409);
      }

      const { rows: updatedRows } = await db.query<ServiceCallDbRow>(
        `UPDATE service_calls
         SET status = 'CANCELLED',
             cancelled_at = COALESCE(cancelled_at, now()),
             updated_at = now()
         WHERE id = $1::uuid AND org_id = $2::uuid
         RETURNING *`,
        [callId, orgId],
      );

      const updatedRow = updatedRows[0];
      if (!updatedRow) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }

      const updated = mapServiceCallRow(updatedRow);
      await this.writeOutboxEvent(db, orgId, updated.id, 'service_call.cancelled', updated);
      return updated;
    });
  }

  async recallServiceCall(
    orgId: string,
    rawCallId: string,
    accessScope: CustomerAccessScope,
  ): Promise<ServiceCallRecord> {
    const callId = parseUuidOrThrow(rawCallId, 'service call');

    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<
        ServiceCallDbRow & {
          session_customer_id: string | null;
          session_temp_customer_id: string | null;
          session_status: string | null;
          table_sharing_mode: string | null;
          elapsed_seconds: number | string | null;
        }
      >(
        `SELECT sc.*,
                ts.customer_id AS session_customer_id,
                ts.temp_customer_id AS session_temp_customer_id,
                ts.status AS session_status,
                ou.table_sharing_mode,
                EXTRACT(EPOCH FROM (now() - COALESCE(sc.recalled_at, sc.created_at)))::double precision AS elapsed_seconds
         FROM service_calls sc
         LEFT JOIN table_sessions ts ON ts.id = sc.session_id AND ts.org_id = sc.org_id
         LEFT JOIN outlets ou ON ou.id = sc.outlet_id AND ou.org_id = sc.org_id
         WHERE sc.id = $1::uuid AND sc.org_id = $2::uuid
         FOR UPDATE OF sc`,
        [callId, orgId],
      );

      const existing = rows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }

      assertCustomerAccessScope(accessScope, {
        session_id: existing.session_id,
        customer_id: existing.customer_id,
        temp_customer_id: existing.temp_customer_id,
        session_customer_id: existing.session_customer_id,
        session_temp_customer_id: existing.session_temp_customer_id,
        table_sharing_mode: existing.table_sharing_mode,
        is_session_check: false,
      });

      if (existing.session_status && existing.session_status !== 'OPEN') {
        throw domainError(ErrorCode.CONFLICT, 'Table session is already closed.', 409);
      }
      if (existing.status === 'RESOLVED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call is already resolved.', 409);
      }
      if (existing.status === 'CANCELLED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call is already cancelled.', 409);
      }

      const elapsedSeconds = Math.max(0, Number(existing.elapsed_seconds ?? 0) || 0);
      if (elapsedSeconds < RECALL_COOLDOWN_SECONDS) {
        const retryAfterSeconds = Math.max(1, Math.ceil(RECALL_COOLDOWN_SECONDS - elapsedSeconds));
        throw domainError(
          ErrorCode.RECALL_COOLDOWN,
          'You can recall staff once 10 minutes have passed.',
          429,
          { retryAfterSeconds },
        );
      }

      const { rows: updatedRows } = await db.query<ServiceCallDbRow>(
        `UPDATE service_calls
         SET status = 'PENDING',
             acknowledged_by_staff_id = NULL,
             recall_count = recall_count + 1,
             recalled_at = now(),
             updated_at = now()
         WHERE id = $1::uuid AND org_id = $2::uuid
         RETURNING *`,
        [callId, orgId],
      );

      const updatedRow = updatedRows[0];
      if (!updatedRow) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }

      const updated = mapServiceCallRow(updatedRow);
      await this.writeOutboxEvent(db, orgId, updated.id, 'table.waiter_call_recalled', updated);
      return updated;
    });
  }

  /**
   * Lists waiter/service calls for an outlet (defaults to ACTIVE = PENDING + ACKNOWLEDGED).
   */
  async listServiceCalls(
    orgId: string,
    staffOutletId: string | undefined,
    query: ServiceCallsQueryDto,
  ): Promise<ServiceCallRecord[]> {
    const requestedOutletId = query.outlet_id ?? query.outletId;
    const scopedOutletId = resolveScopedOutletId(staffOutletId, requestedOutletId);
    const statusFilter = query.status ?? 'ACTIVE';

    return withTenantContextRaw(orgId, async (db) => {
      const params: unknown[] = [orgId];
      const conditions: string[] = ['sc.org_id = $1::uuid'];

      if (scopedOutletId) {
        params.push(scopedOutletId);
        conditions.push(`sc.outlet_id = $${params.length}::uuid`);
      }

      if (statusFilter === 'ACTIVE') {
        conditions.push(`sc.status IN ('PENDING', 'ACKNOWLEDGED')`);
        conditions.push(`(sc.session_id IS NULL OR ts.status = 'OPEN')`);
      } else if (statusFilter !== 'ALL') {
        params.push(statusFilter);
        conditions.push(`sc.status = $${params.length}`);
      }

      const { rows } = await db.query<ServiceCallDbRow>(
        `SELECT sc.*
         FROM service_calls sc
         LEFT JOIN table_sessions ts ON ts.id = sc.session_id AND ts.org_id = sc.org_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY CASE WHEN sc.status = 'PENDING' THEN 0 ELSE 1 END, sc.created_at DESC
         LIMIT 100`,
        params,
      );

      return rows.map(mapServiceCallRow);
    });
  }

  async acknowledgeServiceCall(
    orgId: string,
    rawCallId: string,
    staffId: string,
    staffOutletId: string | undefined,
  ): Promise<ServiceCallRecord> {
    const callId = parseUuidOrThrow(rawCallId, 'service call');

    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<ServiceCallDbRow>(
        `SELECT * FROM service_calls WHERE id = $1::uuid AND org_id = $2::uuid FOR UPDATE`,
        [callId, orgId],
      );
      const existing = rows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, existing.outlet_id);

      if (existing.status === 'RESOLVED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call is already resolved.', 409);
      }
      if (existing.status === 'CANCELLED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call was cancelled by the diner.', 409);
      }
      if (existing.status === 'ACKNOWLEDGED') {
        if (existing.acknowledged_by_staff_id && existing.acknowledged_by_staff_id !== staffId) {
          let claimedByName = existing.acknowledged_by_name?.trim() || null;
          if (!claimedByName) {
            const { rows: claimerRows } = await db.query<{ display_name: string | null }>(
              `SELECT COALESCE(NULLIF(btrim(display_name), ''), NULLIF(btrim(email), '')) AS display_name
               FROM staff_users
               WHERE id = $1::uuid AND org_id = $2::uuid
               LIMIT 1`,
              [existing.acknowledged_by_staff_id, orgId],
            );
            claimedByName = claimerRows?.[0]?.display_name?.trim() || null;
          }
          throw domainError(
            ErrorCode.ALREADY_ACKNOWLEDGED,
            claimedByName
              ? `Already acknowledged by ${claimedByName}`
              : 'Already acknowledged by another staff member.',
            409,
            {
              acknowledgedByStaffId: existing.acknowledged_by_staff_id,
              ...(claimedByName ? { acknowledgedByName: claimedByName } : {}),
            },
          );
        }
        return mapServiceCallRow(existing);
      }

      const { rows: staffRows } = await db.query<{ display_name: string | null }>(
        `SELECT COALESCE(NULLIF(btrim(display_name), ''), NULLIF(btrim(email), '')) AS display_name
         FROM staff_users
         WHERE id = $1::uuid AND org_id = $2::uuid
         LIMIT 1`,
        [staffId, orgId],
      );
      const staffName = staffRows?.[0]?.display_name?.trim() || null;

      const { rows: updatedRows } = await db.query<ServiceCallDbRow>(
        `UPDATE service_calls
         SET status = 'ACKNOWLEDGED',
             acknowledged_by_staff_id = $1::uuid,
             acknowledged_by_name = COALESCE($2::text, acknowledged_by_name),
             acknowledged_at = now(),
             updated_at = now()
         WHERE id = $3::uuid AND org_id = $4::uuid
         RETURNING *`,
        [staffId, staffName, callId, orgId],
      );

      const updatedRow = updatedRows[0];
      if (!updatedRow) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }
      const updated = mapServiceCallRow(updatedRow);
      await this.writeOutboxEvent(db, orgId, updated.id, 'service_call.acknowledged', updated);
      return updated;
    });
  }

  async unclaimServiceCall(
    orgId: string,
    rawCallId: string,
    staffId: string,
    staffOutletId: string | undefined,
    staffRole?: string,
  ): Promise<ServiceCallRecord> {
    const callId = parseUuidOrThrow(rawCallId, 'service call');

    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<ServiceCallDbRow>(
        `SELECT * FROM service_calls WHERE id = $1::uuid AND org_id = $2::uuid FOR UPDATE`,
        [callId, orgId],
      );
      const existing = rows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, existing.outlet_id);

      if (existing.status === 'RESOLVED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call is already resolved.', 409);
      }
      if (existing.status === 'CANCELLED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call was cancelled by the diner.', 409);
      }
      if (existing.status === 'PENDING') {
        return mapServiceCallRow(existing);
      }

      const roleUpper = String(staffRole ?? '').toUpperCase();
      const canRelease =
        !existing.acknowledged_by_staff_id ||
        existing.acknowledged_by_staff_id === staffId ||
        roleUpper === 'MANAGER' ||
        roleUpper === 'OWNER';
      if (!canRelease) {
        throw domainError(
          ErrorCode.FORBIDDEN,
          'Only the claiming staff member or a manager can release this request.',
          403,
        );
      }

      const { rows: updatedRows } = await db.query<ServiceCallDbRow>(
        `UPDATE service_calls
         SET status = 'PENDING',
             acknowledged_by_staff_id = NULL,
             acknowledged_by_name = NULL,
             acknowledged_at = NULL,
             updated_at = now()
         WHERE id = $1::uuid AND org_id = $2::uuid
         RETURNING *`,
        [callId, orgId],
      );

      const updatedRow = updatedRows[0];
      if (!updatedRow) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }
      const updated = mapServiceCallRow(updatedRow);
      await this.writeOutboxEvent(db, orgId, updated.id, 'service_call.unclaimed', updated);
      return updated;
    });
  }

  async resolveServiceCall(
    orgId: string,
    rawCallId: string,
    staffId: string,
    staffOutletId: string | undefined,
  ): Promise<ServiceCallRecord> {
    const callId = parseUuidOrThrow(rawCallId, 'service call');

    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<ServiceCallDbRow>(
        `SELECT * FROM service_calls WHERE id = $1::uuid AND org_id = $2::uuid FOR UPDATE`,
        [callId, orgId],
      );
      const existing = rows[0];
      if (!existing) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, existing.outlet_id);

      if (existing.status === 'RESOLVED') {
        return mapServiceCallRow(existing);
      }
      if (existing.status === 'CANCELLED') {
        throw domainError(ErrorCode.CONFLICT, 'Service call was cancelled by the diner.', 409);
      }

      const { rows: updatedRows } = await db.query<ServiceCallDbRow>(
        `UPDATE service_calls
         SET status = 'RESOLVED',
             acknowledged_by_staff_id = COALESCE(acknowledged_by_staff_id, $1::uuid),
             acknowledged_at = COALESCE(acknowledged_at, now()),
             resolved_by_staff_id = $1::uuid,
             resolved_at = now(),
             updated_at = now()
         WHERE id = $2::uuid AND org_id = $3::uuid
         RETURNING *`,
        [staffId, callId, orgId],
      );

      const updatedRow = updatedRows[0];
      if (!updatedRow) {
        throw domainError(ErrorCode.NOT_FOUND, 'Service call not found.', 404);
      }
      const updated = mapServiceCallRow(updatedRow);
      await this.writeOutboxEvent(db, orgId, updated.id, 'service_call.resolved', updated);
      return updated;
    });
  }

  private async writeOutboxEvent(
    db: PoolClient,
    orgId: string,
    callId: string,
    eventType:
      | 'service_call.created'
      | 'service_call.acknowledged'
      | 'service_call.unclaimed'
      | 'service_call.resolved'
      | 'service_call.cancelled'
      | 'table.waiter_call_recalled',
    record: ServiceCallRecord,
  ): Promise<void> {
    await db.query(
      `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
       VALUES ($1::uuid, 'service_call', $2::uuid, $3, $4::jsonb)`,
      [orgId, callId, eventType, JSON.stringify(buildServiceCallOutboxPayload(record))],
    );
  }
}
