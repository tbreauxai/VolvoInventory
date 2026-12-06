import { getSite, json, normalizeEvent, siteIdFromRequest, unseenCount } from '../../cloudflare/lib.js';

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

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const url = new URL(request.url);
  const params = url.searchParams;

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
  if (!flag(params, 'includeDismissed')) clauses.push('dismissed_at IS NULL');
  if (flag(params, 'unseenOnly')) clauses.push('seen_at IS NULL');

  const order = flag(params, 'ascending') ? 'ASC' : 'DESC';
  const sql = `SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY id ${order} LIMIT ? OFFSET ?`;
  binds.push(limit, offset);

  const rows = await env.DB.prepare(sql).bind(...binds).all();
  const items = rows.results.map(normalizeEvent);

  return json({
    site: getSite(siteId),
    items,
    count: items.length,
    latestId: items.reduce((max, item) => Math.max(max, item.id), Number.isFinite(sinceId) ? sinceId : 0),
    unseenCount: await unseenCount(env.DB, siteId),
    serverTime: new Date().toISOString(),
  });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
