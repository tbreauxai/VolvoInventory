-- Adds the site dimension to an existing single-store D1 database.
--
-- Every existing row belongs to the home store, so it is relabelled site_id = 'giles' rather
-- than dropped: seen/dismissed flags, price history and first-seen dates all survive.
-- Run once, from a checkout that has this file:
--   npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/migrations/002-sites.sql
-- A fresh database should use cloudflare/schema.sql instead.

CREATE TABLE polls_sites (
  site_id TEXT NOT NULL DEFAULT 'giles',
  id INTEGER PRIMARY KEY,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  vehicles_seen INTEGER,
  previous_count INTEGER,
  pages_fetched INTEGER,
  extraction_layer TEXT,
  pagination_json TEXT,
  error TEXT,
  notes_json TEXT,
  duration_ms INTEGER
);
INSERT INTO polls_sites (site_id, id, trigger, started_at, finished_at, status, vehicles_seen, previous_count, pages_fetched, extraction_layer, pagination_json, error, notes_json, duration_ms)
  SELECT 'giles', id, trigger, started_at, finished_at, status, vehicles_seen, previous_count, pages_fetched, extraction_layer, pagination_json, error, notes_json, duration_ms FROM polls;
DROP TABLE polls;
ALTER TABLE polls_sites RENAME TO polls;
CREATE INDEX IF NOT EXISTS polls_site ON polls(site_id, id);

CREATE TABLE vehicles_sites (
  site_id TEXT NOT NULL DEFAULT 'giles',
  vin TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_poll_id INTEGER,
  missing_polls INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  record_json TEXT NOT NULL,
  PRIMARY KEY (site_id, vin)
);
INSERT INTO vehicles_sites (site_id, vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json)
  SELECT 'giles', vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json FROM vehicles;
DROP TABLE vehicles;
ALTER TABLE vehicles_sites RENAME TO vehicles;
CREATE INDEX IF NOT EXISTS vehicles_site ON vehicles(site_id, removed_at);

CREATE TABLE events_sites (
  site_id TEXT NOT NULL DEFAULT 'giles',
  id INTEGER NOT NULL,
  poll_id INTEGER,
  vin TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL,
  url TEXT,
  payload_json TEXT,
  seen_at TEXT,
  dismissed_at TEXT,
  PRIMARY KEY (site_id, id)
);
INSERT INTO events_sites (site_id, id, poll_id, vin, type, created_at, priority, message, url, payload_json, seen_at, dismissed_at)
  SELECT 'giles', id, poll_id, vin, type, created_at, priority, message, url, payload_json, seen_at, dismissed_at FROM events;
DROP TABLE events;
ALTER TABLE events_sites RENAME TO events;
CREATE INDEX IF NOT EXISTS events_unseen ON events(site_id, seen_at, dismissed_at, id);
CREATE INDEX IF NOT EXISTS events_type ON events(site_id, type, id);
CREATE INDEX IF NOT EXISTS events_vin ON events(site_id, vin, id);

CREATE TABLE first_prices_sites (
  site_id TEXT NOT NULL DEFAULT 'giles',
  vin TEXT NOT NULL,
  price REAL,
  PRIMARY KEY (site_id, vin)
);
INSERT INTO first_prices_sites (site_id, vin, price)
  SELECT 'giles', vin, price FROM first_prices;
DROP TABLE first_prices;
ALTER TABLE first_prices_sites RENAME TO first_prices;

-- The snapshot counter was a single global key; it is now per site.
INSERT OR REPLACE INTO meta (key, value)
  SELECT 'snapshot_count:giles', value FROM meta WHERE key = 'snapshot_count';
DELETE FROM meta WHERE key = 'snapshot_count';
