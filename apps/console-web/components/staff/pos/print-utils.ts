import { PrinterPaperWidth, PrintDocumentType, PrintJobStatus } from '@dineflow/contracts';

export interface PrintJobUi {
  id: string;
  orgId: string;
  outletId: string;
  printerProfileId: string | null;
  printerName: string | null;
  documentType: PrintDocumentType;
  paperWidth: PrinterPaperWidth;
  referenceType: string;
  referenceId: string;
  reprintNumber: number;
  status: PrintJobStatus;
  escposBase64: string;
  previewText: string;
  structuredPayload: Record<string, unknown>;
  requestedByStaffId: string | null;
  claimedByAgent: string | null;
  claimedAt: string | null;
  printedAt: string | null;
  failedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PrinterProfileUi {
  id: string;
  orgId: string;
  outletId: string;
  stationId: string | null;
  stationName: string | null;
  name: string;
  role: 'RECEIPT_CASHIER' | 'KITCHEN_STATION' | 'EXPO_ALL';
  paperWidth: PrinterPaperWidth;
  deliveryMode: 'BROWSER_FALLBACK' | 'LOCAL_BRIDGE_AGENT' | 'ESCPOS_DOWNLOAD';
  agentIdentifier: string | null;
  copies: number;
  openCashDrawerOnCash: boolean;
  cutPaper: boolean;
  headerLines: string[];
  footerLines: string[];
  isDefault: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export function getPaperPixelWidth(paperWidth: PrinterPaperWidth | string): number {
  return paperWidth === PrinterPaperWidth.MM_58 ? 268 : 352;
}

export function getPaperColumns(paperWidth: PrinterPaperWidth | string): 32 | 48 {
  return paperWidth === PrinterPaperWidth.MM_58 ? 32 : 48;
}

export function formatReprintBadge(reprintNumber: number): string | null {
  if (!Number.isFinite(reprintNumber) || reprintNumber <= 0) return null;
  return `DUPLICATE COPY #${Math.floor(reprintNumber)}`;
}

/** Integer-only INR formatting for browser thermal JSX previews (`12345` -> `"₹123.45"`). */
export function formatPaiseRupees(paise: number): string {
  const safe = Number.isFinite(paise) ? Math.round(paise) : 0;
  const sign = safe < 0 ? '-' : '';
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const rem = abs % 100;
  return `${sign}₹${whole.toLocaleString('en-IN')}.${String(rem).padStart(2, '0')}`;
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  if (typeof globalThis.atob === 'function') {
    const bin = globalThis.atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return Uint8Array.from(Buffer.from(base64, 'base64'));
  }
  throw new Error('Base64 decoder unavailable in runtime.');
}

export function buildEscPosDownloadFilename(job: {
  documentType: string;
  referenceId: string;
  reprintNumber: number;
  structuredPayload?: Record<string, unknown>;
}): string {
  const shortRef = String(job.referenceId || 'doc').slice(0, 8).toLowerCase();
  const displaySlugRaw =
    typeof job.structuredPayload?.['orderDisplayId'] === 'string'
      ? job.structuredPayload['orderDisplayId']
      : typeof job.structuredPayload?.['shiftNumber'] === 'number'
        ? `shift-${job.structuredPayload['shiftNumber']}`
        : shortRef;
  const safeSlug = displaySlugRaw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || shortRef;
  const prefix =
    job.documentType === PrintDocumentType.KITCHEN_KOT
      ? 'kot'
      : job.documentType === PrintDocumentType.Z_REPORT
        ? 'z-report'
        : 'gst-receipt';
  const copySuffix = job.reprintNumber > 0 ? `-copy-${job.reprintNumber}` : '';
  return `${prefix}-${safeSlug}${copySuffix}.bin`;
}

export function triggerEscPosBinDownload(filename: string, escposBase64: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const bytes = decodeBase64ToBytes(escposBase64);
  const copyBuffer = new Uint8Array(bytes.byteLength);
  copyBuffer.set(bytes);
  const blob = new Blob([copyBuffer.buffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
