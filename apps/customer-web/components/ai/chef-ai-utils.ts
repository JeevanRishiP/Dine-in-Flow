export type ProposedServiceCallReason =
  | 'WATER'
  | 'CUTLERY'
  | 'NAPKINS'
  | 'CLEAN_TABLE'
  | 'ASSISTANCE';

export interface ProposedServiceCall {
  reasons: ProposedServiceCallReason[];
  label: string;
  note?: string;
}

export interface ChefAiChatPayload {
  outletId?: string;
  tableSessionId?: string;
  sessionId?: string;
  message: string;
  wishlistDishNames?: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(val: string | null | undefined): val is string {
  return Boolean(val && UUID_RE.test(val.trim()));
}

/**
 * Builds a strict DTO-compliant payload for `/api/v1/public/ai/chat` and `/api/v1/me/ai/chat`.
 * Never includes `org_id` / `orgId` or unrecognized keys rejected by S5B `.strict()` DTOs.
 */
export function buildChefAiChatPayload(params: {
  outletId?: string | null;
  tableSessionId?: string | null;
  sessionId?: string | null;
  message: string;
  wishlistDishNames?: string[];
}): ChefAiChatPayload {
  const trimmedMessage = params.message.trim().slice(0, 500);
  if (!trimmedMessage) {
    throw new Error('Message cannot be empty.');
  }

  const payload: ChefAiChatPayload = {
    message: trimmedMessage,
  };

  if (isUuid(params.outletId)) {
    payload.outletId = params.outletId.trim();
  }
  if (isUuid(params.tableSessionId)) {
    payload.tableSessionId = params.tableSessionId.trim();
  }
  if (isUuid(params.sessionId)) {
    payload.sessionId = params.sessionId.trim();
  }

  if (Array.isArray(params.wishlistDishNames) && params.wishlistDishNames.length > 0) {
    const cleaned = Array.from(
      new Set(
        params.wishlistDishNames
          .map((name) => (typeof name === 'string' ? name.trim().slice(0, 255) : ''))
          .filter(Boolean),
      ),
    ).slice(0, 50);
    if (cleaned.length > 0) {
      payload.wishlistDishNames = cleaned;
    }
  }

  return payload;
}

const REASON_TO_OPTION_LABEL: Record<ProposedServiceCallReason, string> = {
  WATER: 'Water',
  CUTLERY: 'Extra Cutlery',
  NAPKINS: 'Napkins',
  CLEAN_TABLE: 'Clean Table',
  ASSISTANCE: 'Call Captain',
};

const REASON_TO_ICON: Record<ProposedServiceCallReason, string> = {
  WATER: '💧',
  CUTLERY: '🍴',
  NAPKINS: '🧻',
  CLEAN_TABLE: '✨',
  ASSISTANCE: '🔔',
};

export function getProposedServiceCallIcon(reason: ProposedServiceCallReason): string {
  return REASON_TO_ICON[reason] ?? '🔔';
}

export function getProposedServiceCallLabel(reason: ProposedServiceCallReason): string {
  return REASON_TO_OPTION_LABEL[reason] ?? 'Call Captain';
}

export function normalizeProposedServiceCall(raw: unknown): ProposedServiceCall | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const rawList: unknown[] = Array.isArray(obj['reasons'])
    ? obj['reasons']
    : typeof obj['reason'] === 'string'
      ? [obj['reason']]
      : [];
  const valid = new Set<ProposedServiceCallReason>([
    'WATER',
    'CUTLERY',
    'NAPKINS',
    'CLEAN_TABLE',
    'ASSISTANCE',
  ]);
  const reasons: ProposedServiceCallReason[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const upper = item.trim().toUpperCase() as ProposedServiceCallReason;
    if (valid.has(upper) && !reasons.includes(upper)) {
      reasons.push(upper);
    }
  }
  if (reasons.length === 0) return undefined;
  const note = typeof obj['note'] === 'string' && obj['note'].trim() ? obj['note'].trim().slice(0, 160) : undefined;
  const computedLabel = reasons.map(getProposedServiceCallLabel).join(' & ');
  const label = typeof obj['label'] === 'string' && obj['label'].trim() ? obj['label'].trim() : computedLabel;
  return {
    reasons,
    label,
    ...(note ? { note } : {}),
  };
}

export function mapProposedServiceCallToRequest(
  proposal: ProposedServiceCall,
  editedNote?: string,
): {
  reasons: ProposedServiceCallReason[];
  note?: string;
  summary: string;
} {
  const reasons = proposal.reasons.length > 0 ? proposal.reasons : ['ASSISTANCE' as ProposedServiceCallReason];
  const labels = reasons.map(getProposedServiceCallLabel).join(', ');
  const rawNote = editedNote !== undefined ? editedNote : proposal.note;
  const note = rawNote?.trim() ? rawNote.trim().slice(0, 160) : undefined;
  return {
    reasons,
    ...(note ? { note } : {}),
    summary: note ? `${labels} — "${note}"` : labels,
  };
}

export function formatChefAiServiceCallLabel(
  proposal: ProposedServiceCall,
  tableLabel?: string | null,
): string {
  const primary = proposal.reasons[0] ?? 'ASSISTANCE';
  const icon = getProposedServiceCallIcon(primary);
  const label =
    proposal.label?.trim() ||
    proposal.reasons.map(getProposedServiceCallLabel).join(' & ') ||
    'Call Captain';
  const cleanTable = tableLabel?.trim();
  if (!cleanTable || cleanTable === '--' || cleanTable.toLowerCase() === 'select table') {
    return `${icon} ${label}`;
  }
  const formattedTable = /^table\s+/i.test(cleanTable) ? cleanTable : `Table ${cleanTable}`;
  return `${icon} ${label} · ${formattedTable}`;
}
