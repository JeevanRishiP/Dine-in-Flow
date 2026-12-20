import type {
  Table,
  TableSession,
  Order,
  ServiceCall,
  TableFloorStateValue,
  DiningSectionSummary,
} from '../../../app/lib/restaurant-db';

export type TableOccupancy = 'VACANT' | 'OCCUPIED' | 'NEEDS_CLEANING';

/**
 * Resolves the 5-state Floor Plan visual state (`AVAILABLE`, `OCCUPIED`,
 * `BILL_REQUESTED`, `DIRTY`, `RESERVED`), using authoritative API fields first
 * and safely falling back to local session/order heuristics when absent.
 */
export function deriveEffectiveFloorState(
  table: Table,
  sessions: TableSession[],
  orders: Order[],
  needsCleaningTableIds: string[] | Set<string>,
): TableFloorStateValue {
  if (table.effectiveFloorState) {
    return table.effectiveFloorState;
  }
  if (table.floorState) {
    if (table.floorState === 'AVAILABLE' && table.upcomingReservation) {
      return 'RESERVED';
    }
    return table.floorState;
  }

  const occupancy = deriveTableOccupancy(
    table.id,
    table.number,
    sessions,
    orders,
    needsCleaningTableIds,
  );
  if (occupancy === 'NEEDS_CLEANING') {
    const hasOpen = sessions.some((s) => s.tableId === table.id && s.status === 'OPEN');
    return hasOpen ? 'OCCUPIED' : 'DIRTY';
  }
  if (occupancy === 'OCCUPIED') return 'OCCUPIED';
  if (table.upcomingReservation) return 'RESERVED';
  return 'AVAILABLE';
}

export interface FloorStateAppearance {
  label: string;
  badgeText: string;
  borderColor: string;
  cardBg: string;
  chipBg: string;
  chipColor: string;
}

export function deriveFloorStateAppearance(
  state: TableFloorStateValue,
  hasReadyOrder = false,
): FloorStateAppearance {
  switch (state) {
    case 'BILL_REQUESTED':
      return {
        label: 'BILL REQUESTED',
        badgeText: '💳 Bill Requested',
        borderColor: 'rgba(245, 158, 11, 0.8)',
        cardBg: 'rgba(245, 158, 11, 0.08)',
        chipBg: 'rgba(245, 158, 11, 0.2)',
        chipColor: '#fbbf24',
      };
    case 'DIRTY':
      return {
        label: 'DIRTY · CLEAN NOW',
        badgeText: '🧹 Needs Cleaning',
        borderColor: 'rgba(244, 63, 94, 0.7)',
        cardBg: 'rgba(244, 63, 94, 0.07)',
        chipBg: 'rgba(244, 63, 94, 0.18)',
        chipColor: '#fda4af',
      };
    case 'RESERVED':
      return {
        label: 'RESERVED',
        badgeText: '📅 Reserved',
        borderColor: 'rgba(168, 85, 247, 0.65)',
        cardBg: 'rgba(168, 85, 247, 0.07)',
        chipBg: 'rgba(168, 85, 247, 0.2)',
        chipColor: '#d8b4fe',
      };
    case 'OCCUPIED':
      if (hasReadyOrder) {
        return {
          label: 'FOOD READY',
          badgeText: '🔔 Food Ready',
          borderColor: 'rgba(34, 197, 94, 0.75)',
          cardBg: 'rgba(34, 197, 94, 0.08)',
          chipBg: 'rgba(34, 197, 94, 0.2)',
          chipColor: '#86efac',
        };
      }
      return {
        label: 'OCCUPIED',
        badgeText: '🍽️ Occupied',
        borderColor: 'rgba(56, 189, 248, 0.55)',
        cardBg: 'rgba(56, 189, 248, 0.05)',
        chipBg: 'rgba(56, 189, 248, 0.16)',
        chipColor: '#7dd3fc',
      };
    case 'AVAILABLE':
    default:
      return {
        label: 'AVAILABLE',
        badgeText: '✨ Available',
        borderColor: 'rgba(16, 185, 129, 0.45)',
        cardBg: 'rgba(16, 185, 129, 0.04)',
        chipBg: 'rgba(16, 185, 129, 0.16)',
        chipColor: '#6ee7b7',
      };
  }
}

export function computeElapsedMinutes(
  stateChangedAt?: string | null,
  nowMs: number = Date.now(),
): number | null {
  if (!stateChangedAt) return null;
  const parsed = Date.parse(stateChangedAt);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.floor((nowMs - parsed) / 60000));
}

export function formatStateDuration(
  stateChangedAt?: string | null,
  nowMs: number = Date.now(),
): string {
  const mins = computeElapsedMinutes(stateChangedAt, nowMs);
  if (mins === null) return '';
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return `${h}h ${rem}m`;
}

export function isTableAttentionOverdue(
  state: TableFloorStateValue,
  stateChangedAt: string | null | undefined,
  attentionThresholdMinutes: number,
  billAttentionThresholdMinutes: number,
  nowMs: number = Date.now(),
): boolean {
  const elapsed = computeElapsedMinutes(stateChangedAt, nowMs);
  if (elapsed === null) return false;
  if (state === 'BILL_REQUESTED') {
    return elapsed >= Math.max(1, billAttentionThresholdMinutes);
  }
  if (state === 'OCCUPIED') {
    return elapsed >= Math.max(1, attentionThresholdMinutes);
  }
  return false;
}

/**
 * Groups floor tables dynamically under DB dining_sections ordered by sort_order.
 * Never hardcodes room or zone names; any section not present in diningSections
 * appears alphabetically, and tables without a section land under "Unassigned".
 */
