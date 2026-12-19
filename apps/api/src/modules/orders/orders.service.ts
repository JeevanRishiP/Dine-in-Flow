import { randomInt, randomUUID } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { withTenantContextRaw } from '../../db/client.js';
import { domainError } from '../../common/errors/domain-error.js';
import {
  assertCustomerAccessScope,
  type CustomerAccessScope,
} from '../../common/utils/ownership.utils.js';
import { assertStaffOutletAccess } from '../../common/utils/outlet-scope.utils.js';
import { BillingMode, ErrorCode, FeatureKey, PaymentStatus, TableFloorState } from '@dineflow/contracts';
import { EntitlementsService } from '../entitlements/entitlements.service.js';
import { KitchenSchedulerService } from './kitchen-scheduler.service.js';
import {
  countActiveSessionDevicesInTx,
  sanitizeGuestDisplayLabel,
  upsertSessionParticipantInTx,
} from '../tables/session-participant.helper.js';
import {
  canTransitionOrder,
  canTransitionItem,
  deriveOrderStatus,
  isTerminalOrderStatus,
  type OrderStatus,
  type ItemStatus,
} from './order-state-machine.js';
import {
  computeQuote,
  computeIndianGstBreakdown,
  computeTax,
  computeComboUnitPricePaise,
  decomposeComboLineIntoOrderItems,
  DEFAULT_GST_CONFIG,
  NOOP_DISCOUNT,
  PricingValidationError,
  type IndianGstConfigInput,
  type PriceLineInput,
  type ComboComponentConfigInput,
  type ComboComponentSelectionInput,
} from './pricing.engine.js';
import type {
  QuoteOrderSchema,
  PlaceOrderSchema,
  UpdateOrderStatusSchema,
  UpdateItemStatusSchema,
  OrderQuerySchema,
  ReassignItemTableSchema,
  RecallItemSchema,
  VoidItemSchema,
} from './orders.dto.js';
import type { z } from 'zod';

type QuoteOrderInput    = z.infer<typeof QuoteOrderSchema>;
type PlaceOrderInput    = z.infer<typeof PlaceOrderSchema>;
type UpdateOrderStatusInput = z.infer<typeof UpdateOrderStatusSchema>;
type UpdateItemStatusInput  = z.infer<typeof UpdateItemStatusSchema>;
type OrderQueryInput    = z.infer<typeof OrderQuerySchema>;
type ReassignItemTableInput = z.infer<typeof ReassignItemTableSchema>;
type RecallItemInput    = z.infer<typeof RecallItemSchema>;
type VoidItemInput      = z.infer<typeof VoidItemSchema>;

/**
 * Orders Service
 *
 * Key invariants (AGENTS §2):
 *  - Rule 1: all money in integer paise — never floating point.
 *  - Rule 2: prices are NEVER trusted from the client — derived from DB and
 *    computed by the pure pricing engine.
 *  - Rule 6: order_events and outbox_events written in same TX as the state change.
 *  - Rule 8: idempotency_key enforced at DB level (unique index on orders).
 *
 * PRICE_CHANGED flow (§8):
 *   POST /orders/quote → returns quote + price_fingerprint.
 *   POST /orders       → server re-derives quote; if fingerprint differs → 409 with fresh quote.
 *   Client must re-confirm before retrying with new fingerprint.
 *
 * NEEDS_HUMAN_REVIEW: pricing derivation, idempotency replay, state transitions
 * Reference: ARCH §8, AGENTS §2 rule 1+2+6+8
 */
const ORDER_ITEM_SELECT_FIELDS =
  'oi.id, oi.menu_item_id, oi.name_snapshot, oi.unit_price_paise, oi.quantity, oi.line_total_paise, oi.modifiers, oi.notes, oi.status, oi.target_table_id, tt.table_number AS target_table_number, oi.course_sequence, oi.prep_time_minutes, oi.target_fire_at, oi.hold_status, oi.claimed_by_staff_id, oi.claimed_at, oi.is_combo_item, oi.combo_name, oi.combo_group_id, oi.parent_combo_item_id, oi.combo_component_item_id, COALESCE(oi.portion, \'FULL\') AS portion, oi.serve_timing, oi.diner_id, oi.diner_label, oi.diner_profile_id, oi.combo_selections, oi.station_id, oi.fired_at, oi.started_at, oi.ready_at, oi.served_at, oi.bumped_at, oi.recalled_at, oi.voided_at, oi.void_reason, oi.is_post_fire_void, oi.created_at, oi.updated_at';

interface BuiltPriceLineInput extends PriceLineInput {
  is_combo_item?: boolean;
  combo_name?: string | null;
  portion?: 'FULL' | 'HALF';
  normalized_combo_selections?: unknown[] | null;
  decomposed_combo_spec?: {
    parentComboItemId: string;
    comboName: string;
    comboDiscountBps: number;
    components: ComboComponentConfigInput[];
    selections: ComboComponentSelectionInput[];
  };
}

@Injectable()
export class OrdersService {
  private static readonly UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  constructor(
    @Optional() private readonly entitlementsService?: EntitlementsService,
    @Optional() private readonly kitchenScheduler?: KitchenSchedulerService,
  ) {}

  // ─── Quote ───────────────────────────────────────────────────────────────────

