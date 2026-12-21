export interface ActiveTableSummary {
  tableId: string;
  tableNumber: string;
  sessionId: string;
  floorState?: string;
}

export interface GuestSessionState {
  sessionId: string;
  orgId: string;
  outletId: string;
  tableId: string;
  tableNumber: string;
  guestSessionToken: string;
  tempCustomerId?: string;
  qrToken?: string;
  dinerLabel?: string | null;
  guestNumber?: number;
  joinCode?: string | null;
  tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL';
  activeDeviceCount?: number;
  activeTables?: ActiveTableSummary[];
}

export interface CustomerSessionResumeResult {
  active: boolean;
  dissolved: boolean;
  reason: 'ACTIVE' | 'ALL_TABLES_CLEANED' | 'NO_SESSION' | string;
  orgId?: string;
  outletId?: string;
  primaryTable?: ActiveTableSummary | null;
  activeTables: ActiveTableSummary[];
  dinerLabel?: string | null;
  guestNumber?: number;
  joinCode?: string | null;
  tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL';
  guestSessionToken?: string;
  tempCustomerId?: string;
  orders: Array<Record<string, unknown>>;
}

export interface CustomerAuthState {
  accessToken: string;
  customerId: string;
}

export interface OutletTableInfo {
  id: string;
  table_number: string;
  numeric_number: string;
  section?: string | null;
  capacity?: number;
}

export const DEFAULT_DEV_OUTLET_ID = '71ad00a6-d79b-4035-b563-bf9543fcfa86';
export const DEFAULT_DEV_ORG_ID = '7762b6af-d052-4e74-b917-39e3c56e7914';

const GUEST_SESSION_STORAGE_KEY = 'dineflow_guest_session_v2';
const CUSTOMER_AUTH_STORAGE_KEY = 'dineflow_customer_auth_v2';
const GUEST_NAME_STORAGE_KEY = 'dineflow_guest_name_v1';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_REGEX = /^[0-9a-f]+$/i;
const inMemoryGuestSessions = new Map<string, GuestSessionState>();

function safeSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function safeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function guestSessionStorageKey(outletId?: string | null): string {
  const clean = outletId?.trim();
  return clean && UUID_REGEX.test(clean)
    ? `${GUEST_SESSION_STORAGE_KEY}:${clean}`
    : GUEST_SESSION_STORAGE_KEY;
}

function guestNameStorageKey(outletId?: string | null): string {
  const clean = outletId?.trim();
  return clean && UUID_REGEX.test(clean)
    ? `${GUEST_NAME_STORAGE_KEY}:${clean}`
    : GUEST_NAME_STORAGE_KEY;
}

export function sanitizeGuestNameInput(raw: string): string {
  return raw.replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 40);
}

export function loadGuestDisplayName(sessionId?: string | null, outletId?: string | null): string {
  const local = safeLocalStorage();
  const sess = safeSessionStorage();
  const storages = [local, sess].filter((s): s is Storage => Boolean(s));
  if (storages.length === 0) return '';
  try {
    const keys = [
      ...(outletId ? [guestNameStorageKey(outletId)] : []),
      GUEST_NAME_STORAGE_KEY,
    ];
    let raw: string | null = null;
    for (const storage of storages) {
      for (const key of keys) {
        const hit = storage.getItem(key);
        if (hit) {
          raw = hit;
          break;
        }
      }
      if (raw) break;
    }
    if (!raw) return '';
    const parsed = JSON.parse(raw) as { sessionId?: string | null; name?: string };
    const cleanSessionId = sessionId?.trim() || null;
    if (parsed.sessionId && cleanSessionId && parsed.sessionId !== cleanSessionId) {
      return '';
    }
    if (!parsed.sessionId && cleanSessionId && parsed.name && local) {
      local.setItem(
        guestNameStorageKey(outletId),
        JSON.stringify({ sessionId: cleanSessionId, name: parsed.name }),
      );
    }
    return typeof parsed.name === 'string' ? sanitizeGuestNameInput(parsed.name) : '';
  } catch {
    return '';
  }
}

