'use client';

import React, { useState } from 'react';
import { PrinterPaperWidth, PrintDocumentType, PrintJobStatus } from '@dineflow/contracts';
import {
  buildEscPosDownloadFilename,
  formatPaiseRupees,
  formatReprintBadge,
  getPaperColumns,
  getPaperPixelWidth,
  triggerEscPosBinDownload,
  type PrintJobUi,
} from './print-utils';

export interface ThermalPrintModalProps {
  isOpen: boolean;
  isLoading?: boolean;
  error?: string | null;
  job: PrintJobUi | null;
  onClose: () => void;
  onQueueForBridge?: (jobId: string) => Promise<void>;
  onSwitchPaperWidth?: (paperWidth: PrinterPaperWidth) => Promise<void>;
  onToast?: (msg: string) => void;
}

interface PayloadItemRow {
  name?: string;
  dishName?: string;
  quantity?: number;
  lineTotalPaise?: number;
  gstRateBps?: number | null;
  courseLabel?: string | null;
  modifiers?: string[];
  notes?: string | null;
  dinerLabel?: string | null;
}

interface PayloadTenderRow {
  method: string;
  amountPaise: number;
  referenceCode?: string | null;
}

export function ThermalPrintModal({
  isOpen,
  isLoading = false,
  error = null,
  job,
  onClose,
  onQueueForBridge,
  onSwitchPaperWidth,
  onToast,
}: ThermalPrintModalProps) {
  const [viewMode, setViewMode] = useState<'STYLED_SLIP' | 'RAW_ESCPOS_LINES'>('STYLED_SLIP');
  const [queueingBridge, setQueueingBridge] = useState(false);

  if (!isOpen) return null;

  const payload = (job?.structuredPayload || {}) as Record<string, unknown>;
  const paperWidth = job?.paperWidth || PrinterPaperWidth.MM_80;
  const slipWidthPx = getPaperPixelWidth(paperWidth);
  const cols = getPaperColumns(paperWidth);
  const reprintBadge = job ? formatReprintBadge(job.reprintNumber) : null;

  const str = (key: string): string =>
    typeof payload[key] === 'string' ? (payload[key] as string) : '';
  const num = (key: string): number =>
    typeof payload[key] === 'number' && Number.isFinite(payload[key] as number)
      ? (payload[key] as number)
      : 0;
  const strArr = (key: string): string[] =>
    Array.isArray(payload[key])
      ? (payload[key] as unknown[]).filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];

  const items = Array.isArray(payload['items']) ? (payload['items'] as PayloadItemRow[]) : [];
  const tenders = Array.isArray(payload['tenders']) ? (payload['tenders'] as PayloadTenderRow[]) : [];
  const drawerSummaryObj =
    payload['drawerSummary'] && typeof payload['drawerSummary'] === 'object'
      ? (payload['drawerSummary'] as Record<string, unknown>)
      : null;
  const headerLines = strArr('headerLines');
  const footerLines = strArr('footerLines');
  const isRegularGst = str('gstRegime') !== 'COMPOSITION' && str('gstRegime') !== 'UNREGISTERED';

  const statusColor =
    job?.status === PrintJobStatus.PRINTED
      ? '#10b981'
      : job?.status === PrintJobStatus.QUEUED || job?.status === PrintJobStatus.CLAIMED
        ? '#38bdf8'
        : '#f87171';

  const handleBrowserPrint = () => {
    if (typeof window === 'undefined') return;
    window.print();
  };

  const handleDownloadBin = () => {
    if (!job) return;
    const filename = buildEscPosDownloadFilename(job);
    triggerEscPosBinDownload(filename, job.escposBase64);
    onToast?.(`⬇ Downloaded ${filename} (raw ESC/POS binary)`);
  };

  const handleSendToBridge = async () => {
    if (!job || !onQueueForBridge || queueingBridge) return;
    setQueueingBridge(true);
    try {
      await onQueueForBridge(job.id);
    } finally {
      setQueueingBridge(false);
    }
  };

  return (
    <div
      className="modal-overlay dineflow-thermal-overlay"
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1300,
        background: 'rgba(2, 6, 23, 0.82)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
      }}
    >
      {/* Scoped @media print CSS so Browser Print renders ONLY the thermal slip at 58mm/80mm width */}
      <style>{`
        @media print {
          body * {
            visibility: hidden !important;
          }
          .dineflow-thermal-print-root,
          .dineflow-thermal-print-root * {
            visibility: visible !important;
          }
          .dineflow-thermal-print-root {
            position: fixed !important;
            left: 0 !important;
            top: 0 !important;
            width: ${paperWidth === PrinterPaperWidth.MM_58 ? '58mm' : '80mm'} !important;
            max-width: ${paperWidth === PrinterPaperWidth.MM_58 ? '58mm' : '80mm'} !important;
            padding: 2mm !important;
            margin: 0 !important;
            box-shadow: none !important;
            border: none !important;
            background: #ffffff !important;
            color: #000000 !important;
          }
        }
      `}</style>

      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%',
          maxWidth: '580px',
          maxHeight: '92vh',
          overflowY: 'auto',
          background: '#0f172a',
          border: '1px solid rgba(148, 163, 184, 0.25)',
          borderRadius: '14px',
          padding: '20px',
          color: '#f8fafc',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.55)',
        }}
      >
        {/* Top Modal Bar */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '12px',
            marginBottom: '14px',
            flexWrap: 'wrap',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800 }}>
                🖨️ Thermal Print Bridge Preview
              </h3>
              {job && (
                <span
                  style={{
                    fontSize: '0.72rem',
                    fontWeight: 800,
                    padding: '2px 8px',
                    borderRadius: '999px',
                    background: `${statusColor}22`,
                    color: statusColor,
                    border: `1px solid ${statusColor}55`,
                  }}
                >
                  {job.status}
                  {job.claimedByAgent ? ` (${job.claimedByAgent})` : ''}
                </span>
              )}
              {reprintBadge && (
                <span
                  style={{
                    fontSize: '0.72rem',
                    fontWeight: 800,
                    padding: '2px 8px',
                    borderRadius: '999px',
                    background: 'rgba(245, 158, 11, 0.16)',
                    color: '#fbbf24',
                    border: '1px solid rgba(245, 158, 11, 0.45)',
                  }}
                >
                  {reprintBadge}
                </span>
              )}
            </div>
            <p style={{ margin: '4px 0 0', fontSize: '0.78rem', color: '#94a3b8' }}>
              {job
                ? `${job.paperWidth === PrinterPaperWidth.MM_58 ? '58mm' : '80mm'} (${cols} cols) · ${job.printerName || 'Browser Print Fallback / Unassigned Profile'}`
                : 'Preparing server-authoritative ESC/POS payload...'}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="btn-secondary"
            style={{ padding: '5px 10px', fontSize: '0.78rem' }}
          >
            ✕ Close
          </button>
        </div>

        {/* Roll Width & View Mode Toolbar */}
        {job && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              marginBottom: '14px',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                onClick={() => setViewMode('STYLED_SLIP')}
                className={viewMode === 'STYLED_SLIP' ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '5px 10px', fontSize: '0.74rem' }}
              >
                🧾 Thermal Slip
              </button>
              <button
                type="button"
                onClick={() => setViewMode('RAW_ESCPOS_LINES')}
                className={viewMode === 'RAW_ESCPOS_LINES' ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '5px 10px', fontSize: '0.74rem' }}
              >
                ⌨ ESC/POS Text ({cols}-col)
              </button>
            </div>

            {onSwitchPaperWidth && (
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={() => void onSwitchPaperWidth(PrinterPaperWidth.MM_58)}
                  className={
                    paperWidth === PrinterPaperWidth.MM_58 ? 'btn-primary' : 'btn-secondary'
                  }
                  style={{ padding: '4px 9px', fontSize: '0.72rem' }}
                >
                  58mm
                </button>
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={() => void onSwitchPaperWidth(PrinterPaperWidth.MM_80)}
                  className={
                    paperWidth === PrinterPaperWidth.MM_80 ? 'btn-primary' : 'btn-secondary'
                  }
                  style={{ padding: '4px 9px', fontSize: '0.72rem' }}
                >
                  80mm
                </button>
              </div>
            )}
          </div>
        )}

        {/* Loading / Error State */}
        {isLoading && (
          <div style={{ padding: '32px 16px', textAlign: 'center', color: '#94a3b8' }}>
            Generating server-authoritative ESC/POS print payload...
          </div>
        )}

        {!isLoading && error && (
          <div
            style={{
              padding: '12px 14px',
              borderRadius: '8px',
              background: 'rgba(239, 68, 68, 0.14)',
              border: '1px solid rgba(239, 68, 68, 0.4)',
              color: '#fca5a5',
              fontSize: '0.84rem',
              marginBottom: '12px',
            }}
          >
            ⚠️ {error}
          </div>
        )}

        {/* Pure React JSX Thermal Receipt / KOT / Z-Report Paper Preview */}
        {!isLoading && job && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'center',
              background: 'rgba(15, 23, 42, 0.8)',
              border: '1px solid rgba(148, 163, 184, 0.2)',
              borderRadius: '10px',
              padding: '16px',
              marginBottom: '16px',
            }}
          >
            {viewMode === 'RAW_ESCPOS_LINES' ? (
              <pre
                className="dineflow-thermal-print-root"
                style={{
                  width: `${slipWidthPx}px`,
                  maxWidth: '100%',
                  background: '#ffffff',
                  color: '#0f172a',
                  padding: '14px 12px',
                  borderRadius: '4px',
                  fontFamily: "'JetBrains Mono', 'Courier New', monospace",
                  fontSize: '11px',
                  lineHeight: 1.38,
                  whiteSpace: 'pre',
                  overflowX: 'auto',
                  margin: 0,
                  boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
                }}
              >
                {job.previewText}
              </pre>
            ) : (
              <div
                className="dineflow-thermal-print-root"
                style={{
                  width: `${slipWidthPx}px`,
                  maxWidth: '100%',
                  background: '#ffffff',
                  color: '#0f172a',
                  padding: '16px 14px',
                  borderRadius: '4px',
                  fontFamily: "'JetBrains Mono', 'Courier New', monospace",
                  fontSize: paperWidth === PrinterPaperWidth.MM_58 ? '11px' : '12px',
                  lineHeight: 1.4,
                  boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
                }}
              >
                {/* Header */}
                <div style={{ textAlign: 'center', borderBottom: '1px dashed #334155', paddingBottom: '8px', marginBottom: '8px' }}>
                  <div style={{ fontWeight: 900, fontSize: '1.08em' }}>
                    {str('outletName') || 'Outlet'}
                  </div>
                  {str('orgName') && str('orgName') !== str('outletName') && (
                    <div style={{ fontSize: '0.86em' }}>{str('orgName')}</div>
                  )}
                  {str('outletAddress') && (
                    <div style={{ fontSize: '0.84em', whiteSpace: 'pre-wrap' }}>
                      {str('outletAddress')}
                    </div>
                  )}
                  {str('gstin') && (
                    <div style={{ fontSize: '0.85em', fontWeight: 700 }}>
                      GSTIN: {str('gstin')}
                    </div>
                  )}
                  {str('fssaiNumber') && (
                    <div style={{ fontSize: '0.82em' }}>FSSAI Lic: {str('fssaiNumber')}</div>
                  )}
                  {headerLines.map((line, i) => (
                    <div key={i} style={{ fontSize: '0.82em' }}>
                      {line}
                    </div>
                  ))}
                </div>

                {/* Document Title */}
                <div style={{ textAlign: 'center', borderBottom: '1px dashed #334155', paddingBottom: '6px', marginBottom: '8px' }}>
                  <div style={{ fontWeight: 900, fontSize: '1.05em', letterSpacing: '0.04em' }}>
                    {job.documentType === PrintDocumentType.GST_RECEIPT
                      ? isRegularGst
                        ? 'TAX INVOICE'
                        : 'BILL OF SUPPLY'
                      : job.documentType === PrintDocumentType.KITCHEN_KOT
                        ? 'KITCHEN ORDER TICKET'
                        : 'END-OF-DAY Z-REPORT'}
                  </div>
                  {job.documentType === PrintDocumentType.GST_RECEIPT && !isRegularGst && (
                    <div style={{ fontSize: '0.8em' }}>
                      {str('gstRegime') === 'COMPOSITION'
                        ? 'Composition Dealer — No GST Charged'
                        : 'Unregistered — No GST Charged'}
                    </div>
                  )}
                  {reprintBadge && (
                    <div style={{ fontWeight: 900, fontSize: '0.9em', marginTop: '3px' }}>
                      ** {reprintBadge} **
                    </div>
                  )}
                </div>

                {/* GST RECEIPT BODY */}
                {job.documentType === PrintDocumentType.GST_RECEIPT && (
                  <>
                    <div style={{ fontSize: '0.88em', marginBottom: '8px', borderBottom: '1px dashed #334155', paddingBottom: '6px' }}>
                      {str('invoiceRef') && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Invoice:</span>
                          <strong>{str('invoiceRef')}</strong>
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>Order:</span>
                        <strong>{str('orderDisplayId')}</strong>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>Table:</span>
                        <strong>{str('tableLabel')}</strong>
                      </div>
                      {str('cashierName') && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Cashier:</span>
                          <span>{str('cashierName')}</span>
                        </div>
                      )}
                    </div>

                    <div style={{ borderBottom: '1px dashed #334155', paddingBottom: '6px', marginBottom: '6px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, marginBottom: '4px' }}>
                        <span>QTY x ITEM</span>
                        <span>AMOUNT</span>
                      </div>
                      {items.map((it, idx) => (
                        <div key={idx} style={{ marginBottom: '4px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                            <span>
                              {it.quantity ?? 1}x {it.name || it.dishName}
                            </span>
                            <strong>{formatPaiseRupees(it.lineTotalPaise ?? 0)}</strong>
                          </div>
                          {Array.isArray(it.modifiers) && it.modifiers.length > 0 && (
                            <div style={{ fontSize: '0.82em', paddingLeft: '10px', color: '#334155' }}>
                              + {it.modifiers.join(', ')}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>

                    <div style={{ fontSize: '0.9em', borderBottom: '1px dashed #334155', paddingBottom: '6px', marginBottom: '6px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>Subtotal</span>
                        <span>{formatPaiseRupees(num('subtotalPaise'))}</span>
                      </div>
                      {num('discountPaise') > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Discount</span>
                          <span>-{formatPaiseRupees(num('discountPaise'))}</span>
                        </div>
                      )}
                      {isRegularGst && (
                        <>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span>Taxable Value</span>
                            <span>{formatPaiseRupees(num('taxablePaise'))}</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span>CGST</span>
                            <span>{formatPaiseRupees(num('cgstPaise'))}</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span>SGST</span>
                            <span>{formatPaiseRupees(num('sgstPaise'))}</span>
                          </div>
                        </>
                      )}
                      {num('tipPaise') > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Tip</span>
                          <span>{formatPaiseRupees(num('tipPaise'))}</span>
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 900, fontSize: '1.1em', borderBottom: '1px dashed #334155', paddingBottom: '6px', marginBottom: '6px' }}>
                      <span>TOTAL</span>
                      <span>{formatPaiseRupees(num('totalPaise'))}</span>
                    </div>

                    {tenders.length > 0 && (
                      <div style={{ fontSize: '0.85em', borderBottom: '1px dashed #334155', paddingBottom: '6px', marginBottom: '6px' }}>
                        <div style={{ fontWeight: 800 }}>Settlement:</div>
                        {tenders.map((t, idx) => (
                          <div key={idx} style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span>
                              {t.method}
                              {t.referenceCode ? ` (${t.referenceCode})` : ''}
                            </span>
                            <span>{formatPaiseRupees(t.amountPaise)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}

                {/* KITCHEN KOT BODY */}
                {job.documentType === PrintDocumentType.KITCHEN_KOT && (
                  <>
                    <div style={{ textAlign: 'center', marginBottom: '8px', borderBottom: '1px dashed #334155', paddingBottom: '6px' }}>
                      <div style={{ fontWeight: 900, fontSize: '1.05em' }}>
                        {str('stationName')}
                        {str('stationCode') ? ` [${str('stationCode')}]` : ''}
                      </div>
                      <div style={{ fontWeight: 900, fontSize: '1.35em', marginTop: '4px' }}>
                        {str('tableLabel')}
                      </div>
                      <div style={{ fontWeight: 800 }}>
                        {str('orderDisplayId')} · {str('orderType')}
                      </div>
                      {str('serverName') && (
                        <div style={{ fontSize: '0.85em' }}>Staff: {str('serverName')}</div>
                      )}
                    </div>

                    <div>
                      {items.map((it, idx) => (
                        <div
                          key={idx}
                          style={{
                            borderBottom: '1px dashed #cbd5e1',
                            padding: '5px 0',
                          }}
                        >
                          <div style={{ fontWeight: 900, fontSize: '1.05em' }}>
                            {it.quantity ?? 1}x {it.courseLabel ? `[${it.courseLabel}] ` : ''}
                            {it.dishName || it.name}
                          </div>
                          {it.dinerLabel && (
                            <div style={{ fontSize: '0.85em', paddingLeft: '10px' }}>
                              Diner: {it.dinerLabel}
                            </div>
                          )}
                          {Array.isArray(it.modifiers) &&
                            it.modifiers.map((m, mIdx) => (
                              <div key={mIdx} style={{ fontSize: '0.86em', paddingLeft: '10px' }}>
                                + {m}
                              </div>
                            ))}
                          {it.notes && (
                            <div style={{ fontSize: '0.86em', fontWeight: 800, paddingLeft: '10px' }}>
                              ! NOTE: {it.notes}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {/* Z-REPORT BODY */}
                {job.documentType === PrintDocumentType.Z_REPORT && (
                  <div style={{ fontSize: '0.88em' }}>
                    <div style={{ borderBottom: '1px dashed #334155', paddingBottom: '6px', marginBottom: '6px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 900 }}>
                        <span>SHIFT #{num('shiftNumber')}</span>
                        <span>{str('status')}</span>
                      </div>
                      {str('openedByName') && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Opened By:</span>
                          <span>{str('openedByName')}</span>
                        </div>
                      )}
                      {str('closedByName') && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Closed By:</span>
                          <span>{str('closedByName')}</span>
                        </div>
                      )}
                    </div>

                    <div style={{ borderBottom: '1px dashed #334155', paddingBottom: '6px', marginBottom: '6px' }}>
                      <div style={{ fontWeight: 800 }}>SALES &amp; GST</div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>Gross Sales</span>
                        <span>{formatPaiseRupees(num('grossSalesPaise'))}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>Discounts</span>
                        <span>-{formatPaiseRupees(num('discountsPaise'))}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>Taxable</span>
                        <span>{formatPaiseRupees(num('taxablePaise'))}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>CGST + SGST</span>
                        <span>
                          {formatPaiseRupees(num('cgstPaise'))} + {formatPaiseRupees(num('sgstPaise'))}
                        </span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 900 }}>
                        <span>Total Collected</span>
                        <span>{formatPaiseRupees(num('grandTotalCollectedPaise'))}</span>
                      </div>
                    </div>

                    {drawerSummaryObj ? (
                      <div>
                        <div style={{ fontWeight: 800 }}>DRAWER RECONCILIATION</div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Expected Cash</span>
                          <strong>
                            {formatPaiseRupees(
                              Number(drawerSummaryObj['expectedCashPaise'] || 0),
                            )}
                          </strong>
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span>Counted Cash</span>
                          <strong>
                            {drawerSummaryObj['countedCashPaise'] != null
                              ? formatPaiseRupees(
                                  Number(drawerSummaryObj['countedCashPaise']),
                                )
                              : 'PENDING'}
                          </strong>
                        </div>
                      </div>
                    ) : null}
                  </div>
                )}

                {/* Footer */}
                <div style={{ textAlign: 'center', marginTop: '10px', paddingTop: '6px', borderTop: '1px dashed #334155', fontSize: '0.84em' }}>
                  {reprintBadge && (
                    <div style={{ fontWeight: 900, marginBottom: '4px' }}>
                      ** {reprintBadge} **
                    </div>
                  )}
                  {footerLines.length > 0 ? (
                    footerLines.map((line, i) => <div key={i}>{line}</div>)
                  ) : (
                    <div>Thank you for dining with us!</div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Footer Action Controls */}
        {job && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '8px',
              flexWrap: 'wrap',
            }}
          >
            <button
              type="button"
              onClick={handleDownloadBin}
              className="btn-secondary"
              style={{ padding: '8px 14px', fontSize: '0.82rem' }}
            >
              ⬇ Download .bin (ESC/POS)
            </button>
            {onQueueForBridge && (
              <button
                type="button"
                disabled={queueingBridge || job.status === PrintJobStatus.QUEUED}
                onClick={() => void handleSendToBridge()}
                className="btn-secondary"
                style={{ padding: '8px 14px', fontSize: '0.82rem' }}
              >
                {queueingBridge
                  ? 'Queueing...'
                  : job.status === PrintJobStatus.QUEUED
                    ? '📡 Queued for Bridge Agent'
                    : '📡 Send to Local Thermal Bridge'}
              </button>
            )}
            <button
              type="button"
              onClick={handleBrowserPrint}
              className="btn-primary"
              style={{ padding: '8px 16px', fontSize: '0.84rem', fontWeight: 800 }}
            >
              🖨️ Print Now (Browser)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
