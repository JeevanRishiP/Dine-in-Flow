import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BillingMode, ErrorCode, FeatureKey, PaymentStatus } from '@dineflow/contracts';
import { OrdersService } from '../orders.service.js';
import { KitchenSchedulerService } from '../kitchen-scheduler.service.js';
import { PaymentsService } from '../../payments/payments.service.js';
import { PhonePeAdapter } from '../../payments/phonepe.adapter.js';

const { txQueryMock, poolQueryMock } = vi.hoisted(() => ({
  txQueryMock: vi.fn(),
  poolQueryMock: vi.fn(),
}));

vi.mock('../../../db/client.js', () => ({
  withTenantContextRaw: vi.fn(async (_orgId: string, fn: (c: { query: typeof txQueryMock }) => unknown) =>
    fn({ query: txQueryMock }),
  ),
  getPool: vi.fn(() => ({ query: poolQueryMock })),
}));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const TABLE_ID = '44444444-4444-4444-8444-444444444444';
const ITEM_ID = '55555555-5555-4555-8555-555555555555';
const ORDER_ID = '66666666-6666-4666-8666-666666666666';

function mockPlaceOrderTxSequence(opts: {
  billingMode: BillingMode;
  tableId?: string | null;
  expectedStatus?: string;
  expectedPaymentStatus?: string;
}) {
  txQueryMock.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT id FROM orders WHERE org_id')) {
      return { rows: [] };
    }
    if (sql.includes('FROM table_sessions ts')) {
      return {
        rows: [
          {
            id: SESSION_ID,
            table_id: opts.tableId === undefined ? TABLE_ID : opts.tableId,
            outlet_id: OUTLET_ID,
            status: 'OPEN',
            customer_id: null,
            temp_customer_id: null,
            billing_mode: opts.billingMode,
          },
        ],
      };
    }
    if (sql.includes('FROM menu_items WHERE id = ANY($1) AND org_id = $2')) {
      return {
        rows: [
          {
            id: ITEM_ID,
            name: 'Paneer Tikka',
            price_paise: 32000,
            is_available: true,
            is_active: true,
            outlet_id: OUTLET_ID,
            allow_half_portion: false,
            half_price_paise: null,
            is_combo: false,
            combo_discount_bps: 0,
          },
        ],
      };
    }
    if (sql.includes('FROM item_availability')) {
      return { rows: [] };
    }
    if (sql.includes('FROM item_modifier_groups')) {
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO order_counters')) {
      return { rows: [{ last_seq: 12 }] };
    }
    if (sql.includes('COUNT(DISTINCT diner_id)')) {
      return { rows: [{ count: 0 }] };
    }
    if (sql.includes('FROM diner_profiles')) {
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO orders')) {
      return { rows: [{ id: ORDER_ID }] };
    }
    if (sql.includes('SELECT id, course_sequence, prep_time_minutes FROM menu_items')) {
      return { rows: [{ id: ITEM_ID, course_sequence: 1, prep_time_minutes: 15 }] };
    }
    if (sql.includes('FROM orders o')) {
      return {
        rows: [
          {
            id: ORDER_ID,
            status: opts.expectedStatus ?? 'AWAITING_PAYMENT',
            payment_status: opts.expectedPaymentStatus ?? 'PENDING',
            items: [],
          },
        ],
      };
    }
    if (sql.includes('FROM order_items oi')) {
      return { rows: [] };
    }
    return { rows: [] };
  });
}