export function saveGuestDisplayName(
  sessionId: string | null | undefined,
  rawName: string,
  outletId?: string | null,
): void {
  const local = safeLocalStorage();
  const sess = safeSessionStorage();
  if (!local && !sess) return;
  const cleaned = sanitizeGuestNameInput(rawName).trim();
  const cleanSessionId = sessionId?.trim() || null;
  try {
    const scopedKey = guestNameStorageKey(outletId);
    if (!cleaned) {
      local?.removeItem(GUEST_NAME_STORAGE_KEY);
      local?.removeItem(scopedKey);
      sess?.removeItem(GUEST_NAME_STORAGE_KEY);
      sess?.removeItem(scopedKey);
    } else {
      const serialized = JSON.stringify({ sessionId: cleanSessionId, name: cleaned });
      local?.setItem(GUEST_NAME_STORAGE_KEY, serialized);
      if (scopedKey !== GUEST_NAME_STORAGE_KEY) {
        local?.setItem(scopedKey, serialized);
      }
      sess?.setItem(GUEST_NAME_STORAGE_KEY, serialized);
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('dineflow-guest-name-changed', { detail: { name: cleaned } }));
    }
  } catch {
    // Ignore storage quota errors
  }
}

export function purgeLegacyCustomerStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem('dineflow_customer_token');
    window.localStorage.removeItem('dineflow_customer_id');
  } catch {
    // Ignore restricted browser storage environments.
  }
}

/** Keep digits only — prevents alphabets in table input fields. */
export function sanitizeTableDigits(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 4);
}

/** Normalizes table codes such as "T04", "04", "4" to "4". */
export function normalizeTableDigitsKey(raw: string): string {
  const digits = raw.replace(/\D/g, '').replace(/^0+/, '');
  return digits || '';
}

/** Matches a digits-only table input against an outlet's table list in real time. */
export function matchHotelTable(
  digitsInput: string,
  tables: OutletTableInfo[],
): OutletTableInfo | null {
  const cleanDigits = sanitizeTableDigits(digitsInput);
  if (!cleanDigits) return null;
  const key = normalizeTableDigitsKey(cleanDigits);
  if (!key) return null;

  return (
    tables.find((t) => {
      const tableKey = t.numeric_number || normalizeTableDigitsKey(t.table_number);
      return (
        tableKey === key ||
        t.table_number.toUpperCase() === cleanDigits ||
        t.table_number.toUpperCase() === `T${cleanDigits}`
      );
    }) ?? null
  );
}

/**
 * Extracts a signed table QR token from URL search parameters.
 * Supports either `?qr=<token>` or `?t=<uuid>&v=<int>&sig=<hmacHex>`.
 */
export function buildSignedQrTokenFromSearch(params: URLSearchParams): string | null {
  const composite = params.get('qr')?.trim();
  if (composite) {
    return composite;
  }

  const tableId = params.get('t')?.trim() ?? '';
  const versionRaw = params.get('v')?.trim() ?? '';
  const sig = params.get('sig')?.trim() ?? '';

  if (
    UUID_REGEX.test(tableId) &&
    /^\d+$/.test(versionRaw) &&
    sig.length >= 32 &&
    HEX_REGEX.test(sig)
  ) {
    return `${tableId}:${versionRaw}:${sig}`;
  }
  return null;
}

/** Extracts plain table/outlet/slug params written to NFC or link URLs (if unsigned). */
export function extractUrlTableAndOutlet(params: URLSearchParams): {
  signedQrToken: string | null;
  tableNumberParam: string | null;
  outletIdParam: string | null;
  slugParam: string | null;
} {
  const signedQrToken = buildSignedQrTokenFromSearch(params);
  const rawTable = params.get('table') ?? params.get('tbl') ?? '';
  const tableDigits = sanitizeTableDigits(rawTable);
  const rawOutlet = params.get('outlet') ?? params.get('outlet_id') ?? '';
  const outletIdParam = UUID_REGEX.test(rawOutlet.trim()) ? rawOutlet.trim() : null;
  const rawSlug = params.get('slug') ?? params.get('restaurant') ?? '';
  const slugParam = rawSlug.trim() ? rawSlug.trim().toLowerCase() : null;

  return {
    signedQrToken,
    tableNumberParam: tableDigits || null,
    outletIdParam,
    slugParam,
  };
}

