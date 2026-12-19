import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import * as dbClient from '../../../db/client.js';
import * as redisClient from '../../../common/redis/redis.client.js';
import { OrdersService } from '../orders.service.js';
import { OutboxRelayService } from '../outbox-relay.service.js';
import { RealtimeService, type OutboxMessage } from '../../realtime/realtime.service.js';
import { ErrorCode } from '@dineflow/contracts';

describe('Fix Phase 5: Kitchen SERVED Role Policy & Instant Food Pass Realtime Sync', () => {
  const ORG_ID = '11111111-1111-4111-8111-111111111111';
  const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
  const ORDER_ID = '33333333-3333-4333-8333-333333333301';
  const ITEM_ID = '44444444-4444-4444-8444-444444444401';
  const ITEM_2_ID = '44444444-4444-4444-8444-444444444402';
  const STAFF_ID = '55555555-5555-4555-8555-555555555501';

  let txQueryMock: ReturnType<typeof vi.fn>;
  let poolQueryMock: ReturnType<typeof vi.fn>;
  let service: OrdersService;

  beforeEach(() => {
    vi.restoreAllMocks();
    txQueryMock = vi.fn();
    poolQueryMock = vi.fn();
    service = new OrdersService();

    vi.spyOn(dbClient, 'getPool').mockReturnValue({ query: poolQueryMock } as unknown as Pool);
    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_orgId: string, fn: (client: PoolClient) => Promise<T>) =>
        fn({ query: txQueryMock } as unknown as PoolClient),
    );
  });

  function setupUpdateStatusMock(opts: {
    kitchenCanMarkServed: boolean;
    itemStatus?: string;
    orderStatus?: string;
    allItemsStatuses?: string[];
  }) {
    const outboxInserts: Array<{ sql: string; params: unknown[] }> = [];
    let currentItemStatus = opts.itemStatus ?? 'READY';
    let currentOrderStatus = opts.orderStatus ?? 'PREPARING';

    txQueryMock.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT outlet_id FROM orders')) {
        return { rows: [{ outlet_id: OUTLET_ID }] };
      }
      if (sql.includes('FROM order_items oi') && sql.includes('ou.kitchen_can_mark_served')) {
        return {
          rows: [
            {
              status: currentItemStatus,
              order_id: ORDER_ID,
              name_snapshot: 'Gulab Jamun',
              quantity: 2,
              diner_label: 'Guest 1',
              order_status: currentOrderStatus,
              payment_status: 'PAID',
              payment_method: 'UPI',
              order_type: 'DINE_IN',
              outlet_id: OUTLET_ID,
              table_number: 'T05',
              billing_mode: 'PAY_UPFRONT',
              kitchen_can_mark_served: opts.kitchenCanMarkServed,
            },
          ],
        };
      }
      if (sql.includes('FROM orders o') && sql.includes('ou.kitchen_can_mark_served')) {
        return {
          rows: [
            {
              status: currentOrderStatus,
              payment_status: 'PAID',
              payment_method: 'UPI',
              outlet_id: OUTLET_ID,
              order_type: 'DINE_IN',
              billing_mode: 'PAY_UPFRONT',
              kitchen_can_mark_served: opts.kitchenCanMarkServed,
            },
          ],
        };
      }
      if (sql.includes('UPDATE order_items') && sql.includes('SET status = $1')) {
        currentItemStatus = String(params[0]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT status FROM order_items WHERE order_id = $1')) {
        return {
          rows: (opts.allItemsStatuses ?? [currentItemStatus]).map((s) => ({ status: s })),
        };
      }
      if (sql.includes('SELECT status FROM orders WHERE id = $1')) {
        return { rows: [{ status: currentOrderStatus }] };
      }
      if (sql.includes('UPDATE orders SET status = $1')) {
        currentOrderStatus = String(params[0]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO outbox_events')) {
        outboxInserts.push({ sql, params });
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO order_events')) {
        return { rows: [] };
      }
      if (sql.includes('FROM orders o') && sql.includes('LEFT JOIN tables t')) {
        return {
          rows: [
            {
              id: ORDER_ID,
              org_id: ORG_ID,
              outlet_id: OUTLET_ID,
              status: currentOrderStatus,
              table_number: 'T05',
              display_id: 'ORD-0055',
            },
          ],
        };
      }
      if (sql.includes('FROM order_items oi') && sql.includes('ORDER BY oi.created_at')) {
        return {
          rows: [
            {
              id: ITEM_ID,
              order_id: ORDER_ID,
              name_snapshot: 'Gulab Jamun',
              quantity: 2,
              status: currentItemStatus,
              created_at: new Date('2026-12-04T12:00:00.000Z'),
            },
          ],
        };
      }
      return { rows: [] };
    });

    return { outboxInserts };
  }

  it('1. updateItemStatus (READY -> SERVED) by KITCHEN throws 403 FORBIDDEN when kitchen_can_mark_served is false', async () => {
    setupUpdateStatusMock({ kitchenCanMarkServed: false, itemStatus: 'READY', orderStatus: 'READY' });

    await expect(
      service.updateItemStatus(
        ORG_ID,
        ORDER_ID,
        ITEM_ID,
        { status: 'SERVED' },
        STAFF_ID,
        OUTLET_ID,
        'KITCHEN',
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      status: 403,
    });

    const updateCalled = txQueryMock.mock.calls.some(
      (c) => typeof c[0] === 'string' && c[0].includes('UPDATE order_items'),
    );
    expect(updateCalled).toBe(false);
  });

  it('2. updateItemStatus (READY -> SERVED) by KITCHEN succeeds when kitchen_can_mark_served is true', async () => {
    const { outboxInserts } = setupUpdateStatusMock({
      kitchenCanMarkServed: true,
      itemStatus: 'READY',
      orderStatus: 'READY',
    });

    const res = await service.updateItemStatus(
      ORG_ID,
      ORDER_ID,
      ITEM_ID,
      { status: 'SERVED' },
      STAFF_ID,
      OUTLET_ID,
      'KITCHEN',
    );

    expect(res.items[0]!.status).toBe('SERVED');
    expect(outboxInserts.some((q) => q.sql.includes("'kds.item_status_changed'"))).toBe(true);
  });

  it('3. updateItemStatus and updateOrderStatus (READY -> SERVED) always succeed for CAPTAIN and WAITER even when kitchen_can_mark_served is false', async () => {
    for (const role of ['CAPTAIN', 'WAITER'] as const) {
      setupUpdateStatusMock({
        kitchenCanMarkServed: false,
        itemStatus: 'READY',
        orderStatus: 'READY',
      });

      const itemRes = await service.updateItemStatus(
        ORG_ID,
        ORDER_ID,
        ITEM_ID,
        { status: 'SERVED' },
        STAFF_ID,
        OUTLET_ID,
        role,
      );
      expect(itemRes.items[0]!.status).toBe('SERVED');

      setupUpdateStatusMock({
        kitchenCanMarkServed: false,
        itemStatus: 'READY',
        orderStatus: 'READY',
      });
      const ordRes = await service.updateOrderStatus(
        ORG_ID,
        ORDER_ID,
        { status: 'SERVED' },
        STAFF_ID,
        'STAFF',
        OUTLET_ID,
        role,
      );
      expect(ordRes.status).toBe('SERVED');
    }

    setupUpdateStatusMock({
      kitchenCanMarkServed: false,
      itemStatus: 'READY',
      orderStatus: 'READY',
    });
    await expect(
      service.updateOrderStatus(
        ORG_ID,
        ORDER_ID,
        { status: 'SERVED' },
        STAFF_ID,
        'STAFF',
        OUTLET_ID,
        'KITCHEN',
      ),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN, status: 403 });
  });

  it('4. updateItemStatus (PREPARING -> READY) emits kds.item_status_changed & kds.item_ready with outletId and routes through OutboxRelayService -> RealtimeService to outlet sockets', async () => {
    const { outboxInserts } = setupUpdateStatusMock({
      kitchenCanMarkServed: false,
      itemStatus: 'PREPARING',
      orderStatus: 'PREPARING',
      allItemsStatuses: ['PREPARING', 'READY'],
    });

    const res = await service.updateItemStatus(
      ORG_ID,
      ORDER_ID,
      ITEM_2_ID,
      { status: 'READY' },
      STAFF_ID,
      OUTLET_ID,
      'KITCHEN',
    );
    expect(res.items[0]!.status).toBe('READY');

    const readyOutbox = outboxInserts.find((q) => q.sql.includes("'kds.item_ready'"));
    expect(readyOutbox).toBeDefined();
    expect(readyOutbox!.sql).toContain("'kds.item_status_changed'");
    const emittedPayload = JSON.parse(String(readyOutbox!.params[2])) as Record<string, unknown>;
    expect(emittedPayload).toMatchObject({
      orderId: ORDER_ID,
      itemId: ITEM_2_ID,
      dishName: 'Gulab Jamun',
      quantity: 2,
      tableNumber: 'T05',
      dinerLabel: 'Guest 1',
      status: 'READY',
      outletId: OUTLET_ID,
      outlet_id: OUTLET_ID,
    });

    // Verify OutboxRelayService + RealtimeService route kds.item_ready / item_recalled / item_voided / order.updated to outlet subscribers
    const publishedMessages: string[] = [];
    vi.spyOn(redisClient, 'getRedis').mockReturnValue({
      publish: vi.fn(async (_channel: string, msg: string) => {
        publishedMessages.push(msg);
        return 1;
      }),
    } as unknown as ReturnType<typeof redisClient.getRedis>);
    vi.spyOn(redisClient, 'getRedisSubscriber').mockReturnValue({
      on: vi.fn(),
      subscribe: vi.fn(async () => 1),
      unsubscribe: vi.fn(async () => 0),
    } as unknown as ReturnType<typeof redisClient.getRedisSubscriber>);

    poolQueryMock.mockResolvedValueOnce({
      rows: [
        {
          id: 'evt-1',
          org_id: ORG_ID,
          aggregate: 'order_item',
          aggregate_id: ITEM_2_ID,
          event_type: 'kds.item_ready',
          payload: emittedPayload,
          created_at: new Date('2026-12-04T12:01:00.000Z'),
        },
        {
          id: 'evt-2',
          org_id: ORG_ID,
          aggregate: 'order',
          aggregate_id: ORDER_ID,
          event_type: 'order.updated',
          payload: { orderId: ORDER_ID, status: 'READY', outletId: OUTLET_ID },
          created_at: new Date('2026-12-04T12:01:01.000Z'),
        },
      ],
    });

    const relay = new OutboxRelayService();
    await relay.relay();
    expect(publishedMessages).toHaveLength(2);

    const realtime = new RealtimeService();
    const captainReceived: OutboxMessage[] = [];
    const kitchenReceived: OutboxMessage[] = [];
    realtime.registerWsEmitter(ORG_ID, (m) => captainReceived.push(m), OUTLET_ID);
    realtime.registerWsEmitter(ORG_ID, (m) => kitchenReceived.push(m), OUTLET_ID);

    for (const raw of publishedMessages) {
      realtime.dispatch(raw);
    }
    expect(captainReceived.map((m) => m.eventType)).toEqual(['kds.item_ready', 'order.updated']);
    expect(kitchenReceived.map((m) => m.eventType)).toEqual(['kds.item_ready', 'order.updated']);
  });
});
