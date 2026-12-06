import { NEW_SOURCE_IDS, buildInventory, getSite, json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { buildInventoryAtDate } from '../../src/history.js';

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  const site = getSite(siteId);
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const newSourceIds = site && Array.isArray(site.newSourceIds) ? site.newSourceIds : NEW_SOURCE_IDS;
    const inventory = await buildInventoryAtDate(env.DB, { siteId, date, newSourceIds, hasSiteColumn: true });
    return json({ ok: true, site, ...inventory });
  }

  const inventory = await buildInventory(env, { siteId });
  return json({ ok: true, site, ...inventory });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
