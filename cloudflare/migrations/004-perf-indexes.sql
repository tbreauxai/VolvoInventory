-- Add missing composite indexes to eliminate full-table scans on D1 free tier.
-- Apply with:
--   npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/migrations/004-perf-indexes.sql

CREATE INDEX IF NOT EXISTS vehicles_site_seen ON vehicles(site_id, first_seen_at, removed_at);
CREATE INDEX IF NOT EXISTS events_site_created ON events(site_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS snapshots_site_captured ON snapshots(site_id, captured_at);
