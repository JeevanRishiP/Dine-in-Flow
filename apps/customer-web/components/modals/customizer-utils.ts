import type {
  MenuItem,
  ModifierOption,
  ModifierGroup,
  DinerProfile,
  ProfileCustomizationDefaults,
  ComboComponentItem,
  ComboCartComponentSelection,
  ComboSelectionPlateSummary,
  CartLineItem,
  LastOrderComboSelection,
} from '../../types';

// ============================================================================
// Pure Domain Helpers for Dish Customization, Taste Profile Auto-Fill & Combos
// Rule 2.1: Minor units (integer paise) only, no floating-point money.
// ============================================================================

export const MUTUALLY_EXCLUSIVE_CHIP_CLUSTERS: string[][] = [
  ['🚫 No Sugar', '🍯 Less Sugar', '🍯 Less Sweet'],
  ['🔥 Extra Hot', '🧊 Less Ice', '🍨 Served Warm', '❄️ Served Chilled'],
  ['🌶️ Extra Spicy', '🍃 Mild / Less Spicy', '🍃 Mild Spice'],
  ['🧈 Extra Butter', '🧈 Butter Brushed', '🥗 Less Oil / Butter', '🥗 Less Oil', '🚫 No Butter (Dry)', '🍃 Plain / No Butter'],
  ['🔥 Extra Dum Heat'],
];

export function toggleChipInNotes(curNotes: string, chip: string): string {
  const cur = (curNotes || '').trim();
  if (cur.includes(chip)) {
    return cur.replace(chip, '').replace(/\s+/g, ' ').trim();
  }
  const cluster = MUTUALLY_EXCLUSIVE_CHIP_CLUSTERS.find((c) => c.includes(chip));
  let cleaned = cur;
  if (cluster) {
    cluster.forEach((conflicting) => {
      if (conflicting !== chip && cleaned.includes(conflicting)) {
        cleaned = cleaned.replace(conflicting, '').replace(/\s+/g, ' ').trim();
      }
    });
  }
  return cleaned ? `${cleaned} ${chip}` : chip;
}

export function resolveItemModifierGroups(item: MenuItem): ModifierGroup[] {
  if (item.modifierGroups !== undefined) {
    return item.modifierGroups;
  }
  if (!item.modifiers || item.modifiers.length === 0) {
    return [];
  }

  // Legacy flat-modifier compatibility (strictly groups caller-provided modifiers without inventing options)
  const sugarMods = item.modifiers.filter((m) =>
    /sugar|jaggery|sweet/i.test(m.name),
  );
  const remainingMods = item.modifiers.filter(
    (m) => !/sugar|jaggery|sweet/i.test(m.name),
  );

  const groups: ModifierGroup[] = [];
  if (sugarMods.length > 0) {
    groups.push({
      id: 'grp-sugar',
      name: 'Sugar / Sweetness',
      selectionType: 'SINGLE',
      minSelections: 1,
      maxSelections: 1,
      isRequired: true,
      modifiers: sugarMods.map((m) => ({ ...m, groupId: m.groupId || 'grp-sugar' })),
    });
  }
  if (remainingMods.length > 0) {
    groups.push({
      id: `grp-addons-${item.id}`,
      name: 'Customization Options',
      selectionType: 'MULTIPLE',
      minSelections: 0,
      maxSelections: remainingMods.length,
      isRequired: false,
      modifiers: remainingMods.map((m) => ({
        ...m,
        groupId: m.groupId || `grp-addons-${item.id}`,
      })),
    });
  }
  return groups;
}

export const isPortionApplicable = (item: MenuItem): boolean => {
  if (item.allowHalfPortion !== undefined) {
    return Boolean(item.allowHalfPortion) && !item.isCombo;
  }
  if (
    item.category === 'Combos' ||
    item.category === 'Desserts' ||
    item.category === 'Beverages' ||
    item.category === 'Breads'
  ) {
    return false;
  }
  const nameLower = item.name.toLowerCase();
  if (nameLower.includes('steamed basmati rice') || nameLower.includes('plain rice')) {
    return false;
  }
  return (
    item.category === 'Biryani & Rice' ||
    item.category === 'Main Course' ||
    item.category === 'Starters'
  );
};

