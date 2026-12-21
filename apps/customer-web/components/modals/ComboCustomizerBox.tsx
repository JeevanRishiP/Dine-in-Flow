'use client';

import React, { useEffect, useState } from 'react';
import type {
  ComboComponentItem,
  ComboCartComponentSelection,
  ModifierGroup,
  ModifierOption,
} from '../../types';
import { FALLBACK_DISH_IMG } from '../menu/SquareItemCard';
import { resolveDishImageUrl } from '../menu/menu-image.utils';
import { bankersRound } from './customizer-utils';

export interface ComboCustomizerBoxProps {
  components: ComboComponentItem[];
  selections: ComboCartComponentSelection[];
  comboDiscountBps: number;
  comboQuantity?: number;
  initialFocusedComponentId?: string | null;
  onChangeSelections: (next: ComboCartComponentSelection[]) => void;
  showToast?: (message: string) => void;
}

export function ComboCustomizerBox({
  components,
  selections,
  comboDiscountBps,
  comboQuantity = 1,
  initialFocusedComponentId,
  onChangeSelections,
  showToast,
}: ComboCustomizerBoxProps) {
  const [expandedCompId, setExpandedCompId] = useState<string | null>(
    initialFocusedComponentId ?? components[0]?.componentItemId ?? null,
  );
  const [activePlateIdxByComp, setActivePlateIdxByComp] = useState<Record<string, number>>({});

  useEffect(() => {
    if (initialFocusedComponentId) {
      setExpandedCompId(initialFocusedComponentId);
    }
  }, [initialFocusedComponentId]);

  const qtyScale = Math.max(1, comboQuantity);
  const selByCompId = new Map(selections.map((s) => [s.componentItemId, s]));

  const updateComponentQuantity = (comp: ComboComponentItem, nextQty: number) => {
    const isOutOfStock = comp.menuItem.isAvailable === false;
    const includedTotal = comp.defaultQuantity * qtyScale;
    const minAllowed = comp.isRemovable ? 0 : includedTotal;
    const maxAllowed = comp.allowExtraQuantity ? 20 * qtyScale : includedTotal;
    const clamped = Math.max(minAllowed, Math.min(maxAllowed, nextQty));
    if (isOutOfStock && clamped > 0 && comp.isRemovable) {
      showToast?.(`${comp.menuItem.name} is currently out of stock (86).`);
      return;
    }

    const updated = selections.map((s) => {
      if (s.componentItemId !== comp.componentItemId) return s;
      const curPlates = [...s.plates];
      while (curPlates.length < clamped) {
        const template = curPlates[0];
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
        ...s,
        quantity: clamped,
        plates: curPlates.slice(0, clamped),
      };
    });
    onChangeSelections(updated);
    setActivePlateIdxByComp((prev) => ({
      ...prev,
      [comp.componentItemId]: Math.max(0, Math.min(prev[comp.componentItemId] ?? 0, clamped - 1)),
    }));
  };

  const updatePlatePortion = (comp: ComboComponentItem, plateIdx: number, portion: 'FULL' | 'HALF') => {
    if (!comp.allowSizeChange || !comp.menuItem.allowHalfPortion) return;
    const updated = selections.map((s) => {
      if (s.componentItemId !== comp.componentItemId) return s;
      return {
        ...s,
        plates: s.plates.map((p, idx) => (idx === plateIdx ? { ...p, portion } : p)),
      };
    });
    onChangeSelections(updated);
  };

  const togglePlateModifier = (
    compId: string,
    plateIdx: number,
    mod: ModifierOption,
    group: ModifierGroup,
  ) => {
    const isSingle = group.selectionType === 'SINGLE';
    const updated = selections.map((s) => {
      if (s.componentItemId !== compId) return s;
      return {
        ...s,
        plates: s.plates.map((p, idx) => {
          if (idx !== plateIdx) return p;
          const currentMods = p.modifiers || [];
          const isSelected = p.modifierIds.includes(mod.id);
          let nextMods: ModifierOption[];

          if (isSingle) {
            if (isSelected) {
              nextMods = group.isRequired ? currentMods : currentMods.filter((m) => m.id !== mod.id);
            } else {
              const withoutGroup = currentMods.filter(
                (m) => !group.modifiers.some((gm) => gm.id === m.id),
              );
              nextMods = [...withoutGroup, mod];
            }
          } else {
            if (isSelected) {
              nextMods = currentMods.filter((m) => m.id !== mod.id);
            } else {
              const groupCount = currentMods.filter((m) =>
                group.modifiers.some((gm) => gm.id === m.id),
              ).length;
              if (group.maxSelections && groupCount >= group.maxSelections) {
                showToast?.(`Max ${group.maxSelections} selection${group.maxSelections > 1 ? 's' : ''} allowed`);
                return p;
              }
              nextMods = [...currentMods, mod];
            }
          }

          return {
            ...p,
            modifierIds: nextMods.map((m) => m.id),
            modifiers: nextMods,
          };
        }),
      };
    });
    onChangeSelections(updated);
  };

  const updatePlateNotes = (compId: string, plateIdx: number, notes: string) => {
    const updated = selections.map((s) => {
      if (s.componentItemId !== compId) return s;
      return {
        ...s,
        plates: s.plates.map((p, idx) => (idx === plateIdx ? { ...p, notes } : p)),
      };
    });
    onChangeSelections(updated);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '16px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ fontSize: '0.86rem', fontWeight: 800, color: '#fbbf24' }}>
          🍱 Composed Combo Box ({components.length} items)
        </div>
        <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
          Tap any dish to customize size, spice &amp; add-ons
        </span>
      </div>

      {components.map((comp) => {
        const includedTotal = comp.defaultQuantity * qtyScale;
        const sel = selByCompId.get(comp.componentItemId);
        const qty = sel?.quantity ?? includedTotal;
        const isOutOfStock = comp.menuItem.isAvailable === false;
        const isRemoved = qty === 0;
        const isExpanded = expandedCompId === comp.componentItemId;
        const activePlateIdx = Math.min(activePlateIdxByComp[comp.componentItemId] ?? 0, Math.max(0, qty - 1));
        const activePlate = sel?.plates[activePlateIdx];
        const groups = comp.menuItem.modifierGroups || [];

        const F = comp.menuItem.pricePaise;
        const F_combo = bankersRound((F * (10_000 - comboDiscountBps)) / 10_000);
        const H = comp.menuItem.halfPricePaise ?? Math.round((F * 0.62) / 1000) * 1000;
        const canSwitchSize = comp.allowSizeChange && comp.menuItem.allowHalfPortion;

        const plateSummaryParts = (sel?.plates || []).map((p, idx) => {
          const modsCount = p.modifierIds.length;
          const portionStr = p.portion === 'HALF' ? 'Half' : canSwitchSize ? 'Full' : '';
          const modNames = (p.modifiers || []).map((m) => m.name).join(', ');
          const tag = qty > 1 ? `#${idx + 1} ` : '';
          return [tag + portionStr, modNames || (modsCount > 0 ? `${modsCount} add-ons` : '')]
            .filter(Boolean)
            .join(' · ');
        });
        const firstAutoBadge = sel?.plates.find((p) => p.autoFillBadge)?.autoFillBadge ?? null;

        return (
          <div
            key={comp.componentItemId}
            className="combo-builder-dish-card"
            style={{
              opacity: isRemoved ? 0.68 : 1,
              border: isExpanded ? '1px solid rgba(245, 158, 11, 0.45)' : undefined,
            }}
          >
            {/* Component Row Header */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <img
                src={resolveDishImageUrl(comp.menuItem.imageUrl || '')}
                alt={comp.menuItem.name}
                onError={(e) => {
                  e.currentTarget.src = FALLBACK_DISH_IMG;
                }}
                style={{
                  width: '48px',
                  height: '48px',
                  borderRadius: '8px',
                  objectFit: 'cover',
                  flexShrink: 0,
                  border: '1px solid rgba(255,255,255,0.12)',
                }}
              />

              <div
                style={{ flex: 1, cursor: isRemoved ? 'default' : 'pointer' }}
                onClick={() => {
                  if (!isRemoved) {
                    setExpandedCompId(isExpanded ? null : comp.componentItemId);
                  }
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.78rem' }}>
                    {comp.menuItem.dietaryType === 'VEG' || comp.menuItem.dietaryType === 'VEGAN' ? '🟢' : '🔴'}
                  </span>
                  <span
                    style={{
                      fontWeight: 800,
                      fontSize: '0.88rem',
                      color: isRemoved ? '#94a3b8' : '#f8fafc',
                      textDecoration: isRemoved ? 'line-through' : 'none',
                    }}
                  >
                    {comp.menuItem.name}
                  </span>
                  <span className="combo-dish-badge-included">
                    Included ×{includedTotal}
                  </span>
                  {isOutOfStock && (
                    <span
                      style={{
                        fontSize: '0.66rem',
                        fontWeight: 800,
                        padding: '1px 6px',
                        borderRadius: '4px',
                        background: 'rgba(239, 68, 68, 0.22)',
                        border: '1px solid rgba(239, 68, 68, 0.45)',
                        color: '#fca5a5',
                      }}
                    >
                      86 · Out of Stock
                    </span>
                  )}
                  {isRemoved && (
                    <span
                      style={{
                        fontSize: '0.66rem',
                        fontWeight: 800,
                        padding: '1px 6px',
                        borderRadius: '4px',
                        background: 'rgba(239, 68, 68, 0.16)',
                        color: '#f87171',
                      }}
                    >
                      Removed (-₹{(F_combo / 100).toFixed(0)} ea)
                    </span>
                  )}
                </div>

                {!isRemoved && (
                  <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '2px' }}>
                    Qty: {qty}
                    {plateSummaryParts.filter(Boolean).length > 0
                      ? ` · ${plateSummaryParts.filter(Boolean).join(' | ')}`
                      : ' · Standard preparation'}
                  </div>
                )}

                {!isRemoved && !isOutOfStock && firstAutoBadge && (
                  <div style={{ fontSize: '0.68rem', color: '#38bdf8', fontWeight: 700, marginTop: '2px' }}>
                    {firstAutoBadge}
                  </div>
                )}
                {!isRemoved && isOutOfStock && (
                  <div style={{ fontSize: '0.68rem', color: '#fca5a5', fontWeight: 700, marginTop: '2px' }}>
                    {comp.isRemovable
                      ? 'Out of stock — remove this dish from combo to proceed.'
                      : 'Mandatory dish is currently out of stock (86) — combo temporarily unavailable.'}
                  </div>
                )}
              </div>

              {/* Quantity & Expand Controls */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                {(comp.isRemovable || comp.allowExtraQuantity) && (
                  <div className="combo-stepper-control">
                    <button
                      type="button"
                      className="combo-stepper-btn"
                      disabled={qty <= (comp.isRemovable ? 0 : includedTotal)}
                      onClick={() => updateComponentQuantity(comp, qty - 1)}
                      aria-label={`Decrease ${comp.menuItem.name}`}
                    >
                      −
                    </button>
                    <span style={{ fontSize: '0.84rem', fontWeight: 800, color: '#fbbf24', minWidth: '16px', textAlign: 'center' }}>
                      {qty}
                    </span>
                    <button
                      type="button"
                      className="combo-stepper-btn"
                      disabled={isOutOfStock || (!comp.allowExtraQuantity && qty >= includedTotal)}
                      onClick={() => updateComponentQuantity(comp, qty + 1)}
                      aria-label={`Increase ${comp.menuItem.name}`}
                    >
                      +
                    </button>
                  </div>
                )}

                {!isRemoved && (
                  <button
                    type="button"
                    onClick={() => setExpandedCompId(isExpanded ? null : comp.componentItemId)}
                    style={{
                      background: isExpanded ? 'rgba(245, 158, 11, 0.2)' : 'rgba(255,255,255,0.06)',
                      border: '1px solid rgba(255,255,255,0.14)',
                      color: isExpanded ? '#fbbf24' : '#cbd5e1',
                      borderRadius: '6px',
                      padding: '4px 8px',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {isExpanded ? 'Done ▲' : 'Customize ▼'}
                  </button>
                )}

                {isRemoved && comp.isRemovable && !isOutOfStock && (
                  <button
                    type="button"
                    onClick={() => updateComponentQuantity(comp, includedTotal)}
                    style={{
                      background: 'rgba(16, 185, 129, 0.16)',
                      border: '1px solid rgba(16, 185, 129, 0.4)',
                      color: '#34d399',
                      borderRadius: '6px',
                      padding: '4px 8px',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    + Restore
                  </button>
                )}
              </div>
            </div>

            {/* Inline Expanded Dish Customizer */}
            {isExpanded && !isRemoved && activePlate && (
              <div
                style={{
                  marginTop: '12px',
                  paddingTop: '12px',
                  borderTop: '1px solid rgba(255,255,255,0.08)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px',
                }}
              >
                {/* Remove Item Bar */}
                {comp.isRemovable && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.72rem', color: '#94a3b8' }}>
                    <span>
                      {qty > includedTotal
                        ? `${includedTotal} included + ${qty - includedTotal} extra @ ₹${(F / 100).toFixed(0)} ea`
                        : `${includedTotal} included in bundle`}
                    </span>
                    <button
                      type="button"
                      onClick={() => updateComponentQuantity(comp, 0)}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: '#f87171',
                        fontSize: '0.72rem',
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      Remove from combo (-₹{(F_combo / 100).toFixed(0)}/unit)
                    </button>
                  </div>
                )}

                {/* Per-Plate Tabs when qty > 1 */}
                {qty > 1 && (
                  <div className="combo-plate-tabs-scroll">
                    {(sel?.plates || []).map((p, idx) => (
                      <button
                        key={idx}
                        type="button"
                        className={`combo-plate-tab ${activePlateIdx === idx ? 'active' : ''}`}
                        onClick={() =>
                          setActivePlateIdxByComp((prev) => ({ ...prev, [comp.componentItemId]: idx }))
                        }
                      >
                        <span>
                          #{idx + 1} {idx >= includedTotal ? '(Extra)' : '(Included)'}
                        </span>
                        {canSwitchSize && (
                          <span className="combo-plate-tab-badge">
                            {p.portion === 'HALF' ? 'Half' : 'Full'}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}

                {/* Size Change Switcher (Full <-> Half) */}
                {canSwitchSize && (
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                      <span style={{ fontSize: '0.76rem', fontWeight: 700, color: '#f8fafc' }}>
                        Portion Size{qty > 1 ? ` (#${activePlateIdx + 1})` : ''}:
                      </span>
                      <span style={{ fontSize: '0.7rem', color: '#fbbf24' }}>
                        {activePlateIdx < includedTotal
                          ? `Half saves ₹${Math.max(0, Math.round((F_combo - H) / 100))}`
                          : `Half ₹${(H / 100).toFixed(0)} · Full ₹${(F / 100).toFixed(0)}`}
                      </span>
                    </div>
                    <div className="combo-portion-selector-grid">
                      <button
                        type="button"
                        className={`combo-portion-toggle-btn ${activePlate.portion === 'HALF' ? 'active' : ''}`}
                        onClick={() => updatePlatePortion(comp, activePlateIdx, 'HALF')}
                      >
                        <div className="portion-title">
                          {activePlate.portion === 'HALF' ? '✓ ' : '○ '}Half Portion
                        </div>
                        <div className="portion-subtitle">
                          {activePlateIdx < includedTotal
                            ? `${H - F_combo >= 0 ? '+' : '-'}₹${Math.abs(Math.round((H - F_combo) / 100))}`
                            : `₹${(H / 100).toFixed(0)}`}
                        </div>
                      </button>
                      <button
                        type="button"
                        className={`combo-portion-toggle-btn ${activePlate.portion === 'FULL' ? 'active' : ''}`}
                        onClick={() => updatePlatePortion(comp, activePlateIdx, 'FULL')}
                      >
                        <div className="portion-title">
                          {activePlate.portion === 'FULL' ? '✓ ' : '○ '}Full Portion
                        </div>
                        <div className="portion-subtitle">
                          {activePlateIdx < includedTotal ? 'Included' : `₹${(F / 100).toFixed(0)}`}
                        </div>
                      </button>
                    </div>
                  </div>
                )}

                {/* Constituent Dish DB Modifier Groups */}
                {groups.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {groups.map((grp) => {
                      const isSingle = grp.selectionType === 'SINGLE';
                      return (
                        <div key={grp.id}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                            <span style={{ fontSize: '0.76rem', fontWeight: 700, color: '#f8fafc' }}>
                              {grp.name}
                              {grp.isRequired && <span style={{ color: '#f59e0b', marginLeft: '4px' }}>*</span>}
                            </span>
                            <span style={{ fontSize: '0.68rem', color: '#94a3b8' }}>
                              {isSingle ? 'Choose 1' : grp.maxSelections ? `Up to ${grp.maxSelections}` : 'Optional'}
                            </span>
                          </div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                            {(grp.modifiers || [])
                              .filter((m) => m.isAvailable !== false)
                              .map((mod) => {
                                const isSelected = activePlate.modifierIds.includes(mod.id);
                                return (
                                  <div
                                    key={mod.id}
                                    className={`combo-addon-item-card ${isSelected ? 'selected' : ''}`}
                                    onClick={() => togglePlateModifier(comp.componentItemId, activePlateIdx, mod, grp)}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                      <div
                                        className="combo-addon-checkbox"
                                        style={isSingle ? { borderRadius: '50%' } : {}}
                                      >
                                        {isSelected && '✓'}
                                      </div>
                                      <span style={{ fontSize: '0.76rem', color: isSelected ? '#fff' : '#cbd5e1', fontWeight: isSelected ? 600 : 400 }}>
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
                ) : (
                  <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                    Prepared standard per chef recipe.
                  </div>
                )}

                {/* Per-Plate Kitchen Instruction */}
                <input
                  type="text"
                  placeholder={`Preparation note for ${comp.menuItem.name}...`}
                  value={activePlate.notes || ''}
                  onChange={(e) => updatePlateNotes(comp.componentItemId, activePlateIdx, e.target.value)}
                  className="combo-plate-name-input"
                  maxLength={120}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default ComboCustomizerBox;
