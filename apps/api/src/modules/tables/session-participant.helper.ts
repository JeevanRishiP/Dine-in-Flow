import type { PoolClient } from 'pg';

export function sanitizeGuestDisplayLabel(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 40).trim() || null;
}

export function buildParticipantDinerKey(params: {
  customerId?: string | null;
  tempCustomerId?: string | null;
  dinerId?: string | null;
}): string | null {
  if (params.customerId) return `customer:${params.customerId}`;
  if (params.tempCustomerId) return `temp:${params.tempCustomerId}`;
  const rawDiner = params.dinerId?.trim();
  if (rawDiner) return `diner:${rawDiner}`;
  return null;
}

export interface UpsertSessionParticipantResult {
  id?: string;
  dinerKey: string;
  guestNumber: number;
  displayLabel: string;
  customerId: string | null;
  tempCustomerId: string | null;
  status: 'ACTIVE' | 'CLEARED';
}

export async function countActiveSessionDevicesInTx(
  db: PoolClient,
  orgId: string,
  sessionId: string,
): Promise<number> {
  const res = await db.query<{ cnt: number | string }>(
    `SELECT COUNT(*)::int AS cnt
     FROM table_session_participants
     WHERE table_session_id = $1 AND org_id = $2 AND status = 'ACTIVE'`,
    [sessionId, orgId],
  );
  const raw = res?.rows?.[0]?.cnt;
  if (raw === undefined || raw === null) {
    return 1;
  }
  return Math.max(0, Number(raw));
}

/**
 * Atomically registers or updates a diner in `table_session_participants`.
 * Serializes on the parent `table_sessions` row (`FOR UPDATE`) when requested
 * so sequential `guest_number` values (1, 2, 3...) never collide under concurrent joins/orders.
 */
export async function upsertSessionParticipantInTx(
  db: PoolClient,
  params: {
    orgId: string;
    outletId: string;
    sessionId: string;
    customerId?: string | null;
    tempCustomerId?: string | null;
    fallbackDinerId?: string | null;
    explicitLabel?: string | null;
    lockSession?: boolean;
  },
): Promise<UpsertSessionParticipantResult | null> {
  const {
    orgId,
    outletId,
    sessionId,
    customerId,
    tempCustomerId,
    fallbackDinerId,
    explicitLabel,
    lockSession = false,
  } = params;

  const dinerKey = buildParticipantDinerKey({
    customerId,
    tempCustomerId,
    dinerId: fallbackDinerId,
  });
  if (!dinerKey) return null;

  if (lockSession) {
    await db.query(
      `SELECT id FROM table_sessions WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [sessionId, orgId],
    );
  }

  const sanitizedExplicit = sanitizeGuestDisplayLabel(explicitLabel);

  // If a diner first joined anonymously (temp:<id>) and later authenticated on the same table session,
  // promote their existing participant row cleanly so their sequential guest_number is preserved.
  const tempKey = tempCustomerId ? `temp:${tempCustomerId}` : null;
  const { rows: existingRows } = await db.query<{
    id: string;
    diner_key: string;
    guest_number: number;
    display_label: string;
    customer_id?: string | null;
    temp_customer_id?: string | null;
    status?: string | null;
  }>(
    tempKey && customerId
      ? `SELECT id, diner_key, guest_number, display_label, customer_id, temp_customer_id, status
         FROM table_session_participants
         WHERE table_session_id = $1 AND org_id = $2 AND diner_key IN ($3, $4)
         ORDER BY (diner_key = $3) DESC
         LIMIT 1`
      : `SELECT id, diner_key, guest_number, display_label, customer_id, temp_customer_id, status
         FROM table_session_participants
         WHERE table_session_id = $1 AND org_id = $2 AND diner_key = $3
         LIMIT 1`,
    tempKey && customerId
      ? [sessionId, orgId, dinerKey, tempKey]
      : [sessionId, orgId, dinerKey],
  );

  const existing = existingRows[0];
  if (existing) {
    const nextLabel = sanitizedExplicit ?? existing.display_label;
    await db.query(
      `UPDATE table_session_participants
       SET diner_key = $1,
           display_label = $2,
           status = 'ACTIVE',
           cleared_at = NULL,
           last_seen_at = now(),
           customer_id = COALESCE($5, customer_id),
           temp_customer_id = COALESCE($6, temp_customer_id),
           updated_at = now()
       WHERE id = $3 AND org_id = $4`,
      [dinerKey, nextLabel, existing.id, orgId, customerId ?? null, tempCustomerId ?? null],
    );
    return {
      id: existing.id,
      dinerKey,
      guestNumber: Number(existing.guest_number),
      displayLabel: nextLabel,
      customerId: customerId ?? existing.customer_id ?? null,
      tempCustomerId: tempCustomerId ?? existing.temp_customer_id ?? null,
      status: 'ACTIVE',
    };
  }

  const { rows: maxRows } = await db.query<{ next_num: number }>(
    `SELECT COALESCE(MAX(guest_number), 0)::int + 1 AS next_num
     FROM table_session_participants
     WHERE table_session_id = $1 AND org_id = $2`,
    [sessionId, orgId],
  );
  const nextGuestNumber = Number(maxRows[0]?.next_num ?? 1);
  const resolvedLabel = sanitizedExplicit ?? `Guest ${nextGuestNumber}`;

  const { rows: insertedRows } = await db.query<{
    id?: string;
    guest_number: number;
    display_label: string;
  }>(
    `INSERT INTO table_session_participants (
       org_id, outlet_id, table_session_id, diner_key, guest_number, display_label,
       customer_id, temp_customer_id, status, last_seen_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $8, $9, 'ACTIVE', now())
     ON CONFLICT (table_session_id, diner_key)
     DO UPDATE SET
       display_label = COALESCE($7, table_session_participants.display_label),
       customer_id = COALESCE($8, table_session_participants.customer_id),
       temp_customer_id = COALESCE($9, table_session_participants.temp_customer_id),
       status = 'ACTIVE',
       cleared_at = NULL,
       last_seen_at = now(),
       updated_at = now()
     RETURNING id, guest_number, display_label`,
    [
      orgId,
      outletId,
      sessionId,
      dinerKey,
      nextGuestNumber,
      resolvedLabel,
      sanitizedExplicit,
      customerId ?? null,
      tempCustomerId ?? null,
    ],
  );

  return {
    id: insertedRows[0]?.id,
    dinerKey,
    guestNumber: Number(insertedRows[0]?.guest_number ?? nextGuestNumber),
    displayLabel: insertedRows[0]?.display_label ?? resolvedLabel,
    customerId: customerId ?? null,
    tempCustomerId: tempCustomerId ?? null,
    status: 'ACTIVE',
  };
}
