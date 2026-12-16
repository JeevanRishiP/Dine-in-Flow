-- Migration: 0048_service_calls.sql
-- Purpose: Real-time diner waiter/service call requests ("Call Waiter") with
--          multi-select quick reasons, custom message, and Captain/Waiter
--          acknowledge + resolve workflow.
-- Note: Expand-only forward migration. Safe to run idempotently.

CREATE TABLE IF NOT EXISTS service_calls (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                   UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id                UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  table_id                 UUID        NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
  session_id               UUID        REFERENCES table_sessions(id) ON DELETE SET NULL,
  table_number             TEXT        NOT NULL,
  section                  TEXT,
  customer_id              UUID        REFERENCES customers(id) ON DELETE SET NULL,
  temp_customer_id         UUID        REFERENCES temp_customers(id) ON DELETE SET NULL,
  diner_label              TEXT,
  reasons                  TEXT[]      NOT NULL DEFAULT ARRAY[]::TEXT[],
  reason                   TEXT        NOT NULL,
  message                  TEXT,
  status                   TEXT        NOT NULL DEFAULT 'PENDING'
                                       CHECK (status IN ('PENDING', 'ACKNOWLEDGED', 'RESOLVED')),
  acknowledged_by_staff_id UUID        REFERENCES staff_users(id) ON DELETE SET NULL,
  acknowledged_at          TIMESTAMPTZ,
  resolved_by_staff_id     UUID        REFERENCES staff_users(id) ON DELETE SET NULL,
  resolved_at              TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS service_calls_org_id_idx
  ON service_calls (org_id);

CREATE INDEX IF NOT EXISTS service_calls_outlet_status_created_idx
  ON service_calls (outlet_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS service_calls_session_id_idx
  ON service_calls (session_id)
  WHERE session_id IS NOT NULL;

ALTER TABLE service_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_calls FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON service_calls;
CREATE POLICY tenant_isolation ON service_calls
  USING (org_id = current_org_id())
  WITH CHECK (org_id = current_org_id());

GRANT SELECT, INSERT, UPDATE ON service_calls TO dineflow_app;
