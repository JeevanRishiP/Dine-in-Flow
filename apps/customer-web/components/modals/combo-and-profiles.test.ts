import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveAutoSelectedModifiers,
  computeComboBoxUnitPricePaise,
  initializeComboSelections,
  buildPlaceOrderRequestBody,
} from './customizer-utils.ts';
import type { MenuItem, ModifierGroup, ComboCartComponentSelection } from '../../types/index.ts';
import { useOrderStore } from '../../store/useOrderStore.ts';

const PROFILE_UUID = '11111111-1111-4111-8111-111111111111';
const SESSION_UUID = '22222222-2222-4222-8222-222222222222';
const BIRYANI_UUID = '33333333-3333-4333-8333-333333333333';
const NAAN_UUID = '44444444-4444-4444-8444-444444444444';
const GULAB_UUID = '55555555-5555-4555-8555-555555555555';
const COMBO_UUID = '66666666-6666-4666-8666-666666666666';

const SPICE_GROUP: ModifierGroup = {
  id: '77777777-7777-4777-8777-000000000001',
  name: 'Spice Level',
  preferenceKey: 'SPICE_LEVEL',
  selectionType: 'SINGLE',
  minSelections: 1,
  maxSelections: 1,
  isRequired: true,
  modifiers: [
    {
      id: '88888888-8888-4888-8888-000000000001',
      name: 'Mild',
      pricePaise: 0,
      preferenceValue: 'MILD',
      isAvailable: true,
      isDefault: false,
    },
    {
      id: '88888888-8888-4888-8888-000000000002',
      name: 'Medium',
      pricePaise: 0,
      preferenceValue: 'MEDIUM',
      isAvailable: true,
      isDefault: true,
    },
    {
      id: '88888888-8888-4888-8888-000000000003',
      name: 'Hot',
      pricePaise: 0,
      preferenceValue: 'HOT',
      isAvailable: true,
      isDefault: false,
    },
  ],
};

const OIL_GROUP: ModifierGroup = {
  id: '77777777-7777-4777-8777-000000000002',
  name: 'Oil & Ghee Finishing',
  preferenceKey: 'OIL_LEVEL',
  selectionType: 'SINGLE',
  minSelections: 0,
  maxSelections: 1,
  isRequired: false,
  modifiers: [
    {
      id: '88888888-8888-4888-8888-000000000004',
      name: 'Less Oil',
      pricePaise: 0,
      preferenceValue: 'LESS_OIL',
      isAvailable: true,
    },
    {
      id: '88888888-8888-4888-8888-000000000005',
      name: 'Extra Ghee Drizzle',
      pricePaise: 3000,
      preferenceValue: 'EXTRA_GHEE',
      isAvailable: true,
    },
  ],
};

const DB_COMBO_ITEM: MenuItem = {
  id: COMBO_UUID,
  name: 'Royal Feast Combo',
  description: 'DB-composed feast combo',
  category: 'Combos',
  pricePaise: 57600,
  dietaryTag: 'VEG',
  spiceLevel: 'MEDIUM',
  cuisine: 'NORTH_INDIAN',
  isHealthy: false,
  isAvailable: true,
  rating: 4.9,
  ordersCount: 120,
  prepTimeMinutes: 25,
  imageUrl: 'https://example.com/combo.jpg',
  isCombo: true,
  comboDiscountBps: 1000,
  modifierGroups: [],
  comboComponents: [
    {
      id: 'comp-biryani',
      comboItemId: COMBO_UUID,
      componentItemId: BIRYANI_UUID,
      defaultQuantity: 1,
      isRemovable: false,
      allowExtraQuantity: true,
      allowSizeChange: true,
      sortOrder: 0,
      menuItem: {
        id: BIRYANI_UUID,
        name: 'Paneer Dum Biryani',
        pricePaise: 40000, // Full ₹400, 10% off -> combo component share ₹360 (36000)
        halfPricePaise: 26000, // Half ₹260 => Rule 5 downgrade delta H - F_combo = 26000 - 36000 = -10000
        allowHalfPortion: true,
        dietaryType: 'VEG',
        imageUrl: null,
        isAvailable: true,
        modifierGroups: [SPICE_GROUP, OIL_GROUP],
      },
    },
    {
      id: 'comp-naan',
      comboItemId: COMBO_UUID,
      componentItemId: NAAN_UUID,
      defaultQuantity: 2,
      isRemovable: true,
      allowExtraQuantity: true,
      allowSizeChange: false,
      sortOrder: 1,
      menuItem: {
        id: NAAN_UUID,
        name: 'Butter Naan',
        pricePaise: 8000, // ₹80, 10% off -> ₹72 (7200) per unit
        halfPricePaise: null,
        allowHalfPortion: false,
        dietaryType: 'VEG',
        imageUrl: null,
        isAvailable: true,
        modifierGroups: [],
      },
    },
    {
      id: 'comp-gulab',
      comboItemId: COMBO_UUID,
      componentItemId: GULAB_UUID,
      defaultQuantity: 1,
      isRemovable: true,
      allowExtraQuantity: true,
      allowSizeChange: false,
      sortOrder: 2,
      menuItem: {
        id: GULAB_UUID,
        name: 'Gulab Jamun (2 pcs)',
        pricePaise: 8000, // ₹80, 10% off -> ₹72 (7200) per unit
        halfPricePaise: null,
        allowHalfPortion: false,
        dietaryType: 'VEG',
        imageUrl: null,
        isAvailable: true,
        modifierGroups: [],
      },
    },
  ],
};

