import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { withTenantContextRaw } from '../../db/client.js';
import { domainError } from '../../common/errors/domain-error.js';
import {
  assertCustomerAccessScope,
  type CustomerAccessScope,
} from '../../common/utils/ownership.utils.js';
import { assertStaffOutletAccess } from '../../common/utils/outlet-scope.utils.js';
import { ErrorCode } from '@dineflow/contracts';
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
  computeComboUnitPricePaise,
  DEFAULT_GST_CONFIG,
  NOOP_DISCOUNT,
  PricingValidationError,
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
} from './orders.dto.js';
import type { z } from 'zod';

type QuoteOrderInput    = z.infer<typeof QuoteOrderSchema>;
type PlaceOrderInput    = z.infer<typeof PlaceOrderSchema>;
type UpdateOrderStatusInput = z.infer<typeof UpdateOrderStatusSchema>;
type UpdateItemStatusInput  = z.infer<typeof UpdateItemStatusSchema>;
type OrderQueryInput    = z.infer<typeof OrderQuerySchema>;
type ReassignItemTableInput = z.infer<typeof ReassignItemTableSchema>;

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
  'oi.id, oi.menu_item_id, oi.name_snapshot, oi.unit_price_paise, oi.quantity, oi.line_total_paise, oi.modifiers, oi.notes, oi.status, oi.target_table_id, tt.table_number AS target_table_number, oi.course_sequence, oi.prep_time_minutes, oi.target_fire_at, oi.hold_status, oi.claimed_by_staff_id, oi.claimed_at, oi.is_combo_item, oi.combo_name, oi.diner_id, oi.diner_label, oi.diner_profile_id, oi.combo_selections, oi.created_at, oi.updated_at';

interface BuiltPriceLineInput extends PriceLineInput {
  is_combo_item?: boolean;
  combo_name?: string | null;
  normalized_combo_selections?: unknown[] | null;
}

@Injectable()
export class OrdersService {
  private static readonly UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // ─── Quote ───────────────────────────────────────────────────────────────────

