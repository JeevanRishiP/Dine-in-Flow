'use client';

import React, { useState, useEffect } from 'react';
import type {
  MenuItem,
  ModifierOption,
  ModifierGroup,
  CartLineItem,
  DinerProfile,
  ComboCartComponentSelection,
} from '../../types';
import { useOrderStore } from '../../store/useOrderStore';
import { loadCustomerAuth } from '../../app/lib/guest-session.ts';
import { FALLBACK_DISH_IMG } from '../menu/SquareItemCard';
import { resolveDishImageUrl } from '../menu/menu-image.utils';
import {
  MUTUALLY_EXCLUSIVE_CHIP_CLUSTERS,
  toggleChipInNotes,
  resolveItemModifierGroups,
  isPortionApplicable,
  getPortionPricing,
  getNotePlaceholder,
  applyProfileToContext,
  resolveAutoSelectedModifiers,
  initializeComboSelections,
  computeComboBoxTotalPricePaise,
  scaleComboSelectionsForQuantity,
  findMatchingCartLineForItem,
  hydrateComboSelectionsFromCartLine,
  bucketSplitPlateConfigs,
  deriveCartLineSpiceLevel,
} from './customizer-utils';
import { ComboCustomizerBox } from './ComboCustomizerBox';

export {
  MUTUALLY_EXCLUSIVE_CHIP_CLUSTERS,
  toggleChipInNotes,
  resolveItemModifierGroups,
  isPortionApplicable,
  getPortionPricing,
  getNotePlaceholder,
  applyProfileToContext,
};

// ============================================================================
// Types
// ============================================================================

export interface PlateConfig {
  plateIndex: number;
  customName?: string;
  portion?: 'FULL' | 'HALF';
  spice: 'MILD' | 'MEDIUM' | 'HOT' | 'NONE';
  notes: string;
  modifiers: ModifierOption[];
  serveTiming?: 'IMMEDIATE' | 'SERVE_LATER';
}

export interface ItemCustomizerModalProps {
  item?: MenuItem | null;
  isOpen?: boolean;
  onClose?: () => void;
  showToast?: (message: string) => void;
  onFlyToCart?: (e: React.MouseEvent, imgUrl: string) => void;
  isWishlisted?: boolean;
  onToggleWishlist?: (e: React.MouseEvent) => void;
  dinerProfiles?: DinerProfile[];
  onOpenPlateNaming?: (plateIndex: number, currentName: string) => void;
  editingCartLineId?: string | null;
  initialFocusedComponentId?: string | null;
}

// ============================================================================
// Component Implementation
// ============================================================================

