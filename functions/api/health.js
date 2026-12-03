import {
  SERVICE_NAME,
  getSite,
  json,
  normalizePoll,
  siteIdFromRequest,
  unseenCount,
} from '../../cloudflare/lib.js';
import { isRunningPoll } from '../../cloudflare/sweep.js';

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const db = env.DB;
  const site = getSite(siteId);
  const [pollRow, recentRows, vehicleRow, eventRow, snapshotRow, unseen] = await Promise.all([
    db.prepare('SELECT * FROM polls WHERE site_id = ? ORDER BY id DESC LIMIT 1').bind(siteId).first(),
    db.prepare('SELECT * FROM polls WHERE site_id = ? ORDER BY id DESC LIMIT 5').bind(siteId).all(),
    db
      .prepare('SELECT COUNT(*) AS count FROM vehicles WHERE site_id = ? AND removed_at IS NULL')
      .bind(siteId)
      .first(),
    db.prepare('SELECT COUNT(*) AS count FROM events WHERE site_id = ?').bind(siteId).first(),
    db.prepare('SELECT value FROM meta WHERE key = ?').bind(`snapshot_count:${siteId}`).first(),
    unseenCount(db, siteId),
  ]);

  return json({
    ok: true,
    service: SERVICE_NAME,
    site: site.label,
    siteId,
    role: site.role,
    method: site.method,
    siteStatus: site.status,
    note: site.note || null,
    now: new Date().toISOString(),
    // The watcher process, its crawler politeness state and its scheduler only exist for the
    // crawled store: competitor stores are collected by browser capture and pushed here.
    uptimeSeconds: null,
    poll: normalizePoll(pollRow),
    unseenCount: unseen,
    stats: {
      vehicles: vehicleRow ? Number(vehicleRow.count) : 0,
      snapshots: snapshotRow ? Number(snapshotRow.value) || 0 : 0,
      events: eventRow ? Number(eventRow.count) : 0,
      unseen,
    },
    politeness: null,
    scheduler: isRunningPoll(pollRow)
      ? { running: true, startedAt: pollRow.started_at, nextRunAt: null }
      : null,
    recentPolls: recentRows.results.map(normalizePoll),
    rawPages: [],
  });
}

export async function onRequest({ request, env }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  }
  return onRequestGet({ request, env });
}
