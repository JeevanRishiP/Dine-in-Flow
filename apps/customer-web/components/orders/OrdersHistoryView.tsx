'use client';

import React, { useState, useMemo, useEffect, useRef } from 'react';
import type { TableOrderRecord, FlattenedPlateItem, MenuItem } from '../../types';
import { useOrderStore } from '../../store/useOrderStore';
import {
  formatOrderDateTime,
  flattenPlates,
  filterPlatesByTab,
  getCourseBadge,
  getDishStatusBadge,
} from './orders-utils';
import type { OutletTableInfo } from '../../app/lib/guest-session';
import { sanitizeTableDigits, matchHotelTable } from '../../app/lib/guest-session';
import { computeOpenPostpaidBill } from '../../app/lib/outlet-config';
import {
  WAITER_SERVICE_OPTIONS,
  toggleWaiterServiceReason,
  formatWaiterCallSummary,
  type WaiterCallInput,
} from './service-call-utils';

// ============================================================================
// Types
// ============================================================================

export interface OrdersHistoryViewProps {
  isOpen?: boolean;
  onClose?: () => void;
  sessionOrders?: TableOrderRecord[];
  pastOrders?: TableOrderRecord[];
  flattenedPlates?: FlattenedPlateItem[];
  menuItems?: MenuItem[];
  selectedTable?: string;
  billingMode?: 'PAY_UPFRONT' | 'PAY_AT_END';
  isCustomerAuthenticated?: boolean;
  initialViewMode?: 'CURRENT' | 'PAST_HISTORY';
  onRequireLogin?: () => void;
  /** @deprecated Auto-refresh via live SSE replaces manual refresh button */
  onRefreshOrders?: () => Promise<void> | void;
  onOpenTableService?: () => void;
  activeServiceCallCount?: number;
  onCallWaiter?: (payload: WaiterCallInput | string) => Promise<void> | void;
  onPayOpenTableBill?: () => Promise<void> | void;
  onRequestTableBill?: () => Promise<void> | void;
  isPayingOpenBill?: boolean;
  isRequestingBill?: boolean;
  onReviewOrder?: (order: TableOrderRecord) => void;
  onOrderMore?: () => void;
  outletTables?: OutletTableInfo[];
  releasedHoldPlateKeys?: Record<string, boolean>;
  onReleaseHold?: (plateKeys: string[], itemName?: string) => Promise<void> | void;
  onMoveOrderPlateTable?: (
    plate: FlattenedPlateItem,
    targetTable: OutletTableInfo,
  ) => Promise<void> | void;
}

interface PendingServeLaterSend {
  actionKey: string;
  plateKeys: string[];
  itemName: string;
  secondsLeft: number;
}

// ============================================================================
// Component Implementation
// ============================================================================

