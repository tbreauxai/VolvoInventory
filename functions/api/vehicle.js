import { NEW_SOURCE_IDS, getSite, json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { queryVehicleHistory } from '../../src/history.js';

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const url = new URL(request.url);
  const vin = url.searchParams.get('vin');
  if (!vin) return json({ error: 'vin query parameter is required' }, 400);

  const site = getSite(siteId);
  const newSourceIds = site && Array.isArray(site.newSourceIds) ? site.newSourceIds : NEW_SOURCE_IDS;
  const result = await queryVehicleHistory(env.DB, {
    siteId,
    vin,
    hasSiteColumn: true,
    newSourceIds,
  });
  return json(result);
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
