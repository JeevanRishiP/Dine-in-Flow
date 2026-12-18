/**
 * PhonePe Payment Gateway Adapter — UPI payments (UPI intent, UPI QR, collect).
 *
 * Routes: all UPI and UPI_INTENT payment methods (user spec).
 * Mode:   Sandbox (https://api-preprod.phonepe.com/apis/pg-sandbox) by default in dev;
 *         PRODUCTION (https://api.phonepe.com/apis/hermes) via PHONEPE_ENV.
 *
 * Key design decisions:
 *  - createPayment: initiates a Standard Checkout transaction on PhonePe PG API;
 *    supports tenant-scoped credentials if configured on the organization.
 *  - verifyWebhook: validates X-VERIFY checksum on the raw body (<hash>###<index>);
 *    strictly verifies saltIndex matches expected credentials.
 *  - fetchPayment: queries PhonePe order status check API for real-time reconciliation.
 *  - refund: PhonePe refund API with idempotencyKey.
 *
 * Reference: ARCH §11 (PaymentProvider interface), AGENTS §2 rule 9
 */

import crypto from 'node:crypto';
import { Logger } from '@nestjs/common';
import { getConfig } from '../../config/config.js';
import { domainError } from '../../common/errors/domain-error.js';
import { ErrorCode } from '@dineflow/contracts';
import type {
  PaymentProvider,
  CreatePaymentInput,
  CreatePaymentResult,
  NormalizedEvent,
  NormalizedPayment,
  NormalizedRefund,
  RefundInput,
  TenantPaymentCredentials,
} from './payment-provider.interface.js';

const logger = new Logger('PhonePeAdapter');

// Map PhonePe state strings → our normalized status
const STATE_MAP: Record<string, 'PENDING' | 'PAID' | 'FAILED'> = {
  PENDING:         'PENDING',
  COMPLETED:       'PAID',
  SUCCESS:         'PAID',
  PAYMENT_SUCCESS: 'PAID',
  FAILED:          'FAILED',
  EXPIRED:         'FAILED',
  CANCELLED:       'FAILED',
};

export interface PhonePeCredentials {
  merchantId: string;
  saltKey: string;
  saltIndex: number;
}

function getPhonePeBaseUrl(): string {
  const cfg = getConfig();
  return cfg.PHONEPE_ENV === 'PRODUCTION'
    ? 'https://api.phonepe.com/apis/hermes'
    : 'https://api-preprod.phonepe.com/apis/pg-sandbox';
}

/**
 * Resolve PhonePe credentials with tenant override support:
 * 1. Checks tenant-specific credentials if provided (e.g. from organization settings)
 * 2. Falls back to global environment configuration
 */
export function getPhonePeCredentials(tenantCreds?: Partial<PhonePeCredentials> | TenantPaymentCredentials): PhonePeCredentials {
  const cfg = getConfig();
  const defaultSaltIndex = cfg.PHONEPE_SALT_INDEX ?? cfg.PHONEPE_CLIENT_VERSION ?? 1;

  const merchantId = tenantCreds?.merchantId || cfg.PHONEPE_CLIENT_ID || 'PGTESTPAYUAT86';
  const saltKey = tenantCreds?.saltKey || cfg.PHONEPE_CLIENT_SECRET || '96434309-7796-489d-8924-ab56988a6076';
  const saltIndex =
    tenantCreds?.saltIndex !== undefined && !isNaN(Number(tenantCreds.saltIndex))
      ? Number(tenantCreds.saltIndex)
      : defaultSaltIndex;

  return { merchantId, saltKey, saltIndex };
}

export function validateSafeGatewayUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw domainError(ErrorCode.PAYMENT_FAILED, 'Invalid payment gateway redirect URL.', 502);
  }
  const isProd = process.env['NODE_ENV'] === 'production';
  const isLocalHttp =
    !isProd &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw domainError(ErrorCode.PAYMENT_FAILED, 'Unsafe non-HTTPS payment gateway redirect URL.', 502);
  }
  return parsed.toString();
}

export function buildPhonePeReturnUrl(
  baseOrCustomUrl: string,
  orderId: string,
  merchantOrderId: string,
): string {
  const target = (baseOrCustomUrl || '').trim();
  const base = target.includes('/payment/phonepe/return')
    ? target
    : `${target.replace(/\/+$/, '')}/payment/phonepe/return`;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}orderId=${encodeURIComponent(orderId)}&merchantTransactionId=${encodeURIComponent(merchantOrderId)}`;
}

export function buildSandboxUpiUri(
  merchantId: string,
  merchantOrderId: string,
  amountPaise: number,
): string {
  const amountRupees = (amountPaise / 100).toFixed(2);
  return `upi://pay?pa=${encodeURIComponent(`${merchantId}@ybl`)}&pn=${encodeURIComponent('DineFlow Bistro')}&tr=${encodeURIComponent(merchantOrderId)}&tn=${encodeURIComponent('DineFlow Order')}&am=${amountRupees}&cu=INR`;
}

