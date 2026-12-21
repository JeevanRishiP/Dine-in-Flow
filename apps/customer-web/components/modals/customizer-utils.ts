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
  totalPricePaise: number;
  baseComboPricePaise: number;
  sizeAdjustmentPaise: number;
  removedAdjustmentPaise: number;
  extraItemsPaise: number;
  componentModifiersPaise: number;
  comboModifiersPaise: number;
}

/**
 * Computes exact integer-paise total and per-unit price across `comboQuantity` combos.
 * Mirrors `computeComboUnitPricePaise` in `apps/api/src/modules/orders/pricing.engine.ts`:
 *  - `includedTotal = comp.defaultQuantity * comboQuantity` included in `baseComboPricePaise * comboQuantity`.
 *  - Rule 5 size downgrade (`H - F_combo`) for included units, `-F_combo` deduction for removed included units,
 *    full a-la-carte charge for extra units beyond `includedTotal`, and paid modifier add-ons.
 */
export function computeComboBoxTotalPricePaise(opts: {
  baseComboPricePaise: number;
  comboDiscountBps: number;
  components: ComboComponentItem[];
  selections: ComboCartComponentSelection[];
  comboQuantity?: number;
  comboModifiersPaise?: number;
}): ComboBoxPriceBreakdown {
  const {
    baseComboPricePaise,
    comboDiscountBps,
    components,
    selections,
    comboQuantity = 1,
    comboModifiersPaise = 0,
  } = opts;

  const qtyCount = Math.max(1, comboQuantity);
  const selMap = new Map(selections.map((s) => [s.componentItemId, s]));
  let sizeAdjustmentPaise = 0;
  let removedAdjustmentPaise = 0;
  let extraItemsPaise = 0;
  let componentModifiersPaise = 0;

  for (const comp of components) {
    const sel = selMap.get(comp.componentItemId);
    const includedTotal = comp.defaultQuantity * qtyCount;
    const chosenQty = sel ? sel.quantity : includedTotal;

    const F = comp.menuItem.pricePaise;
    const F_combo = bankersRound((F * (10_000 - comboDiscountBps)) / 10_000);
    const H = comp.menuItem.halfPricePaise ?? Math.round((F * 0.62) / 1000) * 1000;

    if (chosenQty < includedTotal && comp.isRemovable) {
      const removedUnits = includedTotal - chosenQty;
      removedAdjustmentPaise -= removedUnits * F_combo;
    }

    const plates = sel ? sel.plates : [];
    for (let idx = 0; idx < chosenQty; idx++) {
      const plate = plates[idx];
      const portion = plate?.portion ?? 'FULL';
      const isIncluded = idx < includedTotal;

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

  const baseBundleTotal = baseComboPricePaise * qtyCount;
  const comboModsTotal = comboModifiersPaise * qtyCount;
  const totalPricePaise = Math.max(
    0,
    baseBundleTotal +
      sizeAdjustmentPaise +
      removedAdjustmentPaise +
      extraItemsPaise +
      componentModifiersPaise +
      comboModsTotal,
  );
  const unitPricePaise = bankersRound(totalPricePaise / qtyCount);

  return {
    unitPricePaise,
    totalPricePaise,
    baseComboPricePaise,
    sizeAdjustmentPaise,
    removedAdjustmentPaise,
    extraItemsPaise,
    componentModifiersPaise,
    comboModifiersPaise: comboModsTotal,
  };
}

/**
 * Exact client-side mirror of `computeComboUnitPricePaise` in `apps/api/src/modules/orders/pricing.engine.ts`
 * for a single combo bundle (`comboQuantity = 1`).
 */
export function computeComboBoxUnitPricePaise(opts: {
  baseComboPricePaise: number;
  comboDiscountBps: number;
  components: ComboComponentItem[];
  selections: ComboCartComponentSelection[];
  comboModifiersPaise?: number;
}): ComboBoxPriceBreakdown {
  return computeComboBoxTotalPricePaise({ ...opts, comboQuantity: 1 });
}

/**
 * Adjusts component quantities & plate entries when the customer changes overall Combo Quantity.
 * Uses additive scaling per combo (`+defaultPerCombo` on increase, `-defaultPerCombo` on decrease)
 * so any custom extra or removed difference is preserved accurately without multiplying.
 */
export function scaleComboSelectionsForQuantity(params: {
  components: ComboComponentItem[];
  prevSelections: ComboCartComponentSelection[];
  prevComboQuantity: number;
  nextComboQuantity: number;
}): ComboCartComponentSelection[] {
  const { components, prevSelections, prevComboQuantity, nextComboQuantity } = params;
  const prevQ = Math.max(1, prevComboQuantity);
  const nextQ = Math.max(1, nextComboQuantity);
  const comboDelta = nextQ - prevQ;
  if (comboDelta === 0) return prevSelections;

  const compById = new Map(components.map((c) => [c.componentItemId, c]));

  return prevSelections.map((sel) => {
    const comp = compById.get(sel.componentItemId);
    const defaultPerCombo = comp?.defaultQuantity ?? sel.defaultQuantity;
    const minAllowed = sel.isRemovable ? 0 : defaultPerCombo * nextQ;
    const maxAllowed = sel.allowExtraQuantity ? 20 * nextQ : defaultPerCombo * nextQ;

    const rawNext = sel.quantity + defaultPerCombo * comboDelta;
    const nextQty = Math.max(minAllowed, Math.min(maxAllowed, rawNext));

    const curPlates = [...sel.plates];
    while (curPlates.length < nextQty) {
      const template = curPlates[curPlates.length % Math.max(1, curPlates.length)] ?? curPlates[0];
      curPlates.push(
        template
          ? {
              ...template,
              modifierIds: [...template.modifierIds],
              modifiers: template.modifiers ? [...template.modifiers] : [],
            }
          : { portion: 'FULL', modifierIds: [], modifiers: [] },
      );
    }

    return {
      ...sel,
      quantity: nextQty,
      plates: curPlates.slice(0, nextQty),
    };
  });
}

/**
 * Partition aggregated combo selections across `comboQuantity` individual combo slots
 * so each slot's `combo_selections` matches single-combo rules on backend `pricing.engine.ts`.
 */
export function partitionComboSelectionsIntoSlots(
  selections: ComboCartComponentSelection[],
  comboQuantity: number,
): ComboCartComponentSelection[][] {
  const count = Math.max(1, comboQuantity);
  if (count === 1) return [selections];

  const slots: ComboCartComponentSelection[][] = Array.from({ length: count }, () => []);

  for (const comp of selections) {
    const perComboDefault = Math.max(1, comp.defaultQuantity);
    const totalIncluded = perComboDefault * count;
    const includedPlates = comp.plates.slice(0, Math.min(comp.quantity, totalIncluded));
    const extraPlates = comp.plates.slice(totalIncluded);

    for (let slotIdx = 0; slotIdx < count; slotIdx++) {
      const slotPlates: typeof comp.plates = [];
      // Allocate included plates round-robin per slot up to perComboDefault
      for (let i = slotIdx; i < includedPlates.length; i += count) {
        if (slotPlates.length < perComboDefault && includedPlates[i]) {
          slotPlates.push(includedPlates[i]!);
        }
      }
      // Allocate extra plates round-robin per slot
      for (let i = slotIdx; i < extraPlates.length; i += count) {
        if (extraPlates[i]) {
          slotPlates.push(extraPlates[i]!);
        }
      }

      slots[slotIdx]!.push({
        ...comp,
        quantity: slotPlates.length,
        plates: slotPlates,
      });
    }
  }

  return slots;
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

    const isOutOfStock = comp.menuItem.isAvailable === false;
    const histComp = comboHistByCompId.get(comp.componentItemId);
    const qty =
      isOutOfStock && comp.isRemovable
        ? 0
        : histComp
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

export interface SplitPlateBucketInput {
  plateIndex: number;
  customName?: string;
  portion?: 'FULL' | 'HALF';
  spice: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE';
  notes: string;
  modifiers: ModifierOption[];
  serveTiming?: 'IMMEDIATE' | 'SERVE_LATER';
  targetTableId?: string | null;
  dinerProfileId?: string | null;
}

export interface BucketedSplitPlateConfig<T extends SplitPlateBucketInput = SplitPlateBucketInput> {
  representative: T;
  count: number;
  signature: string;
}

/**
 * Groups identical split-plate customizations into compact multi-quantity cart lines
 * sharing (portion, spice, sortedModifierIds, trimmedNote, serveTiming, targetTableId, dinerProfileId).
 */
export function bucketSplitPlateConfigs<T extends SplitPlateBucketInput>(
  plateConfigs: T[],
): Array<BucketedSplitPlateConfig<T>> {
  const buckets = new Map<string, BucketedSplitPlateConfig<T>>();
  for (const cfg of plateConfigs) {
    const portion = cfg.portion === 'HALF' ? 'HALF' : 'FULL';
    const sortedModIds = [...(cfg.modifiers || []).map((m) => m.id)].sort();
    const trimmedNote = (cfg.notes || '').trim();
    const serveTiming = cfg.serveTiming ?? null;
    const targetTableId = cfg.targetTableId ?? null;
    const dinerProfileId = cfg.dinerProfileId ?? null;
    const customLabel =
      cfg.customName && !/^Plate\s+\d+$/i.test(cfg.customName.trim())
        ? cfg.customName.trim()
        : '';

    const signature = JSON.stringify({
      portion,
      spice: cfg.spice,
      modifierIds: sortedModIds,
      note: trimmedNote,
      serveTiming,
      targetTableId,
      dinerProfileId,
      customLabel,
    });

    const existing = buckets.get(signature);
    if (existing) {
      existing.count += 1;
    } else {
      buckets.set(signature, {
        representative: cfg,
        count: 1,
        signature,
      });
    }
  }
  return Array.from(buckets.values());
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
    ...(comp.targetTableId && UUID_RE.test(comp.targetTableId)
      ? { target_table_id: comp.targetTableId }
      : {}),
    plates: comp.plates.map((plate) => {
      const effectiveTableId = plate.targetTableId ?? comp.targetTableId;
      return {
        portion: plate.portion || 'FULL',
        modifier_ids: plate.modifierIds.filter((id) => UUID_RE.test(id)),
        ...(plate.notes && plate.notes.trim() ? { notes: plate.notes.trim() } : {}),
        ...(effectiveTableId && UUID_RE.test(effectiveTableId)
          ? { target_table_id: effectiveTableId }
          : {}),
        ...(includeProfileIds && plate.dinerProfileId && UUID_RE.test(plate.dinerProfileId)
          ? { diner_profile_id: plate.dinerProfileId }
          : {}),
        ...(includeProfileIds && plate.dinerLabel ? { diner_label: plate.dinerLabel } : {}),
      };
    }),
  }));
}

