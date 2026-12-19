/**
 * Smart Kitchen Scheduler & Priority Engine (Pure Logic)
 *
 * Implements:
 * 1. Course Hold Assignment on payment confirmation
 * 2. Target Fire Time Calculation with staging buffer
 * 3. Deterministic Priority Sorting for KDS Item Queue
 * 4. Serve-Later Prompt Criteria Evaluation
 *
 * Reference: ARCH §7, AGENTS §4 (pure functions, side-effect-free, unit-tested)
 */

export type HoldStatus = 'ACTIVE' | 'SCHEDULED_WAIT' | 'SERVE_LATER_HOLD' | 'RELEASED';
export type OrderType = 'DINE_IN' | 'PRE_BOOK_DINE_IN' | 'TAKEAWAY';

export type ServeTimingValue = 'IMMEDIATE' | 'SERVE_LATER';

export interface SchedulerItemInput {
  id: string;
  courseSequence: number; // 1=Starters, 2=Mains, 3=Desserts, 4=Beverages
  prepTimeMinutes: number;
  notes?: string | null;
  holdStatus?: HoldStatus;
  status?: string;
  defaultServeTiming?: ServeTimingValue | null;
  serveTiming?: ServeTimingValue | null;
}

export interface SchedulerOrderInput {
  orderType: OrderType;
  scheduledFor?: Date | string | null;
  paidAt: Date | string;
  awaitingGuestCheckin?: boolean;
  items: SchedulerItemInput[];
}

export interface ScheduledItemOutput {
  id: string;
  targetFireAt: Date;
  holdStatus: HoldStatus;
  targetServeAt: Date;
}

export interface KdsTicketModifier {
  id?: string | null;
  name: string;
  groupName?: string | null;
  pricePaise?: number;
  isDefault?: boolean;
  preferenceKey?: string | null;
  preferenceValue?: string | null;
}

export interface KdsItemTicket {
  id?: string;
  itemId: string;
  orderId: string;
  displayId?: string;
  orderDisplayId: string;
  dinerId?: string | null;
  dinerLabel?: string | null;
  orderNumber?: number | null;
  orderType: string;
  tableNumber: string;
  scheduledFor: string | null;
  createdAt?: string | null;
  awaitingGuestCheckin?: boolean;
  serveTiming?: ServeTimingValue | null;
  dishName: string;
  quantity: number;
  modifiers: Array<KdsTicketModifier | string | Record<string, unknown>>;
  spiceLevel: number | null;
  notes: string | null;
  portion?: 'FULL' | 'HALF';
  isComboItem: boolean;
  comboName: string | null;
  comboGroupId?: string | null;
  parentComboItemId?: string | null;
  comboComponentItemId?: string | null;
  comboSelections?: unknown;
  targetTableId?: string | null;
  courseSequence: number;
  prepTimeMinutes: number;
  targetFireAt: string | null;
  holdStatus: HoldStatus;
  itemStatus: string;
  status?: string;
  paidAt: string | null;
  claimedByStaffId?: string | null;
  claimedAt?: string | null;
  stationId?: string | null;
  stationName?: string | null;
  stationColor?: string | null;
  firedAt?: string | null;
  startedAt?: string | null;
  readyAt?: string | null;
  servedAt?: string | null;
  bumpedAt?: string | null;
  recalledAt?: string | null;
  isAddOnOrder?: boolean;
}

const STAGING_BUFFER_MINUTES = 2; // 2m plating/buffer before target serve
const SCHEDULED_WAIT_THRESHOLD_MINUTES = 5; // > 5m future target_fire_at means SCHEDULED_WAIT

function resolveEffectiveServeTiming(item: SchedulerItemInput): ServeTimingValue {
  if (item.serveTiming === 'IMMEDIATE' || item.serveTiming === 'SERVE_LATER') {
    return item.serveTiming;
  }
  if (item.defaultServeTiming === 'IMMEDIATE' || item.defaultServeTiming === 'SERVE_LATER') {
    return item.defaultServeTiming;
  }
  // Backward-compatible fallback when caller omits DB serve timing metadata: C3/C4 default to SERVE_LATER
  return item.courseSequence === 3 || item.courseSequence === 4 ? 'SERVE_LATER' : 'IMMEDIATE';
}

