import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { collectInventory } from '../src/inventory.js';
import { WatcherDb } from '../src/db.js';
import { combinePageTotals } from '../cloudflare/capture.js';
import { siteConfig } from '../cloudflare/generated-config.js';
import { runD1Sweep } from '../cloudflare/sweep.js';
import { NEW_SOURCE_IDS, buildInventory } from '../cloudflare/lib.js';
import {
  READ_MODEL_VERSION,
  dataMarkKey,
  getReadModel,
  invalidateSiteReadModels,
  putReadModel,
} from '../cloudflare/read-model.js';
import { onRequest as inventoryRoute } from '../functions/api/inventory.js';
import { onRequest as inventoryCsvRoute } from '../functions/api/inventory.csv.js';
import { onRequest as changesRoute } from '../functions/api/changes.js';
import { onRequest as healthRoute } from '../functions/api/health.js';
import { onRequest as sitesRoute } from '../functions/api/sites.js';
import { onRequest as versionRoute } from '../functions/api/version.js';
import { onRequest as seenRoute } from '../functions/api/seen.js';
import { onRequest as sweepRoute } from '../functions/api/sweep.js';
import { onRequest as captureRoute } from '../functions/api/capture.js';
import { onRequest as dailyRoute } from '../functions/api/daily.js';
import { onRequest as dailyCsvRoute } from '../functions/api/daily.csv.js';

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

  // The D1 side is a separate database, the way the real deployment is: the watcher's SQLite
  // file keeps its own tables, and push copies rows across with site_id = 'giles'.
  const sqlite = new DatabaseSync(path.join(dir, 'd1.sqlite'));
  sqlite.exec(fs.readFileSync(new URL('../cloudflare/schema.sql', import.meta.url), 'utf8'));
  sqlite.exec(`ATTACH DATABASE '${dbPath.replaceAll("'", "''")}' AS watcher`);
  sqlite.exec(
    `INSERT INTO polls (site_id, id, trigger, started_at, finished_at, status, vehicles_seen, previous_count, pages_fetched, extraction_layer, pagination_json, error, notes_json, duration_ms)
     SELECT 'giles', id, trigger, started_at, finished_at, status, vehicles_seen, previous_count, pages_fetched, extraction_layer, pagination_json, error, notes_json, duration_ms FROM watcher.polls`,
  );
  sqlite.exec(
    `INSERT INTO vehicles (site_id, vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json)
     SELECT 'giles', vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json FROM watcher.vehicles`,
  );
  sqlite.exec(
    `INSERT INTO events (site_id, id, poll_id, vin, type, created_at, priority, message, url, payload_json, seen_at, dismissed_at)
     SELECT 'giles', id, poll_id, vin, type, created_at, priority, message, url, payload_json, seen_at, dismissed_at FROM watcher.events`,
  );
  sqlite.exec(
    `INSERT INTO first_prices (site_id, vin, price)
     SELECT 'giles', vin, json_extract(record_json, '$.price') FROM watcher.snapshots
     WHERE id IN (SELECT MIN(id) FROM watcher.snapshots GROUP BY vin)`,
  );
  const snapshots = sqlite.prepare('SELECT COUNT(*) AS count FROM watcher.snapshots').get().count;
  sqlite.exec('DETACH DATABASE watcher');
  sqlite
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
    .run('snapshot_count:giles', String(snapshots));

  const watcherDb = new WatcherDbAccess(dbPath, config);
  const fixture = {
    env: { DB: new D1Shim(sqlite) },
    sqlite,
    watcherDb,
    config,
    cleanup() {
      // Close both database connections before attempting directory removal
      sqlite.close();
      watcherDb.db?.close();
      // On Windows, files may remain locked briefly after close(); retry with backoff
      let attempts = 0;
      const maxAttempts = 10;
      while (attempts < maxAttempts) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          return;
        } catch (err) {
          if (err.code === 'EPERM' || err.code === 'EBUSY') {
            attempts++;
            if (attempts >= maxAttempts) throw err;
            // Small delay before retry
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          } else {
            throw err;
          }
        }
      }
    },
  };
  return fixture;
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
    const remote = await buildInventory(fixture.env, { now: NOW });

    assert.equal(local.counts.total, 4);
    assert.equal(remote.counts.total, 4);
    assert.deepEqual(
      { new: remote.counts.new, loaner: remote.counts.loaner, preOwned: remote.counts.preOwned },
      { new: 1, loaner: 1, preOwned: 1 },
    );

    delete local.generatedAt;
    delete remote.generatedAt;
    delete remote.siteId;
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