export const getPortionPricing = (item: MenuItem) => {
  const fullPaise = item.pricePaise;
  const halfPaise = item.halfPricePaise || Math.round((fullPaise * 0.62) / 1000) * 1000;
  const upgradeDiffPaise = Math.max(1000, fullPaise - halfPaise);
  return {
    fullPaise,
    halfPaise,
    upgradeDiffPaise,
  };
};

export const getNotePlaceholder = (category: string): string => {
  if (category === 'Beverages') return 'Add kitchen instruction...';
  if (category === 'Desserts') return 'Add preparation note...';
  if (category === 'Breads') return 'Add tandoor note...';
  return 'Add preparation instructions for kitchen...';
};

// ─── Saved Taste Profile 2-Tier Auto-Fill ─────────────────────────────────────

export interface AutoSelectedModifiersResult {
  modifierIds: string[];
  modifiers: ModifierOption[];
  tier: 'HISTORY' | 'PROFILE' | 'DEFAULT' | 'NONE';
  badgeText: string | null;
  lastOrderNotes: string | null;
  lastComboSelections: LastOrderComboSelection[] | null;
}

function findFallbackDefaultForRequiredGroup(group: ModifierGroup): ModifierOption | undefined {
  const avail = (group.modifiers || []).filter((m) => m.isAvailable !== false);
  if (avail.length === 0) return undefined;
  return (
    avail.find((m) => m.isDefault) ||
    avail.find((m) => {
      const nl = m.name.toLowerCase();
      return (
        (nl.includes('regular') || nl.includes('medium') || nl.includes('normal') || nl.includes('standard')) &&
        m.pricePaise === 0
      );
    }) ||
    avail.find((m) => m.pricePaise === 0) ||
    avail[0]
  );
}

/**
 * Resolves pre-selected modifiers for a dish from DB modifier groups:
 *   Tier 1: Order history for `(profileId, menuItemId)` -> badge `↺ Loaded from <Profile>'s last order`
 *   Tier 2: Canonical `preferenceKey` / `preferenceValue` match on `profilePreferences` -> badge `✨ Matched to <Profile>`
 *   Fallback: DB `isDefault` or required single-select default -> badge null
 */
