import { getSite, json, normalizeEvent, siteIdFromRequest } from '../../cloudflare/lib.js';
import { nowIso } from '../../src/util.js';
import {
  changesKey,
  dataMarkKey,
  getReadModel,
  getSiteStats,
  putReadModel,
  seenMarkKey,
} from '../../cloudflare/read-model.js';

const EVENT_TYPES = [
  'NEW_LISTING',
  'STATUS_CHANGED',
  'PRICE_CHANGED',
  'DISCOUNT_CHANGED',
  'MSRP_CHANGED',
  'REMOVED_OR_SOLD',
  'MILEAGE_CHANGED',
  'SCRAPE_FAILED',
  'BASELINE_RESET',
];

function flag(params, name) {
  return ['1', 'true', 'yes'].includes(params.get(name));
}

function parseQuery(request) {
  const params = new URL(request.url).searchParams;

  const sinceRaw = params.get('sinceId') ?? params.get('since');
  const sinceId = sinceRaw != null && sinceRaw !== '' ? Number(sinceRaw) : NaN;
  const beforeRaw = params.get('beforeId');
  const beforeId = beforeRaw != null && beforeRaw !== '' ? Number(beforeRaw) : NaN;
  const offset = Math.max(0, Number(params.get('offset') || 0) || 0);
  const limit = Math.max(1, Math.min(500, Number(params.get('limit') || 100) || 100));
  const types = String(params.get('types') || '')
    .split(',')
    .map((type) => type.trim().toUpperCase())
    .filter((type) => EVENT_TYPES.includes(type));

  return {
    sinceId,
    beforeId,
    offset,
    limit,
    types,
    includeDismissed: flag(params, 'includeDismissed'),
    unseenOnly: flag(params, 'unseenOnly'),
    ascending: flag(params, 'ascending'),
  };
}

// One cache key per distinct query, so every feed page the dashboard or extension asks for
// is served from a single read_models row until the store's events or seen flags change.
function cacheKeyFor(siteId, query) {
  const canonical = [
    Number.isFinite(query.sinceId) ? query.sinceId : '',
    Number.isFinite(query.beforeId) ? query.beforeId : '',
    query.offset,
    query.limit,
    [...new Set(query.types)].sort().join(','),
    query.includeDismissed ? 1 : 0,
    query.unseenOnly ? 1 : 0,
    query.ascending ? 1 : 0,
  ].join('|');
  return changesKey(siteId, canonical);
}

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const query = parseQuery(request);
  const cacheKey = cacheKeyFor(siteId, query);
  const cached = await getReadModel(env.DB, cacheKey);
  if (cached && Array.isArray(cached.items) && Number.isFinite(cached.unseenCount)) {
    return json({ ...cached, serverTime: new Date().toISOString() });
  }

  const { sinceId, beforeId, offset, limit, types, includeDismissed, unseenOnly, ascending } = query;

  const clauses = ['site_id = ?'];
  const binds = [siteId];
  if (Number.isFinite(sinceId)) {
    clauses.push('id > ?');
    binds.push(sinceId);
  }
  if (Number.isFinite(beforeId)) {
    clauses.push('id < ?');
    binds.push(beforeId);
  }
  if (types.length) {
    clauses.push(`type IN (${types.map(() => '?').join(', ')})`);
    binds.push(...types);
  }
  if (!includeDismissed) clauses.push('dismissed_at IS NULL');
  if (unseenOnly) clauses.push('seen_at IS NULL');

  const order = ascending ? 'ASC' : 'DESC';
  const sql = `SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY id ${order} LIMIT ? OFFSET ?`;
  binds.push(limit, offset);

  const since = nowIso();
  const [rows, stats] = await Promise.all([
    env.DB.prepare(sql).bind(...binds).all(),
    getSiteStats(env.DB, siteId),
  ]);
  const items = rows.results.map(normalizeEvent);
  const body = {
    site: getSite(siteId),
    items,
    count: items.length,
    latestId: items.reduce((max, item) => Math.max(max, item.id), Number.isFinite(sinceId) ? sinceId : 0),
    unseenCount: stats.unseen,
  };
  await putReadModel(env.DB, cacheKey, body, {
    since,
    marks: [dataMarkKey(siteId), seenMarkKey(siteId)],
  });
  return json({ ...body, serverTime: new Date().toISOString() });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
