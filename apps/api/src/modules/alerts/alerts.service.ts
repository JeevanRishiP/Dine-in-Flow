import { Injectable } from '@nestjs/common';
import { withTenantContextRaw } from '../../db/client.js';
import { domainError } from '../../common/errors/domain-error.js';
import { resolveScopedOutletId } from '../../common/utils/outlet-scope.utils.js';
import { ErrorCode } from '@dineflow/contracts';
import {
  evaluateOperationalRedFlags,
  type ActiveKotCandidate,
  type AlertAcknowledgementRecord,
  type AlertWindow,
  type CompletedPrepSample,
  type KitchenStationRef,
  type OutletAlertThresholds,
  type TableOccupancyCandidate,
  type VoidedItemCandidate,
} from './alerts-engine.js';
import type {
  AcknowledgeAlertDto,
  RedFlagsQueryDto,
  UpdateThresholdsDto,
} from './alerts.dto.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toNullableIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return toIsoString(val);
}

/**
 * AlertsService — zero-cron, on-demand PostgreSQL operational red-flag &
 * anti-leakage evaluator for Restaurant Owners and Managers.
 */
@Injectable()
export class AlertsService {
  private mapThresholdsRow(
    outletId: string,
    row: {
      attention_threshold_minutes?: number | null;
      bill_attention_threshold_minutes?: number | null;
      unstarted_kot_minutes?: number | null;
      prep_sla_breach_multiplier_bps?: number | null;
      post_fire_void_spike_count?: number | null;
      post_fire_void_value_spike_paise?: string | number | null;
      prolonged_occupancy_minutes?: number | null;
      unclosed_bill_minutes?: number | null;
      thresholds_updated_at?: Date | string | null;
      updated_by_staff_id?: string | null;
    },
  ): OutletAlertThresholds {
    return {
      outletId,
      unstartedKotMinutes: Number(row.unstarted_kot_minutes ?? 7),
      prepSlaBreachMultiplierBps: Number(row.prep_sla_breach_multiplier_bps ?? 10000),
      postFireVoidSpikeCount: Number(row.post_fire_void_spike_count ?? 3),
      postFireVoidValueSpikePaise: Number(row.post_fire_void_value_spike_paise ?? 100000),
      prolongedOccupancyMinutes: Number(
        row.prolonged_occupancy_minutes ?? row.attention_threshold_minutes ?? 45,
      ),
      unclosedBillMinutes: Number(
        row.unclosed_bill_minutes ?? row.bill_attention_threshold_minutes ?? 15,
      ),
      updatedAt: toNullableIso(row.thresholds_updated_at),
      updatedByStaffId: row.updated_by_staff_id ?? null,
    };
  }

