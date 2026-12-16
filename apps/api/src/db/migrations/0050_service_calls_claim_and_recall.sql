-- Migration 0050: Extend service_calls for multi-select reasons, atomic staff claim metadata, and 10-minute recall

ALTER TABLE service_calls
  ADD COLUMN IF NOT EXISTS reasons TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS acknowledged_by_staff_id UUID REFERENCES staff_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS acknowledged_by_name TEXT,
  ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recall_count INT NOT NULL DEFAULT 0 CHECK (recall_count >= 0),
  ADD COLUMN IF NOT EXISTS recalled_at TIMESTAMPTZ;

-- Backfill any rows where reasons array is empty from single reason column
UPDATE service_calls
SET reasons = ARRAY[reason]
WHERE COALESCE(cardinality(reasons), 0) = 0
  AND reason IS NOT NULL
  AND btrim(reason) <> '';

-- Preserve Forced RLS and least-privilege grants for dineflow_app
ALTER TABLE service_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_calls FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON service_calls TO dineflow_app;