  async quoteOrder(orgId: string, dto: QuoteOrderInput, scope?: CustomerAccessScope) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    return withTenantContextRaw(orgId, async (db) => {
      const { rows: sRows } = await db.query<{
        id: string;
        outlet_id: string;
        customer_id: string | null;
        temp_customer_id?: string | null;
        gst_regime?: string | null;
        gst_mode?: string | null;
        default_gst_rate_bps?: number | null;
        table_sharing_mode?: string | null;
      }>(
        `SELECT ts.id, ts.outlet_id, ts.customer_id, ts.temp_customer_id,
                ou.gst_regime, ou.gst_mode, ou.default_gst_rate_bps, ou.table_sharing_mode
         FROM table_sessions ts
         LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
         WHERE ts.id = $1 AND ts.org_id = $2`,
        [dto.session_id, orgId],
      );
      const session = sRows[0];
      if (!session) throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
      if (scope) {
        assertCustomerAccessScope(scope, {
          session_id: session.id,
          session_customer_id: session.customer_id,
          session_temp_customer_id: session.temp_customer_id,
          table_sharing_mode: session.table_sharing_mode,
          is_session_check: true,
        });
      }
      const pricingInput = await this.buildPricingInput(orgId, session.outlet_id, dto.items, db);
      const gstConfig: IndianGstConfigInput = {
        gstRegime: session.gst_regime ?? 'REGULAR',
        gstMode: session.gst_mode ?? 'EXCLUSIVE',
        defaultGstRateBps: Number(session.default_gst_rate_bps ?? 500),
      };
      const quote = this.computeQuoteOrThrow(pricingInput, dto.tip_paise ?? 0, gstConfig);
      return { ...quote, session_id: dto.session_id };
    });
  }

  // ─── List / Get ──────────────────────────────────────────────────────────────

  async listOrders(orgId: string, query: OrderQueryInput) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    const targetOrgId = orgId;

    return withTenantContextRaw(targetOrgId, async (db) => {
      const params: unknown[] = [targetOrgId];
      // Zero-Leak Payment Gate: Filter out any unpaid / awaiting / cancelled payment orders from console
      const clauses: string[] = [
        'o.org_id = $1',
        `o.status NOT IN ('AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')`,
        `((o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED') OR (o.payment_status = 'POSTPAID_OPEN' AND o.order_type = 'DINE_IN' AND ou.billing_mode = 'PAY_AT_END'))`,
      ];

      if (query.outlet_id)  { params.push(query.outlet_id);  clauses.push(`o.outlet_id = $${params.length}`); }
      if (query.status)     { params.push(query.status);     clauses.push(`o.status = $${params.length}`); }
      if (query.session_id) { params.push(query.session_id); clauses.push(`o.session_id = $${params.length}`); }

      if (!query.status) {
        clauses.push(`o.status NOT IN ('CANCELLED', 'BILLED', 'COMPLETED')`);
        clauses.push(`(o.order_type IN ('TAKEAWAY', 'PRE_BOOK_DINE_IN') OR o.session_id IS NULL OR ts.status = 'OPEN')`);
      }

      params.push(query.limit, query.offset);
      const limitIdx  = params.length - 1;
      const offsetIdx = params.length;

      const { rows } = await db.query(
        `SELECT o.id, o.display_id, o.order_number, o.diner_id, o.diner_label,
                o.status, o.payment_status, o.payment_method, o.order_type, o.scheduled_for, o.paid_at,
                COALESCE(o.awaiting_guest_checkin, FALSE) AS awaiting_guest_checkin,
                o.guest_checked_in_at,
                o.subtotal_paise, o.tax_paise, o.discount_paise, o.total_paise,
                o.idempotency_key, o.session_id, o.table_id, o.notes, o.created_at, o.updated_at,
                t.table_number
         FROM orders o
         LEFT JOIN tables t ON t.id = o.table_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY o.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params,
      );

      for (const r of rows) {
        const dId = (r as Record<string, unknown>)['display_id'] as string || ((r as Record<string, unknown>)['order_number'] ? `ORD-${String((r as Record<string, unknown>)['order_number']).padStart(4, '0')}` : `ORD-${String((r as Record<string, unknown>)['id']).slice(-4).toUpperCase()}`);
        (r as Record<string, unknown>)['displayId'] = dId;
        (r as Record<string, unknown>)['display_id'] = dId;
        (r as Record<string, unknown>)['dinerId'] = (r as Record<string, unknown>)['diner_id'] ?? null;
        (r as Record<string, unknown>)['dinerLabel'] = (r as Record<string, unknown>)['diner_label'] ?? null;
        (r as Record<string, unknown>)['awaitingGuestCheckin'] = Boolean(
          (r as Record<string, unknown>)['awaiting_guest_checkin'],
        );
        (r as Record<string, unknown>)['guestCheckedInAt'] =
          (r as Record<string, unknown>)['guest_checked_in_at'] ?? null;
      }

      await this.attachItemsToOrders(targetOrgId, rows, db);

      return rows;
    });
  }

  async getOrder(
    orgId: string,
    orderId: string,
    scope?: CustomerAccessScope,
    staffOutletId?: string,
  ) {
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      const order = await this.getOrderInTx(targetOrgId, orderId, db);
      const orderRec = order as Record<string, unknown>;
      const session_id = orderRec['session_id'] as string | undefined;
      const customer_id = orderRec['customer_id'] as string | undefined;
      const temp_customer_id = orderRec['temp_customer_id'] as string | undefined;

      if (staffOutletId) {
        assertStaffOutletAccess(staffOutletId, orderRec['outlet_id'] as string | undefined);
      }
      if (scope) {
        let sessionCustomerId: string | null = null;
        let sessionTempCustomerId: string | null = null;
        let tableSharingMode: string | null = null;
        if (session_id) {
          const { rows: sRows } = await db.query<{
            customer_id: string | null;
            temp_customer_id?: string | null;
            table_sharing_mode?: string | null;
          }>(
            `SELECT ts.customer_id, ts.temp_customer_id, ou.table_sharing_mode
             FROM table_sessions ts
             LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
             WHERE ts.id = $1 AND ts.org_id = $2`,
            [session_id, targetOrgId],
          );
          sessionCustomerId = sRows[0]?.customer_id ?? null;
          sessionTempCustomerId = sRows[0]?.temp_customer_id ?? null;
          tableSharingMode = sRows[0]?.table_sharing_mode ?? null;
        }
        assertCustomerAccessScope(scope, {
          session_id,
          customer_id,
          session_customer_id: sessionCustomerId,
          temp_customer_id: temp_customer_id ?? null,
          session_temp_customer_id: sessionTempCustomerId,
          table_sharing_mode: tableSharingMode,
        });
      }
      return order;
    });
  }

  async getMyOrders(orgId: string, scope: CustomerAccessScope) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    return withTenantContextRaw(orgId, async (db) => {
      let whereClause = '';
      const params: unknown[] = [orgId];

      if (scope.customerId) {
        params.push(scope.customerId);
        if (scope.tempCustomerId) {
          params.push(scope.tempCustomerId);
          whereClause = `(o.customer_id = $2 OR o.temp_customer_id = $3)`;
        } else {
          whereClause = `o.customer_id = $2`;
        }
      } else if (scope.tempCustomerId) {
        const { rows: tcRows } = await db.query<{ status: string }>(
          `SELECT status FROM temp_customers WHERE id = $1 AND org_id = $2`,
          [scope.tempCustomerId, orgId],
        );
        if (tcRows[0]?.status === 'DISSOLVED') {
          return [];
        }
        params.push(scope.tempCustomerId);
        whereClause = `o.temp_customer_id = $2`;
      } else if (scope.sessionId) {
        params.push(scope.sessionId);
        whereClause = `o.session_id = $2`;
      } else {
        throw domainError(ErrorCode.UNAUTHORIZED, 'Customer or table session identity required.', 401);
      }

      const { rows: orders } = await db.query(
        `SELECT o.*, t.table_number,
                CASE
                  WHEN o.payment_status::text = 'PAID' THEN 'PAID'
                  WHEN o.payment_status::text = 'POSTPAID_OPEN' THEN 'POSTPAID_OPEN'
                  ELSE COALESCE(
                    (SELECT p.status::text FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1),
                    o.payment_status::text
                  )
                END as payment_status,
                COALESCE(
                  (SELECT p.method::text FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1),
                  o.payment_method::text
                ) as payment_method,
                (SELECT p.settled_at FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1) as payment_settled_at
         FROM orders o
         LEFT JOIN tables t ON t.id = o.table_id
         WHERE o.org_id = $1 AND ${whereClause}
         ORDER BY o.created_at DESC`,
        params,
      );
      await this.attachItemsToOrders(orgId, orders, db);
      return orders;
    });
  }

  async getOrdersBySession(orgId: string, sessionId: string, scope?: CustomerAccessScope) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    if (!OrdersService.UUID_RE.test(sessionId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
    }

    return withTenantContextRaw(orgId, async (db) => {
      let sessSharingMode: string | null = null;
      if (scope) {
        const { rows: sRows } = await db.query<{
          id: string;
          customer_id: string | null;
          temp_customer_id: string | null;
          table_sharing_mode?: string | null;
        }>(
          `SELECT ts.id, ts.customer_id, ts.temp_customer_id, ou.table_sharing_mode
           FROM table_sessions ts
           LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
           WHERE ts.id = $1 AND ts.org_id = $2`,
          [sessionId, orgId],
        );
        const sess = sRows[0];
        if (!sess) throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
        sessSharingMode = sess.table_sharing_mode ?? null;
        assertCustomerAccessScope(scope, {
          session_id: sess.id,
          session_customer_id: sess.customer_id,
          session_temp_customer_id: sess.temp_customer_id,
          table_sharing_mode: sessSharingMode,
          is_session_check: true,
        });
      }

      const params: unknown[] = [sessionId, orgId];
      let ownerFilter = '';
      if (scope?.customerId && scope?.tempCustomerId) {
        params.push(scope.customerId, scope.tempCustomerId);
        ownerFilter = ` AND (o.customer_id = $${params.length - 1} OR o.temp_customer_id = $${params.length})`;
      } else if (scope?.customerId) {
        params.push(scope.customerId);
        ownerFilter = ` AND o.customer_id = $${params.length}`;
      } else if (scope?.tempCustomerId) {
        params.push(scope.tempCustomerId);
        ownerFilter = ` AND o.temp_customer_id = $${params.length}`;
      } else if (scope && sessSharingMode === 'SHARED_COMMUNAL') {
        ownerFilter = ` AND 1 = 0`;
      }

      const { rows: orders } = await db.query(
        `SELECT o.*, t.table_number,
                CASE
                  WHEN o.payment_status::text = 'PAID' THEN 'PAID'
                  WHEN o.payment_status::text = 'POSTPAID_OPEN' THEN 'POSTPAID_OPEN'
                  ELSE COALESCE(
                    (SELECT p.status::text FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1),
                    o.payment_status::text
                  )
                END as payment_status,
                COALESCE(
                  (SELECT p.method::text FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1),
                  o.payment_method::text
                ) as payment_method,
                (SELECT p.settled_at FROM payments p WHERE p.order_id = o.id ORDER BY (p.status = 'PAID') DESC, p.created_at DESC LIMIT 1) as payment_settled_at
         FROM orders o
         LEFT JOIN tables t ON t.id = o.table_id
         WHERE o.session_id = $1 AND o.org_id = $2 ${ownerFilter}
         ORDER BY o.created_at DESC`,
        params,
      );
      await this.attachItemsToOrders(orgId, orders, db);
      return orders;
    });
  }

  async requestSessionBill(
    orgId: string,
    sessionId: string,
    actorId: string,
    scope: CustomerAccessScope,
    notes?: string,
  ) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    if (!OrdersService.UUID_RE.test(sessionId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
    }

    return withTenantContextRaw(orgId, async (db) => {
      const { rows: sRows } = await db.query<{
        id: string;
        outlet_id: string;
        table_id: string;
        table_number: string | null;
        status: string;
        customer_id: string | null;
        temp_customer_id: string | null;
        billing_mode: string | null;
        table_sharing_mode?: string | null;
      }>(
        `SELECT ts.id, ts.outlet_id, ts.table_id, t.table_number, ts.status,
                ts.customer_id, ts.temp_customer_id, ou.billing_mode, ou.table_sharing_mode
         FROM table_sessions ts
         LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
         LEFT JOIN tables t ON t.id = ts.table_id
         WHERE ts.id = $1 AND ts.org_id = $2`,
        [sessionId, orgId],
      );
      const session = sRows[0];
      if (!session) {
        throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
      }

      assertCustomerAccessScope(scope, {
        session_id: session.id,
        session_customer_id: session.customer_id,
        session_temp_customer_id: session.temp_customer_id,
        table_sharing_mode: session.table_sharing_mode,
        is_session_check: true,
      });

      if (session.status !== 'OPEN') {
        throw domainError(ErrorCode.VALIDATION_ERROR, 'Session is not open.', 400);
      }
      if (session.billing_mode !== BillingMode.PAY_AT_END) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Bill request is only available for PAY_AT_END outlets.',
          409,
        );
      }
      if (this.entitlementsService) {
        await this.entitlementsService.assertFeatureEnabled(
          orgId,
          FeatureKey.PAY_AT_END_POSTPAID,
          db,
        );
      }

      const { rows: openOrders } = await db.query<{
        id: string;
        total_paise: string | number;
      }>(
        `SELECT id, total_paise
         FROM orders
         WHERE session_id = $1
           AND org_id = $2
           AND payment_status = 'POSTPAID_OPEN'
           AND order_type = 'DINE_IN'
           AND status NOT IN ('CANCELLED', 'BILLED', 'AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')
         ORDER BY created_at ASC`,
        [session.id, orgId],
      );

      if (openOrders.length === 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          'No open postpaid orders found for this table session.',
          409,
        );
      }

      const totalPaise = openOrders.reduce((acc, o) => acc + Number(o.total_paise), 0);
      const orderIds = openOrders.map((o) => o.id);
      const validActorUuid = OrdersService.UUID_RE.test(actorId) ? actorId : null;

      await db.query(
        `UPDATE tables
         SET floor_state = 'BILL_REQUESTED',
             state_changed_at = now(),
             updated_at = now()
         WHERE org_id = $1
           AND (id = $2 OR merged_into_table_id = $2)
           AND floor_state <> 'DIRTY'`,
        [orgId, session.table_id],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
        [
          orgId,
          session.table_id,
          JSON.stringify({
            outlet_id: session.outlet_id,
            table_id: session.table_id,
            table_number: session.table_number ?? null,
            floor_state: 'BILL_REQUESTED',
            session_id: session.id,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table_session', $2, 'table.bill_requested', $3)`,
        [
          orgId,
          session.id,
          JSON.stringify({
            session_id: session.id,
            outlet_id: session.outlet_id,
            table_id: session.table_id,
            table_number: session.table_number ?? null,
            open_order_count: openOrders.length,
            open_order_ids: orderIds,
            total_paise: totalPaise,
            notes: notes?.trim() || null,
            requested_by: actorId,
          }),
        ],
      );

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'customer', 'table.bill_requested', 'table_session', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          session.id,
          JSON.stringify({
            outlet_id: session.outlet_id,
            table_id: session.table_id,
            order_ids: orderIds,
            total_paise: totalPaise,
          }),
        ],
      );

      return {
        sessionId: session.id,
        outletId: session.outlet_id,
        tableId: session.table_id,
        tableNumber: session.table_number ?? null,
        openOrderCount: openOrders.length,
        orderIds,
        totalPaise,
        billRequestedAt: new Date().toISOString(),
      };
    });
  }

  // ─── Place Order ─────────────────────────────────────────────────────────────

  async placeOrder(
    orgId: string,
    dto: PlaceOrderInput,
    actorId: string,
    actorType: 'STAFF' | 'CUSTOMER',
    scope?: CustomerAccessScope,
    staffOutletId?: string,
  ) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    if (scope?.sessionId && dto.session_id !== scope.sessionId) {
      throw domainError(ErrorCode.FORBIDDEN, 'Access denied for this table session.', 403);
    }
    const targetOrgId = orgId;

    return withTenantContextRaw(targetOrgId, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `${targetOrgId}:${dto.idempotency_key}`,
      ]);

      // ── 1. Idempotency check ──────────────────────────────────────────────────
      const { rows: existing } = await db.query<{ id: string }>(
        `SELECT id FROM orders WHERE org_id = $1 AND idempotency_key = $2`,
        [targetOrgId, dto.idempotency_key],
      );
      if (existing[0]) {
        const replayedOrder = await this.getOrderInTx(targetOrgId, existing[0].id, db);
        const replayedSessionId =
          typeof (replayedOrder as Record<string, unknown>)?.['session_id'] === 'string'
            ? ((replayedOrder as Record<string, unknown>)['session_id'] as string)
            : null;
        if (scope && replayedSessionId && replayedSessionId !== dto.session_id) {
          throw domainError(ErrorCode.FORBIDDEN, 'Access denied for this table session.', 403);
        }
        return replayedOrder;
      }

      // ── 2. Verify session is open ─────────────────────────────────────────────
      const { rows: sessionRows } = await db.query<{
        id: string;
        table_id: string;
        outlet_id: string;
        status: string;
        customer_id: string | null;
        temp_customer_id?: string | null;
        billing_mode?: string | null;
        prebook_fire_mode?: string | null;
        gst_regime?: string | null;
        gst_mode?: string | null;
        default_gst_rate_bps?: number | null;
        table_sharing_mode?: string | null;
      }>(
        `SELECT ts.id, ts.table_id, ts.outlet_id, ts.status, ts.customer_id, ts.temp_customer_id,
                ou.billing_mode, ou.prebook_fire_mode, ou.gst_regime, ou.gst_mode, ou.default_gst_rate_bps,
                ou.table_sharing_mode
         FROM table_sessions ts
         LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
         WHERE ts.id = $1 AND ts.org_id = $2`,
        [dto.session_id, targetOrgId],
      );
      const session = sessionRows[0];
      if (!session) throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
      if (staffOutletId) {
        assertStaffOutletAccess(staffOutletId, session.outlet_id);
      }
      if (actorType === 'CUSTOMER' && scope) {
        assertCustomerAccessScope(scope, {
          session_id: session.id,
          session_customer_id: session.customer_id,
          session_temp_customer_id: session.temp_customer_id,
          table_sharing_mode: session.table_sharing_mode,
          is_session_check: true,
        });
      }
      if (session.status !== 'OPEN') {
        throw domainError(ErrorCode.VALIDATION_ERROR, 'Session is not open.', 400);
      }

      // ── 3. Server-side pricing (AGENTS §2 rule 2) ─────────────────────────────
      const pricingInput = await this.buildPricingInput(targetOrgId, session.outlet_id, dto.items, db);
      const gstConfig: IndianGstConfigInput = {
        gstRegime: session.gst_regime ?? 'REGULAR',
        gstMode: session.gst_mode ?? 'EXCLUSIVE',
        defaultGstRateBps: Number(session.default_gst_rate_bps ?? 500),
      };
      const quote = this.computeQuoteOrThrow(pricingInput, dto.tip_paise ?? 0, gstConfig);

      // ── 4. PRICE_CHANGED detection ────────────────────────────────────────────
      if (dto.price_fingerprint && dto.price_fingerprint !== quote.price_fingerprint) {
        // 409 with fresh quote so customer can confirm changed prices
        throw domainError(
          ErrorCode.PRICE_CHANGED,
          'Prices have changed since the quote was generated. Please review the updated prices.',
          409,
          { quote },
        );
      }

      // ── 4.5 Validate optional per-plate / per-component target_table_id within same outlet ────
      const requestedTargetTableIds = [
        ...new Set(
          dto.items
            .flatMap((i) => {
              const sels = i.combo_selections ?? i.comboSelections ?? [];
              return [
                i.target_table_id,
                ...sels.flatMap((sel) => [
                  sel.target_table_id,
                  ...(sel.plates ?? []).map((p) => p.target_table_id),
                ]),
              ];
            })
            .filter((tid): tid is string => Boolean(tid)),
        ),
      ];
      if (requestedTargetTableIds.length > 0) {
        const { rows: tRows } = await db.query<{ id: string }>(
          `SELECT id FROM tables WHERE org_id = $1 AND outlet_id = $2 AND id = ANY($3) AND is_active = true`,
          [targetOrgId, session.outlet_id, requestedTargetTableIds],
        );
        const validIds = new Set(tRows.map((r) => r.id));
        for (const tid of requestedTargetTableIds) {
          if (!validIds.has(tid)) {
            throw domainError(
              ErrorCode.VALIDATION_ERROR,
              'Selected per-plate table does not belong to this outlet or is inactive.',
              400,
            );
          }
        }
      }

      // ── 5. Write order + items + events atomically ──────────────────────────
      // Derive caller identity strictly from authenticated scope when actorType === 'CUSTOMER'
      // so Phone B on a shared table session NEVER inherits Phone A's customer_id or temp_customer_id.
      const customerId =
        actorType === 'CUSTOMER'
          ? (scope?.customerId ?? null)
          : (scope?.customerId ?? session.customer_id ?? null);
      const tempCustomerId =
        actorType === 'CUSTOMER'
          ? (scope?.tempCustomerId ?? null)
          : (scope?.tempCustomerId ?? session.temp_customer_id ?? null);
      const orderType = dto.order_type ?? 'DINE_IN';
      const scheduledFor = dto.scheduled_for ? new Date(dto.scheduled_for) : null;
      const guestCount = dto.guest_count ?? null;
      const reservationId = dto.reservation_id ?? null;
      const billingMode =
        session.billing_mode === BillingMode.PAY_AT_END
          ? BillingMode.PAY_AT_END
          : BillingMode.PAY_UPFRONT;

      // Zero-Leak Payment Gate: online/customer orders start in AWAITING_PAYMENT
      // EXCEPT seated DINE_IN orders on PAY_AT_END outlets when PAY_AT_END_POSTPAID is entitled.
      let initialStatus = actorType === 'CUSTOMER' ? 'AWAITING_PAYMENT' : 'PENDING';
      let initialPaymentStatus = 'PENDING';
      let isPayAtEndDineIn = false;

      if (
        orderType === 'DINE_IN' &&
        !scheduledFor &&
        !reservationId &&
        billingMode === BillingMode.PAY_AT_END
      ) {
        const postpaidEntitled = this.entitlementsService
          ? await this.entitlementsService.isFeatureEnabled(
              targetOrgId,
              FeatureKey.PAY_AT_END_POSTPAID,
              db,
            )
          : false;

        if (postpaidEntitled) {
          if (!session.table_id) {
            throw domainError(
              ErrorCode.VALIDATION_ERROR,
              'PAY_AT_END dine-in orders require an active seated table session.',
              400,
            );
          }
          initialStatus = 'CONFIRMED';
          initialPaymentStatus = PaymentStatus.POSTPAID_OPEN;
          isPayAtEndDineIn = true;
        }
      }

      // Section F: Gapless per-outlet daily order number sequence
      const { rows: seqRows } = await db.query<{ last_seq: number }>(
        `INSERT INTO order_counters (org_id, outlet_id, counter_date, last_seq)
         VALUES ($1, $2, CURRENT_DATE, 1)
         ON CONFLICT (outlet_id, counter_date)
         DO UPDATE SET last_seq = order_counters.last_seq + 1
         RETURNING last_seq`,
        [targetOrgId, session.outlet_id],
      );
      const orderNumber = seqRows[0]?.last_seq ?? 100;
      const displayId = `ORD-${String(orderNumber).padStart(4, '0')}`;

      // Diner identification logic (Section 2: deterministic shared-table guest identity)
      // Priority: authenticated member display_name -> optional guestName -> 'Guest N' from guest_number
      let dinerId: string | null = null;
      let dinerLabel: string | null = null;
      const requestedGuestName = sanitizeGuestDisplayLabel(dto.guestName ?? dto.guest_name);

      if (customerId) {
        dinerId = customerId;
        const { rows: custRows } = await db.query<{ display_name: string | null }>(
          `SELECT display_name FROM customers WHERE id = $1 AND org_id = $2`,
          [customerId, targetOrgId],
        );
        const custName = sanitizeGuestDisplayLabel(custRows[0]?.display_name);
        const explicitLabel = custName ?? requestedGuestName ?? sanitizeGuestDisplayLabel(dto.diner_label);
        const participant = await upsertSessionParticipantInTx(db, {
          orgId: targetOrgId,
          outletId: session.outlet_id,
          sessionId: session.id,
          customerId,
          tempCustomerId: tempCustomerId ?? scope?.tempCustomerId ?? null,
          explicitLabel,
          lockSession: true,
        });
        dinerLabel = participant?.displayLabel ?? explicitLabel ?? 'Member';
      } else {
        const resolvedTempCustId =
          tempCustomerId ||
          scope?.tempCustomerId ||
          (actorType !== 'CUSTOMER' ? session.temp_customer_id : null) ||
          null;
        dinerId =
          dto.diner_id?.trim() ||
          resolvedTempCustId ||
          `guest-${targetOrgId.slice(0, 4)}-${session.id.slice(0, 8)}-${orderNumber}`;

        const explicitLabel = requestedGuestName ?? sanitizeGuestDisplayLabel(dto.diner_label);
        const participant = await upsertSessionParticipantInTx(db, {
          orgId: targetOrgId,
          outletId: session.outlet_id,
          sessionId: session.id,
          customerId: null,
          tempCustomerId: resolvedTempCustId,
          fallbackDinerId: dinerId,
          explicitLabel,
          lockSession: true,
        });
        dinerLabel = participant?.displayLabel ?? explicitLabel ?? 'Guest 1';
      }

      const authenticatedCustomerId = actorType === 'CUSTOMER' ? (scope?.customerId ?? null) : null;
      const requestedProfileIds = [
        ...new Set(
          [
            dto.diner_profile_id ?? null,
            ...dto.items.map((i) => i.diner_profile_id ?? null),
          ].filter((id): id is string => Boolean(id)),
        ),
      ];
      const verifiedProfileIds =
        authenticatedCustomerId && requestedProfileIds.length > 0
          ? await this._resolveVerifiedDinerProfileIds(
              db,
              targetOrgId,
              authenticatedCustomerId,
              requestedProfileIds,
            )
          : new Set<string>();

      const verifiedOrderProfileId =
        dto.diner_profile_id && verifiedProfileIds.has(dto.diner_profile_id)
          ? dto.diner_profile_id
          : null;
      const verifiedLineProfileIds = dto.items.map((it) =>
        it.diner_profile_id && verifiedProfileIds.has(it.diner_profile_id)
          ? it.diner_profile_id
          : verifiedOrderProfileId,
      );
      const wantsSavePreferences =
        dto.save_preferences_to_profile === true || dto.savePreferencesToProfile === true;
      const savePreferencesToProfile =
        wantsSavePreferences &&
        (verifiedOrderProfileId !== null || verifiedLineProfileIds.some(Boolean));

      let orderRows: Array<{ id: string }> = [];
      try {
        const insertRes =
          verifiedOrderProfileId !== null || savePreferencesToProfile
            ? await db.query<{ id: string }>(
                `INSERT INTO orders (org_id, outlet_id, table_id, session_id, customer_id, temp_customer_id, idempotency_key,
                                     status, payment_status, order_type, scheduled_for, guest_count, reservation_id,
                                     order_number, display_id, diner_id, diner_label, diner_profile_id, save_preferences_to_profile,
                                     subtotal_paise, tax_paise, taxable_paise, cgst_paise, sgst_paise, gst_mode, gst_regime, discount_paise, total_paise, notes)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, 0, $27, $28)
                 ON CONFLICT (org_id, idempotency_key) DO NOTHING
                 RETURNING id`,
                [
                  targetOrgId, session.outlet_id, session.table_id, session.id, customerId, tempCustomerId,
                  dto.idempotency_key,
                  initialStatus,
                  initialPaymentStatus,
                  orderType,
                  scheduledFor,
                  guestCount,
                  reservationId,
                  orderNumber,
                  displayId,
                  dinerId,
                  dinerLabel,
                  verifiedOrderProfileId,
                  savePreferencesToProfile,
                  quote.subtotal_paise,
                  quote.tax_paise,
                  quote.taxable_paise,
                  quote.cgst_paise,
                  quote.sgst_paise,
                  quote.gst_mode,
                  quote.gst_regime,
                  quote.total_paise,
                  dto.notes ?? null,
                ],
              )
            : await db.query<{ id: string }>(
                `INSERT INTO orders (org_id, outlet_id, table_id, session_id, customer_id, temp_customer_id, idempotency_key,
                                     status, payment_status, order_type, scheduled_for, guest_count, reservation_id,
                                     order_number, display_id, diner_id, diner_label,
                                     subtotal_paise, tax_paise, taxable_paise, cgst_paise, sgst_paise, gst_mode, gst_regime, discount_paise, total_paise, notes)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, 0, $25, $26)
                 ON CONFLICT (org_id, idempotency_key) DO NOTHING
                 RETURNING id`,
                [
                  targetOrgId, session.outlet_id, session.table_id, session.id, customerId, tempCustomerId,
                  dto.idempotency_key,
                  initialStatus,
                  initialPaymentStatus,
                  orderType,
                  scheduledFor,
                  guestCount,
                  reservationId,
                  orderNumber,
                  displayId,
                  dinerId,
                  dinerLabel,
                  quote.subtotal_paise,
                  quote.tax_paise,
                  quote.taxable_paise,
                  quote.cgst_paise,
                  quote.sgst_paise,
                  quote.gst_mode,
                  quote.gst_regime,
                  quote.total_paise,
                  dto.notes ?? null,
                ],
              );
        orderRows = insertRes.rows ?? [];
      } catch (err) {
        if ((err as { code?: string })?.code !== '23505') {
          throw err;
        }
      }
      const orderId = orderRows[0]?.id;
      if (!orderId) {
        const { rows: replayRows } = await db.query<{
          id: string;
          customer_id: string | null;
          temp_customer_id?: string | null;
          session_id: string | null;
        }>(
          `SELECT id, customer_id, temp_customer_id, session_id
           FROM orders
           WHERE org_id = $1 AND idempotency_key = $2`,
          [targetOrgId, dto.idempotency_key],
        );
        const replayed = replayRows[0];
        if (!replayed) {
          throw domainError(ErrorCode.CONFLICT, 'Idempotent order replay conflict.', 409);
        }
        if (scope && replayed.session_id && replayed.session_id !== dto.session_id) {
          throw domainError(ErrorCode.FORBIDDEN, 'Access denied for this table session.', 403);
        }
        return this.getOrderInTx(targetOrgId, replayed.id, db);
      }

      if (quote.tip_paise > 0) {
        await db.query(
          `UPDATE orders SET tip_paise = $1 WHERE id = $2 AND org_id = $3`,
          [quote.tip_paise, orderId, targetOrgId],
        );
      }

      if (orderType === 'PRE_BOOK_DINE_IN' && session.prebook_fire_mode === 'ON_GUEST_CHECKIN') {
        await db.query(
          `UPDATE orders SET awaiting_guest_checkin = TRUE WHERE id = $1 AND org_id = $2`,
          [orderId, targetOrgId],
        );
      }

      if (quote.lines.length > 0) {
        interface ExpandedOrderItemRow {
          menu_item_id: string;
          name_snapshot: string;
          unit_price_paise: number;
          quantity: number;
          line_total_paise: number;
          modifiers: Array<{ modifier_id: string; name: string; price_paise: number }>;
          notes: string | null;
          target_table_id: string;
          diner_id: string | null;
          diner_label: string | null;
          diner_profile_id: string | null;
          serve_timing: 'IMMEDIATE' | 'SERVE_LATER' | null;
          normalized_combo_selections: unknown[] | null;
          is_combo_item: boolean;
          combo_name: string | null;
          combo_group_id: string | null;
          parent_combo_item_id: string | null;
          combo_component_item_id: string | null;
          portion: 'FULL' | 'HALF';
        }

        const expandedRows: ExpandedOrderItemRow[] = [];
        for (let idx = 0; idx < quote.lines.length; idx++) {
          const line = quote.lines[idx]!;
          const builtLine = pricingInput[idx];
          const dtoLine = dto.items[idx];
          const fallbackTargetTableId = dtoLine?.target_table_id ?? session.table_id;
          const lineDinerId = dtoLine?.diner_id ?? dinerId;
          const lineDinerLabel = dtoLine?.diner_label ?? dinerLabel;
          const lineNotes = line.notes ?? dtoLine?.notes ?? null;
          const lineServeTiming = dtoLine?.serve_timing ?? dtoLine?.serveTiming ?? null;

          if (builtLine?.decomposed_combo_spec) {
            const comboGroupId = randomUUID();
            const decomposed = decomposeComboLineIntoOrderItems({
              parentComboItemId: builtLine.decomposed_combo_spec.parentComboItemId,
              comboName: builtLine.decomposed_combo_spec.comboName,
              comboQuantity: line.quantity,
              comboUnitPricePaise: line.unit_price_paise,
              comboDiscountBps: builtLine.decomposed_combo_spec.comboDiscountBps,
              components: builtLine.decomposed_combo_spec.components,
              selections: builtLine.decomposed_combo_spec.selections,
              comboTopModifiers: line.modifiers,
              fallbackTargetTableId,
              fallbackNotes: lineNotes,
            });
            for (const compRow of decomposed) {
              const verifiedCompProfile =
                compRow.diner_profile_id && verifiedProfileIds.has(compRow.diner_profile_id)
                  ? compRow.diner_profile_id
                  : (verifiedLineProfileIds[idx] ?? null);
              expandedRows.push({
                menu_item_id: compRow.menu_item_id,
                name_snapshot: compRow.name_snapshot,
                unit_price_paise: compRow.unit_price_paise,
                quantity: compRow.quantity,
                line_total_paise: compRow.line_total_paise,
                modifiers: compRow.modifiers,
                notes: compRow.notes,
                target_table_id: compRow.target_table_id || fallbackTargetTableId,
                diner_id: lineDinerId,
                diner_label: compRow.diner_label ?? lineDinerLabel,
                diner_profile_id: verifiedCompProfile,
                serve_timing: lineServeTiming,
                normalized_combo_selections: null,
                is_combo_item: true,
                combo_name: compRow.combo_name,
                combo_group_id: comboGroupId,
                parent_combo_item_id: compRow.parent_combo_item_id,
                combo_component_item_id: compRow.combo_component_item_id,
                portion: compRow.portion,
              });
            }
          } else {
            expandedRows.push({
              menu_item_id: line.menu_item_id,
              name_snapshot: line.name_snapshot,
              unit_price_paise: line.unit_price_paise,
              quantity: line.quantity,
              line_total_paise: line.line_total_paise,
              modifiers: line.modifiers,
              notes: lineNotes,
              target_table_id: fallbackTargetTableId,
              diner_id: lineDinerId,
              diner_label: lineDinerLabel,
              diner_profile_id: verifiedLineProfileIds[idx] ?? null,
              serve_timing: lineServeTiming,
              normalized_combo_selections: builtLine?.normalized_combo_selections ?? null,
              is_combo_item: Boolean(builtLine?.is_combo_item),
              combo_name: builtLine?.combo_name ?? null,
              combo_group_id: null,
              parent_combo_item_id: null,
              combo_component_item_id: null,
              portion: builtLine?.portion ?? (dtoLine?.portion === 'HALF' ? 'HALF' : 'FULL'),
            });
          }
        }

        const menuItemIds = [...new Set(expandedRows.map((l) => l.menu_item_id))];
        const { rows: menuRows } = await db.query<{
          id: string;
          course_sequence: number;
          prep_time_minutes: number;
          station_id?: string | null;
        }>(
          `SELECT id, course_sequence, prep_time_minutes, station_id FROM menu_items WHERE id = ANY($1)`,
          [menuItemIds],
        );
        const menuMap = new Map((menuRows ?? []).map((m) => [m.id, m]));

        const needsServeTimingColumn = expandedRows.some((row) => row.serve_timing != null);
        const needsDecompositionColumns = expandedRows.some(
          (row) => Boolean(row.combo_group_id) || row.portion === 'HALF',
        );
        const needsExtendedItemColumns =
          needsServeTimingColumn ||
          needsDecompositionColumns ||
          expandedRows.some(
            (row) =>
              row.diner_profile_id !== null ||
              Boolean(row.normalized_combo_selections) ||
              Boolean(row.is_combo_item) ||
              Boolean(menuMap.get(row.menu_item_id)?.station_id),
          );

        const valuePlaceholders: string[] = [];
        const itemParams: unknown[] = [];
        for (const row of expandedRows) {
          const menuMeta = menuMap.get(row.menu_item_id);
          const courseSeq = menuMeta?.course_sequence ?? 2;
          const prepMins = menuMeta?.prep_time_minutes ?? 15;
          const lineStationId = menuMeta?.station_id ?? null;
          const offset = itemParams.length;
          if (needsServeTimingColumn) {
            valuePlaceholders.push(
              `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, 'ACTIVE', $${offset + 13}, $${offset + 14}, $${offset + 15}, $${offset + 16}::jsonb, $${offset + 17}, $${offset + 18}, $${offset + 19}, $${offset + 20}, $${offset + 21}, $${offset + 22}, $${offset + 23}, $${offset + 24})`,
            );
            itemParams.push(
              targetOrgId,
              orderId,
              row.menu_item_id,
              row.name_snapshot,
              row.unit_price_paise,
              row.quantity,
              row.line_total_paise,
              JSON.stringify(row.modifiers),
              row.notes,
              row.target_table_id,
              courseSeq,
              prepMins,
              row.diner_id,
              row.diner_label,
              row.diner_profile_id,
              row.normalized_combo_selections ? JSON.stringify(row.normalized_combo_selections) : null,
              row.is_combo_item,
              row.combo_name,
              lineStationId,
              row.combo_group_id,
              row.parent_combo_item_id,
              row.combo_component_item_id,
              row.portion,
              row.serve_timing,
            );
          } else if (needsDecompositionColumns) {
            valuePlaceholders.push(
              `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, 'ACTIVE', $${offset + 13}, $${offset + 14}, $${offset + 15}, $${offset + 16}::jsonb, $${offset + 17}, $${offset + 18}, $${offset + 19}, $${offset + 20}, $${offset + 21}, $${offset + 22}, $${offset + 23})`,
            );
            itemParams.push(
              targetOrgId,
              orderId,
              row.menu_item_id,
              row.name_snapshot,
              row.unit_price_paise,
              row.quantity,
              row.line_total_paise,
              JSON.stringify(row.modifiers),
              row.notes,
              row.target_table_id,
              courseSeq,
              prepMins,
              row.diner_id,
              row.diner_label,
              row.diner_profile_id,
              row.normalized_combo_selections ? JSON.stringify(row.normalized_combo_selections) : null,
              row.is_combo_item,
              row.combo_name,
              lineStationId,
              row.combo_group_id,
              row.parent_combo_item_id,
              row.combo_component_item_id,
              row.portion,
            );
          } else if (needsExtendedItemColumns) {
            valuePlaceholders.push(
              `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, 'ACTIVE', $${offset + 13}, $${offset + 14}, $${offset + 15}, $${offset + 16}::jsonb, $${offset + 17}, $${offset + 18}, $${offset + 19})`,
            );
            itemParams.push(
              targetOrgId,
              orderId,
              row.menu_item_id,
              row.name_snapshot,
              row.unit_price_paise,
              row.quantity,
              row.line_total_paise,
              JSON.stringify(row.modifiers),
              row.notes,
              row.target_table_id,
              courseSeq,
              prepMins,
              row.diner_id,
              row.diner_label,
              row.diner_profile_id,
              row.normalized_combo_selections ? JSON.stringify(row.normalized_combo_selections) : null,
              row.is_combo_item,
              row.combo_name,
              lineStationId,
            );
          } else {
            valuePlaceholders.push(
              `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, 'ACTIVE', $${offset + 13}, $${offset + 14})`,
            );
            itemParams.push(
              targetOrgId,
              orderId,
              row.menu_item_id,
              row.name_snapshot,
              row.unit_price_paise,
              row.quantity,
              row.line_total_paise,
              JSON.stringify(row.modifiers),
              row.notes,
              row.target_table_id,
              courseSeq,
              prepMins,
              row.diner_id,
              row.diner_label,
            );
          }
        }

        await db.query(
          needsServeTimingColumn
            ? `INSERT INTO order_items (org_id, order_id, menu_item_id, name_snapshot,
                                      unit_price_paise, quantity, line_total_paise, modifiers, notes, target_table_id,
                                      course_sequence, prep_time_minutes, hold_status, diner_id, diner_label,
                                      diner_profile_id, combo_selections, is_combo_item, combo_name, station_id,
                                      combo_group_id, parent_combo_item_id, combo_component_item_id, portion, serve_timing)
               VALUES ${valuePlaceholders.join(', ')}`
            : needsDecompositionColumns
            ? `INSERT INTO order_items (org_id, order_id, menu_item_id, name_snapshot,
                                      unit_price_paise, quantity, line_total_paise, modifiers, notes, target_table_id,
                                      course_sequence, prep_time_minutes, hold_status, diner_id, diner_label,
                                      diner_profile_id, combo_selections, is_combo_item, combo_name, station_id,
                                      combo_group_id, parent_combo_item_id, combo_component_item_id, portion)
               VALUES ${valuePlaceholders.join(', ')}`
            : needsExtendedItemColumns
            ? `INSERT INTO order_items (org_id, order_id, menu_item_id, name_snapshot,
                                      unit_price_paise, quantity, line_total_paise, modifiers, notes, target_table_id,
                                      course_sequence, prep_time_minutes, hold_status, diner_id, diner_label,
                                      diner_profile_id, combo_selections, is_combo_item, combo_name, station_id)
               VALUES ${valuePlaceholders.join(', ')}`
            : `INSERT INTO order_items (org_id, order_id, menu_item_id, name_snapshot,
                                      unit_price_paise, quantity, line_total_paise, modifiers, notes, target_table_id,
                                      course_sequence, prep_time_minutes, hold_status, diner_id, diner_label)
               VALUES ${valuePlaceholders.join(', ')}`,
          itemParams,
        );
      }

      if (isPayAtEndDineIn) {
        const scheduler = this.kitchenScheduler ?? new KitchenSchedulerService();
        await scheduler.scheduleOrderItemsInTx(db, targetOrgId, orderId);
      }

      if (tempCustomerId) {
        const touchedTableIds = [...new Set([session.table_id, ...requestedTargetTableIds])];
        await this.linkTempCustomerTables(targetOrgId, session.outlet_id, tempCustomerId, touchedTableIds, db);
      }

      // ── 6. Audit + outbox in same TX (AGENTS §2 rule 6) ───────────────────────
      const validActorUuid =
        actorId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId)
          ? actorId
          : null;

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'ORDER_PLACED', $3, $4, $5)`,
        [targetOrgId, orderId, actorType, validActorUuid,
         JSON.stringify({ item_count: quote.lines.length, total_paise: quote.total_paise, status: initialStatus })],
      );

      // Zero-Leak Payment Gate: DO NOT emit KDS WebSocket event if order is in AWAITING_PAYMENT
      if (initialStatus !== 'AWAITING_PAYMENT') {
        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order', $2, 'ORDER_PLACED', $3)`,
          [
            targetOrgId,
            orderId,
            JSON.stringify({ session_id: session.id, outlet_id: session.outlet_id, total_paise: quote.total_paise }),
          ],
        );
      }

      const placedOrder = await this.getOrderInTx(targetOrgId, orderId, db);

      // Provision OPEN sessions, OCCUPIED floor state & ACTIVE participants on any secondary target tables
      // inside the same transaction after core order queries complete.
      const otherTargetTableIds = requestedTargetTableIds.filter((tid) => tid !== session.table_id);
      if (otherTargetTableIds.length > 0) {
        await this.ensureTargetTableSessionsAndParticipantsInTx(db, {
          orgId: targetOrgId,
          outletId: session.outlet_id,
          tableIds: otherTargetTableIds,
          customerId,
          tempCustomerId: tempCustomerId ?? scope?.tempCustomerId ?? null,
          fallbackDinerId: dinerId,
          explicitLabel: dinerLabel,
        });
      }

      return placedOrder;
    });
  }

  // ─── Reassign Per-Plate Table (Customer, pre-SERVED/BILLED) ────────────────

  async reassignItemTable(
    orgId: string,
    orderId: string,
    itemId: string,
    dto: ReassignItemTableInput,
    actorId: string,
    scope: CustomerAccessScope,
  ) {
    if (!OrdersService.UUID_RE.test(itemId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
    }
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      const { rows: ordRows } = await db.query<{
        id: string;
        outlet_id: string;
        table_id: string;
        session_id: string | null;
        customer_id: string | null;
        temp_customer_id?: string | null;
        status: OrderStatus;
        payment_status?: string;
        payment_method?: string;
      }>(
        `SELECT id, outlet_id, table_id, session_id, customer_id, temp_customer_id, status, payment_status, payment_method
         FROM orders WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [orderId, targetOrgId],
      );
      const order = ordRows[0];
      if (!order) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);

      let sessionCustomerId: string | null = null;
      let sessionTempCustomerId: string | null = null;
      let tableSharingMode: string | null = null;
      if (order.session_id) {
        const { rows: sRows } = await db.query<{
          customer_id: string | null;
          temp_customer_id?: string | null;
          table_sharing_mode?: string | null;
        }>(
          `SELECT ts.customer_id, ts.temp_customer_id, ou.table_sharing_mode
           FROM table_sessions ts
           LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
           WHERE ts.id = $1 AND ts.org_id = $2`,
          [order.session_id, targetOrgId],
        );
        sessionCustomerId = sRows[0]?.customer_id ?? null;
        sessionTempCustomerId = sRows[0]?.temp_customer_id ?? null;
        tableSharingMode = sRows[0]?.table_sharing_mode ?? null;
      }
      assertCustomerAccessScope(scope, {
        session_id: order.session_id,
        customer_id: order.customer_id,
        session_customer_id: sessionCustomerId,
        temp_customer_id: order.temp_customer_id ?? null,
        session_temp_customer_id: sessionTempCustomerId,
        table_sharing_mode: tableSharingMode,
      });

      if (order.status === 'BILLED' || order.status === 'CANCELLED') {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          `Cannot change table once order is '${order.status}'.`,
          400,
        );
      }

      const { rows: itemRows } = await db.query<{
        id: string;
        order_id: string;
        menu_item_id: string;
        name_snapshot: string;
        unit_price_paise: number;
        quantity: number;
        line_total_paise: number;
        modifiers: unknown;
        notes: string | null;
        status: ItemStatus;
        target_table_id: string | null;
        course_sequence?: number;
        prep_time_minutes?: number;
        target_fire_at?: string | null;
        hold_status?: string;
        fired_at?: string | null;
        diner_id?: string | null;
        diner_label?: string | null;
        diner_profile_id?: string | null;
        is_combo_item?: boolean;
        combo_name?: string | null;
        combo_group_id?: string | null;
        parent_combo_item_id?: string | null;
        combo_component_item_id?: string | null;
        portion?: string | null;
        station_id?: string | null;
      }>(
        `SELECT id, order_id, menu_item_id, name_snapshot, unit_price_paise,
                quantity, line_total_paise, modifiers, notes, status, target_table_id,
                course_sequence, prep_time_minutes, target_fire_at, hold_status, fired_at,
                diner_id, diner_label, diner_profile_id, is_combo_item, combo_name,
                combo_group_id, parent_combo_item_id, combo_component_item_id, portion, station_id
         FROM order_items WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [itemId, targetOrgId],
      );
      const item = itemRows[0];
      if (!item || item.order_id !== orderId) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
      }
      if (item.status === 'SERVED' || item.status === 'CANCELLED') {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          `Cannot change table after plate is '${item.status}'.`,
          400,
        );
      }

      const { rows: outletTables } = await db.query<{ id: string; table_number: string }>(
        `SELECT id, table_number FROM tables WHERE org_id = $1 AND outlet_id = $2 AND is_active = true`,
        [targetOrgId, order.outlet_id],
      );
      const norm = (val: string) => val.replace(/\D/g, '').replace(/^0+/, '') || '0';
      const destTable = dto.target_table_id
        ? outletTables.find((t) => t.id === dto.target_table_id)
        : outletTables.find(
            (t) =>
              t.table_number.toUpperCase() === dto.target_table_number!.trim().toUpperCase() ||
              norm(t.table_number) === norm(dto.target_table_number!),
          );
      if (!destTable) {
        throw domainError(ErrorCode.NOT_FOUND, 'Wrong table number for this hotel.', 404);
      }

      if (item.quantity > 1 && dto.plate_index !== undefined) {
        if (dto.plate_index > item.quantity) {
          throw domainError(ErrorCode.VALIDATION_ERROR, 'plate_index exceeds item quantity.', 400);
        }
        const singleLinePaise = Math.floor(item.line_total_paise / item.quantity);
        const remainingLinePaise = item.line_total_paise - singleLinePaise;
        await db.query(
          `UPDATE order_items
           SET quantity = $1, line_total_paise = $2, updated_at = now()
           WHERE id = $3 AND org_id = $4`,
          [item.quantity - 1, remainingLinePaise, itemId, targetOrgId],
        );
        const hasExtendedMeta =
          Boolean(item.is_combo_item) ||
          Boolean(item.combo_group_id) ||
          Boolean(item.station_id) ||
          item.portion === 'HALF' ||
          item.course_sequence !== undefined;
        if (hasExtendedMeta) {
          await db.query(
            `INSERT INTO order_items (org_id, order_id, menu_item_id, name_snapshot,
                                      unit_price_paise, quantity, line_total_paise, modifiers, notes, status, target_table_id,
                                      course_sequence, prep_time_minutes, target_fire_at, hold_status, fired_at,
                                      diner_id, diner_label, diner_profile_id, is_combo_item, combo_name,
                                      combo_group_id, parent_combo_item_id, combo_component_item_id, portion, station_id)
             VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)`,
            [
              targetOrgId,
              orderId,
              item.menu_item_id,
              item.name_snapshot,
              item.unit_price_paise,
              singleLinePaise,
              JSON.stringify(item.modifiers ?? []),
              item.notes,
              item.status,
              destTable.id,
              item.course_sequence ?? 2,
              item.prep_time_minutes ?? 15,
              item.target_fire_at ?? null,
              item.hold_status ?? 'ACTIVE',
              item.fired_at ?? null,
              item.diner_id ?? null,
              item.diner_label ?? null,
              item.diner_profile_id ?? null,
              Boolean(item.is_combo_item),
              item.combo_name ?? null,
              item.combo_group_id ?? null,
              item.parent_combo_item_id ?? null,
              item.combo_component_item_id ?? null,
              item.portion === 'HALF' ? 'HALF' : 'FULL',
              item.station_id ?? null,
            ],
          );
        } else {
          await db.query(
            `INSERT INTO order_items (org_id, order_id, menu_item_id, name_snapshot,
                                      unit_price_paise, quantity, line_total_paise, modifiers, notes, status, target_table_id)
             VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $10)`,
            [
              targetOrgId,
              orderId,
              item.menu_item_id,
              item.name_snapshot,
              item.unit_price_paise,
              singleLinePaise,
              JSON.stringify(item.modifiers ?? []),
              item.notes,
              item.status,
              destTable.id,
            ],
          );
        }
      } else {
        await db.query(
          `UPDATE order_items SET target_table_id = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
          [destTable.id, itemId, targetOrgId],
        );
      }

      const activeTempCustomerId = order.temp_customer_id || sessionTempCustomerId || scope.tempCustomerId || null;
      const activeCustomerId = order.customer_id || sessionCustomerId || scope.customerId || null;
      if (destTable.id !== order.table_id && (activeCustomerId || activeTempCustomerId)) {
        await this.ensureTargetTableSessionsAndParticipantsInTx(db, {
          orgId: targetOrgId,
          outletId: order.outlet_id,
          tableIds: [destTable.id],
          customerId: activeCustomerId,
          tempCustomerId: activeTempCustomerId,
          fallbackDinerId: null,
          explicitLabel: null,
        });
      }
      if (activeTempCustomerId) {
        await this.linkTempCustomerTables(targetOrgId, order.outlet_id, activeTempCustomerId, [destTable.id], db);
      }

      const validActorUuid = this.toValidUuidOrNull(actorId);
      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'ITEM_TABLE_CHANGED', 'CUSTOMER', $3, $4)`,
        [
          targetOrgId,
          orderId,
          validActorUuid,
          JSON.stringify({
            item_id: itemId,
            from_table_id: item.target_table_id ?? order.table_id,
            to_table_id: destTable.id,
            to_table_number: destTable.table_number,
          }),
        ],
      );
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order', $2, 'ITEM_TABLE_CHANGED', $3)`,
        [
          targetOrgId,
          orderId,
          JSON.stringify({
            item_id: itemId,
            outlet_id: order.outlet_id,
            to_table_id: destTable.id,
            to_table_number: destTable.table_number,
          }),
        ],
      );

      return this.getOrderInTx(targetOrgId, orderId, db);
    });
  }

  private assertOrderReleaseAllowed(order: {
    status: OrderStatus;
    payment_status?: string | null;
    payment_method?: string | null;
    order_type?: string | null;
    billing_mode?: string | null;
  }): void {
    const quarantinedStatuses = [
      'AWAITING_PAYMENT',
      'PAYMENT_FAILED',
      'PAYMENT_CANCELLED',
      'PAYMENT_EXPIRED',
    ];
    const isPostpaidEligible =
      order.payment_status === 'POSTPAID_OPEN' &&
      order.order_type === 'DINE_IN' &&
      order.billing_mode === BillingMode.PAY_AT_END &&
      !quarantinedStatuses.includes(order.status);
    const isPaid =
      order.payment_status === 'PAID' ||
      order.payment_method === 'CASH_APPROVED' ||
      isPostpaidEligible;
    if (!isPaid) {
      throw domainError(ErrorCode.CONFLICT, 'Cannot prepare an unpaid order', 409);
    }
  }

  /**
   * Customer signals kitchen that an on-hold dish (e.g. Filter Coffee or dessert)
   * should now be prepared fresh and sent to the table.
   */
  async releaseItemHold(
    orgId: string,
    orderId: string,
    itemId: string,
    actorId: string,
    scope: CustomerAccessScope,
  ) {
    if (!OrdersService.UUID_RE.test(itemId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
    }
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      const { rows: ordRows } = await db.query<{
        id: string;
        outlet_id: string;
        table_id: string;
        session_id: string | null;
        customer_id: string | null;
        temp_customer_id?: string | null;
        status: OrderStatus;
        payment_status?: string;
        payment_method?: string;
        order_type?: string;
        billing_mode?: string | null;
        table_sharing_mode?: string | null;
        display_id?: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(
        `SELECT o.id, o.outlet_id, o.table_id, o.session_id, o.customer_id, o.temp_customer_id,
                o.status, o.payment_status, o.payment_method, o.order_type,
                ou.billing_mode, ou.table_sharing_mode, o.display_id, o.diner_id, o.diner_label
         FROM orders o
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2`,
        [orderId, targetOrgId],
      );
      const order = ordRows[0];
      if (!order) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);

      let sessionCustomerId: string | null = null;
      let sessionTempCustomerId: string | null = null;
      if (order.session_id) {
        const { rows: sRows } = await db.query<{
          customer_id: string | null;
          temp_customer_id?: string | null;
        }>(
          `SELECT customer_id, temp_customer_id FROM table_sessions WHERE id = $1 AND org_id = $2`,
          [order.session_id, targetOrgId],
        );
        sessionCustomerId = sRows[0]?.customer_id ?? null;
        sessionTempCustomerId = sRows[0]?.temp_customer_id ?? null;
      }
      assertCustomerAccessScope(scope, {
        session_id: order.session_id,
        customer_id: order.customer_id,
        session_customer_id: sessionCustomerId,
        temp_customer_id: order.temp_customer_id ?? null,
        session_temp_customer_id: sessionTempCustomerId,
        table_sharing_mode: order.table_sharing_mode,
      });

      if (order.status === 'BILLED' || order.status === 'CANCELLED' || order.status === 'COMPLETED') {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          `Cannot release items on '${order.status}' order.`,
          400,
        );
      }

      // Zero-Leak Payment Gate: verify order is paid or an eligible active PAY_AT_END DINE_IN order
      this.assertOrderReleaseAllowed(order);

      const { rows: itemRows } = await db.query<{
        id: string;
        order_id: string;
        name_snapshot: string;
        notes: string | null;
        status: ItemStatus;
        hold_status: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(
        `SELECT id, order_id, name_snapshot, notes, status, hold_status, diner_id, diner_label
         FROM order_items WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [itemId, targetOrgId],
      );
      const item = itemRows[0];
      if (!item || item.order_id !== orderId) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
      }

      // Append [RELEASED_TO_KITCHEN] if not present
      const rawNotes = item.notes || '';
      const updatedNotes = rawNotes.includes('[RELEASED_TO_KITCHEN]')
        ? rawNotes
        : rawNotes
        ? `${rawNotes} · [RELEASED_TO_KITCHEN]`
        : '[RELEASED_TO_KITCHEN]';

      // Keep item status as CONFIRMED (or PENDING) - do NOT prematurely set PREPARING!
      const nextItemStatus = item.status === 'PENDING' ? 'CONFIRMED' : item.status;

      await db.query(
        `UPDATE order_items
         SET notes = $1, status = $2, hold_status = 'RELEASED', target_fire_at = now(), fired_at = COALESCE(fired_at, now()), updated_at = now()
         WHERE id = $3 AND org_id = $4`,
        [updatedNotes, nextItemStatus, itemId, targetOrgId],
      );

      if (order.status === 'PENDING') {
        await db.query(
          `UPDATE orders SET status = 'CONFIRMED', updated_at = now() WHERE id = $1 AND org_id = $2 AND status = 'PENDING'`,
          [orderId, targetOrgId],
        );
      }

      const validActorUuid = this.toValidUuidOrNull(actorId);

      // Append-only audit log
      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'ITEM_RELEASED_FROM_HOLD', 'CUSTOMER', $3, $4)`,
        [
          targetOrgId,
          orderId,
          validActorUuid,
          JSON.stringify({
            itemId,
            itemName: item.name_snapshot,
            releasedAt: new Date().toISOString(),
          }),
        ],
      );

      // Realtime Outbox Events: broadcast kds.item_fired and ORDER_ITEM_RELEASED
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order_item', $2, 'kds.item_fired', $3)`,
        [
          targetOrgId,
          itemId,
          JSON.stringify({
            orderId,
            outlet_id: order.outlet_id,
            displayId: order.display_id,
            itemId,
            dishName: item.name_snapshot,
            notes: updatedNotes,
            status: nextItemStatus,
            holdStatus: 'RELEASED',
            dinerId: item.diner_id ?? order.diner_id ?? null,
            dinerLabel: item.diner_label ?? order.diner_label ?? null,
            targetFireAt: new Date().toISOString(),
            firedAt: new Date().toISOString(),
          }),
        ],
      );
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order', $2, 'ORDER_ITEM_RELEASED', $3)`,
        [
          targetOrgId,
          orderId,
          JSON.stringify({
            orderId,
            outlet_id: order.outlet_id,
            itemId,
            itemName: item.name_snapshot,
            notes: updatedNotes,
            status: nextItemStatus,
            holdStatus: 'RELEASED',
          }),
        ],
      );

      return {
        id: itemId,
        order_id: orderId,
        display_id: order.display_id,
        displayId: order.display_id,
        name_snapshot: item.name_snapshot,
        notes: updatedNotes,
        status: nextItemStatus,
        hold_status: 'RELEASED',
        holdStatus: 'RELEASED',
        is_released: true,
      };
    });
  }

  /**
   * Customer releases held items (either single item or all items on the order)
   */
  async releaseCustomerOrderHeldItems(
    orgId: string,
    orderId: string,
    actorId: string,
    scope: CustomerAccessScope,
    targetItemId?: string,
  ) {
    if (targetItemId) {
      return this.releaseItemHold(orgId, orderId, targetItemId, actorId, scope);
    }
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      const { rows: ordRows } = await db.query<{
        id: string;
        outlet_id: string;
        table_id: string;
        session_id: string | null;
        customer_id: string | null;
        temp_customer_id?: string | null;
        status: OrderStatus;
        payment_status?: string;
        payment_method?: string;
        order_type?: string;
        billing_mode?: string | null;
        display_id?: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(
        `SELECT o.id, o.outlet_id, o.table_id, o.session_id, o.customer_id, o.temp_customer_id,
                o.status, o.payment_status, o.payment_method, o.order_type,
                ou.billing_mode, o.display_id, o.diner_id, o.diner_label
         FROM orders o
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2`,
        [orderId, targetOrgId],
      );
      const order = ordRows[0];
      if (!order) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);

      let sessionCustomerId: string | null = null;
      let sessionTempCustomerId: string | null = null;
      if (order.session_id) {
        const { rows: sRows } = await db.query<{
          customer_id: string | null;
          temp_customer_id?: string | null;
        }>(
          `SELECT customer_id, temp_customer_id FROM table_sessions WHERE id = $1 AND org_id = $2`,
          [order.session_id, targetOrgId],
        );
        sessionCustomerId = sRows[0]?.customer_id ?? null;
        sessionTempCustomerId = sRows[0]?.temp_customer_id ?? null;
      }
      assertCustomerAccessScope(scope, {
        session_id: order.session_id,
        customer_id: order.customer_id,
        session_customer_id: sessionCustomerId,
        temp_customer_id: order.temp_customer_id ?? null,
        session_temp_customer_id: sessionTempCustomerId,
      });

      if (order.status === 'BILLED' || order.status === 'CANCELLED' || order.status === 'COMPLETED') {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          `Cannot release items on '${order.status}' order.`,
          400,
        );
      }

      this.assertOrderReleaseAllowed(order);

      const { rows: itemsToRelease } = await db.query<{
        id: string;
        order_id: string;
        name_snapshot: string;
        notes: string | null;
        status: ItemStatus;
        hold_status: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(
        `SELECT id, order_id, name_snapshot, notes, status, hold_status, diner_id, diner_label
         FROM order_items
         WHERE order_id = $1 AND org_id = $2 AND hold_status IN ('SERVE_LATER_HOLD', 'SCHEDULED_WAIT')
         FOR UPDATE`,
        [orderId, targetOrgId],
      );

      const validActorUuid = this.toValidUuidOrNull(actorId);

      for (const item of itemsToRelease) {
        const rawNotes = item.notes || '';
        const updatedNotes = rawNotes.includes('[RELEASED_TO_KITCHEN]')
          ? rawNotes
          : rawNotes
          ? `${rawNotes} · [RELEASED_TO_KITCHEN]`
          : '[RELEASED_TO_KITCHEN]';

        const nextItemStatus = item.status === 'PENDING' ? 'CONFIRMED' : item.status;

        await db.query(
          `UPDATE order_items
           SET notes = $1, status = $2, hold_status = 'RELEASED', target_fire_at = now(), fired_at = COALESCE(fired_at, now()), updated_at = now()
           WHERE id = $3 AND org_id = $4`,
          [updatedNotes, nextItemStatus, item.id, targetOrgId],
        );

        await db.query(
          `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
           VALUES ($1, $2, 'ITEM_RELEASED_FROM_HOLD', 'CUSTOMER', $3, $4)`,
          [
            targetOrgId,
            orderId,
            validActorUuid,
            JSON.stringify({
              itemId: item.id,
              itemName: item.name_snapshot,
              releasedAt: new Date().toISOString(),
              releasedBy: 'CUSTOMER',
            }),
          ],
        );

        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order_item', $2, 'kds.item_fired', $3)`,
          [
            targetOrgId,
            item.id,
            JSON.stringify({
              orderId,
              displayId: order.display_id,
              itemId: item.id,
              dishName: item.name_snapshot,
              notes: updatedNotes,
              status: nextItemStatus,
              holdStatus: 'RELEASED',
              dinerId: item.diner_id ?? order.diner_id ?? null,
              dinerLabel: item.diner_label ?? order.diner_label ?? null,
              targetFireAt: new Date().toISOString(),
              firedAt: new Date().toISOString(),
            }),
          ],
        );

        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order', $2, 'ORDER_ITEM_RELEASED', $3)`,
          [
            targetOrgId,
            orderId,
            JSON.stringify({
              orderId,
              itemId: item.id,
              itemName: item.name_snapshot,
              notes: updatedNotes,
              status: nextItemStatus,
              holdStatus: 'RELEASED',
            }),
          ],
        );
      }

      return {
        order_id: orderId,
        display_id: order.display_id,
        displayId: order.display_id,
        released_count: itemsToRelease.length,
        released_item_ids: itemsToRelease.map((i) => i.id),
      };
    });
  }

  /**
   * Staff (Captain/Manager) releases on-hold items (e.g. Desserts/Beverages or Scheduled Wait items)
   * for an order so the kitchen prepares them immediately.
   */
  async releaseOrderHeldItemsByStaff(
    orgId: string,
    orderId: string,
    actorId: string,
    staffOutletId?: string,
    targetItemId?: string,
  ) {
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      const { rows: ordRows } = await db.query<{
        id: string;
        outlet_id: string;
        table_id: string;
        status: OrderStatus;
        payment_status?: string;
        payment_method?: string;
        order_type?: string;
        billing_mode?: string | null;
        display_id?: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(
        `SELECT o.id, o.outlet_id, o.table_id, o.status, o.payment_status, o.payment_method,
                o.order_type, ou.billing_mode, o.display_id, o.diner_id, o.diner_label
         FROM orders o
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2`,
        [orderId, targetOrgId],
      );
      const order = ordRows[0];
      if (!order) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);

      if (staffOutletId) {
        assertStaffOutletAccess(staffOutletId, order.outlet_id as string | undefined);
      }

      if (order.status === 'BILLED' || order.status === 'CANCELLED' || order.status === 'COMPLETED') {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          `Cannot release items on '${order.status}' order.`,
          400,
        );
      }

      // Zero-Leak Payment Gate: verify order is paid or an eligible active PAY_AT_END DINE_IN order
      this.assertOrderReleaseAllowed(order);

      let itemQuery = `SELECT id, order_id, name_snapshot, notes, status, hold_status, diner_id, diner_label
                       FROM order_items
                       WHERE order_id = $1 AND org_id = $2`;
      const queryParams: unknown[] = [orderId, targetOrgId];

      if (targetItemId) {
        queryParams.push(targetItemId);
        itemQuery += ` AND id = $${queryParams.length}`;
      } else {
        itemQuery += ` AND hold_status IN ('SERVE_LATER_HOLD', 'SCHEDULED_WAIT')`;
      }
      itemQuery += ` FOR UPDATE`;

      const { rows: itemsToRelease } = await db.query<{
        id: string;
        order_id: string;
        name_snapshot: string;
        notes: string | null;
        status: ItemStatus;
        hold_status: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(itemQuery, queryParams);

      const validActorUuid = this.toValidUuidOrNull(actorId);

      for (const item of itemsToRelease) {
        const rawNotes = item.notes || '';
        const updatedNotes = rawNotes.includes('[RELEASED_TO_KITCHEN]')
          ? rawNotes
          : rawNotes
          ? `${rawNotes} · [RELEASED_TO_KITCHEN]`
          : '[RELEASED_TO_KITCHEN]';

        const nextItemStatus = item.status === 'PENDING' ? 'CONFIRMED' : item.status;

        await db.query(
          `UPDATE order_items
           SET notes = $1, status = $2, hold_status = 'RELEASED', target_fire_at = now(), fired_at = COALESCE(fired_at, now()), updated_at = now()
           WHERE id = $3 AND org_id = $4`,
          [updatedNotes, nextItemStatus, item.id, targetOrgId],
        );

        await db.query(
          `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
           VALUES ($1, $2, 'ITEM_RELEASED_FROM_HOLD', 'STAFF', $3, $4)`,
          [
            targetOrgId,
            orderId,
            validActorUuid,
            JSON.stringify({
              itemId: item.id,
              itemName: item.name_snapshot,
              releasedAt: new Date().toISOString(),
              releasedBy: 'STAFF',
            }),
          ],
        );

        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order_item', $2, 'kds.item_fired', $3)`,
          [
            targetOrgId,
            item.id,
            JSON.stringify({
              orderId,
              displayId: order.display_id,
              itemId: item.id,
              dishName: item.name_snapshot,
              notes: updatedNotes,
              status: nextItemStatus,
              holdStatus: 'RELEASED',
              dinerId: item.diner_id ?? order.diner_id ?? null,
              dinerLabel: item.diner_label ?? order.diner_label ?? null,
              targetFireAt: new Date().toISOString(),
              firedAt: new Date().toISOString(),
            }),
          ],
        );

        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order', $2, 'ORDER_ITEM_RELEASED', $3)`,
          [
            targetOrgId,
            orderId,
            JSON.stringify({
              orderId,
              itemId: item.id,
              itemName: item.name_snapshot,
              notes: updatedNotes,
              status: nextItemStatus,
              holdStatus: 'RELEASED',
            }),
          ],
        );
      }

      return {
        order_id: orderId,
        display_id: order.display_id,
        displayId: order.display_id,
        released_count: itemsToRelease.length,
        released_item_ids: itemsToRelease.map((i) => i.id),
      };
    });
  }

  // ─── Update Order Status ─────────────────────────────────────────────────────

  async updateOrderStatus(
    orgId: string,
    orderId: string,
    dto: UpdateOrderStatusInput,
    actorId: string,
    actorType: 'STAFF' | 'CUSTOMER',
    staffOutletId?: string,
    actorRole?: string,
  ) {
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      const { rows } = await db.query<{
        status: OrderStatus;
        payment_status?: string;
        payment_method?: string;
        outlet_id?: string;
        order_type?: string;
        billing_mode?: string | null;
        kitchen_can_mark_served?: boolean | null;
      }>(
        `SELECT o.status, o.payment_status, o.payment_method, o.outlet_id, o.order_type,
                ou.billing_mode, ou.kitchen_can_mark_served
         FROM orders o
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE o.id = $1 AND o.org_id = $2`,
        [orderId, targetOrgId],
      );
      const order = rows[0];
      if (!order) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
      if (staffOutletId) {
        assertStaffOutletAccess(staffOutletId, order.outlet_id);
      }
      if (isTerminalOrderStatus(order.status)) {
        throw domainError(ErrorCode.VALIDATION_ERROR, `Order is in terminal state '${order.status}'.`, 400);
      }

      if (
        dto.status === 'SERVED' &&
        actorRole === 'KITCHEN' &&
        order.kitchen_can_mark_served !== true
      ) {
        throw domainError(
          ErrorCode.FORBIDDEN,
          'Kitchen staff cannot mark dishes as served for this outlet. A Captain or Waiter must confirm table delivery from Food Pass.',
          403,
        );
      }

      // Zero-Leak Payment Gate: Cannot prepare an unpaid order (except active seated PAY_AT_END DINE_IN POSTPAID_OPEN)
      if (['PREPARING', 'READY', 'SERVED'].includes(dto.status)) {
        const quarantinedStatuses = [
          'AWAITING_PAYMENT',
          'PAYMENT_FAILED',
          'PAYMENT_CANCELLED',
          'PAYMENT_EXPIRED',
        ];
        const isPostpaidEligible =
          order.payment_status === 'POSTPAID_OPEN' &&
          order.order_type === 'DINE_IN' &&
          order.billing_mode === BillingMode.PAY_AT_END &&
          !quarantinedStatuses.includes(order.status);
        const isPaid =
          order.payment_status === 'PAID' ||
          order.payment_method === 'CASH_APPROVED' ||
          isPostpaidEligible;
        if (!isPaid) {
          throw domainError(ErrorCode.CONFLICT, 'Cannot prepare an unpaid order', 409);
        }
      }

      const result = canTransitionOrder(order.status, dto.status as OrderStatus);
      if (!result.ok) throw domainError(ErrorCode.VALIDATION_ERROR, result.reason, 400);

      await db.query(
        `UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
        [dto.status, orderId, targetOrgId],
      );
      if (dto.status === 'PREPARING' || dto.status === 'READY' || dto.status === 'SERVED') {
        await db.query(
          `UPDATE order_items SET status = $1, updated_at = now() WHERE order_id = $2 AND org_id = $3 AND status NOT IN ('CANCELLED', $1)`,
          [dto.status, orderId, targetOrgId],
        );
      }

      const validActorUuid = this.toValidUuidOrNull(actorId);

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'STATUS_CHANGED', $3, $4, $5)`,
        [targetOrgId, orderId, actorType, validActorUuid,
         JSON.stringify({ from: order.status, to: dto.status, reason: dto.reason ?? null })],
      );
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order', $2, 'STATUS_CHANGED', $3),
                ($1, 'order', $2, 'order.updated', $3)`,
        [
          targetOrgId,
          orderId,
          JSON.stringify({
            orderId,
            order_id: orderId,
            from: order.status,
            to: dto.status,
            status: dto.status,
            outlet_id: order.outlet_id ?? null,
            outletId: order.outlet_id ?? null,
          }),
        ],
      );

      return this.getOrderInTx(targetOrgId, orderId, db);
    });
  }

  // ─── KDS: Update Item Status ──────────────────────────────────────────────────

  async updateItemStatus(
    orgId: string,
    orderId: string,
    itemId: string,
    dto: UpdateItemStatusInput,
    actorId: string,
    staffOutletId?: string,
    actorRole?: string,
  ) {
    if (!OrdersService.UUID_RE.test(itemId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
    }
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      if (staffOutletId) {
        const { rows: ordRows } = await db.query<{ outlet_id: string }>(
          `SELECT outlet_id FROM orders WHERE id = $1 AND org_id = $2`,
          [orderId, targetOrgId],
        );
        if (!ordRows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
        assertStaffOutletAccess(staffOutletId, ordRows[0].outlet_id);
      }

      const { rows } = await db.query<{
        status: ItemStatus;
        order_id: string;
        name_snapshot?: string | null;
        quantity?: number | null;
        diner_label?: string | null;
        order_status?: string;
        payment_status?: string;
        payment_method?: string;
        order_type?: string;
        outlet_id?: string | null;
        table_number?: string | null;
        billing_mode?: string | null;
        kitchen_can_mark_served?: boolean | null;
      }>(
        `SELECT oi.status, oi.order_id, oi.name_snapshot, oi.quantity,
                COALESCE(oi.diner_label, o.diner_label) AS diner_label,
                o.status AS order_status, o.payment_status, o.payment_method, o.order_type,
                o.outlet_id,
                (SELECT tbl.table_number FROM tables tbl WHERE tbl.id = o.table_id LIMIT 1) AS table_number,
                ou.billing_mode, ou.kitchen_can_mark_served
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE oi.id = $1 AND oi.org_id = $2`,
        [itemId, targetOrgId],
      );
      const item = rows[0];
      if (!item || item.order_id !== orderId) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
      }

      if (
        dto.status === 'SERVED' &&
        actorRole === 'KITCHEN' &&
        item.kitchen_can_mark_served !== true
      ) {
        throw domainError(
          ErrorCode.FORBIDDEN,
          'Kitchen staff cannot mark dishes as served for this outlet. A Captain or Waiter must confirm table delivery from Food Pass.',
          403,
        );
      }

      // Zero-Leak Payment Gate: Cannot prepare an unpaid order item (except active seated PAY_AT_END DINE_IN POSTPAID_OPEN)
      if (['PREPARING', 'READY', 'SERVED'].includes(dto.status)) {
        const quarantinedStatuses = [
          'AWAITING_PAYMENT',
          'PAYMENT_FAILED',
          'PAYMENT_CANCELLED',
          'PAYMENT_EXPIRED',
        ];
        const isPostpaidEligible =
          item.payment_status === 'POSTPAID_OPEN' &&
          item.order_type === 'DINE_IN' &&
          item.billing_mode === BillingMode.PAY_AT_END &&
          !quarantinedStatuses.includes(item.order_status ?? '');
        const isPaid =
          item.payment_status === 'PAID' ||
          item.payment_method === 'CASH_APPROVED' ||
          isPostpaidEligible;
        if (!isPaid) {
          throw domainError(ErrorCode.CONFLICT, 'Cannot prepare an unpaid order', 409);
        }
      }

      const result = canTransitionItem(item.status, dto.status as ItemStatus);
      if (!result.ok) throw domainError(ErrorCode.VALIDATION_ERROR, result.reason, 400);

      const validActorUuid = this.toValidUuidOrNull(actorId);

      if (dto.status === 'PREPARING') {
        const { rowCount } = await db.query(
          `UPDATE order_items
           SET status = 'PREPARING',
               claimed_by_staff_id = $1,
               claimed_at = now(),
               started_at = COALESCE(started_at, now()),
               fired_at = COALESCE(fired_at, now()),
               updated_at = now()
           WHERE id = $2
             AND order_id = $3
             AND org_id = $4
             AND status IN ('PENDING', 'CONFIRMED')
             AND hold_status IN ('ACTIVE', 'RELEASED')
             AND claimed_by_staff_id IS NULL`,
          [validActorUuid, itemId, orderId, targetOrgId],
        );
        if (!rowCount || rowCount === 0) {
          throw domainError(ErrorCode.CONFLICT, 'Item already claimed by another chef', 409);
        }
      } else {
        await db.query(
          `UPDATE order_items
           SET status = $1,
               ready_at = CASE WHEN $1 = 'READY' THEN now() ELSE ready_at END,
               served_at = CASE WHEN $1 = 'SERVED' THEN now() ELSE served_at END,
               bumped_at = CASE
                 WHEN $1 = 'READY' THEN now()
                 WHEN $1 = 'SERVED' THEN COALESCE(bumped_at, now())
                 ELSE bumped_at
               END,
               updated_at = now()
           WHERE id = $2 AND org_id = $3`,
          [dto.status, itemId, targetOrgId],
        );
      }

      // Auto-derive parent order status from all item statuses
      const { rows: allItems } = await db.query<{ status: string }>(
        `SELECT status FROM order_items WHERE order_id = $1 AND org_id = $2`,
        [orderId, targetOrgId],
      );
      const derivedStatus = deriveOrderStatus(allItems.map((i) => i.status as ItemStatus));

      if (derivedStatus) {
        const { rows: orderRows } = await db.query<{ status: OrderStatus }>(
          `SELECT status FROM orders WHERE id = $1 AND org_id = $2`, [orderId, targetOrgId],
        );
        const cur = orderRows[0]?.status;
        if (cur && canTransitionOrder(cur, derivedStatus).ok) {
          await db.query(
            `UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
            [derivedStatus, orderId, targetOrgId],
          );
          await db.query(
            `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
             VALUES ($1, 'order', $2, 'STATUS_CHANGED', $3),
                    ($1, 'order', $2, 'order.updated', $3)`,
            [
              targetOrgId,
              orderId,
              JSON.stringify({
                orderId,
                order_id: orderId,
                from: cur,
                to: derivedStatus,
                status: derivedStatus,
                outlet_id: item.outlet_id ?? null,
                outletId: item.outlet_id ?? null,
              }),
            ],
          );
        }
      }

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'ITEM_STATUS_CHANGED', 'STAFF', $3, $4)`,
        [targetOrgId, orderId, validActorUuid,
         JSON.stringify({ item_id: itemId, from: item.status, to: dto.status })],
      );
      const passPayload = JSON.stringify({
        orderId,
        order_id: orderId,
        itemId,
        item_id: itemId,
        dishName: item.name_snapshot ?? null,
        quantity: Number(item.quantity ?? 1),
        tableNumber: item.table_number ?? null,
        dinerLabel: item.diner_label ?? null,
        status: dto.status,
        from: item.status,
        to: dto.status,
        outletId: item.outlet_id ?? null,
        outlet_id: item.outlet_id ?? null,
      });
      if (dto.status === 'READY') {
        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order', $2, 'kds.item_status_changed', $3),
                  ($1, 'order_item', $4, 'kds.item_ready', $3)`,
          [targetOrgId, orderId, passPayload, itemId],
        );
      } else {
        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order', $2, 'kds.item_status_changed', $3)`,
          [targetOrgId, orderId, passPayload],
        );
      }

      return this.getOrderInTx(targetOrgId, orderId, db);
    });
  }

  // ─── KDS: 15-Minute Ticket Recall ───────────────────────────────────────────

  /**
   * Restores a bumped READY or SERVED dish back to PREPARING within 15 minutes
   * of bumping/serving, logging an immutable audit record and broadcasting recall events.
   */
  async recallOrderItem(
    orgId: string,
    orderId: string,
    itemId: string,
    dto: RecallItemInput,
    actorId: string,
    staffOutletId?: string,
  ) {
    if (!OrdersService.UUID_RE.test(itemId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
    }
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);
    const validActorUuid = this.toValidUuidOrNull(actorId);
    const reason = dto?.reason?.trim() || 'Recalled to kitchen line';

    return withTenantContextRaw(targetOrgId, async (db) => {
      const { rows } = await db.query<{
        id: string;
        order_id: string;
        name_snapshot: string;
        status: ItemStatus;
        bumped_at: string | null;
        ready_at: string | null;
        served_at: string | null;
        updated_at: string | null;
        effective_bumped_at: string | null;
        db_now: string | null;
        outlet_id: string;
        order_status: OrderStatus;
        session_status: string | null;
      }>(
        `SELECT oi.id, oi.order_id, oi.name_snapshot, oi.status,
                oi.bumped_at, oi.ready_at, oi.served_at, oi.updated_at,
                COALESCE(oi.bumped_at, oi.ready_at, oi.served_at, oi.updated_at) AS effective_bumped_at,
                now() AS db_now,
                o.outlet_id, o.status AS order_status, ts.status AS session_status
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         WHERE oi.id = $1 AND oi.org_id = $2
         FOR UPDATE OF o, oi`,
        [itemId, targetOrgId],
      );
      const item = rows[0];
      if (!item || item.order_id !== orderId) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, item.outlet_id);

      if (
        item.session_status === 'CLOSED' ||
        isTerminalOrderStatus(item.order_status) ||
        item.order_status === 'BILLED' ||
        item.order_status === 'COMPLETED' ||
        item.order_status === 'CANCELLED'
      ) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Cannot recall an item after the table session or order is closed.',
          409,
        );
      }
      if (item.status !== 'READY' && item.status !== 'SERVED') {
        throw domainError(
          ErrorCode.CONFLICT,
          `Only READY or SERVED dishes can be recalled (current status: ${item.status}).`,
          409,
        );
      }

      const nowMs = item.db_now ? new Date(item.db_now).getTime() : Date.now();
      const rawBumped = item.effective_bumped_at ?? item.bumped_at ?? item.ready_at ?? item.served_at ?? item.updated_at;
      const bumpedMs = rawBumped ? new Date(rawBumped).getTime() : 0;
      if (!bumpedMs || Number.isNaN(bumpedMs) || nowMs - bumpedMs > 15 * 60_000) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Recall window expired (15 minutes).',
          409,
        );
      }

      await db.query(
        `UPDATE order_items
         SET status = 'PREPARING',
             recalled_at = now(),
             recalled_by_staff_id = $1,
             ready_at = NULL,
             served_at = NULL,
             bumped_at = NULL,
             updated_at = now()
         WHERE id = $2 AND org_id = $3`,
        [validActorUuid, itemId, targetOrgId],
      );

      if (item.order_status === 'READY' || item.order_status === 'SERVED') {
        await db.query(
          `UPDATE orders SET status = 'PREPARING', updated_at = now() WHERE id = $1 AND org_id = $2`,
          [orderId, targetOrgId],
        );
        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order', $2, 'STATUS_CHANGED', $3)`,
          [
            targetOrgId,
            orderId,
            JSON.stringify({
              from: item.order_status,
              to: 'PREPARING',
              outlet_id: item.outlet_id ?? null,
              outletId: item.outlet_id ?? null,
            }),
          ],
        );
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'KDS_ITEM_RECALLED', 'order_item', $3, $4::jsonb)`,
        [
          targetOrgId,
          validActorUuid,
          itemId,
          JSON.stringify({
            order_id: orderId,
            outlet_id: item.outlet_id,
            actor_staff_id: actorId,
            dish_name: item.name_snapshot,
            reason,
            before: {
              status: item.status,
              bumped_at: item.bumped_at,
              ready_at: item.ready_at,
              served_at: item.served_at,
            },
            after: {
              status: 'PREPARING',
              ready_at: null,
              served_at: null,
              bumped_at: null,
            },
          }),
        ],
      );

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'ITEM_RECALLED', 'STAFF', $3, $4)`,
        [
          targetOrgId,
          orderId,
          validActorUuid,
          JSON.stringify({ item_id: itemId, from: item.status, to: 'PREPARING', reason }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order_item', $2, 'kds.item_recalled', $3)`,
        [
          targetOrgId,
          itemId,
          JSON.stringify({
            outlet_id: item.outlet_id,
            order_id: orderId,
            item_id: itemId,
            dish_name: item.name_snapshot,
            reason,
            recalled_by_staff_id: validActorUuid,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'kds', $2, 'kds.sync_required', $3)`,
        [
          targetOrgId,
          orderId,
          JSON.stringify({ reason: 'KDS_ITEM_RECALLED', outletId: item.outlet_id, orderId, itemId }),
        ],
      );

      return this.getOrderInTx(targetOrgId, orderId, db);
    });
  }

  // ─── KDS: Mandatory-Reason Post-Fire Item Void ──────────────────────────────

  /**
   * Voids a kitchen item with mandatory reason:
   * - Flags is_post_fire_void when fired/started/ready
   * - Recalculates POSTPAID_OPEN order totals strictly in integer paise
   * - Inserts NEEDS_REFUND reconciliation flag if parent order was already PAID
   * - Records immutable KDS_ITEM_VOIDED audit log + broadcasts kds.item_voided & kds.sync_required
   */
  async voidOrderItem(
    orgId: string,
    orderId: string,
    itemId: string,
    dto: VoidItemInput,
    actorId: string,
    staffOutletId?: string,
  ) {
    if (!OrdersService.UUID_RE.test(itemId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
    }
    const cleanReason = (dto?.reason ?? '').trim();
    if (cleanReason.length < 5) {
      throw domainError(
        ErrorCode.VALIDATION_ERROR,
        'A void reason of at least 5 characters is required.',
        400,
      );
    }

    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);
    const validActorUuid = this.toValidUuidOrNull(actorId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      const { rows } = await db.query<{
        id: string;
        order_id: string;
        menu_item_id: string;
        name_snapshot: string;
        status: ItemStatus;
        unit_price_paise: number;
        quantity: number;
        line_total_paise: number;
        started_at: string | null;
        fired_at: string | null;
        outlet_id: string;
        order_status: OrderStatus;
        payment_status: string;
        payment_method: string | null;
        session_id: string | null;
        subtotal_paise: number;
        tax_paise: number;
        discount_paise: number;
        tip_paise: number;
        total_paise: number;
        gst_regime?: string | null;
        gst_mode?: string | null;
        default_gst_rate_bps?: number | null;
        session_status: string | null;
      }>(
        `SELECT oi.id, oi.order_id, oi.menu_item_id, oi.name_snapshot, oi.status,
                oi.unit_price_paise, oi.quantity, oi.line_total_paise,
                oi.started_at, oi.fired_at,
                o.outlet_id, o.status AS order_status, o.payment_status, o.payment_method,
                o.session_id, o.subtotal_paise, o.tax_paise, o.discount_paise, o.tip_paise, o.total_paise,
                o.gst_mode, o.gst_regime, o.taxable_paise,
                ou.default_gst_rate_bps,
                ts.status AS session_status
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         WHERE oi.id = $1 AND oi.org_id = $2
         FOR UPDATE OF o, oi`,
        [itemId, targetOrgId],
      );
      const item = rows[0];
      if (!item || item.order_id !== orderId) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
      }
      assertStaffOutletAccess(staffOutletId, item.outlet_id);

      if (item.status === 'CANCELLED') {
        throw domainError(ErrorCode.CONFLICT, 'Order item has already been voided.', 409);
      }
      if (item.session_status === 'CLOSED' || isTerminalOrderStatus(item.order_status)) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Cannot void an item after the table session or order is closed.',
          409,
        );
      }

      const isPostFireVoid = Boolean(
        item.status === 'PREPARING' ||
          item.status === 'READY' ||
          item.status === 'SERVED' ||
          item.started_at ||
          item.fired_at,
      );

      await db.query(
        `UPDATE order_items
         SET status = 'CANCELLED',
             voided_at = now(),
             voided_by_staff_id = $1,
             void_reason = $2,
             is_post_fire_void = $3,
             updated_at = now()
         WHERE id = $4 AND org_id = $5`,
        [validActorUuid, cleanReason, isPostFireVoid, itemId, targetOrgId],
      );

      const { rows: remainingRows } = await db.query<{
        id: string;
        line_total_paise: number;
        status: string;
        item_gst_rate_bps?: number | null;
        category_gst_rate_bps?: number | null;
      }>(
        `SELECT id, line_total_paise, status,
                (SELECT mi.gst_rate_bps
                 FROM menu_items mi
                 WHERE mi.id = COALESCE(order_items.parent_combo_item_id, order_items.menu_item_id)
                   AND mi.org_id = order_items.org_id
                 LIMIT 1) AS item_gst_rate_bps,
                (SELECT mc.gst_rate_bps
                 FROM menu_items mi
                 JOIN menu_categories mc ON mc.id = mi.category_id AND mc.org_id = mi.org_id
                 WHERE mi.id = COALESCE(order_items.parent_combo_item_id, order_items.menu_item_id)
                   AND mi.org_id = order_items.org_id
                 LIMIT 1) AS category_gst_rate_bps
         FROM order_items
         WHERE order_id = $1 AND org_id = $2`,
        [orderId, targetOrgId],
      );
      const effectiveRows = (remainingRows ?? []).map((r) =>
        r.id === itemId ? { ...r, status: 'CANCELLED' } : r,
      );
      const activeLines = effectiveRows.filter((r) => r.status !== 'CANCELLED');
      const remainingCount = activeLines.length;
      const derivedStatus = deriveOrderStatus(effectiveRows.map((r) => r.status as ItemStatus));

      let updatedSubtotalPaise = Number(item.subtotal_paise ?? 0);
      let updatedTaxPaise = Number(item.tax_paise ?? 0);
      let updatedTotalPaise = Number(item.total_paise ?? 0);
      let reconciliationFlagCreated = false;

      if (item.payment_status === PaymentStatus.POSTPAID_OPEN) {
        if (remainingCount === 0) {
          updatedSubtotalPaise = 0;
          updatedTaxPaise = 0;
          updatedTotalPaise = 0;

          await db.query(
            `UPDATE orders
             SET subtotal_paise = 0,
                 taxable_paise = 0,
                 cgst_paise = 0,
                 sgst_paise = 0,
                 tax_paise = 0,
                 total_paise = 0,
                 status = 'CANCELLED',
                 updated_at = now()
             WHERE id = $1 AND org_id = $2`,
            [orderId, targetOrgId],
          );
        } else {
          updatedSubtotalPaise = activeLines.reduce(
            (sum, r) => sum + Number(r.line_total_paise || 0),
            0,
          );
          const existingDiscount = Number(item.discount_paise ?? 0);
          const gstBreakdown = computeIndianGstBreakdown({
            lines: activeLines.map((r) => ({
              line_total_paise: Number(r.line_total_paise || 0),
              item_gst_rate_bps: r.item_gst_rate_bps,
              category_gst_rate_bps: r.category_gst_rate_bps,
            })),
            discountPaise: existingDiscount,
            config: {
              gstRegime: item.gst_regime ?? 'REGULAR',
              gstMode: item.gst_mode ?? 'EXCLUSIVE',
              defaultGstRateBps: Number(item.default_gst_rate_bps ?? 500),
            },
          });
          updatedTaxPaise = gstBreakdown.tax_paise;
          const existingTip = Number(item.tip_paise ?? 0);
          updatedTotalPaise = Math.max(0, gstBreakdown.gross_after_discount_paise + existingTip);

          await db.query(
            `UPDATE orders
             SET subtotal_paise = $1,
                 tax_paise = $2,
                 total_paise = $3,
                 taxable_paise = $4,
                 cgst_paise = $5,
                 sgst_paise = $6,
                 status = COALESCE($7, status),
                 updated_at = now()
             WHERE id = $8 AND org_id = $9`,
            [
              updatedSubtotalPaise,
              updatedTaxPaise,
              updatedTotalPaise,
              gstBreakdown.taxable_paise,
              gstBreakdown.cgst_paise,
              gstBreakdown.sgst_paise,
              derivedStatus && derivedStatus !== item.order_status ? derivedStatus : null,
              orderId,
              targetOrgId,
            ],
          );
        }
      } else {
        if (remainingCount === 0) {
          if (item.order_status !== 'CANCELLED') {
            await db.query(
              `UPDATE orders SET status = 'CANCELLED', updated_at = now() WHERE id = $1 AND org_id = $2`,
              [orderId, targetOrgId],
            );
          }
        } else if (derivedStatus && derivedStatus !== item.order_status && canTransitionOrder(item.order_status, derivedStatus).ok) {
          await db.query(
            `UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
            [derivedStatus, orderId, targetOrgId],
          );
        }

        const isPaidOrder =
          item.payment_status === PaymentStatus.PAID ||
          item.payment_method === 'CASH_APPROVED';
        const beforeActiveLines = effectiveRows.filter(
          (r) => r.status !== 'CANCELLED' || r.id === itemId,
        );
        const existingDiscount = Number(item.discount_paise ?? 0);
        const existingTip = Number(item.tip_paise ?? 0);
        const gstConfig = {
          gstRegime: item.gst_regime ?? 'REGULAR',
          gstMode: item.gst_mode ?? 'EXCLUSIVE',
          defaultGstRateBps: Number(item.default_gst_rate_bps ?? 500),
        };
        const beforeTotalPaise =
          beforeActiveLines.length === 0
            ? Math.max(0, Number(item.total_paise ?? 0))
            : Math.max(
                0,
                computeIndianGstBreakdown({
                  lines: beforeActiveLines.map((r) => ({
                    line_total_paise: Number(r.line_total_paise || 0),
                    item_gst_rate_bps: r.item_gst_rate_bps,
                    category_gst_rate_bps: r.category_gst_rate_bps,
                  })),
                  discountPaise: existingDiscount,
                  config: gstConfig,
                }).gross_after_discount_paise + existingTip,
              );
        const afterTotalPaise =
          remainingCount === 0
            ? 0
            : Math.max(
                0,
                computeIndianGstBreakdown({
                  lines: activeLines.map((r) => ({
                    line_total_paise: Number(r.line_total_paise || 0),
                    item_gst_rate_bps: r.item_gst_rate_bps,
                    category_gst_rate_bps: r.category_gst_rate_bps,
                  })),
                  discountPaise: existingDiscount,
                  config: gstConfig,
                }).gross_after_discount_paise + existingTip,
              );
        const refundDeltaPaise = Math.max(0, beforeTotalPaise - afterTotalPaise);
        if (isPaidOrder && refundDeltaPaise > 0) {
          const { rows: payRows } = await db.query<{ id: string }>(
            `SELECT id
             FROM payments
             WHERE org_id = $1
               AND (order_id = $2 OR raw_response::jsonb->'settled_order_ids' ? $2::text)
             ORDER BY (status = 'PAID') DESC, created_at DESC
             LIMIT 1`,
            [targetOrgId, orderId],
          );
          const linkedPaymentId = payRows[0]?.id ?? null;

          await db.query(
            `INSERT INTO payment_reconciliation_flags
               (org_id, outlet_id, order_id, payment_id, reason, amount_paise, status)
             VALUES ($1, $2, $3, $4, 'POST_PAYMENT_ITEM_VOID', $5, 'NEEDS_REFUND')`,
            [
              targetOrgId,
              item.outlet_id,
              orderId,
              linkedPaymentId,
              refundDeltaPaise,
            ],
          );
          reconciliationFlagCreated = true;
        }
      }

      if (derivedStatus && derivedStatus !== item.order_status) {
        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order', $2, 'STATUS_CHANGED', $3)`,
          [
            targetOrgId,
            orderId,
            JSON.stringify({
              from: item.order_status,
              to: derivedStatus,
              outlet_id: item.outlet_id ?? null,
              outletId: item.outlet_id ?? null,
            }),
          ],
        );
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'KDS_ITEM_VOIDED', 'order_item', $3, $4::jsonb)`,
        [
          targetOrgId,
          validActorUuid,
          itemId,
          JSON.stringify({
            order_id: orderId,
            outlet_id: item.outlet_id,
            actor_staff_id: actorId,
            void_reason: cleanReason,
            is_post_fire_void: isPostFireVoid,
            item_total_paise: Number(item.line_total_paise ?? 0),
            dish_name: item.name_snapshot,
            before: {
              status: item.status,
              subtotal_paise: Number(item.subtotal_paise ?? 0),
              tax_paise: Number(item.tax_paise ?? 0),
              total_paise: Number(item.total_paise ?? 0),
            },
            after: {
              status: 'CANCELLED',
              subtotal_paise: updatedSubtotalPaise,
              tax_paise: updatedTaxPaise,
              total_paise: updatedTotalPaise,
              reconciliation_flag_created: reconciliationFlagCreated,
            },
          }),
        ],
      );

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'KDS_ITEM_VOIDED', 'STAFF', $3, $4)`,
        [
          targetOrgId,
          orderId,
          validActorUuid,
          JSON.stringify({
            item_id: itemId,
            dish_name: item.name_snapshot,
            void_reason: cleanReason,
            is_post_fire_void: isPostFireVoid,
            item_total_paise: Number(item.line_total_paise ?? 0),
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order_item', $2, 'kds.item_voided', $3)`,
        [
          targetOrgId,
          itemId,
          JSON.stringify({
            outlet_id: item.outlet_id,
            order_id: orderId,
            item_id: itemId,
            dish_name: item.name_snapshot,
            void_reason: cleanReason,
            is_post_fire_void: isPostFireVoid,
            reconciliation_flag_created: reconciliationFlagCreated,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'kds', $2, 'kds.sync_required', $3)`,
        [
          targetOrgId,
          orderId,
          JSON.stringify({ reason: 'KDS_ITEM_VOIDED', outletId: item.outlet_id, orderId, itemId }),
        ],
      );

      if (remainingCount === 0) {
        await db.query(
          `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'ORDER_AUTO_CANCELLED_ALL_ITEMS_VOIDED', 'order', $3, $4::jsonb)`,
          [
            targetOrgId,
            validActorUuid,
            orderId,
            JSON.stringify({
              outlet_id: item.outlet_id,
              order_id: orderId,
              last_voided_item_id: itemId,
              actor_staff_id: actorId,
              void_reason: cleanReason,
              previous_status: item.order_status,
              payment_status: item.payment_status,
            }),
          ],
        );

        await db.query(
          `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
           VALUES ($1, 'order', $2, 'order.updated', $3)`,
          [
            targetOrgId,
            orderId,
            JSON.stringify({
              outlet_id: item.outlet_id,
              order_id: orderId,
              status: 'CANCELLED',
              reason: 'ORDER_AUTO_CANCELLED_ALL_ITEMS_VOIDED',
              ...(item.payment_status === PaymentStatus.POSTPAID_OPEN
                ? { subtotal_paise: 0, tax_paise: 0, total_paise: 0 }
                : {}),
            }),
          ],
        );
      }

      return {
        voided: true,
        orderId,
        itemId,
        dishName: item.name_snapshot,
        isPostFireVoid,
        voidReason: cleanReason,
        paymentStatus: item.payment_status,
        reconciliationFlagCreated,
        orderAutoCancelled: remainingCount === 0,
        updatedOrderTotals: {
          subtotalPaise: updatedSubtotalPaise,
          taxPaise: updatedTaxPaise,
          totalPaise: updatedTotalPaise,
        },
      };
    });
  }

  // ─── Private helpers ──────────────────────────────────────────────────────────

  private toValidUuidOrNull(value?: string | null): string | null {
    return value && OrdersService.UUID_RE.test(value) ? value : null;
  }

  private async resolveOrderOrgId(orgId: string, orderId: string): Promise<string> {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    if (!OrdersService.UUID_RE.test(orderId)) {
      throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
    }
    return orgId;
  }

  private computeQuoteOrThrow(
    lines: PriceLineInput[],
    tipPaise: number,
    indianGstConfig?: IndianGstConfigInput,
  ) {
    try {
      return computeQuote({
        lines,
        taxConfig: DEFAULT_GST_CONFIG,
        indianGstConfig,
        discountHook: NOOP_DISCOUNT,
        tipPaise,
      });
    } catch (err) {
      if (err instanceof PricingValidationError) {
        throw domainError(ErrorCode[err.code], err.message, 400);
      }
      throw err;
    }
  }

  private async attachItemsToOrders(
    orgId: string,
    orders: Array<Record<string, unknown>>,
    db: PoolClient,
  ): Promise<void> {
    if (orders.length === 0) return;
    const orderIds = orders.map((o) => o['id'] as string);
    const { rows: allItems } = await db.query<Record<string, unknown>>(
      `SELECT oi.order_id, ${ORDER_ITEM_SELECT_FIELDS}
       FROM order_items oi
       LEFT JOIN tables tt ON tt.id = oi.target_table_id
       WHERE oi.order_id = ANY($1) AND oi.org_id = $2 ORDER BY oi.created_at`,
      [orderIds, orgId],
    );
    const itemsByOrder = new Map<string, Array<Record<string, unknown>>>();
    for (const item of allItems) {
      const oid = item['order_id'] as string;
      const list = itemsByOrder.get(oid) ?? [];
      list.push(item);
      itemsByOrder.set(oid, list);
    }
    for (const ord of orders) {
      const id = ord['id'] as string;
      const orderDisplayId = (ord['displayId'] as string) ?? (ord['display_id'] as string) ?? (ord['order_number'] ? `ORD-${String(ord['order_number']).padStart(4, '0')}` : `ORD-${String(id).slice(-4).toUpperCase()}`);
      ord['displayId'] = orderDisplayId;
      ord['display_id'] = orderDisplayId;
      ord['dinerId'] = ord['diner_id'] ?? null;
      ord['dinerLabel'] = ord['diner_label'] ?? null;

      const matched = itemsByOrder.get(id);
      const rawList = matched ?? (orders.length === 1 && allItems.length > 0 && allItems[0]!['order_id'] === undefined ? allItems : []);
      const mappedItems = rawList.map((item) => {
        const itemCopy = { ...item };
        itemCopy['orderId'] = id;
        itemCopy['displayId'] = orderDisplayId;
        itemCopy['orderDisplayId'] = orderDisplayId;
        itemCopy['dinerId'] = itemCopy['diner_id'] ?? ord['diner_id'] ?? null;
        itemCopy['dinerLabel'] = itemCopy['diner_label'] ?? ord['diner_label'] ?? null;
        itemCopy['itemStatus'] = itemCopy['status'];
        itemCopy['holdStatus'] = itemCopy['hold_status'];
        itemCopy['portion'] = itemCopy['portion'] ?? 'FULL';
        itemCopy['serveTiming'] = itemCopy['serve_timing'] ?? null;
        itemCopy['comboGroupId'] = itemCopy['combo_group_id'] ?? null;
        itemCopy['parentComboItemId'] = itemCopy['parent_combo_item_id'] ?? null;
        itemCopy['comboComponentItemId'] = itemCopy['combo_component_item_id'] ?? null;
        itemCopy['targetFireAt'] = itemCopy['target_fire_at'] ? new Date(itemCopy['target_fire_at'] as string).toISOString() : null;
        return itemCopy;
      });
      ord['items'] = mappedItems;
    }
  }

  private async _resolveVerifiedDinerProfileIds(
    db: PoolClient,
    orgId: string,
    customerId: string,
    requestedIds: string[],
  ): Promise<Set<string>> {
    if (!customerId || requestedIds.length === 0) return new Set();
    await db.query(`SELECT set_config('app.customer_id', $1, true)`, [customerId]);
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM diner_profiles WHERE org_id = $1 AND customer_id = $2 AND id = ANY($3)`,
      [orgId, customerId, requestedIds],
    );
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Build PriceLineInput from the DTO items by fetching server-side prices from DB.
   * Prices and availability are NEVER taken from the client.
   * Validates active flags, outlet ownership, scheduled availability, modifier availability,
   * modifier-group ownership, and composed combo component pricing rules.
   * Reference: AGENTS §2 rule 2
   */
  private async buildPricingInput(
    orgId: string,
    outletId: string,
    items: PlaceOrderInput['items'],
    db: PoolClient,
  ): Promise<BuiltPriceLineInput[]> {
    const itemIds = [...new Set(items.map((i) => i.menu_item_id))];
    type ModifierGroupRule = {
      group_id: string;
      name: string;
      selection_type: 'SINGLE' | 'MULTIPLE';
      min_selections: number;
      max_selections: number;
      is_required: boolean;
      is_active: boolean;
    };
    const { rows: menuItems } = await db.query<{
      id: string; name: string; price_paise: number; is_available: boolean;
      is_active?: boolean; outlet_id?: string | null;
      allow_half_portion?: boolean; half_price_paise?: number | null;
      is_combo?: boolean; combo_discount_bps?: number | null;
      item_gst_rate_bps?: number | null;
      category_gst_rate_bps?: number | null;
      modifier_group_rules?: ModifierGroupRule[] | null;
    }>(
      `SELECT id, name, price_paise, is_available, is_active, outlet_id, allow_half_portion, half_price_paise,
              is_combo, combo_discount_bps, gst_rate_bps AS item_gst_rate_bps,
              (SELECT mc.gst_rate_bps FROM menu_categories mc WHERE mc.id = menu_items.category_id AND mc.org_id = menu_items.org_id LIMIT 1) AS category_gst_rate_bps,
              COALESCE(
                (SELECT json_agg(json_build_object(
                          'group_id', mg.id,
                          'name', mg.name,
                          'selection_type', mg.selection_type,
                          'min_selections', mg.min_selections,
                          'max_selections', mg.max_selections,
                          'is_required', mg.is_required,
                          'is_active', mg.is_active
                        ))
                 FROM item_modifier_groups img
                 JOIN modifier_groups mg ON mg.id = img.group_id AND mg.org_id = img.org_id
                 WHERE img.item_id = menu_items.id AND img.org_id = menu_items.org_id),
                '[]'::json
              ) AS modifier_group_rules
       FROM menu_items WHERE id = ANY($1) AND org_id = $2`,
      [itemIds, orgId],
    );
    const menuItemMap = new Map(menuItems.map((m) => [m.id, m]));
    const itemGroupRulesMap = new Map<string, ModifierGroupRule[]>();
    for (const mi of menuItems) {
      if (Array.isArray(mi.modifier_group_rules)) {
        itemGroupRulesMap.set(mi.id, mi.modifier_group_rules);
      }
    }

    // Check scheduled availability rules (if configured for any item in this outlet/org)
    const { rows: availRows } = await db.query<{
      item_id: string; day_of_week: number | null; start_time: string | null; end_time: string | null; is_available: boolean;
    }>(
      `SELECT item_id, day_of_week, start_time, end_time, is_available
       FROM item_availability
       WHERE org_id = $1 AND item_id = ANY($2) AND (outlet_id IS NULL OR outlet_id = $3)`,
      [orgId, itemIds, outletId],
    );
    const availByItem = new Map<string, typeof availRows>();
    for (const r of availRows) {
      const list = availByItem.get(r.item_id) ?? [];
      list.push(r);
      availByItem.set(r.item_id, list);
    }

    const now = new Date();
    const todayDow = now.getUTCDay();
    const currentHms = now.toISOString().slice(11, 19);

    // Validate all items exist, belong to the outlet, and are active/available
    for (const item of items) {
      const mi = menuItemMap.get(item.menu_item_id);
      if (!mi) throw domainError(ErrorCode.NOT_FOUND, `Menu item ${item.menu_item_id} not found.`, 404);
      if (mi.is_active === false) {
        throw domainError(ErrorCode.ITEM_UNAVAILABLE, `'${mi.name}' is not active.`, 400);
      }
      if (mi.outlet_id && mi.outlet_id !== outletId) {
        throw domainError(ErrorCode.ITEM_UNAVAILABLE, `'${mi.name}' is not available at this outlet.`, 400);
      }
      if (!mi.is_available) {
        throw domainError(ErrorCode.ITEM_UNAVAILABLE, `'${mi.name}' is currently unavailable.`, 400);
      }
      const schedules = availByItem.get(mi.id) ?? [];
      const dayMatches = schedules.filter((s) => s.day_of_week === null || s.day_of_week === todayDow);
      if (dayMatches.length > 0) {
        const blocked = dayMatches.some((s) => s.is_available === false);
        const positiveWindows = dayMatches.filter((s) => s.is_available === true);
        const insideWindow = positiveWindows.some((s) => {
          if (!s.start_time || !s.end_time) return true;
          return currentHms >= s.start_time && currentHms <= s.end_time;
        });
        if (blocked && !insideWindow) {
          throw domainError(ErrorCode.ITEM_UNAVAILABLE, `'${mi.name}' is currently unavailable by schedule.`, 400);
        }
        if (positiveWindows.length > 0 && !insideWindow) {
          throw domainError(ErrorCode.ITEM_UNAVAILABLE, `'${mi.name}' is outside its serving hours.`, 400);
        }
      }
      if (item.portion === 'HALF' && !mi.allow_half_portion) {
        throw domainError(ErrorCode.VALIDATION_ERROR, `'${mi.name}' does not offer a half plate option.`, 400);
      }
      const rawComboSels = item.combo_selections ?? item.comboSelections;
      if (rawComboSels && rawComboSels.length > 0 && !mi.is_combo) {
        throw domainError(ErrorCode.VALIDATION_ERROR, `'${mi.name}' is not a combo item.`, 400);
      }
    }

    // Load combo components if any ordered line is a combo or carries combo selections
    const comboItemIdsWithSelections = [
      ...new Set(
        items
          .filter((it) => {
            const mi = menuItemMap.get(it.menu_item_id);
            return Boolean(mi?.is_combo) || Boolean((it.combo_selections ?? it.comboSelections)?.length);
          })
          .map((it) => it.menu_item_id),
      ),
    ];

    const comboComponentsByComboId = new Map<string, ComboComponentConfigInput[]>();
    const comboComponentStatusByKey = new Map<
      string,
      { isAvailable: boolean; isActive: boolean; name: string }
    >();
    const comboComponentItemIds = new Set<string>();

    if (comboItemIdsWithSelections.length > 0) {
      const { rows: compRows } = await db.query<{
        combo_item_id: string;
        component_item_id: string;
        default_quantity: number;
        is_removable: boolean;
        allow_extra_quantity: boolean;
        allow_size_change: boolean;
        comp_name: string;
        comp_price_paise: number;
        comp_is_available: boolean;
        comp_is_active: boolean;
        comp_outlet_id: string | null;
        comp_allow_half_portion: boolean;
        comp_half_price_paise: number | null;
        comp_modifier_group_rules?: ModifierGroupRule[] | null;
      }>(
        `SELECT mcc.combo_item_id,
                mcc.component_item_id,
                mcc.default_quantity,
                mcc.is_removable,
                mcc.allow_extra_quantity,
                mcc.allow_size_change,
                ci.name AS comp_name,
                ci.price_paise AS comp_price_paise,
                ci.is_available AS comp_is_available,
                ci.is_active AS comp_is_active,
                ci.outlet_id AS comp_outlet_id,
                ci.allow_half_portion AS comp_allow_half_portion,
                ci.half_price_paise AS comp_half_price_paise,
                COALESCE(
                  (SELECT json_agg(json_build_object(
                            'group_id', mg.id,
                            'name', mg.name,
                            'selection_type', mg.selection_type,
                            'min_selections', mg.min_selections,
                            'max_selections', mg.max_selections,
                            'is_required', mg.is_required,
                            'is_active', mg.is_active
                          ))
                   FROM item_modifier_groups img
                   JOIN modifier_groups mg ON mg.id = img.group_id AND mg.org_id = img.org_id
                   WHERE img.item_id = ci.id AND img.org_id = ci.org_id),
                  '[]'::json
                ) AS comp_modifier_group_rules
         FROM menu_combo_components mcc
         JOIN menu_items ci ON ci.id = mcc.component_item_id AND ci.org_id = mcc.org_id
         WHERE mcc.org_id = $1 AND mcc.combo_item_id = ANY($2)
         ORDER BY mcc.sort_order ASC, ci.name ASC`,
        [orgId, comboItemIdsWithSelections],
      );

      for (const r of compRows) {
        if (r.comp_outlet_id && r.comp_outlet_id !== outletId) {
          throw domainError(
            ErrorCode.ITEM_UNAVAILABLE,
            `Combo component '${r.comp_name}' is not available at this outlet.`,
            400,
          );
        }
        comboComponentStatusByKey.set(`${r.combo_item_id}:${r.component_item_id}`, {
          isAvailable: Boolean(r.comp_is_available),
          isActive: r.comp_is_active !== false,
          name: r.comp_name,
        });
        comboComponentItemIds.add(r.component_item_id);
        if (Array.isArray(r.comp_modifier_group_rules) && !itemGroupRulesMap.has(r.component_item_id)) {
          itemGroupRulesMap.set(r.component_item_id, r.comp_modifier_group_rules);
        }
        const arr = comboComponentsByComboId.get(r.combo_item_id) ?? [];
        arr.push({
          component_item_id: r.component_item_id,
          name: r.comp_name,
          full_price_paise: Number(r.comp_price_paise),
          allow_half_portion: Boolean(r.comp_allow_half_portion),
          half_price_paise: r.comp_half_price_paise != null ? Number(r.comp_half_price_paise) : null,
          default_quantity: Number(r.default_quantity),
          is_removable: Boolean(r.is_removable),
          allow_extra_quantity: Boolean(r.allow_extra_quantity),
          allow_size_change: Boolean(r.allow_size_change),
        });
        comboComponentsByComboId.set(r.combo_item_id, arr);
      }
    }

    const comboModifierIds = items.flatMap((i) => {
      const sels = i.combo_selections ?? i.comboSelections ?? [];
      return sels.flatMap((s) => [
        ...(s.modifier_ids ?? []),
        ...(s.plates ?? []).flatMap((p) => p.modifier_ids ?? []),
      ]);
    });

    const modifierIds = [
      ...new Set([
        ...items.flatMap((i) => (i.modifiers ?? []).map((m) => m.modifier_id)),
        ...comboModifierIds,
      ]),
    ];

    const modMap = new Map<string, { group_id: string; price_paise: number; name: string; is_available: boolean }>();
    const itemAllowedGroups = new Map<string, Set<string>>();
    if (modifierIds.length > 0) {
      const { rows: mods } = await db.query<{
        id: string; group_id: string; name: string; price_paise: number; is_available: boolean;
      }>(
        `SELECT id, group_id, name, price_paise, is_available FROM modifiers WHERE id = ANY($1) AND org_id = $2`,
        [modifierIds, orgId],
      );
      for (const m of mods) {
        modMap.set(m.id, {
          group_id: m.group_id,
          price_paise: Number(m.price_paise),
          name: m.name,
          is_available: m.is_available,
        });
      }

      const allItemsNeedingModGroups = [...new Set([...itemIds, ...comboComponentItemIds])];
      const { rows: imgRows } = await db.query<{ item_id: string; group_id: string }>(
        `SELECT item_id, group_id FROM item_modifier_groups WHERE org_id = $1 AND item_id = ANY($2)`,
        [orgId, allItemsNeedingModGroups],
      );
      for (const link of imgRows) {
        const set = itemAllowedGroups.get(link.item_id) ?? new Set<string>();
        set.add(link.group_id);
        itemAllowedGroups.set(link.item_id, set);
      }
    }

    const resolveItemModifiers = (
      targetItemId: string,
      targetItemName: string,
      modIds: string[],
      enforceRequired = true,
    ) => {
      const seenModIds = new Set<string>();
      const countByGroup = new Map<string, number>();

      const resolved = modIds.map((modifierId) => {
        if (seenModIds.has(modifierId)) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Duplicate modifier '${modifierId}' is not allowed on '${targetItemName}'.`,
            400,
          );
        }
        seenModIds.add(modifierId);

        const mod = modMap.get(modifierId);
        if (!mod) throw domainError(ErrorCode.NOT_FOUND, `Modifier ${modifierId} not found.`, 404);
        if (!mod.is_available) {
          throw domainError(ErrorCode.ITEM_UNAVAILABLE, `Modifier '${mod.name}' is currently unavailable.`, 400);
        }
        const allowedGroups = itemAllowedGroups.get(targetItemId);
        if (!allowedGroups || !allowedGroups.has(mod.group_id)) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Modifier '${mod.name}' is not allowed for '${targetItemName}'.`,
            400,
          );
        }
        countByGroup.set(mod.group_id, (countByGroup.get(mod.group_id) ?? 0) + 1);
        return {
          modifier_id: modifierId,
          name: mod.name,
          price_paise: mod.price_paise,
        };
      });

      const rules = itemGroupRulesMap.get(targetItemId) ?? [];
      for (const rule of rules) {
        if (rule.is_active === false) continue;
        const count = countByGroup.get(rule.group_id) ?? 0;
        if (rule.selection_type === 'SINGLE' && count > 1) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Modifier group '${rule.name}' on '${targetItemName}' allows at most 1 selection.`,
            400,
          );
        }
        if (rule.max_selections != null && count > Number(rule.max_selections)) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Modifier group '${rule.name}' on '${targetItemName}' allows at most ${rule.max_selections} selection(s).`,
            400,
          );
        }
        if (enforceRequired) {
          const minReq = Math.max(rule.is_required ? 1 : 0, Number(rule.min_selections ?? 0));
          if (minReq > 0 && count < minReq) {
            throw domainError(
              ErrorCode.VALIDATION_ERROR,
              `Modifier group '${rule.name}' on '${targetItemName}' requires at least ${minReq} selection(s).`,
              400,
            );
          }
        }
      }

      return resolved;
    };

    return items.map((line) => {
      const mi = menuItemMap.get(line.menu_item_id)!;
      const topLevelMods = resolveItemModifiers(
        line.menu_item_id,
        mi.name,
        (line.modifiers ?? []).map((m) => m.modifier_id),
      );
      const topModPaise = topLevelMods.reduce((sum, m) => sum + m.price_paise, 0);

      const rawComboSels = line.combo_selections ?? line.comboSelections;
      const compConfigs = comboComponentsByComboId.get(line.menu_item_id) ?? [];
      if ((rawComboSels && rawComboSels.length > 0) || (mi.is_combo && compConfigs.length > 0)) {
        if (compConfigs.length === 0) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Combo '${mi.name}' has no configured components in the database.`,
            400,
          );
        }
        const compConfigMap = new Map(compConfigs.map((c) => [c.component_item_id, c]));

        const effectiveRawSels =
          rawComboSels && rawComboSels.length > 0
            ? rawComboSels
            : compConfigs.map((cfg) => ({
                component_item_id: cfg.component_item_id,
                quantity: cfg.default_quantity,
                portion: 'FULL' as const,
                modifier_ids: [] as string[],
                target_table_id: null as string | null,
                plates: Array.from({ length: cfg.default_quantity }, () => ({
                  portion: 'FULL' as const,
                  modifier_ids: [] as string[],
                  notes: undefined as string | undefined,
                  diner_profile_id: null as string | null,
                  diner_label: undefined as string | undefined,
                  target_table_id: null as string | null,
                })),
              }));

        const normalizedSelections: ComboComponentSelectionInput[] = effectiveRawSels.map((sel) => {
          const cfg = compConfigMap.get(sel.component_item_id);
          if (!cfg) {
            throw domainError(
              ErrorCode.VALIDATION_ERROR,
              `Component ${sel.component_item_id} does not belong to combo '${mi.name}'.`,
              400,
            );
          }
          const compStatus = comboComponentStatusByKey.get(`${line.menu_item_id}:${sel.component_item_id}`);
          if (sel.quantity > 0 && compStatus && (!compStatus.isActive || !compStatus.isAvailable)) {
            throw domainError(
              ErrorCode.ITEM_UNAVAILABLE,
              `Combo component "${compStatus.name}" is currently out of stock (86). Remove it or choose another dish.`,
              409,
            );
          }
          const rawPlates = sel.plates
            ? sel.plates
            : Array.from({ length: sel.quantity }, () => ({
                portion: sel.portion ?? ('FULL' as const),
                modifier_ids: sel.modifier_ids ?? [],
                notes: undefined,
                diner_profile_id: null,
                diner_label: undefined,
                target_table_id: sel.target_table_id ?? null,
              }));

          const hasExplicitComboSels = Boolean(rawComboSels && rawComboSels.length > 0);
          const plates = rawPlates.map((p) => ({
            portion: p.portion ?? ('FULL' as const),
            modifiers: resolveItemModifiers(
              cfg.component_item_id,
              cfg.name,
              p.modifier_ids ?? [],
              hasExplicitComboSels,
            ),
            notes: p.notes ?? null,
            diner_profile_id: p.diner_profile_id ?? null,
            diner_label: p.diner_label ?? null,
            target_table_id: p.target_table_id ?? sel.target_table_id ?? null,
          }));

          return {
            component_item_id: sel.component_item_id,
            quantity: sel.quantity,
            target_table_id: sel.target_table_id ?? null,
            plates,
          };
        });

        let comboPricing;
        try {
          comboPricing = computeComboUnitPricePaise({
            baseComboPricePaise: Number(mi.price_paise),
            comboDiscountBps: Number(mi.combo_discount_bps ?? 1000),
            components: compConfigs,
            selections: normalizedSelections,
            comboModifiersPaise: topModPaise,
          });
        } catch (err) {
          if (err instanceof PricingValidationError) {
            throw domainError(ErrorCode[err.code], err.message, 400);
          }
          throw err;
        }

        const storedSelections = normalizedSelections.map((sel) => {
          const cfg = compConfigMap.get(sel.component_item_id)!;
          return {
            component_item_id: sel.component_item_id,
            name: cfg.name,
            quantity: sel.quantity,
            plates: sel.plates.map((p) => ({
              portion: p.portion,
              modifier_ids: p.modifiers.map((m) => m.modifier_id),
              modifiers: p.modifiers,
              notes: p.notes ?? null,
              diner_profile_id: p.diner_profile_id ?? null,
              diner_label: p.diner_label ?? null,
            })),
          };
        });

        const comboFingerprintParts = normalizedSelections.map((sel) => ({
          id: sel.component_item_id,
          q: sel.quantity,
          u: sel.plates.reduce(
            (s, p) => s + (p.portion === 'HALF' ? 1 : 2) + p.modifiers.reduce((ms, m) => ms + m.price_paise, 0),
            0,
          ),
        }));

        return {
          menu_item_id: line.menu_item_id,
          name_snapshot: mi.name,
          unit_price_paise: comboPricing.unit_price_paise,
          quantity: line.quantity,
          modifiers: topLevelMods,
          notes: line.notes ?? null,
          portion: 'FULL' as const,
          item_gst_rate_bps: mi.item_gst_rate_bps ?? null,
          category_gst_rate_bps: mi.category_gst_rate_bps ?? null,
          is_combo_item: true,
          combo_name: mi.name,
          normalized_combo_selections: storedSelections,
          combo_fingerprint_parts: comboFingerprintParts,
          decomposed_combo_spec: {
            parentComboItemId: line.menu_item_id,
            comboName: mi.name,
            comboDiscountBps: Number(mi.combo_discount_bps ?? 1000),
            components: compConfigs,
            selections: normalizedSelections,
          },
        };
      }

      const isHalf = line.portion === 'HALF';
      const basePricePaise = isHalf
        ? (mi.half_price_paise ?? Math.round((Number(mi.price_paise) * 0.62) / 1000) * 1000)
        : Number(mi.price_paise);
      const nameSnapshot = isHalf ? `${mi.name} (Half)` : mi.name;

      return {
        menu_item_id: line.menu_item_id,
        name_snapshot: nameSnapshot,
        unit_price_paise: basePricePaise + topModPaise,
        quantity: line.quantity,
        modifiers: topLevelMods,
        notes: line.notes ?? null,
        portion: isHalf ? ('HALF' as const) : ('FULL' as const),
        item_gst_rate_bps: mi.item_gst_rate_bps ?? null,
        category_gst_rate_bps: mi.category_gst_rate_bps ?? null,
        is_combo_item: Boolean(mi.is_combo),
        combo_name: mi.is_combo ? mi.name : null,
      };
    });
  }

  /**
   * Ensures any secondary table targeted by an order/item has an OPEN table_sessions row,
   * OCCUPIED floor_state, and an ACTIVE table_session_participants row for the caller so
   * multi-table tracking persists accurately until staff marks each table Clean.
   */
  private async ensureTargetTableSessionsAndParticipantsInTx(
    db: PoolClient,
    params: {
      orgId: string;
      outletId: string;
      tableIds: string[];
      customerId: string | null;
      tempCustomerId: string | null;
      fallbackDinerId: string | null;
      explicitLabel: string | null;
    },
  ): Promise<void> {
    const uniqueIds = [...new Set(params.tableIds.filter(Boolean))].sort();
    if (uniqueIds.length === 0) return;

    const lockRes = await db.query<{
      id: string;
      outlet_id: string;
      table_number: string;
      qr_token_version: number;
      active_session_id: string | null;
      merged_into_table_id: string | null;
    }>(
      `SELECT id, outlet_id, table_number, qr_token_version, active_session_id, merged_into_table_id
       FROM tables
       WHERE org_id = $1 AND outlet_id = $2 AND id = ANY($3::uuid[]) AND is_active = true
       ORDER BY id ASC
       FOR UPDATE`,
      [params.orgId, params.outletId, uniqueIds],
    );
    const lockedTables = lockRes?.rows ?? [];

    for (const tbl of lockedTables) {
      const targetId = tbl.merged_into_table_id ?? tbl.id;
      const openSessRes = await db.query<{ id: string }>(
        `SELECT id FROM table_sessions
         WHERE table_id = $1 AND org_id = $2 AND status = 'OPEN'
         ORDER BY opened_at DESC
         LIMIT 1
         FOR UPDATE`,
        [targetId, params.orgId],
      );
      let targetSessId = openSessRes?.rows?.[0]?.id;
      if (!targetSessId) {
        const generatedJoinCode = String(randomInt(0, 10000)).padStart(4, '0');
        const createdSessRes = await db.query<{ id: string }>(
          `INSERT INTO table_sessions (org_id, outlet_id, table_id, customer_id, temp_customer_id, qr_token_version, pax, join_code)
           VALUES ($1, $2, $3, $4, $5, $6, 1, $7)
           RETURNING id`,
          [
            params.orgId,
            params.outletId,
            targetId,
            params.customerId,
            params.tempCustomerId,
            tbl.qr_token_version ?? 1,
            generatedJoinCode,
          ],
        );
        targetSessId = createdSessRes?.rows?.[0]?.id;
      }
      if (!targetSessId) continue;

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
        [targetId, params.orgId, targetSessId],
      );

      await upsertSessionParticipantInTx(db, {
        orgId: params.orgId,
        outletId: params.outletId,
        sessionId: targetSessId,
        customerId: params.customerId,
        tempCustomerId: params.tempCustomerId,
        fallbackDinerId: params.fallbackDinerId,
        explicitLabel: params.explicitLabel,
        lockSession: false,
      });

      const activeDeviceCount = await countActiveSessionDevicesInTx(db, params.orgId, targetSessId);
      const nextFloorState = updRes?.rows?.[0]?.floor_state ?? TableFloorState.OCCUPIED;
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
        [
          params.orgId,
          targetId,
          JSON.stringify({
            outlet_id: params.outletId,
            outletId: params.outletId,
            table_id: targetId,
            tableId: targetId,
            table_number: tbl.table_number,
            tableNumber: tbl.table_number,
            floor_state: nextFloorState,
            floorState: nextFloorState,
            session_id: targetSessId,
            activeSessionId: targetSessId,
            active_device_count: activeDeviceCount,
            activeDeviceCount,
          }),
        ],
      );
    }
  }

  /** Link every table touched by a temporary customer order/reassignment cleanly until Captain cleans it. */
  private async linkTempCustomerTables(
    orgId: string,
    outletId: string,
    tempCustomerId: string,
    tableIds: string[],
    db: PoolClient,
  ): Promise<void> {
    const uniqueTableIds = [...new Set(tableIds.filter(Boolean))];
    for (const tableId of uniqueTableIds) {
      await db.query(
        `INSERT INTO temp_customer_tables (org_id, outlet_id, temp_customer_id, table_id, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         ON CONFLICT (org_id, temp_customer_id, table_id)
         DO UPDATE SET status = 'ACTIVE', cleaned_at = NULL, cleaned_by = NULL, updated_at = now()`,
        [orgId, outletId, tempCustomerId, tableId],
      );
    }
  }

  /** Fetch the full order + items within an already-open tenant context. */
  private async getOrderInTx(orgId: string, orderId: string, db: PoolClient) {
    const { rows: orderRows } = await db.query(
      `SELECT o.*, t.table_number FROM orders o
       LEFT JOIN tables t ON t.id = o.table_id
       WHERE o.id = $1 AND o.org_id = $2`,
      [orderId, orgId],
    );
    if (!orderRows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
    const order = orderRows[0] as Record<string, unknown>;
    const orderDisplayId = (order['display_id'] as string) ?? (order['order_number'] ? `ORD-${String(order['order_number']).padStart(4, '0')}` : `ORD-${String(orderId).slice(-4).toUpperCase()}`);
    order['displayId'] = orderDisplayId;
    order['display_id'] = orderDisplayId;
    order['dinerId'] = order['diner_id'] ?? null;
    order['dinerLabel'] = order['diner_label'] ?? null;

    const { rows: itemRows } = await db.query(
      `SELECT ${ORDER_ITEM_SELECT_FIELDS}
       FROM order_items oi
       LEFT JOIN tables tt ON tt.id = oi.target_table_id
       WHERE oi.order_id = $1 AND oi.org_id = $2 ORDER BY oi.created_at`,
      [orderId, orgId],
    );
    const mappedItems = itemRows.map((item) => {
      const itemCopy = { ...item } as Record<string, unknown>;
      itemCopy['orderId'] = orderId;
      itemCopy['displayId'] = orderDisplayId;
      itemCopy['orderDisplayId'] = orderDisplayId;
      itemCopy['dinerId'] = itemCopy['diner_id'] ?? order['diner_id'] ?? null;
      itemCopy['dinerLabel'] = itemCopy['diner_label'] ?? order['diner_label'] ?? null;
      itemCopy['itemStatus'] = itemCopy['status'];
      itemCopy['holdStatus'] = itemCopy['hold_status'];
      itemCopy['portion'] = itemCopy['portion'] ?? 'FULL';
      itemCopy['comboGroupId'] = itemCopy['combo_group_id'] ?? null;
      itemCopy['parentComboItemId'] = itemCopy['parent_combo_item_id'] ?? null;
      itemCopy['comboComponentItemId'] = itemCopy['combo_component_item_id'] ?? null;
      itemCopy['targetFireAt'] = itemCopy['target_fire_at'] ? new Date(itemCopy['target_fire_at'] as string).toISOString() : null;
      return itemCopy;
    });
    return { ...order, items: mappedItems };
  }
}
