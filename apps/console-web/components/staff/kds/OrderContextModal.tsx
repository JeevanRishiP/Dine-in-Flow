'use client';

import React from 'react';
import type { Order, KdsItemTicket } from '../../../app/lib/restaurant-db';

export interface OrderContextModalProps {
  isOpen: boolean;
  orderId: string | null;
  focusItemId: string | null;
  order?: Order | null;
  kdsTickets?: KdsItemTicket[];
  onClose: () => void;
}

interface MergedOrderItemView {
  id: string;
  name: string;
  quantity: number;
  portion: 'FULL' | 'HALF';
  status: string;
  holdStatus: string;
  isComboItem: boolean;
  comboName: string | null;
  comboGroupId: string | null;
  stationName: string | null;
  stationColor: string | null;
  tableNumber: string | null;
  notes: string | null;
}

function cleanNoteText(raw?: string | null): string {
  return (raw || '')
    .replace(/\s*·?\s*\[RELEASED_TO_KITCHEN\]\s*/g, ' ')
    .replace(/^·\s*|\s*·$/g, '')
    .trim();
}

function resolvePortion(portion?: 'FULL' | 'HALF', name?: string, notes?: string | null): 'FULL' | 'HALF' {
  if (portion === 'HALF') return 'HALF';
  if (name && /\(Half\)/i.test(name)) return 'HALF';
  if (notes && /\[HALF(\s*PLATE)?\]/i.test(notes)) return 'HALF';
  return 'FULL';
}

function getStatusPill(status: string, holdStatus: string): { label: string; bg: string; color: string } {
  if (status === 'CANCELLED') {
    return { label: 'CANCELLED', bg: 'rgba(239, 68, 68, 0.16)', color: '#f87171' };
  }
  if (status === 'SERVED') {
    return { label: '✓ SERVED', bg: 'rgba(148, 163, 184, 0.16)', color: '#cbd5e1' };
  }
  if (status === 'READY') {
    return { label: '🍽️ READY ON PASS', bg: 'rgba(16, 185, 129, 0.2)', color: '#34d399' };
  }
  if (holdStatus === 'SERVE_LATER_HOLD') {
    return { label: '⏳ SERVE LATER', bg: 'rgba(168, 85, 247, 0.2)', color: '#c084fc' };
  }
  if (holdStatus === 'SCHEDULED_WAIT') {
    return { label: '⏰ SCHEDULED', bg: 'rgba(56, 189, 248, 0.18)', color: '#38bdf8' };
  }
  if (status === 'PREPARING') {
    return { label: '🔥 COOKING', bg: 'rgba(245, 158, 11, 0.2)', color: '#fbbf24' };
  }
  return { label: '🍳 QUEUED', bg: 'rgba(255, 255, 255, 0.1)', color: '#e2e8f0' };
}

