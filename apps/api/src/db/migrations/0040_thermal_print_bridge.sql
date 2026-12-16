-- Migration: 0040_thermal_print_bridge.sql
-- Purpose: Phase 6 Thermal Print Bridge — outlet-scoped printer_profiles and
--          immutable pull-queue print_jobs (58mm/80mm ESC/POS KOT, GST Receipt, Z-Report).
-- Note: Expand-only forward migration. Safe to run idempotently.

-- ============================================================
-- 1. Create printer_profiles (tenant-scoped, forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS printer_profiles (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                   UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id                UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  station_id               UUID        REFERENCES kitchen_stations(id) ON DELETE SET NULL,
  name                     TEXT        NOT NULL,
  role                     TEXT        NOT NULL CHECK (role IN ('RECEIPT_CASHIER', 'KITCHEN_STATION', 'EXPO_ALL')),
  paper_width              TEXT        NOT NULL DEFAULT 'MM_80' CHECK (paper_width IN ('MM_58', 'MM_80')),
  delivery_mode            TEXT        NOT NULL DEFAULT 'BROWSER_FALLBACK'
                                         CHECK (delivery_mode IN ('BROWSER_FALLBACK', 'LOCAL_BRIDGE_AGENT', 'ESCPOS_DOWNLOAD')),
  agent_identifier         TEXT,
  copies                   INT         NOT NULL DEFAULT 1 CHECK (copies BETWEEN 1 AND 5),
  open_cash_drawer_on_cash BOOLEAN     NOT NULL DEFAULT FALSE,
  cut_paper                BOOLEAN     NOT NULL DEFAULT TRUE,
  header_lines             JSONB       NOT NULL DEFAULT '[]',
  footer_lines             JSONB       NOT NULL DEFAULT '[]',
  is_default               BOOLEAN     NOT NULL DEFAULT FALSE,
  is_active                BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE printer_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE printer_profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON printer_profiles;
CREATE POLICY tenant_isolation ON printer_profiles
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE INDEX IF NOT EXISTS printer_profiles_org_id_idx
  ON printer_profiles (org_id);

CREATE INDEX IF NOT EXISTS printer_profiles_outlet_role_active_idx
  ON printer_profiles (outlet_id, role, is_active);

CREATE INDEX IF NOT EXISTS printer_profiles_station_idx
  ON printer_profiles (station_id)
  WHERE station_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON printer_profiles TO dineflow_app;

-- ============================================================
-- 2. Create print_jobs (tenant-scoped pull queue, NO DELETE grant)
-- ============================================================
CREATE TABLE IF NOT EXISTS print_jobs (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id            UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  printer_profile_id   UUID        REFERENCES printer_profiles(id) ON DELETE SET NULL,
  document_type        TEXT        NOT NULL CHECK (document_type IN ('GST_RECEIPT', 'KITCHEN_KOT', 'Z_REPORT')),
  paper_width          TEXT        NOT NULL DEFAULT 'MM_80' CHECK (paper_width IN ('MM_58', 'MM_80')),
  reference_type       TEXT        NOT NULL,
  reference_id         UUID        NOT NULL,
  reprint_number       INT         NOT NULL DEFAULT 0 CHECK (reprint_number >= 0),
  status               TEXT        NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'CLAIMED', 'PRINTED', 'FAILED')),
  escpos_base64        TEXT        NOT NULL,
  preview_text         TEXT        NOT NULL,
  structured_payload   JSONB       NOT NULL DEFAULT '{}',
  requested_by_staff_id UUID       REFERENCES staff_users(id) ON DELETE SET NULL,
  claimed_by_agent     TEXT,
  claimed_at           TIMESTAMPTZ,
  printed_at           TIMESTAMPTZ,
  failed_reason        TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE print_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE print_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON print_jobs;
CREATE POLICY tenant_isolation ON print_jobs
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE INDEX IF NOT EXISTS print_jobs_org_id_idx
  ON print_jobs (org_id);

CREATE INDEX IF NOT EXISTS print_jobs_outlet_status_created_idx
  ON print_jobs (outlet_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS print_jobs_reference_lookup_idx
  ON print_jobs (reference_type, reference_id, document_type, created_at DESC);

-- Immutable print audit log + bridge queue: SELECT, INSERT, UPDATE only (NO DELETE)
GRANT SELECT, INSERT, UPDATE ON print_jobs TO dineflow_app;
