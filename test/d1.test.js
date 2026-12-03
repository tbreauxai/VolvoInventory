import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { collectInventory } from '../src/inventory.js';
import { WatcherDb } from '../src/db.js';
import { NEW_SOURCE_IDS, buildInventory } from '../cloudflare/lib.js';
import { onRequest as inventoryRoute } from '../functions/api/inventory.js';
import { onRequest as inventoryCsvRoute } from '../functions/api/inventory.csv.js';
import { onRequest as changesRoute } from '../functions/api/changes.js';
import { onRequest as healthRoute } from '../functions/api/health.js';
import { onRequest as seenRoute } from '../functions/api/seen.js';
import { onRequest as sweepRoute } from '../functions/api/sweep.js';

const NOW = '2026-11-03T12:00:00.000Z';

const RECORDS = [
  {
    vin: 'YV1AAAA0000000001',
    year: 2026,
    make: 'Volvo',
    model: 'XC90',
    trim: 'B6',
    title: '2026 Volvo XC90 B6',
    condition: 'New',
    price: 62000,
    priceText: '$62,000',
    status: 'In Stock',
    sources: ['all', 'new'],
    detailUrl: 'https://example.test/1',
  },
  {
    vin: 'YV1AAAA0000000002',
    year: 2026,
    make: 'Volvo',
    model: 'XC60',
    trim: 'B5',
    title: '2026 Volvo XC60 B5',
    condition: 'New',
    price: 52000,
    priceText: '$52,000',
    status: 'In Stock',
    sources: ['all'],
    detailUrl: 'https://example.test/2',
  },
  {
    vin: 'YV1AAAA0000000003',
    year: 2022,
    make: 'Volvo',
    model: 'XC40',
    trim: 'T5',
    title: '2022 Volvo XC40 T5',
    condition: 'Pre-Owned',
    price: 31000,
    priceText: '$31,000',
    status: 'In Stock',
    sources: ['all'],
    detailUrl: 'https://example.test/3',
  },
  {
    vin: 'YV1AAAA0000000004',
    year: 2023,
    make: 'Volvo',
    model: 'S60',
    trim: 'B5',
    title: '2023 Volvo S60 B5',
    condition: '',
    price: 38000,
    priceText: '$38,000',
    status: 'Loaner',
    sources: ['all'],
    detailUrl: 'https://example.test/4',
  },
];

// Minimal stand-in for the D1 binding: prepare()/bind()/all()/first()/run() over node:sqlite,
// which is the same SQL engine D1 runs.
class D1Shim {
  constructor(db) {
    this.db = db;
  }

  prepare(sql) {
    const statement = this.db.prepare(sql);
    const all = (params) => ({ results: statement.all(...params) });
    const first = (params) => statement.get(...params) ?? null;
    const run = (params) => {
      const info = statement.run(...params);
      return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
    };
    return {
      all: (...params) => all(params),
      first: (...params) => first(params),
      run: (...params) => run(params),
      bind: (...params) => ({
        all: () => all(params),
        first: () => first(params),
        run: () => run(params),
      }),
    };
  }
}

function createFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd1-test-'));
  const dbPath = path.join(dir, 'watcher.sqlite');
  const config = {
    storage: { dbPath },
    crawl: { sources: [{ id: 'all' }, { id: 'new', subsetOf: 'all' }] },
  };
  const logger = { error() {}, info() {}, warn() {}, debug() {} };
  const watcher = new WatcherDb({ config, logger });

  const pollId = watcher.startPoll({ trigger: 'baseline', startedAt: '2026-11-01T00:00:00.000Z' });
  for (const record of RECORDS) {
    watcher.upsertSighting({ vin: record.vin, record, now: '2026-11-01T00:00:00.000Z', pollId });
    // The first price seen for VIN 1 differs from its current price, so the price history has
    // something to report.
    const snapshot = record.vin === RECORDS[0].vin ? { ...record, price: 64000 } : record;
    watcher.insertSnapshot({
      pollId,
      vin: record.vin,
      capturedAt: '2026-11-01T00:00:00.000Z',
      source: 'all',
      record: snapshot,
    });
  }
  watcher.finishPoll(pollId, {
    status: 'ok',
    vehiclesSeen: RECORDS.length,
    pagesFetched: 8,
    finishedAt: '2026-11-01T00:04:00.000Z',
    durationMs: 240000,
  });
  watcher.insertEvent({
    pollId,
    vin: RECORDS[0].vin,
    type: 'PRICE_CHANGED',
    createdAt: '2026-11-02T00:00:00.000Z',
    priority: 70,
    message: 'Price dropped $2,000',
    payload: { price: { old: 64000, new: 62000, delta: -2000 } },
  });
  watcher.insertEvent({
    pollId,
    vin: RECORDS[3].vin,
    type: 'NEW_LISTING',
    createdAt: '2026-11-02T01:00:00.000Z',
    priority: 80,
    message: 'New listing: 2023 Volvo S60 B5',
    payload: { title: '2023 Volvo S60 B5' },
  });
  watcher.close();

  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec(fs.readFileSync(new URL('../cloudflare/schema.sql', import.meta.url), 'utf8'));
  sqlite.exec(
    `INSERT INTO first_prices (vin, price)
     SELECT vin, json_extract(record_json, '$.price') FROM snapshots
     WHERE id IN (SELECT MIN(id) FROM snapshots GROUP BY vin)`,
  );
  const snapshots = sqlite.prepare('SELECT COUNT(*) AS count FROM snapshots').get().count;
  sqlite.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('snapshot_count', String(snapshots));

  return {
    env: { DB: new D1Shim(sqlite) },
    watcherDb: new WatcherDbAccess(dbPath, config),
    config,
    cleanup() {
      sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Reopens the same file for the Node-side comparison.
class WatcherDbAccess {
  constructor(dbPath, config) {
    this.db = new WatcherDb({ config, logger: { error() {}, info() {}, warn() {}, debug() {} } });
  }
}

test('the Pages API returns the same inventory as the local Node API', async () => {
  const fixture = createFixture();
  try {
    const local = collectInventory({ db: fixture.watcherDb.db, config: fixture.config, now: NOW });
    const remote = await buildInventory(fixture.env, NOW);

    assert.equal(local.counts.total, 4);
    assert.equal(remote.counts.total, 4);
    assert.deepEqual(
      { new: remote.counts.new, loaner: remote.counts.loaner, preOwned: remote.counts.preOwned },
      { new: 1, loaner: 1, preOwned: 1 },
    );

    delete local.generatedAt;
    delete remote.generatedAt;
    assert.deepEqual(remote, local);

    const xc90 = remote.new[0];
    assert.equal(xc90.firstPrice, 64000);
    assert.equal(xc90.lastPriceDelta, -2000);
    assert.equal(xc90.priceChangeCount, 1);
    fixture.watcherDb.db.close();
  } finally {
    fixture.cleanup();
  }
});

test('NEW_SOURCE_IDS stays in step with config/site.json', () => {
  const config = JSON.parse(fs.readFileSync(new URL('../config/site.json', import.meta.url), 'utf8'));
  const childIds = config.crawl.sources.filter((source) => source.subsetOf).map((source) => source.id);
  assert.deepEqual(NEW_SOURCE_IDS, childIds);
});

test('GET /api/inventory serves the grouped inventory from D1', async () => {
  const fixture = createFixture();
  try {
    const response = await inventoryRoute({ request: new Request('https://dash.test/api/inventory'), env: fixture.env });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.counts.total, 4);
    assert.equal(body.loaner[0].vin, 'YV1AAAA0000000002');
    assert.equal(body.unknown[0].vin, 'YV1AAAA0000000004');
  } finally {
    fixture.cleanup();
  }
});

test('GET /api/inventory.csv streams the same rows as CSV', async () => {
  const fixture = createFixture();
  try {
    const response = await inventoryCsvRoute({
      request: new Request('https://dash.test/api/inventory.csv'),
      env: fixture.env,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/csv/);
    const csv = await response.text();
    assert.match(csv.split('\n')[0], /^group,vin,year,make,model/);
    assert.match(csv, /YV1AAAA0000000001/);
  } finally {
    fixture.cleanup();
  }
});

test('GET /api/changes filters and reports unseen counts from D1', async () => {
  const fixture = createFixture();
  try {
    const response = await changesRoute({
      request: new Request('https://dash.test/api/changes?limit=10'),
      env: fixture.env,
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.count, 2);
    assert.equal(body.unseenCount, 2);
    assert.ok(body.latestId > 0);

    const filtered = await changesRoute({
      request: new Request('https://dash.test/api/changes?types=PRICE_CHANGED'),
      env: fixture.env,
    });
    const priceOnly = await filtered.json();
    assert.equal(priceOnly.count, 1);
    assert.equal(priceOnly.items[0].type, 'PRICE_CHANGED');
    assert.equal(priceOnly.items[0].title, null);
  } finally {
    fixture.cleanup();
  }
});

test('POST /api/seen marks and dismisses events in D1', async () => {
  const fixture = createFixture();
  try {
    const list = await changesRoute({ request: new Request('https://dash.test/api/changes'), env: fixture.env });
    const { items } = await list.json();
    const target = items[0].id;

    const response = await seenRoute({
      request: new Request('https://dash.test/api/seen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [target], dismiss: [items[1].id] }),
      }),
      env: fixture.env,
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.markedSeen, 1);
    assert.equal(body.dismissed, 1);
    assert.equal(body.unseenCount, 0);

    const after = await changesRoute({ request: new Request('https://dash.test/api/changes'), env: fixture.env });
    const remaining = await after.json();
    assert.equal(remaining.count, 1, 'the dismissed event leaves the default feed, the seen one stays');
    assert.equal(remaining.items[0].id, target);
    assert.equal(remaining.items[0].seen, true);
  } finally {
    fixture.cleanup();
  }
});

test('GET /api/health reports the last poll and D1 counts', async () => {
  const fixture = createFixture();
  try {
    const response = await healthRoute({ request: new Request('https://dash.test/api/health'), env: fixture.env });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.poll.status, 'ok');
    assert.equal(body.poll.pagesFetched, 8);
    assert.equal(body.stats.vehicles, 4);
    assert.equal(body.stats.snapshots, 4);
    assert.equal(body.stats.events, 2);
    assert.equal(body.scheduler, null);
    assert.equal(body.rawPages.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test('POST /api/sweep starts a D1 sweep, rejects concurrent runs, and rejects GET', async () => {
  const fixture = createFixture();
  try {
    let scheduled = null;
    const post = await sweepRoute({
      request: new Request('https://dash.test/api/sweep', { method: 'POST' }),
      env: {
        ...fixture.env,
        __fetchImpl: async () => new Response('Not found', { status: 404 }),
      },
      waitUntil: (promise) => {
        scheduled = promise;
      },
    });
    assert.equal(post.status, 202);
    const body = await post.json();
    assert.equal(body.ok, true);
    assert.equal(body.started, true);
    assert.ok(body.pollId > 0);

    // While running, health reports scheduler.running = true and a second POST returns 409.
    const healthDuring = await healthRoute({
      request: new Request('https://dash.test/api/health'),
      env: fixture.env,
    });
    const healthBody = await healthDuring.json();
    assert.equal(healthBody.scheduler?.running, true);

    const conflict = await sweepRoute({
      request: new Request('https://dash.test/api/sweep', { method: 'POST' }),
      env: fixture.env,
    });
    assert.equal(conflict.status, 409);

    await scheduled;

    const get = await sweepRoute({ request: new Request('https://dash.test/api/sweep'), env: fixture.env });
    assert.equal(get.status, 405);
  } finally {
    fixture.cleanup();
  }
});

test('non-GET requests are rejected by the read-only routes', async () => {
  const fixture = createFixture();
  try {
    for (const route of [inventoryRoute, changesRoute, healthRoute, inventoryCsvRoute]) {
      const response = await route({
        request: new Request('https://dash.test/api/inventory', { method: 'DELETE' }),
        env: fixture.env,
      });
      assert.equal(response.status, 405);
    }
  } finally {
    fixture.cleanup();
  }
});