test('every read is scoped to one store, and the registry lists all tracked stores', async () => {
  const fixture = createFixture();
  try {
    const rival = {
      vin: 'YV1AAAA0000000002',
      year: 2025,
      make: 'Volvo',
      model: 'XC90',
      title: '2025 Volvo XC90',
      condition: 'Used',
      price: 48000,
      priceText: '$48,000',
      sources: [],
      detailUrl: 'https://competitor.test/1',
    };
    fixture.sqlite
      .prepare(
        `INSERT INTO vehicles (site_id, vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json)
         VALUES (?, ?, ?, ?, ?, 0, NULL, ?)`,
      )
      .run(
        'baton-rouge',
        rival.vin,
        '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z',
        1,
        JSON.stringify(rival),
      );
    fixture.sqlite
      .prepare(
        `INSERT INTO events (site_id, id, poll_id, vin, type, created_at, priority, message, url, payload_json, seen_at, dismissed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '{}', NULL, NULL)`,
      )
      .run('baton-rouge', 99, 99, rival.vin, 'NEW_LISTING', '2026-11-02T00:00:00.000Z', 80, 'Competitor listing');
    fixture.sqlite
      .prepare('INSERT INTO first_prices (site_id, vin, price) VALUES (?, ?, ?)')
      .run('baton-rouge', rival.vin, 52000);
    fixture.sqlite
      .prepare(
        'INSERT INTO polls (site_id, id, trigger, started_at, finished_at, status, vehicles_seen) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('baton-rouge', 99, 'capture', '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z', 'ok', 1);

    const home = await buildInventory(fixture.env, { now: NOW });
    assert.equal(home.counts.total, 4, 'a competitor VIN cannot leak into the home store');

    const competitor = await buildInventory(fixture.env, { siteId: 'baton-rouge', now: NOW });
    assert.equal(competitor.counts.total, 1);
    assert.equal(competitor.counts.preOwned, 1, 'a captured used condition is trusted as-is');
    assert.equal(competitor.preOwned[0].firstPrice, 52000);

    const routed = await inventoryRoute({
      request: new Request('https://dash.test/api/inventory?site=baton-rouge'),
      env: fixture.env,
    });
    assert.equal(routed.status, 200);
    assert.equal((await routed.json()).counts.total, 1);

    const unknownSite = await inventoryRoute({
      request: new Request('https://dash.test/api/inventory?site=carvana'),
      env: fixture.env,
    });
    assert.equal(unknownSite.status, 404);

    const competitorFeed = await changesRoute({
      request: new Request('https://dash.test/api/changes?site=baton-rouge'),
      env: fixture.env,
    });
    const competitorFeedBody = await competitorFeed.json();
    assert.equal(competitorFeedBody.count, 1);
    assert.equal(competitorFeedBody.unseenCount, 1);

    // Marking the competitor feed seen must not touch the home store's unseen count.
    await seenRoute({
      request: new Request('https://dash.test/api/seen?site=baton-rouge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
      }),
      env: fixture.env,
    });
    const homeFeed = await changesRoute({
      request: new Request('https://dash.test/api/changes'),
      env: fixture.env,
    });
    assert.equal((await homeFeed.json()).unseenCount, 2);

    const registry = await sitesRoute({
      request: new Request('https://dash.test/api/sites'),
      env: fixture.env,
    });
    const registryBody = await registry.json();
    assert.equal(registryBody.sites.length, 3);
    assert.equal(registryBody.defaultSiteId, 'giles');
    const batonRouge = registryBody.sites.find((site) => site.id === 'baton-rouge');
    assert.equal(batonRouge.hasData, true);
    assert.equal(batonRouge.stats.vehicles, 1);
    const bergeron = registryBody.sites.find((site) => site.id === 'bergeron');
    assert.equal(bergeron.hasData, false);
    assert.equal(bergeron.method, 'capture');

    const refused = await sweepRoute({
      request: new Request('https://dash.test/api/sweep?site=bergeron', { method: 'POST' }),
      env: fixture.env,
    });
    assert.equal(refused.status, 409, 'capture-only stores are never crawled');
  } finally {
    fixture.cleanup();
  }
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

    const version = await versionRoute({
      request: new Request('https://dash.test/api/version'),
      env: fixture.env,
    });
    const versionBody = await version.json();
    assert.equal(version.status, 200);
    assert.equal(versionBody.polls.giles, body.poll.id);

    // A running poll must not advance the version: its data is not written yet.
    const running = await fixture.env.DB.prepare(
      "INSERT INTO polls (site_id, trigger, started_at, status) VALUES ('giles', 'manual', ?, 'running')",
    )
      .bind('2026-11-03T12:01:00.000Z')
      .run();
    const runningId = Number(running.meta.last_row_id);
    const runningVersion = await versionRoute({
      request: new Request('https://dash.test/api/version'),
      env: fixture.env,
    });
    assert.equal((await runningVersion.json()).polls.giles, body.poll.id);

    await fixture.env.DB.prepare("UPDATE polls SET status = 'ok', finished_at = ? WHERE id = ?")
      .bind('2026-11-03T12:02:00.000Z', runningId)
      .run();
    const finishedVersion = await versionRoute({
      request: new Request('https://dash.test/api/version'),
      env: fixture.env,
    });
    assert.equal((await finishedVersion.json()).polls.giles, runningId);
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
    assert.ok(
      fixture.sqlite.prepare("SELECT updated_at FROM read_models WHERE key = 'mark:giles:data'").get(),
      'the finished sweep bumps the data mark so cached answers are rebuilt',
    );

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

// A Dealer.com competitor page, shaped like the real Bergeron new-inventory HTML: the whole
// listing lives in DDC.WS.state['ws-inv-data']['inventory-data-bus2'].WIS.
function ddcVehicle({ vin, msrp, price, model = 'XC90', trim = 'B6 Plus 7-Seater', stock = '2602020' }) {
  const dollars = (value) => `$${value.toLocaleString('en-US')}`;
  return {
    vin,
    condition: 'New',
    type: 'new',
    year: 2026,
    make: 'Volvo',
    model,
    trim,
    title: ['2026 Volvo', `${model} ${trim} AWD`],
    stockNumber: stock,
    link: `/new/Volvo/2026-Volvo-${model}--${vin.toLowerCase()}.htm`,
    status: 'live',
    bodyStyle: 'SUV',
    attributes: [
      { name: 'stockNumber', label: 'Stock Number', value: stock },
      { name: 'exteriorColor', value: 'Vapour Grey' },
    ],
    trackingAttributes: [{ name: 'exteriorColor', value: 'Vapour Grey' }],
    trackingPricing: { internetPrice: msrp.toLocaleString('en-US'), askingPrice: '0' },
    pricing: {
      retailPrice: dollars(msrp),
      dprice: [
        { label: 'MSRP', type: 'MIDDLE', typeClass: 'msrp', value: dollars(msrp) },
        { label: 'Dealer Fees', type: '+', typeClass: 'ABCRule', value: '$459' },
        { label: 'Price', type: 'TOTAL', typeClass: 'internetPrice', value: dollars(msrp) },
        {
          label: 'Bergeron Price',
          type: 'SIF',
          typeClass: 'SIFRule',
          value: dollars(price),
          isFinalPrice: true,
        },
      ],
    },
    images: [{ uri: 'https://pictures.dealer.com/b/bergeronvolvovcna/1992/examplex.jpg' }],
  };
}

function ddcPage(vehicles, { totalCount = vehicles.length, pageSize = 24, pageStart = 0 } = {}) {
  const payload = {
    moreRequestData: { pageAlias: 'INVENTORY_LISTING_DEFAULT_AUTO_NEW', siteId: 'bergeronvolvovcna' },
    WIS: { pageInfo: { totalCount, pageSize, pageStart }, inventory: vehicles },
  };
  return `<!doctype html><html><body><script>
DDC.WS.state['ws-inv-data'] = DDC.WS.state['ws-inv-data'] || {};
DDC.WS.state['ws-inv-data']['inventory-data-bus2'] = ${JSON.stringify(payload)};
</script></body></html>`;
}

test('a captured competitor page updates only that store, and a partial page never marks cars sold', async () => {
  const fixture = createFixture();
  const xc90 = ddcVehicle({ vin: 'YV4062PE8T1478433', msrp: 71354, price: 69854 });
  const xc60 = ddcVehicle({
    vin: 'YV4062PE2T1499813',
    msrp: 65000,
    price: 64000,
    model: 'XC60',
    trim: 'B5 Core',
    stock: '2603550',
  });

  try {
    const first = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: ddcPage([xc90, xc60], { totalCount: 109 }),
      }),
      env: fixture.env,
    });
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.ok, true);
    assert.equal(firstBody.total, 2);
    assert.equal(firstBody.totalCount, 109);
    assert.equal(firstBody.complete, false);
    assert.equal(firstBody.removalsAllowed, false, 'one page of a 109-car site proves nothing');

    const captured = await buildInventory(fixture.env, { siteId: 'bergeron', now: NOW });
    assert.equal(captured.counts.total, 2);
    assert.equal(captured.counts.new, 2, 'published New condition is trusted for a capture-only store');
    const capturedXc90 = captured.new.find((row) => row.vin === xc90.vin);
    assert.equal(capturedXc90.price, 69854, 'the price the site marks final wins over its Price total');
    assert.equal(capturedXc90.msrp, 71354);
    assert.equal(capturedXc90.condition, 'New');

    const home = await buildInventory(fixture.env, { now: NOW });
    assert.equal(home.counts.total, 4, 'a capture never touches the home store');

    // A second capture covering everything the site advertises earns removal detection and
    // sees the price drop.
    const second = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pages: [
            {
              url: 'https://www.bergeronvolvocars.com/new-inventory/index.htm',
              html: ddcPage([ddcVehicle({ vin: xc90.vin, msrp: 71354, price: 68000 }), xc60], {
                totalCount: 2,
              }),
            },
          ],
        }),
      }),
      env: fixture.env,
    });
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.equal(secondBody.complete, true);
    assert.equal(secondBody.removalsAllowed, true);
    assert.equal(secondBody.diff.priceChanges, 1);

    const events = fixture.sqlite
      .prepare("SELECT type, message FROM events WHERE site_id = 'bergeron' ORDER BY id")
      .all();
    assert.equal(events.filter((event) => event.type === 'PRICE_CHANGED').length, 1);
    assert.match(events.find((event) => event.type === 'PRICE_CHANGED').message, /\$69,854 → \$68,000/);

    const poll = fixture.sqlite
      .prepare("SELECT status, trigger, extraction_layer, pagination_json FROM polls WHERE site_id = 'bergeron' ORDER BY id DESC LIMIT 1")
      .get();
    assert.equal(poll.status, 'ok');
    assert.equal(poll.trigger, 'capture');
    assert.equal(poll.extraction_layer, 'embedded');
    assert.equal(JSON.parse(poll.pagination_json).removalsAllowed, true);
  } finally {
    fixture.cleanup();
  }
});

test('the capture endpoint refuses crawled stores, empty bodies, and junk pages', async () => {
  const fixture = createFixture();
  try {
    const home = await captureRoute({
      request: new Request('https://dash.test/api/capture', { method: 'POST', body: '<html></html>' }),
      env: fixture.env,
    });
    assert.equal(home.status, 409, 'the home store is swept, not captured');

    const empty = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', { method: 'POST', body: '   ' }),
      env: fixture.env,
    });
    assert.equal(empty.status, 400);

    const unknownSite = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=carvana', { method: 'POST', body: 'x' }),
      env: fixture.env,
    });
    assert.equal(unknownSite.status, 404);

    const blocked = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: '<html><body>Access Denied</body></html>',
      }),
      env: fixture.env,
    });
    assert.equal(blocked.status, 422, 'a block page is never recorded as empty inventory');
    const blockedBody = await blocked.json();
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.total, 0);

    const failedPoll = fixture.sqlite
      .prepare("SELECT status, error FROM polls WHERE site_id = 'bergeron' ORDER BY id DESC LIMIT 1")
      .get();
    assert.equal(failedPoll.status, 'failed');
    assert.match(failedPoll.error, /zero vehicles/);
    const failure = fixture.sqlite
      .prepare("SELECT type FROM events WHERE site_id = 'bergeron' ORDER BY id DESC LIMIT 1")
      .get();
    assert.equal(failure.type, 'SCRAPE_FAILED');

    const get = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron'),
      env: fixture.env,
    });
    assert.equal(get.status, 405);
  } finally {
    fixture.cleanup();
  }
});

