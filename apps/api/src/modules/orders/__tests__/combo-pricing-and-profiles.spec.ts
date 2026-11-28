import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fc from 'fast-check';
import type { PoolClient } from 'pg';
import { computeComboUnitPricePaise, PricingValidationError } from '../pricing.engine.js';
import { syncOrderPreferencesToDinerProfileInTx } from '../profile-preferences.helper.js';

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
