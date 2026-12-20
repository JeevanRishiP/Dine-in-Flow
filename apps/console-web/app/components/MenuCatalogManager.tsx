'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { PREFERENCE_TAXONOMY } from '@dineflow/contracts';
import { consoleAuthFetch } from '../lib/auth-client';
import { scheduleUndoableAction } from '../lib/undo-queue';
import { formatPaise, type KitchenStation } from '../lib/restaurant-db';
import {
  type ComboComponentDraft,
  type DraftNewModifierGroup,
  computeComboDiscountedTotalPaise,
  getPreferenceLabel,
  getPreferenceValueLabel,
  getPreferenceValuesForKey,
  isComboCategoryName,
  paiseToRupeesInput,
  rupeesInputToPaise,
} from './menu-catalog-utils';

export interface ApiCategory {
  id: string;
  name: string;
  name_i18n?: Record<string, string>;
  outlet_id: string | null;
  sort_order: number;
  gst_rate_bps?: number | null;
}

export interface ApiModifierOption {
  id: string;
  group_id: string;
  name: string;
  price_paise: number;
  is_default: boolean;
  is_available: boolean;
  sort_order: number;
  preference_value?: string | null;
  preferenceValue?: string | null;
}

export interface ApiModifierGroup {
  id: string;
  outlet_id: string | null;
  name: string;
  selection_type: 'SINGLE' | 'MULTI' | 'MULTIPLE';
  is_required: boolean;
  min_select: number;
  max_select: number;
  sort_order: number;
  is_active: boolean;
  preference_key?: string | null;
  preferenceKey?: string | null;
  options?: ApiModifierOption[];
  modifiers?: ApiModifierOption[];
}

export interface ApiComboComponent {
  id: string;
  comboItemId: string;
  componentItemId: string;
  outletId?: string | null;
  defaultQuantity: number;
  isRemovable: boolean;
  allowExtraQuantity: boolean;
  allowSizeChange: boolean;
  sortOrder: number;
  menuItem?: {
    id: string;
    name: string;
    pricePaise: number;
    dietaryType?: 'VEG' | 'NON_VEG' | 'EGG' | 'VEGAN';
    vegType?: 'VEG' | 'NON_VEG' | 'EGG' | 'VEGAN';
  };
}

export interface ApiMenuItem {
  id: string;
  category_id: string;
  outlet_id: string | null;
  name: string;
  name_i18n?: Record<string, string>;
  description_i18n?: Record<string, string>;
  price_paise: number;
  veg_type: 'VEG' | 'NON_VEG' | 'EGG' | 'VEGAN';
  allergens?: string[];
  is_available: boolean;
  sort_order: number;
  prep_time_min?: number | null;
  calories?: number | null;
  spice_level: number;
  allow_half_portion?: boolean;
  half_price_paise?: number | null;
  image_url?: string | null;
  is_combo?: boolean;
  isCombo?: boolean;
  combo_discount_bps?: number;
  comboDiscountBps?: number;
  comboComponents?: ApiComboComponent[];
  modifier_groups?: ApiModifierGroup[];
  station_id?: string | null;
  stationId?: string | null;
  station_name?: string | null;
  stationName?: string | null;
  station_color?: string | null;
  stationColor?: string | null;
  gst_rate_bps?: number | null;
  default_serve_timing?: 'IMMEDIATE' | 'SERVE_LATER' | null;
  defaultServeTiming?: 'IMMEDIATE' | 'SERVE_LATER' | null;
}

interface MenuCatalogManagerProps {
  outletId?: string | null;
  outletName?: string;
  onToast?: (msg: string) => void;
  canMultiStationKDS?: boolean;
}

/**
 * Resize and compress a user-selected food image file in the browser via HTML5 Canvas
 * so mobile/DSLR photos upload cleanly under API limits and convert to WebP server-side.
 */
