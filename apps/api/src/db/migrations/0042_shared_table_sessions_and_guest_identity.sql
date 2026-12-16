-- Migration: 0042_shared_table_sessions_and_guest_identity.sql
-- Note: Sequenced at 0042 because 0041_combo_item_decomposition.sql already exists.
-- Purpose: Enforce one OPEN table_session per physical table (eliminating multi-phone
--          split-brain sessions) and create table_session_participants for deterministic
--          Guest 1 / Guest 2 / named diner identity on shared tables.
-- Forward-only expand migration (AGENTS §2 rule 14). Safe to run idempotently.

-- ============================================================
-- 1. Reconcile duplicate OPEN sessions on the same table_id
-- ============================================================
DO $$
DECLARE
  rec RECORD;
BEGIN
  -- Move orders/splits/tenders from older duplicate OPEN sessions onto the surviving canonical session
  FOR rec IN
    WITH ranked_open AS (
      SELECT
        ts.id,
        ts.org_id,
        ts.table_id,
        FIRST_VALUE(ts.id) OVER (
          PARTITION BY ts.table_id
          ORDER BY (ts.id = t.active_session_id) DESC NULLS LAST, ts.opened_at DESC, ts.id DESC
        ) AS keeper_id,
        ROW_NUMBER() OVER (
          PARTITION BY ts.table_id
          ORDER BY (ts.id = t.active_session_id) DESC NULLS LAST, ts.opened_at DESC, ts.id DESC
        ) AS rn
      FROM table_sessions ts
      JOIN tables t ON t.id = ts.table_id AND t.org_id = ts.org_id
      WHERE ts.status = 'OPEN'
    )
    SELECT id AS dup_id, keeper_id, org_id, table_id
    FROM ranked_open
    WHERE rn > 1
  LOOP
    UPDATE orders
    SET session_id = rec.keeper_id, updated_at = NOW()
    WHERE org_id = rec.org_id AND session_id = rec.dup_id;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'bill_splits') THEN
      UPDATE bill_splits
      SET table_session_id = rec.keeper_id, updated_at = NOW()
      WHERE org_id = rec.org_id AND table_session_id = rec.dup_id;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'payment_tenders') THEN
      UPDATE payment_tenders
      SET table_session_id = rec.keeper_id
      WHERE org_id = rec.org_id AND table_session_id = rec.dup_id;
    END IF;

    UPDATE table_sessions
    SET status = 'CLOSED', closed_at = COALESCE(closed_at, NOW()), updated_at = NOW()
    WHERE id = rec.dup_id AND status = 'OPEN';
  END LOOP;

  -- Ensure tables.active_session_id points to the canonical OPEN session when active_session_id is missing or stale
  UPDATE tables t
  SET active_session_id = ts.id,
      updated_at = NOW()
  FROM table_sessions ts
  WHERE ts.table_id = t.id
    AND ts.org_id = t.org_id
    AND ts.status = 'OPEN'
    AND (t.active_session_id IS NULL OR t.active_session_id IS DISTINCT FROM ts.id);
END $$;

DROP INDEX IF EXISTS table_sessions_one_open_per_table_idx;
CREATE UNIQUE INDEX IF NOT EXISTS table_sessions_one_open_per_table_idx
  ON table_sessions (table_id)
  WHERE status = 'OPEN';

-- ============================================================
-- 2. Create table_session_participants (tenant-scoped, forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS table_session_participants (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id         UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  table_session_id  UUID        NOT NULL REFERENCES table_sessions(id) ON DELETE CASCADE,
  diner_key         TEXT        NOT NULL,
  guest_number      INT         NOT NULL CHECK (guest_number >= 1),
  display_label     TEXT        NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT table_session_participants_session_diner_uq UNIQUE (table_session_id, diner_key),
  CONSTRAINT table_session_participants_session_guest_num_uq UNIQUE (table_session_id, guest_number)
);

ALTER TABLE table_session_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE table_session_participants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON table_session_participants;
CREATE POLICY tenant_isolation ON table_session_participants
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE INDEX IF NOT EXISTS table_session_participants_org_id_idx
  ON table_session_participants (org_id);

CREATE INDEX IF NOT EXISTS table_session_participants_session_idx
  ON table_session_participants (table_session_id);

GRANT SELECT, INSERT, UPDATE ON table_session_participants TO dineflow_app;

-- ============================================================
-- 3. Backfill participants for currently OPEN sessions cleanly
-- ============================================================
WITH seed_candidates AS (
  SELECT
    ts.org_id,
    ts.outlet_id,
    ts.id AS table_session_id,
    CASE
      WHEN ts.customer_id IS NOT NULL THEN 'customer:' || ts.customer_id::text
      WHEN ts.temp_customer_id IS NOT NULL THEN 'temp:' || ts.temp_customer_id::text
      ELSE NULL
    END AS diner_key,
    ts.opened_at AS first_seen_at,
    NULL::text AS existing_label
  FROM table_sessions ts
  WHERE ts.status = 'OPEN'
    AND (ts.customer_id IS NOT NULL OR ts.temp_customer_id IS NOT NULL)
  UNION ALL
  SELECT
    o.org_id,
    o.outlet_id,
    o.session_id AS table_session_id,
    CASE
      WHEN o.customer_id IS NOT NULL THEN 'customer:' || o.customer_id::text
      WHEN o.temp_customer_id IS NOT NULL THEN 'temp:' || o.temp_customer_id::text
      WHEN o.diner_id IS NOT NULL AND o.diner_id <> '' THEN 'diner:' || o.diner_id
      ELSE NULL
    END AS diner_key,
    o.created_at AS first_seen_at,
    NULLIF(BTRIM(o.diner_label), '') AS existing_label
  FROM orders o
  JOIN table_sessions ts ON ts.id = o.session_id AND ts.org_id = o.org_id
  WHERE ts.status = 'OPEN'
    AND o.status NOT IN ('CANCELLED', 'PAYMENT_EXPIRED')
),
dedup_candidates AS (
  SELECT
    org_id,
    outlet_id,
    table_session_id,
    diner_key,
    MIN(first_seen_at) AS first_seen_at,
    (ARRAY_AGG(existing_label ORDER BY first_seen_at DESC) FILTER (WHERE existing_label IS NOT NULL))[1] AS preferred_label
  FROM seed_candidates
  WHERE diner_key IS NOT NULL
  GROUP BY org_id, outlet_id, table_session_id, diner_key
),
numbered_candidates AS (
  SELECT
    dc.*,
    ROW_NUMBER() OVER (PARTITION BY dc.table_session_id ORDER BY dc.first_seen_at ASC, dc.diner_key ASC)::int AS seq_num
  FROM dedup_candidates dc
  WHERE NOT EXISTS (
    SELECT 1
    FROM table_session_participants existing
    WHERE existing.table_session_id = dc.table_session_id
  )
)
INSERT INTO table_session_participants (
  org_id,
  outlet_id,
  table_session_id,
  diner_key,
  guest_number,
  display_label
)
SELECT
  nc.org_id,
  nc.outlet_id,
  nc.table_session_id,
  nc.diner_key,
  nc.seq_num,
  COALESCE(nc.preferred_label, 'Guest ' || nc.seq_num::text)
FROM numbered_candidates nc
ON CONFLICT DO NOTHING;
