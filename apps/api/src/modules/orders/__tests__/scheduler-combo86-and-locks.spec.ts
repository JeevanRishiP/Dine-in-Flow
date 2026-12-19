import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PoolClient } from 'pg';
import {
  scheduleOrderItems,
  sortKdsItemTickets,
  type KdsItemTicket,
} from '../../../services/kitchen-scheduler.js';
import { KitchenSchedulerService } from '../kitchen-scheduler.service.js';
import { PaymentExpiryCleanupService } from '../payment-expiry-cleanup.service.js';
import { OrdersService } from '../orders.service.js';
import { ErrorCode } from '@dineflow/contracts';
import * as dbClient from '../../../db/client.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OUTLET_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const ORDER_ID = '44444444-4444-4444-8444-444444444444';
const STAFF_ID = '55555555-5555-4555-8555-555555555555';
const COMBO_ID = '66666666-6666-4666-8666-666666666666';
const COMP_MANDATORY_ID = '77777777-7777-4777-8777-777777777771';
const COMP_REMOVABLE_ID = '77777777-7777-4777-8777-777777777772';

function makeKdsTicket(overrides: Partial<KdsItemTicket> = {}): KdsItemTicket {
  return {
    itemId: 'item-default',
    orderId: 'order-default',
    orderDisplayId: 'ORD-0001',
    orderType: 'DINE_IN',
    tableNumber: 'T01',
    scheduledFor: null,
    dishName: 'Butter Naan',
    quantity: 1,
    modifiers: [],
    spiceLevel: 1,
    notes: null,
    isComboItem: false,
    comboName: null,
    courseSequence: 2,
    prepTimeMinutes: 10,
    targetFireAt: '2026-12-03T12:10:00.000Z',
    holdStatus: 'ACTIVE',
    itemStatus: 'CONFIRMED',
    paidAt: null,
    firedAt: null,
    createdAt: null,
    ...overrides,
  };
}

