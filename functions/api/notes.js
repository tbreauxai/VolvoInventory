import { json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { addNote, listNotes, removeNote } from '../../src/history.js';

export async function onRequest({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);
  const url = new URL(request.url);

  if (request.method === 'GET') {
    const vin = url.searchParams.get('vin') || null;
    return json({ ok: true, siteId, vin, items: await listNotes(env.DB, { siteId, vin }) });
  }
  if (request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body?.body || !String(body.body).trim()) return json({ error: 'body is required' }, 400);
    const items = await addNote(env.DB, { siteId, vin: body.vin || null, body: body.body });
    return json({ ok: true, siteId, vin: body.vin || null, items });
  }
  if (request.method === 'DELETE') {
    const id = url.searchParams.get('id');
    if (!id) return json({ error: 'id is required' }, 400);
    await removeNote(env.DB, { id, siteId });
    return json({ ok: true });
  }
  return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST, DELETE' });
}
