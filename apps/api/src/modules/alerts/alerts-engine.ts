import {
  OperationalAlertSeverity,
  OperationalAlertStatus,
  OperationalAlertType,
} from '@dineflow/contracts';

export type AlertWindow = 'TODAY' | 'SHIFT' | 'WEEK';

export interface OutletAlertThresholds {
  outletId: string;
  unstartedKotMinutes: number;
  prepSlaBreachMultiplierBps: number; // 10000 = 1.00x item prep_time_minutes
  postFireVoidSpikeCount: number;
  postFireVoidValueSpikePaise: number;
  prolongedOccupancyMinutes: number;
  unclosedBillMinutes: number;
  updatedAt?: string | null;
  updatedByStaffId?: string | null;
}

export interface KitchenStationRef {
  id: string;
  name: string;
  colorHex: string;
}

export interface ActiveKotCandidate {
  itemId: string;
  orderId: string;
  orderDisplayId: string;
  tableId: string | null;
  tableNumber: string;
  dishName: string;
  quantity: number;
  itemStatus: string;
  prepTimeMinutes: number;
  firedAt: string | null;
  startedAt: string | null;
  createdAt: string;
  stationId: string | null;
  stationName: string | null;
  stationColor: string | null;
  claimedByStaffId: string | null;
  actorStaffName: string | null;
}

export interface VoidedItemCandidate {
  itemId: string;
  orderId: string;
  orderDisplayId: string;
  paymentStatus: string | null;
  tableId: string | null;
  tableNumber: string;
  dishName: string;
  quantity: number;
  lineTotalPaise: number;
  voidReason: string | null;
  isPostFireVoid: boolean;
  voidedAt: string;
  voidedByStaffId: string | null;
  actorStaffName: string | null;
  stationId: string | null;
  stationName: string | null;
  stationColor: string | null;
  localDateKey: string;
}

export interface CompletedPrepSample {
  itemId: string;
  prepTimeMinutes: number;
  firedAt: string | null;
  startedAt: string | null;
  readyAt: string | null;
  servedAt: string | null;
  createdAt: string;
  stationId: string | null;
  stationName: string | null;
  stationColor: string | null;
}

export interface TableOccupancyCandidate {
  tableId: string;
  tableNumber: string;
  floorState: string;
  stateChangedAt: string;
  activeSessionId: string | null;
  openedAt: string | null;
}

export interface AlertAcknowledgementRecord {
  alertKey: string;
  status: 'ACKNOWLEDGED' | 'RESOLVED';
  actorStaffId: string;
  actorStaffName: string | null;
  notes: string | null;
  updatedAt: string;
}

