import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { OrdersService } from '../orders.service.js';
import * as dbClient from '../../../db/client.js';

describe('OrdersService', () => {
  let service: OrdersService;
  let queryMock: ReturnType<typeof vi.fn>;
  let poolQueryMock: ReturnType<typeof vi.fn>;

  const orgId = '7762b6af-d052-4e74-b917-39e3c56e7914';
  const orderId = '51d320db-3fd4-47cd-bc9d-4bd64d8ccc2a';
  const itemId = '5d08ad3f-138d-4e81-af94-24b5ff3411ad';

  beforeEach(() => {
    vi.restoreAllMocks();
    service = new OrdersService();
    queryMock = vi.fn();
    poolQueryMock = vi.fn();

    const mockClient = { query: queryMock } as unknown as PoolClient;
    const mockPool = { query: poolQueryMock } as unknown as Pool;

    vi.spyOn(dbClient, 'getPool').mockReturnValue(mockPool);
    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_targetOrgId: string, fn: (client: PoolClient) => Promise<T>) => fn(mockClient),
    );
  });

  describe('updateItemStatus', () => {
    it('updates item status within authenticated tenant context and writes audit events', async () => {
      queryMock
        .mockResolvedValueOnce({ rows: [{ status: 'PENDING', order_id: orderId, payment_status: 'PAID' }] }) // select item + paid order
        .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // update order_items
        .mockResolvedValueOnce({ rows: [{ status: 'PREPARING' }] }) // select all items
        .mockResolvedValueOnce({ rows: [{ status: 'CONFIRMED' }] }) // select order status
        .mockResolvedValueOnce({ rows: [] }) // update orders
        .mockResolvedValueOnce({ rows: [] }) // outbox STATUS_CHANGED
        .mockResolvedValueOnce({ rows: [] }) // order_events ITEM_STATUS_CHANGED
        .mockResolvedValueOnce({ rows: [] }) // outbox ITEM_STATUS_CHANGED
        .mockResolvedValueOnce({ rows: [{ id: orderId, status: 'PREPARING', table_number: 'T04' }] }) // getOrderInTx order
        .mockResolvedValueOnce({
          rows: [
            {
              id: itemId,
              name_snapshot: 'Butter Chicken',
              status: 'PREPARING',
              created_at: '2026-11-11T15:12:07.943Z',
            },
          ],
        }); // getOrderInTx items

      const result = await service.updateItemStatus(
        orgId,
        orderId,
        itemId,
        { status: 'PREPARING' },
        'KDS_STAFF',
      );

      expect(result.status).toBe('PREPARING');
      expect(result.items).toHaveLength(1);
      expect(result.items[0].created_at).toBe('2026-11-11T15:12:07.943Z');

      const eventCall = queryMock.mock.calls.find(
        (c) => typeof c[0] === 'string' && c[0].includes('INSERT INTO order_events'),
      );
      expect(eventCall).toBeDefined();
      expect(eventCall![1][0]).toBe(orgId);
      expect(eventCall![1][2]).toBeNull();

      const getOrderInTxCall = queryMock.mock.calls.find(
        (c) => typeof c[0] === 'string' && c[0].includes('LEFT JOIN tables'),
      );
      expect(getOrderInTxCall).toBeDefined();
      expect(getOrderInTxCall![1]).toEqual([orderId, orgId]);
    });

    it('rejects empty tenant orgId with 401 UNAUTHORIZED cleanly', async () => {
      await expect(
        service.updateItemStatus('', orderId, itemId, { status: 'PREPARING' }, 'KDS_STAFF'),
      ).rejects.toMatchObject({ status: 401 });
      expect(poolQueryMock).not.toHaveBeenCalled();
      expect(queryMock).not.toHaveBeenCalled();
    });

    it('rejects non-UUID itemId with 404 NOT_FOUND cleanly', async () => {
      await expect(
        service.updateItemStatus(orgId, orderId, 'oi000000-0000-0000-0000-000000000007', { status: 'READY' }, 'KDS_STAFF'),
      ).rejects.toMatchObject({ status: 404 });
      expect(queryMock).not.toHaveBeenCalled();
    });

    it('rejects non-UUID orderId with 404 NOT_FOUND cleanly', async () => {
      await expect(
        service.updateItemStatus(orgId, 'not-a-uuid', itemId, { status: 'PREPARING' }, 'KDS_STAFF'),
      ).rejects.toMatchObject({ status: 404 });
      expect(poolQueryMock).not.toHaveBeenCalled();
    });
  });

  describe('listOrders and getOrdersBySession', () => {
    it('selects created_at and updated_at on order_items in listOrders', async () => {
      queryMock
        .mockResolvedValueOnce({ rows: [{ id: orderId, status: 'CONFIRMED', created_at: '2026-11-11T15:12:07.943Z' }] })
        .mockResolvedValueOnce({
          rows: [{ id: itemId, name_snapshot: 'Butter Chicken', status: 'PENDING', created_at: '2026-11-11T15:12:07.943Z' }],
        });

      const orders = await service.listOrders(orgId, { limit: 50, offset: 0 });
      expect(orders).toHaveLength(1);
      const itemQuery = queryMock.mock.calls[1]?.[0] as string;
      expect(itemQuery).toContain('created_at');
      expect(itemQuery).toContain('FROM order_items');
    });

    it('enforces per-device privacy in getMyOrders without sessionId broadcast and preserves PAID payment status precedence', async () => {
      const custId = '20000000-0000-4000-8000-000000000066';
      const sessId = '30000000-0000-4000-8000-000000000077';
      queryMock
        .mockResolvedValueOnce({ rows: [{ id: orderId, status: 'CONFIRMED', payment_status: 'PAID' }] })
        .mockResolvedValueOnce({ rows: [] });

      const orders = await service.getMyOrders(orgId, { customerId: custId, sessionId: sessId });
      expect(orders).toHaveLength(1);
      const sql = String(queryMock.mock.calls[0]?.[0] ?? '');
      const params = queryMock.mock.calls[0]?.[1] as unknown[];
      expect(sql).toContain('o.customer_id = $2');
      expect(sql).not.toContain('o.session_id =');
      expect(sql).toContain("WHEN o.payment_status::text = 'PAID' THEN 'PAID'");
      expect(sql).toContain("ORDER BY (p.status = 'PAID') DESC, p.created_at DESC");
      expect(params).toEqual([orgId, custId]);
    });

    it('queries display_name (never nonexistent name) on customers during logged-in placeOrder', async () => {
      const custId = '20000000-0000-4000-8000-000000000066';
      const sessId = '30000000-0000-4000-8000-000000000077';
      const tableId = '40000000-0000-4000-8000-000000000088';
      const outletId = '50000000-0000-4000-8000-000000000099';
      const menuId = '60000000-0000-4000-8000-000000000011';
      const idemKey = '70000000-0000-4000-8000-000000000022';

      queryMock
        .mockResolvedValueOnce({ rows: [] }) // pg_advisory_xact_lock
        .mockResolvedValueOnce({ rows: [] }) // idempotency check
        .mockResolvedValueOnce({
          rows: [{ id: sessId, table_id: tableId, outlet_id: outletId, status: 'OPEN', customer_id: custId }],
        }) // table_sessions
        .mockResolvedValueOnce({
          rows: [{ id: menuId, name: 'Paneer Tikka', price_paise: 32000, is_available: true, is_active: true, outlet_id: outletId }],
        }) // menu_items
        .mockResolvedValueOnce({ rows: [] }) // item_availability
        .mockResolvedValueOnce({ rows: [{ last_seq: 1 }] }) // order_counters
        .mockResolvedValueOnce({ rows: [{ display_name: 'Aarav Sharma' }] }) // customers.display_name
        .mockResolvedValueOnce({ rows: [{ id: sessId }] }) // participant lockSession
        .mockResolvedValueOnce({ rows: [] }) // participant lookup
        .mockResolvedValueOnce({ rows: [{ next_num: 1 }] }) // participant max guest_number
        .mockResolvedValueOnce({ rows: [{ guest_number: 1, display_label: 'Aarav Sharma' }] }) // participant insert
        .mockResolvedValueOnce({ rows: [{ id: orderId }] }) // insert orders
        .mockResolvedValueOnce({ rows: [{ id: menuId, course_sequence: 1, prep_time_minutes: 15 }] }) // menu_items meta
        .mockResolvedValueOnce({ rows: [] }) // insert order_items
        .mockResolvedValueOnce({ rows: [] }) // insert order_events
        .mockResolvedValueOnce({ rows: [{ id: orderId, status: 'AWAITING_PAYMENT', diner_label: 'Aarav Sharma' }] }) // getOrderInTx order
        .mockResolvedValueOnce({ rows: [] }); // getOrderInTx items

      const placed = await service.placeOrder(
        orgId,
        {
          session_id: sessId,
          idempotency_key: idemKey,
          items: [{ menu_item_id: menuId, quantity: 1, modifiers: [], portion: 'FULL' }],
          order_type: 'DINE_IN',
        } as never,
        custId,
        'CUSTOMER',
        { customerId: custId, sessionId: sessId },
      );

      expect(placed.id).toBe(orderId);
      const custQuery = queryMock.mock.calls.find(
        (c) => typeof c[0] === 'string' && c[0].includes('FROM customers'),
      )?.[0] as string;
      expect(custQuery).toContain('SELECT display_name FROM customers');
      expect(custQuery).not.toContain('SELECT name FROM customers');
    });
  });
});

