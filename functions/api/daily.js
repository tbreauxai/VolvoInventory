import { SITES, json } from '../../cloudflare/lib.js';
import { queryDailySummary } from '../../src/history.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
  const result = await queryDailySummary(env.DB, {
    date,
    sites: SITES,
    hasSiteColumn: true,
  });
  return json(result);
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
