// Precomputed read models for the dashboard API.
//
// D1 bills rows read: every row a query scans counts, no matter how small the answer. The
// dashboard opens with the same handful of questions (inventory, recent changes, store
// counts, health), and recomputing each answer from vehicles/events/first_prices scans
// thousands of rows as history grows. Each answer is stored here as one JSON row instead,
// so a page open reads a fixed handful of rows. Entries are rebuilt lazily and dropped
// whenever a sweep, capture, seen/dismiss action or d1:push changes the store's data.
//
// Layout:
//   site:<siteId>:inventory | stats | changes:<query>   cached answers (one row each)
//   mark:<siteId>:data | seen                           invalidation timestamps
// The marks are bumped before a store's cached rows are deleted, and a cache miss passes
// the time its query started so a read racing a write cannot store its stale answer after
// the delete. Bumping READ_MODEL_VERSION turns every old cached row into a miss on deploy.
import { daysSince, needsPriceReview } from '../src/inventory.js';
import { nowIso } from '../src/util.js';

export const READ_MODEL_VERSION = 1;

// D1's maximum row size is 2 MB. Stay well below it; an oversized read model simply skips
// caching so the route falls back to the live query.
const MAX_READ_MODEL_BYTES = 1_500_000;

const INVENTORY_GROUPS = ['new', 'loaner', 'preOwned', 'unknown'];

function isMissingReadModelTable(error) {
  return /no such table:\s*read_models/i.test(String(error?.message || error));
}

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, '\\$&');
}

function sitePrefix(siteId) {
  return `site:${siteId}:`;
}

export function siteReadModelPrefix(siteId) {
  return sitePrefix(siteId);
}

export function dataMarkKey(siteId) {
  return `mark:${siteId}:data`;
}

export function seenMarkKey(siteId) {
  return `mark:${siteId}:seen`;
}

export function inventoryKey(siteId) {
  return `${sitePrefix(siteId)}inventory`;
}

function statsKey(siteId) {
  return `${sitePrefix(siteId)}stats`;
}

function changesPrefix(siteId) {
  return `${sitePrefix(siteId)}changes:`;
}

export function changesKey(siteId, canonicalQuery) {
  return `${changesPrefix(siteId)}${canonicalQuery}`;
}