export function loadGuestSession(outletId?: string | null): GuestSessionState | null {
  const sess = safeSessionStorage();
  const local = safeLocalStorage();
  const keys = [
    ...(outletId ? [guestSessionStorageKey(outletId)] : []),
    GUEST_SESSION_STORAGE_KEY,
  ];

  // 1. Prefer sessionStorage (holds short-lived guestSessionToken in current tab)
  if (sess) {
    for (const key of keys) {
      const raw = sess.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as Partial<GuestSessionState>;
        if (
          !parsed?.sessionId ||
          !parsed?.orgId ||
          !parsed?.outletId ||
          !parsed?.tableId ||
          parsed.orgId === 'a0000000-0000-0000-0000-000000000001' ||
          parsed.outletId === 'b0000000-0000-0000-0000-000000000001'
        ) {
          sess.removeItem(key);
          continue;
        }
        if (outletId && parsed.outletId !== outletId) {
          continue;
        }
        if (parsed.guestSessionToken) {
          return {
            sessionId: parsed.sessionId,
            orgId: parsed.orgId,
            outletId: parsed.outletId,
            tableId: parsed.tableId,
            tableNumber: parsed.tableNumber || '',
            guestSessionToken: parsed.guestSessionToken,
            ...(parsed.tempCustomerId ? { tempCustomerId: parsed.tempCustomerId } : {}),
            ...(parsed.qrToken ? { qrToken: parsed.qrToken } : {}),
            ...(parsed.dinerLabel !== undefined ? { dinerLabel: parsed.dinerLabel } : {}),
            ...(parsed.guestNumber !== undefined ? { guestNumber: parsed.guestNumber } : {}),
            ...(parsed.joinCode !== undefined ? { joinCode: parsed.joinCode } : {}),
            ...(parsed.tableSharingMode ? { tableSharingMode: parsed.tableSharingMode } : {}),
            ...(Array.isArray(parsed.activeTables) ? { activeTables: parsed.activeTables } : {}),
          };
        }
      } catch {
        sess.removeItem(key);
      }
    }
  } else {
    // Environments without browser sessionStorage fall back to in-memory map
    for (const key of keys) {
      const hit = inMemoryGuestSessions.get(key);
      if (hit && (!outletId || hit.outletId === outletId)) {
        return hit;
      }
    }
  }

  // 2. Fallback after tab close: load non-token session metadata from localStorage
  // (never persist or trust bearer guestSessionToken from localStorage — HttpOnly df_temp_cust cookie resumes it).
  if (local) {
    for (const key of keys) {
      const raw = local.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as Partial<GuestSessionState>;
        if (
          !parsed?.sessionId ||
          !parsed?.orgId ||
          !parsed?.outletId ||
          !parsed?.tableId ||
          parsed.orgId === 'a0000000-0000-0000-0000-000000000001' ||
          parsed.outletId === 'b0000000-0000-0000-0000-000000000001'
        ) {
          local.removeItem(key);
          continue;
        }
        if (outletId && parsed.outletId !== outletId) {
          continue;
        }
        if ('guestSessionToken' in parsed && parsed.guestSessionToken) {
          const { guestSessionToken: _stripped, ...metaOnly } = parsed;
          local.setItem(key, JSON.stringify(metaOnly));
        }
        return {
          sessionId: parsed.sessionId,
          orgId: parsed.orgId,
          outletId: parsed.outletId,
          tableId: parsed.tableId,
          tableNumber: parsed.tableNumber || '',
          guestSessionToken: '',
          ...(parsed.tempCustomerId ? { tempCustomerId: parsed.tempCustomerId } : {}),
          ...(parsed.qrToken ? { qrToken: parsed.qrToken } : {}),
          ...(parsed.dinerLabel !== undefined ? { dinerLabel: parsed.dinerLabel } : {}),
          ...(parsed.guestNumber !== undefined ? { guestNumber: parsed.guestNumber } : {}),
          ...(parsed.joinCode !== undefined ? { joinCode: parsed.joinCode } : {}),
          ...(parsed.tableSharingMode ? { tableSharingMode: parsed.tableSharingMode } : {}),
          ...(Array.isArray(parsed.activeTables) ? { activeTables: parsed.activeTables } : {}),
        };
      } catch {
        local.removeItem(key);
      }
    }
  }
  return null;
}