// Baton Rouge runs on Team Velocity, not Dealer.com: each vehicle is a schema.org Vehicle
// block and the page declares the listing size in an ItemList.
function brVehicle({
  vin,
  model = 'XC40',
  trim = 'Plus',
  year = 2026,
  price = 39900,
  stock = 'TT15462',
  availability = 'InStock',
}) {
  const url = `https://www.volvocarsbatonrouge.com/viewdetails/new/${vin.toLowerCase()}/${year}-volvo-${model
    .toLowerCase()
    .replace(/\s+/g, '-')}-sport-utility`;
  return {
    '@context': 'https://schema.org',
    '@type': 'Vehicle',
    '@id': `${url}#vehicle`,
    url,
    itemCondition: 'https://schema.org/NewCondition',
    vehicleIdentificationNumber: vin,
    productID: vin,
    vehicleModelDate: String(year),
    model,
    sku: stock,
    brand: { '@type': 'Brand', name: 'Volvo' },
    vehicleConfiguration: trim,
    vehicleInteriorColor: 'N/A',
    vehicleTransmission: 'Automatic',
    color: 'Vapour Grey Metallic',
    image: { '@type': 'ImageObject', contentUrl: 'https://content.homenetiol.com/x.jpg', fileFormat: '.jpg' },
    offers: {
      '@type': 'Offer',
      url,
      price: String(price),
      priceCurrency: 'USD',
      availability: `https://schema.org/${availability}`,
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@id': 'https://www.volvocarsbatonrouge.com/#autodealer' },
    },
    name: `New ${year} Volvo ${model} ${trim}`,
    description: `New ${year} Volvo ${model} ${trim} for sale in Baton Rouge, LA. VIN ${vin}, stock ${stock}.`,
  };
}

function brPage(vehicles, { total = vehicles.length, declared = null } = {}) {
  const blocks = vehicles.map(
    (vehicle) => `<script type="application/ld+json">${JSON.stringify(vehicle)}</script>`,
  );
  if (declared != null) {
    blocks.unshift(
      `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        '@id': 'https://www.volvocarsbatonrouge.com/inventory/new#collectionpage',
        url: 'https://www.volvocarsbatonrouge.com/inventory/new',
        name: 'New Volvo for Sale or Lease in Baton Rouge, LA',
        description: `Browse ${declared} total new Volvo vehicles for sale at Volvo Cars Baton Rouge, LA.`,
        mainEntity: { '@id': 'https://www.volvocarsbatonrouge.com/inventory/new#inventory-list' },
      })}</script>`,
    );
  }
  const list = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    '@id': 'https://www.volvocarsbatonrouge.com/inventory/new#inventory-list',
    numberOfItems: total,
    itemListElement: vehicles.map((vehicle, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      item: { '@id': vehicle['@id'] },
    })),
  };
  blocks.push(`<script type="application/ld+json">${JSON.stringify(list)}</script>`);
  return `<!doctype html><html><body>${blocks.join('')}</body></html>`;
}

test('a JSON-LD capture fills Baton Rouge and trusts only the declared listing size', async () => {
  const fixture = createFixture();
  const xc40Vin = 'YV4K92UC4T2888370';
  const xc60Vin = 'YV4M22RJ5V1570206';
  const xc40 = brVehicle({ vin: xc40Vin, price: 39900 });
  const xc60 = brVehicle({
    vin: xc60Vin,
    model: 'XC60',
    trim: 'Core',
    year: 2027,
    price: 48758,
    stock: 'TV15101',
  });

  try {
    const first = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=baton-rouge', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: brPage([xc40, xc60], { total: 2 }),
      }),
      env: fixture.env,
    });
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.total, 2);
    assert.equal(
      firstBody.complete,
      false,
      'an ItemList counts what that render served: Baton Rouge shows 7 rows but advertises 80',
    );
    assert.equal(firstBody.removalsAllowed, false);
    assert.equal(firstBody.totalSource, 'page-render');

    const inventory = await buildInventory(fixture.env, { siteId: 'baton-rouge', now: NOW });
    assert.equal(inventory.counts.new, 2);
    const row = inventory.new.find((entry) => entry.vin === xc40Vin);
    assert.equal(row.price, 39900);
    assert.equal(row.model, 'XC40');
    assert.equal(row.trim, 'Plus');
    assert.equal(row.stock, 'TT15462');
    assert.match(row.detailUrl, /\/viewdetails\/new\/yv4k92uc4t2888370\//);

    const stored = JSON.parse(
      fixture.sqlite
        .prepare(`SELECT record_json FROM vehicles WHERE site_id = 'baton-rouge' AND vin = ?`)
        .get(xc40Vin).record_json,
    );
    assert.equal(stored.condition, 'New');
    assert.equal(stored.status, 'On The Lot', 'schema.org InStock reads as on the lot');
    assert.equal(stored.interiorColor, null, '"N/A" is not a colour');
    assert.match(stored.imageUrl, /^https:\/\/content\.homenetiol\.com\/x\.jpg$/);

    const poll = fixture.sqlite
      .prepare("SELECT extraction_layer FROM polls WHERE site_id = 'baton-rouge' ORDER BY id DESC LIMIT 1")
      .get();
    assert.equal(poll.extraction_layer, 'jsonld');

    // The caller can name the count the page shows; only a capture holding that many VINs
    // becomes complete.
    const declared = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=baton-rouge&total=2', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: brPage([xc40, xc60], { total: 2 }),
      }),
      env: fixture.env,
    });
    const declaredBody = await declared.json();
    assert.equal(declaredBody.complete, true);
    assert.equal(declaredBody.totalSource, 'requested');

    // The page states "Browse 80 total new Volvo vehicles" while rendering 7: that stated total
    // governs completeness, and a smaller hand-passed total never overrides it.
    const declaredPage = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=baton-rouge&total=2', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: brPage([xc40, xc60], { total: 2, declared: 80 }),
      }),
      env: fixture.env,
    });
    const declaredPageBody = await declaredPage.json();
    assert.equal(declaredPageBody.totalCount, 80);
    assert.equal(declaredPageBody.totalSource, 'page-declared');
    assert.equal(declaredPageBody.complete, false, '7 of 80 is not a complete snapshot');

    const badTotal = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=baton-rouge&total=abc', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: brPage([xc40, xc60], { total: 2 }),
      }),
      env: fixture.env,
    });
    assert.equal(badTotal.status, 400);

    // A page that advertises 60 vehicles while carrying two is a partial capture: prices move,
    // nothing is ever marked sold.
    const partial = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=baton-rouge', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: brPage([xc40], { total: 60 }),
      }),
      env: fixture.env,
    });
    const partialBody = await partial.json();
    assert.equal(partialBody.complete, false);
    assert.equal(partialBody.removalsAllowed, false);
    assert.equal(
      (await buildInventory(fixture.env, { siteId: 'baton-rouge', now: NOW })).counts.total,
      2,
      'a partial capture never retires the vehicles it did not see',
    );
  } finally {
    fixture.cleanup();
  }
});

