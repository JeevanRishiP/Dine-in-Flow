-- Migration: 0037_owner_red_flag_alerts.sql
-- Purpose: Outlet-configurable operational red-flag thresholds and alert
--          acknowledgement/resolution tracking with forced RLS for Phase 3.
-- Note: Expand-only forward migration. Safe to run idempotently.

-- ============================================================
-- 1. Per-outlet alert thresholds (tenant-scoped, forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS outlet_alert_thresholds (
  id                              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                          UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id                       UUID        UNIQUE NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  unstarted_kot_minutes           INT         NOT NULL DEFAULT 7 CHECK (unstarted_kot_minutes BETWEEN 1 AND 120),
  prep_sla_breach_multiplier_bps  INT         NOT NULL DEFAULT 10000 CHECK (prep_sla_breach_multiplier_bps BETWEEN 5000 AND 30000),
  post_fire_void_spike_count      INT         NOT NULL DEFAULT 3 CHECK (post_fire_void_spike_count BETWEEN 1 AND 100),
  post_fire_void_value_spike_paise BIGINT     NOT NULL DEFAULT 100000 CHECK (post_fire_void_value_spike_paise >= 0),
  prolonged_occupancy_minutes     INT         NOT NULL DEFAULT 45 CHECK (prolonged_occupancy_minutes BETWEEN 5 AND 360),
  unclosed_bill_minutes           INT         NOT NULL DEFAULT 15 CHECK (unclosed_bill_minutes BETWEEN 1 AND 180),
  updated_by_staff_id             UUID        REFERENCES staff_users(id) ON DELETE SET NULL,
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE outlet_alert_thresholds ENABLE ROW LEVEL SECURITY;
ALTER TABLE outlet_alert_thresholds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON outlet_alert_thresholds;
CREATE POLICY tenant_isolation ON outlet_alert_thresholds
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE INDEX IF NOT EXISTS outlet_alert_thresholds_org_id_idx
  ON outlet_alert_thresholds (org_id);

GRANT SELECT, INSERT, UPDATE ON outlet_alert_thresholds TO dineflow_app;

-- ============================================================
-- 2. Operational alert acknowledgements & resolutions (forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS operational_alert_acknowledgements (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id       UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  alert_key       TEXT        NOT NULL,
  alert_type      TEXT        NOT NULL,
  severity        TEXT        NOT NULL CHECK (severity IN ('WARNING', 'CRITICAL')),
  status          TEXT        NOT NULL CHECK (status IN ('ACKNOWLEDGED', 'RESOLVED')),
  actor_staff_id  UUID        NOT NULL REFERENCES staff_users(id),
  notes           TEXT,
  snapshot        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE operational_alert_acknowledgements ENABLE ROW LEVEL SECURITY;
ALTER TABLE operational_alert_acknowledgements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON operational_alert_acknowledgements;
CREATE POLICY tenant_isolation ON operational_alert_acknowledgements
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE UNIQUE INDEX IF NOT EXISTS operational_alert_acks_outlet_key_uidx
  ON operational_alert_acknowledgements (outlet_id, alert_key);

CREATE INDEX IF NOT EXISTS operational_alert_acks_org_id_idx
  ON operational_alert_acknowledgements (org_id);

CREATE INDEX IF NOT EXISTS operational_alert_acks_outlet_status_idx
  ON operational_alert_acknowledgements (outlet_id, status, updated_at DESC);

GRANT SELECT, INSERT, UPDATE ON operational_alert_acknowledgements TO dineflow_app;

-- ============================================================
-- 3. Partial index on active kitchen items to keep on-demand red-flag scans instant
-- ============================================================
CREATE INDEX IF NOT EXISTS order_items_active_kitchen_idx
  ON order_items (org_id, status)
  WHERE status IN ('PENDING', 'CONFIRMED', 'PREPARING');
