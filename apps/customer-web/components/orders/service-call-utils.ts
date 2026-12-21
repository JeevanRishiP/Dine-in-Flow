export const WAITER_SERVICE_OPTIONS = [
  'Water',
  'Cutlery / Plates',
  'Clean Table',
  'Bill / Settlement',
] as const;

export const CANONICAL_SERVICE_CALL_OPTIONS = [
  { id: 'WATER', label: 'Water', icon: '💧' },
  { id: 'CUTLERY', label: 'Extra Cutlery', icon: '🍴' },
  { id: 'NAPKINS', label: 'Napkins', icon: '🧻' },
  { id: 'CLEAN_TABLE', label: 'Clean Table', icon: '✨' },
  { id: 'ASSISTANCE', label: 'Call Captain', icon: '🔔' },
] as const;

export type CanonicalServiceCallReason = (typeof CANONICAL_SERVICE_CALL_OPTIONS)[number]['id'];

export const TABLE_SERVICE_QUICK_OPTIONS = CANONICAL_SERVICE_CALL_OPTIONS;

const CANONICAL_REASON_SET = new Set<string>(CANONICAL_SERVICE_CALL_OPTIONS.map((o) => o.id));
const CANONICAL_REASON_LABELS: Record<string, string> = Object.fromEntries(
  CANONICAL_SERVICE_CALL_OPTIONS.map((o) => [o.id, o.label]),
);

export function formatCustomerServiceReasonLabel(reasonOrCode: string): string {
  const trimmed = reasonOrCode.trim();
  if (!trimmed) return 'Call Captain';
  return CANONICAL_REASON_LABELS[trimmed.toUpperCase()] ?? trimmed;
}

export type CustomerServiceCallStatus =
  | 'PENDING'
  | 'OPEN'
  | 'ACKNOWLEDGED'
  | 'RESOLVED'
  | 'CANCELLED';

