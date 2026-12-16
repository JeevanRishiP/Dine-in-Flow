-- Migration: 0034_entitlements_and_billing_mode.sql
-- Purpose: Database-driven SaaS subscription plans, tenant entitlements (forced RLS),
--          per-outlet billing_mode (PAY_UPFRONT | PAY_AT_END), and POSTPAID_OPEN support.
-- Note: Expand-only forward migration. Safe to run idempotently.

-- ============================================================
-- 1. Platform subscription plan catalog (no tenant scope)
-- ============================================================
CREATE TABLE IF NOT EXISTS subscription_plans (
  id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  code                  TEXT        UNIQUE NOT NULL,
  name                  TEXT        NOT NULL,
  monthly_price_paise   BIGINT      NOT NULL DEFAULT 0 CHECK (monthly_price_paise >= 0),
  max_outlets           INT         NOT NULL DEFAULT 1 CHECK (max_outlets > 0),
  max_tables_per_outlet INT         NOT NULL DEFAULT 20 CHECK (max_tables_per_outlet > 0),
  max_staff_users       INT         NOT NULL DEFAULT 10 CHECK (max_staff_users > 0),
  features              JSONB       NOT NULL DEFAULT '{}'::jsonb,
  is_active             BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE ON subscription_plans TO dineflow_app;
CREATE INDEX IF NOT EXISTS subscription_plans_active_idx
  ON subscription_plans (is_active);

-- ============================================================
-- 2. Tenant organization entitlements (forced RLS)
-- ============================================================
CREATE TABLE IF NOT EXISTS organization_entitlements (
  id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID        UNIQUE NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id               UUID        REFERENCES subscription_plans(id) ON DELETE SET NULL,
  feature_overrides     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  max_outlets_override  INT         CHECK (max_outlets_override IS NULL OR max_outlets_override > 0),
  max_tables_override   INT         CHECK (max_tables_override IS NULL OR max_tables_override > 0),
  max_staff_override    INT         CHECK (max_staff_override IS NULL OR max_staff_override > 0),
  updated_by_staff_id   UUID,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE organization_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_entitlements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON organization_entitlements;
CREATE POLICY tenant_isolation ON organization_entitlements
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());

GRANT SELECT, INSERT, UPDATE ON organization_entitlements TO dineflow_app;
CREATE INDEX IF NOT EXISTS organization_entitlements_org_id_idx
  ON organization_entitlements (org_id);
CREATE INDEX IF NOT EXISTS organization_entitlements_plan_id_idx
  ON organization_entitlements (plan_id);

-- ============================================================
-- 3. Per-outlet billing mode (PAY_UPFRONT default vs PAY_AT_END)
-- ============================================================
ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS billing_mode TEXT NOT NULL DEFAULT 'PAY_UPFRONT';

ALTER TABLE outlets DROP CONSTRAINT IF EXISTS outlets_billing_mode_check;
ALTER TABLE outlets ADD CONSTRAINT outlets_billing_mode_check
  CHECK (billing_mode IN ('PAY_UPFRONT', 'PAY_AT_END'));

-- ============================================================
-- 4. Orders: permit POSTPAID_OPEN payment_status if check constraint exists
-- ============================================================
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'orders'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%payment_status%'
  LOOP
    EXECUTE format('ALTER TABLE orders DROP CONSTRAINT %I', rec.conname);
  END LOOP;
END $$;

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_status_check
  CHECK (payment_status IN (
    'UNPAID', 'PENDING', 'POSTPAID_OPEN', 'PAID', 'FAILED',
    'PARTIALLY_REFUNDED', 'REFUNDED', 'CREATED', 'AUTHORIZED', 'CAPTURED'
  ));
