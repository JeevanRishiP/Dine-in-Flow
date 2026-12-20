import type { Order, KdsItemTicket, KdsTicketModifier } from '../../../app/lib/restaurant-db';

/**
 * Checks if a dish is a post-meal sweet, dessert, or requires customer release signal.
 */
export function isDessertOrPostMealDish(name?: string, notes?: string | null): boolean {
  const str = `${name || ''} ${notes || ''}`.toLowerCase();
  return (
    str.includes('ice cream') ||
    str.includes('kulfi') ||
    str.includes('gulab jamun') ||
    str.includes('halwa') ||
    str.includes('rasmalai') ||
    str.includes('dessert') ||
    str.includes('sweet') ||
    str.includes('serve later') ||
    str.includes('[serve_later]')
  );
}

/**
 * Maps Course Sequence integer to readable label
 * 1 = Starter / Soup
 * 2 = Main Course / Biryani / Breads
 * 3 = Dessert
 * 4 = Beverage
 */
export function getCourseSequenceLabel(seq?: number): string {
  switch (seq) {
    case 1:
      return 'Starter (C1)';
    case 2:
      return 'Main Course (C2)';
    case 3:
      return 'Dessert (C3)';
    case 4:
      return 'Beverage (C4)';
    default:
      return 'Course 2';
  }
}

/**
 * Course sequence styling configuration
 */
export function getCourseSequenceBadge(seq?: number): {
  label: string;
  emoji: string;
  bg: string;
  border: string;
  color: string;
} {
  switch (seq) {
    case 1:
      return {
        label: 'Starter (C1)',
        emoji: '🥗',
        bg: 'rgba(16, 185, 129, 0.15)',
        border: 'rgba(16, 185, 129, 0.4)',
        color: '#10b981',
      };
    case 2:
      return {
        label: 'Main (C2)',
        emoji: '🍛',
        bg: 'rgba(245, 158, 11, 0.15)',
        border: 'rgba(245, 158, 11, 0.4)',
        color: '#f59e0b',
      };
    case 3:
      return {
        label: 'Dessert (C3)',
        emoji: '🍨',
        bg: 'rgba(192, 132, 252, 0.15)',
        border: 'rgba(192, 132, 252, 0.4)',
        color: '#c084fc',
      };
    case 4:
      return {
        label: 'Beverage (C4)',
        emoji: '☕',
        bg: 'rgba(56, 189, 248, 0.15)',
        border: 'rgba(56, 189, 248, 0.4)',
        color: '#38bdf8',
      };
    default:
      return {
        label: 'Main (C2)',
        emoji: '🍛',
        bg: 'rgba(245, 158, 11, 0.15)',
        border: 'rgba(245, 158, 11, 0.4)',
        color: '#f59e0b',
      };
  }
}

export interface FireUrgencyInfo {
  label: string;
  isFireNow: boolean;
  isOverdue: boolean;
  minutesUntil: number;
  bg: string;
  border: string;
  color: string;
  pulse: boolean;
}

/**
 * Computes kitchen fire urgency and countdown relative to target_fire_at and hold_status
 */
export function getFireUrgency(
  targetFireAt: string | null | undefined,
  holdStatus?: string,
  nowMs = Date.now(),
): FireUrgencyInfo {
  if (holdStatus === 'SERVE_LATER_HOLD') {
    return {
      label: '⏳ ON HOLD (Serve Later)',
      isFireNow: false,
      isOverdue: false,
      minutesUntil: 999,
      bg: 'rgba(168, 85, 247, 0.15)',
      border: 'rgba(168, 85, 247, 0.4)',
      color: '#c084fc',
      pulse: false,
    };
  }

  if (!targetFireAt) {
    return {
      label: '🔥 FIRE NOW',
      isFireNow: true,
      isOverdue: false,
      minutesUntil: 0,
      bg: 'rgba(239, 68, 68, 0.2)',
      border: 'rgba(239, 68, 68, 0.5)',
      color: '#f87171',
      pulse: true,
    };
  }

  const fireMs = new Date(targetFireAt).getTime();
  const diffMs = fireMs - nowMs;
  const diffMin = Math.round(diffMs / 60_000);

  if (diffMs <= 0) {
    const overdueMin = Math.abs(diffMin);
    return {
      label: overdueMin > 0 ? `🔥 OVERDUE +${overdueMin}m` : '🔥 FIRE NOW!',
      isFireNow: true,
      isOverdue: overdueMin > 0,
      minutesUntil: diffMin,
      bg: 'rgba(239, 68, 68, 0.25)',
      border: 'rgba(239, 68, 68, 0.6)',
      color: '#ef4444',
      pulse: true,
    };
  }

  if (diffMin <= 5) {
    return {
      label: `⚡ Fire in ${diffMin}m`,
      isFireNow: false,
      isOverdue: false,
      minutesUntil: diffMin,
      bg: 'rgba(245, 158, 11, 0.2)',
      border: 'rgba(245, 158, 11, 0.5)',
      color: '#fbbf24',
      pulse: false,
    };
  }

  return {
    label: `⏱️ Scheduled in ${diffMin}m`,
    isFireNow: false,
    isOverdue: false,
    minutesUntil: diffMin,
    bg: 'rgba(148, 163, 184, 0.15)',
    border: 'rgba(148, 163, 184, 0.3)',
    color: '#94a3b8',
    pulse: false,
  };
}

