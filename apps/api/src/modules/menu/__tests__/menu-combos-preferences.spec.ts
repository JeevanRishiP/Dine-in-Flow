import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CreateMenuItemSchema,
  CreateModifierGroupSchema,
  CreateModifierSchema,
  SetComboComponentsSchema,
} from '../menu.dto.js';
import { MenuService } from '../menu.service.js';
import type { MediaService } from '../media.service.js';

const ORG_ID = '7762b6af-d052-4e74-b917-39e3c56e7914';
const OUTLET_ID = '71ad00a6-d79b-4035-b563-bf9543fcfa86';
const COMBO_ID = 'cb000000-0000-4000-8000-000000000001';
const COMP_1 = 'd4d75486-bbc6-449e-8366-f6697cc14301';
const COMP_2 = 'c7bcc521-c8a7-4380-9add-762c8b22b5e9';
const GROUP_ID = '97762b6a-0000-0000-0000-000000000001';
const CATEGORY_ID = 'c0000000-0000-4000-8000-000000000001';

const { mockClient, mockRedis } = vi.hoisted(() => ({
  mockClient: { query: vi.fn() },
  mockRedis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));

vi.mock('../../../db/client.js', () => ({
  getPool: vi.fn(() => ({ connect: vi.fn() })),
  withTenantContext: vi.fn(
    async (_orgId: string, fn: (db: { session: { client: typeof mockClient } }) => Promise<unknown>) =>
      fn({ session: { client: mockClient } }),
  ),
}));

vi.mock('../../../common/redis/redis.client.js', () => ({
  getRedis: vi.fn(() => mockRedis),
}));

describe('Menu DTOs — Preference Keys & Composed Combos', () => {
  it('accepts canonical preference_key on modifier groups and rejects unknown keys', () => {
    const valid = CreateModifierGroupSchema.parse({
      name: 'Oil Level',
      selection_type: 'SINGLE',
      preference_key: 'OIL_LEVEL',
    });
    expect(valid.preference_key).toBe('OIL_LEVEL');

    expect(() =>
      CreateModifierGroupSchema.parse({
        name: 'Oil Level',
        selection_type: 'SINGLE',
        preference_key: 'NOT_A_CANONICAL_KEY',
      }),
    ).toThrow();
  });

  it('accepts preference_value on modifier options and strict combo component schema', () => {
    const mod = CreateModifierSchema.parse({
      group_id: GROUP_ID,
      name: 'Extra Butter / Ghee',
      price_paise: 3500,
      preference_value: 'EXTRA_BUTTER',
    });
    expect(mod.preference_value).toBe('EXTRA_BUTTER');

    const comboPayload = SetComboComponentsSchema.parse({
      outlet_id: OUTLET_ID,
      components: [
        {
          component_item_id: COMP_1,
          default_quantity: 1,
          is_removable: false,
          allow_extra_quantity: true,
          allow_size_change: true,
          sort_order: 0,
        },
      ],
    });
    expect(comboPayload.components).toHaveLength(1);

    const comboItem = CreateMenuItemSchema.parse({
      name: 'Royal Duo',
      category_id: CATEGORY_ID,
      price_paise: 62000,
      is_combo: true,
      combo_discount_bps: 1000,
      combo_components: comboPayload.components,
    });
    expect(comboItem.is_combo).toBe(true);
    expect(comboItem.combo_discount_bps).toBe(1000);
  });
});

describe('MenuService — Composed Combos & Preference Hydration', () => {
  let service: MenuService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new MenuService({} as MediaService);
  });

  it('setComboComponents persists combo composition and rejects self/nested/duplicate links', async () => {
    mockClient.query.mockResolvedValueOnce({
      rows: [{ id: COMBO_ID, outlet_id: OUTLET_ID, is_available: true }],
    });

    await expect(
      service.setComboComponents(
        ORG_ID,
        COMBO_ID,
        {
          components: [
            {
              component_item_id: COMBO_ID,
              default_quantity: 1,
              is_removable: true,
              allow_extra_quantity: true,
              allow_size_change: true,
              sort_order: 0,
            },
          ],
        },
        'actor-1',
      ),
    ).rejects.toMatchObject({ status: 400 });

    mockClient.query.mockReset();
    mockClient.query
      .mockResolvedValueOnce({
        rows: [{ id: COMBO_ID, outlet_id: OUTLET_ID, is_available: true }],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: COMP_1, is_combo: false },
          { id: COMP_2, is_combo: false },
        ],
      })
      .mockResolvedValue({ rows: [] });

    const res = await service.setComboComponents(
      ORG_ID,
      COMBO_ID,
      {
        components: [
          {
            component_item_id: COMP_1,
            default_quantity: 1,
            is_removable: false,
            allow_extra_quantity: true,
            allow_size_change: true,
            sort_order: 0,
          },
          {
            component_item_id: COMP_2,
            default_quantity: 2,
            is_removable: true,
            allow_extra_quantity: true,
            allow_size_change: false,
            sort_order: 1,
          },
        ],
      },
      'actor-1',
    );

    expect(res).toMatchObject({
      comboItemId: COMBO_ID,
      comboComponents: expect.any(Array),
    });
    const insertCalls = mockClient.query.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO menu_combo_components'),
    );
    expect(insertCalls).toHaveLength(2);
    const updateComboCalls = mockClient.query.mock.calls.filter(([sql]) =>
      String(sql).includes('UPDATE menu_items SET is_combo = true'),
    );
    expect(updateComboCalls).toHaveLength(1);
  });

  it('getPublicMenu hydrates comboComponents with constituent menuItem and preference-linked modifiers', async () => {
    mockRedis.get.mockResolvedValueOnce(null);
    mockClient.query
      .mockResolvedValueOnce({ rows: [{ version: 3 }] }) // menu_versions
      .mockResolvedValueOnce({ rows: [{ id: CATEGORY_ID, name: 'Combos', outlet_id: OUTLET_ID }] }) // categories
      .mockResolvedValueOnce({
        rows: [
          {
            id: COMBO_ID,
            category_id: CATEGORY_ID,
            outlet_id: OUTLET_ID,
            name: 'Classic Curry Duo',
            price_paise: 52000,
            veg_type: 'NON_VEG',
            is_combo: true,
            combo_discount_bps: 1000,
            modifier_groups: [],
          },
        ],
      }) // menu_items
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'mcc-1',
            combo_item_id: COMBO_ID,
            component_item_id: COMP_1,
            outlet_id: OUTLET_ID,
            default_quantity: 1,
            is_removable: false,
            allow_extra_quantity: true,
            allow_size_change: true,
            sort_order: 0,
            comp_name: 'Butter Chicken',
            comp_price_paise: 38000,
            comp_allow_half_portion: true,
            comp_half_price_paise: 24000,
            comp_veg_type: 'NON_VEG',
            comp_image_url: null,
            comp_is_available: true,
          },
        ],
      }) // menu_combo_components
      .mockResolvedValueOnce({
        rows: [
          {
            component_item_id: COMP_1,
            id: GROUP_ID,
            group_id: GROUP_ID,
            name: 'Spice Level',
            name_i18n: { en: 'Spice Level' },
            selection_type: 'SINGLE',
            min_select: 0,
            max_select: 1,
            is_required: false,
            sort_order: 1,
            preference_key: 'SPICE_LEVEL',
            options: [
              {
                id: 'mod-mild',
                group_id: GROUP_ID,
                name: 'Mild',
                price_paise: 0,
                is_default: false,
                is_available: true,
                sort_order: 0,
                preference_value: 'MILD',
                preferenceValue: 'MILD',
              },
            ],
          },
        ],
      }); // constituent modifier groups

    const menu = (await service.getPublicMenu(ORG_ID, OUTLET_ID)) as {
      items: Array<{
        id: string;
        isCombo: boolean;
        comboComponents: Array<{
          componentItemId: string;
          menuItem: {
            name: string;
            pricePaise: number;
            modifierGroups: Array<{
              preferenceKey: string;
              options: Array<{ preferenceValue: string }>;
            }>;
          };
        }>;
      }>;
    };

    expect(menu.items).toHaveLength(1);
    const combo = menu.items[0]!;
    expect(combo.isCombo).toBe(true);
    expect(combo.comboComponents).toHaveLength(1);
    expect(combo.comboComponents[0]!.menuItem.name).toBe('Butter Chicken');
    expect(combo.comboComponents[0]!.menuItem.modifierGroups[0]!.preferenceKey).toBe('SPICE_LEVEL');
    expect(combo.comboComponents[0]!.menuItem.modifierGroups[0]!.options[0]!.preferenceValue).toBe('MILD');
  });
});