/**
 * Derives a non-conflicting spice level strictly from selected DB SPICE_LEVEL
 * modifier options (returning 'NONE' when no DB spice modifier is selected).
 */
export function deriveCartLineSpiceLevel(
  groups: ModifierGroup[],
  selectedModifiers: ModifierOption[],
): 'MILD' | 'MEDIUM' | 'HOT' | 'NONE' {
  const spiceModIds = new Set<string>();
  const spiceById = new Map<string, ModifierOption>();

  for (const grp of groups) {
    if (grp.preferenceKey === 'SPICE_LEVEL') {
      for (const mod of grp.modifiers || []) {
        spiceModIds.add(mod.id);
        spiceById.set(mod.id, mod);
      }
    }
  }

  if (spiceModIds.size === 0) {
    return 'NONE';
  }

  for (const sel of selectedModifiers) {
    if (!spiceModIds.has(sel.id)) continue;
    const matched = spiceById.get(sel.id);
    const prefVal = (sel.preferenceValue ?? matched?.preferenceValue ?? '').toUpperCase().trim();
    if (prefVal === 'MILD' || prefVal === 'LOW' || prefVal === 'LIGHT' || prefVal === 'KIDS_SAFE') {
      return 'MILD';
    }
    if (prefVal === 'MEDIUM' || prefVal === 'NORMAL' || prefVal === 'REGULAR') {
      return 'MEDIUM';
    }
    if (prefVal === 'HOT' || prefVal === 'EXTRA_HOT' || prefVal === 'SPICY' || prefVal === 'EXTRA_SPICY' || prefVal === 'VERY_HOT') {
      return 'HOT';
    }
    if (prefVal === 'NONE' || prefVal === 'NO_SPICE') {
      return 'NONE';
    }

    const label = (sel.name || matched?.name || '').toLowerCase();
    if (/\b(extra\s*hot|hot|spicy|fiery)\b/i.test(label)) return 'HOT';
    if (/\b(medium|regular|normal)\b/i.test(label)) return 'MEDIUM';
    if (/\b(mild|low|less\s*spic)/i.test(label)) return 'MILD';
    if (/\b(no\s*spice|none|plain)\b/i.test(label)) return 'NONE';
  }

  return 'NONE';
}