export function saveGuestSession(session: GuestSessionState): void {
  const local = safeLocalStorage();
  const sess = safeSessionStorage();
  const serialized = JSON.stringify(session);
  inMemoryGuestSessions.set(GUEST_SESSION_STORAGE_KEY, session);
  if (session.outletId) {
    inMemoryGuestSessions.set(guestSessionStorageKey(session.outletId), session);
  }
  try {
    if (sess) {
      sess.setItem(GUEST_SESSION_STORAGE_KEY, serialized);
      if (session.outletId) {
        sess.setItem(guestSessionStorageKey(session.outletId), serialized);
      }
    }
    if (local) {
      // Security (S3/S5B): strip bearer JWT from localStorage; keep non-sensitive metadata for UX continuity.
      const { guestSessionToken: _omitToken, ...publicMeta } = session;
      const metaSerialized = JSON.stringify(publicMeta);
      local.setItem(GUEST_SESSION_STORAGE_KEY, metaSerialized);
      if (session.outletId) {
        local.setItem(guestSessionStorageKey(session.outletId), metaSerialized);
      }
    }
  } catch {
    // Ignore storage quota errors.
  }
}

export function clearGuestSession(outletId?: string | null): void {
  const local = safeLocalStorage();
  const sess = safeSessionStorage();
  if (outletId) {
    inMemoryGuestSessions.delete(guestSessionStorageKey(outletId));
  } else {
    inMemoryGuestSessions.clear();
  }
  try {
    if (local) {
      local.removeItem(GUEST_SESSION_STORAGE_KEY);
      if (outletId) {
        local.removeItem(guestSessionStorageKey(outletId));
      } else if (typeof local.length === 'number' && typeof local.key === 'function') {
        for (let idx = local.length - 1; idx >= 0; idx -= 1) {
          const k = local.key(idx);
          if (k && k.startsWith(`${GUEST_SESSION_STORAGE_KEY}:`)) {
            local.removeItem(k);
          }
        }
      }
    }
    if (sess) {
      sess.removeItem(GUEST_SESSION_STORAGE_KEY);
      if (outletId) {
        sess.removeItem(guestSessionStorageKey(outletId));
      }
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

export function loadCustomerAuth(): CustomerAuthState | null {
  purgeLegacyCustomerStorage();
  const storage = safeSessionStorage();
  if (!storage) return null;
  const raw = storage.getItem(CUSTOMER_AUTH_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CustomerAuthState>;
    if (!parsed?.accessToken || !parsed?.customerId) return null;
    return { accessToken: parsed.accessToken, customerId: parsed.customerId };
  } catch {
    storage.removeItem(CUSTOMER_AUTH_STORAGE_KEY);
    return null;
  }
}

export function saveCustomerAuth(auth: CustomerAuthState): void {
  purgeLegacyCustomerStorage();
  const storage = safeSessionStorage();
  if (!storage) return;
  storage.setItem(CUSTOMER_AUTH_STORAGE_KEY, JSON.stringify(auth));
}

export function clearCustomerAuth(): void {
  purgeLegacyCustomerStorage();
  const storage = safeSessionStorage();
  if (!storage) return;
  storage.removeItem(CUSTOMER_AUTH_STORAGE_KEY);
}

export function resolveTenantIds(
  session?: GuestSessionState | null,
  options?: { fallbackToDev?: boolean },
): {
  orgId: string;
  outletId: string;
} {
  const active = session ?? loadGuestSession();
  const envOrg = process.env['NEXT_PUBLIC_DEFAULT_ORG_ID'] || '';
  const envOutlet = process.env['NEXT_PUBLIC_DEFAULT_OUTLET_ID'] || '';
  const isDev = process.env.NODE_ENV === 'development';
  const shouldFallbackDev = options?.fallbackToDev ?? isDev;

  const resolvedOrg =
    active?.orgId && active.orgId !== 'a0000000-0000-0000-0000-000000000001'
      ? active.orgId
      : envOrg || (shouldFallbackDev ? DEFAULT_DEV_ORG_ID : '');

  const resolvedOutlet =
    active?.outletId && active.outletId !== 'b0000000-0000-0000-0000-000000000001'
      ? active.outletId
      : envOutlet || (shouldFallbackDev ? DEFAULT_DEV_OUTLET_ID : '');

  return {
    orgId: resolvedOrg,
    outletId: resolvedOutlet,
  };
}

export async function fetchOutletTableDirectory(
  outletId?: string,
  slug?: string,
  options?: { fallbackToDev?: boolean },
): Promise<{
  orgId: string;
  outletId: string;
  tables: OutletTableInfo[];
} | null> {
  try {
    const qs = new URLSearchParams();
    const envDefaultOutlet = process.env['NEXT_PUBLIC_DEFAULT_OUTLET_ID']?.trim();

    // Prioritize explicit outletId -> NEXT_PUBLIC_DEFAULT_OUTLET_ID (or fallbackToDev only when explicitly requested)
    const effectiveOutletId =
      outletId ||
      (envDefaultOutlet && UUID_REGEX.test(envDefaultOutlet) ? envDefaultOutlet : undefined) ||
      (options?.fallbackToDev ? DEFAULT_DEV_OUTLET_ID : undefined);

    if (effectiveOutletId && UUID_REGEX.test(effectiveOutletId)) {
      qs.set('outlet_id', effectiveOutletId);
    }
    if (slug && slug.trim()) {
      qs.set('slug', slug.trim());
    }

    const queryStr = qs.toString();
    const url = queryStr ? `/api/v1/public/tables/directory?${queryStr}` : '/api/v1/public/tables/directory';
    let res = await fetch(url);

    // If query with specific outlet_id failed (e.g. 404 because outlet id changed or is unseeded),
    // automatically retry without query params so backend resolves the default/pilot seeded outlet
    if (!res.ok && queryStr) {
      res = await fetch('/api/v1/public/tables/directory');
    }

    if (!res.ok) return null;
    const data = (await res.json()) as {
      org_id?: string;
      outlet_id?: string;
      tables?: OutletTableInfo[];
    };
    if (!data?.org_id || !Array.isArray(data.tables)) return null;
    return {
      orgId: data.org_id,
      outletId: data.outlet_id || effectiveOutletId || '',
      tables: data.tables,
    };
  } catch {
    return null;
  }
}

async function openPublicSessionPost(
  url: string,
  payload: Record<string, unknown>,
  fallbackError: string,
  extra?: { qrToken?: string; fallbackTableNumber?: string },
): Promise<{ ok: true; session: GuestSessionState } | { ok: false; error: string; code?: string }> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const customerAuth = loadCustomerAuth();
    if (customerAuth?.accessToken) {
      headers['Authorization'] = `Bearer ${customerAuth.accessToken}`;
    }

    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as {
        code?: string;
        detail?: string;
        message?: string;
      };
      return {
        ok: false,
        error: errBody.detail || errBody.message || fallbackError,
        ...(errBody.code ? { code: errBody.code } : {}),
      };
    }
    const data = (await res.json()) as {
      id: string;
      org_id: string;
      outlet_id: string;
      table_id: string;
      table_number?: string;
      floorState?: ActiveTableSummary['floorState'];
      activeTables?: Array<{
        tableId: string;
        tableNumber?: string;
        sessionId: string;
        floorState?: ActiveTableSummary['floorState'];
      }>;
      tempCustomerId?: string;
      guestSessionToken?: string;
      dinerLabel?: string | null;
      guestNumber?: number;
      joinCode?: string | null;
      join_code?: string | null;
      tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL';
      activeDeviceCount?: number;
    };
    if (!data.id || !data.org_id || !data.outlet_id || !data.table_id || !data.guestSessionToken) {
      return { ok: false, error: 'Server did not issue a valid guest session token.' };
    }
    const targetFloorState: ActiveTableSummary['floorState'] = data.floorState ?? 'OCCUPIED';
    const resolvedActiveTables: ActiveTableSummary[] = Array.isArray(data.activeTables) && data.activeTables.length > 0
      ? data.activeTables.map((t) => ({
          tableId: t.tableId,
          tableNumber:
            t.tableNumber ||
            (t.tableId === data.table_id
              ? data.table_number || extra?.fallbackTableNumber || ''
              : ''),
          sessionId: t.sessionId,
          floorState: t.floorState ?? 'OCCUPIED',
        }))
      : [
          {
            tableId: data.table_id,
            tableNumber: data.table_number || extra?.fallbackTableNumber || '',
            sessionId: data.id,
            floorState: targetFloorState,
          },
        ];
    const resolvedJoinCode = data.joinCode ?? data.join_code ?? null;
    const session: GuestSessionState = {
      sessionId: data.id,
      orgId: data.org_id,
      outletId: data.outlet_id,
      tableId: data.table_id,
      tableNumber: data.table_number || extra?.fallbackTableNumber || '',
      guestSessionToken: data.guestSessionToken,
      activeTables: resolvedActiveTables,
      ...(data.tempCustomerId ? { tempCustomerId: data.tempCustomerId } : {}),
      ...(data.dinerLabel !== undefined ? { dinerLabel: data.dinerLabel } : {}),
      ...(data.guestNumber !== undefined ? { guestNumber: data.guestNumber } : {}),
      ...(resolvedJoinCode !== null ? { joinCode: resolvedJoinCode } : {}),
      ...(data.tableSharingMode ? { tableSharingMode: data.tableSharingMode } : {}),
      ...(data.activeDeviceCount !== undefined
        ? { activeDeviceCount: data.activeDeviceCount }
        : {}),
      ...(extra?.qrToken ? { qrToken: extra.qrToken } : {}),
    };
    saveGuestSession(session);
    return { ok: true, session };
  } catch {
    return { ok: false, error: 'Unable to open table session with server.' };
  }
}

