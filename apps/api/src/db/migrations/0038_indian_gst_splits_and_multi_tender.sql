-- Migration: 0038_indian_gst_splits_and_multi_tender.sql
-- Purpose: Per-outlet Indian GST engine config + Counter UPI VPA, category/item GST
--          rate overrides, CGST/SGST order columns, bill_splits table, and
--          append-only payment_tenders ledger with forced RLS.
-- Note: Expand-only forward migration. Safe to run idempotently.

-- ============================================================
-- 1. Extend outlets with Indian GST & Counter UPI settings
-- ============================================================
ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS gst_regime TEXT NOT NULL DEFAULT 'REGULAR';

ALTER TABLE outlets DROP CONSTRAINT IF EXISTS outlets_gst_regime_check;
ALTER TABLE outlets ADD CONSTRAINT outlets_gst_regime_check
  CHECK (gst_regime IN ('REGULAR', 'COMPOSITION', 'UNREGISTERED'));

ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS gst_mode TEXT NOT NULL DEFAULT 'EXCLUSIVE';

ALTER TABLE outlets DROP CONSTRAINT IF EXISTS outlets_gst_mode_check;
ALTER TABLE outlets ADD CONSTRAINT outlets_gst_mode_check
  CHECK (gst_mode IN ('EXCLUSIVE', 'INCLUSIVE'));

ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS default_gst_rate_bps INT NOT NULL DEFAULT 500;

ALTER TABLE outlets DROP CONSTRAINT IF EXISTS outlets_default_gst_rate_bps_check;
ALTER TABLE outlets ADD CONSTRAINT outlets_default_gst_rate_bps_check
  CHECK (default_gst_rate_bps BETWEEN 0 AND 2800);

ALTER TABLE outlets ADD COLUMN IF NOT EXISTS gstin TEXT;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS fssai_number TEXT;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS upi_vpa TEXT;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS upi_merchant_name TEXT;

GRANT SELECT, UPDATE ON outlets TO dineflow_app;

-- ============================================================
-- 2. Extend menu_items & menu_categories with optional GST rate override
-- ============================================================
ALTER TABLE menu_categories
  ADD COLUMN IF NOT EXISTS gst_rate_bps INT;

ALTER TABLE menu_categories DROP CONSTRAINT IF EXISTS menu_categories_gst_rate_bps_check;
ALTER TABLE menu_categories ADD CONSTRAINT menu_categories_gst_rate_bps_check
  CHECK (gst_rate_bps IS NULL OR (gst_rate_bps BETWEEN 0 AND 2800));

ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS gst_rate_bps INT;

ALTER TABLE menu_items DROP CONSTRAINT IF EXISTS menu_items_gst_rate_bps_check;
ALTER TABLE menu_items ADD CONSTRAINT menu_items_gst_rate_bps_check
  CHECK (gst_rate_bps IS NULL OR (gst_rate_bps BETWEEN 0 AND 2800));

-- ============================================================
-- 3. Extend orders with Indian CGST / SGST / Taxable breakup & regime snapshot
-- ============================================================
ALTER TABLE orders ADD COLUMN IF NOT EXISTS taxable_paise BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cgst_paise BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS sgst_paise BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gst_mode TEXT NOT NULL DEFAULT 'EXCLUSIVE';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS gst_regime TEXT NOT NULL DEFAULT 'REGULAR';

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_gst_mode_check;
ALTER TABLE orders ADD CONSTRAINT orders_gst_mode_check
  CHECK (gst_mode IN ('EXCLUSIVE', 'INCLUSIVE'));

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_gst_regime_check;
ALTER TABLE orders ADD CONSTRAINT orders_gst_regime_check
  CHECK (gst_regime IN ('REGULAR', 'COMPOSITION', 'UNREGISTERED'));

UPDATE orders
SET taxable_paise = GREATEST(0, subtotal_paise - discount_paise),
    cgst_paise = FLOOR(tax_paise / 2),
    sgst_paise = tax_paise - FLOOR(tax_paise / 2)