export function ItemCustomizerModal({
  item: propItem,
  isOpen: propIsOpen,
  onClose,
  showToast,
  onFlyToCart,
  isWishlisted: propIsWishlisted,
  onToggleWishlist,
  dinerProfiles,
  onOpenPlateNaming,
  editingCartLineId,
  initialFocusedComponentId,
}: ItemCustomizerModalProps) {
  const storeCustomizingItem = useOrderStore((s) => s.customizingItem);
  const setStoreCustomizingItem = useOrderStore((s) => s.setCustomizingItem);
  const item = propItem !== undefined ? propItem : storeCustomizingItem;
  const isOpen = propIsOpen !== undefined ? propIsOpen : Boolean(item);

  const handleClose = () => {
    if (onClose) {
      onClose();
    } else {
      setStoreCustomizingItem(null);
    }
  };

  const addCartLine = useOrderStore((s) => s.addCartLine);
  const updateCartLine = useOrderStore((s) => s.updateCartLine);
  const storeWishlist = useOrderStore((s) => s.wishlist);
  const toggleStoreWishlist = useOrderStore((s) => s.toggleWishlist);

  const activeProfileId = useOrderStore((s) => s.activeProfileId);
  const activeProfileName = useOrderStore((s) => s.activeProfileName);
  const activeProfileDefaults = useOrderStore((s) => s.activeProfileDefaults);
  const profileDefaultsLoading = useOrderStore((s) => s.profileDefaultsLoading);
  const selectActiveProfile = useOrderStore((s) => s.selectActiveProfile);

  // Strict Opt-In: only logged-in customer with an explicit selected saved profile can use/save preferences
  const isLoggedInCustomer = Boolean(loadCustomerAuth()?.accessToken);
  const canUseSavedProfile = isLoggedInCustomer && Boolean(activeProfileId && activeProfileName);

  // ── Internal Component State ──
  const [editingTargetLineId, setEditingTargetLineId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [portion, setPortion] = useState<'FULL' | 'HALF'>('FULL');
  const [spice, setSpice] = useState<'MILD' | 'MEDIUM' | 'HOT' | 'NONE'>('MEDIUM');
  const [notes, setNotes] = useState('');
  const [serveTiming, setServeTiming] = useState<'IMMEDIATE' | 'SERVE_LATER'>('IMMEDIATE');
  const [selectedModifiers, setSelectedModifiers] = useState<ModifierOption[]>([]);
  const [autoFillBadge, setAutoFillBadge] = useState<string | null>(null);
  const [savePrefsToProfile, setSavePrefsToProfile] = useState(false);

  // Composed Combo State
  const [comboSelections, setComboSelections] = useState<ComboCartComponentSelection[]>([]);

  // Per-Plate Split (non-combo items with quantity > 1)
  const [isPerPlateSplit, setIsPerPlateSplit] = useState(false);
  const [activePlateIndex, setActivePlateIndex] = useState(1);
  const [plateConfigs, setPlateConfigs] = useState<PlateConfig[]>([]);

  // Internal plate rename popover state
  const [showInternalRenameModal, setShowInternalRenameModal] = useState(false);
  const [renameInput, setRenameInput] = useState('');

  // Hydrate from existing matching cart line (when present) OR apply 2-Tier Saved Taste Profile Auto-Fill
  useEffect(() => {
    if (!item) return;
    setIsPerPlateSplit(false);
    setActivePlateIndex(1);
    setShowInternalRenameModal(false);

    const existingCartLine = findMatchingCartLineForItem(
      useOrderStore.getState().cartLines,
      item.id,
      editingCartLineId,
    );

    if (existingCartLine) {
      const existingQty = Math.max(1, existingCartLine.quantity);
      const existingPortion = existingCartLine.portion || 'FULL';
      const existingSpice = existingCartLine.spiceLevel || item.spiceLevel || 'MEDIUM';
      const existingMods = existingCartLine.selectedModifiers || [];
      const existingChefNotes =
        existingCartLine.chefNotes ??
        (existingCartLine.comboSelections
          ? ''
          : (existingCartLine.notes || '').replace(/\s*\[HALF\]/g, '').trim());

      setEditingTargetLineId(existingCartLine.cartLineId);
      setQuantity(existingQty);
      setPortion(existingPortion);
      setSpice(existingSpice);
      setSelectedModifiers(existingMods);
      setNotes(existingChefNotes);
      setServeTiming(existingCartLine.serveTiming ?? item.defaultServeTiming ?? 'IMMEDIATE');
      setSavePrefsToProfile(Boolean(existingCartLine.savePreferencesToProfile));
      setPlateConfigs([
        {
          plateIndex: 1,
          customName:
            existingCartLine.plateLabel ||
            (canUseSavedProfile && activeProfileName ? `${activeProfileName}'s Plate` : 'Plate 1'),
          portion: existingPortion,
          spice: existingSpice,
          notes: existingChefNotes,
          modifiers: [...existingMods],
          serveTiming: existingCartLine.serveTiming ?? item.defaultServeTiming ?? 'IMMEDIATE',
        },
      ]);

      if (item.isCombo || (item.comboComponents && item.comboComponents.length > 0)) {
        const hydrated = hydrateComboSelectionsFromCartLine(item, existingCartLine);
        setComboSelections(hydrated);
      } else {
        setComboSelections([]);
      }
      setAutoFillBadge(`✎ Synced with your cart (${existingQty}× in cart)`);
      return;
    }

    setEditingTargetLineId(null);
    setQuantity(1);
    setPortion('FULL');
    const initSpice = item.spiceLevel || 'MEDIUM';
    setSpice(initSpice);
    setServeTiming(item.defaultServeTiming ?? 'IMMEDIATE');
    setSavePrefsToProfile(canUseSavedProfile);

    const groups = resolveItemModifierGroups(item);
    const auto = resolveAutoSelectedModifiers({
      menuItemId: item.id,
      groups,
      activeProfileName: canUseSavedProfile ? activeProfileName : null,
      activeProfileDefaults: canUseSavedProfile ? activeProfileDefaults : null,
    });

    setSelectedModifiers(auto.modifiers);
    setNotes(auto.lastOrderNotes || '');
    setAutoFillBadge(auto.badgeText);

    setPlateConfigs([
      {
        plateIndex: 1,
        customName: canUseSavedProfile && activeProfileName ? `${activeProfileName}'s Plate` : 'Plate 1',
        portion: 'FULL',
        spice: initSpice,
        notes: auto.lastOrderNotes || '',
        modifiers: [...auto.modifiers],
        serveTiming: item.defaultServeTiming ?? 'IMMEDIATE',
      },
    ]);

    if (item.isCombo || (item.comboComponents && item.comboComponents.length > 0)) {
      const initializedCombo = initializeComboSelections({
        comboItem: item,
        activeProfileId: canUseSavedProfile ? activeProfileId : null,
        activeProfileName: canUseSavedProfile ? activeProfileName : null,
        activeProfileDefaults: canUseSavedProfile ? activeProfileDefaults : null,
      });
      setComboSelections(initializedCombo);
      const comboBadge =
        auto.tier === 'HISTORY'
          ? auto.badgeText
          : initializedCombo.flatMap((c) => c.plates).find((p) => p.autoFillBadge)?.autoFillBadge ??
            auto.badgeText;
      setAutoFillBadge(comboBadge);
    } else {
      setComboSelections([]);
    }
  }, [item, editingCartLineId, canUseSavedProfile, activeProfileId, activeProfileName, activeProfileDefaults]);

  if (!isOpen || !item) {
    return null;
  }

  // ── Computed Values for Current Item ──
  const isComboItem = Boolean(item.isCombo) || Boolean(item.comboComponents && item.comboComponents.length > 0);
  const { fullPaise, halfPaise, upgradeDiffPaise } = getPortionPricing(item);
  const hasPortions = !isComboItem && isPortionApplicable(item);
  const groups = resolveItemModifierGroups(item);
  const isMultiPlate = !isComboItem && isPerPlateSplit && quantity > 1;
  const canConfigureServeTiming =
    !isComboItem && (item.category === 'Desserts' || item.category === 'Beverages');

  const unavailableSelectedComboComponents = isComboItem
    ? (item.comboComponents || []).filter((comp) => {
        if (comp.menuItem.isAvailable !== false) return false;
        const sel = comboSelections.find((s) => s.componentItemId === comp.componentItemId);
        const qty = sel?.quantity ?? comp.defaultQuantity;
        return qty > 0;
      })
    : [];
  const hasBlockedUnavailableComboComponent = unavailableSelectedComboComponents.length > 0;

  const comboTopLevelModsPaise = selectedModifiers.reduce((acc, m) => acc + m.pricePaise, 0);
  const comboBreakdown = isComboItem
    ? computeComboBoxTotalPricePaise({
        baseComboPricePaise: item.pricePaise,
        comboDiscountBps: item.comboDiscountBps ?? 1000,
        components: item.comboComponents || [],
        selections: comboSelections,
        comboQuantity: quantity,
        comboModifiersPaise: comboTopLevelModsPaise,
      })
    : null;

  const currentTotalPricePaise = isComboItem && comboBreakdown
    ? comboBreakdown.totalPricePaise
    : isMultiPlate
    ? plateConfigs.reduce((sum, cfg) => {
        const bPrice = cfg.portion === 'HALF' ? halfPaise : fullPaise;
        const mSum = (cfg.modifiers || []).reduce((acc, m) => acc + m.pricePaise, 0);
        return sum + bPrice + mSum;
      }, 0)
    : ((portion === 'HALF' ? halfPaise : fullPaise) +
        selectedModifiers.reduce((acc, m) => acc + m.pricePaise, 0)) *
      quantity;

  const currentPlate = isMultiPlate
    ? plateConfigs.find((p) => p.plateIndex === activePlateIndex) || plateConfigs[0] || {
        plateIndex: 1,
        customName: 'Plate 1',
        portion: 'FULL',
        spice,
        notes: '',
        modifiers: [],
      }
    : null;

  const activePlateDisplayName = isMultiPlate
    ? (currentPlate?.customName || `Plate ${currentPlate?.plateIndex}`)
    : (plateConfigs[0]?.customName || 'Plate 1');

  const activePortion = isMultiPlate ? (currentPlate?.portion || 'FULL') : portion;
  const activeNote = currentPlate ? currentPlate.notes : notes;
  const activeModifiers = currentPlate ? (currentPlate.modifiers || []) : selectedModifiers;

  // ── Handlers ──
  const handleQuantityChange = (newQty: number) => {
    const q = Math.max(1, newQty);
    if (isComboItem && item.comboComponents && item.comboComponents.length > 0) {
      setComboSelections((prev) =>
        scaleComboSelectionsForQuantity({
          components: item.comboComponents || [],
          prevSelections: prev,
          prevComboQuantity: quantity,
          nextComboQuantity: q,
        }),
      );
    }
    setQuantity(q);
    if (isPerPlateSplit) {
      setPlateConfigs((prev) => {
        const updated = [...prev];
        while (updated.length < q) {
          updated.push({
            plateIndex: updated.length + 1,
            customName: `Plate ${updated.length + 1}`,
            portion,
            spice,
            notes: '',
            modifiers: [...selectedModifiers],
            serveTiming,
          });
        }
        return updated.slice(0, q);
      });
      setActivePlateIndex((curr) => Math.min(curr, q));
    }
  };

  const handleTogglePerPlateSplit = () => {
    const nextVal = !isPerPlateSplit;
    setIsPerPlateSplit(nextVal);
    setActivePlateIndex(1);
    if (nextVal) {
      const initialConfigs = Array.from({ length: quantity }, (_, i) => ({
        plateIndex: i + 1,
        customName: `Plate ${i + 1}`,
        portion,
        spice,
        notes: notes ? `${notes}` : '',
        modifiers: [...selectedModifiers],
        serveTiming,
      }));
      setPlateConfigs(initialConfigs);
    }
  };

  const activeServeTiming: 'IMMEDIATE' | 'SERVE_LATER' =
    isMultiPlate
      ? (currentPlate?.serveTiming ?? item.defaultServeTiming ?? 'IMMEDIATE')
      : serveTiming;

  const onSelectServeTiming = (timing: 'IMMEDIATE' | 'SERVE_LATER') => {
    if (isMultiPlate) {
      setPlateConfigs((prev) =>
        prev.map((p) =>
          p.plateIndex === (currentPlate?.plateIndex ?? activePlateIndex)
            ? { ...p, serveTiming: timing }
            : p,
        ),
      );
    } else {
      setServeTiming(timing);
    }
  };

  const onSelectPortion = (port: 'FULL' | 'HALF') => {
    if (isMultiPlate) {
      setPlateConfigs((prev) =>
        prev.map((p) => (p.plateIndex === (currentPlate?.plateIndex ?? activePlateIndex) ? { ...p, portion: port } : p)),
      );
    } else {
      setPortion(port);
    }
  };

  const onChangeNote = (val: string) => {
    if (isMultiPlate) {
      setPlateConfigs((prev) =>
        prev.map((p) => (p.plateIndex === (currentPlate?.plateIndex ?? activePlateIndex) ? { ...p, notes: val } : p)),
      );
    } else {
      setNotes(val);
    }
  };

  const onToggleModifier = (mod: ModifierOption, group: ModifierGroup) => {
    const isSingle = group.selectionType === 'SINGLE';

    if (isMultiPlate) {
      setPlateConfigs((prev) =>
        prev.map((p) => {
          if (p.plateIndex !== (currentPlate?.plateIndex ?? activePlateIndex)) return p;
          const currentMods = p.modifiers || [];
          const isAlreadySelected = currentMods.some((m) => m.id === mod.id);

          let nextMods: ModifierOption[];
          if (isSingle) {
            if (isAlreadySelected) {
              nextMods = group.isRequired ? currentMods : currentMods.filter((m) => m.id !== mod.id);
            } else {
              const withoutGroup = currentMods.filter((m) => !group.modifiers.some((gm) => gm.id === m.id));
              nextMods = [...withoutGroup, mod];
            }
          } else {
            if (isAlreadySelected) {
              nextMods = currentMods.filter((m) => m.id !== mod.id);
            } else {
              const groupCount = currentMods.filter((m) => group.modifiers.some((gm) => gm.id === m.id)).length;
              if (group.maxSelections && groupCount >= group.maxSelections) {
                showToast?.(`Max ${group.maxSelections} selection${group.maxSelections > 1 ? 's' : ''} allowed`);
                return p;
              }
              nextMods = [...currentMods, mod];
            }
          }
          return { ...p, modifiers: nextMods };
        }),
      );
    } else {
      setSelectedModifiers((prev) => {
        const isAlreadySelected = prev.some((m) => m.id === mod.id);

        if (isSingle) {
          if (isAlreadySelected) {
            return group.isRequired ? prev : prev.filter((m) => m.id !== mod.id);
          } else {
            const withoutGroup = prev.filter((m) => !group.modifiers.some((gm) => gm.id === m.id));
            return [...withoutGroup, mod];
          }
        } else {
          if (isAlreadySelected) {
            return prev.filter((m) => m.id !== mod.id);
          } else {
            const groupCount = prev.filter((m) => group.modifiers.some((gm) => gm.id === m.id)).length;
            if (group.maxSelections && groupCount >= group.maxSelections) {
              showToast?.(`Max ${group.maxSelections} selection${group.maxSelections > 1 ? 's' : ''} allowed`);
              return prev;
            }
            return [...prev, mod];
          }
        }
      });
    }
  };

  const saveToCart = (e: React.MouseEvent, forceAddNew = false) => {
    if (onFlyToCart) {
      onFlyToCart(e, item.imageUrl);
    }

    // Strict Opt-In Rule: only attach profile link & save flag when logged in and profile selected
    const attachedProfileId = canUseSavedProfile ? activeProfileId : undefined;
    const attachedProfileName = canUseSavedProfile ? activeProfileName : undefined;
    const shouldSaveToProfile = canUseSavedProfile ? savePrefsToProfile : false;

    const existingCartLine =
      !forceAddNew && editingTargetLineId
        ? useOrderStore.getState().cartLines.find((c) => c.cartLineId === editingTargetLineId)
        : undefined;

    if (isComboItem && comboBreakdown) {
      if (hasBlockedUnavailableComboComponent) {
        const names = unavailableSelectedComboComponents.map((c) => c.menuItem.name).join(', ');
        showToast?.(`Cannot add combo while out-of-stock item(s) are included: ${names}`);
        return;
      }
      const cleanedChefNote = notes.trim() || undefined;

      const newComboLine: CartLineItem = {
        cartLineId:
          existingCartLine?.cartLineId ||
          `combo-${item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        item,
        portion: 'FULL',
        plateLabel: attachedProfileName ? `${attachedProfileName}'s Combo` : existingCartLine?.plateLabel,
        quantity,
        spiceLevel: 'NONE',
        notes: cleanedChefNote,
        chefNotes: cleanedChefNote,
        selectedModifiers,
        comboSelections,
        computedUnitPricePaise: comboBreakdown.unitPricePaise,
        computedTotalPricePaise: comboBreakdown.totalPricePaise,
        ...(existingCartLine?.targetTableId ? { targetTableId: existingCartLine.targetTableId } : {}),
        ...(existingCartLine?.targetTableNumber ? { targetTableNumber: existingCartLine.targetTableNumber } : {}),
        dinerProfileId: attachedProfileId,
        dinerProfileName: attachedProfileName,
        savePreferencesToProfile: shouldSaveToProfile,
      };
      if (existingCartLine) {
        updateCartLine(existingCartLine.cartLineId, newComboLine);
        handleClose();
        showToast?.(`Updated ${item.name} in cart!`);
      } else {
        addCartLine(newComboLine);
        handleClose();
        showToast?.(`Added ${item.name} to cart!`);
      }
      return;
    }

    if (isMultiPlate) {
      const bucketed = bucketSplitPlateConfigs(
        plateConfigs.map((cfg) => ({
          ...cfg,
          serveTiming: cfg.serveTiming ?? item.defaultServeTiming ?? serveTiming,
          dinerProfileId: attachedProfileId ?? null,
        })),
      );
      bucketed.forEach(({ representative: cfg, count }, idx) => {
        const isHalf = cfg.portion === 'HALF';
        const basePaise = isHalf ? halfPaise : fullPaise;
        const customRaw = cfg.customName ? cfg.customName.trim() : '';
        const isDefaultPlateName = !customRaw || /^Plate\s+\d+$/i.test(customRaw);
        const plateName =
          count > 1
            ? isDefaultPlateName
              ? ''
              : customRaw
            : isDefaultPlateName
              ? `Plate ${cfg.plateIndex}`
              : customRaw;
        const resolvedTiming = canConfigureServeTiming
          ? (cfg.serveTiming ?? item.defaultServeTiming ?? 'IMMEDIATE')
          : undefined;
        const cleanCfgNote = (cfg.notes || '').trim() || undefined;
        const derivedPlateSpice = deriveCartLineSpiceLevel(groups, cfg.modifiers || []);
        const line: CartLineItem = {
          cartLineId:
            idx === 0 && existingCartLine
              ? existingCartLine.cartLineId
              : `${item.id}-plate-${cfg.plateIndex}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          item: { ...item, pricePaise: basePaise },
          portion: cfg.portion || 'FULL',
          plateLabel: plateName ? `${plateName}${isHalf ? ' (Half)' : ''}` : isHalf ? 'Half Portion' : undefined,
          quantity: count,
          spiceLevel: derivedPlateSpice,
          notes: cleanCfgNote,
          chefNotes: cleanCfgNote,
          selectedModifiers: cfg.modifiers,
          ...(resolvedTiming ? { serveTiming: resolvedTiming } : {}),
          dinerProfileId: attachedProfileId,
          dinerProfileName: attachedProfileName,
          savePreferencesToProfile: shouldSaveToProfile,
        };
        if (idx === 0 && existingCartLine) {
          updateCartLine(existingCartLine.cartLineId, line);
        } else {
          addCartLine(line);
        }
      });
      handleClose();
      showToast?.(existingCartLine ? `Updated ${item.name} in cart!` : `Added ${item.name} to cart!`);
      return;
    } else {
      const isHalf = portion === 'HALF';
      const basePaise = isHalf ? halfPaise : fullPaise;
      const customName =
        plateConfigs[0]?.customName && plateConfigs[0].customName.trim()
          ? plateConfigs[0].customName.trim()
          : undefined;
      const resolvedTiming = canConfigureServeTiming ? serveTiming : undefined;
      const cleanSingleNote = notes.trim() || undefined;
      const derivedSingleSpice = deriveCartLineSpiceLevel(groups, selectedModifiers);
      const newLine: CartLineItem = {
        cartLineId:
          existingCartLine?.cartLineId ||
          `${item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        item: { ...item, pricePaise: basePaise },
        portion,
        plateLabel: customName ? `${customName}${isHalf ? ' (Half)' : ''}` : undefined,
        quantity,
        spiceLevel: derivedSingleSpice,
        notes: cleanSingleNote,
        chefNotes: cleanSingleNote,
        selectedModifiers,
        ...(resolvedTiming ? { serveTiming: resolvedTiming } : {}),
        ...(existingCartLine?.targetTableId ? { targetTableId: existingCartLine.targetTableId } : {}),
        ...(existingCartLine?.targetTableNumber ? { targetTableNumber: existingCartLine.targetTableNumber } : {}),
        dinerProfileId: attachedProfileId,
        dinerProfileName: attachedProfileName,
        savePreferencesToProfile: shouldSaveToProfile,
      };
      if (existingCartLine) {
        updateCartLine(existingCartLine.cartLineId, newLine);
        handleClose();
        showToast?.(`Updated ${item.name} in cart!`);
      } else {
        addCartLine(newLine);
        handleClose();
        showToast?.(`Added ${item.name} to cart!`);
      }
      return;
    }
  };

  const handleAddToCart = (e: React.MouseEvent) => saveToCart(e, false);

  const isItemWishlisted =
    propIsWishlisted !== undefined ? propIsWishlisted : storeWishlist.includes(item.id);

  const notePlaceholder = isMultiPlate
    ? `Note for ${activePlateDisplayName}...`
    : getNotePlaceholder(item.category);

  return (
    <div className="side-drawer-wrap customizer-drawer-wrap" onClick={handleClose}>
      <div
        className="side-drawer-panel combo-drawer-panel customizer-drawer-panel"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '580px', width: '100%', padding: 0 }}
      >
        {/* Mobile grab handle */}
        <div className="bottom-sheet-drag-handle" />

        {/* Banner / Header */}
        <div className="combo-drawer-banner">
          <img
            src={resolveDishImageUrl(item.imageUrl)}
            alt={item.name}
            className="combo-drawer-banner-img"
            onError={(e) => {
              e.currentTarget.src = FALLBACK_DISH_IMG;
            }}
          />
          <div className="combo-drawer-banner-gradient">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '0.85rem' }}>{item.dietaryTag === 'VEG' ? '🟢' : '🔴'}</span>
                <span className="combo-card-pax-tag" style={{ position: 'static' }}>{item.category}</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onToggleWishlist) {
                      onToggleWishlist(e);
                    } else {
                      toggleStoreWishlist(item.id);
                    }
                  }}
                  style={{
                    background: 'rgba(0,0,0,0.6)',
                    color: isItemWishlisted ? '#f43f5e' : '#fff',
                    border: '1px solid rgba(255,255,255,0.2)',
                    borderRadius: '50%',
                    width: '32px',
                    height: '32px',
                    fontSize: '1rem',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                  title={isItemWishlisted ? 'In favorites' : 'Add to favorites'}
                >
                  {isItemWishlisted ? '❤️' : '🤍'}
                </button>
                <button
                  type="button"
                  onClick={handleClose}
                  style={{
                    background: 'rgba(0,0,0,0.6)',
                    color: '#fff',
                    border: '1px solid rgba(255,255,255,0.2)',
                    borderRadius: '50%',
                    width: '32px',
                    height: '32px',
                    fontSize: '1rem',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                  title="Close"
                >
                  ✕
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' }}>
              <span style={{ fontSize: '0.75rem', color: '#cbd5e1' }}>⏱️ {item.prepTimeMinutes} mins</span>
              <span style={{ fontSize: '0.75rem', color: '#fbbf24', fontWeight: 700 }}>★ {item.rating.toFixed(1)}</span>
            </div>
            <h2 className="combo-drawer-title">{item.name}</h2>
          </div>
        </div>

        {/* Scrollable Customization Content */}
        <div className="drawer-body customizer-drawer-body" style={{ padding: '16px 20px', overflowY: 'auto' }}>
          <p style={{ fontSize: '0.8rem', color: '#94a3b8', lineHeight: 1.4, marginBottom: '12px' }}>
            {item.description}
          </p>

          {/* Saved Taste Profile Switcher (Authenticated Customer Only) */}
          {isLoggedInCustomer && dinerProfiles && dinerProfiles.length > 0 && (
            <div
              style={{
                background: 'rgba(56, 189, 248, 0.08)',
                border: '1px solid rgba(56, 189, 248, 0.28)',
                borderRadius: '10px',
                padding: '10px 12px',
                marginBottom: '14px',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <span style={{ fontSize: '0.74rem', fontWeight: 800, color: '#38bdf8' }}>
                  👤 Saved Taste Profile Auto-Fill
                </span>
                {profileDefaultsLoading && (
                  <span style={{ fontSize: '0.7rem', color: '#94a3b8' }}>Loading preferences...</span>
                )}
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => void selectActiveProfile(null, null)}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '999px',
                    fontSize: '0.74rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: !activeProfileId ? 'rgba(245, 158, 11, 0.22)' : 'rgba(255,255,255,0.05)',
                    border: !activeProfileId ? '1px solid #f59e0b' : '1px solid rgba(255,255,255,0.12)',
                    color: !activeProfileId ? '#fbbf24' : '#cbd5e1',
                  }}
                >
                  Guest / No Profile
                </button>
                {dinerProfiles.map((prof) => {
                  const isActive = activeProfileId === prof.id;
                  return (
                    <button
                      key={prof.id}
                      type="button"
                      onClick={() => void selectActiveProfile(prof.id, prof.name)}
                      style={{
                        padding: '4px 10px',
                        borderRadius: '999px',
                        fontSize: '0.74rem',
                        fontWeight: 700,
                        cursor: 'pointer',
                        background: isActive ? 'rgba(56, 189, 248, 0.24)' : 'rgba(255,255,255,0.05)',
                        border: isActive ? '1px solid #38bdf8' : '1px solid rgba(255,255,255,0.12)',
                        color: isActive ? '#e0f2fe' : '#cbd5e1',
                      }}
                    >
                      {isActive ? '✓ ' : ''}{prof.name}
                    </button>
                  );
                })}
              </div>
              {autoFillBadge && (
                <div style={{ marginTop: '7px', fontSize: '0.72rem', fontWeight: 700, color: '#34d399' }}>
                  {autoFillBadge}
                </div>
              )}
            </div>
          )}

          {/* Combo Quantity Selector placed ABOVE the list of items of the combo */}
          {isComboItem && (
            <div className="combo-builder-dish-card" style={{ marginBottom: '14px' }}>
              <div className="combo-dish-header" style={{ marginBottom: 0 }}>
                <div className="combo-dish-name">
                  <span>{item.dietaryTag === 'VEG' ? '🟢' : '🔴'}</span>
                  <span>Combo Quantity:</span>
                </div>
                <div className="combo-stepper-control">
                  <button
                    type="button"
                    className="combo-stepper-btn"
                    onClick={() => handleQuantityChange(quantity - 1)}
                    disabled={quantity <= 1}
                    aria-label="Decrease Combo Quantity"
                  >
                    −
                  </button>
                  <span style={{ fontSize: '0.92rem', fontWeight: 800, color: '#fbbf24', minWidth: '18px', textAlign: 'center' }}>
                    {quantity}
                  </span>
                  <button
                    type="button"
                    className="combo-stepper-btn"
                    onClick={() => handleQuantityChange(quantity + 1)}
                    aria-label="Increase Combo Quantity"
                  >
                    +
                  </button>
                </div>
              </div>
              {quantity > 1 && (
                <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '6px' }}>
                  Adjusting combo quantity shifts each item by +1/-1 per combo while keeping your custom quantity differences.
                </div>
              )}
            </div>
          )}

          {/* Composed Combo Box Customizer */}
          {isComboItem && item.comboComponents && item.comboComponents.length > 0 && (
            <ComboCustomizerBox
              components={item.comboComponents}
              selections={comboSelections}
              comboDiscountBps={item.comboDiscountBps ?? 1000}
              comboQuantity={quantity}
              initialFocusedComponentId={initialFocusedComponentId}
              onChangeSelections={setComboSelections}
              showToast={showToast}
            />
          )}

          {/* Main Dish Quantity, Portions & Top-Level Modifiers Card */}
          <div className="combo-builder-dish-card" style={{ marginBottom: '16px' }}>
            {!isComboItem && (
              <div className="combo-dish-header" style={{ marginBottom: '12px' }}>
                <div className="combo-dish-name">
                  <span>{item.dietaryTag === 'VEG' ? '🟢' : '🔴'}</span>
                  <span>Order Quantity:</span>
                </div>
                <div className="combo-stepper-control">
                  <button
                    type="button"
                    className="combo-stepper-btn"
                    onClick={() => handleQuantityChange(quantity - 1)}
                    disabled={quantity <= 1}
                  >
                    −
                  </button>
                  <span style={{ fontSize: '0.92rem', fontWeight: 800, color: '#fbbf24', minWidth: '18px', textAlign: 'center' }}>
                    {quantity}
                  </span>
                  <button
                    type="button"
                    className="combo-stepper-btn"
                    onClick={() => handleQuantityChange(quantity + 1)}
                  >
                    +
                  </button>
                </div>
              </div>
            )}

            {/* Multi-plate split toggle: Only visible for non-combo items when Quantity > 1 */}
            {!isComboItem && quantity > 1 && (
              <div
                className="plate-split-toggle-box"
                onClick={handleTogglePerPlateSplit}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '10px 14px',
                  background: isPerPlateSplit ? 'rgba(245, 158, 11, 0.12)' : 'rgba(255, 255, 255, 0.04)',
                  border: isPerPlateSplit ? '1px solid #f59e0b' : '1px solid rgba(255, 255, 255, 0.1)',
                  borderRadius: '10px',
                  marginBottom: '14px',
                  cursor: 'pointer',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.82rem', color: '#f8fafc', fontWeight: 600 }}>
                  <span>🔀</span>
                  <span>Customise each plate separately</span>
                </div>
                <input
                  type="checkbox"
                  checked={isPerPlateSplit}
                  onChange={handleTogglePerPlateSplit}
                  style={{ accentColor: '#f59e0b', width: '16px', height: '16px', cursor: 'pointer' }}
                />
              </div>
            )}

            {/* Horizontal Selectable Plate Tabs */}
            {isMultiPlate && (
              <div style={{ marginBottom: '14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <span style={{ fontSize: '0.74rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 600 }}>
                    Select plate to customise:
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (onOpenPlateNaming) {
                        onOpenPlateNaming(activePlateIndex, activePlateDisplayName);
                      } else {
                        setRenameInput(activePlateDisplayName);
                        setShowInternalRenameModal(true);
                      }
                    }}
                    className="plate-assign-trigger-btn"
                    title="Rename plate or assign diner profile"
                  >
                    ✏️ {currentPlate?.customName && !currentPlate.customName.startsWith('Plate') ? currentPlate.customName : 'Assign Profile'}
                  </button>
                </div>

                <div className="combo-plate-tabs-scroll">
                  {plateConfigs.map((cfg) => {
                    const isActive = cfg.plateIndex === activePlateIndex;
                    const cfgPortion = cfg.portion || 'FULL';
                    const basePrice = cfgPortion === 'HALF' ? halfPaise : fullPaise;
                    const plateModsTotal = (cfg.modifiers || []).reduce((sum, m) => sum + m.pricePaise, 0);
                    const plateTotalPaise = basePrice + plateModsTotal;

                    return (
                      <button
                        key={cfg.plateIndex}
                        type="button"
                        className={`combo-plate-tab ${isActive ? 'active' : ''}`}
                        onClick={() => setActivePlateIndex(cfg.plateIndex)}
                      >
                        <span>🍽️ {cfg.customName || `Plate ${cfg.plateIndex}`}{cfgPortion === 'HALF' ? ' (Half)' : ''}</span>
                        <span className="combo-plate-tab-badge">
                          ₹{(plateTotalPaise / 100).toFixed(0)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Portion Size Selector (Full vs Half) */}
            {hasPortions && (
              <div style={{ marginBottom: '16px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#f8fafc' }}>
                    Portion Size{isMultiPlate ? ` for ${activePlateDisplayName}` : ''}:
                  </span>
                  {halfPaise < fullPaise && (
                    <span style={{ fontSize: '0.72rem', color: '#fbbf24', fontWeight: 600 }}>
                      Save ₹{(upgradeDiffPaise / 100).toFixed(0)} on Half
                    </span>
                  )}
                </div>
                <div className="combo-portion-selector-grid">
                  <button
                    type="button"
                    className={`combo-portion-toggle-btn ${activePortion === 'HALF' ? 'active' : ''}`}
                    onClick={() => onSelectPortion('HALF')}
                  >
                    <div className="portion-title">
                      <span>{activePortion === 'HALF' ? '✓ ' : '○ '}Half Portion</span>
                    </div>
                    <div className="portion-subtitle">₹{(halfPaise / 100).toFixed(0)}</div>
                  </button>

                  <button
                    type="button"
                    className={`combo-portion-toggle-btn ${activePortion === 'FULL' ? 'active' : ''}`}
                    onClick={() => onSelectPortion('FULL')}
                  >
                    <div className="portion-title">
                      <span>{activePortion === 'FULL' ? '✓ ' : '○ '}Full Portion</span>
                    </div>
                    <div className="portion-subtitle">₹{(fullPaise / 100).toFixed(0)}</div>
                  </button>
                </div>
              </div>
            )}

            {/* Database-Driven Modifier Groups & Options */}
            {groups.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', marginBottom: '16px' }}>
                {groups.map((grp) => {
                  const isSingle = grp.selectionType === 'SINGLE';
                  return (
                    <div key={grp.id}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                        <div>
                          <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#f8fafc' }}>{grp.name}</span>
                          {grp.isRequired && <span style={{ color: '#f59e0b', fontSize: '0.72rem', marginLeft: '6px' }}>*Required</span>}
                        </div>
                        <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                          {isSingle ? 'Choose 1' : grp.maxSelections ? `Up to ${grp.maxSelections}` : 'Optional'}
                        </span>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        {grp.modifiers
                          .filter((m) => m.isAvailable !== false)
                          .map((mod) => {
                            const isSelected = activeModifiers.some((m) => m.id === mod.id);
                            return (
                              <div
                                key={mod.id}
                                className={`combo-addon-item-card ${isSelected ? 'selected' : ''}`}
                                onClick={() => onToggleModifier(mod, grp)}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                  <div
                                    className="combo-addon-checkbox"
                                    style={isSingle ? { borderRadius: '50%' } : {}}
                                  >
                                    {isSelected && '✓'}
                                  </div>
                                  <span style={{ fontSize: '0.78rem', color: isSelected ? '#fff' : '#cbd5e1', fontWeight: isSelected ? 600 : 400 }}>
                                    {mod.name}
                                  </span>
                                </div>
                                <span className={`combo-addon-price-tag ${mod.pricePaise === 0 ? 'free' : ''}`}>
                                  {mod.pricePaise > 0 ? `+₹${(mod.pricePaise / 100).toFixed(0)}` : 'Free'}
                                </span>
                              </div>
                            );
                          })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Kitchen Instructions Note Input (No hardcoded options) */}
            <div style={{ marginBottom: canConfigureServeTiming || canUseSavedProfile ? '12px' : '4px' }}>
              <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#f8fafc', marginBottom: '6px' }}>
                Chef Instructions{isMultiPlate ? ` for ${activePlateDisplayName}` : ''}:
              </div>
              <input
                type="text"
                placeholder={notePlaceholder}
                value={activeNote}
                onChange={(e) => onChangeNote(e.target.value)}
                className="combo-plate-name-input"
                maxLength={120}
              />
            </div>

            {/* Optional Serve Now vs Serve Later override for Desserts & Beverages */}
            {canConfigureServeTiming && (
              <div style={{ marginBottom: canUseSavedProfile ? '12px' : '4px' }}>
                <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#f8fafc', marginBottom: '6px' }}>
                  When would you like this served?
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                  <button
                    type="button"
                    onClick={() => onSelectServeTiming('IMMEDIATE')}
                    className={`combo-portion-toggle-btn ${activeServeTiming === 'IMMEDIATE' ? 'active' : ''}`}
                  >
                    <div className="portion-title">
                      {activeServeTiming === 'IMMEDIATE' ? '✓ ' : '○ '}Serve Now
                    </div>
                    <div className="portion-subtitle">With starters / right away</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onSelectServeTiming('SERVE_LATER')}
                    className={`combo-portion-toggle-btn ${activeServeTiming === 'SERVE_LATER' ? 'active' : ''}`}
                  >
                    <div className="portion-title">
                      {activeServeTiming === 'SERVE_LATER' ? '✓ ' : '○ '}Serve Later
                    </div>
                    <div className="portion-subtitle">After main meal finishes</div>
                  </button>
                </div>
              </div>
            )}

            {/* Opt-in Save Preferences Checkbox (strictly logged-in + selected profile) */}
            {canUseSavedProfile && (
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  marginTop: '10px',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  background: 'rgba(16, 185, 129, 0.08)',
                  border: '1px solid rgba(16, 185, 129, 0.25)',
                  fontSize: '0.78rem',
                  fontWeight: 700,
                  color: '#34d399',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={savePrefsToProfile}
                  onChange={(e) => setSavePrefsToProfile(e.target.checked)}
                />
                Save these preferences to {activeProfileName}
              </label>
            )}
          </div>
        </div>

        {/* Sticky Footer: Total Price & Add to Order Button */}
        <div
          className="drawer-footer customizer-drawer-footer"
          style={{
            borderTop: '1px solid rgba(255,255,255,0.1)',
            background: '#111624',
            padding: '14px 20px',
          }}
        >
          {hasBlockedUnavailableComboComponent && (
            <div
              role="alert"
              style={{
                background: 'rgba(239, 68, 68, 0.14)',
                border: '1px solid rgba(239, 68, 68, 0.45)',
                color: '#fca5a5',
                borderRadius: '8px',
                padding: '8px 10px',
                fontSize: '0.74rem',
                fontWeight: 700,
                marginBottom: '10px',
              }}
            >
              ⚠️{' '}
              {unavailableSelectedComboComponents.some((c) => !c.isRemovable)
                ? `Mandatory item(s) out of stock (86): ${unavailableSelectedComboComponents
                    .filter((c) => !c.isRemovable)
                    .map((c) => c.menuItem.name)
                    .join(', ')}. Combo temporarily unavailable.`
                : `Out-of-stock item(s) still selected: ${unavailableSelectedComboComponents
                    .map((c) => c.menuItem.name)
                    .join(', ')}. Remove them above to continue.`}
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', gap: '16px' }}>
            <div>
              <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Total Price:</div>
              <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#fbbf24' }}>
                ₹{(currentTotalPricePaise / 100).toFixed(0)}
              </div>
            </div>
            <button
              type="button"
              className="hero-action-btn"
              disabled={hasBlockedUnavailableComboComponent}
              style={{
                flex: 1,
                maxWidth: '260px',
                padding: '12px 18px',
                fontSize: '0.95rem',
                fontWeight: 800,
                background: hasBlockedUnavailableComboComponent
                  ? 'rgba(148, 163, 184, 0.25)'
                  : 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
                color: hasBlockedUnavailableComboComponent ? '#94a3b8' : '#000',
                boxShadow: hasBlockedUnavailableComboComponent
                  ? 'none'
                  : '0 4px 18px rgba(245, 158, 11, 0.35)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                borderRadius: '10px',
                border: 'none',
                cursor: hasBlockedUnavailableComboComponent ? 'not-allowed' : 'pointer',
              }}
              onClick={handleAddToCart}
            >
              <span>
                {hasBlockedUnavailableComboComponent
                  ? 'Unavailable (86)'
                  : editingTargetLineId
                    ? 'Update Cart ·'
                    : isComboItem
                      ? 'Add Combo to Cart ·'
                      : 'Add to Order ·'}
              </span>
              {!hasBlockedUnavailableComboComponent && (
                <span>₹{(currentTotalPricePaise / 100).toFixed(0)}</span>
              )}
            </button>
          </div>
          {editingTargetLineId && (
            <button
              type="button"
              onClick={(e) => saveToCart(e, true)}
              style={{
                width: '100%',
                marginTop: '8px',
                background: 'transparent',
                border: 'none',
                color: '#94a3b8',
                fontSize: '0.75rem',
                fontWeight: 600,
                cursor: 'pointer',
                textAlign: 'center',
              }}
            >
              ＋ Keep existing cart item &amp; add as a separate line instead
            </button>
          )}
        </div>
      </div>

      {/* Internal Plate Rename & Profile Popover Modal */}
      {showInternalRenameModal && (
        <div
          className="plate-naming-modal-backdrop"
          onClick={() => setShowInternalRenameModal(false)}
          style={{ zIndex: 1100 }}
        >
          <div
            className="plate-naming-modal-panel"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '440px', width: '90%', margin: 'auto' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
              <div>
                <h3 style={{ fontSize: '1rem', fontWeight: 800, color: '#fff', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>✏️</span>
                  <span>Rename Plate / Assign Diner</span>
                </h3>
                <p style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '2px' }}>
                  Customise label or apply a saved profile for Plate {activePlateIndex}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowInternalRenameModal(false)}
                style={{
                  background: 'rgba(255,255,255,0.08)',
                  border: 'none',
                  color: '#94a3b8',
                  width: '28px',
                  height: '28px',
                  borderRadius: '50%',
                  fontSize: '0.85rem',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                ✕
              </button>
            </div>

            <div style={{ marginBottom: '16px' }}>
              <label style={{ display: 'block', fontSize: '0.72rem', color: '#cbd5e1', fontWeight: 600, marginBottom: '6px' }}>
                Plate Label:
              </label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="text"
                  autoFocus
                  className="combo-plate-name-input"
                  value={renameInput}
                  onChange={(e) => setRenameInput(e.target.value)}
                  placeholder="Enter plate label..."
                  maxLength={30}
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="hero-action-btn"
                  style={{
                    padding: '0 16px',
                    borderRadius: '8px',
                    background: '#f59e0b',
                    color: '#000',
                    fontWeight: 700,
                    border: 'none',
                    cursor: 'pointer',
                  }}
                  onClick={() => {
                    const trimmed = renameInput.trim();
                    if (trimmed) {
                      setPlateConfigs((prev) =>
                        prev.map((p) =>
                          p.plateIndex === (currentPlate?.plateIndex ?? activePlateIndex)
                            ? { ...p, customName: trimmed }
                            : p,
                        ),
                      );
                    }
                    setShowInternalRenameModal(false);
                  }}
                >
                  Save
                </button>
              </div>
            </div>

            {isLoggedInCustomer && dinerProfiles && dinerProfiles.length > 0 && (
              <div style={{ marginTop: '16px' }}>
                <div style={{ fontSize: '0.74rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 600, marginBottom: '8px' }}>
                  Or select a saved diner profile:
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '180px', overflowY: 'auto' }}>
                  {dinerProfiles.map((prof) => (
                    <button
                      key={prof.id}
                      type="button"
                      className="combo-option-pill"
                      style={{ textAlign: 'left', padding: '10px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
                      onClick={() => {
                        void selectActiveProfile(prof.id, prof.name);
                        setShowInternalRenameModal(false);
                        showToast?.(`Selected profile: ${prof.name}`);
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 700, color: '#f8fafc', fontSize: '0.85rem' }}>
                          👤 {prof.name}
                        </div>
                        {prof.notes && (
                          <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '2px' }}>
                            {prof.notes}
                          </div>
                        )}
                      </div>
                      <span style={{ fontSize: '0.75rem', color: '#fbbf24', fontWeight: 600 }}>Apply →</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default ItemCustomizerModal;
