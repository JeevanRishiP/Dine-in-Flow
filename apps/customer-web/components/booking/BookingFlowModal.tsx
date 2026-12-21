'use client';

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useOrderStore } from '../../store/useOrderStore';
import {
  customerApiFetch,
  DEFAULT_DEV_OUTLET_ID,
  DEFAULT_DEV_ORG_ID,
  sanitizeTableDigits,
  resolveTenantIds,
  loadGuestSession,
  openManualTableSession,
  openSignedTableSession,
  buildSignedQrTokenFromSearch,
  type OutletTableInfo,
  type GuestSessionState,
} from '../../app/lib/guest-session';
import { getLiveTableValidation } from '../modals/table-modal-utils';
import type { PublicOutletConfig } from '../../app/lib/outlet-config';
import {
  type AvailableTableOption,
  type AvailabilityResult,
  type SlotOption,
  generateTimeSlots,
  formatAvailabilityMessage,
} from './booking-utils';

export interface BookingFlowModalProps {
  isOpen: boolean;
  onClose: () => void;
  showToast?: (msg: string) => void;
  outletId?: string;
  onNavigateMenu?: () => void;
  outletTables?: OutletTableInfo[];
  outletTablesLoaded?: boolean;
  outletConfig?: PublicOutletConfig | null;
  onLoadTables?: (outletId?: string, slug?: string) => Promise<unknown> | void;
  activeSlug?: string;
  onTableConfirmed?: (session: GuestSessionState) => void;
}

export {
  type AvailableTableOption,
  type AvailabilityResult,
  type SlotOption,
  generateTimeSlots,
  formatAvailabilityMessage,
};

