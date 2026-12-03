import { json, unseenCount } from '../../cloudflare/lib.js';

const MAX_IDS = 100;

function parseIds(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0)
    .slice(0, MAX_IDS);
}

async function summary(db) {
  const [latest, total, unseen] = await Promise.all([
    db.prepare('SELECT id, created_at FROM events ORDER BY id DESC LIMIT 1').first(),
    db.prepare('SELECT COUNT(*) AS count FROM events').first(),
    unseenCount(db),
  ]);
  const pollRow = await db.prepare('SELECT * FROM polls ORDER BY id DESC LIMIT 1').first();
  return {
    unseenCount: unseen,
    totalEvents: total ? Number(total.count) : 0,
    latestEventId: latest ? Number(latest.id) : 0,
    latestEventAt: latest ? latest.created_at : null,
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

export async function onRequestGet({ env }) {
  return json({
    ...(await summary(env.DB)),
    service: 'giles-inventory-watcher',
    serverTime: new Date().toISOString(),
  });
}

export async function onRequestPost({ request, env }) {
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
      .prepare('UPDATE events SET seen_at = ? WHERE seen_at IS NULL AND dismissed_at IS NULL')
      .bind(now)
      .run();
    markedSeen = Number(result.meta?.changes) || 0;
  } else if (ids.length) {
    const placeholders = ids.map(() => '?').join(', ');
    const result = await db
      .prepare(`UPDATE events SET seen_at = ? WHERE id IN (${placeholders}) AND seen_at IS NULL`)
      .bind(now, ...ids)
      .run();
    markedSeen = Number(result.meta?.changes) || 0;
  }

  let dismissed = 0;
  if (dismissIds.length) {
    const placeholders = dismissIds.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `UPDATE events SET dismissed_at = ?, seen_at = COALESCE(seen_at, ?)
         WHERE id IN (${placeholders}) AND dismissed_at IS NULL`,
      )
      .bind(now, now, ...dismissIds)
      .run();
    dismissed = Number(result.meta?.changes) || 0;
  }

  const current = await summary(db);
  return json({
    ok: true,
    markedSeen,
    dismissed,
    unseenCount: current.unseenCount,
    latestEventId: current.latestEventId,
    serverTime: new Date().toISOString(),
  });
}

export async function onRequest({ request, env }) {
  if (request.method === 'GET' || request.method === 'HEAD') return onRequestGet({ env });
  if (request.method === 'POST') return onRequestPost({ request, env });
  return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
}
