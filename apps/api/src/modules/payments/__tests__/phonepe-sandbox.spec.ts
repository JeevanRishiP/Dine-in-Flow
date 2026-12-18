import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Reflector } from '@nestjs/core';
import { Permission } from '@dineflow/contracts';
import { PERMISSION_KEY } from '../../../common/decorators/auth.decorators.js';
import { PhonePeSandboxController } from '../phonepe-sandbox.controller.js';
import { buildPhonePeReturnUrl, buildSandboxUpiUri, PhonePeAdapter } from '../phonepe.adapter.js';
import * as dbClient from '../../../db/client.js';

const ORG_ID = '7762b6af-d052-4e74-b917-39e3c56e7914';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_SESSION_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_ID = '33333333-3333-4333-8333-333333333333';
const PAYMENT_ID = '44444444-4444-4444-8444-444444444444';
const TXN_ID = '55555555-5555-4555-8555-555555555555';

const { cfgState } = vi.hoisted(() => ({
  cfgState: {
    NODE_ENV: 'development',
    PHONEPE_ENV: 'SANDBOX',
    APP_BASE_URL: 'http://localhost:3003',
    WEBHOOK_PUBLIC_URL: 'https://demo.trycloudflare.com',
    PHONEPE_CLIENT_ID: 'PGTESTPAYUAT86',
    PHONEPE_CLIENT_SECRET: '96434309-7796-489d-8924-ab56988a6076',
    PHONEPE_SALT_INDEX: 1,
    PHONEPE_CLIENT_VERSION: 1,
  },
}));

vi.mock('../../../config/config.js', () => ({
  getConfig: () => cfgState,
}));

vi.mock('../../../db/client.js', () => ({
  withTenantContextRaw: vi.fn(),
  getPool: vi.fn(),
}));

