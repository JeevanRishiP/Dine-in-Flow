-- Migration: 0049_service_calls_cancel.sql
-- Purpose: Add customer-initiated CANCELLED lifecycle status and cancelled_at
--          timestamp to service_calls, plus session listing index.
-- Note: Forward-only expand migration. Safe to run idempotently.

DO $$
DECLARE
  v_constraint text;
BEGIN
  SELECT con.conname
  INTO v_constraint
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
  WHERE nsp.nspname = 'public'
    AND rel.relname = 'service_calls'
    AND con.contype = 'c'
    AND pg_get_constraintdef(con.oid) LIKE '%status%';

  IF v_constraint IS NOT NULL THEN
    EXECUTE format('ALTER TABLE service_calls DROP CONSTRAINT %I', v_constraint);
  END IF;
END $$;

ALTER TABLE service_calls
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE service_calls
  DROP CONSTRAINT IF EXISTS service_calls_status_check;

ALTER TABLE service_calls
  ADD CONSTRAINT service_calls_status_check
  CHECK (status IN ('PENDING', 'ACKNOWLEDGED', 'RESOLVED', 'CANCELLED'));

CREATE INDEX IF NOT EXISTS service_calls_session_created_idx
  ON service_calls (session_id, created_at DESC)
  WHERE session_id IS NOT NULL;