/**
 * Filter flattened KDS tickets by course
 */
export function filterKdsItemsByCourse(
  items: KdsItemTicket[],
  course: 'ALL' | 1 | 2 | 3 | 4,
): KdsItemTicket[] {
  if (course === 'ALL') return items;
  return items.filter((it) => it.courseSequence === course);
}

/**
 * Filter flattened KDS tickets by operational status
 */
export function filterKdsItemsByStatus(
  items: KdsItemTicket[],
  status: 'ALL' | 'ACTIVE' | 'PREPARING' | 'READY' | 'HOLD',
): KdsItemTicket[] {
  if (status === 'ALL') return items;
  if (status === 'HOLD') {
    return items.filter((it) => it.holdStatus === 'SERVE_LATER_HOLD' || it.holdStatus === 'SCHEDULED_WAIT');
  }
  if (status === 'ACTIVE') {
    return items.filter(
      (it) =>
        (it.holdStatus === 'ACTIVE' || it.holdStatus === 'RELEASED') &&
        it.itemStatus !== 'READY' &&
        it.itemStatus !== 'SERVED',
    );
  }
  if (status === 'PREPARING') {
    return items.filter((it) => it.itemStatus === 'PREPARING');
  }
  if (status === 'READY') {
    return items.filter((it) => it.itemStatus === 'READY');
  }
  return items;
}

/**
 * Filters orders for Column 1: NEW / CONFIRMED
 */
export function filterConfirmedOrders(orders: Order[]): Order[] {
  return orders.filter(
    (o) => o.status === 'CONFIRMED' || o.status === 'PENDING_APPROVAL',
  );
}

/**
 * Filters orders for Column 2: PREPARING IN KITCHEN
 */
export function filterPreparingOrders(orders: Order[]): Order[] {
  return orders.filter((o) =>
    o.items.some(
      (it) =>
        !it.status ||
        it.status === 'PREPARING' ||
        it.status === 'PENDING' ||
        it.status === 'CONFIRMED',
    ),
  );
}

/**
 * Filters orders for Column 3: READY ON PASS
 */
export function filterReadyOrders(orders: Order[]): Order[] {
  return orders.filter(
    (o) => o.items.some((it) => it.status === 'READY') || o.status === 'READY',
  );
}

export type KdsCustomizationKind = 'SPICE' | 'DIETARY' | 'ADDON' | 'PREP';

export interface KdsVisibleCustomization {
  label: string;
  kind: KdsCustomizationKind;
  isPaid: boolean;
}

export interface ClassifiedKdsCustomizations {
  allergens: string[];
  visibleCustomizations: KdsVisibleCustomization[];
  defaultModifiers: string[];
  freeTextNote: string | null;
  portionBadge: string | null;
  releasedFromServeLater: boolean;
}

function normalizeKdsModifier(raw: unknown): KdsTicketModifier | null {
  if (typeof raw === 'string') {
    const clean = raw.trim();
    if (!clean) return null;
    return {
      id: null,
      name: clean,
      groupName: null,
      pricePaise: 0,
      isDefault: false,
      preferenceKey: null,
      preferenceValue: null,
    };
  }
  if (typeof raw === 'object' && raw !== null) {
    const obj = raw as Record<string, unknown>;
    const name = String(obj['name'] ?? obj['label'] ?? '').trim();
    if (!name) return null;
    const pricePaiseRaw = obj['pricePaise'] ?? obj['price_paise'];
    const pricePaise = typeof pricePaiseRaw === 'number' && Number.isFinite(pricePaiseRaw) ? pricePaiseRaw : 0;
    const isDefault =
      typeof obj['isDefault'] === 'boolean'
        ? obj['isDefault']
        : typeof obj['is_default'] === 'boolean'
          ? obj['is_default']
          : false;
    const groupName =
      typeof obj['groupName'] === 'string'
        ? obj['groupName']
        : typeof obj['group_name'] === 'string'
          ? obj['group_name']
          : null;
    const preferenceKey =
      typeof obj['preferenceKey'] === 'string'
        ? obj['preferenceKey']
        : typeof obj['preference_key'] === 'string'
          ? obj['preference_key']
          : null;
    const preferenceValue =
      typeof obj['preferenceValue'] === 'string'
        ? obj['preferenceValue']
        : typeof obj['preference_value'] === 'string'
          ? obj['preference_value']
          : null;
    const id =
      typeof obj['id'] === 'string'
        ? obj['id']
        : typeof obj['modifier_id'] === 'string'
          ? obj['modifier_id']
          : null;
    return {
      id,
      name,
      groupName,
      pricePaise,
      isDefault,
      preferenceKey,
      preferenceValue,
    };
  }
  return null;
}

function formatCatalogSpiceFallback(spiceLevel: string | number | null | undefined): string | null {
  if (spiceLevel === null || spiceLevel === undefined) return null;
  const raw = String(spiceLevel).trim().toUpperCase();
  if (!raw || raw === '0' || raw === 'NONE') return null;
  if (raw === '1' || raw === 'MILD') return 'Mild Spice';
  if (raw === '2' || raw === 'MEDIUM') return 'Medium Spice';
  if (raw === '3' || raw === 'HOT' || raw === 'EXTRA_HOT') return 'Hot Spice';
  return `Spice: ${String(spiceLevel).trim()}`;
}

