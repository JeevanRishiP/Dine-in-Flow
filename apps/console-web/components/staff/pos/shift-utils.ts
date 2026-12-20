/**
 * Pure Cashier Shift Float & Z-Report Helper Utilities (Phase 5)
 * SSR-safe, zero side effects; all monetary calculations in exact integer paise.
 */

export interface ZReportSnapshotUi {
  windowStartIso: string;
  windowEndIso: string;
  orderCount: number;
  paidOrderCount: number;
  postpaidOpenOrderCount: number;
  cancelledOrderCount: number;
  grossSalesPaise: number;
  discountsPaise: number;
  netSalesPaise: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalTaxPaise: number;
  grandTotalCollectedPaise: number;
  voidCount: number;
  voidValuePaise: number;
  postFireVoidCount: number;
  postFireVoidValuePaise: number;
  tenderBreakdown: {
    cashPaise: number;
    counterUpiPaise: number;
    cardPaise: number;
    onlineGatewayPaise: number;
    totalCollectedPaise: number;
  };
  drawerSummary: {
    openingFloatPaise: number;
    cashSalesPaise: number;
    floatTopUpPaise: number;
    safeDropPaise: number;
    pettyCashOutPaise: number;
    expectedCashPaise: number;
    countedCashPaise: number | null;
    variancePaise: number | null;
  };
  taxBreakdownByRegime: {
    gstRegime: string;
    gstMode: string;
    gstin: string | null;
  };
}

export interface IndianDenominationSpec {
  key: string;
  label: string;
  unitPaise: number;
}

export const INDIAN_DENOMINATIONS: readonly IndianDenominationSpec[] = [
  { key: '500', label: '₹500', unitPaise: 50000 },
  { key: '200', label: '₹200', unitPaise: 20000 },
  { key: '100', label: '₹100', unitPaise: 10000 },
  { key: '50', label: '₹50', unitPaise: 5000 },
  { key: '20', label: '₹20', unitPaise: 2000 },
  { key: '10', label: '₹10', unitPaise: 1000 },
  { key: '5', label: '₹5', unitPaise: 500 },
  { key: '2', label: '₹2', unitPaise: 200 },
  { key: '1', label: '₹1', unitPaise: 100 },
];

const DENOM_PAISE_MAP = new Map(INDIAN_DENOMINATIONS.map((d) => [d.key, d.unitPaise]));

export function computeDenominationTotalPaise(counts: Record<string, number>): number {
  let totalPaise = 0;
  for (const [key, rawCount] of Object.entries(counts || {})) {
    const unitPaise = DENOM_PAISE_MAP.get(key);
    if (!unitPaise) continue;
    if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || rawCount <= 0) continue;
    const safeCount = Math.floor(rawCount);
    totalPaise += unitPaise * safeCount;
  }
  return totalPaise;
}

export function formatPaiseExact(paise: number): string {
  const safe = Math.round(paise);
  const abs = Math.abs(safe);
  const rupees = (abs / 100).toLocaleString('en-IN', {
    minimumFractionDigits: abs % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return safe < 0 ? `-₹${rupees}` : `₹${rupees}`;
}

export interface VariancePresentation {
  kind: 'PENDING' | 'BALANCED' | 'OVER' | 'SHORT';
  label: string;
  color: string;
  badgeBg: string;
  borderColor: string;
}

export function formatShiftVariance(
  variancePaise: number | null | undefined,
): VariancePresentation {
  if (variancePaise === null || variancePaise === undefined || !Number.isFinite(variancePaise)) {
    return {
      kind: 'PENDING',
      label: 'Pending Count',
      color: '#94a3b8',
      badgeBg: 'rgba(148, 163, 184, 0.14)',
      borderColor: 'rgba(148, 163, 184, 0.35)',
    };
  }
  const intVar = Math.round(variancePaise);
  if (intVar === 0) {
    return {
      kind: 'BALANCED',
      label: 'Balanced (₹0)',
      color: '#10b981',
      badgeBg: 'rgba(16, 185, 129, 0.14)',
      borderColor: 'rgba(16, 185, 129, 0.4)',
    };
  }
  if (intVar > 0) {
    return {
      kind: 'OVER',
      label: `Over +${formatPaiseExact(intVar)}`,
      color: '#38bdf8',
      badgeBg: 'rgba(56, 189, 248, 0.14)',
      borderColor: 'rgba(56, 189, 248, 0.4)',
    };
  }
  return {
    kind: 'SHORT',
    label: `Short ${formatPaiseExact(intVar)}`,
    color: '#f87171',
    badgeBg: 'rgba(239, 68, 68, 0.15)',
    borderColor: 'rgba(239, 68, 68, 0.45)',
  };
}

/**
 * Neutralizes spreadsheet formula injection prefixes (=, +, -, @, tab, CR)
 * and quotes per RFC-4180 when cells contain commas, quotes, or newlines.
 */
export function sanitizeCsvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const formulaSafe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(formulaSafe)) {
    return `"${formulaSafe.replace(/"/g, '""')}"`;
  }
  return formulaSafe;
}

