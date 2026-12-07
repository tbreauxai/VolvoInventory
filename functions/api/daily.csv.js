import { SITES, json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { dailySummaryCsv, queryDailySummary } from '../../src/history.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const rawSite = url.searchParams.get('site');
  const siteId = rawSite === 'all' ? 'all' : siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
  const result = await queryDailySummary(env.DB, {
    date,
    sites: SITES,
    hasSiteColumn: true,
  });
  const csv = dailySummaryCsv(result, { siteId });
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="daily-summary-${siteId}-${result.date}.csv"`,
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
