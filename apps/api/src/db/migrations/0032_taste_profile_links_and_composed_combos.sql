-- ============================================================================
-- Migration 0032: Taste Profile Links & Database-Composed Combos
--
-- Security & Tenancy Invariants (AGENTS §2):
--  - Rule 1: Integer paise minor units only.
--  - Rule 3: Every tenant table has org_id and forced RLS.
--  - Rule 14: Expand -> migrate -> contract. Forward-only SQL.
-- ============================================================================

-- 1. Preference taxonomy links on customizations
ALTER TABLE modifier_groups
  ADD COLUMN IF NOT EXISTS preference_key TEXT NULL;

ALTER TABLE modifier_groups DROP CONSTRAINT IF EXISTS modifier_groups_preference_key_check;
ALTER TABLE modifier_groups ADD CONSTRAINT modifier_groups_preference_key_check
  CHECK (
    preference_key IS NULL OR preference_key IN (
      'SPICE_LEVEL',
      'OIL_LEVEL',
      'BUTTER_FINISHING',
      'SERVING_TEMP',
      'SWEETNESS_LEVEL',
      'NO_ONION_GARLIC',
      'EXTRA_ONION',
      'LESS_SALT',
      'CORIANDER_PREF',
      'CREAM_RICHNESS',
      'GRAVY_CONSISTENCY',
      'ROAST_TEXTURE',
      'GARLIC_GINGER',
      'ICE_LEVEL',
      'KIDS_SAFE',
      'ALLERGEN_AVOID'
    )
  );

ALTER TABLE modifiers
  ADD COLUMN IF NOT EXISTS preference_value TEXT NULL;

CREATE OR REPLACE VIEW modifier_options AS
  SELECT id, org_id, group_id, name, name_i18n, price_paise, is_default, is_available, sort_order, created_at, preference_value
  FROM modifiers;

GRANT SELECT ON modifier_options TO dineflow_app;

-- 2. Combo columns on menu_items
ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS is_combo BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS combo_discount_bps INT NOT NULL DEFAULT 1000
    CHECK (combo_discount_bps >= 0 AND combo_discount_bps <= 10000);

UPDATE menu_items mi
SET is_combo = TRUE
FROM menu_categories mc
WHERE mi.category_id = mc.id
  AND mc.name ILIKE '%combo%'
  AND mi.is_combo = FALSE;

-- 3. Database-composed combos table (menu_combo_components) with Forced RLS
CREATE TABLE IF NOT EXISTS menu_combo_components (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id            UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  combo_item_id        UUID        NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  component_item_id    UUID        NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  default_quantity     INT         NOT NULL DEFAULT 1 CHECK (default_quantity > 0),
  is_removable         BOOLEAN     NOT NULL DEFAULT TRUE,
  allow_extra_quantity BOOLEAN     NOT NULL DEFAULT TRUE,
  allow_size_change    BOOLEAN     NOT NULL DEFAULT TRUE,
  sort_order           INT         NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT menu_combo_components_combo_component_uidx UNIQUE (combo_item_id, component_item_id),
  CONSTRAINT menu_combo_components_no_self_ref CHECK (combo_item_id <> component_item_id)
);

ALTER TABLE menu_combo_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_combo_components FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON menu_combo_components;
CREATE POLICY tenant_isolation ON menu_combo_components
  USING (org_id = current_org_id())
  WITH CHECK (org_id = current_org_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON menu_combo_components TO dineflow_app;

CREATE INDEX IF NOT EXISTS menu_combo_components_org_idx
  ON menu_combo_components (org_id);
CREATE INDEX IF NOT EXISTS menu_combo_components_combo_idx
  ON menu_combo_components (org_id, combo_item_id, sort_order);
CREATE INDEX IF NOT EXISTS menu_combo_components_component_idx
  ON menu_combo_components (org_id, component_item_id);

-- 4. Customer saved taste profiles & order history linking
ALTER TABLE diner_profiles
  ADD COLUMN IF NOT EXISTS preferences JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS diner_profile_id UUID REFERENCES diner_profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS save_preferences_to_profile BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS diner_profile_id UUID REFERENCES diner_profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS combo_selections JSONB NULL;

CREATE INDEX IF NOT EXISTS orders_diner_profile_idx
  ON orders (diner_profile_id, created_at DESC)
  WHERE diner_profile_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS order_items_diner_profile_history_idx
  ON order_items (diner_profile_id, menu_item_id, created_at DESC)
  WHERE diner_profile_id IS NOT NULL;