// Baton Rouge's real listings are card pages: one model per page, each card a
// div[data-itemid] with a data-vin, a VDP link and a price block.
function brSrpVehicle({
  vin,
  title = '2026 Volvo XC60 B5 AWD Plus',
  price = 51282,
  msrp = 58905,
  cta = true,
  slug = '2026-volvo-xc60-sport-utility',
}) {
  const lower = vin.toLowerCase();
  return `<div data-itemid="Volvo-XC60-Plus-${vin}" data-ccode="" class="clean-design-srp-card">
<a href="https://www.volvocarsbatonrouge.com/viewdetails/new/${lower}/${slug}?type=cash" class="srp-vehicle-box">
<img src="https://content.homenetiol.com/x.jpg" class="img-fluid srp-vehiclebox-image" title="${title}">
<em class="primaryicon-options-btn-new info-icon-css" data-vin="${vin}" tabindex="0"></em>
<h2 class="mb-0 vehiclebox-title-main"> ${title} </h2>
<div id="${lower}-price-summary-value" class="">${msrp.toLocaleString('en-US')}</div>
${
  cta
    ? `<div id="cta-params-${vin}" data-cta-params="{&quot;priceLabel&quot;:&quot;Your Price&quot;,&quot;priceValue&quot;:${price}.0}"></div>`
    : ''
}
</a></div>`;
}

function brSrpPage(cards, { total = cards.length } = {}) {
  return `<!doctype html><html><body><div class="vehicle_results_block"><div class="vehicle_results_label">Results: ${total} Vehicles</div></div><div class="srp-vehicles-container">${cards.join('')}</div></body></html>`;
}

test('a model page capture reads the cards, and only a store-wide total can report removals', async () => {
  const fixture = createFixture();
  const xc60Vin = 'YV4M12RC1T1481461';
  const xc60Page = brSrpPage([
    brSrpVehicle({ vin: xc60Vin, price: 51282, msrp: 58905 }),
    brSrpVehicle({ vin: 'YV4M12RC9T1454928', title: '2026 Volvo XC60 B5 AWD Core', price: 50100, msrp: 58000 }),
  ]);
  const xc90Page = brSrpPage([
    brSrpVehicle({
      vin: 'YV4062PE5T1501747',
      title: '2026 Volvo XC90 B5 AWD Plus',
      price: 60286,
      msrp: 68000,
      slug: '2026-volvo-xc90-sport-utility',
    }),
  ]);
  const xc60Url = 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc60';

  const post = (pages, query = '') =>
    captureRoute({
      request: new Request(`https://dash.test/api/capture?site=baton-rouge${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pages }),
      }),
      env: fixture.env,
    });

  try {
    const first = await post([{ url: xc60Url, html: xc60Page }]);
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.total, 2);
    assert.equal(firstBody.totalCount, 2, '"Results: 2 Vehicles" describes this page');
    assert.equal(firstBody.complete, false, 'one model page is not the whole store');

    const inventory = await buildInventory(fixture.env, { siteId: 'baton-rouge', now: NOW });
    const row = inventory.new.find((entry) => entry.vin === xc60Vin);
    assert.equal(row.price, 51282, 'the advertised CTA price, not the MSRP panel above it');
    assert.equal(row.msrp, 58905);
    assert.equal(row.model, 'XC60');
    assert.equal(row.trim, 'B5 AWD Plus');
    assert.match(row.detailUrl, /\/viewdetails\/new\/yv4m12rc1t1481461\//);

    // The overview page states the store total (80) while carrying no cars of its own.
    const withOverview = await post([
      {
        url: 'https://www.volvocarsbatonrouge.com/inventory/new/volvo',
        html: brPage([], { declared: 80 }),
      },
      { url: xc60Url, html: xc60Page },
      { url: 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc90', html: xc90Page },
    ]);
    const overviewBody = await withOverview.json();
    assert.equal(overviewBody.total, 3);
    assert.equal(overviewBody.totalCount, 80);
    assert.equal(overviewBody.totalSource, 'page-declared');
    assert.equal(overviewBody.complete, false, '3 of 80 is not a complete store snapshot');

    // Naming the store total by hand still demands that many distinct VINs.
    const named = await post([{ url: xc60Url, html: xc60Page }], '&total=80');
    const namedBody = await named.json();
    assert.equal(namedBody.totalCount, 80);
    assert.equal(namedBody.complete, false);
  } finally {
    fixture.cleanup();
  }
});

test('combinePageTotals does not double-count paginated pages of the same model', () => {
  const page1 = {
    url: 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc60?page=1',
    pageInfo: { totalCount: 40, totalCountSource: 'results-label', totalCountTrusted: true },
  };
  const page2 = {
    url: 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc60?page=2',
    pageInfo: { totalCount: 40, totalCountSource: 'results-label', totalCountTrusted: true },
  };
  const page3 = {
    url: 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc90?page=1',
    pageInfo: { totalCount: 20, totalCountSource: 'results-label', totalCountTrusted: true },
  };

  const totals = combinePageTotals([page1, page2, page3]);
  assert.equal(totals.pageTotals, 60, 'page=1 and page=2 of XC60 count once each: 40 + 20');
  assert.equal(totals.storeWide, null);
});

test('combinePageTotals still sums distinct model pages', () => {
  const xc60 = {
    url: 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc60',
    pageInfo: { totalCount: 40, totalCountSource: 'results-label', totalCountTrusted: true },
  };
  const xc90 = {
    url: 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc90',
    pageInfo: { totalCount: 20, totalCountSource: 'results-label', totalCountTrusted: true },
  };

  const totals = combinePageTotals([xc60, xc90]);
  assert.equal(totals.pageTotals, 60, 'distinct models sum: 40 + 20');
});

test('MSRP is only reported when the site shows a list price above the sale price', async () => {
  const fixture = createFixture();
  const mirroredVin = 'YV4M12RC1T1481461'; // the panel repeats the advertised price
  const splitVin = 'YV4M12RC9T1454928'; // the CTA element lives outside the card
  const panelOnlyVin = 'YV4062PE5T1501747'; // no CTA at all
  const jsonLdMirrorVin = 'YV4K92UC3T2903893'; // offers.highPrice mirrors offers.price
  const jsonLdRealVin = 'YV4M22RC0V1571510';

  const modelUrl = 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc60';
  const mirroredPage = brSrpPage([brSrpVehicle({ vin: mirroredVin, price: 51282, msrp: 51282 })]);
  const splitPage =
    brSrpPage([brSrpVehicle({ vin: splitVin, price: 51282, msrp: 58905, cta: false })]) +
    `<div id="cta-params-${splitVin}" data-cta-params="{&quot;priceLabel&quot;:&quot;Your Price&quot;,&quot;priceValue&quot;:51282.0}"></div>`;
  const panelOnlyPage = brSrpPage([
    brSrpVehicle({ vin: panelOnlyVin, price: 58905, msrp: 58905, cta: false }),
  ]);
  const jsonLdPage = brPage([
    {
      '@context': 'https://schema.org',
      '@type': 'Vehicle',
      vehicleIdentificationNumber: jsonLdMirrorVin,
      name: '2027 Volvo XC60 B5 Plus',
      offers: { '@type': 'Offer', price: 40000, highPrice: 40000 },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'Vehicle',
      vehicleIdentificationNumber: jsonLdRealVin,
      name: '2027 Volvo XC60 B5 Plus',
      offers: { '@type': 'Offer', price: 45000, highPrice: 47000 },
    },
  ]);

  const response = await captureRoute({
    request: new Request('https://dash.test/api/capture?site=baton-rouge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pages: [
          { url: modelUrl, html: mirroredPage },
          { url: `${modelUrl}?page=2`, html: splitPage },
          { url: `${modelUrl}?page=3`, html: panelOnlyPage },
          { url: 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc90', html: jsonLdPage },
        ],
      }),
    }),
    env: fixture.env,
  });
  assert.equal(response.status, 200);

  try {
    const inventory = await buildInventory(fixture.env, { siteId: 'baton-rouge', now: NOW });
    const byVin = new Map(
      [...inventory.new, ...inventory.loaner, ...inventory.preOwned, ...inventory.unknown].map((row) => [
        row.vin,
        row,
      ]),
    );

    const mirrored = byVin.get(mirroredVin);
    assert.equal(mirrored.price, 51282);
    assert.equal(mirrored.msrp, null, 'a panel that repeats the sale price is not an MSRP');
    assert.equal(mirrored.discount, null);

    const split = byVin.get(splitVin);
    assert.equal(split.price, 51282, 'the CTA price is read even when it sits outside the card');
    assert.equal(split.msrp, 58905);
    assert.equal(split.discount, 7623);

    const panelOnly = byVin.get(panelOnlyVin);
    assert.equal(panelOnly.price, 58905);
    assert.equal(panelOnly.msrp, null, 'the only price on a card cannot double as its MSRP');

    const mirror = byVin.get(jsonLdMirrorVin);
    assert.equal(mirror.price, 40000);
    assert.equal(mirror.msrp, null, 'offers.highPrice mirroring offers.price is not an MSRP');

    const real = byVin.get(jsonLdRealVin);
    assert.equal(real.msrp, 47000);
    assert.equal(real.discount, 2000);
  } finally {
    fixture.cleanup();
  }
});

test('GET /api/inventory?site=<id> returns counts.new, counts.loaner, and discount fields for all 3 stores', async () => {
  const fixture = createFixture();
  try {
    const insertVehicle = fixture.sqlite.prepare(
      'INSERT INTO vehicles (site_id, vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json) VALUES (?, ?, ?, ?, 1, 0, NULL, ?)',
    );
    const stores = [
      {
        siteId: 'giles',
        vin: 'YV4062RK9T1000001',
        sourceId: 'giles-new',
        record: {
          vin: 'YV4062RK9T1000001',
          year: 2026,
          make: 'Volvo',
          model: 'XC90',
          trim: 'B6 Plus',
          condition: 'New',
          price: 61500,
          msrp: 66000,
          discount: 4500,
          offers: 1000,
          fees: 425,
          stock: 'G1001',
          detailUrl: 'https://www.gilesvolvocars.com/new/Volvo/YV4062RK9T1000001.htm',
          sourceId: 'giles-new',
        },
      },
      {
        siteId: 'baton-rouge',
        vin: 'YV4062RK9T1000002',
        sourceId: 'baton-rouge-new',
        record: {
          vin: 'YV4062RK9T1000002',
          year: 2027,
          make: 'Volvo',
          model: 'XC60',
          trim: 'B5 Core',
          condition: 'New',
          price: 49200,
          msrp: 52500,
          discount: 3300,
          stock: 'BR2001',
          detailUrl: 'https://www.allstarvolvocars.com/new/Volvo/YV4062RK9T1000002.htm',
          sourceId: 'baton-rouge-new',
        },
      },
      {
        siteId: 'bergeron',
        vin: 'YV4062RK9T1000003',
        sourceId: 'bergeron-loaners',
        record: {
          vin: 'YV4062RK9T1000003',
          year: 2026,
          make: 'Volvo',
          model: 'XC40',
          trim: 'B5 Ultra',
          condition: 'New',
          status: 'Loaner',
          price: 41000,
          msrp: 46500,
          stock: 'BG3001',
          detailUrl: 'https://www.bergeronvolvocars.com/new/Volvo/YV4062RK9T1000003.htm',
          sourceId: 'bergeron-loaners',
        },
      },
    ];

    for (const entry of stores) {
      insertVehicle.run(entry.siteId, entry.vin, NOW, NOW, JSON.stringify(entry.record));
    }

    for (const entry of stores) {
      const response = await inventoryRoute({
        request: new Request(`https://dash.test/api/inventory?site=${entry.siteId}`),
        env: fixture.env,
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(typeof body.counts.new, 'number');
      assert.equal(typeof body.counts.loaner, 'number');
      const pool = [...body.new, ...body.loaner];
      const unit = pool.find((row) => row.vin === entry.vin);
      assert.ok(unit, `expected ${entry.vin} in ${entry.siteId} pool`);
      assert.equal(unit.year, entry.record.year);
      assert.equal(unit.model, entry.record.model);
      assert.equal(unit.msrp, entry.record.msrp);
      assert.equal(unit.price, entry.record.price);
      assert.equal(typeof unit.discount, 'number');
    }
  } finally {
    fixture.cleanup();
  }
});

test('capture deduplicates repeated page URLs and records dedupe diagnostics', async () => {
  const fixture = createFixture();
  try {
    const html = brPage([
      {
        '@context': 'https://schema.org',
        '@type': 'Vehicle',
        vehicleIdentificationNumber: 'YV4K92UC3T2903895',
        name: '2027 Volvo XC60 B5 Plus',
        offers: { '@type': 'Offer', price: 51000, highPrice: 54000 },
      },
    ]);
    const pageUrl = 'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc60';
    const response = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=baton-rouge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pages: [
            { url: pageUrl, html },
            { url: pageUrl, html },
          ],
        }),
      }),
      env: fixture.env,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.total, 1);

    const poll = fixture.sqlite
      .prepare("SELECT notes_json FROM polls WHERE site_id = 'baton-rouge' ORDER BY id DESC LIMIT 1")
      .get();
    const notes = JSON.parse(poll.notes_json);
    assert.equal(notes.capture.dedupe.duplicatePages, 1);
    assert.equal(notes.capture.dedupe.uniqueVins, 1);
  } finally {
    fixture.cleanup();
  }
});

