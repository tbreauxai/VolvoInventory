-- Adds snapshots, notes, and marketplace_listings tables for full history,
-- time-travel inventory, per-vehicle/general notes, and Marketplace tracking.
-- Run once:
--   npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/migrations/003-history-notes.sql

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
