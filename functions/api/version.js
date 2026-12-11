import { SITES, json } from '../../cloudflare/lib.js';

// A very cheap change check: one row per store from the polls table.
// Kept for dashboard tabs opened before the no-poll page shipped; the current page does not call it.
// Every sweep and capture starts a poll, so an older tab can still notice a pull from any computer.
export async function onRequestGet({ env }) {
  const ids = SITES.map((site) => site.id);
  const placeholders = ids.map(() => '?').join(', ');
  const rows = await env.DB.prepare(
    `SELECT site_id, MAX(id) AS poll_id FROM polls
     WHERE status != 'running' AND site_id IN (${placeholders})
     GROUP BY site_id`,
  )
    .bind(...ids)
    .all();

  const polls = {};
  for (const id of ids) polls[id] = 0;
  for (const row of rows.results) {
    polls[row.site_id] = Number(row.poll_id) || 0;
  }

  return json({ ok: true, polls, serverTime: new Date().toISOString() });
}

export async function onRequest(context) {
  if (context.request.method !== 'GET' && context.request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet(context);
}
