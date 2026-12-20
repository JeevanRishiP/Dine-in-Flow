export type AlertWindow = 'TODAY' | 'SHIFT' | 'WEEK';
export type AlertStatusFilter = 'OPEN' | 'ACKNOWLEDGED' | 'ALL';

export type OperationalAlertTypeValue =
  | 'UNSTARTED_KOT'
  | 'PREP_SLA_BREACH'
  | 'POST_FIRE_VOID'
  | 'VOID_SPIKE'
  | 'PROLONGED_OCCUPANCY'
  | 'UNCLOSED_BILL';

export type OperationalAlertSeverityValue = 'WARNING' | 'CRITICAL';
export type OperationalAlertStatusValue = 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';

export interface OutletAlertThresholds {
  outletId: string;
  unstartedKotMinutes: number;
  prepSlaBreachMultiplierBps: number;
  postFireVoidSpikeCount: number;
  postFireVoidValueSpikePaise: number;
  prolongedOccupancyMinutes: number;
  unclosedBillMinutes: number;
  updatedAt?: string | null;
  updatedByStaffId?: string | null;
}

export interface RedFlagAlertItem {
  alertKey: string;
  alertType: OperationalAlertTypeValue;
  severity: OperationalAlertSeverityValue;
  status: OperationalAlertStatusValue;
  title: string;
  summary: string;
  occurredAt: string;
  elapsedMinutes: number | null;
  valuePaise: number | null;
  tableId: string | null;
  tableNumber: string | null;
  orderId: string | null;
  orderDisplayId: string | null;
  itemId: string | null;
  dishName: string | null;
  stationId: string | null;
  stationName: string | null;
  stationColor: string | null;
  actorStaffId: string | null;
  actorStaffName: string | null;
  voidReason: string | null;
  acknowledgedByStaffId: string | null;
  acknowledgedByName: string | null;
  acknowledgementNotes: string | null;
  acknowledgedAt: string | null;
  metadata?: Record<string, unknown>;
}

export interface StationSlaMetric {
  stationId: string | null;
  stationName: string;
  stationColor: string;
  completedCount: number;
  avgPrepMinutes: number | null;
  slaCompliancePct: number | null;
}

export interface RedFlagSummaryMetrics {
  openCriticalCount: number;
  openWarningCount: number;
  totalVoidCount: number;
  totalVoidValuePaise: number;
  postFireVoidCount: number;
  postFireVoidValuePaise: number;
  completedDishCount: number;
  overallSlaCompliancePct: number | null;
  stationMetrics: StationSlaMetric[];
}

export interface RedFlagFeedResponse {
  outletId: string;
  window: AlertWindow;
  windowStart: string;
  evaluatedAt: string;
  thresholds: OutletAlertThresholds;
  summary: RedFlagSummaryMetrics;
  alerts: RedFlagAlertItem[];
}

const STATUS_WEIGHT: Record<OperationalAlertStatusValue, number> = {
  OPEN: 0,
  ACKNOWLEDGED: 1,
  RESOLVED: 2,
};

const SEVERITY_WEIGHT: Record<OperationalAlertSeverityValue, number> = {
  CRITICAL: 0,
  WARNING: 1,
};

/**
 * Formats integer paise to clean ₹ INR display (zero float arithmetic).
 */
export function formatCurrencyPaise(paise: number | null | undefined): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) {
    return '—';
  }
  const intPaise = Math.trunc(paise);
  const abs = Math.abs(intPaise);
  const rupees = Math.trunc(abs / 100);
  const remainder = abs % 100;
  const formattedRupees = rupees.toLocaleString('en-IN');
  const sign = intPaise < 0 ? '-' : '';
  if (remainder === 0) {
    return `${sign}₹${formattedRupees}`;
  }
  return `${sign}₹${formattedRupees}.${String(remainder).padStart(2, '0')}`;
}

/**
 * Sorts alerts with OPEN before ACKNOWLEDGED before RESOLVED, and CRITICAL before WARNING.
 */
export function sortRedFlagAlerts(alerts: RedFlagAlertItem[]): RedFlagAlertItem[] {
  return [...alerts].sort((a, b) => {
    const sw = STATUS_WEIGHT[a.status] - STATUS_WEIGHT[b.status];
    if (sw !== 0) return sw;
    const sevW = SEVERITY_WEIGHT[a.severity] - SEVERITY_WEIGHT[b.severity];
    if (sevW !== 0) return sevW;
    return b.occurredAt.localeCompare(a.occurredAt);
  });
}

/**
 * Filters alerts by status tab (`OPEN`, `ACKNOWLEDGED`, or `ALL`).
 */
export function filterRedFlagAlerts(
  alerts: RedFlagAlertItem[],
  filter: AlertStatusFilter,
): RedFlagAlertItem[] {
  const sorted = sortRedFlagAlerts(alerts);
  if (filter === 'OPEN') {
    return sorted.filter((a) => a.status === 'OPEN');
  }
  if (filter === 'ACKNOWLEDGED') {
    return sorted.filter((a) => a.status === 'ACKNOWLEDGED');
  }
  return sorted;
}

export function formatSlaCompliance(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) {
    return '—';
  }
  return `${Math.round(pct)}%`;
}

export function formatPrepDuration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) {
    return '—';
  }
  return `${minutes}m`;
}

export function formatAlertCategoryLabel(alertType: OperationalAlertTypeValue): string {
  switch (alertType) {
    case 'UNSTARTED_KOT':
      return 'Unstarted KOT';
    case 'PREP_SLA_BREACH':
      return 'Prep SLA Breach';
    case 'POST_FIRE_VOID':
      return 'Post-Fire Void';
    case 'VOID_SPIKE':
      return 'Void Spike';
    case 'PROLONGED_OCCUPANCY':
      return 'Prolonged Occupancy';
    case 'UNCLOSED_BILL':
      return 'Unclosed Bill';
    default:
      return alertType;
  }
}

export function buildRedFlagEmptyMessage(filter: AlertStatusFilter): string {
  if (filter === 'OPEN') {
    return 'All clear — no active red-flag alerts';
  }
  if (filter === 'ACKNOWLEDGED') {
    return 'No acknowledged red-flag alerts in this window';
  }
  return 'All clear — no active red-flag alerts';
}
