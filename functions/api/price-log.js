import { getSite, json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { queryPriceLog } from '../../src/history.js';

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
    limit: url.searchParams.get('limit'),
    offset: url.searchParams.get('offset'),
    hasSiteColumn: true,
  });

  return json({
    ok: true,
    site: siteId === 'all' ? { id: 'all', label: 'All stores' } : getSite(siteId),
    ...result,
  });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