export function OrderContextModal({
  isOpen,
  orderId,
  focusItemId,
  order,
  kdsTickets = [],
  onClose,
}: OrderContextModalProps) {
  if (!isOpen || !orderId) return null;

  const orderTickets = kdsTickets.filter((t) => t.orderId === orderId);
  const ticketById = new Map(orderTickets.map((t) => [t.itemId, t]));

  const mergedMap = new Map<string, MergedOrderItemView>();
  if (order?.items) {
    for (const it of order.items) {
      const kds = ticketById.get(it.id);
      const notes = kds?.notes ?? it.notes ?? null;
      mergedMap.set(it.id, {
        id: it.id,
        name: kds?.dishName ?? it.name,
        quantity: kds?.quantity ?? it.quantity,
        portion: resolvePortion(kds?.portion ?? it.portion, kds?.dishName ?? it.name, notes),
        status: kds?.itemStatus ?? it.status,
        holdStatus: kds?.holdStatus ?? it.holdStatus ?? 'ACTIVE',
        isComboItem: Boolean(kds?.isComboItem ?? it.isComboItem),
        comboName: kds?.comboName ?? it.comboName ?? null,
        comboGroupId: kds?.comboGroupId ?? it.comboGroupId ?? null,
        stationName: kds?.stationName ?? it.stationName ?? null,
        stationColor: kds?.stationColor ?? it.stationColor ?? null,
        tableNumber: kds?.tableNumber ?? it.targetTableNumber ?? order.tableNumber ?? null,
        notes,
      });
    }
  }
  for (const t of orderTickets) {
    if (!mergedMap.has(t.itemId)) {
      mergedMap.set(t.itemId, {
        id: t.itemId,
        name: t.dishName,
        quantity: t.quantity,
        portion: resolvePortion(t.portion, t.dishName, t.notes),
        status: t.itemStatus,
        holdStatus: t.holdStatus,
        isComboItem: Boolean(t.isComboItem),
        comboName: t.comboName ?? null,
        comboGroupId: t.comboGroupId ?? null,
        stationName: t.stationName ?? null,
        stationColor: t.stationColor ?? null,
        tableNumber: t.tableNumber ?? null,
        notes: t.notes,
      });
    }
  }

  const allItems = Array.from(mergedMap.values());
  const focusedItem = focusItemId ? mergedMap.get(focusItemId) : null;
  const displayId =
    order?.displayId ||
    orderTickets[0]?.displayId ||
    orderTickets[0]?.orderDisplayId ||
    `ORD-${orderId.slice(-4).toUpperCase()}`;
  const tableNumber = order?.tableNumber || orderTickets[0]?.tableNumber || '--';
  const dinerLabel = order?.dinerLabel || orderTickets[0]?.dinerLabel || null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Order ${displayId} items breakdown`}
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        background: 'rgba(2, 6, 23, 0.78)',
        backdropFilter: 'blur(6px)',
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
          maxWidth: '580px',
          maxHeight: '85vh',
          overflowY: 'auto',
          background: '#0f172a',
          border: '1px solid rgba(245, 158, 11, 0.45)',
          borderRadius: '16px',
          padding: '20px',
          color: '#f8fafc',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.75)',
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '12px',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            paddingBottom: '12px',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span
                style={{
                  fontFamily: 'monospace',
                  fontWeight: 900,
                  fontSize: '1.05rem',
                  color: '#fbbf24',
                  background: 'rgba(245, 158, 11, 0.14)',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  padding: '2px 8px',
                  borderRadius: '6px',
                }}
              >
                {displayId}
              </span>
              <span style={{ fontWeight: 800, color: '#38bdf8', fontSize: '0.92rem' }}>
                🪑 Table {tableNumber}
              </span>
              {dinerLabel && (
                <span style={{ fontSize: '0.8rem', color: '#94a3b8', fontWeight: 700 }}>
                  · 👤 {dinerLabel}
                </span>
              )}
            </div>
            <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: '4px' }}>
              All {allItems.length} item{allItems.length === 1 ? '' : 's'} in this order
              {focusedItem?.comboName ? ` · Viewing dish from ${focusedItem.comboName}` : ''}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close order items modal"
            style={{
              background: 'rgba(255, 255, 255, 0.06)',
              border: '1px solid rgba(255, 255, 255, 0.15)',
              color: '#cbd5e1',
              borderRadius: '8px',
              width: '32px',
              height: '32px',
              fontSize: '0.95rem',
              cursor: 'pointer',
            }}
          >
            ✕
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {allItems.map((it) => {
            const isCurrent = it.id === focusItemId;
            const isSameComboGroup =
              Boolean(focusedItem?.comboGroupId && it.comboGroupId === focusedItem.comboGroupId) ||
              Boolean(focusedItem?.comboName && it.comboName === focusedItem.comboName);
            const pill = getStatusPill(it.status, it.holdStatus);
            const noteStr = cleanNoteText(it.notes);

            return (
              <div
                key={it.id}
                style={{
                  padding: '11px 13px',
                  borderRadius: '10px',
                  background: isCurrent
                    ? 'rgba(56, 189, 248, 0.12)'
                    : isSameComboGroup
                    ? 'rgba(249, 115, 22, 0.08)'
                    : 'rgba(255, 255, 255, 0.03)',
                  border: isCurrent
                    ? '1.5px solid rgba(56, 189, 248, 0.6)'
                    : isSameComboGroup
                    ? '1px solid rgba(249, 115, 22, 0.35)'
                    : '1px solid rgba(255, 255, 255, 0.08)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: '8px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 900, fontFamily: 'monospace', color: '#38bdf8', fontSize: '0.95rem' }}>
                      {it.quantity}×
                    </span>
                    <span style={{ fontWeight: 800, color: '#fff', fontSize: '0.92rem' }}>
                      {it.name}
                    </span>
                    <span
                      style={{
                        fontSize: '0.68rem',
                        fontWeight: 800,
                        padding: '1px 6px',
                        borderRadius: '4px',
                        background:
                          it.portion === 'HALF' ? 'rgba(59, 130, 246, 0.18)' : 'rgba(148, 163, 184, 0.14)',
                        color: it.portion === 'HALF' ? '#93c5fd' : '#cbd5e1',
                        border:
                          it.portion === 'HALF'
                            ? '1px solid rgba(59, 130, 246, 0.4)'
                            : '1px solid rgba(148, 163, 184, 0.25)',
                      }}
                    >
                      {it.portion === 'HALF' ? 'HALF PLATE' : 'FULL PLATE'}
                    </span>
                    {it.isComboItem ? (
                      <span
                        style={{
                          fontSize: '0.68rem',
                          fontWeight: 800,
                          padding: '1px 6px',
                          borderRadius: '4px',
                          background: 'rgba(249, 115, 22, 0.2)',
                          border: '1px solid rgba(249, 115, 22, 0.45)',
                          color: '#fb923c',
                        }}
                      >
                        🔥 COMBO: {it.comboName || 'Combo'}
                      </span>
                    ) : (
                      <span
                        style={{
                          fontSize: '0.68rem',
                          fontWeight: 700,
                          padding: '1px 6px',
                          borderRadius: '4px',
                          background: 'rgba(255, 255, 255, 0.06)',
                          color: '#94a3b8',
                        }}
                      >
                        🍽️ À la carte
                      </span>
                    )}
                    {isCurrent && (
                      <span
                        style={{
                          fontSize: '0.66rem',
                          fontWeight: 900,
                          padding: '1px 6px',
                          borderRadius: '4px',
                          background: '#0284c7',
                          color: '#fff',
                        }}
                      >
                        SELECTED
                      </span>
                    )}
                  </div>

                  <span
                    style={{
                      fontSize: '0.7rem',
                      fontWeight: 800,
                      padding: '2px 8px',
                      borderRadius: '999px',
                      background: pill.bg,
                      color: pill.color,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {pill.label}
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '0.73rem', color: '#94a3b8' }}>
                  {it.tableNumber && <span>🪑 Table {it.tableNumber}</span>}
                  {it.stationName && (
                    <span style={{ color: it.stationColor || '#38bdf8', fontWeight: 700 }}>
                      · 🍳 {it.stationName}
                    </span>
                  )}
                  {noteStr && <span style={{ color: '#cbd5e1', fontStyle: 'italic' }}>· 📝 {noteStr}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default OrderContextModal;
