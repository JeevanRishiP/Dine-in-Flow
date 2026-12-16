-- Migration: 0046_view_security_invoker_and_grant_hardening.sql
-- Purpose:
--   1. Enforce security_invoker = true on 0031/0032 compatibility views
--      (modifier_options, menu_item_modifier_groups) so RLS policies evaluate
--      under the invoking dineflow_app role rather than the superuser view owner.
--   2. Harden current_org_id() to accept app.org_id (canonical) with fallback to
--      app.current_org_id while remaining strictly fail-closed when unset.
--   3. Add tip_paise column on orders (used by session billing and item void recalculation).
-- Forward-only expand migration (AGENTS §2 rule 14). Safe to run idempotently.

-- 1. Close View RLS Bypass on 0031/0032 compatibility views
ALTER VIEW modifier_options SET (security_invoker = true);
ALTER VIEW menu_item_modifier_groups SET (security_invoker = true);

-- 2. Harden current_org_id() to read app.org_id (primary) or app.current_org_id (fallback)
CREATE OR REPLACE FUNCTION current_org_id() RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('app.org_id', true), ''),
    NULLIF(current_setting('app.current_org_id', true), '')
  )::uuid
$$;

-- 3. Expand orders with integer tip_paise minor units
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS tip_paise BIGINT NOT NULL DEFAULT 0 CHECK (tip_paise >= 0);
