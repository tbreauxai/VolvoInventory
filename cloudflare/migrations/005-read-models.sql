-- Precomputed JSON answers for the dashboard API (see cloudflare/read-model.js).
-- D1 bills rows read: scanning vehicles/events/first_prices on every page open grows with
-- history, while one cached JSON row costs one row read no matter how much it summarizes.
-- Rows are rebuilt lazily by the API and dropped when a sweep, capture, seen/dismiss action
-- or d1:push changes a store's data.
-- Apply with:
--   npx wrangler d1 execute volvo-inventory --remote --file=cloudflare/migrations/005-read-models.sql

CREATE TABLE IF NOT EXISTS read_models (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