test('sweep stores daily snapshots and past-day daily/inventory reconstructs totals when snapshots are absent', async () => {
  const fixture = createFixture();
  try {
    fixture.sqlite.exec("DELETE FROM snapshots WHERE site_id = 'giles'; DELETE FROM events WHERE site_id = 'giles'; DELETE FROM vehicles WHERE site_id = 'giles'; DELETE FROM polls WHERE site_id = 'giles';");
    // Seed Dec 5 -> Dec 6 -> Dec 7 without snapshots (like pre-fix giles sweeps)
    fixture.sqlite
      .prepare("INSERT INTO polls (site_id, id, trigger, started_at, finished_at, status, vehicles_seen) VALUES ('giles', 54, 'manual', '2026-12-06T21:59:19.000Z', '2026-12-06T21:59:29.000Z', 'ok', 4)")
      .run();
    fixture.sqlite
      .prepare("INSERT INTO polls (site_id, id, trigger, started_at, finished_at, status, vehicles_seen) VALUES ('giles', 57, 'manual', '2026-12-07T15:23:40.000Z', '2026-12-07T15:23:50.000Z', 'ok', 3)")
      .run();

    const insertVeh = fixture.sqlite.prepare(
      'INSERT INTO vehicles (site_id, vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertVeh.run(
      'giles',
      'YV4NEW00000000001',
      '2026-12-03T20:00:00.000Z',
      '2026-12-07T15:23:50.000Z',
      57,
      0,
      null,
      JSON.stringify({ vin: 'YV4NEW00000000001', title: '2026 Volvo XC90 B6', year: 2026, model: 'XC90', condition: 'New', stock: 'V100', status: 'On The Lot', price: 64000, msrp: 68000, sources: ['all', 'new'] }),
    );
    insertVeh.run(
      'giles',
      'YV4TRN00000000002',
      '2026-12-03T20:00:00.000Z',
      '2026-12-07T15:23:50.000Z',
      57,
      0,
      null,
      JSON.stringify({ vin: 'YV4TRN00000000002', title: '2026 Volvo XC60 B5', year: 2026, model: 'XC60', condition: 'New', stock: '', status: 'In Transit', price: 52000, msrp: 54000, sources: ['all', 'new'] }),
    );
    insertVeh.run(
      'giles',
      'YV4DEM00000000003',
      '2026-12-03T20:00:00.000Z',
      '2026-12-07T15:23:50.000Z',
      57,
      0,
      null,
      JSON.stringify({ vin: 'YV4DEM00000000003', title: '2026 Volvo XC40 B5', year: 2026, model: 'XC40', condition: 'Loaner', stock: 'L100', status: 'On The Lot', price: 43000, msrp: 48000, sources: ['all'] }),
    );
    insertVeh.run(
      'giles',
      'YV4USD00000000004',
      '2026-12-03T20:00:00.000Z',
      '2026-12-06T21:59:29.000Z',
      54,
      0,
      '2026-12-07T15:23:50.000Z',
      JSON.stringify({ vin: 'YV4USD00000000004', title: '2025 Volvo XC60 Core', year: 2025, model: 'XC60', condition: 'Used', stock: 'U100', status: 'On The Lot', price: 35000, sources: ['all'] }),
    );
    // Vehicle already missing on Dec 6 poll (last seen Dec 5, removed Dec 7) should not inflate Dec 6
    insertVeh.run(
      'giles',
      'YV4OLD00000000005',
      '2026-12-03T20:00:00.000Z',
      '2026-12-05T19:35:13.000Z',
      51,
      2,
      '2026-12-07T15:23:50.000Z',
      JSON.stringify({ vin: 'YV4OLD00000000005', title: '2024 Volvo S60', year: 2024, model: 'S60', condition: 'Used', stock: 'U099', status: 'On The Lot', price: 29000, sources: ['all'] }),
    );
    // Price change on Dec 6 + price change on Dec 7
    fixture.sqlite
      .prepare("INSERT INTO events (site_id, id, poll_id, vin, type, created_at, priority, message, payload_json) VALUES ('giles', 1, 54, 'YV4NEW00000000001', 'PRICE_CHANGED', '2026-12-06T21:59:29.000Z', 1, 'Price drop', ?)")
      .run(JSON.stringify({ price: { old: 66000, new: 65000 } }));
    fixture.sqlite
      .prepare("INSERT INTO events (site_id, id, poll_id, vin, type, created_at, priority, message, payload_json) VALUES ('giles', 2, 57, 'YV4NEW00000000001', 'PRICE_CHANGED', '2026-12-07T15:23:50.000Z', 1, 'Price drop', ?)")
      .run(JSON.stringify({ price: { old: 65000, new: 64000 } }));

    const dec6Daily = await (
      await dailyRoute({ request: new Request('https://dash.test/api/daily?date=2026-12-06'), env: fixture.env })
    ).json();
    const gilesDec6 = dec6Daily.storeCounts.find((s) => s.siteId === 'giles');
    assert.equal(gilesDec6.total, 4);
    assert.equal(gilesDec6.new, 1);
    assert.equal(gilesDec6.loaner, 1);
    assert.equal(gilesDec6.preOwned, 1);
    assert.equal(gilesDec6.inTransit, 1);
    assert.equal(dec6Daily.priceChanges.giles.length, 1);

    const dec6Inv = await (
      await inventoryRoute({ request: new Request('https://dash.test/api/inventory?site=giles&date=2026-12-06'), env: fixture.env })
    ).json();
    assert.equal(dec6Inv.counts.total, 4);
    assert.equal(dec6Inv.source, 'reconstructed');
    const dec6New = dec6Inv.new.find((v) => v.vin === 'YV4NEW00000000001');
    assert.equal(dec6New.price, 65000, 'post-Dec 6 price change should be reversed');

    const dec6DailyCsvRes = await dailyCsvRoute({
      request: new Request('https://dash.test/api/daily.csv?site=giles&date=2026-12-06'),
      env: fixture.env,
    });
    assert.equal(dec6DailyCsvRes.status, 200);
    assert.match(dec6DailyCsvRes.headers.get('content-disposition') || '', /daily-summary-giles-2026-12-06\.csv/);
    const dec6DailyCsv = await dec6DailyCsvRes.text();
    assert.match(dec6DailyCsv, /date,siteId,store,total,new,demo,used,inTransit,arrivals,sold,priceChanges,source/);
    assert.match(dec6DailyCsv, /2026-12-06,giles,Giles,4,1,1,1,1,0,0,1,reconstructed/);
    assert.match(dec6DailyCsv, /PRICE_CHANGED,2026-12-06T21:59:29\.000Z,giles,YV4NEW00000000001,Price drop/);

    const dec6InvCsvRes = await inventoryCsvRoute({
      request: new Request('https://dash.test/api/inventory.csv?site=giles&date=2026-12-06'),
      env: fixture.env,
    });
    assert.equal(dec6InvCsvRes.status, 200);
    assert.match(dec6InvCsvRes.headers.get('content-disposition') || '', /inventory-giles-2026-12-06\.csv/);
    const dec6InvCsv = await dec6InvCsvRes.text();
    assert.match(dec6InvCsv, /YV4NEW00000000001/);
    assert.match(dec6InvCsv, /65000/);

    // Now test that runD1Sweep writes per-day snapshots for the sweep day
    fixture.sqlite.exec("DELETE FROM vehicles WHERE site_id = 'giles'; DELETE FROM polls WHERE site_id = 'giles';");
    fixture.sqlite
      .prepare("INSERT INTO polls (site_id, id, trigger, started_at, status) VALUES ('giles', 99, 'manual', '2026-12-07T18:00:00.000Z', 'running')")
      .run();
    const sweepHtml = ddcPage(
      [ddcVehicle({ vin: 'YV4NEW00000000001', msrp: 68000, price: 64000, stock: 'V100' })],
      { totalCount: 1 },
    );
    const customConfig = structuredClone(siteConfig);
    customConfig.crawl.sources = [
      { id: 'all', startUrl: 'https://www.gilesvolvocars.com/all-inventory/index.htm', maxPages: 1 },
    ];
    customConfig.crawl.minDelayMs = 0;
    customConfig.crawl.jitterMs = 0;
    customConfig.crawl.respectRobotsTxt = false;
    const sweepRes = await runD1Sweep({
      db: fixture.env.DB,
      pollId: 99,
      siteId: 'giles',
      configOverride: customConfig,
      fetchImpl: async () => new Response(sweepHtml, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    });
    assert.equal(sweepRes.ok, true, JSON.stringify(sweepRes));
    const snapRow = fixture.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM snapshots WHERE site_id = 'giles'")
      .get();
    assert.equal(snapRow.cnt, 1, 'sweep should write per-day snapshots');
  } finally {
    fixture.cleanup();
  }
});

test('bergeron capture deduplicates 182-row simulated capture by stock # to 103 unique and logs >20% count jump warning', async () => {
  const fixture = createFixture();
  const originalWarn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    const makeVin = (n) => `YV4BG${String(n).padStart(12, '0')}`;
    const makeStock = (n) => `BG${String(n).padStart(4, '0')}`;
    const trueVehicles = Array.from({ length: 103 }, (_, i) =>
      ddcVehicle({ vin: makeVin(i + 1), stock: makeStock(i + 1), price: 55000 + i, msrp: 60000 + i }),
    );
    // Simulate 79 duplicate rows (same stock # with a different VIN or repeated across pagination)
    const dupVehicles = Array.from({ length: 79 }, (_, i) =>
      ddcVehicle({ vin: makeVin(1000 + i + 1), stock: makeStock(i + 1), price: 55000 + i, msrp: 60000 + i }),
    );
    const page1 = ddcPage(trueVehicles, { totalCount: 103, pageSize: 103 });
    const page2 = ddcPage(dupVehicles, { totalCount: 103, pageSize: 79 });

    const res1 = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pages: [
            { url: 'https://www.bergeronvolvocars.com/new-inventory/index.htm', html: page1 },
            { url: 'https://www.bergeronvolvocars.com/new-inventory/index.htm?start=103', html: page2 },
          ],
        }),
      }),
      env: fixture.env,
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.total, 103);
    assert.equal(body1.dedupe.rawParsedCount, 182);
    assert.equal(body1.dedupe.duplicateStocks, 79);
    assert.ok(warned.some((w) => w.includes('deduplicated 182 parsed rows to 103')));

    const stored = fixture.sqlite
      .prepare("SELECT record_json FROM vehicles WHERE site_id = 'bergeron' AND removed_at IS NULL")
      .all();
    assert.equal(stored.length, 103);
    const stocks = stored.map((r) => JSON.parse(r.record_json).stock);
    assert.equal(new Set(stocks).size, 103, 'must never have more than one row per stock #');

    // Now simulate a >20% jump (103 -> 130) on the next sweep and verify warning is logged
    warned.length = 0;
    const jumpedVehicles = Array.from({ length: 130 }, (_, i) =>
      ddcVehicle({ vin: makeVin(2000 + i + 1), stock: makeStock(2000 + i + 1), price: 56000 + i, msrp: 61000 + i }),
    );
    const jumpedPage = ddcPage(jumpedVehicles, { totalCount: 130, pageSize: 130 });
    const res2 = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pages: [{ url: 'https://www.bergeronvolvocars.com/new-inventory/index.htm', html: jumpedPage }],
        }),
      }),
      env: fixture.env,
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.total, 130);
    assert.ok(warned.some((w) => w.includes('count jumped') && w.includes('103 -> 130')));
    assert.ok(body2.warnings.some((w) => w.kind === 'CountJump'));
  } finally {
    console.warn = originalWarn;
    fixture.cleanup();
  }
});

