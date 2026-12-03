import { buildInventory, getSite, json, siteIdFromRequest } from '../../cloudflare/lib.js';

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const inventory = await buildInventory(env, { siteId });
  return json({ ok: true, site: getSite(siteId), ...inventory });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