export function groupTablesByDiningSections(
  tables: Table[],
  diningSections: DiningSectionSummary[],
): Array<{ key: string; label: string; tables: Table[] }> {
  const orderedSections = [...diningSections].sort((a, b) => {
    const sa = Number(a.sortOrder ?? a.sort_order ?? 9999);
    const sb = Number(b.sortOrder ?? b.sort_order ?? 9999);
    if (sa !== sb) return sa - sb;
    return a.name.localeCompare(b.name);
  });

  const configuredByNorm = new Map<string, DiningSectionSummary>();
  for (const sec of orderedSections) {
    const norm = sec.name.trim().toLowerCase();
    if (norm && !configuredByNorm.has(norm)) {
      configuredByNorm.set(norm, sec);
    }
  }

  const buckets = new Map<string, { label: string; tables: Table[] }>();
  for (const sec of orderedSections) {
    const norm = sec.name.trim().toLowerCase();
    if (norm) {
      buckets.set(norm, { label: sec.name.trim(), tables: [] });
    }
  }

  const extraBuckets = new Map<string, { label: string; tables: Table[] }>();
  const unassigned: Table[] = [];

  for (const tbl of tables) {
    const raw = (tbl.section || '').trim();
    if (!raw) {
      unassigned.push(tbl);
      continue;
    }
    const norm = raw.toLowerCase();
    const configuredBucket = buckets.get(norm);
    if (configuredBucket) {
      configuredBucket.tables.push(tbl);
      continue;
    }
    const existingExtra = extraBuckets.get(norm);
    if (existingExtra) {
      existingExtra.tables.push(tbl);
    } else {
      extraBuckets.set(norm, { label: raw, tables: [tbl] });
    }
  }

  const result: Array<{ key: string; label: string; tables: Table[] }> = [];
  for (const [norm, bucket] of buckets.entries()) {
    if (bucket.tables.length > 0) {
      result.push({ key: norm, label: bucket.label, tables: bucket.tables });
    }
  }
  const sortedExtras = Array.from(extraBuckets.entries()).sort((a, b) =>
    a[1].label.localeCompare(b[1].label),
  );
  for (const [norm, bucket] of sortedExtras) {
    result.push({ key: norm, label: bucket.label, tables: bucket.tables });
  }
  if (unassigned.length > 0) {
    result.push({ key: '__unassigned__', label: 'Unassigned', tables: unassigned });
  }

  return result;
}

/**
 * Accurately derives the operational occupancy status of a dining table.
 */
export function deriveTableOccupancy(
  tableId: string,
  tableNumber: string,
  sessions: TableSession[],
  orders: Order[],
  needsCleaningTableIds: string[] | Set<string>,
): TableOccupancy {
  const isCleaning =
    needsCleaningTableIds instanceof Set
      ? needsCleaningTableIds.has(tableId)
      : needsCleaningTableIds.includes(tableId);

  if (isCleaning) {
    return 'NEEDS_CLEANING';
  }

  const hasOpenSession = sessions.some((s) => s.tableId === tableId && s.status === 'OPEN');
  if (hasOpenSession) {
    return 'OCCUPIED';
  }

  const hasActiveOrder = orders.some(
    (o) =>
      o.status !== 'CANCELLED' &&
      o.status !== 'BILLED' &&
      (o.tableNumber === tableNumber ||
        o.items?.some((it) => it.targetTableNumber === tableNumber)),
  );

  if (hasActiveOrder) {
    return 'OCCUPIED';
  }

  return 'VACANT';
}

/**
 * Derives visual badge chip label and CSS class for the floor plan grid.
 */
export function deriveTableChip(
  occupancy: TableOccupancy,
  hasReadyOrder: boolean,
): { label: string; chipClass: string } {
  if (hasReadyOrder) {
    return { label: 'READY', chipClass: 'chip-green' };
  }
  if (occupancy === 'NEEDS_CLEANING') {
    return { label: 'OCCUPIED / CLEAN', chipClass: 'chip-blue' };
  }
  if (occupancy === 'OCCUPIED') {
    return { label: 'ORDER ACTIVE', chipClass: 'chip-blue' };
  }
  return { label: 'AVAILABLE', chipClass: 'chip-purple' };
}

/**
 * Extracts unique sections across configured dining tables.
 */
export function extractUniqueSections(tables: Table[]): string[] {
  const sections = new Set<string>();
  for (const t of tables) {
    if (t.section) {
      sections.add(t.section);
    }
  }
  return ['ALL', ...Array.from(sections)];
}

/**
 * Filters dining tables by selected floor section.
 */
export function filterTablesBySection(tables: Table[], section: string): Table[] {
  if (!section || section === 'ALL') return tables;
  return tables.filter((t) => t.section === section);
}

/**
 * Finds any active, unacknowledged or pending service bell call for a given table.
 */
export function findPendingCallForTable(
  calls: ServiceCall[],
  tableNumber: string,
): ServiceCall | undefined {
  return calls.find(
    (c) => (c.table === tableNumber || c.table === `T${tableNumber}`) && c.status !== 'RESOLVED',
  );
}

/**
 * Formats the live connected device pill badge for occupied tables on the floor map.
 * Returns null when 0 devices are actively connected.
 */
export function formatActiveDeviceBadge(
  table: Pick<Table, 'activeDeviceCount' | 'tableSharingMode'>,
): string | null {
  const count = Math.max(0, Math.round(table.activeDeviceCount ?? 0));
  if (count < 1) return null;
  const unit = count === 1 ? 'device' : 'devices';
  const modeSuffix = table.tableSharingMode === 'SHARED_COMMUNAL' ? ' · Communal' : '';
  return `📱 ${count} ${unit}${modeSuffix}`;
}