  async getThresholds(
    orgId: string,
    requestedOutletId: string,
    staffOutletId?: string,
  ): Promise<OutletAlertThresholds> {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    const targetOutletId = resolveScopedOutletId(staffOutletId, requestedOutletId);
    if (!targetOutletId) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'outlet_id is required.', 400);
    }

    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<{
        id: string;
        attention_threshold_minutes: number | null;
        bill_attention_threshold_minutes: number | null;
        unstarted_kot_minutes: number | null;
        prep_sla_breach_multiplier_bps: number | null;
        post_fire_void_spike_count: number | null;
        post_fire_void_value_spike_paise: string | number | null;
        prolonged_occupancy_minutes: number | null;
        unclosed_bill_minutes: number | null;
        thresholds_updated_at: Date | string | null;
        updated_by_staff_id: string | null;
      }>(
        `SELECT o.id,
                o.attention_threshold_minutes,
                o.bill_attention_threshold_minutes,
                t.unstarted_kot_minutes,
                t.prep_sla_breach_multiplier_bps,
                t.post_fire_void_spike_count,
                t.post_fire_void_value_spike_paise,
                t.prolonged_occupancy_minutes,
                t.unclosed_bill_minutes,
                t.updated_at AS thresholds_updated_at,
                t.updated_by_staff_id
         FROM outlets o
         LEFT JOIN outlet_alert_thresholds t
           ON t.outlet_id = o.id AND t.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2`,
        [targetOutletId, orgId],
      );

      if (!rows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);
      }

      return this.mapThresholdsRow(targetOutletId, rows[0]);
    });
  }

  async updateThresholds(
    orgId: string,
    dto: UpdateThresholdsDto,
    actorId: string,
    staffOutletId?: string,
  ): Promise<OutletAlertThresholds> {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    const targetOutletId = resolveScopedOutletId(staffOutletId, dto.outletId);
    if (!targetOutletId) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'outletId is required.', 400);
    }
    const validActorUuid = UUID_RE.test(actorId) ? actorId : null;

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: existingRows } = await db.query<{
        id: string;
        attention_threshold_minutes: number | null;
        bill_attention_threshold_minutes: number | null;
        unstarted_kot_minutes: number | null;
        prep_sla_breach_multiplier_bps: number | null;
        post_fire_void_spike_count: number | null;
        post_fire_void_value_spike_paise: string | number | null;
        prolonged_occupancy_minutes: number | null;
        unclosed_bill_minutes: number | null;
        thresholds_updated_at: Date | string | null;
        updated_by_staff_id: string | null;
      }>(
        `SELECT o.id,
                o.attention_threshold_minutes,
                o.bill_attention_threshold_minutes,
                t.unstarted_kot_minutes,
                t.prep_sla_breach_multiplier_bps,
                t.post_fire_void_spike_count,
                t.post_fire_void_value_spike_paise,
                t.prolonged_occupancy_minutes,
                t.unclosed_bill_minutes,
                t.updated_at AS thresholds_updated_at,
                t.updated_by_staff_id
         FROM outlets o
         LEFT JOIN outlet_alert_thresholds t
           ON t.outlet_id = o.id AND t.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2
         FOR UPDATE OF o`,
        [targetOutletId, orgId],
      );

      if (!existingRows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);
      }

      const before = this.mapThresholdsRow(targetOutletId, existingRows[0]);
      const nextUnstartedKotMinutes = dto.unstartedKotMinutes ?? before.unstartedKotMinutes;
      const nextPrepSlaBps =
        dto.prepSlaBreachMultiplierBps ?? before.prepSlaBreachMultiplierBps;
      const nextVoidSpikeCount = dto.postFireVoidSpikeCount ?? before.postFireVoidSpikeCount;
      const nextVoidSpikeValuePaise =
        dto.postFireVoidValueSpikePaise ?? before.postFireVoidValueSpikePaise;
      const nextProlongedOccupancyMinutes =
        dto.prolongedOccupancyMinutes ?? before.prolongedOccupancyMinutes;
      const nextUnclosedBillMinutes = dto.unclosedBillMinutes ?? before.unclosedBillMinutes;

      const { rows: upsertedRows } = await db.query<{
        id: string;
        unstarted_kot_minutes: number;
        prep_sla_breach_multiplier_bps: number;
        post_fire_void_spike_count: number;
        post_fire_void_value_spike_paise: string | number;
        prolonged_occupancy_minutes: number;
        unclosed_bill_minutes: number;
        updated_at: Date | string;
        updated_by_staff_id: string | null;
      }>(
        `INSERT INTO outlet_alert_thresholds
           (org_id, outlet_id, unstarted_kot_minutes, prep_sla_breach_multiplier_bps,
            post_fire_void_spike_count, post_fire_void_value_spike_paise,
            prolonged_occupancy_minutes, unclosed_bill_minutes, updated_by_staff_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (outlet_id) DO UPDATE
           SET unstarted_kot_minutes = EXCLUDED.unstarted_kot_minutes,
               prep_sla_breach_multiplier_bps = EXCLUDED.prep_sla_breach_multiplier_bps,
               post_fire_void_spike_count = EXCLUDED.post_fire_void_spike_count,
               post_fire_void_value_spike_paise = EXCLUDED.post_fire_void_value_spike_paise,
               prolonged_occupancy_minutes = EXCLUDED.prolonged_occupancy_minutes,
               unclosed_bill_minutes = EXCLUDED.unclosed_bill_minutes,
               updated_by_staff_id = EXCLUDED.updated_by_staff_id,
               updated_at = NOW()
         RETURNING id, unstarted_kot_minutes, prep_sla_breach_multiplier_bps,
                   post_fire_void_spike_count, post_fire_void_value_spike_paise,
                   prolonged_occupancy_minutes, unclosed_bill_minutes,
                   updated_at, updated_by_staff_id`,
        [
          orgId,
          targetOutletId,
          nextUnstartedKotMinutes,
          nextPrepSlaBps,
          nextVoidSpikeCount,
          nextVoidSpikeValuePaise,
          nextProlongedOccupancyMinutes,
          nextUnclosedBillMinutes,
          validActorUuid,
        ],
      );
      const saved = upsertedRows[0]!;

      // Keep Floor Plan thresholds on outlets synced with prolonged occupancy & unclosed bill settings
      if (dto.prolongedOccupancyMinutes !== undefined || dto.unclosedBillMinutes !== undefined) {
        await db.query(
          `UPDATE outlets
           SET attention_threshold_minutes = $1,
               bill_attention_threshold_minutes = $2,
               updated_at = NOW()
           WHERE id = $3 AND org_id = $4`,
          [nextProlongedOccupancyMinutes, nextUnclosedBillMinutes, targetOutletId, orgId],
        );
      }

      const after: OutletAlertThresholds = {
        outletId: targetOutletId,
        unstartedKotMinutes: Number(saved.unstarted_kot_minutes),
        prepSlaBreachMultiplierBps: Number(saved.prep_sla_breach_multiplier_bps),
        postFireVoidSpikeCount: Number(saved.post_fire_void_spike_count),
        postFireVoidValueSpikePaise: Number(saved.post_fire_void_value_spike_paise),
        prolongedOccupancyMinutes: Number(saved.prolonged_occupancy_minutes),
        unclosedBillMinutes: Number(saved.unclosed_bill_minutes),
        updatedAt: toIsoString(saved.updated_at),
        updatedByStaffId: saved.updated_by_staff_id,
      };

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'ALERT_THRESHOLDS_UPDATED', 'outlet_alert_thresholds', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          saved.id,
          JSON.stringify({
            outlet_id: targetOutletId,
            actor_staff_id: actorId,
            before,
            after,
          }),
        ],
      );

      return after;
    });
  }

  async getRedFlags(
    orgId: string,
    query: RedFlagsQueryDto,
    staffOutletId?: string,
  ) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    const targetOutletId = resolveScopedOutletId(staffOutletId, query.outlet_id);
    if (!targetOutletId) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'outlet_id is required.', 400);
    }
    const alertWindow: AlertWindow = query.window ?? 'SHIFT';
    const includeResolved = Boolean(query.include_resolved);

    return withTenantContextRaw(orgId, async (db) => {
      // 1. Outlet metadata, DB current clock, window cutoff, and thresholds
      const { rows: configRows } = await db.query<{
        id: string;
        timezone: string | null;
        db_now: Date | string;
        window_start: Date | string;
        attention_threshold_minutes: number | null;
        bill_attention_threshold_minutes: number | null;
        unstarted_kot_minutes: number | null;
        prep_sla_breach_multiplier_bps: number | null;
        post_fire_void_spike_count: number | null;
        post_fire_void_value_spike_paise: string | number | null;
        prolonged_occupancy_minutes: number | null;
        unclosed_bill_minutes: number | null;
        thresholds_updated_at: Date | string | null;
        updated_by_staff_id: string | null;
      }>(
        `SELECT o.id,
                COALESCE(o.timezone, 'Asia/Kolkata') AS timezone,
                NOW() AS db_now,
                CASE
                  WHEN $3 = 'TODAY' THEN date_trunc('day', NOW() AT TIME ZONE COALESCE(o.timezone, 'Asia/Kolkata')) AT TIME ZONE COALESCE(o.timezone, 'Asia/Kolkata')
                  WHEN $3 = 'WEEK' THEN NOW() - INTERVAL '7 days'
                  ELSE NOW() - INTERVAL '12 hours'
                END AS window_start,
                o.attention_threshold_minutes,
                o.bill_attention_threshold_minutes,
                t.unstarted_kot_minutes,
                t.prep_sla_breach_multiplier_bps,
                t.post_fire_void_spike_count,
                t.post_fire_void_value_spike_paise,
                t.prolonged_occupancy_minutes,
                t.unclosed_bill_minutes,
                t.updated_at AS thresholds_updated_at,
                t.updated_by_staff_id
         FROM outlets o
         LEFT JOIN outlet_alert_thresholds t
           ON t.outlet_id = o.id AND t.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2`,
        [targetOutletId, orgId, alertWindow],
      );

      if (!configRows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);
      }

      const cfg = configRows[0];
      const outletTz = cfg.timezone || 'Asia/Kolkata';
      const nowMs = new Date(cfg.db_now).getTime();
      const windowStartIso = toIsoString(cfg.window_start);
      const thresholds = this.mapThresholdsRow(targetOutletId, cfg);

      // 2. Active non-quarantined kitchen items (UNSTARTED_KOT & PREP_SLA_BREACH candidates)
      const { rows: kotRows } = await db.query<{
        item_id: string;
        order_id: string;
        order_display_id: string;
        table_id: string | null;
        table_number: string;
        dish_name: string;
        quantity: number;
        item_status: string;
        prep_time_minutes: number | null;
        fired_at: Date | string | null;
        started_at: Date | string | null;
        created_at: Date | string;
        station_id: string | null;
        station_name: string | null;
        station_color: string | null;
        claimed_by_staff_id: string | null;
        actor_staff_name: string | null;
      }>(
        `SELECT oi.id AS item_id,
                oi.order_id,
                COALESCE(
                  o.display_id,
                  CASE
                    WHEN o.order_number IS NOT NULL THEN 'ORD-' || LPAD(o.order_number::text, 4, '0')
                    ELSE 'ORD-' || UPPER(SUBSTRING(o.id::text, 1, 4))
                  END
                ) AS order_display_id,
                COALESCE(oi.target_table_id, o.table_id) AS table_id,
                COALESCE(tt.table_number, t.table_number, CASE WHEN o.order_type = 'TAKEAWAY' THEN 'Takeaway' ELSE '--' END) AS table_number,
                oi.name_snapshot AS dish_name,
                oi.quantity,
                oi.status AS item_status,
                oi.prep_time_minutes,
                oi.fired_at,
                oi.started_at,
                oi.created_at,
                oi.station_id,
                ks.name AS station_name,
                ks.color_hex AS station_color,
                oi.claimed_by_staff_id,
                su.display_name AS actor_staff_name
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         LEFT JOIN tables t ON t.id = o.table_id
         LEFT JOIN tables tt ON tt.id = oi.target_table_id
         LEFT JOIN kitchen_stations ks ON ks.id = oi.station_id AND ks.org_id = oi.org_id
         LEFT JOIN staff_users su ON su.id = oi.claimed_by_staff_id AND su.org_id = oi.org_id
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         WHERE o.org_id = $1
           AND o.outlet_id = $2
           AND oi.status IN ('PENDING', 'CONFIRMED', 'PREPARING')
           AND oi.hold_status IN ('ACTIVE', 'RELEASED')
           AND ((o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED')
                OR (o.payment_status = 'POSTPAID_OPEN' AND o.order_type = 'DINE_IN' AND ou.billing_mode = 'PAY_AT_END'))
           AND o.status NOT IN ('AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED', 'CANCELLED', 'BILLED', 'COMPLETED')
           AND (
             o.order_type IN ('TAKEAWAY', 'PRE_BOOK_DINE_IN')
             OR o.session_id IS NULL
             OR ts.status = 'OPEN'
           )`,
        [orgId, targetOutletId],
      );

      // 3. Voided items in window (using voided_at index)
      const { rows: voidRows } = await db.query<{
        item_id: string;
        order_id: string;
        order_display_id: string;
        payment_status: string | null;
        table_id: string | null;
        table_number: string;
        dish_name: string;
        quantity: number;
        line_total_paise: string | number;
        void_reason: string | null;
        is_post_fire_void: boolean;
        voided_at: Date | string;
        voided_by_staff_id: string | null;
        actor_staff_name: string | null;
        station_id: string | null;
        station_name: string | null;
        station_color: string | null;
        local_date_key: string;
      }>(
        `SELECT oi.id AS item_id,
                oi.order_id,
                COALESCE(
                  o.display_id,
                  CASE
                    WHEN o.order_number IS NOT NULL THEN 'ORD-' || LPAD(o.order_number::text, 4, '0')
                    ELSE 'ORD-' || UPPER(SUBSTRING(o.id::text, 1, 4))
                  END
                ) AS order_display_id,
                o.payment_status,
                COALESCE(oi.target_table_id, o.table_id) AS table_id,
                COALESCE(tt.table_number, t.table_number, CASE WHEN o.order_type = 'TAKEAWAY' THEN 'Takeaway' ELSE '--' END) AS table_number,
                oi.name_snapshot AS dish_name,
                oi.quantity,
                oi.line_total_paise,
                oi.void_reason,
                oi.is_post_fire_void,
                oi.voided_at,
                oi.voided_by_staff_id,
                su.display_name AS actor_staff_name,
                oi.station_id,
                ks.name AS station_name,
                ks.color_hex AS station_color,
                to_char((oi.voided_at AT TIME ZONE $4), 'YYYY-MM-DD') AS local_date_key
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN tables t ON t.id = o.table_id
         LEFT JOIN tables tt ON tt.id = oi.target_table_id
         LEFT JOIN kitchen_stations ks ON ks.id = oi.station_id AND ks.org_id = oi.org_id
         LEFT JOIN staff_users su ON su.id = oi.voided_by_staff_id AND su.org_id = oi.org_id
         WHERE o.org_id = $1
           AND o.outlet_id = $2
           AND oi.voided_at IS NOT NULL
           AND oi.voided_at >= $3`,
        [orgId, targetOutletId, windowStartIso, outletTz],
      );

      // 4. Completed dishes in window for station SLA compliance & average prep duration
      const { rows: completedRows } = await db.query<{
        item_id: string;
        prep_time_minutes: number | null;
        fired_at: Date | string | null;
        started_at: Date | string | null;
        ready_at: Date | string | null;
        served_at: Date | string | null;
        created_at: Date | string;
        station_id: string | null;
        station_name: string | null;
        station_color: string | null;
      }>(
        `SELECT oi.id AS item_id,
                oi.prep_time_minutes,
                oi.fired_at,
                oi.started_at,
                oi.ready_at,
                oi.served_at,
                oi.created_at,
                oi.station_id,
                ks.name AS station_name,
                ks.color_hex AS station_color
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN kitchen_stations ks ON ks.id = oi.station_id AND ks.org_id = oi.org_id
         WHERE o.org_id = $1
           AND o.outlet_id = $2
           AND oi.status <> 'CANCELLED'
           AND (oi.ready_at IS NOT NULL OR oi.served_at IS NOT NULL)
           AND COALESCE(oi.ready_at, oi.served_at) >= $3`,
        [orgId, targetOutletId, windowStartIso],
      );

      // 5. DB Kitchen Stations for this outlet
      const { rows: stationRows } = await db.query<{
        id: string;
        name: string;
        color_hex: string | null;
      }>(
        `SELECT id, name, color_hex
         FROM kitchen_stations
         WHERE org_id = $1 AND outlet_id = $2 AND is_active = true
         ORDER BY sort_order ASC, name ASC`,
        [orgId, targetOutletId],
      );

      // 6. Active Tables in OCCUPIED or BILL_REQUESTED floor state
      const { rows: tableRows } = await db.query<{
        table_id: string;
        table_number: string;
        floor_state: string;
        state_changed_at: Date | string;
        active_session_id: string | null;
        opened_at: Date | string | null;
      }>(
        `SELECT t.id AS table_id,
                t.table_number,
                t.floor_state,
                t.state_changed_at,
                t.active_session_id,
                ts.opened_at
         FROM tables t
         LEFT JOIN table_sessions ts
           ON ts.id = t.active_session_id AND ts.org_id = t.org_id
         WHERE t.org_id = $1
           AND t.outlet_id = $2
           AND t.is_active = true
           AND t.merged_into_table_id IS NULL
           AND t.floor_state IN ('OCCUPIED', 'BILL_REQUESTED')`,
        [orgId, targetOutletId],
      );

      // 7. Persisted Acknowledgements / Resolutions
      const { rows: ackRows } = await db.query<{
        alert_key: string;
        status: 'ACKNOWLEDGED' | 'RESOLVED';
        actor_staff_id: string;
        actor_staff_name: string | null;
        notes: string | null;
        updated_at: Date | string;
      }>(
        `SELECT a.alert_key,
                a.status,
                a.actor_staff_id,
                su.display_name AS actor_staff_name,
                a.notes,
                a.updated_at
         FROM operational_alert_acknowledgements a
         LEFT JOIN staff_users su ON su.id = a.actor_staff_id AND su.org_id = a.org_id
         WHERE a.org_id = $1 AND a.outlet_id = $2`,
        [orgId, targetOutletId],
      );

      const activeKots: ActiveKotCandidate[] = (kotRows ?? []).map((r) => ({
        itemId: r.item_id,
        orderId: r.order_id,
        orderDisplayId: r.order_display_id,
        tableId: r.table_id,
        tableNumber: r.table_number,
        dishName: r.dish_name,
        quantity: Number(r.quantity ?? 1),
        itemStatus: r.item_status,
        prepTimeMinutes: Number(r.prep_time_minutes ?? 10),
        firedAt: toNullableIso(r.fired_at),
        startedAt: toNullableIso(r.started_at),
        createdAt: toIsoString(r.created_at),
        stationId: r.station_id,
        stationName: r.station_name,
        stationColor: r.station_color,
        claimedByStaffId: r.claimed_by_staff_id,
        actorStaffName: r.actor_staff_name,
      }));

      const voidedItems: VoidedItemCandidate[] = (voidRows ?? []).map((r) => ({
        itemId: r.item_id,
        orderId: r.order_id,
        orderDisplayId: r.order_display_id,
        paymentStatus: r.payment_status,
        tableId: r.table_id,
        tableNumber: r.table_number,
        dishName: r.dish_name,
        quantity: Number(r.quantity ?? 1),
        lineTotalPaise: Number(r.line_total_paise ?? 0),
        voidReason: r.void_reason,
        isPostFireVoid: Boolean(r.is_post_fire_void),
        voidedAt: toIsoString(r.voided_at),
        voidedByStaffId: r.voided_by_staff_id,
        actorStaffName: r.actor_staff_name,
        stationId: r.station_id,
        stationName: r.station_name,
        stationColor: r.station_color,
        localDateKey: r.local_date_key || new Date(nowMs).toISOString().slice(0, 10),
      }));

      const completedSamples: CompletedPrepSample[] = (completedRows ?? []).map((r) => ({
        itemId: r.item_id,
        prepTimeMinutes: Number(r.prep_time_minutes ?? 10),
        firedAt: toNullableIso(r.fired_at),
        startedAt: toNullableIso(r.started_at),
        readyAt: toNullableIso(r.ready_at),
        servedAt: toNullableIso(r.served_at),
        createdAt: toIsoString(r.created_at),
        stationId: r.station_id,
        stationName: r.station_name,
        stationColor: r.station_color,
      }));

      const stations: KitchenStationRef[] = (stationRows ?? []).map((s) => ({
        id: s.id,
        name: s.name,
        colorHex: s.color_hex || '#38bdf8',
      }));

      const occupiedTables: TableOccupancyCandidate[] = (tableRows ?? []).map((t) => ({
        tableId: t.table_id,
        tableNumber: t.table_number,
        floorState: t.floor_state,
        stateChangedAt: toIsoString(t.state_changed_at),
        activeSessionId: t.active_session_id,
        openedAt: toNullableIso(t.opened_at),
      }));

      const acknowledgements: AlertAcknowledgementRecord[] = (ackRows ?? []).map((a) => ({
        alertKey: a.alert_key,
        status: a.status,
        actorStaffId: a.actor_staff_id,
        actorStaffName: a.actor_staff_name,
        notes: a.notes,
        updatedAt: toIsoString(a.updated_at),
      }));

      const evaluated = evaluateOperationalRedFlags({
        nowMs,
        thresholds,
        activeKots,
        voidedItems,
        completedSamples,
        stations,
        occupiedTables,
        acknowledgements,
        includeResolved,
      });

      return {
        outletId: targetOutletId,
        window: alertWindow,
        windowStart: windowStartIso,
        evaluatedAt: toIsoString(cfg.db_now),
        thresholds,
        summary: evaluated.summary,
        alerts: evaluated.alerts,
      };
    });
  }

  async acknowledgeAlert(
    orgId: string,
    dto: AcknowledgeAlertDto,
    actorId: string,
    staffOutletId?: string,
  ) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    const targetOutletId = resolveScopedOutletId(staffOutletId, dto.outletId);
    if (!targetOutletId) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'outletId is required.', 400);
    }
    if (!UUID_RE.test(actorId)) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Authenticated staff ID is required.', 401);
    }

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: outletRows } = await db.query<{ id: string }>(
        `SELECT id FROM outlets WHERE id = $1 AND org_id = $2`,
        [targetOutletId, orgId],
      );
      if (!outletRows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);
      }

      const cleanNotes = dto.notes?.trim() || null;
      const snapshotJson = JSON.stringify(dto.snapshot ?? {});

      const { rows } = await db.query<{
        id: string;
        alert_key: string;
        alert_type: string;
        severity: string;
        status: 'ACKNOWLEDGED' | 'RESOLVED';
        actor_staff_id: string;
        notes: string | null;
        updated_at: Date | string;
      }>(
        `INSERT INTO operational_alert_acknowledgements
           (org_id, outlet_id, alert_key, alert_type, severity, status, actor_staff_id, notes, snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         ON CONFLICT (outlet_id, alert_key) DO UPDATE
           SET alert_type = EXCLUDED.alert_type,
               severity = EXCLUDED.severity,
               status = EXCLUDED.status,
               actor_staff_id = EXCLUDED.actor_staff_id,
               notes = COALESCE(EXCLUDED.notes, operational_alert_acknowledgements.notes),
               snapshot = CASE
                 WHEN EXCLUDED.snapshot = '{}'::jsonb THEN operational_alert_acknowledgements.snapshot
                 ELSE EXCLUDED.snapshot
               END,
               updated_at = NOW()
         RETURNING id, alert_key, alert_type, severity, status, actor_staff_id, notes, updated_at`,
        [
          orgId,
          targetOutletId,
          dto.alertKey,
          dto.alertType,
          dto.severity,
          dto.status,
          actorId,
          cleanNotes,
          snapshotJson,
        ],
      );

      const saved = rows[0]!;
      const auditAction =
        dto.status === 'RESOLVED'
          ? 'OPERATIONAL_ALERT_RESOLVED'
          : 'OPERATIONAL_ALERT_ACKNOWLEDGED';

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', $3, 'operational_alert_acknowledgements', $4, $5::jsonb)`,
        [
          orgId,
          actorId,
          auditAction,
          saved.id,
          JSON.stringify({
            outlet_id: targetOutletId,
            alert_key: dto.alertKey,
            alert_type: dto.alertType,
            severity: dto.severity,
            status: dto.status,
            notes: cleanNotes,
            actor_staff_id: actorId,
          }),
        ],
      );

      return {
        id: saved.id,
        outletId: targetOutletId,
        alertKey: saved.alert_key,
        alertType: saved.alert_type,
        severity: saved.severity,
        status: saved.status,
        actorStaffId: saved.actor_staff_id,
        notes: saved.notes,
        updatedAt: toIsoString(saved.updated_at),
      };
    });
  }
}