function stripLegacyNoteBoilerplate(raw: string): string {
  const trimmed = (raw || '').replace(/\s*\[HALF\]\s*$/i, '').trim();
  if (!trimmed) return '';
  if (trimmed.includes(' || ') || /^\d+[×x]\s+.+\(.+\)$/.test(trimmed)) {
    return '';
  }
  const cleanedSegments = trimmed
    .split(/\s*·\s*/)
    .map((seg) => seg.trim())
    .filter((seg) => {
      if (!seg) return false;
      if (/^\[(?:Plate\s+\d+.*|Half Portion|HALF(?:\s+PLATE)?|.*\(Half\))\]$/i.test(seg)) {
        return false;
      }
      if (/^Spice:\s*(?:MILD|MEDIUM|HOT|NONE|[0-3])$/i.test(seg)) {
        return false;
      }
      if (/^Add-ons:\s*.+$/i.test(seg)) {
        return false;
      }
      if (/^Combo Box #\d+$/i.test(seg)) {
        return false;
      }
      return true;
    });
  return cleanedSegments.join(' · ').trim();
}

/**
 * Returns genuine customer/chef instructions for a cart line, stripping any
 * legacy concatenated multi-dish combo summary (`"1× Dish ... || ..."`),
 * modifier lists, portion tags, plate tags, and duplicate spice strings.
 */
