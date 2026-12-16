-- Migration: 0036_kitchen_stations_kds_recall_and_voids.sql
-- Purpose: Multi-station KDS routing (kitchen_stations + menu_items.station_id +
--          order_items.station_id), KDS item lifecycle timestamps, 15-min recall
--          audit metadata, and post-fire item void tracking.
-- Note: Expand-only forward migration. Safe to run idempotently.

-- ============================================================
-- 1. Kitchen Stations (tenant-scoped, forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS kitchen_stations (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id   UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  name        TEXT        NOT NULL,
  code        TEXT        NOT NULL,
  color_hex   TEXT        NOT NULL DEFAULT '#38bdf8',
  sort_order  INT         NOT NULL DEFAULT 0,
  is_active   BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE kitchen_stations ENABLE ROW LEVEL SECURITY;
ALTER TABLE kitchen_stations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON kitchen_stations;
CREATE POLICY tenant_isolation ON kitchen_stations
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE UNIQUE INDEX IF NOT EXISTS kitchen_stations_outlet_code_uidx
  ON kitchen_stations (outlet_id, LOWER(code));

CREATE INDEX IF NOT EXISTS kitchen_stations_outlet_id_idx
  ON kitchen_stations (outlet_id);

CREATE INDEX IF NOT EXISTS kitchen_stations_org_id_idx
  ON kitchen_stations (org_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON kitchen_stations TO dineflow_app;

-- ============================================================
-- 2. Extend menu_items with optional station assignment
-- ============================================================
ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS station_id UUID REFERENCES kitchen_stations(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS menu_items_station_id_idx
  ON menu_items (station_id);

-- ============================================================
-- 3. Extend order_items with station snapshot, lifecycle timestamps,
--    15-min recall metadata & post-fire void metadata
-- ============================================================
ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS station_id UUID REFERENCES kitchen_stations(id) ON DELETE SET NULL;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS fired_at TIMESTAMPTZ;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS ready_at TIMESTAMPTZ;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS served_at TIMESTAMPTZ;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS bumped_at TIMESTAMPTZ;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS recalled_at TIMESTAMPTZ;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS recalled_by_staff_id UUID REFERENCES staff_users(id) ON DELETE SET NULL;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS voided_by_staff_id UUID REFERENCES staff_users(id) ON DELETE SET NULL;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS void_reason TEXT;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS is_post_fire_void BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS order_items_station_id_idx
  ON order_items (station_id);

CREATE INDEX IF NOT EXISTS order_items_bumped_at_idx
  ON order_items (bumped_at DESC);

CREATE INDEX IF NOT EXISTS order_items_voided_at_idx
  ON order_items (voided_at DESC)
  WHERE voided_at IS NOT NULL;

-- ============================================================
-- 4. Allow reconciliation flags on cash-settled PAID orders even when payment_id is absent
-- ============================================================
ALTER TABLE payment_reconciliation_flags
  ALTER COLUMN payment_id DROP NOT NULL;

GRANT SELECT, INSERT, UPDATE ON order_items TO dineflow_app;
GRANT SELECT, UPDATE ON menu_items TO dineflow_app;
GRANT SELECT, INSERT, UPDATE ON payment_reconciliation_flags TO dineflow_app;