export function resolveAutoSelectedModifiers(params: {
  menuItemId: string;
  groups: ModifierGroup[];
  activeProfileName?: string | null;
  activeProfileDefaults?: ProfileCustomizationDefaults | null;
}): AutoSelectedModifiersResult {
  const { menuItemId, groups, activeProfileName, activeProfileDefaults } = params;

  const availableById = new Map<string, ModifierOption>();
  for (const grp of groups) {
    for (const mod of grp.modifiers || []) {
      if (mod.isAvailable !== false) {
        availableById.set(mod.id, mod);
      }
    }
  }

  // Tier 1: Order history priority
  const historyEntry = activeProfileName
    ? activeProfileDefaults?.lastOrderModifiersByItem?.[menuItemId]
    : undefined;

  if (historyEntry && activeProfileName) {
    const picked: ModifierOption[] = [];
    const seenIds = new Set<string>();
    const histIdSet = new Set(historyEntry.modifierIds || []);

    for (const grp of groups) {
      const avail = (grp.modifiers || []).filter((m) => m.isAvailable !== false);
      const isSingle = grp.selectionType === 'SINGLE';
      if (isSingle) {
        const matched = avail.find((m) => histIdSet.has(m.id));
        if (matched && !seenIds.has(matched.id)) {
          picked.push(matched);
          seenIds.add(matched.id);
        } else if (grp.isRequired) {
          const fallback = findFallbackDefaultForRequiredGroup(grp);
          if (fallback && !seenIds.has(fallback.id)) {
            picked.push(fallback);
            seenIds.add(fallback.id);
          }
        }
      } else {
        const matchedAll = avail.filter((m) => histIdSet.has(m.id));
        const limit = grp.maxSelections > 0 ? grp.maxSelections : avail.length;
        for (const m of matchedAll.slice(0, limit)) {
          if (!seenIds.has(m.id)) {
            picked.push(m);
            seenIds.add(m.id);
          }
        }
      }
    }

    // Preserve any standalone available modifier IDs from history not mapped inside a group
    for (const mid of historyEntry.modifierIds || []) {
      if (!seenIds.has(mid)) {
        const m = availableById.get(mid);
        if (m) {
          picked.push(m);
          seenIds.add(mid);
        }
      }
    }

    if (picked.length > 0 || (historyEntry.comboSelections && historyEntry.comboSelections.length > 0)) {
      return {
        modifierIds: picked.map((m) => m.id),
        modifiers: picked,
        tier: 'HISTORY',
        badgeText: `↺ Loaded from ${activeProfileName}'s last order`,
        lastOrderNotes: historyEntry.notes ?? null,
        lastComboSelections: historyEntry.comboSelections ?? null,
      };
    }
  }

  // Tier 2: Saved Profile Preference taxonomy matching
  const prefs = activeProfileName ? activeProfileDefaults?.profilePreferences : undefined;
  if (prefs && activeProfileName && Object.keys(prefs).length > 0) {
    const picked: ModifierOption[] = [];
    const seenIds = new Set<string>();
    let matchedByPreference = false;

    for (const grp of groups) {
      const avail = (grp.modifiers || []).filter((m) => m.isAvailable !== false);
      const isSingle = grp.selectionType === 'SINGLE';
      const prefKey = grp.preferenceKey;
      const savedPrefVal = prefKey ? prefs[prefKey] : undefined;

      const matchesPref = (mod: ModifierOption): boolean => {
        if (!savedPrefVal || !mod.preferenceValue) return false;
        if (Array.isArray(savedPrefVal)) {
          return savedPrefVal.includes(mod.preferenceValue);
        }
        return savedPrefVal === mod.preferenceValue;
      };

      if (isSingle) {
        const prefMatch = avail.find(matchesPref);
        if (prefMatch) {
          matchedByPreference = true;
          if (!seenIds.has(prefMatch.id)) {
            picked.push(prefMatch);
            seenIds.add(prefMatch.id);
          }
        } else {
          const def = grp.isRequired ? findFallbackDefaultForRequiredGroup(grp) : avail.find((m) => m.isDefault);
          if (def && !seenIds.has(def.id)) {
            picked.push(def);
            seenIds.add(def.id);
          }
        }
      } else {
        const prefMatches = avail.filter(matchesPref);
        if (prefMatches.length > 0) {
          matchedByPreference = true;
          const limit = grp.maxSelections > 0 ? grp.maxSelections : avail.length;
          for (const m of prefMatches.slice(0, limit)) {
            if (!seenIds.has(m.id)) {
              picked.push(m);
              seenIds.add(m.id);
            }
          }
        } else {
          for (const m of avail.filter((opt) => opt.isDefault)) {
            if (!seenIds.has(m.id)) {
              picked.push(m);
              seenIds.add(m.id);
            }
          }
        }
      }
    }

    if (matchedByPreference) {
      return {
        modifierIds: picked.map((m) => m.id),
        modifiers: picked,
        tier: 'PROFILE',
        badgeText: `✨ Matched to ${activeProfileName}`,
        lastOrderNotes: null,
        lastComboSelections: null,
      };
    }
  }

  // Fallback: DB defaults / required single-select groups only (no profile tracking)
  const defaultMods: ModifierOption[] = [];
  const seenDef = new Set<string>();
  for (const grp of groups) {
    const avail = (grp.modifiers || []).filter((m) => m.isAvailable !== false);
    if (grp.selectionType === 'SINGLE') {
      const choice = grp.isRequired ? findFallbackDefaultForRequiredGroup(grp) : avail.find((m) => m.isDefault);
      if (choice && !seenDef.has(choice.id)) {
        defaultMods.push(choice);
        seenDef.add(choice.id);
      }
    } else {
      for (const m of avail.filter((opt) => opt.isDefault)) {
        if (!seenDef.has(m.id)) {
          defaultMods.push(m);
          seenDef.add(m.id);
        }
      }
    }
  }

  return {
    modifierIds: defaultMods.map((m) => m.id),
    modifiers: defaultMods,
    tier: defaultMods.length > 0 ? 'DEFAULT' : 'NONE',
    badgeText: null,
    lastOrderNotes: null,
    lastComboSelections: null,
  };
}

