'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  CashDrawerMovementType,
  FeatureKey,
  PrinterPaperWidth,
} from '@dineflow/contracts';
import { consoleAuthFetch } from '../../../app/lib/auth-client';
import { useEntitlements } from '../../../app/lib/entitlements';
import { parseRupeesToPaise } from './pos-utils';
import { ThermalPrintModal } from './ThermalPrintModal';
import type { PrintJobUi } from './print-utils';
import {
  INDIAN_DENOMINATIONS,
  buildZReportCsv,
  computeDenominationTotalPaise,
  formatPaiseExact,
  formatShiftVariance,
  type ZReportSnapshotUi,
} from './shift-utils';

export interface ShiftRecordUi {
  id: string;
  orgId: string;
  outletId: string;
  outletName: string | null;
  shiftNumber: number;
  status: 'OPEN' | 'CLOSED';
  openedByStaffId: string;
  openedByName: string | null;
  openedAt: string;
  openingFloatPaise: number;
  openingNotes: string | null;
  closedByStaffId: string | null;
  closedByName: string | null;
  closedAt: string | null;
  expectedCashPaise: number | null;
  countedCashPaise: number | null;
  variancePaise: number | null;
  closingNotes: string | null;
  denominationBreakdown: Record<string, number> | null;
  zReportSnapshot: ZReportSnapshotUi | null;
}

export interface MovementRecordUi {
  id: string;
  shiftId: string;
  movementType: CashDrawerMovementType;
  amountPaise: number;
  reason: string;
  actorStaffId: string;
  actorName: string | null;
  createdAt: string;
}

interface DailyZReportResponse {
  date: string;
  timezone: string;
  outletId: string;
  outletName: string;
  windowStartIso: string;
  windowEndIso: string;
  shiftsCount: number;
  closedShiftsCount: number;
  openShiftsCount: number;
  shifts: ShiftRecordUi[];
  movements: MovementRecordUi[];
  zReport: ZReportSnapshotUi;
}

export interface ShiftCloseoutPanelProps {
  outletId?: string | null;
  outletName?: string | null;
  mode?: 'CASHIER' | 'OWNER';
  canOperateDrawer?: boolean;
  onToast?: (message: string) => void;
  onShiftChanged?: () => void;
}

function getTodayIstDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

