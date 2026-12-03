import { DEFAULT_SITE_ID, SITES, json, normalizePoll } from '../../cloudflare/lib.js';

// Lists every store in config/sites.json with just enough state for the dashboard switcher:
// what it is, how it is collected, and whether anything has arrived yet.
export async function onRequestGet({ env }) {
  const db = env.DB;
  const sites = [];

  for (const site of SITES) {
    const [vehicleRow, eventRow, unseenRow, pollRow] = await Promise.all([
      db
        .prepare('SELECT COUNT(*) AS count FROM vehicles WHERE site_id = ? AND removed_at IS NULL')
        .bind(site.id)
        .first(),
      db.prepare('SELECT COUNT(*) AS count FROM events WHERE site_id = ?').bind(site.id).first(),
      db
        .prepare(
          'SELECT COUNT(*) AS count FROM events WHERE site_id = ? AND seen_at IS NULL AND dismissed_at IS NULL',
        )
        .bind(site.id)
        .first(),
      db.prepare('SELECT * FROM polls WHERE site_id = ? ORDER BY id DESC LIMIT 1').bind(site.id).first(),
    ]);

    sites.push({
      ...site,
      stats: {
        vehicles: vehicleRow ? Number(vehicleRow.count) : 0,
        events: eventRow ? Number(eventRow.count) : 0,
        unseen: unseenRow ? Number(unseenRow.count) : 0,
      },
      poll: normalizePoll(pollRow),
      hasData: Boolean(vehicleRow && Number(vehicleRow.count) > 0),
    });
  }

  return json({
    ok: true,
    defaultSiteId: DEFAULT_SITE_ID,
    sites,
    serverTime: new Date().toISOString(),
  });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
