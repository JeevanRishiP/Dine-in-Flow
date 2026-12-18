import { Controller, Post, Body, HttpCode, HttpStatus } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { Permission, ErrorCode } from '@dineflow/contracts';
import {
  Require,
  CurrentUser,
  type GuestSessionJwtPayload,
  type CustomerJwtPayload,
} from '../../common/decorators/auth.decorators.js';
import { domainError } from '../../common/errors/domain-error.js';
import { withTenantContextRaw } from '../../db/client.js';
import {
  assertCustomerAccessScope,
  toCustomerAccessScope,
} from '../../common/utils/ownership.utils.js';
import { getConfig } from '../../config/config.js';
import { getPhonePeCredentials } from './phonepe.adapter.js';
import { PaymentsService } from './payments.service.js';
import { pgUuid } from '../../common/utils/zod.utils.js';

export const SimulatePhonePeSandboxSchema = z
  .object({
    payment_id: pgUuid(),
    outcome: z.enum(['COMPLETED', 'FAILED']).default('COMPLETED'),
  })
  .strict();

export class SimulatePhonePeSandboxDto extends createZodDto(SimulatePhonePeSandboxSchema) {}

/**
 * Dev-only PhonePe Sandbox Simulator Controller.
 *
 * Strictly blocked in NODE_ENV === 'production' or PHONEPE_ENV !== 'SANDBOX'.
 * Requires caller GUEST_SESSION ownership of the payment/order and executes
 * the real signed webhook pipeline (`handleWebhook('phonepe', ...)`) so order
 * confirmation, kitchen scheduling, outbox events, and GST invoices run authentically.
 */
@Controller('dev/phonepe-sandbox')
export class PhonePeSandboxController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('simulate')
  @Require(Permission.GUEST_SESSION)
  @HttpCode(HttpStatus.OK)
  async simulateSandboxPayment(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Body() dto: SimulatePhonePeSandboxDto,
  ) {
    const cfg = getConfig();
    if (cfg.NODE_ENV === 'production' || cfg.PHONEPE_ENV !== 'SANDBOX') {
      throw domainError(
        ErrorCode.FORBIDDEN,
        'PhonePe Sandbox Simulator is strictly disabled outside non-production SANDBOX mode.',
        403,
      );
    }

    const paymentRow = await withTenantContextRaw(user.org, async (db) => {
      const { rows } = await db.query<{
        id: string;
        org_id: string;
        order_id: string;
        status: string;
        provider: string;
        provider_order_id: string | null;
        amount_paise: string | number;
        session_id: string;
        customer_id: string | null;
        session_customer_id: string | null;
        temp_customer_id?: string | null;
        session_temp_customer_id?: string | null;
        table_sharing_mode?: string | null;
      }>(
        `SELECT p.id, p.org_id, p.order_id, p.status, p.provider, p.provider_order_id, p.amount_paise,
                o.session_id, o.customer_id, ts.customer_id AS session_customer_id,
                o.temp_customer_id, ts.temp_customer_id AS session_temp_customer_id,
                ou.table_sharing_mode
         FROM payments p
         JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
         LEFT JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
         LEFT JOIN outlets ou ON ou.id = o.outlet_id AND ou.org_id = o.org_id
         WHERE p.id = $1 AND p.org_id = $2`,
        [dto.payment_id, user.org],
      );
      const row = rows[0];
      if (!row) {
        throw domainError(ErrorCode.NOT_FOUND, 'Payment not found.', 404);
      }
      assertCustomerAccessScope(toCustomerAccessScope(user), row);
      return row;
    });

    if (paymentRow.provider !== 'phonepe' || !paymentRow.provider_order_id) {
      throw domainError(
        ErrorCode.VALIDATION_ERROR,
        'Sandbox simulator only supports pending PhonePe payments.',
        400,
      );
    }

    if (paymentRow.status === 'PAID') {
      return {
        success: true,
        paymentId: paymentRow.id,
        orderId: paymentRow.order_id,
        status: 'PAID',
        settled: true,
      };
    }

    const tenantCreds = await this.paymentsService.getTenantPaymentCredentials(user.org);
    const { merchantId, saltKey, saltIndex } = getPhonePeCredentials(tenantCreds);

    // node-pg returns bigint as string ("585700"); coerce cleanly to integer paise
    const amountPaise = Number(paymentRow.amount_paise);
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
      throw domainError(ErrorCode.VALIDATION_ERROR, 'Invalid payment amount for sandbox simulation.', 400);
    }

    const isSuccess = dto.outcome === 'COMPLETED';
    const simTxnId = `SIM_${crypto.randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`;
    const innerPayload = {
      success: isSuccess,
      code: isSuccess ? 'PAYMENT_SUCCESS' : 'PAYMENT_ERROR',
      message: isSuccess ? 'Sandbox payment simulated successfully' : 'Sandbox payment declined by tester',
      data: {
        merchantId,
        merchantTransactionId: paymentRow.provider_order_id,
        transactionId: simTxnId,
        amount: amountPaise,
        state: isSuccess ? 'COMPLETED' : 'FAILED',
        responseCode: isSuccess ? 'SUCCESS' : 'FAILURE',
        paymentInstrument: { type: 'UPI' },
      },
    };

    const responseB64 = Buffer.from(JSON.stringify(innerPayload), 'utf8').toString('base64');
    const checksum = crypto
      .createHash('sha256')
      .update(responseB64 + saltKey)
      .digest('hex');
    const xVerify = `${checksum}###${saltIndex}`;
    const rawBody = Buffer.from(JSON.stringify({ response: responseB64 }), 'utf8');

    await this.paymentsService.handleWebhook('phonepe', rawBody, { 'x-verify': xVerify }, user.org);

    // Verify committed database state rather than blindly assuming webhook succeeded
    const postState = await withTenantContextRaw(user.org, async (db) => {
      const { rows } = await db.query<{
        payment_status: string;
        order_status: string;
        order_payment_status: string;
      }>(
        `SELECT p.status::text AS payment_status,
                o.status::text AS order_status,
                o.payment_status::text AS order_payment_status
         FROM payments p
         JOIN orders o ON o.id = p.order_id AND o.org_id = p.org_id
         WHERE p.id = $1 AND p.org_id = $2`,
        [paymentRow.id, user.org],
      );
      return rows[0];
    });

    const settled =
      postState?.payment_status === 'PAID' &&
      postState?.order_payment_status === 'PAID' &&
      !['PAYMENT_EXPIRED', 'PAYMENT_CANCELLED', 'CANCELLED', 'AWAITING_PAYMENT'].includes(postState.order_status);

    if (isSuccess && !settled) {
      throw domainError(
        ErrorCode.PAYMENT_FAILED,
        `Sandbox payment could not settle order (payment=${postState?.payment_status ?? 'UNKNOWN'}, order=${postState?.order_status ?? 'UNKNOWN'}). Please place a fresh order.`,
        409,
      );
    }

    return {
      success: isSuccess ? settled : true,
      paymentId: paymentRow.id,
      orderId: paymentRow.order_id,
      status: postState?.payment_status ?? (isSuccess ? 'PAID' : 'FAILED'),
      orderStatus: postState?.order_status,
      settled,
      transactionId: simTxnId,
    };
  }
}