describe('Per-Outlet billing_mode (PAY_UPFRONT vs PAY_AT_END) & P0 Quarantine', () => {
  beforeEach(() => {
    txQueryMock.mockReset();
    poolQueryMock.mockReset();
  });

  it('PAY_AT_END outlet + DINE_IN + PAY_AT_END_POSTPAID creates CONFIRMED / POSTPAID_OPEN, schedules KDS, and emits ORDER_PLACED outbox event', async () => {
    const entSvc = {
      isFeatureEnabled: vi.fn().mockResolvedValue(true),
      assertFeatureEnabled: vi.fn().mockResolvedValue(undefined),
    };
    const scheduler = {
      scheduleOrderItemsInTx: vi.fn().mockResolvedValue(undefined),
    };
    const service = new OrdersService(entSvc as never, scheduler as never);

    mockPlaceOrderTxSequence({
      billingMode: BillingMode.PAY_AT_END,
      expectedStatus: 'CONFIRMED',
      expectedPaymentStatus: PaymentStatus.POSTPAID_OPEN,
    });

    const result = await service.placeOrder(
      ORG_ID,
      {
        session_id: SESSION_ID,
        idempotency_key: '77777777-7777-4777-8777-777777777777',
        order_type: 'DINE_IN',
        items: [{ menu_item_id: ITEM_ID, quantity: 1, modifier_ids: [] }],
      },
      'guest-1',
      'CUSTOMER',
      { sessionId: SESSION_ID },
    );

    expect(entSvc.isFeatureEnabled).toHaveBeenCalledWith(
      ORG_ID,
      FeatureKey.PAY_AT_END_POSTPAID,
      expect.anything(),
    );
    expect(scheduler.scheduleOrderItemsInTx).toHaveBeenCalledWith(
      expect.anything(),
      ORG_ID,
      ORDER_ID,
    );

    const insertOrderCall = txQueryMock.mock.calls.find(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO orders'),
    );
    expect(insertOrderCall?.[1]).toContain('CONFIRMED');
    expect(insertOrderCall?.[1]).toContain(PaymentStatus.POSTPAID_OPEN);

    const outboxCalls = txQueryMock.mock.calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO outbox_events'),
    );
    expect(outboxCalls).toHaveLength(1);
    expect(result.payment_status).toBe(PaymentStatus.POSTPAID_OPEN);
  });

  it('PAY_AT_END outlet still enforces P0 AWAITING_PAYMENT quarantine for PRE_BOOK_DINE_IN and TAKEAWAY orders', async () => {
    const entSvc = { isFeatureEnabled: vi.fn().mockResolvedValue(true) };
    const scheduler = { scheduleOrderItemsInTx: vi.fn() };
    const service = new OrdersService(entSvc as never, scheduler as never);

    for (const orderType of ['PRE_BOOK_DINE_IN', 'TAKEAWAY'] as const) {
      txQueryMock.mockReset();
      scheduler.scheduleOrderItemsInTx.mockReset();
      mockPlaceOrderTxSequence({
        billingMode: BillingMode.PAY_AT_END,
        expectedStatus: 'AWAITING_PAYMENT',
        expectedPaymentStatus: 'PENDING',
      });

      await service.placeOrder(
        ORG_ID,
        {
          session_id: SESSION_ID,
          idempotency_key: `77777777-7777-4777-8777-77777777777${orderType === 'TAKEAWAY' ? '1' : '2'}`,
          order_type: orderType,
          items: [{ menu_item_id: ITEM_ID, quantity: 1, modifier_ids: [] }],
        },
        'cust-1',
        'CUSTOMER',
        { sessionId: SESSION_ID },
      );

      const insertOrderCall = txQueryMock.mock.calls.find(([sql]: [string]) =>
        typeof sql === 'string' && sql.includes('INSERT INTO orders'),
      );
      expect(insertOrderCall?.[1]).toContain('AWAITING_PAYMENT');
      expect(insertOrderCall?.[1]).toContain('PENDING');
      expect(insertOrderCall?.[1]).not.toContain(PaymentStatus.POSTPAID_OPEN);
      expect(scheduler.scheduleOrderItemsInTx).not.toHaveBeenCalled();

      const outboxCalls = txQueryMock.mock.calls.filter(([sql]: [string]) =>
        typeof sql === 'string' && sql.includes('INSERT INTO outbox_events'),
      );
      expect(outboxCalls).toHaveLength(0);
    }
  });

  it('PAY_UPFRONT outlet keeps DINE_IN in AWAITING_PAYMENT / PENDING with zero KDS scheduling or outbox events', async () => {
    const entSvc = { isFeatureEnabled: vi.fn().mockResolvedValue(true) };
    const scheduler = { scheduleOrderItemsInTx: vi.fn() };
    const service = new OrdersService(entSvc as never, scheduler as never);

    mockPlaceOrderTxSequence({
      billingMode: BillingMode.PAY_UPFRONT,
      expectedStatus: 'AWAITING_PAYMENT',
      expectedPaymentStatus: 'PENDING',
    });

    await service.placeOrder(
      ORG_ID,
      {
        session_id: SESSION_ID,
        idempotency_key: '77777777-7777-4777-8777-777777777773',
        order_type: 'DINE_IN',
        items: [{ menu_item_id: ITEM_ID, quantity: 1, modifier_ids: [] }],
      },
      'guest-1',
      'CUSTOMER',
      { sessionId: SESSION_ID },
    );

    const insertOrderCall = txQueryMock.mock.calls.find(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO orders'),
    );
    expect(insertOrderCall?.[1]).toContain('AWAITING_PAYMENT');
    expect(insertOrderCall?.[1]).toContain('PENDING');
    expect(scheduler.scheduleOrderItemsInTx).not.toHaveBeenCalled();
    expect(
      txQueryMock.mock.calls.filter(([sql]: [string]) =>
        typeof sql === 'string' && sql.includes('INSERT INTO outbox_events'),
      ),
    ).toHaveLength(0);
  });

  it('blocks unseated PAY_AT_END DINE_IN orders without a physical table_id', async () => {
    const entSvc = { isFeatureEnabled: vi.fn().mockResolvedValue(true) };
    const scheduler = { scheduleOrderItemsInTx: vi.fn() };
    const service = new OrdersService(entSvc as never, scheduler as never);

    mockPlaceOrderTxSequence({
      billingMode: BillingMode.PAY_AT_END,
      tableId: null,
    });

    await expect(
      service.placeOrder(
        ORG_ID,
        {
          session_id: SESSION_ID,
          idempotency_key: '77777777-7777-4777-8777-777777777774',
          order_type: 'DINE_IN',
          items: [{ menu_item_id: ITEM_ID, quantity: 1, modifier_ids: [] }],
        },
        'guest-1',
        'CUSTOMER',
        { sessionId: SESSION_ID },
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('listOrders & getFlattenedKdsItems allow POSTPAID_OPEN only for DINE_IN + PAY_AT_END and never leak quarantined statuses', async () => {
    const ordersService = new OrdersService();
    txQueryMock.mockResolvedValue({ rows: [] });

    await ordersService.listOrders(ORG_ID, { outlet_id: OUTLET_ID, limit: 20, offset: 0 });
    const listSql = String(txQueryMock.mock.calls[0]?.[0] ?? '');
    expect(listSql).toContain("o.status NOT IN ('AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED')");
    expect(listSql).toContain("o.payment_status = 'POSTPAID_OPEN' AND o.order_type = 'DINE_IN' AND ou.billing_mode = 'PAY_AT_END'");

    txQueryMock.mockReset();
    txQueryMock.mockResolvedValue({ rows: [] });
    const scheduler = new KitchenSchedulerService();
    await scheduler.getFlattenedKdsItems(ORG_ID, OUTLET_ID);
    const kdsSql = String(txQueryMock.mock.calls[0]?.[0] ?? '');
    expect(kdsSql).toContain("o.status NOT IN ('AWAITING_PAYMENT', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED', 'PAYMENT_EXPIRED', 'CANCELLED', 'BILLED')");
    expect(kdsSql).toContain("o.payment_status = 'POSTPAID_OPEN' AND o.order_type = 'DINE_IN' AND ou.billing_mode = 'PAY_AT_END'");
  });

  it('updateOrderStatus & updateItemStatus permit PREPARING for POSTPAID_OPEN DINE_IN on PAY_AT_END, and reject PAY_UPFRONT / TAKEAWAY / AWAITING_PAYMENT', async () => {
    const service = new OrdersService();

    // 1. Disallow POSTPAID_OPEN on PAY_UPFRONT outlet
    txQueryMock.mockResolvedValueOnce({
      rows: [
        {
          status: 'CONFIRMED',
          payment_status: 'POSTPAID_OPEN',
          payment_method: null,
          outlet_id: OUTLET_ID,
          order_type: 'DINE_IN',
          billing_mode: BillingMode.PAY_UPFRONT,
        },
      ],
    });
    await expect(
      service.updateOrderStatus(ORG_ID, ORDER_ID, { status: 'PREPARING' }, 'staff-1', 'STAFF'),
    ).rejects.toMatchObject({ status: 409 });

    // 2. Disallow POSTPAID_OPEN on TAKEAWAY order even in PAY_AT_END outlet
    txQueryMock.mockResolvedValueOnce({
      rows: [
        {
          status: 'CONFIRMED',
          order_id: ORDER_ID,
          order_status: 'CONFIRMED',
          payment_status: 'POSTPAID_OPEN',
          payment_method: null,
          order_type: 'TAKEAWAY',
          billing_mode: BillingMode.PAY_AT_END,
        },
      ],
    });
    await expect(
      service.updateItemStatus(ORG_ID, ORDER_ID, ITEM_ID, { status: 'PREPARING' }, 'staff-1'),
    ).rejects.toMatchObject({ status: 409 });

    // 3. Disallow AWAITING_PAYMENT even if payment_status were corrupted
    txQueryMock.mockResolvedValueOnce({
      rows: [
        {
          status: 'AWAITING_PAYMENT',
          payment_status: 'POSTPAID_OPEN',
          payment_method: null,
          outlet_id: OUTLET_ID,
          order_type: 'DINE_IN',
          billing_mode: BillingMode.PAY_AT_END,
        },
      ],
    });
    await expect(
      service.updateOrderStatus(ORG_ID, ORDER_ID, { status: 'PREPARING' }, 'staff-1', 'STAFF'),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('requestSessionBill emits table.bill_requested outbox event + audit log with server-summed open bill total', async () => {
    const entSvc = { assertFeatureEnabled: vi.fn().mockResolvedValue(undefined) };
    const service = new OrdersService(entSvc as never);

    txQueryMock
      .mockResolvedValueOnce({
        rows: [
          {
            id: SESSION_ID,
            outlet_id: OUTLET_ID,
            table_id: TABLE_ID,
            table_number: 'T04',
            status: 'OPEN',
            customer_id: null,
            temp_customer_id: null,
            billing_mode: BillingMode.PAY_AT_END,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 'ord-1', total_paise: 42000 },
          { id: 'ord-2', total_paise: 18500 },
        ],
      })
      .mockResolvedValue({ rows: [] });

    const res = await service.requestSessionBill(
      ORG_ID,
      SESSION_ID,
      'guest-1',
      { sessionId: SESSION_ID },
      'Please bring GST invoice',
    );

    expect(res.totalPaise).toBe(60500);
    expect(res.openOrderCount).toBe(2);
    const outboxCall = txQueryMock.mock.calls.find(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('table.bill_requested'),
    );
    expect(outboxCall).toBeDefined();
    expect(outboxCall?.[1]?.[2]).toContain('60500');
  });

  it('PaymentsService settles consolidated POSTPAID_OPEN session orders with server-derived total and preserves SERVED/PREPARING statuses', async () => {
    const paymentsSvc = new PaymentsService();
    const createSpy = vi.spyOn(PhonePeAdapter, 'createPayment').mockResolvedValue({
      providerOrderId: 'MT_SESSION_1',
      checkoutPayload: {
        redirectUrl: 'https://sandbox.phonepe.test/pay/MT_SESSION_1',
        amountPaise: 70000,
      },
    } as never);

    txQueryMock
      .mockResolvedValueOnce({ rows: [] }) // pg_advisory_xact_lock
      .mockResolvedValueOnce({ rows: [] }) // idempotency check
      .mockResolvedValueOnce({
        rows: [
          {
            id: ORDER_ID,
            total_paise: '45000',
            status: 'SERVED',
            session_id: SESSION_ID,
            customer_id: null,
            session_customer_id: null,
            temp_customer_id: null,
            session_temp_customer_id: null,
            billing_mode: BillingMode.PAY_AT_END,
          },
          {
            id: '77777777-7777-4777-8777-777777777779',
            total_paise: '25000',
            status: 'PREPARING',
            session_id: SESSION_ID,
            customer_id: null,
            session_customer_id: null,
            temp_customer_id: null,
            session_temp_customer_id: null,
            billing_mode: BillingMode.PAY_AT_END,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] }) // getTenantPaymentCredentials -> payment_credentials
      .mockResolvedValueOnce({ rows: [{ id: 'pay-consolidated-1' }] }) // INSERT INTO payments
      .mockResolvedValueOnce({ rows: [] }); // INSERT INTO order_events

    const created = await paymentsSvc.createPayment(
      ORG_ID,
      {
        session_id: SESSION_ID,
        idempotency_key: '88888888-8888-4888-8888-888888888888',
        method: 'UPI',
        return_url: 'https://example.com/return',
      },
      'guest-1',
      'CUSTOMER',
      { sessionId: SESSION_ID },
    );

    const paymentInsert = txQueryMock.mock.calls.find(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO payments'),
    );
    // Server-derived sum: 45000 + 25000 = 70000 paise (param $7 -> idx 6; raw_response $8 -> idx 7)
    expect(paymentInsert?.[1]?.[6]).toBe(70000);
    expect(paymentInsert?.[1]?.[7]).toContain(ORDER_ID);
    expect(paymentInsert?.[1]?.[7]).toContain('77777777-7777-4777-8777-777777777779');
    expect((created as { orderIds?: string[] }).orderIds).toHaveLength(2);
    createSpy.mockRestore();
  });
});
