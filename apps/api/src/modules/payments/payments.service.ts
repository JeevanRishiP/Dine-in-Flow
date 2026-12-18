/**
 * PaymentsService — core payment business logic.
 *
 * Provider routing (user spec):
 *   UPI / UPI_INTENT → PhonePe
 *   CARD / NETBANKING / WALLET → Razorpay
 *   CASH / DIRECT_UPI_STAFF / PAY_AT_COUNTER → staff-confirmed (no gateway)
 *
 * Security invariants (AGENTS §2):
 *  Rule 1:  All amounts integer paise — never float.
 *  Rule 2:  Amount re-derived from order at payment creation — never trusted from client.
 *  Rule 6:  payment row + order_events in same DB TX.
 *  Rule 8:  Idempotency enforced at DB level (UNIQUE org_id + idempotency_key).
 *  Rule 9:  Webhook: verify signature on raw body → insert webhook_inbox (UNIQUE) →
 *           process async idempotently. Never trust redirect for payment success.
 *
 * NEEDS_HUMAN_REVIEW: amount mismatch handling, refund amount checks, PRICE_CHANGED
 * Reference: ARCH §11
 */

import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { withTenantContextRaw, getPool } from '../../db/client.js';
import { getRedis } from '../../common/redis/redis.client.js';
import { domainError } from '../../common/errors/domain-error.js';
import { assertStaffOutletAccess } from '../../common/utils/outlet-scope.utils.js';
import {
  BillingMode,
  BillSplitStatus,
  BillSplitStrategy,
  ErrorCode,
  PaymentStatus,
  PaymentTenderMethod,
  TableSharingMode,
} from '@dineflow/contracts';
import { PhonePeAdapter } from './phonepe.adapter.js';
import { RazorpayAdapter } from './razorpay.adapter.js';
import type { PaymentProvider, PaymentMethod, TenantPaymentCredentials } from './payment-provider.interface.js';
import type {
  CreateBillSplitsDto,
  CreatePaymentDto,
  MergeBillsDto,
  SettleMultiTenderDto,
  UpiQrQueryDto,
} from './payments.dto.js';
import {
  assertCustomerAccessScope,
  type CustomerAccessScope,
} from '../../common/utils/ownership.utils.js';
import { KitchenSchedulerService } from '../orders/kitchen-scheduler.service.js';
import { syncOrderPreferencesToDinerProfileInTx } from '../orders/profile-preferences.helper.js';
import { isCustomerPayAtCounterEnabled } from '../../config/config.js';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly kitchenScheduler: KitchenSchedulerService = new KitchenSchedulerService();

  // ─── Provider routing ──────────────────────────────────────────────────────
  private resolveProvider(method: PaymentMethod): PaymentProvider {
    switch (method) {
      case 'UPI':
      case 'UPI_INTENT':
        return PhonePeAdapter;
      case 'CARD':
      case 'NETBANKING':
      case 'WALLET':
        return RazorpayAdapter;
      default:
        // CASH, DIRECT_UPI_STAFF, PAY_AT_COUNTER handled without a gateway
        throw domainError(ErrorCode.VALIDATION_ERROR, `Method '${method}' does not use an online gateway.`, 400);
    }
  }

  // ─── Create Payment ────────────────────────────────────────────────────────

  private extractSettledOrderIds(rawResponse: unknown, fallbackOrderId: string): string[] {
    if (rawResponse && typeof rawResponse === 'object' && !Array.isArray(rawResponse)) {
      const ids = (rawResponse as Record<string, unknown>)['settled_order_ids'];
      if (Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === 'string')) {
        return ids as string[];
      }
    }
    return [fallbackOrderId];
  }

  private mergeSettledOrderIds(
    existingRawResponse: unknown,
    incomingRaw: unknown,
    fallbackOrderId: string,
  ): Record<string, unknown> {
    const incomingObj: Record<string, unknown> =
      incomingRaw && typeof incomingRaw === 'object' && !Array.isArray(incomingRaw)
        ? { ...(incomingRaw as Record<string, unknown>) }
        : { raw: incomingRaw };
    if (
      existingRawResponse &&
      typeof existingRawResponse === 'object' &&
      !Array.isArray(existingRawResponse) &&
      Array.isArray((existingRawResponse as Record<string, unknown>)['settled_order_ids'])
    ) {
      incomingObj['settled_order_ids'] = this.extractSettledOrderIds(
        existingRawResponse,
        fallbackOrderId,
      );
    }
    return incomingObj;
  }

  async createPayment(
    orgId: string,
    dto: CreatePaymentDto,
    actorId: string,
    actorType: 'STAFF' | 'CUSTOMER',
    scope?: CustomerAccessScope,
    staffOutletId?: string,
  ) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    if (
      actorType === 'CUSTOMER' &&
      !isCustomerPayAtCounterEnabled() &&
      ['CASH', 'DIRECT_UPI_STAFF', 'PAY_AT_COUNTER'].includes(dto.method)
    ) {
      throw domainError(
        ErrorCode.FORBIDDEN,
        'Pay Cash at Counter / Pay Later is coming soon. Please pay online via UPI.',
        403,
      );
    }
    const targetOrgId = orgId;

    return withTenantContextRaw(targetOrgId, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `${targetOrgId}:${dto.idempotency_key}`,
      ]);

      // 1. Idempotency check
      const { rows: existing } = await db.query(
        `SELECT id, status, raw_response FROM payments WHERE org_id = $1 AND idempotency_key = $2`,
        [targetOrgId, dto.idempotency_key],
      );
      if (existing[0]) {
        if (actorType === 'CUSTOMER') {
          if (dto.order_id) {
            const { rows: ordRows } = await db.query<{
              session_id: string;
              customer_id: string | null;
              session_customer_id: string | null;
              temp_customer_id?: string | null;
              session_temp_customer_id?: string | null;
              table_sharing_mode?: string | null;
            }>(
              `SELECT o.session_id, o.customer_id, ts.customer_id AS session_customer_id,
                      o.temp_customer_id, ts.temp_customer_id AS session_temp_customer_id,
                      ou.table_sharing_mode
               FROM orders o
               LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
               LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
               WHERE o.id = $1 AND o.org_id = $2`,
              [dto.order_id, targetOrgId],
            );
            if (!ordRows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
            assertCustomerAccessScope(scope ?? {}, ordRows[0]);
          } else if (dto.session_id) {
            const { rows: sessRows } = await db.query<{
              id: string;
              customer_id: string | null;
              temp_customer_id: string | null;
              table_sharing_mode?: string | null;
            }>(
              `SELECT ts.id, ts.customer_id, ts.temp_customer_id, ou.table_sharing_mode
               FROM table_sessions ts
               LEFT JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
               WHERE ts.id = $1 AND ts.org_id = $2`,
              [dto.session_id, targetOrgId],
            );
            if (!sessRows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Session not found.', 404);
            assertCustomerAccessScope(scope ?? {}, {
              session_id: sessRows[0].id,
              session_customer_id: sessRows[0].customer_id,
              session_temp_customer_id: sessRows[0].temp_customer_id,
              table_sharing_mode: sessRows[0].table_sharing_mode,
              is_session_check: true,
            });
          }
        }
        return existing[0];
      }

      // 2. Load and validate order (or consolidated PAY_AT_END session bill)
      let primaryOrderId = dto.order_id ?? '';
      let amountPaise = 0;
      let settledOrderIds: string[] = [];

      if (dto.order_id) {
        const { rows: orderRows } = await db.query<{
          id: string;
          outlet_id?: string | null;
          total_paise: number | string;
          status: string;
          payment_status?: string | null;
          payment_method?: string | null;
          session_id: string;
          customer_id: string | null;
          session_customer_id: string | null;
          temp_customer_id?: string | null;
          session_temp_customer_id?: string | null;
          table_sharing_mode?: string | null;
          paid_tender_paise?: string | number | null;
          has_open_splits?: boolean | null;
        }>(
          `SELECT o.id, o.total_paise, o.outlet_id, o.status, o.payment_status, o.payment_method,
                  o.session_id, o.customer_id, ts.customer_id AS session_customer_id,
                  o.temp_customer_id, ts.temp_customer_id AS session_temp_customer_id,
                  ou.table_sharing_mode,
                  (SELECT COALESCE(SUM(pt.amount_paise), 0)::bigint FROM payment_tenders pt WHERE pt.org_id = o.org_id AND pt.order_id = o.id) AS paid_tender_paise,
                  EXISTS (SELECT 1 FROM bill_splits bs WHERE bs.org_id = o.org_id AND bs.table_session_id = o.session_id AND bs.status = 'OPEN') AS has_open_splits
           FROM orders o
           LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
           LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
           WHERE o.id = $1 AND o.org_id = $2
           FOR UPDATE OF o`,
          [dto.order_id, targetOrgId],
        );
        const order = orderRows[0];
        if (!order) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
        if (actorType === 'STAFF' && staffOutletId) {
          assertStaffOutletAccess(staffOutletId, order.outlet_id);
        }
        if (actorType === 'CUSTOMER') {
          assertCustomerAccessScope(scope ?? {}, order);
        }
        if (['CANCELLED', 'BILLED', 'COMPLETED'].includes(order.status)) {
          throw domainError(ErrorCode.VALIDATION_ERROR, `Cannot pay a ${order.status} order.`, 400);
        }
        if (order.payment_status === 'PAID' || order.payment_method === 'CASH_APPROVED') {
          throw domainError(ErrorCode.CONFLICT, 'Order has already been paid.', 409);
        }
        if (order.has_open_splits) {
          throw domainError(
            ErrorCode.CONFLICT,
            'Session has active split bills. Pay or cancel the active splits before full order settlement.',
            409,
          );
        }

        // 3. Use server-derived remaining amount — NEVER client-sent amount (coerce pg bigint string safely)
        const priorTenderPaise = Number(order.paid_tender_paise ?? 0);
        amountPaise = Math.max(0, Number(order.total_paise) - priorTenderPaise);
        primaryOrderId = order.id;
        settledOrderIds = [order.id];
      } else if (dto.session_id) {
        const { rows: openOrders } = await db.query<{
          id: string;
          outlet_id?: string | null;
          total_paise: string | number;
          status: string;
          session_id: string;
          customer_id: string | null;
          session_customer_id: string | null;
          temp_customer_id: string | null;
          session_temp_customer_id: string | null;
          billing_mode: string | null;
          table_sharing_mode?: string | null;
          has_open_splits?: boolean | null;
          session_tender_paid_paise?: string | number | null;
        }>(
          `SELECT o.id, o.total_paise, o.outlet_id, o.status, o.session_id, o.customer_id,
                  ts.customer_id AS session_customer_id,
                  o.temp_customer_id, ts.temp_customer_id AS session_temp_customer_id,
                  ou.billing_mode, ou.table_sharing_mode,
                  EXISTS (SELECT 1 FROM bill_splits bs WHERE bs.org_id = o.org_id AND bs.table_session_id = o.session_id AND bs.status = 'OPEN') AS has_open_splits,
                  (SELECT COALESCE(SUM(pt.amount_paise), 0)::bigint FROM payment_tenders pt WHERE pt.org_id = o.org_id AND pt.table_session_id = o.session_id) AS session_tender_paid_paise
           FROM orders o
           JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
           LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
           WHERE o.session_id = $1
             AND o.org_id = $2
             AND o.payment_status = 'POSTPAID_OPEN'
             AND o.order_type = 'DINE_IN'
             AND o.status NOT IN ('CANCELLED', 'BILLED', 'AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')
           ORDER BY o.id ASC
           FOR UPDATE OF o`,
          [dto.session_id, targetOrgId],
        );
        if (openOrders.length === 0) {
          throw domainError(
            ErrorCode.CONFLICT,
            'No open postpaid orders found for this table session.',
            409,
          );
        }
        const leadOrder = openOrders[0]!;
        if (actorType === 'STAFF' && staffOutletId) {
          assertStaffOutletAccess(staffOutletId, leadOrder.outlet_id);
        }
        if (actorType === 'CUSTOMER') {
          assertCustomerAccessScope(scope ?? {}, { ...leadOrder, is_session_check: true });
        }
        if (leadOrder.billing_mode !== BillingMode.PAY_AT_END) {
          throw domainError(
            ErrorCode.CONFLICT,
            'Consolidated session settlement is only available for PAY_AT_END outlets.',
            409,
          );
        }
        if (leadOrder.has_open_splits) {
          throw domainError(
            ErrorCode.CONFLICT,
            'Session has active split bills. Settle or cancel active splits instead of paying the full session.',
            409,
          );
        }

        let payableOrders = openOrders;
        if (actorType === 'CUSTOMER' && leadOrder.table_sharing_mode === TableSharingMode.SHARED_COMMUNAL) {
          payableOrders = openOrders.filter(
            (o) =>
              (scope?.customerId && o.customer_id === scope.customerId) ||
              (scope?.tempCustomerId && o.temp_customer_id === scope.tempCustomerId),
          );
          if (payableOrders.length === 0) {
            throw domainError(
              ErrorCode.FORBIDDEN,
              'You do not have any unpaid orders on this communal table.',
              403,
            );
          }
        }

        primaryOrderId = payableOrders[0]!.id;
        settledOrderIds = payableOrders.map((o) => o.id);
        const rawSum = payableOrders.reduce((acc, o) => acc + Number(o.total_paise), 0);
        const sessionTenderPaid =
          actorType === 'CUSTOMER' && leadOrder.table_sharing_mode === TableSharingMode.SHARED_COMMUNAL
            ? 0
            : Number(leadOrder.session_tender_paid_paise ?? 0);
        amountPaise = Math.max(0, rawSum - sessionTenderPaid);
      }

      if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
        throw domainError(ErrorCode.VALIDATION_ERROR, 'Invalid order amount for payment.', 400);
      }

      // 4. Counter / cash modes: only STAFF can mark PAID & CONFIRMED;
      //    CUSTOMER self-serve counter payment requests are disabled unless
      //    CUSTOMER_PAY_AT_COUNTER_ENABLED='true' (prepaid-only rollout).
      if (['CASH', 'DIRECT_UPI_STAFF', 'PAY_AT_COUNTER'].includes(dto.method)) {
        if (actorType === 'STAFF') {
          return this.recordStaffConfirmedPayment(
            targetOrgId,
            primaryOrderId,
            amountPaise,
            dto,
            actorId,
            actorType,
            db,
            settledOrderIds,
          );
        }
        if (!isCustomerPayAtCounterEnabled()) {
          throw domainError(
            ErrorCode.FORBIDDEN,
            'Pay Cash at Counter / Pay Later is coming soon. Please pay online via UPI.',
            403,
          );
        }
        return this.recordCustomerCounterRequest(targetOrgId, primaryOrderId, amountPaise, dto, actorId, db);
      }

      // 5. Gateway payment
      const provider = this.resolveProvider(dto.method as PaymentMethod);
      const tenantCredentials = await this.getTenantPaymentCredentials(targetOrgId, db);
      const result = await provider.createPayment({
        orderId:        primaryOrderId,
        idempotencyKey: dto.idempotency_key,
        amountPaise,
        currency:       'INR',
        method:         dto.method as PaymentMethod,
        returnUrl:      dto.return_url ?? ``,
        customerPhone:  dto.customer_phone,
        customerName:   dto.customer_name,
        tenantCredentials,
      });

      const persistedRawResponse =
        settledOrderIds.length > 1
          ? { ...(result.checkoutPayload as Record<string, unknown>), settled_order_ids: settledOrderIds }
          : result.checkoutPayload;

      // 6. Persist payment row idempotently + audit event (same TX — AGENTS §2 rule 6)
      let payRows: Array<{ id: string }> = [];
      try {
        const ins = await db.query<{ id: string }>(
          `INSERT INTO payments (org_id, order_id, idempotency_key, provider, provider_order_id,
                                 method, amount_paise, currency, status, raw_response)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'INR', 'CREATED', $8)
           ON CONFLICT (org_id, idempotency_key) DO NOTHING
           RETURNING id`,
          [
            targetOrgId, primaryOrderId, dto.idempotency_key, provider.name,
            result.providerOrderId, dto.method, amountPaise,
            JSON.stringify(persistedRawResponse),
          ],
        );
        payRows = ins.rows ?? [];
      } catch (err) {
        if ((err as { code?: string })?.code !== '23505') {
          throw err;
        }
      }
      if (!payRows[0]) {
        const { rows: replayRows } = await db.query(
          `SELECT id, status, raw_response FROM payments WHERE org_id = $1 AND idempotency_key = $2`,
          [targetOrgId, dto.idempotency_key],
        );
        if (replayRows[0]) {
          return replayRows[0];
        }
      }
      const paymentId = payRows[0]!.id;

      const validActorUuid =
        actorId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId)
          ? actorId
          : null;

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'PAYMENT_CREATED', $3, $4, $5)`,
        [targetOrgId, primaryOrderId, actorType, validActorUuid,
         JSON.stringify({ payment_id: paymentId, method: dto.method, amount_paise: amountPaise, order_ids: settledOrderIds })],
      );

      this.logger.log(`Payment created: id=${paymentId} provider=${provider.name} method=${dto.method}`);
      return { id: paymentId, orderIds: settledOrderIds, ...result };
    });
  }

  // ─── Mark Paid (staff-confirmed: CASH / DIRECT_UPI_STAFF / PAY_AT_COUNTER) ─

  private async recordStaffConfirmedPayment(
    orgId: string,
    orderId: string,
    amountPaise: number,
    dto: CreatePaymentDto,
    actorId: string,
    actorType: 'STAFF' | 'CUSTOMER',
    db: PoolClient,
    settledOrderIds?: string[],
  ) {
    if (
      actorType !== 'STAFF' ||
      !actorId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId)
    ) {
      throw domainError(
        ErrorCode.FORBIDDEN,
        'Authenticated staff session required for cash payment approval.',
        403,
      );
    }

    const { rows: ordRows } = await db.query<{
      outlet_id: string;
      payment_status?: string | null;
      customer_id?: string | null;
      diner_profile_id?: string | null;
      save_preferences_to_profile?: boolean | null;
    }>(
      `SELECT outlet_id, payment_status, customer_id, diner_profile_id, save_preferences_to_profile FROM orders WHERE id = $1 AND org_id = $2`,
      [orderId, orgId],
    );
    const outletId = ordRows[0]?.outlet_id;
    const wasPostpaid = ordRows[0]?.payment_status === 'POSTPAID_OPEN';
    const targetOrderIds = settledOrderIds && settledOrderIds.length > 0 ? settledOrderIds : [orderId];

    const paymentMethodRecord = dto.method === 'CASH' ? 'CASH' : dto.method;
    const isDirectUpi = dto.method === 'DIRECT_UPI_STAFF';
    const isCash = dto.method === 'CASH';
    const orderPaymentMethod = isCash
      ? 'CASH_APPROVED'
      : isDirectUpi
        ? 'COUNTER_UPI_APPROVED'
        : 'PAY_AT_COUNTER';
    const auditAction = isCash
      ? 'CASH_PAYMENT_APPROVED'
      : isDirectUpi
        ? 'COUNTER_UPI_PAYMENT_APPROVED'
        : 'COUNTER_PAYMENT_APPROVED';

    const rawPayload = targetOrderIds.length > 1 ? { settled_order_ids: targetOrderIds } : {};
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO payments (org_id, order_id, idempotency_key, provider, method,
                             amount_paise, currency, status, settled_at, raw_response)
       VALUES ($1, $2, $3, 'staff', $4, $5, 'INR', 'PAID', now(), $6)
       ON CONFLICT (org_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [orgId, orderId, dto.idempotency_key, paymentMethodRecord, amountPaise, JSON.stringify(rawPayload)],
    );
    if (!rows[0]) {
      const { rows: existingRow } = await db.query<{ id: string; status: string; method: string }>(
        `SELECT id, status, method FROM payments WHERE org_id = $1 AND idempotency_key = $2`,
        [orgId, dto.idempotency_key],
      );
      if (existingRow[0]) {
        return {
          id: existingRow[0].id,
          status: existingRow[0].status,
          method: existingRow[0].method === 'CASH' ? 'CASH_APPROVED' : orderPaymentMethod,
        };
      }
    }
    const paymentId = rows[0]!.id;

    if (targetOrderIds.length > 1) {
      await db.query(
        `UPDATE orders
         SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
             payment_status = 'PAID',
             paid_at = now(),
             payment_method = $3,
             updated_at = now()
         WHERE id = ANY($1::uuid[]) AND org_id = $2`,
        [targetOrderIds, orgId, orderPaymentMethod],
      );
    } else {
      await db.query(
        `UPDATE orders
         SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
             payment_status = 'PAID',
             paid_at = now(),
             payment_method = $3,
             updated_at = now()
         WHERE id = $1 AND org_id = $2`,
        [orderId, orgId, orderPaymentMethod],
      );
    }

    // ── Append-only counter approval audit trail (AGENTS §2 rule 6) ─────────
    const auditLogSql = isCash
      ? `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'CASH_PAYMENT_APPROVED', 'order', $3, $4)`
      : isDirectUpi
        ? `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'COUNTER_UPI_PAYMENT_APPROVED', 'order', $3, $4)`
        : `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
           VALUES ($1, $2, 'staff', 'COUNTER_PAYMENT_APPROVED', 'order', $3, $4)`;
    await db.query(auditLogSql, [
      orgId,
      actorId,
      orderId,
      JSON.stringify({
        notes: dto.notes ?? null,
        amount_paise: amountPaise,
        method: dto.method,
        outlet_id: outletId ?? null,
        order_id: orderId,
        order_ids: targetOrderIds,
        staff_id: actorId,
        payment_id: paymentId,
      }),
    ]);

    if (!wasPostpaid) {
      await this.kitchenScheduler.scheduleOrderItemsInTx(db, orgId, orderId);
    } else {
      await this.markPostpaidTableDirtyIfSettledInTx(db, orgId, orderId);
    }

    await db.query(
      `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
       VALUES ($1, $2, 'PAYMENT_CONFIRMED_STAFF', $3, $4, $5)`,
      [
        orgId,
        orderId,
        actorType,
        actorId,
        JSON.stringify({ payment_id: paymentId, method: orderPaymentMethod, amount_paise: amountPaise, notes: dto.notes ?? null }),
      ],
    );

    // Emit outbox event to notify KDS only after transaction commits
    await db.query(
      `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
       VALUES ($1, 'order', $2, 'ORDER_PAID', $3)`,
      [
        orgId,
        orderId,
        JSON.stringify({
          payment_id: paymentId,
          method: orderPaymentMethod,
          amount_paise: amountPaise,
          ...(outletId ? { outlet_id: outletId, outletId } : {}),
        }),
      ],
    );

    // Gapless GST invoice generation across all settled orders
    await this.generateGstInvoiceInTx(db, orgId, orderId, paymentId, targetOrderIds);

    // Optionally merge preference selections into verified customer diner profile
    await syncOrderPreferencesToDinerProfileInTx(db, orgId, orderId, ordRows[0]);

    this.logger.log(`Staff-confirmed payment (${dto.method}): id=${paymentId} staff=${actorId}`);
    return { id: paymentId, status: 'PAID', method: orderPaymentMethod };
  }

  /**
   * Customer request to pay by cash / counter UPI: remains PENDING until cashier confirms.
   * NEVER sets status = 'PAID' or order.status = 'CONFIRMED'.
   */
  private async recordCustomerCounterRequest(
    orgId: string,
    orderId: string,
    amountPaise: number,
    dto: CreatePaymentDto,
    actorId: string,
    db: PoolClient,
  ) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO payments (org_id, order_id, idempotency_key, provider, method,
                             amount_paise, currency, status, settled_at, raw_response)
       VALUES ($1, $2, $3, $4, $5, $6, 'INR', 'PENDING', NULL, '{}')
       ON CONFLICT (org_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [orgId, orderId, dto.idempotency_key, 'counter_request', dto.method, amountPaise],
    );
    if (!rows[0]) {
      const { rows: replayRows } = await db.query<{ id: string; status: string; method: string }>(
        `SELECT id, status, method FROM payments WHERE org_id = $1 AND idempotency_key = $2`,
        [orgId, dto.idempotency_key],
      );
      if (replayRows[0]) {
        return { id: replayRows[0].id, status: replayRows[0].status, method: replayRows[0].method };
      }
    }
    const paymentId = rows[0]!.id;

    const validActorUuid =
      actorId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actorId)
        ? actorId
        : null;

    await db.query(
      `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
       VALUES ($1, $2, 'PAYMENT_COUNTER_REQUESTED', 'CUSTOMER', $3, $4)`,
      [
        orgId,
        orderId,
        validActorUuid,
        JSON.stringify({ payment_id: paymentId, method: dto.method, amount_paise: amountPaise }),
      ],
    );

    this.logger.log(`Customer counter payment requested: id=${paymentId} method=${dto.method}`);
    return { id: paymentId, status: 'PENDING', method: dto.method };
  }

  // ─── Tenant Credentials Helpers ───────────────────────────────────────────

  /**
   * Resolve custom tenant-scoped payment gateway credentials stored on the organization.
   * Falls back to undefined (which causes adapters to use environment defaults).
   */
  async getTenantPaymentCredentials(
    orgId: string,
    client?: PoolClient,
  ): Promise<TenantPaymentCredentials | undefined> {
    try {
      const readCreds = async (runner: PoolClient): Promise<TenantPaymentCredentials | undefined> => {
        const res = await runner.query<{ settings: Record<string, unknown> | null }>(
          `SELECT settings FROM organizations WHERE id = $1`,
          [orgId],
        );
        const rows = res?.rows ?? [];
        const settings = (rows[0]?.settings ?? {}) as Record<string, unknown>;
        const paymentCreds = (settings['payment_credentials'] ?? settings['phonepe']) as
          | Record<string, unknown>
          | undefined;
        if (paymentCreds && typeof paymentCreds === 'object') {
          const merchantId = typeof paymentCreds['merchantId'] === 'string' ? paymentCreds['merchantId'] : undefined;
          const saltKey = typeof paymentCreds['saltKey'] === 'string' ? paymentCreds['saltKey'] : undefined;
          const saltIndex = typeof paymentCreds['saltIndex'] === 'number' ? paymentCreds['saltIndex'] : undefined;
          if (merchantId || saltKey || saltIndex !== undefined) {
            return { merchantId, saltKey, saltIndex };
          }
        }
        return undefined;
      };

      if (client) {
        return await readCreds(client);
      }
      return await withTenantContextRaw(orgId, (tx) => readCreds(tx));
    } catch (err) {
      this.logger.debug(`Could not load tenant payment credentials for org=${orgId}:`, err);
    }
    return undefined;
  }

  private extractUnverifiedProviderOrderId(
    provider: 'phonepe' | 'razorpay',
    rawBody: Buffer,
  ): string | undefined {
    try {
      if (provider === 'phonepe') {
        const parsed = JSON.parse(rawBody.toString('utf8')) as { response?: unknown };
        if (typeof parsed?.response === 'string') {
          const decoded = JSON.parse(Buffer.from(parsed.response, 'base64').toString('utf8')) as {
            data?: { merchantTransactionId?: unknown };
          };
          if (typeof decoded?.data?.merchantTransactionId === 'string') {
            return decoded.data.merchantTransactionId;
          }
        }
      } else {
        const parsed = JSON.parse(rawBody.toString('utf8')) as {
          payload?: {
            payment?: { entity?: { order_id?: unknown } };
            order?: { entity?: { id?: unknown } };
          };
        };
        const orderId =
          parsed?.payload?.payment?.entity?.order_id ??
          parsed?.payload?.order?.entity?.id;
        if (typeof orderId === 'string') {
          return orderId;
        }
      }
    } catch {
      // Malformed JSON/base64 fails verification cleanly downstream
    }
    return undefined;
  }

  // ─── Handle Webhook ─────────────────────────────────────────────────────────
  // Raw body + provider name → resolve owning org → verify signature → webhook_inbox → process.
  // NEVER trust redirect for success (AGENTS §2 rule 9, ARCH §11).

  async handleWebhook(
    provider: 'phonepe' | 'razorpay',
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    orgIdHint?: string,
  ): Promise<{ received: boolean }> {
    const adapter = provider === 'phonepe' ? PhonePeAdapter : RazorpayAdapter;
    const pool = getPool();

    let verification: ReturnType<PaymentProvider['verifyWebhook']>;
    if (orgIdHint) {
      const hintedCreds = await this.getTenantPaymentCredentials(orgIdHint);
      verification = adapter.verifyWebhook(rawBody, headers, hintedCreds);
    } else {
      const unverifiedProviderOrderId = this.extractUnverifiedProviderOrderId(provider, rawBody);
      let targetOrgIds: string[] = [];
      if (unverifiedProviderOrderId) {
        try {
          const { rows: targetRows } = await pool.query<{ org_id: string }>(
            `SELECT org_id FROM resolve_webhook_target_org($1, $2)`,
            [provider, unverifiedProviderOrderId],
          );
          targetOrgIds = (targetRows ?? []).map((r) => r.org_id).filter(Boolean);
        } catch (err) {
          this.logger.debug(`Failed resolving webhook target org for providerOrderId=${unverifiedProviderOrderId}:`, err);
        }
      }

      if (targetOrgIds.length > 0) {
        // Strictly verify signature using ONLY the credentials of the org owning that provider_order_id.
        let bestAttempt: ReturnType<PaymentProvider['verifyWebhook']> | undefined;
        for (const targetOrgId of targetOrgIds) {
          const creds = await this.getTenantPaymentCredentials(targetOrgId);
          const attempt = adapter.verifyWebhook(rawBody, headers, creds);
          bestAttempt = attempt;
          if (attempt.valid) {
            break;
          }
        }
        verification = bestAttempt!;
      } else {
        verification = adapter.verifyWebhook(rawBody, headers, undefined);
      }
    }

    const { valid, eventId, event } = verification;

    const client = await pool.connect();
    try {
      // Insert into webhook_inbox — UNIQUE(provider, event_id) prevents duplicates
      const { rows } = await client.query<{ id: string; status: string }>(
        `INSERT INTO webhook_inbox (provider, event_id, signature_valid, raw_payload)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (provider, event_id) DO UPDATE SET signature_valid = EXCLUDED.signature_valid
         RETURNING id, status`,
        [provider, eventId || 'unknown_' + Date.now(), valid, JSON.stringify(event.raw ?? {})],
      );
      const inboxId = rows[0]!.id;
      const alreadyProcessed = rows[0]!.status === 'PROCESSED';

      if (!valid) {
        await client.query(
          `UPDATE webhook_inbox SET status = 'SKIPPED', processed_at = now() WHERE id = $1`,
          [inboxId],
        );
        this.logger.warn(`Webhook signature invalid: provider=${provider} eventId=${eventId}`);
        return { received: true }; // Always return 200 to prevent gateway retry storms
      }

      if (alreadyProcessed) {
        this.logger.debug(`Duplicate webhook ignored: provider=${provider} eventId=${eventId}`);
        return { received: true };
      }

      // Process: find the payment and update status inside locked transaction
      await this.processWebhookEvent(client, inboxId, provider, event);
      return { received: true };
    } finally {
      client.release();
    }
  }

  private async processWebhookEvent(
    inboxClient: PoolClient,
    inboxId: string,
    provider: string,
    event: ReturnType<PaymentProvider['verifyWebhook']>['event'],
  ) {
    // 1. Resolve payment across tenants via SECURITY DEFINER helper requiring verified inboxId
    const { rows } = await inboxClient.query<{
      id: string; org_id: string; order_id: string; amount_paise: string | number; status: string;
    }>(
      `SELECT id, org_id, order_id, amount_paise, status
       FROM resolve_payment_by_provider_order($1, $2, $3)`,
      [provider, event.providerOrderId, inboxId],
    );
    const payment = rows[0];

    if (!payment) {
      await inboxClient.query(
        `UPDATE webhook_inbox SET status = 'SKIPPED', processed_at = now() WHERE id = $1`,
        [inboxId],
      );
      this.logger.warn(`No payment found for providerOrderId=${event.providerOrderId}`);
      return;
    }

    // 2. Process payment/order state changes inside forced RLS tenant context
    await withTenantContextRaw(payment.org_id, async (db) => {
      // 2a. Acquire row lock on payment record to prevent race conditions from concurrent webhook retries
      const { rows: lockedRows } = await db.query<{
        id: string;
        org_id: string;
        order_id: string;
        amount_paise: string | number;
        status: string;
        provider_payment_id: string | null;
        raw_response?: unknown;
      }>(
        `SELECT id, org_id, order_id, amount_paise, status, provider_payment_id, raw_response
         FROM payments
         WHERE id = $1 AND org_id = $2
         FOR UPDATE`,
        [payment.id, payment.org_id],
      );
      const lockedPayment = lockedRows[0];
      if (!lockedPayment) {
        this.logger.warn(`Payment record not found under lock: id=${payment.id}`);
        return;
      }

      // 2b. Strict idempotency guard: if already settled as PAID, early-return to prevent duplicate outbox capture
      if (lockedPayment.status === 'PAID') {
        this.logger.log(
          `Payment ${lockedPayment.id} already settled (PAID). Skipping duplicate state transition and outbox capture.`,
        );
        return;
      }

      // 2c. AMOUNT MISMATCH check — compare via BigInt so bigint string vs number cannot false-fail
      if (BigInt(event.amountPaise) !== BigInt(lockedPayment.amount_paise)) {
        await db.query(
          `UPDATE payments SET status = 'MISMATCH', raw_response = $1, updated_at = now()
           WHERE id = $2 AND org_id = $3`,
          [JSON.stringify(event.raw), lockedPayment.id, lockedPayment.org_id],
        );
        this.logger.warn(
          `AMOUNT MISMATCH: payment=${lockedPayment.id} expected=${lockedPayment.amount_paise} got=${event.amountPaise}`,
        );
        return;
      }

      const newStatus = event.status === 'PAID' ? 'PAID'
                      : event.status === 'FAILED' ? 'FAILED'
                      : lockedPayment.status;

      const mergedRawResponse = this.mergeSettledOrderIds(
        lockedPayment.raw_response,
        event.raw,
        lockedPayment.order_id,
      );

      await db.query(
        `UPDATE payments SET
           status = $1::payment_status,
           provider_payment_id = COALESCE($2, provider_payment_id),
           fee_paise = COALESCE($3, fee_paise),
           settled_at = CASE WHEN $1::text = 'PAID' THEN now() ELSE settled_at END,
           raw_response = $4,
           updated_at = now()
         WHERE id = $5 AND org_id = $6`,
        [
          newStatus,
          event.providerPaymentId ?? null,
          event.feePaise ?? null,
          JSON.stringify(mergedRawResponse),
          lockedPayment.id,
          lockedPayment.org_id,
        ],
      );

      if (event.status === 'PAID') {
        // ── 2c. Lock order row with FOR UPDATE to prevent race against expiry job ──
        const { rows: orderRows } = await db.query<{
          id: string;
          org_id: string;
          outlet_id: string;
          status: string;
          payment_status: string;
          customer_id?: string | null;
          diner_profile_id?: string | null;
          save_preferences_to_profile?: boolean | null;
        }>(
          `SELECT id, org_id, outlet_id, status, payment_status, customer_id, diner_profile_id, save_preferences_to_profile
           FROM orders
           WHERE id = $1 AND org_id = $2
           FOR UPDATE`,
          [lockedPayment.order_id, lockedPayment.org_id],
        );
        const order = orderRows[0];

        if (order && ['PAYMENT_EXPIRED', 'PAYMENT_CANCELLED', 'CANCELLED'].includes(order.status)) {
          // Late Webhook vs. Order Expiry Race:
          // Money was genuinely received, so payments.status remains PAID.
          // BUT: DO NOT promote order to CONFIRMED, and DO NOT fire kitchen items.
          await db.query(
            `INSERT INTO payment_reconciliation_flags
               (org_id, outlet_id, order_id, payment_id, reason, amount_paise, status)
             VALUES ($1, $2, $3, $4, 'LATE_WEBHOOK_AFTER_EXPIRY', $5, 'NEEDS_REFUND')`,
            [
              lockedPayment.org_id,
              order.outlet_id,
              order.id,
              lockedPayment.id,
              event.amountPaise,
            ],
          );

          await db.query(
            `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
             VALUES ($1, 'payment', $2, 'payment.needs_manual_refund', $3)`,
            [
              lockedPayment.org_id,
              lockedPayment.id,
              JSON.stringify({
                order_id: order.id,
                ...(order.outlet_id ? { outlet_id: order.outlet_id, outletId: order.outlet_id } : {}),
                payment_id: lockedPayment.id,
                amount_paise: event.amountPaise,
                reason: 'LATE_WEBHOOK_AFTER_EXPIRY',
                order_status: order.status,
              }),
            ],
          );

          this.logger.warn(
            `[LATE WEBHOOK] Order ${order.id} is ${order.status}. Flagged for manual refund (flag=NEEDS_REFUND)`,
          );
        } else {
          const settledOrderIds = this.extractSettledOrderIds(
            lockedPayment.raw_response,
            lockedPayment.order_id,
          );
          if (settledOrderIds.length > 1) {
            await db.query(
              `UPDATE orders
               SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
                   payment_status = 'PAID',
                   paid_at = now(),
                   payment_method = 'UPI',
                   updated_at = now()
               WHERE id = ANY($1::uuid[]) AND org_id = $2 AND status NOT IN ('CANCELLED', 'BILLED')`,
              [settledOrderIds, lockedPayment.org_id],
            );
          } else {
            await db.query(
              `UPDATE orders
               SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
                   payment_status = 'PAID',
                   paid_at = now(),
                   payment_method = 'UPI',
                   updated_at = now()
               WHERE id = $1 AND org_id = $2 AND status NOT IN ('CANCELLED', 'BILLED')`,
              [lockedPayment.order_id, lockedPayment.org_id],
            );
          }

          // Run Smart Kitchen Scheduler only for orders awaiting payment (postpaid orders are already scheduled)
          if (order?.payment_status !== 'POSTPAID_OPEN') {
            await this.kitchenScheduler.scheduleOrderItemsInTx(db, lockedPayment.org_id, lockedPayment.order_id);
          } else {
            await this.markPostpaidTableDirtyIfSettledInTx(db, lockedPayment.org_id, lockedPayment.order_id);
          }

          await db.query(
            `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
             VALUES ($1, 'payment', $2, 'PAYMENT_CAPTURED', $3)`,
            [
              lockedPayment.org_id,
              lockedPayment.id,
              JSON.stringify({
                order_id: lockedPayment.order_id,
                ...(order?.outlet_id ? { outlet_id: order.outlet_id, outletId: order.outlet_id } : {}),
                amount_paise: event.amountPaise,
              }),
            ],
          );

          // 2d. Gapless Legal GST Invoice Generation across all settled orders inside TX
          await this.generateGstInvoiceInTx(
            db,
            lockedPayment.org_id,
            lockedPayment.order_id,
            lockedPayment.id,
            settledOrderIds,
          );

          await syncOrderPreferencesToDinerProfileInTx(
            db,
            lockedPayment.org_id,
            lockedPayment.order_id,
            order,
          );
        }
      }

      this.logger.log(`Webhook processed: payment=${lockedPayment.id} status=${newStatus}`);
    });

    await inboxClient.query(
      `UPDATE webhook_inbox SET status = 'PROCESSED', processed_at = now() WHERE id = $1`,
      [inboxId],
    );
  }

  /**
   * Generates gapless legal GST invoices inside an active transaction across all settled orders.
   * Locks and increments invoice_counters atomically per outlet per fiscal year with org_id RLS.
   * Emits an INVOICE_GENERATED outbox event per invoice.
   */
  private async generateGstInvoiceInTx(
    db: PoolClient,
    orgId: string,
    orderId: string,
    paymentId: string,
    settledOrderIds?: string[],
  ): Promise<void> {
    const targetOrderIds = Array.from(
      new Set(settledOrderIds && settledOrderIds.length > 0 ? settledOrderIds : [orderId]),
    );
    for (const targetOrderId of targetOrderIds) {
      await this.generateSingleGstInvoiceInTx(db, orgId, targetOrderId, paymentId);
    }
  }

  private async generateSingleGstInvoiceInTx(
    db: PoolClient,
    orgId: string,
    orderId: string,
    paymentId: string,
  ): Promise<void> {
    // 1. Idempotency check: see if invoice already exists for this order
    const { rows: existingInvoices } = await db.query<{ id: string; invoice_ref: string }>(
      `SELECT id, invoice_ref FROM invoices WHERE order_id = $1 AND org_id = $2`,
      [orderId, orgId],
    );
    if (existingInvoices[0]) {
      this.logger.log(`Invoice already exists for order=${orderId}: ${existingInvoices[0].invoice_ref}`);
      return;
    }

    // 2. Load order and outlet metadata
    const { rows: orderRows } = await db.query<{
      id: string;
      outlet_id: string;
      subtotal_paise: number;
      taxable_paise?: number | null;
      cgst_paise?: number | null;
      sgst_paise?: number | null;
      gst_mode?: string | null;
      gst_regime?: string | null;
      tax_paise: number;
      discount_paise: number;
      total_paise: number;
      customer_id: string | null;
      buyer_name: string | null;
      outlet_gstin?: string | null;
      fssai_number?: string | null;
      outlet_settings: Record<string, unknown> | null;
      org_settings: Record<string, unknown> | null;
    }>(
      `SELECT o.id, o.outlet_id, o.subtotal_paise, o.tax_paise, o.discount_paise, o.total_paise,
              o.taxable_paise, o.cgst_paise, o.sgst_paise, o.gst_mode, o.gst_regime,
              o.customer_id,
              c.display_name AS buyer_name,
              ou.gstin AS outlet_gstin,
              ou.fssai_number AS fssai_number,
              ou.settings AS outlet_settings,
              org.settings AS org_settings
       FROM orders o
       JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
       JOIN organizations org ON org.id = o.org_id
       LEFT JOIN customers c ON c.id = o.customer_id AND c.org_id = o.org_id
       WHERE o.id = $1 AND o.org_id = $2`,
      [orderId, orgId],
    );

    const order = orderRows[0];
    if (!order) {
      this.logger.warn(`Cannot generate invoice: order not found id=${orderId}`);
      return;
    }

    // 3. Indian Fiscal Year calculation (April 1 to March 31)
    const now = new Date();
    const currentYear = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth(); // 0 = Jan, 3 = Apr
    const fiscalYear = currentMonth >= 3 ? currentYear : currentYear - 1;

    // 4. Lock & increment invoice_counters atomically (Gapless per outlet per fiscal year with org_id RLS)
    const counterRes = await db.query<{ last_no: number }>(
      `INSERT INTO invoice_counters (org_id, outlet_id, fiscal_year, last_no)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (outlet_id, fiscal_year)
       DO UPDATE SET last_no = invoice_counters.last_no + 1
       RETURNING last_no`,
      [orgId, order.outlet_id, fiscalYear],
    );
    const counterRows = counterRes?.rows ?? [];
    const invoiceNo = counterRows[0]?.last_no ?? 1;

    // Extract seller GSTIN from outlet DB column first, then JSON settings fallback
    const outletSettings = (order.outlet_settings ?? {}) as Record<string, unknown>;
    const orgSettings = (order.org_settings ?? {}) as Record<string, unknown>;
    const sellerGstin =
      typeof order.outlet_gstin === 'string' && order.outlet_gstin.trim()
        ? order.outlet_gstin.trim()
        : typeof outletSettings['gstin'] === 'string'
          ? (outletSettings['gstin'] as string)
          : typeof orgSettings['gstin'] === 'string'
            ? (orgSettings['gstin'] as string)
            : 'URP'; // Unregistered Person / URP fallback

    const gstRegime = order.gst_regime ?? 'REGULAR';
    const gstMode = order.gst_mode ?? 'EXCLUSIVE';
    const isBillOfSupply = gstRegime === 'COMPOSITION' || gstRegime === 'UNREGISTERED';
    const taxPaise = isBillOfSupply ? 0 : Number(order.tax_paise ?? 0);
    const cgstPaise = isBillOfSupply
      ? 0
      : order.cgst_paise !== undefined && order.cgst_paise !== null
        ? Number(order.cgst_paise)
        : Math.floor(taxPaise / 2);
    const sgstPaise = isBillOfSupply
      ? 0
      : order.sgst_paise !== undefined && order.sgst_paise !== null
        ? Number(order.sgst_paise)
        : taxPaise - cgstPaise;
    const taxBreakup = {
      document_type: isBillOfSupply ? 'BILL_OF_SUPPLY' : 'TAX_INVOICE',
      gst_regime: gstRegime,
      gst_mode: gstMode,
      fssai_number: order.fssai_number ?? null,
      taxable_paise: Number(order.taxable_paise ?? order.subtotal_paise ?? 0),
      cgst_paise: cgstPaise,
      sgst_paise: sgstPaise,
      tax_paise: taxPaise,
    };

    // 5. Insert invoice record
    const invRes = await db.query<{ id: string; invoice_ref: string }>(
      `INSERT INTO invoices (
         org_id, outlet_id, order_id, payment_id,
         invoice_no, fiscal_year, buyer_name, seller_gstin,
         tax_breakup, subtotal_paise, tax_paise, discount_paise, total_paise, currency
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'INR')
       RETURNING id, invoice_ref`,
      [
        orgId,
        order.outlet_id,
        order.id,
        paymentId,
        invoiceNo,
        fiscalYear,
        order.buyer_name ?? 'Guest Diner',
        sellerGstin,
        JSON.stringify(taxBreakup),
        order.subtotal_paise,
        order.tax_paise,
        order.discount_paise,
        order.total_paise,
      ],
    );
    const invRows = invRes?.rows ?? [];
    const invoiceId = invRows[0]?.id;
    const invoiceRef = invRows[0]?.invoice_ref ?? `INV-${order.outlet_id}-${fiscalYear}-${invoiceNo}`;

    // 6. Record outbox event for invoice generation
    if (invoiceId) {
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'invoice', $2, 'INVOICE_GENERATED', $3)`,
        [
          orgId,
          invoiceId,
          JSON.stringify({
            order_id: order.id,
            ...(order.outlet_id ? { outlet_id: order.outlet_id, outletId: order.outlet_id } : {}),
            invoice_ref: invoiceRef,
            total_paise: order.total_paise,
          }),
        ],
      );
    }

    this.logger.log(`Generated GST invoice ${invoiceRef} (id=${invoiceId}) for order=${order.id}`);
  }

  // ─── Refund ────────────────────────────────────────────────────────────────

  async createRefund(
    orgId: string,
    paymentId: string,
    dto: { amount_paise: number; reason: string; idempotency_key: string },
    actorId: string,
    staffOutletId?: string,
  ) {
    return withTenantContextRaw(orgId, async (db) => {

      // Idempotency
      const { rows: existing } = await db.query(
        `SELECT id, status FROM refunds WHERE org_id = $1 AND idempotency_key = $2`,
        [orgId, dto.idempotency_key],
      );
      if (existing[0]) return existing[0];

      const { rows: payRows } = await db.query<{
        id: string; order_id: string; amount_paise: number; status: string;
        provider: string; provider_payment_id: string; outlet_id?: string | null;
      }>(
        `SELECT p.id, p.order_id, p.amount_paise, p.status, p.provider, p.provider_payment_id,
                o.outlet_id
         FROM payments p
         JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
         WHERE p.id = $1 AND p.org_id = $2
         FOR UPDATE OF p`,
        [paymentId, orgId],
      );
      const payment = payRows[0];
      if (!payment) throw domainError(ErrorCode.NOT_FOUND, 'Payment not found.', 404);
      if (staffOutletId) {
        assertStaffOutletAccess(staffOutletId, payment.outlet_id);
      }
      if (!['PAID', 'PARTIALLY_REFUNDED'].includes(payment.status)) {
        throw domainError(ErrorCode.VALIDATION_ERROR, `Cannot refund a payment with status '${payment.status}'.`, 400);
      }

      // Calculate already-refunded amount to prevent over-refund
      const { rows: refRows } = await db.query<{ total: number }>(
        `SELECT COALESCE(SUM(amount_paise), 0)::bigint as total
         FROM refunds WHERE org_id = $1 AND payment_id = $2 AND status != 'FAILED'`,
        [orgId, paymentId],
      );
      const alreadyRefunded = Number(refRows[0]?.total ?? 0);
      const paymentAmountPaise = Number(payment.amount_paise);
      const maxRefundable = paymentAmountPaise - alreadyRefunded;

      if (dto.amount_paise > maxRefundable) {
        throw domainError(
          ErrorCode.REFUND_EXCEEDS_AMOUNT,
          `Refund of ₹${dto.amount_paise / 100} exceeds refundable amount ₹${maxRefundable / 100}.`,
          400,
        );
      }

      // Call provider refund (only for non-staff counter payments; forward tenantCredentials)
      let providerRefundId = `staff_refund_${dto.idempotency_key}`;
      let providerStatus: string = 'SUCCEEDED';

      if (!['staff', 'cash', 'direct_upi', 'counter_pos'].includes(payment.provider)) {
        const adapter = this.resolveProvider(
          payment.provider === 'phonepe' ? 'UPI' : 'CARD',
        );
        const tenantCredentials = await this.getTenantPaymentCredentials(orgId, db);
        const refundResult = await adapter.refund(
          {
            providerPaymentId: payment.provider_payment_id,
            amountPaise:       dto.amount_paise,
            reason:            dto.reason,
            idempotencyKey:    dto.idempotency_key,
            tenantCredentials,
          },
          tenantCredentials,
        );
        providerRefundId = refundResult.providerRefundId;
        providerStatus   = refundResult.status === 'SUCCEEDED' ? 'SUCCEEDED' : 'PENDING';
      }

      // Persist refund + update payment status
      const { rows: refundRows } = await db.query<{ id: string }>(
        `INSERT INTO refunds (org_id, payment_id, idempotency_key, amount_paise, reason,
                              status, provider_refund_id, initiated_by_type, initiated_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'STAFF', $8)
         RETURNING id`,
        [orgId, paymentId, dto.idempotency_key, dto.amount_paise, dto.reason,
         providerStatus, providerRefundId, actorId],
      );
      const refundId = refundRows[0]!.id;

      const newPaymentStatus = (alreadyRefunded + dto.amount_paise) >= Number(payment.amount_paise)
        ? 'REFUNDED'
        : 'PARTIALLY_REFUNDED';

      await db.query(
        `UPDATE payments SET status = $1, updated_at = now() WHERE id = $2 AND org_id = $3`,
        [newPaymentStatus, paymentId, orgId],
      );
      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'REFUND_INITIATED', 'STAFF', $3, $4)`,
        [orgId, payment.order_id, actorId,
         JSON.stringify({ refund_id: refundId, amount_paise: dto.amount_paise, reason: dto.reason })],
      );

      return { id: refundId, status: providerStatus, amount_paise: dto.amount_paise };
    });
  }

  // ─── Get Payment ──────────────────────────────────────────────────────────

  async getPayment(
    orgId: string,
    paymentId: string,
    scope?: CustomerAccessScope,
    staffOutletId?: string,
  ) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query(
        `SELECT p.*, r.id as refund_id, r.amount_paise as refund_amount, r.status as refund_status,
                o.outlet_id, o.session_id, o.customer_id, ts.customer_id AS session_customer_id,
                o.temp_customer_id, ts.temp_customer_id AS session_temp_customer_id,
                ou.table_sharing_mode
         FROM payments p
         JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         LEFT JOIN refunds r ON r.payment_id = p.id AND r.org_id = p.org_id
         WHERE p.id = $1 AND p.org_id = $2`,
        [paymentId, orgId],
      );
      if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Payment not found.', 404);
      if (staffOutletId) {
        assertStaffOutletAccess(staffOutletId, (rows[0] as Record<string, unknown>)['outlet_id'] as string | undefined);
      }
      assertCustomerAccessScope(scope, rows[0]);
      const {
        outlet_id: _oid,
        table_sharing_mode: _tsm,
        session_id: _sid,
        customer_id: _cid,
        session_customer_id: _scid,
        temp_customer_id: _tcid,
        session_temp_customer_id: _stcid,
        ...payment
      } = rows[0];
      return payment;
    });
  }

  // ─── Reconciliation (called by scheduled job) ────────────────────────────

  async reconcilePendingPayments(): Promise<void> {
    // Coordinate across replicas with a Redis leader lease
    if (process.env['NODE_ENV'] !== 'test') {
      try {
        const redis = getRedis();
        const acquired = await redis.set('locks:payment_reconcile', '1', 'EX', 240, 'NX');
        if (acquired !== 'OK') {
          this.logger.debug('Skipping payment reconciliation; another replica holds the lease.');
          return;
        }
      } catch (err) {
        this.logger.warn('Redis lock unavailable for reconciliation; proceeding locally', err);
      }
    }

    const pool = getPool();
    const { rows } = await pool.query<{
      id: string; org_id: string; provider: string; provider_order_id: string; order_id: string;
    }>(`SELECT id, org_id, provider, provider_order_id, order_id FROM list_pending_payments_for_reconcile($1)`, [50]);

    for (const row of rows) {
      try {
        const adapter = row.provider === 'phonepe' ? PhonePeAdapter : RazorpayAdapter;
        const tenantCredentials = await this.getTenantPaymentCredentials(row.org_id);
        const payment = tenantCredentials
          ? await adapter.fetchPayment(row.provider_order_id, tenantCredentials)
          : await adapter.fetchPayment(row.provider_order_id);

        if (payment.status !== 'PENDING') {
          await withTenantContextRaw(row.org_id, async (db) => {
            const { rows: lockedRows } = await db.query<{
              id: string;
              status: string;
              amount_paise: string | number;
              raw_response?: unknown;
            }>(
              `SELECT id, status, amount_paise, raw_response
               FROM payments WHERE id = $1 AND org_id = $2 FOR UPDATE`,
              [row.id, row.org_id],
            );
            const lockedPay = lockedRows[0];
            if (!lockedPay || lockedPay.status === 'PAID') {
              return;
            }

            if (
              payment.status === 'PAID' &&
              (payment.amountPaise === undefined ||
                payment.amountPaise === null ||
                BigInt(payment.amountPaise) !== BigInt(lockedPay.amount_paise))
            ) {
              await db.query(
                `UPDATE payments SET status = 'MISMATCH', updated_at = now() WHERE id = $1 AND org_id = $2`,
                [row.id, row.org_id],
              );
              this.logger.warn(
                `RECONCILE AMOUNT MISMATCH: payment=${row.id} expected=${lockedPay.amount_paise} got=${payment.amountPaise}`,
              );
              return;
            }

            await db.query(
              `UPDATE payments
               SET status = $1::payment_status,
                   settled_at = CASE WHEN $1::text = 'PAID' THEN now() ELSE settled_at END,
                   updated_at = now()
               WHERE id = $2 AND org_id = $3`,
              [payment.status, row.id, row.org_id],
            );

            if (payment.status === 'PAID') {
              const { rows: preOrderRows } = await db.query<{
                id: string;
                outlet_id: string;
                status: string;
                payment_status: string | null;
              }>(
                `SELECT id, outlet_id, status, payment_status FROM orders WHERE id = $1 AND org_id = $2 FOR UPDATE`,
                [row.order_id, row.org_id],
              );
              const preOrder = preOrderRows[0];
              if (preOrder && ['PAYMENT_EXPIRED', 'PAYMENT_CANCELLED', 'CANCELLED'].includes(preOrder.status)) {
                await db.query(
                  `INSERT INTO payment_reconciliation_flags
                     (org_id, outlet_id, order_id, payment_id, reason, amount_paise, status)
                   VALUES ($1, $2, $3, $4, 'LATE_WEBHOOK_AFTER_EXPIRY', $5, 'NEEDS_REFUND')`,
                  [row.org_id, preOrder.outlet_id, preOrder.id, row.id, lockedPay.amount_paise],
                );
                await db.query(
                  `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
                   VALUES ($1, 'payment', $2, 'payment.needs_manual_refund', $3)`,
                  [
                    row.org_id,
                    row.id,
                    JSON.stringify({
                      order_id: preOrder.id,
                      payment_id: row.id,
                      amount_paise: lockedPay.amount_paise,
                      reason: 'LATE_WEBHOOK_AFTER_EXPIRY',
                      order_status: preOrder.status,
                    }),
                  ],
                );
                return;
              }

              const settledOrderIds = this.extractSettledOrderIds(
                lockedPay.raw_response,
                row.order_id,
              );
              const wasPostpaid = preOrder?.payment_status === 'POSTPAID_OPEN';
              const { rows: updOrderRows } = await db.query<{
                customer_id?: string | null;
                diner_profile_id?: string | null;
                save_preferences_to_profile?: boolean | null;
              }>(
                settledOrderIds.length > 1
                  ? `UPDATE orders
                     SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
                         payment_status = 'PAID',
                         paid_at = now(),
                         payment_method = 'UPI',
                         updated_at = now()
                     WHERE id = ANY($1::uuid[]) AND org_id = $2 AND status NOT IN ('CANCELLED', 'BILLED')
                     RETURNING customer_id, diner_profile_id, save_preferences_to_profile`
                  : `UPDATE orders
                     SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
                         payment_status = 'PAID',
                         paid_at = now(),
                         payment_method = 'UPI',
                         updated_at = now()
                     WHERE id = $1 AND org_id = $2 AND status NOT IN ('CANCELLED', 'BILLED')
                     RETURNING customer_id, diner_profile_id, save_preferences_to_profile`,
                [settledOrderIds.length > 1 ? settledOrderIds : row.order_id, row.org_id],
              );
              if (!wasPostpaid) {
                await this.kitchenScheduler.scheduleOrderItemsInTx(db, row.org_id, row.order_id);
              } else {
                await this.markPostpaidTableDirtyIfSettledInTx(db, row.org_id, row.order_id);
              }
              await db.query(
                `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
                 VALUES ($1, 'order', $2, 'ORDER_PAID', $3)`,
                [
                  row.org_id,
                  row.order_id,
                  JSON.stringify({
                    order_id: row.order_id,
                    ...(preOrder?.outlet_id ? { outlet_id: preOrder.outlet_id, outletId: preOrder.outlet_id } : {}),
                    payment_id: row.id,
                  }),
                ],
              );
              await this.generateGstInvoiceInTx(
                db,
                row.org_id,
                row.order_id,
                row.id,
                settledOrderIds,
              );
              await syncOrderPreferencesToDinerProfileInTx(db, row.org_id, row.order_id, updOrderRows?.[0]);
            }
          });
          this.logger.log(`Reconciled: payment=${row.id} → ${payment.status}`);
        }
      } catch (err) {
        this.logger.error(`Reconcile failed for payment=${row.id}`, err);
      }
    }
  }

  async simulatePaymentSuccess(paymentId: string) {
    if (process.env['NODE_ENV'] !== 'test') {
      throw domainError(
        ErrorCode.FORBIDDEN,
        'Payment simulation is disabled outside test environments.',
        403,
      );
    }
    const pool = getPool();
    const { rows } = await pool.query<{ id: string; org_id: string; order_id: string }>(
      `SELECT id, org_id, order_id FROM payments WHERE id = $1`,
      [paymentId],
    );
    if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Payment not found.', 404);
    const { org_id, order_id } = rows[0];

    return withTenantContextRaw(org_id, async (db) => {
      const { rows: simPayRows } = await db.query<{ raw_response?: unknown }>(
        `UPDATE payments SET status = 'PAID', settled_at = now(), updated_at = now() WHERE id = $1 AND org_id = $2 RETURNING raw_response`,
        [paymentId, org_id],
      );
      const { rows: preOrderRows } = await db.query<{ payment_status: string | null; outlet_id: string | null }>(
        `SELECT payment_status, outlet_id FROM orders WHERE id = $1 AND org_id = $2`,
        [order_id, org_id],
      );
      const wasPostpaid = preOrderRows[0]?.payment_status === 'POSTPAID_OPEN';
      const simOutletId = preOrderRows[0]?.outlet_id ?? null;
      const settledOrderIds = this.extractSettledOrderIds(simPayRows?.[0]?.raw_response, order_id);
      const { rows: simOrderRows } = await db.query<{
        customer_id?: string | null;
        diner_profile_id?: string | null;
        save_preferences_to_profile?: boolean | null;
      }>(
        settledOrderIds.length > 1
          ? `UPDATE orders
             SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
                 payment_status = 'PAID',
                 paid_at = now(),
                 payment_method = 'UPI',
                 updated_at = now()
             WHERE id = ANY($1::uuid[]) AND org_id = $2 AND status NOT IN ('CANCELLED', 'BILLED')
             RETURNING customer_id, diner_profile_id, save_preferences_to_profile`
          : `UPDATE orders
             SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
                 payment_status = 'PAID',
                 paid_at = now(),
                 payment_method = 'UPI',
                 updated_at = now()
             WHERE id = $1 AND org_id = $2
             RETURNING customer_id, diner_profile_id, save_preferences_to_profile`,
        [settledOrderIds.length > 1 ? settledOrderIds : order_id, org_id],
      );
      if (!wasPostpaid) {
        await this.kitchenScheduler.scheduleOrderItemsInTx(db, org_id, order_id);
      } else {
        await this.markPostpaidTableDirtyIfSettledInTx(db, org_id, order_id);
      }
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order', $2, 'ORDER_PAID', $3)`,
        [
          org_id,
          order_id,
          JSON.stringify({
            order_id,
            ...(simOutletId ? { outlet_id: simOutletId, outletId: simOutletId } : {}),
            payment_id: paymentId,
            simulated: true,
          }),
        ],
      );
      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
         VALUES ($1, $2, 'PAYMENT_CAPTURED', 'CUSTOMER', null, $3)`,
        [org_id, order_id, JSON.stringify({ payment_id: paymentId, simulated: true })],
      );
      await this.generateGstInvoiceInTx(db, org_id, order_id, paymentId);
      await syncOrderPreferencesToDinerProfileInTx(db, org_id, order_id, simOrderRows?.[0]);
      return { success: true, paymentId, status: 'PAID' };
    });
  }

  async verifyPaymentStatus(orgId: string, paymentId: string, scope?: CustomerAccessScope) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }

    const payment = await withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<{
        id: string;
        org_id: string;
        order_id: string;
        status: string;
        provider: string;
        provider_order_id: string;
        amount_paise: number;
        raw_response?: unknown;
        session_id: string;
        customer_id: string | null;
        session_customer_id: string | null;
        temp_customer_id?: string | null;
        session_temp_customer_id?: string | null;
        table_sharing_mode?: string | null;
      }>(
        `SELECT p.id, p.org_id, p.order_id, p.status, p.provider, p.provider_order_id, p.amount_paise, p.raw_response,
                o.session_id, o.customer_id, ts.customer_id AS session_customer_id,
                o.temp_customer_id, ts.temp_customer_id AS session_temp_customer_id,
                ou.table_sharing_mode
         FROM payments p
         JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE p.id = $1 AND p.org_id = $2`,
        [paymentId, orgId],
      );
      if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Payment not found.', 404);
      assertCustomerAccessScope(scope, rows[0]);
      return rows[0];
    });

    if (payment.status === 'PAID') {
      return { success: true, paymentId: payment.id, status: 'PAID', settled: true };
    }

    if (payment.provider === 'phonepe' || payment.provider === 'razorpay') {
      const adapter = payment.provider === 'phonepe' ? PhonePeAdapter : RazorpayAdapter;
      try {
        const tenantCredentials = await this.getTenantPaymentCredentials(payment.org_id);
        const fetched = tenantCredentials
          ? await adapter.fetchPayment(payment.provider_order_id, tenantCredentials)
          : await adapter.fetchPayment(payment.provider_order_id);
        if (fetched.status === 'PAID') {
          return withTenantContextRaw(payment.org_id, async (db) => {
            const { rows: lockedRows } = await db.query<{
              id: string;
              status: string;
              amount_paise: string | number;
            }>(
              `SELECT id, status, amount_paise FROM payments WHERE id = $1 AND org_id = $2 FOR UPDATE`,
              [payment.id, payment.org_id],
            );
            const locked = lockedRows[0];
            if (!locked) {
              return { success: false, paymentId: payment.id, status: payment.status, settled: false };
            }
            if (locked.status === 'PAID') {
              return { success: true, paymentId: payment.id, status: 'PAID', settled: true };
            }

            // Strict gateway-vs-order amount equality enforcement on polling
            if (
              fetched.amountPaise === undefined ||
              fetched.amountPaise === null ||
              BigInt(fetched.amountPaise) !== BigInt(locked.amount_paise)
            ) {
              await db.query(
                `UPDATE payments SET status = 'MISMATCH', updated_at = now() WHERE id = $1 AND org_id = $2`,
                [payment.id, payment.org_id],
              );
              this.logger.warn(
                `POLLING AMOUNT MISMATCH: payment=${payment.id} expected=${locked.amount_paise} got=${fetched.amountPaise}`,
              );
              return { success: false, paymentId: payment.id, status: 'MISMATCH', settled: false };
            }

            await db.query(
              `UPDATE payments SET status = 'PAID', settled_at = now(), updated_at = now() WHERE id = $1 AND org_id = $2`,
              [payment.id, payment.org_id],
            );
            // Lock the order row with FOR UPDATE
            const { rows: orderRows } = await db.query<{
              id: string;
              org_id: string;
              outlet_id: string;
              status: string;
              payment_status: string;
              customer_id?: string | null;
              diner_profile_id?: string | null;
              save_preferences_to_profile?: boolean | null;
            }>(
              `SELECT id, org_id, outlet_id, status, payment_status, customer_id, diner_profile_id, save_preferences_to_profile
               FROM orders
               WHERE id = $1 AND org_id = $2
               FOR UPDATE`,
              [payment.order_id, payment.org_id],
            );
            const order = orderRows[0];

            if (order && ['PAYMENT_EXPIRED', 'PAYMENT_CANCELLED', 'CANCELLED'].includes(order.status)) {
              await db.query(
                `INSERT INTO payment_reconciliation_flags
                   (org_id, outlet_id, order_id, payment_id, reason, amount_paise, status)
                 VALUES ($1, $2, $3, $4, 'LATE_WEBHOOK_AFTER_EXPIRY', $5, 'NEEDS_REFUND')`,
                [
                  payment.org_id,
                  order.outlet_id,
                  order.id,
                  payment.id,
                  payment.amount_paise,
                ],
              );

              await db.query(
                `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
                 VALUES ($1, 'payment', $2, 'payment.needs_manual_refund', $3)`,
                [
                  payment.org_id,
                  payment.id,
                  JSON.stringify({
                    order_id: order.id,
                    ...(order.outlet_id ? { outlet_id: order.outlet_id, outletId: order.outlet_id } : {}),
                    payment_id: payment.id,
                    amount_paise: payment.amount_paise,
                    reason: 'LATE_WEBHOOK_AFTER_EXPIRY',
                    order_status: order.status,
                  }),
                ],
              );
              return { success: true, paymentId: payment.id, status: 'PAID', settled: true, needsRefund: true };
            }

            const settledOrderIds = this.extractSettledOrderIds(payment.raw_response, payment.order_id);
            if (settledOrderIds.length > 1) {
              await db.query(
                `UPDATE orders
                 SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
                     payment_status = 'PAID',
                     paid_at = now(),
                     payment_method = 'UPI',
                     updated_at = now()
                 WHERE id = ANY($1::uuid[]) AND org_id = $2 AND status NOT IN ('CANCELLED', 'BILLED')`,
                [settledOrderIds, payment.org_id],
              );
            } else {
              await db.query(
                `UPDATE orders
                 SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
                     payment_status = 'PAID',
                     paid_at = now(),
                     payment_method = 'UPI',
                     updated_at = now()
                 WHERE id = $1 AND org_id = $2 AND status NOT IN ('CANCELLED', 'BILLED')`,
                [payment.order_id, payment.org_id],
              );
            }
            if (order?.payment_status !== 'POSTPAID_OPEN') {
              await this.kitchenScheduler.scheduleOrderItemsInTx(db, payment.org_id, payment.order_id);
            } else {
              await this.markPostpaidTableDirtyIfSettledInTx(db, payment.org_id, payment.order_id);
            }
            await db.query(
              `INSERT INTO order_events (org_id, order_id, event_type, actor_type, actor_id, payload)
               VALUES ($1, $2, 'PAYMENT_CAPTURED', 'CUSTOMER', null, $3)`,
              [payment.org_id, payment.order_id, JSON.stringify({ payment_id: payment.id, verified: true })],
            );
            await db.query(
              `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
               VALUES ($1, 'order', $2, 'ORDER_PAID', $3)`,
              [
                payment.org_id,
                payment.order_id,
                JSON.stringify({
                  order_id: payment.order_id,
                  ...(order?.outlet_id ? { outlet_id: order.outlet_id, outletId: order.outlet_id } : {}),
                  payment_id: payment.id,
                }),
              ],
            );
            await this.generateGstInvoiceInTx(
              db,
              payment.org_id,
              payment.order_id,
              payment.id,
              settledOrderIds,
            );
            await syncOrderPreferencesToDinerProfileInTx(db, payment.org_id, payment.order_id, order);
            return { success: true, paymentId: payment.id, status: 'PAID', settled: true };
          });
        }
      } catch (err) {
        this.logger.warn(`Failed to reconcile payment ${payment.id} with provider:`, err);
      }
    }

    return { success: false, paymentId: payment.id, status: payment.status, settled: false };
  }

  async verifyPaymentByOrder(orgId: string, orderId: string, scope?: CustomerAccessScope) {
    if (!orgId) {
      throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    }
    const paymentId = await withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<{
        id: string;
        session_id: string;
        customer_id: string | null;
        session_customer_id: string | null;
        temp_customer_id?: string | null;
        session_temp_customer_id?: string | null;
        table_sharing_mode?: string | null;
      }>(
        `SELECT p.id, o.session_id, o.customer_id, ts.customer_id AS session_customer_id,
                o.temp_customer_id, ts.temp_customer_id AS session_temp_customer_id,
                ou.table_sharing_mode
         FROM payments p
         JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE (p.order_id = $1 OR COALESCE(p.raw_response->'settled_order_ids', '[]'::jsonb) @> jsonb_build_array($1::text))
           AND p.org_id = $2
         ORDER BY p.created_at DESC LIMIT 1`,
        [orderId, orgId],
      );
      if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'No payment found for this order.', 404);
      assertCustomerAccessScope(scope, rows[0]);
      return rows[0].id;
    });
    return this.verifyPaymentStatus(orgId, paymentId, scope);
  }

  /**
   * Public gateway return check — requires the exact (orderId, merchantTransactionId) UUID pair
   * passed in PhonePe's redirectUrl, verifies with PhonePe/Razorpay S2S API, and returns only status.
   * Needed when PhonePe opens in a new tab (`target="_blank"`) or another device without sessionStorage.
   */
  async reconcilePublicReturn(orderId: string, merchantTransactionId: string) {
    const pool = getPool();
    const { rows } = await pool.query<{
      payment_id: string;
      org_id: string;
      status: string;
    }>(
      `SELECT payment_id, org_id, status FROM resolve_payment_by_tx_pair($1, $2)`,
      [orderId, merchantTransactionId],
    );
    const match = rows[0];
    if (!match) {
      throw domainError(ErrorCode.NOT_FOUND, 'Payment transaction not found.', 404);
    }

    const result = await this.verifyPaymentStatus(match.org_id, match.payment_id);
    return {
      success: result.success,
      status: result.status,
      settled: result.settled,
    };
  }

  async simulatePaymentByOrder(orderId: string) {
    if (process.env['NODE_ENV'] !== 'test') {
      throw domainError(
        ErrorCode.FORBIDDEN,
        'Payment simulation is disabled outside test environments.',
        403,
      );
    }
    const pool = getPool();
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM payments WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [orderId],
    );
    if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'No payment found for this order.', 404);
    return this.simulatePaymentSuccess(rows[0].id);
  }

  // ─── Reconciliation Flags (Late Webhooks) ─────────────────────────────────

  async listReconciliationFlags(orgId: string, outletId?: string, status?: string) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const conditions: string[] = ['prf.org_id = $1'];
      const params: unknown[] = [orgId];
      if (outletId) {
        params.push(outletId);
        conditions.push(`prf.outlet_id = $${params.length}`);
      }
      if (status) {
        params.push(status);
        conditions.push(`prf.status = $${params.length}`);
      }
      const { rows } = await db.query(
        `SELECT prf.id, prf.org_id, prf.outlet_id, prf.order_id, prf.payment_id,
                prf.reason, prf.amount_paise, prf.status, prf.created_at,
                prf.resolved_at, prf.resolved_by_staff_id,
                o.order_number, o.status AS order_status, o.idempotency_key,
                p.provider, p.method AS payment_method,
                su.display_name AS resolved_by_name
         FROM payment_reconciliation_flags prf
         JOIN orders o ON o.id = prf.order_id AND o.org_id = prf.org_id
         LEFT JOIN payments p ON p.id = prf.payment_id AND p.org_id = prf.org_id
         LEFT JOIN staff_users su ON su.id = prf.resolved_by_staff_id AND su.org_id = prf.org_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY prf.created_at DESC`,
        params,
      );
      return rows;
    });
  }

  async resolveReconciliationFlag(
    orgId: string,
    flagId: string,
    staffId: string,
    staffOutletId?: string,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      if (staffOutletId) {
        const { rows: flagCheck } = await db.query<{ outlet_id: string }>(
          `SELECT outlet_id FROM payment_reconciliation_flags WHERE id = $1 AND org_id = $2`,
          [flagId, orgId],
        );
        if (!flagCheck[0]) {
          throw domainError(ErrorCode.NOT_FOUND, 'Reconciliation flag not found.', 404);
        }
        assertStaffOutletAccess(staffOutletId, flagCheck[0].outlet_id);
      }
      const { rows } = await db.query(
        `UPDATE payment_reconciliation_flags
         SET status = 'RESOLVED',
             resolved_at = now(),
             resolved_by_staff_id = $1
         WHERE id = $2 AND org_id = $3
         RETURNING *`,
        [staffId, flagId, orgId],
      );
      if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Reconciliation flag not found.', 404);
      return rows[0];
    });
  }

  // ─── Shift Drawer Cash Reconciliation Report ───────────────────────────────

  async getCashReconciliation(orgId: string, outletId?: string, dateStr?: string) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const targetDate = dateStr ? new Date(dateStr) : new Date();
      const startOfDay = new Date(Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth(), targetDate.getUTCDate(), 0, 0, 0, 0));
      const endOfDay = new Date(Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth(), targetDate.getUTCDate(), 23, 59, 59, 999));

      const conditions = [
        `al.org_id = $1`,
        `al.action = 'CASH_PAYMENT_APPROVED'`,
        `COALESCE(al.metadata->>'method', 'CASH') = 'CASH'`,
        `NOT EXISTS (
           SELECT 1 FROM payments px
           WHERE px.id = NULLIF(al.metadata->>'payment_id', '')::uuid
             AND px.org_id = al.org_id
             AND px.method::text <> 'CASH'
         )`,
        `al.created_at >= $2`,
        `al.created_at <= $3`,
      ];
      const params: unknown[] = [orgId, startOfDay, endOfDay];

      if (outletId) {
        params.push(outletId);
        conditions.push(`al.metadata->>'outlet_id' = $${params.length}`);
      }

      const { rows } = await db.query<{
        staff_id: string;
        staff_name: string | null;
        total_cash_paise: string;
        approval_count: string;
      }>(
        `WITH legacy_cash AS (
           SELECT al.actor_id AS staff_id,
                  COALESCE(SUM((al.metadata->>'amount_paise')::bigint), 0)::bigint AS cash_paise,
                  COUNT(al.id)::bigint AS cnt
           FROM audit_logs al
           WHERE ${conditions.join(' AND ')}
           GROUP BY al.actor_id
         ),
         multi_tender_cash AS (
           SELECT pt.recorded_by_staff_id AS staff_id,
                  COALESCE(SUM(pt.amount_paise), 0)::bigint AS cash_paise,
                  COUNT(pt.id)::bigint AS cnt
           FROM payment_tenders pt
           WHERE pt.org_id = $1
             AND pt.method = 'CASH'
             AND pt.created_at >= $2
             AND pt.created_at <= $3
             ${outletId ? 'AND pt.outlet_id = $4' : ''}
           GROUP BY pt.recorded_by_staff_id
         ),
         cash_refunds AS (
           SELECT r.initiated_by_id AS staff_id,
                  -COALESCE(SUM(r.amount_paise), 0)::bigint AS cash_paise,
                  0::bigint AS cnt
           FROM refunds r
           JOIN payments p ON p.id = r.payment_id AND p.org_id = r.org_id
           JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
           WHERE r.org_id = $1
             AND r.status = 'SUCCEEDED'
             AND p.method::text = 'CASH'
             AND r.created_at >= $2
             AND r.created_at <= $3
             ${outletId ? 'AND o.outlet_id = $4' : ''}
           GROUP BY r.initiated_by_id
         ),
         combined AS (
           SELECT staff_id, cash_paise, cnt FROM legacy_cash
           UNION ALL
           SELECT staff_id, cash_paise, cnt FROM multi_tender_cash
           UNION ALL
           SELECT staff_id, cash_paise, cnt FROM cash_refunds
         )
         SELECT c.staff_id,
                su.display_name AS staff_name,
                COALESCE(SUM(c.cash_paise), 0)::text AS total_cash_paise,
                COALESCE(SUM(c.cnt), 0)::text AS approval_count
         FROM combined c
         LEFT JOIN staff_users su ON su.id = c.staff_id AND su.org_id = $1
         GROUP BY c.staff_id, su.display_name
         ORDER BY COALESCE(SUM(c.cash_paise), 0) DESC`,
        params,
      );

      let grandTotalPaise = 0n;
      const entries = rows.map((r) => {
        const paise = BigInt(r.total_cash_paise);
        grandTotalPaise += paise;
        return {
          staffId: r.staff_id,
          staffName: r.staff_name || 'Staff User',
          totalCashPaise: Number(paise),
          count: parseInt(r.approval_count, 10),
        };
      });

      return {
        date: targetDate.toISOString().slice(0, 10),
        outletId: outletId ?? null,
        entries,
        grandTotalCashPaise: Number(grandTotalPaise),
      };
    });
  }

  async listPayments(orgId: string, outletId?: string, status?: string, limit = 50) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const conditions: string[] = ['p.org_id = $1'];
      const params: unknown[] = [orgId];
      if (outletId) {
        params.push(outletId);
        conditions.push(`o.outlet_id = $${params.length}`);
      }
      if (status) {
        params.push(status);
        conditions.push(`p.status = $${params.length}`);
      }
      params.push(limit);
      const { rows } = await db.query(
        `SELECT p.id, p.org_id, p.order_id, p.provider, p.provider_order_id,
                p.provider_payment_id, p.method, p.amount_paise, p.currency,
                p.status, p.fee_paise, p.settled_at, p.notes, p.created_at, p.updated_at,
                o.order_number, o.status AS order_status, o.outlet_id,
                t.table_number,
                c.phone_e164 AS customer_phone, c.name AS customer_name
         FROM payments p
         JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
         LEFT JOIN tables t ON t.id = o.table_id AND t.org_id = o.org_id
         LEFT JOIN customers c ON c.id = o.customer_id AND c.org_id = o.org_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY p.created_at DESC
         LIMIT $${params.length}`,
        params,
      );
      return rows;
    });
  }

  async listInvoices(orgId: string, outletId?: string, limit = 50) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const conditions: string[] = ['i.org_id = $1'];
      const params: unknown[] = [orgId];
      if (outletId) {
        params.push(outletId);
        conditions.push(`i.outlet_id = $${params.length}`);
      }
      params.push(limit);
      const { rows } = await db.query(
        `SELECT i.id, i.org_id, i.outlet_id, i.order_id, i.payment_id,
                i.invoice_no, i.fiscal_year, i.invoice_ref, i.issued_at,
                i.buyer_name, i.buyer_gstin, i.seller_gstin, i.tax_breakup,
                i.subtotal_paise, i.tax_paise, i.discount_paise, i.total_paise,
                i.currency, i.created_at,
                o.order_number, t.table_number, p.method AS payment_method
         FROM invoices i
         JOIN orders o ON o.id = i.order_id AND o.org_id = i.org_id
         LEFT JOIN tables t ON t.id = o.table_id AND t.org_id = o.org_id
         LEFT JOIN payments p ON p.id = i.payment_id AND p.org_id = i.org_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY i.issued_at DESC
         LIMIT $${params.length}`,
        params,
      );
      return rows;
    });
  }

  async getInvoice(orgId: string, invoiceId: string, staffOutletId?: string) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const { rows } = await db.query<{ outlet_id: string } & Record<string, unknown>>(
        `SELECT i.id, i.org_id, i.outlet_id, i.order_id, i.payment_id,
                i.invoice_no, i.fiscal_year, i.invoice_ref, i.issued_at,
                i.buyer_name, i.buyer_gstin, i.seller_gstin, i.tax_breakup,
                i.subtotal_paise, i.tax_paise, i.discount_paise, i.total_paise,
                i.currency, i.created_at,
                o.order_number, t.table_number, p.method AS payment_method
         FROM invoices i
         JOIN orders o ON o.id = i.order_id AND o.org_id = i.org_id
         LEFT JOIN tables t ON t.id = o.table_id AND t.org_id = o.org_id
         LEFT JOIN payments p ON p.id = i.payment_id AND p.org_id = i.org_id
         WHERE i.org_id = $1 AND i.id = $2`,
        [orgId, invoiceId],
      );
      if (!rows[0]) throw domainError(ErrorCode.NOT_FOUND, 'Invoice not found.', 404);
      if (staffOutletId) {
        assertStaffOutletAccess(staffOutletId, rows[0].outlet_id);
      }
      return rows[0];
    });
  }

  /**
   * Transitions primary + merged child tables to DIRTY once ALL open POSTPAID_OPEN
   * dine-in orders for that PAY_AT_END session have been settled.
   * Never invoked for PAY_UPFRONT orders (diners stay OCCUPIED while eating).
   */
  private async markPostpaidTableDirtyIfSettledInTx(
    db: PoolClient,
    orgId: string,
    orderId: string,
  ): Promise<void> {
    const res = await db.query<{
      id: string;
      outlet_id: string;
      table_number: string;
    }>(
      `WITH settled_order AS (
         SELECT o.id, o.org_id, o.outlet_id, o.session_id, o.table_id,
                o.customer_id, o.temp_customer_id, o.diner_id,
                ou.table_sharing_mode
         FROM orders o
         JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE o.id = $1
           AND o.org_id = $2
           AND o.order_type = 'DINE_IN'
           AND ou.billing_mode = 'PAY_AT_END'
           AND o.table_id IS NOT NULL
       ),
       remaining_unpaid AS (
         SELECT COUNT(*)::int AS cnt
         FROM orders o2
         JOIN settled_order so ON so.org_id = o2.org_id AND so.session_id = o2.session_id
         WHERE o2.payment_status = 'POSTPAID_OPEN'
           AND o2.order_type = 'DINE_IN'
           AND o2.status NOT IN ('CANCELLED', 'BILLED', 'AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')
       ),
       remaining_active_participants AS (
         SELECT COUNT(*)::int AS cnt
         FROM table_session_participants tsp
         JOIN settled_order so ON so.org_id = tsp.org_id AND so.session_id = tsp.table_session_id
         WHERE tsp.status = 'ACTIVE'
           AND NOT (
             (so.customer_id IS NOT NULL AND (tsp.customer_id = so.customer_id OR tsp.diner_key = 'customer:' || so.customer_id::text))
             OR (so.temp_customer_id IS NOT NULL AND (tsp.temp_customer_id = so.temp_customer_id OR tsp.diner_key = 'temp:' || so.temp_customer_id::text))
             OR (so.diner_id IS NOT NULL AND tsp.diner_key = 'diner:' || so.diner_id)
           )
       )
       UPDATE tables t
       SET floor_state = 'DIRTY',
           state_changed_at = now(),
           updated_at = now()
       FROM settled_order so, remaining_unpaid ru, remaining_active_participants rap
       WHERE ru.cnt = 0
         AND (COALESCE(so.table_sharing_mode, 'PRIVATE_PARTY') <> 'SHARED_COMMUNAL' OR rap.cnt = 0)
         AND t.org_id = so.org_id
         AND (
           t.id = so.table_id
           OR t.merged_into_table_id = so.table_id
           OR (so.session_id IS NOT NULL AND t.active_session_id = so.session_id)
         )
       RETURNING t.id, t.outlet_id, t.table_number`,
      [orderId, orgId],
    );

    const dirtyTables = res?.rows ?? [];
    if (dirtyTables.length > 0) {
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'table', $2, 'table.state_changed', $3::jsonb)`,
        [
          orgId,
          dirtyTables[0]!.id,
          JSON.stringify({
            outlet_id: dirtyTables[0]!.outlet_id,
            table_id: dirtyTables[0]!.id,
            table_ids: dirtyTables.map((t) => t.id),
            floor_state: 'DIRTY',
            reason: 'POSTPAID_BILL_SETTLED',
          }),
        ],
      );
    }
  }

  // ─── Split / Merge / Multi-Tender Counter POS & Exact UPI QR ──────────────

  private toValidUuidOrNull(value?: string | null): string | null {
    return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      ? value
      : null;
  }

  private async deriveSessionBillStateInTx(
    db: PoolClient,
    orgId: string,
    sessionId: string,
    options?: { staffOutletId?: string | null; forUpdate?: boolean; includeMergeCandidates?: boolean },
  ) {
    const forUpdate = options?.forUpdate === true;
    const { rows: sessionRows } = await db.query<{
      id: string;
      table_id: string;
      outlet_id: string;
      status: string;
      opened_at: Date;
      table_number: string;
      table_label: string | null;
      floor_state: string | null;
      outlet_name: string;
      billing_mode: string | null;
      table_sharing_mode: string | null;
      gst_regime: string | null;
      gst_mode: string | null;
      default_gst_rate_bps: number | null;
      gstin: string | null;
      fssai_number: string | null;
      upi_vpa: string | null;
      upi_merchant_name: string | null;
    }>(
      `SELECT ts.id, ts.table_id, ts.outlet_id, ts.status, ts.opened_at,
              t.table_number, t.section AS table_label, t.floor_state,
              ou.name AS outlet_name, ou.billing_mode, ou.table_sharing_mode,
              ou.gst_regime, ou.gst_mode, ou.default_gst_rate_bps,
              ou.gstin, ou.fssai_number, ou.upi_vpa, ou.upi_merchant_name
       FROM table_sessions ts
       JOIN tables t ON t.id = ts.table_id AND t.org_id = ts.org_id
       JOIN outlets ou ON ou.id = ts.outlet_id AND ou.org_id = ts.org_id
       WHERE ts.id = $1 AND ts.org_id = $2
       ${forUpdate ? 'FOR UPDATE OF t, ts' : ''}`,
      [sessionId, orgId],
    );
    const session = sessionRows[0];
    if (!session) {
      throw domainError(ErrorCode.NOT_FOUND, 'Table session not found.', 404);
    }
    assertStaffOutletAccess(options?.staffOutletId ?? undefined, session.outlet_id);

    const { rows: orderRows } = await db.query<{
      id: string;
      order_number: number | null;
      display_id: string | null;
      status: string;
      payment_status: string;
      payment_method: string | null;
      customer_id: string | null;
      temp_customer_id: string | null;
      diner_id: string | null;
      diner_label: string | null;
      subtotal_paise: number;
      tax_paise: number;
      taxable_paise: number | null;
      cgst_paise: number | null;
      sgst_paise: number | null;
      gst_mode: string | null;
      gst_regime: string | null;
      discount_paise: number;
      tip_paise: number;
      total_paise: number;
      created_at: Date;
      paid_at: Date | null;
    }>(
      `SELECT o.id, o.order_number, o.display_id, o.status, o.payment_status, o.payment_method,
              o.customer_id, o.temp_customer_id, o.diner_id, o.diner_label,
              o.subtotal_paise, o.tax_paise, o.taxable_paise, o.cgst_paise, o.sgst_paise,
              o.gst_mode, o.gst_regime, o.discount_paise, o.tip_paise, o.total_paise,
              o.created_at, o.paid_at
       FROM orders o
       WHERE o.org_id = $1
         AND o.session_id = $2
         AND o.status != 'CANCELLED'
         AND o.payment_status NOT IN ('PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')
       ORDER BY ${forUpdate ? 'o.id ASC' : 'o.created_at ASC, o.id ASC'}
       ${forUpdate ? 'FOR UPDATE OF o' : ''}`,
      [orgId, sessionId],
    );

    const orderIds = orderRows.map((o) => o.id);
    const itemsByOrderId = new Map<
      string,
      Array<{
        id: string;
        orderId: string;
        menuItemId: string;
        nameSnapshot: string;
        quantity: number;
        unitPricePaise: number;
        lineTotalPaise: number;
        status: string;
        gstRateBps: number;
      }>
    >();

    if (orderIds.length > 0) {
      const { rows: itemRows } = await db.query<{
        id: string;
        order_id: string;
        menu_item_id: string;
        name_snapshot: string;
        quantity: number;
        unit_price_paise: number;
        line_total_paise: number;
        status: string;
        item_gst_rate_bps: number | null;
        category_gst_rate_bps: number | null;
      }>(
        `SELECT oi.id, oi.order_id, oi.menu_item_id, oi.name_snapshot, oi.quantity,
                oi.unit_price_paise, oi.line_total_paise, oi.status,
                mi.gst_rate_bps AS item_gst_rate_bps,
                mc.gst_rate_bps AS category_gst_rate_bps
         FROM order_items oi
         LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id AND mi.org_id = oi.org_id
         LEFT JOIN menu_categories mc ON mc.id = mi.category_id AND mc.org_id = oi.org_id
         WHERE oi.org_id = $1
           AND oi.order_id = ANY($2::uuid[])
           AND oi.status != 'CANCELLED'
         ORDER BY oi.created_at ASC, oi.id ASC`,
        [orgId, orderIds],
      );
      const defaultRate = Number(session.default_gst_rate_bps ?? 500);
      for (const row of itemRows ?? []) {
        const rateBps =
          session.gst_regime === 'COMPOSITION' || session.gst_regime === 'UNREGISTERED'
            ? 0
            : Number(row.item_gst_rate_bps ?? row.category_gst_rate_bps ?? defaultRate);
        const list = itemsByOrderId.get(row.order_id) ?? [];
        list.push({
          id: row.id,
          orderId: row.order_id,
          menuItemId: row.menu_item_id,
          nameSnapshot: row.name_snapshot,
          quantity: Number(row.quantity),
          unitPricePaise: Number(row.unit_price_paise),
          lineTotalPaise: Number(row.line_total_paise),
          status: row.status,
          gstRateBps: rateBps,
        });
        itemsByOrderId.set(row.order_id, list);
      }
    }

    const { rows: splitRows } = await db.query<{
      id: string;
      split_index: number;
      label: string | null;
      strategy: string;
      item_ids: string[] | null;
      subtotal_paise: number;
      discount_paise: number;
      cgst_paise: number;
      sgst_paise: number;
      tax_paise: number;
      total_paise: number;
      status: string;
      paid_at: Date | null;
      created_at: Date;
    }>(
      `SELECT id, split_index, label, strategy, item_ids,
              subtotal_paise, discount_paise, cgst_paise, sgst_paise, tax_paise, total_paise,
              status, paid_at, created_at
       FROM bill_splits
       WHERE org_id = $1 AND table_session_id = $2 AND status != 'CANCELLED'
       ORDER BY split_index ASC, created_at ASC
       ${forUpdate ? 'FOR UPDATE' : ''}`,
      [orgId, sessionId],
    );

    const { rows: tenderRows } = await db.query<{
      id: string;
      order_id: string | null;
      bill_split_id: string | null;
      method: string;
      amount_paise: number;
      reference_code: string | null;
      recorded_by_staff_id: string | null;
      created_at: Date;
    }>(
      `SELECT id, order_id, bill_split_id, method, amount_paise, reference_code, recorded_by_staff_id, created_at
       FROM payment_tenders
       WHERE org_id = $1 AND table_session_id = $2
       ORDER BY created_at ASC`,
      [orgId, sessionId],
    );

    const unpaidOrders = orderRows.filter(
      (o) =>
        (o.payment_status === 'POSTPAID_OPEN' || o.payment_status === 'AWAITING_PAYMENT') &&
        o.payment_method !== 'CASH_APPROVED',
    );
    const totalOrdersPaise = orderRows.reduce((s, o) => s + Number(o.total_paise || 0), 0);
    const legacyPaidPaise = orderRows
      .filter(
        (o) =>
          (o.payment_status === 'PAID' || o.payment_method === 'CASH_APPROVED') &&
          o.payment_method !== 'MULTI_TENDER',
      )
      .reduce((s, o) => s + Number(o.total_paise || 0), 0);
    const multiTenderPaidPaise = (tenderRows ?? []).reduce(
      (s, t) => s + Number(t.amount_paise || 0),
      0,
    );
    const paidPaise = legacyPaidPaise + multiTenderPaidPaise;
    const remainingBalancePaise = Math.max(0, totalOrdersPaise - paidPaise);

    const subtotalPaise = orderRows.reduce((s, o) => s + Number(o.subtotal_paise || 0), 0);
    const taxablePaise = orderRows.reduce(
      (s, o) => s + Number(o.taxable_paise ?? o.subtotal_paise ?? 0),
      0,
    );
    const taxPaise = orderRows.reduce((s, o) => s + Number(o.tax_paise || 0), 0);
    const cgstPaise = orderRows.reduce((s, o) => {
      const t = Number(o.tax_paise || 0);
      return s + Number(o.cgst_paise ?? Math.floor(t / 2));
    }, 0);
    const sgstPaise = taxPaise - cgstPaise;
    const discountPaise = orderRows.reduce((s, o) => s + Number(o.discount_paise || 0), 0);
    const tipPaise = orderRows.reduce((s, o) => s + Number(o.tip_paise || 0), 0);

    let mergeCandidateSessions: Array<{
      sessionId: string;
      tableId: string;
      tableNumber: string;
      tableLabel: string | null;
      remainingBalancePaise: number;
    }> = [];

    if (options?.includeMergeCandidates) {
      const { rows: candidateRows } = await db.query<{
        session_id: string;
        table_id: string;
        table_number: string;
        table_label: string | null;
        total_orders_paise: string;
        legacy_paid_paise: string;
        tender_paid_paise: string;
      }>(
        `SELECT ts2.id AS session_id,
                t2.id AS table_id,
                t2.table_number,
                t2.section AS table_label,
                COALESCE(SUM(CASE WHEN o2.id IS NOT NULL THEN o2.total_paise ELSE 0 END), 0)::text AS total_orders_paise,
                COALESCE(SUM(CASE WHEN (o2.payment_status = 'PAID' OR o2.payment_method = 'CASH_APPROVED') AND o2.payment_method IS DISTINCT FROM 'MULTI_TENDER' THEN o2.total_paise ELSE 0 END), 0)::text AS legacy_paid_paise,
                COALESCE((SELECT SUM(pt2.amount_paise) FROM payment_tenders pt2 WHERE pt2.org_id = ts2.org_id AND pt2.table_session_id = ts2.id), 0)::text AS tender_paid_paise
         FROM table_sessions ts2
         JOIN tables t2 ON t2.id = ts2.table_id AND t2.org_id = ts2.org_id
         JOIN orders o2 ON o2.session_id = ts2.id
           AND o2.org_id = ts2.org_id
           AND o2.status != 'CANCELLED'
           AND o2.payment_status NOT IN ('PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')
         WHERE ts2.org_id = $1
           AND ts2.outlet_id = $2
           AND ts2.status = 'OPEN'
           AND ts2.id != $3
         GROUP BY ts2.id, t2.id, t2.table_number, t2.section
         HAVING COALESCE(SUM(CASE WHEN o2.payment_status IN ('POSTPAID_OPEN', 'AWAITING_PAYMENT') AND o2.payment_method IS DISTINCT FROM 'CASH_APPROVED' THEN o2.total_paise ELSE 0 END), 0) > 0
         ORDER BY t2.table_number ASC`,
        [orgId, session.outlet_id, sessionId],
      );
      mergeCandidateSessions = (candidateRows ?? []).map((c) => {
        const rem = Math.max(
          0,
          Number(c.total_orders_paise || 0) -
            Number(c.legacy_paid_paise || 0) -
            Number(c.tender_paid_paise || 0),
        );
        return {
          sessionId: c.session_id,
          tableId: c.table_id,
          tableNumber: c.table_number,
          tableLabel: c.table_label,
          remainingBalancePaise: rem,
        };
      });
    }

    const mappedOrders = orderRows.map((o) => {
      const orderTax = Number(o.tax_paise || 0);
      const orderCgst = Number(o.cgst_paise ?? Math.floor(orderTax / 2));
      const orderSgst = orderTax - orderCgst;
      return {
        id: o.id,
        orderNumber: o.order_number,
        displayId:
          o.display_id ??
          (o.order_number ? `ORD-${String(o.order_number).padStart(4, '0')}` : `ORD-${o.id.slice(-4).toUpperCase()}`),
        status: o.status,
        paymentStatus: o.payment_status,
        paymentMethod: o.payment_method,
        customerId: o.customer_id ?? null,
        tempCustomerId: o.temp_customer_id ?? null,
        dinerId: o.diner_id ?? null,
        dinerLabel: o.diner_label ?? null,
        subtotalPaise: Number(o.subtotal_paise || 0),
        taxablePaise: Number(o.taxable_paise ?? o.subtotal_paise ?? 0),
        cgstPaise: orderCgst,
        sgstPaise: orderSgst,
        taxPaise: orderTax,
        gstMode: o.gst_mode ?? session.gst_mode ?? 'EXCLUSIVE',
        gstRegime: o.gst_regime ?? session.gst_regime ?? 'REGULAR',
        discountPaise: Number(o.discount_paise || 0),
        tipPaise: Number(o.tip_paise || 0),
        totalPaise: Number(o.total_paise || 0),
        createdAt: new Date(o.created_at).toISOString(),
        paidAt: o.paid_at ? new Date(o.paid_at).toISOString() : null,
        items: itemsByOrderId.get(o.id) ?? [],
      };
    });

    const participantsRes = await db.query<{
      id: string;
      diner_key: string;
      guest_number: number;
      display_label: string;
      status: string;
      customer_id: string | null;
      temp_customer_id: string | null;
    }>(
      `SELECT id, diner_key, guest_number, display_label, status, customer_id, temp_customer_id
       FROM table_session_participants
       WHERE org_id = $1 AND table_session_id = $2
       ORDER BY guest_number ASC`,
      [orgId, sessionId],
    );
    const participantRows = participantsRes?.rows ?? [];

    const tableSharingMode =
      session.table_sharing_mode === TableSharingMode.SHARED_COMMUNAL
        ? TableSharingMode.SHARED_COMMUNAL
        : TableSharingMode.PRIVATE_PARTY;

    type ParticipantGroup = {
      participantId: string | null;
      dinerKey: string;
      dinerLabel: string;
      guestNumber: number;
      status: string;
      orders: typeof mappedOrders;
    };

    const participantByKey = new Map<string, ParticipantGroup>();
    for (const p of participantRows) {
      participantByKey.set(p.diner_key, {
        participantId: p.id,
        dinerKey: p.diner_key,
        dinerLabel: p.display_label,
        guestNumber: Number(p.guest_number),
        status: p.status ?? 'ACTIVE',
        orders: [],
      });
    }

    let nextSyntheticGuestNum = participantRows.reduce(
      (max, p) => Math.max(max, Number(p.guest_number || 0)),
      0,
    );

    for (const ord of mappedOrders) {
      const candidateKey = ord.customerId
        ? `customer:${ord.customerId}`
        : ord.tempCustomerId
          ? `temp:${ord.tempCustomerId}`
          : ord.dinerId
            ? `diner:${ord.dinerId}`
            : 'guest:table';

      let targetGroup = participantByKey.get(candidateKey);
      if (!targetGroup && ord.dinerId) {
        targetGroup =
          participantByKey.get(`customer:${ord.dinerId}`) ??
          participantByKey.get(`temp:${ord.dinerId}`) ??
          participantByKey.get(`diner:${ord.dinerId}`);
      }
      if (!targetGroup) {
        nextSyntheticGuestNum += 1;
        targetGroup = {
          participantId: null,
          dinerKey: candidateKey,
          dinerLabel: ord.dinerLabel || `Guest ${nextSyntheticGuestNum}`,
          guestNumber: nextSyntheticGuestNum,
          status: 'ACTIVE',
          orders: [],
        };
        participantByKey.set(candidateKey, targetGroup);
      }
      targetGroup.orders.push(ord);
    }

    const paidTenderByOrderId = new Map<string, number>();
    for (const t of tenderRows ?? []) {
      const tOrderId = (t as { order_id?: string | null }).order_id;
      if (tOrderId) {
        paidTenderByOrderId.set(
          tOrderId,
          (paidTenderByOrderId.get(tOrderId) ?? 0) + Number(t.amount_paise || 0),
        );
      }
    }

    const participantBills = Array.from(participantByKey.values())
      .filter((g) => g.orders.length > 0 || g.status === 'ACTIVE')
      .sort((a, b) => a.guestNumber - b.guestNumber)
      .map((g) => {
        const gSubtotal = g.orders.reduce((s, o) => s + o.subtotalPaise, 0);
        const gDiscount = g.orders.reduce((s, o) => s + o.discountPaise, 0);
        const gTax = g.orders.reduce((s, o) => s + o.taxPaise, 0);
        const gCgst = g.orders.reduce((s, o) => s + o.cgstPaise, 0);
        const gSgst = gTax - gCgst;
        const gTotal = g.orders.reduce((s, o) => s + o.totalPaise, 0);
        const gLegacyPaidOrders = g.orders
          .filter(
            (o) =>
              (o.paymentStatus === 'PAID' || o.paymentMethod === 'CASH_APPROVED') &&
              o.paymentMethod !== 'MULTI_TENDER',
          )
          .reduce((s, o) => s + o.totalPaise, 0);
        const gOrderTenderPaid = g.orders.reduce(
          (s, o) => s + (paidTenderByOrderId.get(o.id) ?? 0),
          0,
        );
        const gPaidOrders = gLegacyPaidOrders + gOrderTenderPaid;
        const gRemaining = Math.max(
          0,
          g.orders
            .filter(
              (o) =>
                (o.paymentStatus === 'POSTPAID_OPEN' || o.paymentStatus === 'AWAITING_PAYMENT') &&
                o.paymentMethod !== 'CASH_APPROVED',
            )
            .reduce((s, o) => s + o.totalPaise, 0) - gOrderTenderPaid,
        );
        return {
          participantId: g.participantId,
          dinerKey: g.dinerKey,
          dinerLabel: g.dinerLabel,
          guestNumber: g.guestNumber,
          status: g.status,
          orderIds: g.orders.map((o) => o.id),
          orders: g.orders,
          subtotalPaise: gSubtotal,
          discountPaise: gDiscount,
          cgstPaise: gCgst,
          sgstPaise: gSgst,
          taxPaise: gTax,
          totalPaise: gTotal,
          paidPaise: gPaidOrders,
          remainingBalancePaise: gRemaining,
        };
      });

    return {
      session: {
        id: session.id,
        tableId: session.table_id,
        tableNumber: session.table_number,
        tableLabel: session.table_label,
        floorState: session.floor_state ?? 'OCCUPIED',
        outletId: session.outlet_id,
        outletName: session.outlet_name,
        billingMode: session.billing_mode ?? BillingMode.PAY_UPFRONT,
        tableSharingMode,
        status: session.status,
        openedAt: session.opened_at ? new Date(session.opened_at).toISOString() : new Date().toISOString(),
      },
      tableSharingMode,
      outletTaxConfig: {
        gstRegime: session.gst_regime ?? 'REGULAR',
        gstMode: session.gst_mode ?? 'EXCLUSIVE',
        defaultGstRateBps: Number(session.default_gst_rate_bps ?? 500),
        gstin: session.gstin ?? null,
        fssaiNumber: session.fssai_number ?? null,
        upiVpa: session.upi_vpa ?? null,
        upiMerchantName: session.upi_merchant_name ?? null,
      },
      orders: mappedOrders,
      participantBills,
      unpaidOrderRows: unpaidOrders,
      totals: {
        subtotalPaise,
        taxablePaise,
        cgstPaise,
        sgstPaise,
        taxPaise,
        discountPaise,
        tipPaise,
        totalPaise: totalOrdersPaise,
        paidPaise,
        remainingBalancePaise,
      },
      splits: (splitRows ?? []).map((sp) => ({
        id: sp.id,
        splitIndex: Number(sp.split_index),
        label: sp.label,
        strategy: sp.strategy,
        itemIds: sp.item_ids ?? [],
        subtotalPaise: Number(sp.subtotal_paise ?? sp.total_paise ?? 0),
        discountPaise: Number(sp.discount_paise ?? 0),
        cgstPaise: Number(sp.cgst_paise ?? 0),
        sgstPaise: Number(sp.sgst_paise ?? 0),
        taxPaise: Number(sp.tax_paise ?? 0),
        amountPaise: Number(sp.total_paise),
        totalPaise: Number(sp.total_paise),
        status: sp.status,
        paidAt: sp.paid_at ? new Date(sp.paid_at).toISOString() : null,
        createdAt: sp.created_at ? new Date(sp.created_at).toISOString() : new Date().toISOString(),
      })),
      tenders: (tenderRows ?? []).map((t) => ({
        id: t.id,
        orderId: t.order_id,
        billSplitId: t.bill_split_id,
        method: t.method,
        amountPaise: Number(t.amount_paise),
        referenceCode: t.reference_code,
        recordedByStaffId: t.recorded_by_staff_id,
        createdAt: t.created_at ? new Date(t.created_at).toISOString() : new Date().toISOString(),
      })),
      mergeCandidateSessions,
    };
  }

  async getSessionBill(orgId: string, sessionId: string, staffOutletId?: string | null) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    return withTenantContextRaw(orgId, async (db) => {
      const state = await this.deriveSessionBillStateInTx(db, orgId, sessionId, {
        staffOutletId,
        forUpdate: false,
        includeMergeCandidates: true,
      });
      const { unpaidOrderRows: _unused, ...publicState } = state;
      return publicState;
    });
  }

  async createSessionBillSplits(
    orgId: string,
    sessionId: string,
    actorId: string,
    dto: CreateBillSplitsDto,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const validActorUuid = this.toValidUuidOrNull(actorId);

    return withTenantContextRaw(orgId, async (db) => {
      const state = await this.deriveSessionBillStateInTx(db, orgId, sessionId, {
        staffOutletId,
        forUpdate: true,
      });

      if (state.session.status !== 'OPEN') {
        throw domainError(ErrorCode.CONFLICT, 'Cannot split a closed table session.', 409);
      }
      if (state.splits.some((s) => s.status === BillSplitStatus.PAID)) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Cannot re-split a bill after a split payment has already been recorded.',
          409,
        );
      }

      const remainingPaise = state.totals.remainingBalancePaise;
      if (remainingPaise <= 0) {
        throw domainError(ErrorCode.VALIDATION_ERROR, 'No unpaid balance remaining to split.', 400);
      }

      const plannedSplits: Array<{
        splitIndex: number;
        label: string;
        itemIds: string[] | null;
        amountPaise: number;
      }> = [];

      if (dto.strategy === BillSplitStrategy.EQUAL) {
        const partsCount = dto.partsCount ?? dto.parts_count;
        if (!partsCount || !Number.isInteger(partsCount) || partsCount < 2) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'partsCount (>= 2) is required for EQUAL bill splitting.',
            400,
          );
        }
        if (remainingPaise < partsCount) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'Remaining bill total is too small to split into that many parts.',
            400,
          );
        }
        const base = Math.floor(remainingPaise / partsCount);
        const remainder = remainingPaise % partsCount;
        for (let i = 0; i < partsCount; i++) {
          plannedSplits.push({
            splitIndex: i + 1,
            label: dto.labels?.[i]?.trim() || `Guest ${i + 1}`,
            itemIds: null,
            amountPaise: base + (i < remainder ? 1 : 0),
          });
        }
      } else if (dto.strategy === BillSplitStrategy.CUSTOM_AMOUNT) {
        const amounts = dto.customAmountsPaise ?? dto.custom_amounts_paise;
        if (!amounts || amounts.length < 2) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'At least two positive split amounts are required for CUSTOM_AMOUNT splitting.',
            400,
          );
        }
        const total = amounts.reduce((sum, a) => sum + a, 0);
        if (total !== remainingPaise) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Split amounts (${total} paise) must sum strictly to remaining bill total (${remainingPaise} paise).`,
            400,
          );
        }
        amounts.forEach((amountPaise, i) => {
          plannedSplits.push({
            splitIndex: i + 1,
            label: dto.labels?.[i]?.trim() || `Split ${i + 1}`,
            itemIds: null,
            amountPaise,
          });
        });
      } else if (dto.strategy === BillSplitStrategy.BY_ITEMS) {
        const rawGroups = dto.itemGroups ?? dto.item_groups;
        if (!rawGroups || rawGroups.length < 2) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'At least two item groups are required for BY_ITEMS splitting.',
            400,
          );
        }
        const unpaidOrderIds = new Set(state.unpaidOrderRows.map((o) => o.id));
        const unpaidItems = state.orders
          .filter((o) => unpaidOrderIds.has(o.id))
          .flatMap((o) => o.items);
        if (unpaidItems.length === 0) {
          throw domainError(ErrorCode.VALIDATION_ERROR, 'No unpaid order items found to split.', 400);
        }
        const itemMap = new Map(unpaidItems.map((it) => [it.id, it]));
        const seenItemIds = new Set<string>();
        const groupSubtotals: Array<{ label: string; itemIds: string[]; subtotalPaise: number }> = [];

        for (let i = 0; i < rawGroups.length; i++) {
          const g = rawGroups[i]!;
          const itemIds = g.itemIds ?? g.item_ids ?? [];
          if (itemIds.length === 0) {
            throw domainError(ErrorCode.VALIDATION_ERROR, `Split group ${i + 1} has no items.`, 400);
          }
          let groupSubtotal = 0;
          for (const id of itemIds) {
            const matched = itemMap.get(id);
            if (!matched) {
              throw domainError(
                ErrorCode.VALIDATION_ERROR,
                `Item ${id} is not an unpaid item in this session.`,
                400,
              );
            }
            if (seenItemIds.has(id)) {
              throw domainError(
                ErrorCode.VALIDATION_ERROR,
                'Each item can only be assigned to one split group.',
                400,
              );
            }
            seenItemIds.add(id);
            groupSubtotal += matched.lineTotalPaise;
          }
          groupSubtotals.push({
            label: g.label?.trim() || dto.labels?.[i]?.trim() || `Guest ${i + 1}`,
            itemIds,
            subtotalPaise: groupSubtotal,
          });
        }

        if (seenItemIds.size !== unpaidItems.length) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            'All unpaid items in the session must be assigned across split groups.',
            400,
          );
        }

        const totalItemSubtotal = groupSubtotals.reduce((s, g) => s + g.subtotalPaise, 0);
        if (totalItemSubtotal <= 0) {
          throw domainError(ErrorCode.VALIDATION_ERROR, 'Unpaid item subtotal must be positive.', 400);
        }

        let allocatedSum = 0;
        let maxIdx = 0;
        const amounts = groupSubtotals.map((g, i) => {
          if (g.subtotalPaise > groupSubtotals[maxIdx]!.subtotalPaise) maxIdx = i;
          const share = Math.floor((remainingPaise * g.subtotalPaise) / totalItemSubtotal);
          allocatedSum += share;
          return share;
        });
        amounts[maxIdx] = (amounts[maxIdx] ?? 0) + (remainingPaise - allocatedSum);

        for (let i = 0; i < groupSubtotals.length; i++) {
          const amountPaise = amounts[i] ?? 0;
          if (amountPaise <= 0) {
            throw domainError(
              ErrorCode.VALIDATION_ERROR,
              `Split group '${groupSubtotals[i]!.label}' must have a positive payable amount.`,
              400,
            );
          }
          plannedSplits.push({
            splitIndex: i + 1,
            label: groupSubtotals[i]!.label,
            itemIds: groupSubtotals[i]!.itemIds,
            amountPaise,
          });
        }
      }

      // Cancel open un-paid splits cleanly before inserting new plan
      await db.query(
        `UPDATE bill_splits
         SET status = 'CANCELLED', updated_at = now()
         WHERE org_id = $1 AND table_session_id = $2 AND status = 'OPEN'`,
        [orgId, sessionId],
      );

      // Allocate tax and discount with exact integer-paise remainder preservation across splits
      let remainingTaxPool = state.totals.taxPaise;
      let remainingDiscountPool = state.totals.discountPaise;
      const splitCount = plannedSplits.length;
      for (let i = 0; i < splitCount; i++) {
        const sp = plannedSplits[i]!;
        const isLast = i === splitCount - 1;
        const splitTax = isLast
          ? remainingTaxPool
          : remainingPaise > 0
            ? Math.min(remainingTaxPool, Math.floor((state.totals.taxPaise * sp.amountPaise) / remainingPaise))
            : 0;
        remainingTaxPool = Math.max(0, remainingTaxPool - splitTax);
        const splitCgst = Math.floor(splitTax / 2);
        const splitSgst = splitTax - splitCgst;
        const splitDiscount = isLast
          ? remainingDiscountPool
          : remainingPaise > 0
            ? Math.min(remainingDiscountPool, Math.floor((state.totals.discountPaise * sp.amountPaise) / remainingPaise))
            : 0;
        remainingDiscountPool = Math.max(0, remainingDiscountPool - splitDiscount);
        const splitSubtotal = Math.max(0, sp.amountPaise - splitTax + splitDiscount);

        await db.query(
          `INSERT INTO bill_splits (
             org_id, outlet_id, table_session_id, split_index, label, strategy,
             item_ids, subtotal_paise, discount_paise, cgst_paise, sgst_paise, tax_paise, total_paise,
             status, created_by_staff_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[], $8, $9, $10, $11, $12, $13, 'OPEN', $14)`,
          [
            orgId,
            state.session.outletId,
            sessionId,
            sp.splitIndex,
            sp.label,
            dto.strategy,
            sp.itemIds ?? [],
            splitSubtotal,
            splitDiscount,
            splitCgst,
            splitSgst,
            splitTax,
            sp.amountPaise,
            validActorUuid,
          ],
        );
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'BILL_SPLIT_CREATED', 'bill_split', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          sessionId,
          JSON.stringify({
            outlet_id: state.session.outletId,
            session_id: sessionId,
            strategy: dto.strategy,
            remaining_balance_paise: remainingPaise,
            splits: plannedSplits,
          }),
        ],
      );

      const updated = await this.deriveSessionBillStateInTx(db, orgId, sessionId, {
        staffOutletId,
        forUpdate: false,
        includeMergeCandidates: true,
      });
      const { unpaidOrderRows: _unused, ...publicState } = updated;
      return publicState;
    });
  }

  async mergeSessionBills(
    orgId: string,
    targetSessionId: string,
    actorId: string,
    dto: MergeBillsDto,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const validActorUuid = this.toValidUuidOrNull(actorId);
    const rawSourceIds = [
      ...(dto.sourceSessionIds ?? []),
      ...(dto.source_session_ids ?? []),
      ...(dto.sourceSessionId ? [dto.sourceSessionId] : []),
      ...(dto.source_session_id ? [dto.source_session_id] : []),
    ];
    const sourceSessionIds = [...new Set(rawSourceIds)];
    if (sourceSessionIds.length === 0) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'At least one source session ID is required.', 400);
    }
    if (sourceSessionIds.includes(targetSessionId)) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'Cannot merge a session into itself.', 400);
    }

    return withTenantContextRaw(orgId, async (db) => {
      const allSessionIds = [...new Set([targetSessionId, ...sourceSessionIds])].sort();
      // Canonical lock order: tables ASC -> table_sessions ASC -> orders ASC
      await db.query(
        `SELECT id FROM tables WHERE org_id = $1 AND active_session_id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
        [orgId, allSessionIds],
      );
      const { rows: sessionRows } = await db.query<{
        id: string;
        table_id: string;
        outlet_id: string;
        status: string;
      }>(
        `SELECT id, table_id, outlet_id, status
         FROM table_sessions
         WHERE org_id = $1 AND id = ANY($2::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, allSessionIds],
      );

      const sessionMap = new Map(sessionRows.map((r) => [r.id, r]));
      const targetSession = sessionMap.get(targetSessionId);
      if (!targetSession) {
        throw domainError(ErrorCode.NOT_FOUND, 'Target session not found.', 404);
      }
      if (targetSession.status !== 'OPEN') {
        throw domainError(ErrorCode.CONFLICT, 'Target table session is not open.', 409);
      }
      assertStaffOutletAccess(staffOutletId ?? undefined, targetSession.outlet_id);

      const sourceSessions = sourceSessionIds.map((sid) => {
        const s = sessionMap.get(sid);
        if (!s) throw domainError(ErrorCode.NOT_FOUND, `Source session ${sid} not found.`, 404);
        if (s.status !== 'OPEN') {
          throw domainError(ErrorCode.CONFLICT, 'All source sessions must be OPEN to merge.', 409);
        }
        if (s.outlet_id !== targetSession.outlet_id) {
          throw domainError(
            ErrorCode.FORBIDDEN,
            'Cannot merge bills across different outlets.',
            403,
          );
        }
        return s;
      });

      const { rows: partialCheck } = await db.query<{ cnt: string }>(
        `SELECT (
           (SELECT COUNT(*) FROM bill_splits WHERE org_id = $1 AND table_session_id = ANY($2::uuid[]) AND status = 'PAID') +
           (SELECT COUNT(*) FROM payment_tenders WHERE org_id = $1 AND table_session_id = ANY($2::uuid[]))
         )::text AS cnt`,
        [orgId, sourceSessionIds],
      );
      if (Number(partialCheck[0]?.cnt ?? 0) > 0) {
        throw domainError(
          ErrorCode.CONFLICT,
          'Cannot merge a source session that already has partial split or tender payments recorded.',
          409,
        );
      }

      // Lock and move unpaid orders from source sessions into targetSessionId
      const { rows: ordersToMove } = await db.query<{ id: string }>(
        `SELECT id
         FROM orders
         WHERE org_id = $1
           AND session_id = ANY($2::uuid[])
           AND status != 'CANCELLED'
           AND payment_status IN ('POSTPAID_OPEN', 'AWAITING_PAYMENT')
           AND payment_method IS DISTINCT FROM 'CASH_APPROVED'
         ORDER BY id ASC
         FOR UPDATE`,
        [orgId, sourceSessionIds],
      );
      const movedOrderIds = (ordersToMove ?? []).map((o) => o.id);
      if (movedOrderIds.length === 0) {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          'Source sessions have no open unpaid orders to merge.',
          400,
        );
      }

      await db.query(
        `UPDATE orders
         SET session_id = $1,
             table_id = $2,
             updated_at = now()
         WHERE org_id = $3 AND id = ANY($4::uuid[])`,
        [targetSessionId, targetSession.table_id, orgId, movedOrderIds],
      );

      // Cancel stale OPEN splits across merged sessions because consolidated total changed
      await db.query(
        `UPDATE bill_splits
         SET status = 'CANCELLED', updated_at = now()
         WHERE org_id = $1 AND table_session_id = ANY($2::uuid[]) AND status = 'OPEN'`,
        [orgId, allSessionIds],
      );

      // Close source sessions and free source tables cleanly
      await db.query(
        `UPDATE table_sessions
         SET status = 'CLOSED', closed_at = now(), updated_at = now()
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, sourceSessionIds],
      );

      const sourceTableIds = sourceSessions
        .map((s) => s.table_id)
        .filter((tid) => tid !== targetSession.table_id);
      if (sourceTableIds.length > 0) {
        await db.query(
          `UPDATE tables
           SET floor_state = 'AVAILABLE',
               active_session_id = NULL,
               merged_into_table_id = NULL,
               state_changed_at = now(),
               updated_at = now()
           WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgId, sourceTableIds],
        );
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'BILLS_MERGED', 'table_session', $3, $4::jsonb)`,
        [
          orgId,
          validActorUuid,
          targetSessionId,
          JSON.stringify({
            outlet_id: targetSession.outlet_id,
            target_session_id: targetSessionId,
            source_session_ids: sourceSessionIds,
            moved_order_ids: movedOrderIds,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES
           ($1, 'table', $2, 'table.merged', $3::jsonb),
           ($1, 'order', $2, 'kds.sync_required', $4::jsonb)`,
        [
          orgId,
          targetSessionId,
          JSON.stringify({
            outlet_id: targetSession.outlet_id,
            target_session_id: targetSessionId,
            source_session_ids: sourceSessionIds,
            moved_order_ids: movedOrderIds,
          }),
          JSON.stringify({
            outlet_id: targetSession.outlet_id,
            reason: 'BILLS_MERGED',
            session_id: targetSessionId,
          }),
        ],
      );

      const updated = await this.deriveSessionBillStateInTx(db, orgId, targetSessionId, {
        staffOutletId,
        forUpdate: false,
        includeMergeCandidates: true,
      });
      const { unpaidOrderRows: _unused, ...publicState } = updated;
      return publicState;
    });
  }

  private async markOrdersSettledMultiTenderInTx(
    db: PoolClient,
    orgId: string,
    outletId: string,
    orders: Array<{ id: string; total_paise: number }>,
    tenders: Array<{ method: string; amountPaise: number; referenceCode: string | null }>,
    billSplitId: string | null,
  ): Promise<string[]> {
    if (orders.length === 0) return [];
    const settledOrderIds = orders.map((o) => o.id);
    const toPaymentEnumMethod = (tenderMethod?: string): PaymentMethod => {
      switch (tenderMethod) {
        case 'CASH':
          return 'CASH';
        case 'CARD':
          return 'CARD';
        case 'COUNTER_UPI':
          return 'DIRECT_UPI_STAFF';
        case 'ONLINE_GATEWAY':
          return 'UPI';
        default:
          return 'PAY_AT_COUNTER';
      }
    };
    const primaryMethod: PaymentMethod =
      tenders.length === 1 ? toPaymentEnumMethod(tenders[0]?.method) : 'PAY_AT_COUNTER';

    await db.query(
      `UPDATE orders
       SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CONFIRMED' ELSE status END,
           payment_status = 'PAID',
           payment_method = 'MULTI_TENDER',
           paid_at = now(),
           updated_at = now()
       WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [orgId, settledOrderIds],
    );

    for (const order of orders) {
      const { rows: existingPaidPayment } = await db.query<{ id: string }>(
        `SELECT id FROM payments
         WHERE org_id = $1 AND order_id = $2 AND status = 'PAID'
         LIMIT 1`,
        [orgId, order.id],
      );
      let paymentId = existingPaidPayment[0]?.id;
      if (!paymentId) {
        const payRes = await db.query<{ id: string }>(
          `INSERT INTO payments (
             org_id, order_id, idempotency_key, provider, method,
             amount_paise, currency, status, settled_at, raw_response
           )
           VALUES ($1, $2, $3, 'counter_pos', $4, $5, 'INR', 'PAID', now(), $6::jsonb)
           RETURNING id`,
          [
            orgId,
            order.id,
            randomUUID(),
            primaryMethod,
            Number(order.total_paise || 0),
            JSON.stringify({ multi_tender: true, bill_split_id: billSplitId, tenders }),
          ],
        );
        paymentId = payRes.rows[0]!.id;
      }

      await db.query(
        `INSERT INTO order_events (org_id, order_id, event_type, actor_type, payload)
         VALUES ($1, $2, 'PAYMENT_CAPTURED', 'STAFF', $3::jsonb)`,
        [
          orgId,
          order.id,
          JSON.stringify({ payment_id: paymentId, method: 'MULTI_TENDER', outlet_id: outletId, tenders }),
        ],
      );
      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, 'order', $2, 'ORDER_PAID', $3::jsonb)`,
        [
          orgId,
          order.id,
          JSON.stringify({
            order_id: order.id,
            ...(outletId ? { outlet_id: outletId, outletId } : {}),
            payment_id: paymentId,
          }),
        ],
      );
      await this.generateGstInvoiceInTx(db, orgId, order.id, paymentId);
    }

    return settledOrderIds;
  }

  async settleMultiTender(
    orgId: string,
    actorId: string,
    dto: SettleMultiTenderDto,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const validActorUuid = this.toValidUuidOrNull(actorId);
    const billSplitId = dto.billSplitId ?? dto.bill_split_id ?? null;
    const requestedOrderId = dto.orderId ?? dto.order_id ?? null;
    const requestedSessionId = dto.sessionId ?? dto.session_id ?? null;
    const requestedParticipantId = dto.participantId ?? dto.participant_id ?? null;
    const requestedParticipantDinerKey =
      (dto.participantDinerKey ?? dto.participant_diner_key)?.trim() || null;

    const normalizedTenders = dto.tenders.map((t) => ({
      method: t.method as PaymentTenderMethod,
      amountPaise: Number(t.amountPaise ?? t.amount_paise ?? 0),
      referenceCode: (t.referenceCode ?? t.reference_code)?.trim() || null,
    }));
    const tenderSumPaise = normalizedTenders.reduce((sum, t) => sum + t.amountPaise, 0);

    return withTenantContextRaw(orgId, async (db) => {
      let resolvedSessionId: string | null = null;
      let resolvedOutletId: string | null = null;
      let resolvedOrderId: string | null = null;
      let expectedPayablePaise = 0;
      let settledOrderIds: string[] = [];
      let newRemainingBalancePaise = 0;

      if (billSplitId) {
        // Resolve session ID first, then follow canonical lock order: table_sessions -> orders -> bill_splits
        const { rows: splitMetaRows } = await db.query<{ table_session_id: string }>(
          `SELECT table_session_id FROM bill_splits WHERE id = $1 AND org_id = $2`,
          [billSplitId, orgId],
        );
        const splitMeta = splitMetaRows[0];
        if (!splitMeta) throw domainError(ErrorCode.NOT_FOUND, 'Bill split not found.', 404);

        const state = await this.deriveSessionBillStateInTx(db, orgId, splitMeta.table_session_id, {
          staffOutletId,
          forUpdate: true,
        });

        const { rows: splitRows } = await db.query<{
          id: string;
          outlet_id: string;
          table_session_id: string;
          total_paise: number;
          status: string;
        }>(
          `SELECT id, outlet_id, table_session_id, total_paise, status
           FROM bill_splits
           WHERE id = $1 AND org_id = $2
           FOR UPDATE`,
          [billSplitId, orgId],
        );
        const split = splitRows[0];
        if (!split) throw domainError(ErrorCode.NOT_FOUND, 'Bill split not found.', 404);
        if (split.status !== BillSplitStatus.OPEN) {
          throw domainError(ErrorCode.CONFLICT, 'This bill split is already settled or cancelled.', 409);
        }
        resolvedSessionId = split.table_session_id;
        resolvedOutletId = state.session.outletId;
        resolvedOrderId = null;
        expectedPayablePaise = Number(split.total_paise);

        if (expectedPayablePaise > state.totals.remainingBalancePaise) {
          throw domainError(
            ErrorCode.CONFLICT,
            'Remaining bill total changed after voiding or edits. Please re-split the bill first.',
            409,
          );
        }
        if (tenderSumPaise !== expectedPayablePaise) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Tender sum (${tenderSumPaise} paise) must match split amount (${expectedPayablePaise} paise).`,
            400,
          );
        }

        for (const t of normalizedTenders) {
          await db.query(
            `INSERT INTO payment_tenders (
               org_id, outlet_id, table_session_id, order_id, bill_split_id,
               method, amount_paise, reference_code, recorded_by_staff_id, notes
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              orgId,
              resolvedOutletId,
              resolvedSessionId,
              resolvedOrderId,
              billSplitId,
              t.method,
              t.amountPaise,
              t.referenceCode,
              validActorUuid,
              dto.notes ?? null,
            ],
          );
        }

        await db.query(
          `UPDATE bill_splits
           SET status = 'PAID', paid_at = now(), settled_by_staff_id = $3, updated_at = now()
           WHERE id = $1 AND org_id = $2`,
          [billSplitId, orgId, validActorUuid],
        );

        newRemainingBalancePaise = Math.max(0, state.totals.remainingBalancePaise - tenderSumPaise);
        if (newRemainingBalancePaise === 0 && state.unpaidOrderRows.length > 0) {
          await db.query(
            `UPDATE bill_splits SET status = 'CANCELLED', updated_at = now()
             WHERE org_id = $1 AND table_session_id = $2 AND status = 'OPEN'`,
            [orgId, resolvedSessionId],
          );
          settledOrderIds = await this.markOrdersSettledMultiTenderInTx(
            db,
            orgId,
            resolvedOutletId,
            state.unpaidOrderRows,
            normalizedTenders,
            billSplitId,
          );
          await this.markPostpaidTableDirtyIfSettledInTx(db, orgId, settledOrderIds[0]!);
        }
      } else if (requestedOrderId && !requestedSessionId) {
        const { rows: ordRows } = await db.query<{
          id: string;
          outlet_id: string;
          session_id: string | null;
          status: string;
          payment_status: string;
          payment_method: string | null;
          total_paise: number;
        }>(
          `SELECT id, outlet_id, session_id, status, payment_status, payment_method, total_paise
           FROM orders
           WHERE id = $1 AND org_id = $2
           FOR UPDATE`,
          [requestedOrderId, orgId],
        );
        const order = ordRows[0];
        if (!order) throw domainError(ErrorCode.NOT_FOUND, 'Order not found.', 404);
        assertStaffOutletAccess(staffOutletId ?? undefined, order.outlet_id);
        if (order.status === 'CANCELLED') {
          throw domainError(ErrorCode.CONFLICT, 'Cancelled order cannot be settled.', 409);
        }
        if (order.payment_status === 'PAID' || order.payment_method === 'CASH_APPROVED') {
          throw domainError(ErrorCode.CONFLICT, 'Order has already been settled.', 409);
        }
        if (order.session_id) {
          const { rows: openSplits } = await db.query<{ id: string }>(
            `SELECT id FROM bill_splits WHERE org_id = $1 AND table_session_id = $2 AND status = 'OPEN' LIMIT 1`,
            [orgId, order.session_id],
          );
          if ((openSplits ?? []).length > 0) {
            throw domainError(
              ErrorCode.CONFLICT,
              'Session has active split bills. Settle via billSplitId or cancel the active splits first.',
              409,
            );
          }
        }

        const { rows: priorTendersRows } = await db.query<{ sum_paise: string }>(
          `SELECT COALESCE(SUM(amount_paise), 0)::text AS sum_paise
           FROM payment_tenders
           WHERE org_id = $1 AND order_id = $2`,
          [orgId, order.id],
        );
        expectedPayablePaise = Math.max(
          0,
          Number(order.total_paise || 0) - Number(priorTendersRows[0]?.sum_paise ?? 0),
        );
        if (expectedPayablePaise <= 0) {
          throw domainError(ErrorCode.CONFLICT, 'Order has no unpaid balance.', 409);
        }
        if (tenderSumPaise !== expectedPayablePaise) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Tender sum (${tenderSumPaise} paise) must match order balance (${expectedPayablePaise} paise).`,
            400,
          );
        }

        resolvedOrderId = order.id;
        resolvedOutletId = order.outlet_id;
        resolvedSessionId = order.session_id;

        for (const t of normalizedTenders) {
          await db.query(
            `INSERT INTO payment_tenders (
               org_id, outlet_id, table_session_id, order_id, bill_split_id,
               method, amount_paise, reference_code, recorded_by_staff_id, notes
             )
             VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9)`,
            [
              orgId,
              resolvedOutletId,
              resolvedSessionId,
              resolvedOrderId,
              t.method,
              t.amountPaise,
              t.referenceCode,
              validActorUuid,
              dto.notes ?? null,
            ],
          );
        }

        settledOrderIds = await this.markOrdersSettledMultiTenderInTx(
          db,
          orgId,
          resolvedOutletId,
          [order],
          normalizedTenders,
          null,
        );
        await this.markPostpaidTableDirtyIfSettledInTx(db, orgId, order.id);
        newRemainingBalancePaise = 0;
      } else if (requestedSessionId && (requestedParticipantId || requestedParticipantDinerKey)) {
        const state = await this.deriveSessionBillStateInTx(db, orgId, requestedSessionId, {
          staffOutletId,
          forUpdate: true,
        });
        resolvedSessionId = requestedSessionId;
        resolvedOutletId = state.session.outletId;
        if (state.splits.some((s) => s.status === BillSplitStatus.OPEN)) {
          throw domainError(
            ErrorCode.CONFLICT,
            'Session has active split bills. Settle via billSplitId or cancel the active splits first.',
            409,
          );
        }

        const targetBill = state.participantBills.find(
          (pb) =>
            (requestedParticipantId && pb.participantId === requestedParticipantId) ||
            (requestedParticipantDinerKey && pb.dinerKey === requestedParticipantDinerKey),
        );
        if (!targetBill) {
          throw domainError(ErrorCode.NOT_FOUND, 'Participant bill not found in this table session.', 404);
        }

        const targetOrderIds = new Set(targetBill.orderIds);
        const participantUnpaidOrders = state.unpaidOrderRows.filter((o) => targetOrderIds.has(o.id));
        expectedPayablePaise = targetBill.remainingBalancePaise;
        if (expectedPayablePaise <= 0 || participantUnpaidOrders.length === 0) {
          throw domainError(ErrorCode.CONFLICT, 'This guest bill is already settled.', 409);
        }
        if (tenderSumPaise !== expectedPayablePaise) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Tender sum (${tenderSumPaise} paise) must match guest bill balance (${expectedPayablePaise} paise).`,
            400,
          );
        }

        resolvedOrderId =
          participantUnpaidOrders.length === 1 ? participantUnpaidOrders[0]!.id : null;

        for (const t of normalizedTenders) {
          await db.query(
            `INSERT INTO payment_tenders (
               org_id, outlet_id, table_session_id, order_id, bill_split_id,
               method, amount_paise, reference_code, recorded_by_staff_id, notes
             )
             VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9)`,
            [
              orgId,
              resolvedOutletId,
              resolvedSessionId,
              resolvedOrderId,
              t.method,
              t.amountPaise,
              t.referenceCode,
              validActorUuid,
              dto.notes ?? `participant:${targetBill.dinerKey}`,
            ],
          );
        }

        settledOrderIds = await this.markOrdersSettledMultiTenderInTx(
          db,
          orgId,
          resolvedOutletId,
          participantUnpaidOrders,
          normalizedTenders,
          null,
        );
        if (settledOrderIds.length > 0) {
          await this.markPostpaidTableDirtyIfSettledInTx(db, orgId, settledOrderIds[0]!);
        }
        newRemainingBalancePaise = Math.max(
          0,
          state.totals.remainingBalancePaise - tenderSumPaise,
        );
      } else if (requestedSessionId) {
        const state = await this.deriveSessionBillStateInTx(db, orgId, requestedSessionId, {
          staffOutletId,
          forUpdate: true,
        });
        resolvedSessionId = requestedSessionId;
        resolvedOutletId = state.session.outletId;
        if (state.splits.some((s) => s.status === BillSplitStatus.OPEN)) {
          throw domainError(
            ErrorCode.CONFLICT,
            'Session has active split bills. Settle via billSplitId or cancel the active splits first.',
            409,
          );
        }
        expectedPayablePaise = state.totals.remainingBalancePaise;
        if (expectedPayablePaise <= 0) {
          throw domainError(ErrorCode.CONFLICT, 'Session bill is already settled.', 409);
        }
        if (tenderSumPaise !== expectedPayablePaise) {
          throw domainError(
            ErrorCode.VALIDATION_ERROR,
            `Tender sum (${tenderSumPaise} paise) must match remaining bill total (${expectedPayablePaise} paise).`,
            400,
          );
        }

        for (const t of normalizedTenders) {
          await db.query(
            `INSERT INTO payment_tenders (
               org_id, outlet_id, table_session_id, order_id, bill_split_id,
               method, amount_paise, reference_code, recorded_by_staff_id, notes
             )
             VALUES ($1, $2, $3, NULL, NULL, $4, $5, $6, $7, $8)`,
            [
              orgId,
              resolvedOutletId,
              resolvedSessionId,
              t.method,
              t.amountPaise,
              t.referenceCode,
              validActorUuid,
              dto.notes ?? null,
            ],
          );
        }

        await db.query(
          `UPDATE bill_splits SET status = 'CANCELLED', updated_at = now()
           WHERE org_id = $1 AND table_session_id = $2 AND status = 'OPEN'`,
          [orgId, resolvedSessionId],
        );
        settledOrderIds = await this.markOrdersSettledMultiTenderInTx(
          db,
          orgId,
          resolvedOutletId,
          state.unpaidOrderRows,
          normalizedTenders,
          null,
        );
        if (settledOrderIds.length > 0) {
          await this.markPostpaidTableDirtyIfSettledInTx(db, orgId, settledOrderIds[0]!);
        }
        newRemainingBalancePaise = 0;
      } else {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          'sessionId, orderId, or billSplitId is required.',
          400,
        );
      }

      await db.query(
        `INSERT INTO audit_logs (org_id, actor_id, actor_type, action, resource, resource_id, metadata)
         VALUES ($1, $2, 'staff', 'MULTI_TENDER_SETTLEMENT', $3, $4, $5::jsonb)`,
        [
          orgId,
          validActorUuid,
          resolvedSessionId ? 'table_session' : 'order',
          resolvedSessionId ?? resolvedOrderId,
          JSON.stringify({
            outlet_id: resolvedOutletId,
            session_id: resolvedSessionId,
            order_id: resolvedOrderId,
            bill_split_id: billSplitId,
            expected_payable_paise: expectedPayablePaise,
            settled_order_ids: settledOrderIds,
            tenders: normalizedTenders,
            notes: dto.notes ?? null,
          }),
        ],
      );

      await db.query(
        `INSERT INTO outbox_events (org_id, aggregate, aggregate_id, event_type, payload)
         VALUES ($1, $2, $3, 'payment.settled', $4::jsonb)`,
        [
          orgId,
          resolvedSessionId ? 'table' : 'order',
          resolvedSessionId ?? resolvedOrderId,
          JSON.stringify({
            outlet_id: resolvedOutletId,
            session_id: resolvedSessionId,
            order_id: resolvedOrderId,
            bill_split_id: billSplitId,
            paid_paise: tenderSumPaise,
            remaining_balance_paise: newRemainingBalancePaise,
            settled_order_ids: settledOrderIds,
          }),
        ],
      );

      return {
        settled: true,
        outletId: resolvedOutletId,
        sessionId: resolvedSessionId,
        orderId: resolvedOrderId,
        billSplitId,
        paidPaise: tenderSumPaise,
        remainingBalancePaise: newRemainingBalancePaise,
        settledOrderIds,
        tenders: normalizedTenders,
      };
    });
  }

  async generateCounterUpiQr(
    orgId: string,
    query: UpiQrQueryDto,
    staffOutletId?: string | null,
  ) {
    if (!orgId) throw domainError(ErrorCode.UNAUTHORIZED, 'Tenant context required.', 401);
    const requestedSessionId = query.sessionId ?? query.session_id ?? null;
    const requestedOutletId = query.outletId ?? query.outlet_id ?? null;
    const requestedSplitId = query.billSplitId ?? query.bill_split_id ?? null;
    const requestedAmountPaise = query.amountPaise ?? query.amount_paise ?? null;

    return withTenantContextRaw(orgId, async (db) => {
      let outlet: {
        id: string;
        name: string;
        upi_vpa: string | null;
        upi_merchant_name: string | null;
      } | null = null;
      let resolvedAmountPaise = requestedAmountPaise ? Number(requestedAmountPaise) : 0;
      let transactionNote = query.note?.trim() || 'Counter POS Bill';

      if (requestedSessionId) {
        const state = await this.deriveSessionBillStateInTx(db, orgId, requestedSessionId, {
          staffOutletId,
          forUpdate: false,
        });
        outlet = {
          id: state.session.outletId,
          name: state.session.outletName,
          upi_vpa: state.outletTaxConfig.upiVpa,
          upi_merchant_name: state.outletTaxConfig.upiMerchantName,
        };
        if (requestedSplitId) {
          const sp = state.splits.find((s) => s.id === requestedSplitId && s.status === 'OPEN');
          if (!sp) {
            throw domainError(ErrorCode.NOT_FOUND, 'Open bill split not found for session.', 404);
          }
          if (!resolvedAmountPaise) {
            resolvedAmountPaise = sp.amountPaise;
          }
        } else if (!resolvedAmountPaise) {
          resolvedAmountPaise = state.totals.remainingBalancePaise;
        }
        if (!query.note) {
          transactionNote = `Table ${state.session.tableNumber} Bill`;
        }
      } else if (requestedOutletId) {
        assertStaffOutletAccess(staffOutletId ?? undefined, requestedOutletId);
        const { rows } = await db.query<{
          id: string;
          name: string;
          upi_vpa: string | null;
          upi_merchant_name: string | null;
        }>(
          `SELECT id, name, upi_vpa, upi_merchant_name
           FROM outlets
           WHERE id = $1 AND org_id = $2
           LIMIT 1`,
          [requestedOutletId, orgId],
        );
        outlet = rows[0] ?? null;
        if (!outlet) throw domainError(ErrorCode.NOT_FOUND, 'Outlet not found.', 404);
      }

      if (!outlet) {
        throw domainError(ErrorCode.NOT_FOUND, 'Outlet context not found.', 404);
      }
      if (!outlet.upi_vpa || !outlet.upi_vpa.trim()) {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          'Counter UPI VPA is not configured for this outlet. Configure it in Owner Settings.',
          400,
        );
      }
      if (!Number.isInteger(resolvedAmountPaise) || resolvedAmountPaise <= 0) {
        throw domainError(
          ErrorCode.VALIDATION_ERROR,
          'A positive integer amountPaise is required to generate a counter UPI QR code.',
          400,
        );
      }

      const vpa = outlet.upi_vpa.trim();
      const merchantName = (outlet.upi_merchant_name || outlet.name || 'Restaurant').trim();
      const formattedAmount = (resolvedAmountPaise / 100).toFixed(2);
      const searchParams = new URLSearchParams({
        pa: vpa,
        pn: merchantName,
        am: formattedAmount,
        cu: 'INR',
        tn: transactionNote,
      });

      return {
        upiUri: `upi://pay?${searchParams.toString()}`,
        vpa,
        merchantName,
        amountPaise: resolvedAmountPaise,
        currency: 'INR',
        outletId: outlet.id,
      };
    });
  }
}

