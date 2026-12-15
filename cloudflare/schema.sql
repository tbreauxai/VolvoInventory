-- Cloudflare D1 schema for the public dashboard.
--
-- This is a read model, not a mirror of the watcher's SQLite file: the Node watcher keeps
-- sweeping locally (serial fetches, 429 cooldowns, raw HTML archive) and pushes the result
-- up with `npm run d1:push`. Raw page HTML is deliberately not copied; it stays on the
-- watcher host, which is why /api/raw is not served from Pages.
--
-- Every row carries a `site_id` from config/sites.json, so one dashboard can show the home
-- store and its competitors without their VINs colliding.
--
-- Apply to a fresh database with:
--   npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/schema.sql
-- An existing single-store database needs cloudflare/migrations/002-sites.sql instead:
--   npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/migrations/002-sites.sql

CREATE TABLE IF NOT EXISTS polls (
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

CREATE INDEX IF NOT EXISTS polls_site ON polls(site_id, id);

CREATE TABLE IF NOT EXISTS vehicles (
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

CREATE INDEX IF NOT EXISTS vehicles_site ON vehicles(site_id, removed_at);
CREATE INDEX IF NOT EXISTS vehicles_site_seen ON vehicles(site_id, first_seen_at, removed_at);

CREATE TABLE IF NOT EXISTS events (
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

CREATE INDEX IF NOT EXISTS events_unseen ON events(site_id, seen_at, dismissed_at, id);
CREATE INDEX IF NOT EXISTS events_type ON events(site_id, type, id);
CREATE INDEX IF NOT EXISTS events_vin ON events(site_id, vin, id);
CREATE INDEX IF NOT EXISTS events_site_created ON events(site_id, created_at DESC, id DESC);

-- The price each VIN was first listed at. The watcher derives this from its oldest retained
-- snapshot so the dashboard can show "since first seen" price changes without shipping the
-- whole snapshot table to D1.
CREATE TABLE IF NOT EXISTS first_prices (
  site_id TEXT NOT NULL DEFAULT 'giles',
  vin TEXT NOT NULL,
  price REAL,
  PRIMARY KEY (site_id, vin)
);

-- Keys are global, so per-site values are suffixed: `snapshot_count:giles`, `synced_at:baton-rouge`.
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS snapshots (
  site_id TEXT NOT NULL DEFAULT 'giles',
  id INTEGER NOT NULL,
  poll_id INTEGER NOT NULL,
  vin TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  day_key TEXT NOT NULL,
  price REAL,
  msrp REAL,
  discount REAL,
  status TEXT,
  condition TEXT,
  stock TEXT,
  record_json TEXT NOT NULL,
  PRIMARY KEY (site_id, id)
);

CREATE INDEX IF NOT EXISTS snapshots_site_day ON snapshots(site_id, day_key, vin);
CREATE INDEX IF NOT EXISTS snapshots_site_vin ON snapshots(site_id, vin, captured_at);
CREATE INDEX IF NOT EXISTS snapshots_site_captured ON snapshots(site_id, captured_at);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id TEXT NOT NULL DEFAULT 'giles',
  vin TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS notes_site_vin ON notes(site_id, vin, created_at);

CREATE TABLE IF NOT EXISTS marketplace_listings (
  site_id TEXT NOT NULL DEFAULT 'giles',
  vin TEXT NOT NULL,
  fb_price REAL,
  fb_url TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, vin)
);

-- Precomputed JSON answers for the dashboard API (see cloudflare/read-model.js).
-- D1 bills rows read, so serving one cached row costs one row read no matter how many
-- vehicles or events it summarizes. Keys are `site:<siteId>:inventory`, `site:<siteId>:stats`
-- and `site:<siteId>:changes:<query>`; rows rebuild lazily and drop when a store changes.
CREATE TABLE IF NOT EXISTS read_models (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