// ─── Composed Combo Pricing (Mirrors pricing.engine.ts Identically) ───────────

export function bankersRound(n: number): number {
  const floor = Math.floor(n);
  const frac = n - floor;
  if (Math.abs(frac - 0.5) > 1e-9) return Math.round(n);
  return floor % 2 === 0 ? floor : floor + 1;
}

export interface ComboBoxPriceBreakdown {
  unitPricePaise: number;
  baseComboPricePaise: number;
  sizeAdjustmentPaise: number;
  removedAdjustmentPaise: number;
  extraItemsPaise: number;
  componentModifiersPaise: number;
  comboModifiersPaise: number;
}

/**
 * Exact client-side mirror of `computeComboUnitPricePaise` in `apps/api/src/modules/orders/pricing.engine.ts`.
 * Integer paise only. Preserves Rule 5 size downgrade (`H - F_combo`), removable deduction (`-F_combo`),
 * full a-la-carte charge for extra items beyond `defaultQuantity`, and paid modifier add-ons.
 */
export function computeComboBoxUnitPricePaise(opts: {
  baseComboPricePaise: number;
  comboDiscountBps: number;
  components: ComboComponentItem[];
  selections: ComboCartComponentSelection[];
  comboModifiersPaise?: number;
}): ComboBoxPriceBreakdown {
  const {
    baseComboPricePaise,
    comboDiscountBps,
    components,
    selections,
    comboModifiersPaise = 0,
  } = opts;

  const selMap = new Map(selections.map((s) => [s.componentItemId, s]));
  let sizeAdjustmentPaise = 0;
  let removedAdjustmentPaise = 0;
  let extraItemsPaise = 0;
  let componentModifiersPaise = 0;

  for (const comp of components) {
    const sel = selMap.get(comp.componentItemId);
    const chosenQty = sel ? sel.quantity : comp.defaultQuantity;

    const F = comp.menuItem.pricePaise;
    const F_combo = bankersRound((F * (10_000 - comboDiscountBps)) / 10_000);
    const H = comp.menuItem.halfPricePaise ?? Math.round((F * 0.62) / 1000) * 1000;

    if (chosenQty < comp.defaultQuantity && comp.isRemovable) {
      const removedUnits = comp.defaultQuantity - chosenQty;
      removedAdjustmentPaise -= removedUnits * F_combo;
    }

    const plates = sel ? sel.plates : [];
    for (let idx = 0; idx < chosenQty; idx++) {
      const plate = plates[idx];
      const portion = plate?.portion ?? 'FULL';
      const isIncluded = idx < comp.defaultQuantity;

      if (isIncluded) {
        if (portion === 'HALF' && comp.allowSizeChange && comp.menuItem.allowHalfPortion) {
          sizeAdjustmentPaise += H - F_combo;
        }
      } else {
        extraItemsPaise += portion === 'HALF' ? H : F;
      }

      if (plate?.modifiers) {
        for (const mod of plate.modifiers) {
          componentModifiersPaise += mod.pricePaise;
        }
      }
    }
  }

  const unitPricePaise = Math.max(
    0,
    baseComboPricePaise +
      sizeAdjustmentPaise +
      removedAdjustmentPaise +
      extraItemsPaise +
      componentModifiersPaise +
      comboModifiersPaise,
  );

  return {
    unitPricePaise,
    baseComboPricePaise,
    sizeAdjustmentPaise,
    removedAdjustmentPaise,
    extraItemsPaise,
    componentModifiersPaise,
    comboModifiersPaise,
  };
}

