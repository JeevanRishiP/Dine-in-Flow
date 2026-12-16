-- Migration: 0039_cashier_shifts_and_z_reports.sql
-- Purpose: Phase 5 Cashier Shift Float Management, append-only Cash Drawer Movements,
--          and End-of-Day Z-Report Snapshots with strict one-open-shift-per-outlet concurrency guard.
-- Note: Expand-only forward migration. Safe to run idempotently.

-- ============================================================
-- 1. Create cashier_shifts (tenant-scoped, forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS cashier_shifts (
  id                     UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                 UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id              UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  shift_number           INT         NOT NULL CHECK (shift_number >= 1),
  status                 TEXT        NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  opened_by_staff_id     UUID        NOT NULL REFERENCES staff_users(id),
  opened_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  opening_float_paise    BIGINT      NOT NULL DEFAULT 0 CHECK (opening_float_paise >= 0),
  opening_notes          TEXT,
  closed_by_staff_id     UUID        REFERENCES staff_users(id),
  closed_at              TIMESTAMPTZ,
  expected_cash_paise    BIGINT,
  counted_cash_paise     BIGINT      CHECK (counted_cash_paise IS NULL OR counted_cash_paise >= 0),
  variance_paise         BIGINT,
  closing_notes          TEXT,
  denomination_breakdown JSONB,
  z_report_snapshot      JSONB,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE cashier_shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cashier_shifts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON cashier_shifts;
CREATE POLICY tenant_isolation ON cashier_shifts
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE INDEX IF NOT EXISTS cashier_shifts_org_id_idx
  ON cashier_shifts (org_id);

CREATE INDEX IF NOT EXISTS cashier_shifts_outlet_opened_idx
  ON cashier_shifts (outlet_id, opened_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS cashier_shifts_one_open_per_outlet_idx
  ON cashier_shifts (outlet_id)
  WHERE status = 'OPEN';

GRANT SELECT, INSERT, UPDATE ON cashier_shifts TO dineflow_app;

-- ============================================================
-- 2. Create cash_drawer_movements (append-only, forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS cash_drawer_movements (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id      UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  shift_id       UUID        NOT NULL REFERENCES cashier_shifts(id) ON DELETE CASCADE,
  movement_type  TEXT        NOT NULL CHECK (movement_type IN ('FLOAT_TOP_UP', 'SAFE_DROP', 'PETTY_CASH_OUT')),
  amount_paise   BIGINT      NOT NULL CHECK (amount_paise > 0),
  reason         TEXT        NOT NULL,
  actor_staff_id UUID        NOT NULL REFERENCES staff_users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE cash_drawer_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_drawer_movements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON cash_drawer_movements;
CREATE POLICY tenant_isolation ON cash_drawer_movements
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE INDEX IF NOT EXISTS cash_drawer_movements_org_id_idx
  ON cash_drawer_movements (org_id);

CREATE INDEX IF NOT EXISTS cash_drawer_movements_shift_created_idx
  ON cash_drawer_movements (shift_id, created_at ASC);

-- Strictly append-only ledger: grant SELECT + INSERT only (never UPDATE or DELETE)
GRANT SELECT, INSERT ON cash_drawer_movements TO dineflow_app;
