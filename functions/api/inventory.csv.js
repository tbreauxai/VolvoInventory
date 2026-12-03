import { inventoryCsv } from '../../src/inventory.js';
import { buildInventory, json, siteIdFromRequest } from '../../cloudflare/lib.js';

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const csv = inventoryCsv(await buildInventory(env, { siteId }));
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="inventory-${siteId}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