/**
 * Builds initial editable `ComboCartComponentSelection[]` from DB `comboComponents`,
 * applying Tier 1 combo history (if present) or per-component Tier 2 taste profile auto-fill.
 */
export function initializeComboSelections(params: {
  comboItem: MenuItem;
  activeProfileId?: string | null;
  activeProfileName?: string | null;
  activeProfileDefaults?: ProfileCustomizationDefaults | null;
}): ComboCartComponentSelection[] {
  const { comboItem, activeProfileId, activeProfileName, activeProfileDefaults } = params;
  const components = comboItem.comboComponents || [];
  const comboHistory = activeProfileName
    ? activeProfileDefaults?.lastOrderModifiersByItem?.[comboItem.id]?.comboSelections
    : undefined;
  const comboHistByCompId = new Map((comboHistory || []).map((c) => [c.component_item_id, c]));

  return components.map((comp) => {
    const groups = comp.menuItem.modifierGroups || [];
    const availById = new Map<string, ModifierOption>();
    for (const g of groups) {
      for (const m of g.modifiers || []) {
        if (m.isAvailable !== false) availById.set(m.id, m);
      }
    }

    const histComp = comboHistByCompId.get(comp.componentItemId);
    const qty = histComp
      ? Math.max(
          comp.isRemovable ? 0 : comp.defaultQuantity,
          Math.min(comp.allowExtraQuantity ? 20 : comp.defaultQuantity, histComp.quantity),
        )
      : comp.defaultQuantity;

    // Fallback default / per-dish Tier 1 / Tier 2 auto-fill
    const dishAuto = resolveAutoSelectedModifiers({
      menuItemId: comp.componentItemId,
      groups,
      activeProfileName,
      activeProfileDefaults,
    });

    const plates: ComboSelectionPlateSummary[] = Array.from({ length: qty }, (_, idx) => {
      const histPlate = histComp?.plates?.[idx];
      if (histComp && histPlate) {
        const histIds = (histPlate.modifier_ids || []).filter((id) => availById.has(id));
        const histMods = histIds
          .map((id) => availById.get(id))
          .filter((m): m is ModifierOption => Boolean(m));
        const portion =
          histPlate.portion === 'HALF' && comp.allowSizeChange && comp.menuItem.allowHalfPortion
            ? 'HALF'
            : 'FULL';
        return {
          portion,
          modifierIds: histMods.map((m) => m.id),
          modifiers: histMods,
          ...(histPlate.notes ? { notes: histPlate.notes } : {}),
          ...(activeProfileId ? { dinerProfileId: activeProfileId } : {}),
          ...(activeProfileName ? { dinerLabel: activeProfileName } : {}),
          autoFillTier: 'HISTORY',
          autoFillBadge: activeProfileName ? `↺ Loaded from ${activeProfileName}'s last order` : null,
        };
      }

      return {
        portion: 'FULL',
        modifierIds: [...dishAuto.modifierIds],
        modifiers: [...dishAuto.modifiers],
        ...(activeProfileId ? { dinerProfileId: activeProfileId } : {}),
        ...(activeProfileName ? { dinerLabel: activeProfileName } : {}),
        autoFillTier: dishAuto.tier,
        autoFillBadge: dishAuto.badgeText,
      };
    });

    return {
      componentItemId: comp.componentItemId,
      componentName: comp.menuItem.name,
      defaultQuantity: comp.defaultQuantity,
      quantity: qty,
      isRemovable: comp.isRemovable,
      allowExtraQuantity: comp.allowExtraQuantity,
      allowSizeChange: comp.allowSizeChange,
      plates,
    };
  });
}