export interface CustomerServiceCallRecord {
  id: string;
  orgId?: string;
  outletId?: string;
  tableId?: string;
  sessionId?: string | null;
  tableNumber: string;
  section?: string;
  reasons: string[];
  reason: string;
  message?: string | null;
  note?: string | null;
  status: CustomerServiceCallStatus;
  acknowledgedByStaffId?: string | null;
  acknowledgedByName?: string | null;
  acknowledgedAt?: string | null;
  recallCount?: number;
  recalledAt?: string | null;
  canRecallAt?: string | null;
  resolvedAt?: string | null;
  cancelledAt?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export function isServiceCallActiveStatus(status: string | undefined | null): boolean {
  const upper = (status || '').toUpperCase();
  return upper === 'PENDING' || upper === 'OPEN' || upper === 'ACKNOWLEDGED';
}

export function normalizeCustomerServiceCallList(raw: unknown): CustomerServiceCallRecord[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { calls?: unknown[] }).calls)
      ? (raw as { calls: unknown[] }).calls
      : [];

  const normalized: CustomerServiceCallRecord[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = typeof r['id'] === 'string' ? r['id'] : '';
    if (!id) continue;
    const rawStatus = typeof r['status'] === 'string' ? r['status'].toUpperCase() : 'PENDING';
    const status: CustomerServiceCallStatus =
      rawStatus === 'ACKNOWLEDGED' ||
      rawStatus === 'RESOLVED' ||
      rawStatus === 'CANCELLED' ||
      rawStatus === 'OPEN'
        ? rawStatus
        : 'PENDING';
    const reasons = Array.isArray(r['reasons'])
      ? r['reasons'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    const reason =
      typeof r['reason'] === 'string' && r['reason'].trim().length > 0
        ? r['reason'].trim()
        : reasons.join(', ') || 'Call Captain';
    const note =
      typeof r['note'] === 'string' && r['note'].trim().length > 0
        ? r['note'].trim()
        : typeof r['message'] === 'string' && r['message'].trim().length > 0
          ? r['message'].trim()
          : null;
    const rawRecallCount = r['recallCount'] ?? r['recall_count'];
    const recallCount =
      typeof rawRecallCount === 'number' && Number.isFinite(rawRecallCount)
        ? Math.max(0, Math.floor(rawRecallCount))
        : 0;
    const createdAt =
      typeof r['createdAt'] === 'string'
        ? r['createdAt']
        : typeof r['created_at'] === 'string'
          ? r['created_at']
          : new Date().toISOString();
    const recalledAt =
      typeof r['recalledAt'] === 'string'
        ? r['recalledAt']
        : typeof r['recalled_at'] === 'string'
          ? r['recalled_at']
          : null;
    const rawCanRecallAt =
      typeof r['canRecallAt'] === 'string'
        ? r['canRecallAt']
        : typeof r['can_recall_at'] === 'string'
          ? r['can_recall_at']
          : null;
    const baseRecallMs = Date.parse(recalledAt ?? createdAt);
    const canRecallAt =
      rawCanRecallAt ??
      (isServiceCallActiveStatus(status) && Number.isFinite(baseRecallMs)
        ? new Date(baseRecallMs + 600_000).toISOString()
        : null);

    normalized.push({
      id,
      ...(typeof r['orgId'] === 'string' ? { orgId: r['orgId'] } : {}),
      ...(typeof r['outletId'] === 'string' ? { outletId: r['outletId'] } : {}),
      ...(typeof r['tableId'] === 'string' ? { tableId: r['tableId'] } : {}),
      ...(typeof r['sessionId'] === 'string' || r['sessionId'] === null
        ? { sessionId: (r['sessionId'] as string | null) ?? null }
        : {}),
      tableNumber:
        typeof r['tableNumber'] === 'string'
          ? r['tableNumber']
          : typeof r['table_number'] === 'string'
            ? r['table_number']
            : '',
      ...(typeof r['section'] === 'string' ? { section: r['section'] } : {}),
      reasons,
      reason,
      message: note,
      note,
      status,
      acknowledgedByStaffId:
        typeof r['acknowledgedByStaffId'] === 'string'
          ? r['acknowledgedByStaffId']
          : typeof r['acknowledged_by_staff_id'] === 'string'
            ? r['acknowledged_by_staff_id']
            : null,
      acknowledgedByName:
        typeof r['acknowledgedByName'] === 'string'
          ? r['acknowledgedByName']
          : typeof r['acknowledged_by_name'] === 'string'
            ? r['acknowledged_by_name']
            : null,
      acknowledgedAt:
        typeof r['acknowledgedAt'] === 'string'
          ? r['acknowledgedAt']
          : typeof r['acknowledged_at'] === 'string'
            ? r['acknowledged_at']
            : null,
      recallCount,
      recalledAt,
      canRecallAt,
      resolvedAt: typeof r['resolvedAt'] === 'string' ? r['resolvedAt'] : null,
      cancelledAt: typeof r['cancelledAt'] === 'string' ? r['cancelledAt'] : null,
      createdAt,
      ...(typeof r['updatedAt'] === 'string' ? { updatedAt: r['updatedAt'] } : {}),
    });
  }

  return normalized.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export function partitionServiceCalls(calls: CustomerServiceCallRecord[]): {
  activeCalls: CustomerServiceCallRecord[];
  historyCalls: CustomerServiceCallRecord[];
} {
  const ordered = [...calls].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const activeCalls: CustomerServiceCallRecord[] = [];
  const historyCalls: CustomerServiceCallRecord[] = [];

  for (const call of ordered) {
    if (isServiceCallActiveStatus(call.status)) {
      activeCalls.push(call);
    } else {
      historyCalls.push(call);
    }
  }

  return { activeCalls, historyCalls };
}

export function getServiceCallStatusMeta(
  status: string,
  acknowledgedByName?: string | null,
): {
  label: string;
  tone: 'amber' | 'emerald' | 'muted';
} {
  const upper = (status || '').toUpperCase();
  if (upper === 'ACKNOWLEDGED') {
    const cleanName = acknowledgedByName?.trim();
    return {
      label: cleanName ? `✓ Acknowledged by ${cleanName}` : '✓ Captain on the way',
      tone: 'emerald',
    };
  }
  if (upper === 'RESOLVED') {
    return { label: '✓ Resolved', tone: 'emerald' };
  }
  if (upper === 'CANCELLED') {
    return { label: '✕ Cancelled', tone: 'muted' };
  }
  return { label: '⏳ Sent to Captain', tone: 'amber' };
}

export function getServiceCallRecallCountdown(
  canRecallAt: string | null | undefined,
  nowMs: number = Date.now(),
): {
  canRecall: boolean;
  remainingSeconds: number;
  formattedCountdown: string;
} {
  if (!canRecallAt) {
    return { canRecall: false, remainingSeconds: 600, formattedCountdown: '10:00' };
  }
  const targetMs = Date.parse(canRecallAt);
  if (!Number.isFinite(targetMs)) {
    return { canRecall: false, remainingSeconds: 600, formattedCountdown: '10:00' };
  }
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (diffSec === 0) {
    return { canRecall: true, remainingSeconds: 0, formattedCountdown: '00:00' };
  }
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return {
    canRecall: false,
    remainingSeconds: diffSec,
    formattedCountdown: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
  };
}

export function getServiceCallIcon(reason: string): string {
  const lower = (reason || '').toLowerCase();
  if (lower.includes('water')) return '💧';
  if (lower.includes('cutlery') || lower.includes('spoon') || lower.includes('fork') || lower.includes('plate')) {
    return '🍴';
  }
  if (lower.includes('napkin') || lower.includes('tissue')) return '🧻';
  if (lower.includes('clean') || lower.includes('wipe')) return '✨';
  return '🔔';
}

export function formatServiceCallRelativeTime(
  createdAt: string | number,
  nowMs: number = Date.now(),
): string {
  const ts = typeof createdAt === 'number' ? createdAt : Date.parse(createdAt);
  if (!Number.isFinite(ts) || ts <= 0) return 'Just now';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return `${diffHr}h ago`;
}

export function formatConciergeTableHeading(tableLabel?: string | null): string {
  const clean = tableLabel?.trim();
  if (!clean || clean === '--' || clean.toLowerCase() === 'select table') {
    return 'Concierge Service';
  }
  const normalized = /^table\s+/i.test(clean) ? clean : `Table ${clean}`;
  return `${normalized} · Concierge Service`;
}

export interface WaiterCallInput {
  reasons: string[];
  message?: string;
  note?: string;
  summary: string;
}

export interface WaiterCallRequestBody {
  session_id: string;
  table_id?: string;
  reasons?: string[];
  reason?: string;
  message?: string;
  note?: string;
}

export function toggleWaiterServiceReason(selected: string[], option: string): string[] {
  const trimmed = option.trim();
  if (!trimmed) return selected;
  if (selected.includes(trimmed)) {
    return selected.filter((item) => item !== trimmed);
  }
  return [...selected, trimmed];
}

export function normalizeWaiterCallInput(
  input: WaiterCallInput | string,
): WaiterCallInput {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    return {
      reasons: trimmed ? [trimmed] : [],
      summary: trimmed || 'Waiter Assistance',
    };
  }
  const reasons = [...new Set(input.reasons.map((r) => r.trim()).filter(Boolean))];
  const rawNote = input.note?.trim() ?? input.message?.trim() ?? '';
  const message = rawNote ? rawNote.slice(0, 300) : undefined;
  const note = input.note?.trim() ? input.note.trim().slice(0, 160) : undefined;
  const formattedReasons = reasons.map((r) => formatCustomerServiceReasonLabel(r));
  const summary =
    input.summary?.trim() ||
    (formattedReasons.length > 0 ? formattedReasons.join(', ') : '') ||
    message ||
    'Waiter Assistance';

  return {
    reasons,
    ...(message ? { message } : {}),
    ...(note ? { note } : {}),
    summary: summary.slice(0, 160),
  };
}