function stripKdsNoteBoilerplate(rawNotes: string | null | undefined): {
  freeTextNote: string | null;
  hasReleaseTag: boolean;
} {
  const raw = rawNotes || '';
  const hasReleaseTag = raw.includes('[RELEASED_TO_KITCHEN]');
  const withoutTags = raw
    .replace(/\[RELEASED_TO_KITCHEN\]/g, '')
    .replace(/\s*\[HALF\]\s*$/i, '')
    .trim();

  if (!withoutTags) {
    return { freeTextNote: null, hasReleaseTag };
  }

  const keptSegments = withoutTags
    .split(/\s*·\s*/)
    .map((s) => s.trim())
    .filter((seg) => {
      if (!seg) return false;
      if (/^\[(?:Plate\s+\d+.*|Half Portion|HALF(?:\s+PLATE)?|.*\(Half\))\]$/i.test(seg)) {
        return false;
      }
      if (/^Spice:\s*(?:MILD|MEDIUM|HOT|NONE|[0-3])$/i.test(seg)) {
        return false;
      }
      if (/^Add-ons:\s*.+$/i.test(seg)) {
        return false;
      }
      if (/^Combo Box #\d+$/i.test(seg)) {
        return false;
      }
      return true;
    });

  const cleaned = keptSegments.join(' · ').trim();
  return {
    freeTextNote: cleaned.length > 0 ? cleaned : null,
    hasReleaseTag,
  };
}

/**
 * Pure DB-driven exception-only classifier for KDS card rendering & batch summaries.
 * Zero hardcoded dish/modifier names — relies strictly on DB `isDefault`, `pricePaise`,
 * `preferenceKey`, and `preferenceValue`.
 */
export function classifyKdsItemCustomizations(
  item: Pick<KdsItemTicket, 'modifiers' | 'spiceLevel' | 'notes' | 'portion' | 'dishName' | 'holdStatus'>,
): ClassifiedKdsCustomizations {
  const allergens: string[] = [];
  const allergenSeen = new Set<string>();
  const visibleCustomizations: KdsVisibleCustomization[] = [];
  const visibleSeen = new Set<string>();
  const defaultModifiers: string[] = [];
  const defaultSeen = new Set<string>();

  const normalizedMods: KdsTicketModifier[] = [];
  if (Array.isArray(item.modifiers)) {
    for (const rawMod of item.modifiers) {
      const m = normalizeKdsModifier(rawMod);
      if (m) normalizedMods.push(m);
    }
  }

  const hasAnyDbSpiceModifier = normalizedMods.some((m) => m.preferenceKey === 'SPICE_LEVEL');

  for (const mod of normalizedMods) {
    const label = mod.name;
    if (mod.preferenceKey === 'ALLERGEN_AVOID') {
      if (!allergenSeen.has(label.toLowerCase())) {
        allergenSeen.add(label.toLowerCase());
        allergens.push(label);
      }
      continue;
    }

    const isPaid = (mod.pricePaise ?? 0) > 0;
    const isElevatedDietary =
      (mod.preferenceKey === 'NO_ONION_GARLIC' && mod.preferenceValue === 'YES') ||
      (mod.preferenceKey === 'KIDS_SAFE' && mod.preferenceValue === 'YES');

    const isVisibleException = !mod.isDefault || isPaid || isElevatedDietary;

    if (isVisibleException) {
      let kind: KdsCustomizationKind = 'PREP';
      if (mod.preferenceKey === 'SPICE_LEVEL') {
        kind = 'SPICE';
      } else if (
        mod.preferenceKey === 'NO_ONION_GARLIC' ||
        mod.preferenceKey === 'KIDS_SAFE' ||
        mod.preferenceKey === 'DIETARY_PREFERENCE'
      ) {
        kind = 'DIETARY';
      } else if (isPaid) {
        kind = 'ADDON';
      }

      const dedupeKey = `${kind}:${label.toLowerCase()}`;
      if (!visibleSeen.has(dedupeKey)) {
        visibleSeen.add(dedupeKey);
        visibleCustomizations.push({ label, kind, isPaid });
      }
    } else {
      if (!defaultSeen.has(label.toLowerCase())) {
        defaultSeen.add(label.toLowerCase());
        defaultModifiers.push(label);
      }
    }
  }

  // Only surface legacy numeric/text spiceLevel when NO DB SPICE_LEVEL modifier exists
  if (!hasAnyDbSpiceModifier) {
    const fallbackSpice = formatCatalogSpiceFallback(item.spiceLevel);
    if (fallbackSpice && !visibleSeen.has(`SPICE:${fallbackSpice.toLowerCase()}`)) {
      visibleSeen.add(`SPICE:${fallbackSpice.toLowerCase()}`);
      visibleCustomizations.push({ label: fallbackSpice, kind: 'SPICE', isPaid: false });
    }
  }

  const { freeTextNote, hasReleaseTag } = stripKdsNoteBoilerplate(item.notes);

  const explicitPortion = (item.portion || '').trim().toUpperCase();
  let portionBadge: string | null = null;
  if (explicitPortion && explicitPortion !== 'FULL') {
    portionBadge = explicitPortion;
  } else if (
    (typeof item.dishName === 'string' && /\(half\)/i.test(item.dishName)) ||
    Boolean(item.notes && /\[HALF(?:\s+PLATE)?\]/i.test(item.notes))
  ) {
    portionBadge = 'HALF';
  }

  return {
    allergens,
    visibleCustomizations,
    defaultModifiers,
    freeTextNote,
    portionBadge,
    releasedFromServeLater: item.holdStatus === 'RELEASED' || hasReleaseTag,
  };
}