test('past-day daily summary and inventory use local America/Chicago day boundaries and keep Dec 6 vehicles removed on Dec 7', async () => {
  const fixture = createFixture();
  try {
    fixture.sqlite.exec(
      "DELETE FROM snapshots WHERE site_id = 'giles'; DELETE FROM events WHERE site_id = 'giles'; DELETE FROM vehicles WHERE site_id = 'giles'; DELETE FROM polls WHERE site_id = 'giles';",
    );
    // Dec 6 evening sweep in CST (2026-12-06 20:00 CST = 2026-12-07T02:00:00.000Z)
    fixture.sqlite
      .prepare(
        "INSERT INTO polls (site_id, id, trigger, started_at, finished_at, status, vehicles_seen) VALUES ('giles', 60, 'manual', '2026-12-07T01:59:00.000Z', '2026-12-07T02:00:00.000Z', 'ok', 2)",
      )
      .run();
    // Dec 7 morning sweep in CST (2026-12-07 09:00 CST = 2026-12-07T15:00:00.000Z)
    fixture.sqlite
      .prepare(
        "INSERT INTO polls (site_id, id, trigger, started_at, finished_at, status, vehicles_seen) VALUES ('giles', 61, 'manual', '2026-12-07T14:59:00.000Z', '2026-12-07T15:00:00.000Z', 'ok', 1)",
      )
      .run();

    // Vehicle 1: active on Dec 6 & Dec 7, snapshot on Dec 6 evening (02:00Z) AND Dec 7 morning (15:00Z)
    fixture.sqlite
      .prepare(
        'INSERT INTO vehicles (site_id, vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json) VALUES (?, ?, ?, ?, ?, 0, NULL, ?)',
      )
      .run(
        'giles',
        'YV4KEEP0000000001',
        '2026-12-05T18:00:00.000Z',
        '2026-12-07T15:00:00.000Z',
        61,
        JSON.stringify({ vin: 'YV4KEEP0000000001', title: '2026 Volvo XC90 B6', year: 2026, model: 'XC90', condition: 'New', stock: '55701', status: 'On The Lot', price: 65000, sources: ['all', 'new'] }),
      );
    // Vehicle 2: used car present on Dec 6, missed on Dec 6 evening poll, removed on Dec 7 morning
    fixture.sqlite
      .prepare(
        'INSERT INTO vehicles (site_id, vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json) VALUES (?, ?, ?, ?, ?, 2, ?, ?)',
      )
      .run(
        'giles',
        'YV4SOLD0000000002',
        '2026-12-05T18:00:00.000Z',
        '2026-12-06T18:00:00.000Z',
        60,
        '2026-12-07T15:00:00.000Z',
        JSON.stringify({ vin: 'YV4SOLD0000000002', title: '2024 Volvo XC60 B5', year: 2024, model: 'XC60', condition: 'Pre-Owned', stock: 'U55702', status: 'On The Lot', price: 38000, sources: ['all'] }),
      );

    // Snapshots stored for Dec 7 morning (15:00Z) only (none for Dec 6)
    fixture.sqlite
      .prepare(
        'INSERT INTO snapshots (site_id, id, poll_id, vin, captured_at, day_key, price, msrp, discount, status, condition, stock, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'giles',
        1,
        61,
        'YV4KEEP0000000001',
        '2026-12-07T15:00:00.000Z',
        '2026-12-07',
        65000,
        68000,
        3000,
        'On The Lot',
        'New',
        '55701',
        JSON.stringify({ vin: 'YV4KEEP0000000001', title: '2026 Volvo XC90 B6', year: 2026, model: 'XC90', condition: 'New', stock: '55701', status: 'On The Lot', price: 65000, sources: ['all', 'new'] }),
      );

    const dec6Daily = await (
      await dailyRoute({
        request: new Request('https://dash.test/api/daily?date=2026-12-06'),
        env: fixture.env,
      })
    ).json();
    const gilesDec6 = dec6Daily.storeCounts.find((s) => s.siteId === 'giles');
    assert.equal(gilesDec6.total, 2, 'Dec 6 must include the used car removed on Dec 7');
    assert.equal(gilesDec6.preOwned, 1);

    const dec7Daily = await (
      await dailyRoute({
        request: new Request('https://dash.test/api/daily?date=2026-12-07'),
        env: fixture.env,
      })
    ).json();
    const gilesDec7 = dec7Daily.storeCounts.find((s) => s.siteId === 'giles');
    assert.equal(gilesDec7.total, 1, 'Dec 7 must reflect only the remaining car');
    assert.equal(gilesDec7.preOwned, 0);
  } finally {
    fixture.cleanup();
  }
});

