// Shared helpers for the Pages Functions API.
//
// The dashboard is served as static assets from Cloudflare Pages; every `/api/*` route below
// is a Pages Function reading Cloudflare D1. The row shaping deliberately reuses
// `src/inventory.js`, so classification (new / loaner / pre-owned) and price history cannot
// drift between the local Node API and the deployed dashboard.
//
// One D1 database holds every tracked store. `site_id` comes from config/sites.json and is
// threaded through every query, so a competitor's VIN can never overwrite the home store's.
import { siteRegistry } from './generated-config.js';
import { inventoryRow } from '../src/inventory.js';
import {
  dataMarkKey,
  getReadModel,
  inventoryKey,
  putReadModel,
  refreshInventoryClock,
} from './read-model.js';
import { nowIso } from '../src/util.js';

export const SITES = siteRegistry.sites;
export const DEFAULT_SITE_ID = siteRegistry.defaultSiteId || SITES[0].id;

// Mirrors `crawl.sources` in config/site.json, where `new` is declared `subsetOf: "all"`.
// A new-condition car listed only on all-inventory is therefore reported as a likely loaner.
// test/d1.test.js asserts this stays in step with the config file.
export const NEW_SOURCE_IDS = ['new'];

export const SITE_NAME = 'Giles Volvo Cars Lafayette';
export const SERVICE_NAME = 'giles-inventory-watcher';

export function getSite(siteId) {
  return SITES.find((site) => site.id === siteId) || null;
}

// Sites collected by browser capture have no new-inventory SRP to compare against, so an
// empty list tells `classifyCondition` to trust the published condition and call new cars new.
function newSourceIdsFor(siteId) {
  const site = getSite(siteId);
  return site && Array.isArray(site.newSourceIds) ? site.newSourceIds : NEW_SOURCE_IDS;
}

// Returns the requested site id, the default when none was asked for, or null when the caller
// named a store that is not in the registry (which the routes answer with 404).
export function siteIdFromRequest(request) {
  let raw = null;
  try {
    raw = request ? new URL(request.url).searchParams.get('site') : null;
  } catch {
    raw = null;
  }
  if (!raw) return DEFAULT_SITE_ID;
  return getSite(raw) ? raw : null;
}

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

export function toNumber(value) {
  if (value === null || value === undefined) return null;
  return Number(value);
}

export function parseJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

export function normalizeEvent(row) {
  const payload = parseJson(row.payload_json, {});
  return {
    id: toNumber(row.id),
    pollId: toNumber(row.poll_id),
    vin: row.vin,
    type: row.type,
    createdAt: row.created_at,
    priority: toNumber(row.priority) ?? 0,
    message: row.message,
    url: row.url,
    title: payload.title || null,
    payload,
    seen: Boolean(row.seen_at),
    dismissed: Boolean(row.dismissed_at),
    seenAt: row.seen_at,
    dismissedAt: row.dismissed_at,
  };
}

export function normalizePoll(row) {
  if (!row) return null;
  return {
    id: toNumber(row.id),
    trigger: row.trigger,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    vehiclesSeen: toNumber(row.vehicles_seen),
    previousCount: toNumber(row.previous_count),
    pagesFetched: toNumber(row.pages_fetched),
    extractionLayer: row.extraction_layer,
    pagination: parseJson(row.pagination_json, null),
    error: row.error,
    notes: parseJson(row.notes_json, null),
    durationMs: toNumber(row.duration_ms),
  };
}

function compareRows(a, b) {
  return (
    (b.year ?? 0) - (a.year ?? 0) ||
    String(a.make || '').localeCompare(String(b.make || '')) ||
    String(a.model || '').localeCompare(String(b.model || '')) ||
    a.vin.localeCompare(b.vin)
  );
}

// Mirrors `collectInventory()` in src/inventory.js, with D1's async API instead of the
// synchronous node:sqlite one, scoped to a single store.
export async function buildInventory(env, { siteId = DEFAULT_SITE_ID, now = nowIso() } = {}) {
  const db = env.DB;
  const [vehicleRows, eventRows, priceRows] = await Promise.all([
    db.prepare('SELECT * FROM vehicles WHERE site_id = ? ORDER BY vin').bind(siteId).all(),
    db
      .prepare(
        "SELECT * FROM events WHERE site_id = ? AND type IN ('PRICE_CHANGED', 'DISCOUNT_CHANGED', 'MSRP_CHANGED', 'STATUS_CHANGED', 'MILEAGE_CHANGED') ORDER BY id ASC",
      )
      .bind(siteId)
      .all(),
    db.prepare('SELECT vin, price FROM first_prices WHERE site_id = ?').bind(siteId).all(),
  ]);

  const changes = new Map();
  for (const row of eventRows.results) {
    const event = normalizeEvent(row);
    if (!changes.has(event.vin)) changes.set(event.vin, []);
    changes.get(event.vin).push(event);
  }

  const firstPrices = new Map();
  for (const row of priceRows.results) {
    const price = Number(row.price);
    if (row.price !== null && Number.isFinite(price)) firstPrices.set(row.vin, price);
  }

  const parsedNow = Date.parse(now);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const newSourceIds = newSourceIdsFor(siteId);

  const rows = vehicleRows.results
    .map((row) => ({
      vin: row.vin,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      removedAt: row.removed_at,
      record: parseJson(row.record_json, {}),
    }))
    .filter((vehicle) => !vehicle.removedAt)
    .map((vehicle) =>
      inventoryRow(vehicle, {
        newSourceIds,
        changes: changes.get(vehicle.vin) || [],
        firstPrice: firstPrices.get(vehicle.vin) ?? null,
        nowMs,
      }),
    )
    .sort(compareRows);

  const newVehicles = rows.filter((row) => row.group === 'new');
  const loaners = rows.filter((row) => row.group === 'loaner');
  const preOwned = rows.filter((row) => row.group === 'pre-owned');
  const unknown = rows.filter((row) => row.group === 'unknown');

  return {
    siteId,
    generatedAt: nowIso(),
    counts: {
      total: rows.length,
      new: newVehicles.length,
      loaner: loaners.length,
      preOwned: preOwned.length,
      unknown: unknown.length,
    },
    new: newVehicles,
    loaner: loaners,
    preOwned,
    unknown,
  };
}

// Serve the inventory from its one-row read model. On a miss the live query runs once and
// stores the answer; day counters are always recomputed from the cached timestamps so the
// cached row does not freeze "days on lot" or the price-review flag between writes.
export async function readInventory(env, { siteId = DEFAULT_SITE_ID, now = nowIso() } = {}) {
  const db = env.DB;
  const cached = await getReadModel(db, inventoryKey(siteId));
  const parsedNow = Date.parse(now);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  if (cached && cached.counts && Array.isArray(cached.new)) {
    return refreshInventoryClock(cached, nowMs);
  }
  const since = nowIso();
  const inventory = await buildInventory(env, { siteId, now });
  await putReadModel(db, inventoryKey(siteId), inventory, {
    since,
    marks: [dataMarkKey(siteId)],
  });
  return inventory;
}