describe('Taste Profile 2-Tier Auto-Fill, Strict Opt-In & DB Combo Pricing Parity', () => {
  it('enforces Strict Opt-In Rule on order payload for anonymous and no-profile users', () => {
    const anonPayload = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-anon-1',
      isCustomerAuthenticated: false,
      menuItems: [DB_COMBO_ITEM],
      cartLines: [
        {
          cartLineId: 'line-1',
          item: DB_COMBO_ITEM,
          quantity: 1,
          portion: 'FULL',
          spiceLevel: 'MEDIUM',
          notes: '',
          selectedModifiers: [],
          // Even if polluted by stale UI state, anonymous checkout MUST NEVER transmit profile ID or opt-in flag
          dinerProfileId: PROFILE_UUID,
          savePreferencesToProfile: true,
        },
      ],
    });
    assert.strictEqual('diner_profile_id' in anonPayload, false);
    assert.strictEqual('save_preferences_to_profile' in anonPayload, false);
    assert.strictEqual('diner_profile_id' in anonPayload.items[0]!, false);

    // Logged in, but NO active profile selected -> omits both fields
    const noProfilePayload = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-auth-noprof',
      isCustomerAuthenticated: true,
      menuItems: [DB_COMBO_ITEM],
      cartLines: [
        {
          cartLineId: 'line-2',
          item: DB_COMBO_ITEM,
          quantity: 1,
          portion: 'FULL',
          spiceLevel: 'MEDIUM',
          notes: '',
          selectedModifiers: [],
        },
      ],
    });
    assert.strictEqual('diner_profile_id' in noProfilePayload, false);
    assert.strictEqual('save_preferences_to_profile' in noProfilePayload, false);

    // Logged in + profile selected + checkbox checked -> sends both fields cleanly
    const optedInPayload = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-auth-optin',
      isCustomerAuthenticated: true,
      menuItems: [DB_COMBO_ITEM],
      cartLines: [
        {
          cartLineId: 'line-3',
          item: DB_COMBO_ITEM,
          quantity: 1,
          portion: 'FULL',
          spiceLevel: 'MEDIUM',
          notes: '',
          selectedModifiers: [],
          dinerProfileId: PROFILE_UUID,
          savePreferencesToProfile: true,
        },
      ],
    });
    assert.strictEqual(optedInPayload.diner_profile_id, PROFILE_UUID);
    assert.strictEqual(optedInPayload.save_preferences_to_profile, true);
    assert.strictEqual(optedInPayload.items[0]!.diner_profile_id, PROFILE_UUID);
  });

  it('clears active profile defaults immediately in useOrderStore when deselected', async () => {
    useOrderStore.setState({
      activeProfileId: PROFILE_UUID,
      activeProfileName: 'Dad',
      activeProfileDefaults: {
        profileId: PROFILE_UUID,
        profilePreferences: { SPICE_LEVEL: 'MILD' },
        lastOrderModifiersByItem: {},
      },
    });
    await useOrderStore.getState().selectActiveProfile(null, null);
    const state = useOrderStore.getState();
    assert.strictEqual(state.activeProfileId, null);
    assert.strictEqual(state.activeProfileName, null);
    assert.strictEqual(state.activeProfileDefaults, null);
  });

  it('resolveAutoSelectedModifiers prefers Tier 1 Order History over Tier 2 Profile Preferences', () => {
    const defaultsWithBoth = {
      profileId: PROFILE_UUID,
      profilePreferences: {
        SPICE_LEVEL: 'MILD',
        OIL_LEVEL: 'LESS_OIL',
      },
      lastOrderModifiersByItem: {
        [BIRYANI_UUID]: {
          modifierIds: [
            '88888888-8888-4888-8888-000000000003', // Hot from last order overrides Mild pref
            '88888888-8888-4888-8888-999999999999', // Unavailable/deleted option must be filtered out
          ],
          notes: 'Crisp birista on side',
          orderedAt: '2026-11-28T10:00:00.000Z',
        },
      },
    };

    const tier1 = resolveAutoSelectedModifiers({
      menuItemId: BIRYANI_UUID,
      groups: [SPICE_GROUP, OIL_GROUP],
      activeProfileName: 'Dad',
      activeProfileDefaults: defaultsWithBoth,
    });
    assert.strictEqual(tier1.tier, 'HISTORY');
    assert.strictEqual(tier1.badgeText, "↺ Loaded from Dad's last order");
    assert.deepStrictEqual(tier1.modifierIds, ['88888888-8888-4888-8888-000000000003']);
    assert.strictEqual(tier1.lastOrderNotes, 'Crisp birista on side');

    // Without item history, Tier 2 matches preferenceKey -> preferenceValue
    const tier2 = resolveAutoSelectedModifiers({
      menuItemId: '99999999-9999-4999-8999-999999999999',
      groups: [SPICE_GROUP, OIL_GROUP],
      activeProfileName: 'Dad',
      activeProfileDefaults: defaultsWithBoth,
    });
    assert.strictEqual(tier2.tier, 'PROFILE');
    assert.strictEqual(tier2.badgeText, '✨ Matched to Dad');
    assert.deepStrictEqual(tier2.modifierIds, [
      '88888888-8888-4888-8888-000000000001', // MILD
      '88888888-8888-4888-8888-000000000004', // LESS_OIL
    ]);

    // Anonymous / no profile falls back to DB defaults without badges
    const none = resolveAutoSelectedModifiers({
      menuItemId: BIRYANI_UUID,
      groups: [SPICE_GROUP, OIL_GROUP],
      activeProfileName: null,
      activeProfileDefaults: null,
    });
    assert.strictEqual(none.tier, 'DEFAULT');
    assert.strictEqual(none.badgeText, null);
    assert.deepStrictEqual(none.modifierIds, ['88888888-8888-4888-8888-000000000002']); // isDefault: true
  });

  it('matches backend computeComboUnitPricePaise integer-paise math across size downgrade, removal, extras & modifiers', () => {
    const components = DB_COMBO_ITEM.comboComponents!;
    const baseSelections = initializeComboSelections({
      comboItem: DB_COMBO_ITEM,
      activeProfileId: PROFILE_UUID,
      activeProfileName: 'Dad',
      activeProfileDefaults: {
        profileId: PROFILE_UUID,
        profilePreferences: {
          SPICE_LEVEL: 'MILD',
          OIL_LEVEL: 'EXTRA_GHEE',
        },
        lastOrderModifiersByItem: {},
      },
    });

    // Customize:
    // 1. Biryani (base qty 1, FULL=40000, F_combo=36000, HALF=26000): switch plate to HALF => delta = 26000 - 36000 = -10000 paise
    //    AND auto-filled EXTRA_GHEE (+3000 paise)
    // 2. Butter Naan (base qty 2, FULL=8000, F_combo=7200): bump qty to 3 => +1 extra naan at full a-la-carte +8000 paise
    // 3. Gulab Jamun (base qty 1, F_combo=7200, isRemovable=true): remove qty to 0 => -7200 paise
    const modifiedSelections: ComboCartComponentSelection[] = baseSelections.map((sel) => {
      if (sel.componentItemId === BIRYANI_UUID) {
        return {
          ...sel,
          plates: [{ ...sel.plates[0]!, portion: 'HALF' }],
        };
      }
      if (sel.componentItemId === NAAN_UUID) {
        return { ...sel, quantity: 3 };
      }
      if (sel.componentItemId === GULAB_UUID) {
        return { ...sel, quantity: 0 };
      }
      return sel;
    });

    const price = computeComboBoxUnitPricePaise({
      baseComboPricePaise: DB_COMBO_ITEM.pricePaise, // 57600
      comboDiscountBps: DB_COMBO_ITEM.comboDiscountBps ?? 1000, // 1000 (10%)
      components,
      selections: modifiedSelections,
      comboModifiersPaise: 0,
    });

    // Expected: 57600 - 10000 (Rule 5 H - F_combo) - 7200 (removed gulab) + 8000 (extra naan) + 3000 (extra ghee) = 51400 paise
    assert.strictEqual(price.sizeAdjustmentPaise, -10000);
    assert.strictEqual(price.removedAdjustmentPaise, -7200);
    assert.strictEqual(price.extraItemsPaise, 8000);
    assert.strictEqual(price.componentModifiersPaise, 3000);
    assert.strictEqual(price.unitPricePaise, 51400);
    assert.strictEqual(Number.isInteger(price.unitPricePaise), true);
  });

  it('contains zero hardcoded combo items or flavor/dish option constants in customer-web source', () => {
    const appDir = path.resolve(import.meta.dirname, '..', '..');
    const pageSrc = fs.readFileSync(path.join(appDir, 'app', 'page.tsx'), 'utf8');
    const modalSrc = fs.readFileSync(
      path.join(appDir, 'components', 'modals', 'ItemCustomizerModal.tsx'),
      'utf8',
    );
    const utilsSrc = fs.readFileSync(
      path.join(appDir, 'components', 'modals', 'customizer-utils.ts'),
      'utf8',
    );

    const forbiddenConstants = [
      'DISH_RECOMMENDED_ADDONS',
      'CATEGORY_COOK_NOTE_CHIPS',
      'DEFAULT_SAVED_PROFILES',
      'getComboPlatePortionDelta',
    ];

    for (const token of forbiddenConstants) {
      assert.strictEqual(pageSrc.includes(token), false, `page.tsx must not contain ${token}`);
      assert.strictEqual(modalSrc.includes(token), false, `ItemCustomizerModal.tsx must not contain ${token}`);
      assert.strictEqual(utilsSrc.includes(token), false, `customizer-utils.ts must not contain ${token}`);
    }
  });
});
