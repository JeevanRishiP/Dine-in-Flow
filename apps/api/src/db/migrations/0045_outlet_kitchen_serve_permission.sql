-- Migration: 0045_outlet_kitchen_serve_permission.sql
-- Purpose: Add per-outlet kitchen_can_mark_served toggle controlling whether
--          KITCHEN staff may mark READY items/orders directly as SERVED (true)
--          or must leave delivery confirmation to Captains/Waiters on Food Pass (false).
-- Forward-only expand migration (AGENTS §2 rule 14). Safe to run idempotently.

ALTER TABLE outlets
  ADD COLUMN IF NOT EXISTS kitchen_can_mark_served BOOLEAN NOT NULL DEFAULT FALSE;
