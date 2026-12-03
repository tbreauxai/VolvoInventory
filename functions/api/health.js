import { SERVICE_NAME, SITE_NAME, json, normalizePoll, unseenCount } from '../../cloudflare/lib.js';
import { isRunningPoll } from '../../cloudflare/sweep.js';

export async function onRequestGet({ env }) {
  const db = env.DB;
  const [pollRow, recentRows, vehicleRow, eventRow, snapshotRow, unseen] = await Promise.all([
    db.prepare('SELECT * FROM polls ORDER BY id DESC LIMIT 1').first(),
    db.prepare('SELECT * FROM polls ORDER BY id DESC LIMIT 5').all(),
    db.prepare('SELECT COUNT(*) AS count FROM vehicles WHERE removed_at IS NULL').first(),
    db.prepare('SELECT COUNT(*) AS count FROM events').first(),
    db.prepare("SELECT value FROM meta WHERE key = 'snapshot_count'").first(),
    unseenCount(db),
  ]);

  return json({
    ok: true,
    service: SERVICE_NAME,
    site: SITE_NAME,
    now: new Date().toISOString(),
    // The watcher process, its crawler politeness state and its scheduler do not exist in a
    // static deployment: sweeps run on the watcher host, which pushes results here.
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
  return onRequestGet({ env });
}
