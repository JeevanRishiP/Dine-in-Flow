/**
 * Smart Kitchen Scheduler Service
 *
 * Coordinates:
 * - Course Hold Assignment on payment settlement
 * - Target Fire Time computation
 * - KDS Flattened Priority API (PAID orders only)
 * - Scheduled Order Auto-Fire ticker (60s)
 * - Serve-Later Auto-Prompter ticker (60s)
 * - Table Availability check
 * - Serve-Later Snooze
 *
 * Reference: ARCH §7, §10, AGENTS §2 rule 3, 6, 8
 */

import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { getPool, withTenantContextRaw } from '../../db/client.js';
import { domainError } from '../../common/errors/domain-error.js';
import { assertStaffOutletAccess } from '../../common/utils/outlet-scope.utils.js';
import {
  assertCustomerAccessScope,
  type CustomerAccessScope,
} from '../../common/utils/ownership.utils.js';
import { ErrorCode, PrebookFireMode } from '@dineflow/contracts';
import {
  scheduleOrderItems,
  sortKdsItemTickets,
  shouldSendServeLaterPrompt,
  type KdsItemTicket,
  type KdsTicketModifier,
  type OrderType,
  type HoldStatus,
  type ServeTimingValue,
} from '../../services/kitchen-scheduler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TICKER_INTERVAL_MS = 60_000; // 60 seconds

export interface CheckAvailabilityDto {
  outlet_id: string;
  guest_count: number;
  reserved_for: string; // ISO timestamp
  duration_minutes?: number;
}

export interface AvailableTableOption {
  id: string;
  table_number: string;
  capacity: number;
}

export interface AvailabilityResult {
  available: boolean;
  tables: AvailableTableOption[];
  total_capacity: number;
  guest_count: number;
  reserved_for: string;
}

