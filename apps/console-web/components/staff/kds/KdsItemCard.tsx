'use client';

import React, { useState } from 'react';
import type { KdsItemTicket } from '../../../app/lib/restaurant-db';
import { useStaffStore } from '../../../store/useStaffStore';
import { consoleAuthFetch } from '../../../app/lib/auth-client';
import {
  getCourseSequenceBadge,
  getFireUrgency,
  formatOriginBadge,
  computeSlaState,
  classifyKdsItemCustomizations,
  canStaffMarkItemServed,
  type KdsVisibleCustomization,
} from './kds-utils';

export { formatOriginBadge };

export interface KdsItemCardProps {
  ticket: KdsItemTicket;
  nowMs?: number;
  orderItemsCount?: number;
  currentUserRole?: string | null;
  kitchenCanMarkServed?: boolean;
  onInspectOrder?: (orderId: string, focusItemId: string) => void;
  onTransitionItem?: (
    orderId: string,
    itemId: string,
    nextStatus: 'PREPARING' | 'READY' | 'SERVED',
  ) => void | Promise<void>;
  onFireEarly?: (orderId: string, itemId: string) => void | Promise<void>;
  onVoidItem?: (orderId: string, itemId: string, reason: string) => boolean | void | Promise<boolean | void>;
  onPrintKot?: (orderId: string, itemId?: string, stationId?: string | null) => void | Promise<void>;
  canVoidItem?: boolean;
  canPrintKot?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

function formatCompactOriginPill(ticket: KdsItemTicket): {
  label: string;
  bg: string;
  color: string;
  border: string;
} {
  if (ticket.orderType === 'TAKEAWAY') {
    return {
      label: 'TAKEAWAY',
      bg: 'rgba(249, 115, 22, 0.14)',
      color: '#fdba74',
      border: 'rgba(249, 115, 22, 0.4)',
    };
  }

  const rawTbl = (ticket.tableNumber || '').trim();
  const shortTbl = !rawTbl || rawTbl === '--'
    ? '--'
    : /^T/i.test(rawTbl)
      ? rawTbl.toUpperCase()
      : /^\d+[A-Z]?$/i.test(rawTbl)
        ? `T${rawTbl.toUpperCase()}`
        : rawTbl;

  if (ticket.orderType === 'PRE_BOOK_DINE_IN') {
    return {
      label: shortTbl !== '--' ? `PRE·${shortTbl}` : 'PRE-BOOK',
      bg: 'rgba(168, 85, 247, 0.15)',
      color: '#d8b4fe',
      border: 'rgba(168, 85, 247, 0.42)',
    };
  }

  return {
    label: shortTbl,
    bg: 'rgba(148, 163, 184, 0.14)',
    color: '#e2e8f0',
    border: 'rgba(148, 163, 184, 0.35)',
  };
}

function formatShortTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function getCustomizationPillStyle(item: KdsVisibleCustomization): {
  prefix: string;
  bg: string;
  border: string;
  color: string;
} {
  switch (item.kind) {
    case 'SPICE':
      return {
        prefix: '🌶️ ',
        bg: 'rgba(249, 115, 22, 0.16)',
        border: 'rgba(249, 115, 22, 0.42)',
        color: '#fdba74',
      };
    case 'DIETARY':
      return {
        prefix: '🌿 ',
        bg: 'rgba(16, 185, 129, 0.16)',
        border: 'rgba(16, 185, 129, 0.42)',
        color: '#6ee7b7',
      };
    case 'ADDON':
      return {
        prefix: '+ ',
        bg: 'rgba(56, 189, 248, 0.14)',
        border: 'rgba(56, 189, 248, 0.38)',
        color: '#7dd3fc',
      };
    case 'PREP':
    default:
      return {
        prefix: '',
        bg: 'rgba(148, 163, 184, 0.14)',
        border: 'rgba(148, 163, 184, 0.32)',
        color: '#e2e8f0',
      };
  }
}

export function KdsItemCard({
  ticket,
  nowMs = Date.now(),
  orderItemsCount,
  currentUserRole,
  kitchenCanMarkServed = false,
  onInspectOrder,
  onTransitionItem,
  onFireEarly,
  onVoidItem,
  onPrintKot,
  canVoidItem = true,
  canPrintKot = false,
  className,
  style,
}: KdsItemCardProps) {
  const updateKdsItemStatus = useStaffStore((s) => s.updateKdsItemStatus);
  const showStaffToast = useStaffStore((s) => s.showStaffToast);
  const [isMutating, setIsMutating] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [showVoidModal, setShowVoidModal] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [voidError, setVoidError] = useState('');

  const urgency = getFireUrgency(ticket.targetFireAt, ticket.holdStatus, nowMs);
  const sla = computeSlaState(ticket, nowMs);
  const courseBadge = getCourseSequenceBadge(ticket.courseSequence);
  const origin = formatOriginBadge(ticket);
  const compactOrigin = formatCompactOriginPill(ticket);
  const classified = classifyKdsItemCustomizations(ticket);

  const isCooking = ticket.itemStatus === 'PREPARING';
  const isReady = ticket.itemStatus === 'READY';
  const isQueued = !isCooking && !isReady;
  const isHeld = ticket.holdStatus === 'SERVE_LATER_HOLD' || ticket.holdStatus === 'SCHEDULED_WAIT';
  const slaColor =
    sla.severity === 'RED' ? '#ef4444' : sla.severity === 'AMBER' ? '#f59e0b' : '#10b981';

  const compactTimerPill = (() => {
    if (isHeld) {
      return {
        text: urgency.label,
        bg: urgency.bg,
        border: urgency.border,
        color: urgency.color,
      };
    }
    if (sla.severity === 'RED') {
      const overMins = Math.max(1, sla.elapsedMinutes - sla.targetMinutes);
      return {
        text: `🔥 +${overMins}m`,
        bg: 'rgba(239, 68, 68, 0.2)',
        border: 'rgba(239, 68, 68, 0.55)',
        color: '#fca5a5',
      };
    }
    if (sla.severity === 'AMBER') {
      return {
        text: `${sla.elapsedMinutes}m / ${sla.targetMinutes}m`,
        bg: 'rgba(245, 158, 11, 0.16)',
        border: 'rgba(245, 158, 11, 0.48)',
        color: '#fcd34d',
      };
    }
    return {
      text: `${sla.elapsedMinutes}m / ${sla.targetMinutes}m`,
      bg: 'rgba(16, 185, 129, 0.14)',
      border: 'rgba(16, 185, 129, 0.42)',
      color: '#6ee7b7',
    };
  })();

  const handleTransition = async () => {
    if (isMutating) return;
    setIsMutating(true);

    let nextStatus: 'PREPARING' | 'READY' | 'SERVED' = 'PREPARING';
    if (ticket.itemStatus === 'PREPARING') {
      nextStatus = 'READY';
    } else if (ticket.itemStatus === 'READY') {
      nextStatus = 'SERVED';
    }

    try {
      if (onTransitionItem) {
        await onTransitionItem(ticket.orderId, ticket.itemId, nextStatus);
      } else {
        updateKdsItemStatus(ticket.itemId, nextStatus, 'RELEASED');
        const res = await consoleAuthFetch(
          `/api/v1/console/orders/${ticket.orderId}/items/${ticket.itemId}/status`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: nextStatus }),
          },
        );
        if (!res.ok) {
          if (res.status === 409 || res.status === 403) {
            let msg =
              res.status === 403
                ? 'Kitchen staff cannot mark dishes served for this outlet. Wait for Captain pickup on Food Pass.'
                : 'Item already claimed by another chef';
            try {
              const body = await res.json();
              if (body?.message || body?.detail) msg = body.message || body.detail;
            } catch {}
            showStaffToast(`⚠️ ${msg}`);
            return;
          }
          showStaffToast(`Failed to update item: HTTP ${res.status}`);
          return;
        }
      }