export function buildZReportCsv(params: {
  title: string;
  zReport: ZReportSnapshotUi;
  outletName?: string | null;
  shiftNumber?: number | null;
}): string {
  const z = params.zReport;
  const rows: Array<[string, string | number]> = [
    ['Report', params.title],
    ['Outlet', params.outletName || '—'],
    ['Shift Number', params.shiftNumber ?? 'ALL'],
    ['Window Start (ISO)', z.windowStartIso],
    ['Window End (ISO)', z.windowEndIso],
    ['GST Regime', `${z.taxBreakdownByRegime.gstRegime} (${z.taxBreakdownByRegime.gstMode})`],
    ['GSTIN', z.taxBreakdownByRegime.gstin || '—'],
    ['Orders Count', z.orderCount],
    ['Paid Orders Count', z.paidOrderCount],
    ['Postpaid Open Orders', z.postpaidOpenOrderCount],
    ['Cancelled Orders', z.cancelledOrderCount],
    ['Gross Sales (paise)', z.grossSalesPaise],
    ['Discounts (paise)', z.discountsPaise],
    ['Net Sales (paise)', z.netSalesPaise],
    ['Taxable Value (paise)', z.taxablePaise],
    ['CGST (paise)', z.cgstPaise],
    ['SGST (paise)', z.sgstPaise],
    ['Total Tax (paise)', z.totalTaxPaise],
    ['Total Collected (paise)', z.grandTotalCollectedPaise],
    ['Void Count', z.voidCount],
    ['Void Value (paise)', z.voidValuePaise],
    ['Post-Fire Void Count', z.postFireVoidCount],
    ['Post-Fire Void Value (paise)', z.postFireVoidValuePaise],
    ['Tender - Cash (paise)', z.tenderBreakdown.cashPaise],
    ['Tender - Counter UPI (paise)', z.tenderBreakdown.counterUpiPaise],
    ['Tender - Card (paise)', z.tenderBreakdown.cardPaise],
    ['Tender - Online Gateway (paise)', z.tenderBreakdown.onlineGatewayPaise],
    ['Drawer Opening Float (paise)', z.drawerSummary.openingFloatPaise],
    ['Drawer Float Top-Up (paise)', z.drawerSummary.floatTopUpPaise],
    ['Drawer Safe Drop (paise)', z.drawerSummary.safeDropPaise],
    ['Drawer Petty Cash Out (paise)', z.drawerSummary.pettyCashOutPaise],
    ['Drawer Expected Cash (paise)', z.drawerSummary.expectedCashPaise],
    [
      'Drawer Counted Cash (paise)',
      z.drawerSummary.countedCashPaise !== null ? z.drawerSummary.countedCashPaise : 'PENDING',
    ],
    [
      'Drawer Variance (paise)',
      z.drawerSummary.variancePaise !== null ? z.drawerSummary.variancePaise : 'PENDING',
    ],
  ];

  return [
    ['Metric', 'Value'],
    ...rows,
  ]
    .map((cols) => cols.map((c) => sanitizeCsvCell(c)).join(','))
    .join('\n');
}