test('inventory reads come from a cached read model and refresh day counters', async () => {
  const fixture = createFixture();
  try {
    const first = await (
      await inventoryRoute({ request: new Request('https://dash.test/api/inventory'), env: fixture.env })
    ).json();
    assert.equal(first.counts.total, 4);

    const cachedRow = fixture.sqlite
      .prepare("SELECT body FROM read_models WHERE key = 'site:giles:inventory'")
      .get();
    assert.ok(cachedRow, 'the inventory answer is stored as one read-model row');

    // Change a source row without invalidating the cache: the route must still serve the
    // cached row, proving a page open does not rescan vehicles/events/first_prices.
    fixture.sqlite
      .prepare(
        "UPDATE vehicles SET record_json = json_set(record_json, '$.price', 99999) WHERE site_id = 'giles' AND vin = ?",
      )
      .run(RECORDS[0].vin);
    const second = await (
      await inventoryRoute({ request: new Request('https://dash.test/api/inventory'), env: fixture.env })
    ).json();
    const secondRows = [...second.new, ...second.loaner, ...second.preOwned, ...second.unknown];
    assert.ok(!secondRows.some((row) => row.price === 99999), 'cached row served instead of rescanning vehicles');

    // Day counters and the price-review flag are recomputed from cached timestamps at read time.
    const seededWrapper = JSON.parse(cachedRow.body);
    assert.equal(seededWrapper.v, READ_MODEL_VERSION);
    const preOwned = seededWrapper.data.preOwned[0];
    preOwned.lastPriceChangeAt = '2020-01-01T00:00:00.000Z';
    preOwned.firstSeenAt = '2020-01-01T00:00:00.000Z';
    preOwned.daysSincePriceChange = 0;
    preOwned.needsPriceReview = false;
    fixture.sqlite
      .prepare("UPDATE read_models SET body = ? WHERE key = 'site:giles:inventory'")
      .run(JSON.stringify(seededWrapper));
    const third = await (
      await inventoryRoute({ request: new Request('https://dash.test/api/inventory'), env: fixture.env })
    ).json();
    const stale = third.preOwned.find((row) => row.vin === preOwned.vin);
    assert.ok(stale.daysOnLot >= 10, 'days on lot recomputed from the cached firstSeenAt');
    assert.ok(stale.daysSincePriceChange >= 10, 'days since price change recomputed');
    assert.equal(stale.needsPriceReview, true);
  } finally {
    fixture.cleanup();
  }
});

