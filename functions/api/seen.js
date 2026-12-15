import { json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { getSiteStats, invalidateSeenReadModels } from '../../cloudflare/read-model.js';

const MAX_IDS = 100;

function parseIds(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0)
    .slice(0, MAX_IDS);
}

async function summary(db, siteId) {
  const [stats, pollRow] = await Promise.all([
    getSiteStats(db, siteId),
    db.prepare('SELECT * FROM polls WHERE site_id = ? ORDER BY id DESC LIMIT 1').bind(siteId).first(),
  ]);
  return {
    unseenCount: stats.unseen,
    totalEvents: stats.events,
    latestEventId: stats.latestEventId,
    latestEventAt: stats.latestEventAt,
    poll: pollRow
      ? {
          id: Number(pollRow.id),
          trigger: pollRow.trigger,
          startedAt: pollRow.started_at,
          finishedAt: pollRow.finished_at,
          status: pollRow.status,
          vehiclesSeen: pollRow.vehicles_seen === null ? null : Number(pollRow.vehicles_seen),
        }
      : null,
  };
}

export async function onRequestGet({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  return json({
    ...(await summary(env.DB, siteId)),
    service: 'giles-inventory-watcher',
    siteId,
    serverTime: new Date().toISOString(),
  });
}

export async function onRequestPost({ request, env }) {
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Body must be JSON' }, 400);
  }
  if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    return json({ error: 'JSON body must be an object' }, 400);
  }

  const db = env.DB;
  const now = new Date().toISOString();
  const ids = parseIds(body?.ids);
  const dismissIds = parseIds(body?.dismiss);

  let markedSeen = 0;
  if (body?.all === true) {
    const result = await db
      .prepare(
        'UPDATE events SET seen_at = ? WHERE site_id = ? AND seen_at IS NULL AND dismissed_at IS NULL',
      )
      .bind(now, siteId)
      .run();
    markedSeen = Number(result.meta?.changes) || 0;
  } else if (ids.length) {
    const placeholders = ids.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `UPDATE events SET seen_at = ? WHERE site_id = ? AND id IN (${placeholders}) AND seen_at IS NULL`,
      )
      .bind(now, siteId, ...ids)
      .run();
    markedSeen = Number(result.meta?.changes) || 0;
  }

  let dismissed = 0;
  if (body?.dismissAll === true) {
    const result = await db
      .prepare(
        `UPDATE events SET dismissed_at = ?, seen_at = COALESCE(seen_at, ?)
         WHERE site_id = ? AND dismissed_at IS NULL`,
      )
      .bind(now, now, siteId)
      .run();
    dismissed = Number(result.meta?.changes) || 0;
  } else if (dismissIds.length) {
    const placeholders = dismissIds.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `UPDATE events SET dismissed_at = ?, seen_at = COALESCE(seen_at, ?)
         WHERE site_id = ? AND id IN (${placeholders}) AND dismissed_at IS NULL`,
      )
      .bind(now, now, siteId, ...dismissIds)
      .run();
    dismissed = Number(result.meta?.changes) || 0;
  }

  // Seen/dismissed flags live in the cached feed pages and unseen counts; drop them and
  // rebuild the counters below so the next open does not serve the old badge or feed.
  if (markedSeen || dismissed) await invalidateSeenReadModels(db, siteId);

  const current = await summary(db, siteId);
  return json({
    ok: true,
    siteId,
    markedSeen,
    dismissed,
    unseenCount: current.unseenCount,
    latestEventId: current.latestEventId,
    serverTime: new Date().toISOString(),
  });
}

export async function onRequest({ request, env }) {
  if (request.method === 'GET' || request.method === 'HEAD') return onRequestGet({ request, env });
  if (request.method === 'POST') return onRequestPost({ request, env });
  return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
}
