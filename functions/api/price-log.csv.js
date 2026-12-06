import { json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { priceLogCsv, queryPriceLog } from '../../src/history.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const rawSite = url.searchParams.get('site');
  const siteId = rawSite === 'all' ? 'all' : siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const result = await queryPriceLog(env.DB, {
    siteId,
    from: url.searchParams.get('from'),
    to: url.searchParams.get('to'),
    q: url.searchParams.get('q') || '',
    limit: 500,
    offset: 0,
    hasSiteColumn: true,
  });

  return new Response(priceLogCsv(result.items), {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="price-log-${siteId}.csv"`,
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
