import { NEW_SOURCE_IDS, getSite, json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { queryVehicleHistory } from '../../src/history.js';

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const url = new URL(request.url);
  const vin = url.searchParams.get('vin');
  const stock = url.searchParams.get('stock');
  if (!vin && !stock) return json({ error: 'vin or stock query parameter is required' }, 400);

  const site = getSite(siteId);
  const newSourceIds = site && Array.isArray(site.newSourceIds) ? site.newSourceIds : NEW_SOURCE_IDS;
  const result = await queryVehicleHistory(env.DB, {
    siteId,
    vin,
    stock,
    hasSiteColumn: true,
    newSourceIds,
  });
  if (!result) return json({ error: 'Vehicle not found' }, 404);
  return json(result);
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