  async quoteOrder(orgId: string, dto: QuoteOrderInput) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    return withTenantContextRaw(orgId, async (db) => {
      const { rows: sRows } = await db.query<{ id: string; outlet_id: string }>(
        `SELECT id, outlet_id FROM table_sessions WHERE id = $1 AND org_id = $2`,
        [dto.session_id, orgId],
      );
      if (!sRows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
      const pricingInput = await this.buildPricingInput(orgId, sRows[0].outlet_id, dto.items, db);
      const quote = this.computeQuoteOrThrow(pricingInput, dto.tip_paise ?? 0);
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
        `(o.payment_status = 'PAID' OR o.payment_method = 'CASH_APPROVED')`,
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
                o.subtotal_paise, o.tax_paise, o.discount_paise, o.total_paise,
                o.idempotency_key, o.session_id, o.table_id, o.notes, o.created_at, o.updated_at,
                t.table_number
         FROM orders o
         LEFT JOIN tables t ON t.id = o.table_id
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
        if (session_id) {
          const { rows: sRows } = await db.query<{
            customer_id: string | null;
            temp_customer_id?: string | null;
          }>(
            `SELECT customer_id, temp_customer_id FROM table_sessions WHERE id = $1 AND org_id = $2`,
            [session_id, targetOrgId],
          );
          sessionCustomerId = sRows[0]?.customer_id ?? null;
          sessionTempCustomerId = sRows[0]?.temp_customer_id ?? null;
        }
        assertCustomerAccessScope(scope, {
          session_id,
          customer_id,
          session_customer_id: sessionCustomerId,
          temp_customer_id: temp_customer_id ?? null,
          session_temp_customer_id: sessionTempCustomerId,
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
        whereClause = `o.customer_id = $${params.length}`;
      } else if (scope.tempCustomerId) {
        const { rows: tcRows } = await db.query<{ status: string }>(
          `SELECT status FROM temp_customers WHERE id = $1 AND org_id = $2`,
          [scope.tempCustomerId, orgId],
        );
        if (tcRows[0]?.status === 'DISSOLVED') {
          return [];
        }
        params.push(scope.tempCustomerId);
        whereClause = `o.temp_customer_id = $${params.length}`;
      } else if (scope.sessionId) {
        params.push(scope.sessionId);
        whereClause = `o.session_id = $${params.length}`;
      } else {
        throw domainError(ErrorCode.UNAUTHORIZED, 'Customer or table session identity required.', 401);
      }

      const { rows: orders } = await db.query(
        `SELECT o.*, t.table_number,
                (SELECT p.status FROM payments p WHERE p.order_id = o.id ORDER BY p.created_at DESC LIMIT 1) as payment_status,
                (SELECT p.method FROM payments p WHERE p.order_id = o.id ORDER BY p.created_at DESC LIMIT 1) as payment_method,
                (SELECT p.settled_at FROM payments p WHERE p.order_id = o.id ORDER BY p.created_at DESC LIMIT 1) as payment_settled_at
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
      if (scope) {
        const { rows: sRows } = await db.query<{
          id: string;
          customer_id: string | null;
          temp_customer_id: string | null;
        }>(
          `SELECT id, customer_id, temp_customer_id FROM table_sessions WHERE id = $1 AND org_id = $2`,
          [sessionId, orgId],
        );
        const sess = sRows[0];
        if (!sess) throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
        assertCustomerAccessScope(scope, {
          session_id: sess.id,
          session_customer_id: sess.customer_id,
          session_temp_customer_id: sess.temp_customer_id,
        });
      }

      const params: unknown[] = [sessionId, orgId];
      let ownerFilter = '';
      if (scope?.customerId) {
        params.push(scope.customerId);
        ownerFilter = ` AND o.customer_id = $${params.length}`;
      } else if (scope?.tempCustomerId) {
        params.push(scope.tempCustomerId);
        ownerFilter = ` AND o.temp_customer_id = $${params.length}`;
      }

      const { rows: orders } = await db.query(
        `SELECT o.*, t.table_number,
                (SELECT p.status FROM payments p WHERE p.order_id = o.id ORDER BY p.created_at DESC LIMIT 1) as payment_status,
                (SELECT p.method FROM payments p WHERE p.order_id = o.id ORDER BY p.created_at DESC LIMIT 1) as payment_method,
                (SELECT p.settled_at FROM payments p WHERE p.order_id = o.id ORDER BY p.created_at DESC LIMIT 1) as payment_settled_at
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

      // ── 1. Idempotency check ──────────────────────────────────────────────────
      const { rows: existing } = await db.query(
        `SELECT id FROM orders WHERE org_id = $1 AND idempotency_key = $2`,
        [targetOrgId, dto.idempotency_key],
      );
      if (existing[0]) return this.getOrderInTx(targetOrgId, existing[0]!['id'] as string, db);

      // ── 2. Verify session is open ─────────────────────────────────────────────
      const { rows: sessionRows } = await db.query<{
        id: string;
        table_id: string;
        outlet_id: string;
        status: string;
        customer_id: string | null;
        temp_customer_id?: string | null;
      }>(
        `SELECT id, table_id, outlet_id, status, customer_id, temp_customer_id FROM table_sessions
         WHERE id = $1 AND org_id = $2`,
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
        });
      }
      if (session.status !== 'OPEN') {
        throw domainError(ErrorCode.VALIDATION_ERROR, 'Session is not open.', 400);
      }

      // ── 3. Server-side pricing (AGENTS §2 rule 2) ─────────────────────────────
      const pricingInput = await this.buildPricingInput(targetOrgId, session.outlet_id, dto.items, db);
      const quote = this.computeQuoteOrThrow(pricingInput, dto.tip_paise ?? 0);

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

      // ── 4.5 Validate optional per-plate target_table_id within same outlet ────
      const requestedTargetTableIds = [
        ...new Set(
          dto.items
            .map((i) => i.target_table_id)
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
      const customerId = scope?.customerId ?? session.customer_id ?? null;
      const tempCustomerId = scope?.tempCustomerId ?? session.temp_customer_id ?? null;
      // Zero-Leak Payment Gate: online/customer orders start in AWAITING_PAYMENT
      const initialStatus = actorType === 'CUSTOMER' ? 'AWAITING_PAYMENT' : 'PENDING';
      const initialPaymentStatus = 'PENDING';
      const orderType = dto.order_type ?? 'DINE_IN';
      const scheduledFor = dto.scheduled_for ? new Date(dto.scheduled_for) : null;
      const guestCount = dto.guest_count ?? null;
      const reservationId = dto.reservation_id ?? null;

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

      // Diner identification logic (Section 1)
      let dinerId: string | null = null;
      let dinerLabel: string | null = null;

      if (customerId) {
        dinerId = customerId;
        const { rows: custRows } = await db.query<{ name: string | null }>(
          `SELECT name FROM customers WHERE id = $1 AND org_id = $2`,
          [customerId, targetOrgId],
        );
        const custName = custRows[0]?.name?.trim();
        dinerLabel = custName && custName.length > 0 ? custName : 'Member';
      } else {
        dinerId =
          dto.diner_id?.trim() ||
          tempCustomerId ||
          scope?.tempCustomerId ||
          session.temp_customer_id ||
          `guest-${targetOrgId.slice(0, 4)}-${session.id.slice(0, 8)}-${orderNumber}`;

        if (dto.diner_label?.trim()) {
          dinerLabel = dto.diner_label.trim();
        } else {
          const { rows: existingLabelRows } = await db.query<{ diner_label: string | null }>(
            `SELECT diner_label FROM orders
             WHERE session_id = $1 AND org_id = $2 AND diner_id = $3 AND diner_label IS NOT NULL
             ORDER BY created_at ASC LIMIT 1`,
            [session.id, targetOrgId, dinerId],
          );
          if (existingLabelRows[0]?.diner_label) {
            dinerLabel = existingLabelRows[0].diner_label;
          } else {
            const { rows: countRows } = await db.query<{ count: number }>(
              `SELECT COUNT(DISTINCT diner_id)::int AS count
               FROM orders
               WHERE session_id = $1 AND org_id = $2 AND diner_id IS NOT NULL AND diner_id != $3`,
              [session.id, targetOrgId, dinerId],
            );
            const count = Number(countRows[0]?.count ?? 0);
            dinerLabel = `Guest ${count + 1}`;
          }
        }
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

      const { rows: orderRows } =
        verifiedOrderProfileId !== null || savePreferencesToProfile
          ? await db.query<{ id: string }>(
              `INSERT INTO orders (org_id, outlet_id, table_id, session_id, customer_id, temp_customer_id, idempotency_key,
                                   status, payment_status, order_type, scheduled_for, guest_count, reservation_id,
                                   order_number, display_id, diner_id, diner_label, diner_profile_id, save_preferences_to_profile,
                                   subtotal_paise, tax_paise, discount_paise, total_paise, notes)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, 0, $22, $23)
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
                quote.subtotal_paise, quote.tax_paise,
                quote.total_paise,
                dto.notes ?? null,
              ],
            )
          : await db.query<{ id: string }>(
              `INSERT INTO orders (org_id, outlet_id, table_id, session_id, customer_id, temp_customer_id, idempotency_key,
                                   status, payment_status, order_type, scheduled_for, guest_count, reservation_id,
                                   order_number, display_id, diner_id, diner_label,
                                   subtotal_paise, tax_paise, discount_paise, total_paise, notes)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 0, $20, $21)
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
                quote.subtotal_paise, quote.tax_paise,
                quote.total_paise,
                dto.notes ?? null,
              ],
            );
      const orderId = orderRows[0]!.id;

      if (quote.lines.length > 0) {
        const menuItemIds = quote.lines.map((l) => l.menu_item_id);
        const { rows: menuRows } = await db.query<{
          id: string;
          course_sequence: number;
          prep_time_minutes: number;
        }>(
          `SELECT id, course_sequence, prep_time_minutes FROM menu_items WHERE id = ANY($1)`,
          [menuItemIds],
        );
        const menuMap = new Map((menuRows ?? []).map((m) => [m.id, m]));

        const needsExtendedItemColumns = quote.lines.some(
          (_, idx) =>
            verifiedLineProfileIds[idx] !== null ||
            Boolean(pricingInput[idx]?.normalized_combo_selections) ||
            Boolean(pricingInput[idx]?.is_combo_item),
        );

        const valuePlaceholders: string[] = [];
        const itemParams: unknown[] = [];
        for (let idx = 0; idx < quote.lines.length; idx++) {
          const line = quote.lines[idx]!;
          const builtLine = pricingInput[idx];
          const targetTableId = dto.items[idx]?.target_table_id ?? session.table_id;
          const menuMeta = menuMap.get(line.menu_item_id);
          const courseSeq = menuMeta?.course_sequence ?? 2;
          const prepMins = menuMeta?.prep_time_minutes ?? 15;
          const lineDinerId = dto.items[idx]?.diner_id ?? dinerId;
          const lineDinerLabel = dto.items[idx]?.diner_label ?? dinerLabel;
          const lineNotes = line.notes ?? dto.items[idx]?.notes ?? null;
          const offset = itemParams.length;
          if (needsExtendedItemColumns) {
            valuePlaceholders.push(
              `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, 'ACTIVE', $${offset + 13}, $${offset + 14}, $${offset + 15}, $${offset + 16}::jsonb, $${offset + 17}, $${offset + 18})`,
            );
            itemParams.push(
              targetOrgId,
              orderId,
              line.menu_item_id,
              line.name_snapshot,
              line.unit_price_paise,
              line.quantity,
              line.line_total_paise,
              JSON.stringify(line.modifiers),
              lineNotes,
              targetTableId,
              courseSeq,
              prepMins,
              lineDinerId,
              lineDinerLabel,
              verifiedLineProfileIds[idx] ?? null,
              builtLine?.normalized_combo_selections
                ? JSON.stringify(builtLine.normalized_combo_selections)
                : null,
              Boolean(builtLine?.is_combo_item),
              builtLine?.combo_name ?? null,
            );
          } else {
            valuePlaceholders.push(
              `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, 'ACTIVE', $${offset + 13}, $${offset + 14})`,
            );
            itemParams.push(
              targetOrgId,
              orderId,
              line.menu_item_id,
              line.name_snapshot,
              line.unit_price_paise,
              line.quantity,
              line.line_total_paise,
              JSON.stringify(line.modifiers),
              lineNotes,
              targetTableId,
              courseSeq,
              prepMins,
              lineDinerId,
              lineDinerLabel,
            );
          }
        }

        await db.query(
          needsExtendedItemColumns
            ? `INSERT INTO order_items (org_id, order_id, menu_item_id, name_snapshot,
                                      unit_price_paise, quantity, line_total_paise, modifiers, notes, target_table_id,
                                      course_sequence, prep_time_minutes, hold_status, diner_id, diner_label,
                                      diner_profile_id, combo_selections, is_combo_item, combo_name)
               VALUES ${valuePlaceholders.join(', ')}`
            : `INSERT INTO order_items (org_id, order_id, menu_item_id, name_snapshot,
                                      unit_price_paise, quantity, line_total_paise, modifiers, notes, target_table_id,
                                      course_sequence, prep_time_minutes, hold_status, diner_id, diner_label)
               VALUES ${valuePlaceholders.join(', ')}`,
          itemParams,
        );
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

      return this.getOrderInTx(targetOrgId, orderId, db);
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
         FROM orders WHERE id = $1 AND org_id = $2`,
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
      }>(
        `SELECT id, order_id, menu_item_id, name_snapshot, unit_price_paise,
                quantity, line_total_paise, modifiers, notes, status, target_table_id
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
      } else {
        await db.query(
          `UPDATE order_items SET target_table_id = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
          [destTable.id, itemId, targetOrgId],
        );
      }

      const activeTempCustomerId = order.temp_customer_id || sessionTempCustomerId || scope.tempCustomerId || null;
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
        display_id?: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(
        `SELECT id, outlet_id, table_id, session_id, customer_id, temp_customer_id, status, payment_status, payment_method, display_id, diner_id, diner_label
         FROM orders WHERE id = $1 AND org_id = $2`,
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

      // Zero-Leak Payment Gate: verify order is paid
      const isPaid = order.payment_status === 'PAID' || order.payment_method === 'CASH_APPROVED';
      if (!isPaid) {
        throw domainError(ErrorCode.CONFLICT, 'Cannot prepare an unpaid order', 409);
      }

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
         SET notes = $1, status = $2, hold_status = 'RELEASED', target_fire_at = now(), updated_at = now()
         WHERE id = $3 AND org_id = $4`,
        [updatedNotes, nextItemStatus, itemId, targetOrgId],
      );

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
        display_id?: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(
        `SELECT id, outlet_id, table_id, session_id, customer_id, temp_customer_id, status, payment_status, payment_method, display_id, diner_id, diner_label
         FROM orders WHERE id = $1 AND org_id = $2`,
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

      const isPaid = order.payment_status === 'PAID' || order.payment_method === 'CASH_APPROVED';
      if (!isPaid) {
        throw domainError(ErrorCode.CONFLICT, 'Cannot prepare an unpaid order', 409);
      }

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
           SET notes = $1, status = $2, hold_status = 'RELEASED', target_fire_at = now(), updated_at = now()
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
        display_id?: string;
        diner_id?: string | null;
        diner_label?: string | null;
      }>(
        `SELECT id, outlet_id, table_id, status, payment_status, payment_method, display_id, diner_id, diner_label
         FROM orders WHERE id = $1 AND org_id = $2`,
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

      // Zero-Leak Payment Gate: verify order is paid
      const isPaid = order.payment_status === 'PAID' || order.payment_method === 'CASH_APPROVED';
      if (!isPaid) {
        throw domainError(ErrorCode.CONFLICT, 'Cannot prepare an unpaid order', 409);
      }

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
           SET notes = $1, status = $2, hold_status = 'RELEASED', target_fire_at = now(), updated_at = now()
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
  ) {
    const targetOrgId = await this.resolveOrderOrgId(orgId, orderId);

    return withTenantContextRaw(targetOrgId, async (db) => {
      const { rows } = await db.query<{
        status: OrderStatus;
        payment_status?: string;
        payment_method?: string;
        outlet_id?: string;
      }>(
        `SELECT status, payment_status, payment_method, outlet_id FROM orders WHERE id = $1 AND org_id = $2`,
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

      // Zero-Leak Payment Gate: Cannot prepare an unpaid order
      if (['PREPARING', 'READY', 'SERVED'].includes(dto.status)) {
        const isPaid = order.payment_status === 'PAID' || order.payment_method === 'CASH_APPROVED';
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
         VALUES ($1, 'order', $2, 'STATUS_CHANGED', $3)`,
        [targetOrgId, orderId, JSON.stringify({ from: order.status, to: dto.status, outlet_id: order.outlet_id ?? null })],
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
        payment_status?: string;
        payment_method?: string;
      }>(
        `SELECT oi.status, oi.order_id, o.payment_status, o.payment_method
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id AND o.org_id = oi.org_id
         WHERE oi.id = $1 AND oi.org_id = $2`,
        [itemId, targetOrgId],
      );
      const item = rows[0];
      if (!item || item.order_id !== orderId) {
        throw domainError(ErrorCode.NOT_FOUND, 'Order item not found.', 404);
      }

      // Zero-Leak Payment Gate: Cannot prepare an unpaid order item
      if (['PREPARING', 'READY', 'SERVED'].includes(dto.status)) {
        const isPaid = item.payment_status === 'PAID' || item.payment_method === 'CASH_APPROVED';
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
          `UPDATE order_items SET status = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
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
             VALUES ($1, 'order', $2, 'STATUS_CHANGED', $3)`,
            [targetOrgId, orderId, JSON.stringify({ from: cur, to: derivedStatus })],
          );
        }
      }

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'ITEM_STATUS_CHANGED', 'STAFF', $3, $4)`,
        [targetOrgId, orderId, validActorUuid,
         JSON.stringify({ item_id: itemId, from: item.status, to: dto.status })],
      );
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order', $2, 'ITEM_STATUS_CHANGED', $3)`,
        [targetOrgId, orderId, JSON.stringify({ item_id: itemId, from: item.status, to: dto.status })],
      );

      return this.getOrderInTx(targetOrgId, orderId, db);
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

  private computeQuoteOrThrow(lines: PriceLineInput[], tipPaise: number) {
    try {
      return computeQuote({
        lines,
        taxConfig: DEFAULT_GST_CONFIG,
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
    const { rows: menuItems } = await db.query<{
      id: string; name: string; price_paise: number; is_available: boolean;
      is_active?: boolean; outlet_id?: string | null;
      allow_half_portion?: boolean; half_price_paise?: number | null;
      is_combo?: boolean; combo_discount_bps?: number | null;
    }>(
      `SELECT id, name, price_paise, is_available, is_active, outlet_id, allow_half_portion, half_price_paise,
              is_combo, combo_discount_bps
       FROM menu_items WHERE id = ANY($1) AND org_id = $2`,
      [itemIds, orgId],
    );
    const menuItemMap = new Map(menuItems.map((m) => [m.id, m]));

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

    // Load combo components only if any ordered line is a combo with selections
    const comboItemIdsWithSelections = [
      ...new Set(
        items
          .filter((it) => (it.combo_selections ?? it.comboSelections)?.length)
          .map((it) => it.menu_item_id),
      ),
    ];

    const comboComponentsByComboId = new Map<string, ComboComponentConfigInput[]>();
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
                ci.half_price_paise AS comp_half_price_paise
         FROM menu_combo_components mcc
         JOIN menu_items ci ON ci.id = mcc.component_item_id AND ci.org_id = mcc.org_id
         WHERE mcc.org_id = $1 AND mcc.combo_item_id = ANY($2)
         ORDER BY mcc.sort_order ASC, ci.name ASC`,
        [orgId, comboItemIdsWithSelections],
      );

      for (const r of compRows) {
        if (r.comp_is_active === false || !r.comp_is_available) {
          throw domainError(
            ErrorCode.ITEM_UNAVAILABLE,
            `Combo component '${r.comp_name}' is currently unavailable.`,
            400,
          );
        }
        if (r.comp_outlet_id && r.comp_outlet_id !== outletId) {
          throw domainError(
            ErrorCode.ITEM_UNAVAILABLE,
            `Combo component '${r.comp_name}' is not available at this outlet.`,
            400,
          );
        }
        comboComponentItemIds.add(r.component_item_id);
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

    const resolveItemModifiers = (targetItemId: string, targetItemName: string, modIds: string[]) => {
      return modIds.map((modifierId) => {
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
        return {
          modifier_id: modifierId,
          name: mod.name,
          price_paise: mod.price_paise,
        };
      });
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
      if (rawComboSels && rawComboSels.length > 0) {
        const compConfigs = comboComponentsByComboId.get(line.menu_item_id) ?? [];
        if (compConfigs.length === 0) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Combo '${mi.name}' has no configured components in the database.`,
            400,
          );
        }
        const compConfigMap = new Map(compConfigs.map((c) => [c.component_item_id, c]));

        const normalizedSelections: ComboComponentSelectionInput[] = rawComboSels.map((sel) => {
          const cfg = compConfigMap.get(sel.component_item_id);
          if (!cfg) {
            throw domainError(
              ErrorCode.VALIDATION_ERROR,
              `Component ${sel.component_item_id} does not belong to combo '${mi.name}'.`,
              400,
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
              }));

          const plates = rawPlates.map((p) => ({
            portion: p.portion ?? ('FULL' as const),
            modifiers: resolveItemModifiers(cfg.component_item_id, cfg.name, p.modifier_ids ?? []),
            notes: p.notes ?? null,
            diner_profile_id: p.diner_profile_id ?? null,
            diner_label: p.diner_label ?? null,
          }));

          return {
            component_item_id: sel.component_item_id,
            quantity: sel.quantity,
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
          is_combo_item: true,
          combo_name: mi.name,
          normalized_combo_selections: storedSelections,
          combo_fingerprint_parts: comboFingerprintParts,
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
        is_combo_item: Boolean(mi.is_combo),
        combo_name: mi.is_combo ? mi.name : null,
      };
    });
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
      itemCopy['targetFireAt'] = itemCopy['target_fire_at'] ? new Date(itemCopy['target_fire_at'] as string).toISOString() : null;
      return itemCopy;
    });
    return { ...order, items: mappedItems };
  }
}