export function extractCleanCartLineNotes(
  line: Pick<CartLineItem, 'notes' | 'chefNotes' | 'comboSelections'>,
): string {
  if (line.comboSelections && line.comboSelections.length > 0) {
    if (typeof line.chefNotes === 'string') {
      return stripLegacyNoteBoilerplate(line.chefNotes);
    }
    return stripLegacyNoteBoilerplate(line.notes || '');
  }
  if (typeof line.chefNotes === 'string') {
    return stripLegacyNoteBoilerplate(line.chefNotes);
  }
  return stripLegacyNoteBoilerplate(line.notes || '');
}

/**
 * Formats an API ProblemDetail/error response into a crisp user-facing toast message,
 * surfacing specific Zod field validation details when available.
 */
export function formatApiErrorMessage(errJson: unknown, fallback: string): string {
  if (!errJson || typeof errJson !== 'object') return fallback;
  const body = errJson as {
    detail?: unknown;
    message?: unknown;
    errors?: Array<{ path?: unknown; message?: unknown }>;
  };
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    const first = body.errors[0];
    const msg = typeof first?.message === 'string' ? first.message : '';
    const field = typeof first?.path === 'string' && first.path ? `${first.path}: ` : '';
    if (msg && body.detail === 'One or more request fields failed validation.') {
      return `${field}${msg}`;
    }
  }
  if (typeof body.detail === 'string' && body.detail.trim()) return body.detail;
  if (typeof body.message === 'string' && body.message.trim()) return body.message;
  return fallback;
}