describe('Phase 2 Hardening: Scheduler, Pre-Book Check-In, Combo 86 & Ticker Locks', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('sortKdsItemTickets keeps earlier PAID orders ahead of later POSTPAID_OPEN (paidAt = null) orders', () => {
    const paidEarlier = makeKdsTicket({
      itemId: 'paid-1200',
      orderId: 'ord-paid',
      orderDisplayId: 'ORD-0101',
      paidAt: '2026-12-03T12:00:00.000Z',
      firedAt: '2026-12-03T12:00:00.000Z',
      createdAt: '2026-12-03T11:59:00.000Z',
    });
    const postpaidLater = makeKdsTicket({
      itemId: 'postpaid-1205',
      orderId: 'ord-postpaid',
      orderDisplayId: 'ORD-0102',
      paidAt: null,
      firedAt: '2026-12-03T12:05:00.000Z',
      createdAt: '2026-12-03T12:04:00.000Z',
    });
    const postpaidCreatedOnly1203 = makeKdsTicket({
      itemId: 'postpaid-1203',
      orderId: 'ord-postpaid-2',
      orderDisplayId: 'ORD-0103',
      paidAt: null,
      firedAt: null,
      createdAt: '2026-12-03T12:03:00.000Z',
    });

    const sorted = sortKdsItemTickets([postpaidLater, postpaidCreatedOnly1203, paidEarlier]);
    expect(sorted.map((t) => t.itemId)).toEqual([
      'paid-1200',
      'postpaid-1203',
      'postpaid-1205',
    ]);
  });

  it('scheduleOrderItems computes per-course maxPrep (C1 fires without waiting on C2) and respects defaultServeTiming & overrides', () => {
    const now = new Date('2026-12-03T12:00:00.000Z');
    const outputs = scheduleOrderItems(
      {
        orderType: 'DINE_IN',
        paidAt: now,
        items: [
          {
            id: 'starter-10m',
            courseSequence: 1,
            prepTimeMinutes: 10,
            defaultServeTiming: 'IMMEDIATE',
          },
          {
            id: 'biryani-30m',
            courseSequence: 2,
            prepTimeMinutes: 30,
            defaultServeTiming: 'IMMEDIATE',
          },
          {
            id: 'naan-6m',
            courseSequence: 2,
            prepTimeMinutes: 6,
            defaultServeTiming: 'IMMEDIATE',
          },
          {
            id: 'lime-soda-3m',
            courseSequence: 4,
            prepTimeMinutes: 3,
            defaultServeTiming: 'IMMEDIATE',
          },
          {
            id: 'gulab-hold-5m',
            courseSequence: 3,
            prepTimeMinutes: 5,
            defaultServeTiming: 'SERVE_LATER',
          },
          {
            id: 'gulab-now-5m',
            courseSequence: 3,
            prepTimeMinutes: 5,
            defaultServeTiming: 'SERVE_LATER',
            serveTiming: 'IMMEDIATE',
          },
        ],
      },
      now,
    );

    const byId = new Map(outputs.map((o) => [o.id, o]));
    // Course 1 Starter (10m) fires immediately instead of waiting behind 30m Biryani
    expect(byId.get('starter-10m')?.holdStatus).toBe('ACTIVE');
    // Course 2 Biryani (30m) fires immediately; Course 2 Naan (6m) syncs for late landing
    expect(byId.get('biryani-30m')?.holdStatus).toBe('ACTIVE');
    expect(byId.get('naan-6m')?.holdStatus).toBe('SCHEDULED_WAIT');
    expect(byId.get('naan-6m')?.targetFireAt.toISOString()).toBe('2026-12-03T12:22:00.000Z');
    // Course 4 Fresh Lime Soda (IMMEDIATE) fires right now instead of SERVE_LATER_HOLD
    expect(byId.get('lime-soda-3m')?.holdStatus).toBe('ACTIVE');
    // Course 3 Dessert with DB default SERVE_LATER holds; customer override IMMEDIATE fires now
    expect(byId.get('gulab-hold-5m')?.holdStatus).toBe('SERVE_LATER_HOLD');
    expect(byId.get('gulab-now-5m')?.holdStatus).toBe('ACTIVE');
  });

  it('PRE_BOOK_DINE_IN with ON_GUEST_CHECKIN holds all items in SCHEDULED_WAIT until staff checkinFireOrder', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const scheduledFor = new Date('2026-12-03T19:00:00.000Z');
    const mockDb = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('FROM orders o') && sql.includes('prebook_fire_mode')) {
          return {
            rows: [
              {
                id: ORDER_ID,
                order_type: 'PRE_BOOK_DINE_IN',
                scheduled_for: scheduledFor,
                outlet_id: OUTLET_ID,
                paid_at: new Date('2026-12-03T12:00:00.000Z'),
                awaiting_guest_checkin: false,
                guest_checked_in_at: null,
                prebook_fire_mode: 'ON_GUEST_CHECKIN',
              },
            ],
          };
        }
        if (sql.includes('FROM order_items oi') && sql.includes('default_serve_timing') && !sql.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                id: 'item-c1',
                course_sequence: 1,
                prep_time_minutes: 10,
                notes: null,
                hold_status: 'ACTIVE',
                status: 'CONFIRMED',
                serve_timing: null,
                default_serve_timing: 'IMMEDIATE',
              },
              {
                id: 'item-c3',
                course_sequence: 3,
                prep_time_minutes: 5,
                notes: null,
                hold_status: 'ACTIVE',
                status: 'CONFIRMED',
                serve_timing: null,
                default_serve_timing: 'SERVE_LATER',
              },
            ],
          };
        }
        if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                id: ORDER_ID,
                outlet_id: OUTLET_ID,
                order_type: 'PRE_BOOK_DINE_IN',
                status: 'CONFIRMED',
                payment_status: 'PAID',
                scheduled_for: scheduledFor,
                awaiting_guest_checkin: true,
                guest_checked_in_at: null,
                paid_at: new Date('2026-12-03T12:00:00.000Z'),
                created_at: new Date('2026-12-03T12:00:00.000Z'),
                reservation_id: null,
              },
            ],
          };
        }
        if (sql.includes('FOR UPDATE OF oi')) {
          return {
            rows: [
              {
                id: 'item-c1',
                course_sequence: 1,
                prep_time_minutes: 10,
                notes: null,
                hold_status: 'SCHEDULED_WAIT',
                status: 'CONFIRMED',
                name_snapshot: 'Paneer Tikka',
                serve_timing: null,
                default_serve_timing: 'IMMEDIATE',
              },
              {
                id: 'item-c3',
                course_sequence: 3,
                prep_time_minutes: 5,
                notes: null,
                hold_status: 'SCHEDULED_WAIT',
                status: 'CONFIRMED',
                name_snapshot: 'Gulab Jamun',
                serve_timing: null,
                default_serve_timing: 'SERVE_LATER',
              },
            ],
          };
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    const schedulerService = new KitchenSchedulerService();
    await schedulerService.scheduleOrderItemsInTx(
      mockDb,
      ORG_ID,
      ORDER_ID,
      new Date('2026-12-03T12:00:00.000Z'),
    );

    expect(
      queries.some((q) => q.sql.includes('SET awaiting_guest_checkin = TRUE')),
    ).toBe(true);
    const scheduleUpdates = queries.filter((q) => q.sql.includes('UPDATE order_items'));
    expect(scheduleUpdates).toHaveLength(2);
    expect(scheduleUpdates.every((u) => u.params[1] === 'SCHEDULED_WAIT')).toBe(true);

    // Check-in arrival fires Course 1 immediately & puts Course 3 dessert into SERVE_LATER_HOLD
    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async (_orgId, fn) => fn(mockDb),
    );
    queries.length = 0;

    const checkinResult = await schedulerService.checkinFireOrder(
      ORG_ID,
      ORDER_ID,
      STAFF_ID,
      OUTLET_ID,
    );

    expect(checkinResult.alreadyCheckedIn).toBe(false);
    expect(checkinResult.itemsFiredCount).toBe(1);
    expect(checkinResult.itemsServeLaterCount).toBe(1);
    expect(queries.some((q) => q.sql.includes('SET awaiting_guest_checkin = FALSE'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('PREBOOK_GUEST_CHECKED_IN'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('kds.item_fired'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('kds.sync_required'))).toBe(true);
  });

  it('Combo 86 validation rejects included unavailable components (409) and allows combos when removable 86 component is excluded', async () => {
    const setupComboQuoteDb = (selectedQtyForRemovable: number, selectedQtyForMandatory: number) =>
      vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(async (_orgId, fn) => {
        const db = {
          query: vi.fn(async (sql: string) => {
            if (sql.includes('FROM table_sessions ts')) {
              return {
                rows: [
                  {
                    id: SESSION_ID,
                    outlet_id: OUTLET_ID,
                    customer_id: null,
                    temp_customer_id: null,
                    gst_regime: 'REGULAR',
                    gst_mode: 'EXCLUSIVE',
                    default_gst_rate_bps: 500,
                  },
                ],
              };
            }
            if (sql.includes('FROM menu_items') && sql.includes('combo_discount_bps')) {
              return {
                rows: [
                  {
                    id: COMBO_ID,
                    name: 'Executive Combo',
                    price_paise: 45000,
                    is_available: true,
                    is_active: true,
                    outlet_id: OUTLET_ID,
                    allow_half_portion: false,
                    half_price_paise: null,
                    is_combo: true,
                    combo_discount_bps: 1000,
                    gst_rate_bps: 500,
                    category_gst_rate_bps: 500,
                  },
                ],
              };
            }
            if (sql.includes('FROM item_availability_schedules')) {
              return { rows: [] };
            }
            if (sql.includes('FROM menu_combo_components mcc')) {
              return {
                rows: [
                  {
                    combo_item_id: COMBO_ID,
                    component_item_id: COMP_MANDATORY_ID,
                    default_quantity: 1,
                    is_removable: false,
                    allow_extra_quantity: false,
                    allow_size_change: false,
                    comp_name: 'Dal Makhani',
                    comp_price_paise: 30000,
                    comp_is_available: selectedQtyForMandatory === 0 ? true : false,
                    comp_is_active: true,
                    comp_outlet_id: OUTLET_ID,
                    comp_allow_half_portion: false,
                    comp_half_price_paise: null,
                  },
                  {
                    combo_item_id: COMBO_ID,
                    component_item_id: COMP_REMOVABLE_ID,
                    default_quantity: 1,
                    is_removable: true,
                    allow_extra_quantity: true,
                    allow_size_change: false,
                    comp_name: 'Paneer Tikka',
                    comp_price_paise: 20000,
                    comp_is_available: selectedQtyForRemovable === 999 ? true : false,
                    comp_is_active: true,
                    comp_outlet_id: OUTLET_ID,
                    comp_allow_half_portion: false,
                    comp_half_price_paise: null,
                  },
                ],
              };
            }
            return { rows: [] };
          }),
        } as unknown as PoolClient;
        return fn(db);
      });

    const ordersService = new OrdersService();

    // Case A: Removable 86'd component is still included (quantity = 1) -> 409 ITEM_UNAVAILABLE
    setupComboQuoteDb(1, 0);
    await expect(
      ordersService.quoteOrder(ORG_ID, {
        session_id: SESSION_ID,
        tip_paise: 0,
        items: [
          {
            menu_item_id: COMBO_ID,
            quantity: 1,
            portion: 'FULL',
            modifiers: [],
            combo_selections: [
              { component_item_id: COMP_MANDATORY_ID, quantity: 1, portion: 'FULL', modifier_ids: [] },
              { component_item_id: COMP_REMOVABLE_ID, quantity: 1, portion: 'FULL', modifier_ids: [] },
            ],
          },
        ],
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: ErrorCode.ITEM_UNAVAILABLE,
      message: expect.stringContaining('Combo component "Paneer Tikka" is currently out of stock (86)'),
    });

    // Case B: Removable 86'd component is excluded (quantity = 0) and mandatory dish is available -> succeeds!
    vi.restoreAllMocks();
    setupComboQuoteDb(0, 0);
    const allowedQuote = await ordersService.quoteOrder(ORG_ID, {
      session_id: SESSION_ID,
      tip_paise: 0,
      items: [
        {
          menu_item_id: COMBO_ID,
          quantity: 1,
          portion: 'FULL',
          modifiers: [],
          combo_selections: [
            { component_item_id: COMP_MANDATORY_ID, quantity: 1, portion: 'FULL', modifier_ids: [] },
            { component_item_id: COMP_REMOVABLE_ID, quantity: 0, portion: 'FULL', modifier_ids: [] },
          ],
        },
      ],
    });
    expect(allowedQuote.total_paise).toBeGreaterThan(0);
    expect(allowedQuote.price_fingerprint).toBeTruthy();
  });

  it('Background tickers use transactions with FOR UPDATE SKIP LOCKED (+ advisory xact lock) and filter awaiting_guest_checkin = FALSE', async () => {
    const clientCalls: string[] = [];
    const mockClient = {
      query: vi.fn(async (sql: string) => {
        clientCalls.push(sql);
        if (sql.includes('UPDATE order_items oi') && sql.includes('FOR UPDATE OF oi SKIP LOCKED')) {
          return {
            rows: [
              {
                id: 'item-auto-1',
                order_id: ORDER_ID,
                org_id: ORG_ID,
                outlet_id: OUTLET_ID,
                name_snapshot: 'Butter Naan',
                target_fire_at: new Date(),
              },
            ],
          };
        }
        if (sql.includes('UPDATE orders o') && sql.includes('FOR UPDATE OF o SKIP LOCKED')) {
          return { rows: [] };
        }
        if (sql.includes('UPDATE orders o') && sql.includes('status = \'PAYMENT_EXPIRED\'')) {
          return { rows: [{ id: ORDER_ID, org_id: ORG_ID, reservation_id: null }] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };

    vi.spyOn(dbClient, 'getPool').mockReturnValue({
      connect: vi.fn(async () => mockClient),
    } as never);
    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async (_orgId, fn) =>
        fn({ query: vi.fn(async () => ({ rows: [] })) } as unknown as PoolClient),
    );

    const scheduler = new KitchenSchedulerService();
    await scheduler.runSchedulerTick();

    expect(clientCalls.some((s) => s === 'BEGIN')).toBe(true);
    expect(clientCalls.some((s) => s === 'COMMIT')).toBe(true);
    expect(
      clientCalls.some(
        (s) =>
          s.includes('FOR UPDATE OF oi SKIP LOCKED') &&
          s.includes('COALESCE(o.awaiting_guest_checkin, FALSE) = FALSE'),
      ),
    ).toBe(true);
    expect(
      clientCalls.some((s) => s.includes('FOR UPDATE OF o SKIP LOCKED')),
    ).toBe(true);

    clientCalls.length = 0;
    const expiryCleanup = new PaymentExpiryCleanupService();
    const expiredCount = await expiryCleanup.cleanupExpiredCheckouts();
    expect(expiredCount).toBe(1);
    expect(clientCalls.some((s) => s === 'BEGIN')).toBe(true);
    expect(clientCalls.some((s) => s.includes('FOR UPDATE SKIP LOCKED'))).toBe(true);
    expect(clientCalls.some((s) => s.includes('pg_try_advisory_xact_lock'))).toBe(true);
  });

  it('getFlattenedKdsItems enriches modifier metadata (isDefault, preferenceKey, preferenceValue) and suppresses conflicting numeric catalog spiceLevel when DB SPICE_LEVEL modifier is present', async () => {
    const spiceModId = '88888888-8888-4888-8888-888888888801';
    const defModId = '88888888-8888-4888-8888-888888888802';
    const itemWithMods = {
      itemId: '99999999-9999-4999-8999-999999999901',
      orderId: ORDER_ID,
      displayId: 'ORD-0042',
      orderNumber: 42,
      orderType: 'DINE_IN',
      tableNumber: 'T10',
      scheduledFor: null,
      dishName: 'Chicken Tikka',
      quantity: 1,
      modifiers: [
        { modifier_id: spiceModId, name: 'Extra Spicy', price_paise: 0 },
        { modifier_id: defModId, name: 'Regular Coriander', price_paise: 0 },
      ],
      spiceLevel: 2, // Catalog numeric spice that must be suppressed when DB SPICE_LEVEL modifier exists
      notes: 'Less salt',
      portion: 'FULL',
      isComboItem: false,
      comboName: null,
      comboGroupId: null,
      parentComboItemId: null,
      comboComponentItemId: null,
      comboSelections: null,
      targetTableId: null,
      courseSequence: 1,
      prepTimeMinutes: 15,
      targetFireAt: '2026-12-03T12:00:00.000Z',
      holdStatus: 'ACTIVE',
      itemStatus: 'CONFIRMED',
      paidAt: '2026-12-03T11:55:00.000Z',
      createdAt: '2026-12-03T11:54:00.000Z',
      awaitingGuestCheckin: false,
      serveTiming: 'IMMEDIATE',
      claimedByStaffId: null,
      claimedAt: null,
      stationId: null,
      stationName: null,
      stationColor: null,
      firedAt: '2026-12-03T11:55:00.000Z',
      startedAt: null,
      readyAt: null,
      bumpedAt: null,
      recalledAt: null,
      isAddOnOrder: false,
      dinerId: null,
      dinerLabel: 'Guest 1',
    };

    const legacyItemNoUuid = {
      ...itemWithMods,
      itemId: '99999999-9999-4999-8999-999999999902',
      dishName: 'Garlic Naan',
      modifiers: ['Extra Butter'],
      spiceLevel: 1,
    };

    const mockDb = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM order_items oi')) {
          return { rows: [itemWithMods, legacyItemNoUuid] };
        }
        if (sql.includes('FROM modifiers m')) {
          return {
            rows: [
              {
                id: spiceModId,
                name: 'Extra Spicy',
                groupName: 'Spice Level',
                pricePaise: 0,
                isDefault: false,
                preferenceKey: 'SPICE_LEVEL',
                preferenceValue: 'HOT',
              },
              {
                id: defModId,
                name: 'Regular Coriander',
                groupName: 'Garnish',
                pricePaise: 0,
                isDefault: true,
                preferenceKey: 'GARNISH',
                preferenceValue: 'REGULAR',
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async (_orgId, fn) => fn(mockDb as unknown as PoolClient),
    );

    const scheduler = new KitchenSchedulerService();
    const tickets = await scheduler.getFlattenedKdsItems(ORG_ID);
    expect(tickets.length).toBe(2);

    const enrichedTicket = tickets.find((t) => t.itemId === itemWithMods.itemId)!;
    expect(enrichedTicket.spiceLevel).toBeNull();
    expect(enrichedTicket.modifiers).toEqual([
      {
        id: spiceModId,
        name: 'Extra Spicy',
        groupName: 'Spice Level',
        pricePaise: 0,
        isDefault: false,
        preferenceKey: 'SPICE_LEVEL',
        preferenceValue: 'HOT',
      },
      {
        id: defModId,
        name: 'Regular Coriander',
        groupName: 'Garnish',
        pricePaise: 0,
        isDefault: true,
        preferenceKey: 'GARNISH',
        preferenceValue: 'REGULAR',
      },
    ]);

    const legacyTicket = tickets.find((t) => t.itemId === legacyItemNoUuid.itemId)!;
    expect(legacyTicket.spiceLevel).toBe(1);
    expect(legacyTicket.modifiers).toEqual([
      {
        id: null,
        name: 'Extra Butter',
        groupName: null,
        pricePaise: 0,
        isDefault: false,
        preferenceKey: null,
        preferenceValue: null,
      },
    ]);
  });
});
