'use client';

import React, { useEffect, useState } from 'react';
import type {
  Table,
  Outlet,
  DiningSectionSummary,
  TableFloorStateValue,
} from '../../../app/lib/restaurant-db';
import { getStoredOutlets, formatPaise } from '../../../app/lib/restaurant-db';
import { useStaffStore } from '../../../store/useStaffStore';
import { consoleAuthFetch } from '../../../app/lib/auth-client';
import { scheduleUndoableAction } from '../../../app/lib/undo-queue';
import {
  deriveEffectiveFloorState,
  deriveFloorStateAppearance,
  extractUniqueSections,
  filterTablesBySection,
  findPendingCallForTable,
  formatActiveDeviceBadge,
  formatStateDuration,
  groupTablesByDiningSections,
  isTableAttentionOverdue,
} from './floor-utils';

export interface FloorMapViewProps {
  currentOutlet?: Outlet;
  diningSections?: DiningSectionSummary[];
  canTransferMerge?: boolean;
  canOperateFloor?: boolean;
  onSelectTable?: (table: Table) => void;
  onMarkTableCleaned?: (table: Table) => Promise<void> | void;
  onUpdateFloorState?: (
    table: Table,
    nextState: 'OCCUPIED' | 'BILL_REQUESTED' | 'DIRTY' | 'AVAILABLE',
    reason?: string,
  ) => Promise<void> | void;
  onTransferTable?: (
    sourceTableId: string,
    targetTableId: string,
    reason?: string,
  ) => Promise<boolean>;
  onMergeTables?: (
    primaryTableId: string,
    secondaryTableIds: string[],
    reason?: string,
  ) => Promise<boolean>;
  onUnmergeTables?: (
    primaryTableId: string,
    secondaryTableIds?: string[],
  ) => Promise<boolean>;
  onCheckinFireOrder?: (orderId: string) => Promise<boolean> | boolean | void;
  onAcknowledgeCall?: (callId: string) => Promise<void> | void;
  onResolveCall?: (callId: string) => Promise<void> | void;
  onSelectOutlet?: (outletId: string) => void;
  className?: string;
  style?: React.CSSProperties;
}

