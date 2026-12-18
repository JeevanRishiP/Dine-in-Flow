/**
 * Payments Controllers
 *
 * ConsolePaymentsController — staff-facing payment initiation + refunds.
 * PublicWebhookController   — raw signature-verified webhook endpoints (no auth).
 *
 * CRITICAL: Webhook endpoints use `@RawBody()` via Fastify's `addContentTypeParser`
 * to get the raw Buffer BEFORE NestJS parses the body. This is mandatory for
 * PhonePe and Razorpay signature verification (AGENTS §2 rule 9).
 *
 * NEEDS_HUMAN_REVIEW: permissions on payment:create and refunds:create
 */

import {
  Controller,
  Post,
  Get,
  Param,
  Query,
  Body,
  Req,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { PaymentsService } from './payments.service.js';
import {
  toCustomerAccessScope,
} from '../../common/utils/ownership.utils.js';
import { resolveScopedOutletId } from '../../common/utils/outlet-scope.utils.js';
import {
  CreateBillSplitsDto,
  CreatePaymentDto,
  CreateRefundDto,
  MergeBillsDto,
  ReconcileReturnQueryDto,
  SettleMultiTenderDto,
  UpiQrQueryDto,
} from './payments.dto.js';
import {
  Require,
  CurrentUser,
  Public,
  type StaffJwtPayload,
  type CustomerJwtPayload,
  type GuestSessionJwtPayload,
} from '../../common/decorators/auth.decorators.js';
import { ErrorCode, FeatureKey, Permission } from '@dineflow/contracts';
import { RequireFeature } from '../entitlements/require-feature.decorator.js';
import { domainError } from '../../common/errors/domain-error.js';
import { isCustomerPayAtCounterEnabled } from '../../config/config.js';

// ──────────────────────────────────────────────────────────────
// Console (Staff) Controller
// ──────────────────────────────────────────────────────────────

@Controller('console/payments')
export class ConsolePaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  /**
   * POST /console/payments
   * Create a payment for an order. The amount is ALWAYS derived from the order
   * server-side; the client MUST NOT send amount_paise.
   *
   * NEEDS_HUMAN_REVIEW: permission — PAYMENT_CREATE
   */
  @Post()
  @Require(Permission.PAYMENT_MARK_PAID)
  @HttpCode(HttpStatus.CREATED)
  createPayment(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: CreatePaymentDto,
  ) {
    return this.paymentsService.createPayment(user.org, dto, user.sub, 'STAFF', undefined, user.outletId ?? undefined);
  }

  /**
   * GET /console/payments
   * Lists payments for org and optional outlet.
   */
  @Get()
  @Require(Permission.PAYMENT_READ)
  listPayments(
    @CurrentUser() user: StaffJwtPayload,
    @Query('outlet_id') outletId?: string,
    @Query('status') status?: string,
  ) {
    const scopedOutlet = resolveScopedOutletId(user.outletId, outletId);
    return this.paymentsService.listPayments(user.org, scopedOutlet, status);
  }

  /**
   * GET /console/payments/invoices
   * Lists tax invoices for org and optional outlet.
   */
  @Get('invoices')
  @Require(Permission.PAYMENT_READ)
  listInvoices(
    @CurrentUser() user: StaffJwtPayload,
    @Query('outlet_id') outletId?: string,
  ) {
    const scopedOutlet = resolveScopedOutletId(user.outletId, outletId);
    return this.paymentsService.listInvoices(user.org, scopedOutlet);
  }

  /**
   * GET /console/payments/invoices/:id
   * Get tax invoice by id.
   */
  @Get('invoices/:id')
  @Require(Permission.PAYMENT_READ)
  getInvoice(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
  ) {
    return this.paymentsService.getInvoice(user.org, id, user.outletId ?? undefined);
  }

  /**
   * GET /console/payments/reconciliation-flags
   * Lists payment reconciliation flags (e.g. late webhooks after order expiry)
   */
  @Get('reconciliation-flags')
  @Require(Permission.PAYMENT_READ)
  listReconciliationFlags(
    @CurrentUser() user: StaffJwtPayload,
    @Query('outlet_id') outletId?: string,
    @Query('status') status?: string,
  ) {
    const scopedOutlet = resolveScopedOutletId(user.outletId, outletId);
    return this.paymentsService.listReconciliationFlags(user.org, scopedOutlet, status);
  }

  /**
   * POST /console/payments/reconciliation-flags/:id/resolve
   * Marks a reconciliation flag resolved after staff handles manual cash/counter refund.
   */
  @Post('reconciliation-flags/:id/resolve')
  @Require(Permission.PAYMENT_REFUND)
  @HttpCode(HttpStatus.OK)
  resolveReconciliationFlag(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') id: string,
  ) {
    return this.paymentsService.resolveReconciliationFlag(user.org, id, user.sub, user.outletId ?? undefined);
  }

  /**
   * GET /console/payments/sessions/:sessionId/bill
   * Consolidated session bill with server GST breakdown, active splits, and tenders.
   */
  @Get('sessions/:sessionId/bill')
  @Require(Permission.PAYMENT_READ)
  getSessionBill(
    @CurrentUser() user: StaffJwtPayload,
    @Param('sessionId') sessionId: string,
  ) {
    return this.paymentsService.getSessionBill(
      user.org,
      sessionId,
      user.outletId ?? undefined,
    );
  }

  /**
   * POST /console/payments/sessions/:sessionId/splits
   * Create EQUAL, BY_ITEMS, or CUSTOM_AMOUNT bill splits summing strictly to remaining payable balance.
   */
  @Post('sessions/:sessionId/splits')
  @Require(Permission.PAYMENT_MARK_PAID)
  @RequireFeature(FeatureKey.SPLIT_MERGE_BILLING)
  @HttpCode(HttpStatus.OK)
  createSessionBillSplits(
    @CurrentUser() user: StaffJwtPayload,
    @Param('sessionId') sessionId: string,
    @Body() dto: CreateBillSplitsDto,
  ) {
    return this.paymentsService.createSessionBillSplits(
      user.org,
      sessionId,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  /**
   * POST /console/payments/sessions/:sessionId/merge-bills
   * Consolidates open orders from one or more source table sessions into the target session.
   */
  @Post('sessions/:sessionId/merge-bills')
  @Require(Permission.PAYMENT_MARK_PAID)
  @RequireFeature(FeatureKey.SPLIT_MERGE_BILLING)
  @HttpCode(HttpStatus.OK)
  mergeSessionBills(
    @CurrentUser() user: StaffJwtPayload,
    @Param('sessionId') sessionId: string,
    @Body() dto: MergeBillsDto,
  ) {
    return this.paymentsService.mergeSessionBills(
      user.org,
      sessionId,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  /**
   * POST /console/payments/settle-multi-tender
   * Records split/multi-tender counter payments with strict integer-paise equality.
   */
  @Post('settle-multi-tender')
  @Require(Permission.PAYMENT_MARK_PAID)
  @HttpCode(HttpStatus.OK)
  settleMultiTender(
    @CurrentUser() user: StaffJwtPayload,
    @Body() dto: SettleMultiTenderDto,
  ) {
    return this.paymentsService.settleMultiTender(
      user.org,
      user.sub,
      dto,
      user.outletId ?? undefined,
    );
  }

  /**
   * GET /console/payments/upi-qr
   * Generates an exact-amount Counter POS UPI QR URI using the outlet's DB-configured upi_vpa.
   */
  @Get('upi-qr')
  @Require(Permission.PAYMENT_MARK_PAID)
  generateCounterUpiQr(
    @CurrentUser() user: StaffJwtPayload,
    @Query() query: UpiQrQueryDto,
  ) {
    return this.paymentsService.generateCounterUpiQr(
      user.org,
      query,
      user.outletId ?? undefined,
    );
  }

  /**
   * GET /console/payments/:id
   */
  @Get(':id')
  @Require(Permission.PAYMENT_READ)
  getPayment(@CurrentUser() user: StaffJwtPayload, @Param('id') id: string) {
    return this.paymentsService.getPayment(user.org, id, undefined, user.outletId ?? undefined);
  }

  /**
   * POST /console/payments/:id/refund
   * Partial or full refund. Only OWNER/MANAGER (AGENTS §2, ARCH §12 permission matrix).
   *
   * NEEDS_HUMAN_REVIEW: refund permission, partial refund guards
   */
  @Post(':id/refund')
  @Require(Permission.REFUND_CREATE)
  @HttpCode(HttpStatus.CREATED)
  createRefund(
    @CurrentUser() user: StaffJwtPayload,
    @Param('id') paymentId: string,
    @Body() dto: CreateRefundDto,
  ) {
    return this.paymentsService.createRefund(user.org, paymentId, dto, user.sub, user.outletId ?? undefined);
  }
}

// ──────────────────────────────────────────────────────────────
// Public Webhook Controller — NO AUTH, signature verified only
// ──────────────────────────────────────────────────────────────

/**
 * Webhook endpoints MUST:
 *  1. Receive raw body Buffer (not parsed JSON) for signature verification.
 *  2. Insert into webhook_inbox immediately (idempotency guaranteed by UNIQUE index).
 *  3. Return 200 quickly; processing is async.
 *  4. Never reject based on a duplicate event_id (already handled by UNIQUE + idempotent logic).
 *
 * To receive raw body in Fastify, the main.ts must register:
 *   app.addContentTypeParser('application/json', { parseAs: 'buffer' }, ...)
 *   for webhook routes only.
 *
 * Reference: ARCH §11 (webhook rules), AGENTS §2 rule 9
 */
@Controller()
export class PublicWebhookController {
  constructor(private readonly paymentsService: PaymentsService) {}

  /**
   * POST /webhooks/phonepe & POST /payments/phonepe/webhook
   * PhonePe S2S callback — receives payment status updates.
   */
  @Post(['webhooks/phonepe', 'payments/phonepe/webhook'])
  @Public()
  @HttpCode(HttpStatus.OK)
  async phonePeWebhook(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const rawBody = req.rawBody as Buffer | undefined;
    if (!rawBody) {
      await reply.status(400).send({ error: 'Raw body not available.' });
      return;
    }
    const headers = req.headers as Record<string, string | string[] | undefined>;
    const result = await this.paymentsService.handleWebhook('phonepe', rawBody, headers);
    await reply.send(result);
  }

  /**
   * POST /webhooks/razorpay & POST /payments/razorpay/webhook
   * Razorpay event webhook — receives payment.captured, payment.failed, etc.
   */
  @Post(['webhooks/razorpay', 'payments/razorpay/webhook'])
  @Public()
  @HttpCode(HttpStatus.OK)
  async razorpayWebhook(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const rawBody = req.rawBody as Buffer | undefined;
    if (!rawBody) {
      await reply.status(400).send({ error: 'Raw body not available.' });
      return;
    }
    const headers = req.headers as Record<string, string | string[] | undefined>;
    const result = await this.paymentsService.handleWebhook('razorpay', rawBody, headers);
    await reply.send(result);
  }
}

/**
 * Customer Payments Controller — allows authenticated table-session guests or signed-in
 * customers to initiate online payments, request pay-at-counter bills, and verify status.
 *
 * SECURITY (P0): Never expose simulate-success endpoints on the public API and never let
 * customer callers mark CASH/PAY_AT_COUNTER orders as PAID.
 * Reference: ARCH §11, AGENTS §2 rules 2, 4, 9
 */
@Controller('customer/payments')
export class CustomerPaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post()
  @Require(Permission.GUEST_SESSION)
  @HttpCode(HttpStatus.CREATED)
  async createPayment(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Body() dto: CreatePaymentDto,
  ) {
    if (
      !isCustomerPayAtCounterEnabled() &&
      ['CASH', 'DIRECT_UPI_STAFF', 'PAY_AT_COUNTER'].includes(dto.method)
    ) {
      throw domainError(
        ErrorCode.FORBIDDEN,
        'Pay Cash at Counter / Pay Later is coming soon. Please pay online via UPI.',
        403,
      );
    }
    return this.paymentsService.createPayment(
      user.org,
      dto,
      user.sub,
      'CUSTOMER',
      toCustomerAccessScope(user),
    );
  }

  @Get('verify-order')
  @Require(Permission.GUEST_SESSION)
  verifyPaymentByOrder(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Query('orderId') orderId: string,
  ) {
    return this.paymentsService.verifyPaymentByOrder(user.org, orderId, toCustomerAccessScope(user));
  }

  @Get(':id/verify')
  @Require(Permission.GUEST_SESSION)
  verifyPaymentStatus(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Param('id') id: string,
  ) {
    return this.paymentsService.verifyPaymentStatus(user.org, id, toCustomerAccessScope(user));
  }

  @Get(':id')
  @Require(Permission.GUEST_SESSION)
  getPayment(
    @CurrentUser() user: GuestSessionJwtPayload | CustomerJwtPayload,
    @Param('id') id: string,
  ) {
    return this.paymentsService.getPayment(user.org, id, toCustomerAccessScope(user));
  }
}

/**
 * Public Gateway Return Controller — reconciles a transaction using the (orderId, merchantTransactionId)
 * pair when PhonePe redirects back into a new tab / mobile browser without sessionStorage.
 * Never trusts redirect status alone: queries PhonePe/Razorpay server-side before returning status.
 */
@Controller('public/payments')
export class PublicPaymentsReturnController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Get('reconcile-return')
  @Public()
  reconcileReturn(@Query() query: ReconcileReturnQueryDto) {
    return this.paymentsService.reconcilePublicReturn(query.orderId, query.merchantTransactionId);
  }
}