test('changes and store stats are cached and invalidated by seen and capture writes', async () => {
  const fixture = createFixture();
  try {
    const statsRow = () =>
      fixture.sqlite.prepare("SELECT body FROM read_models WHERE key = 'site:giles:stats'").get();
    const changesRows = () =>
      fixture.sqlite.prepare("SELECT key FROM read_models WHERE key LIKE 'site:giles:changes:%'").all();

    const firstFeed = await (
      await changesRoute({ request: new Request('https://dash.test/api/changes?limit=150'), env: fixture.env })
    ).json();
    assert.equal(firstFeed.count, 2);
    assert.equal(firstFeed.unseenCount, 2);
    assert.ok(statsRow(), 'store stats cached as one row');
    assert.equal(changesRows().length, 1, 'feed page cached');

    // A warm feed read is served from the cached row: a source-table edit made without
    // invalidation must not appear until a write drops the cache.
    fixture.sqlite
      .prepare("UPDATE events SET message = 'mutated without invalidation' WHERE site_id = 'giles' AND id = 1")
      .run();
    const warmFeed = await (
      await changesRoute({ request: new Request('https://dash.test/api/changes?limit=150'), env: fixture.env })
    ).json();
    assert.ok(warmFeed.items.every((item) => item.message !== 'mutated without invalidation'));

    const response = await seenRoute({
      request: new Request('https://dash.test/api/seen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
      }),
      env: fixture.env,
    });
    assert.equal((await response.json()).unseenCount, 0);

    const secondFeed = await (
      await changesRoute({ request: new Request('https://dash.test/api/changes?limit=150'), env: fixture.env })
    ).json();
    assert.equal(secondFeed.unseenCount, 0);
    assert.ok(secondFeed.items.every((item) => item.seen === true));

    const sites = await (
      await sitesRoute({ request: new Request('https://dash.test/api/sites'), env: fixture.env })
    ).json();
    const giles = sites.sites.find((site) => site.id === 'giles');
    assert.equal(giles.stats.unseen, 0);
    assert.equal(giles.stats.vehicles, 4);

    const bergeronVin = 'YV4062PE8T1478433';
    const capture = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: ddcPage([ddcVehicle({ vin: bergeronVin, msrp: 71354, price: 69854 })], { totalCount: 1 }),
      }),
      env: fixture.env,
    });
    assert.equal(capture.status, 200);
    const bergeron = await (
      await inventoryRoute({ request: new Request('https://dash.test/api/inventory?site=bergeron'), env: fixture.env })
    ).json();
    assert.equal(bergeron.counts.total, 1);
    assert.ok(
      fixture.sqlite.prepare("SELECT 1 AS ok FROM read_models WHERE key = 'site:bergeron:inventory'").get(),
      'the capture refilled the store cache on the next read',
    );
    const health = await (
      await healthRoute({ request: new Request('https://dash.test/api/health?site=bergeron'), env: fixture.env })
    ).json();
    assert.equal(health.stats.vehicles, 1);

    // Cache the (empty) feed, then capture a price drop: the stale feed and stats must be dropped.
    const emptyFeed = await (
      await changesRoute({ request: new Request('https://dash.test/api/changes?site=bergeron'), env: fixture.env })
    ).json();
    assert.equal(emptyFeed.count, 0);
    const second = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pages: [
            {
              url: 'https://www.bergeronvolvocars.com/new-inventory/index.htm',
              html: ddcPage([ddcVehicle({ vin: bergeronVin, msrp: 71354, price: 68000 })], { totalCount: 1 }),
            },
          ],
        }),
      }),
      env: fixture.env,
    });
    assert.equal(second.status, 200);
    const bergeronFeed = await (
      await changesRoute({ request: new Request('https://dash.test/api/changes?site=bergeron'), env: fixture.env })
    ).json();
    assert.ok(bergeronFeed.items.some((item) => item.type === 'PRICE_CHANGED'));
    const bergeronHealth = await (
      await healthRoute({ request: new Request('https://dash.test/api/health?site=bergeron'), env: fixture.env })
    ).json();
    assert.equal(bergeronHealth.stats.events, bergeronFeed.count, 'stats rebuilt after the capture, not served stale');
    assert.ok(bergeronHealth.stats.events >= 1);
    const bergeronInventory = await (
      await inventoryRoute({ request: new Request('https://dash.test/api/inventory?site=bergeron'), env: fixture.env })
    ).json();
    assert.equal(bergeronInventory.new[0].price, 68000);
  } finally {
    fixture.cleanup();
  }
});

test('failed captures still invalidate cached stats and bump the data mark', async () => {
  const fixture = createFixture();
  try {
    const before = await (
      await healthRoute({ request: new Request('https://dash.test/api/health?site=bergeron'), env: fixture.env })
    ).json();
    assert.equal(before.stats.events, 0);
    assert.ok(!fixture.sqlite.prepare("SELECT 1 FROM read_models WHERE key = 'mark:bergeron:data'").get());

    const blocked = await captureRoute({
      request: new Request('https://dash.test/api/capture?site=bergeron', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html' },
        body: '<html><body>Access Denied</body></html>',
      }),
      env: fixture.env,
    });
    assert.equal(blocked.status, 422);

    const after = await (
      await healthRoute({ request: new Request('https://dash.test/api/health?site=bergeron'), env: fixture.env })
    ).json();
    assert.equal(after.stats.events, 1, 'the SCRAPE_FAILED event invalidated the cached stats');
    assert.ok(
      fixture.sqlite.prepare("SELECT updated_at FROM read_models WHERE key = 'mark:bergeron:data'").get(),
      'failed capture bumps the data mark',
    );
  } finally {
    fixture.cleanup();
  }
});

test('read models ignore stale versions, skip oversized rows, and reject writes older than an invalidation', async () => {
  const fixture = createFixture();
  try {
    fixture.sqlite
      .prepare("INSERT INTO read_models (key, body, updated_at) VALUES ('site:giles:inventory', ?, ?)")
      .run(JSON.stringify({ v: READ_MODEL_VERSION + 1, data: { counts: { total: 99 }, new: [] } }), NOW);
    assert.equal(await getReadModel(fixture.env.DB, 'site:giles:inventory'), null);

    assert.equal(
      await putReadModel(fixture.env.DB, 'site:giles:inventory', { items: ['x'.repeat(1_600_000)] }),
      false,
    );
    assert.equal(await getReadModel(fixture.env.DB, 'site:giles:inventory'), null);

    const startedBeforeInvalidation = new Date(Date.now() - 5_000).toISOString();
    await invalidateSiteReadModels(fixture.env.DB, 'giles');
    const staleWritten = await putReadModel(
      fixture.env.DB,
      'site:giles:inventory',
      { counts: { total: 7 }, new: [], loaner: [], preOwned: [], unknown: [] },
      { since: startedBeforeInvalidation, marks: [dataMarkKey('giles')] },
    );
    assert.equal(staleWritten, false, 'a read that started before the invalidation must not refill the cache');
    assert.equal(await getReadModel(fixture.env.DB, 'site:giles:inventory'), null);

    const startedAfterInvalidation = new Date(Date.now() + 5_000).toISOString();
    const freshWritten = await putReadModel(
      fixture.env.DB,
      'site:giles:inventory',
      { counts: { total: 7 }, new: [], loaner: [], preOwned: [], unknown: [] },
      { since: startedAfterInvalidation, marks: [dataMarkKey('giles')] },
    );
    assert.equal(freshWritten, true);
    assert.equal((await getReadModel(fixture.env.DB, 'site:giles:inventory')).counts.total, 7);

    // The inventory route treats an old-version row as a miss and rebuilds it live.
    fixture.sqlite
      .prepare("UPDATE read_models SET body = ? WHERE key = 'site:giles:inventory'")
      .run(JSON.stringify({ v: READ_MODEL_VERSION + 1, data: { counts: { total: 99 }, new: [] } }));
    const inventory = await (
      await inventoryRoute({ request: new Request('https://dash.test/api/inventory'), env: fixture.env })
    ).json();
    assert.equal(inventory.counts.total, 4);
  } finally {
    fixture.cleanup();
  }
});

test('routes still work on a database without the read_models migration', async () => {
  const fixture = createFixture();
  try {
    fixture.sqlite.exec('DROP TABLE read_models');
    const inventory = await (
      await inventoryRoute({ request: new Request('https://dash.test/api/inventory'), env: fixture.env })
    ).json();
    assert.equal(inventory.counts.total, 4);
    const feed = await (
      await changesRoute({ request: new Request('https://dash.test/api/changes'), env: fixture.env })
    ).json();
    assert.equal(feed.count, 2);
    const sites = await (
      await sitesRoute({ request: new Request('https://dash.test/api/sites'), env: fixture.env })
    ).json();
    assert.equal(sites.sites.find((site) => site.id === 'giles').stats.vehicles, 4);
    const health = await (
      await healthRoute({ request: new Request('https://dash.test/api/health'), env: fixture.env })
    ).json();
    assert.equal(health.stats.events, 2);
    const seen = await seenRoute({
      request: new Request('https://dash.test/api/seen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
      }),
      env: fixture.env,
    });
    assert.equal((await seen.json()).unseenCount, 0);
  } finally {
    fixture.cleanup();
  }
});