WHERE cgst_paise + sgst_paise <> tax_paise
   OR (taxable_paise = 0 AND subtotal_paise > 0);

-- ============================================================
-- 4. Create bill_splits (tenant-scoped, forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS bill_splits (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id            UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  table_session_id     UUID        NOT NULL REFERENCES table_sessions(id) ON DELETE CASCADE,
  split_index          INT         NOT NULL CHECK (split_index >= 1),
  label                TEXT        NOT NULL,
  strategy             TEXT        NOT NULL CHECK (strategy IN ('EQUAL', 'BY_ITEMS', 'CUSTOM_AMOUNT')),
  item_ids             UUID[]      NOT NULL DEFAULT '{}',
  subtotal_paise       BIGINT      NOT NULL DEFAULT 0 CHECK (subtotal_paise >= 0),
  discount_paise       BIGINT      NOT NULL DEFAULT 0 CHECK (discount_paise >= 0),
  cgst_paise           BIGINT      NOT NULL DEFAULT 0 CHECK (cgst_paise >= 0),
  sgst_paise           BIGINT      NOT NULL DEFAULT 0 CHECK (sgst_paise >= 0),
  tax_paise            BIGINT      NOT NULL DEFAULT 0 CHECK (tax_paise >= 0),
  total_paise          BIGINT      NOT NULL CHECK (total_paise > 0),
  status               TEXT        NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PAID', 'CANCELLED')),
  paid_at              TIMESTAMPTZ,
  settled_by_staff_id  UUID        REFERENCES staff_users(id) ON DELETE SET NULL,
  created_by_staff_id  UUID        REFERENCES staff_users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE bill_splits ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_splits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON bill_splits;
CREATE POLICY tenant_isolation ON bill_splits
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE INDEX IF NOT EXISTS bill_splits_org_id_idx
  ON bill_splits (org_id);

CREATE INDEX IF NOT EXISTS bill_splits_session_status_idx
  ON bill_splits (table_session_id, status);

GRANT SELECT, INSERT, UPDATE ON bill_splits TO dineflow_app;

-- ============================================================
-- 5. Create payment_tenders (append-only financial ledger, forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS payment_tenders (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outlet_id            UUID        NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  payment_id           UUID        REFERENCES payments(id) ON DELETE SET NULL,
  order_id             UUID        REFERENCES orders(id) ON DELETE SET NULL,
  table_session_id     UUID        REFERENCES table_sessions(id) ON DELETE SET NULL,
  bill_split_id        UUID        REFERENCES bill_splits(id) ON DELETE SET NULL,
  method               TEXT        NOT NULL CHECK (method IN ('CASH', 'COUNTER_UPI', 'CARD', 'ONLINE_GATEWAY')),
  amount_paise         BIGINT      NOT NULL CHECK (amount_paise > 0),
  reference_code       TEXT,
  recorded_by_staff_id UUID        REFERENCES staff_users(id) ON DELETE SET NULL,
  notes                TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE payment_tenders ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_tenders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON payment_tenders;
CREATE POLICY tenant_isolation ON payment_tenders
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

CREATE INDEX IF NOT EXISTS payment_tenders_org_id_idx
  ON payment_tenders (org_id);

CREATE INDEX IF NOT EXISTS payment_tenders_outlet_created_idx
  ON payment_tenders (outlet_id, created_at DESC);

CREATE INDEX IF NOT EXISTS payment_tenders_session_idx
  ON payment_tenders (table_session_id);

CREATE INDEX IF NOT EXISTS payment_tenders_split_idx
  ON payment_tenders (bill_split_id);

CREATE INDEX IF NOT EXISTS payment_tenders_staff_created_idx
  ON payment_tenders (recorded_by_staff_id, created_at DESC);

-- Append-only financial ledger: grant SELECT + INSERT only (never DELETE)
GRANT SELECT, INSERT ON payment_tenders TO dineflow_app;
