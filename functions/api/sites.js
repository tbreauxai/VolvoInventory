import { DEFAULT_SITE_ID, SITES, json, normalizePoll } from '../../cloudflare/lib.js';
import { getSiteStats } from '../../cloudflare/read-model.js';

// Lists every store in config/sites.json with just enough state for the dashboard switcher:
// what it is, how it is collected, and whether anything has arrived yet.
export async function onRequestGet({ env }) {
  const db = env.DB;
  const sites = [];

  for (const site of SITES) {
    const [stats, pollRow] = await Promise.all([
      getSiteStats(db, site.id),
      db.prepare('SELECT * FROM polls WHERE site_id = ? ORDER BY id DESC LIMIT 1').bind(site.id).first(),
    ]);

    sites.push({
      ...site,
      stats: {
        vehicles: stats.vehicles,
        unseen: stats.unseen,
      },
      poll: normalizePoll(pollRow),
      hasData: stats.vehicles > 0,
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