export interface BatchCookDishSummary {
  dishName: string;
  totalQty: number;
  standardQty: number;
  customQty: number;
  allergenQty: number;
  halfQty: number;
}

/**
 * Resolves the authoritative chronological order timestamp for KDS FIFO tie-breaking:
 * COALESCE(paidAt, firedAt, createdAt) so POSTPAID_OPEN orders (paidAt = null)
 * do not jump ahead of earlier PAID orders.
 */
function resolveKdsOrderTimestampMs(ticket: KdsItemTicket): number {
  for (const raw of [ticket.paidAt, ticket.firedAt, ticket.createdAt]) {
    if (!raw) continue;
    const ms = new Date(raw).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return Number.MAX_SAFE_INTEGER;
}

/**
 * Deterministically sorts KDS items:
 * 1. targetFireAt ASC (nulls sort last)
 * 2. courseSequence ASC
 * 3. prepTimeMinutes DESC
 * 4. COALESCE(paidAt, firedAt, createdAt) ASC
 */
export function sortKdsItems(tickets: KdsItemTicket[]): KdsItemTicket[] {
  return [...tickets].sort((a, b) => {
    // 1. targetFireAt ASC
    const aFire = a.targetFireAt ? new Date(a.targetFireAt).getTime() : Number.MAX_SAFE_INTEGER;
    const bFire = b.targetFireAt ? new Date(b.targetFireAt).getTime() : Number.MAX_SAFE_INTEGER;
    if (aFire !== bFire) {
      return aFire - bFire;
    }

    // 2. courseSequence ASC
    if (a.courseSequence !== b.courseSequence) {
      return a.courseSequence - b.courseSequence;
    }

    // 3. prepTimeMinutes DESC
    if (a.prepTimeMinutes !== b.prepTimeMinutes) {
      return b.prepTimeMinutes - a.prepTimeMinutes;
    }

    // 4. COALESCE(paidAt, firedAt, createdAt) ASC
    return resolveKdsOrderTimestampMs(a) - resolveKdsOrderTimestampMs(b);
  });
}

/**
 * Groups identical active dishes across tickets for the batch summary strip
 */
export function buildBatchSummary(items: KdsItemTicket[]): BatchCookDishSummary[] {
  const map = new Map<string, BatchCookDishSummary>();
  for (const item of items) {
    if (
      item.itemStatus === 'READY' ||
      item.itemStatus === 'SERVED' ||
      item.itemStatus === 'CANCELLED' ||
      item.holdStatus === 'SERVE_LATER_HOLD'
    ) {
      continue;
    }
    const name = item.dishName;
    const qty = item.quantity || 1;
    const classified = classifyKdsItemCustomizations(item);
    const hasAllergen = classified.allergens.length > 0;
    const isHalf = classified.portionBadge === 'HALF';
    const isCustom =
      hasAllergen || classified.visibleCustomizations.length > 0 || Boolean(classified.freeTextNote);

    const existing = map.get(name) ?? {
      dishName: name,
      totalQty: 0,
      standardQty: 0,
      customQty: 0,
      allergenQty: 0,
      halfQty: 0,
    };

    existing.totalQty += qty;
    if (isCustom) {
      existing.customQty += qty;
    } else {
      existing.standardQty += qty;
    }
    if (hasAllergen) {
      existing.allergenQty += qty;
    }
    if (isHalf) {
      existing.halfQty += qty;
    }

    map.set(name, existing);
  }

  return Array.from(map.values()).sort(
    (a, b) => b.totalQty - a.totalQty || a.dishName.localeCompare(b.dishName),
  );
}

/**
 * Formats origin badges (Dine-in Table, Pre-book Table with time, Takeaway with time)
 */
export function formatOriginBadge(ticket: KdsItemTicket): {
  text: string;
  bg: string;
  color: string;
  border: string;
} {
  if (ticket.orderType === 'PRE_BOOK_DINE_IN') {
    const timeStr = ticket.scheduledFor
      ? new Date(ticket.scheduledFor).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : '';
    return {
      text: `📅 PRE-BOOK ${ticket.tableNumber || 'Table'} ${timeStr ? `· ${timeStr}` : ''}`.trim(),
      bg: 'rgba(59, 130, 246, 0.15)',
      color: '#60a5fa',
      border: 'rgba(59, 130, 246, 0.35)',
    };
  }
  if (ticket.orderType === 'TAKEAWAY') {
    const timeStr = ticket.scheduledFor
      ? new Date(ticket.scheduledFor).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : '';
    return {
      text: `🛍️ TAKEAWAY ${timeStr ? `· ${timeStr}` : ''}`.trim(),
      bg: 'rgba(234, 88, 12, 0.15)',
      color: '#fb923c',
      border: 'rgba(234, 88, 12, 0.35)',
    };
  }
  return {
    text: `🪑 Table ${ticket.tableNumber || '--'}`,
    bg: 'rgba(255, 255, 255, 0.08)',
    color: '#f3f4f6',
    border: 'rgba(255, 255, 255, 0.15)',
  };
}

/**
 * Counts total plated dishes ready on pass across all orders
 */
export function countReadyItems(orders: Order[]): number {
  return orders.reduce(
    (sum, o) => sum + o.items.filter((it) => it.status === 'READY').length,
    0,
  );
}

export type SlaSeverity = 'GREEN' | 'AMBER' | 'RED';

export interface SlaComputation {
  severity: SlaSeverity;
  elapsedMinutes: number;
  targetMinutes: number;
  percentUsed: number;
  remainingMinutes: number;
}

/**
 * Computes item-level SLA severity from prep progress since startedAt / firedAt / paidAt.
 * GREEN < 70%, AMBER 70-99%, RED >= 100%.
 */
export function computeSlaState(
  item: Pick<KdsItemTicket, 'startedAt' | 'firedAt' | 'paidAt' | 'prepTimeMinutes' | 'itemStatus'>,
  nowMs: number = Date.now(),
): SlaComputation {
  const targetMinutes = Math.max(1, Number(item.prepTimeMinutes) || 10);
  const startIso = item.startedAt || item.firedAt || item.paidAt;
  if (!startIso) {
    return {
      severity: 'GREEN',
      elapsedMinutes: 0,
      targetMinutes,
      percentUsed: 0,
      remainingMinutes: targetMinutes,
    };
  }
  const startMs = new Date(startIso).getTime();
  if (!Number.isFinite(startMs)) {
    return {
      severity: 'GREEN',
      elapsedMinutes: 0,
      targetMinutes,
      percentUsed: 0,
      remainingMinutes: targetMinutes,
    };
  }

  const elapsedMs = Math.max(0, nowMs - startMs);
  const ratio = elapsedMs / (targetMinutes * 60_000);
  const elapsedMinutes = Math.floor(elapsedMs / 60_000);
  const percentUsed = Math.min(999, Math.round(ratio * 100));
  const remainingMinutes = Math.ceil(targetMinutes - elapsedMs / 60_000);

  let severity: SlaSeverity = 'GREEN';
  if (ratio >= 1) {
    severity = 'RED';
  } else if (ratio >= 0.7) {
    severity = 'AMBER';
  }

  return {
    severity,
    elapsedMinutes,
    targetMinutes,
    percentUsed,
    remainingMinutes,
  };
}

/**
 * Filters KDS tickets to a specific DB kitchen station ('ALL', 'UNASSIGNED', or UUID).
 */
export function filterKdsItemsByStation(
  items: KdsItemTicket[],
  stationId: string | null | undefined,
): KdsItemTicket[] {
  if (!stationId || stationId === 'ALL') return items;
  if (stationId === 'UNASSIGNED') {
    return items.filter((item) => !item.stationId);
  }
  return items.filter((item) => item.stationId === stationId);
}

export interface ExpoOrderGroup {
  orderId: string;
  orderDisplayId: string;
  orderType: string;
  tableNumber: string;
  tableId?: string | null;
  dinerLabel?: string | null;
  items: KdsItemTicket[];
  totalCount: number;
  readyCount: number;
  preparingCount: number;
  confirmedCount: number;
  allReadyForPass: boolean;
}

export interface ExpoTableGroup {
  tableKey: string;
  tableNumber: string;
  orderType: string;
  orders: ExpoOrderGroup[];
  totalItems: number;
  readyItems: number;
  allReadyForPass: boolean;
}

/**
 * Groups active kitchen & pass-ready items by Table -> Order # for the Expo coordinator view.
 */
export function groupKdsItemsForExpo(items: KdsItemTicket[]): ExpoTableGroup[] {
  const tableMap = new Map<
    string,
    {
      tableKey: string;
      tableNumber: string;
      orderType: string;
      ordersMap: Map<string, KdsItemTicket[]>;
    }
  >();

  for (const item of items) {
    if (
      item.itemStatus === 'CANCELLED' ||
      item.itemStatus === 'SERVED' ||
      item.holdStatus === 'SCHEDULED_WAIT' ||
      item.holdStatus === 'SERVE_LATER_HOLD'
    ) {
      continue;
    }

    const isTakeaway = item.orderType === 'TAKEAWAY';
    const tableNumber = isTakeaway ? 'Takeaway' : item.tableNumber || 'Unassigned';
    const tableKey = isTakeaway ? `TAKEAWAY:${item.orderId}` : `TABLE:${tableNumber}`;

    let tableEntry = tableMap.get(tableKey);
    if (!tableEntry) {
      tableEntry = {
        tableKey,
        tableNumber,
        orderType: item.orderType,
        ordersMap: new Map<string, KdsItemTicket[]>(),
      };
      tableMap.set(tableKey, tableEntry);
    }

    const existingOrderItems = tableEntry.ordersMap.get(item.orderId) ?? [];
    existingOrderItems.push(item);
    tableEntry.ordersMap.set(item.orderId, existingOrderItems);
  }

  const tables: ExpoTableGroup[] = [];
  for (const entry of tableMap.values()) {
    const orders: ExpoOrderGroup[] = [];
    let totalItems = 0;
    let readyItems = 0;

    for (const [orderId, orderItems] of entry.ordersMap.entries()) {
      const sortedItems = [...orderItems].sort(
        (a, b) => a.courseSequence - b.courseSequence || a.dishName.localeCompare(b.dishName),
      );
      const readyCount = sortedItems.filter((i) => i.itemStatus === 'READY').length;
      const preparingCount = sortedItems.filter((i) => i.itemStatus === 'PREPARING').length;
      const confirmedCount = sortedItems.filter((i) => i.itemStatus === 'CONFIRMED').length;
      const totalCount = sortedItems.length;
      const first = sortedItems[0]!;
      totalItems += totalCount;
      readyItems += readyCount;

      orders.push({
        orderId,
        orderDisplayId: first.orderDisplayId || first.displayId || orderId.slice(-4).toUpperCase(),
        orderType: first.orderType,
        tableNumber: entry.tableNumber,
        tableId: first.tableId ?? null,
        dinerLabel: first.dinerLabel ?? null,
        items: sortedItems,
        totalCount,
        readyCount,
        preparingCount,
        confirmedCount,
        allReadyForPass: totalCount > 0 && readyCount === totalCount,
      });
    }

    orders.sort((a, b) => {
      if (a.allReadyForPass !== b.allReadyForPass) return a.allReadyForPass ? -1 : 1;
      return a.orderDisplayId.localeCompare(b.orderDisplayId);
    });

    tables.push({
      tableKey: entry.tableKey,
      tableNumber: entry.tableNumber,
      orderType: entry.orderType,
      orders,
      totalItems,
      readyItems,
      allReadyForPass: totalItems > 0 && readyItems === totalItems,
    });
  }

  return tables.sort((a, b) => {
    if (a.allReadyForPass !== b.allReadyForPass) return a.allReadyForPass ? -1 : 1;
    return a.tableNumber.localeCompare(b.tableNumber, undefined, { numeric: true });
  });
}

/**
 * Computes the live Kitchen KDS sidebar / bottom-nav badge:
 * counts active unserved KDS items (`QUEUED + COOKING`, holdStatus ACTIVE or RELEASED)
 * when `kdsItems` is populated, falling back cleanly to active unready items in `orders`.
 */
export function countActiveKdsQueueBadge(
  kdsItems: Pick<KdsItemTicket, 'holdStatus' | 'itemStatus'>[],
  orders: Pick<Order, 'status' | 'items'>[],
): number {
  if (kdsItems.length > 0) {
    return kdsItems.filter(
      (it) =>
        (it.holdStatus === 'ACTIVE' || it.holdStatus === 'RELEASED') &&
        it.itemStatus !== 'READY' &&
        it.itemStatus !== 'SERVED' &&
        it.itemStatus !== 'CANCELLED',
    ).length;
  }

  let unreadyItemCount = 0;
  let hasAnyOrderItems = false;
  for (const order of orders) {
    const orderStatus = String(order.status);
    if (
      orderStatus === 'CANCELLED' ||
      orderStatus === 'SERVED' ||
      orderStatus === 'BILLED' ||
      orderStatus === 'COMPLETED'
    ) {
      continue;
    }
    if (Array.isArray(order.items) && order.items.length > 0) {
      hasAnyOrderItems = true;
      for (const item of order.items) {
        if (
          item.status !== 'READY' &&
          item.status !== 'SERVED' &&
          item.status !== 'CANCELLED'
        ) {
          unreadyItemCount += 1;
        }
      }
    }
  }

  if (hasAnyOrderItems) {
    return unreadyItemCount;
  }

  return orders.filter(
    (o) =>
      o.status === 'CONFIRMED' ||
      o.status === 'PENDING_APPROVAL' ||
      o.status === 'PREPARING',
  ).length;
}

/**
 * Determines whether a staff role is permitted to mark a READY dish as SERVED
 * at this outlet. Kitchen staff can do so ONLY when the Owner enables
 * `kitchenCanMarkServed` on the outlet; floor/management roles are always allowed.
 */
export function canStaffMarkItemServed(
  role?: string | null,
  kitchenCanMarkServed?: boolean,
): boolean {
  const normalized = (role || '').trim().toUpperCase();
  if (normalized === 'KITCHEN') {
    return Boolean(kitchenCanMarkServed);
  }
  return (
    normalized === 'CAPTAIN' ||
    normalized === 'WAITER' ||
    normalized === 'MANAGER' ||
    normalized === 'OWNER' ||
    normalized === 'SUPER_ADMIN' ||
    normalized === 'PLATFORM_ADMIN'
  );
}

export interface FoodPassReadyItem {
  itemId: string;
  orderId: string;
  displayId: string;
  orderNumber?: number | null;
  orderType: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
  tableId: string | null;
  tableNumber: string;
  dishName: string;
  quantity: number;
  portion: 'FULL' | 'HALF';
  dinerLabel: string | null;
  stationName: string | null;
  stationColor: string | null;
  courseSequence: number;
  isComboItem: boolean;
  comboName: string | null;
  comboComponentItemId: string | null;
  modifiers: KdsItemTicket['modifiers'];
  notes: string | null;
  spiceLevel: string | null;
  allergens: string[];
  readyAt: string | null;
  createdAt: string;
}

export interface FoodPassOrderGroup {
  orderId: string;
  displayId: string;
  tableId: string | null;
  tableNumber: string;
  orderType: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
  dinerLabel: string | null;
  createdAt: string;
  oldestReadyAt: string | null;
  items: FoodPassReadyItem[];
  stillCookingDishes: Array<{ name: string; quantity: number }>;
  heldDishesCount: number;
}

export interface FoodPassTableGroup {
  tableKey: string;
  tableNumber: string;
  tableId: string | null;
  orderType: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
  totalReadyCount: number;
  oldestReadyAt: string | null;
  orders: FoodPassOrderGroup[];
}

function toOrderItemTicketFromOrder(
  order: Pick<Order, 'id' | 'displayId' | 'tableId' | 'tableNumber' | 'dinerLabel' | 'orderType' | 'createdAt'>,
  item: Order['items'][number],
): FoodPassReadyItem {
  const isTakeaway = order.orderType === 'TAKEAWAY';
  const resolvedTable = isTakeaway
    ? 'Takeaway'
    : (item.targetTableNumber || order.tableNumber || '--').trim();
  const displayId =
    order.displayId || `ORD-${String(order.id).slice(-4).toUpperCase()}`;

  return {
    itemId: item.id,
    orderId: order.id,
    displayId,
    orderNumber: null,
    orderType: order.orderType || 'DINE_IN',
    tableId: item.targetTableId ?? order.tableId ?? null,
    tableNumber: resolvedTable,
    dishName: item.name,
    quantity: Math.max(1, Number(item.quantity || 1)),
    portion: item.portion === 'HALF' || /\(Half\)/i.test(item.name) ? 'HALF' : 'FULL',
    dinerLabel: item.dinerLabel ?? order.dinerLabel ?? null,
    stationName: null,
    stationColor: null,
    courseSequence: item.courseSequence ?? 2,
    isComboItem: Boolean(item.isComboItem),
    comboName: item.comboName ?? null,
    comboComponentItemId: item.comboComponentItemId ?? null,
    modifiers: Array.isArray(item.modifiers) ? item.modifiers : [],
    notes: item.notes ?? null,
    spiceLevel: null,
    allergens: [],
    readyAt: item.readyAt ?? null,
    createdAt: item.createdAt || order.createdAt || new Date().toISOString(),
  };
}

/**
 * Builds the authoritative flat list of READY dishes awaiting pickup on Food Pass
 * by merging flattened `kdsItems` with `orders`. Even when an order has mixed
 * item states (e.g. mains still PREPARING/SERVED and 1 starter or released
 * Serve-Later Gulab Jamun marked READY), that READY dish surfaces immediately.
 */
export function extractFoodPassReadyItems(
  kdsItems: KdsItemTicket[],
  orders: Order[],
): FoodPassReadyItem[] {
  const cancelledOrderIds = new Set<string>();
  const orderById = new Map<string, Order>();
  const orderItemById = new Map<string, { order: Order; item: Order['items'][number] }>();

  for (const ord of orders) {
    const ordStatus = String(ord.status);
    if (ordStatus === 'CANCELLED' || ordStatus === 'BILLED' || ordStatus === 'COMPLETED') {
      cancelledOrderIds.add(ord.id);
      continue;
    }
    orderById.set(ord.id, ord);
    for (const it of ord.items || []) {
      orderItemById.set(it.id, { order: ord, item: it });
    }
  }

  const readyByItemId = new Map<string, FoodPassReadyItem>();
  const seenKdsIds = new Set<string>();

  for (const ticket of kdsItems) {
    seenKdsIds.add(ticket.itemId);
    if (cancelledOrderIds.has(ticket.orderId)) continue;
    if (ticket.itemStatus !== 'READY') continue;

    const matchedOrder = orderById.get(ticket.orderId);
    const matchedOrderItem = orderItemById.get(ticket.itemId)?.item;
    const isTakeaway = ticket.orderType === 'TAKEAWAY';
    const resolvedTable = isTakeaway
      ? 'Takeaway'
      : (ticket.tableNumber || matchedOrder?.tableNumber || '--').trim();

    readyByItemId.set(ticket.itemId, {
      itemId: ticket.itemId,
      orderId: ticket.orderId,
      displayId:
        ticket.orderDisplayId ||
        ticket.displayId ||
        matchedOrder?.displayId ||
        (ticket.orderNumber
          ? `ORD-${String(ticket.orderNumber).padStart(4, '0')}`
          : `ORD-${String(ticket.orderId).slice(-4).toUpperCase()}`),
      orderNumber: ticket.orderNumber ?? null,
      orderType: ticket.orderType || matchedOrder?.orderType || 'DINE_IN',
      tableId: ticket.tableId ?? matchedOrder?.tableId ?? null,
      tableNumber: resolvedTable,
      dishName: ticket.dishName,
      quantity: Math.max(1, Number(ticket.quantity || 1)),
      portion:
        ticket.portion === 'HALF' || /\(Half\)/i.test(ticket.dishName) ? 'HALF' : 'FULL',
      dinerLabel: ticket.dinerLabel ?? matchedOrder?.dinerLabel ?? null,
      stationName: ticket.stationName ?? null,
      stationColor: ticket.stationColor ?? null,
      courseSequence: ticket.courseSequence ?? 2,
      isComboItem: Boolean(ticket.isComboItem),
      comboName: ticket.comboName ?? null,
      comboComponentItemId: ticket.comboComponentItemId ?? null,
      modifiers:
        Array.isArray(ticket.modifiers) && ticket.modifiers.length > 0
          ? ticket.modifiers
          : (matchedOrderItem?.modifiers ?? []),
      notes: ticket.notes ?? matchedOrderItem?.notes ?? null,
      spiceLevel: ticket.spiceLevel != null ? String(ticket.spiceLevel) : null,
      allergens: [],
      readyAt: ticket.readyAt ?? matchedOrderItem?.readyAt ?? null,
      createdAt: ticket.createdAt || matchedOrder?.createdAt || new Date().toISOString(),
    });
  }

  for (const ord of orders) {
    if (cancelledOrderIds.has(ord.id)) continue;
    for (const it of ord.items || []) {
      if (it.status !== 'READY') continue;
      if (seenKdsIds.has(it.id) || readyByItemId.has(it.id)) continue;
      readyByItemId.set(it.id, toOrderItemTicketFromOrder(ord, it));
    }
  }

  return [...readyByItemId.values()].sort((a, b) => {
    const aMs = new Date(a.readyAt || a.createdAt).getTime() || 0;
    const bMs = new Date(b.readyAt || b.createdAt).getTime() || 0;
    if (aMs !== bMs) return aMs - bMs;
    return a.dishName.localeCompare(b.dishName);
  });
}

function pickOldestTimestamp(timestamps: Array<string | null | undefined>): string | null {
  let oldestIso: string | null = null;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const ts of timestamps) {
    if (!ts) continue;
    const ms = new Date(ts).getTime();
    if (Number.isFinite(ms) && ms < oldestMs) {
      oldestMs = ms;
      oldestIso = ts;
    }
  }
  return oldestIso;
}