export function BookingFlowModal({
  isOpen,
  onClose,
  showToast = (msg: string) => console.log(msg),
  outletId,
  onNavigateMenu,
  outletTables: propOutletTables,
  outletTablesLoaded: propOutletTablesLoaded,
  outletConfig = null,
  onLoadTables,
  activeSlug,
  onTableConfirmed,
}: BookingFlowModalProps) {
  const currentOrderType = useOrderStore((s) => s.orderType);
  const bookingModalTab = useOrderStore((s) => s.bookingModalTab);
  const currentScheduledFor = useOrderStore((s) => s.scheduledFor);
  const currentGuestCount = useOrderStore((s) => s.guestCount);
  const storeSelectedTable = useOrderStore((s) => s.selectedTable);
  const isTableVerified = useOrderStore((s) => s.isTableVerified);
  const tablePax = useOrderStore((s) => s.tablePax);
  const activeOutletId = useOrderStore((s) => s.activeOutletId);
  const activeOrgId = useOrderStore((s) => s.activeOrgId);

  const setBookingDetails = useOrderStore((s) => s.setBookingDetails);
  const clearBookingDetails = useOrderStore((s) => s.clearBookingDetails);
  const setSessionDetails = useOrderStore((s) => s.setSessionDetails);
  const setSelectedTable = useOrderStore((s) => s.setSelectedTable);
  const setIsTableVerified = useOrderStore((s) => s.setIsTableVerified);
  const setOrderType = useOrderStore((s) => s.setOrderType);

  const effectiveTables = propOutletTables ?? [];
  const effectiveTablesLoaded = propOutletTablesLoaded ?? true;
  const effectiveOutlet =
    outletId ||
    activeOutletId ||
    resolveTenantIds(loadGuestSession()).outletId ||
    (process.env.NODE_ENV !== 'production' ? DEFAULT_DEV_OUTLET_ID : '');

  // Local form state
  const [activeTab, setActiveTab] = useState<'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY'>(
    bookingModalTab || currentOrderType || 'DINE_IN',
  );
  const [tableNumberInput, setTableNumberInput] = useState('');
  const [manualQrInput, setManualQrInput] = useState('');
  const [preBookTableInput, setPreBookTableInput] = useState('');
  const [tableSubmitLoading, setTableSubmitLoading] = useState(false);

  const allowPreBook = Boolean(outletConfig?.features?.PRE_BOOK_RESERVATIONS);
  const allowTakeaway = Boolean(outletConfig?.features?.TAKEAWAY_ORDERING);
  const visibleTabCount = 1 + (allowPreBook ? 1 : 0) + (allowTakeaway ? 1 : 0);

  // Sync tab & outlet tables with store when opened
  useEffect(() => {
    if (isOpen) {
      let nextTab = bookingModalTab || currentOrderType || 'DINE_IN';
      if (nextTab === 'PRE_BOOK_DINE_IN' && !allowPreBook) nextTab = 'DINE_IN';
      if (nextTab === 'TAKEAWAY' && !allowTakeaway) nextTab = 'DINE_IN';
      setActiveTab(nextTab);
      const existingDigits =
        storeSelectedTable && storeSelectedTable !== '--' ? sanitizeTableDigits(storeSelectedTable) : '';
      setTableNumberInput((prev) => prev || existingDigits);
      setPreBookTableInput((prev) => prev || existingDigits);

      const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV !== 'production';
      if (!activeOutletId && isDev) {
        setSessionDetails({
          outletId: DEFAULT_DEV_OUTLET_ID,
          orgId: activeOrgId || DEFAULT_DEV_ORG_ID,
        });
      }
      if ((!effectiveTablesLoaded || effectiveTables.length === 0) && onLoadTables) {
        void onLoadTables(effectiveOutlet || undefined, activeSlug);
      }
    }
  }, [
    isOpen,
    bookingModalTab,
    currentOrderType,
    storeSelectedTable,
    activeOutletId,
    activeOrgId,
    effectiveOutlet,
    effectiveTablesLoaded,
    effectiveTables.length,
    onLoadTables,
    activeSlug,
    setSessionDetails,
  ]);

  // Pre-Book state
  const [guestCount, setGuestCountState] = useState<number>(currentGuestCount || 2);
  const [selectedDay, setSelectedDay] = useState<'today' | 'tomorrow'>('today');

  const targetDate = useMemo(() => {
    const d = new Date();
    if (selectedDay === 'tomorrow') {
      d.setDate(d.getDate() + 1);
    }
    return d;
  }, [selectedDay]);

  const availableSlots = useMemo(() => {
    return generateTimeSlots(targetDate, 30);
  }, [targetDate]);

  const [selectedSlotIso, setSelectedSlotIso] = useState<string>('');

  // Default to first slot if current is invalid
  useEffect(() => {
    if (availableSlots.length > 0) {
      if (!selectedSlotIso || !availableSlots.some((s) => s.iso === selectedSlotIso)) {
        setSelectedSlotIso(availableSlots[0]!.iso);
      }
    } else {
      setSelectedSlotIso('');
    }
  }, [availableSlots, selectedSlotIso]);

  // Table availability state
  const [isCheckingAvailability, setIsCheckingAvailability] = useState(false);
  const [availabilityResult, setAvailabilityResult] = useState<AvailabilityResult | null>(null);

  const dineInTableValidation = useMemo(
    () => getLiveTableValidation(tableNumberInput, effectiveTables, effectiveTablesLoaded),
    [tableNumberInput, effectiveTables, effectiveTablesLoaded],
  );
  const preBookTableValidation = useMemo(
    () => getLiveTableValidation(preBookTableInput, effectiveTables, effectiveTablesLoaded),
    [preBookTableInput, effectiveTables, effectiveTablesLoaded],
  );

  // Check if user has a currently verified table AND hasn't entered a different one
  const hasCurrentVerifiedTable =
    isTableVerified && Boolean(storeSelectedTable && storeSelectedTable !== '--');
  const isKeepingExistingTable =
    hasCurrentVerifiedTable &&
    (!tableNumberInput.trim() ||
      tableNumberInput.trim() === sanitizeTableDigits(storeSelectedTable));

  // Query table availability
  const checkTableAvailability = useCallback(
    async (iso: string, count: number) => {
      if (!iso || !effectiveOutlet) return;
      setIsCheckingAvailability(true);
      try {
        const res = await customerApiFetch('/api/v1/customer/reservations/check-availability', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            outlet_id: effectiveOutlet,
            guest_count: count,
            reserved_for: iso,
            duration_minutes: 90,
          }),
        });
        if (res.ok) {
          const data: AvailabilityResult = await res.json();
          setAvailabilityResult(data);
        } else {
          setAvailabilityResult({
            available: false,
            tables: [],
            total_capacity: 0,
            guest_count: count,
            reserved_for: iso,
          });
        }
      } catch (err) {
        console.warn('Error checking availability:', err);
        setAvailabilityResult(null);
      } finally {
        setIsCheckingAvailability(false);
      }
    },
    [effectiveOutlet],
  );

  useEffect(() => {
    if (isOpen && activeTab === 'PRE_BOOK_DINE_IN' && selectedSlotIso) {
      const timer = setTimeout(() => {
        void checkTableAvailability(selectedSlotIso, guestCount);
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [isOpen, activeTab, selectedSlotIso, guestCount, checkTableAvailability]);

  // Takeaway Timing state
  const [takeawayTiming, setTakeawayTiming] = useState<'ASAP' | 'SCHEDULED'>('ASAP');
  const takeawaySlots = useMemo(() => {
    return generateTimeSlots(new Date(), 25);
  }, []);
  const [takeawayScheduledIso, setTakeawayScheduledIso] = useState<string>(
    takeawaySlots[0]?.iso || '',
  );

  if (!isOpen) return null;

  // Handle confirm actions
  const handleConfirmDineIn = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isKeepingExistingTable) {
      setOrderType('DINE_IN');
      clearBookingDetails();
      showToast(`Dine-In active for Table ${storeSelectedTable}! 🍽️`);
      onClose();
      return;
    }
    if (!dineInTableValidation.matched) {
      showToast(dineInTableValidation.error || 'Please enter a valid dining table number.');
      return;
    }
    setTableSubmitLoading(true);
    try {
      const res = await openManualTableSession(
        effectiveOutlet || undefined,
        dineInTableValidation.matched.table_number,
        tablePax,
        activeSlug,
      );
      if (!res.ok) {
        showToast(res.error);
        return;
      }
      setSessionDetails({
        sessionId: res.session.sessionId,
        tableId: res.session.tableId,
        orgId: res.session.orgId,
        outletId: res.session.outletId,
        activeTables: res.session.activeTables ?? [
          {
            tableId: res.session.tableId,
            tableNumber: res.session.tableNumber || dineInTableValidation.matched.table_number,
            sessionId: res.session.sessionId,
            floorState: 'OCCUPIED',
          },
        ],
        ...(res.session.dinerLabel !== undefined ? { dinerLabel: res.session.dinerLabel } : {}),
        joinCode: res.session.joinCode ?? null,
      });
      setSelectedTable(res.session.tableNumber || dineInTableValidation.matched.table_number);
      setIsTableVerified(true);
      setOrderType('DINE_IN');
      clearBookingDetails();
      if (onLoadTables) {
        void onLoadTables(res.session.outletId, activeSlug);
      }
      showToast(`Dine-In confirmed at Table ${res.session.tableNumber || dineInTableValidation.matched.table_number}! 🍽️`);
      onTableConfirmed?.(res.session);
      onClose();
    } finally {
      setTableSubmitLoading(false);
    }
  };

  const handleDineInQrSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = manualQrInput.trim();
    if (!raw) return;

    let parsedToken = raw;
    if (raw.includes('?')) {
      try {
        const url = raw.startsWith('http')
          ? new URL(raw)
          : new URL(raw, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
        const extracted = buildSignedQrTokenFromSearch(url.searchParams);
        if (extracted) parsedToken = extracted;
      } catch {
        // Keep raw string as token
      }
    }

    setTableSubmitLoading(true);
    try {
      const res = await openSignedTableSession(parsedToken, tablePax);
      if (!res.ok) {
        setIsTableVerified(false);
        showToast(res.error);
        return;
      }
      setSessionDetails({
        sessionId: res.session.sessionId,
        tableId: res.session.tableId,
        orgId: res.session.orgId,
        outletId: res.session.outletId,
        activeTables: res.session.activeTables ?? [
          {
            tableId: res.session.tableId,
            tableNumber: res.session.tableNumber || '',
            sessionId: res.session.sessionId,
            floorState: 'OCCUPIED',
          },
        ],
        ...(res.session.dinerLabel !== undefined ? { dinerLabel: res.session.dinerLabel } : {}),
        joinCode: res.session.joinCode ?? null,
      });
      if (res.session.tableNumber) {
        setSelectedTable(res.session.tableNumber);
      }
      setIsTableVerified(true);
      setOrderType('DINE_IN');
      clearBookingDetails();
      if (onLoadTables) {
        void onLoadTables(res.session.outletId, activeSlug);
      }
      setManualQrInput('');
      showToast(`Verified Table ${res.session.tableNumber || 'session'}! 🍽️`);
      onTableConfirmed?.(res.session);
      onClose();
    } finally {
      setTableSubmitLoading(false);
    }
  };

  const handleConfirmPreBook = () => {
    if (!availabilityResult?.available || availabilityResult.tables.length === 0) {
      showToast('Please select a time slot with an available table.');
      return;
    }
    if (!preBookTableValidation.matched) {
      showToast(preBookTableValidation.error || 'Please enter or select a valid table number.');
      return;
    }
    const chosenTable = preBookTableValidation.matched.table_number;
    setBookingDetails({
      orderType: 'PRE_BOOK_DINE_IN',
      scheduledFor: selectedSlotIso,
      guestCount,
      allocatedTableNumbers: [chosenTable],
    });
    setSelectedTable(chosenTable);
    const timeFormatted = new Date(selectedSlotIso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    showToast(`Table ${chosenTable} reserved for ${timeFormatted}! Pre-order dishes now 📅`);
    onClose();
    onNavigateMenu?.();
  };

  const handleConfirmTakeaway = () => {
    const isAsap = takeawayTiming === 'ASAP';
    const scheduledFor = isAsap ? null : takeawayScheduledIso;
    setBookingDetails({
      orderType: 'TAKEAWAY',
      scheduledFor,
      guestCount: 1,
      allocatedTableNumbers: [],
    });
    if (isAsap) {
      showToast('Takeaway (ASAP ~25 mins) selected! Order dishes for quick pickup 🛍️');
    } else {
      const timeFormatted = new Date(takeawayScheduledIso).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      showToast(`Takeaway scheduled for ${timeFormatted}! Order dishes for pickup 🛍️`);
    }
    onClose();
    onNavigateMenu?.();
  };

  const availFeedback = formatAvailabilityMessage(availabilityResult, guestCount);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="booking-modal-title"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0, 0, 0, 0.75)',
        backdropFilter: 'blur(8px)',
        padding: '16px',
        animation: 'fadeIn 0.2s ease',
      }}
      onClick={onClose}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '480px',
          maxHeight: '90vh',
          overflowY: 'auto',
          background: '#0f172a',
          border: '1px solid rgba(251, 191, 36, 0.35)',
          borderRadius: '20px',
          padding: '24px',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.8), 0 0 25px rgba(251, 191, 36, 0.15)',
          display: 'flex',
          flexDirection: 'column',
          gap: '20px',
          color: '#f8fafc',
          position: 'relative',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header with Close */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div>
            <h2 id="booking-modal-title" style={{ margin: 0, fontSize: '1.25rem', fontWeight: 800, color: '#fbbf24' }}>
              How would you like to dine?
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: '0.82rem', color: '#94a3b8' }}>
              Dine-in at your table, book ahead, or pack to go.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            style={{
              background: 'transparent',
              border: 'none',
              color: '#94a3b8',
              fontSize: '1.4rem',
              cursor: 'pointer',
              lineHeight: 1,
              padding: '4px 8px',
            }}
          >
            ✕
          </button>
        </div>

        {/* Omnichannel Mode Switcher Pill Bar */}
        <div
          role="tablist"
          style={{
            display: 'grid',
            gridTemplateColumns: `repeat(${visibleTabCount}, 1fr)`,
            gap: '6px',
            background: 'rgba(255, 255, 255, 0.04)',
            padding: '4px',
            borderRadius: '12px',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <button
            role="tab"
            type="button"
            aria-selected={activeTab === 'DINE_IN'}
            onClick={() => setActiveTab('DINE_IN')}
            style={{
              padding: '10px 6px',
              borderRadius: '8px',
              border: 'none',
              fontSize: '0.80rem',
              fontWeight: 700,
              cursor: 'pointer',
              background: activeTab === 'DINE_IN' ? 'linear-gradient(135deg, #10b981, #059669)' : 'transparent',
              color: activeTab === 'DINE_IN' ? '#000' : '#94a3b8',
              transition: 'all 0.15s ease',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '4px',
            }}
          >
            <span style={{ fontSize: '1.1rem' }}>🪑</span>
            <span>Dine-In</span>
          </button>

          {allowPreBook && (
          <button
            role="tab"
            type="button"
            aria-selected={activeTab === 'PRE_BOOK_DINE_IN'}
            onClick={() => setActiveTab('PRE_BOOK_DINE_IN')}
            style={{
              padding: '10px 6px',
              borderRadius: '8px',
              border: 'none',
              fontSize: '0.80rem',
              fontWeight: 700,
              cursor: 'pointer',
              background: activeTab === 'PRE_BOOK_DINE_IN' ? 'linear-gradient(135deg, #fbbf24, #d97706)' : 'transparent',
              color: activeTab === 'PRE_BOOK_DINE_IN' ? '#000' : '#94a3b8',
              transition: 'all 0.15s ease',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '4px',
            }}
          >
            <span style={{ fontSize: '1.1rem' }}>📅</span>
            <span>Pre-Book</span>
          </button>
          )}

          {allowTakeaway && (
          <button
            role="tab"
            type="button"
            aria-selected={activeTab === 'TAKEAWAY'}
            onClick={() => setActiveTab('TAKEAWAY')}
            style={{
              padding: '10px 6px',
              borderRadius: '8px',
              border: 'none',
              fontSize: '0.80rem',
              fontWeight: 700,
              cursor: 'pointer',
              background: activeTab === 'TAKEAWAY' ? 'linear-gradient(135deg, #38bdf8, #0284c7)' : 'transparent',
              color: activeTab === 'TAKEAWAY' ? '#000' : '#94a3b8',
              transition: 'all 0.15s ease',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '4px',
            }}
          >
            <span style={{ fontSize: '1.1rem' }}>🛍️</span>
            <span>Takeaway</span>
          </button>
          )}
        </div>

        {/* ── TAB 1: DINE IN NOW ── */}
        {activeTab === 'DINE_IN' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div
              style={{
                background: 'rgba(16, 185, 129, 0.08)',
                border: '1px solid rgba(16, 185, 129, 0.25)',
                borderRadius: '12px',
                padding: '14px',
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
              }}
            >
              <span style={{ fontSize: '1.6rem' }}>🍽️</span>
              <div>
                <div style={{ fontSize: '0.88rem', fontWeight: 800, color: '#34d399' }}>
                  {hasCurrentVerifiedTable
                    ? `Live Dine-In at Table ${storeSelectedTable}`
                    : 'Seated at the Restaurant? Enter Your Table Number'}
                </div>
                <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: '2px' }}>
                  Orders are prepared fresh and served straight to your table.
                </div>
              </div>
            </div>

            <form onSubmit={handleConfirmDineIn} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div>
                <label
                  htmlFor="booking-dinein-table-input"
                  style={{ display: 'block', fontSize: '0.80rem', fontWeight: 700, color: '#e2e8f0', marginBottom: '6px' }}
                >
                  {hasCurrentVerifiedTable ? 'Table Number (edit to switch tables)' : 'Table Number *'}
                </label>
                <input
                  id="booking-dinein-table-input"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  placeholder="Enter table digits (e.g. 4)"
                  value={tableNumberInput}
                  onChange={(e) => {
                    setTableNumberInput(sanitizeTableDigits(e.target.value));
                  }}
                  aria-label="Dine-In Table Number"
                  style={{
                    width: '100%',
                    padding: '11px 14px',
                    borderRadius: '10px',
                    background: 'rgba(255, 255, 255, 0.07)',
                    border: dineInTableValidation.error
                      ? '1.5px solid #ef4444'
                      : dineInTableValidation.matched
                      ? '1.5px solid #10b981'
                      : '1px solid rgba(255, 255, 255, 0.16)',
                    color: '#fff',
                    fontSize: '0.96rem',
                    fontWeight: 700,
                    letterSpacing: '0.04em',
                    boxSizing: 'border-box',
                  }}
                />
                {tableNumberInput.trim().length > 0 && dineInTableValidation.matched && (
                  <div style={{ fontSize: '0.74rem', color: '#34d399', fontWeight: 700, marginTop: '5px' }}>
                    ✓ Matched {dineInTableValidation.matched.table_number}
                    {dineInTableValidation.matched.section ? ` · ${dineInTableValidation.matched.section}` : ''}
                    {dineInTableValidation.matched.capacity ? ` (${dineInTableValidation.matched.capacity} Seats)` : ''}
                  </div>
                )}
                {tableNumberInput.trim().length > 0 && dineInTableValidation.error && (
                  <div style={{ fontSize: '0.74rem', color: '#f87171', fontWeight: 600, marginTop: '5px' }}>
                    ⚠️ {dineInTableValidation.error}
                  </div>
                )}
              </div>

              <button
                type="submit"
                disabled={
                  tableSubmitLoading ||
                  (!isKeepingExistingTable && !dineInTableValidation.matched)
                }
                style={{
                  width: '100%',
                  padding: '13px',
                  borderRadius: '12px',
                  background:
                    tableSubmitLoading ||
                    (!isKeepingExistingTable && !dineInTableValidation.matched)
                      ? 'rgba(255, 255, 255, 0.08)'
                      : 'linear-gradient(135deg, #10b981, #059669)',
                  color:
                    tableSubmitLoading ||
                    (!isKeepingExistingTable && !dineInTableValidation.matched)
                      ? '#64748b'
                      : '#000',
                  fontWeight: 800,
                  fontSize: '0.94rem',
                  border: 'none',
                  cursor:
                    tableSubmitLoading ||
                    (!isKeepingExistingTable && !dineInTableValidation.matched)
                      ? 'not-allowed'
                      : 'pointer',
                  boxShadow:
                    isKeepingExistingTable || dineInTableValidation.matched
                      ? '0 4px 14px rgba(16, 185, 129, 0.3)'
                      : 'none',
                }}
              >
                {tableSubmitLoading
                  ? 'Confirming Table…'
                  : isKeepingExistingTable
                  ? `Confirm Dine-In at Table ${storeSelectedTable} →`
                  : dineInTableValidation.matched
                  ? `Confirm Dine-In at ${dineInTableValidation.matched.table_number} →`
                  : 'Enter Valid Table Number →'}
              </button>
            </form>

            <details style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                Have a table QR link or token?
              </summary>
              <form
                onSubmit={handleDineInQrSubmit}
                style={{ display: 'flex', gap: '8px', marginTop: '8px' }}
              >
                <input
                  type="text"
                  placeholder="Paste QR URL or token..."
                  value={manualQrInput}
                  onChange={(e) => setManualQrInput(e.target.value)}
                  style={{
                    flex: 1,
                    padding: '8px 10px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.06)',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    color: '#fff',
                    fontSize: '0.78rem',
                  }}
                />
                <button
                  type="submit"
                  disabled={!manualQrInput.trim() || tableSubmitLoading}
                  style={{
                    padding: '8px 12px',
                    borderRadius: '8px',
                    background: 'rgba(16, 185, 129, 0.2)',
                    border: '1px solid rgba(16, 185, 129, 0.45)',
                    color: '#34d399',
                    fontWeight: 700,
                    fontSize: '0.76rem',
                    cursor: 'pointer',
                  }}
                >
                  Verify QR
                </button>
              </form>
            </details>
          </div>
        )}

        {/* ── TAB 2: PRE-BOOK & PRE-ORDER ── */}
        {activeTab === 'PRE_BOOK_DINE_IN' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            {/* Guest Count */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <span style={{ fontSize: '0.84rem', fontWeight: 700, color: '#e2e8f0' }}>Party Size</span>
                <span style={{ fontSize: '0.82rem', fontWeight: 800, color: '#fbbf24' }}>
                  {guestCount} {guestCount === 1 ? 'Guest' : 'Guests'}
                </span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr) auto', gap: '6px' }}>
                {[2, 4, 6, 8].map((count) => (
                  <button
                    key={count}
                    type="button"
                    onClick={() => setGuestCountState(count)}
                    style={{
                      padding: '8px 4px',
                      borderRadius: '8px',
                      border: guestCount === count ? '1px solid #fbbf24' : '1px solid rgba(255, 255, 255, 0.1)',
                      background: guestCount === count ? 'rgba(251, 191, 36, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                      color: guestCount === count ? '#fbbf24' : '#94a3b8',
                      fontSize: '0.78rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {count} Pax
                  </button>
                ))}
                {/* Stepper +/- */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <button
                    type="button"
                    onClick={() => setGuestCountState((c) => Math.max(1, c - 1))}
                    aria-label="Decrease guest count"
                    style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '8px',
                      background: 'rgba(255, 255, 255, 0.08)',
                      border: 'none',
                      color: '#fff',
                      fontSize: '1rem',
                      cursor: 'pointer',
                    }}
                  >
                    -
                  </button>
                  <button
                    type="button"
                    onClick={() => setGuestCountState((c) => Math.min(24, c + 1))}
                    aria-label="Increase guest count"
                    style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '8px',
                      background: 'rgba(255, 255, 255, 0.08)',
                      border: 'none',
                      color: '#fff',
                      fontSize: '1rem',
                      cursor: 'pointer',
                    }}
                  >
                    +
                  </button>
                </div>
              </div>
            </div>

            {/* Date Selection */}
            <div>
              <span style={{ fontSize: '0.84rem', fontWeight: 700, color: '#e2e8f0', display: 'block', marginBottom: '8px' }}>
                Date & Time
              </span>
              <div style={{ display: 'flex', gap: '8px', marginBottom: '10px' }}>
                <button
                  type="button"
                  onClick={() => setSelectedDay('today')}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: '8px',
                    border: selectedDay === 'today' ? '1px solid #fbbf24' : '1px solid rgba(255, 255, 255, 0.1)',
                    background: selectedDay === 'today' ? 'rgba(251, 191, 36, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                    color: selectedDay === 'today' ? '#fbbf24' : '#94a3b8',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  Today
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedDay('tomorrow')}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: '8px',
                    border: selectedDay === 'tomorrow' ? '1px solid #fbbf24' : '1px solid rgba(255, 255, 255, 0.1)',
                    background: selectedDay === 'tomorrow' ? 'rgba(251, 191, 36, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                    color: selectedDay === 'tomorrow' ? '#fbbf24' : '#94a3b8',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  Tomorrow
                </button>
              </div>

              {/* Time Slots Chips (Horizontal scroll or wrapped grid) */}
              <div
                style={{
                  display: 'flex',
                  gap: '6px',
                  overflowX: 'auto',
                  paddingBottom: '6px',
                  scrollbarWidth: 'thin',
                }}
              >
                {availableSlots.length === 0 ? (
                  <div style={{ fontSize: '0.78rem', color: '#94a3b8', padding: '10px 0' }}>
                    No slots remaining for today. Please select tomorrow.
                  </div>
                ) : (
                  availableSlots.map((slot) => {
                    const isSelected = selectedSlotIso === slot.iso;
                    return (
                      <button
                        key={slot.iso}
                        type="button"
                        onClick={() => setSelectedSlotIso(slot.iso)}
                        style={{
                          flexShrink: 0,
                          padding: '6px 12px',
                          borderRadius: '8px',
                          border: isSelected ? '1px solid #fbbf24' : '1px solid rgba(255, 255, 255, 0.1)',
                          background: isSelected ? 'rgba(251, 191, 36, 0.2)' : 'rgba(255, 255, 255, 0.03)',
                          color: isSelected ? '#fbbf24' : '#cbd5e1',
                          fontSize: '0.78rem',
                          fontWeight: isSelected ? 800 : 600,
                          cursor: 'pointer',
                        }}
                      >
                        {slot.label}
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Live Availability Feedback Banner */}
            <div
              style={{
                background: isCheckingAvailability
                  ? 'rgba(255, 255, 255, 0.03)'
                  : availFeedback.isSuccess
                  ? 'rgba(16, 185, 129, 0.1)'
                  : 'rgba(239, 68, 68, 0.1)',
                border: isCheckingAvailability
                  ? '1px solid rgba(255, 255, 255, 0.1)'
                  : availFeedback.isSuccess
                  ? '1px solid rgba(16, 185, 129, 0.3)'
                  : '1px solid rgba(239, 68, 68, 0.3)',
                borderRadius: '10px',
                padding: '10px 14px',
                fontSize: '0.80rem',
                color: isCheckingAvailability ? '#94a3b8' : availFeedback.isSuccess ? '#34d399' : '#f87171',
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
              }}
            >
              <span>{isCheckingAvailability ? '⏳' : availFeedback.isSuccess ? '✅' : '⚠️'}</span>
              <span>{isCheckingAvailability ? 'Checking live table availability...' : availFeedback.text}</span>
            </div>

            {/* Table Number Selection for Pre-Book */}
            <div>
              <label
                htmlFor="booking-prebook-table-input"
                style={{ display: 'block', fontSize: '0.80rem', fontWeight: 700, color: '#e2e8f0', marginBottom: '6px' }}
              >
                Preferred Table Number *
              </label>
              <input
                id="booking-prebook-table-input"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                placeholder="Enter table digits (e.g. 4)"
                value={preBookTableInput}
                onChange={(e) => setPreBookTableInput(sanitizeTableDigits(e.target.value))}
                aria-label="Pre-Book Table Number"
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: 'rgba(255, 255, 255, 0.07)',
                  border: preBookTableValidation.error
                    ? '1.5px solid #ef4444'
                    : preBookTableValidation.matched
                    ? '1.5px solid #fbbf24'
                    : '1px solid rgba(255, 255, 255, 0.16)',
                  color: '#fff',
                  fontSize: '0.92rem',
                  fontWeight: 700,
                  letterSpacing: '0.04em',
                  boxSizing: 'border-box',
                }}
              />
              {availabilityResult?.available && availabilityResult.tables.length > 0 && (
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                  {availabilityResult.tables.map((t) => {
                    const tDigits = sanitizeTableDigits(t.table_number);
                    const isPicked =
                      preBookTableValidation.matched?.table_number === t.table_number ||
                      preBookTableInput.trim() === tDigits;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setPreBookTableInput(tDigits)}
                        style={{
                          padding: '5px 10px',
                          borderRadius: '8px',
                          border: isPicked ? '1px solid #fbbf24' : '1px solid rgba(255, 255, 255, 0.14)',
                          background: isPicked ? 'rgba(251, 191, 36, 0.2)' : 'rgba(255, 255, 255, 0.04)',
                          color: isPicked ? '#fbbf24' : '#cbd5e1',
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        🪑 {t.table_number} ({t.capacity} Seats)
                      </button>
                    );
                  })}
                </div>
              )}
              {preBookTableInput.trim().length > 0 && preBookTableValidation.matched && (
                <div style={{ fontSize: '0.74rem', color: '#fbbf24', fontWeight: 700, marginTop: '5px' }}>
                  ✓ Selected {preBookTableValidation.matched.table_number}
                  {preBookTableValidation.matched.section ? ` · ${preBookTableValidation.matched.section}` : ''}
                </div>
              )}
              {preBookTableInput.trim().length > 0 && preBookTableValidation.error && (
                <div style={{ fontSize: '0.74rem', color: '#f87171', fontWeight: 600, marginTop: '5px' }}>
                  ⚠️ {preBookTableValidation.error}
                </div>
              )}
            </div>

            {/* Action CTA */}
            <button
              type="button"
              disabled={isCheckingAvailability || !availabilityResult?.available || !preBookTableValidation.matched}
              onClick={handleConfirmPreBook}
              style={{
                width: '100%',
                padding: '14px',
                borderRadius: '12px',
                background:
                  !availabilityResult?.available || isCheckingAvailability || !preBookTableValidation.matched
                    ? 'rgba(255, 255, 255, 0.08)'
                    : 'linear-gradient(135deg, #fbbf24, #d97706)',
                color:
                  !availabilityResult?.available || isCheckingAvailability || !preBookTableValidation.matched
                    ? '#64748b'
                    : '#000',
                fontWeight: 800,
                fontSize: '0.95rem',
                border: 'none',
                cursor:
                  !availabilityResult?.available || isCheckingAvailability || !preBookTableValidation.matched
                    ? 'not-allowed'
                    : 'pointer',
                boxShadow:
                  availabilityResult?.available && preBookTableValidation.matched
                    ? '0 4px 14px rgba(251, 191, 36, 0.3)'
                    : 'none',
              }}
            >
              Reserve &amp; Pre-Order Menu →
            </button>
          </div>
        )}

        {/* ── TAB 3: TAKEAWAY ── */}
        {activeTab === 'TAKEAWAY' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            {/* Takeaway Info Strip */}
            <div
              style={{
                background: 'rgba(56, 189, 248, 0.08)',
                border: '1px solid rgba(56, 189, 248, 0.25)',
                borderRadius: '12px',
                padding: '14px',
                fontSize: '0.80rem',
                color: '#38bdf8',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
              }}
            >
              <span style={{ fontSize: '1.4rem' }}>🛍️</span>
              <div>
                <div style={{ fontWeight: 800 }}>Express Counter Pickup</div>
                <div style={{ color: '#94a3b8', fontSize: '0.74rem', marginTop: '2px' }}>
                  No table required. Your feast will be packed hot and ready at the front desk.
                </div>
              </div>
            </div>

            {/* Timing Options */}
            <div>
              <span style={{ fontSize: '0.84rem', fontWeight: 700, color: '#e2e8f0', display: 'block', marginBottom: '8px' }}>
                Pickup Time
              </span>
              <div style={{ display: 'flex', gap: '8px', marginBottom: '10px' }}>
                <button
                  type="button"
                  onClick={() => setTakeawayTiming('ASAP')}
                  style={{
                    flex: 1,
                    padding: '10px 12px',
                    borderRadius: '8px',
                    border: takeawayTiming === 'ASAP' ? '1px solid #38bdf8' : '1px solid rgba(255, 255, 255, 0.1)',
                    background: takeawayTiming === 'ASAP' ? 'rgba(56, 189, 248, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                    color: takeawayTiming === 'ASAP' ? '#38bdf8' : '#94a3b8',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  ⚡ ASAP (~25 mins)
                </button>
                <button
                  type="button"
                  onClick={() => setTakeawayTiming('SCHEDULED')}
                  style={{
                    flex: 1,
                    padding: '10px 12px',
                    borderRadius: '8px',
                    border: takeawayTiming === 'SCHEDULED' ? '1px solid #38bdf8' : '1px solid rgba(255, 255, 255, 0.1)',
                    background: takeawayTiming === 'SCHEDULED' ? 'rgba(56, 189, 248, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                    color: takeawayTiming === 'SCHEDULED' ? '#38bdf8' : '#94a3b8',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  ⏰ Schedule Pickup
                </button>
              </div>

              {/* Slot picker if SCHEDULED */}
              {takeawayTiming === 'SCHEDULED' && (
                <div
                  style={{
                    display: 'flex',
                    gap: '6px',
                    overflowX: 'auto',
                    paddingBottom: '6px',
                    scrollbarWidth: 'thin',
                  }}
                >
                  {takeawaySlots.map((slot) => {
                    const isSelected = takeawayScheduledIso === slot.iso;
                    return (
                      <button
                        key={slot.iso}
                        type="button"
                        onClick={() => setTakeawayScheduledIso(slot.iso)}
                        style={{
                          flexShrink: 0,
                          padding: '6px 12px',
                          borderRadius: '8px',
                          border: isSelected ? '1px solid #38bdf8' : '1px solid rgba(255, 255, 255, 0.1)',
                          background: isSelected ? 'rgba(56, 189, 248, 0.2)' : 'rgba(255, 255, 255, 0.03)',
                          color: isSelected ? '#38bdf8' : '#cbd5e1',
                          fontSize: '0.78rem',
                          fontWeight: isSelected ? 800 : 600,
                          cursor: 'pointer',
                        }}
                      >
                        {slot.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Action CTA */}
            <button
              type="button"
              onClick={handleConfirmTakeaway}
              style={{
                width: '100%',
                padding: '14px',
                borderRadius: '12px',
                background: 'linear-gradient(135deg, #38bdf8, #0284c7)',
                color: '#000',
                fontWeight: 800,
                fontSize: '0.95rem',
                border: 'none',
                cursor: 'pointer',
                boxShadow: '0 4px 14px rgba(56, 189, 248, 0.3)',
              }}
            >
              Continue to Takeaway Menu →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default BookingFlowModal;