export async function getReadModel(db, key) {
  let row;
  try {
    row = await db.prepare('SELECT body FROM read_models WHERE key = ?').bind(key).first();
  } catch (error) {
    if (isMissingReadModelTable(error)) return null;
    throw error;
  }
  if (!row || typeof row.body !== 'string') return null;
  try {
    const parsed = JSON.parse(row.body);
    if (!parsed || parsed.v !== READ_MODEL_VERSION || !('data' in parsed)) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

// Store a computed answer unless an invalidation mark moved after `since` (the time the
// live query started). Without a guard this is a plain upsert. Returns false when the
// answer was too large or a racing write made it stale.
export async function putReadModel(db, key, body, { since = null, marks = [] } = {}) {
  const text = JSON.stringify({ v: READ_MODEL_VERSION, data: body });
  if (new TextEncoder().encode(text).byteLength > MAX_READ_MODEL_BYTES) return false;
  const now = nowIso();
  try {
    if (since && marks.length) {
      const guards = marks
        .map(() => 'NOT EXISTS (SELECT 1 FROM read_models WHERE key = ? AND updated_at >= ?)')
        .join(' AND ');
      const result = await db
        .prepare(
          `INSERT INTO read_models (key, body, updated_at)
           SELECT ?, ?, ?
           WHERE ${guards}
           ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
        )
        .bind(key, text, now, ...marks.flatMap((mark) => [mark, since]))
        .run();
      return Number(result?.meta?.changes ?? 1) > 0;
    }
    await db
      .prepare(
        `INSERT INTO read_models (key, body, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
      )
      .bind(key, text, now)
      .run();
    return true;
  } catch (error) {
    if (isMissingReadModelTable(error)) return false;
    throw error;
  }
}

async function deleteReadModels(db, prefix) {
  try {
    await db
      .prepare("DELETE FROM read_models WHERE key LIKE ? ESCAPE '\\'")
      .bind(`${escapeLike(prefix)}%`)
      .run();
  } catch (error) {
    if (!isMissingReadModelTable(error)) throw error;
  }
}

async function bumpMark(db, key) {
  try {
    await db
      .prepare(
        `INSERT INTO read_models (key, body, updated_at) VALUES (?, '{}', ?)
         ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .bind(key, nowIso())
      .run();
  } catch (error) {
    if (!isMissingReadModelTable(error)) throw error;
  }
}

// Everything cached for a store is stale once its vehicles/events/first prices change.
// Mark first, then delete: a read that started before the write sees the newer mark when
// it tries to store its answer and skips the write.
export async function invalidateSiteReadModels(db, siteId) {
  await bumpMark(db, dataMarkKey(siteId));
  await deleteReadModels(db, sitePrefix(siteId));
}

// Marking events seen/dismissed changes unseen counts and the feed, not the inventory.
export async function invalidateSeenReadModels(db, siteId) {
  await bumpMark(db, seenMarkKey(siteId));
  await deleteReadModels(db, statsKey(siteId));
  await deleteReadModels(db, changesPrefix(siteId));
}

const STATS_SQL = `SELECT
  (SELECT COUNT(*) FROM vehicles WHERE site_id = ? AND removed_at IS NULL) AS vehicles,
  (SELECT COUNT(*) FROM events WHERE site_id = ?) AS events,
  (SELECT COUNT(*) FROM events WHERE site_id = ? AND seen_at IS NULL AND dismissed_at IS NULL) AS unseen,
  (SELECT id FROM events WHERE site_id = ? ORDER BY id DESC LIMIT 1) AS latest_event_id,
  (SELECT created_at FROM events WHERE site_id = ? ORDER BY id DESC LIMIT 1) AS latest_event_at`;

async function computeSiteStats(db, siteId) {
  const row = await db.prepare(STATS_SQL).bind(siteId, siteId, siteId, siteId, siteId).first();
  return {
    vehicles: Number(row?.vehicles) || 0,
    events: Number(row?.events) || 0,
    unseen: Number(row?.unseen) || 0,
    latestEventId: row?.latest_event_id != null ? Number(row.latest_event_id) : 0,
    latestEventAt: row?.latest_event_at || null,
  };
}

function isStats(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    Number.isFinite(value.vehicles) &&
    Number.isFinite(value.events) &&
    Number.isFinite(value.unseen) &&
    Number.isFinite(value.latestEventId)
  );
}

export async function getSiteStats(db, siteId) {
  const key = statsKey(siteId);
  const cached = await getReadModel(db, key);
  if (isStats(cached)) return cached;
  const since = nowIso();
  const stats = await computeSiteStats(db, siteId);
  await putReadModel(db, key, stats, {
    since,
    marks: [dataMarkKey(siteId), seenMarkKey(siteId)],
  });
  return stats;
}

// The cached inventory stores timestamps; day counters and the price-review flag depend on
// the current clock, so recompute them when a cached row is served.
export function refreshInventoryClock(inventory, nowMs = Date.now()) {
  const stamp = Number.isFinite(nowMs) ? nowMs : Date.now();
  for (const group of INVENTORY_GROUPS) {
    for (const row of inventory?.[group] || []) {
      if (!row || typeof row !== 'object') continue;
      row.daysSincePriceChange = daysSince(row.lastPriceChangeAt, stamp);
      row.needsPriceReview = needsPriceReview(row);
      row.daysSinceChange = daysSince(row.lastChangeAt, stamp);
      row.daysOnLot = daysSince(row.firstSeenAt, stamp);
    }
  }
  return inventory;
}
