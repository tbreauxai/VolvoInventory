import { inventoryCsv } from '../../src/inventory.js';
import { NEW_SOURCE_IDS, buildInventory, getSite, json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { buildInventoryAtDate } from '../../src/history.js';

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  const site = getSite(siteId);
  const inventory =
    date && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? await buildInventoryAtDate(env.DB, {
          siteId,
          date,
          newSourceIds: site && Array.isArray(site.newSourceIds) ? site.newSourceIds : NEW_SOURCE_IDS,
          hasSiteColumn: true,
        })
      : await buildInventory(env, { siteId });
  const csv = inventoryCsv(inventory);
  const suffix = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `-${date}` : '';
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="inventory-${siteId}${suffix}.csv"`,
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
