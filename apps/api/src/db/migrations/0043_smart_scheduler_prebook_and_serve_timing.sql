-- Migration: 0043_smart_scheduler_prebook_and_serve_timing.sql
-- Purpose:
--   1. Add DB-driven per-dish default_serve_timing ('IMMEDIATE' | 'SERVE_LATER') to menu_items
--      plus optional per-line customer serve_timing override on order_items.
--   2. Add outlet-level prebook_fire_mode ('AUTO_ON_TIME' | 'ON_GUEST_CHECKIN') to outlets.
--   3. Add guest check-in gate columns & partial index to orders for ON_GUEST_CHECKIN pre-books.
-- Forward-only expand migration (AGENTS §2 rule 14). Idempotent and safe on re-run.

-- ============================================================
-- 1. menu_items.default_serve_timing + smart existing backfill
-- ============================================================
ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS default_serve_timing TEXT NOT NULL DEFAULT 'IMMEDIATE';

ALTER TABLE menu_items
  DROP CONSTRAINT IF EXISTS menu_items_default_serve_timing_check;

ALTER TABLE menu_items
  ADD CONSTRAINT menu_items_default_serve_timing_check
  CHECK (default_serve_timing IN ('IMMEDIATE', 'SERVE_LATER'));

-- One-time smart backfill on existing catalog rows:
-- Course 3 desserts and hot post-meal drinks (Coffee, Chai/Tea) default to 'SERVE_LATER';
-- starters, mains, breads, and cold coolers/shakes/lassi/chaas stay 'IMMEDIATE'.
UPDATE menu_items
SET default_serve_timing = 'SERVE_LATER',
    updated_at = NOW()
WHERE default_serve_timing = 'IMMEDIATE'
  AND (
    course_sequence = 3
    OR (
      course_sequence = 4
      AND LOWER(name) ~ '(coffee|chai|\btea\b|espresso|cappuccino|latte)'
      AND LOWER(name) !~ '(iced|cold\s+coffee|iced\s+tea|soda|lassi|chaas|shake)'
    )
  );

-- Optional per-order-item customer override ('IMMEDIATE' | 'SERVE_LATER')
ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS serve_timing TEXT;

ALTER TABLE order_items
  DROP CONSTRAINT IF EXISTS order_items_serve_timing_check;

ALTER TABLE order_items
  ADD CONSTRAINT order_items_serve_timing_check
  CHECK (serve_timing IS NULL OR serve_timing IN ('IMMEDIATE', 'SERVE_LATER'));

-- ============================================================
-- 2. outlets.prebook_fire_mode
-- ============================================================
ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS prebook_fire_mode TEXT NOT NULL DEFAULT 'AUTO_ON_TIME';

ALTER TABLE outlets
  DROP CONSTRAINT IF EXISTS outlets_prebook_fire_mode_check;

ALTER TABLE outlets
  ADD CONSTRAINT outlets_prebook_fire_mode_check
  CHECK (prebook_fire_mode IN ('AUTO_ON_TIME', 'ON_GUEST_CHECKIN'));

-- ============================================================
-- 3. orders pre-book guest check-in gate & partial index
-- ============================================================
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS awaiting_guest_checkin BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS guest_checked_in_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS checked_in_by_staff_id UUID REFERENCES staff_users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS orders_awaiting_guest_checkin_idx
  ON orders (outlet_id, scheduled_for)
  WHERE awaiting_guest_checkin = TRUE;
