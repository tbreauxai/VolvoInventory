import { inventoryCsv } from '../../src/inventory.js';
import { buildInventory, json } from '../../cloudflare/lib.js';

export async function onRequestGet({ env }) {
  const csv = inventoryCsv(await buildInventory(env));
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="inventory.csv"',
      'Cache-Control': 'no-store',
    },
  });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ env });
}