      showStaffToast(
        nextStatus === 'PREPARING'
          ? `🍳 Cooking: ${ticket.quantity}× ${ticket.dishName}`
          : nextStatus === 'READY'
            ? `🍽️ Plated & Ready: ${ticket.dishName} on pass`
            : `✓ Served: ${ticket.dishName}`,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update item';
      showStaffToast(`⚠️ ${msg}`);
    } finally {
      setIsMutating(false);
    }
  };

  const handleReleaseHeldItem = async () => {
    if (isMutating) return;
    setIsMutating(true);

    try {
      if (onFireEarly) {
        await onFireEarly(ticket.orderId, ticket.itemId);
      } else {
        updateKdsItemStatus(ticket.itemId, 'CONFIRMED', 'RELEASED');
        const res = await consoleAuthFetch(
          `/api/v1/console/orders/${ticket.orderId}/serve-later/release`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ itemId: ticket.itemId }),
          },
        );
        if (!res.ok) {
          if (res.status === 409) {
            showStaffToast('⚠️ Cannot prepare an unpaid order: Order is not paid');
            return;
          }
          showStaffToast(`Failed to fire item: HTTP ${res.status}`);
          return;
        }
      }
      showStaffToast(`🔥 Fired to active queue: ${ticket.dishName}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to fire item';
      showStaffToast(`⚠️ ${msg}`);
    } finally {
      setIsMutating(false);
    }
  };

  const handleConfirmVoid = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = voidReason.trim();
    if (trimmed.length < 5) {
      setVoidError('Enter a reason of at least 5 characters.');
      return;
    }
    if (isMutating) return;
    setIsMutating(true);
    setVoidError('');
    try {
      if (onVoidItem) {
        const ok = await onVoidItem(ticket.orderId, ticket.itemId, trimmed);
        if (ok === false) {
          setVoidError('Could not void dish. Check reason or permissions.');
          return;
        }
      } else {
        const res = await consoleAuthFetch(
          `/api/v1/console/orders/${ticket.orderId}/items/${ticket.itemId}/void`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: trimmed }),
          },
        );
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          setVoidError(err?.detail || err?.message || `HTTP ${res.status}`);
          return;
        }
        updateKdsItemStatus(ticket.itemId, 'CANCELLED', ticket.holdStatus);
        showStaffToast(`🗑️ Voided: ${ticket.dishName}`);
      }
      setShowVoidModal(false);
      setVoidReason('');
    } catch (err: unknown) {
      setVoidError(err instanceof Error ? err.message : 'Network error voiding item');
    } finally {
      setIsMutating(false);
    }
  };

  const firedTime = formatShortTime(ticket.firedAt);
  const startedTime = formatShortTime(ticket.startedAt);
  const displayOrderCode =
    ticket.displayId ||
    ticket.orderDisplayId ||
    (ticket.orderNumber
      ? `ORD-${String(ticket.orderNumber).padStart(4, '0')}`
      : ticket.orderId.slice(0, 6).toUpperCase());

  const hasStandardOnly =
    classified.allergens.length === 0 &&
    classified.visibleCustomizations.length === 0 &&
    !classified.freeTextNote &&
    !classified.releasedFromServeLater;

  const hasLegacyComboSelections =
    !ticket.comboComponentItemId &&
    Array.isArray(ticket.comboSelections) &&
    ticket.comboSelections.length > 0;

  return (
    <div
      className={`kds-item-card ${urgency.pulse ? 'kds-card-pulse' : ''} ${className || ''}`}
      style={{
        background: 'var(--bg-surface, #1e222b)',
        border: urgency.isOverdue
          ? '2px solid #ef4444'
          : urgency.isFireNow
            ? '1.5px solid rgba(239, 68, 68, 0.6)'
            : isCooking
              ? '1.5px solid rgba(245, 158, 11, 0.5)'
              : isReady
                ? '1.5px solid rgba(16, 185, 129, 0.5)'
                : '1px solid rgba(255, 255, 255, 0.1)',
        borderRadius: '12px',
        padding: '13px 14px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '9px',
        boxShadow: urgency.isOverdue
          ? '0 0 16px rgba(239, 68, 68, 0.28)'
          : '0 4px 12px rgba(0, 0, 0, 0.25)',
        position: 'relative',
        overflow: 'hidden',
        transition: 'all 0.2s ease',
        ...style,
      }}
      data-item-id={ticket.itemId}
      data-order-id={ticket.orderId}
    >
      {/* ── Thin 3px Top SLA Edge Strip ── */}
      {!isHeld && (
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: '3px',
            background: 'rgba(255, 255, 255, 0.06)',
          }}
        >
          <div
            style={{
              height: '100%',
              width: `${Math.min(100, Math.max(6, sla.percentUsed))}%`,
              background: slaColor,
              transition: 'width 0.3s ease, background 0.3s ease',
            }}
          />
        </div>
      )}

      {/* ── 1. Top Row: Bold Qty + Dish Title + Non-Default Portion + Compact Timer Pill ── */}
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '8px',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: '7px',
            flexWrap: 'wrap',
            minWidth: 0,
            flex: 1,
          }}
        >
          <span
            style={{
              fontSize: '1.22rem',
              fontWeight: 900,
              color: urgency.isOverdue ? '#f87171' : '#38bdf8',
              lineHeight: 1.15,
              flexShrink: 0,
            }}
          >
            {ticket.quantity}×
          </span>
          <span
            style={{
              fontSize: '1.04rem',
              fontWeight: 800,
              color: '#f8fafc',
              lineHeight: 1.25,
            }}
          >
            {ticket.dishName}
          </span>
          {classified.portionBadge && (
            <span
              style={{
                background: 'rgba(245, 158, 11, 0.18)',
                border: '1px solid rgba(245, 158, 11, 0.45)',
                color: '#fcd34d',
                fontSize: '0.68rem',
                fontWeight: 900,
                padding: '1px 6px',
                borderRadius: '4px',
                letterSpacing: '0.04em',
                alignSelf: 'center',
              }}
            >
              {classified.portionBadge}
            </span>
          )}
        </div>

        <span
          style={{
            background: compactTimerPill.bg,
            border: `1px solid ${compactTimerPill.border}`,
            color: compactTimerPill.color,
            fontSize: '0.73rem',
            fontWeight: 800,
            padding: '2px 7px',
            borderRadius: '6px',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          {compactTimerPill.text}
        </span>
      </div>

      {/* ── 2. Conditional Allergy Alert Banner (Never Collapsed) ── */}
      {classified.allergens.length > 0 && (
        <div
          style={{
            background: 'rgba(220, 38, 38, 0.24)',
            border: '1.5px solid #ef4444',
            color: '#fecaca',
            borderRadius: '8px',
            padding: '6px 10px',
            fontSize: '0.8rem',
            fontWeight: 900,
            letterSpacing: '0.02em',
          }}
        >
          ⚠️ ALLERGY: {classified.allergens.join(', ')}
        </div>
      )}

      {/* ── 3. Exception-Only Customizations & Customer Note Strip ── */}
      {hasStandardOnly ? (
        <div
          style={{
            fontSize: '0.76rem',
            color: '#64748b',
            fontStyle: 'italic',
            lineHeight: 1.3,
          }}
        >
          Standard recipe
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {(classified.releasedFromServeLater || classified.visibleCustomizations.length > 0) && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', alignItems: 'center' }}>
              {classified.releasedFromServeLater && (
                <span
                  style={{
                    background: 'rgba(168, 85, 247, 0.18)',
                    border: '1px solid rgba(168, 85, 247, 0.45)',
                    color: '#d8b4fe',
                    fontSize: '0.72rem',
                    fontWeight: 800,
                    padding: '2px 7px',
                    borderRadius: '999px',
                  }}
                >
                  🔥 Fired from Serve Later
                </span>
              )}
              {classified.visibleCustomizations.map((cust, idx) => {
                const pillStyle = getCustomizationPillStyle(cust);
                return (
                  <span
                    key={`${cust.kind}-${cust.label}-${idx}`}
                    style={{
                      background: pillStyle.bg,
                      border: `1px solid ${pillStyle.border}`,
                      color: pillStyle.color,
                      fontSize: '0.74rem',
                      fontWeight: 700,
                      padding: '2px 8px',
                      borderRadius: '999px',
                    }}
                  >
                    {pillStyle.prefix}
                    {cust.label}
                  </span>
                );
              })}
            </div>
          )}

          {classified.freeTextNote && (
            <div
              style={{
                background: 'rgba(245, 158, 11, 0.12)',
                border: '1px solid rgba(245, 158, 11, 0.35)',
                color: '#fde68a',
                borderRadius: '6px',
                padding: '5px 8px',
                fontSize: '0.78rem',
                fontWeight: 700,
                lineHeight: 1.35,
              }}
            >
              ↳ {classified.freeTextNote}
            </div>
          )}
        </div>
      )}

      {/* ── 4. Bottom Action Row: Primary 1-Tap Action + Short Table Pill + Details Toggle ── */}
      <div style={{ marginTop: 'auto', display: 'flex', gap: '6px', alignItems: 'stretch' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          {isHeld ? (
            <button
              type="button"
              disabled={isMutating}
              onClick={handleReleaseHeldItem}
              style={{
                width: '100%',
                padding: '9px 12px',
                borderRadius: '8px',
                border: 'none',
                background: 'linear-gradient(135deg, #a855f7, #7c3aed)',
                color: '#ffffff',
                fontWeight: 800,
                fontSize: '0.84rem',
                cursor: isMutating ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                boxShadow: '0 2px 8px rgba(168, 85, 247, 0.28)',
                opacity: isMutating ? 0.7 : 1,
              }}
            >
              {isMutating ? 'Processing...' : '🔥 Fire Held Dish Now'}
            </button>
          ) : isQueued ? (
            <button
              type="button"
              disabled={isMutating}
              onClick={handleTransition}
              style={{
                width: '100%',
                padding: '9px 12px',
                borderRadius: '8px',
                border: 'none',
                background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                color: '#ffffff',
                fontWeight: 800,
                fontSize: '0.84rem',
                cursor: isMutating ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                boxShadow: '0 2px 8px rgba(245, 158, 11, 0.28)',
                opacity: isMutating ? 0.7 : 1,
              }}
            >
              {isMutating ? 'Updating...' : '🍳 Start Cooking'}
            </button>
          ) : isCooking ? (
            <button
              type="button"
              disabled={isMutating}
              onClick={handleTransition}
              style={{
                width: '100%',
                padding: '9px 12px',
                borderRadius: '8px',
                border: 'none',
                background: 'linear-gradient(135deg, #10b981, #059669)',
                color: '#ffffff',
                fontWeight: 800,
                fontSize: '0.84rem',
                cursor: isMutating ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                boxShadow: '0 2px 8px rgba(16, 185, 129, 0.28)',
                opacity: isMutating ? 0.7 : 1,
              }}
            >
              {isMutating ? 'Plating...' : '🍽️ Plated & Ready'}
            </button>
          ) : canStaffMarkItemServed(currentUserRole, kitchenCanMarkServed) ? (
            <button
              type="button"
              disabled={isMutating}
              onClick={handleTransition}
              style={{
                width: '100%',
                padding: '9px 12px',
                borderRadius: '8px',
                border: '1px solid rgba(16, 185, 129, 0.45)',
                background: 'rgba(16, 185, 129, 0.16)',
                color: '#34d399',
                fontWeight: 800,
                fontSize: '0.82rem',
                cursor: isMutating ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
              }}
            >
              {isMutating ? 'Updating...' : '✓ Mark Served'}
            </button>
          ) : (
            <div
              style={{
                width: '100%',
                padding: '9px 12px',
                borderRadius: '8px',
                border: '1px solid rgba(16, 185, 129, 0.3)',
                background: 'rgba(16, 185, 129, 0.08)',
                color: '#6ee7b7',
                fontWeight: 700,
                fontSize: '0.78rem',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                textAlign: 'center',
              }}
            >
              ⏳ Waiting for Captain Pickup
            </div>
          )}
        </div>

        <span
          title={origin.text}
          style={{
            background: compactOrigin.bg,
            border: `1px solid ${compactOrigin.border}`,
            color: compactOrigin.color,
            padding: '0 9px',
            borderRadius: '8px',
            fontSize: '0.74rem',
            fontWeight: 800,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          {compactOrigin.label}
        </span>

        <button
          type="button"
          aria-expanded={detailsOpen}
          aria-label={detailsOpen ? `Hide details for ${ticket.dishName}` : `Show details for ${ticket.dishName}`}
          onClick={() => setDetailsOpen((prev) => !prev)}
          style={{
            padding: '0 9px',
            borderRadius: '8px',
            border: '1px solid rgba(255, 255, 255, 0.14)',
            background: detailsOpen ? 'rgba(56, 189, 248, 0.16)' : 'rgba(255, 255, 255, 0.05)',
            color: detailsOpen ? '#7dd3fc' : '#cbd5e1',
            fontWeight: 700,
            fontSize: '0.75rem',
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          {detailsOpen ? '▴ Less' : '▾ Details'}
        </button>
      </div>

      {/* ── Expandable Details Dropdown (Collapsed by Default) ── */}
      {detailsOpen && (
        <div
          style={{
            borderTop: '1px solid rgba(255, 255, 255, 0.08)',
            paddingTop: '9px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            fontSize: '0.75rem',
          }}
        >
          {/* Order, Diner, Combo/A La Carte, Station, Course, Flags */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', alignItems: 'center' }}>
            <button
              type="button"
              onClick={() => onInspectOrder?.(ticket.orderId, ticket.itemId)}
              title="View full order and fellow items"
              style={{
                fontFamily: 'monospace',
                fontSize: '0.76rem',
                fontWeight: 800,
                color: '#fbbf24',
                background: 'rgba(245, 158, 11, 0.12)',
                border: '1px solid rgba(245, 158, 11, 0.35)',
                padding: '2px 7px',
                borderRadius: '4px',
                cursor: onInspectOrder ? 'pointer' : 'default',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              <span>{displayOrderCode}</span>
              {onInspectOrder && (
                <span style={{ fontSize: '0.68rem', color: '#fde68a', fontWeight: 800 }}>
                  {orderItemsCount && orderItemsCount > 1 ? `· ${orderItemsCount} items ↗` : '↗'}
                </span>
              )}
            </button>

            {ticket.dinerLabel && (
              <span
                style={{
                  background: 'rgba(56, 189, 248, 0.14)',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  color: '#7dd3fc',
                  padding: '2px 6px',
                  borderRadius: '4px',
                  fontWeight: 700,
                }}
              >
                👤 {ticket.dinerLabel}
              </span>
            )}

            <span
              style={{
                background: ticket.isComboItem ? 'rgba(234, 88, 12, 0.16)' : 'rgba(148, 163, 184, 0.12)',
                border: ticket.isComboItem ? '1px solid rgba(234, 88, 12, 0.4)' : '1px solid rgba(148, 163, 184, 0.25)',
                color: ticket.isComboItem ? '#fdba74' : '#cbd5e1',
                padding: '2px 6px',
                borderRadius: '4px',
                fontWeight: 700,
              }}
            >
              {ticket.isComboItem ? `🍱 Combo: ${ticket.comboName || 'Combo Box'}` : '🍽️ À La Carte'}
            </span>

            {ticket.stationName && (
              <span
                style={{
                  background: `${ticket.stationColor || '#38bdf8'}22`,
                  border: `1px solid ${ticket.stationColor || '#38bdf8'}55`,
                  color: ticket.stationColor || '#38bdf8',
                  padding: '2px 6px',
                  borderRadius: '4px',
                  fontWeight: 700,
                }}
              >
                🍳 {ticket.stationName}
              </span>
            )}

            <span
              style={{
                background: courseBadge.bg,
                color: courseBadge.color,
                border: `1px solid ${courseBadge.border}`,
                padding: '2px 6px',
                borderRadius: '4px',
                fontWeight: 700,
              }}
            >
              {courseBadge.emoji} C{ticket.courseSequence || 2} · ⏱️ {ticket.prepTimeMinutes}m
            </span>

            {ticket.isAddOnOrder && (
              <span
                style={{
                  background: 'rgba(16, 185, 129, 0.16)',
                  border: '1px solid rgba(16, 185, 129, 0.4)',
                  color: '#34d399',
                  padding: '2px 6px',
                  borderRadius: '4px',
                  fontWeight: 800,
                }}
              >
                ✨ ADD-ON
              </span>
            )}

            {ticket.recalledAt && (
              <span
                style={{
                  background: 'rgba(244, 63, 94, 0.18)',
                  border: '1px solid rgba(244, 63, 94, 0.5)',
                  color: '#fda4af',
                  padding: '2px 6px',
                  borderRadius: '4px',
                  fontWeight: 800,
                }}
              >
                ↩ RECALLED
              </span>
            )}
          </div>

          {/* Timestamps */}
          {(firedTime || startedTime || !isHeld) && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', color: '#94a3b8', fontSize: '0.72rem' }}>
              <span>Origin: {origin.text}</span>
              {firedTime && <span>Fired: {firedTime}</span>}
              {startedTime && <span>Started: {startedTime}</span>}
              {!isHeld && <span>SLA: {sla.elapsedMinutes}m / {sla.targetMinutes}m</span>}
            </div>
          )}

          {/* Full Modifier Breakdown (incl. suppressed defaults) */}
          {(classified.defaultModifiers.length > 0 ||
            classified.visibleCustomizations.length > 0 ||
            classified.allergens.length > 0) && (
            <div
              style={{
                background: 'rgba(255, 255, 255, 0.03)',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                borderRadius: '6px',
                padding: '6px 8px',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                color: '#cbd5e1',
              }}
            >
              {classified.allergens.length > 0 && (
                <div style={{ color: '#fca5a5', fontWeight: 700 }}>
                  Allergens: {classified.allergens.join(', ')}
                </div>
              )}
              {classified.visibleCustomizations.length > 0 && (
                <div>
                  Custom: {classified.visibleCustomizations.map((c) => c.label).join(', ')}
                </div>
              )}
              {classified.defaultModifiers.length > 0 && (
                <div style={{ color: '#94a3b8' }}>
                  Standard defaults: {classified.defaultModifiers.join(', ')}
                </div>
              )}
            </div>
          )}

          {/* Legacy packed combo breakdown when present */}
          {hasLegacyComboSelections && ticket.comboSelections && (
            <div
              style={{
                background: 'rgba(249, 115, 22, 0.08)',
                border: '1px solid rgba(249, 115, 22, 0.3)',
                borderRadius: '6px',
                padding: '6px 8px',
                display: 'flex',
                flexDirection: 'column',
                gap: '3px',
              }}
            >
              {ticket.comboSelections.map((comp, cIdx) => {
                const platesSummary =
                  Array.isArray(comp.plates) && comp.plates.length > 0
                    ? comp.plates.map((p) => p.portion || 'FULL').join('/')
                    : 'FULL';
                return (
                  <div
                    key={comp.component_item_id || cIdx}
                    style={{ display: 'flex', justifyContent: 'space-between', color: '#f8fafc' }}
                  >
                    <span>
                      <strong>{comp.quantity}×</strong> {comp.name || 'Combo Item'}
                    </span>
                    <span style={{ color: '#fdba74', fontSize: '0.68rem', fontWeight: 700 }}>
                      {platesSummary}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Secondary Actions: Print KOT + Void Dish */}
          {(canPrintKot || canVoidItem) && (
            <div style={{ display: 'flex', gap: '8px', paddingTop: '2px' }}>
              {canPrintKot && onPrintKot && (
                <button
                  type="button"
                  disabled={isMutating}
                  title="Print Station KOT (58mm / 80mm)"
                  aria-label={`Print KOT for ${ticket.dishName}`}
                  onClick={() => void onPrintKot(ticket.orderId, ticket.itemId, ticket.stationId ?? null)}
                  style={{
                    flex: 1,
                    padding: '6px 10px',
                    borderRadius: '6px',
                    border: '1px solid rgba(56, 189, 248, 0.35)',
                    background: 'rgba(56, 189, 248, 0.12)',
                    color: '#38bdf8',
                    fontWeight: 800,
                    fontSize: '0.76rem',
                    cursor: isMutating ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '5px',
                  }}
                >
                  🖨️ Print KOT
                </button>
              )}

              {canVoidItem && (
                <button
                  type="button"
                  disabled={isMutating}
                  title="Void Dish (requires reason)"
                  aria-label={`Void ${ticket.dishName}`}
                  onClick={() => {
                    setVoidReason('');
                    setVoidError('');
                    setShowVoidModal(true);
                  }}
                  style={{
                    flex: 1,
                    padding: '6px 10px',
                    borderRadius: '6px',
                    border: '1px solid rgba(239, 68, 68, 0.38)',
                    background: 'rgba(239, 68, 68, 0.12)',
                    color: '#f87171',
                    fontWeight: 800,
                    fontSize: '0.76rem',
                    cursor: isMutating ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '5px',
                  }}
                >
                  🗑️ Void Dish
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── Mandatory-Reason Void Dish Modal ── */}
      {showVoidModal && (
        <div
          onClick={() => !isMutating && setShowVoidModal(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(2, 6, 23, 0.76)',
            zIndex: 1200,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: '420px',
              background: '#0f172a',
              border: '1px solid rgba(239, 68, 68, 0.45)',
              borderRadius: '14px',
              padding: '20px',
              boxShadow: '0 20px 50px rgba(0, 0, 0, 0.6)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div>
              <h4 style={{ fontSize: '1.05rem', fontWeight: 800, color: '#f87171', marginBottom: '4px' }}>
                🗑️ Void Dish — {ticket.quantity}× {ticket.dishName}
              </h4>
              <p style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                {isCooking || isReady
                  ? '⚠️ Already fired/prepared — this will be audited as a post-fire void and trigger owner alerts if settled.'
                  : 'Pre-fire void — removes dish cleanly and updates postpaid bill or flags paid refund if needed.'}
              </p>
            </div>

            <form onSubmit={handleConfirmVoid} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1' }}>
                Mandatory Void Reason (min 5 characters)
              </label>
              <textarea
                rows={3}
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder="Reason for voiding dish (minimum 5 characters)"
                required
                minLength={5}
                autoFocus
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: '#1e293b',
                  border: '1px solid rgba(255, 255, 255, 0.14)',
                  color: '#f8fafc',
                  fontSize: '0.86rem',
                  resize: 'vertical',
                }}
              />
              {voidError && (
                <div style={{ fontSize: '0.78rem', color: '#f87171', fontWeight: 700 }}>
                  ⚠️ {voidError}
                </div>
              )}
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '4px' }}>
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={() => setShowVoidModal(false)}
                  style={{
                    padding: '8px 14px',
                    borderRadius: '8px',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    background: 'transparent',
                    color: '#cbd5e1',
                    fontWeight: 700,
                    fontSize: '0.84rem',
                    cursor: 'pointer',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isMutating || voidReason.trim().length < 5}
                  style={{
                    padding: '8px 16px',
                    borderRadius: '8px',
                    border: 'none',
                    background: '#ef4444',
                    color: '#ffffff',
                    fontWeight: 800,
                    fontSize: '0.84rem',
                    cursor: isMutating || voidReason.trim().length < 5 ? 'not-allowed' : 'pointer',
                    opacity: isMutating || voidReason.trim().length < 5 ? 0.6 : 1,
                  }}
                >
                  {isMutating ? 'Voiding...' : 'Confirm Void'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
