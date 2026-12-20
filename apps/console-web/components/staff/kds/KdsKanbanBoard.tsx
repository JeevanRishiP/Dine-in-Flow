'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import type {
  Order,
  Outlet,
  StaffMember,
  KdsItemTicket,
  KitchenStation,
} from '../../../app/lib/restaurant-db';
import { getStoredOutlets } from '../../../app/lib/restaurant-db';
import { consoleAuthFetch } from '../../../app/lib/auth-client';
import { useStaffStore } from '../../../store/useStaffStore';
import { KdsItemCard } from './KdsItemCard';
import { OrderTicketCard } from './OrderTicketCard';
import { OrderContextModal } from './OrderContextModal';
import {
  getKdsAudioPrefs,
  setKdsAudioPrefs,
  playSlaBreachChime,
} from './kds-audio';
import {
  sortKdsItems,
  buildBatchSummary,
  filterConfirmedOrders,
  filterPreparingOrders,
  filterReadyOrders,
  countReadyItems,
  filterKdsItemsByCourse,
  filterKdsItemsByStation,
  groupKdsItemsForExpo,
  computeSlaState,
  canStaffMarkItemServed,
} from './kds-utils';

export type KdsTabMode =
  | 'ACTIVE_QUEUE'
  | 'EXPO'
  | 'UPCOMING_SCHEDULED'
  | 'SERVE_LATER_HOLD'
  | 'ORDER_TICKETS';

export interface KdsKanbanBoardProps {
  currentOutlet?: Outlet;
  currentUser?: StaffMember | null;
  currentUserRole?: string | null;
  kitchenCanMarkServed?: boolean;
  kitchenStations?: KitchenStation[];
  canMultiStationKds?: boolean;
  canVoidItem?: boolean;
  canPrintKot?: boolean;
  recentBumpedCount?: number;
  onTransitionItem?: (
    orderId: string,
    itemId: string,
    nextStatus: 'PREPARING' | 'READY' | 'SERVED',
  ) => void | Promise<void>;
  onTransitionOrder?: (
    orderId: string,
    nextStatus: Order['status'],
    reason?: string,
  ) => void | Promise<void>;
  onVoidItem?: (
    orderId: string,
    itemId: string,
    reason: string,
  ) => boolean | void | Promise<boolean | void>;
  onPrintKot?: (
    orderId: string,
    itemId?: string,
    stationId?: string | null,
  ) => void | Promise<void>;
  onRecallItem?: (
    orderId: string,
    itemId: string,
  ) => boolean | void | Promise<boolean | void>;
  onFetchRecentBumped?: () => Promise<KdsItemTicket[]>;
  onAudioMutedChange?: (muted: boolean) => void;
  onSettleOrder?: (order: Order) => void;
  onCheckinFireOrder?: (orderId: string) => Promise<boolean> | boolean | void;
  onSelectOutlet?: (outletId: string) => void;
  className?: string;
  style?: React.CSSProperties;
}

