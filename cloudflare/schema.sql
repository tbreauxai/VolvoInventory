-- Cloudflare D1 schema for the public dashboard.
--
-- This is a read model, not a mirror of the watcher's SQLite file: the Node watcher keeps
-- sweeping locally (serial fetches, 429 cooldowns, raw HTML archive) and pushes the result
-- up with `npm run d1:push`. Raw page HTML is deliberately not copied; it stays on the
-- watcher host, which is why /api/raw is not served from Pages.
--
-- Apply with:
--   npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/schema.sql

CREATE TABLE IF NOT EXISTS polls (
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

CREATE TABLE IF NOT EXISTS vehicles (
  vin TEXT PRIMARY KEY,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_poll_id INTEGER,
  missing_polls INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  poll_id INTEGER,
  vin TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL,
  url TEXT,
  payload_json TEXT,
  seen_at TEXT,
  dismissed_at TEXT
);

CREATE INDEX IF NOT EXISTS events_unseen ON events(seen_at, dismissed_at, id);
CREATE INDEX IF NOT EXISTS events_type ON events(type, id);
CREATE INDEX IF NOT EXISTS events_vin ON events(vin, id);

-- The price each VIN was first listed at. The watcher derives this from its oldest retained
-- snapshot so the dashboard can show "since first seen" price changes without shipping the
-- whole snapshot table to D1.
CREATE TABLE IF NOT EXISTS first_prices (
  vin TEXT PRIMARY KEY,
  price REAL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
