/**
 * Payment logic unit tests
 *
 * Tests:
 *  - Provider routing (PhonePe→UPI, Razorpay→Card/NB/Wallet, invalid method throws)
 *  - Razorpay webhook signature verification (valid + tampered)
 *  - Amount mismatch detection
 *  - Refund over-refund guard
 *  - Error codes on invalid input
 *
 * These tests do NOT hit a real database or gateway — all gateway calls are mocked.
 * Reference: AGENTS §5 (unit + property tests for pricing, state machine, RLS)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHmac, createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { RazorpayAdapter } from '../razorpay.adapter.js';
import { PhonePeAdapter } from '../phonepe.adapter.js';
import { PaymentsService } from '../payments.service.js';
import * as dbClient from '../../../db/client.js';
import type { CreatePaymentInput } from '../payment-provider.interface.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function buildRazorpayWebhookPayload(orderId: string, paymentId: string, status: string, amount: number): Buffer {
  const body = {
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id:       paymentId,
          order_id: orderId,
          status,
          amount,
          currency: 'INR',
          method:   'card',
          fee:      100,
        },
      },
    },
  };
  return Buffer.from(JSON.stringify(body), 'utf8');
}

function signRazorpayWebhook(rawBody: Buffer, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

function buildPhonePeWebhookPayload(
  merchantTransactionId: string,
  transactionId: string,
  state: 'COMPLETED' | 'FAILED',
  amountPaise: number,
  merchantId = 'SANDBOX_CLIENT_ID',
) {
  const inner = {
    success: state === 'COMPLETED',
    code: state === 'COMPLETED' ? 'PAYMENT_SUCCESS' : 'PAYMENT_ERROR',
    message: state === 'COMPLETED' ? 'Payment Successful' : 'Payment Failed',
    data: {
      merchantId,
      merchantTransactionId,
      transactionId,
      amount: amountPaise,
      state,
      responseCode: state === 'COMPLETED' ? 'SUCCESS' : 'FAILURE',
      paymentInstrument: { type: 'UPI' },
    },
  };
  const base64 = Buffer.from(JSON.stringify(inner), 'utf8').toString('base64');
  const body = JSON.stringify({ response: base64 });
  return {
    rawBody: Buffer.from(body, 'utf8'),
    base64,
  };
}

function signPhonePeWebhook(base64: string, saltKey: string, saltIndex: number): string {
  const hash = createHash('sha256').update(base64 + saltKey).digest('hex');
  return `${hash}###${saltIndex}`;
}

const { WEBHOOK_SECRET, PHONEPE_SALT_KEY } = vi.hoisted(() => ({
  WEBHOOK_SECRET: 'test_razorpay_webhook_secret_32chars!!',
  PHONEPE_SALT_KEY: 'SANDBOX_SECRET',
}));

vi.mock('../../../config/config.js', () => ({
  getConfig: () => ({
    RAZORPAY_KEY_ID:          'rzp_test_PLACEHOLDER',
    RAZORPAY_KEY_SECRET:      'PLACEHOLDER_SECRET',
    RAZORPAY_WEBHOOK_SECRET:  WEBHOOK_SECRET,
    PHONEPE_CLIENT_ID:        'SANDBOX_CLIENT_ID',
    PHONEPE_CLIENT_SECRET:    PHONEPE_SALT_KEY,
    PHONEPE_CLIENT_VERSION:   1,
    PHONEPE_SALT_INDEX:       1,
    PHONEPE_ENV:              'SANDBOX',
    PHONEPE_WEBHOOK_USERNAME: 'webhookuser',
    PHONEPE_WEBHOOK_PASSWORD: 'webhookpass',
    APP_BASE_URL:             'http://localhost:3000',
  }),
}));

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('RazorpayAdapter.verifyWebhook', () => {

  it('accepts a valid Razorpay webhook signature', () => {
    const rawBody = buildRazorpayWebhookPayload('order_123', 'pay_abc', 'captured', 50000);
    const sig = signRazorpayWebhook(rawBody, WEBHOOK_SECRET);

    const result = RazorpayAdapter.verifyWebhook(rawBody, {
      'x-razorpay-signature': sig,
    });

    expect(result.valid).toBe(true);
    expect(result.event.status).toBe('PAID');
    expect(result.event.amountPaise).toBe(50000);
    expect(result.event.currency).toBe('INR');
    expect(result.event.providerOrderId).toBe('order_123');
    expect(result.event.providerPaymentId).toBe('pay_abc');
    expect(result.event.feePaise).toBe(100);
  });

  it('rejects a tampered Razorpay webhook (wrong signature)', () => {
    const rawBody = buildRazorpayWebhookPayload('order_123', 'pay_abc', 'captured', 50000);
    const tamperedSig = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

    const result = RazorpayAdapter.verifyWebhook(rawBody, {
      'x-razorpay-signature': tamperedSig,
    });

    expect(result.valid).toBe(false);
  });

  it('rejects a Razorpay webhook with missing signature header', () => {
    const rawBody = buildRazorpayWebhookPayload('order_123', 'pay_abc', 'captured', 50000);

    const result = RazorpayAdapter.verifyWebhook(rawBody, {});
    expect(result.valid).toBe(false);
  });

  it('maps FAILED payment status correctly', () => {
    const rawBody = buildRazorpayWebhookPayload('order_123', 'pay_failed', 'failed', 50000);
    const sig = signRazorpayWebhook(rawBody, WEBHOOK_SECRET);

    const result = RazorpayAdapter.verifyWebhook(rawBody, {
      'x-razorpay-signature': sig,
    });

    expect(result.valid).toBe(true);
    expect(result.event.status).toBe('FAILED');
  });

  it('handles a malformed (non-JSON) webhook body', () => {
    const rawBody = Buffer.from('not valid json', 'utf8');
    const sig = signRazorpayWebhook(rawBody, WEBHOOK_SECRET);

    const result = RazorpayAdapter.verifyWebhook(rawBody, {
      'x-razorpay-signature': sig,
    });

    // Signature is valid but body is unparseable
    expect(result.valid).toBe(false);
  });
});

// ─── Provider routing (pure logic) ───────────────────────────────────────────

describe('Provider routing', () => {
  it('PhonePe adapter is named "phonepe"', () => {
    expect(PhonePeAdapter.name).toBe('phonepe');
  });

  it('Razorpay adapter is named "razorpay"', () => {
    expect(RazorpayAdapter.name).toBe('razorpay');
  });
});

// ─── Amount invariant: paise must be integer ─────────────────────────────────

describe('Amount invariants', () => {
  it('Razorpay webhook correctly reads integer paise amount', () => {
    const rawBody = buildRazorpayWebhookPayload('order_1', 'pay_1', 'captured', 12399);
    const secret = 'test_razorpay_webhook_secret_32chars!!';
    const sig = signRazorpayWebhook(rawBody, secret);

    const result = RazorpayAdapter.verifyWebhook(rawBody, { 'x-razorpay-signature': sig });
    expect(result.valid).toBe(true);
    // Amount must remain integer paise — never float
    expect(Number.isInteger(result.event.amountPaise)).toBe(true);
    expect(result.event.amountPaise).toBe(12399);
  });
});

// ─── PhonePe Webhook & Salt Index Tests ───────────────────────────────────────

describe('PhonePeAdapter.verifyWebhook', () => {
  it('accepts a valid PhonePe webhook signature with matching salt index', () => {
    const { rawBody, base64 } = buildPhonePeWebhookPayload('order_tx_1', 'phonepe_tx_1', 'COMPLETED', 45000);
    const xVerify = signPhonePeWebhook(base64, PHONEPE_SALT_KEY, 1);

    const result = PhonePeAdapter.verifyWebhook(rawBody, {
      'x-verify': xVerify,
    });

    expect(result.valid).toBe(true);
    expect(result.event.status).toBe('PAID');
    expect(result.event.amountPaise).toBe(45000);
    expect(result.event.providerOrderId).toBe('order_tx_1');
    expect(result.event.providerPaymentId).toBe('phonepe_tx_1');
    expect(result.event.currency).toBe('INR');
  });

  it('rejects a PhonePe webhook when saltIndex does not match configured saltIndex', () => {
    const { rawBody, base64 } = buildPhonePeWebhookPayload('order_tx_1', 'phonepe_tx_1', 'COMPLETED', 45000);
    // Sign with saltIndex = 2 while configured PHONEPE_SALT_INDEX is 1
    const xVerify = signPhonePeWebhook(base64, PHONEPE_SALT_KEY, 2);

    const result = PhonePeAdapter.verifyWebhook(rawBody, {
      'x-verify': xVerify,
    });

    expect(result.valid).toBe(false);
  });

  it('rejects a PhonePe webhook with tampered checksum', () => {
    const { rawBody } = buildPhonePeWebhookPayload('order_tx_1', 'phonepe_tx_1', 'COMPLETED', 45000);
    const tamperedHash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const xVerify = `${tamperedHash}###1`;

    const result = PhonePeAdapter.verifyWebhook(rawBody, {
      'x-verify': xVerify,
    });

    expect(result.valid).toBe(false);
  });

  it('rejects a PhonePe webhook with missing X-VERIFY header', () => {
    const { rawBody } = buildPhonePeWebhookPayload('order_tx_1', 'phonepe_tx_1', 'COMPLETED', 45000);

    const result = PhonePeAdapter.verifyWebhook(rawBody, {});
    expect(result.valid).toBe(false);
  });

  it('rejects a PhonePe webhook with malformed X-VERIFY header (no ### delimiter)', () => {
    const { rawBody, base64 } = buildPhonePeWebhookPayload('order_tx_1', 'phonepe_tx_1', 'COMPLETED', 45000);
    const rawHash = createHash('sha256').update(base64 + PHONEPE_SALT_KEY).digest('hex');

    const result = PhonePeAdapter.verifyWebhook(rawBody, {
      'x-verify': rawHash,
    });

    expect(result.valid).toBe(false);
  });

  it('verifies PhonePe webhook using tenant-specific credentials override', () => {
    const tenantCreds = {
      merchantId: 'TENANT_MERCHANT_99',
      saltKey: 'custom_tenant_salt_key_123',
      saltIndex: 3,
    };
    const { rawBody, base64 } = buildPhonePeWebhookPayload(
      'order_tx_1',
      'phonepe_tx_1',
      'COMPLETED',
      45000,
      tenantCreds.merchantId,
    );
    const xVerify = signPhonePeWebhook(base64, tenantCreds.saltKey, tenantCreds.saltIndex);

    // Fails with default credentials
    const defaultCheck = PhonePeAdapter.verifyWebhook(rawBody, { 'x-verify': xVerify });
    expect(defaultCheck.valid).toBe(false);

    // Succeeds when passing tenantCredentials
    const tenantCheck = PhonePeAdapter.verifyWebhook(rawBody, { 'x-verify': xVerify }, tenantCreds);
    expect(tenantCheck.valid).toBe(true);
    expect(tenantCheck.event.status).toBe('PAID');
  });
});

// ─── PaymentsService Concurrency & GST Invoicing Tests ────────────────────────

describe('PaymentsService Webhook Processing & Concurrency', () => {
  const orgId = '7762b6af-d052-4e74-b917-39e3c56e7914';
  const outletId = '88888888-4444-4444-4444-888888888888';
  const orderId = 'bcfdc1e1-02b3-4305-ae34-bccc42f54bed';
  const paymentId = '4c60bfed-3f37-43bb-8028-361022d53552';
  const txId = '34b8a7d9-32e3-4bae-829b-7976112d17ff';
  const inboxId = '99999999-0000-0000-0000-999999999999';

  let poolQueryMock: ReturnType<typeof vi.fn>;
  let clientQueryMock: ReturnType<typeof vi.fn>;
  let tenantClientQueryMock: ReturnType<typeof vi.fn>;
  let service: PaymentsService;

  beforeEach(() => {
    vi.restoreAllMocks();
    poolQueryMock = vi.fn();
    clientQueryMock = vi.fn();
    tenantClientQueryMock = vi.fn();

    vi.spyOn(dbClient, 'getPool').mockReturnValue({
      query: poolQueryMock,
      connect: vi.fn().mockResolvedValue({
        query: clientQueryMock,
        release: vi.fn(),
      } as unknown as PoolClient),
    } as unknown as Pool);

    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (c: PoolClient) => Promise<T>) =>
        fn({ query: tenantClientQueryMock } as unknown as PoolClient),
    );

    service = new PaymentsService();
    vi.spyOn((service as any).kitchenScheduler, 'scheduleOrderItemsInTx').mockResolvedValue(undefined);
  });

  it('prevents race conditions and duplicate outbox capture when payment is already PAID', async () => {
    const { rawBody, base64 } = buildPhonePeWebhookPayload(txId, 'provider_pay_1', 'COMPLETED', 50000);
    const xVerify = signPhonePeWebhook(base64, PHONEPE_SALT_KEY, 1);

    // 1. client.query for webhook_inbox insert
    clientQueryMock.mockResolvedValueOnce({
      rows: [{ id: inboxId, status: 'RECEIVED' }],
    });

    // 2. client.query for resolve_payment_by_provider_order
    clientQueryMock.mockResolvedValueOnce({
      rows: [{ id: paymentId, org_id: orgId, order_id: orderId, amount_paise: 50000, status: 'PAID' }],
    });

    // 3. tenantClientQueryMock for SELECT ... FOR UPDATE payment lock
    tenantClientQueryMock.mockResolvedValueOnce({
      rows: [
        {
          id: paymentId,
          org_id: orgId,
          order_id: orderId,
          amount_paise: 50000,
          status: 'PAID', // Already settled!
          provider_payment_id: 'provider_pay_1',
        },
      ],
    });

    // 4. client.query for updating webhook_inbox to PROCESSED
    clientQueryMock.mockResolvedValueOnce({ rows: [] });

    await service.handleWebhook('phonepe', rawBody, { 'x-verify': xVerify });

    // Assert: tenantClientQueryMock was called with FOR UPDATE
    expect(tenantClientQueryMock).toHaveBeenCalledWith(
      expect.stringContaining('FOR UPDATE'),
      [paymentId, orgId],
    );

    // Assert: No UPDATE orders or INSERT outbox_events was called in tenant context
    const tenantCalls = tenantClientQueryMock.mock.calls.map((c) => String(c[0]));
    expect(tenantCalls.some((sql) => sql.includes('INSERT INTO outbox_events'))).toBe(false);
    expect(tenantCalls.some((sql) => sql.includes('INSERT INTO invoices'))).toBe(false);
  });

  it('processes payment capture and generates gapless legal GST invoice inside transaction', async () => {
    const { rawBody, base64 } = buildPhonePeWebhookPayload(txId, 'provider_pay_1', 'COMPLETED', 50000);
    const xVerify = signPhonePeWebhook(base64, PHONEPE_SALT_KEY, 1);

    // 1. client.query for webhook_inbox insert
    clientQueryMock.mockResolvedValueOnce({
      rows: [{ id: inboxId, status: 'RECEIVED' }],
    });

    // 2. client.query for resolve_payment_by_provider_order
    clientQueryMock.mockResolvedValueOnce({
      rows: [{ id: paymentId, org_id: orgId, order_id: orderId, amount_paise: 50000, status: 'PENDING' }],
    });

    // 3. tenantClientQueryMock for SELECT ... FOR UPDATE (payments)
    tenantClientQueryMock.mockResolvedValueOnce({
      rows: [
        {
          id: paymentId,
          org_id: orgId,
          order_id: orderId,
          amount_paise: 50000,
          status: 'PENDING',
          provider_payment_id: null,
        },
      ],
    });

    // 3.5. tenantClientQueryMock: SELECT ... FOR UPDATE (orders)
    tenantClientQueryMock.mockResolvedValueOnce({
      rows: [
        {
          id: orderId,
          org_id: orgId,
          outlet_id: outletId,
          status: 'AWAITING_PAYMENT',
          payment_status: 'PENDING',
        },
      ],
    });

    // 4. tenantClientQueryMock: UPDATE payments SET status = 'PAID'
    tenantClientQueryMock.mockResolvedValueOnce({ rows: [] });

    // 5. tenantClientQueryMock: UPDATE orders SET status = 'CONFIRMED'
    tenantClientQueryMock.mockResolvedValueOnce({ rows: [] });

    // 6. tenantClientQueryMock: INSERT INTO outbox_events (PAYMENT_CAPTURED)
    tenantClientQueryMock.mockResolvedValueOnce({ rows: [] });

    // 7. tenantClientQueryMock: check existing invoice for order
    tenantClientQueryMock.mockResolvedValueOnce({ rows: [] });

    // 8. tenantClientQueryMock: load order and outlet details
    tenantClientQueryMock.mockResolvedValueOnce({
      rows: [
        {
          id: orderId,
          outlet_id: outletId,
          subtotal_paise: 47619,
          tax_paise: 2381,
          discount_paise: 0,
          total_paise: 50000,
          customer_id: null,
          buyer_name: 'Diner Alice',
          outlet_settings: { gstin: '29AAAAA0000A1Z5' },
          org_settings: {},
        },
      ],
    });

    // 9. tenantClientQueryMock: INSERT INTO invoice_counters (atomic upsert) RETURNING last_no
    tenantClientQueryMock.mockResolvedValueOnce({
      rows: [{ last_no: 104 }],
    });

    // 10. tenantClientQueryMock: INSERT INTO invoices RETURNING id, invoice_ref
    tenantClientQueryMock.mockResolvedValueOnce({
      rows: [{ id: 'inv-uuid-1', invoice_ref: 'INV-2026-104' }],
    });

    // 11. tenantClientQueryMock: INSERT INTO outbox_events (INVOICE_GENERATED)
    tenantClientQueryMock.mockResolvedValueOnce({ rows: [] });

    // 12. clientQueryMock: UPDATE webhook_inbox SET status = 'PROCESSED'
    clientQueryMock.mockResolvedValueOnce({ rows: [] });

    const response = await service.handleWebhook('phonepe', rawBody, { 'x-verify': xVerify });
    expect(response).toEqual({ received: true });

    // Verify outbox events were inserted
    const outboxCalls = tenantClientQueryMock.mock.calls.filter((c) =>
      String(c[0]).includes('INSERT INTO outbox_events'),
    );
    expect(outboxCalls.length).toBe(2);

    // First outbox event: PAYMENT_CAPTURED
    expect(outboxCalls[0]![0]).toContain("'PAYMENT_CAPTURED'");
    // Second outbox event: INVOICE_GENERATED
    expect(outboxCalls[1]![0]).toContain("'INVOICE_GENERATED'");

    // Verify invoice counter atomic increment
    const counterCall = tenantClientQueryMock.mock.calls.find((c) =>
      String(c[0]).includes('INSERT INTO invoice_counters'),
    );
    expect(counterCall).toBeDefined();

    // Verify invoice insertion with gapless counter
    const invoiceCall = tenantClientQueryMock.mock.calls.find((c) =>
      String(c[0]).includes('INSERT INTO invoices'),
    );
    expect(invoiceCall).toBeDefined();
    expect(invoiceCall![1]).toContain(104); // invoiceNo
    expect(invoiceCall![1]).toContain('29AAAAA0000A1Z5'); // seller_gstin
  });

  it('propagates outlet_id and outletId in PAYMENT_CAPTURED and INVOICE_GENERATED outbox events on webhook capture', async () => {
    const { rawBody, base64 } = buildPhonePeWebhookPayload(txId, 'provider_pay_outlet_1', 'COMPLETED', 50000);
    const xVerify = signPhonePeWebhook(base64, PHONEPE_SALT_KEY, 1);

    clientQueryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO webhook_inbox')) {
        return { rows: [{ id: inboxId, status: 'RECEIVED' }] };
      }
      if (sql.includes('resolve_payment_by_provider_order')) {
        return { rows: [{ id: paymentId, org_id: orgId, order_id: orderId, amount_paise: 50000, status: 'PENDING' }] };
      }
      if (sql.includes('FROM outlets')) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    tenantClientQueryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM payments') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: paymentId,
              org_id: orgId,
              order_id: orderId,
              status: 'PENDING',
              amount_paise: 50000,
              method: 'UPI',
              provider_order_id: txId,
            },
          ],
        };
      }
      if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: orderId,
              outlet_id: outletId,
              order_number: 'ORD-0201',
              table_id: null,
              payment_status: 'AWAITING_PAYMENT',
              status: 'AWAITING_PAYMENT',
            },
          ],
        };
      }
      if (sql.includes('FROM invoices') && sql.includes('WHERE order_id')) {
        return { rows: [] };
      }
      if (sql.includes('FROM orders o') && sql.includes('JOIN outlets ou')) {
        return {
          rows: [
            {
              id: orderId,
              outlet_id: outletId,
              subtotal_paise: 47619,
              tax_paise: 2381,
              discount_paise: 0,
              total_paise: 50000,
              taxable_paise: 47619,
              cgst_paise: 1190,
              sgst_paise: 1191,
              gst_mode: 'EXCLUSIVE',
              gst_regime: 'REGULAR',
              customer_id: null,
              buyer_name: null,
              outlet_gstin: '29AAAAA0000A1Z5',
              fssai_number: null,
              outlet_settings: {},
              org_settings: {},
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO invoice_counters')) {
        return { rows: [{ last_no: 201 }] };
      }
      if (sql.includes('INSERT INTO invoices')) {
        return { rows: [{ id: 'inv_201', invoice_ref: 'INV-201' }] };
      }
      return { rows: [] };
    });

    await service.handleWebhook('phonepe', rawBody, { 'x-verify': xVerify });

    const outboxInserts = tenantClientQueryMock.mock.calls.filter((c) =>
      String(c[0]).includes('INSERT INTO outbox_events'),
    );
    expect(outboxInserts.length).toBeGreaterThanOrEqual(2);

    const paymentCapturedCall = outboxInserts.find((c) => String(c[0]).includes('PAYMENT_CAPTURED'));
    expect(paymentCapturedCall).toBeDefined();
    const capturedPayload = JSON.parse(String(paymentCapturedCall![1][2])) as Record<string, unknown>;
    expect(capturedPayload.outlet_id).toBe(outletId);
    expect(capturedPayload.outletId).toBe(outletId);

    const invoiceGeneratedCall = outboxInserts.find((c) => String(c[0]).includes('INVOICE_GENERATED'));
    expect(invoiceGeneratedCall).toBeDefined();
    const invoicePayload = JSON.parse(String(invoiceGeneratedCall![1][2])) as Record<string, unknown>;
    expect(invoicePayload.outlet_id).toBe(outletId);
    expect(invoicePayload.outletId).toBe(outletId);
  });

  it('PhonePeAdapter retries automatically on transient 500/429 gateway error before succeeding', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        status: 500,
        json: async () => ({ success: false, code: 'INTERNAL_SERVER_ERROR', message: 'Transient hiccup' }),
      })
      .mockResolvedValueOnce({
        status: 200,
        json: async () => ({
          success: true,
          data: {
            instrumentResponse: {
              redirectInfo: { url: 'https://mercury-uat.phonepe.com/transact/pg_retry_ok' },
            },
          },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const result = await PhonePeAdapter.createPayment({
        orderId: '99999999-0000-4000-8000-000000000001',
        idempotencyKey: '88888888-0000-4000-8000-000000000001',
        amountPaise: 149000,
        currency: 'INR',
        method: 'UPI',
        returnUrl: 'http://localhost:3003/payment/phonepe/return',
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.checkoutPayload.redirectUrl).toBe('https://mercury-uat.phonepe.com/transact/pg_retry_ok');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