export function buildPlaceOrderRequestBody(params: {
  sessionId: string;
  idempotencyKey: string;
  cartLines: CartLineItem[];
  menuItems: MenuItem[];
  isCustomerAuthenticated: boolean;
  guestName?: string | null;
  orderType?: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
  scheduledFor?: string | null;
  guestCount?: number | null;
  reservationId?: string | null;
  priceFingerprint?: string | null;
}) {
  const {
    sessionId,
    idempotencyKey,
    cartLines,
    menuItems,
    isCustomerAuthenticated,
    guestName = null,
    orderType = 'DINE_IN',
    scheduledFor = null,
    guestCount = null,
    reservationId = null,
    priceFingerprint = null,
  } = params;

  const itemsPayload = cartLines
    .flatMap((c) => {
      let validMenuUuid = c.item.id;
      if (!UUID_RE.test(validMenuUuid)) {
        const matchingLiveItem = menuItems.find(
          (m) => m.name.toLowerCase() === c.item.name.toLowerCase() && UUID_RE.test(m.id),
        );
        validMenuUuid = matchingLiveItem ? matchingLiveItem.id : '';
      }
      if (!UUID_RE.test(validMenuUuid)) return [];

      const hasComboSelections = Boolean(c.comboSelections && c.comboSelections.length > 0);
      const cleanNotes = extractCleanCartLineNotes(c).slice(0, 1950);

      const validModifiers = (c.selectedModifiers || [])
        .filter((m) => UUID_RE.test(m.id))
        .map((m) => ({ modifier_id: m.id }));

      const includeProfileForLine =
        isCustomerAuthenticated && Boolean(c.dinerProfileId && UUID_RE.test(c.dinerProfileId));

      if (hasComboSelections && c.comboSelections) {
        const slots = partitionComboSelectionsIntoSlots(c.comboSelections, c.quantity);
        const serializedSlots = slots.map((slot) => ({
          slot,
          key: JSON.stringify(buildComboOrderSelectionsPayload(slot, includeProfileForLine)),
        }));
        const allIdentical = serializedSlots.every((s) => s.key === serializedSlots[0]?.key);
        if (allIdentical && slots[0]) {
          return [
            {
              menu_item_id: validMenuUuid,
              quantity: c.quantity,
              portion: c.portion || 'FULL',
              modifiers: validModifiers,
              notes: cleanNotes || undefined,
              ...(c.serveTiming ? { serve_timing: c.serveTiming } : {}),
              ...(c.targetTableId && UUID_RE.test(c.targetTableId) ? { target_table_id: c.targetTableId } : {}),
              ...(includeProfileForLine ? { diner_profile_id: c.dinerProfileId } : {}),
              combo_selections: buildComboOrderSelectionsPayload(slots[0], includeProfileForLine),
            },
          ];
        }

        // Heterogeneous plates/quantities across combos -> emit per-combo lines so backend unit math is exact
        return slots.map((slot) => ({
          menu_item_id: validMenuUuid,
          quantity: 1,
          portion: c.portion || 'FULL',
          modifiers: validModifiers,
          notes: cleanNotes || undefined,
          ...(c.serveTiming ? { serve_timing: c.serveTiming } : {}),
          ...(c.targetTableId && UUID_RE.test(c.targetTableId) ? { target_table_id: c.targetTableId } : {}),
          ...(includeProfileForLine ? { diner_profile_id: c.dinerProfileId } : {}),
          combo_selections: buildComboOrderSelectionsPayload(slot, includeProfileForLine),
        }));
      }

      return [
        {
          menu_item_id: validMenuUuid,
          quantity: c.quantity,
          portion: c.portion || 'FULL',
          modifiers: validModifiers,
          notes: cleanNotes || undefined,
          ...(c.serveTiming ? { serve_timing: c.serveTiming } : {}),
          ...(c.targetTableId && UUID_RE.test(c.targetTableId) ? { target_table_id: c.targetTableId } : {}),
          ...(includeProfileForLine ? { diner_profile_id: c.dinerProfileId } : {}),
        },
      ];
    });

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

  const cleanedGuestName =
    !isCustomerAuthenticated && orderType !== 'TAKEAWAY' && typeof guestName === 'string'
      ? guestName.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
      : '';

  return {
    session_id: sessionId,
    idempotency_key: idempotencyKey,
    items: itemsPayload,
    order_type: orderType,
    scheduled_for: scheduledFor,
    guest_count: guestCount,
    reservation_id: reservationId,
    ...(priceFingerprint ? { price_fingerprint: priceFingerprint } : {}),
    ...(cleanedGuestName ? { guestName: cleanedGuestName } : {}),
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

/**
 * Finds the matching cart line when opening ItemCustomizerModal from the menu or cart.
 * Returns the explicit line if `editingCartLineId` is given, or the matching line when
 * the user has a single active cart line for that item (e.g., scaled combo qty=2 in cart).
 */
export function findMatchingCartLineForItem(
  cartLines: CartLineItem[],
  itemId: string,
  editingCartLineId?: string | null,
): CartLineItem | undefined {
  if (editingCartLineId) {
    return cartLines.find((c) => c.cartLineId === editingCartLineId);
  }
  const matches = cartLines.filter((c) => c.item.id === itemId);
  if (matches.length === 1) {
    return matches[0];
  }
  return undefined;
}

/**
 * Hydrates editable combo component selections from an existing CartLineItem,
 * preserving component customization & plate differences while deep-cloning safely.
 */
export function hydrateComboSelectionsFromCartLine(
  comboItem: MenuItem,
  cartLine: CartLineItem,
): ComboCartComponentSelection[] {
  const saved = cartLine.comboSelections;
  if (!saved || saved.length === 0) {
    return initializeComboSelections({ comboItem });
  }
  const qty = Math.max(1, cartLine.quantity);
  const compById = new Map((comboItem.comboComponents || []).map((c) => [c.componentItemId, c]));
  return saved.map((sel) => {
    const compCfg = compById.get(sel.componentItemId);
    const fallbackPlates: ComboSelectionPlateSummary[] = Array.from(
      { length: Math.max(0, sel.quantity) },
      () => ({
        portion: 'FULL',
        modifierIds: [],
        modifiers: [],
      }),
    );
    const sourcePlates = sel.plates && sel.plates.length > 0 ? sel.plates : fallbackPlates;
    return {
      ...sel,
      defaultQuantity: compCfg ? compCfg.defaultQuantity : sel.defaultQuantity,
      quantity: Math.max(0, sel.quantity),
      plates: sourcePlates.slice(0, Math.max(0, sel.quantity)).map((p) => ({
        ...p,
        modifierIds: [...(p.modifierIds || [])],
        modifiers: [...(p.modifiers || [])],
      })),
    };
  });
  void qty;
}
