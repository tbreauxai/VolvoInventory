#!/usr/bin/env node
// Push the watcher's local SQLite state into Cloudflare D1.
//
// The Node watcher stays the only thing that talks to the dealer site (serial requests,
// robots.txt, 429 cooldowns, raw HTML archive). The static dashboard only reads D1, so after
// a sweep this command copies the read model up: polls, vehicles, events, and the first price
// seen per VIN.
//
// Usage:
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_D1_DATABASE_ID=... CLOUDFLARE_API_TOKEN=... npm run d1:push
//   npm run d1:push -- --dry-run      # print row counts, send nothing
//
// Full replace: the tables above are rewritten each run, which keeps the script idempotent
// and avoids tracking incremental diffs. Retained history (snapshots, raw pages) stays local.
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dataMarkKey, siteReadModelPrefix } from '../cloudflare/read-model.js';

const D1_ROW_PARAM_BUDGET = 90; // D1 allows ~100 bound parameters per statement.

// The local watcher only ever crawls the home store; competitor stores in config/sites.json
// are collected by browser capture and written by that path instead. Push therefore replaces
// the home store's rows only, leaving every other site_id untouched.
const SITE_ID = 'giles';

function fail(message) {
  console.error(`push-d1: ${message}`);
  process.exit(1);
}

function toNumber(value) {
  if (typeof value === 'bigint') return Number(value);
  return value === undefined ? null : value;
}

function parseArgs(argv) {
  const dbArg = argv.indexOf('--db');
  return {
    dryRun: argv.includes('--dry-run'),
    dbPath: dbArg >= 0 ? argv[dbArg + 1] : process.env.DB_PATH || 'data/watcher.sqlite',
  };
}

function readLocal(dbPath) {
  const db = new DatabaseSync(path.resolve(dbPath), { readOnly: true });
  try {
    const polls = db
      .prepare('SELECT * FROM polls ORDER BY id DESC LIMIT 50')
      .all()
      .map((row) => ({
        id: toNumber(row.id),
        trigger: row.trigger,
        started_at: row.started_at,
        finished_at: row.finished_at,
        status: row.status,
        vehicles_seen: toNumber(row.vehicles_seen),
        previous_count: toNumber(row.previous_count),
        pages_fetched: toNumber(row.pages_fetched),
        extraction_layer: row.extraction_layer,
        pagination_json: row.pagination_json,
        error: row.error,
        notes_json: row.notes_json,
        duration_ms: toNumber(row.duration_ms),
      }));

    const vehicles = db
      .prepare(
        'SELECT vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json FROM vehicles',
      )
      .all()
      .map((row) => ({
        vin: row.vin,
        first_seen_at: row.first_seen_at,
        last_seen_at: row.last_seen_at,
        last_poll_id: toNumber(row.last_poll_id),
        missing_polls: toNumber(row.missing_polls) ?? 0,
        removed_at: row.removed_at,
        record_json: row.record_json,
      }));

    const events = db
      .prepare(
        `SELECT id, poll_id, vin, type, created_at, priority, message, url, payload_json, seen_at, dismissed_at
         FROM events ORDER BY id`,
      )
      .all()
      .map((row) => ({
        id: toNumber(row.id),
        poll_id: toNumber(row.poll_id),
        vin: row.vin,
        type: row.type,
        created_at: row.created_at,
        priority: toNumber(row.priority) ?? 0,
        message: row.message,
        url: row.url,
        payload_json: row.payload_json,
        seen_at: row.seen_at,
        dismissed_at: row.dismissed_at,
      }));

    // Same rule as WatcherDb.firstSnapshotPrices(): the oldest retained snapshot per VIN.
    const firstPrices = [];
    for (const row of db
      .prepare(
        `SELECT vin, record_json FROM snapshots
         WHERE id IN (SELECT MIN(id) FROM snapshots GROUP BY vin)`,
      )
      .all()) {
      try {
        const record = JSON.parse(row.record_json);
        if (Number.isFinite(record.price)) firstPrices.push({ vin: row.vin, price: record.price });
      } catch {
        // skip unreadable snapshot
      }
    }

    const snapshotCount = toNumber(db.prepare('SELECT COUNT(*) AS count FROM snapshots').get().count) ?? 0;

    // Compact snapshots for D1: keep the latest snapshot per (day_key, vin) plus any
    // snapshot where price or status changed from the prior snapshot for that VIN.
    const rawSnapshots = db
      .prepare('SELECT id, poll_id, vin, captured_at, record_json FROM snapshots ORDER BY vin, id')
      .all();
    const byVinDay = new Map();
    const changedIds = new Set();
    const prevByVin = new Map();
    for (const row of rawSnapshots) {
      let record = {};
      try {
        record = JSON.parse(row.record_json || '{}');
      } catch {
        record = {};
      }
      const dayKey = String(row.captured_at || '').slice(0, 10);
      const id = toNumber(row.id);
      const price = record.price ?? null;
      const status = record.stock ? record.status ?? null : 'In Transit';
      const prev = prevByVin.get(row.vin);
      if (prev && (prev.price !== price || prev.status !== status)) {
        changedIds.add(id);
      }
      prevByVin.set(row.vin, { price, status });
      const discount =
        record.discount ??
        (record.msrp != null && price != null && record.msrp >= price ? record.msrp - price : null);
      const item = {
        id,
        poll_id: toNumber(row.poll_id),
        vin: row.vin,
        captured_at: row.captured_at,
        day_key: dayKey,
        price,
        msrp: record.msrp ?? null,
        discount,
        status,
        condition: record.condition ?? null,
        stock: record.stock ?? null,
        record_json: row.record_json,
      };
      byVinDay.set(`${row.vin}:${dayKey}`, item);
      if (changedIds.has(id)) {
        byVinDay.set(`${row.vin}:${dayKey}:chg:${id}`, item);
      }
    }
    const snapshots = [...byVinDay.values()].sort((a, b) => a.id - b.id);

    return { polls, vehicles, events, firstPrices, snapshots, snapshotCount };
  } finally {
    db.close();
  }
}