/**
 * Groups READY Food Pass items by Table -> Order (`ORD-XXXX`) so Captains & Waiters
 * see one crisp pickup list sorted by oldest waiting dish first.
 */
export function groupFoodPassReadyItems(
  readyItems: FoodPassReadyItem[],
  orders: Order[],
): FoodPassTableGroup[] {
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const tablesMap = new Map<
    string,
    {
      tableKey: string;
      tableNumber: string;
      tableId: string | null;
      orderType: 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';
      ordersMap: Map<string, FoodPassReadyItem[]>;
    }
  >();

  for (const item of readyItems) {
    const isTakeaway = item.orderType === 'TAKEAWAY';
    const tableNum = isTakeaway ? 'Takeaway' : item.tableNumber || '--';
    const tableKey = isTakeaway ? `TAKEAWAY:${item.orderId}` : `TABLE:${tableNum}`;

    let tableEntry = tablesMap.get(tableKey);
    if (!tableEntry) {
      tableEntry = {
        tableKey,
        tableNumber: tableNum,
        tableId: item.tableId ?? null,
        orderType: item.orderType,
        ordersMap: new Map(),
      };
      tablesMap.set(tableKey, tableEntry);
    }
    const list = tableEntry.ordersMap.get(item.orderId) ?? [];
    list.push(item);
    tableEntry.ordersMap.set(item.orderId, list);
  }

  const groups: FoodPassTableGroup[] = [];
  for (const tableEntry of tablesMap.values()) {
    const orderGroups: FoodPassOrderGroup[] = [];
    let totalReadyCount = 0;
    const tableReadyTimes: Array<string | null> = [];

    for (const [orderId, items] of tableEntry.ordersMap.entries()) {
      const parentOrder = orderById.get(orderId);
      const first = items[0]!;
      const readyIdSet = new Set(items.map((i) => i.itemId));
      const stillCookingDishes: Array<{ name: string; quantity: number }> = [];
      let heldDishesCount = 0;

      for (const ordIt of parentOrder?.items || []) {
        if (readyIdSet.has(ordIt.id)) continue;
        if (ordIt.status === 'SERVED' || ordIt.status === 'CANCELLED') continue;
        if (
          ordIt.holdStatus === 'SERVE_LATER_HOLD' ||
          ordIt.holdStatus === 'SCHEDULED_WAIT'
        ) {
          heldDishesCount += 1;
          continue;
        }
        stillCookingDishes.push({
          name: ordIt.name,
          quantity: Math.max(1, Number(ordIt.quantity || 1)),
        });
      }

      const oldestReadyAt = pickOldestTimestamp(
        items.map((it) => it.readyAt || it.createdAt),
      );
      if (oldestReadyAt) tableReadyTimes.push(oldestReadyAt);
      totalReadyCount += items.length;

      orderGroups.push({
        orderId,
        displayId: first.displayId,
        tableId: first.tableId,
        tableNumber: tableEntry.tableNumber,
        orderType: first.orderType,
        dinerLabel:
          parentOrder?.dinerLabel ||
          items.find((i) => Boolean(i.dinerLabel))?.dinerLabel ||
          null,
        createdAt: parentOrder?.createdAt || first.createdAt,
        oldestReadyAt,
        items,
        stillCookingDishes,
        heldDishesCount,
      });
    }

    orderGroups.sort((a, b) => {
      const aMs = a.oldestReadyAt ? new Date(a.oldestReadyAt).getTime() : 0;
      const bMs = b.oldestReadyAt ? new Date(b.oldestReadyAt).getTime() : 0;
      return aMs - bMs;
    });

    groups.push({
      tableKey: tableEntry.tableKey,
      tableNumber: tableEntry.tableNumber,
      tableId: tableEntry.tableId,
      orderType: tableEntry.orderType,
      totalReadyCount,
      oldestReadyAt: pickOldestTimestamp(tableReadyTimes),
      orders: orderGroups,
    });
  }

  return groups.sort((a, b) => {
    const aMs = a.oldestReadyAt ? new Date(a.oldestReadyAt).getTime() : 0;
    const bMs = b.oldestReadyAt ? new Date(b.oldestReadyAt).getTime() : 0;
    if (aMs !== bMs) return aMs - bMs;
    return a.tableNumber.localeCompare(b.tableNumber, undefined, { numeric: true });
  });
}