@Injectable()
export class KitchenSchedulerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(KitchenSchedulerService.name);
  private tickerInterval: ReturnType<typeof setInterval> | null = null;
  private isTickRunning = false;

  onApplicationBootstrap() {
    this.tickerInterval = setInterval(() => {
      void this.runSchedulerTick();
    }, TICKER_INTERVAL_MS);
    this.logger.log(`Kitchen Scheduler Ticker started (interval=${TICKER_INTERVAL_MS}ms)`);
  }

  onApplicationShutdown() {
    if (this.tickerInterval) {
      clearInterval(this.tickerInterval);
      this.tickerInterval = null;
    }
    this.logger.log('Kitchen Scheduler Ticker stopped.');
  }

  // ─── 1. Schedule Order Items on Payment Confirmation ─────────────────────────

  /**
   * Called INSIDE the payment verification / webhook settlement transaction.
   * Computes target_fire_at and hold_status for all items and writes them atomically.
   */
  async scheduleOrderItemsInTx(
    db: PoolClient,
    orgId: string,
    orderId: string,
    paidAt: Date = new Date(),
  ): Promise<void> {
    const { rows: ordRows } = await db.query<{
      id: string;
      order_type: OrderType;
      scheduled_for: Date | null;
      outlet_id: string;
      paid_at?: Date | null;
      created_at?: Date | null;
      awaiting_guest_checkin?: boolean;
      guest_checked_in_at?: Date | null;
      prebook_fire_mode?: string | null;
    }>(
      `SELECT o.id, o.order_type, o.scheduled_for, o.outlet_id, o.paid_at, o.created_at,
              COALESCE(o.awaiting_guest_checkin, FALSE) AS awaiting_guest_checkin,
              o.guest_checked_in_at,
              COALESCE(ou.prebook_fire_mode, 'AUTO_ON_TIME') AS prebook_fire_mode
       FROM orders o
       LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
       WHERE o.id = $1 AND o.org_id = $2`,
      [orderId, orgId],
    );
    const order = ordRows[0];
    if (!order) return;

    const shouldAwaitCheckin =
      order.order_type === 'PRE_BOOK_DINE_IN' &&
      order.prebook_fire_mode === PrebookFireMode.ON_GUEST_CHECKIN &&
      !order.guest_checked_in_at;

    if (shouldAwaitCheckin && !order.awaiting_guest_checkin) {
      await db.query(
        `UPDATE orders SET awaiting_guest_checkin = TRUE, updated_at = now() WHERE id = $1 AND org_id = $2`,
        [orderId, orgId],
      );
    }

    const { rows: items } = await db.query<{
      id: string;
      course_sequence: number;
      prep_time_minutes: number;
      notes: string | null;
      hold_status: HoldStatus;
      status: string;
      serve_timing?: ServeTimingValue | null;
      default_serve_timing?: ServeTimingValue | null;
    }>(
      `SELECT oi.id,
              oi.course_sequence,
              oi.prep_time_minutes,
              oi.notes,
              oi.hold_status,
              oi.status,
              oi.serve_timing,
              COALESCE(mi.default_serve_timing, 'IMMEDIATE') AS default_serve_timing
       FROM order_items oi
       LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id AND mi.org_id = oi.org_id
       WHERE oi.order_id = $1 AND oi.org_id = $2
       ORDER BY oi.id ASC`,
      [orderId, orgId],
    );
    if (items.length === 0) return;

    const effectivePaidAt = order.paid_at ?? paidAt;
    const scheduled = scheduleOrderItems(
      {
        orderType: order.order_type || 'DINE_IN',
        scheduledFor: order.scheduled_for,
        paidAt: effectivePaidAt,
        awaitingGuestCheckin: shouldAwaitCheckin,
        items: items.map((i) => ({
          id: i.id,
          courseSequence: i.course_sequence,
          prepTimeMinutes: i.prep_time_minutes,
          notes: i.notes,
          holdStatus: i.hold_status,
          status: i.status,
          defaultServeTiming: i.default_serve_timing ?? 'IMMEDIATE',
          serveTiming: i.serve_timing ?? null,
        })),
      },
      paidAt,
    );

    for (const itemSched of scheduled) {
      await db.query(
        `UPDATE order_items
         SET target_fire_at = $1,
             hold_status = $2,
             fired_at = CASE
               WHEN $2 IN ('ACTIVE', 'RELEASED') THEN COALESCE(fired_at, $5)
               ELSE fired_at
             END,
             updated_at = now()
         WHERE id = $3 AND org_id = $4`,
        [itemSched.targetFireAt, itemSched.holdStatus, itemSched.id, orgId, paidAt],
      );
    }

    await db.query(
      `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
       VALUES ($1, $2, 'ORDER_SCHEDULED', 'SYSTEM', null, $3)`,
      [
        orgId,
        orderId,
        JSON.stringify({
          awaitingGuestCheckin: shouldAwaitCheckin,
          scheduledCount: scheduled.length,
          holds: scheduled.map((s) => ({ id: s.id, hold: s.holdStatus, fireAt: s.targetFireAt })),
        }),
      ],
    );
  }

  /**
   * POST /api/v1/console/orders/:id/checkin-fire
   * Staff marks a PRE_BOOK_DINE_IN guest party as arrived, clears awaiting_guest_checkin,
   * recalculates immediate per-course fire times from NOW(), fires due items to KDS,
   * records audit_logs + order_events, and notifies KDS + Floor via outbox.
   */
  async checkinFireOrder(
    orgId: string,
    orderId: string,
    actorId: string,
    staffOutletId?: string,
  ): Promise<{
    orderId: string;
    checkedInAt: string;
    alreadyCheckedIn: boolean;
    itemsFiredCount: number;
    itemsScheduledCount: number;
    itemsServeLaterCount: number;
  }> {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }

    const now = new Date();
    return withTenantContextRaw(orgId, async (db) => {
      const { rows: ordRows } = await db.query<{
        id: string;
        outlet_id: string;
        order_type: OrderType;
        status: string;
        payment_status: string;
        scheduled_for: Date | null;
        awaiting_guest_checkin: boolean;
        guest_checked_in_at: Date | null;
        paid_at: Date | null;
        created_at: Date;
        reservation_id: string | null;
      }>(
        `SELECT id, outlet_id, order_type, status, payment_status, scheduled_for,
                COALESCE(awaiting_guest_checkin, FALSE) AS awaiting_guest_checkin,
                guest_checked_in_at, paid_at, created_at, reservation_id
         FROM orders
         WHERE id = $1 AND org_id = $2
         FOR UPDATE`,
        [orderId, orgId],
      );

      const order = ordRows[0];
      if (!order) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, order.outlet_id);

      if (
        order.status === 'CANCELLED' ||
        order.status === 'BILLED' ||
        order.status === 'COMPLETED' ||
        order.status === 'PAYMENT_EXPIRED' ||
        order.status === 'AWAITING_PAYMENT'
      ) {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          `Cannot check in pre-book order in status '${order.status}'.`,
          400,
        );
      }

      if (!order.awaiting_guest_checkin && order.guest_checked_in_at) {
        return {
          orderId,
          checkedInAt: new Date(order.guest_checked_in_at).toISOString(),
          alreadyCheckedIn: true,
          itemsFiredCount: 0,
          itemsScheduledCount: 0,
          itemsServeLaterCount: 0,
        };
      }

      const { rows: lockedItems } = await db.query<{
        id: string;
        course_sequence: number;
        prep_time_minutes: number;
        notes: string | null;
        hold_status: HoldStatus;
        status: string;
        name_snapshot: string;
        serve_timing?: ServeTimingValue | null;
        default_serve_timing?: ServeTimingValue | null;
      }>(
        `SELECT oi.id, oi.course_sequence, oi.prep_time_minutes, oi.notes, oi.hold_status, oi.status,
                oi.name_snapshot, oi.serve_timing,
                COALESCE(mi.default_serve_timing, 'IMMEDIATE') AS default_serve_timing
         FROM order_items oi
         LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id AND mi.org_id = oi.org_id
         WHERE oi.order_id = $1 AND oi.org_id = $2
         ORDER BY oi.id ASC
         FOR UPDATE OF oi`,
        [orderId, orgId],
      );

      const activeItems = lockedItems.filter(
        (i) => i.status !== 'CANCELLED' && i.status !== 'SERVED',
      );

      // Treat guest check-in time (now) as meal start: recalculate per-course timings cleanly
      const scheduled = scheduleOrderItems(
        {
          orderType: 'DINE_IN',
          scheduledFor: null,
          paidAt: now,
          awaitingGuestCheckin: false,
          items: activeItems.map((i) => ({
            id: i.id,
            courseSequence: i.course_sequence,
            prepTimeMinutes: i.prep_time_minutes,
            notes: i.notes,
            holdStatus: i.hold_status,
            status: i.status,
            defaultServeTiming: i.default_serve_timing ?? 'IMMEDIATE',
            serveTiming: i.serve_timing ?? null,
          })),
        },
        now,
      );

      await db.query(
        `UPDATE orders
         SET awaiting_guest_checkin = FALSE,
             guest_checked_in_at = $3,
             checked_in_by_staff_id = $4,
             updated_at = $3
         WHERE id = $1 AND org_id = $2`,
        [orderId, orgId, now, actorId],
      );

      if (order.reservation_id) {
        await db.query(
          `UPDATE table_reservations
           SET status = 'SEATED',
               seated_at = COALESCE(seated_at, $3),
               updated_at = $3
           WHERE id = $1 AND org_id = $2 AND status = 'CONFIRMED'`,
          [order.reservation_id, orgId, now],
        );
      }

      const itemById = new Map(activeItems.map((i) => [i.id, i]));
      let itemsFiredCount = 0;
      let itemsScheduledCount = 0;
      let itemsServeLaterCount = 0;

      for (const sched of scheduled) {
        const isImmediateFire = sched.holdStatus === 'ACTIVE';
        if (sched.holdStatus === 'ACTIVE') itemsFiredCount += 1;
        else if (sched.holdStatus === 'SCHEDULED_WAIT') itemsScheduledCount += 1;
        else if (sched.holdStatus === 'SERVE_LATER_HOLD') itemsServeLaterCount += 1;

        await db.query(
          `UPDATE order_items
           SET target_fire_at = $1,
               hold_status = $2,
               fired_at = CASE WHEN $2 = 'ACTIVE' THEN COALESCE(fired_at, $5) ELSE fired_at END,
               updated_at = $5
           WHERE id = $3 AND org_id = $4`,
          [sched.targetFireAt, sched.holdStatus, sched.id, orgId, now],
        );

        if (isImmediateFire) {
          const itemMeta = itemById.get(sched.id);
          await db.query(
            `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
             VALUES ($1, 'order_item', $2, 'kds.item_fired', $3)`,
            [
              orgId,
              sched.id,
              JSON.stringify({
                itemId: sched.id,
                orderId,
                outletId: order.outlet_id,
                dishName: itemMeta?.name_snapshot ?? 'Dish',
                firedAt: now.toISOString(),
              }),
            ],
          );
        }
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'PREBOOK_GUEST_CHECKED_IN', 'order', $3, $4)`,
        [
          orgId,
          actorId,
          orderId,
          JSON.stringify({
            outlet_id: order.outlet_id,
            order_id: orderId,
            checked_in_at: now.toISOString(),
            items_fired_count: itemsFiredCount,
            items_scheduled_count: itemsScheduledCount,
            items_serve_later_count: itemsServeLaterCount,
          }),
        ],
      );

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'PREBOOK_GUEST_CHECKED_IN', 'staff', $3, $4)`,
        [
          orgId,
          orderId,
          actorId,
          JSON.stringify({
            checkedInAt: now.toISOString(),
            itemsFiredCount,
            itemsScheduledCount,
            itemsServeLaterCount,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order', $2, 'kds.sync_required', $3)`,
        [
          orgId,
          orderId,
          JSON.stringify({
            orderId,
            outletId: order.outlet_id,
            reason: 'PREBOOK_GUEST_CHECKED_IN',
          }),
        ],
      );

      return {
        orderId,
        checkedInAt: now.toISOString(),
        alreadyCheckedIn: false,
        itemsFiredCount,
        itemsScheduledCount,
        itemsServeLaterCount,
      };
    });
  }

  // ─── 2. Flattened KDS Priority Queue API ─────────────────────────────────────

  /**
   * Batch-enriches order item modifiers with live PostgreSQL metadata from
   * `modifiers` + `modifier_groups` (isDefault, groupName, preferenceKey, preferenceValue)
   * while remaining 100% backward compatible with legacy rows lacking modifier UUIDs.
   * When an item carries any DB `SPICE_LEVEL` modifier, suppresses conflicting numeric
   * catalog `spiceLevel` so the KDS never renders contradictory spice badges.
   */
  private async enrichModifiersAndResolveSpice(
    db: PoolClient,
    orgId: string,
    rows: Array<{ modifiers: unknown; spiceLevel: number | null }>,
  ): Promise<Array<{ modifiers: KdsTicketModifier[]; spiceLevel: number | null }>> {
    const uuidModIds = new Set<string>();
    for (const row of rows) {
      if (!Array.isArray(row.modifiers)) continue;
      for (const rawMod of row.modifiers) {
        if (typeof rawMod === 'object' && rawMod !== null) {
          const obj = rawMod as Record<string, unknown>;
          const candidateId =
            typeof obj['id'] === 'string'
              ? obj['id']
              : typeof obj['modifier_id'] === 'string'
                ? obj['modifier_id']
                : null;
          if (candidateId && UUID_RE.test(candidateId)) {
            uuidModIds.add(candidateId);
          }
        }
      }
    }

    const metaById = new Map<
      string,
      {
        id: string;
        name: string;
        groupName: string | null;
        pricePaise: number;
        isDefault: boolean;
        preferenceKey: string | null;
        preferenceValue: string | null;
      }
    >();

    if (uuidModIds.size > 0) {
      const modRes = await db.query<{
        id: string;
        name: string;
        groupName: string | null;
        pricePaise: number;
        isDefault: boolean;
        preferenceKey: string | null;
        preferenceValue: string | null;
      }>(
        `SELECT
           m.id,
           m.name,
           mg.name AS "groupName",
           m.price_paise AS "pricePaise",
           m.is_default AS "isDefault",
           mg.preference_key AS "preferenceKey",
           m.preference_value AS "preferenceValue"
         FROM modifiers m
         LEFT JOIN modifier_groups mg
           ON mg.id = m.group_id
          AND mg.org_id = m.org_id
         WHERE m.org_id = $1
           AND m.id = ANY($2::uuid[])`,
        [orgId, Array.from(uuidModIds)],
      );

      for (const meta of modRes?.rows ?? []) {
        metaById.set(meta.id, {
          id: meta.id,
          name: meta.name,
          groupName: meta.groupName ?? null,
          pricePaise: Number(meta.pricePaise ?? 0),
          isDefault: Boolean(meta.isDefault),
          preferenceKey: meta.preferenceKey ?? null,
          preferenceValue: meta.preferenceValue ?? null,
        });
      }
    }

    return rows.map((row) => {
      const rawList = Array.isArray(row.modifiers) ? row.modifiers : [];
      const enriched: KdsTicketModifier[] = [];

      for (const rawMod of rawList) {
        if (typeof rawMod === 'string') {
          const cleanName = rawMod.trim();
          if (cleanName) {
            enriched.push({
              id: null,
              name: cleanName,
              groupName: null,
              pricePaise: 0,
              isDefault: false,
              preferenceKey: null,
              preferenceValue: null,
            });
          }
          continue;
        }

        if (typeof rawMod === 'object' && rawMod !== null) {
          const obj = rawMod as Record<string, unknown>;
          const id =
            typeof obj['id'] === 'string'
              ? obj['id']
              : typeof obj['modifier_id'] === 'string'
                ? obj['modifier_id']
                : null;
          const meta = id ? metaById.get(id) : undefined;
          const name = String(obj['name'] ?? meta?.name ?? '').trim();
          if (!name) continue;

          const pricePaise =
            typeof obj['pricePaise'] === 'number'
              ? obj['pricePaise']
              : typeof obj['price_paise'] === 'number'
                ? obj['price_paise']
                : (meta?.pricePaise ?? 0);
          const isDefault =
            typeof obj['isDefault'] === 'boolean'
              ? obj['isDefault']
              : typeof obj['is_default'] === 'boolean'
                ? obj['is_default']
                : (meta?.isDefault ?? false);
          const groupName =
            typeof obj['groupName'] === 'string'
              ? obj['groupName']
              : typeof obj['group_name'] === 'string'
                ? obj['group_name']
                : (meta?.groupName ?? null);
          const preferenceKey =
            typeof obj['preferenceKey'] === 'string'
              ? obj['preferenceKey']
              : typeof obj['preference_key'] === 'string'
                ? obj['preference_key']
                : (meta?.preferenceKey ?? null);
          const preferenceValue =
            typeof obj['preferenceValue'] === 'string'
              ? obj['preferenceValue']
              : typeof obj['preference_value'] === 'string'
                ? obj['preference_value']
                : (meta?.preferenceValue ?? null);

          enriched.push({
            id,
            name,
            groupName,
            pricePaise,
            isDefault,
            preferenceKey,
            preferenceValue,
          });
        }
      }

      const hasDbSpiceModifier = enriched.some((m) => m.preferenceKey === 'SPICE_LEVEL');
      return {
        modifiers: enriched,
        spiceLevel: hasDbSpiceModifier ? null : row.spiceLevel,
      };
    });
  }

  /**
   * GET /api/v1/console/kds/items
   * Returns ONLY PAID orders' items as an independent flat array (KdsItemTicket[]),
   * sorted deterministically: targetFireAt ASC, courseSequence ASC, prepTimeMinutes DESC, paidAt ASC.
   */
  async getFlattenedKdsItems(orgId: string, outletId?: string): Promise<KdsItemTicket[]> {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }

    return withTenantContextRaw(orgId, async (db) => {
      const params: unknown[] = [orgId];
      let outletFilter = '';
      if (outletId) {
        params.push(outletId);
        outletFilter = ` AND o.outlet_id = $${params.length}`;
      }

      const { rows } = await db.query<{
        itemId: string;
        orderId: string;
        displayId?: string;
        orderDisplayId?: string;
        dinerId?: string | null;
        dinerLabel?: string | null;
        orderNumber: number | null;
        orderType: string;
        tableNumber: string;
        scheduledFor: string | null;
        dishName: string;
        quantity: number;
        modifiers: unknown;
        spiceLevel: number | null;
        notes: string | null;
        portion: 'FULL' | 'HALF';
        isComboItem: boolean;
        comboName: string | null;
        comboGroupId: string | null;
        parentComboItemId: string | null;
        comboComponentItemId: string | null;
        comboSelections: unknown;
        targetTableId: string | null;
        courseSequence: number;
        prepTimeMinutes: number;
        targetFireAt: string | null;
        holdStatus: HoldStatus;
        itemStatus: string;
        paidAt: string | null;
        createdAt?: string | null;
        awaitingGuestCheckin?: boolean;
        serveTiming?: ServeTimingValue | null;
        claimedByStaffId: string | null;
        claimedAt: string | null;
        stationId: string | null;
        stationName: string | null;
        stationColor: string | null;
        firedAt: string | null;
        startedAt: string | null;
        readyAt: string | null;
        bumpedAt: string | null;
        recalledAt: string | null;
        isAddOnOrder: boolean;
      }>(
        `SELECT
           oi.id AS "itemId",
           oi.order_id AS "orderId",
           COALESCE(o.display_id, CASE WHEN o.order_number IS NOT NULL THEN 'ORD-' || LPAD(o.order_number::text, 4, '0') ELSE 'ORD-' || UPPER(SUBSTRING(o.id::text, 1, 4)) END) AS "displayId",
           o.order_number AS "orderNumber",
           o.order_type AS "orderType",
           COALESCE(tt.table_number, t.table_number, '--') AS "tableNumber",
           o.scheduled_for AS "scheduledFor",
           oi.name_snapshot AS "dishName",
           oi.quantity,
           oi.modifiers,
           mi.spice_level AS "spiceLevel",
           oi.notes,
           COALESCE(oi.portion, 'FULL') AS "portion",
           oi.is_combo_item AS "isComboItem",
           oi.combo_name AS "comboName",
           oi.combo_group_id AS "comboGroupId",
           oi.parent_combo_item_id AS "parentComboItemId",
           oi.combo_component_item_id AS "comboComponentItemId",
           oi.combo_selections AS "comboSelections",
           oi.target_table_id AS "targetTableId",
           oi.course_sequence AS "courseSequence",
           oi.prep_time_minutes AS "prepTimeMinutes",
           oi.target_fire_at AS "targetFireAt",
           oi.hold_status AS "holdStatus",
           oi.status AS "itemStatus",
           o.paid_at AS "paidAt",
           o.created_at AS "createdAt",
           COALESCE(o.awaiting_guest_checkin, FALSE) AS "awaitingGuestCheckin",
           COALESCE(oi.serve_timing, mi.default_serve_timing, 'IMMEDIATE') AS "serveTiming",
           oi.claimed_by_staff_id AS "claimedByStaffId",
           oi.claimed_at AS "claimedAt",
           oi.station_id AS "stationId",
           ks.name AS "stationName",
           ks.color_hex AS "stationColor",
           oi.fired_at AS "firedAt",
           oi.started_at AS "startedAt",
           oi.ready_at AS "readyAt",
           oi.bumped_at AS "bumpedAt",
           oi.recalled_at AS "recalledAt",
           CASE
             WHEN o.session_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM orders o_prev
               WHERE o_prev.org_id = o.org_id
                 AND o_prev.session_id = o.session_id
                 AND o_prev.status NOT IN ('CANCELLED', 'AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')
                 AND (o_prev.created_at < o.created_at OR (o_prev.created_at = o.created_at AND o_prev.id < o.id))
             ) THEN true
             ELSE false
           END AS "isAddOnOrder",
           COALESCE(oi.diner_id, o.diner_id) AS "dinerId",
           COALESCE(oi.diner_label, o.diner_label) AS "dinerLabel"
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         LEFT JOIN tables t ON t.id = o.table_id
         LEFT JOIN tables tt ON tt.id = oi.target_table_id
         LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
         LEFT JOIN kitchen_stations ks ON ks.id = oi.station_id AND ks.org_id = oi.org_id AND ks.is_active = true
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         WHERE o.org_id = $1
           ${outletFilter}
           AND ((o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED')
                OR (o.payment_status = 'POSTPAID_OPEN' AND o.order_type = 'DINE_IN' AND ou.billing_mode = 'PAY_AT_END'))
           AND o.status NOT IN ('AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED', 'CANCELLED', 'BILLED')
           AND o.status NOT IN ('COMPLETED')
           AND oi.status NOT IN ('CANCELLED', 'SERVED')
           AND (
             o.order_type IN ('TAKEAWAY', 'PRE_BOOK_DINE_IN')
             OR o.session_id IS NULL
             OR ts.status = 'OPEN'
           )`,
        params,
      );

      const enrichedRows = await this.enrichModifiersAndResolveSpice(db, orgId, rows);

      const mapped: KdsItemTicket[] = rows.map((r, idx) => {
        const enrichedMeta = enrichedRows[idx] ?? { modifiers: [], spiceLevel: r.spiceLevel };
        const canonicalDisplayId = r.displayId || (r.orderNumber ? `ORD-${String(r.orderNumber).padStart(4, '0')}` : `ORD-${r.orderId.slice(-4).toUpperCase()}`);
        return {
          ...r,
          id: r.itemId,
          itemId: r.itemId,
          orderId: r.orderId,
          displayId: canonicalDisplayId,
          orderDisplayId: r.displayId ? canonicalDisplayId : (r.orderNumber ? `#${r.orderNumber}` : `#${r.orderId.slice(-4).toUpperCase()}`),
          dinerId: r.dinerId ?? null,
          dinerLabel: r.dinerLabel ?? null,
          modifiers: enrichedMeta.modifiers,
          spiceLevel: enrichedMeta.spiceLevel,
          targetFireAt: r.targetFireAt ? new Date(r.targetFireAt).toISOString() : null,
          scheduledFor: r.scheduledFor ? new Date(r.scheduledFor).toISOString() : null,
          paidAt: r.paidAt ? new Date(r.paidAt).toISOString() : null,
          createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
          awaitingGuestCheckin: Boolean(r.awaitingGuestCheckin),
          serveTiming: r.serveTiming ?? null,
          claimedAt: r.claimedAt ? new Date(r.claimedAt).toISOString() : null,
          stationId: r.stationId ?? null,
          stationName: r.stationName ?? null,
          stationColor: r.stationColor ?? null,
          firedAt: r.firedAt ? new Date(r.firedAt).toISOString() : null,
          startedAt: r.startedAt ? new Date(r.startedAt).toISOString() : null,
          readyAt: r.readyAt ? new Date(r.readyAt).toISOString() : null,
          bumpedAt: r.bumpedAt ? new Date(r.bumpedAt).toISOString() : null,
          recalledAt: r.recalledAt ? new Date(r.recalledAt).toISOString() : null,
          isAddOnOrder: Boolean(r.isAddOnOrder),
          portion: r.portion ?? 'FULL',
          comboGroupId: r.comboGroupId ?? null,
          parentComboItemId: r.parentComboItemId ?? null,
          comboComponentItemId: r.comboComponentItemId ?? null,
          comboSelections: Array.isArray(r.comboSelections) ? r.comboSelections : null,
          targetTableId: r.targetTableId ?? null,
          itemStatus: r.itemStatus,
          status: r.itemStatus,
        };
      });

      return sortKdsItemTickets(mapped);
    });
  }

  /**
   * GET /api/v1/console/orders/kds/recent-bumped
   * Returns READY / SERVED items bumped within the last 15 minutes eligible for Recall.
   */
  async getRecentBumpedItems(orgId: string, outletId?: string): Promise<KdsItemTicket[]> {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    return withTenantContextRaw(orgId, async (db) => {
      const params: unknown[] = [orgId];
      let outletFilter = '';
      if (outletId) {
        params.push(outletId);
        outletFilter = ` AND o.outlet_id = $${params.length}`;
      }

      const { rows } = await db.query<{
        itemId: string;
        orderId: string;
        displayId?: string;
        orderNumber: number | null;
        orderType: string;
        tableNumber: string;
        scheduledFor: string | null;
        dishName: string;
        quantity: number;
        modifiers: unknown;
        spiceLevel: number | null;
        notes: string | null;
        portion: 'FULL' | 'HALF';
        isComboItem: boolean;
        comboName: string | null;
        comboGroupId: string | null;
        parentComboItemId: string | null;
        comboComponentItemId: string | null;
        comboSelections: unknown;
        targetTableId: string | null;
        courseSequence: number;
        prepTimeMinutes: number;
        targetFireAt: string | null;
        holdStatus: HoldStatus;
        itemStatus: string;
        paidAt: string | null;
        stationId: string | null;
        stationName: string | null;
        stationColor: string | null;
        firedAt: string | null;
        startedAt: string | null;
        readyAt: string | null;
        servedAt: string | null;
        bumpedAt: string | null;
        recalledAt: string | null;
        dinerId: string | null;
        dinerLabel: string | null;
      }>(
        `SELECT
           oi.id AS "itemId",
           oi.order_id AS "orderId",
           COALESCE(o.display_id, CASE WHEN o.order_number IS NOT NULL THEN 'ORD-' || LPAD(o.order_number::text, 4, '0') ELSE 'ORD-' || UPPER(SUBSTRING(o.id::text, 1, 4)) END) AS "displayId",
           o.order_number AS "orderNumber",
           o.order_type AS "orderType",
           COALESCE(tt.table_number, t.table_number, '--') AS "tableNumber",
           o.scheduled_for AS "scheduledFor",
           oi.name_snapshot AS "dishName",
           oi.quantity,
           oi.modifiers,
           mi.spice_level AS "spiceLevel",
           oi.notes,
           COALESCE(oi.portion, 'FULL') AS "portion",
           oi.is_combo_item AS "isComboItem",
           oi.combo_name AS "comboName",
           oi.combo_group_id AS "comboGroupId",
           oi.parent_combo_item_id AS "parentComboItemId",
           oi.combo_component_item_id AS "comboComponentItemId",
           oi.combo_selections AS "comboSelections",
           oi.target_table_id AS "targetTableId",
           oi.course_sequence AS "courseSequence",
           oi.prep_time_minutes AS "prepTimeMinutes",
           oi.target_fire_at AS "targetFireAt",
           oi.hold_status AS "holdStatus",
           oi.status AS "itemStatus",
           o.paid_at AS "paidAt",
           oi.station_id AS "stationId",
           ks.name AS "stationName",
           ks.color_hex AS "stationColor",
           oi.fired_at AS "firedAt",
           oi.started_at AS "startedAt",
           oi.ready_at AS "readyAt",
           oi.served_at AS "servedAt",
           COALESCE(oi.bumped_at, oi.ready_at, oi.served_at, oi.updated_at) AS "bumpedAt",
           oi.recalled_at AS "recalledAt",
           COALESCE(oi.diner_id, o.diner_id) AS "dinerId",
           COALESCE(oi.diner_label, o.diner_label) AS "dinerLabel"
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN tables t ON t.id = o.table_id
         LEFT JOIN tables tt ON tt.id = oi.target_table_id
         LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
         LEFT JOIN kitchen_stations ks ON ks.id = oi.station_id AND ks.org_id = oi.org_id AND ks.is_active = true
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         WHERE o.org_id = $1
           ${outletFilter}
           AND oi.status IN ('READY', 'SERVED')
           AND o.status NOT IN ('CANCELLED', 'BILLED', 'COMPLETED', 'AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')
           AND COALESCE(oi.bumped_at, oi.ready_at, oi.served_at, oi.updated_at) >= (NOW() - INTERVAL '15 minutes')
           AND (
             o.order_type IN ('TAKEAWAY', 'PRE_BOOK_DINE_IN')
             OR o.session_id IS NULL
             OR ts.status = 'OPEN'
           )
         ORDER BY COALESCE(oi.bumped_at, oi.ready_at, oi.served_at, oi.updated_at) DESC
         LIMIT 100`,
        params,
      );

      const safeRows = rows ?? [];
      const enrichedRows = await this.enrichModifiersAndResolveSpice(db, orgId, safeRows);

      return safeRows.map((r, idx) => {
        const enrichedMeta = enrichedRows[idx] ?? { modifiers: [], spiceLevel: r.spiceLevel };
        const canonicalDisplayId =
          r.displayId ||
          (r.orderNumber
            ? `ORD-${String(r.orderNumber).padStart(4, '0')}`
            : `ORD-${r.orderId.slice(-4).toUpperCase()}`);
        return {
          ...r,
          id: r.itemId,
          orderDisplayId: canonicalDisplayId,
          modifiers: enrichedMeta.modifiers,
          spiceLevel: enrichedMeta.spiceLevel,
          targetFireAt: r.targetFireAt ? new Date(r.targetFireAt).toISOString() : null,
          scheduledFor: r.scheduledFor ? new Date(r.scheduledFor).toISOString() : null,
          paidAt: r.paidAt ? new Date(r.paidAt).toISOString() : null,
          firedAt: r.firedAt ? new Date(r.firedAt).toISOString() : null,
          startedAt: r.startedAt ? new Date(r.startedAt).toISOString() : null,
          readyAt: r.readyAt ? new Date(r.readyAt).toISOString() : null,
          servedAt: r.servedAt ? new Date(r.servedAt).toISOString() : null,
          bumpedAt: r.bumpedAt ? new Date(r.bumpedAt).toISOString() : null,
          recalledAt: r.recalledAt ? new Date(r.recalledAt).toISOString() : null,
          status: r.itemStatus,
          portion: r.portion ?? 'FULL',
          comboGroupId: r.comboGroupId ?? null,
          parentComboItemId: r.parentComboItemId ?? null,
          comboComponentItemId: r.comboComponentItemId ?? null,
          comboSelections: Array.isArray(r.comboSelections) ? r.comboSelections : null,
          targetTableId: r.targetTableId ?? null,
        };
      });
    });
  }

  // ─── 3. Background Scheduler Ticker (Runs every 60s) ─────────────────────────

  async runSchedulerTick(): Promise<void> {
    if (this.isTickRunning) return;
    this.isTickRunning = true;
    try {
      await this.autoFireScheduledItems();
      await this.promptServeLaterCourses();
    } catch (err) {
      this.logger.error('Error during kitchen scheduler tick', err);
    } finally {
      this.isTickRunning = false;
    }
  }

  /**
   * Promotes SCHEDULED_WAIT items to ACTIVE when NOW() >= target_fire_at
   * and writes outbox events so KDS receives kds.item_fired via WebSocket.
   * Uses an explicit transaction with FOR UPDATE SKIP LOCKED (+ advisory xact lock)
   * and skips PRE_BOOK_DINE_IN orders still awaiting_guest_checkin.
   */
  private async autoFireScheduledItems(): Promise<void> {
    const pool = getPool();
    type AutoFiredItemRow = {
      id: string;
      order_id: string;
      org_id: string;
      outlet_id?: string | null;
      name_snapshot: string;
      target_fire_at: Date;
    };

    const autoFireSql = `WITH due_candidates AS (
         SELECT oi.id, o.outlet_id
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE oi.hold_status = 'SCHEDULED_WAIT'
           AND COALESCE(o.awaiting_guest_checkin, FALSE) = FALSE
           AND oi.target_fire_at IS NOT NULL
           AND oi.target_fire_at <= now()
           AND oi.status IN ('PENDING', 'CONFIRMED')
           AND o.status NOT IN ('CANCELLED', 'AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED', 'COMPLETED', 'BILLED')
           AND ((o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED')
                OR (o.payment_status = 'POSTPAID_OPEN' AND o.order_type = 'DINE_IN' AND ou.billing_mode = 'PAY_AT_END'))
         ORDER BY oi.target_fire_at ASC, oi.id ASC
         LIMIT 200
         FOR UPDATE OF oi SKIP LOCKED
       )
       UPDATE order_items oi
       SET hold_status = 'ACTIVE',
           fired_at = COALESCE(oi.fired_at, now()),
           updated_at = now()
       FROM due_candidates dc
       WHERE oi.id = dc.id
       RETURNING oi.id, oi.order_id, oi.org_id, dc.outlet_id, oi.name_snapshot, oi.target_fire_at`;

    let dueItems: AutoFiredItemRow[] = [];

    if (typeof (pool as { connect?: unknown }).connect === 'function') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT pg_try_advisory_xact_lock(hashtext('dineflow_kds_auto_fire_ticker'))`,
        );
        const { rows } = await client.query<AutoFiredItemRow>(autoFireSql);
        dueItems = rows;
        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } else {
      const { rows } = await pool.query<AutoFiredItemRow>(autoFireSql);
      dueItems = rows;
    }

    for (const item of dueItems) {
      try {
        await withTenantContextRaw(item.org_id, async (db) => {
          await db.query(
            `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
             VALUES ($1, 'order_item', $2, 'kds.item_fired', $3)`,
            [
              item.org_id,
              item.id,
              JSON.stringify({
                itemId: item.id,
                orderId: item.order_id,
                outletId: item.outlet_id ?? null,
                dishName: item.name_snapshot,
                firedAt: new Date().toISOString(),
              }),
            ],
          );
        });
        this.logger.log(`Auto-fired item ${item.id} (${item.name_snapshot}) for order ${item.order_id}`);
      } catch (err) {
        this.logger.error(`Failed to broadcast auto-fire for item ${item.id}`, err);
      }
    }
  }

  /**
   * Serve-Later Auto-Prompter:
   * 1. Records main_course_served_at = NOW() once all Course 1 & 2 items become SERVED.
   * 2. Uses a transaction with FOR UPDATE SKIP LOCKED (+ advisory xact lock) to claim orders
   *    atomically and emit course.prompt_serve_later without duplicate prompts across replicas.
   */
  private async promptServeLaterCourses(): Promise<void> {
    const pool = getPool();
    type PromptCandidateRow = {
      id: string;
      org_id: string;
      outlet_id: string;
      session_id: string | null;
      main_course_served_at: Date;
    };

    const markServedSql = `WITH eligible AS (
         SELECT o.id
         FROM orders o
         WHERE o.status NOT IN ('CANCELLED', 'BILLED', 'PAYMENT_EXPIRED', 'AWAITING_PAYMENT')
           AND COALESCE(o.awaiting_guest_checkin, FALSE) = FALSE
           AND o.main_course_served_at IS NULL
           AND EXISTS (
             SELECT 1 FROM order_items oi
             WHERE oi.order_id = o.id AND oi.course_sequence IN (1, 2)
           )
           AND NOT EXISTS (
             SELECT 1 FROM order_items oi
             WHERE oi.order_id = o.id
               AND oi.course_sequence IN (1, 2)
               AND oi.status NOT IN ('SERVED', 'CANCELLED')
           )
         ORDER BY o.id ASC
         LIMIT 200
         FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE orders o
       SET main_course_served_at = now(), updated_at = now()
       FROM eligible e
       WHERE o.id = e.id`;

    const claimCandidatesSql = `WITH prompt_candidates AS (
         SELECT o.id
         FROM orders o
         WHERE o.status NOT IN ('CANCELLED', 'BILLED', 'PAYMENT_EXPIRED', 'AWAITING_PAYMENT')
           AND COALESCE(o.awaiting_guest_checkin, FALSE) = FALSE
           AND o.main_course_served_at IS NOT NULL
           AND o.serve_later_prompt_sent_at IS NULL
           AND o.main_course_served_at <= now() - INTERVAL '15 minutes'
           AND EXISTS (
             SELECT 1 FROM order_items oi
             WHERE oi.order_id = o.id
               AND oi.hold_status = 'SERVE_LATER_HOLD'
               AND oi.status NOT IN ('CANCELLED', 'SERVED')
           )
         ORDER BY o.main_course_served_at ASC, o.id ASC
         LIMIT 200
         FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE orders o
       SET serve_later_prompt_sent_at = now(), updated_at = now()
       FROM prompt_candidates pc
       WHERE o.id = pc.id
       RETURNING o.id, o.org_id, o.outlet_id, o.session_id, o.main_course_served_at`;

    let candidates: PromptCandidateRow[] = [];

    if (typeof (pool as { connect?: unknown }).connect === 'function') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT pg_try_advisory_xact_lock(hashtext('dineflow_kds_serve_later_prompter'))`,
        );
        await client.query(markServedSql);
        const { rows } = await client.query<PromptCandidateRow>(claimCandidatesSql);
        candidates = rows;
        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } else {
      await pool.query(markServedSql);
      const { rows } = await pool.query<PromptCandidateRow>(claimCandidatesSql);
      candidates = rows;
    }

    for (const ord of candidates) {
      try {
        await withTenantContextRaw(ord.org_id, async (db) => {
          // Emit course.prompt_serve_later event to customer & captain consoles
          await db.query(
            `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
             VALUES ($1, 'order', $2, 'course.prompt_serve_later', $3)`,
            [
              ord.org_id,
              ord.id,
              JSON.stringify({
                orderId: ord.id,
                sessionId: ord.session_id,
                outletId: ord.outlet_id,
                promptTime: new Date().toISOString(),
              }),
            ],
          );
        });
        this.logger.log(`Dispatched course.prompt_serve_later for order ${ord.id}`);
      } catch (err) {
        this.logger.error(`Failed to send serve-later prompt for order ${ord.id}`, err);
      }
    }
  }

  // ─── 4. Serve-Later Snooze ───────────────────────────────────────────────────

  /**
   * Postpones the auto-prompt by snoozeMinutes (default 10 minutes)
   */
  async snoozeServeLater(
    orgId: string,
    orderId: string,
    snoozeMinutes = 10,
    scope?: CustomerAccessScope,
    staffOutletId?: string,
  ): Promise<{ success: boolean }> {
    return withTenantContextRaw(orgId, async (db) => {
      const { rows: ordRows } = await db.query<{
        id: string;
        outlet_id: string;
        session_id: string | null;
        customer_id: string | null;
        temp_customer_id: string | null;
        session_customer_id: string | null;
        session_temp_customer_id: string | null;
        table_sharing_mode: string | null;
      }>(
        `SELECT o.id, o.outlet_id, o.session_id, o.customer_id, o.temp_customer_id,
                ts.customer_id AS session_customer_id,
                ts.temp_customer_id AS session_temp_customer_id,
                ou.table_sharing_mode
         FROM orders o
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2
         FOR UPDATE OF o`,
        [orderId, orgId],
      );
      const orderRow = ordRows[0];
      if (!orderRow) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
      }
      if (staffOutletId) {
        assertStaffOutletAccess(staffOutletId, orderRow.outlet_id);
      }
      if (scope) {
        assertCustomerAccessScope(scope, orderRow);
      }

      // By resetting serve_later_prompt_sent_at and bumping main_course_served_at,
      // the ticker will wait an additional snoozeMinutes before prompting again.
      const intervalMinutes = Math.max(1, 15 - snoozeMinutes);
      const res = await db.query(
        `UPDATE orders
         SET main_course_served_at = now() - ($3 || ' minutes')::interval,
             serve_later_prompt_sent_at = NULL,
             updated_at = now()
         WHERE id = $1 AND org_id = $2
         RETURNING id`,
        [orderId, orgId, intervalMinutes],
      );

      if (!res.rows[0]) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
      }

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'SERVE_LATER_SNOOZED', 'CUSTOMER', null, $3)`,
        [orgId, orderId, JSON.stringify({ snoozeMinutes, snoozedAt: new Date().toISOString() })],
      );

      return { success: true };
    });
  }

  // ─── 5. Check Table Reservation Availability ─────────────────────────────────

  async checkAvailability(
    orgIdOrOutletId: string,
    dto: CheckAvailabilityDto,
    existingClient?: PoolClient,
  ): Promise<AvailabilityResult> {
    const guestCount = dto.guest_count;
    const reservedFor = new Date(dto.reserved_for);
    const durationMinutes = dto.duration_minutes ?? 90;
    const reservedUntil = new Date(reservedFor.getTime() + durationMinutes * 60_000);

    const evaluate = async (client: PoolClient, targetOrgId: string): Promise<AvailabilityResult> => {
      // 1. Fetch active tables for this outlet
      const { rows: allTables } = await client.query<{
        id: string;
        table_number: string;
        capacity: number;
      }>(
        `SELECT id, table_number, capacity
         FROM tables
         WHERE org_id = $1 AND outlet_id = $2 AND is_active = true
         ORDER BY capacity ASC, table_number ASC`,
        [targetOrgId, dto.outlet_id],
      );

      if (allTables.length === 0) {
        return {
          available: false,
          tables: [],
          total_capacity: 0,
          guest_count: guestCount,
          reserved_for: dto.reserved_for,
        };
      }

      // 2. Fetch occupied/conflicting reservations in this time window
      const { rows: conflicts } = await client.query<{ assigned_table_ids: string[] }>(
        `SELECT assigned_table_ids
         FROM table_reservations
         WHERE org_id = $1
           AND outlet_id = $2
           AND status IN ('PENDING_PAYMENT', 'CONFIRMED', 'SEATED')
           AND reserved_for < $3
           AND (reserved_for + (duration_minutes || ' minutes')::interval) > $4`,
        [targetOrgId, dto.outlet_id, reservedUntil, reservedFor],
      );

      const busyTableIds = new Set<string>();
      for (const c of conflicts) {
        for (const tid of c.assigned_table_ids || []) {
          busyTableIds.add(tid);
        }
      }

      const freeTables = allTables.filter((t) => !busyTableIds.has(t.id));

      // 3. Find single table match (best fit: minimum capacity >= guestCount)
      const singleMatch = freeTables.find((t) => t.capacity >= guestCount);
      if (singleMatch) {
        return {
          available: true,
          tables: [singleMatch],
          total_capacity: singleMatch.capacity,
          guest_count: guestCount,
          reserved_for: dto.reserved_for,
        };
      }

      // 4. Combine tables if no single table is large enough
      const selectedTables: AvailableTableOption[] = [];
      let accumulatedCapacity = 0;

      // Pick larger available tables first to minimize fragmentation
      const sortedDesc = [...freeTables].sort((a, b) => b.capacity - a.capacity);
      for (const tbl of sortedDesc) {
        selectedTables.push(tbl);
        accumulatedCapacity += tbl.capacity;
        if (accumulatedCapacity >= guestCount) {
          break;
        }
      }

      if (accumulatedCapacity >= guestCount) {
        return {
          available: true,
          tables: selectedTables,
          total_capacity: accumulatedCapacity,
          guest_count: guestCount,
          reserved_for: dto.reserved_for,
        };
      }

      return {
        available: false,
        tables: [],
        total_capacity: 0,
        guest_count: guestCount,
        reserved_for: dto.reserved_for,
      };
    };

    if (existingClient) {
      return evaluate(existingClient, orgIdOrOutletId);
    }

    const pool = getPool();
    const { rows: orgRows } = await pool.query<{ resolve_outlet_org: string | null }>(
      `SELECT resolve_outlet_org($1) AS resolve_outlet_org`,
      [dto.outlet_id],
    );
    const resolvedOrgId = orgRows[0]?.resolve_outlet_org ?? (orgIdOrOutletId !== dto.outlet_id ? orgIdOrOutletId : null);
    if (!resolvedOrgId || !UUID_RE.test(resolvedOrgId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);
    }

    return withTenantContextRaw(resolvedOrgId, (client) => evaluate(client, resolvedOrgId));
  }

  // ─── 6. Create Table Reservation with Concurrency Lock (App + DB Defense in Depth) ───

  async createReservation(
    outletId: string,
    dto: {
      guest_count: number;
      reserved_for: string;
      duration_minutes?: number;
      customer_name?: string;
      customer_phone?: string;
      table_ids?: string[];
    },
    customerId?: string | null,
  ): Promise<{
    id: string;
    reservationId: string;
    outletId: string;
    tableIds: string[];
    reservedFor: string;
    durationMinutes: number;
    guestCount: number;
    status: string;
  }> {
    const pool = getPool();
    // 1. Resolve org_id safely under FORCE RLS via SECURITY DEFINER helper
    const { rows: orgRows } = await pool.query<{ resolve_outlet_org: string | null }>(
      `SELECT resolve_outlet_org($1) AS resolve_outlet_org`,
      [outletId],
    );
    const orgId = orgRows[0]?.resolve_outlet_org ?? null;
    if (!orgId) throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);

    const reservedFor = new Date(dto.reserved_for);
    const durationMinutes = dto.duration_minutes ?? 90;
    const reservedUntil = new Date(reservedFor.getTime() + durationMinutes * 60_000);

    return withTenantContextRaw(orgId, async (client) => {
      // 2. Select candidate tables: if dto.table_ids provided, use them; else check availability inside TX
      let candidateTableIds = dto.table_ids;
      if (!candidateTableIds || candidateTableIds.length === 0) {
        const avail = await this.checkAvailability(
          orgId,
          {
            outlet_id: outletId,
            guest_count: dto.guest_count,
            reserved_for: dto.reserved_for,
            duration_minutes: durationMinutes,
          },
          client,
        );
        if (!avail.available || avail.tables.length === 0) {
          throw domainError(ErrorCode.CONFLICT, 'Table no longer available', 409);
        }
        candidateTableIds = avail.tables.map((t) => t.id);
      }

      // 3. Sort candidate table IDs deterministically in ascending order to prevent deadlocks
      const sortedTableIds = [...candidateTableIds].sort();

      // 4. Lock candidate tables rows in deterministic ascending order FOR UPDATE
      const { rows: lockedTables } = await client.query<{ id: string }>(
        `SELECT id FROM tables WHERE id = ANY($1) AND org_id = $2 AND outlet_id = $3 ORDER BY id ASC FOR UPDATE`,
        [sortedTableIds, orgId, outletId],
      );
      if (lockedTables.length !== sortedTableIds.length) {
        throw domainError(ErrorCode.CONFLICT, 'Table no longer available', 409);
      }

      // 5. Re-verify zero overlapping slots in table_reservation_slots within the same transaction
      const { rows: overlapRows } = await client.query<{ id: string }>(
        `SELECT id FROM table_reservation_slots
         WHERE table_id = ANY($1)
           AND org_id = $2
           AND status IN ('PENDING_PAYMENT', 'CONFIRMED', 'SEATED')
           AND slot_range && tstzrange($3, $4, '[)')`,
        [sortedTableIds, orgId, reservedFor, reservedUntil],
      );
      if (overlapRows.length > 0) {
        throw domainError(ErrorCode.CONFLICT, 'Table no longer available', 409);
      }

      // 6. Insert into table_reservations & table_reservation_slots
      try {
        const { rows: resRows } = await client.query<{ id: string }>(
          `INSERT INTO table_reservations (org_id, outlet_id, customer_id, customer_name, customer_phone,
                                           guest_count, assigned_table_ids, reserved_for, duration_minutes, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING_PAYMENT')
           RETURNING id`,
          [
            orgId,
            outletId,
            customerId ?? null,
            dto.customer_name ?? null,
            dto.customer_phone ?? null,
            dto.guest_count,
            sortedTableIds,
            reservedFor,
            durationMinutes,
          ],
        );
        const reservationId = resRows[0]!.id;

        for (const tid of sortedTableIds) {
          await client.query(
            `INSERT INTO table_reservation_slots (org_id, outlet_id, reservation_id, table_id, slot_range, status)
             VALUES ($1, $2, $3, $4, tstzrange($5, $6, '[)'), 'PENDING_PAYMENT')`,
            [orgId, outletId, reservationId, tid, reservedFor, reservedUntil],
          );
        }

        return {
          id: reservationId,
          reservationId,
          outletId,
          tableIds: sortedTableIds,
          reservedFor: dto.reserved_for,
          durationMinutes,
          guestCount: dto.guest_count,
          status: 'PENDING_PAYMENT',
        };
      } catch (err: any) {
        if (err && (err.code === '23P01' || String(err.message).includes('table_reservation_slots_no_overlap'))) {
          throw domainError(ErrorCode.CONFLICT, 'Table no longer available', 409);
        }
        throw err;
      }
    });
  }
}
