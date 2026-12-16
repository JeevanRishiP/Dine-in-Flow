-- Migration: 0035_floor_state_machine_and_table_ops.sql
-- Purpose: Visual floor-plan state machine columns on tables (floor_state, state_changed_at,
--          active_session_id, merged_into_table_id) and per-outlet attention SLA thresholds.
-- Note: Expand-only forward migration. Safe to run idempotently.

-- ============================================================
-- 1. Extend tables with floor state machine & merge topology
-- ============================================================
ALTER TABLE tables
  ADD COLUMN IF NOT EXISTS floor_state TEXT NOT NULL DEFAULT 'AVAILABLE';

ALTER TABLE tables DROP CONSTRAINT IF EXISTS tables_floor_state_check;
ALTER TABLE tables ADD CONSTRAINT tables_floor_state_check
  CHECK (floor_state IN ('AVAILABLE', 'OCCUPIED', 'BILL_REQUESTED', 'DIRTY', 'RESERVED'));

ALTER TABLE tables
  ADD COLUMN IF NOT EXISTS state_changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE tables
  ADD COLUMN IF NOT EXISTS active_session_id UUID REFERENCES table_sessions(id) ON DELETE SET NULL;

ALTER TABLE tables
  ADD COLUMN IF NOT EXISTS merged_into_table_id UUID REFERENCES tables(id) ON DELETE SET NULL;

ALTER TABLE tables DROP CONSTRAINT IF EXISTS tables_merged_not_self_check;
ALTER TABLE tables ADD CONSTRAINT tables_merged_not_self_check
  CHECK (merged_into_table_id IS NULL OR merged_into_table_id <> id);

-- Backfill existing OPEN table_sessions into OCCUPIED + active_session_id
WITH latest_open_sessions AS (
  SELECT DISTINCT ON (table_id) id, table_id, opened_at
  FROM table_sessions
  WHERE status = 'OPEN'
  ORDER BY table_id, opened_at DESC
)
UPDATE tables t
SET floor_state = 'OCCUPIED',
    active_session_id = los.id,
    state_changed_at = COALESCE(los.opened_at, t.state_changed_at, NOW())
FROM latest_open_sessions los
WHERE t.id = los.table_id
  AND t.floor_state = 'AVAILABLE'
  AND t.active_session_id IS NULL;

CREATE INDEX IF NOT EXISTS tables_outlet_floor_state_idx
  ON tables (outlet_id, floor_state);

CREATE INDEX IF NOT EXISTS tables_merged_into_idx
  ON tables (merged_into_table_id);

-- ============================================================
-- 2. Extend outlets with configurable attention SLA thresholds
-- ============================================================
ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS attention_threshold_minutes INT NOT NULL DEFAULT 45;

ALTER TABLE outlets DROP CONSTRAINT IF EXISTS outlets_attention_threshold_check;
ALTER TABLE outlets ADD CONSTRAINT outlets_attention_threshold_check
  CHECK (attention_threshold_minutes BETWEEN 5 AND 360);

ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS bill_attention_threshold_minutes INT NOT NULL DEFAULT 15;

ALTER TABLE outlets DROP CONSTRAINT IF EXISTS outlets_bill_attention_threshold_check;
ALTER TABLE outlets ADD CONSTRAINT outlets_bill_attention_threshold_check
  CHECK (bill_attention_threshold_minutes BETWEEN 1 AND 180);

-- ============================================================
-- 3. Explicit privilege preservation for dineflow_app
-- ============================================================
GRANT SELECT, INSERT, UPDATE ON tables TO dineflow_app;
GRANT SELECT, UPDATE ON outlets TO dineflow_app;
