import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveAutoSelectedModifiers,
  computeComboBoxUnitPricePaise,
  computeComboBoxTotalPricePaise,
  scaleComboSelectionsForQuantity,
  partitionComboSelectionsIntoSlots,
  initializeComboSelections,
  buildPlaceOrderRequestBody,
  extractCleanCartLineNotes,
  formatApiErrorMessage,
  findMatchingCartLineForItem,
  hydrateComboSelectionsFromCartLine,
  bucketSplitPlateConfigs,
  deriveCartLineSpiceLevel,
} from './customizer-utils.ts';
import type { MenuItem, ModifierGroup, ComboCartComponentSelection, CartLineItem } from '../../types/index.ts';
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

  it('scales individual combo component quantities when Combo Quantity changes and partitions order slots in exact integer paise', () => {
    const components = DB_COMBO_ITEM.comboComponents!;
    const init = initializeComboSelections({
      comboItem: DB_COMBO_ITEM,
      activeProfileId: null,
      activeProfileName: null,
      activeProfileDefaults: null,
    });

    // Change Combo Quantity from 1 -> 2
    const scaled2 = scaleComboSelectionsForQuantity({
      components,
      prevSelections: init,
      prevComboQuantity: 1,
      nextComboQuantity: 2,
    });
    assert.strictEqual(scaled2.find((c) => c.componentItemId === BIRYANI_UUID)?.quantity, 2);
    assert.strictEqual(scaled2.find((c) => c.componentItemId === BIRYANI_UUID)?.plates.length, 2);
    assert.strictEqual(scaled2.find((c) => c.componentItemId === NAAN_UUID)?.quantity, 4); // default 2 * 2 = 4
    assert.strictEqual(scaled2.find((c) => c.componentItemId === GULAB_UUID)?.quantity, 2);

    // Total price for 2 unmodified combos = 2 * 57600 = 115200 paise
    const price2 = computeComboBoxTotalPricePaise({
      baseComboPricePaise: DB_COMBO_ITEM.pricePaise,
      comboDiscountBps: DB_COMBO_ITEM.comboDiscountBps ?? 1000,
      components,
      selections: scaled2,
      comboQuantity: 2,
    });
    assert.strictEqual(price2.totalPricePaise, 115200);

    // Heterogeneous customization across 2 combos: remove 1 of 2 Gulab Jamun (-7200) -> 108000 paise
    const modified2 = scaled2.map((c) =>
      c.componentItemId === GULAB_UUID ? { ...c, quantity: 1, plates: c.plates.slice(0, 1) } : c,
    );
    const modifiedPrice = computeComboBoxTotalPricePaise({
      baseComboPricePaise: DB_COMBO_ITEM.pricePaise,
      comboDiscountBps: DB_COMBO_ITEM.comboDiscountBps ?? 1000,
      components,
      selections: modified2,
      comboQuantity: 2,
    });
    assert.strictEqual(modifiedPrice.removedAdjustmentPaise, -7200);
    assert.strictEqual(modifiedPrice.totalPricePaise, 108000);

    // Partitioning into backend order lines splits heterogeneous combos into two qty=1 lines
    const slots = partitionComboSelectionsIntoSlots(modified2, 2);
    assert.strictEqual(slots.length, 2);
    assert.strictEqual(slots[0]!.find((c) => c.componentItemId === GULAB_UUID)?.quantity, 1);
    assert.strictEqual(slots[1]!.find((c) => c.componentItemId === GULAB_UUID)?.quantity, 0);

    const payload = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-combo-scale-2',
      isCustomerAuthenticated: false,
      menuItems: [DB_COMBO_ITEM],
      cartLines: [
        {
          cartLineId: 'line-combo-2',
          item: DB_COMBO_ITEM,
          quantity: 2,
          portion: 'FULL',
          spiceLevel: 'NONE',
          notes: '',
          selectedModifiers: [],
          comboSelections: modified2,
          computedTotalPricePaise: modifiedPrice.totalPricePaise,
        },
      ],
    });
    assert.strictEqual(payload.items.length, 2);
    assert.strictEqual(payload.items[0]!.quantity, 1);
    assert.strictEqual(payload.items[1]!.quantity, 1);
  });

  it('preserves additive quantity differences (does NOT multiply) when Combo Quantity increases or decreases', () => {
    const components = DB_COMBO_ITEM.comboComponents!;
    const init = initializeComboSelections({
      comboItem: DB_COMBO_ITEM,
      activeProfileId: null,
      activeProfileName: null,
      activeProfileDefaults: null,
    });

    // Customer increases Biryani (+1 extra -> 2) and removes Gulab Jamun (-1 -> 0) while Naan stays default (2)
    const editedAt1 = init.map((c) => {
      if (c.componentItemId === BIRYANI_UUID) {
        return {
          ...c,
          quantity: 2,
          plates: [c.plates[0]!, { ...c.plates[0]! }],
        };
      }
      if (c.componentItemId === GULAB_UUID) {
        return { ...c, quantity: 0, plates: [] };
      }
      return c;
    });

    // Increase Combo Quantity 1 -> 2: Biryani 2 -> 3 (+1 diff preserved, NOT 4!), Naan 2 -> 4, Gulab 0 -> 1 (-1 diff preserved)
    const at2 = scaleComboSelectionsForQuantity({
      components,
      prevSelections: editedAt1,
      prevComboQuantity: 1,
      nextComboQuantity: 2,
    });
    assert.strictEqual(at2.find((c) => c.componentItemId === BIRYANI_UUID)?.quantity, 3);
    assert.strictEqual(at2.find((c) => c.componentItemId === NAAN_UUID)?.quantity, 4);
    assert.strictEqual(at2.find((c) => c.componentItemId === GULAB_UUID)?.quantity, 1);

    // Increase Combo Quantity 2 -> 3: Biryani 3 -> 4, Naan 4 -> 6, Gulab 1 -> 2
    const at3 = scaleComboSelectionsForQuantity({
      components,
      prevSelections: at2,
      prevComboQuantity: 2,
      nextComboQuantity: 3,
    });
    assert.strictEqual(at3.find((c) => c.componentItemId === BIRYANI_UUID)?.quantity, 4);
    assert.strictEqual(at3.find((c) => c.componentItemId === NAAN_UUID)?.quantity, 6);
    assert.strictEqual(at3.find((c) => c.componentItemId === GULAB_UUID)?.quantity, 2);

    // Decrease back 3 -> 2 -> 1 cleanly restores original 2, 2, 0
    const backTo2 = scaleComboSelectionsForQuantity({
      components,
      prevSelections: at3,
      prevComboQuantity: 3,
      nextComboQuantity: 2,
    });
    const backTo1 = scaleComboSelectionsForQuantity({
      components,
      prevSelections: backTo2,
      prevComboQuantity: 2,
      nextComboQuantity: 1,
    });
    assert.strictEqual(backTo1.find((c) => c.componentItemId === BIRYANI_UUID)?.quantity, 2);
    assert.strictEqual(backTo1.find((c) => c.componentItemId === NAAN_UUID)?.quantity, 2);
    assert.strictEqual(backTo1.find((c) => c.componentItemId === GULAB_UUID)?.quantity, 0);
  });

  it('hydrates ItemCustomizerModal state cleanly from an existing scaled combo cart line (qty=2)', () => {
    const store = useOrderStore.getState();
    store.clearCart();

    const init1 = initializeComboSelections({ comboItem: DB_COMBO_ITEM });
    const cartLine: CartLineItem = {
      cartLineId: 'combo-sync-1',
      item: DB_COMBO_ITEM,
      quantity: 1,
      portion: 'FULL',
      spiceLevel: 'NONE',
      chefNotes: 'Serve hot together',
      selectedModifiers: [],
      comboSelections: init1,
    };
    store.addCartLine(cartLine);
    store.incrementCartLine('combo-sync-1');

    const updatedCart = useOrderStore.getState().cartLines;
    const matched = findMatchingCartLineForItem(updatedCart, COMBO_UUID);
    assert.ok(matched);
    assert.strictEqual(matched.quantity, 2);

    const hydrated = hydrateComboSelectionsFromCartLine(DB_COMBO_ITEM, matched);
    assert.strictEqual(hydrated.find((c) => c.componentItemId === BIRYANI_UUID)?.quantity, 2);
    assert.strictEqual(hydrated.find((c) => c.componentItemId === NAAN_UUID)?.quantity, 4);

    // Quick-decrementing from the menu card also scales combo selections cleanly back to 1
    store.quickDecrement(COMBO_UUID);
    const afterDec = findMatchingCartLineForItem(useOrderStore.getState().cartLines, COMBO_UUID);
    assert.ok(afterDec);
    assert.strictEqual(afterDec.quantity, 1);
    assert.strictEqual(afterDec.comboSelections?.find((c) => c.componentItemId === BIRYANI_UUID)?.quantity, 1);
    store.clearCart();
  });

  it('strips legacy >500-char combo || summary notes from payload and formats API validation errors cleanly', () => {
    const legacyLongSummary =
      '1× Butter Chicken (Full · Medium Spice, Regular, Regular Coriander, Regular Onion, Served Warm) || ' +
      '2× Dal Makhani (#1 Full · Medium Spice, Regular, Regular Coriander, Regular Prep, Regular Onion, Served Warm | ' +
      '#2 Full · Medium Spice, Regular, Regular Coriander, Regular Prep, Regular Onion, Served Warm) || ' +
      '2× Butter Naan (#1 · Regular Butter Brush, Regular | #2 · Regular Butter Brush, Regular) || ' +
      '2× Masala Chaas (#1 · Regular Sweet, Regular Ice | #2 · Regular Sweet, Regular Ice) || ' +
      '2× Gulab Jamun (#1 · Regular Sweetness, Served Warm | #2 · Regular Sweetness, Served Warm)';
    assert.ok(legacyLongSummary.length > 500, 'test string must exceed legacy 500-char DTO limit');

    const init = initializeComboSelections({ comboItem: DB_COMBO_ITEM });
    const legacyCartLine: CartLineItem = {
      cartLineId: 'combo-legacy-note-1',
      item: DB_COMBO_ITEM,
      quantity: 1,
      portion: 'FULL',
      spiceLevel: 'NONE',
      notes: legacyLongSummary,
      selectedModifiers: [],
      comboSelections: init,
    };

    assert.strictEqual(extractCleanCartLineNotes(legacyCartLine), '');
    assert.strictEqual(
      extractCleanCartLineNotes({ ...legacyCartLine, chefNotes: 'No peanuts please' }),
      'No peanuts please',
    );
    assert.strictEqual(
      extractCleanCartLineNotes({ notes: 'Extra spicy on the side', selectedModifiers: [] } as unknown as CartLineItem),
      'Extra spicy on the side',
    );

    const payload = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-combo-long-note',
      isCustomerAuthenticated: false,
      menuItems: [DB_COMBO_ITEM],
      cartLines: [legacyCartLine],
    });
    assert.strictEqual(payload.items.length, 1);
    assert.strictEqual(payload.items[0]!.notes, undefined);

    const payloadWithChefNote = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-combo-chef-note',
      isCustomerAuthenticated: false,
      menuItems: [DB_COMBO_ITEM],
      cartLines: [{ ...legacyCartLine, chefNotes: 'Serve Dal extra hot' }],
    });
    assert.strictEqual(payloadWithChefNote.items[0]!.notes, 'Serve Dal extra hot');

    assert.strictEqual(
      formatApiErrorMessage(
        {
          detail: 'One or more request fields failed validation.',
          errors: [{ path: 'items.0.notes', message: 'String must contain at most 2000 character(s)' }],
        },
        'Fallback error',
      ),
      'items.0.notes: String must contain at most 2000 character(s)',
    );
    assert.strictEqual(formatApiErrorMessage({}, 'Fallback error'), 'Fallback error');
  });

  it('includes sanitized optional guestName only for unauthenticated non-takeaway orders', () => {
    const line: CartLineItem = {
      cartLineId: 'guest-name-line',
      item: DB_COMBO_ITEM,
      quantity: 1,
      portion: 'FULL',
      selectedModifiers: [],
      plateLabel: 'Plate 1',
    };

    const withGuestName = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-guest-name-1',
      isCustomerAuthenticated: false,
      guestName: '  Rahul  \n ',
      menuItems: [DB_COMBO_ITEM],
      cartLines: [line],
    });
    assert.strictEqual((withGuestName as { guestName?: string }).guestName, 'Rahul');

    const withBlankGuestName = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-guest-name-2',
      isCustomerAuthenticated: false,
      guestName: '   ',
      menuItems: [DB_COMBO_ITEM],
      cartLines: [line],
    });
    assert.strictEqual((withBlankGuestName as { guestName?: string }).guestName, undefined);

    const signedInPayload = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-guest-name-3',
      isCustomerAuthenticated: true,
      guestName: 'IgnoredWhenSignedIn',
      menuItems: [DB_COMBO_ITEM],
      cartLines: [line],
    });
    assert.strictEqual((signedInPayload as { guestName?: string }).guestName, undefined);
  });

  it('bucketSplitPlateConfigs groups identical multi-plate splits cleanly and separates distinct customizations', () => {
    const plate1 = {
      plateIndex: 1,
      customName: 'Plate 1',
      portion: 'FULL' as const,
      spice: 'HOT' as const,
      notes: '  Extra Spicy  ',
      modifiers: [SPICE_GROUP.modifiers[2]!],
      serveTiming: 'IMMEDIATE' as const,
      targetTableId: null,
      dinerProfileId: null,
    };
    const plate2 = {
      plateIndex: 2,
      customName: 'Plate 2',
      portion: 'FULL' as const,
      spice: 'HOT' as const,
      notes: 'Extra Spicy',
      modifiers: [SPICE_GROUP.modifiers[2]!],
      serveTiming: 'IMMEDIATE' as const,
      targetTableId: null,
      dinerProfileId: null,
    };
    const plate3 = {
      plateIndex: 3,
      customName: 'Plate 3',
      portion: 'FULL' as const,
      spice: 'MILD' as const,
      notes: 'Mild',
      modifiers: [SPICE_GROUP.modifiers[0]!],
      serveTiming: 'IMMEDIATE' as const,
      targetTableId: null,
      dinerProfileId: null,
    };

    const buckets = bucketSplitPlateConfigs([plate1, plate2, plate3]);
    assert.strictEqual(buckets.length, 2);
    assert.strictEqual(buckets[0]!.count, 2);
    assert.strictEqual(buckets[0]!.representative.spice, 'HOT');
    assert.strictEqual(buckets[1]!.count, 1);
    assert.strictEqual(buckets[1]!.representative.spice, 'MILD');
  });

  it('initializeComboSelections auto-excludes removable 86d components and buildPlaceOrderRequestBody forwards serve_timing + price_fingerprint', () => {
    const comboWith86: MenuItem = {
      ...DB_COMBO_ITEM,
      comboComponents: DB_COMBO_ITEM.comboComponents!.map((c) =>
        c.componentItemId === NAAN_UUID
          ? { ...c, isRemovable: true, menuItem: { ...c.menuItem, isAvailable: false } }
          : { ...c, isRemovable: false, menuItem: { ...c.menuItem, isAvailable: true } },
      ),
    };

    const initialized = initializeComboSelections({ comboItem: comboWith86 });
    const naanSel = initialized.find((s) => s.componentItemId === NAAN_UUID);
    const biryaniSel = initialized.find((s) => s.componentItemId === BIRYANI_UUID);
    assert.strictEqual(naanSel?.quantity, 0);
    assert.strictEqual(naanSel?.plates.length, 0);
    assert.strictEqual(biryaniSel?.quantity, 1);

    const payload = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-serve-timing-1',
      isCustomerAuthenticated: false,
      menuItems: [DB_COMBO_ITEM],
      priceFingerprint: 'fp-12345',
      cartLines: [
        {
          cartLineId: 'gulab-line',
          item: { ...DB_COMBO_ITEM, id: GULAB_UUID, isCombo: false, comboComponents: undefined },
          quantity: 1,
          portion: 'FULL',
          serveTiming: 'IMMEDIATE',
          selectedModifiers: [],
        },
      ],
    });
    assert.strictEqual((payload as { price_fingerprint?: string }).price_fingerprint, 'fp-12345');
    assert.strictEqual((payload.items[0] as { serve_timing?: string }).serve_timing, 'IMMEDIATE');
  });

  it('deriveCartLineSpiceLevel & buildPlaceOrderRequestBody never emit conflicting spice or Add-ons boilerplate into notes', () => {
    const derivedHot = deriveCartLineSpiceLevel([SPICE_GROUP], [SPICE_GROUP.modifiers[2]!]);
    assert.strictEqual(derivedHot, 'HOT');

    const derivedMild = deriveCartLineSpiceLevel([SPICE_GROUP], [SPICE_GROUP.modifiers[0]!]);
    assert.strictEqual(derivedMild, 'MILD');

    const derivedNone = deriveCartLineSpiceLevel([], [SPICE_GROUP.modifiers[2]!]);
    assert.strictEqual(derivedNone, 'NONE');

    const cleanedLegacy = extractCleanCartLineNotes({
      notes: '[Plate 1] · [HALF PLATE] · Spice: MEDIUM · Add-ons: Regular Coriander, Hot · Keep crispy [HALF]',
    });
    assert.strictEqual(cleanedLegacy, 'Keep crispy');

    const orderPayload = buildPlaceOrderRequestBody({
      sessionId: SESSION_UUID,
      idempotencyKey: 'idem-clean-notes-1',
      isCustomerAuthenticated: false,
      menuItems: [{ ...DB_COMBO_ITEM, id: BIRYANI_UUID, isCombo: false, comboComponents: undefined }],
      cartLines: [
        {
          cartLineId: 'clean-line-1',
          item: { ...DB_COMBO_ITEM, id: BIRYANI_UUID, isCombo: false, comboComponents: undefined },
          plateLabel: 'Plate 1 (Half)',
          quantity: 1,
          portion: 'HALF',
          spiceLevel: 'HOT',
          notes: '  Extra lemon on side  ',
          chefNotes: '  Extra lemon on side  ',
          selectedModifiers: [SPICE_GROUP.modifiers[2]!],
        },
      ],
    });

    const firstItem = orderPayload.items[0]!;
    assert.strictEqual(firstItem.notes, 'Extra lemon on side');
    assert.strictEqual(firstItem.notes?.includes('Add-ons:'), false);
    assert.strictEqual(firstItem.notes?.includes('Spice:'), false);
    assert.strictEqual(firstItem.notes?.includes('[HALF PLATE]'), false);
    assert.strictEqual(firstItem.notes?.includes('[Plate 1'), false);
  });
});