export async function openSignedTableSession(
  qrToken: string,
  pax = 2,
): Promise<{ ok: true; session: GuestSessionState } | { ok: false; error: string }> {
  return openPublicSessionPost(
    '/api/v1/public/sessions/open',
    { qr_token: qrToken, pax },
    'Invalid or expired table QR code.',
    { qrToken },
  );
}

export async function openManualTableSession(
  outletId: string | undefined,
  tableNumber: string,
  pax = 2,
  slug?: string,
  joinCode?: string,
): Promise<{ ok: true; session: GuestSessionState } | { ok: false; error: string; code?: string }> {
  const payload: {
    table_number: string;
    pax: number;
    outlet_id?: string;
    slug?: string;
    join_code?: string;
  } = { table_number: tableNumber, pax };
  const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV !== 'production';
  const effectiveOutletId = outletId || (isDev ? DEFAULT_DEV_OUTLET_ID : undefined);
  if (effectiveOutletId && UUID_REGEX.test(effectiveOutletId)) payload.outlet_id = effectiveOutletId;
  if (slug && slug.trim()) payload.slug = slug.trim();
  if (joinCode && joinCode.trim()) payload.join_code = joinCode.trim();
  return openPublicSessionPost(
    '/api/v1/public/sessions/open-manual',
    payload,
    'Wrong table number for this hotel.',
    { fallbackTableNumber: tableNumber },
  );
}