async function compressImageFileToDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode selected image file.'));
      el.src = objectUrl;
    });
    const maxDim = 800;
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Browser canvas is unavailable.');
    }
    ctx.drawImage(img, 0, 0, width, height);
    const webp = canvas.toDataURL('image/webp', 0.8);
    if (webp.startsWith('data:image/webp')) {
      return webp;
    }
    return canvas.toDataURL('image/jpeg', 0.8);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export default function MenuCatalogManager({
  outletId,
  outletName,
  onToast,
  canMultiStationKDS,
}: MenuCatalogManagerProps) {
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [items, setItems] = useState<ApiMenuItem[]>([]);
  const [kitchenStations, setKitchenStations] = useState<KitchenStation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('ALL');
  const [searchTerm, setSearchTerm] = useState('');

  // Modifier Groups & Customizations catalog state (used strictly inside Dish Modal)
  const [allModifierGroups, setAllModifierGroups] = useState<ApiModifierGroup[]>([]);

  // Inline Option creation state (group_id -> { name, priceRupees, preferenceValue })
  const [newOptionData, setNewOptionData] = useState<
    Record<string, { name: string; priceRupees: string; preferenceValue: string }>
  >({});

  // Inline Group creation state inside Dish Modal
  const [showInlineNewGroupForm, setShowInlineNewGroupForm] = useState(false);
  const [inlineGroupName, setInlineGroupName] = useState('');
  const [inlineGroupSelectionType, setInlineGroupSelectionType] = useState<'SINGLE' | 'MULTI'>('SINGLE');
  const [inlineGroupIsRequired, setInlineGroupIsRequired] = useState(false);
  const [inlineGroupMinSelect, setInlineGroupMinSelect] = useState('0');
  const [inlineGroupMaxSelect, setInlineGroupMaxSelect] = useState('1');
  const [inlineGroupPreferenceKey, setInlineGroupPreferenceKey] = useState('');
  const [inlineGroupSaving, setInlineGroupSaving] = useState(false);

  // New-dish draft customizations (attached/created immediately after dish POST succeeds)
  const [draftAttachedGroupIds, setDraftAttachedGroupIds] = useState<string[]>([]);
  const [draftNewGroups, setDraftNewGroups] = useState<DraftNewModifierGroup[]>([]);
  const [draftOptionInputs, setDraftOptionInputs] = useState<
    Record<string, { name: string; priceRupees: string; preferenceValue: string }>
  >({});

  // Combo Builder state inside Dish Modal
  const [itemIsCombo, setItemIsCombo] = useState(false);
  const [itemComboDiscountPct, setItemComboDiscountPct] = useState('10');
  const [draftComboComponents, setDraftComboComponents] = useState<ComboComponentDraft[]>([]);
  const [selectedComboComponentItemId, setSelectedComboComponentItemId] = useState('');
  const [selectedComboComponentQty, setSelectedComboComponentQty] = useState('1');

  // Item Modal state
  const [showItemModal, setShowItemModal] = useState(false);
  const [editingItem, setEditingItem] = useState<ApiMenuItem | null>(null);
  const [itemCategoryId, setItemCategoryId] = useState('');
  const [itemName, setItemName] = useState('');
  const [itemDescription, setItemDescription] = useState('');
  const [itemPriceRupees, setItemPriceRupees] = useState('320');
  const [itemVegType, setItemVegType] = useState<'VEG' | 'NON_VEG' | 'EGG' | 'VEGAN'>('VEG');
  const [itemSpiceLevel, setItemSpiceLevel] = useState('1');
  const [itemAllowHalf, setItemAllowHalf] = useState(false);
  const [itemHalfPriceRupees, setItemHalfPriceRupees] = useState('200');
  const [itemPrepTime, setItemPrepTime] = useState('15');
  const [itemCalories, setItemCalories] = useState('');
  const [itemAllergens, setItemAllergens] = useState('');
  const [itemStationId, setItemStationId] = useState('');
  const [itemGstRateBps, setItemGstRateBps] = useState('');
  const [itemDefaultServeTiming, setItemDefaultServeTiming] = useState<'IMMEDIATE' | 'SERVE_LATER'>('IMMEDIATE');
  const [itemIsAvailable, setItemIsAvailable] = useState(true);
  const [itemImageUrl, setItemImageUrl] = useState('');
  const [pendingPhotoDataUrl, setPendingPhotoDataUrl] = useState<string | null>(null);
  const [clearPhotoOnSave, setClearPhotoOnSave] = useState(false);
  const [modalError, setModalError] = useState('');
  const [saving, setSaving] = useState(false);

  // Dish modal: selected group to attach
  const [selectedGroupToAttach, setSelectedGroupToAttach] = useState<string>('');

  // Category Modal state
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [editingCategory, setEditingCategory] = useState<ApiCategory | null>(null);
  const [catName, setCatName] = useState('');
  const [catSortOrder, setCatSortOrder] = useState('0');
  const [catGstRateBps, setCatGstRateBps] = useState('');
  const [catError, setCatError] = useState('');

  const notify = (msg: string) => {
    if (onToast) onToast(msg);
  };

  const fetchCatalog = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const qs = outletId ? `?outlet_id=${encodeURIComponent(outletId)}` : '';
      const [catRes, itemRes] = await Promise.all([
        consoleAuthFetch(`/api/v1/console/menu/categories${qs}`),
        consoleAuthFetch(`/api/v1/console/menu/items${qs}`),
      ]);
      if (!catRes.ok || !itemRes.ok) {
        setLoadError('Could not load menu catalog from server.');
        setLoading(false);
        return;
      }
      const catData = (await catRes.json()) as ApiCategory[];
      const itemData = (await itemRes.json()) as ApiMenuItem[];
      setCategories(Array.isArray(catData) ? catData : []);
      setItems(Array.isArray(itemData) ? itemData : []);
    } catch {
      setLoadError('Network error while loading menu catalog.');
    } finally {
      setLoading(false);
    }
  }, [outletId]);

  const fetchModifierGroups = useCallback(async () => {
    try {
      const qs = outletId ? `?outlet_id=${encodeURIComponent(outletId)}` : '';
      const res = await consoleAuthFetch(`/api/v1/console/menu/modifier-groups${qs}`);
      if (res.ok) {
        const data = (await res.json()) as ApiModifierGroup[];
        setAllModifierGroups(Array.isArray(data) ? data : []);
      }
    } catch {
      console.warn('Failed to load modifier groups');
    }
  }, [outletId]);

  const fetchKitchenStations = useCallback(async () => {
    if (!outletId || canMultiStationKDS === false) {
      setKitchenStations([]);
      return;
    }
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/kitchen-stations?outlet_id=${encodeURIComponent(outletId)}`,
      );
      if (res.ok) {
        const data = (await res.json()) as Array<{
          id: string;
          name?: string;
          code?: string;
          colorHex?: string;
          color_hex?: string;
          sortOrder?: number;
          sort_order?: number;
          isActive?: boolean;
          is_active?: boolean;
        }>;
        setKitchenStations(
          (Array.isArray(data) ? data : []).map((s) => ({
            id: String(s.id),
            name: String(s.name || ''),
            code: String(s.code || ''),
            colorHex: String(s.colorHex || s.color_hex || '#38bdf8'),
            sortOrder: Number(s.sortOrder ?? s.sort_order ?? 0),
            isActive: s.isActive !== false && s.is_active !== false,
          })),
        );
      } else {
        setKitchenStations([]);
      }
    } catch {
      setKitchenStations([]);
    }
  }, [outletId, canMultiStationKDS]);

  useEffect(() => {
    void fetchCatalog();
    void fetchModifierGroups();
    void fetchKitchenStations();
  }, [fetchCatalog, fetchModifierGroups, fetchKitchenStations]);

  useEffect(() => {
    const handleStationsUpdated = () => {
      void fetchKitchenStations();
    };
    window.addEventListener('dineflow-stations-updated', handleStationsUpdated);
    return () => {
      window.removeEventListener('dineflow-stations-updated', handleStationsUpdated);
    };
  }, [fetchKitchenStations]);

  const resetInlineGroupForm = () => {
    setInlineGroupName('');
    setInlineGroupSelectionType('SINGLE');
    setInlineGroupIsRequired(false);
    setInlineGroupMinSelect('0');
    setInlineGroupMaxSelect('1');
    setInlineGroupPreferenceKey('');
    setShowInlineNewGroupForm(false);
  };

  const openCreateItemModal = () => {
    const initialCatId =
      (selectedCategoryId !== 'ALL' ? selectedCategoryId : categories[0]?.id) || '';
    const initialCat = categories.find((c) => c.id === initialCatId);
    const defaultCombo = isComboCategoryName(initialCat?.name);

    setEditingItem(null);
    setItemCategoryId(initialCatId);
    setItemName('');
    setItemDescription('');
    setItemPriceRupees('250');
    setItemVegType('VEG');
    setItemSpiceLevel('1');
    setItemAllowHalf(false);
    setItemHalfPriceRupees('160');
    setItemPrepTime('15');
    setItemCalories('');
    setItemAllergens('');
    setItemStationId('');
    setItemGstRateBps('');
    setItemDefaultServeTiming('IMMEDIATE');
    setItemStationId('');
    setItemIsAvailable(true);
    setItemIsCombo(defaultCombo);
    setItemComboDiscountPct('10');
    setDraftComboComponents([]);
    setSelectedComboComponentItemId('');
    setSelectedComboComponentQty('1');
    setDraftAttachedGroupIds([]);
    setDraftNewGroups([]);
    setDraftOptionInputs({});
    setNewOptionData({});
    resetInlineGroupForm();
    setItemImageUrl('');
    setPendingPhotoDataUrl(null);
    setClearPhotoOnSave(false);
    setModalError('');
    setSelectedGroupToAttach('');
    setShowItemModal(true);
  };

  const openEditItemModal = (item: ApiMenuItem) => {
    const cat = categories.find((c) => c.id === item.category_id);
    const resolvedIsCombo =
      Boolean(item.is_combo) ||
      Boolean(item.isCombo) ||
      (item.comboComponents?.length ?? 0) > 0 ||
      isComboCategoryName(cat?.name);
    const bps = Number(item.combo_discount_bps ?? item.comboDiscountBps ?? 1000);

    setEditingItem(item);
    setItemCategoryId(item.category_id);
    setItemName(item.name);
    setItemDescription(item.description_i18n?.['en'] || '');
    setItemPriceRupees((item.price_paise / 100).toFixed(0));
    setItemVegType(item.veg_type || 'VEG');
    setItemSpiceLevel(String(item.spice_level ?? 0));
    setItemAllowHalf(Boolean(item.allow_half_portion));
    setItemHalfPriceRupees(
      item.half_price_paise ? (item.half_price_paise / 100).toFixed(0) : '',
    );
    setItemPrepTime(item.prep_time_min != null ? String(item.prep_time_min) : '15');
    setItemCalories(item.calories != null ? String(item.calories) : '');
    setItemAllergens((item.allergens || []).join(', '));
    setItemStationId(item.station_id ?? item.stationId ?? '');
    setItemGstRateBps(item.gst_rate_bps !== null && item.gst_rate_bps !== undefined ? String(item.gst_rate_bps) : '');
    setItemDefaultServeTiming(
      item.default_serve_timing === 'SERVE_LATER' || item.defaultServeTiming === 'SERVE_LATER'
        ? 'SERVE_LATER'
        : 'IMMEDIATE',
    );
    setItemIsAvailable(item.is_available !== false);
    setItemIsCombo(resolvedIsCombo);
    setItemComboDiscountPct(String(Math.round(bps / 100)));
    setDraftComboComponents(
      (item.comboComponents || []).map((c, idx) => ({
        component_item_id: c.componentItemId,
        default_quantity: c.defaultQuantity,
        is_removable: c.isRemovable,
        allow_extra_quantity: c.allowExtraQuantity,
        allow_size_change: c.allowSizeChange,
        sort_order: c.sortOrder ?? idx,
      })),
    );
    setSelectedComboComponentItemId('');
    setSelectedComboComponentQty('1');
    setDraftAttachedGroupIds([]);
    setDraftNewGroups([]);
    setDraftOptionInputs({});
    setNewOptionData({});
    resetInlineGroupForm();
    setItemImageUrl(item.image_url || '');
    setPendingPhotoDataUrl(null);
    setClearPhotoOnSave(false);
    setModalError('');
    setSelectedGroupToAttach('');
    setShowItemModal(true);
  };

  const handlePhotoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setModalError('');
    try {
      const compressedDataUrl = await compressImageFileToDataUrl(file);
      setPendingPhotoDataUrl(compressedDataUrl);
      setClearPhotoOnSave(false);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Could not process image file.');
    }
  };

  const handleSaveItem = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError('');

    const priceNum = Number.parseFloat(itemPriceRupees);
    if (!Number.isFinite(priceNum) || priceNum <= 0) {
      setModalError('Enter a valid positive Full Plate Price.');
      return;
    }
    const pricePaise = Math.round(priceNum * 100);
    const halfNum = itemAllowHalf ? Number.parseFloat(itemHalfPriceRupees || '0') : 0;
    if (itemAllowHalf && (!Number.isFinite(halfNum) || halfNum <= 0)) {
      setModalError('Enter a valid positive Half Plate Price or disable Half Plate.');
      return;
    }
    const halfPricePaise = itemAllowHalf ? Math.round(halfNum * 100) : null;
    if (!itemCategoryId) {
      setModalError('Please create or select a category first.');
      return;
    }

    const comboPctNum = Number.parseFloat(itemComboDiscountPct || '10');
    const comboDiscountBps = Math.max(
      0,
      Math.min(10000, Math.round((Number.isFinite(comboPctNum) ? comboPctNum : 10) * 100)),
    );

    const allergensList = itemAllergens
      .split(',')
      .map((a) => a.trim().toUpperCase())
      .filter(Boolean);

    const payload: Record<string, unknown> = {
      name: itemName.trim(),
      category_id: itemCategoryId,
      name_i18n: {
        en: itemName.trim(),
      },
      description_i18n: {
        ...(itemDescription.trim() ? { en: itemDescription.trim() } : {}),
      },
      price_paise: pricePaise,
      veg_type: itemVegType,
      allergens: allergensList,
      is_available: itemIsAvailable,
      spice_level: Math.min(5, Math.max(0, Number.parseInt(itemSpiceLevel || '0', 10) || 0)),
      prep_time_min: itemPrepTime.trim() ? Math.max(0, Number.parseInt(itemPrepTime, 10) || 0) : null,
      calories: itemCalories.trim() ? Math.max(0, Number.parseInt(itemCalories, 10) || 0) : null,
      allow_half_portion: itemAllowHalf,
      half_price_paise: halfPricePaise,
      is_combo: itemIsCombo,
      combo_discount_bps: comboDiscountBps,
    };

    if (kitchenStations.length > 0 || itemStationId || editingItem?.station_id || editingItem?.stationId) {
      payload['station_id'] = itemStationId ? itemStationId : null;
    }
    payload['gst_rate_bps'] = itemGstRateBps.trim() ? Number.parseInt(itemGstRateBps, 10) : null;
    payload['default_serve_timing'] = itemDefaultServeTiming;

    if (!editingItem && outletId) {
      payload['outlet_id'] = outletId;
    }

    if (!pendingPhotoDataUrl) {
      if (clearPhotoOnSave) {
        payload['image_url'] = null;
      } else if (itemImageUrl.trim()) {
        payload['image_url'] = itemImageUrl.trim();
      } else if (editingItem?.image_url) {
        payload['image_url'] = editingItem.image_url;
      }
    }

    const editingSnapshot = editingItem;
    const itemNameSnap = itemName.trim();
    const pendingPhotoSnap = pendingPhotoDataUrl;
    const clearPhotoSnap = clearPhotoOnSave;
    const itemIsComboSnap = itemIsCombo;
    const draftComboSnap = [...draftComboComponents];
    const draftAttachedSnap = [...draftAttachedGroupIds];
    const draftNewGroupsSnap = draftNewGroups.map((g) => ({
      ...g,
      options: [...g.options],
    }));

    setShowItemModal(false);

    scheduleUndoableAction({
      id: `menu-save-item-${editingSnapshot?.id || itemNameSnap}`,
      label: `${editingSnapshot ? 'Update' : 'Add'} Dish: ${itemNameSnap}`,
      onExecute: async () => {
        setSaving(true);
        try {
          const endpoint = editingSnapshot
            ? `/api/v1/console/menu/items/${encodeURIComponent(editingSnapshot.id)}`
            : '/api/v1/console/menu/items';
          const res = await consoleAuthFetch(endpoint, {
            method: editingSnapshot ? 'PATCH' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });

          if (!res.ok) {
            const errBody = (await res.json().catch(() => null)) as { detail?: string; message?: string } | null;
            notify(`⚠️ ${errBody?.detail || errBody?.message || 'Failed to save menu item.'}`);
            return;
          }

          const saved = (await res.json()) as { id: string };
          const targetItemId = saved.id || editingSnapshot?.id;

          if (targetItemId && pendingPhotoSnap) {
            const photoRes = await consoleAuthFetch(
              `/api/v1/console/menu/items/${encodeURIComponent(targetItemId)}/photo`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ data_url: pendingPhotoSnap }),
              },
            );
            if (!photoRes.ok) {
              notify('⚠️ Dish saved, but food photo upload failed.');
              await fetchCatalog();
              return;
            }
          } else if (targetItemId && clearPhotoSnap && !pendingPhotoSnap) {
            await consoleAuthFetch(
              `/api/v1/console/menu/items/${encodeURIComponent(targetItemId)}/photo`,
              { method: 'DELETE' },
            );
          }

          if (
            targetItemId &&
            (itemIsComboSnap ||
              Boolean(editingSnapshot?.is_combo) ||
              (editingSnapshot?.comboComponents?.length ?? 0) > 0)
          ) {
            const comboRes = await consoleAuthFetch(
              `/api/v1/console/menu/items/${encodeURIComponent(targetItemId)}/combo-components`,
              {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  ...(outletId ? { outlet_id: outletId } : {}),
                  components: itemIsComboSnap
                    ? draftComboSnap.map((c, idx) => ({ ...c, sort_order: idx }))
                    : [],
                }),
              },
            );
            if (!comboRes.ok) {
              notify('⚠️ Dish saved, but combo components failed to update.');
              await fetchCatalog();
              return;
            }
          }

          if (!editingSnapshot && targetItemId) {
            for (const groupId of draftAttachedSnap) {
              await consoleAuthFetch(
                `/api/v1/console/menu/items/${encodeURIComponent(targetItemId)}/modifier-groups/${encodeURIComponent(groupId)}`,
                { method: 'POST' },
              );
            }
            for (let gIdx = 0; gIdx < draftNewGroupsSnap.length; gIdx++) {
              const draftGroup = draftNewGroupsSnap[gIdx]!;
              const gRes = await consoleAuthFetch('/api/v1/console/menu/modifier-groups', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  ...(outletId ? { outlet_id: outletId } : {}),
                  name: draftGroup.name.trim(),
                  selection_type: draftGroup.selection_type,
                  is_required: draftGroup.is_required,
                  min_select: draftGroup.min_select,
                  max_select: draftGroup.selection_type === 'SINGLE' ? 1 : draftGroup.max_select,
                  sort_order: gIdx,
                  is_active: true,
                  preference_key: draftGroup.preference_key || null,
                }),
              });
              if (gRes.ok) {
                const createdGroup = (await gRes.json()) as { id: string };
                for (let oIdx = 0; oIdx < draftGroup.options.length; oIdx++) {
                  const opt = draftGroup.options[oIdx]!;
                  await consoleAuthFetch('/api/v1/console/menu/modifiers', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      group_id: createdGroup.id,
                      name: opt.name.trim(),
                      price_paise: opt.price_paise,
                      is_default: opt.is_default,
                      is_available: opt.is_available,
                      sort_order: oIdx,
                      preference_value: opt.preference_value || null,
                    }),
                  });
                }
                await consoleAuthFetch(
                  `/api/v1/console/menu/items/${encodeURIComponent(targetItemId)}/modifier-groups/${encodeURIComponent(createdGroup.id)}`,
                  { method: 'POST' },
                );
              }
            }
          }

          await Promise.all([fetchCatalog(), fetchModifierGroups()]);
          notify(`✅ ${editingSnapshot ? 'Updated' : 'Added'} dish: ${itemNameSnap}`);
        } catch {
          notify('⚠️ Network error while saving dish.');
        } finally {
          setSaving(false);
        }
      },
    });
  };

  const handleToggleAvailability = (item: ApiMenuItem) => {
    const next = !item.is_available;
    setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, is_available: next } : it)));
    scheduleUndoableAction({
      id: `menu-stock-${item.id}`,
      label: `${next ? 'Mark In Stock' : 'Mark Out of Stock'}: ${item.name}`,
      onUndo: () => {
        setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, is_available: !next } : it)));
      },
      onExecute: async () => {
        const res = await consoleAuthFetch(`/api/v1/console/menu/items/${encodeURIComponent(item.id)}/stock`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_available: next }),
        });
        if (res.ok) {
          notify(`${next ? '✅ Marked available' : '🚫 Marked Out of Stock'}: ${item.name}`);
        } else {
          setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, is_available: !next } : it)));
          notify('⚠️ Failed to update item stock status.');
        }
      },
    });
  };

  const handleArchiveItem = (item: ApiMenuItem) => {
    const prevItems = items;
    setItems((prev) => prev.filter((it) => it.id !== item.id));
    scheduleUndoableAction({
      id: `menu-archive-${item.id}`,
      label: `Remove Dish: ${item.name}`,
      onUndo: () => setItems(prevItems),
      onExecute: async () => {
        const res = await consoleAuthFetch(`/api/v1/console/menu/items/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_active: false }),
        });
        if (res.ok) {
          notify(`🗑️ Removed "${item.name}" from menu`);
        } else {
          setItems(prevItems);
          notify('⚠️ Failed to archive menu item.');
        }
      },
    });
  };

  const handleSaveCategory = (e: React.FormEvent) => {
    e.preventDefault();
    setCatError('');
    if (!catName.trim()) {
      setCatError('Category name is required.');
      return;
    }
    const editingCatSnap = editingCategory;
    const catNameSnap = catName.trim();
    const sortOrderNum = Number.parseInt(catSortOrder || '0', 10) || 0;
    const gstRateNum = catGstRateBps.trim() ? Number.parseInt(catGstRateBps, 10) : null;
    setShowCategoryModal(false);

    scheduleUndoableAction({
      id: `menu-save-cat-${editingCatSnap?.id || catNameSnap}`,
      label: `${editingCatSnap ? 'Rename' : 'Create'} Category: ${catNameSnap}`,
      onExecute: async () => {
        try {
          if (editingCatSnap) {
            const res = await consoleAuthFetch(
              `/api/v1/console/menu/categories/${encodeURIComponent(editingCatSnap.id)}`,
              {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  name: catNameSnap,
                  sort_order: sortOrderNum,
                  gst_rate_bps: gstRateNum,
                }),
              },
            );
            if (!res.ok) {
              const err = (await res.json().catch(() => null)) as { detail?: string } | null;
              notify(`⚠️ ${err?.detail || 'Failed to update category.'}`);
              return;
            }
            notify(`✅ Updated category: ${catNameSnap}`);
          } else {
            const payload: Record<string, unknown> = {
              name: catNameSnap,
              sort_order: sortOrderNum,
              gst_rate_bps: gstRateNum,
            };
            if (outletId) payload['outlet_id'] = outletId;
            const res = await consoleAuthFetch('/api/v1/console/menu/categories', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            if (!res.ok) {
              const err = (await res.json().catch(() => null)) as { detail?: string } | null;
              notify(`⚠️ ${err?.detail || 'Failed to create category.'}`);
              return;
            }
            notify(`✅ Created category: ${catNameSnap}`);
          }
          await fetchCatalog();
        } catch {
          notify('⚠️ Network error while saving category.');
        }
      },
    });
  };

  // ─── Inline Customization / Modifier & Combo Handlers ──────────────────────────

  const refreshEditingItemFromServer = async (itemId: string) => {
    const qs = outletId ? `?outlet_id=${encodeURIComponent(outletId)}` : '';
    const itemRes = await consoleAuthFetch(`/api/v1/console/menu/items${qs}`);
    if (itemRes.ok) {
      const all = (await itemRes.json()) as ApiMenuItem[];
      setItems(Array.isArray(all) ? all : []);
      const current = all.find((i) => i.id === itemId);
      if (current) setEditingItem(current);
    }
  };

  const handleCreateInlineGroup = async () => {
    setModalError('');
    if (!inlineGroupName.trim()) {
      setModalError('Customization group name is required.');
      return;
    }
    const min = Math.max(0, Number.parseInt(inlineGroupMinSelect || '0', 10) || 0);
    const max =
      inlineGroupSelectionType === 'SINGLE'
        ? 1
        : Math.max(1, Number.parseInt(inlineGroupMaxSelect || '1', 10) || 1);
    if (max < min) {
      setModalError('Maximum select must be greater than or equal to minimum select.');
      return;
    }

    if (!editingItem) {
      const tempId = `draft-group-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setDraftNewGroups((prev) => [
        ...prev,
        {
          tempId,
          name: inlineGroupName.trim(),
          selection_type: inlineGroupSelectionType,
          is_required: inlineGroupIsRequired,
          min_select: min,
          max_select: max,
          preference_key: inlineGroupPreferenceKey || null,
          options: [],
        },
      ]);
      resetInlineGroupForm();
      notify(`✅ Prepared inline customization group: ${inlineGroupName.trim()}`);
      return;
    }

    setInlineGroupSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: inlineGroupName.trim(),
        selection_type: inlineGroupSelectionType,
        is_required: inlineGroupIsRequired,
        min_select: min,
        max_select: max,
        sort_order: editingItem.modifier_groups?.length ?? 0,
        is_active: true,
        preference_key: inlineGroupPreferenceKey || null,
      };
      if (outletId) payload['outlet_id'] = outletId;

      const res = await consoleAuthFetch('/api/v1/console/menu/modifier-groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { detail?: string; message?: string } | null;
        setModalError(err?.detail || err?.message || 'Failed to create customization group.');
        return;
      }
      const created = (await res.json()) as { id: string };
      await consoleAuthFetch(
        `/api/v1/console/menu/items/${encodeURIComponent(editingItem.id)}/modifier-groups/${encodeURIComponent(created.id)}`,
        { method: 'POST' },
      );
      await fetchModifierGroups();
      await refreshEditingItemFromServer(editingItem.id);
      resetInlineGroupForm();
      notify(`✅ Created and attached customization group: ${inlineGroupName.trim()}`);
    } catch {
      setModalError('Network error while creating customization group.');
    } finally {
      setInlineGroupSaving(false);
    }
  };

  const handleUpdateGroupInline = async (
    groupId: string,
    updates: Partial<{
      name: string;
      selection_type: 'SINGLE' | 'MULTI';
      is_required: boolean;
      min_select: number;
      max_select: number;
      preference_key: string | null;
    }>,
  ) => {
    const res = await consoleAuthFetch(
      `/api/v1/console/menu/modifier-groups/${encodeURIComponent(groupId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      },
    );
    if (res.ok) {
      await fetchModifierGroups();
      if (editingItem) {
        await refreshEditingItemFromServer(editingItem.id);
      }
      notify('✅ Customization group updated.');
    } else {
      notify('⚠️ Failed to update customization group.');
    }
  };

  const handleDeleteGroupInline = (group: ApiModifierGroup) => {
    scheduleUndoableAction({
      id: `menu-del-grp-${group.id}`,
      label: `Delete Customization Group: ${group.name}`,
      onExecute: async () => {
        const res = await consoleAuthFetch(
          `/api/v1/console/menu/modifier-groups/${encodeURIComponent(group.id)}`,
          { method: 'DELETE' },
        );
        if (res.ok) {
          await fetchModifierGroups();
          if (editingItem) {
            await refreshEditingItemFromServer(editingItem.id);
          } else {
            setDraftAttachedGroupIds((prev) => prev.filter((id) => id !== group.id));
          }
          notify(`🗑️ Deleted customization group: ${group.name}`);
        } else {
          notify('⚠️ Could not delete modifier group.');
        }
      },
    });
  };

  const handleAttachGroupToDish = (itemId: string | null, groupId: string) => {
    if (!groupId) return;
    if (!itemId) {
      if (!draftAttachedGroupIds.includes(groupId)) {
        setDraftAttachedGroupIds((prev) => [...prev, groupId]);
      }
      setSelectedGroupToAttach('');
      notify('✅ Queued customization group for new dish.');
      return;
    }
    setSelectedGroupToAttach('');
    scheduleUndoableAction({
      id: `menu-attach-grp-${itemId}-${groupId}`,
      label: 'Attach Customization Group to Dish',
      onExecute: async () => {
        const res = await consoleAuthFetch(
          `/api/v1/console/menu/items/${encodeURIComponent(itemId)}/modifier-groups/${encodeURIComponent(groupId)}`,
          { method: 'POST' },
        );
        if (res.ok) {
          await refreshEditingItemFromServer(itemId);
          notify('✅ Attached customization group to dish.');
        } else {
          notify('⚠️ Could not attach customization group.');
        }
      },
    });
  };

  const handleDetachGroupFromDish = (itemId: string | null, groupId: string) => {
    if (!itemId) {
      setDraftAttachedGroupIds((prev) => prev.filter((id) => id !== groupId));
      notify('🗑️ Removed group from new dish.');
      return;
    }
    const prevEditing = editingItem;
    if (editingItem) {
      setEditingItem({
        ...editingItem,
        modifier_groups: (editingItem.modifier_groups || []).filter((g) => g.id !== groupId),
      });
    }
    scheduleUndoableAction({
      id: `menu-detach-grp-${itemId}-${groupId}`,
      label: 'Detach Customization Group from Dish',
      onUndo: () => setEditingItem(prevEditing),
      onExecute: async () => {
        const res = await consoleAuthFetch(
          `/api/v1/console/menu/items/${encodeURIComponent(itemId)}/modifier-groups/${encodeURIComponent(groupId)}`,
          { method: 'DELETE' },
        );
        if (res.ok) {
          await fetchCatalog();
          notify('🗑️ Detached customization group from dish.');
        } else {
          setEditingItem(prevEditing);
          notify('⚠️ Could not detach customization group.');
        }
      },
    });
  };

  const handleCreateOption = (groupId: string) => {
    const data = newOptionData[groupId];
    if (!data || !data.name.trim()) {
      notify('⚠️ Option name is required.');
      return;
    }
    const optNameSnap = data.name.trim();
    const pricePaise = rupeesInputToPaise(data.priceRupees || '0');
    const prefValSnap = data.preferenceValue || null;
    setNewOptionData((prev) => ({
      ...prev,
      [groupId]: { name: '', priceRupees: '0', preferenceValue: '' },
    }));

    scheduleUndoableAction({
      id: `menu-create-opt-${groupId}-${optNameSnap}`,
      label: `Add Option: ${optNameSnap}`,
      onExecute: async () => {
        const res = await consoleAuthFetch('/api/v1/console/menu/modifiers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            group_id: groupId,
            name: optNameSnap,
            price_paise: pricePaise,
            is_default: false,
            is_available: true,
            sort_order: 0,
            preference_value: prefValSnap,
          }),
        });

        if (res.ok) {
          await fetchModifierGroups();
          if (editingItem) {
            await refreshEditingItemFromServer(editingItem.id);
          } else {
            await fetchCatalog();
          }
          notify(`✅ Added option: ${optNameSnap} (₹${paiseToRupeesInput(pricePaise)})`);
        } else {
          notify('⚠️ Failed to add option.');
        }
      },
    });
  };

  const handleUpdateOption = (
    optionId: string,
    updates: Partial<{
      name: string;
      price_paise: number;
      is_default: boolean;
      is_available: boolean;
      preference_value: string | null;
    }>,
  ) => {
    scheduleUndoableAction({
      id: `menu-upd-opt-${optionId}`,
      label: `Update Option ${updates.name || ''}`.trim(),
      onExecute: async () => {
        const res = await consoleAuthFetch(`/api/v1/console/menu/modifiers/${encodeURIComponent(optionId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updates),
        });
        if (res.ok) {
          await fetchModifierGroups();
          if (editingItem) {
            await refreshEditingItemFromServer(editingItem.id);
          } else {
            await fetchCatalog();
          }
          notify('✅ Customization option updated.');
        } else {
          notify('⚠️ Failed to update option.');
        }
      },
    });
  };

  const handleDeleteOption = (optionId: string) => {
    scheduleUndoableAction({
      id: `menu-del-opt-${optionId}`,
      label: 'Delete Customization Option',
      onExecute: async () => {
        const res = await consoleAuthFetch(`/api/v1/console/menu/modifiers/${encodeURIComponent(optionId)}`, {
          method: 'DELETE',
        });
        if (res.ok) {
          await fetchModifierGroups();
          if (editingItem) {
            await refreshEditingItemFromServer(editingItem.id);
          } else {
            await fetchCatalog();
          }
          notify('🗑️ Deleted customization option.');
        } else {
          notify('⚠️ Failed to delete option.');
        }
      },
    });
  };

  const handleAddDraftGroupOption = (groupTempId: string) => {
    const input = draftOptionInputs[groupTempId];
    if (!input || !input.name.trim()) {
      notify('⚠️ Option name is required.');
      return;
    }
    const optTempId = `draft-opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const pricePaise = rupeesInputToPaise(input.priceRupees || '0');
    setDraftNewGroups((prev) =>
      prev.map((g) =>
        g.tempId === groupTempId
          ? {
              ...g,
              options: [
                ...g.options,
                {
                  tempId: optTempId,
                  name: input.name.trim(),
                  price_paise: pricePaise,
                  is_default: false,
                  is_available: true,
                  preference_value: input.preferenceValue || null,
                },
              ],
            }
          : g,
      ),
    );
    setDraftOptionInputs((prev) => ({
      ...prev,
      [groupTempId]: { name: '', priceRupees: '0', preferenceValue: '' },
    }));
  };

  const handleAddComboComponent = () => {
    if (!selectedComboComponentItemId) return;
    if (draftComboComponents.some((c) => c.component_item_id === selectedComboComponentItemId)) {
      notify('⚠️ That dish is already inside this combo.');
      return;
    }
    const qty = Math.max(1, Number.parseInt(selectedComboComponentQty || '1', 10) || 1);
    setDraftComboComponents((prev) => [
      ...prev,
      {
        component_item_id: selectedComboComponentItemId,
        default_quantity: qty,
        is_removable: true,
        allow_extra_quantity: true,
        allow_size_change: true,
        sort_order: prev.length,
      },
    ]);
    setSelectedComboComponentItemId('');
    setSelectedComboComponentQty('1');
  };

  const filteredItems = items.filter((item) => {
    if (selectedCategoryId !== 'ALL' && item.category_id !== selectedCategoryId) {
      return false;
    }
    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase();
      const inName = item.name.toLowerCase().includes(q);
      const inDesc = (item.description_i18n?.['en'] || '').toLowerCase().includes(q);
      return inName || inDesc;
    }
    return true;
  });

  return (
    <div>
      {/* Catalog Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h2 style={{ fontSize: '1.6rem', fontWeight: 900 }}>Live Menu Catalog &amp; Inline Customizations</h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.88rem' }}>
            100% database-driven dishes, composed combos, food photography, and per-dish customization groups for {outletName || 'this outlet'}
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => {
              setEditingCategory(null);
              setCatName('');
              setCatSortOrder(String(categories.length + 1));
              setCatGstRateBps('');
              setCatError('');
              setShowCategoryModal(true);
            }}
            className="btn-secondary"
          >
            + Category
          </button>
          <button type="button" onClick={openCreateItemModal} className="btn-primary">
            + Add New Dish
          </button>
        </div>
      </div>

      {loadError && (
        <div
          style={{
            background: 'rgba(244, 63, 94, 0.14)',
            border: '1px solid var(--accent-rose)',
            color: '#fff',
            padding: '12px 16px',
            borderRadius: '10px',
            marginBottom: '16px',
            fontSize: '0.86rem',
          }}
        >
          ⚠️ {loadError}
        </div>
      )}

      {/* ========================================================
          DISHES, COMBOS & CATEGORIES VIEW
          ======================================================== */}
      <>
          {/* Category Filter Strip */}
          <div style={{ display: 'flex', gap: '8px', marginBottom: '18px', overflowX: 'auto', paddingBottom: '4px' }}>
            <button
              type="button"
              onClick={() => setSelectedCategoryId('ALL')}
              style={{
                padding: '8px 14px',
                borderRadius: 'var(--radius-sm)',
                fontWeight: 700,
                fontSize: '0.84rem',
                background: selectedCategoryId === 'ALL' ? 'var(--accent-cyan)' : 'var(--bg-surface)',
                color: selectedCategoryId === 'ALL' ? '#000' : 'var(--text-secondary)',
                border: '1px solid var(--border-light)',
                whiteSpace: 'nowrap',
              }}
            >
              All Categories ({items.length})
            </button>
            {categories.map((cat) => (
              <div key={cat.id} style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
                <button
                  type="button"
                  onClick={() => setSelectedCategoryId(cat.id)}
                  style={{
                    padding: '8px 14px',
                    borderRadius: 'var(--radius-sm)',
                    fontWeight: 700,
                    fontSize: '0.84rem',
                    background: selectedCategoryId === cat.id ? 'var(--accent-cyan)' : 'var(--bg-surface)',
                    color: selectedCategoryId === cat.id ? '#000' : 'var(--text-secondary)',
                    border: '1px solid var(--border-light)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {cat.name} ({items.filter((i) => i.category_id === cat.id).length})
                </button>
                {selectedCategoryId === cat.id && (
                  <button
                    type="button"
                    title="Rename category"
                    onClick={() => {
                      setEditingCategory(cat);
                      setCatName(cat.name);
                      setCatSortOrder(String(cat.sort_order ?? 0));
                      setCatGstRateBps(
                        cat.gst_rate_bps !== null && cat.gst_rate_bps !== undefined
                          ? String(cat.gst_rate_bps)
                          : '',
                      );
                      setCatError('');
                      setShowCategoryModal(true);
                    }}
                    style={{
                      padding: '6px 8px',
                      borderRadius: '6px',
                      background: 'rgba(255,255,255,0.06)',
                      border: '1px solid var(--border-light)',
                      color: '#cbd5e1',
                      fontSize: '0.78rem',
                      cursor: 'pointer',
                    }}
                  >
                    ✏️
                  </button>
                )}
                {selectedCategoryId === cat.id && items.filter((i) => i.category_id === cat.id).length === 0 && (
                  <button
                    type="button"
                    title="Remove empty category"
                    onClick={() => {
                      const prevCats = categories;
                      setCategories((prev) => prev.filter((c) => c.id !== cat.id));
                      scheduleUndoableAction({
                        id: `menu-delete-cat-${cat.id}`,
                        label: `Remove Category: ${cat.name}`,
                        onUndo: () => setCategories(prevCats),
                        onExecute: async () => {
                          const res = await consoleAuthFetch(
                            `/api/v1/console/menu/categories/${encodeURIComponent(cat.id)}`,
                            { method: 'DELETE' },
                          );
                          if (res.ok) {
                            setSelectedCategoryId('ALL');
                            await fetchCatalog();
                            notify(`🗑️ Category "${cat.name}" removed.`);
                          } else {
                            setCategories(prevCats);
                            notify('⚠️ Could not remove category.');
                          }
                        },
                      });
                    }}
                    style={{
                      padding: '6px 8px',
                      borderRadius: '6px',
                      background: 'rgba(239, 68, 68, 0.15)',
                      border: '1px solid rgba(239, 68, 68, 0.4)',
                      color: '#f87171',
                      fontSize: '0.78rem',
                      cursor: 'pointer',
                    }}
                  >
                    🗑️
                  </button>
                )}
              </div>
            ))}
          </div>

          {/* Search Box */}
          <div style={{ marginBottom: '16px' }}>
            <input
              type="text"
              placeholder="🔍 Search dishes by name or ingredients..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="form-input"
              style={{ maxWidth: '420px' }}
            />
          </div>

          {/* Dishes Table */}
          <div className="data-table-container">
            {loading ? (
              <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                Loading live menu catalog...
              </div>
            ) : filteredItems.length === 0 ? (
              <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>
                No dishes found in this view. Click <strong>+ Add New Dish</strong> to add one.
              </div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Photo &amp; Dish</th>
                    <th>Category</th>
                    <th>Diet</th>
                    <th>Price</th>
                    <th>Customizations</th>
                    <th>Stock</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredItems.map((item) => {
                    const catObj = categories.find((c) => c.id === item.category_id);
                    const attachedGroups = item.modifier_groups || [];
                    return (
                      <tr key={item.id}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <div
                              style={{
                                width: '48px',
                                height: '48px',
                                borderRadius: '8px',
                                overflow: 'hidden',
                                background: '#1e293b',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                                border: '1px solid var(--border-light)',
                              }}
                            >
                              {item.image_url ? (
                                <img
                                  src={item.image_url}
                                  alt={item.name}
                                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                                />
                              ) : (
                                <span style={{ fontSize: '1.4rem' }}>
                                  {item.veg_type === 'NON_VEG' ? '🍗' : '🥦'}
                                </span>
                              )}
                            </div>
                            <div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <span style={{ fontWeight: 800, color: '#f8fafc', fontSize: '0.94rem' }}>
                                  {item.name}
                                </span>
                                {(item.is_combo || item.isCombo || (item.comboComponents?.length ?? 0) > 0) && (
                                  <span
                                    style={{
                                      background: 'rgba(245, 158, 11, 0.16)',
                                      color: '#fbbf24',
                                      border: '1px solid rgba(245, 158, 11, 0.35)',
                                      borderRadius: '4px',
                                      padding: '1px 6px',
                                      fontSize: '0.68rem',
                                      fontWeight: 800,
                                    }}
                                  >
                                    COMBO ({item.comboComponents?.length ?? 0})
                                  </span>
                                )}
                                {(() => {
                                  const stId = item.station_id ?? item.stationId;
                                  const stMatch = stId ? kitchenStations.find((s) => s.id === stId) : undefined;
                                  const stName = item.station_name || item.stationName || stMatch?.name;
                                  if (!stName) return null;
                                  const stColor = item.station_color || item.stationColor || stMatch?.colorHex || '#38bdf8';
                                  return (
                                    <span
                                      style={{
                                        background: `${stColor}22`,
                                        color: stColor,
                                        border: `1px solid ${stColor}55`,
                                        borderRadius: '4px',
                                        padding: '1px 6px',
                                        fontSize: '0.68rem',
                                        fontWeight: 800,
                                      }}
                                    >
                                      🍳 {stName}
                                    </span>
                                  );
                                })()}
                              </div>
                              {item.description_i18n?.['en'] && (
                                <div style={{ fontSize: '0.78rem', color: '#94a3b8', maxWidth: '320px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                  {item.description_i18n['en']}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td style={{ color: '#cbd5e1' }}>{catObj?.name || 'Unassigned'}</td>
                        <td>
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: '4px',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              background:
                                item.veg_type === 'VEG'
                                  ? 'rgba(16, 185, 129, 0.15)'
                                  : item.veg_type === 'NON_VEG'
                                  ? 'rgba(239, 68, 68, 0.15)'
                                  : 'rgba(245, 158, 11, 0.15)',
                              color:
                                item.veg_type === 'VEG'
                                  ? '#10b981'
                                  : item.veg_type === 'NON_VEG'
                                  ? '#ef4444'
                                  : '#f59e0b',
                            }}
                          >
                            {item.veg_type}
                          </span>
                        </td>
                        <td style={{ fontWeight: 800, color: '#f8fafc' }}>
                          {formatPaise(item.price_paise)}
                          {item.allow_half_portion && item.half_price_paise && (
                            <div style={{ fontSize: '0.74rem', color: '#94a3b8', fontWeight: 500 }}>
                              Half: {formatPaise(item.half_price_paise)}
                            </div>
                          )}
                        </td>
                        <td>
                          {attachedGroups.length === 0 ? (
                            <span style={{ color: '#64748b', fontSize: '0.78rem' }}>None</span>
                          ) : (
                            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                              {attachedGroups.map((g) => (
                                <span
                                  key={g.id}
                                  style={{
                                    background: 'rgba(6, 182, 212, 0.12)',
                                    color: 'var(--accent-cyan)',
                                    border: '1px solid rgba(6, 182, 212, 0.25)',
                                    borderRadius: '4px',
                                    padding: '2px 6px',
                                    fontSize: '0.72rem',
                                    fontWeight: 700,
                                  }}
                                >
                                  {g.name} ({g.options?.length || 0})
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            onClick={() => handleToggleAvailability(item)}
                            style={{
                              padding: '4px 10px',
                              borderRadius: '6px',
                              fontSize: '0.76rem',
                              fontWeight: 800,
                              cursor: 'pointer',
                              background: item.is_available ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                              color: item.is_available ? '#10b981' : '#f87171',
                              border: `1px solid ${item.is_available ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                            }}
                          >
                            {item.is_available ? 'In Stock' : 'Out of Stock'}
                          </button>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: '8px' }}>
                            <button
                              type="button"
                              onClick={() => openEditItemModal(item)}
                              className="btn-secondary"
                              style={{ padding: '4px 10px', fontSize: '0.78rem' }}
                            >
                              ✏️ Edit &amp; Customize
                            </button>
                            <button
                              type="button"
                              onClick={() => handleArchiveItem(item)}
                              style={{
                                background: 'rgba(239, 68, 68, 0.12)',
                                color: '#f87171',
                                border: '1px solid rgba(239, 68, 68, 0.25)',
                                borderRadius: '6px',
                                padding: '4px 8px',
                                fontSize: '0.78rem',
                                cursor: 'pointer',
                              }}
                            >
                              🗑️
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
      </>

      {/* ========================================================
          EDIT / ADD DISH MODAL (WITH CUSTOMIZATIONS SECTION)
          ======================================================== */}
      {showItemModal && (
        <div className="modal-overlay" onClick={() => setShowItemModal(false)}>
          <div
            className="modal-content"
            style={{ maxWidth: '640px', maxHeight: '90vh', overflowY: 'auto' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <h3 style={{ fontSize: '1.25rem', fontWeight: 800 }}>
                {editingItem ? '✏️ Edit Dish & Customizations' : '🍽️ Add New Menu Dish'}
              </h3>
              <button
                type="button"
                onClick={() => setShowItemModal(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '20px', cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>

            {modalError && (
              <div style={{ color: '#f87171', fontSize: '0.82rem', marginBottom: '12px' }}>
                ⚠️ {modalError}
              </div>
            )}

            <form onSubmit={handleSaveItem} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {/* Photo Upload Area */}
              <div>
                <label className="form-label">Dish Photograph (WebP Auto-optimized)</label>
                <div style={{ display: 'flex', alignItems: 'center', gap: '14px', marginTop: '6px' }}>
                  <div
                    style={{
                      width: '72px',
                      height: '72px',
                      borderRadius: '10px',
                      background: '#1e293b',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      overflow: 'hidden',
                      border: '1.5px solid var(--border-light)',
                      flexShrink: 0,
                    }}
                  >
                    {pendingPhotoDataUrl ? (
                      <img src={pendingPhotoDataUrl} alt="Preview" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    ) : itemImageUrl && !clearPhotoOnSave ? (
                      <img src={itemImageUrl} alt="Dish" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    ) : (
                      <span style={{ fontSize: '1.8rem' }}>📷</span>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={handlePhotoFileChange}
                      style={{ fontSize: '0.8rem', color: '#94a3b8' }}
                    />
                    {(itemImageUrl || pendingPhotoDataUrl) && !clearPhotoOnSave && (
                      <button
                        type="button"
                        onClick={() => {
                          setPendingPhotoDataUrl(null);
                          setClearPhotoOnSave(true);
                        }}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: '#f87171',
                          fontSize: '0.78rem',
                          textAlign: 'left',
                          cursor: 'pointer',
                        }}
                      >
                        🗑️ Remove Photo
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Category & Veg Type */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label className="form-label">Category *</label>
                  <select
                    required
                    value={itemCategoryId}
                    onChange={(e) => {
                      const nextCatId = e.target.value;
                      setItemCategoryId(nextCatId);
                      const nextCat = categories.find((c) => c.id === nextCatId);
                      if (isComboCategoryName(nextCat?.name)) {
                        setItemIsCombo(true);
                      }
                    }}
                    className="form-input"
                  >
                    <option value="" disabled>Select Category</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="form-label">Dietary Type *</label>
                  <select
                    value={itemVegType}
                    onChange={(e) => setItemVegType(e.target.value as any)}
                    className="form-input"
                  >
                    <option value="VEG">VEG</option>
                    <option value="NON_VEG">NON_VEG</option>
                    <option value="EGG">EGG</option>
                    <option value="VEGAN">VEGAN</option>
                  </select>
                </div>
              </div>

              {/* Dish Name (English Only - Hindi field removed per spec) */}
              <div>
                <label className="form-label">Dish Name *</label>
                <input
                  type="text"
                  required
                  value={itemName}
                  onChange={(e) => setItemName(e.target.value)}
                  placeholder="e.g. Paneer Tikka Charcoal Char"
                  className="form-input"
                />
              </div>

              <div>
                <label className="form-label">Description</label>
                <input
                  type="text"
                  value={itemDescription}
                  onChange={(e) => setItemDescription(e.target.value)}
                  placeholder="Fresh cottage cheese marinated in spiced yogurt..."
                  className="form-input"
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label className="form-label">Full Plate Price (₹) *</label>
                  <input
                    type="number"
                    step="1"
                    min="1"
                    required
                    value={itemPriceRupees}
                    onChange={(e) => setItemPriceRupees(e.target.value)}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Spice Level (0–3)</label>
                  <select
                    value={itemSpiceLevel}
                    onChange={(e) => setItemSpiceLevel(e.target.value)}
                    className="form-input"
                  >
                    <option value="0">0 — Mild / Not Spicy</option>
                    <option value="1">1 — Gentle Spice</option>
                    <option value="2">2 — Medium Spicy</option>
                    <option value="3">3 — Hot &amp; Spicy</option>
                  </select>
                </div>
              </div>

              {/* Half Plate Option */}
              <div
                style={{
                  background: 'rgba(245, 158, 11, 0.08)',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  border: '1px solid rgba(245, 158, 11, 0.25)',
                }}
              >
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.84rem', fontWeight: 700, color: '#fbbf24', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={itemAllowHalf}
                    onChange={(e) => setItemAllowHalf(e.target.checked)}
                  />
                  Allow Half Plate Portion Option
                </label>
                {itemAllowHalf && (
                  <div style={{ marginTop: '8px' }}>
                    <label className="form-label" style={{ fontSize: '0.74rem' }}>Half Plate Price (₹)</label>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      value={itemHalfPriceRupees}
                      onChange={(e) => setItemHalfPriceRupees(e.target.value)}
                      className="form-input"
                    />
                  </div>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px' }}>
                <div>
                  <label className="form-label">Prep Time (min)</label>
                  <input
                    type="number"
                    min="0"
                    value={itemPrepTime}
                    onChange={(e) => setItemPrepTime(e.target.value)}
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Calories (kcal)</label>
                  <input
                    type="number"
                    min="0"
                    value={itemCalories}
                    onChange={(e) => setItemCalories(e.target.value)}
                    placeholder="420"
                    className="form-input"
                  />
                </div>
                <div>
                  <label className="form-label">Allergens</label>
                  <input
                    type="text"
                    value={itemAllergens}
                    onChange={(e) => setItemAllergens(e.target.value)}
                    placeholder="DAIRY, NUTS"
                    className="form-input"
                  />
                </div>
              </div>

              <div>
                <label className="form-label" htmlFor="dish-gst-rate">
                  GST Rate Override (Optional)
                </label>
                <select
                  id="dish-gst-rate"
                  value={itemGstRateBps}
                  onChange={(e) => setItemGstRateBps(e.target.value)}
                  className="form-input"
                >
                  <option value="">Inherit Category / Outlet Default</option>
                  <option value="0">0% (Exempt / Nil)</option>
                  <option value="500">5% GST</option>
                  <option value="1200">12% GST</option>
                  <option value="1800">18% GST</option>
                  <option value="2800">28% GST</option>
                </select>
              </div>

              <div>
                <label className="form-label" htmlFor="dish-default-serve-timing">
                  KDS Default Serve Timing
                </label>
                <select
                  id="dish-default-serve-timing"
                  value={itemDefaultServeTiming}
                  onChange={(e) =>
                    setItemDefaultServeTiming(
                      e.target.value === 'SERVE_LATER' ? 'SERVE_LATER' : 'IMMEDIATE',
                    )
                  }
                  className="form-input"
                >
                  <option value="IMMEDIATE">🔥 Immediate — Fire with Course / Coolers Now</option>
                  <option value="SERVE_LATER">🍨 Serve Later — Hold Until Mains Finish</option>
                </select>
              </div>

              {(kitchenStations.length > 0 || itemStationId) && (
                <div>
                  <label className="form-label" htmlFor="dish-kitchen-station">
                    Kitchen Station Routing (KDS)
                  </label>
                  <select
                    id="dish-kitchen-station"
                    value={itemStationId}
                    onChange={(e) => setItemStationId(e.target.value)}
                    className="form-input"
                  >
                    <option value="">Unassigned (General Kitchen / All Screens)</option>
                    {kitchenStations
                      .filter((st) => st.isActive || st.id === itemStationId)
                      .map((st) => (
                        <option key={st.id} value={st.id}>
                          {st.name} ({st.code})
                        </option>
                      ))}
                  </select>
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.84rem', color: '#cbd5e1', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={itemIsAvailable}
                    onChange={(e) => setItemIsAvailable(e.target.checked)}
                  />
                  Item Currently Available (uncheck to mark Out of Stock)
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.84rem', fontWeight: 700, color: '#fbbf24', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={itemIsCombo}
                    onChange={(e) => setItemIsCombo(e.target.checked)}
                  />
                  Composed Combo Bundle
                </label>
              </div>

              {/* ========================================================
                  INLINE COMBO ITEMS BUILDER (WHEN COMBO CATEGORY OR CHECKED)
                  ======================================================== */}
              {(itemIsCombo || isComboCategoryName(categories.find((c) => c.id === itemCategoryId)?.name)) && (
                <div
                  style={{
                    marginTop: '8px',
                    padding: '14px',
                    borderRadius: '10px',
                    background: 'rgba(245, 158, 11, 0.06)',
                    border: '1.5px solid rgba(245, 158, 11, 0.3)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                    <div>
                      <h4 style={{ fontSize: '0.96rem', fontWeight: 800, color: '#fbbf24' }}>
                        🍱 Combo Items Builder
                      </h4>
                      <p style={{ color: 'var(--text-secondary)', fontSize: '0.76rem' }}>
                        Compose this combo from live dishes in Postgres. Size/remove/add-on rules preserve server combo pricing math.
                      </p>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <label style={{ fontSize: '0.75rem', color: '#cbd5e1', fontWeight: 700 }}>
                        Bundle Discount %
                      </label>
                      <input
                        type="number"
                        min="0"
                        max="90"
                        step="1"
                        value={itemComboDiscountPct}
                        onChange={(e) => setItemComboDiscountPct(e.target.value)}
                        className="form-input"
                        style={{ width: '68px', padding: '4px 8px', fontSize: '0.8rem' }}
                      />
                    </div>
                  </div>

                  {draftComboComponents.length === 0 ? (
                    <div style={{ padding: '10px', textAlign: 'center', color: '#94a3b8', fontSize: '0.8rem', background: '#0f172a', borderRadius: '8px', marginBottom: '10px' }}>
                      No dishes linked to this combo yet. Pick existing dishes below.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '10px' }}>
                      {draftComboComponents.map((comp, idx) => {
                        const dish = items.find((i) => i.id === comp.component_item_id);
                        return (
                          <div
                            key={comp.component_item_id}
                            style={{
                              background: '#0f172a',
                              border: '1px solid var(--border-light)',
                              borderRadius: '8px',
                              padding: '8px 10px',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '6px',
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ fontWeight: 800, color: '#f8fafc', fontSize: '0.84rem' }}>
                                  {dish ? dish.name : comp.component_item_id.slice(0, 8)}
                                </span>
                                {dish && (
                                  <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                                    {dish.veg_type} · {formatPaise(dish.price_paise)}
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  setDraftComboComponents((prev) =>
                                    prev.filter((_, i) => i !== idx),
                                  )
                                }
                                style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer', fontSize: '0.82rem' }}
                                title="Remove component"
                              >
                                ✕
                              </button>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', fontSize: '0.76rem', color: '#cbd5e1' }}>
                              <label style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                Default Qty
                                <input
                                  type="number"
                                  min="1"
                                  max="20"
                                  value={comp.default_quantity}
                                  onChange={(e) => {
                                    const nextQty = Math.max(1, Number.parseInt(e.target.value || '1', 10) || 1);
                                    setDraftComboComponents((prev) =>
                                      prev.map((row, i) => (i === idx ? { ...row, default_quantity: nextQty } : row)),
                                    );
                                  }}
                                  className="form-input"
                                  style={{ width: '56px', padding: '2px 6px', fontSize: '0.76rem' }}
                                />
                              </label>

                              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  checked={comp.is_removable}
                                  onChange={(e) =>
                                    setDraftComboComponents((prev) =>
                                      prev.map((row, i) => (i === idx ? { ...row, is_removable: e.target.checked } : row)),
                                    )
                                  }
                                />
                                Removable
                              </label>

                              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  checked={comp.allow_extra_quantity}
                                  onChange={(e) =>
                                    setDraftComboComponents((prev) =>
                                      prev.map((row, i) => (i === idx ? { ...row, allow_extra_quantity: e.target.checked } : row)),
                                    )
                                  }
                                />
                                Allow Extra Qty
                              </label>

                              <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  checked={comp.allow_size_change}
                                  onChange={(e) =>
                                    setDraftComboComponents((prev) =>
                                      prev.map((row, i) => (i === idx ? { ...row, allow_size_change: e.target.checked } : row)),
                                    )
                                  }
                                />
                                Allow Size Change
                              </label>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {draftComboComponents.length > 0 && (() => {
                    const priced = draftComboComponents.map((comp) => ({
                      default_quantity: comp.default_quantity,
                      price_paise: items.find((i) => i.id === comp.component_item_id)?.price_paise ?? 0,
                    }));
                    const pctNum = Number.parseFloat(itemComboDiscountPct || '10');
                    const summary = computeComboDiscountedTotalPaise(
                      priced,
                      Math.round((Number.isFinite(pctNum) ? pctNum : 10) * 100),
                    );
                    return (
                      <div style={{ fontSize: '0.76rem', color: '#cbd5e1', marginBottom: '10px', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                        <span>Constituent Sum: {formatPaise(summary.constituentSumPaise)}</span>
                        <span style={{ color: '#10b981', fontWeight: 700 }}>
                          Suggested Bundle ({Math.round(Number.isFinite(pctNum) ? pctNum : 10)}% off): {formatPaise(summary.suggestedBundlePaise)}
                        </span>
                      </div>
                    );
                  })()}

                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <select
                      value={selectedComboComponentItemId}
                      onChange={(e) => setSelectedComboComponentItemId(e.target.value)}
                      className="form-input"
                      style={{ flex: 1, fontSize: '0.8rem' }}
                    >
                      <option value="">-- Add Dish to Combo --</option>
                      {items
                        .filter(
                          (it) =>
                            it.id !== editingItem?.id &&
                            !it.is_combo &&
                            !it.isCombo &&
                            !draftComboComponents.some((c) => c.component_item_id === it.id),
                        )
                        .map((it) => (
                          <option key={it.id} value={it.id}>
                            {it.name} ({it.veg_type}, {formatPaise(it.price_paise)})
                          </option>
                        ))}
                    </select>
                    <input
                      type="number"
                      min="1"
                      max="20"
                      value={selectedComboComponentQty}
                      onChange={(e) => setSelectedComboComponentQty(e.target.value)}
                      className="form-input"
                      style={{ width: '58px', fontSize: '0.8rem' }}
                      title="Default quantity"
                    />
                    <button
                      type="button"
                      disabled={!selectedComboComponentItemId}
                      onClick={handleAddComboComponent}
                      className="btn-secondary"
                      style={{ padding: '7px 12px', fontSize: '0.8rem', whiteSpace: 'nowrap' }}
                    >
                      + Add Item
                    </button>
                  </div>
                </div>
              )}

              {/* ========================================================
                  INLINE CUSTOMIZATIONS & TASTE PROFILE LINKS SECTION
                  ======================================================== */}
              <div
                style={{
                  marginTop: '8px',
                  padding: '16px',
                  borderRadius: '10px',
                  background: 'rgba(6, 182, 212, 0.04)',
                  border: '1.5px solid rgba(6, 182, 212, 0.25)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
                  <div>
                    <h4 style={{ fontSize: '0.98rem', fontWeight: 800, color: 'var(--accent-cyan)' }}>
                      ✨ Inline Customizations &amp; Profile Links
                    </h4>
                    <p style={{ color: 'var(--text-secondary)', fontSize: '0.78rem' }}>
                      Create, edit, price, and link dish customization groups &amp; options directly to Saved Customer Taste Profiles.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowInlineNewGroupForm((v) => !v)}
                    className="btn-secondary"
                    style={{ padding: '5px 10px', fontSize: '0.78rem' }}
                  >
                    {showInlineNewGroupForm ? 'Cancel New Group' : '+ New Group'}
                  </button>
                </div>

                {/* Inline New Group Creator */}
                {showInlineNewGroupForm && (
                  <div
                    style={{
                      background: '#0f172a',
                      border: '1px solid rgba(6, 182, 212, 0.45)',
                      borderRadius: '8px',
                      padding: '12px',
                      marginBottom: '12px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                    }}
                  >
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                      <div>
                        <label className="form-label" style={{ fontSize: '0.74rem' }}>Group Name *</label>
                        <input
                          type="text"
                          value={inlineGroupName}
                          onChange={(e) => setInlineGroupName(e.target.value)}
                          placeholder="e.g. Spice Level, Oil Level"
                          className="form-input"
                          style={{ padding: '6px 8px', fontSize: '0.8rem' }}
                        />
                      </div>
                      <div>
                        <label className="form-label" style={{ fontSize: '0.74rem' }}>Link to Customer Profile Preference</label>
                        <select
                          value={inlineGroupPreferenceKey}
                          onChange={(e) => setInlineGroupPreferenceKey(e.target.value)}
                          className="form-input"
                          style={{ padding: '6px 8px', fontSize: '0.8rem' }}
                        >
                          <option value="">None (Custom / Dish-Specific)</option>
                          {PREFERENCE_TAXONOMY.map((pref) => (
                            <option key={pref.key} value={pref.key}>{pref.label}</option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 0.8fr 0.8fr 1fr', gap: '8px', alignItems: 'end' }}>
                      <div>
                        <label className="form-label" style={{ fontSize: '0.74rem' }}>Selection Mode</label>
                        <select
                          value={inlineGroupSelectionType}
                          onChange={(e) => setInlineGroupSelectionType(e.target.value as 'SINGLE' | 'MULTI')}
                          className="form-input"
                          style={{ padding: '6px 8px', fontSize: '0.8rem' }}
                        >
                          <option value="SINGLE">Single Select</option>
                          <option value="MULTI">Multi Select</option>
                        </select>
                      </div>
                      <div>
                        <label className="form-label" style={{ fontSize: '0.74rem' }}>Min</label>
                        <input
                          type="number"
                          min="0"
                          value={inlineGroupMinSelect}
                          onChange={(e) => setInlineGroupMinSelect(e.target.value)}
                          className="form-input"
                          style={{ padding: '6px 8px', fontSize: '0.8rem' }}
                        />
                      </div>
                      <div>
                        <label className="form-label" style={{ fontSize: '0.74rem' }}>Max</label>
                        <input
                          type="number"
                          min="1"
                          disabled={inlineGroupSelectionType === 'SINGLE'}
                          value={inlineGroupSelectionType === 'SINGLE' ? '1' : inlineGroupMaxSelect}
                          onChange={(e) => setInlineGroupMaxSelect(e.target.value)}
                          className="form-input"
                          style={{ padding: '6px 8px', fontSize: '0.8rem' }}
                        />
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem', color: '#cbd5e1', cursor: 'pointer', paddingBottom: '6px' }}>
                        <input
                          type="checkbox"
                          checked={inlineGroupIsRequired}
                          onChange={(e) => setInlineGroupIsRequired(e.target.checked)}
                        />
                        Required
                      </label>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                      <button
                        type="button"
                        disabled={inlineGroupSaving}
                        onClick={handleCreateInlineGroup}
                        className="btn-primary"
                        style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                      >
                        {inlineGroupSaving ? 'Creating...' : '+ Create & Attach Group'}
                      </button>
                    </div>
                  </div>
                )}

                {/* Existing/Attached Groups List */}
                {(() => {
                  const activeGroups: ApiModifierGroup[] = editingItem
                    ? (editingItem.modifier_groups || [])
                    : allModifierGroups.filter((g) => draftAttachedGroupIds.includes(g.id));

                  if (activeGroups.length === 0 && draftNewGroups.length === 0) {
                    return (
                      <div style={{ padding: '12px', textAlign: 'center', color: '#64748b', fontSize: '0.82rem', background: '#0f172a', borderRadius: '8px', marginBottom: '12px' }}>
                        No customization groups attached to this dish yet.
                      </div>
                    );
                  }

                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '14px' }}>
                      {activeGroups.map((group) => {
                        const optInput = newOptionData[group.id] || { name: '', priceRupees: '0', preferenceValue: '' };
                        const groupPrefKey = group.preference_key ?? group.preferenceKey ?? '';
                        const canonicalValues = getPreferenceValuesForKey(groupPrefKey);
                        const groupOptions = group.options || group.modifiers || [];

                        return (
                          <div
                            key={group.id}
                            style={{
                              background: '#0f172a',
                              border: '1px solid var(--border-light)',
                              borderRadius: '8px',
                              padding: '12px',
                            }}
                          >
                            {/* Inline Group Metadata Editor */}
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' }}>
                              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                  <input
                                    type="text"
                                    defaultValue={group.name}
                                    onBlur={(e) => {
                                      const val = e.target.value.trim();
                                      if (val && val !== group.name) {
                                        void handleUpdateGroupInline(group.id, { name: val });
                                      }
                                    }}
                                    className="form-input"
                                    style={{ fontWeight: 800, fontSize: '0.86rem', padding: '4px 8px', width: '180px' }}
                                  />
                                  <select
                                    value={group.selection_type === 'SINGLE' ? 'SINGLE' : 'MULTI'}
                                    onChange={(e) =>
                                      handleUpdateGroupInline(group.id, {
                                        selection_type: e.target.value as 'SINGLE' | 'MULTI',
                                        ...(e.target.value === 'SINGLE' ? { max_select: 1 } : {}),
                                      })
                                    }
                                    className="form-input"
                                    style={{ width: '110px', padding: '4px 6px', fontSize: '0.75rem' }}
                                  >
                                    <option value="SINGLE">Single</option>
                                    <option value="MULTI">Multi</option>
                                  </select>
                                  <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.74rem', color: '#cbd5e1', cursor: 'pointer' }}>
                                    <input
                                      type="checkbox"
                                      checked={Boolean(group.is_required)}
                                      onChange={(e) => handleUpdateGroupInline(group.id, { is_required: e.target.checked })}
                                    />
                                    Req
                                  </label>
                                  <label style={{ display: 'flex', alignItems: 'center', gap: '3px', fontSize: '0.72rem', color: '#94a3b8' }}>
                                    Min
                                    <input
                                      type="number"
                                      min="0"
                                      defaultValue={group.min_select ?? 0}
                                      onBlur={(e) => {
                                        const min = Math.max(0, Number.parseInt(e.target.value || '0', 10) || 0);
                                        if (min !== group.min_select) {
                                          void handleUpdateGroupInline(group.id, { min_select: min });
                                        }
                                      }}
                                      className="form-input"
                                      style={{ width: '48px', padding: '2px 4px', fontSize: '0.72rem' }}
                                    />
                                  </label>
                                  <label style={{ display: 'flex', alignItems: 'center', gap: '3px', fontSize: '0.72rem', color: '#94a3b8' }}>
                                    Max
                                    <input
                                      type="number"
                                      min="1"
                                      defaultValue={group.max_select ?? 1}
                                      disabled={group.selection_type === 'SINGLE'}
                                      onBlur={(e) => {
                                        const max = Math.max(1, Number.parseInt(e.target.value || '1', 10) || 1);
                                        if (max !== group.max_select) {
                                          void handleUpdateGroupInline(group.id, { max_select: max });
                                        }
                                      }}
                                      className="form-input"
                                      style={{ width: '48px', padding: '2px 4px', fontSize: '0.72rem' }}
                                    />
                                  </label>
                                </div>

                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                  <span style={{ fontSize: '0.72rem', color: '#94a3b8', fontWeight: 700 }}>
                                    Profile Preference Link:
                                  </span>
                                  <select
                                    value={groupPrefKey}
                                    onChange={(e) =>
                                      handleUpdateGroupInline(group.id, {
                                        preference_key: e.target.value || null,
                                      })
                                    }
                                    className="form-input"
                                    style={{ width: '220px', padding: '3px 6px', fontSize: '0.75rem' }}
                                  >
                                    <option value="">None</option>
                                    {PREFERENCE_TAXONOMY.map((pref) => (
                                      <option key={pref.key} value={pref.key}>
                                        {pref.label}
                                      </option>
                                    ))}
                                  </select>
                                  {groupPrefKey && (
                                    <span style={{ fontSize: '0.7rem', color: '#38bdf8', fontWeight: 700 }}>
                                      Auto-fills {getPreferenceLabel(groupPrefKey)}
                                    </span>
                                  )}
                                </div>
                              </div>

                              <div style={{ display: 'flex', gap: '6px' }}>
                                <button
                                  type="button"
                                  onClick={() => handleDetachGroupFromDish(editingItem?.id || null, group.id)}
                                  style={{ background: 'none', border: 'none', color: '#fbbf24', fontSize: '0.74rem', cursor: 'pointer' }}
                                >
                                  Detach
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteGroupInline(group)}
                                  style={{ background: 'none', border: 'none', color: '#f87171', fontSize: '0.74rem', cursor: 'pointer' }}
                                  title="Delete group globally"
                                >
                                  🗑️
                                </button>
                              </div>
                            </div>

                            {/* Options List (Name, Editable Price ₹, Default, Available, Preference Value, Delete) */}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '8px' }}>
                              {groupOptions.map((opt) => {
                                const optPrefVal = opt.preference_value ?? opt.preferenceValue ?? '';
                                return (
                                  <div
                                    key={opt.id}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      padding: '6px 8px',
                                      background: 'rgba(255, 255, 255, 0.03)',
                                      border: '1px solid rgba(148, 163, 184, 0.15)',
                                      borderRadius: '6px',
                                      fontSize: '0.76rem',
                                      gap: '8px',
                                      flexWrap: 'wrap',
                                    }}
                                  >
                                    <input
                                      type="text"
                                      defaultValue={opt.name}
                                      onBlur={(e) => {
                                        const nextName = e.target.value.trim();
                                        if (nextName && nextName !== opt.name) {
                                          void handleUpdateOption(opt.id, { name: nextName });
                                        }
                                      }}
                                      className="form-input"
                                      style={{ flex: 1, minWidth: '120px', padding: '3px 6px', fontSize: '0.76rem' }}
                                    />

                                    <div style={{ display: 'flex', alignItems: 'center', gap: '3px' }}>
                                      <span style={{ color: '#94a3b8' }}>₹</span>
                                      <input
                                        type="number"
                                        min="0"
                                        step="1"
                                        defaultValue={paiseToRupeesInput(opt.price_paise)}
                                        onBlur={(e) => {
                                          const newPaise = rupeesInputToPaise(e.target.value);
                                          if (newPaise !== opt.price_paise) {
                                            void handleUpdateOption(opt.id, { price_paise: newPaise });
                                          }
                                        }}
                                        className="form-input"
                                        style={{ width: '64px', padding: '3px 6px', fontSize: '0.76rem' }}
                                      />
                                    </div>

                                    {groupPrefKey && (
                                      <select
                                        value={optPrefVal}
                                        onChange={(e) =>
                                          handleUpdateOption(opt.id, {
                                            preference_value: e.target.value || null,
                                          })
                                        }
                                        className="form-input"
                                        style={{ width: '140px', padding: '3px 6px', fontSize: '0.74rem' }}
                                        title={`Canonical ${getPreferenceLabel(groupPrefKey)} value`}
                                      >
                                        <option value="">Value: None</option>
                                        {canonicalValues.map((cv) => (
                                          <option key={cv.value} value={cv.value}>
                                            {cv.label}
                                          </option>
                                        ))}
                                      </select>
                                    )}

                                    <label style={{ display: 'flex', alignItems: 'center', gap: '4px', color: '#cbd5e1', cursor: 'pointer' }}>
                                      <input
                                        type="checkbox"
                                        checked={Boolean(opt.is_default)}
                                        onChange={(e) => handleUpdateOption(opt.id, { is_default: e.target.checked })}
                                      />
                                      Default
                                    </label>

                                    <label style={{ display: 'flex', alignItems: 'center', gap: '4px', color: '#cbd5e1', cursor: 'pointer' }}>
                                      <input
                                        type="checkbox"
                                        checked={opt.is_available !== false}
                                        onChange={(e) => handleUpdateOption(opt.id, { is_available: e.target.checked })}
                                      />
                                      Avail
                                    </label>

                                    <button
                                      type="button"
                                      onClick={() => handleDeleteOption(opt.id)}
                                      style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer' }}
                                      title="Delete option"
                                    >
                                      ✕
                                    </button>
                                  </div>
                                );
                              })}
                            </div>

                            {/* Add Option Row */}
                            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                              <input
                                type="text"
                                placeholder="New option name"
                                value={optInput.name}
                                onChange={(e) =>
                                  setNewOptionData((prev) => ({
                                    ...prev,
                                    [group.id]: { ...optInput, name: e.target.value },
                                  }))
                                }
                                className="form-input"
                                style={{ flex: 1, minWidth: '130px', padding: '4px 8px', fontSize: '0.76rem' }}
                              />
                              <input
                                type="number"
                                placeholder="₹ Extra"
                                min="0"
                                step="1"
                                value={optInput.priceRupees}
                                onChange={(e) =>
                                  setNewOptionData((prev) => ({
                                    ...prev,
                                    [group.id]: { ...optInput, priceRupees: e.target.value },
                                  }))
                                }
                                className="form-input"
                                style={{ width: '70px', padding: '4px 8px', fontSize: '0.76rem' }}
                              />
                              {groupPrefKey && (
                                <select
                                  value={optInput.preferenceValue}
                                  onChange={(e) =>
                                    setNewOptionData((prev) => ({
                                      ...prev,
                                      [group.id]: { ...optInput, preferenceValue: e.target.value },
                                    }))
                                  }
                                  className="form-input"
                                  style={{ width: '130px', padding: '4px 6px', fontSize: '0.74rem' }}
                                >
                                  <option value="">Value: None</option>
                                  {canonicalValues.map((cv) => (
                                    <option key={cv.value} value={cv.value}>
                                      {cv.label}
                                    </option>
                                  ))}
                                </select>
                              )}
                              <button
                                type="button"
                                onClick={() => handleCreateOption(group.id)}
                                className="btn-secondary"
                                style={{ padding: '4px 8px', fontSize: '0.76rem' }}
                              >
                                + Add Option
                              </button>
                            </div>
                          </div>
                        );
                      })}

                      {/* Queued Draft Groups (for Brand-New Dish Creation) */}
                      {!editingItem &&
                        draftNewGroups.map((dg) => {
                          const dInput = draftOptionInputs[dg.tempId] || { name: '', priceRupees: '0', preferenceValue: '' };
                          const canonicalValues = getPreferenceValuesForKey(dg.preference_key);
                          return (
                            <div
                              key={dg.tempId}
                              style={{
                                background: '#0f172a',
                                border: '1px dashed rgba(56, 189, 248, 0.4)',
                                borderRadius: '8px',
                                padding: '12px',
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                  <span style={{ fontWeight: 800, color: '#38bdf8', fontSize: '0.86rem' }}>{dg.name}</span>
                                  <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>({dg.selection_type})</span>
                                  {dg.preference_key && (
                                    <span style={{ fontSize: '0.72rem', color: '#10b981' }}>
                                      Linked: {getPreferenceLabel(dg.preference_key)}
                                    </span>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  onClick={() => setDraftNewGroups((prev) => prev.filter((g) => g.tempId !== dg.tempId))}
                                  style={{ background: 'none', border: 'none', color: '#f87171', fontSize: '0.74rem', cursor: 'pointer' }}
                                >
                                  Remove
                                </button>
                              </div>

                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '8px' }}>
                                {dg.options.map((opt) => (
                                  <div
                                    key={opt.tempId}
                                    style={{
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      alignItems: 'center',
                                      padding: '4px 8px',
                                      background: 'rgba(255,255,255,0.03)',
                                      borderRadius: '4px',
                                      fontSize: '0.75rem',
                                      gap: '8px',
                                    }}
                                  >
                                    <span style={{ color: '#f8fafc' }}>
                                      {opt.name}
                                      {opt.preference_value && ` · ${getPreferenceValueLabel(dg.preference_key, opt.preference_value)}`}
                                    </span>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                      <span style={{ color: '#10b981' }}>
                                        {opt.price_paise > 0 ? `+${formatPaise(opt.price_paise)}` : 'Free'}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setDraftNewGroups((prev) =>
                                            prev.map((g) =>
                                              g.tempId === dg.tempId
                                                ? { ...g, options: g.options.filter((o) => o.tempId !== opt.tempId) }
                                                : g,
                                            ),
                                          )
                                        }
                                        style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer' }}
                                      >
                                        ✕
                                      </button>
                                    </div>
                                  </div>
                                ))}
                              </div>

                              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                                <input
                                  type="text"
                                  placeholder="Option name"
                                  value={dInput.name}
                                  onChange={(e) =>
                                    setDraftOptionInputs((prev) => ({
                                      ...prev,
                                      [dg.tempId]: { ...dInput, name: e.target.value },
                                    }))
                                  }
                                  className="form-input"
                                  style={{ flex: 1, padding: '4px 8px', fontSize: '0.76rem' }}
                                />
                                <input
                                  type="number"
                                  min="0"
                                  placeholder="₹"
                                  value={dInput.priceRupees}
                                  onChange={(e) =>
                                    setDraftOptionInputs((prev) => ({
                                      ...prev,
                                      [dg.tempId]: { ...dInput, priceRupees: e.target.value },
                                    }))
                                  }
                                  className="form-input"
                                  style={{ width: '68px', padding: '4px 8px', fontSize: '0.76rem' }}
                                />
                                {dg.preference_key && (
                                  <select
                                    value={dInput.preferenceValue}
                                    onChange={(e) =>
                                      setDraftOptionInputs((prev) => ({
                                        ...prev,
                                        [dg.tempId]: { ...dInput, preferenceValue: e.target.value },
                                      }))
                                    }
                                    className="form-input"
                                    style={{ width: '130px', padding: '4px 6px', fontSize: '0.74rem' }}
                                  >
                                    <option value="">Value: None</option>
                                    {canonicalValues.map((cv) => (
                                      <option key={cv.value} value={cv.value}>{cv.label}</option>
                                    ))}
                                  </select>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleAddDraftGroupOption(dg.tempId)}
                                  className="btn-secondary"
                                  style={{ padding: '4px 8px', fontSize: '0.76rem' }}
                                >
                                  + Add Option
                                </button>
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  );
                })()}

                {/* Attach Existing Group Dropdown */}
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  <select
                    value={selectedGroupToAttach}
                    onChange={(e) => setSelectedGroupToAttach(e.target.value)}
                    className="form-input"
                    style={{ flex: 1, fontSize: '0.82rem' }}
                  >
                    <option value="">-- Attach Existing Customization Group --</option>
                    {allModifierGroups
                      .filter((g) =>
                        editingItem
                          ? !(editingItem.modifier_groups || []).some((att) => att.id === g.id)
                          : !draftAttachedGroupIds.includes(g.id),
                      )
                      .map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name} ({g.selection_type}, {g.options?.length || g.modifiers?.length || 0} options{g.preference_key ? ` · ${getPreferenceLabel(g.preference_key)}` : ''})
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    disabled={!selectedGroupToAttach}
                    onClick={() => handleAttachGroupToDish(editingItem?.id || null, selectedGroupToAttach)}
                    className="btn-primary"
                    style={{ padding: '8px 12px', fontSize: '0.82rem', whiteSpace: 'nowrap' }}
                  >
                    + Attach
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '10px', marginTop: '6px' }}>
                <button
                  type="submit"
                  disabled={saving}
                  className="btn-primary"
                  style={{ flex: 1, opacity: saving ? 0.7 : 1 }}
                >
                  {saving ? 'Saving...' : '💾 Save Dish, Customizations & Photo'}
                </button>
                <button type="button" onClick={() => setShowItemModal(false)} className="btn-secondary">
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================
          CATEGORY MODAL
          ======================================================== */}
      {showCategoryModal && (
        <div className="modal-overlay" onClick={() => setShowCategoryModal(false)}>
          <div
            className="modal-content"
            style={{ maxWidth: '420px', background: '#0f172a', border: '1px solid var(--accent-cyan)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{ fontSize: '1.15rem', fontWeight: 900, marginBottom: '12px' }}>
              {editingCategory ? 'Rename Category' : 'Add Menu Category'}
            </h3>
            {catError && (
              <div style={{ color: '#f87171', fontSize: '0.82rem', marginBottom: '10px' }}>⚠️ {catError}</div>
            )}
            <form onSubmit={handleSaveCategory} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div>
                <label className="form-label">Category Name *</label>
                <input
                  type="text"
                  required
                  value={catName}
                  onChange={(e) => setCatName(e.target.value)}
                  placeholder="e.g. Signature Starters"
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Sort Order</label>
                <input
                  type="number"
                  min="0"
                  value={catSortOrder}
                  onChange={(e) => setCatSortOrder(e.target.value)}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Category GST Rate Override (Optional)</label>
                <select
                  value={catGstRateBps}
                  onChange={(e) => setCatGstRateBps(e.target.value)}
                  className="form-input"
                >
                  <option value="">Inherit Outlet Default</option>
                  <option value="0">0% (Exempt / Nil)</option>
                  <option value="500">5% GST</option>
                  <option value="1200">12% GST</option>
                  <option value="1800">18% GST</option>
                  <option value="2800">28% GST</option>
                </select>
              </div>
              <div style={{ display: 'flex', gap: '10px', marginTop: '6px' }}>
                <button type="submit" className="btn-primary" style={{ flex: 1 }}>
                  💾 Save Category
                </button>
                <button type="button" onClick={() => setShowCategoryModal(false)} className="btn-secondary">
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
