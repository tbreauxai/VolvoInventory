import { json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { listMarketplace, removeMarketplace, upsertMarketplace } from '../../src/history.js';

export async function onRequest({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);
  const url = new URL(request.url);

  if (request.method === 'GET') {
    return json({ ok: true, siteId, items: await listMarketplace(env.DB, { siteId }) });
  }
  if (request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body?.vin) return json({ error: 'vin is required' }, 400);
    await upsertMarketplace(env.DB, {
      siteId,
      vin: body.vin,
      fbPrice: body.fbPrice ?? null,
      fbUrl: body.fbUrl ?? null,
    });
    return json({ ok: true, siteId, items: await listMarketplace(env.DB, { siteId }) });
  }
  if (request.method === 'DELETE') {
    const vin = url.searchParams.get('vin');
    if (!vin) return json({ error: 'vin is required' }, 400);
    await removeMarketplace(env.DB, { siteId, vin });
    return json({ ok: true });
  }
  return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST, DELETE' });
}