export async function fetchCurrentGuestSessionRemote(): Promise<{
  active: boolean;
  dissolved?: boolean;
  session?: GuestSessionState;
  activeTables?: Array<{ id: string; table_number: string }>;
} | null> {
  try {
    const res = await fetch('/api/v1/public/sessions/me', {
      method: 'GET',
      credentials: 'include',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      active?: boolean;
      dissolved?: boolean;
      tempCustomerId?: string;
      orgId?: string;
      outletId?: string;
      tableId?: string;
      tableNumber?: string;
      sessionId?: string;
      guestSessionToken?: string;
      joinCode?: string | null;
      join_code?: string | null;
      activeTables?: Array<{ id: string; table_number: string }>;
    };
    if (!data.active) {
      if (data.dissolved) {
        clearGuestSession();
      }
      return { active: false, dissolved: Boolean(data.dissolved) };
    }
    if (
      !data.sessionId ||
      !data.orgId ||
      !data.outletId ||
      !data.tableId ||
      !data.guestSessionToken
    ) {
      return { active: false, dissolved: false };
    }
    const resolvedJoinCode = data.joinCode ?? data.join_code ?? null;
    const session: GuestSessionState = {
      sessionId: data.sessionId,
      orgId: data.orgId,
      outletId: data.outletId,
      tableId: data.tableId,
      tableNumber: data.tableNumber || '',
      guestSessionToken: data.guestSessionToken,
      ...(data.tempCustomerId ? { tempCustomerId: data.tempCustomerId } : {}),
      ...(resolvedJoinCode !== null ? { joinCode: resolvedJoinCode } : {}),
    };
    saveGuestSession(session);
    return {
      active: true,
      dissolved: false,
      session,
      activeTables: data.activeTables || [],
    };
  } catch {
    return null;
  }
}

export async function resumeCustomerSessionRemote(
  orgIdHint?: string | null,
): Promise<CustomerSessionResumeResult | null> {
  try {
    const guestSession = loadGuestSession();
    const customerAuth = loadCustomerAuth();
    const { orgId } = resolveTenantIds(guestSession);
    const effectiveOrg = orgIdHint?.trim() || orgId || '';

    const headers: Record<string, string> = {};
    if (effectiveOrg) headers['x-org-id'] = effectiveOrg;
    const bearer = customerAuth?.accessToken || guestSession?.guestSessionToken;
    if (bearer) {
      headers['Authorization'] = `Bearer ${bearer}`;
    }

    const res = await fetch('/api/v1/customer/session/resume', {
      method: 'GET',
      credentials: 'include',
      headers,
    });
    if (!res.ok) return null;

    const data = (await res.json()) as {
      active?: boolean;
      dissolved?: boolean;
      reason?: string;
      orgId?: string;
      outletId?: string;
      tempCustomerId?: string;
      guestSessionToken?: string;
      dinerLabel?: string | null;
      guestNumber?: number;
      joinCode?: string | null;
      join_code?: string | null;
      tableSharingMode?: 'PRIVATE_PARTY' | 'SHARED_COMMUNAL';
      primaryTable?: {
        id?: string;
        tableId?: string;
        table_number?: string;
        tableNumber?: string;
        sessionId?: string;
        session_id?: string;
        floorState?: string;
        floor_state?: string;
        joinCode?: string | null;
        join_code?: string | null;
      } | null;
      activeTables?: Array<{
        id?: string;
        tableId?: string;
        table_number?: string;
        tableNumber?: string;
        sessionId?: string;
        session_id?: string;
        floorState?: string;
        floor_state?: string;
      }>;
      orders?: Array<Record<string, unknown>>;
    };

    const normalizedTables: ActiveTableSummary[] = (data.activeTables || [])
      .map((t) => ({
        tableId: t.tableId || t.id || '',
        tableNumber: t.tableNumber || t.table_number || '',
        sessionId: t.sessionId || t.session_id || '',
        floorState: t.floorState || t.floor_state,
      }))
      .filter((t) => Boolean(t.tableId && t.sessionId));

    const normalizedPrimary: ActiveTableSummary | null = data.primaryTable
      ? {
          tableId: data.primaryTable.tableId || data.primaryTable.id || '',
          tableNumber: data.primaryTable.tableNumber || data.primaryTable.table_number || '',
          sessionId: data.primaryTable.sessionId || data.primaryTable.session_id || '',
          floorState: data.primaryTable.floorState || data.primaryTable.floor_state,
        }
      : normalizedTables[0] ?? null;

    if (!data.active || !normalizedPrimary?.sessionId || !normalizedPrimary.tableId) {
      if (data.dissolved || data.reason === 'ALL_TABLES_CLEANED') {
        clearGuestSession(data.outletId || guestSession?.outletId);
      }
      return {
        active: false,
        dissolved: Boolean(data.dissolved || data.reason === 'ALL_TABLES_CLEANED'),
        reason: data.reason || (data.dissolved ? 'ALL_TABLES_CLEANED' : 'NO_SESSION'),
        orgId: data.orgId,
        outletId: data.outletId,
        primaryTable: null,
        activeTables: [],
        orders: Array.isArray(data.orders) ? data.orders : [],
      };
    }

    const resolvedOrg = data.orgId || guestSession?.orgId || effectiveOrg;
    const resolvedOutlet = data.outletId || guestSession?.outletId || '';
    const resolvedToken = data.guestSessionToken || guestSession?.guestSessionToken || '';
    const resolvedJoinCode =
      data.joinCode ??
      data.join_code ??
      data.primaryTable?.joinCode ??
      data.primaryTable?.join_code ??
      guestSession?.joinCode ??
      null;
    if (resolvedOrg && resolvedOutlet && resolvedToken) {
      saveGuestSession({
        sessionId: normalizedPrimary.sessionId,
        orgId: resolvedOrg,
        outletId: resolvedOutlet,
        tableId: normalizedPrimary.tableId,
        tableNumber: normalizedPrimary.tableNumber,
        guestSessionToken: resolvedToken,
        activeTables: normalizedTables.length > 0 ? normalizedTables : [normalizedPrimary],
        ...(data.tempCustomerId || guestSession?.tempCustomerId
          ? { tempCustomerId: data.tempCustomerId || guestSession?.tempCustomerId }
          : {}),
        ...(data.dinerLabel !== undefined ? { dinerLabel: data.dinerLabel } : {}),
        ...(data.guestNumber !== undefined ? { guestNumber: data.guestNumber } : {}),
        ...(resolvedJoinCode !== null ? { joinCode: resolvedJoinCode } : {}),
        ...(data.tableSharingMode ? { tableSharingMode: data.tableSharingMode } : {}),
      });
    }

    return {
      active: true,
      dissolved: false,
      reason: data.reason || 'ACTIVE',
      orgId: resolvedOrg,
      outletId: resolvedOutlet,
      primaryTable: normalizedPrimary,
      activeTables: normalizedTables.length > 0 ? normalizedTables : [normalizedPrimary],
      dinerLabel: data.dinerLabel ?? null,
      guestNumber: data.guestNumber,
      ...(resolvedJoinCode !== null ? { joinCode: resolvedJoinCode } : {}),
      tableSharingMode: data.tableSharingMode,
      guestSessionToken: resolvedToken,
      tempCustomerId: data.tempCustomerId || guestSession?.tempCustomerId,
      orders: Array.isArray(data.orders) ? data.orders : [],
    };
  } catch {
    return null;
  }
}

export async function refreshCustomerSessionRemote(orgId?: string): Promise<{
  accessToken: string;
  customerId: string;
  phone?: string;
  email?: string | null;
  displayName?: string | null;
  loyaltyPoints?: number;
} | null> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (orgId) headers['x-org-id'] = orgId;
    const res = await fetch('/api/v1/auth/customer/refresh', {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({}),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      accessToken?: string;
      customerId?: string;
      phone?: string;
      email?: string | null;
      displayName?: string | null;
      loyaltyPoints?: number;
    };
    if (!data.accessToken || !data.customerId) return null;
    saveCustomerAuth({ accessToken: data.accessToken, customerId: data.customerId });
    return {
      accessToken: data.accessToken,
      customerId: data.customerId,
      phone: data.phone,
      email: data.email,
      displayName: data.displayName,
      loyaltyPoints: data.loyaltyPoints,
    };
  } catch {
    return null;
  }
}

