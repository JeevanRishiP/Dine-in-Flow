import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fc from 'fast-check';
import type { PoolClient } from 'pg';
import {
  computeComboUnitPricePaise,
  allocatePaiseBucketsExact,
  decomposeComboLineIntoOrderItems,
  PricingValidationError,
} from '../pricing.engine.js';
import { syncOrderPreferencesToDinerProfileInTx } from '../profile-preferences.helper.js';
import { OrdersService } from '../orders.service.js';
import { PlaceOrderSchema } from '../orders.dto.js';
import * as dbClient from '../../../db/client.js';

const COMP_MAIN = 'd4d75486-bbc6-449e-8366-f6697cc14301';
const COMP_DAL = 'c7bcc521-c8a7-4380-9add-762c8b22b5e9';
const COMP_BREAD = '6e932d71-a53b-4fff-9a1a-4ea6ea0bcd88';

describe('computeComboUnitPricePaise — Composed Combo Pricing Rules (integer paise)', () => {
  const sampleComponents = [
    {
      component_item_id: COMP_MAIN,
      name: 'Butter Chicken',
      full_price_paise: 40000,
      allow_half_portion: true,
      half_price_paise: 25000,
      default_quantity: 1,
      is_removable: false,
      allow_extra_quantity: true,
      allow_size_change: true,
    },
    {
      component_item_id: COMP_DAL,
      name: 'Dal Makhani',
      full_price_paise: 30000,
      allow_half_portion: true,
      half_price_paise: 19000,
      default_quantity: 1,
      is_removable: true,
      allow_extra_quantity: true,
      allow_size_change: true,
    },
    {
      component_item_id: COMP_BREAD,
      name: 'Butter Naan',
      full_price_paise: 7000,
      allow_half_portion: false,
      half_price_paise: null,
      default_quantity: 2,
      is_removable: true,
      allow_extra_quantity: true,
      allow_size_change: false,
    },
  ];
  // 10% combo bundle discount -> 40000*0.9 + 30000*0.9 + 2*7000*0.9 = 36000 + 27000 + 12600 = 75600
  const baseComboPricePaise = 75600;
  const comboDiscountBps = 1000;

  it('preserves base bundle price when default quantities and FULL sizes are kept', () => {
    const res = computeComboUnitPricePaise({
      baseComboPricePaise,
      comboDiscountBps,
      components: sampleComponents,
      selections: [
        {
          component_item_id: COMP_MAIN,
          quantity: 1,
          plates: [{ portion: 'FULL', modifiers: [] }],
        },
        {
          component_item_id: COMP_DAL,
          quantity: 1,
          plates: [{ portion: 'FULL', modifiers: [] }],
        },
        {
          component_item_id: COMP_BREAD,
          quantity: 2,
          plates: [
            { portion: 'FULL', modifiers: [] },
            { portion: 'FULL', modifiers: [] },
          ],
        },
      ],
    });
    expect(res.unit_price_paise).toBe(75600);
    expect(res.size_adjustment_paise).toBe(0);
    expect(res.removed_adjustment_paise).toBe(0);
    expect(res.extra_items_paise).toBe(0);
  });

  it('applies Rule 5 size-downgrade delta (H - F_combo) and full a-la-carte price for extra units + modifiers', () => {
    // Downgrade Butter Chicken included plate to HALF (H=25000, F_combo=36000 => -11000),
    // Add 1 extra Butter Naan (full a-la-carte +7000),
    // Add Extra Butter modifier on Dal (+3500)
    const res = computeComboUnitPricePaise({
      baseComboPricePaise,
      comboDiscountBps,
      components: sampleComponents,
      selections: [
        {
          component_item_id: COMP_MAIN,
          quantity: 1,
          plates: [{ portion: 'HALF', modifiers: [] }],
        },
        {
          component_item_id: COMP_DAL,
          quantity: 1,
          plates: [
            {
              portion: 'FULL',
              modifiers: [{ modifier_id: 'mod-1', name: 'Extra Butter', price_paise: 3500 }],
            },
          ],
        },
        {
          component_item_id: COMP_BREAD,
          quantity: 3,
          plates: [
            { portion: 'FULL', modifiers: [] },
            { portion: 'FULL', modifiers: [] },
            { portion: 'FULL', modifiers: [] },
          ],
        },
      ],
    });

    expect(res.size_adjustment_paise).toBe(-11000);
    expect(res.extra_items_paise).toBe(7000);
    expect(res.component_modifiers_paise).toBe(3500);
    expect(res.unit_price_paise).toBe(75600 - 11000 + 7000 + 3500);
    expect(Number.isInteger(res.unit_price_paise)).toBe(true);
  });

  it('deducts removable component value cleanly and blocks removing non-removable items', () => {
    const removedDal = computeComboUnitPricePaise({
      baseComboPricePaise,
      comboDiscountBps,
      components: sampleComponents,
      selections: [
        { component_item_id: COMP_DAL, quantity: 0, plates: [] },
      ],
    });
    expect(removedDal.removed_adjustment_paise).toBe(-27000);
    expect(removedDal.unit_price_paise).toBe(75600 - 27000);

    expect(() =>
      computeComboUnitPricePaise({
        baseComboPricePaise,
        comboDiscountBps,
        components: sampleComponents,
        selections: [{ component_item_id: COMP_MAIN, quantity: 0, plates: [] }],
      }),
    ).toThrow(PricingValidationError);
  });

  it('blocks size change when allow_size_change=false', () => {
    expect(() =>
      computeComboUnitPricePaise({
        baseComboPricePaise,
        comboDiscountBps,
        components: sampleComponents,
        selections: [
          {
            component_item_id: COMP_BREAD,
            quantity: 2,
            plates: [
              { portion: 'HALF', modifiers: [] },
              { portion: 'FULL', modifiers: [] },
            ],
          },
        ],
      }),
    ).toThrow(PricingValidationError);
  });

  it('always computes exact positive integer paise across randomized valid combo configurations', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<'FULL' | 'HALF'>('FULL', 'HALF'),
        fc.integer({ min: 0, max: 1 }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 5000 }),
        (mainSize, dalQty, breadQty, modPaise) => {
          const out = computeComboUnitPricePaise({
            baseComboPricePaise,
            comboDiscountBps,
            components: sampleComponents,
            selections: [
              {
                component_item_id: COMP_MAIN,
                quantity: 1,
                plates: [{ portion: mainSize, modifiers: [{ modifier_id: 'm', name: 'M', price_paise: modPaise }] }],
              },
              {
                component_item_id: COMP_DAL,
                quantity: dalQty,
                plates: dalQty === 1 ? [{ portion: 'FULL', modifiers: [] }] : [],
              },
              {
                component_item_id: COMP_BREAD,
                quantity: breadQty,
                plates: Array.from({ length: breadQty }, () => ({ portion: 'FULL' as const, modifiers: [] })),
              },
            ],
          });
          expect(Number.isInteger(out.unit_price_paise)).toBe(true);
          expect(out.unit_price_paise).toBeGreaterThan(0);
        },
      ),
    );
  });
});