function triggerCsvDownload(filename: string, csvText: string) {
  if (typeof window === 'undefined') return;
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function ShiftCloseoutPanel({
  outletId,
  outletName,
  mode = 'CASHIER',
  canOperateDrawer = true,
  onToast,
  onShiftChanged,
}: ShiftCloseoutPanelProps) {
  const { loaded: entitlementsLoaded, hasFeature } = useEntitlements(true);
  const isShiftFeatureEnabled = hasFeature(FeatureKey.SHIFT_Z_REPORTS);

  const [activeShift, setActiveShift] = useState<ShiftRecordUi | null>(null);
  const [activeMovements, setActiveMovements] = useState<MovementRecordUi[]>([]);
  const [activeZReport, setActiveZReport] = useState<ZReportSnapshotUi | null>(null);
  const [shiftsHistory, setShiftsHistory] = useState<ShiftRecordUi[]>([]);
  const [loadingShift, setLoadingShift] = useState(false);

  // Daily Z-Report (OWNER view)
  const [selectedDate, setSelectedDate] = useState<string>(getTodayIstDate);
  const [dailyReport, setDailyReport] = useState<DailyZReportResponse | null>(null);
  const [loadingDaily, setLoadingDaily] = useState(false);

  // Modals
  const [showOpenModal, setShowOpenModal] = useState(false);
  const [openingFloatInput, setOpeningFloatInput] = useState('0');
  const [openingNotesInput, setOpeningNotesInput] = useState('');

  const [showMovementModal, setShowMovementModal] = useState(false);
  const [movementType, setMovementType] = useState<CashDrawerMovementType>(
    CashDrawerMovementType.SAFE_DROP,
  );
  const [movementAmountInput, setMovementAmountInput] = useState('');
  const [movementReasonInput, setMovementReasonInput] = useState('');

  const [showCloseModal, setShowCloseModal] = useState(false);
  const [useDenominations, setUseDenominations] = useState(false);
  const [countedCashInput, setCountedCashInput] = useState('');
  const [denominationCounts, setDenominationCounts] = useState<Record<string, number>>({});
  const [closingNotesInput, setClosingNotesInput] = useState('');

  const [inspectedReport, setInspectedReport] = useState<{
    title: string;
    outletName: string | null;
    shiftNumber: number | null;
    shift: ShiftRecordUi | null;
    movements: MovementRecordUi[];
    zReport: ZReportSnapshotUi;
  } | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [panelError, setPanelError] = useState('');

  // Thermal Z-Report Preview State (Phase 6)
  const [zPrintModalOpen, setZPrintModalOpen] = useState(false);
  const [zPrintLoading, setZPrintLoading] = useState(false);
  const [zPrintError, setZPrintError] = useState<string | null>(null);
  const [zPrintJob, setZPrintJob] = useState<PrintJobUi | null>(null);
  const [zPrintShiftId, setZPrintShiftId] = useState<string | null>(null);
  const canThermalPrint = !entitlementsLoaded || hasFeature(FeatureKey.THERMAL_PRINT_BRIDGE);

  const notify = useCallback(
    (msg: string) => {
      if (onToast) onToast(msg);
    },
    [onToast],
  );

  const fetchShiftState = useCallback(async () => {
    if (!entitlementsLoaded || !isShiftFeatureEnabled) return;
    setLoadingShift(true);
    setPanelError('');
    try {
      const qs = outletId ? `?outlet_id=${encodeURIComponent(outletId)}` : '';
      const [activeRes, listRes] = await Promise.all([
        consoleAuthFetch(`/api/v1/console/shifts/active${qs}`),
        consoleAuthFetch(`/api/v1/console/shifts${qs ? `${qs}&limit=30` : '?limit=30'}`),
      ]);
      if (activeRes.ok) {
        const data = (await activeRes.json()) as {
          shift: ShiftRecordUi | null;
          movements: MovementRecordUi[];
          zReport: ZReportSnapshotUi | null;
        };
        setActiveShift(data.shift ?? null);
        setActiveMovements(Array.isArray(data.movements) ? data.movements : []);
        setActiveZReport(data.zReport ?? null);
      } else {
        const err = await activeRes.json().catch(() => null);
        setPanelError(err?.detail || err?.message || 'Unable to load shift state.');
      }

      if (listRes.ok) {
        const lData = (await listRes.json()) as { shifts?: ShiftRecordUi[] };
        setShiftsHistory(Array.isArray(lData.shifts) ? lData.shifts : []);
      }
    } catch {
      setPanelError('Network error while loading shift data.');
    } finally {
      setLoadingShift(false);
    }
  }, [entitlementsLoaded, isShiftFeatureEnabled, outletId]);

  const fetchDailyReport = useCallback(async () => {
    if (mode !== 'OWNER' || !entitlementsLoaded || !isShiftFeatureEnabled) return;
    setLoadingDaily(true);
    try {
      const params = new URLSearchParams();
      if (outletId) params.set('outlet_id', outletId);
      if (selectedDate) params.set('date', selectedDate);
      const res = await consoleAuthFetch(`/api/v1/console/reports/daily-z-report?${params.toString()}`);
      if (res.ok) {
        const data = (await res.json()) as DailyZReportResponse;
        setDailyReport(data);
      }
    } catch {
      // Keep UI clean on transient network failure
    } finally {
      setLoadingDaily(false);
    }
  }, [mode, entitlementsLoaded, isShiftFeatureEnabled, outletId, selectedDate]);

  useEffect(() => {
    void fetchShiftState();
  }, [fetchShiftState]);

  useEffect(() => {
    void fetchDailyReport();
  }, [fetchDailyReport]);

  if (entitlementsLoaded && !isShiftFeatureEnabled) {
    return (
      <div
        style={{
          padding: '14px 16px',
          marginBottom: '18px',
          borderRadius: '10px',
          border: '1px solid rgba(245, 158, 11, 0.35)',
          background: 'rgba(245, 158, 11, 0.08)',
          color: '#fbbf24',
          fontSize: '0.84rem',
          fontWeight: 700,
        }}
      >
        🔒 Cashier Shift Float &amp; End-of-Day Z-Reports require the{' '}
        <code>SHIFT_Z_REPORTS</code> plan entitlement.
      </div>
    );
  }

  const handleOpenShift = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const floatPaise = openingFloatInput.trim() === '' ? 0 : parseRupeesToPaise(openingFloatInput);
    if (openingFloatInput.trim() !== '' && Number(openingFloatInput) < 0) {
      notify('⚠️ Opening float cannot be negative.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await consoleAuthFetch('/api/v1/console/shifts/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(outletId ? { outletId } : {}),
          openingFloatPaise: floatPaise,
          ...(openingNotesInput.trim() ? { notes: openingNotesInput.trim() } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        notify(`⚠️ ${err?.detail || err?.message || 'Failed to open shift.'}`);
        return;
      }
      setShowOpenModal(false);
      setOpeningFloatInput('0');
      setOpeningNotesInput('');
      notify('✅ Opened cashier shift & drawer float tracking');
      await fetchShiftState();
      await fetchDailyReport();
      onShiftChanged?.();
    } catch {
      notify('⚠️ Network error while opening shift.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordMovement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShift || submitting) return;
    const amountPaise = parseRupeesToPaise(movementAmountInput);
    const reason = movementReasonInput.trim();
    if (amountPaise <= 0) {
      notify('⚠️ Enter a positive cash amount greater than ₹0.');
      return;
    }
    if (reason.length < 3) {
      notify('⚠️ Please enter a reason (at least 3 characters).');
      return;
    }
    setSubmitting(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/shifts/${encodeURIComponent(activeShift.id)}/movements`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            movementType,
            amountPaise,
            reason,
          }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        notify(`⚠️ ${err?.detail || err?.message || 'Failed to record drawer movement.'}`);
        return;
      }
      setShowMovementModal(false);
      setMovementAmountInput('');
      setMovementReasonInput('');
      notify('✅ Recorded cash drawer movement');
      await fetchShiftState();
      await fetchDailyReport();
      onShiftChanged?.();
    } catch {
      notify('⚠️ Network error recording drawer movement.');
    } finally {
      setSubmitting(false);
    }
  };

  const resolvedCountedPaise = useDenominations
    ? computeDenominationTotalPaise(denominationCounts)
    : countedCashInput.trim() === ''
      ? null
      : parseRupeesToPaise(countedCashInput);

  const expectedForOpenShiftPaise =
    activeZReport?.drawerSummary.expectedCashPaise ?? activeShift?.expectedCashPaise ?? 0;

  const liveVariancePreview =
    resolvedCountedPaise !== null
      ? formatShiftVariance(resolvedCountedPaise - expectedForOpenShiftPaise)
      : null;

  const handleCloseShift = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShift || submitting || resolvedCountedPaise === null) return;
    setSubmitting(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/shifts/${encodeURIComponent(activeShift.id)}/close`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            countedCashPaise: resolvedCountedPaise,
            ...(useDenominations ? { denominationBreakdown: denominationCounts } : {}),
            ...(closingNotesInput.trim() ? { notes: closingNotesInput.trim() } : {}),
          }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        notify(`⚠️ ${err?.detail || err?.message || 'Failed to close shift.'}`);
        return;
      }
      const data = (await res.json()) as {
        shift: ShiftRecordUi;
        movements: MovementRecordUi[];
        zReport: ZReportSnapshotUi;
      };
      setShowCloseModal(false);
      setCountedCashInput('');
      setDenominationCounts({});
      setClosingNotesInput('');
      notify(`✅ Shift #${data.shift.shiftNumber} closed — Z-Report frozen`);
      setInspectedReport({
        title: `Shift #${data.shift.shiftNumber} End-of-Day Z-Report`,
        outletName: data.shift.outletName || outletName || null,
        shiftNumber: data.shift.shiftNumber,
        shift: data.shift,
        movements: data.movements,
        zReport: data.zReport,
      });
      await fetchShiftState();
      await fetchDailyReport();
      onShiftChanged?.();
    } catch {
      notify('⚠️ Network error while closing shift.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleInspectShiftReport = async (shiftId: string) => {
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/shifts/${encodeURIComponent(shiftId)}/z-report`,
      );
      if (!res.ok) {
        notify('⚠️ Unable to load Z-Report for shift.');
        return;
      }
      const data = (await res.json()) as {
        shift: ShiftRecordUi;
        movements: MovementRecordUi[];
        zReport: ZReportSnapshotUi;
      };
      setInspectedReport({
        title: `Shift #${data.shift.shiftNumber} Z-Report (${data.shift.status})`,
        outletName: data.shift.outletName || outletName || null,
        shiftNumber: data.shift.shiftNumber,
        shift: data.shift,
        movements: data.movements,
        zReport: data.zReport,
      });
    } catch {
      notify('⚠️ Network error loading Z-Report.');
    }
  };

  return (
    <div style={{ marginBottom: '20px' }}>
      {panelError && (
        <div
          style={{
            padding: '10px 14px',
            marginBottom: '12px',
            borderRadius: '8px',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            background: 'rgba(239, 68, 68, 0.12)',
            color: '#fca5a5',
            fontSize: '0.82rem',
          }}
        >
          ⚠️ {panelError}
        </div>
      )}

      {/* CASHIER TOP SHIFT STATUS BAR */}
      {mode === 'CASHIER' && (
        <div
          style={{
            background: 'var(--bg-surface)',
            border: activeShift
              ? '1px solid rgba(16, 185, 129, 0.35)'
              : '1px solid var(--border-light)',
            borderRadius: '10px',
            padding: '12px 16px',
            marginBottom: '16px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          {loadingShift && !activeShift ? (
            <span style={{ fontSize: '0.84rem', color: 'var(--text-secondary)' }}>
              Checking active cashier shift...
            </span>
          ) : !activeShift ? (
            <>
              <div>
                <div style={{ fontSize: '0.9rem', fontWeight: 800, color: '#f8fafc' }}>
                  No active cashier shift — open a shift to begin drawer tracking
                </div>
                <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', marginTop: '2px' }}>
                  Track opening float, safe drops, paid-outs, and exact end-of-day cash variance.
                </div>
              </div>
              {canOperateDrawer && (
                <button
                  type="button"
                  onClick={() => {
                    setOpeningFloatInput('0');
                    setOpeningNotesInput('');
                    setShowOpenModal(true);
                  }}
                  className="btn-primary"
                  style={{ padding: '8px 16px', fontSize: '0.84rem', fontWeight: 800 }}
                >
                  💵 Open Shift
                </button>
              )}
            </>
          ) : (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                <span className="status-chip chip-green" style={{ fontWeight: 900 }}>
                  SHIFT #{activeShift.shiftNumber} OPEN
                </span>
                <span style={{ fontSize: '0.84rem', fontWeight: 700, color: '#e2e8f0' }}>
                  Opened{' '}
                  {new Date(activeShift.openedAt).toLocaleTimeString('en-IN', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
                <span style={{ fontSize: '0.84rem', color: 'var(--accent-cyan)', fontWeight: 800 }}>
                  Expected Cash: {formatPaiseExact(expectedForOpenShiftPaise)}
                </span>
                {activeZReport && (
                  <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                    Shift Collected: {formatPaiseExact(activeZReport.grandTotalCollectedPaise)} ·{' '}
                    Movements: {activeMovements.length}
                  </span>
                )}
              </div>

              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {canOperateDrawer && (
                  <button
                    type="button"
                    onClick={() => {
                      setMovementType(CashDrawerMovementType.SAFE_DROP);
                      setMovementAmountInput('');
                      setMovementReasonInput('');
                      setShowMovementModal(true);
                    }}
                    className="btn-secondary"
                    style={{ padding: '7px 12px', fontSize: '0.78rem', fontWeight: 700 }}
                  >
                    + Cash Drop / Paid-Out
                  </button>
                )}
                {activeZReport && (
                  <button
                    type="button"
                    onClick={() =>
                      setInspectedReport({
                        title: `Shift #${activeShift.shiftNumber} Live Z-Report Preview`,
                        outletName: activeShift.outletName || outletName || null,
                        shiftNumber: activeShift.shiftNumber,
                        shift: activeShift,
                        movements: activeMovements,
                        zReport: activeZReport,
                      })
                    }
                    className="btn-secondary"
                    style={{ padding: '7px 12px', fontSize: '0.78rem', fontWeight: 700 }}
                  >
                    📊 Preview Z-Report
                  </button>
                )}
                {canOperateDrawer && (
                  <button
                    type="button"
                    onClick={() => {
                      setUseDenominations(false);
                      setCountedCashInput('');
                      setDenominationCounts({});
                      setClosingNotesInput('');
                      setShowCloseModal(true);
                    }}
                    className="btn-success"
                    style={{ padding: '7px 14px', fontSize: '0.8rem', fontWeight: 800 }}
                  >
                    🔒 Close Shift &amp; Z-Report
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* OWNER VIEW: DAILY Z-REPORT + SHIFT CLOSEOUT HISTORY */}
      {mode === 'OWNER' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
          {/* Daily Z-Report Card */}
          <div className="glass-card" style={{ padding: '18px 20px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '12px',
                marginBottom: '14px',
              }}
            >
              <div>
                <h3 style={{ fontSize: '1.15rem', fontWeight: 900, margin: 0 }}>
                  Daily End-of-Day Z-Report ({dailyReport?.outletName || outletName || 'Outlet'})
                </h3>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '2px 0 0' }}>
                  IST (Asia/Kolkata) accounting window · Server-authoritative integer-paise summary
                </p>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  type="date"
                  value={selectedDate}
                  onChange={(e) => setSelectedDate(e.target.value)}
                  className="form-input"
                  style={{ padding: '6px 10px', width: 'auto' }}
                />
                {dailyReport && (
                  <>
                    <button
                      type="button"
                      onClick={() => typeof window !== 'undefined' && window.print()}
                      className="btn-secondary"
                      style={{ padding: '7px 12px', fontSize: '0.78rem' }}
                    >
                      🖨 Print Daily Z-Report
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        triggerCsvDownload(
                          `daily-z-report-${dailyReport.date}.csv`,
                          buildZReportCsv({
                            title: `Daily Z-Report (${dailyReport.date})`,
                            zReport: dailyReport.zReport,
                            outletName: dailyReport.outletName,
                          }),
                        )
                      }
                      className="btn-primary"
                      style={{ padding: '7px 12px', fontSize: '0.78rem' }}
                    >
                      ⬇ Export CSV
                    </button>
                  </>
                )}
              </div>
            </div>

            {loadingDaily ? (
              <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                Loading Daily Z-Report...
              </div>
            ) : dailyReport ? (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
                  gap: '12px',
                }}
              >
                <div className="stat-card">
                  <div className="stat-label">Gross Sales</div>
                  <div className="stat-value" style={{ fontSize: '1.3rem', color: 'var(--accent-cyan)' }}>
                    {formatPaiseExact(dailyReport.zReport.grossSalesPaise)}
                  </div>
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                    {dailyReport.zReport.paidOrderCount} paid orders · Disc.{' '}
                    {formatPaiseExact(dailyReport.zReport.discountsPaise)}
                  </div>
                </div>
                <div className="stat-card">
                  <div className="stat-label">CGST + SGST</div>
                  <div className="stat-value" style={{ fontSize: '1.3rem', color: '#f8fafc' }}>
                    {formatPaiseExact(dailyReport.zReport.totalTaxPaise)}
                  </div>
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                    {formatPaiseExact(dailyReport.zReport.cgstPaise)} CGST +{' '}
                    {formatPaiseExact(dailyReport.zReport.sgstPaise)} SGST
                  </div>
                </div>
                <div className="stat-card">
                  <div className="stat-label">Tender Split</div>
                  <div className="stat-value" style={{ fontSize: '1.3rem', color: '#10b981' }}>
                    {formatPaiseExact(dailyReport.zReport.grandTotalCollectedPaise)}
                  </div>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    Cash {formatPaiseExact(dailyReport.zReport.tenderBreakdown.cashPaise)} · UPI{' '}
                    {formatPaiseExact(dailyReport.zReport.tenderBreakdown.counterUpiPaise)} · Card{' '}
                    {formatPaiseExact(dailyReport.zReport.tenderBreakdown.cardPaise)} · Online{' '}
                    {formatPaiseExact(dailyReport.zReport.tenderBreakdown.onlineGatewayPaise)}
                  </div>
                </div>
                <div className="stat-card">
                  <div className="stat-label">Post-Fire Voids</div>
                  <div
                    className="stat-value"
                    style={{
                      fontSize: '1.3rem',
                      color: dailyReport.zReport.postFireVoidCount > 0 ? '#f87171' : '#94a3b8',
                    }}
                  >
                    {formatPaiseExact(dailyReport.zReport.postFireVoidValuePaise)}
                  </div>
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                    {dailyReport.zReport.postFireVoidCount} post-fire /{' '}
                    {dailyReport.zReport.voidCount} total void items
                  </div>
                </div>
                <div className="stat-card">
                  <div className="stat-label">Shifts ({dailyReport.shiftsCount})</div>
                  {(() => {
                    const vp = formatShiftVariance(dailyReport.zReport.drawerSummary.variancePaise);
                    return (
                      <>
                        <div className="stat-value" style={{ fontSize: '1.2rem', color: vp.color }}>
                          {vp.label}
                        </div>
                        <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                          {dailyReport.closedShiftsCount} closed · {dailyReport.openShiftsCount} open
                        </div>
                      </>
                    );
                  })()}
                </div>
              </div>
            ) : (
              <div style={{ padding: '16px', color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
                No shifts or sales recorded for {selectedDate}.
              </div>
            )}
          </div>

          {/* Shift History Table */}
          <div className="data-table-container">
            <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--border-light)', fontWeight: 800 }}>
              Shift Closeouts &amp; Z-Report History
            </div>
            {shiftsHistory.length === 0 ? (
              <div style={{ padding: '36px', textAlign: 'center', color: 'var(--text-secondary)' }}>
                <p style={{ fontSize: '1.05rem', fontWeight: 800, marginBottom: '4px' }}>
                  No closed Z-Reports yet
                </p>
                <p style={{ fontSize: '0.84rem', margin: 0 }}>
                  Shifts opened and closed from Cashier POS will appear here with immutable drawer variances.
                </p>
              </div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Shift #</th>
                    <th>Status</th>
                    <th>Opened / Closed By</th>
                    <th>Window</th>
                    <th>Gross Sales</th>
                    <th>Expected Cash</th>
                    <th>Counted Cash</th>
                    <th>Variance</th>
                    <th>Z-Report</th>
                  </tr>
                </thead>
                <tbody>
                  {shiftsHistory.map((sh) => {
                    const vp = formatShiftVariance(sh.variancePaise);
                    const snap = sh.zReportSnapshot;
                    return (
                      <tr key={sh.id}>
                        <td style={{ fontWeight: 800, color: 'var(--accent-cyan)' }}>
                          #{sh.shiftNumber}
                        </td>
                        <td>
                          <span className={`status-chip ${sh.status === 'OPEN' ? 'chip-green' : 'chip-blue'}`}>
                            {sh.status}
                          </span>
                        </td>
                        <td style={{ fontSize: '0.8rem' }}>
                          <div>Open: {sh.openedByName || 'Staff'}</div>
                          {sh.closedByName && <div style={{ color: 'var(--text-muted)' }}>Close: {sh.closedByName}</div>}
                        </td>
                        <td style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          {new Date(sh.openedAt).toLocaleString('en-IN')}
                          {sh.closedAt ? ` → ${new Date(sh.closedAt).toLocaleTimeString('en-IN')}` : ' (Running)'}
                        </td>
                        <td style={{ fontWeight: 700 }}>
                          {snap ? formatPaiseExact(snap.grossSalesPaise) : '—'}
                        </td>
                        <td>
                          {sh.expectedCashPaise !== null
                            ? formatPaiseExact(sh.expectedCashPaise)
                            : '—'}
                        </td>
                        <td>
                          {sh.countedCashPaise !== null
                            ? formatPaiseExact(sh.countedCashPaise)
                            : '—'}
                        </td>
                        <td>
                          <span
                            style={{
                              padding: '4px 8px',
                              borderRadius: '6px',
                              fontSize: '0.74rem',
                              fontWeight: 800,
                              color: vp.color,
                              background: vp.badgeBg,
                              border: `1px solid ${vp.borderColor}`,
                            }}
                          >
                            {vp.label}
                          </span>
                        </td>
                        <td>
                          <button
                            type="button"
                            onClick={() => void handleInspectShiftReport(sh.id)}
                            className="btn-secondary"
                            style={{ padding: '5px 10px', fontSize: '0.76rem' }}
                          >
                            📄 View Z-Report
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* OPEN SHIFT MODAL */}
      {showOpenModal && (
        <div className="modal-overlay" onClick={() => setShowOpenModal(false)}>
          <div
            className="modal-content"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '420px', textAlign: 'left' }}
          >
            <h3 style={{ fontSize: '1.2rem', fontWeight: 900, marginBottom: '6px' }}>
              Open Cashier Shift
            </h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: '14px' }}>
              Enter starting cash drawer float for {outletName || 'this outlet'}. Only one open shift is permitted per outlet.
            </p>
            <form onSubmit={(e) => void handleOpenShift(e)} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div>
                <label className="form-label">Opening Float (₹) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  value={openingFloatInput}
                  onChange={(e) => setOpeningFloatInput(e.target.value)}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Opening Notes (optional)</label>
                <input
                  type="text"
                  maxLength={400}
                  value={openingNotesInput}
                  onChange={(e) => setOpeningNotesInput(e.target.value)}
                  placeholder="Handover note or drawer check"
                  className="form-input"
                />
              </div>
              <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
                <button type="submit" disabled={submitting} className="btn-primary" style={{ flex: 1 }}>
                  {submitting ? 'Opening...' : '✓ Start Shift'}
                </button>
                <button type="button" onClick={() => setShowOpenModal(false)} className="btn-secondary">
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CASH DRAWER MOVEMENT MODAL */}
      {showMovementModal && activeShift && (
        <div className="modal-overlay" onClick={() => setShowMovementModal(false)}>
          <div
            className="modal-content"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '440px', textAlign: 'left' }}
          >
            <h3 style={{ fontSize: '1.18rem', fontWeight: 900, marginBottom: '6px' }}>
              Record Cash Drawer Movement — Shift #{activeShift.shiftNumber}
            </h3>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '12px' }}>
              Appends an immutable ledger row adjusting expected drawer cash.
            </p>
            <form onSubmit={(e) => void handleRecordMovement(e)} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div>
                <label className="form-label">Movement Type</label>
                <select
                  value={movementType}
                  onChange={(e) => setMovementType(e.target.value as CashDrawerMovementType)}
                  className="form-input"
                >
                  <option value={CashDrawerMovementType.SAFE_DROP}>Safe Drop (- Cash moved to safe)</option>
                  <option value={CashDrawerMovementType.PETTY_CASH_OUT}>Petty Cash Out (- Vendor / Expense paid)</option>
                  <option value={CashDrawerMovementType.FLOAT_TOP_UP}>Float Top-Up (+ Change added to drawer)</option>
                </select>
              </div>
              <div>
                <label className="form-label">Amount (₹) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  value={movementAmountInput}
                  onChange={(e) => setMovementAmountInput(e.target.value)}
                  className="form-input"
                />
              </div>
              <div>
                <label className="form-label">Mandatory Reason *</label>
                <input
                  type="text"
                  required
                  minLength={3}
                  maxLength={240}
                  value={movementReasonInput}
                  onChange={(e) => setMovementReasonInput(e.target.value)}
                  placeholder="e.g. Ice delivery cash paid / Evening safe drop"
                  className="form-input"
                />
              </div>
              <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
                <button type="submit" disabled={submitting} className="btn-primary" style={{ flex: 1 }}>
                  {submitting ? 'Recording...' : '✓ Record Movement'}
                </button>
                <button type="button" onClick={() => setShowMovementModal(false)} className="btn-secondary">
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CLOSE SHIFT & COUNT DRAWER MODAL */}
      {showCloseModal && activeShift && (
        <div className="modal-overlay" onClick={() => setShowCloseModal(false)}>
          <div
            className="modal-content"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '540px', maxHeight: '90vh', overflowY: 'auto', textAlign: 'left' }}
          >
            <h3 style={{ fontSize: '1.2rem', fontWeight: 900, marginBottom: '4px' }}>
              Close Shift #{activeShift.shiftNumber} &amp; Generate Z-Report
            </h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: '12px' }}>
              Expected Cash in Drawer: <strong style={{ color: 'var(--accent-cyan)' }}>{formatPaiseExact(expectedForOpenShiftPaise)}</strong>
            </p>

            <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
              <button
                type="button"
                onClick={() => setUseDenominations(false)}
                className={!useDenominations ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '6px 12px', fontSize: '0.78rem' }}
              >
                Direct ₹ Total
              </button>
              <button
                type="button"
                onClick={() => setUseDenominations(true)}
                className={useDenominations ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '6px 12px', fontSize: '0.78rem' }}
              >
                Indian Denomination Counter
              </button>
            </div>

            <form onSubmit={(e) => void handleCloseShift(e)} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {!useDenominations ? (
                <div>
                  <label className="form-label">Physical Counted Cash in Drawer (₹) *</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={countedCashInput}
                    onChange={(e) => setCountedCashInput(e.target.value)}
                    placeholder="Enter actual counted ₹"
                    className="form-input"
                  />
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px' }}>
                  {INDIAN_DENOMINATIONS.map((den) => (
                    <div key={den.key}>
                      <label className="form-label" style={{ fontSize: '0.74rem' }}>
                        {den.label} notes
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        value={denominationCounts[den.key] ?? ''}
                        onChange={(e) => {
                          const cnt = Math.max(0, Number.parseInt(e.target.value || '0', 10) || 0);
                          setDenominationCounts((prev) => ({ ...prev, [den.key]: cnt }));
                        }}
                        className="form-input"
                        style={{ padding: '5px 8px' }}
                      />
                    </div>
                  ))}
                  <div style={{ gridColumn: '1 / -1', fontSize: '0.84rem', fontWeight: 800, color: 'var(--accent-cyan)' }}>
                    Denomination Counted Total: {formatPaiseExact(resolvedCountedPaise ?? 0)}
                  </div>
                </div>
              )}

              {liveVariancePreview && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: '8px',
                    background: liveVariancePreview.badgeBg,
                    border: `1px solid ${liveVariancePreview.borderColor}`,
                    color: liveVariancePreview.color,
                    fontWeight: 800,
                    fontSize: '0.86rem',
                    display: 'flex',
                    justifyContent: 'space-between',
                  }}
                >
                  <span>Live Drawer Variance:</span>
                  <span>{liveVariancePreview.label}</span>
                </div>
              )}

              <div>
                <label className="form-label">Closing Notes (optional)</label>
                <input
                  type="text"
                  maxLength={400}
                  value={closingNotesInput}
                  onChange={(e) => setClosingNotesInput(e.target.value)}
                  placeholder="Note reason for any over/short variance"
                  className="form-input"
                />
              </div>

              <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
                <button
                  type="submit"
                  disabled={submitting || resolvedCountedPaise === null}
                  className="btn-success"
                  style={{ flex: 1, fontWeight: 800 }}
                >
                  {submitting ? 'Closing Shift...' : '🔒 Confirm Close & Freeze Z-Report'}
                </button>
                <button type="button" onClick={() => setShowCloseModal(false)} className="btn-secondary">
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Z-REPORT DETAIL MODAL (PRINTABLE + CSV) */}
      {inspectedReport && (
        <div className="modal-overlay" onClick={() => setInspectedReport(null)}>
          <div
            className="modal-content"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '640px', maxHeight: '90vh', overflowY: 'auto', textAlign: 'left' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <div>
                <h3 style={{ fontSize: '1.22rem', fontWeight: 900, margin: 0 }}>
                  {inspectedReport.title}
                </h3>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                  {inspectedReport.outletName || 'Outlet'} · GSTIN:{' '}
                  {inspectedReport.zReport.taxBreakdownByRegime.gstin || '—'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setInspectedReport(null)}
                className="btn-secondary"
                style={{ padding: '5px 10px', fontSize: '0.78rem' }}
              >
                ✕ Close
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '14px' }}>
              <div style={{ padding: '12px', borderRadius: '8px', border: '1px solid var(--border-light)' }}>
                <div style={{ fontWeight: 800, fontSize: '0.84rem', marginBottom: '6px' }}>Sales &amp; Indian GST</div>
                <div style={{ fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Gross Sales</span><strong>{formatPaiseExact(inspectedReport.zReport.grossSalesPaise)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Discounts</span><strong>-{formatPaiseExact(inspectedReport.zReport.discountsPaise)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Taxable Value</span><strong>{formatPaiseExact(inspectedReport.zReport.taxablePaise)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>CGST + SGST</span><strong>{formatPaiseExact(inspectedReport.zReport.cgstPaise)} + {formatPaiseExact(inspectedReport.zReport.sgstPaise)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#f87171' }}><span>Post-Fire Voids ({inspectedReport.zReport.postFireVoidCount})</span><strong>{formatPaiseExact(inspectedReport.zReport.postFireVoidValuePaise)}</strong></div>
                </div>
              </div>

              <div style={{ padding: '12px', borderRadius: '8px', border: '1px solid var(--border-light)' }}>
                <div style={{ fontWeight: 800, fontSize: '0.84rem', marginBottom: '6px' }}>Payment Mode Split</div>
                <div style={{ fontSize: '0.8rem', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Cash Drawer</span><strong>{formatPaiseExact(inspectedReport.zReport.tenderBreakdown.cashPaise)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Counter UPI QR</span><strong>{formatPaiseExact(inspectedReport.zReport.tenderBreakdown.counterUpiPaise)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Card POS</span><strong>{formatPaiseExact(inspectedReport.zReport.tenderBreakdown.cardPaise)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Online Gateway</span><strong>{formatPaiseExact(inspectedReport.zReport.tenderBreakdown.onlineGatewayPaise)}</strong></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--accent-cyan)', borderTop: '1px solid var(--border-light)', paddingTop: '4px' }}><span>Total Collected</span><strong>{formatPaiseExact(inspectedReport.zReport.grandTotalCollectedPaise)}</strong></div>
                </div>
              </div>
            </div>

            <div style={{ padding: '12px', borderRadius: '8px', border: '1px solid var(--border-light)', marginBottom: '14px' }}>
              <div style={{ fontWeight: 800, fontSize: '0.84rem', marginBottom: '6px' }}>Drawer Cash Reconciliation</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px', fontSize: '0.78rem' }}>
                <div>Opening Float: <strong>{formatPaiseExact(inspectedReport.zReport.drawerSummary.openingFloatPaise)}</strong></div>
                <div>Float Top-Up: <strong>+{formatPaiseExact(inspectedReport.zReport.drawerSummary.floatTopUpPaise)}</strong></div>
                <div>Cash Sales: <strong>+{formatPaiseExact(inspectedReport.zReport.drawerSummary.cashSalesPaise)}</strong></div>
                <div>Safe Drops: <strong>-{formatPaiseExact(inspectedReport.zReport.drawerSummary.safeDropPaise)}</strong></div>
                <div>Petty Cash Out: <strong>-{formatPaiseExact(inspectedReport.zReport.drawerSummary.pettyCashOutPaise)}</strong></div>
                <div>Expected Cash: <strong style={{ color: 'var(--accent-cyan)' }}>{formatPaiseExact(inspectedReport.zReport.drawerSummary.expectedCashPaise)}</strong></div>
                <div>
                  Counted Cash:{' '}
                  <strong>
                    {inspectedReport.zReport.drawerSummary.countedCashPaise !== null
                      ? formatPaiseExact(inspectedReport.zReport.drawerSummary.countedCashPaise)
                      : 'Pending'}
                  </strong>
                </div>
                <div>
                  Variance:{' '}
                  <strong style={{ color: formatShiftVariance(inspectedReport.zReport.drawerSummary.variancePaise).color }}>
                    {formatShiftVariance(inspectedReport.zReport.drawerSummary.variancePaise).label}
                  </strong>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              {canThermalPrint && inspectedReport.shift?.id && (
                <button
                  type="button"
                  onClick={async () => {
                    const shiftId = inspectedReport.shift!.id;
                    setZPrintShiftId(shiftId);
                    setZPrintModalOpen(true);
                    setZPrintLoading(true);
                    setZPrintError(null);
                    try {
                      const res = await consoleAuthFetch('/api/v1/console/print-jobs/z-report', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ shiftId }),
                      });
                      if (!res.ok) {
                        const err = await res.json().catch(() => null);
                        setZPrintError(err?.detail || err?.message || `HTTP ${res.status}`);
                        return;
                      }
                      setZPrintJob((await res.json()) as PrintJobUi);
                    } catch {
                      setZPrintError('Network error generating thermal Z-Report.');
                    } finally {
                      setZPrintLoading(false);
                    }
                  }}
                  className="btn-secondary"
                >
                  🧾 Thermal Z-Report
                </button>
              )}
              <button
                type="button"
                onClick={() => typeof window !== 'undefined' && window.print()}
                className="btn-secondary"
              >
                🖨 Print Z-Report
              </button>
              <button
                type="button"
                onClick={() =>
                  triggerCsvDownload(
                    `z-report-shift-${inspectedReport.shiftNumber ?? 'daily'}.csv`,
                    buildZReportCsv({
                      title: inspectedReport.title,
                      zReport: inspectedReport.zReport,
                      outletName: inspectedReport.outletName,
                      shiftNumber: inspectedReport.shiftNumber,
                    }),
                  )
                }
                className="btn-primary"
              >
                ⬇ Download CSV
              </button>
            </div>
          </div>
        </div>
      )}

      <ThermalPrintModal
        isOpen={zPrintModalOpen}
        isLoading={zPrintLoading}
        error={zPrintError}
        job={zPrintJob}
        onClose={() => setZPrintModalOpen(false)}
        onToast={notify}
        onQueueForBridge={async (jobId) => {
          const res = await consoleAuthFetch(
            `/api/v1/console/print-jobs/${encodeURIComponent(jobId)}/queue`,
            { method: 'POST' },
          );
          if (res.ok) {
            const updated = (await res.json()) as PrintJobUi;
            setZPrintJob(updated);
            notify('📡 Z-Report queued for Local Thermal Print Bridge');
          } else {
            notify('⚠️ Failed to queue Z-Report for bridge');
          }
        }}
        onSwitchPaperWidth={async (width: PrinterPaperWidth) => {
          if (!zPrintShiftId) return;
          setZPrintLoading(true);
          try {
            const res = await consoleAuthFetch('/api/v1/console/print-jobs/z-report', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ shiftId: zPrintShiftId, paperWidth: width }),
            });
            if (res.ok) {
              setZPrintJob((await res.json()) as PrintJobUi);
            }
          } finally {
            setZPrintLoading(false);
          }
        }}
      />
    </div>
  );
}