export async function logoutCustomerRemote(orgId?: string): Promise<void> {
  clearCustomerAuth();
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (orgId) headers['x-org-id'] = orgId;
    await fetch('/api/v1/auth/customer/logout', {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({}),
    });
  } catch {
    // Ignore network failures during logout cleanup.
  }
}

export async function customerApiFetch(
  input: string,
  init: RequestInit = {},
  options: { preferToken?: 'guest' | 'customer'; tokenOverride?: string | null; orgIdOverride?: string } = {},
): Promise<Response> {
  const guestSession = loadGuestSession();
  const customerAuth = loadCustomerAuth();
  const { orgId } = resolveTenantIds(guestSession);
  const effectiveOrg = options.orgIdOverride || orgId;

  const bearer =
    options.tokenOverride ||
    (options.preferToken === 'customer'
      ? customerAuth?.accessToken
      : options.preferToken === 'guest'
      ? guestSession?.guestSessionToken
      : guestSession?.guestSessionToken || customerAuth?.accessToken);

  const headers = new Headers(init.headers);
  if (bearer) {
    headers.set('Authorization', `Bearer ${bearer}`);
  }
  if (effectiveOrg) {
    headers.set('x-org-id', effectiveOrg);
  }
  return fetch(input, {
    ...init,
    credentials: init.credentials ?? 'include',
    headers,
  });
}