function resolveTimestampMs(
  paidAt: string | Date | null | undefined,
  firedAt: string | Date | null | undefined,
  createdAt: string | Date | null | undefined,
): number {
  for (const candidate of [paidAt, firedAt, createdAt]) {
    if (!candidate) continue;
    const ms = new Date(candidate).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return Number.MAX_SAFE_INTEGER;
}

/**
 * Pure calculation: computes target_fire_at, target_serve_at, and hold_status for order items.
 */
export function scheduleOrderItems(
  order: SchedulerOrderInput,
  referenceNow: Date | string = new Date(),
): ScheduledItemOutput[] {
  const nowMs = new Date(referenceNow).getTime();
  const paidAtMs = new Date(order.paidAt).getTime();
  const scheduledForMs = order.scheduledFor ? new Date(order.scheduledFor).getTime() : null;

  const isDineIn = order.orderType === 'DINE_IN' || order.orderType === 'PRE_BOOK_DINE_IN';
  const awaitingGuestCheckin =
    order.orderType === 'PRE_BOOK_DINE_IN' && Boolean(order.awaitingGuestCheckin);

  const hasCourse1Or2 = order.items.some((i) => i.courseSequence === 1 || i.courseSequence === 2);

  // Classify which items are held for Serve Later (strictly dine-in orders that also have Course 1 or 2
  // AND where effective serve timing is SERVE_LATER — never hold TAKEAWAY or immediate coolers).
  const isItemHeldServeLater = (item: SchedulerItemInput): boolean => {
    if (!isDineIn || !hasCourse1Or2) return false;
    return resolveEffectiveServeTiming(item) === 'SERVE_LATER';
  };

  const immediateItems = order.items.filter((i) => !isItemHeldServeLater(i));
  const globalMaxImmediatePrepMinutes =
    immediateItems.length > 0
      ? Math.max(...immediateItems.map((i) => i.prepTimeMinutes || 15))
      : order.items.length > 0
        ? Math.max(...order.items.map((i) => i.prepTimeMinutes || 15))
        : 15;

  // Per-course max prep time for Dine-In so Course 1 Starters never wait behind Course 2 Biryani,
  // while items within the same course (e.g. C2 Biryani + C2 Naan) stay synchronized.
  const maxPrepByCourse = new Map<number, number>();
  for (const item of immediateItems) {
    const course = item.courseSequence || 2;
    const prep = item.prepTimeMinutes || 15;
    const prev = maxPrepByCourse.get(course) ?? 0;
    if (prep > prev) {
      maxPrepByCourse.set(course, prep);
    }
  }

  const maxCourse1Or2Prep = immediateItems
    .filter((i) => i.courseSequence === 1 || i.courseSequence === 2)
    .reduce((max, i) => Math.max(max, i.prepTimeMinutes || 15), 0) || globalMaxImmediatePrepMinutes;

  const results: ScheduledItemOutput[] = [];

  for (const item of order.items) {
    const prepMinutes = item.prepTimeMinutes || 15;
    const holdServeLater = isItemHeldServeLater(item);

    if (awaitingGuestCheckin) {
      const targetServeAtMs = scheduledForMs ?? (paidAtMs + (maxPrepByCourse.get(item.courseSequence || 2) ?? prepMinutes) * 60_000);
      const targetFireAtMs =
        targetServeAtMs - (prepMinutes * 60_000) - (STAGING_BUFFER_MINUTES * 60_000);
      results.push({
        id: item.id,
        targetFireAt: new Date(targetFireAtMs),
        holdStatus: 'SCHEDULED_WAIT',
        targetServeAt: new Date(targetServeAtMs),
      });
      continue;
    }

    if (holdServeLater) {
      // DINE_IN: Hold items marked SERVE_LATER (e.g. Course 3 desserts or post-meal hot Coffee/Chai)
      const targetServeAtMs = scheduledForMs ?? (paidAtMs + (maxCourse1Or2Prep + prepMinutes) * 60_000);
      const targetFireAtMs =
        targetServeAtMs - (prepMinutes * 60_000) - (STAGING_BUFFER_MINUTES * 60_000);

      results.push({
        id: item.id,
        targetFireAt: new Date(targetFireAtMs),
        holdStatus: 'SERVE_LATER_HOLD',
        targetServeAt: new Date(targetServeAtMs),
      });
      continue;
    }

    // Immediate/active course calculation:
    // - TAKEAWAY: sync all items in the order together for hot pickup packing.
    // - DINE_IN / PRE_BOOK_DINE_IN: sync items PER COURSE so Course 1 fires right away and Course 2 Naan syncs with Course 2 Biryani.
    const syncMaxPrep = isDineIn
      ? (maxPrepByCourse.get(item.courseSequence || 2) ?? prepMinutes)
      : globalMaxImmediatePrepMinutes;

    const targetServeAtMs = scheduledForMs ?? (paidAtMs + syncMaxPrep * 60_000);
    const targetFireAtMs =
      targetServeAtMs - (prepMinutes * 60_000) - (STAGING_BUFFER_MINUTES * 60_000);

    const isFutureSchedule = targetFireAtMs > (nowMs + SCHEDULED_WAIT_THRESHOLD_MINUTES * 60_000);
    const holdStatus: HoldStatus = isFutureSchedule ? 'SCHEDULED_WAIT' : 'ACTIVE';

    results.push({
      id: item.id,
      targetFireAt: new Date(targetFireAtMs),
      holdStatus,
      targetServeAt: new Date(targetServeAtMs),
    });
  }

  return results;
}

/**
 * Deterministic sort comparator for Flattened KDS Priority Queue:
 * 1. targetFireAt ASC (items needed sooner fire first; nulls last)
 * 2. courseSequence ASC (Starters -> Mains -> Desserts -> Beverages)
 * 3. prepTimeMinutes DESC (Dishes taking longer to cook fire earlier)
 * 4. Order timestamp ASC: COALESCE(paidAt, firedAt, createdAt) so postpaid orders don't jump ahead of older paid orders
 */
export function sortKdsItemTickets(tickets: KdsItemTicket[]): KdsItemTicket[] {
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
    const aOrderMs = resolveTimestampMs(a.paidAt, a.firedAt, a.createdAt);
    const bOrderMs = resolveTimestampMs(b.paidAt, b.firedAt, b.createdAt);
    return aOrderMs - bOrderMs;
  });
}