export interface RedFlagAlertItem {
  alertKey: string;
  alertType: OperationalAlertType;
  severity: OperationalAlertSeverity;
  status: OperationalAlertStatus;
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
  metadata: Record<string, unknown>;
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

export interface RedFlagFeedInput {
  nowMs: number;
  thresholds: OutletAlertThresholds;
  activeKots: ActiveKotCandidate[];
  voidedItems: VoidedItemCandidate[];
  completedSamples: CompletedPrepSample[];
  stations: KitchenStationRef[];
  occupiedTables: TableOccupancyCandidate[];
  acknowledgements: AlertAcknowledgementRecord[];
  includeResolved?: boolean;
}

const MS_PER_MINUTE = 60_000;
const BPS_BASE = 10_000;

function toValidMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure classification & shift SLA evaluation engine (ARCH §22, zero float money).
 */
export function evaluateOperationalRedFlags(input: RedFlagFeedInput): {
  alerts: RedFlagAlertItem[];
  summary: RedFlagSummaryMetrics;
} {
  const { nowMs, thresholds } = input;
  const rawAlerts: RedFlagAlertItem[] = [];

  // 1. Kitchen UNSTARTED_KOT and PREP_SLA_BREACH evaluation
  for (const kot of input.activeKots) {
    if (kot.itemStatus === 'PENDING' || kot.itemStatus === 'CONFIRMED') {
      const refIso = kot.firedAt || kot.createdAt;
      const refMs = toValidMs(refIso);
      if (refMs !== null) {
        const elapsedMs = Math.max(0, nowMs - refMs);
        const thresholdMs = thresholds.unstartedKotMinutes * MS_PER_MINUTE;
        if (elapsedMs >= thresholdMs) {
          const elapsedMinutes = Math.floor(elapsedMs / MS_PER_MINUTE);
          const severity =
            elapsedMs >= thresholdMs * 2
              ? OperationalAlertSeverity.CRITICAL
              : OperationalAlertSeverity.WARNING;
          rawAlerts.push({
            alertKey: `UNSTARTED_KOT:${kot.itemId}`,
            alertType: OperationalAlertType.UNSTARTED_KOT,
            severity,
            status: OperationalAlertStatus.OPEN,
            title: `Unstarted KOT · ${kot.quantity}× ${kot.dishName}`,
            summary: `Table ${kot.tableNumber} (${kot.orderDisplayId}) waiting ${elapsedMinutes}m in queue (limit ${thresholds.unstartedKotMinutes}m).`,
            occurredAt: refIso,
            elapsedMinutes,
            valuePaise: null,
            tableId: kot.tableId,
            tableNumber: kot.tableNumber,
            orderId: kot.orderId,
            orderDisplayId: kot.orderDisplayId,
            itemId: kot.itemId,
            dishName: kot.dishName,
            stationId: kot.stationId,
            stationName: kot.stationName,
            stationColor: kot.stationColor,
            actorStaffId: null,
            actorStaffName: null,
            voidReason: null,
            acknowledgedByStaffId: null,
            acknowledgedByName: null,
            acknowledgementNotes: null,
            acknowledgedAt: null,
            metadata: {
              thresholdMinutes: thresholds.unstartedKotMinutes,
              quantity: kot.quantity,
            },
          });
        }
      }
    } else if (kot.itemStatus === 'PREPARING') {
      const refIso = kot.startedAt || kot.firedAt || kot.createdAt;
      const refMs = toValidMs(refIso);
      if (refMs !== null) {
        const elapsedMs = Math.max(0, nowMs - refMs);
        const basePrepMinutes = Math.max(1, kot.prepTimeMinutes || 10);
        // Exact integer cross-multiplication against basis points (no float rounding drift):
        // breached when elapsedMs > basePrepMinutes * 60_000 * (bps / 10_000)
        const slaScaled = basePrepMinutes * MS_PER_MINUTE * thresholds.prepSlaBreachMultiplierBps;
        if (elapsedMs * BPS_BASE > slaScaled) {
          const elapsedMinutes = Math.floor(elapsedMs / MS_PER_MINUTE);
          const slaMinutes = Math.round((basePrepMinutes * thresholds.prepSlaBreachMultiplierBps) / BPS_BASE);
          // CRITICAL at >= 1.5x SLA
          const severity =
            elapsedMs * BPS_BASE * 2 >= slaScaled * 3
              ? OperationalAlertSeverity.CRITICAL
              : OperationalAlertSeverity.WARNING;
          rawAlerts.push({
            alertKey: `PREP_SLA_BREACH:${kot.itemId}`,
            alertType: OperationalAlertType.PREP_SLA_BREACH,
            severity,
            status: OperationalAlertStatus.OPEN,
            title: `Prep SLA Breach · ${kot.quantity}× ${kot.dishName}`,
            summary: `Table ${kot.tableNumber} (${kot.orderDisplayId}) cooking for ${elapsedMinutes}m (SLA ${slaMinutes}m).`,
            occurredAt: refIso,
            elapsedMinutes,
            valuePaise: null,
            tableId: kot.tableId,
            tableNumber: kot.tableNumber,
            orderId: kot.orderId,
            orderDisplayId: kot.orderDisplayId,
            itemId: kot.itemId,
            dishName: kot.dishName,
            stationId: kot.stationId,
            stationName: kot.stationName,
            stationColor: kot.stationColor,
            actorStaffId: kot.claimedByStaffId,
            actorStaffName: kot.actorStaffName,
            voidReason: null,
            acknowledgedByStaffId: null,
            acknowledgedByName: null,
            acknowledgementNotes: null,
            acknowledgedAt: null,
            metadata: {
              basePrepMinutes,
              slaMultiplierBps: thresholds.prepSlaBreachMultiplierBps,
              slaMinutes,
            },
          });
        }
      }
    }
  }

  // 2. Post-Fire Voids & Void Spikes (strict integer paise summation)
  let totalVoidCount = 0;
  let totalVoidValuePaise = 0;
  let postFireVoidCount = 0;
  let postFireVoidValuePaise = 0;

  const staffSpikeBuckets = new Map<
    string,
    {
      staffId: string;
      staffName: string | null;
      dateKey: string;
      count: number;
      valuePaise: number;
      latestVoidedAt: string;
    }
  >();

  let latestOutletVoidAt = '';
  let latestDateKey = '';

  for (const v of input.voidedItems) {
    const itemValuePaise = Number.isFinite(v.lineTotalPaise) ? Math.trunc(v.lineTotalPaise) : 0;
    totalVoidCount += 1;
    totalVoidValuePaise += itemValuePaise;

    if (!v.isPostFireVoid) {
      continue;
    }

    postFireVoidCount += 1;
    postFireVoidValuePaise += itemValuePaise;
    if (!latestOutletVoidAt || v.voidedAt > latestOutletVoidAt) {
      latestOutletVoidAt = v.voidedAt;
      latestDateKey = v.localDateKey;
    }

    const isHighValueOrPaid =
      v.paymentStatus === 'PAID' ||
      (thresholds.postFireVoidValueSpikePaise > 0 &&
        itemValuePaise >= thresholds.postFireVoidValueSpikePaise);

    rawAlerts.push({
      alertKey: `POST_FIRE_VOID:${v.itemId}`,
      alertType: OperationalAlertType.POST_FIRE_VOID,
      severity: isHighValueOrPaid
        ? OperationalAlertSeverity.CRITICAL
        : OperationalAlertSeverity.WARNING,
      status: OperationalAlertStatus.OPEN,
      title: `Post-Fire Void · ${v.quantity}× ${v.dishName}`,
      summary: `Table ${v.tableNumber} (${v.orderDisplayId}) voided after kitchen fire by ${v.actorStaffName || 'Staff'} (${v.voidReason || 'No reason'}).`,
      occurredAt: v.voidedAt,
      elapsedMinutes: null,
      valuePaise: itemValuePaise,
      tableId: v.tableId,
      tableNumber: v.tableNumber,
      orderId: v.orderId,
      orderDisplayId: v.orderDisplayId,
      itemId: v.itemId,
      dishName: v.dishName,
      stationId: v.stationId,
      stationName: v.stationName,
      stationColor: v.stationColor,
      actorStaffId: v.voidedByStaffId,
      actorStaffName: v.actorStaffName,
      voidReason: v.voidReason,
      acknowledgedByStaffId: null,
      acknowledgedByName: null,
      acknowledgementNotes: null,
      acknowledgedAt: null,
      metadata: {
        paymentStatus: v.paymentStatus,
        quantity: v.quantity,
      },
    });

    if (v.voidedByStaffId) {
      const bucketKey = `${v.voidedByStaffId}:${v.localDateKey}`;
      const existing = staffSpikeBuckets.get(bucketKey);
      if (!existing) {
        staffSpikeBuckets.set(bucketKey, {
          staffId: v.voidedByStaffId,
          staffName: v.actorStaffName,
          dateKey: v.localDateKey,
          count: 1,
          valuePaise: itemValuePaise,
          latestVoidedAt: v.voidedAt,
        });
      } else {
        existing.count += 1;
        existing.valuePaise += itemValuePaise;
        if (v.voidedAt > existing.latestVoidedAt) {
          existing.latestVoidedAt = v.voidedAt;
        }
      }
    }
  }

  let emittedActorSpike = false;
  for (const bucket of staffSpikeBuckets.values()) {
    const countBreached = bucket.count >= thresholds.postFireVoidSpikeCount;
    const valueBreached =
      thresholds.postFireVoidValueSpikePaise > 0 &&
      bucket.valuePaise >= thresholds.postFireVoidValueSpikePaise;

    if (countBreached || valueBreached) {
      emittedActorSpike = true;
      rawAlerts.push({
        alertKey: `VOID_SPIKE:${bucket.staffId}:${bucket.dateKey}`,
        alertType: OperationalAlertType.VOID_SPIKE,
        severity: OperationalAlertSeverity.CRITICAL,
        status: OperationalAlertStatus.OPEN,
        title: `Staff Post-Fire Void Spike · ${bucket.staffName || 'Staff'}`,
        summary: `${bucket.staffName || 'Staff'} recorded ${bucket.count} post-fire void${bucket.count === 1 ? '' : 's'} totaling ₹${Math.round(bucket.valuePaise / 100)}.`,
        occurredAt: bucket.latestVoidedAt,
        elapsedMinutes: null,
        valuePaise: bucket.valuePaise,
        tableId: null,
        tableNumber: null,
        orderId: null,
        orderDisplayId: null,
        itemId: null,
        dishName: null,
        stationId: null,
        stationName: null,
        stationColor: null,
        actorStaffId: bucket.staffId,
        actorStaffName: bucket.staffName,
        voidReason: null,
        acknowledgedByStaffId: null,
        acknowledgedByName: null,
        acknowledgementNotes: null,
        acknowledgedAt: null,
        metadata: {
          voidCount: bucket.count,
          spikeThresholdCount: thresholds.postFireVoidSpikeCount,
          spikeThresholdPaise: thresholds.postFireVoidValueSpikePaise,
          dateKey: bucket.dateKey,
        },
      });
    }
  }

  // Outlet-level aggregate spike if aggregate threshold breached across multiple/unassigned actors
  const outletCountBreached = postFireVoidCount >= thresholds.postFireVoidSpikeCount;
  const outletValueBreached =
    thresholds.postFireVoidValueSpikePaise > 0 &&
    postFireVoidValuePaise >= thresholds.postFireVoidValueSpikePaise;
  if (
    postFireVoidCount > 0 &&
    !emittedActorSpike &&
    (outletCountBreached || outletValueBreached)
  ) {
    const dateKey = latestDateKey || new Date(nowMs).toISOString().slice(0, 10);
    rawAlerts.push({
      alertKey: `VOID_SPIKE:OUTLET:${dateKey}`,
      alertType: OperationalAlertType.VOID_SPIKE,
      severity: OperationalAlertSeverity.CRITICAL,
      status: OperationalAlertStatus.OPEN,
      title: 'Outlet Post-Fire Void Spike',
      summary: `${postFireVoidCount} post-fire void${postFireVoidCount === 1 ? '' : 's'} recorded in window totaling ₹${Math.round(postFireVoidValuePaise / 100)}.`,
      occurredAt: latestOutletVoidAt || new Date(nowMs).toISOString(),
      elapsedMinutes: null,
      valuePaise: postFireVoidValuePaise,
      tableId: null,
      tableNumber: null,
      orderId: null,
      orderDisplayId: null,
      itemId: null,
      dishName: null,
      stationId: null,
      stationName: null,
      stationColor: null,
      actorStaffId: null,
      actorStaffName: null,
      voidReason: null,
      acknowledgedByStaffId: null,
      acknowledgedByName: null,
      acknowledgementNotes: null,
      acknowledgedAt: null,
      metadata: {
        voidCount: postFireVoidCount,
        spikeThresholdCount: thresholds.postFireVoidSpikeCount,
        spikeThresholdPaise: thresholds.postFireVoidValueSpikePaise,
        dateKey,
      },
    });
  }

  // 3. Prolonged Occupancy & Unclosed Bills
  for (const tbl of input.occupiedTables) {
    if (tbl.floorState === 'BILL_REQUESTED') {
      const refIso = tbl.stateChangedAt;
      const refMs = toValidMs(refIso);
      if (refMs !== null) {
        const elapsedMs = Math.max(0, nowMs - refMs);
        if (elapsedMs > thresholds.unclosedBillMinutes * MS_PER_MINUTE) {
          const elapsedMinutes = Math.floor(elapsedMs / MS_PER_MINUTE);
          const sessionKey = tbl.activeSessionId || 'NO_SESSION';
          rawAlerts.push({
            alertKey: `UNCLOSED_BILL:${tbl.tableId}:${sessionKey}`,
            alertType: OperationalAlertType.UNCLOSED_BILL,
            severity: OperationalAlertSeverity.CRITICAL,
            status: OperationalAlertStatus.OPEN,
            title: `Unclosed Bill · Table ${tbl.tableNumber}`,
            summary: `Table ${tbl.tableNumber} requested bill ${elapsedMinutes}m ago without settlement (limit ${thresholds.unclosedBillMinutes}m).`,
            occurredAt: refIso,
            elapsedMinutes,
            valuePaise: null,
            tableId: tbl.tableId,
            tableNumber: tbl.tableNumber,
            orderId: null,
            orderDisplayId: null,
            itemId: null,
            dishName: null,
            stationId: null,
            stationName: null,
            stationColor: null,
            actorStaffId: null,
            actorStaffName: null,
            voidReason: null,
            acknowledgedByStaffId: null,
            acknowledgedByName: null,
            acknowledgementNotes: null,
            acknowledgedAt: null,
            metadata: {
              activeSessionId: tbl.activeSessionId,
              thresholdMinutes: thresholds.unclosedBillMinutes,
            },
          });
        }
      }
    } else if (tbl.floorState === 'OCCUPIED') {
      const refIso = tbl.openedAt || tbl.stateChangedAt;
      const refMs = toValidMs(refIso);
      if (refMs !== null) {
        const elapsedMs = Math.max(0, nowMs - refMs);
        const limitMs = thresholds.prolongedOccupancyMinutes * MS_PER_MINUTE;
        if (elapsedMs > limitMs) {
          const elapsedMinutes = Math.floor(elapsedMs / MS_PER_MINUTE);
          const severity =
            elapsedMs * 2 >= limitMs * 3
              ? OperationalAlertSeverity.CRITICAL
              : OperationalAlertSeverity.WARNING;
          const sessionKey = tbl.activeSessionId || 'NO_SESSION';
          rawAlerts.push({
            alertKey: `PROLONGED_OCCUPANCY:${tbl.tableId}:${sessionKey}`,
            alertType: OperationalAlertType.PROLONGED_OCCUPANCY,
            severity,
            status: OperationalAlertStatus.OPEN,
            title: `Prolonged Occupancy · Table ${tbl.tableNumber}`,
            summary: `Table ${tbl.tableNumber} occupied for ${elapsedMinutes}m (attention SLA ${thresholds.prolongedOccupancyMinutes}m).`,
            occurredAt: refIso,
            elapsedMinutes,
            valuePaise: null,
            tableId: tbl.tableId,
            tableNumber: tbl.tableNumber,
            orderId: null,
            orderDisplayId: null,
            itemId: null,
            dishName: null,
            stationId: null,
            stationName: null,
            stationColor: null,
            actorStaffId: null,
            actorStaffName: null,
            voidReason: null,
            acknowledgedByStaffId: null,
            acknowledgedByName: null,
            acknowledgementNotes: null,
            acknowledgedAt: null,
            metadata: {
              activeSessionId: tbl.activeSessionId,
              thresholdMinutes: thresholds.prolongedOccupancyMinutes,
            },
          });
        }
      }
    }
  }

  // 4. Attach Acknowledgements & Filter Resolved
  const ackMap = new Map<string, AlertAcknowledgementRecord>();
  for (const ack of input.acknowledgements) {
    ackMap.set(ack.alertKey, ack);
  }

  const enrichedAlerts: RedFlagAlertItem[] = [];
  let openCriticalCount = 0;
  let openWarningCount = 0;

  for (const alert of rawAlerts) {
    const ack = ackMap.get(alert.alertKey);
    const status: OperationalAlertStatus = ack
      ? (ack.status as OperationalAlertStatus)
      : OperationalAlertStatus.OPEN;

    if (status === OperationalAlertStatus.OPEN) {
      if (alert.severity === OperationalAlertSeverity.CRITICAL) {
        openCriticalCount += 1;
      } else {
        openWarningCount += 1;
      }
    }

    if (status === OperationalAlertStatus.RESOLVED && !input.includeResolved) {
      continue;
    }

    enrichedAlerts.push({
      ...alert,
      status,
      acknowledgedByStaffId: ack?.actorStaffId ?? null,
      acknowledgedByName: ack?.actorStaffName ?? null,
      acknowledgementNotes: ack?.notes ?? null,
      acknowledgedAt: ack?.updatedAt ?? null,
    });
  }

  // Deterministic priority sort: OPEN before ACKNOWLEDGED before RESOLVED; CRITICAL before WARNING; newest/most overdue first
  const statusWeight: Record<OperationalAlertStatus, number> = {
    OPEN: 0,
    ACKNOWLEDGED: 1,
    RESOLVED: 2,
  };
  const severityWeight: Record<OperationalAlertSeverity, number> = {
    CRITICAL: 0,
    WARNING: 1,
  };
  enrichedAlerts.sort((a, b) => {
    const sw = statusWeight[a.status] - statusWeight[b.status];
    if (sw !== 0) return sw;
    const sevW = severityWeight[a.severity] - severityWeight[b.severity];
    if (sevW !== 0) return sevW;
    return b.occurredAt.localeCompare(a.occurredAt);
  });

  // 5. Completed Dishes & Per-Station SLA Compliance Summary
  const stationAccum = new Map<
    string,
    {
      stationId: string | null;
      stationName: string;
      stationColor: string;
      completedCount: number;
      compliantCount: number;
      totalPrepMs: number;
    }
  >();

  for (const st of input.stations) {
    stationAccum.set(st.id, {
      stationId: st.id,
      stationName: st.name,
      stationColor: st.colorHex,
      completedCount: 0,
      compliantCount: 0,
      totalPrepMs: 0,
    });
  }

  let completedDishCount = 0;
  let overallCompliantCount = 0;

  for (const sample of input.completedSamples) {
    const startMs = toValidMs(sample.startedAt || sample.firedAt || sample.createdAt);
    const doneMs = toValidMs(sample.readyAt || sample.servedAt);
    if (startMs === null || doneMs === null) {
      continue;
    }

    const prepMs = Math.max(0, doneMs - startMs);
    const basePrepMinutes = Math.max(1, sample.prepTimeMinutes || 10);
    const slaScaled = basePrepMinutes * MS_PER_MINUTE * thresholds.prepSlaBreachMultiplierBps;
    const isCompliant = prepMs * BPS_BASE <= slaScaled;

    completedDishCount += 1;
    if (isCompliant) {
      overallCompliantCount += 1;
    }

    const key = sample.stationId ?? '__UNASSIGNED__';
    let acc = stationAccum.get(key);
    if (!acc) {
      acc = {
        stationId: sample.stationId,
        stationName: sample.stationName || 'Unassigned',
        stationColor: sample.stationColor || '#94a3b8',
        completedCount: 0,
        compliantCount: 0,
        totalPrepMs: 0,
      };
      stationAccum.set(key, acc);
    }
    acc.completedCount += 1;
    if (isCompliant) {
      acc.compliantCount += 1;
    }
    acc.totalPrepMs += prepMs;
  }

  const stationMetrics: StationSlaMetric[] = Array.from(stationAccum.values()).map((acc) => ({
    stationId: acc.stationId,
    stationName: acc.stationName,
    stationColor: acc.stationColor,
    completedCount: acc.completedCount,
    avgPrepMinutes:
      acc.completedCount > 0
        ? Math.round((acc.totalPrepMs * 10) / (acc.completedCount * MS_PER_MINUTE)) / 10
        : null,
    slaCompliancePct:
      acc.completedCount > 0
        ? Math.round((acc.compliantCount * 100) / acc.completedCount)
        : null,
  }));

  const overallSlaCompliancePct =
    completedDishCount > 0 ? Math.round((overallCompliantCount * 100) / completedDishCount) : null;

  return {
    alerts: enrichedAlerts,
    summary: {
      openCriticalCount,
      openWarningCount,
      totalVoidCount,
      totalVoidValuePaise,
      postFireVoidCount,
      postFireVoidValuePaise,
      completedDishCount,
      overallSlaCompliancePct,
      stationMetrics,
    },
  };
}