describe('PhonePe Sandbox Controller & Adapter Helpers', () => {
  let paymentsServiceMock: {
    getTenantPaymentCredentials: ReturnType<typeof vi.fn>;
    handleWebhook: ReturnType<typeof vi.fn>;
  };
  let controller: PhonePeSandboxController;
  const reflector = new Reflector();

  beforeEach(() => {
    vi.clearAllMocks();
    cfgState.NODE_ENV = 'development';
    cfgState.PHONEPE_ENV = 'SANDBOX';
    paymentsServiceMock = {
      getTenantPaymentCredentials: vi.fn().mockResolvedValue(undefined),
      handleWebhook: vi.fn().mockResolvedValue({ received: true }),
    };
    controller = new PhonePeSandboxController(paymentsServiceMock as never);
  });

  it('requires GUEST_SESSION permission on PhonePeSandboxController.simulateSandboxPayment', () => {
    const perm = reflector.get(
      PERMISSION_KEY,
      PhonePeSandboxController.prototype.simulateSandboxPayment,
    );
    expect(perm).toBe(Permission.GUEST_SESSION);
  });

  it('blocks sandbox simulation with 403 in production or when PHONEPE_ENV is PRODUCTION', async () => {
    const caller = { sub: SESSION_ID, org: ORG_ID, sessionId: SESSION_ID, type: 'guest_session' as const };

    cfgState.NODE_ENV = 'production';
    await expect(
      controller.simulateSandboxPayment(caller as never, { payment_id: PAYMENT_ID, outcome: 'COMPLETED' }),
    ).rejects.toMatchObject({ status: 403 });

    cfgState.NODE_ENV = 'development';
    cfgState.PHONEPE_ENV = 'PRODUCTION';
    await expect(
      controller.simulateSandboxPayment(caller as never, { payment_id: PAYMENT_ID, outcome: 'COMPLETED' }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('denies cross-session caller (403) via assertCustomerAccessScope', async () => {
    vi.mocked(dbClient.withTenantContextRaw).mockImplementationOnce(async (_orgId, fn) => {
      return fn({
        query: vi.fn().mockResolvedValueOnce({
          rows: [
            {
              id: PAYMENT_ID,
              org_id: ORG_ID,
              order_id: ORDER_ID,
              status: 'CREATED',
              provider: 'phonepe',
              provider_order_id: TXN_ID,
              amount_paise: 149000,
              session_id: SESSION_ID,
              customer_id: null,
              session_customer_id: null,
            },
          ],
        }),
      } as never);
    });

    const otherCaller = {
      sub: OTHER_SESSION_ID,
      org: ORG_ID,
      sessionId: OTHER_SESSION_ID,
      type: 'guest_session' as const,
    };

    await expect(
      controller.simulateSandboxPayment(otherCaller as never, { payment_id: PAYMENT_ID, outcome: 'COMPLETED' }),
    ).rejects.toMatchObject({ status: 403 });
    expect(paymentsServiceMock.handleWebhook).not.toHaveBeenCalled();
  });

  it('signs a real PhonePe webhook from pg bigint string amount and verifies committed DB state', async () => {
    vi.mocked(dbClient.withTenantContextRaw)
      .mockImplementationOnce(async (_orgId, fn) => {
        return fn({
          query: vi.fn().mockResolvedValueOnce({
            rows: [
              {
                id: PAYMENT_ID,
                org_id: ORG_ID,
                order_id: ORDER_ID,
                status: 'CREATED',
                provider: 'phonepe',
                provider_order_id: TXN_ID,
                amount_paise: '149000',
                session_id: SESSION_ID,
                customer_id: null,
                session_customer_id: null,
              },
            ],
          }),
        } as never);
      })
      .mockImplementationOnce(async (_orgId, fn) => {
        return fn({
          query: vi.fn().mockResolvedValueOnce({
            rows: [
              {
                payment_status: 'PAID',
                order_status: 'CONFIRMED',
                order_payment_status: 'PAID',
              },
            ],
          }),
        } as never);
      });

    const caller = { sub: SESSION_ID, org: ORG_ID, sessionId: SESSION_ID, type: 'guest_session' as const };
    const res = await controller.simulateSandboxPayment(caller as never, {
      payment_id: PAYMENT_ID,
      outcome: 'COMPLETED',
    });

    expect(res).toMatchObject({
      success: true,
      paymentId: PAYMENT_ID,
      orderId: ORDER_ID,
      status: 'PAID',
      orderStatus: 'CONFIRMED',
      settled: true,
    });
    expect(paymentsServiceMock.handleWebhook).toHaveBeenCalledTimes(1);
    const [providerArg, rawBodyArg, headersArg, orgHintArg] = paymentsServiceMock.handleWebhook.mock.calls[0]!;
    expect(providerArg).toBe('phonepe');
    expect(orgHintArg).toBe(ORG_ID);
    expect(Buffer.isBuffer(rawBodyArg)).toBe(true);
    expect(headersArg['x-verify']).toMatch(/^[0-9a-f]{64}###1$/);

    // Ensure PhonePeAdapter.verifyWebhook validates the generated signature cleanly with integer amount
    const verified = PhonePeAdapter.verifyWebhook(rawBodyArg, headersArg);
    expect(verified.valid).toBe(true);
    expect(verified.event.status).toBe('PAID');
    expect(verified.event.providerOrderId).toBe(TXN_ID);
    expect(verified.event.amountPaise).toBe(149000);
    expect(typeof verified.event.amountPaise).toBe('number');
  });

  it('rejects with 409 instead of returning settled=true when DB remains MISMATCH or AWAITING_PAYMENT', async () => {
    vi.mocked(dbClient.withTenantContextRaw)
      .mockImplementationOnce(async (_orgId, fn) => {
        return fn({
          query: vi.fn().mockResolvedValueOnce({
            rows: [
              {
                id: PAYMENT_ID,
                org_id: ORG_ID,
                order_id: ORDER_ID,
                status: 'CREATED',
                provider: 'phonepe',
                provider_order_id: TXN_ID,
                amount_paise: '585700',
                session_id: SESSION_ID,
                customer_id: null,
                session_customer_id: null,
              },
            ],
          }),
        } as never);
      })
      .mockImplementationOnce(async (_orgId, fn) => {
        return fn({
          query: vi.fn().mockResolvedValueOnce({
            rows: [
              {
                payment_status: 'MISMATCH',
                order_status: 'AWAITING_PAYMENT',
                order_payment_status: 'PENDING',
              },
            ],
          }),
        } as never);
      });

    const caller = { sub: SESSION_ID, org: ORG_ID, sessionId: SESSION_ID, type: 'guest_session' as const };
    await expect(
      controller.simulateSandboxPayment(caller as never, { payment_id: PAYMENT_ID, outcome: 'COMPLETED' }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('parses numeric string amounts cleanly in PhonePeAdapter.verifyWebhook', () => {
    const payload = {
      success: true,
      code: 'PAYMENT_SUCCESS',
      data: {
        merchantId: 'PGTESTPAYUAT86',
        merchantTransactionId: TXN_ID,
        transactionId: 'SIM_1234',
        amount: '585700',
        state: 'COMPLETED',
      },
    };
    const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    const checksum = crypto
      .createHash('sha256')
      .update(b64 + cfgState.PHONEPE_CLIENT_SECRET)
      .digest('hex');
    const rawBody = Buffer.from(JSON.stringify({ response: b64 }), 'utf8');
    const verified = PhonePeAdapter.verifyWebhook(rawBody, {
      'x-verify': `${checksum}###1`,
    });
    expect(verified.valid).toBe(true);
    expect(verified.event.amountPaise).toBe(585700);
    expect(typeof verified.event.amountPaise).toBe('number');
  });

  it('builds dynamic returnUrl for Cloudflare tunnel and valid UPI deep-link URI', () => {
    const returnUrl = buildPhonePeReturnUrl(
      'https://demo-restaurant.trycloudflare.com/payment/phonepe/return',
      ORDER_ID,
      TXN_ID,
    );
    expect(returnUrl).toBe(
      `https://demo-restaurant.trycloudflare.com/payment/phonepe/return?orderId=${ORDER_ID}&merchantTransactionId=${TXN_ID}`,
    );

    const upi = buildSandboxUpiUri('PGTESTPAYUAT86', TXN_ID, 149000);
    expect(upi).toContain('upi://pay?');
    expect(upi).toContain('am=1490.00');
    expect(upi).toContain('cu=INR');
    expect(upi).toContain(TXN_ID);
  });
});
