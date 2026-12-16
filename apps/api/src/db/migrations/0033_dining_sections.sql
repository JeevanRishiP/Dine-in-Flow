-- 0033_dining_sections.sql
-- Multi-tenant, outlet-scoped dining sections replacing hardcoded UI options

CREATE TABLE IF NOT EXISTS dining_sections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  sort_order INT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_dining_sections_org_outlet_sort
  ON dining_sections (org_id, outlet_id, sort_order, name);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dining_sections_outlet_name_active
  ON dining_sections (outlet_id, lower(btrim(name)))
  WHERE is_active = true;

ALTER TABLE dining_sections ENABLE ROW LEVEL SECURITY;
ALTER TABLE dining_sections FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON dining_sections;
CREATE POLICY tenant_isolation ON dining_sections
  USING (org_id = current_org_id())
  WITH CHECK (org_id = current_org_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON dining_sections TO dineflow_app;

-- Backfill existing active table sections per outlet
INSERT INTO dining_sections (org_id, outlet_id, name, sort_order)
SELECT DISTINCT org_id, outlet_id, btrim(section), 0
FROM tables
WHERE section IS NOT NULL
  AND btrim(section) <> ''
  AND is_active = true
ON CONFLICT (outlet_id, lower(btrim(name))) WHERE is_active = true DO NOTHING;
