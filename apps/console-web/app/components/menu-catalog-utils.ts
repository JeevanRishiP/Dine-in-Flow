import { PREFERENCE_TAXONOMY, type PreferenceOptionMeta } from '@dineflow/contracts';

export interface ComboComponentDraft {
  component_item_id: string;
  default_quantity: number;
  is_removable: boolean;
  allow_extra_quantity: boolean;
  allow_size_change: boolean;
  sort_order: number;
}

export interface DraftNewModifierOption {
  tempId: string;
  name: string;
  price_paise: number;
  is_default: boolean;
  is_available: boolean;
  preference_value: string | null;
}

export interface DraftNewModifierGroup {
  tempId: string;
  name: string;
  selection_type: 'SINGLE' | 'MULTI';
  is_required: boolean;
  min_select: number;
  max_select: number;
  preference_key: string | null;
  options: DraftNewModifierOption[];
}

export function getPreferenceValuesForKey(
  preferenceKey: string | null | undefined,
): readonly PreferenceOptionMeta[] {
  if (!preferenceKey) return [];
  const meta = PREFERENCE_TAXONOMY.find((entry) => entry.key === preferenceKey);
  return meta ? meta.values : [];
}

export function getPreferenceLabel(preferenceKey: string | null | undefined): string {
  if (!preferenceKey) return 'None';
  const meta = PREFERENCE_TAXONOMY.find((entry) => entry.key === preferenceKey);
  return meta ? meta.label : preferenceKey;
}

export function getPreferenceValueLabel(
  preferenceKey: string | null | undefined,
  preferenceValue: string | null | undefined,
): string {
  if (!preferenceValue) return 'None';
  const values = getPreferenceValuesForKey(preferenceKey);
  const match = values.find((v) => v.value === preferenceValue);
  return match ? match.label : preferenceValue;
}

export function rupeesInputToPaise(value: string): number {
  const num = Number.parseFloat(value || '0');
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

export function paiseToRupeesInput(paise: number | null | undefined): string {
  const safe = typeof paise === 'number' && Number.isFinite(paise) ? Math.max(0, Math.round(paise)) : 0;
  if (safe % 100 === 0) return String(safe / 100);
  return (safe / 100).toFixed(2).replace(/\.?0+$/, '');
}

export function isComboCategoryName(name: string | null | undefined): boolean {
  if (!name) return false;
  return name.toLowerCase().includes('combo');
}

export function computeComboDiscountedTotalPaise(
  components: Array<{ default_quantity: number; price_paise: number }>,
  discountBps: number,
): { constituentSumPaise: number; suggestedBundlePaise: number } {
  const constituentSumPaise = components.reduce((sum, comp) => {
    const qty = Math.max(1, Math.round(comp.default_quantity || 1));
    const unit = Math.max(0, Math.round(comp.price_paise || 0));
    return sum + unit * qty;
  }, 0);
  const clampedBps = Math.max(0, Math.min(9000, Math.round(discountBps || 0)));
  const discountPaise = Math.round((constituentSumPaise * clampedBps) / 10000);
  return {
    constituentSumPaise,
    suggestedBundlePaise: Math.max(0, constituentSumPaise - discountPaise),
  };
}