describe('syncOrderPreferencesToDinerProfileInTx', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('skips DB queries when save_preferences_to_profile is false or customer_id is missing', async () => {
    const db = { query: vi.fn() } as unknown as PoolClient;
    await syncOrderPreferencesToDinerProfileInTx(db, 'org-1', 'ord-1', {
      customer_id: 'cust-1',
      diner_profile_id: 'prof-1',
      save_preferences_to_profile: false,
    });
    await syncOrderPreferencesToDinerProfileInTx(db, 'org-1', 'ord-1', {
      customer_id: null,
      diner_profile_id: 'prof-1',
      save_preferences_to_profile: true,
    });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('merges preference-linked selections into diner_profiles.preferences on PAID settlement', async () => {
    const queryMock = vi
      .fn()
      // 1) order_items
      .mockResolvedValueOnce({
        rows: [
          {
            diner_profile_id: 'prof-1',
            modifiers: [{ modifier_id: 'mod-mild' }],
            combo_selections: [
              {
                plates: [{ diner_profile_id: 'prof-1', modifier_ids: ['mod-less-oil'] }],
              },
            ],
          },
        ],
      })
      // 2) linked modifiers
      .mockResolvedValueOnce({
        rows: [
          {
            modifier_id: 'mod-mild',
            preference_key: 'SPICE_LEVEL',
            preference_value: 'MILD',
            selection_type: 'SINGLE',
          },
          {
            modifier_id: 'mod-less-oil',
            preference_key: 'OIL_LEVEL',
            preference_value: 'LESS_OIL',
            selection_type: 'SINGLE',
          },
        ],
      })
      // 3) set_config('app.customer_id')
      .mockResolvedValueOnce({ rows: [] })
      // 4) UPDATE diner_profiles
      .mockResolvedValueOnce({ rows: [] });

    const db = { query: queryMock } as unknown as PoolClient;
    await syncOrderPreferencesToDinerProfileInTx(db, 'org-1', 'ord-1', {
      customer_id: 'cust-1',
      diner_profile_id: 'prof-1',
      save_preferences_to_profile: true,
    });

    const updateCall = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('UPDATE diner_profiles'),
    );
    expect(updateCall).toBeDefined();
    expect(JSON.parse(String(updateCall![1][3]))).toEqual({
      SPICE_LEVEL: 'MILD',
      OIL_LEVEL: 'LESS_OIL',
    });
  });
});

