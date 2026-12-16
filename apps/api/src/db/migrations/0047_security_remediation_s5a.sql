-- ============================================================================
-- Migration 0047: Security & Financial Integrity Remediation (S5A)
--
-- Forward-only schema, RLS, and SECURITY DEFINER hardening:
--   1. Persistent DB-backed staff account lockout (failed_login_attempts, locked_until).
--   2. Per-session CSPRNG 4-digit table join_code for occupied-table entry control.
--   3. Tenant org_id + FORCE ROW LEVEL SECURITY on invoice_counters.
--   4. FORCE ROW LEVEL SECURITY on organizations + narrow SECURITY DEFINER helpers.
--
-- Note: Never grant table privileges beyond dineflow_app minimum needs, and never
-- expose secrets, settings JSON, password hashes, or PII from SECURITY DEFINER fns.
-- ============================================================================

-- 1. Persistent DB-backed account lockout columns on staff_users
ALTER TABLE staff_users
  ADD COLUMN IF NOT EXISTS failed_login_attempts int NOT NULL DEFAULT 0
    CHECK (failed_login_attempts >= 0),
  ADD COLUMN IF NOT EXISTS locked_until timestamptz;

-- 2. Occupied-table 4-digit join code on table_sessions
ALTER TABLE table_sessions
  ADD COLUMN IF NOT EXISTS join_code text;

UPDATE table_sessions
SET join_code = LPAD((FLOOR(random() * 10000))::int::text, 4, '0')
WHERE status = 'OPEN' AND join_code IS NULL;

DO $$ BEGIN
  ALTER TABLE table_sessions
    ADD CONSTRAINT table_sessions_join_code_format_chk
    CHECK (join_code IS NULL OR join_code ~ '^[0-9]{4}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3. invoice_counters: add org_id + FORCE ROW LEVEL SECURITY
ALTER TABLE invoice_counters
  ADD COLUMN IF NOT EXISTS org_id uuid REFERENCES organizations (id) ON DELETE CASCADE;

UPDATE invoice_counters ic
SET org_id = o.org_id
FROM outlets o
WHERE o.id = ic.outlet_id
  AND ic.org_id IS NULL;

ALTER TABLE invoice_counters
  ALTER COLUMN org_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS invoice_counters_org_id_idx
  ON invoice_counters (org_id);

ALTER TABLE invoice_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_counters FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON invoice_counters;
CREATE POLICY tenant_isolation ON invoice_counters
  USING (org_id = current_org_id())
  WITH CHECK (org_id = current_org_id());

GRANT SELECT, INSERT, UPDATE ON invoice_counters TO dineflow_app;

-- 4. organizations: FORCE ROW LEVEL SECURITY
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON organizations;
CREATE POLICY tenant_isolation ON organizations
  USING (id = current_org_id())
  WITH CHECK (id = current_org_id());

-- 5. Narrow SECURITY DEFINER helpers (pre-tenant / platform-only metadata)
CREATE OR REPLACE FUNCTION resolve_active_org_for_login(
  p_org_id uuid DEFAULT NULL,
  p_org_slug text DEFAULT NULL
)
RETURNS TABLE (
  id   uuid,
  slug text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.id, o.slug::text AS slug
  FROM organizations o
  WHERE o.is_active = true
    AND (
      (p_org_id IS NOT NULL AND o.id = p_org_id)
      OR (p_org_id IS NULL AND p_org_slug IS NOT NULL AND lower(o.slug::text) = lower(btrim(p_org_slug)))
    )
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION resolve_active_org_for_login(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_active_org_for_login(uuid, text) TO dineflow_app;

CREATE OR REPLACE FUNCTION list_organizations_summary_for_platform()
RETURNS TABLE (
  id        uuid,
  name      text,
  slug      text,
  is_active boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.id, o.name, o.slug::text AS slug, o.is_active
  FROM organizations o
  ORDER BY o.name ASC;
$$;

REVOKE ALL ON FUNCTION list_organizations_summary_for_platform() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_organizations_summary_for_platform() TO dineflow_app;

CREATE OR REPLACE FUNCTION resolve_webhook_target_org(
  p_provider text,
  p_provider_order_id text
)
RETURNS TABLE (
  org_id uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT DISTINCT p.org_id
  FROM payments p
  WHERE p_provider IS NOT NULL
    AND p_provider_order_id IS NOT NULL
    AND btrim(p_provider_order_id) <> ''
    AND p.provider = p_provider
    AND p.provider_order_id = p_provider_order_id
  LIMIT 5;
$$;

REVOKE ALL ON FUNCTION resolve_webhook_target_org(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_webhook_target_org(text, text) TO dineflow_app;