export function isCanonicalReasonList(reasons: readonly string[]): boolean {
  return reasons.length > 0 && reasons.every((r) => CANONICAL_REASON_SET.has(r.trim().toUpperCase()));
}

export function buildCanonicalServiceCallRequestBody(params: {
  sessionId: string | null | undefined;
  tableId?: string | null;
  reasons: string[];
  note?: string;
}): WaiterCallRequestBody {
  const sessionId = params.sessionId?.trim();
  if (!sessionId) {
    throw new Error('Select or join your table before calling a waiter.');
  }
  const cleanNote = params.note?.trim() ? params.note.trim().slice(0, 160) : undefined;
  const deduped = Array.from(
    new Set(
      params.reasons
        .map((r) => r.trim().toUpperCase())
        .filter((r) => CANONICAL_REASON_SET.has(r)),
    ),
  ).slice(0, 6);

  if (deduped.length === 0 && !cleanNote) {
    throw new Error('Select at least one quick option or type a note for staff.');
  }

  return {
    session_id: sessionId,
    ...(params.tableId?.trim() ? { table_id: params.tableId.trim() } : {}),
    reasons: deduped.length > 0 ? deduped : ['ASSISTANCE'],
    ...(cleanNote ? { note: cleanNote } : {}),
  };
}

export function buildWaiterCallRequestBody(params: {
  sessionId: string | null | undefined;
  tableId?: string | null;
  selectedReasons: string[];
  customMessage: string;
}): WaiterCallRequestBody {
  const sessionId = params.sessionId?.trim();
  if (!sessionId) {
    throw new Error('Select or join your table before calling a waiter.');
  }
  const normalized = normalizeWaiterCallInput({
    reasons: params.selectedReasons,
    message: params.customMessage,
    summary: '',
  });
  if (normalized.reasons.length === 0 && !normalized.message) {
    throw new Error('Select at least one quick option or type a message for your waiter.');
  }

  return {
    session_id: sessionId,
    ...(params.tableId?.trim() ? { table_id: params.tableId.trim() } : {}),
    ...(normalized.reasons.length > 0 ? { reasons: normalized.reasons } : {}),
    reason: normalized.summary,
    ...(normalized.message ? { message: normalized.message } : {}),
  };
}

export function formatWaiterCallSummary(
  selectedReasons: string[],
  customMessage: string,
): string {
  const cleanedReasons = selectedReasons
    .map((r) => formatCustomerServiceReasonLabel(r))
    .filter(Boolean);
  const cleanedMsg = customMessage.trim();
  if (cleanedReasons.length > 0 && cleanedMsg) {
    return `${cleanedReasons.join(', ')} — "${cleanedMsg}"`;
  }
  if (cleanedReasons.length > 0) {
    return cleanedReasons.join(', ');
  }
  if (cleanedMsg) {
    return cleanedMsg;
  }
  return 'Waiter Assistance';
}