// ─── Strict API Order Payload Builders ────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildComboOrderSelectionsPayload(
  selections: ComboCartComponentSelection[],
  includeProfileIds: boolean,
) {
  return selections.map((comp) => ({
    component_item_id: comp.componentItemId,
    quantity: comp.quantity,
    portion: comp.plates[0]?.portion || 'FULL',
    modifier_ids: comp.plates[0]?.modifierIds.filter((id) => UUID_RE.test(id)) || [],
    plates: comp.plates.map((plate) => ({
      portion: plate.portion || 'FULL',
      modifier_ids: plate.modifierIds.filter((id) => UUID_RE.test(id)),
      ...(plate.notes && plate.notes.trim() ? { notes: plate.notes.trim() } : {}),
      ...(includeProfileIds && plate.dinerProfileId && UUID_RE.test(plate.dinerProfileId)
        ? { diner_profile_id: plate.dinerProfileId }
        : {}),
      ...(includeProfileIds && plate.dinerLabel ? { diner_label: plate.dinerLabel } : {}),
    })),
  }));
}

export function buildPlaceOrderRequestBody(params: {
  sessionId: string;
  idempotencyKey: string;
  cartLines: CartLineItem[];
  menuItems: MenuItem[];
  isCustomerAuthenticated: boolean;
  orderType?: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
  scheduledFor?: string | null;
  guestCount?: number | null;
  reservationId?: string | null;
}) {
  const {
    sessionId,
    idempotencyKey,
    cartLines,
    menuItems,
    isCustomerAuthenticated,
    orderType = 'DINE_IN',
    scheduledFor = null,
    guestCount = null,
    reservationId = null,
  } = params;

  const itemsPayload = cartLines
    .map((c) => {
      let validMenuUuid = c.item.id;
      if (!UUID_RE.test(validMenuUuid)) {
        const matchingLiveItem = menuItems.find(
          (m) => m.name.toLowerCase() === c.item.name.toLowerCase() && UUID_RE.test(m.id),
        );
        validMenuUuid = matchingLiveItem ? matchingLiveItem.id : '';
      }
      if (!UUID_RE.test(validMenuUuid)) return null;

      const modifierText =
        c.selectedModifiers && c.selectedModifiers.length > 0
          ? `Add-ons: ${c.selectedModifiers.map((m) => m.name).join(', ')}`
          : '';
      const portionBadge = c.portion === 'HALF' ? '[HALF PLATE]' : '';
      const noteWithPlate = [
        c.plateLabel ? `[${c.plateLabel}]` : '',
        portionBadge,
        c.spiceLevel && c.spiceLevel !== 'NONE' ? `Spice: ${c.spiceLevel}` : '',
        modifierText,
        c.notes ? c.notes : '',
      ]
        .filter(Boolean)
        .join(' · ');

      const validModifiers = (c.selectedModifiers || [])
        .filter((m) => UUID_RE.test(m.id))
        .map((m) => ({ modifier_id: m.id }));

      const includeProfileForLine =
        isCustomerAuthenticated && Boolean(c.dinerProfileId && UUID_RE.test(c.dinerProfileId));

      return {
        menu_item_id: validMenuUuid,
        quantity: c.quantity,
        portion: c.portion || 'FULL',
        modifiers: validModifiers,
        notes: noteWithPlate || undefined,
        ...(c.targetTableId && UUID_RE.test(c.targetTableId) ? { target_table_id: c.targetTableId } : {}),
        ...(includeProfileForLine ? { diner_profile_id: c.dinerProfileId } : {}),
        ...(c.comboSelections && c.comboSelections.length > 0
          ? { combo_selections: buildComboOrderSelectionsPayload(c.comboSelections, includeProfileForLine) }
          : {}),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  // Strict Opt-In Rule: only transmit diner_profile_id & save_preferences_to_profile when authenticated AND opted in
  const optedInProfileLine = isCustomerAuthenticated
    ? cartLines.find(
        (line) =>
          line.savePreferencesToProfile === true &&
          Boolean(line.dinerProfileId && UUID_RE.test(line.dinerProfileId)),
      )
    : undefined;

  const sharedProfileId = isCustomerAuthenticated
    ? cartLines.find((line) => Boolean(line.dinerProfileId && UUID_RE.test(line.dinerProfileId)))?.dinerProfileId
    : undefined;

  return {
    session_id: sessionId,
    idempotency_key: idempotencyKey,
    items: itemsPayload,
    order_type: orderType,
    scheduled_for: scheduledFor,
    guest_count: guestCount,
    reservation_id: reservationId,
    ...(sharedProfileId ? { diner_profile_id: sharedProfileId } : {}),
    ...(optedInProfileLine
      ? {
          diner_profile_id: optedInProfileLine.dinerProfileId,
          save_preferences_to_profile: true,
        }
      : {}),
  };
}

/**
 * Legacy-compatible helper retained for context application when a profile uses legacy keys.
 */
export function applyProfileToContext(
  profile: DinerProfile,
  context: {
    category: string;
    itemName: string;
    availableModifierGroups?: ModifierGroup[];
  },
): {
  appliedName: string;
  spiceLevel: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE';
  selectedModifiers: ModifierOption[];
  chefNotes: string;
  toastMessage: string;
} {
  const p = profile.preferences || {};
  const cat = context.category || '';
  const itemLower = (context.itemName || '').toLowerCase();

  const isBeverage =
    cat === 'Beverages' ||
    itemLower.includes('coffee') ||
    itemLower.includes('tea') ||
    itemLower.includes('lassi') ||
    itemLower.includes('soda') ||
    itemLower.includes('chaas') ||
    itemLower.includes('shake');
  const isDessert =
    cat === 'Desserts' ||
    itemLower.includes('jamun') ||
    itemLower.includes('rabri') ||
    itemLower.includes('rasmalai') ||
    itemLower.includes('kulfi') ||
    itemLower.includes('halwa');
  const isBread = cat === 'Breads' || itemLower.includes('naan') || itemLower.includes('roti') || itemLower.includes('paratha');

  const groups = context.availableModifierGroups || [];
  const auto = resolveAutoSelectedModifiers({
    menuItemId: 'context-preview',
    groups,
    activeProfileName: profile.name,
    activeProfileDefaults: {
      profileId: profile.id,
      profilePreferences: Object.fromEntries(
        Object.entries(p).filter(([, v]) => v !== undefined),
      ) as Record<string, string | string[]>,
      lastOrderModifiersByItem: {},
    },
  });

  const appliedName = profile.name.toLowerCase().includes('plate') ? profile.name : `${profile.name}'s Plate`;
  const notesList: string[] = [];

  if (p['NO_ONION_GARLIC'] === 'YES' || p['onionGarlicPreference'] === 'NO_ONION_GARLIC') {
    notesList.push('No Onion / Garlic');
  }
  if (p['OIL_LEVEL'] === 'LESS_OIL' || p['cookingOilPreference'] === 'LESS_OIL_BUTTER') {
    notesList.push('Less Oil / Butter');
  }
  if (p['biryaniOnionPreference'] === 'EXTRA_FRIED_ONIONS' || p['EXTRA_ONION'] === 'YES') {
    notesList.push('Extra Fried Onions');
  }

  const prefSpice = (p['SPICE_LEVEL'] || profile.spicePreference || 'MEDIUM') as string;
  const spiceLevel: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE' =
    isBeverage || isDessert || isBread
      ? 'NONE'
      : prefSpice === 'EXTRA_HOT' || prefSpice === 'EXTRA_SPICY' || prefSpice === 'HOT'
      ? 'HOT'
      : prefSpice === 'MILD'
      ? 'MILD'
      : 'MEDIUM';

  return {
    appliedName,
    spiceLevel,
    selectedModifiers: auto.modifiers,
    chefNotes: notesList.join(', '),
    toastMessage: `Applied ${profile.name}'s preferences`,
  };
}
