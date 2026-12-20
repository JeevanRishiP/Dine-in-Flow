'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  FeatureKey,
  PrinterDeliveryMode,
  PrinterPaperWidth,
  PrinterRole,
  PrintJobStatus,
} from '@dineflow/contracts';
import { consoleAuthFetch } from '../../app/lib/auth-client';
import type { KitchenStation } from '../../app/lib/restaurant-db';
import { ThermalPrintModal } from '../staff/pos/ThermalPrintModal';
import type { PrinterProfileUi, PrintJobUi } from '../staff/pos/print-utils';

export interface PrinterBridgeSettingsCardProps {
  outletId?: string;
  outletName?: string;
  kitchenStations: KitchenStation[];
  entitlementsLoaded: boolean;
  hasFeature: (feature: FeatureKey) => boolean;
  onToast: (msg: string) => void;
}

export function PrinterBridgeSettingsCard({
  outletId,
  outletName,
  kitchenStations,
  entitlementsLoaded,
  hasFeature,
  onToast,
}: PrinterBridgeSettingsCardProps) {
  const canThermalPrint = !entitlementsLoaded || hasFeature(FeatureKey.THERMAL_PRINT_BRIDGE);

  const [printers, setPrinters] = useState<PrinterProfileUi[]>([]);
  const [printJobs, setPrintJobs] = useState<PrintJobUi[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editingPrinterId, setEditingPrinterId] = useState<string | null>(null);

  // Form state
  const [nameInput, setNameInput] = useState('');
  const [roleInput, setRoleInput] = useState<PrinterRole>(PrinterRole.RECEIPT_CASHIER);
  const [stationIdInput, setStationIdInput] = useState('');
  const [paperWidthInput, setPaperWidthInput] = useState<PrinterPaperWidth>(
    PrinterPaperWidth.MM_80,
  );
  const [deliveryModeInput, setDeliveryModeInput] = useState<PrinterDeliveryMode>(
    PrinterDeliveryMode.BROWSER_FALLBACK,
  );
  const [agentIdInput, setAgentIdInput] = useState('');
  const [copiesInput, setCopiesInput] = useState('1');
  const [openDrawerInput, setOpenDrawerInput] = useState(false);
  const [cutPaperInput, setCutPaperInput] = useState(true);
  const [isDefaultInput, setIsDefaultInput] = useState(true);
  const [isActiveInput, setIsActiveInput] = useState(true);
  const [headerLinesInput, setHeaderLinesInput] = useState('');
  const [footerLinesInput, setFooterLinesInput] = useState('');

  // Print preview modal
  const [inspectedJob, setInspectedJob] = useState<PrintJobUi | null>(null);

  const fetchPrintersAndJobs = useCallback(async () => {
    if (!outletId || !canThermalPrint) {
      setPrinters([]);
      setPrintJobs([]);
      return;
    }
    setLoading(true);
    try {
      const [printersRes, jobsRes] = await Promise.all([
        consoleAuthFetch(
          `/api/v1/console/printers?outlet_id=${encodeURIComponent(outletId)}&include_inactive=true`,
        ),
        consoleAuthFetch(
          `/api/v1/console/print-jobs?outlet_id=${encodeURIComponent(outletId)}&limit=15`,
        ),
      ]);
      if (printersRes.ok) {
        const list = (await printersRes.json()) as PrinterProfileUi[];
        setPrinters(Array.isArray(list) ? list : []);
      }
      if (jobsRes.ok) {
        const jobs = (await jobsRes.json()) as PrintJobUi[];
        setPrintJobs(Array.isArray(jobs) ? jobs : []);
      }
    } catch (err) {
      console.warn('Failed to load printers / print jobs:', err);
    } finally {
      setLoading(false);
    }
  }, [outletId, canThermalPrint]);

  useEffect(() => {
    void fetchPrintersAndJobs();
  }, [fetchPrintersAndJobs]);

  const resetForm = () => {
    setEditingPrinterId(null);
    setNameInput('');
    setRoleInput(PrinterRole.RECEIPT_CASHIER);
    setStationIdInput('');
    setPaperWidthInput(PrinterPaperWidth.MM_80);
    setDeliveryModeInput(PrinterDeliveryMode.BROWSER_FALLBACK);
    setAgentIdInput('');
    setCopiesInput('1');
    setOpenDrawerInput(false);
    setCutPaperInput(true);
    setIsDefaultInput(printers.length === 0);
    setIsActiveInput(true);
    setHeaderLinesInput('');
    setFooterLinesInput('');
  };

  const handleStartEdit = (p: PrinterProfileUi) => {
    setEditingPrinterId(p.id);
    setNameInput(p.name);
    setRoleInput(p.role);
    setStationIdInput(p.stationId || '');
    setPaperWidthInput(p.paperWidth);
    setDeliveryModeInput(p.deliveryMode);
    setAgentIdInput(p.agentIdentifier || '');
    setCopiesInput(String(p.copies || 1));
    setOpenDrawerInput(p.openCashDrawerOnCash);
    setCutPaperInput(p.cutPaper);
    setIsDefaultInput(p.isDefault);
    setIsActiveInput(p.isActive);
    setHeaderLinesInput((p.headerLines || []).join('\n'));
    setFooterLinesInput((p.footerLines || []).join('\n'));
  };

  const handleSavePrinter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!outletId || saving) return;
    const trimmedName = nameInput.trim();
    if (trimmedName.length < 2) {
      onToast('⚠️ Printer profile name must be at least 2 characters.');
      return;
    }

    const parsedCopies = Math.min(5, Math.max(1, Number.parseInt(copiesInput || '1', 10) || 1));
    const headerLines = headerLinesInput
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6);
    const footerLines = footerLinesInput
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6);

    const payload = {
      ...(editingPrinterId ? {} : { outletId }),
      name: trimmedName,
      role: roleInput,
      stationId: roleInput === PrinterRole.KITCHEN_STATION && stationIdInput ? stationIdInput : null,
      paperWidth: paperWidthInput,
      deliveryMode: deliveryModeInput,
      agentIdentifier: agentIdInput.trim() ? agentIdInput.trim() : null,
      copies: parsedCopies,
      openCashDrawerOnCash:
        roleInput === PrinterRole.RECEIPT_CASHIER ? openDrawerInput : false,
      cutPaper: cutPaperInput,
      headerLines,
      footerLines,
      isDefault: isDefaultInput,
      isActive: isActiveInput,
    };

    setSaving(true);
    try {
      const res = await consoleAuthFetch(
        editingPrinterId
          ? `/api/v1/console/printers/${encodeURIComponent(editingPrinterId)}`
          : '/api/v1/console/printers',
        {
          method: editingPrinterId ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        onToast(`⚠️ ${err?.detail || err?.message || 'Failed to save printer profile'}`);
        return;
      }
      onToast(
        editingPrinterId
          ? `✓ Updated printer "${trimmedName}"`
          : `🖨️ Added thermal printer "${trimmedName}"`,
      );
      resetForm();
      await fetchPrintersAndJobs();
    } catch {
      onToast('⚠️ Network error saving printer profile.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeletePrinter = async (printer: PrinterProfileUi) => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await consoleAuthFetch(
        `/api/v1/console/printers/${encodeURIComponent(printer.id)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        onToast(`⚠️ Failed to delete printer (HTTP ${res.status})`);
        return;
      }
      onToast(`🗑️ Removed printer "${printer.name}"`);
      if (editingPrinterId === printer.id) resetForm();
      await fetchPrintersAndJobs();
    } catch {
      onToast('⚠️ Network error removing printer.');
    } finally {
      setSaving(false);
    }
  };

  if (entitlementsLoaded && !hasFeature(FeatureKey.THERMAL_PRINT_BRIDGE)) {
    return (
      <div className="dashboard-card" style={{ marginTop: '20px', opacity: 0.85 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <div>
            <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
              🖨️ Thermal Printers &amp; Print Bridge
            </h3>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
              Configure 58mm/80mm ESC/POS receipt &amp; KOT profiles, cash-drawer pulses, custom header/footer lines, and USB/LAN bridge pull queues. Upgrade plan to unlock <code>THERMAL_PRINT_BRIDGE</code>.
            </p>
          </div>
          <span className="pill-badge" style={{ background: 'rgba(245, 158, 11, 0.14)', color: '#fbbf24' }}>
            🔒 Plan Feature Required
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="dashboard-card" style={{ marginTop: '20px' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: '14px',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div>
          <h3 style={{ fontSize: '1.08rem', fontWeight: 800, marginBottom: '4px' }}>
            🖨️ Thermal Printers &amp; Print Bridge — {outletName || 'Selected Outlet'}
          </h3>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.84rem', margin: 0 }}>
            Configure 58mm/80mm ESC/POS profiles and custom receipt headers/footers in PostgreSQL. Hardware agents poll the pull queue (zero server outbound LAN connections).
          </p>
        </div>
        <span className="pill-badge" style={{ background: 'rgba(14, 165, 233, 0.14)', color: '#38bdf8' }}>
          {printers.length} Printer{printers.length === 1 ? '' : 's'}
        </span>
      </div>

      {/* Configured Printers List */}
      {loading && printers.length === 0 ? (
        <div style={{ padding: '12px 0', color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
          Loading printer profiles...
        </div>
      ) : printers.length === 0 ? (
        <div
          style={{
            padding: '14px 16px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.5)',
            border: '1px dashed rgba(148, 163, 184, 0.35)',
            color: 'var(--text-secondary)',
            fontSize: '0.83rem',
            marginBottom: '16px',
          }}
        >
          No thermal printers configured for this outlet yet — add a 58mm or 80mm profile below, or continue using instant Browser Print Fallback at POS &amp; KDS.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '18px' }}>
          {printers.map((p) => (
            <div
              key={p.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
                padding: '10px 14px',
                borderRadius: '10px',
                background: 'rgba(15, 23, 42, 0.55)',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <strong style={{ color: '#f8fafc', fontSize: '0.92rem' }}>{p.name}</strong>
                  <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '2px 7px', borderRadius: '5px', background: 'rgba(56, 189, 248, 0.14)', color: '#38bdf8' }}>
                    {p.role}
                    {p.stationName ? ` · ${p.stationName}` : ''}
                  </span>
                  <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '2px 7px', borderRadius: '5px', background: 'rgba(16, 185, 129, 0.14)', color: '#34d399' }}>
                    {p.paperWidth === PrinterPaperWidth.MM_58 ? '58mm' : '80mm'} · {p.deliveryMode}
                  </span>
                  {p.isDefault && (
                    <span style={{ fontSize: '0.7rem', color: '#fbbf24', fontWeight: 800 }}>
                      ★ DEFAULT
                    </span>
                  )}
                  {!p.isActive && (
                    <span style={{ fontSize: '0.7rem', color: '#f87171', fontWeight: 700 }}>
                      (Inactive)
                    </span>
                  )}
                </div>
                <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                  Copies: {p.copies} · Cut: {p.cutPaper ? 'Yes' : 'No'} · Cash Drawer Kick:{' '}
                  {p.openCashDrawerOnCash ? 'On Cash Payment' : 'Off'}
                  {p.agentIdentifier ? ` · Queue Target: ${p.agentIdentifier}` : ''}
                </div>
              </div>

              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  onClick={() => handleStartEdit(p)}
                  className="btn-secondary"
                  style={{ padding: '5px 10px', fontSize: '0.76rem' }}
                >
                  ✏️ Edit
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleDeletePrinter(p)}
                  style={{
                    padding: '5px 10px',
                    borderRadius: '6px',
                    background: 'rgba(239, 68, 68, 0.14)',
                    border: '1px solid rgba(239, 68, 68, 0.35)',
                    color: '#f87171',
                    fontSize: '0.76rem',
                    cursor: 'pointer',
                  }}
                >
                  🗑️ Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create / Edit Printer Profile Form */}
      <form
        onSubmit={handleSavePrinter}
        style={{
          padding: '14px',
          borderRadius: '10px',
          background: 'rgba(15, 23, 42, 0.38)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          marginBottom: '18px',
        }}
      >
        <div style={{ fontWeight: 800, fontSize: '0.88rem', marginBottom: '10px' }}>
          {editingPrinterId ? 'Edit Thermal Printer Profile' : 'Add Thermal Printer Profile'}
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: '10px',
            marginBottom: '10px',
          }}
        >
          <div>
            <label className="form-label" htmlFor="printer-name-input">
              Printer Name
            </label>
            <input
              id="printer-name-input"
              type="text"
              required
              placeholder="e.g. Main Counter Epson TM-T82"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              className="form-input"
            />
          </div>
          <div>
            <label className="form-label" htmlFor="printer-role-select">
              Role
            </label>
            <select
              id="printer-role-select"
              value={roleInput}
              onChange={(e) => setRoleInput(e.target.value as PrinterRole)}
              className="form-input"
            >
              <option value={PrinterRole.RECEIPT_CASHIER}>Counter Cashier (GST Receipt / Z-Report)</option>
              <option value={PrinterRole.KITCHEN_STATION}>Kitchen Station (KOT)</option>
              <option value={PrinterRole.EXPO_ALL}>Expo / All Stations (KOT)</option>
            </select>
          </div>
          {roleInput === PrinterRole.KITCHEN_STATION && (
            <div>
              <label className="form-label" htmlFor="printer-station-select">
                Assigned Kitchen Station
              </label>
              <select
                id="printer-station-select"
                value={stationIdInput}
                onChange={(e) => setStationIdInput(e.target.value)}
                className="form-input"
              >
                <option value="">Any / Unassigned</option>
                {kitchenStations.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.name} ({st.code})
                  </option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label className="form-label" htmlFor="printer-width-select">
              Roll Width
            </label>
            <select
              id="printer-width-select"
              value={paperWidthInput}
              onChange={(e) => setPaperWidthInput(e.target.value as PrinterPaperWidth)}
              className="form-input"
            >
              <option value={PrinterPaperWidth.MM_80}>80mm (48 columns)</option>
              <option value={PrinterPaperWidth.MM_58}>58mm (32 columns)</option>
            </select>
          </div>
          <div>
            <label className="form-label" htmlFor="printer-delivery-select">
              Delivery Mode
            </label>
            <select
              id="printer-delivery-select"
              value={deliveryModeInput}
              onChange={(e) => setDeliveryModeInput(e.target.value as PrinterDeliveryMode)}
              className="form-input"
            >
              <option value={PrinterDeliveryMode.BROWSER_FALLBACK}>Browser Print Fallback</option>
              <option value={PrinterDeliveryMode.LOCAL_BRIDGE_AGENT}>Local Print Bridge Agent (Pull Queue)</option>
              <option value={PrinterDeliveryMode.ESCPOS_DOWNLOAD}>Raw ESC/POS .bin Download</option>
            </select>
          </div>
          <div>
            <label className="form-label" htmlFor="printer-agent-input">
              Local Agent / Share Name (optional)
            </label>
            <input
              id="printer-agent-input"
              type="text"
              placeholder="e.g. usb-pos-counter-1"
              value={agentIdInput}
              onChange={(e) => setAgentIdInput(e.target.value)}
              className="form-input"
            />
          </div>
          <div>
            <label className="form-label" htmlFor="printer-copies-input">
              Copies
            </label>
            <input
              id="printer-copies-input"
              type="number"
              min={1}
              max={5}
              value={copiesInput}
              onChange={(e) => setCopiesInput(e.target.value)}
              className="form-input"
            />
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '10px',
            marginBottom: '10px',
          }}
        >
          <div>
            <label className="form-label" htmlFor="printer-headers-input">
              Custom Receipt Header Lines (1 per line, max 6)
            </label>
            <textarea
              id="printer-headers-input"
              rows={2}
              placeholder="Optional tagline or branch phone"
              value={headerLinesInput}
              onChange={(e) => setHeaderLinesInput(e.target.value)}
              className="form-input"
            />
          </div>
          <div>
            <label className="form-label" htmlFor="printer-footers-input">
              Custom Receipt Footer Lines (1 per line, max 6)
            </label>
            <textarea
              id="printer-footers-input"
              rows={2}
              placeholder="e.g. Subject to local jurisdiction"
              value={footerLinesInput}
              onChange={(e) => setFooterLinesInput(e.target.value)}
              className="form-input"
            />
          </div>
        </div>

        <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '12px', fontSize: '0.8rem', color: '#cbd5e1' }}>
          {roleInput === PrinterRole.RECEIPT_CASHIER && (
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <input
                type="checkbox"
                checked={openDrawerInput}
                onChange={(e) => setOpenDrawerInput(e.target.checked)}
              />
              Pulse Cash Drawer on Cash Settlement (ESC p)
            </label>
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <input
              type="checkbox"
              checked={cutPaperInput}
              onChange={(e) => setCutPaperInput(e.target.checked)}
            />
            Auto Paper Cut (GS V)
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <input
              type="checkbox"
              checked={isDefaultInput}
              onChange={(e) => setIsDefaultInput(e.target.checked)}
            />
            Default for Role
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <input
              type="checkbox"
              checked={isActiveInput}
              onChange={(e) => setIsActiveInput(e.target.checked)}
            />
            Active
          </label>
        </div>

        <div style={{ display: 'flex', gap: '8px' }}>
          <button type="submit" disabled={saving || !outletId} className="btn-primary">
            {saving ? 'Saving...' : editingPrinterId ? '💾 Update Printer' : '➕ Add Printer Profile'}
          </button>
          {editingPrinterId && (
            <button type="button" onClick={resetForm} className="btn-secondary">
              Cancel Edit
            </button>
          )}
        </div>
      </form>

      {/* Print Jobs Pull Queue & Audit History */}
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
          <strong style={{ fontSize: '0.88rem' }}>Recent Print Jobs &amp; Bridge Queue</strong>
          <button
            type="button"
            onClick={() => void fetchPrintersAndJobs()}
            className="btn-secondary"
            style={{ padding: '4px 10px', fontSize: '0.74rem' }}
          >
            🔄 Refresh Queue
          </button>
        </div>

        {printJobs.length === 0 ? (
          <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
            No thermal print jobs recorded yet for this outlet.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {printJobs.slice(0, 8).map((job) => (
              <div
                key={job.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '10px',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  background: 'rgba(15, 23, 42, 0.5)',
                  border: '1px solid rgba(255, 255, 255, 0.06)',
                  fontSize: '0.78rem',
                  flexWrap: 'wrap',
                }}
              >
                <div>
                  <strong style={{ color: '#f8fafc' }}>{job.documentType}</strong>{' '}
                  <span style={{ color: '#94a3b8' }}>
                    · {job.paperWidth === PrinterPaperWidth.MM_58 ? '58mm' : '80mm'}
                    {job.reprintNumber > 0 ? ` · Duplicate #${job.reprintNumber}` : ' · Original'}
                  </span>{' '}
                  <span
                    style={{
                      fontWeight: 800,
                      color:
                        job.status === PrintJobStatus.PRINTED
                          ? '#10b981'
                          : job.status === PrintJobStatus.FAILED
                            ? '#f87171'
                            : '#38bdf8',
                    }}
                  >
                    [{job.status}]
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectedJob(job)}
                  className="btn-secondary"
                  style={{ padding: '4px 10px', fontSize: '0.74rem' }}
                >
                  👁️ Preview / Reprint
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <ThermalPrintModal
        isOpen={Boolean(inspectedJob)}
        job={inspectedJob}
        onClose={() => setInspectedJob(null)}
        onToast={onToast}
        onQueueForBridge={async (jobId) => {
          const res = await consoleAuthFetch(
            `/api/v1/console/print-jobs/${encodeURIComponent(jobId)}/queue`,
            { method: 'POST' },
          );
          if (res.ok) {
            const updated = (await res.json()) as PrintJobUi;
            setInspectedJob(updated);
            onToast('📡 Print job queued for Local Thermal Bridge');
            await fetchPrintersAndJobs();
          } else {
            onToast('⚠️ Failed to queue print job for bridge');
          }
        }}
      />
    </div>
  );
}