/**
 * Checks whether an order qualifies for a "Serve Later" auto-prompt:
 * - All Course 1 and 2 items are SERVED
 * - Main course was served at least `delayMinutes` (default 15) ago
 * - Has unreleased Course 3/4 items in SERVE_LATER_HOLD
 * - Prompt has not yet been sent
 */
export function shouldSendServeLaterPrompt(params: {
  mainCourseServedAt: Date | string | null;
  serveLaterPromptSentAt: Date | string | null;
  items: Array<{ courseSequence: number; holdStatus: HoldStatus; status: string }>;
  delayMinutes?: number;
  referenceNow?: Date | string;
}): boolean {
  if (params.serveLaterPromptSentAt) {
    return false; // Already sent
  }

  if (!params.mainCourseServedAt) {
    return false;
  }

  const delayMs = (params.delayMinutes ?? 15) * 60_000;
  const nowMs = params.referenceNow ? new Date(params.referenceNow).getTime() : Date.now();
  const servedAtMs = new Date(params.mainCourseServedAt).getTime();

  if (nowMs - servedAtMs < delayMs) {
    return false; // Not enough time has passed
  }

  // Must have unreleased items in SERVE_LATER_HOLD
  const hasUnreleasedHold = params.items.some(
    (i) => i.holdStatus === 'SERVE_LATER_HOLD' && i.status !== 'CANCELLED' && i.status !== 'SERVED',
  );

  return hasUnreleasedHold;
}