export function KdsKanbanBoard({
  currentOutlet: propOutlet,
  currentUser: propUser,
  currentUserRole,
  kitchenCanMarkServed,
  kitchenStations = [],
  canMultiStationKds = false,
  canVoidItem = true,
  canPrintKot = false,
  recentBumpedCount,
  onTransitionItem,
  onTransitionOrder,
  onVoidItem,
  onPrintKot,
  onRecallItem,
  onFetchRecentBumped,
  onAudioMutedChange,
  onSettleOrder,
  onCheckinFireOrder,
  onSelectOutlet,
  className,
  style,
}: KdsKanbanBoardProps = {}) {
  // Read reactive live state from Zustand store
  const orders = useStaffStore((s) => s.orders);
  const kdsItems = useStaffStore((s) => s.kdsItems);
  const storeUser = useStaffStore((s) => s.currentUser);
  const selectedOutletId = useStaffStore((s) => s.selectedOutletId);
  const setSelectedOutletId = useStaffStore((s) => s.setSelectedOutletId);

  // KDS internal tabs: Active Queue (default), Expo View, Upcoming Scheduled, Serve Later Hold, or Order Tickets
  const [activeTabMode, setActiveTabMode] = useState<KdsTabMode>('ACTIVE_QUEUE');
  const [selectedCourse, setSelectedCourse] = useState<'ALL' | 1 | 2 | 3 | 4>('ALL');
  const [selectedStationId, setSelectedStationId] = useState<string>('ALL');

  // 15-Minute Ticket Recall Drawer State
  const [showRecallDrawer, setShowRecallDrawer] = useState(false);
  const [recentBumpedItems, setRecentBumpedItems] = useState<KdsItemTicket[]>([]);
  const [loadingRecall, setLoadingRecall] = useState(false);
  const [recallingItemId, setRecallingItemId] = useState<string | null>(null);
  const [checkingInOrderId, setCheckingInOrderId] = useState<string | null>(null);
  const [recallError, setRecallError] = useState('');
  const [inspectedOrderTarget, setInspectedOrderTarget] = useState<{
    orderId: string;
    focusItemId: string | null;
  } | null>(null);

  // Web Audio Prefs & SLA Breach Chime Tracking
  const [audioPrefs, setAudioPrefs] = useState(() => getKdsAudioPrefs());
  const breachedSlaIdsRef = useRef<Set<string>>(new Set());
  const hasHydratedSlaRef = useRef(false);
  const lastBreachChimeAtRef = useRef<number>(0);

  // 30-second interval ticker for live urgency countdowns and re-sorting
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    const ticker = setInterval(() => {
      setNowMs(Date.now());
    }, 30000);
    return () => clearInterval(ticker);
  }, []);

  // Reset selected station if entitlements change or selected station removed
  useEffect(() => {
    if (selectedStationId === 'ALL' || selectedStationId === 'UNASSIGNED') return;
    if (!canMultiStationKds || !kitchenStations.some((s) => s.id === selectedStationId)) {
      setSelectedStationId('ALL');
    }
  }, [canMultiStationKds, kitchenStations, selectedStationId]);

  // Monitor items crossing into RED SLA breach and trigger throttled urgent pulse chime
  useEffect(() => {
    if (kdsItems.length === 0) return;
    const newlyBreached: string[] = [];
    for (const item of kdsItems) {
      if (
        (item.itemStatus !== 'CONFIRMED' && item.itemStatus !== 'PREPARING') ||
        item.holdStatus === 'SERVE_LATER_HOLD' ||
        item.holdStatus === 'SCHEDULED_WAIT'
      ) {
        continue;
      }
      const sla = computeSlaState(item, nowMs);
      if (sla.severity === 'RED' && !breachedSlaIdsRef.current.has(item.itemId)) {
        breachedSlaIdsRef.current.add(item.itemId);
        newlyBreached.push(item.itemId);
      }
    }
    if (!hasHydratedSlaRef.current) {
      hasHydratedSlaRef.current = true;
      return;
    }
    if (newlyBreached.length > 0 && !audioPrefs.muted) {
      const elapsedSinceLast = Date.now() - lastBreachChimeAtRef.current;
      if (elapsedSinceLast >= 15000) {
        lastBreachChimeAtRef.current = Date.now();
        playSlaBreachChime(audioPrefs.volume);
      }
    }
  }, [kdsItems, nowMs, audioPrefs.muted, audioPrefs.volume]);

  const user = propUser || storeUser;

  // Resolve current outlet metadata
  const fallbackOutlet: Outlet = {
    id: selectedOutletId || '',
    orgId: '',
    name: 'Selected Outlet',
    shortName: 'Outlet',
    address: '',
    timezone: 'Asia/Kolkata',
    isActive: true,
  };
  const outlet =
    propOutlet ||
    (typeof window !== 'undefined'
      ? getStoredOutlets().find((o) => o.id === selectedOutletId) || getStoredOutlets()[0] || fallbackOutlet
      : fallbackOutlet);
  const storeRole = useStaffStore((s) => s.currentRole);
  const effectiveUserRole = currentUserRole ?? user?.role ?? storeRole;
  const effectiveKitchenCanMarkServed =
    kitchenCanMarkServed ?? Boolean(outlet?.kitchenCanMarkServed);
  const allowMarkServed = canStaffMarkItemServed(
    effectiveUserRole,
    effectiveKitchenCanMarkServed,
  );

  const handleSwitchOutlet = (outletId: string) => {
    if (onSelectOutlet) {
      onSelectOutlet(outletId);
    } else {
      setSelectedOutletId(outletId);
    }
  };

  const openRecallDrawer = async () => {
    setShowRecallDrawer(true);
    setLoadingRecall(true);
    setRecallError('');
    try {
      if (onFetchRecentBumped) {
        const list = await onFetchRecentBumped();
        setRecentBumpedItems(Array.isArray(list) ? list : []);
      } else {
        const qs = outlet.id ? `?outlet_id=${encodeURIComponent(outlet.id)}` : '';
        const res = await consoleAuthFetch(`/api/v1/console/orders/kds/recent-bumped${qs}`);
        if (!res.ok) {
          setRecallError(`Failed to load bumped tickets (HTTP ${res.status})`);
          setRecentBumpedItems([]);
        } else {
          const data = await res.json();
          setRecentBumpedItems(Array.isArray(data) ? data : (data?.items ?? []));
        }
      }
    } catch {
      setRecallError('Network error loading recently bumped tickets.');
    } finally {
      setLoadingRecall(false);
    }
  };

  const handleRecallTicket = async (item: KdsItemTicket) => {
    if (recallingItemId) return;
    setRecallingItemId(item.itemId);
    setRecallError('');
    try {
      if (onRecallItem) {
        const ok = await onRecallItem(item.orderId, item.itemId);
        if (ok === false) {
          setRecallError('Recall window expired or item cannot be recalled.');
          return;
        }
      } else {
        const res = await consoleAuthFetch(
          `/api/v1/console/orders/${encodeURIComponent(item.orderId)}/items/${encodeURIComponent(item.itemId)}/recall`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          },
        );
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          setRecallError(err?.detail || err?.message || `Recall failed (HTTP ${res.status})`);
          return;
        }
      }
      setRecentBumpedItems((prev) => prev.filter((x) => x.itemId !== item.itemId));
    } catch {
      setRecallError('Network error recalling dish.');
    } finally {
      setRecallingItemId(null);
    }
  };

  const handleToggleAudioMute = () => {
    const next = setKdsAudioPrefs({ muted: !audioPrefs.muted });
    setAudioPrefs(next);
    if (onAudioMutedChange) onAudioMutedChange(next.muted);
  };

  const handleVolumeChange = (nextVol: number) => {
    const next = setKdsAudioPrefs({ volume: nextVol, muted: nextVol <= 0 });
    setAudioPrefs(next);
    if (onAudioMutedChange) onAudioMutedChange(next.muted);
  };

  // Filter KDS items by selected course and (if enabled) selected kitchen station
  const courseFilteredItems = useMemo(() => {
    return filterKdsItemsByCourse(kdsItems, selectedCourse);
  }, [kdsItems, selectedCourse]);

  const showStationFilterBar = canMultiStationKds && kitchenStations.length > 0;

  const stationFilteredItems = useMemo(() => {
    if (!showStationFilterBar) return courseFilteredItems;
    return filterKdsItemsByStation(courseFilteredItems, selectedStationId);
  }, [courseFilteredItems, showStationFilterBar, selectedStationId]);

  const expoTableGroups = useMemo(() => {
    return groupKdsItemsForExpo(courseFilteredItems);
  }, [courseFilteredItems]);

  // Tab 1: Active Queue items
  // Column 1: Fire Now / Queued (ACTIVE or RELEASED and not PREPARING/READY/SERVED)
  const queuedItems = useMemo(() => {
    const raw = stationFilteredItems.filter(
      (it) =>
        (it.holdStatus === 'ACTIVE' || it.holdStatus === 'RELEASED') &&
        (it.itemStatus === 'PENDING' || it.itemStatus === 'CONFIRMED' || it.itemStatus === 'CREATED'),
    );
    return sortKdsItems(raw);
  }, [stationFilteredItems]);

  // Column 2: Cooking (PREPARING)
  const cookingItems = useMemo(() => {
    const raw = stationFilteredItems.filter((it) => it.itemStatus === 'PREPARING');
    return sortKdsItems(raw);
  }, [stationFilteredItems]);

  // Column 3: Ready on Pass (READY)
  const readyItems = useMemo(() => {
    const raw = stationFilteredItems.filter((it) => it.itemStatus === 'READY');
    return sortKdsItems(raw);
  }, [stationFilteredItems]);

  // Tab 2: Upcoming Scheduled (SCHEDULED_WAIT)
  const scheduledWaitItems = useMemo(() => {
    const raw = stationFilteredItems.filter((it) => it.holdStatus === 'SCHEDULED_WAIT');
    return sortKdsItems(raw);
  }, [stationFilteredItems]);

  const awaitingCheckinOrders = useMemo(() => {
    return orders.filter(
      (o) =>
        o.orderType === 'PRE_BOOK_DINE_IN' &&
        Boolean(o.awaitingGuestCheckin) &&
        o.status !== 'CANCELLED' &&
        o.status !== 'BILLED',
    );
  }, [orders]);

  const triggerCheckinFire = async (orderId: string) => {
    if (checkingInOrderId === orderId) return;
    setCheckingInOrderId(orderId);
    try {
      if (onCheckinFireOrder) {
        await onCheckinFireOrder(orderId);
      } else {
        await consoleAuthFetch(`/api/v1/console/orders/${encodeURIComponent(orderId)}/checkin-fire`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
      }
    } finally {
      setCheckingInOrderId(null);
    }
  };

  // Tab 3: Serve Later Hold (SERVE_LATER_HOLD)
  const serveLaterHoldItems = useMemo(() => {
    const raw = stationFilteredItems.filter((it) => it.holdStatus === 'SERVE_LATER_HOLD');
    return sortKdsItems(raw);
  }, [stationFilteredItems]);

  // Batch Cook Summary: aggregates active dishes across Queued + Cooking for active station filter
  const batchSummary = useMemo(() => {
    const activeForBatch = stationFilteredItems.filter(
      (it) =>
        (it.holdStatus === 'ACTIVE' || it.holdStatus === 'RELEASED') &&
        it.itemStatus !== 'READY' &&
        it.itemStatus !== 'SERVED' &&
        it.itemStatus !== 'CANCELLED',
    );
    return buildBatchSummary(activeForBatch);
  }, [stationFilteredItems]);

  // Legacy Order-grouped partitions (for the Order Tickets toggle)
  const confirmedOrders = filterConfirmedOrders(orders);
  const preparingOrders = filterPreparingOrders(orders);
  const readyOrders = filterReadyOrders(orders);
  const readyItemsCount = countReadyItems(orders);

  const { orderById, orderItemCountByOrderId } = useMemo(() => {
    const oMap = new Map<string, Order>();
    const countMap = new Map<string, Set<string>>();
    for (const o of orders) {
      oMap.set(o.id, o);
      const s = new Set<string>();
      for (const it of o.items || []) s.add(it.id);
      countMap.set(o.id, s);
    }
    for (const t of kdsItems) {
      const s = countMap.get(t.orderId) ?? new Set<string>();
      s.add(t.itemId);
      countMap.set(t.orderId, s);
    }
    const counts = new Map<string, number>();
    countMap.forEach((set, id) => counts.set(id, set.size));
    return { orderById: oMap, orderItemCountByOrderId: counts };
  }, [orders, kdsItems]);

  const handleInspectOrder = (orderId: string, focusItemId: string | null) => {
    setInspectedOrderTarget({ orderId, focusItemId });
  };

  const totalActiveQueueCount = queuedItems.length + cookingItems.length + readyItems.length;

  return (
    <div
      className={`kds-kanban-container ${className || ''}`}
      style={{ padding: '20px 24px', ...style }}
      aria-label="Kitchen Display System Kanban Board"
    >
      {/* ── Top Header & Tab Controls ── */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '16px',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div>
          <h2 style={{ fontSize: '1.4rem', fontWeight: 800 }}>
            Kitchen Display System (KDS)
          </h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
            Live Item Priority Queue for {outlet.shortName || outlet.name} · Auto-sorted by urgency
          </p>
        </div>

        {/* ── Tab Switcher: Active Queue / Scheduled Wait / Serve Later Hold / Order Tickets ── */}
        <div
          style={{
            background: 'var(--bg-surface, #1e222b)',
            border: '1px solid var(--border-light, rgba(255, 255, 255, 0.1))',
            borderRadius: '8px',
            padding: '4px',
            display: 'flex',
            gap: '4px',
            flexWrap: 'wrap',
          }}
        >
          <button
            type="button"
            onClick={() => setActiveTabMode('ACTIVE_QUEUE')}
            style={{
              padding: '7px 14px',
              borderRadius: '6px',
              fontSize: '0.82rem',
              fontWeight: 800,
              border: 'none',
              cursor: 'pointer',
              background: activeTabMode === 'ACTIVE_QUEUE' ? 'var(--accent-cyan, #06b6d4)' : 'transparent',
              color: activeTabMode === 'ACTIVE_QUEUE' ? '#000' : 'var(--text-secondary, #94a3b8)',
              transition: 'all 0.15s ease',
            }}
          >
            🔥 Active Queue ({totalActiveQueueCount})
          </button>

          <button
            type="button"
            onClick={() => setActiveTabMode('EXPO')}
            style={{
              padding: '7px 14px',
              borderRadius: '6px',
              fontSize: '0.82rem',
              fontWeight: 800,
              border: 'none',
              cursor: 'pointer',
              background: activeTabMode === 'EXPO' ? '#10b981' : 'transparent',
              color: activeTabMode === 'EXPO' ? '#000' : 'var(--text-secondary, #94a3b8)',
              transition: 'all 0.15s ease',
            }}
          >
            🎯 Expo View ({expoTableGroups.length})
          </button>

          <button
            type="button"
            onClick={() => setActiveTabMode('UPCOMING_SCHEDULED')}
            style={{
              padding: '7px 14px',
              borderRadius: '6px',
              fontSize: '0.82rem',
              fontWeight: 800,
              border: 'none',
              cursor: 'pointer',
              background: activeTabMode === 'UPCOMING_SCHEDULED' ? 'var(--accent-cyan, #06b6d4)' : 'transparent',
              color: activeTabMode === 'UPCOMING_SCHEDULED' ? '#000' : 'var(--text-secondary, #94a3b8)',
              transition: 'all 0.15s ease',
            }}
          >
            ⏰ Upcoming Scheduled ({scheduledWaitItems.length})
          </button>

          <button
            type="button"
            onClick={() => setActiveTabMode('SERVE_LATER_HOLD')}
            style={{
              padding: '7px 14px',
              borderRadius: '6px',
              fontSize: '0.82rem',
              fontWeight: 800,
              border: 'none',
              cursor: 'pointer',
              background: activeTabMode === 'SERVE_LATER_HOLD' ? 'var(--accent-cyan, #06b6d4)' : 'transparent',
              color: activeTabMode === 'SERVE_LATER_HOLD' ? '#000' : 'var(--text-secondary, #94a3b8)',
              transition: 'all 0.15s ease',
            }}
          >
            ⏳ Serve Later Hold ({serveLaterHoldItems.length})
          </button>

          <button
            type="button"
            onClick={() => setActiveTabMode('ORDER_TICKETS')}
            style={{
              padding: '7px 12px',
              borderRadius: '6px',
              fontSize: '0.82rem',
              fontWeight: 700,
              border: 'none',
              cursor: 'pointer',
              background: activeTabMode === 'ORDER_TICKETS' ? 'rgba(255, 255, 255, 0.15)' : 'transparent',
              color: activeTabMode === 'ORDER_TICKETS' ? '#fff' : 'var(--text-secondary, #94a3b8)',
              transition: 'all 0.15s ease',
            }}
          >
            📋 Order Tickets ({orders.length})
          </button>
        </div>

        {/* ── Recall (15m) + Web Audio Controls ── */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={openRecallDrawer}
            style={{
              padding: '7px 12px',
              borderRadius: '8px',
              fontSize: '0.82rem',
              fontWeight: 800,
              border: '1px solid rgba(244, 63, 94, 0.45)',
              background: 'rgba(244, 63, 94, 0.14)',
              color: '#fda4af',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            ↩ Recall
            {typeof recentBumpedCount === 'number' && recentBumpedCount > 0
              ? ` (${recentBumpedCount})`
              : ''}
          </button>

          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 10px',
              borderRadius: '8px',
              background: 'rgba(255, 255, 255, 0.04)',
              border: '1px solid rgba(255, 255, 255, 0.1)',
            }}
          >
            <button
              type="button"
              onClick={handleToggleAudioMute}
              title={audioPrefs.muted ? 'Unmute KDS chimes' : 'Mute KDS chimes'}
              style={{
                background: 'transparent',
                border: 'none',
                color: audioPrefs.muted ? '#94a3b8' : '#10b981',
                fontWeight: 800,
                fontSize: '0.8rem',
                cursor: 'pointer',
                padding: '2px 4px',
              }}
            >
              {audioPrefs.muted ? '🔇 Muted' : '🔊 Chimes'}
            </button>
            <input
              type="range"
              aria-label="KDS Chime Volume"
              min={0}
              max={1}
              step={0.1}
              value={audioPrefs.muted ? 0 : audioPrefs.volume}
              onChange={(e) => handleVolumeChange(Number.parseFloat(e.target.value))}
              style={{ width: '58px', accentColor: '#10b981', cursor: 'pointer' }}
            />
          </div>
        </div>
      </div>

      {/* ── Multi-Station KDS Filter Bar (PostgreSQL-driven) ── */}
      {showStationFilterBar && activeTabMode !== 'ORDER_TICKETS' && activeTabMode !== 'EXPO' && (
        <div
          aria-label="Kitchen Stations Filter"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            marginBottom: '14px',
            overflowX: 'auto',
            paddingBottom: '4px',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: '0.78rem', fontWeight: 800, color: '#94a3b8', marginRight: '4px' }}>
            🍳 Station:
          </span>
          <button
            type="button"
            onClick={() => setSelectedStationId('ALL')}
            style={{
              padding: '5px 12px',
              borderRadius: '20px',
              fontSize: '0.78rem',
              fontWeight: 800,
              border:
                selectedStationId === 'ALL'
                  ? '1px solid #38bdf8'
                  : '1px solid rgba(255, 255, 255, 0.12)',
              background:
                selectedStationId === 'ALL'
                  ? 'rgba(56, 189, 248, 0.16)'
                  : 'rgba(255, 255, 255, 0.04)',
              color: selectedStationId === 'ALL' ? '#38bdf8' : '#cbd5e1',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            All Stations ({courseFilteredItems.filter((i) => i.itemStatus !== 'SERVED' && i.itemStatus !== 'CANCELLED').length})
          </button>

          {kitchenStations
            .filter((s) => s.isActive || s.id === selectedStationId)
            .map((st) => {
              const count = courseFilteredItems.filter(
                (i) =>
                  i.stationId === st.id &&
                  i.itemStatus !== 'SERVED' &&
                  i.itemStatus !== 'CANCELLED',
              ).length;
              const isSelected = selectedStationId === st.id;
              return (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => setSelectedStationId(st.id)}
                  style={{
                    padding: '5px 12px',
                    borderRadius: '20px',
                    fontSize: '0.78rem',
                    fontWeight: 800,
                    border: isSelected
                      ? `1px solid ${st.colorHex}`
                      : '1px solid rgba(255, 255, 255, 0.12)',
                    background: isSelected ? `${st.colorHex}26` : 'rgba(255, 255, 255, 0.04)',
                    color: isSelected ? st.colorHex : '#e2e8f0',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <span
                    style={{
                      width: '8px',
                      height: '8px',
                      borderRadius: '999px',
                      background: st.colorHex,
                    }}
                  />
                  {st.name} ({count})
                </button>
              );
            })}

          {courseFilteredItems.some(
            (i) => !i.stationId && i.itemStatus !== 'SERVED' && i.itemStatus !== 'CANCELLED',
          ) && (
            <button
              type="button"
              onClick={() => setSelectedStationId('UNASSIGNED')}
              style={{
                padding: '5px 12px',
                borderRadius: '20px',
                fontSize: '0.78rem',
                fontWeight: 700,
                border:
                  selectedStationId === 'UNASSIGNED'
                    ? '1px solid #f59e0b'
                    : '1px solid rgba(255, 255, 255, 0.12)',
                background:
                  selectedStationId === 'UNASSIGNED'
                    ? 'rgba(245, 158, 11, 0.16)'
                    : 'rgba(255, 255, 255, 0.04)',
                color: selectedStationId === 'UNASSIGNED' ? '#fbbf24' : '#94a3b8',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              Unassigned (
              {
                courseFilteredItems.filter(
                  (i) =>
                    !i.stationId && i.itemStatus !== 'SERVED' && i.itemStatus !== 'CANCELLED',
                ).length
              }
              )
            </button>
          )}
        </div>
      )}

      {/* ── Compact Batch Cook Summary Strip ── */}
      {batchSummary.length > 0 && activeTabMode !== 'ORDER_TICKETS' && activeTabMode !== 'EXPO' && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            padding: '10px 16px',
            background: 'linear-gradient(90deg, rgba(56, 189, 248, 0.1), rgba(16, 185, 129, 0.08))',
            border: '1px solid rgba(56, 189, 248, 0.25)',
            borderRadius: '10px',
            marginBottom: '18px',
            overflowX: 'auto',
            flexWrap: 'wrap',
          }}
          aria-label="Batch Cook Summary Strip"
        >
          <span
            style={{
              fontWeight: 800,
              color: '#38bdf8',
              fontSize: '0.85rem',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              whiteSpace: 'nowrap',
            }}
          >
            <span>🍳</span> Active Batch:
          </span>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {batchSummary.map((b) => (
              <span
                key={b.dishName}
                style={{
                  background: 'rgba(255, 255, 255, 0.08)',
                  border:
                    b.allergenQty > 0
                      ? '1px solid rgba(239, 68, 68, 0.45)'
                      : '1px solid rgba(255, 255, 255, 0.15)',
                  padding: '3px 10px',
                  borderRadius: '20px',
                  fontSize: '0.82rem',
                  fontWeight: 700,
                  color: '#f8fafc',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  whiteSpace: 'nowrap',
                }}
              >
                <span>
                  <strong style={{ color: '#38bdf8', marginRight: '4px' }}>{b.totalQty}×</strong>
                  {b.dishName}
                </span>

                {b.customQty > 0 && (
                  <span
                    style={{
                      fontSize: '0.7rem',
                      fontWeight: 700,
                      color: '#94a3b8',
                      background: 'rgba(255, 255, 255, 0.06)',
                      padding: '1px 6px',
                      borderRadius: '999px',
                    }}
                  >
                    {b.standardQty > 0 ? `${b.standardQty} Std · ${b.customQty} Custom` : `${b.customQty} Custom`}
                  </span>
                )}

                {b.allergenQty > 0 && (
                  <span
                    style={{
                      fontSize: '0.7rem',
                      fontWeight: 800,
                      color: '#fecaca',
                      background: 'rgba(220, 38, 38, 0.28)',
                      border: '1px solid rgba(239, 68, 68, 0.55)',
                      padding: '1px 6px',
                      borderRadius: '999px',
                    }}
                  >
                    ⚠️ {b.allergenQty} Allergy
                  </span>
                )}

                {b.halfQty > 0 && (
                  <span
                    style={{
                      fontSize: '0.7rem',
                      fontWeight: 800,
                      color: '#fcd34d',
                      background: 'rgba(245, 158, 11, 0.18)',
                      border: '1px solid rgba(245, 158, 11, 0.42)',
                      padding: '1px 6px',
                      borderRadius: '999px',
                    }}
                  >
                    {b.halfQty} Half
                  </span>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* ── Course Sequence Quick Filter Pills ── */}
      {activeTabMode !== 'ORDER_TICKETS' && (
        <div
          style={{
            display: 'flex',
            gap: '8px',
            marginBottom: '18px',
            overflowX: 'auto',
            paddingBottom: '2px',
          }}
        >
          {(
            [
              { key: 'ALL', label: 'All Courses' },
              { key: 1, label: '🥗 Course 1 · Starters' },
              { key: 2, label: '🍛 Course 2 · Mains' },
              { key: 3, label: '🍨 Course 3 · Desserts' },
              { key: 4, label: '☕ Course 4 · Beverages' },
            ] as const
          ).map((c) => (
            <button
              key={c.key}
              type="button"
              onClick={() => setSelectedCourse(c.key)}
              style={{
                padding: '5px 12px',
                borderRadius: '20px',
                fontSize: '0.78rem',
                fontWeight: 700,
                border: selectedCourse === c.key ? '1px solid #38bdf8' : '1px solid rgba(255, 255, 255, 0.12)',
                background: selectedCourse === c.key ? 'rgba(56, 189, 248, 0.15)' : 'rgba(255, 255, 255, 0.04)',
                color: selectedCourse === c.key ? '#38bdf8' : 'var(--text-secondary, #94a3b8)',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}

      {/* ── TAB 1: ACTIVE QUEUE (3 Kanban Columns) ── */}
      {activeTabMode === 'ACTIVE_QUEUE' && (
        <>
          {totalActiveQueueCount === 0 ? (
            <div
              style={{
                background: 'var(--bg-card, #131722)',
                border: '1.5px dashed var(--border-light, rgba(255, 255, 255, 0.15))',
                borderRadius: '12px',
                padding: '60px 20px',
                textAlign: 'center',
                maxWidth: '600px',
                margin: '40px auto',
              }}
            >
              <div style={{ fontSize: '48px', marginBottom: '16px' }}>🍳</div>
              <h3 style={{ fontSize: '1.25rem', fontWeight: 700, marginBottom: '8px' }}>
                All Clear on the Kitchen Pass!
              </h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                No active plates in queue for {outlet.shortName || outlet.name}. Paid customer orders
                appear here with live fire countdowns and chimes.
              </p>
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                gap: '20px',
                alignItems: 'start',
              }}
            >
              {/* Column 1: Fire Now / Queued */}
              <div
                style={{
                  background: 'rgba(255, 255, 255, 0.02)',
                  borderRadius: '12px',
                  padding: '16px',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: '14px',
                    paddingBottom: '10px',
                    borderBottom: '2px solid rgba(245, 158, 11, 0.5)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span
                      style={{
                        width: '10px',
                        height: '10px',
                        borderRadius: '50%',
                        background: '#f59e0b',
                      }}
                    />
                    <h3 style={{ fontSize: '0.95rem', fontWeight: 800, letterSpacing: '0.04em' }}>
                      FIRE NOW / QUEUED
                    </h3>
                  </div>
                  <span
                    style={{
                      background: 'rgba(245, 158, 11, 0.15)',
                      color: '#fbbf24',
                      padding: '2px 8px',
                      borderRadius: '10px',
                      fontSize: '0.8rem',
                      fontWeight: 800,
                    }}
                  >
                    {queuedItems.length}
                  </span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {queuedItems.length === 0 ? (
                    <div
                      style={{
                        padding: '30px 16px',
                        textAlign: 'center',
                        color: 'var(--text-secondary, #94a3b8)',
                        fontSize: '0.85rem',
                      }}
                    >
                      No queued items waiting to fire.
                    </div>
                  ) : (
                    queuedItems.map((ticket) => (
                      <KdsItemCard
                        key={ticket.itemId}
                        ticket={ticket}
                        nowMs={nowMs}
                        orderItemsCount={orderItemCountByOrderId.get(ticket.orderId)}
                        currentUserRole={effectiveUserRole}
                        kitchenCanMarkServed={effectiveKitchenCanMarkServed}
                        onInspectOrder={handleInspectOrder}
                        onTransitionItem={onTransitionItem}
                        onVoidItem={onVoidItem}
                        onPrintKot={onPrintKot}
                        canVoidItem={canVoidItem}
                        canPrintKot={canPrintKot}
                      />
                    ))
                  )}
                </div>
              </div>

              {/* Column 2: Cooking (PREPARING) */}
              <div
                style={{
                  background: 'rgba(255, 255, 255, 0.02)',
                  borderRadius: '12px',
                  padding: '16px',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: '14px',
                    paddingBottom: '10px',
                    borderBottom: '2px solid rgba(56, 189, 248, 0.5)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span
                      style={{
                        width: '10px',
                        height: '10px',
                        borderRadius: '50%',
                        background: '#38bdf8',
                      }}
                    />
                    <h3 style={{ fontSize: '0.95rem', fontWeight: 800, letterSpacing: '0.04em' }}>
                      COOKING
                    </h3>
                  </div>
                  <span
                    style={{
                      background: 'rgba(56, 189, 248, 0.15)',
                      color: '#38bdf8',
                      padding: '2px 8px',
                      borderRadius: '10px',
                      fontSize: '0.8rem',
                      fontWeight: 800,
                    }}
                  >
                    {cookingItems.length}
                  </span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {cookingItems.length === 0 ? (
                    <div
                      style={{
                        padding: '30px 16px',
                        textAlign: 'center',
                        color: 'var(--text-secondary, #94a3b8)',
                        fontSize: '0.85rem',
                      }}
                    >
                      No items currently on pans.
                    </div>
                  ) : (
                    cookingItems.map((ticket) => (
                      <KdsItemCard
                        key={ticket.itemId}
                        ticket={ticket}
                        nowMs={nowMs}
                        orderItemsCount={orderItemCountByOrderId.get(ticket.orderId)}
                        currentUserRole={effectiveUserRole}
                        kitchenCanMarkServed={effectiveKitchenCanMarkServed}
                        onInspectOrder={handleInspectOrder}
                        onTransitionItem={onTransitionItem}
                        onVoidItem={onVoidItem}
                        onPrintKot={onPrintKot}
                        canVoidItem={canVoidItem}
                        canPrintKot={canPrintKot}
                      />
                    ))
                  )}
                </div>
              </div>

              {/* Column 3: Ready on Pass (READY) */}
              <div
                style={{
                  background: 'rgba(255, 255, 255, 0.02)',
                  borderRadius: '12px',
                  padding: '16px',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: '14px',
                    paddingBottom: '10px',
                    borderBottom: '2px solid rgba(16, 185, 129, 0.5)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span
                      style={{
                        width: '10px',
                        height: '10px',
                        borderRadius: '50%',
                        background: '#10b981',
                      }}
                    />
                    <h3 style={{ fontSize: '0.95rem', fontWeight: 800, letterSpacing: '0.04em' }}>
                      READY ON PASS
                    </h3>
                  </div>
                  <span
                    style={{
                      background: 'rgba(16, 185, 129, 0.15)',
                      color: '#34d399',
                      padding: '2px 8px',
                      borderRadius: '10px',
                      fontSize: '0.8rem',
                      fontWeight: 800,
                    }}
                  >
                    {readyItems.length}
                  </span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {readyItems.length === 0 ? (
                    <div
                      style={{
                        padding: '30px 16px',
                        textAlign: 'center',
                        color: 'var(--text-secondary, #94a3b8)',
                        fontSize: '0.85rem',
                      }}
                    >
                      Pass is empty. Pick up plated dishes promptly.
                    </div>
                  ) : (
                    readyItems.map((ticket) => (
                      <KdsItemCard
                        key={ticket.itemId}
                        ticket={ticket}
                        nowMs={nowMs}
                        orderItemsCount={orderItemCountByOrderId.get(ticket.orderId)}
                        currentUserRole={effectiveUserRole}
                        kitchenCanMarkServed={effectiveKitchenCanMarkServed}
                        onInspectOrder={handleInspectOrder}
                        onTransitionItem={onTransitionItem}
                        onVoidItem={onVoidItem}
                        onPrintKot={onPrintKot}
                        canVoidItem={canVoidItem}
                        canPrintKot={canPrintKot}
                      />
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ── EXPO COORDINATOR VIEW (Table -> Order across all stations) ── */}
      {activeTabMode === 'EXPO' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div
            style={{
              padding: '12px 16px',
              borderRadius: '10px',
              background: 'rgba(16, 185, 129, 0.08)',
              border: '1px solid rgba(16, 185, 129, 0.3)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div>
              <strong style={{ color: '#34d399', fontSize: '0.92rem' }}>
                🎯 Kitchen Pass / Expo View
              </strong>
              <p style={{ color: '#94a3b8', fontSize: '0.8rem', marginTop: '2px' }}>
                Grouped by Table &rarr; Order across all stations so runners can fire full table trays cleanly.
              </p>
            </div>
            <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#cbd5e1' }}>
              {expoTableGroups.filter((t) => t.allReadyForPass).length} / {expoTableGroups.length} Tables Ready
            </span>
          </div>

          {expoTableGroups.length === 0 ? (
            <div
              style={{
                background: 'var(--bg-card, #131722)',
                borderRadius: '12px',
                padding: '48px 20px',
                textAlign: 'center',
                color: 'var(--text-secondary)',
              }}
            >
              No active dishes waiting at Expo for this outlet.
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))',
                gap: '16px',
                alignItems: 'start',
              }}
            >
              {expoTableGroups.map((tableGroup) => (
                <div
                  key={tableGroup.tableKey}
                  style={{
                    background: 'var(--bg-surface, #1e222b)',
                    border: tableGroup.allReadyForPass
                      ? '2px solid #10b981'
                      : '1px solid rgba(255, 255, 255, 0.1)',
                    borderRadius: '12px',
                    padding: '16px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '8px',
                      paddingBottom: '8px',
                      borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
                    }}
                  >
                    <div>
                      <span style={{ fontSize: '1.05rem', fontWeight: 900, color: '#f8fafc' }}>
                        {tableGroup.orderType === 'TAKEAWAY'
                          ? '🛍️ Takeaway Order'
                          : `🪑 Table ${tableGroup.tableNumber}`}
                      </span>
                    </div>
                    <span
                      style={{
                        padding: '3px 9px',
                        borderRadius: '999px',
                        fontSize: '0.75rem',
                        fontWeight: 800,
                        background: tableGroup.allReadyForPass
                          ? 'rgba(16, 185, 129, 0.2)'
                          : 'rgba(245, 158, 11, 0.16)',
                        color: tableGroup.allReadyForPass ? '#34d399' : '#fbbf24',
                      }}
                    >
                      {tableGroup.allReadyForPass
                        ? '✓ ALL READY ON PASS'
                        : `${tableGroup.readyItems}/${tableGroup.totalItems} Ready`}
                    </span>
                  </div>

                  {tableGroup.orders.map((ord) => (
                    <div
                      key={ord.orderId}
                      style={{
                        background: 'rgba(15, 23, 42, 0.55)',
                        borderRadius: '8px',
                        padding: '10px 12px',
                        border: '1px solid rgba(255, 255, 255, 0.06)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.78rem', gap: '8px', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            onClick={() => handleInspectOrder(ord.orderId, ord.items[0]?.itemId ?? null)}
                            title="View full order & combo breakdown"
                            style={{
                              fontFamily: 'monospace',
                              fontWeight: 800,
                              color: '#fbbf24',
                              background: 'rgba(245, 158, 11, 0.12)',
                              border: '1px solid rgba(245, 158, 11, 0.3)',
                              borderRadius: '5px',
                              padding: '2px 7px',
                              cursor: 'pointer',
                            }}
                          >
                            {ord.orderDisplayId} ↗
                          </button>
                          {ord.dinerLabel && (
                            <span
                              style={{
                                background: 'rgba(56, 189, 248, 0.16)',
                                color: '#38bdf8',
                                border: '1px solid rgba(56, 189, 248, 0.35)',
                                fontWeight: 700,
                                fontSize: '0.7rem',
                                padding: '2px 7px',
                                borderRadius: '999px',
                              }}
                            >
                              👤 {ord.dinerLabel}
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          {canPrintKot && onPrintKot && (
                            <button
                              type="button"
                              onClick={() => void onPrintKot(ord.orderId)}
                              title="Print Expo Order KOT"
                              style={{
                                padding: '2px 7px',
                                borderRadius: '5px',
                                border: '1px solid rgba(56, 189, 248, 0.35)',
                                background: 'rgba(56, 189, 248, 0.12)',
                                color: '#38bdf8',
                                fontSize: '0.7rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              🖨️ KOT
                            </button>
                          )}
                          <span style={{ color: '#94a3b8' }}>
                            {ord.readyCount}/{ord.totalCount} plated
                          </span>
                        </div>
                      </div>

                      {ord.items.map((it) => {
                        const isItemReady = it.itemStatus === 'READY';
                        const isItemCooking = it.itemStatus === 'PREPARING';
                        const stColor = it.stationColor || '#38bdf8';
                        return (
                          <div
                            key={it.itemId}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              fontSize: '0.84rem',
                              paddingTop: '4px',
                              borderTop: '1px dashed rgba(255, 255, 255, 0.06)',
                            }}
                          >
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                <strong style={{ color: '#38bdf8', fontFamily: 'monospace' }}>
                                  {it.quantity}×
                                </strong>
                                <span style={{ color: '#f8fafc', fontWeight: 700 }}>
                                  {it.dishName.replace(/\s*\(Half\)$/i, '').trim()}
                                </span>
                                <span
                                  style={{
                                    padding: '1px 5px',
                                    borderRadius: '4px',
                                    fontSize: '0.64rem',
                                    fontWeight: 800,
                                    background:
                                      it.portion === 'HALF' || /\(Half\)/i.test(it.dishName)
                                        ? 'rgba(59, 130, 246, 0.18)'
                                        : 'rgba(148, 163, 184, 0.14)',
                                    color:
                                      it.portion === 'HALF' || /\(Half\)/i.test(it.dishName)
                                        ? '#93c5fd'
                                        : '#cbd5e1',
                                  }}
                                >
                                  {it.portion === 'HALF' || /\(Half\)/i.test(it.dishName) ? 'HALF' : 'FULL'}
                                </span>
                                {it.isComboItem && (
                                  <span
                                    style={{
                                      padding: '1px 6px',
                                      borderRadius: '4px',
                                      fontSize: '0.64rem',
                                      fontWeight: 800,
                                      background: 'rgba(249, 115, 22, 0.18)',
                                      color: '#fb923c',
                                      border: '1px solid rgba(249, 115, 22, 0.4)',
                                    }}
                                  >
                                    🔥 {it.comboName || 'COMBO'}
                                  </span>
                                )}
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                {it.stationName && (
                                  <span
                                    style={{
                                      padding: '1px 6px',
                                      borderRadius: '4px',
                                      fontSize: '0.68rem',
                                      fontWeight: 800,
                                      background: `${stColor}22`,
                                      color: stColor,
                                      border: `1px solid ${stColor}55`,
                                    }}
                                  >
                                    {it.stationName}
                                  </span>
                                )}
                                <span
                                  style={{
                                    fontSize: '0.68rem',
                                    fontWeight: 800,
                                    color: isItemReady
                                      ? '#34d399'
                                      : isItemCooking
                                      ? '#38bdf8'
                                      : '#fbbf24',
                                  }}
                                >
                                  {isItemReady ? '● READY' : isItemCooking ? '● COOKING' : '● QUEUED'}
                                </span>
                              </div>
                            </div>

                            {onTransitionItem &&
                              (isItemReady && !allowMarkServed ? (
                                <span
                                  style={{
                                    padding: '4px 9px',
                                    borderRadius: '6px',
                                    fontSize: '0.7rem',
                                    fontWeight: 700,
                                    border: '1px solid rgba(16, 185, 129, 0.3)',
                                    background: 'rgba(16, 185, 129, 0.1)',
                                    color: '#6ee7b7',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  ⏳ Waiting Captain
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onTransitionItem(
                                      it.orderId,
                                      it.itemId,
                                      isItemReady
                                        ? 'SERVED'
                                        : isItemCooking
                                        ? 'READY'
                                        : 'PREPARING',
                                    )
                                  }
                                  style={{
                                    padding: '4px 9px',
                                    borderRadius: '6px',
                                    fontSize: '0.72rem',
                                    fontWeight: 800,
                                    border: '1px solid rgba(255, 255, 255, 0.14)',
                                    background: isItemReady
                                      ? 'rgba(16, 185, 129, 0.2)'
                                      : 'rgba(255, 255, 255, 0.06)',
                                    color: isItemReady ? '#34d399' : '#e2e8f0',
                                    cursor: 'pointer',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {isItemReady ? '✓ Serve' : isItemCooking ? 'Ready' : 'Start'}
                                </button>
                              ))}
                          </div>
                        );
                      })}
                    </div>
                  ))}

                  {tableGroup.allReadyForPass &&
                    onTransitionItem &&
                    (allowMarkServed ? (
                      <button
                        type="button"
                        onClick={() => {
                          for (const ord of tableGroup.orders) {
                            for (const it of ord.items) {
                              if (it.itemStatus === 'READY') {
                                void onTransitionItem(it.orderId, it.itemId, 'SERVED');
                              }
                            }
                          }
                        }}
                        style={{
                          width: '100%',
                          padding: '10px',
                          borderRadius: '8px',
                          border: 'none',
                          background: 'linear-gradient(135deg, #10b981, #059669)',
                          color: '#ffffff',
                          fontWeight: 900,
                          fontSize: '0.86rem',
                          cursor: 'pointer',
                        }}
                      >
                        🏃 Call Pass: Serve {tableGroup.orderType === 'TAKEAWAY' ? 'Order' : `Table ${tableGroup.tableNumber}`}!
                      </button>
                    ) : (
                      <div
                        style={{
                          width: '100%',
                          padding: '9px',
                          borderRadius: '8px',
                          border: '1px solid rgba(16, 185, 129, 0.3)',
                          background: 'rgba(16, 185, 129, 0.08)',
                          color: '#6ee7b7',
                          fontWeight: 700,
                          fontSize: '0.8rem',
                          textAlign: 'center',
                        }}
                      >
                        ⏳ All Dishes Ready on Pass · Waiting for Captain Pickup
                      </div>
                    ))}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── TAB 2: UPCOMING SCHEDULED (SCHEDULED_WAIT) ── */}
      {activeTabMode === 'UPCOMING_SCHEDULED' && (
        <div style={{ maxWidth: '1000px', margin: '0 auto' }}>
          <div
            style={{
              padding: '12px 16px',
              borderRadius: '8px',
              background: 'rgba(59, 130, 246, 0.1)',
              border: '1px solid rgba(59, 130, 246, 0.3)',
              marginBottom: '16px',
              color: '#93c5fd',
              fontSize: '0.85rem',
            }}
          >
            ⏰ <strong>Upcoming Scheduled Dishes:</strong> Pre-booked dine-in reservations and takeaway orders
            with future pickup/dining times. The system auto-promotes each item to <strong>ACTIVE</strong> when its target fire time arrives.
          </div>

          {awaitingCheckinOrders.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '16px' }}>
              {awaitingCheckinOrders.map((ord) => (
                <div
                  key={ord.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '12px',
                    padding: '12px 16px',
                    borderRadius: '10px',
                    background: 'rgba(245, 158, 11, 0.14)',
                    border: '1px solid rgba(245, 158, 11, 0.45)',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '0.88rem', fontWeight: 800, color: '#fbbf24' }}>
                      🚗 Awaiting Guest Arrival · {ord.displayId} · Table {ord.tableNumber}
                    </div>
                    <div style={{ fontSize: '0.76rem', color: '#fde68a', marginTop: '2px' }}>
                      {ord.scheduledFor
                        ? `Reserved for ${new Date(ord.scheduledFor).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                        : 'Scheduled Pre-Book'}{' '}
                      · {ord.items.length} dish(es) held until check-in
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={checkingInOrderId === ord.id}
                    onClick={() => void triggerCheckinFire(ord.id)}
                    style={{
                      padding: '8px 14px',
                      borderRadius: '8px',
                      border: 'none',
                      background: 'linear-gradient(135deg, #10b981, #059669)',
                      color: '#ffffff',
                      fontSize: '0.82rem',
                      fontWeight: 800,
                      cursor: 'pointer',
                    }}
                  >
                    {checkingInOrderId === ord.id
                      ? 'Firing Kitchen...'
                      : '✓ Guest Arrived — Fire Kitchen'}
                  </button>
                </div>
              ))}
            </div>
          )}

          {scheduledWaitItems.length === 0 ? (
            <div
              style={{
                background: 'var(--bg-card, #131722)',
                borderRadius: '12px',
                padding: '40px 20px',
                textAlign: 'center',
                color: 'var(--text-secondary)',
              }}
            >
              No upcoming scheduled items found for this outlet.
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
                gap: '16px',
              }}
            >
              {scheduledWaitItems.map((ticket) => (
                <KdsItemCard
                  key={ticket.itemId}
                  ticket={ticket}
                  nowMs={nowMs}
                  orderItemsCount={orderItemCountByOrderId.get(ticket.orderId)}
                  currentUserRole={effectiveUserRole}
                  kitchenCanMarkServed={effectiveKitchenCanMarkServed}
                  onInspectOrder={handleInspectOrder}
                  onTransitionItem={onTransitionItem}
                  onVoidItem={onVoidItem}
                  onPrintKot={onPrintKot}
                  canVoidItem={canVoidItem}
                  canPrintKot={canPrintKot}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── TAB 3: SERVE LATER HOLD (SERVE_LATER_HOLD) ── */}
      {activeTabMode === 'SERVE_LATER_HOLD' && (
        <div style={{ maxWidth: '1000px', margin: '0 auto' }}>
          <div
            style={{
              padding: '12px 16px',
              borderRadius: '8px',
              background: 'rgba(168, 85, 247, 0.1)',
              border: '1px solid rgba(168, 85, 247, 0.3)',
              marginBottom: '16px',
              color: '#d8b4fe',
              fontSize: '0.85rem',
            }}
          >
            🍨 <strong>Serve Later Hold:</strong> Desserts, hot coffees, and after-meal beverages
            held so they stay fresh. Guests release them from their phone, or Captains/Chefs can fire them early.
          </div>

          {serveLaterHoldItems.length === 0 ? (
            <div
              style={{
                background: 'var(--bg-card, #131722)',
                borderRadius: '12px',
                padding: '40px 20px',
                textAlign: 'center',
                color: 'var(--text-secondary)',
              }}
            >
              No desserts or beverages currently on hold.
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
                gap: '16px',
              }}
            >
              {serveLaterHoldItems.map((ticket) => (
                <KdsItemCard
                  key={ticket.itemId}
                  ticket={ticket}
                  nowMs={nowMs}
                  orderItemsCount={orderItemCountByOrderId.get(ticket.orderId)}
                  currentUserRole={effectiveUserRole}
                  kitchenCanMarkServed={effectiveKitchenCanMarkServed}
                  onInspectOrder={handleInspectOrder}
                  onTransitionItem={onTransitionItem}
                  onVoidItem={onVoidItem}
                  onPrintKot={onPrintKot}
                  canVoidItem={canVoidItem}
                  canPrintKot={canPrintKot}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── TAB 4: ORDER TICKETS (Grouped by Order) ── */}
      {activeTabMode === 'ORDER_TICKETS' && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
            gap: '20px',
            alignItems: 'start',
          }}
        >
          {/* Column 1: New / Confirmed Orders */}
          <div
            style={{
              background: 'rgba(255, 255, 255, 0.02)',
              borderRadius: '12px',
              padding: '16px',
              border: '1px solid rgba(255, 255, 255, 0.08)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: '14px',
                paddingBottom: '10px',
                borderBottom: '2px solid rgba(245, 158, 11, 0.5)',
              }}
            >
              <h3 style={{ fontSize: '0.95rem', fontWeight: 800 }}>
                NEW / CONFIRMED ({confirmedOrders.length})
              </h3>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {confirmedOrders.map((order) => (
                <OrderTicketCard
                  key={order.id}
                  order={order}
                  columnType="CONFIRMED"
                  currentUser={user}
                  kitchenCanMarkServed={effectiveKitchenCanMarkServed}
                  onTransitionItem={onTransitionItem}
                  onTransitionOrder={onTransitionOrder}
                  onSettleOrder={onSettleOrder}
                  onPrintKot={onPrintKot}
                  canPrintKot={canPrintKot}
                />
              ))}
            </div>
          </div>

          {/* Column 2: Preparing Orders */}
          <div
            style={{
              background: 'rgba(255, 255, 255, 0.02)',
              borderRadius: '12px',
              padding: '16px',
              border: '1px solid rgba(255, 255, 255, 0.08)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: '14px',
                paddingBottom: '10px',
                borderBottom: '2px solid rgba(56, 189, 248, 0.5)',
              }}
            >
              <h3 style={{ fontSize: '0.95rem', fontWeight: 800 }}>
                COOKING ({preparingOrders.length})
              </h3>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {preparingOrders.map((order) => (
                <OrderTicketCard
                  key={order.id}
                  order={order}
                  columnType="PREPARING"
                  currentUser={user}
                  kitchenCanMarkServed={effectiveKitchenCanMarkServed}
                  onTransitionItem={onTransitionItem}
                  onTransitionOrder={onTransitionOrder}
                  onSettleOrder={onSettleOrder}
                  onPrintKot={onPrintKot}
                  canPrintKot={canPrintKot}
                />
              ))}
            </div>
          </div>

          {/* Column 3: Ready Orders */}
          <div
            style={{
              background: 'rgba(255, 255, 255, 0.02)',
              borderRadius: '12px',
              padding: '16px',
              border: '1px solid rgba(255, 255, 255, 0.08)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: '14px',
                paddingBottom: '10px',
                borderBottom: '2px solid rgba(16, 185, 129, 0.5)',
              }}
            >
              <h3 style={{ fontSize: '0.95rem', fontWeight: 800 }}>
                READY ON PASS ({readyOrders.length} orders · {readyItemsCount} plates)
              </h3>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {readyOrders.map((order) => (
                <OrderTicketCard
                  key={order.id}
                  order={order}
                  columnType="READY"
                  currentUser={user}
                  kitchenCanMarkServed={effectiveKitchenCanMarkServed}
                  onTransitionItem={onTransitionItem}
                  onTransitionOrder={onTransitionOrder}
                  onSettleOrder={onSettleOrder}
                  onPrintKot={onPrintKot}
                  canPrintKot={canPrintKot}
                />
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ── 15-Minute Ticket Recall Drawer / Modal ── */}
      {showRecallDrawer && (
        <div
          onClick={() => setShowRecallDrawer(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(2, 6, 23, 0.72)',
            zIndex: 1100,
            display: 'flex',
            justifyContent: 'flex-end',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            aria-label="Ticket Recall Drawer"
            style={{
              width: '100%',
              maxWidth: '460px',
              height: '100%',
              background: '#0f172a',
              borderLeft: '1px solid rgba(255, 255, 255, 0.12)',
              padding: '22px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
              overflowY: 'auto',
              boxShadow: '-12px 0 40px rgba(0, 0, 0, 0.5)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px' }}>
              <div>
                <h3 style={{ fontSize: '1.1rem', fontWeight: 900, color: '#f8fafc' }}>
                  ↩ Ticket Recall (Last 15 Minutes)
                </h3>
                <p style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '2px' }}>
                  Pull bumped READY or SERVED dishes back into active COOKING queue if bumped early.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowRecallDrawer(false)}
                style={{
                  background: 'rgba(255, 255, 255, 0.08)',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '6px 10px',
                  color: '#cbd5e1',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                ✕
              </button>
            </div>

            {recallError && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: 'rgba(239, 68, 68, 0.14)',
                  border: '1px solid rgba(239, 68, 68, 0.4)',
                  color: '#fca5a5',
                  fontSize: '0.82rem',
                  fontWeight: 700,
                }}
              >
                ⚠️ {recallError}
              </div>
            )}

            {loadingRecall ? (
              <div style={{ padding: '32px 0', textAlign: 'center', color: '#94a3b8', fontSize: '0.86rem' }}>
                Loading recently bumped items...
              </div>
            ) : recentBumpedItems.length === 0 ? (
              <div
                style={{
                  padding: '32px 16px',
                  borderRadius: '10px',
                  border: '1px dashed rgba(255, 255, 255, 0.14)',
                  textAlign: 'center',
                  color: '#94a3b8',
                  fontSize: '0.85rem',
                }}
              >
                No dishes bumped within the last 15 minutes for this outlet.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {recentBumpedItems.map((it) => {
                  const bumpedAtMs = it.bumpedAt ? new Date(it.bumpedAt).getTime() : 0;
                  const minsAgo = bumpedAtMs
                    ? Math.max(0, Math.floor((nowMs - bumpedAtMs) / 60_000))
                    : 0;
                  const minsLeft = Math.max(0, 15 - minsAgo);
                  const isBusy = recallingItemId === it.itemId;
                  return (
                    <div
                      key={it.itemId}
                      style={{
                        padding: '12px 14px',
                        borderRadius: '10px',
                        background: 'rgba(255, 255, 255, 0.04)',
                        border: '1px solid rgba(255, 255, 255, 0.1)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '12px',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <strong style={{ color: '#38bdf8', fontFamily: 'monospace' }}>
                            {it.quantity}×
                          </strong>
                          <span style={{ fontWeight: 800, color: '#f8fafc', fontSize: '0.92rem' }}>
                            {it.dishName}
                          </span>
                          {it.stationName && (
                            <span
                              style={{
                                padding: '1px 6px',
                                borderRadius: '4px',
                                fontSize: '0.68rem',
                                fontWeight: 800,
                                background: `${it.stationColor || '#38bdf8'}22`,
                                color: it.stationColor || '#38bdf8',
                              }}
                            >
                              {it.stationName}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: '4px' }}>
                          {it.orderType === 'TAKEAWAY' ? '🛍️ Takeaway' : `🪑 Table ${it.tableNumber}`} ·{' '}
                          <span style={{ color: '#fbbf24', fontFamily: 'monospace' }}>
                            {it.orderDisplayId}
                          </span>{' '}
                          · {it.itemStatus} · {minsAgo}m ago ({minsLeft}m window left)
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleRecallTicket(it)}
                        style={{
                          padding: '7px 12px',
                          borderRadius: '8px',
                          border: '1px solid rgba(244, 63, 94, 0.5)',
                          background: 'rgba(244, 63, 94, 0.18)',
                          color: '#fda4af',
                          fontWeight: 800,
                          fontSize: '0.78rem',
                          cursor: isBusy ? 'not-allowed' : 'pointer',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {isBusy ? 'Recalling...' : '↩ Recall'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
      <OrderContextModal
        isOpen={inspectedOrderTarget !== null}
        orderId={inspectedOrderTarget?.orderId ?? null}
        focusItemId={inspectedOrderTarget?.focusItemId ?? null}
        order={inspectedOrderTarget ? (orderById.get(inspectedOrderTarget.orderId) ?? null) : null}
        kdsTickets={kdsItems}
        onClose={() => setInspectedOrderTarget(null)}
      />
    </div>
  );
}

export default KdsKanbanBoard;