describe('allocatePaiseBucketsExact & decomposeComboLineIntoOrderItems', () => {
  it('allocates exact integer paise across variable quantities with zero float drift', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1000, max: 5000000 }),
        fc.array(
          fc.record({
            quantity: fc.integer({ min: 1, max: 12 }),
            weight_paise: fc.integer({ min: 100, max: 100000 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (totalTargetPaise, specs) => {
          const allocated = allocatePaiseBucketsExact(
            totalTargetPaise,
            specs.map((s, idx) => ({ ...s, payload: idx })),
          );
          for (const row of allocated) {
            expect(Number.isInteger(row.unit_price_paise)).toBe(true);
            expect(Number.isInteger(row.line_total_paise)).toBe(true);
            expect(row.unit_price_paise * row.quantity).toBe(row.line_total_paise);
          }
          const sum = allocated.reduce((acc, r) => acc + r.line_total_paise, 0);
          expect(sum).toBe(totalTargetPaise);
        },
      ),
    );
  });

  it('decomposes combo into separate order_items rows per dish/size/table while keeping total paise exact', () => {
    const COMP_MAIN = 'd4d75486-bbc6-449e-8366-f6697cc14301';
    const COMP_BREAD = '6e932d71-a53b-4fff-9a1a-4ea6ea0bcd88';
    const TABLE_7 = 't0000000-0000-4000-8000-000000000007';
    const TABLE_8 = 't0000000-0000-4000-8000-000000000008';

    const items = decomposeComboLineIntoOrderItems({
      parentComboItemId: 'cb000000-0000-4000-8000-000000000005',
      comboName: 'Shahi Family Grand Feast',
      comboQuantity: 1,
      comboUnitPricePaise: 278900,
      comboDiscountBps: 1000,
      components: [
        {
          component_item_id: COMP_MAIN,
          name: 'Butter Chicken',
          full_price_paise: 40000,
          allow_half_portion: true,
          half_price_paise: 25000,
          default_quantity: 1,
          is_removable: false,
          allow_extra_quantity: true,
          allow_size_change: true,
        },
        {
          component_item_id: COMP_BREAD,
          name: 'Butter Naan',
          full_price_paise: 7000,
          allow_half_portion: true,
          half_price_paise: 4500,
          default_quantity: 2,
          is_removable: true,
          allow_extra_quantity: true,
          allow_size_change: true,
        },
      ],
      selections: [
        {
          component_item_id: COMP_MAIN,
          quantity: 1,
          target_table_id: TABLE_7,
          plates: [{ portion: 'FULL', modifiers: [], target_table_id: TABLE_7 }],
        },
        {
          component_item_id: COMP_BREAD,
          quantity: 2,
          plates: [
            { portion: 'FULL', modifiers: [], target_table_id: TABLE_7 },
            { portion: 'HALF', modifiers: [], target_table_id: TABLE_8 },
          ],
        },
      ],
    });

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      menu_item_id: COMP_MAIN,
      combo_name: 'Shahi Family Grand Feast',
      portion: 'FULL',
      quantity: 1,
      target_table_id: TABLE_7,
    });
    expect(items[1]).toMatchObject({
      menu_item_id: COMP_BREAD,
      portion: 'FULL',
      quantity: 1,
      target_table_id: TABLE_7,
    });
    expect(items[2]).toMatchObject({
      menu_item_id: COMP_BREAD,
      name_snapshot: 'Butter Naan (Half)',
      portion: 'HALF',
      quantity: 1,
      target_table_id: TABLE_8,
    });
    const sum = items.reduce((acc, i) => acc + i.line_total_paise, 0);
    expect(sum).toBe(278900);
  });

  it('OrdersService.placeOrder expands a combo into individual order_items rows with shared combo_group_id and station routing', async () => {
    const orgId = '7762b6af-d052-4e74-b917-39e3c56e7914';
    const outletId = '71ad00a6-d79b-4035-b563-bf9543fcfa86';
    const sessionId = '20000000-0000-4000-8000-000000000001';
    const orderId = '20000000-0000-4000-8000-000000000002';
    const table7Id = '20000000-0000-4000-8000-000000000007';
    const table8Id = '20000000-0000-4000-8000-000000000008';
    const comboId = 'cb000000-0000-4000-8000-000000000005';
    const curryStationId = 'st000000-0000-4000-8000-000000000001';
    const tandoorStationId = 'st000000-0000-4000-8000-000000000002';

    const queryMock = vi
      .fn()
      // 0. pg_advisory_xact_lock
      .mockResolvedValueOnce({ rows: [] })
      // 1. Idempotency check
      .mockResolvedValueOnce({ rows: [] })
      // 2. Session lookup
      .mockResolvedValueOnce({
        rows: [
          {
            id: sessionId,
            table_id: table7Id,
            outlet_id: outletId,
            status: 'OPEN',
            customer_id: null,
            temp_customer_id: null,
            billing_mode: 'PAY_UPFRONT',
            gst_regime: 'REGULAR',
            gst_mode: 'EXCLUSIVE',
            default_gst_rate_bps: 500,
          },
        ],
      })
      // 3. Menu items
      .mockResolvedValueOnce({
        rows: [
          {
            id: comboId,
            name: 'Shahi Family Grand Feast',
            price_paise: 75600,
            is_available: true,
            is_active: true,
            outlet_id: outletId,
            allow_half_portion: false,
            half_price_paise: null,
            is_combo: true,
            combo_discount_bps: 1000,
          },
        ],
      })
      // 4. Item availability schedule
      .mockResolvedValueOnce({ rows: [] })
      // 5. menu_combo_components
      .mockResolvedValueOnce({
        rows: [
          {
            combo_item_id: comboId,
            component_item_id: COMP_MAIN,
            default_quantity: 1,
            is_removable: false,
            allow_extra_quantity: true,
            allow_size_change: true,
            comp_name: 'Butter Chicken',
            comp_price_paise: 40000,
            comp_is_available: true,
            comp_is_active: true,
            comp_outlet_id: outletId,
            comp_allow_half_portion: true,
            comp_half_price_paise: 25000,
          },
          {
            combo_item_id: comboId,
            component_item_id: COMP_BREAD,
            default_quantity: 2,
            is_removable: true,
            allow_extra_quantity: true,
            allow_size_change: false,
            comp_name: 'Butter Naan',
            comp_price_paise: 7000,
            comp_is_available: true,
            comp_is_active: true,
            comp_outlet_id: outletId,
            comp_allow_half_portion: false,
            comp_half_price_paise: null,
          },
        ],
      })
      // 6. Target tables validation (including per-component table8Id)
      .mockResolvedValueOnce({ rows: [{ id: table7Id }, { id: table8Id }] })
      // 7. order_counters sequence
      .mockResolvedValueOnce({ rows: [{ last_seq: 1 }] })
      // 8. Participant lock & lookup & insert
      .mockResolvedValueOnce({ rows: [{ id: sessionId }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ next_num: 1 }] })
      .mockResolvedValueOnce({ rows: [{ guest_number: 1, display_label: 'Guest 1' }] })
      // 10. Insert orders
      .mockResolvedValueOnce({ rows: [{ id: orderId }] })
      // 10. Menu metadata for decomposed component items (station_id + course_sequence)
      .mockResolvedValueOnce({
        rows: [
          { id: COMP_MAIN, course_sequence: 2, prep_time_minutes: 20, station_id: curryStationId },
          { id: COMP_BREAD, course_sequence: 2, prep_time_minutes: 8, station_id: tandoorStationId },
        ],
      })
      // 11. Batch insert decomposed order_items
      .mockResolvedValueOnce({ rows: [] })
      // 12. Insert order_events
      .mockResolvedValueOnce({ rows: [] })
      // 13. getOrderInTx order
      .mockResolvedValueOnce({ rows: [{ id: orderId, status: 'AWAITING_PAYMENT', table_number: 'T07' }] })
      // 14. getOrderInTx items
      .mockResolvedValueOnce({ rows: [] });

    vi.spyOn(dbClient, 'withTenantContextRaw').mockImplementation(
      async <T>(_org: string, fn: (c: PoolClient) => Promise<T>) =>
        fn({ query: queryMock } as unknown as PoolClient),
    );

    const svc = new OrdersService();
    await svc.placeOrder(
      orgId,
      {
        session_id: sessionId,
        idempotency_key: '10000000-0000-4000-8000-000000000099',
        items: [
          {
            menu_item_id: comboId,
            quantity: 1,
            portion: 'FULL',
            modifiers: [],
            combo_selections: [
              {
                component_item_id: COMP_MAIN,
                quantity: 1,
                portion: 'FULL',
                modifier_ids: [],
                target_table_id: table7Id,
                plates: [{ portion: 'FULL', modifier_ids: [], target_table_id: table7Id }],
              },
              {
                component_item_id: COMP_BREAD,
                quantity: 2,
                portion: 'FULL',
                modifier_ids: [],
                target_table_id: table8Id,
                plates: [
                  { portion: 'FULL', modifier_ids: [], target_table_id: table8Id },
                  { portion: 'FULL', modifier_ids: [], target_table_id: table8Id },
                ],
              },
            ],
          },
        ],
        tip_paise: 0,
        order_type: 'DINE_IN',
      },
      'cust-actor',
      'CUSTOMER',
      { sessionId },
    );

    const insertItemsCall = queryMock.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('INSERT INTO order_items'),
    );
    expect(insertItemsCall).toBeDefined();
    const sql = String(insertItemsCall![0]);
    const params = insertItemsCall![1] as unknown[];
    expect(sql).toContain('combo_group_id');
    expect(sql).toContain('combo_component_item_id');
    expect(sql).toContain('portion');
    // Two decomposed component rows * 23 columns = 46 params
    expect(params).toHaveLength(46);
    // Row 1: Butter Chicken on table7 -> curryStationId
    expect(params[2]).toBe(COMP_MAIN);
    expect(params[3]).toBe('Butter Chicken');
    expect(params[5]).toBe(1);
    expect(params[9]).toBe(table7Id);
    expect(params[18]).toBe(curryStationId);
    // Row 2: Butter Naan (qty 2) on table8 -> tandoorStationId
    expect(params[23 + 2]).toBe(COMP_BREAD);
    expect(params[23 + 3]).toBe('Butter Naan');
    expect(params[23 + 5]).toBe(2);
    expect(params[23 + 9]).toBe(table8Id);
    expect(params[23 + 18]).toBe(tandoorStationId);
    // Shared combo_group_id & exact sum = 75600 paise
    expect(params[19]).toBe(params[23 + 19]);
    expect(Number(params[6]) + Number(params[23 + 6])).toBe(75600);
  });

  it('PlaceOrderSchema allows descriptive line notes up to 2000 chars for multi-dish orders and rejects oversized payloads', () => {
    const valid = PlaceOrderSchema.safeParse({
      session_id: '20000000-0000-4000-8000-000000000001',
      idempotency_key: '20000000-0000-4000-8000-000000000002',
      items: [
        {
          menu_item_id: COMP_MAIN,
          quantity: 1,
          notes: 'a'.repeat(750),
        },
      ],
    });
    expect(valid.success).toBe(true);

    const tooLong = PlaceOrderSchema.safeParse({
      session_id: '20000000-0000-4000-8000-000000000001',
      idempotency_key: '20000000-0000-4000-8000-000000000003',
      items: [
        {
          menu_item_id: COMP_MAIN,
          quantity: 1,
          notes: 'a'.repeat(2001),
        },
      ],
    });
    expect(tooLong.success).toBe(false);
  });
});