async function d1Fetch({ accountId, databaseId, token, sql, params }) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    },
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) {
    const detail = (body.errors || []).map((error) => error.message).join('; ') || `HTTP ${response.status}`;
    throw new Error(detail);
  }
  return body;
}

async function insertRows(client, table, columns, rows) {
  if (!rows.length) return;
  const perStatement = Math.max(1, Math.floor(D1_ROW_PARAM_BUDGET / columns.length));
  for (let index = 0; index < rows.length; index += perStatement) {
    const chunk = rows.slice(index, index + perStatement);
    const placeholders = chunk.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
    const params = chunk.flatMap((row) => columns.map((column) => row[column] ?? null));
    await d1Fetch({
      ...client,
      sql: `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders}`,
      params,
    });
  }
}

async function main() {
  const { dryRun, dbPath } = parseArgs(process.argv.slice(2));
  const data = readLocal(dbPath);

  console.log(
    `push-d1: ${data.vehicles.length} vehicles, ${data.events.length} events, ${data.polls.length} polls, ` +
      `${data.firstPrices.length} first prices, ${data.snapshots.length}/${data.snapshotCount} snapshots (local)`,
  );

  if (dryRun) {
    console.log('push-d1: --dry-run, nothing sent');
    return;
  }

  const client = {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: process.env.CLOUDFLARE_D1_DATABASE_ID,
    token: process.env.CLOUDFLARE_API_TOKEN,
  };
  const missing = Object.entries(client)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length) {
    fail(
      `missing ${missing.join(', ')}. Set CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID and ` +
        'CLOUDFLARE_API_TOKEN (D1 Edit permission) in the environment.',
    );
  }

  for (const table of ['snapshots', 'events', 'first_prices', 'vehicles', 'polls']) {
    await d1Fetch({ ...client, sql: `DELETE FROM ${table} WHERE site_id = ?`, params: [SITE_ID] });
  }

  await insertRows(
    client,
    'polls',
    [
      'site_id',
      'id',
      'trigger',
      'started_at',
      'finished_at',
      'status',
      'vehicles_seen',
      'previous_count',
      'pages_fetched',
      'extraction_layer',
      'pagination_json',
      'error',
      'notes_json',
      'duration_ms',
    ],
    data.polls.map((row) => ({ site_id: SITE_ID, ...row })),
  );
  await insertRows(
    client,
    'vehicles',
    ['site_id', 'vin', 'first_seen_at', 'last_seen_at', 'last_poll_id', 'missing_polls', 'removed_at', 'record_json'],
    data.vehicles.map((row) => ({ site_id: SITE_ID, ...row })),
  );
  await insertRows(
    client,
    'events',
    ['site_id', 'id', 'poll_id', 'vin', 'type', 'created_at', 'priority', 'message', 'url', 'payload_json', 'seen_at', 'dismissed_at'],
    data.events.map((row) => ({ site_id: SITE_ID, ...row })),
  );
  await insertRows(
    client,
    'first_prices',
    ['site_id', 'vin', 'price'],
    data.firstPrices.map((row) => ({ site_id: SITE_ID, ...row })),
  );
  await insertRows(
    client,
    'snapshots',
    ['site_id', 'id', 'poll_id', 'vin', 'captured_at', 'day_key', 'price', 'msrp', 'discount', 'status', 'condition', 'stock', 'record_json'],
    data.snapshots.map((row) => ({ site_id: SITE_ID, ...row })),
  );

  const meta = [
    [`snapshot_count:${SITE_ID}`, String(data.snapshotCount)],
    [`synced_at:${SITE_ID}`, new Date().toISOString()],
  ];
  for (const [key, value] of meta) {
    await d1Fetch({
      ...client,
      sql: 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      params: [key, value],
    });
  }

  // Mark the home store stale, then drop its cached read models so the next dashboard read
  // rebuilds them from the rows just pushed. A database without migration 005 has no
  // read_models table and simply skips this block.
  try {
    await d1Fetch({
      ...client,
      sql: `INSERT INTO read_models (key, body, updated_at) VALUES (?, '{}', ?)
            ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at`,
      params: [dataMarkKey(SITE_ID), new Date().toISOString()],
    });
    await d1Fetch({
      ...client,
      sql: "DELETE FROM read_models WHERE key LIKE ? ESCAPE '\\'",
      params: [`${siteReadModelPrefix(SITE_ID)}%`],
    });
  } catch (error) {
    if (!/no such table/i.test(error.message)) throw error;
  }

  console.log('push-d1: D1 updated');
}

main().catch((error) => fail(error.message));
