-- Migration: 0041_combo_item_decomposition.sql
-- Purpose: Expand order_items with per-component combo metadata and explicit portion size
--          so composed combos decompose into independent kitchen/customer items while
--          preserving integer-paise subtotal, GST, and combo group traceability.
-- Note: Forward-only expand migration (AGENTS §2 rule 14). Safe to run idempotently.

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS combo_group_id UUID NULL,
  ADD COLUMN IF NOT EXISTS parent_combo_item_id UUID NULL REFERENCES menu_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS combo_component_item_id UUID NULL REFERENCES menu_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS portion TEXT NOT NULL DEFAULT 'FULL';

ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_portion_check;
ALTER TABLE order_items ADD CONSTRAINT order_items_portion_check
  CHECK (portion IN ('FULL', 'HALF'));

CREATE INDEX IF NOT EXISTS order_items_combo_group_idx
  ON order_items (org_id, combo_group_id)
  WHERE combo_group_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS order_items_parent_combo_idx
  ON order_items (org_id, parent_combo_item_id)
  WHERE parent_combo_item_id IS NOT NULL;