export function FloorMapView({
  currentOutlet: propOutlet,
  diningSections = [],
  canTransferMerge = false,
  canOperateFloor = false,
  onSelectTable,
  onMarkTableCleaned,
  onUpdateFloorState,
  onTransferTable,
  onMergeTables,
  onUnmergeTables,
  onCheckinFireOrder,
  onAcknowledgeCall,
  onResolveCall,
  onSelectOutlet,
  className,
  style,
}: FloorMapViewProps = {}) {
  const tables = useStaffStore((s) => s.tables);
  const sessions = useStaffStore((s) => s.sessions);
  const orders = useStaffStore((s) => s.orders);
  const needsCleaningTableIds = useStaffStore((s) => s.needsCleaningTableIds);
  const calls = useStaffStore((s) => s.calls);
  const acknowledgeCall = useStaffStore((s) => s.acknowledgeCall);
  const resolveCall = useStaffStore((s) => s.resolveCall);
  const selectedOutletId = useStaffStore((s) => s.selectedOutletId);
  const setSelectedOutletId = useStaffStore((s) => s.setSelectedOutletId);
  const markTableCleanedInStore = useStaffStore((s) => s.markTableCleaned);
  const showStaffToast = useStaffStore((s) => s.showStaffToast);
  const reservations = useStaffStore((s) => s.reservations);
  const serveLaterPrompts = useStaffStore((s) => s.serveLaterPrompts);
  const dismissServeLaterPrompt = useStaffStore((s) => s.dismissServeLaterPrompt);

  const [selectedSection, setSelectedSection] = useState<string>('ALL');
  const [cleaningTableId, setCleaningTableId] = useState<string | null>(null);
  const [updatingStateTableId, setUpdatingStateTableId] = useState<string | null>(null);
  const [releasingOrderId, setReleasingOrderId] = useState<string | null>(null);
  const [checkingInOrderId, setCheckingInOrderId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Modals for Transfer & Merge
  const [transferSourceTable, setTransferSourceTable] = useState<Table | null>(null);
  const [transferTargetId, setTransferTargetId] = useState<string>('');
  const [transferReason, setTransferReason] = useState<string>('');
  const [transferSubmitting, setTransferSubmitting] = useState(false);

  const [mergePrimaryTable, setMergePrimaryTable] = useState<Table | null>(null);
  const [mergeSecondaryIds, setMergeSecondaryIds] = useState<string[]>([]);
  const [mergeReason, setMergeReason] = useState<string>('');
  const [mergeSubmitting, setMergeSubmitting] = useState(false);

  useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);

  const currentOutlet =
    propOutlet ||
    getStoredOutlets().find((o) => o.id === selectedOutletId) ||
    getStoredOutlets()[0];

  const handleFireHeldItems = (orderId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (releasingOrderId === orderId) return;
    scheduleUndoableAction({
      id: `floor-fire-${orderId}`,
      label: 'Fire Held Desserts & Beverages to Kitchen',
      onExecute: async () => {
        setReleasingOrderId(orderId);
        try {
          const res = await consoleAuthFetch(
            `/api/v1/console/orders/${orderId}/serve-later/release`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            },
          );
          if (res.ok) {
            dismissServeLaterPrompt(orderId);
            showStaffToast('🔥 Fired held desserts & beverages to kitchen!');
          } else {
            showStaffToast('Failed to fire held items.');
          }
        } catch {
          showStaffToast('Network error firing held items.');
        } finally {
          setReleasingOrderId(null);
        }
      },
    });
  };

  const handleSnoozePrompt = (orderId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (releasingOrderId === orderId) return;
    scheduleUndoableAction({
      id: `floor-snooze-${orderId}`,
      label: 'Snooze Serve-Later Check-in (10m)',
      onExecute: async () => {
        setReleasingOrderId(orderId);
        try {
          const res = await consoleAuthFetch(
            `/api/v1/console/orders/${orderId}/serve-later/snooze`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ minutes: 10 }),
            },
          );
          if (res.ok) {
            dismissServeLaterPrompt(orderId);
            showStaffToast('⏳ Reminder snoozed for 10 minutes');
          } else {
            showStaffToast('Failed to snooze reminder.');
          }
        } catch {
          showStaffToast('Network error snoozing reminder.');
        } finally {
          setReleasingOrderId(null);
        }
      },
    });
  };

  const handleAcknowledgeBell = (callId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (onAcknowledgeCall) {
      void onAcknowledgeCall(callId);
    } else {
      acknowledgeCall(callId);
      showStaffToast('✋ Service call acknowledged.');
    }
  };

  const handleResolveBell = (callId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (onResolveCall) {
      void onResolveCall(callId);
    } else {
      resolveCall(callId);
      showStaffToast('✓ Table bell resolved.');
    }
  };

  const handleCleanTable = async (table: Table, e: React.MouseEvent) => {
    e.stopPropagation();
    if (cleaningTableId === table.id) return;
    setCleaningTableId(table.id);

    try {
      if (onMarkTableCleaned) {
        await onMarkTableCleaned(table);
      } else {
        const res = await consoleAuthFetch(`/api/v1/console/tables/${table.id}/clean`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        if (res.ok) {
          markTableCleanedInStore(table.id);
          showStaffToast(`🧹 Table ${table.number} cleaned & ready!`);
        } else {
          const err = await res.json().catch(() => null);
          showStaffToast(
            err?.message ||
              err?.detail ||
              `⚠️ Failed to mark Table ${table.number} cleaned.`,
          );
        }
      }
    } catch {
      showStaffToast(`Network error cleaning Table ${table.number}`);
    } finally {
      setCleaningTableId(null);
    }
  };

  const handleSetState = async (
    table: Table,
    nextState: 'OCCUPIED' | 'BILL_REQUESTED' | 'DIRTY' | 'AVAILABLE',
    e: React.MouseEvent,
  ) => {
    e.stopPropagation();
    if (!onUpdateFloorState || updatingStateTableId === table.id) return;
    setUpdatingStateTableId(table.id);
    try {
      await onUpdateFloorState(table, nextState);
    } finally {
      setUpdatingStateTableId(null);
    }
  };

  const sectionTabs = React.useMemo(() => {
    if (diningSections.length > 0) {
      const ordered = [...diningSections]
        .sort((a, b) => Number(a.sortOrder ?? a.sort_order ?? 9999) - Number(b.sortOrder ?? b.sort_order ?? 9999))
        .map((s) => s.name);
      const fromTables = extractUniqueSections(tables).filter((s) => s !== 'ALL');
      const seen = new Set(ordered.map((s) => s.trim().toLowerCase()));
      for (const extra of fromTables) {
        if (!seen.has(extra.trim().toLowerCase())) {
          ordered.push(extra);
          seen.add(extra.trim().toLowerCase());
        }
      }
      return ['ALL', ...ordered];
    }
    return extractUniqueSections(tables);
  }, [diningSections, tables]);

  const filteredTables = filterTablesBySection(tables, selectedSection);
  const groupedSections = React.useMemo(
    () => groupTablesByDiningSections(filteredTables, diningSections),
    [filteredTables, diningSections],
  );

  // Live floor state counters + overdue summary
  const summary = React.useMemo(() => {
    const counts: Record<TableFloorStateValue | 'OVERDUE', number> = {
      AVAILABLE: 0,
      OCCUPIED: 0,
      BILL_REQUESTED: 0,
      DIRTY: 0,
      RESERVED: 0,
      OVERDUE: 0,
    };
    for (const t of tables) {
      const st = deriveEffectiveFloorState(t, sessions, orders, needsCleaningTableIds);
      counts[st] += 1;
      const attnLimit =
        typeof t.attentionThresholdMinutes === 'number'
          ? t.attentionThresholdMinutes
          : currentOutlet?.attentionThresholdMinutes;
      const billLimit =
        typeof t.billAttentionThresholdMinutes === 'number'
          ? t.billAttentionThresholdMinutes
          : currentOutlet?.billAttentionThresholdMinutes;
      if (
        typeof attnLimit === 'number' &&
        typeof billLimit === 'number' &&
        isTableAttentionOverdue(st, t.stateChangedAt, attnLimit, billLimit, nowMs)
      ) {
        counts.OVERDUE += 1;
      }
    }
    return counts;
  }, [tables, sessions, orders, needsCleaningTableIds, currentOutlet, nowMs]);

  const eligibleTransferTargets = React.useMemo(() => {
    if (!transferSourceTable) return [];
    return tables.filter((t) => {
      if (t.id === transferSourceTable.id) return false;
      if (t.mergedIntoTableId) return false;
      const st = deriveEffectiveFloorState(t, sessions, orders, needsCleaningTableIds);
      return st === 'AVAILABLE' && !t.activeSessionId && !t.upcomingReservation;
    });
  }, [tables, transferSourceTable, sessions, orders, needsCleaningTableIds]);

  const eligibleMergeSecondaries = React.useMemo(() => {
    if (!mergePrimaryTable) return [];
    return tables.filter((t) => {
      if (t.id === mergePrimaryTable.id) return false;
      if (t.mergedIntoTableId) return false;
      if (t.mergedChildTableIds && t.mergedChildTableIds.length > 0) return false;
      const st = deriveEffectiveFloorState(t, sessions, orders, needsCleaningTableIds);
      return st !== 'DIRTY' && st !== 'RESERVED' && !t.upcomingReservation;
    });
  }, [tables, mergePrimaryTable, sessions, orders, needsCleaningTableIds]);

  return (
    <div
      className={`floor-map-view ${className || ''}`}
      style={{ padding: '20px 24px', ...style }}
      aria-label="Floor Map and Table Seating View"
    >
      {/* ── Floor Header & Live State Summary ── */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: '16px',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div>
          <h2 style={{ fontSize: '1.25rem', fontWeight: 800, marginBottom: '4px' }}>
            Live Floor Plan — {currentOutlet?.name || 'Outlet'}
          </h2>
          <p style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', marginBottom: '10px' }}>
            Real-time 5-state floor matrix, SLA timers, table transfer &amp; multi-table merge.
          </p>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="status-chip" style={{ background: 'rgba(16,185,129,0.16)', color: '#6ee7b7' }}>
              Available: {summary.AVAILABLE}
            </span>
            <span className="status-chip" style={{ background: 'rgba(56,189,248,0.16)', color: '#7dd3fc' }}>
              Occupied: {summary.OCCUPIED}
            </span>
            <span className="status-chip" style={{ background: 'rgba(245,158,11,0.2)', color: '#fbbf24' }}>
              Bill Requested: {summary.BILL_REQUESTED}
            </span>
            <span className="status-chip" style={{ background: 'rgba(244,63,94,0.18)', color: '#fda4af' }}>
              Dirty: {summary.DIRTY}
            </span>
            <span className="status-chip" style={{ background: 'rgba(168,85,247,0.2)', color: '#d8b4fe' }}>
              Reserved: {summary.RESERVED}
            </span>
            {summary.OVERDUE > 0 && (
              <span
                className="status-chip animate-pulse"
                style={{
                  background: 'rgba(239,68,68,0.25)',
                  color: '#fca5a5',
                  border: '1px solid rgba(239,68,68,0.6)',
                  fontWeight: 800,
                }}
              >
                ⚠️ {summary.OVERDUE} Attention Overdue
              </span>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '8px' }}>
          {onSelectOutlet && getStoredOutlets().length > 1 && (
            <select
              value={selectedOutletId}
              onChange={(e) => onSelectOutlet(e.target.value)}
              className="form-input"
              style={{ width: 'auto', fontSize: '0.82rem', padding: '5px 10px' }}
              aria-label="Select Outlet Floor Map"
            >
              {getStoredOutlets().map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          )}

          {/* Section Filter Tabs */}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {sectionTabs.map((sec) => (
              <button
                key={sec}
                type="button"
                onClick={() => setSelectedSection(sec)}
                style={{
                  padding: '6px 14px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: '0.82rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                  background: selectedSection === sec ? 'var(--accent-cyan)' : 'var(--bg-surface)',
                  color: selectedSection === sec ? '#000' : 'var(--text-secondary)',
                  border: '1px solid var(--border-light)',
                }}
              >
                {sec === 'ALL' ? 'All Sections' : sec}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* ── Empty State if No Tables Configured ── */}
      {tables.length === 0 ? (
        <div
          className="glass-card"
          style={{
            padding: '48px 24px',
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '12px',
          }}
        >
          <div style={{ fontSize: '2.5rem' }}>🪑</div>
          <h3 style={{ fontSize: '1.15rem', fontWeight: 700, color: 'var(--text-primary)' }}>
            No Dining Tables Configured Yet
          </h3>
          <p
            style={{
              fontSize: '0.88rem',
              color: 'var(--text-secondary)',
              maxWidth: '460px',
              lineHeight: 1.5,
            }}
          >
            This branch has zero tables in the database. Use the Owner Cockpit to add dining zones,
            table numbers, and generate QR codes.
          </p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
          {groupedSections.map((group) => (
            <section key={group.key} aria-label={`Dining section ${group.label}`}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: '12px',
                  paddingBottom: '6px',
                  borderBottom: '1px solid var(--border-light)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <h3 style={{ fontSize: '0.98rem', fontWeight: 800, margin: 0 }}>{group.label}</h3>
                  <span
                    style={{
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      padding: '2px 8px',
                      borderRadius: '999px',
                      background: 'rgba(255,255,255,0.06)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {group.tables.length} {group.tables.length === 1 ? 'table' : 'tables'}
                  </span>
                </div>
                {canOperateFloor && !canTransferMerge && (
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    🔒 Transfer &amp; Merge requires plan upgrade
                  </span>
                )}
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                  gap: '16px',
                }}
              >
                {group.tables.map((table) => {
                  const session = sessions.find((s) => s.tableId === table.id && s.status === 'OPEN');
                  const activeOrders = orders.filter(
                    (o) =>
                      o.status !== 'CANCELLED' &&
                      o.status !== 'BILLED' &&
                      (o.tableNumber === table.number ||
                        o.items?.some((it) => it.targetTableNumber === table.number)),
                  );
                  const activeOrder = activeOrders[0];
                  const combinedTotalPaise = activeOrders.reduce(
                    (sum, o) => sum + (o.totalPaise || 0),
                    0,
                  );

                  const floorState = deriveEffectiveFloorState(
                    table,
                    sessions,
                    orders,
                    needsCleaningTableIds,
                  );
                  const hasReadyOrder = activeOrders.some((o) => o.status === 'READY');
                  const appearance = deriveFloorStateAppearance(floorState, hasReadyOrder);
                  const durationLabel = formatStateDuration(table.stateChangedAt, nowMs);

                  const attentionLimit =
                    typeof table.attentionThresholdMinutes === 'number'
                      ? table.attentionThresholdMinutes
                      : currentOutlet?.attentionThresholdMinutes;
                  const billLimit =
                    typeof table.billAttentionThresholdMinutes === 'number'
                      ? table.billAttentionThresholdMinutes
                      : currentOutlet?.billAttentionThresholdMinutes;

                  const isOverdue =
                    typeof attentionLimit === 'number' &&
                    typeof billLimit === 'number' &&
                    isTableAttentionOverdue(
                      floorState,
                      table.stateChangedAt,
                      attentionLimit,
                      billLimit,
                      nowMs,
                    );

                  const isMergedChild = Boolean(table.mergedIntoTableId);
                  const mergedChildren = table.mergedChildTableNumbers ?? [];
                  const hasMergedChildren = mergedChildren.length > 0;
                  const pendingCall = findPendingCallForTable(calls, table.number);
                  const isCleaning = cleaningTableId === table.id;
                  const isUpdatingState = updatingStateTableId === table.id;

                  const tablePrompt = serveLaterPrompts.find(
                    (p) =>
                      p.tableNumber === table.number || activeOrders.some((o) => p.orderId === o.id),
                  );
                  const heldItemsCount = activeOrders.reduce(
                    (acc, o) =>
                      acc + o.items.filter((it) => it.holdStatus === 'SERVE_LATER_HOLD').length,
                    0,
                  );
                  const showServeLaterBanner =
                    heldItemsCount > 0 && (Boolean(tablePrompt) || Boolean(activeOrder));

                  const localRes = reservations.find(
                    (r) => r.tableNumber === table.number && (r.status === 'CONFIRMED' || !r.status),
                  );
                  const upcomingReservation = table.upcomingReservation;
                  const awaitingCheckinOrder = activeOrders.find(
                    (o) =>
                      o.orderType === 'PRE_BOOK_DINE_IN' &&
                      Boolean(o.awaitingGuestCheckin),
                  );

                  return (
                    <div
                      key={table.id}
                      onClick={() => onSelectTable && onSelectTable(table)}
                      className="glass-card"
                      style={{
                        padding: '16px',
                        cursor: onSelectTable ? 'pointer' : 'default',
                        borderColor: isOverdue
                          ? 'rgba(239, 68, 68, 0.9)'
                          : pendingCall
                          ? 'var(--accent-red)'
                          : appearance.borderColor,
                        borderWidth: isOverdue || floorState === 'BILL_REQUESTED' ? '2px' : '1px',
                        background: appearance.cardBg,
                        boxShadow: isOverdue
                          ? '0 0 18px rgba(239, 68, 68, 0.25)'
                          : pendingCall
                          ? '0 0 16px rgba(239, 68, 68, 0.18)'
                          : undefined,
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div>
                        {/* ── Top Row: Table # + Capacity & Status Chip ── */}
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'flex-start',
                            gap: '8px',
                            marginBottom: '10px',
                          }}
                        >
                          <div>
                            <div style={{ fontSize: '1.3rem', fontWeight: 900, lineHeight: 1.1 }}>
                              {table.number}
                            </div>
                            <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                              {table.section || 'Unassigned'} ·{' '}
                              {hasMergedChildren && table.combinedCapacity
                                ? `${table.combinedCapacity} seats (${table.capacity} + merged)`
                                : `${table.capacity} seats`}
                            </div>
                          </div>

                          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px' }}>
                            <span
                              className="status-chip"
                              style={{
                                background: appearance.chipBg,
                                color: appearance.chipColor,
                                fontWeight: 800,
                              }}
                            >
                              {appearance.badgeText}
                            </span>
                            {(() => {
                              const badgeLabel = formatActiveDeviceBadge(table);
                              if (!badgeLabel) return null;
                              return (
                                <span
                                  title={
                                    table.tableSharingMode === 'SHARED_COMMUNAL'
                                      ? 'Shared communal table — separate mobile bills'
                                      : 'Active connected guest phones'
                                  }
                                  style={{
                                    fontSize: '0.7rem',
                                    fontWeight: 800,
                                    padding: '2px 7px',
                                    borderRadius: '999px',
                                    background:
                                      table.tableSharingMode === 'SHARED_COMMUNAL'
                                        ? 'rgba(14, 165, 233, 0.2)'
                                        : 'rgba(16, 185, 129, 0.16)',
                                    color:
                                      table.tableSharingMode === 'SHARED_COMMUNAL' ? '#38bdf8' : '#34d399',
                                    border: '1px solid rgba(56, 189, 248, 0.3)',
                                  }}
                                >
                                  {badgeLabel}
                                </span>
                              );
                            })()}
                            {durationLabel && floorState !== 'AVAILABLE' && (
                              <span
                                style={{
                                  fontSize: '0.7rem',
                                  fontWeight: 700,
                                  color: isOverdue ? '#fca5a5' : 'var(--text-secondary)',
                                }}
                              >
                                ⏱️ {durationLabel}
                              </span>
                            )}
                          </div>
                        </div>

                        {/* ── Attention Overdue Pulsing Banner ── */}
                        {isOverdue && (
                          <div
                            className="animate-pulse"
                            style={{
                              background: 'rgba(239, 68, 68, 0.2)',
                              border: '1px solid rgba(239, 68, 68, 0.55)',
                              color: '#fecaca',
                              padding: '5px 8px',
                              borderRadius: '6px',
                              fontSize: '0.73rem',
                              fontWeight: 800,
                              marginBottom: '8px',
                            }}
                          >
                            ⚠️ Attention Overdue ({durationLabel} &ge;{' '}
                            {floorState === 'BILL_REQUESTED' ? `${billLimit}m bill wait` : `${attentionLimit}m dining`})
                          </div>
                        )}

                        {/* ── Merge Badges ── */}
                        {isMergedChild && (
                          <div
                            style={{
                              background: 'rgba(14, 165, 233, 0.14)',
                              border: '1px solid rgba(14, 165, 233, 0.4)',
                              color: '#7dd3fc',
                              padding: '5px 8px',
                              borderRadius: '6px',
                              fontSize: '0.73rem',
                              fontWeight: 700,
                              marginBottom: '8px',
                            }}
                          >
                            🔗 Merged → {table.mergedIntoTableNumber || 'Primary Table'} (manage via primary)
                          </div>
                        )}
                        {hasMergedChildren && (
                          <div
                            style={{
                              background: 'rgba(14, 165, 233, 0.14)',
                              border: '1px solid rgba(14, 165, 233, 0.4)',
                              color: '#bae6fd',
                              padding: '5px 8px',
                              borderRadius: '6px',
                              fontSize: '0.73rem',
                              fontWeight: 700,
                              marginBottom: '8px',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: '6px',
                            }}
                          >
                            <span>🔗 Merged + {mergedChildren.join(', ')}</span>
                            {canOperateFloor && canTransferMerge && onUnmergeTables && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void onUnmergeTables(table.id);
                                }}
                                style={{
                                  background: 'rgba(255,255,255,0.12)',
                                  border: 'none',
                                  borderRadius: '4px',
                                  color: '#fff',
                                  fontSize: '0.68rem',
                                  fontWeight: 800,
                                  padding: '2px 6px',
                                  cursor: 'pointer',
                                }}
                              >
                                Unmerge
                              </button>
                            )}
                          </div>
                        )}

                        {/* ── Upcoming Reservation Preview ── */}
                        {upcomingReservation ? (
                          <div
                            style={{
                              background: 'rgba(168, 85, 247, 0.16)',
                              border: '1px solid rgba(168, 85, 247, 0.4)',
                              borderRadius: '6px',
                              padding: '5px 8px',
                              fontSize: '0.73rem',
                              color: '#e9d5ff',
                              fontWeight: 700,
                              marginBottom: '8px',
                            }}
                          >
                            📅{' '}
                            {new Date(upcomingReservation.reserved_for).toLocaleTimeString([], {
                              hour: 'numeric',
                              minute: '2-digit',
                            })}{' '}
                            · {upcomingReservation.party_size} pax
                            {upcomingReservation.customer_name
                              ? ` (${upcomingReservation.customer_name})`
                              : ''}
                          </div>
                        ) : localRes ? (
                          <div
                            style={{
                              background: 'rgba(59, 130, 246, 0.14)',
                              border: '1px solid rgba(59, 130, 246, 0.35)',
                              borderRadius: '6px',
                              padding: '4px 8px',
                              fontSize: '0.72rem',
                              color: '#93c5fd',
                              fontWeight: 700,
                              marginBottom: '8px',
                            }}
                          >
                            📅 Res:{' '}
                            {new Date(localRes.reservedFor).toLocaleTimeString([], {
                              hour: 'numeric',
                              minute: '2-digit',
                            })}{' '}
                            ({localRes.guestCount} Pax)
                          </div>
                        ) : null}

                        {awaitingCheckinOrder && (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            style={{
                              background: 'rgba(245, 158, 11, 0.14)',
                              border: '1px solid rgba(245, 158, 11, 0.45)',
                              borderRadius: '8px',
                              padding: '8px 10px',
                              marginBottom: '8px',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '6px',
                            }}
                          >
                            <div style={{ fontSize: '0.72rem', fontWeight: 800, color: '#fbbf24' }}>
                              🚗 Awaiting Guest Arrival · {awaitingCheckinOrder.displayId}
                            </div>
                            <button
                              type="button"
                              disabled={checkingInOrderId === awaitingCheckinOrder.id}
                              onClick={async (e) => {
                                e.stopPropagation();
                                if (!onCheckinFireOrder || checkingInOrderId === awaitingCheckinOrder.id) return;
                                setCheckingInOrderId(awaitingCheckinOrder.id);
                                try {
                                  await onCheckinFireOrder(awaitingCheckinOrder.id);
                                } finally {
                                  setCheckingInOrderId(null);
                                }
                              }}
                              style={{
                                width: '100%',
                                padding: '6px 8px',
                                borderRadius: '6px',
                                border: 'none',
                                background: 'linear-gradient(135deg, #10b981, #059669)',
                                color: '#fff',
                                fontSize: '0.75rem',
                                fontWeight: 800,
                                cursor: 'pointer',
                              }}
                            >
                              {checkingInOrderId === awaitingCheckinOrder.id
                                ? 'Firing Kitchen...'
                                : '✓ Guest Arrived — Fire Kitchen'}
                            </button>
                          </div>
                        )}

                        {/* ── Active Session / Bill Info ── */}
                        {floorState === 'OCCUPIED' || floorState === 'BILL_REQUESTED' ? (
                          <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                            <div>
                              Guests: <strong>{session?.guestCount ?? table.capacity} Pax</strong> ·{' '}
                              {session?.openedAt || 'Active'}
                            </div>
                            {activeOrders.length > 0 && (
                              <div
                                style={{
                                  color: 'var(--accent-cyan)',
                                  fontWeight: 700,
                                  marginTop: '4px',
                                }}
                              >
                                {activeOrders.length === 1
                                  ? `Order ${activeOrders[0]?.displayId} · ${formatPaise(
                                      activeOrders[0]?.totalPaise || 0,
                                    )}`
                                  : `${activeOrders.length} Orders · ${formatPaise(
                                      combinedTotalPaise,
                                    )}`}
                              </div>
                            )}
                          </div>
                        ) : floorState === 'DIRTY' ? (
                          <div style={{ fontSize: '0.8rem', color: '#fda4af', fontWeight: 600 }}>
                            Table cleared of guests — sanitize &amp; mark clean before re-seating.
                          </div>
                        ) : floorState === 'RESERVED' ? (
                          <div style={{ fontSize: '0.78rem', color: '#d8b4fe' }}>
                            Held for upcoming reservation
                          </div>
                        ) : (
                          <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                            Ready for QR scan or walk-in seating
                          </div>
                        )}

                        {/* ── Guest Service Call Alert Badge ── */}
                        {pendingCall && (
                          <div
                            style={{
                              marginTop: '10px',
                              padding: '8px 10px',
                              borderRadius: 'var(--radius-sm)',
                              background: 'rgba(239, 68, 68, 0.14)',
                              border: '1px solid rgba(239, 68, 68, 0.3)',
                            }}
                          >
                            <div
                              style={{
                                fontSize: '0.76rem',
                                fontWeight: 700,
                                color: '#fca5a5',
                                marginBottom: pendingCall.message ? '3px' : '6px',
                              }}
                            >
                              🔔 {pendingCall.reason}
                            </div>
                            {pendingCall.message && (
                              <div
                                style={{
                                  fontSize: '0.72rem',
                                  color: '#fde68a',
                                  fontStyle: 'italic',
                                  marginBottom: '6px',
                                }}
                              >
                                “{pendingCall.message}”
                              </div>
                            )}
                            <div style={{ display: 'flex', gap: '6px' }}>
                              {pendingCall.status === 'PENDING' && (
                                <button
                                  type="button"
                                  onClick={(e) => handleAcknowledgeBell(pendingCall.id, e)}
                                  style={{
                                    flex: 1,
                                    padding: '4px 8px',
                                    borderRadius: '4px',
                                    background: 'var(--accent-amber)',
                                    color: '#000',
                                    fontSize: '0.7rem',
                                    fontWeight: 800,
                                    border: 'none',
                                    cursor: 'pointer',
                                  }}
                                >
                                  ✋ Acknowledge
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={(e) => handleResolveBell(pendingCall.id, e)}
                                style={{
                                  flex: 1,
                                  padding: '4px 8px',
                                  borderRadius: '4px',
                                  background: 'var(--accent-green)',
                                  color: '#000',
                                  fontSize: '0.7rem',
                                  fontWeight: 800,
                                  border: 'none',
                                  cursor: 'pointer',
                                }}
                              >
                                ✓ Resolve
                              </button>
                            </div>
                          </div>
                        )}

                        {/* ── Serve Later Check-In Banner ── */}
                        {showServeLaterBanner && activeOrder && (
                          <div
                            style={{
                              marginTop: '10px',
                              padding: '8px 10px',
                              borderRadius: 'var(--radius-sm)',
                              background: 'rgba(168, 85, 247, 0.18)',
                              border: '1px solid rgba(192, 132, 252, 0.45)',
                            }}
                          >
                            <div
                              style={{
                                fontSize: '0.75rem',
                                fontWeight: 800,
                                color: '#e9d5ff',
                                marginBottom: '6px',
                              }}
                            >
                              🍨 Serve-Later ({heldItemsCount} held)
                            </div>
                            <div style={{ display: 'flex', gap: '6px' }}>
                              <button
                                type="button"
                                disabled={releasingOrderId === activeOrder.id}
                                onClick={(e) => handleFireHeldItems(activeOrder.id, e)}
                                style={{
                                  flex: 1,
                                  padding: '5px 8px',
                                  borderRadius: '4px',
                                  background: 'linear-gradient(135deg, #a855f7, #7c3aed)',
                                  color: '#fff',
                                  fontSize: '0.72rem',
                                  fontWeight: 800,
                                  border: 'none',
                                  cursor: 'pointer',
                                }}
                              >
                                🔥 Fire Now
                              </button>
                              <button
                                type="button"
                                disabled={releasingOrderId === activeOrder.id}
                                onClick={(e) => handleSnoozePrompt(activeOrder.id, e)}
                                style={{
                                  flex: 1,
                                  padding: '5px 8px',
                                  borderRadius: '4px',
                                  background: 'rgba(255, 255, 255, 0.1)',
                                  color: '#e9d5ff',
                                  fontSize: '0.72rem',
                                  fontWeight: 700,
                                  border: '1px solid rgba(192, 132, 252, 0.4)',
                                  cursor: 'pointer',
                                }}
                              >
                                ⏳ Snooze 10m
                              </button>
                            </div>
                          </div>
                        )}

                        {/* ── Floor State & Table Ops Action Buttons ── */}
                        {!isMergedChild && (
                          <div
                            style={{
                              marginTop: '10px',
                              display: 'flex',
                              gap: '6px',
                              flexWrap: 'wrap',
                            }}
                          >
                            {(floorState === 'DIRTY' ||
                              floorState === 'OCCUPIED' ||
                              floorState === 'BILL_REQUESTED') && (
                              <button
                                type="button"
                                disabled={isCleaning}
                                onClick={(e) => handleCleanTable(table, e)}
                                style={{
                                  flex: 1,
                                  minWidth: '110px',
                                  padding: '6px 8px',
                                  borderRadius: 'var(--radius-sm)',
                                  background:
                                    floorState === 'DIRTY'
                                      ? 'linear-gradient(135deg, #10b981, #059669)'
                                      : 'linear-gradient(135deg, #06b6d4, #0284c7)',
                                  color: '#fff',
                                  fontWeight: 800,
                                  fontSize: '0.72rem',
                                  border: 'none',
                                  cursor: isCleaning ? 'not-allowed' : 'pointer',
                                  opacity: isCleaning ? 0.65 : 1,
                                }}
                              >
                                {isCleaning ? 'Updating...' : '✨ Mark Clean'}
                              </button>
                            )}

                            {canOperateFloor &&
                              onUpdateFloorState &&
                              (floorState === 'OCCUPIED' || floorState === 'BILL_REQUESTED') && (
                                <button
                                  type="button"
                                  disabled={isUpdatingState}
                                  onClick={(e) => handleSetState(table, 'DIRTY', e)}
                                  style={{
                                    padding: '6px 8px',
                                    borderRadius: 'var(--radius-sm)',
                                    background: 'rgba(244, 63, 94, 0.2)',
                                    color: '#fda4af',
                                    fontWeight: 700,
                                    fontSize: '0.72rem',
                                    border: '1px solid rgba(244, 63, 94, 0.45)',
                                    cursor: isUpdatingState ? 'not-allowed' : 'pointer',
                                  }}
                                >
                                  🧹 Mark Dirty
                                </button>
                              )}

                            {canOperateFloor &&
                              canTransferMerge &&
                              onTransferTable &&
                              !hasMergedChildren &&
                              (floorState === 'OCCUPIED' || floorState === 'BILL_REQUESTED') && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setTransferSourceTable(table);
                                    setTransferTargetId('');
                                    setTransferReason('');
                                  }}
                                  style={{
                                    padding: '6px 8px',
                                    borderRadius: 'var(--radius-sm)',
                                    background: 'rgba(56, 189, 248, 0.16)',
                                    color: '#7dd3fc',
                                    fontWeight: 700,
                                    fontSize: '0.72rem',
                                    border: '1px solid rgba(56, 189, 248, 0.4)',
                                    cursor: 'pointer',
                                  }}
                                >
                                  ⇄ Transfer
                                </button>
                              )}

                            {canOperateFloor &&
                              canTransferMerge &&
                              onMergeTables &&
                              floorState !== 'DIRTY' &&
                              floorState !== 'RESERVED' && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setMergePrimaryTable(table);
                                    setMergeSecondaryIds([]);
                                    setMergeReason('');
                                  }}
                                  style={{
                                    padding: '6px 8px',
                                    borderRadius: 'var(--radius-sm)',
                                    background: 'rgba(168, 85, 247, 0.16)',
                                    color: '#d8b4fe',
                                    fontWeight: 700,
                                    fontSize: '0.72rem',
                                    border: '1px solid rgba(168, 85, 247, 0.4)',
                                    cursor: 'pointer',
                                  }}
                                >
                                  🔗 Merge
                                </button>
                              )}
                          </div>
                        )}
                      </div>

                      {/* ── Footer: Token & Manage Prompt ── */}
                      <div
                        style={{
                          marginTop: '12px',
                          paddingTop: '8px',
                          borderTop: '1px solid var(--border-light)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                          Token v{table.qrTokenVersion}
                        </span>
                        <span
                          style={{
                            fontSize: '0.78rem',
                            color: 'var(--accent-cyan)',
                            fontWeight: 700,
                          }}
                        >
                          Manage Table →
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* ── Table Transfer Modal ── */}
      {transferSourceTable && (
        <div
          className="modal-overlay"
          onClick={() => !transferSubmitting && setTransferSourceTable(null)}
        >
          <div
            className="modal-content"
            style={{ maxWidth: '440px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{ fontSize: '1.1rem', fontWeight: 800, marginBottom: '6px' }}>
              ⇄ Transfer Table {transferSourceTable.number}
            </h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: '14px' }}>
              Moves active session, open orders, and guest tracking atomically to another available
              table.
            </p>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!onTransferTable || !transferTargetId || transferSubmitting) return;
                setTransferSubmitting(true);
                try {
                  const ok = await onTransferTable(
                    transferSourceTable.id,
                    transferTargetId,
                    transferReason.trim() || undefined,
                  );
                  if (ok) setTransferSourceTable(null);
                } finally {
                  setTransferSubmitting(false);
                }
              }}
              style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}
            >
              <div>
                <label className="form-label" htmlFor="transfer-target-select">
                  Destination Available Table
                </label>
                {eligibleTransferTargets.length === 0 ? (
                  <div style={{ fontSize: '0.82rem', color: '#fda4af' }}>
                    No vacant unreserved tables currently available in this outlet.
                  </div>
                ) : (
                  <select
                    id="transfer-target-select"
                    required
                    value={transferTargetId}
                    onChange={(e) => setTransferTargetId(e.target.value)}
                    className="form-input"
                  >
                    <option value="">Select destination table...</option>
                    {eligibleTransferTargets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.number} ({t.section || 'Unassigned'} · {t.capacity} seats)
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div>
                <label className="form-label" htmlFor="transfer-reason-input">
                  Reason (optional)
                </label>
                <input
                  id="transfer-reason-input"
                  type="text"
                  maxLength={200}
                  placeholder="e.g. Guest requested booth near window"
                  value={transferReason}
                  onChange={(e) => setTransferReason(e.target.value)}
                  className="form-input"
                />
              </div>
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '4px' }}>
                <button
                  type="button"
                  disabled={transferSubmitting}
                  onClick={() => setTransferSourceTable(null)}
                  className="btn-secondary"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={transferSubmitting || !transferTargetId}
                  className="btn-primary"
                >
                  {transferSubmitting ? 'Transferring...' : '⇄ Confirm Transfer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── Table Merge Modal ── */}
      {mergePrimaryTable && (
        <div
          className="modal-overlay"
          onClick={() => !mergeSubmitting && setMergePrimaryTable(null)}
        >
          <div
            className="modal-content"
            style={{ maxWidth: '460px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{ fontSize: '1.1rem', fontWeight: 800, marginBottom: '6px' }}>
              🔗 Merge Tables into {mergePrimaryTable.number}
            </h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: '14px' }}>
              Combines capacity and consolidates open bills onto primary table{' '}
              <strong>{mergePrimaryTable.number}</strong>.
            </p>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!onMergeTables || mergeSecondaryIds.length === 0 || mergeSubmitting) return;
                setMergeSubmitting(true);
                try {
                  const ok = await onMergeTables(
                    mergePrimaryTable.id,
                    mergeSecondaryIds,
                    mergeReason.trim() || undefined,
                  );
                  if (ok) setMergePrimaryTable(null);
                } finally {
                  setMergeSubmitting(false);
                }
              }}
              style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}
            >
              <div>
                <div className="form-label">Select Secondary Tables to Attach</div>
                {eligibleMergeSecondaries.length === 0 ? (
                  <div style={{ fontSize: '0.82rem', color: '#fda4af' }}>
                    No eligible secondary tables available to merge.
                  </div>
                ) : (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))',
                      gap: '8px',
                      maxHeight: '200px',
                      overflowY: 'auto',
                    }}
                  >
                    {eligibleMergeSecondaries.map((t) => {
                      const checked = mergeSecondaryIds.includes(t.id);
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() =>
                            setMergeSecondaryIds((prev) =>
                              checked ? prev.filter((id) => id !== t.id) : [...prev, t.id],
                            )
                          }
                          style={{
                            padding: '8px 10px',
                            borderRadius: '8px',
                            border: checked
                              ? '1.5px solid var(--accent-cyan)'
                              : '1px solid var(--border-light)',
                            background: checked
                              ? 'rgba(6, 182, 212, 0.16)'
                              : 'rgba(255,255,255,0.03)',
                            color: 'var(--text-primary)',
                            textAlign: 'left',
                            cursor: 'pointer',
                            fontSize: '0.78rem',
                          }}
                        >
                          <div style={{ fontWeight: 800 }}>
                            {checked ? '✓ ' : ''}
                            {t.number}
                          </div>
                          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                            {t.capacity} seats · {t.section || 'Unassigned'}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              <div>
                <label className="form-label" htmlFor="merge-reason-input">
                  Reason (optional)
                </label>
                <input
                  id="merge-reason-input"
                  type="text"
                  maxLength={200}
                  placeholder="e.g. Party of 8 anniversary dinner"
                  value={mergeReason}
                  onChange={(e) => setMergeReason(e.target.value)}
                  className="form-input"
                />
              </div>
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '4px' }}>
                <button
                  type="button"
                  disabled={mergeSubmitting}
                  onClick={() => setMergePrimaryTable(null)}
                  className="btn-secondary"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={mergeSubmitting || mergeSecondaryIds.length === 0}
                  className="btn-primary"
                >
                  {mergeSubmitting
                    ? 'Merging...'
                    : `🔗 Merge (${mergeSecondaryIds.length} Selected)`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default FloorMapView;
