import { buildInventory, json } from '../../cloudflare/lib.js';

export async function onRequestGet({ env }) {
  const inventory = await buildInventory(env);
  return json({ ok: true, ...inventory });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ env });
}