/** Parse paise integer cleanly whether gateway/PG returns number or bigint numeric string. */
export function parseIntegerPaise(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 0;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
}

export const PhonePeAdapter: PaymentProvider = {
  name: 'phonepe',

  // ─── Create Payment ─────────────────────────────────────────────────────────

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    const cfg = getConfig();
    const { merchantId, saltKey, saltIndex } = getPhonePeCredentials(input.tenantCredentials);
    const baseUrl = getPhonePeBaseUrl();
    const isSandbox = cfg.PHONEPE_ENV !== 'PRODUCTION';

    // Use idempotencyKey as merchantTransactionId (stable, unique per payment attempt)
    const merchantOrderId = input.idempotencyKey;
    const returnUrl = buildPhonePeReturnUrl(
      input.returnUrl || cfg.APP_BASE_URL,
      input.orderId,
      merchantOrderId,
    );
    const webhookBase = cfg.WEBHOOK_PUBLIC_URL || cfg.APP_BASE_URL;
    const callbackUrl = `${webhookBase}/v1/webhooks/phonepe`;
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const sandboxUpiString = isSandbox
      ? buildSandboxUpiUri(merchantId, merchantOrderId, input.amountPaise)
      : undefined;

    const payload = {
      merchantId,
      merchantTransactionId: merchantOrderId,
      merchantUserId: `CUST_${input.orderId.replace(/-/g, '').slice(0, 16)}`,
      amount: input.amountPaise, // PhonePe accepts integer paise
      redirectUrl: returnUrl,
      redirectMode: 'REDIRECT',
      callbackUrl,
      paymentInstrument: {
        type: 'PAY_PAGE',
      },
    };

    const base64Payload = Buffer.from(JSON.stringify(payload)).toString('base64');
    const stringToHash = base64Payload + '/pg/v1/pay' + saltKey;
    const sha256 = crypto.createHash('sha256').update(stringToHash).digest('hex');
    const xVerify = `${sha256}###${saltIndex}`;

    logger.log(
      `Initiating PhonePe payment: merchantId=${merchantId} merchantTransactionId=${merchantOrderId} amount=${input.amountPaise} paise saltIndex=${saltIndex}`,
    );

    const maxAttempts = 3;
    let lastErrorMessage = 'Unable to reach PhonePe gateway.';

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await fetch(`${baseUrl}/pg/v1/pay`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-VERIFY': xVerify,
            'accept': 'application/json',
          },
          body: JSON.stringify({ request: base64Payload }),
          signal: AbortSignal.timeout(8000),
        });

        const json = (await res.json().catch(() => ({}))) as {
          success?: boolean;
          code?: string;
          message?: string;
          data?: {
            instrumentResponse?: {
              redirectInfo?: {
                url?: string;
              };
            };
          };
        };

        if (json.success && json.data?.instrumentResponse?.redirectInfo?.url) {
          const redirectUrl = validateSafeGatewayUrl(json.data.instrumentResponse.redirectInfo.url);
          logger.log(`PhonePe Sandbox payment URL generated: ${redirectUrl}`);

          return {
            providerOrderId: merchantOrderId,
            checkoutPayload: {
              provider: 'phonepe',
              method: 'UPI',
              redirectUrl,
              merchantOrderId,
              amountPaise: input.amountPaise,
              expiresAt,
              sandboxMode: isSandbox,
              ...(sandboxUpiString ? { upiString: sandboxUpiString } : {}),
            },
          };
        }

        const errCode = String(json.code || '').toUpperCase();
        lastErrorMessage = json.message || json.code || `HTTP ${res.status}`;
        const isTransient =
          res.status >= 500 ||
          res.status === 429 ||
          errCode === 'TOO_MANY_REQUESTS' ||
          errCode === 'INTERNAL_SERVER_ERROR';

        if (!isTransient || attempt === maxAttempts) {
          logger.error(`PhonePe initiate payment failed (attempt ${attempt}/${maxAttempts}): ${lastErrorMessage}`);
          throw domainError(
            ErrorCode.PAYMENT_FAILED,
            `PhonePe initiate payment failed: ${lastErrorMessage}`,
            502,
          );
        }
        logger.warn(`PhonePe transient error on attempt ${attempt}/${maxAttempts} (${lastErrorMessage}); retrying...`);
      } catch (err: any) {
        if (err?.status === 502 && err?.code === ErrorCode.PAYMENT_FAILED) {
          throw err;
        }
        lastErrorMessage = err instanceof Error ? err.message : String(err);
        if (attempt === maxAttempts) {
          logger.error(`PhonePe initiate payment error (attempt ${attempt}/${maxAttempts}): ${lastErrorMessage}`);
          throw domainError(
            ErrorCode.PAYMENT_FAILED,
            `PhonePe initiate payment failed: ${lastErrorMessage}`,
            502,
          );
        }
        logger.warn(`PhonePe network/timeout on attempt ${attempt}/${maxAttempts} (${lastErrorMessage}); retrying...`);
      }

      if (process.env['NODE_ENV'] !== 'test') {
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      }
    }

    throw domainError(
      ErrorCode.PAYMENT_FAILED,
      `PhonePe initiate payment failed: ${lastErrorMessage}`,
      502,
    );
  },

  // ─── Verify Webhook ─────────────────────────────────────────────────────────

  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    tenantCredentials?: Partial<PhonePeCredentials> | TenantPaymentCredentials,
  ): { valid: boolean; eventId: string; event: NormalizedEvent } {
    const { saltKey, saltIndex } = getPhonePeCredentials(tenantCredentials);

    const xVerifyHeader = headers['x-verify'] ?? headers['X-VERIFY'];
    const xVerify = Array.isArray(xVerifyHeader) ? xVerifyHeader[0] : xVerifyHeader;

    if (!xVerify) {
      logger.warn('PhonePe webhook missing X-VERIFY header');
      return { valid: false, eventId: '', event: buildEmptyEvent() };
    }

    // PhonePe S2S spec format: <sha256_hash>###<salt_index>
    const parts = xVerify.split('###');
    if (parts.length !== 2) {
      logger.warn('PhonePe webhook X-VERIFY header malformed (expected <hash>###<index>)');
      return { valid: false, eventId: '', event: buildEmptyEvent() };
    }

    const receivedHash = (parts[0] ?? '').trim().toLowerCase();
    const receivedIndexStr = (parts[1] ?? '').trim();
    const receivedIndex = parseInt(receivedIndexStr, 10);

    // Strict validation of received saltIndex against expected saltIndex
    if (isNaN(receivedIndex) || receivedIndex !== saltIndex) {
      logger.warn(
        `PhonePe webhook salt index mismatch: received '${receivedIndexStr}', expected '${saltIndex}'`,
      );
      return { valid: false, eventId: '', event: buildEmptyEvent() };
    }

    let parsedBody: { response?: string };
    try {
      parsedBody = JSON.parse(rawBody.toString('utf8'));
    } catch {
      logger.warn('PhonePe webhook body is not valid JSON');
      return { valid: false, eventId: '', event: buildEmptyEvent() };
    }

    const responseB64 = parsedBody.response;
    if (!responseB64) {
      logger.warn('PhonePe webhook body missing "response" base64 field');
      return { valid: false, eventId: '', event: buildEmptyEvent() };
    }

    // Verify SHA256 checksum: sha256(responseB64 + saltKey) using constant-time comparison
    const expectedHash = crypto
      .createHash('sha256')
      .update(responseB64 + saltKey)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedHash, 'hex');
    const receivedBuf = /^[0-9a-f]+$/i.test(receivedHash)
      ? Buffer.from(receivedHash, 'hex')
      : Buffer.alloc(0);

    if (
      expectedBuf.length === 0 ||
      expectedBuf.length !== receivedBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, receivedBuf)
    ) {
      logger.warn('PhonePe webhook signature checksum mismatch');
      return { valid: false, eventId: '', event: buildEmptyEvent() };
    }

    // Decode and parse payload
    let decodedJson: {
      success?: boolean;
      code?: string;
      data?: {
        merchantTransactionId?: string;
        transactionId?: string;
        amount?: number;
        state?: string;
      };
    };
    try {
      decodedJson = JSON.parse(Buffer.from(responseB64, 'base64').toString('utf8'));
    } catch {
      logger.warn('PhonePe webhook decoded payload is not valid JSON');
      return { valid: false, eventId: '', event: buildEmptyEvent() };
    }

    const data = decodedJson.data || {};
    const merchantTransactionId = data.merchantTransactionId || '';
    const state = data.state || decodedJson.code || 'PENDING';
    const amount = parseIntegerPaise(data.amount);
    const uniqueEventId = data.transactionId
      ? `${merchantTransactionId}:${state}:${data.transactionId}`
      : `${merchantTransactionId}:${state}`;

    const normalizedEvent: NormalizedEvent = {
      eventId: uniqueEventId,
      providerOrderId: merchantTransactionId,
      providerPaymentId: data.transactionId,
      status: STATE_MAP[state] ?? 'PENDING',
      amountPaise: amount,
      currency: 'INR',
      method: 'UPI',
      raw: decodedJson,
    };

    logger.log(
      `PhonePe webhook verified: orderId=${merchantTransactionId} status=${normalizedEvent.status} saltIndex=${saltIndex}`,
    );
    return { valid: true, eventId: uniqueEventId, event: normalizedEvent };
  },

  // ─── Fetch Payment (Reconciliation) ─────────────────────────────────────────

  async fetchPayment(
    providerOrderId: string,
    tenantCredentials?: Partial<PhonePeCredentials> | TenantPaymentCredentials,
  ): Promise<NormalizedPayment> {
    const { merchantId, saltKey, saltIndex } = getPhonePeCredentials(tenantCredentials);
    const baseUrl = getPhonePeBaseUrl();

    const path = `/pg/v1/status/${merchantId}/${providerOrderId}`;
    const stringToHash = path + saltKey;
    const sha256 = crypto.createHash('sha256').update(stringToHash).digest('hex');
    const xVerify = `${sha256}###${saltIndex}`;

    logger.log(`Querying PhonePe payment status: ${providerOrderId} (merchantId=${merchantId})`);

    const res = await fetch(`${baseUrl}${path}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-VERIFY': xVerify,
        'X-MERCHANT-ID': merchantId,
        'accept': 'application/json',
      },
    });

    if (res.status === 204 || !res.ok) {
      logger.warn(`PhonePe status returned HTTP ${res.status} for ${providerOrderId}`);
      return {
        providerOrderId,
        status: 'PENDING',
        amountPaise: 0,
        currency: 'INR',
      };
    }

    let json: {
      success?: boolean;
      code?: string;
      data?: {
        state?: string;
        amount?: number;
      };
    };
    try {
      json = (await res.json()) as any;
    } catch {
      return {
        providerOrderId,
        status: 'PENDING',
        amountPaise: 0,
        currency: 'INR',
      };
    }

    const data = json.data || {};
    const state = data.state || json.code || 'PENDING';
    const amount = parseIntegerPaise(data.amount);

    logger.log(`PhonePe status for ${providerOrderId}: state=${state}`);

    return {
      providerOrderId,
      status: STATE_MAP[state] ?? 'PENDING',
      amountPaise: amount,
      currency: 'INR',
    };
  },

  // ─── Refund ─────────────────────────────────────────────────────────────────

  async refund(
    input: RefundInput,
    tenantCredentials?: Partial<PhonePeCredentials> | TenantPaymentCredentials,
  ): Promise<NormalizedRefund> {
    const { merchantId, saltKey, saltIndex } = getPhonePeCredentials(tenantCredentials ?? input.tenantCredentials);
    const baseUrl = getPhonePeBaseUrl();

    const refundTransactionId = input.idempotencyKey;
    const payload = {
      merchantId,
      merchantUserId: 'CUST_REFUND',
      originalTransactionId: input.providerPaymentId,
      merchantTransactionId: refundTransactionId,
      amount: input.amountPaise,
      callbackUrl: `${getConfig().WEBHOOK_PUBLIC_URL || getConfig().APP_BASE_URL}/v1/webhooks/phonepe`,
    };

    const base64Payload = Buffer.from(JSON.stringify(payload)).toString('base64');
    const stringToHash = base64Payload + '/pg/v1/refund' + saltKey;
    const sha256 = crypto.createHash('sha256').update(stringToHash).digest('hex');
    const xVerify = `${sha256}###${saltIndex}`;

    const res = await fetch(`${baseUrl}/pg/v1/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VERIFY': xVerify,
        'accept': 'application/json',
      },
      body: JSON.stringify({ request: base64Payload }),
    });

    const json = (await res.json()) as {
      success?: boolean;
      data?: { state?: string };
    };

    const isSuccess = json.success && json.data?.state === 'COMPLETED';

    return {
      providerRefundId: refundTransactionId,
      status: isSuccess ? 'SUCCEEDED' : 'PENDING',
      amountPaise: input.amountPaise,
    };
  },
};

function buildEmptyEvent(): NormalizedEvent {
  return {
    eventId: '',
    providerOrderId: '',
    status: 'FAILED',
    amountPaise: 0,
    currency: 'INR',
    raw: null,
  };
}