export function OrdersHistoryView({
  isOpen: propIsOpen,
  onClose: propOnClose,
  sessionOrders = [],
  pastOrders = [],
  flattenedPlates: propFlattenedPlates,
  menuItems = [],
  selectedTable: propSelectedTable,
  billingMode = 'PAY_UPFRONT',
  isCustomerAuthenticated = false,
  initialViewMode = 'CURRENT',
  onRequireLogin,
  onOpenTableService,
  activeServiceCallCount = 0,
  onCallWaiter,
  onPayOpenTableBill,
  onRequestTableBill,
  isPayingOpenBill = false,
  isRequestingBill = false,
  onReviewOrder,
  onOrderMore,
  outletTables = [],
  releasedHoldPlateKeys = {},
  onReleaseHold,
  onMoveOrderPlateTable,
}: OrdersHistoryViewProps) {
  const storeIsOpen = useOrderStore((s) => s.isOrdersHistoryOpen);
  const setStoreIsOpen = useOrderStore((s) => s.setIsOrdersHistoryOpen);
  const storeSelectedTable = useOrderStore((s) => s.selectedTable);
  const cartLines = useOrderStore((s) => s.cartLines);
  const cartItemCount = useOrderStore((s) => s.getCartItemCount());
  const setIsCartOpen = useOrderStore((s) => s.setIsCartOpen);

  const isOpen = propIsOpen !== undefined ? propIsOpen : storeIsOpen;
  const selectedTable = propSelectedTable || storeSelectedTable || '--';

  const handleClose = () => {
    if (propOnClose) {
      propOnClose();
    } else {
      setStoreIsOpen(false);
    }
  };

  // ── View Mode: Current Orders vs Logged-in Previous Sessions History ──
  const [viewMode, setViewMode] = useState<'CURRENT' | 'PAST_HISTORY'>(initialViewMode);
  useEffect(() => {
    if (isOpen) {
      setViewMode(initialViewMode);
    }
  }, [isOpen, initialViewMode]);

  // Vertical Dropdown Section States (default OPEN showing all items in all sections)
  const [sectionOpen, setSectionOpen] = useState<{
    SERVED: boolean;
    PREPARING: boolean;
    SERVE_LATER: boolean;
  }>({
    SERVED: true,
    PREPARING: true,
    SERVE_LATER: true,
  });

  // Per-plate extra details expand toggle
  const [expandedPlateKeys, setExpandedPlateKeys] = useState<Record<string, boolean>>({});

  // Serve Later 3-second delayed dispatch + Undo state
  const [pendingSends, setPendingSends] = useState<Record<string, PendingServeLaterSend>>({});
  const timersRef = useRef<Record<string, ReturnType<typeof setInterval>>>({});
  const [inFlightReleaseKeys, setInFlightReleaseKeys] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const timersMap = timersRef.current;
    return () => {
      Object.values(timersMap).forEach((t) => clearInterval(t));
    };
  }, []);

  const cancelPendingSend = (actionKey: string) => {
    const existingTimer = timersRef.current[actionKey];
    if (existingTimer) {
      clearInterval(existingTimer);
      delete timersRef.current[actionKey];
    }
    setPendingSends((prev) => {
      if (!(actionKey in prev)) return prev;
      const next = { ...prev };
      delete next[actionKey];
      return next;
    });
  };

  const startServeLaterCountdown = (
    actionKey: string,
    plateKeys: string[],
    itemName: string,
  ) => {
    if (!onReleaseHold || pendingSends[actionKey] || inFlightReleaseKeys[actionKey]) return;

    // Immediately commit to kitchen on tap so closing the drawer or React 19 batched updaters can never drop the release request.
    setInFlightReleaseKeys((prev) => ({ ...prev, [actionKey]: true }));
    void Promise.resolve(onReleaseHold(plateKeys, itemName)).finally(() => {
      setInFlightReleaseKeys((prev) => {
        const next = { ...prev };
        delete next[actionKey];
        return next;
      });
    });
  };

  // Table Move inline editing state
  const [editingOrderPlateKey, setEditingOrderPlateKey] = useState<string | null>(null);
  const [editingOrderPlateDigits, setEditingOrderPlateDigits] = useState('');
  const [editingOrderPlateLoading, setEditingOrderPlateLoading] = useState(false);

  // Call Waiter modal / action state
  const [isCallingWaiter, setIsCallingWaiter] = useState(false);
  const [waiterCallStatus, setWaiterCallStatus] = useState<string | null>(null);
  const [showWaiterReasonPicker, setShowWaiterReasonPicker] = useState(false);
  const [selectedWaiterReasons, setSelectedWaiterReasons] = useState<string[]>([]);
  const [customWaiterMessage, setCustomWaiterMessage] = useState('');

  // ── Flattened Plates Derivation ──
  const flattenedPlates = useMemo(() => {
    if (propFlattenedPlates) return propFlattenedPlates;
    return flattenPlates(sessionOrders, selectedTable, releasedHoldPlateKeys);
  }, [propFlattenedPlates, sessionOrders, selectedTable, releasedHoldPlateKeys]);

  // Strict Vertical Section Order: Served -> Preparing -> Serve Later
  const servedPlates = useMemo(
    () => filterPlatesByTab(flattenedPlates, 'SERVED'),
    [flattenedPlates],
  );
  const preparingPlates = useMemo(
    () => filterPlatesByTab(flattenedPlates, 'PREPARING'),
    [flattenedPlates],
  );
  const onHoldPlates = useMemo(
    () => filterPlatesByTab(flattenedPlates, 'ON_HOLD'),
    [flattenedPlates],
  );

  // Past sessions' orders flattened (only paid orders from earlier sessions)
  const pastFlattenedByOrder = useMemo(() => {
    return pastOrders
      .filter((ord) => ord.payment_status === 'PAID' || ord.payment_method === 'CASH_APPROVED')
      .map((ord) => ({
        order: ord,
        plates: flattenPlates([ord], ord.table_number || selectedTable, releasedHoldPlateKeys),
      }));
  }, [pastOrders, selectedTable, releasedHoldPlateKeys]);

  const togglePlateExpanded = (plateKey: string) => {
    setExpandedPlateKeys((prev) => ({
      ...prev,
      [plateKey]: !prev[plateKey],
    }));
  };

  const orderPlateValidation = useMemo(() => {
    if (!editingOrderPlateDigits.trim()) {
      return { matched: null, error: null };
    }
    const cleanDigits = sanitizeTableDigits(editingOrderPlateDigits);
    const matched = matchHotelTable(cleanDigits, outletTables);
    if (!matched) {
      return { matched: null, error: `Table "${cleanDigits}" not found in restaurant directory` };
    }
    return { matched, error: null };
  }, [editingOrderPlateDigits, outletTables]);

  const handleConfirmMoveTable = async (plate: FlattenedPlateItem, targetTable: OutletTableInfo) => {
    if (editingOrderPlateLoading) return;
    setEditingOrderPlateLoading(true);
    try {
      if (onMoveOrderPlateTable) {
        await onMoveOrderPlateTable(plate, targetTable);
      }
      setEditingOrderPlateKey(null);
      setEditingOrderPlateDigits('');
    } finally {
      setEditingOrderPlateLoading(false);
    }
  };

  const handleTriggerCallWaiter = async () => {
    const trimmedMsg = customWaiterMessage.trim();
    if (selectedWaiterReasons.length === 0 && !trimmedMsg) {
      setWaiterCallStatus('⚠️ Please select at least one option or enter a custom message.');
      setTimeout(() => setWaiterCallStatus(null), 4000);
      return;
    }
    const summary = formatWaiterCallSummary(selectedWaiterReasons, trimmedMsg);
    setIsCallingWaiter(true);
    try {
      if (onCallWaiter) {
        await onCallWaiter({
          reasons: selectedWaiterReasons,
          ...(trimmedMsg ? { message: trimmedMsg } : {}),
          summary,
        });
      }
      setSelectedWaiterReasons([]);
      setCustomWaiterMessage('');
      setShowWaiterReasonPicker(false);
      setWaiterCallStatus(
        `🔔 Staff notified for Table ${selectedTable} (${summary}). A server will assist you shortly!`,
      );
      setTimeout(() => setWaiterCallStatus(null), 5000);
    } catch (err) {
      const errorMessage =
        err instanceof Error && err.message
          ? err.message
          : 'Unable to reach staff. Please flag your server directly.';
      setWaiterCallStatus(`⚠️ ${errorMessage}`);
      setTimeout(() => setWaiterCallStatus(null), 5000);
    } finally {
      setIsCallingWaiter(false);
    }
  };

  const handleOpenPastHistory = () => {
    if (!isCustomerAuthenticated) {
      onRequireLogin?.();
      return;
    }
    setViewMode((prev) => (prev === 'PAST_HISTORY' ? 'CURRENT' : 'PAST_HISTORY'));
  };

  if (!isOpen) return null;

  const activeItemsCount = servedPlates.length + preparingPlates.length + onHoldPlates.length;

  const renderPlateCard = (plate: FlattenedPlateItem, opts?: { showReviewButton?: boolean }) => {
    const isExpanded = Boolean(expandedPlateKeys[plate.plateKey]);
    const statusBadge = getDishStatusBadge(plate.itemStatus, plate.holdStatus);
    const displayOrderNumber = plate.displayId || `ORD-${String(plate.orderNumber).padStart(4, '0')}`;
    const parentOrder =
      sessionOrders.find((o) => o.id === plate.orderId) ||
      pastOrders.find((o) => o.id === plate.orderId);

    return (
      <div
        key={plate.plateKey}
        style={{
          background: 'rgba(255, 255, 255, 0.03)',
          border: isExpanded
            ? '1px solid rgba(245, 158, 11, 0.4)'
            : '1px solid rgba(255, 255, 255, 0.08)',
          borderRadius: '12px',
          padding: '13px',
          transition: 'all 0.2s ease',
        }}
      >
        {/* Top Row: Dish & Stage Badge + Price */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '10px',
            marginBottom: '6px',
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <span
                style={{
                  fontWeight: 800,
                  fontSize: '0.94rem',
                  color: '#f8fafc',
                }}
              >
                {plate.itemName.replace(/\s*\(Half\)$/i, '').trim()}
              </span>
              {plate.totalPlatesForLine > 1 && (
                <span
                  style={{
                    background: 'rgba(255, 255, 255, 0.08)',
                    border: '1px solid rgba(255, 255, 255, 0.16)',
                    color: '#e2e8f0',
                    fontSize: '0.66rem',
                    fontWeight: 700,
                    padding: '1px 6px',
                    borderRadius: '9999px',
                  }}
                >
                  {plate.plateName} of {plate.totalPlatesForLine}
                </span>
              )}
              <span
                style={{
                  background:
                    plate.portion === 'HALF' ? 'rgba(59, 130, 246, 0.16)' : 'rgba(148, 163, 184, 0.12)',
                  border:
                    plate.portion === 'HALF'
                      ? '1px solid rgba(59, 130, 246, 0.35)'
                      : '1px solid rgba(148, 163, 184, 0.25)',
                  color: plate.portion === 'HALF' ? '#93c5fd' : '#cbd5e1',
                  fontSize: '0.66rem',
                  fontWeight: 800,
                  padding: '1px 6px',
                  borderRadius: '9999px',
                }}
              >
                {plate.portion === 'HALF' ? 'Half Plate' : 'Full Plate'}
              </span>
              {plate.isComboItem && (
                <span
                  style={{
                    background: 'rgba(249, 115, 22, 0.16)',
                    border: '1px solid rgba(249, 115, 22, 0.4)',
                    color: '#fb923c',
                    fontSize: '0.66rem',
                    fontWeight: 800,
                    padding: '1px 6px',
                    borderRadius: '9999px',
                  }}
                >
                  🍱 {plate.comboName || 'Combo'}
                </span>
              )}
              {plate.courseSequence && (
                <span
                  style={{
                    background: getCourseBadge(plate.courseSequence).bg,
                    border: `1px solid ${getCourseBadge(plate.courseSequence).border}`,
                    color: getCourseBadge(plate.courseSequence).color,
                    fontSize: '0.66rem',
                    fontWeight: 800,
                    padding: '1px 6px',
                    borderRadius: '9999px',
                  }}
                >
                  {getCourseBadge(plate.courseSequence).emoji} {getCourseBadge(plate.courseSequence).code}
                </span>
              )}
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                flexWrap: 'wrap',
                marginTop: '4px',
                fontSize: '0.72rem',
                color: '#94a3b8',
              }}
            >
              <span>{displayOrderNumber}</span>
              <span>·</span>
              <span>🪑 Table {plate.tableNumber}</span>
              <span>·</span>
              <span>🕒 {formatOrderDateTime(plate.itemCreatedAt || plate.orderCreatedAt)}</span>
              {plate.dinerLabel && (
                <>
                  <span>·</span>
                  <span style={{ color: '#38bdf8', fontWeight: 700 }}>👤 {plate.dinerLabel}</span>
                </>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px' }}>
            <span style={{ fontWeight: 800, color: '#fbbf24', fontSize: '0.92rem' }}>
              ₹{(plate.plateTotalPaise / 100).toFixed(0)}
            </span>
            <span
              className="status-badge"
              style={{
                background: statusBadge.bg,
                color: statusBadge.color,
                border: `1px solid ${statusBadge.border}`,
                fontWeight: 800,
                fontSize: '0.7rem',
                padding: '2px 8px',
                borderRadius: '9999px',
                whiteSpace: 'nowrap',
              }}
            >
              {statusBadge.label}
            </span>
          </div>
        </div>

        {/* Combo Components preview ONLY when un-decomposed single row has nested components */}
        {!plate.comboComponentItemId &&
          !plate.isLegacyPackedCombo &&
          plate.comboSelections &&
          plate.comboSelections.length > 0 && (
          <div
            style={{
              marginTop: '6px',
              marginBottom: '6px',
              padding: '7px 9px',
              borderRadius: '8px',
              background: 'rgba(245, 158, 11, 0.07)',
              border: '1px solid rgba(245, 158, 11, 0.22)',
              display: 'flex',
              flexDirection: 'column',
              gap: '3px',
            }}
          >
            <div style={{ fontSize: '0.68rem', fontWeight: 800, color: '#fbbf24' }}>
              🍱 Combo Box Contents
            </div>
            {plate.comboSelections.map((comp) => {
              const liveCompDish = menuItems.find((m) => m.id === comp.componentItemId);
              const compName = liveCompDish?.name || comp.componentName || 'Combo Item';
              return (
                <div key={comp.componentItemId} style={{ fontSize: '0.73rem', color: '#e2e8f0' }}>
                  <span
                    style={{
                      fontWeight: 700,
                      textDecoration: comp.quantity === 0 ? 'line-through' : 'none',
                      color: comp.quantity === 0 ? '#94a3b8' : '#f8fafc',
                    }}
                  >
                    {comp.quantity}× {compName}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {/* Action Row: Review (for Served), Move Table, Expand Breakdown */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            marginTop: '6px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            {opts?.showReviewButton && onReviewOrder && parentOrder && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onReviewOrder(parentOrder);
                }}
                style={{
                  background: 'rgba(245, 158, 11, 0.18)',
                  border: '1px solid rgba(245, 158, 11, 0.5)',
                  borderRadius: '7px',
                  color: '#fbbf24',
                  fontSize: '0.74rem',
                  fontWeight: 800,
                  padding: '4px 10px',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                ⭐ Rate &amp; Review
              </button>
            )}
            {plate.itemStatus !== 'SERVED' &&
              plate.orderStatus !== 'CANCELLED' &&
              !plate.isLegacyPackedCombo &&
              onMoveOrderPlateTable && (
                <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (editingOrderPlateKey === plate.plateKey) {
                    setEditingOrderPlateKey(null);
                    setEditingOrderPlateDigits('');
                  } else {
                    setEditingOrderPlateKey(plate.plateKey);
                    setEditingOrderPlateDigits(sanitizeTableDigits(plate.tableNumber));
                  }
                }}
                style={{
                  background: 'rgba(255,255,255,0.06)',
                  border: '1px solid rgba(255,255,255,0.16)',
                  borderRadius: '999px',
                  color: '#e2e8f0',
                  fontSize: '0.69rem',
                  fontWeight: 700,
                  padding: '3px 8px',
                  cursor: 'pointer',
                }}
              >
                Move Table
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => togglePlateExpanded(plate.plateKey)}
            style={{
              background: isExpanded ? 'rgba(245, 158, 11, 0.18)' : 'rgba(255, 255, 255, 0.05)',
              border: isExpanded ? '1px solid #f59e0b' : '1px solid rgba(255, 255, 255, 0.12)',
              borderRadius: '6px',
              color: isExpanded ? '#fbbf24' : '#94a3b8',
              fontSize: '0.7rem',
              fontWeight: 700,
              padding: '3px 8px',
              cursor: 'pointer',
            }}
          >
            {isExpanded ? '▲ Hide Breakdown' : '▼ Details'}
          </button>
        </div>

        {/* Inline Move Table Form */}
        {editingOrderPlateKey === plate.plateKey && (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              marginTop: '8px',
              padding: '8px 10px',
              borderRadius: '8px',
              background: 'rgba(15, 23, 42, 0.9)',
              border: '1px solid rgba(245, 158, 11, 0.35)',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                placeholder="Table #"
                value={editingOrderPlateDigits}
                onChange={(e) => setEditingOrderPlateDigits(sanitizeTableDigits(e.target.value))}
                style={{
                  width: '88px',
                  padding: '5px 8px',
                  borderRadius: '6px',
                  background: 'rgba(255,255,255,0.08)',
                  border: orderPlateValidation.error
                    ? '1px solid #ef4444'
                    : '1px solid rgba(255,255,255,0.18)',
                  color: '#fff',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                }}
              />
              <button
                type="button"
                disabled={!orderPlateValidation.matched || editingOrderPlateLoading}
                onClick={() => {
                  if (orderPlateValidation.matched) {
                    void handleConfirmMoveTable(plate, orderPlateValidation.matched);
                  }
                }}
                style={{
                  padding: '5px 10px',
                  borderRadius: '6px',
                  border: 'none',
                  background: orderPlateValidation.matched
                    ? 'linear-gradient(135deg, #f59e0b, #d97706)'
                    : 'rgba(255,255,255,0.08)',
                  color: orderPlateValidation.matched ? '#000' : '#64748b',
                  fontSize: '0.74rem',
                  fontWeight: 800,
                  cursor: orderPlateValidation.matched ? 'pointer' : 'not-allowed',
                }}
              >
                {editingOrderPlateLoading ? 'Saving...' : 'Confirm'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingOrderPlateKey(null);
                  setEditingOrderPlateDigits('');
                }}
                style={{
                  padding: '5px 8px',
                  borderRadius: '6px',
                  background: 'transparent',
                  border: '1px solid rgba(255,255,255,0.14)',
                  color: '#94a3b8',
                  fontSize: '0.72rem',
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
            </div>
            {orderPlateValidation.error && (
              <div style={{ fontSize: '0.72rem', color: '#f87171', fontWeight: 600 }}>
                {orderPlateValidation.error}
              </div>
            )}
            {orderPlateValidation.matched && (
              <div style={{ fontSize: '0.72rem', color: '#34d399', fontWeight: 600 }}>
                ✓ Moving plate to Table {orderPlateValidation.matched.table_number}
              </div>
            )}
          </div>
        )}

        {/* Expanded Price & Customisation Breakdown */}
        {isExpanded && (
          <div
            style={{
              marginTop: '10px',
              paddingTop: '10px',
              borderTop: '1px solid rgba(255, 255, 255, 0.08)',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              fontSize: '0.78rem',
              color: '#cbd5e1',
            }}
          >
            {plate.kitchenNote && (
              <div style={{ color: '#fbbf24', fontStyle: 'italic' }}>
                👨‍🍳 &ldquo;{plate.kitchenNote}&rdquo;
              </div>
            )}
            {plate.modifiers.map((mod, mIdx) => (
              <div key={mIdx} style={{ display: 'flex', justifyContent: 'space-between', color: '#93c5fd' }}>
                <span>+ {mod.name}</span>
                <span>{mod.price_paise > 0 ? `+₹${(mod.price_paise / 100).toFixed(0)}` : 'Included'}</span>
              </div>
            ))}
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, color: '#fbbf24' }}>
              <span>Plate Total (Paid {plate.paymentMethod || 'UPI'})</span>
              <span>₹{(plate.plateTotalPaise / 100).toFixed(0)}</span>
            </div>

            {(() => {
              const siblingPlates = flattenedPlates.filter(
                (p) => p.orderId === plate.orderId && p.plateKey !== plate.plateKey,
              );
              if (siblingPlates.length === 0) return null;
              return (
                <div
                  style={{
                    marginTop: '6px',
                    paddingTop: '8px',
                    borderTop: '1px dashed rgba(255, 255, 255, 0.1)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                  }}
                >
                  <div style={{ fontSize: '0.7rem', fontWeight: 800, color: '#94a3b8' }}>
                    🍽️ Other Items in {displayOrderNumber} ({siblingPlates.length})
                  </div>
                  {siblingPlates.map((sib) => {
                    const sibBadge = getDishStatusBadge(sib.itemStatus, sib.holdStatus);
                    const sameCombo =
                      Boolean(plate.comboGroupId && sib.comboGroupId === plate.comboGroupId) ||
                      Boolean(plate.comboName && sib.comboName === plate.comboName);
                    return (
                      <div
                        key={sib.plateKey}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '0.72rem',
                          padding: '4px 6px',
                          borderRadius: '6px',
                          background: sameCombo ? 'rgba(249, 115, 22, 0.08)' : 'rgba(255, 255, 255, 0.03)',
                        }}
                      >
                        <span style={{ color: '#e2e8f0' }}>
                          <strong>{sib.itemName.replace(/\s*\(Half\)$/i, '').trim()}</strong>
                          {sib.totalPlatesForLine > 1 ? ` (${sib.plateName})` : ''} ·{' '}
                          {sib.portion === 'HALF' ? 'Half' : 'Full'}
                          {sib.comboName ? ` · 🍱 ${sib.comboName}` : ''} · 🪑 Table {sib.tableNumber}
                        </span>
                        <span style={{ color: sibBadge.color, fontWeight: 700, whiteSpace: 'nowrap' }}>
                          {sibBadge.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="side-drawer-wrap" onClick={handleClose}>
      <div
        className="side-drawer-panel"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Table ${selectedTable} All Orders`}
      >
        {/* 1. Header — No manual Refresh button; Top-Right Previous Session Order History button */}
        <div
          className="drawer-header"
          style={{
            padding: '16px 20px',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <span style={{ fontSize: '1.3rem' }} aria-hidden="true">
              {viewMode === 'PAST_HISTORY' ? '🕒' : '📋'}
            </span>
            <div>
              <div
                className="drawer-title"
                style={{ fontSize: '1.05rem', fontWeight: 800, color: '#fff' }}
              >
                {viewMode === 'PAST_HISTORY' ? 'Past Session Order History' : `Table ${selectedTable} Orders`}
              </div>
              <div style={{ fontSize: '0.73rem', color: '#94a3b8', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {viewMode === 'PAST_HISTORY' ? (
                  <span>{pastFlattenedByOrder.length} previous order{pastFlattenedByOrder.length === 1 ? '' : 's'}</span>
                ) : (
                  <>
                    <span style={{ color: '#34d399', fontWeight: 700 }}>● Live</span>
                    <span>
                      · {servedPlates.length} served · {preparingPlates.length} preparing
                      {onHoldPlates.length > 0 ? ` · ${onHoldPlates.length} serve later` : ''}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            <button
              type="button"
              onClick={handleOpenPastHistory}
              style={{
                background:
                  viewMode === 'PAST_HISTORY'
                    ? 'linear-gradient(135deg, #f59e0b, #d97706)'
                    : 'rgba(255, 255, 255, 0.06)',
                border:
                  viewMode === 'PAST_HISTORY'
                    ? '1px solid #f59e0b'
                    : '1px solid rgba(255, 255, 255, 0.14)',
                borderRadius: '8px',
                color: viewMode === 'PAST_HISTORY' ? '#000' : '#e2e8f0',
                fontSize: '0.72rem',
                fontWeight: 800,
                padding: '6px 10px',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
              title="View order history from previous sessions"
            >
              {viewMode === 'PAST_HISTORY' ? '← Active Orders' : '🕒 Past Orders'}
            </button>

            <button
              type="button"
              onClick={handleClose}
              style={{
                background: 'rgba(255, 255, 255, 0.05)',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '8px',
                color: '#94a3b8',
                fontSize: '1rem',
                width: '32px',
                height: '32px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
              }}
              aria-label="Close orders drawer"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Waiter Status Notification Toast */}
        {waiterCallStatus && (
          <div
            style={{
              padding: '10px 16px',
              background: 'linear-gradient(135deg, rgba(245, 158, 11, 0.25), rgba(217, 119, 6, 0.25))',
              borderBottom: '1px solid rgba(245, 158, 11, 0.4)',
              color: '#fbbf24',
              fontSize: '0.8rem',
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <span>{waiterCallStatus}</span>
            <button
              type="button"
              onClick={() => setWaiterCallStatus(null)}
              style={{ background: 'transparent', border: 'none', color: '#fbbf24', cursor: 'pointer', fontSize: '0.9rem' }}
            >
              ✕
            </button>
          </div>
        )}

        {/* 2. Body */}
        <div className="drawer-body" style={{ padding: '16px' }}>
          {viewMode === 'PAST_HISTORY' ? (
            /* ── Previous Sessions Order History View (Authenticated Customers Only) ── */
            !isCustomerAuthenticated ? (
              <div style={{ textAlign: 'center', padding: '50px 20px', color: '#94a3b8' }}>
                <div style={{ fontSize: '2.6rem', marginBottom: '12px' }}>🔐</div>
                <h4 style={{ color: '#fff', marginBottom: '6px' }}>Sign In to View Order History</h4>
                <p style={{ fontSize: '0.84rem', marginBottom: '16px', lineHeight: 1.5 }}>
                  Sign in with your mobile number to view your past sessions&apos; orders and bills.
                </p>
                <button
                  type="button"
                  onClick={() => onRequireLogin?.()}
                  className="accordion-add-action-btn"
                  style={{ margin: '0 auto', padding: '10px 18px', fontSize: '0.84rem' }}
                >
                  Sign In to View History
                </button>
              </div>
            ) : pastFlattenedByOrder.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '50px 20px', color: '#94a3b8' }}>
                <div style={{ fontSize: '2.6rem', marginBottom: '12px' }}>🕒</div>
                <h4 style={{ color: '#fff', marginBottom: '6px' }}>No Previous Session Orders</h4>
                <p style={{ fontSize: '0.84rem', lineHeight: 1.5 }}>
                  Your past visits and previous table session orders will appear here after completion.
                </p>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                {pastFlattenedByOrder.map(({ order, plates }) => (
                  <div
                    key={order.id}
                    style={{
                      background: 'rgba(255, 255, 255, 0.03)',
                      border: '1px solid rgba(255, 255, 255, 0.08)',
                      borderRadius: '12px',
                      padding: '14px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <div style={{ fontSize: '0.88rem', fontWeight: 800, color: '#fff' }}>
                          {order.displayId || order.display_id || `ORD-${order.id.slice(0, 6).toUpperCase()}`} · Table{' '}
                          {order.table_number}
                        </div>
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                          🕒 {formatOrderDateTime(order.created_at)}
                        </div>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: '0.94rem', fontWeight: 800, color: '#fbbf24' }}>
                          ₹{(order.total_paise / 100).toFixed(0)}
                        </div>
                        {onReviewOrder && (
                          <button
                            type="button"
                            onClick={() => onReviewOrder(order)}
                            style={{
                              marginTop: '4px',
                              background: 'rgba(245, 158, 11, 0.16)',
                              border: '1px solid rgba(245, 158, 11, 0.45)',
                              color: '#fbbf24',
                              borderRadius: '6px',
                              padding: '2px 8px',
                              fontSize: '0.68rem',
                              fontWeight: 800,
                              cursor: 'pointer',
                            }}
                          >
                            ⭐ Review
                          </button>
                        )}
                      </div>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      {plates.map((plate) => (
                        <div
                          key={plate.plateKey}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            fontSize: '0.8rem',
                            color: '#cbd5e1',
                            paddingTop: '4px',
                            borderTop: '1px solid rgba(255,255,255,0.05)',
                          }}
                        >
                          <span>{plate.itemName}{plate.portion === 'HALF' ? ' (Half)' : ''}</span>
                          <span style={{ color: '#94a3b8' }}>₹{(plate.plateTotalPaise / 100).toFixed(0)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : activeItemsCount === 0 ? (
            /* Empty State: No Paid Orders in Current Session */
            <div style={{ textAlign: 'center', padding: '60px 20px', color: '#94a3b8' }}>
              <div style={{ fontSize: '3rem', marginBottom: '14px' }}>📋</div>
              <h4 style={{ color: '#fff', marginBottom: '6px' }}>No paid orders yet</h4>
              <p style={{ fontSize: '0.85rem', lineHeight: 1.5, marginBottom: '16px' }}>
                Dishes stay in your cart until paid. Once placed &amp; paid, all orders and stages appear here live!
              </p>
              <button
                type="button"
                onClick={() => {
                  handleClose();
                  if (cartLines.length > 0) setIsCartOpen(true);
                }}
                className="accordion-add-action-btn"
                style={{ margin: '0 auto', fontSize: '0.82rem', padding: '8px 16px' }}
              >
                {cartLines.length > 0 ? `View Cart (${cartItemCount} Pending)` : 'Browse Menu & Order'}
              </button>
            </div>
          ) : (
            /* ── Unified All Orders View: 1. Served -> 2. Preparing -> 3. Serve Later (disappears when empty) ── */
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              {(() => {
                const openBill = computeOpenPostpaidBill(sessionOrders);
                if (billingMode !== 'PAY_AT_END' || openBill.count === 0) return null;
                return (
                  <div
                    style={{
                      background: 'linear-gradient(135deg, rgba(245, 158, 11, 0.14), rgba(16, 185, 129, 0.1))',
                      border: '1px solid rgba(245, 158, 11, 0.45)',
                      borderRadius: '14px',
                      padding: '14px 16px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                      <div>
                        <div style={{ fontSize: '0.88rem', fontWeight: 900, color: '#fbbf24' }}>
                          🧾 Open Table Bill (Pay at End)
                        </div>
                        <div style={{ fontSize: '0.75rem', color: '#cbd5e1', marginTop: '2px' }}>
                          {openBill.count} open order{openBill.count > 1 ? 's' : ''} · Table {propSelectedTable || '--'}
                        </div>
                      </div>
                      <div style={{ fontSize: '1.25rem', fontWeight: 900, color: '#fff' }}>
                        ₹{(openBill.totalPaise / 100).toFixed(0)}
                      </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                      <button
                        type="button"
                        disabled={isPayingOpenBill || !onPayOpenTableBill}
                        onClick={() => void onPayOpenTableBill?.()}
                        style={{
                          padding: '9px 12px',
                          borderRadius: '9px',
                          border: 'none',
                          background: 'linear-gradient(135deg, #10b981, #059669)',
                          color: '#fff',
                          fontWeight: 800,
                          fontSize: '0.78rem',
                          cursor: 'pointer',
                        }}
                      >
                        {isPayingOpenBill ? 'Opening PhonePe...' : '💳 View & Pay Open Table Bill'}
                      </button>
                      <button
                        type="button"
                        disabled={isRequestingBill || !onRequestTableBill}
                        onClick={() => void onRequestTableBill?.()}
                        style={{
                          padding: '9px 12px',
                          borderRadius: '9px',
                          border: '1px solid rgba(245, 158, 11, 0.5)',
                          background: 'rgba(245, 158, 11, 0.16)',
                          color: '#fbbf24',
                          fontWeight: 800,
                          fontSize: '0.78rem',
                          cursor: 'pointer',
                        }}
                      >
                        {isRequestingBill ? 'Notifying Staff...' : '🙋 Request Bill'}
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* 1. SERVED SECTION */}
              <section
                aria-label="Served Section"
                style={{
                  background: 'rgba(16, 185, 129, 0.05)',
                  border: '1px solid rgba(16, 185, 129, 0.25)',
                  borderRadius: '14px',
                  overflow: 'hidden',
                }}
              >
                <button
                  type="button"
                  onClick={() => setSectionOpen((p) => ({ ...p, SERVED: !p.SERVED }))}
                  style={{
                    width: '100%',
                    padding: '12px 14px',
                    background: 'rgba(16, 185, 129, 0.1)',
                    border: 'none',
                    color: '#34d399',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    cursor: 'pointer',
                    fontWeight: 800,
                    fontSize: '0.88rem',
                  }}
                >
                  <span>🍽️ Served ({servedPlates.length})</span>
                  <span>{sectionOpen.SERVED ? '▲' : '▼'}</span>
                </button>
                {sectionOpen.SERVED && (
                  <div style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {servedPlates.length === 0 ? (
                      <div style={{ fontSize: '0.78rem', color: '#94a3b8', textAlign: 'center', padding: '8px' }}>
                        Dishes served to your table will appear here.
                      </div>
                    ) : (
                      servedPlates.map((plate) => renderPlateCard(plate, { showReviewButton: true }))
                    )}
                  </div>
                )}
              </section>

              {/* 2. PREPARING SECTION */}
              <section
                aria-label="Preparing Section"
                style={{
                  background: 'rgba(245, 158, 11, 0.05)',
                  border: '1px solid rgba(245, 158, 11, 0.28)',
                  borderRadius: '14px',
                  overflow: 'hidden',
                }}
              >
                <button
                  type="button"
                  onClick={() => setSectionOpen((p) => ({ ...p, PREPARING: !p.PREPARING }))}
                  style={{
                    width: '100%',
                    padding: '12px 14px',
                    background: 'rgba(245, 158, 11, 0.12)',
                    border: 'none',
                    color: '#fbbf24',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    cursor: 'pointer',
                    fontWeight: 800,
                    fontSize: '0.88rem',
                  }}
                >
                  <span>🍳 Preparing ({preparingPlates.length})</span>
                  <span>{sectionOpen.PREPARING ? '▲' : '▼'}</span>
                </button>
                {sectionOpen.PREPARING && (
                  <div style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {preparingPlates.length === 0 ? (
                      <div style={{ fontSize: '0.78rem', color: '#94a3b8', textAlign: 'center', padding: '8px' }}>
                        No dishes currently in the kitchen queue.
                      </div>
                    ) : (
                      preparingPlates.map((plate) => renderPlateCard(plate))
                    )}
                  </div>
                )}
              </section>

              {/* 3. SERVE LATER SECTION (Completely disappears when empty!) */}
              {onHoldPlates.length > 0 && (
                <section
                  aria-label="Serve Later Section"
                  style={{
                    background: 'rgba(139, 92, 246, 0.06)',
                    border: '1.5px solid rgba(139, 92, 246, 0.35)',
                    borderRadius: '14px',
                    overflow: 'hidden',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setSectionOpen((p) => ({ ...p, SERVE_LATER: !p.SERVE_LATER }))}
                    style={{
                      width: '100%',
                      padding: '12px 14px',
                      background: 'rgba(139, 92, 246, 0.14)',
                      border: 'none',
                      color: '#c4b5fd',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      cursor: 'pointer',
                      fontWeight: 800,
                      fontSize: '0.88rem',
                    }}
                  >
                    <span>🍨 Serve Later ({onHoldPlates.length})</span>
                    <span>{sectionOpen.SERVE_LATER ? '▲' : '▼'}</span>
                  </button>
                  {sectionOpen.SERVE_LATER && (
                    <div style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      {(() => {
                        const groupedByItem: Record<string, FlattenedPlateItem[]> = {};
                        onHoldPlates.forEach((plate) => {
                          const existing = groupedByItem[plate.itemId];
                          if (!existing) {
                            groupedByItem[plate.itemId] = [plate];
                          } else {
                            existing.push(plate);
                          }
                        });

                        return Object.entries(groupedByItem).map(([itemId, itemPlates]) => {
                          const firstPlate = itemPlates[0];
                          if (!firstPlate) return null;
                          const totalQty = itemPlates.length;
                          const totalPaise = itemPlates.reduce((s, p) => s + p.plateTotalPaise, 0);
                          const allPlateKeys = itemPlates.map((p) => p.plateKey);
                          const groupActionKey = `group:${itemId}`;
                          const pendingGroup = pendingSends[groupActionKey];
                          const isSendingGroup = Boolean(inFlightReleaseKeys[groupActionKey]);

                          return (
                            <div
                              key={itemId}
                              style={{
                                background: 'rgba(15, 23, 42, 0.55)',
                                border: '1px solid rgba(139, 92, 246, 0.3)',
                                borderRadius: '12px',
                                padding: '13px',
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'flex-start',
                                  marginBottom: '8px',
                                }}
                              >
                                <div>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                    <span style={{ fontWeight: 800, fontSize: '0.94rem', color: '#f8fafc' }}>
                                      {totalQty > 1 ? `${totalQty}× ` : ''}
                                      {firstPlate.itemName.replace(/\s*\(Half\)$/i, '').trim()}
                                    </span>
                                    <span
                                      style={{
                                        background:
                                          firstPlate.portion === 'HALF'
                                            ? 'rgba(59, 130, 246, 0.16)'
                                            : 'rgba(148, 163, 184, 0.12)',
                                        color: firstPlate.portion === 'HALF' ? '#93c5fd' : '#cbd5e1',
                                        fontSize: '0.64rem',
                                        fontWeight: 800,
                                        padding: '1px 6px',
                                        borderRadius: '9999px',
                                      }}
                                    >
                                      {firstPlate.portion === 'HALF' ? 'Half Plate' : 'Full Plate'}
                                    </span>
                                    {firstPlate.isComboItem && (
                                      <span
                                        style={{
                                          background: 'rgba(249, 115, 22, 0.16)',
                                          border: '1px solid rgba(249, 115, 22, 0.4)',
                                          color: '#fb923c',
                                          fontSize: '0.64rem',
                                          fontWeight: 800,
                                          padding: '1px 6px',
                                          borderRadius: '9999px',
                                        }}
                                      >
                                        🍱 {firstPlate.comboName || 'Combo'}
                                      </span>
                                    )}
                                  </div>
                                  <div style={{ fontSize: '0.72rem', color: '#a78bfa', marginTop: '2px' }}>
                                    ⏳ Held for later — tap Proceed when you want this sent to the kitchen
                                  </div>
                                  <div style={{ fontSize: '0.7rem', color: '#94a3b8', marginTop: '2px' }}>
                                    🕒 {formatOrderDateTime(firstPlate.itemCreatedAt || firstPlate.orderCreatedAt)} ·{' '}
                                    {firstPlate.displayId || `ORD-${firstPlate.orderNumber}`}
                                  </div>
                                </div>
                                <span style={{ fontWeight: 800, color: '#c4b5fd', fontSize: '0.9rem' }}>
                                  ₹{(totalPaise / 100).toFixed(0)}
                                </span>
                              </div>

                              {itemPlates.length > 1 && (
                                <div
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: '6px',
                                    marginBottom: '10px',
                                    padding: '8px',
                                    borderRadius: '8px',
                                    background: 'rgba(139, 92, 246, 0.06)',
                                  }}
                                >
                                  {itemPlates.map((plate, idx) => {
                                    const plateActionKey = `plate:${plate.plateKey}`;
                                    const pendingPlate = pendingSends[plateActionKey];
                                    const isSendingPlate = Boolean(inFlightReleaseKeys[plateActionKey]);
                                    return (
                                      <div key={plate.plateKey} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                        <div
                                          style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            alignItems: 'center',
                                            fontSize: '0.78rem',
                                          }}
                                        >
                                          <span style={{ color: '#e2e8f0' }}>
                                            Plate {idx + 1}
                                            {plate.kitchenNote ? ` · ${plate.kitchenNote}` : ''}
                                          </span>
                                          {onReleaseHold && !pendingGroup && (
                                            <button
                                              type="button"
                                              disabled={Boolean(pendingPlate) || isSendingPlate}
                                              onClick={() =>
                                                startServeLaterCountdown(
                                                  plateActionKey,
                                                  [plate.plateKey],
                                                  firstPlate.itemName,
                                                )
                                              }
                                              style={{
                                                background: 'rgba(139, 92, 246, 0.24)',
                                                border: '1px solid rgba(139, 92, 246, 0.5)',
                                                borderRadius: '6px',
                                                color: '#e9d5ff',
                                                fontSize: '0.7rem',
                                                fontWeight: 800,
                                                padding: '3px 8px',
                                                cursor: 'pointer',
                                              }}
                                            >
                                              {isSendingPlate ? 'Sending...' : 'Proceed →'}
                                            </button>
                                          )}
                                        </div>
                                        {pendingPlate && (
                                          <div
                                            style={{
                                              display: 'flex',
                                              alignItems: 'center',
                                              justifyContent: 'space-between',
                                              gap: '8px',
                                              padding: '5px 8px',
                                              borderRadius: '6px',
                                              background: 'rgba(245, 158, 11, 0.14)',
                                              border: '1px solid rgba(245, 158, 11, 0.4)',
                                              fontSize: '0.72rem',
                                              color: '#fbbf24',
                                              fontWeight: 700,
                                            }}
                                          >
                                            <span>Sending to kitchen ({pendingPlate.secondsLeft}s)...</span>
                                            <button
                                              type="button"
                                              onClick={() => cancelPendingSend(plateActionKey)}
                                              style={{
                                                background: '#ef4444',
                                                color: '#fff',
                                                border: 'none',
                                                borderRadius: '5px',
                                                padding: '2px 8px',
                                                fontSize: '0.7rem',
                                                fontWeight: 800,
                                                cursor: 'pointer',
                                              }}
                                            >
                                              Undo
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}

                              {onReleaseHold && (
                                <div>
                                  <button
                                    type="button"
                                    disabled={Boolean(pendingGroup) || isSendingGroup}
                                    onClick={() =>
                                      startServeLaterCountdown(
                                        groupActionKey,
                                        allPlateKeys,
                                        firstPlate.itemName,
                                      )
                                    }
                                    style={{
                                      width: '100%',
                                      background:
                                        pendingGroup || isSendingGroup
                                          ? 'rgba(109, 40, 217, 0.45)'
                                          : 'linear-gradient(135deg, #7c3aed, #6d28d9)',
                                      color: '#fff',
                                      border: 'none',
                                      borderRadius: '10px',
                                      padding: '10px 14px',
                                      fontWeight: 800,
                                      fontSize: '0.86rem',
                                      cursor: pendingGroup || isSendingGroup ? 'not-allowed' : 'pointer',
                                    }}
                                  >
                                    {isSendingGroup
                                      ? 'Sending to kitchen...'
                                      : totalQty > 1
                                      ? `Proceed & Send All (${totalQty} plates) to Kitchen`
                                      : 'Proceed & Send to Kitchen'}
                                  </button>

                                  {pendingGroup && (
                                    <div
                                      style={{
                                        marginTop: '8px',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: '10px',
                                        padding: '8px 12px',
                                        borderRadius: '8px',
                                        background: 'rgba(245, 158, 11, 0.14)',
                                        border: '1px solid rgba(245, 158, 11, 0.45)',
                                        fontSize: '0.78rem',
                                        fontWeight: 800,
                                        color: '#fbbf24',
                                      }}
                                    >
                                      <span>Sending to kitchen · {pendingGroup.secondsLeft}s</span>
                                      <button
                                        type="button"
                                        onClick={() => cancelPendingSend(groupActionKey)}
                                        style={{
                                          background: '#ef4444',
                                          color: '#fff',
                                          border: 'none',
                                          borderRadius: '6px',
                                          padding: '4px 12px',
                                          fontSize: '0.74rem',
                                          fontWeight: 800,
                                          cursor: 'pointer',
                                        }}
                                      >
                                        Undo
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        });
                      })()}
                    </div>
                  )}
                </section>
              )}
            </div>
          )}
        </div>

        {/* 3. Footer */}
        <div
          className="drawer-footer"
          style={{ padding: '14px 16px', borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <button
              type="button"
              className="accordion-add-action-btn"
              onClick={() => {
                if (onOrderMore) {
                  onOrderMore();
                } else {
                  handleClose();
                }
              }}
              style={{ width: '100%', margin: 0 }}
            >
              🍽️ Order More Dishes
            </button>

            <div>
              {showWaiterReasonPicker ? (
                <div
                  style={{
                    background: 'rgba(15, 23, 42, 0.95)',
                    border: '1px solid rgba(245, 158, 11, 0.3)',
                    borderRadius: '10px',
                    padding: '12px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div
                    style={{
                      fontSize: '0.74rem',
                      fontWeight: 800,
                      color: '#fbbf24',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <span>🔔 SELECT SERVICE REQUESTS (MULTI-SELECT):</span>
                    <button
                      type="button"
                      onClick={() => {
                        setShowWaiterReasonPicker(false);
                        setSelectedWaiterReasons([]);
                        setCustomWaiterMessage('');
                      }}
                      style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: '0.76rem' }}
                    >
                      Cancel
                    </button>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '6px' }}>
                    {WAITER_SERVICE_OPTIONS.map((option) => {
                      const isSelected = selectedWaiterReasons.includes(option);
                      return (
                        <button
                          key={option}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() =>
                            setSelectedWaiterReasons((prev) => toggleWaiterServiceReason(prev, option))
                          }
                          style={{
                            padding: '8px 10px',
                            borderRadius: '8px',
                            background: isSelected
                              ? 'rgba(245, 158, 11, 0.2)'
                              : 'rgba(255, 255, 255, 0.06)',
                            border: isSelected
                              ? '1.5px solid #f59e0b'
                              : '1px solid rgba(255, 255, 255, 0.1)',
                            color: isSelected ? '#fde68a' : '#fff',
                            fontSize: '0.76rem',
                            cursor: 'pointer',
                            fontWeight: isSelected ? 800 : 600,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '5px',
                          }}
                        >
                          {isSelected && <span>✓</span>}
                          <span>{option}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label
                      htmlFor="waiter-custom-message-input"
                      style={{ fontSize: '0.72rem', fontWeight: 700, color: '#cbd5e1' }}
                    >
                      Message to Waiter (optional):
                    </label>
                    <textarea
                      id="waiter-custom-message-input"
                      data-testid="waiter-custom-message-input"
                      className="waiter-message-textarea"
                      rows={2}
                      maxLength={300}
                      placeholder="Message to waiter"
                      value={customWaiterMessage}
                      onChange={(e) => setCustomWaiterMessage(e.target.value)}
                      style={{
                        width: '100%',
                        padding: '8px 10px',
                        borderRadius: '8px',
                        background: 'rgba(0, 0, 0, 0.35)',
                        border: '1px solid rgba(255, 255, 255, 0.16)',
                        color: '#e2e8f0',
                        fontSize: '0.78rem',
                        resize: 'vertical',
                        boxSizing: 'border-box',
                        outline: 'none',
                      }}
                    />
                  </div>

                  <button
                    type="button"
                    data-testid="submit-waiter-call-btn"
                    disabled={
                      isCallingWaiter ||
                      (selectedWaiterReasons.length === 0 && !customWaiterMessage.trim())
                    }
                    onClick={() => void handleTriggerCallWaiter()}
                    style={{
                      width: '100%',
                      padding: '9px 14px',
                      borderRadius: '8px',
                      border: 'none',
                      background:
                        isCallingWaiter ||
                        (selectedWaiterReasons.length === 0 && !customWaiterMessage.trim())
                          ? 'rgba(255, 255, 255, 0.08)'
                          : 'linear-gradient(135deg, #f59e0b, #ea580c)',
                      color:
                        isCallingWaiter ||
                        (selectedWaiterReasons.length === 0 && !customWaiterMessage.trim())
                          ? '#64748b'
                          : '#000',
                      fontSize: '0.8rem',
                      fontWeight: 800,
                      cursor:
                        isCallingWaiter ||
                        (selectedWaiterReasons.length === 0 && !customWaiterMessage.trim())
                          ? 'not-allowed'
                          : 'pointer',
                    }}
                  >
                    {isCallingWaiter ? 'Notifying Waiter...' : '🔔 Send Request to Waiter'}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="orders-call-waiter-btn"
                  onClick={() => {
                    if (onOpenTableService) {
                      onOpenTableService();
                    } else {
                      setShowWaiterReasonPicker(true);
                    }
                  }}
                  disabled={isCallingWaiter}
                  style={{
                    width: '100%',
                    padding: '9px 14px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.06)',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    color: '#e2e8f0',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: isCallingWaiter ? 'wait' : 'pointer',
                  }}
                >
                  🔔 {isCallingWaiter
                    ? 'Calling Server...'
                    : activeServiceCallCount > 0
                      ? `Call Waiter / Table Service (${activeServiceCallCount} active)`
                      : 'Call Waiter / Request Staff Assistance'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
export default OrdersHistoryView;
