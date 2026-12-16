-- Migration: 0044_communal_table_mode_and_persistent_sessions.sql
-- Purpose: Support configurable outlet table_sharing_mode (PRIVATE_PARTY vs SHARED_COMMUNAL),
--          explicit customer_id/temp_customer_id columns + ACTIVE/CLEARED lifecycle & last_seen_at
--          on table_session_participants for live device tracking, persistent cross-tab resume,
--          and independent communal guest settlement/clearance.
-- Forward-only expand migration (AGENTS §2 rule 14). Safe to run idempotently.

-- ============================================================
-- 1. Extend outlets with table_sharing_mode
-- ============================================================
ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS table_sharing_mode TEXT NOT NULL DEFAULT 'PRIVATE_PARTY';

ALTER TABLE outlets DROP CONSTRAINT IF EXISTS outlets_table_sharing_mode_check;
ALTER TABLE outlets
  ADD CONSTRAINT outlets_table_sharing_mode_check
  CHECK (table_sharing_mode IN ('PRIVATE_PARTY', 'SHARED_COMMUNAL'));

-- ============================================================
-- 2. Extend table_session_participants with explicit IDs + lifecycle
-- ============================================================
ALTER TABLE table_session_participants
  ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS temp_customer_id UUID REFERENCES temp_customers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE table_session_participants DROP CONSTRAINT IF EXISTS table_session_participants_status_check;
ALTER TABLE table_session_participants
  ADD CONSTRAINT table_session_participants_status_check
  CHECK (status IN ('ACTIVE', 'CLEARED'));

-- Backfill customer_id and temp_customer_id from diner_key safely (preserving FK integrity)
UPDATE table_session_participants tsp
SET customer_id = c.id
FROM customers c
WHERE tsp.customer_id IS NULL
  AND tsp.diner_key LIKE 'customer:%'
  AND SUBSTRING(tsp.diner_key FROM 10) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND c.id = SUBSTRING(tsp.diner_key FROM 10)::uuid
  AND c.org_id = tsp.org_id;

UPDATE table_session_participants tsp
SET temp_customer_id = tc.id
FROM temp_customers tc
WHERE tsp.temp_customer_id IS NULL
  AND tsp.diner_key LIKE 'temp:%'
  AND SUBSTRING(tsp.diner_key FROM 6) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND tc.id = SUBSTRING(tsp.diner_key FROM 6)::uuid
  AND tc.org_id = tsp.org_id;

-- Ensure participants on already-closed sessions reflect CLEARED lifecycle status
UPDATE table_session_participants tsp
SET status = 'CLEARED',
    cleared_at = COALESCE(tsp.cleared_at, ts.closed_at, tsp.updated_at, NOW())
FROM table_sessions ts
WHERE ts.id = tsp.table_session_id
  AND ts.org_id = tsp.org_id
  AND ts.status <> 'OPEN'
  AND tsp.status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS table_session_participants_session_status_idx
  ON table_session_participants (table_session_id, status);

CREATE INDEX IF NOT EXISTS table_session_participants_customer_status_idx
  ON table_session_participants (customer_id, status)
  WHERE customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS table_session_participants_temp_status_idx
  ON table_session_participants (temp_customer_id, status)
  WHERE temp_customer_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON table_session_participants TO dineflow_app;
