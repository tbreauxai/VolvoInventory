import assert from 'node:assert/strict';
import test from 'node:test';
import { SweepScheduler } from '../src/scheduler.js';
import { createHttpServer } from '../src/server.js';
import {
  FakeClient,
  cleanDir,
  openTestDb,
  tempDir,
  testConfig,
  testLogger,
} from './support/helpers.js';

async function startServer(
  schedulerFactory = () => ({
    status: () => ({ running: false, nextRunAt: null }),
    trigger: () => ({ started: true, reason: null, done: null }),
  }),
) {
  const dir = tempDir();
  const config = testConfig(dir);
  const db = openTestDb(config);
  const logger = testLogger();
  const server = createHttpServer({
    config,
    logger,
    db,
    scheduler: schedulerFactory({ config, db, logger }),
    client: new FakeClient(),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { dir, config, db, server, base: `http://127.0.0.1:${port}` };
}

async function stop(context) {
  await new Promise((resolve) => context.server.close(resolve));
  context.db.close();
  cleanDir(context.dir);
}

test('changes, seen and dashboard endpoints work together', async () => {
  const context = await startServer();
  try {
    const id = context.db.insertEvent({
      vin: 'YV4M22RJ6V1598100',
      type: 'NEW_LISTING',
      priority: 80,
      message: 'New listing: 2027 Volvo XC60 B5 Core — $51,994',
      url: 'https://www.gilesvolvocars.com/new/Volvo/test.htm',
      payload: { title: '2027 Volvo XC60 B5 Core', price: 51994, priceText: '$51,994' },
    });
    context.db.insertEvent({
      vin: 'YV4M22RJ6V1598101',
      type: 'SCRAPE_FAILED',
      priority: 90,
      message: 'Scrape failed: 0 vehicles extracted',
      payload: { reason: 'zero vehicles' },
    });

    const changesResponse = await fetch(`${context.base}/api/changes?limit=10`);
    assert.equal(changesResponse.status, 200);
    const changes = await changesResponse.json();
    assert.equal(changes.items.length, 2);
    assert.equal(changes.unseenCount, 2);
    assert.equal(changes.items[0].type, 'SCRAPE_FAILED');
    const newListing = changes.items.find((item) => item.id === id);
    assert.equal(newListing.title, '2027 Volvo XC60 B5 Core');
    assert.equal(newListing.payload.price, 51994);
    assert.equal(newListing.seen, false);

    const summaryResponse = await fetch(`${context.base}/api/seen`);
    const summary = await summaryResponse.json();
    assert.equal(summary.unseenCount, 2);

    const markResponse = await fetch(`${context.base}/api/seen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true }),
    });
    assert.equal(markResponse.status, 200);
    const marked = await markResponse.json();
    assert.equal(marked.ok, true);
    assert.equal(marked.unseenCount, 0);
    assert.equal(marked.markedSeen, 2);

    const after = await (await fetch(`${context.base}/api/seen`)).json();
    assert.equal(after.unseenCount, 0);

    const dashboard = await fetch(`${context.base}/`);
    assert.equal(dashboard.status, 200);
    assert.match(dashboard.headers.get('content-type'), /text\/html/);
    assert.match(await dashboard.text(), /Change feed/);

    const preflight = await fetch(`${context.base}/api/changes`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

    const health = await (await fetch(`${context.base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.stats.vehicles, 0);
    assert.ok(health.politeness.userAgent.includes('GilesInventoryWatcher'));
  } finally {
    await stop(context);
  }
});

test('dismiss hides an event from the default feed and the unseen count', async () => {
  const context = await startServer();
  try {
    const id = context.db.insertEvent({
      vin: 'YV4M22RJ6V1598102',
      type: 'PRICE_CHANGED',
      message: 'Price drop $1,000',
      payload: { title: '2027 Volvo XC90' },
    });
    const response = await fetch(`${context.base}/api/seen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dismiss: [id] }),
    });
    const result = await response.json();
    assert.equal(result.dismissed, 1);
    assert.equal(result.unseenCount, 0);

    const changes = await (await fetch(`${context.base}/api/changes`)).json();
    assert.equal(changes.items.length, 0);

    const withDismissed = await (
      await fetch(`${context.base}/api/changes?includeDismissed=1`)
    ).json();
    assert.equal(withDismissed.items.length, 1);
    assert.equal(withDismissed.items[0].dismissed, true);
  } finally {
    await stop(context);
  }
});

test('dismissAll clears all active events from the feed in one call', async () => {
  const context = await startServer();
  try {
    context.db.insertEvent({
      vin: 'YV4M22RJ6V1598103',
      type: 'NEW_LISTING',
      message: 'New listing 1',
      payload: { title: '2027 Volvo XC60' },
    });
    context.db.insertEvent({
      vin: 'YV4M22RJ6V1598104',
      type: 'PRICE_CHANGED',
      message: 'Price drop $500',
      payload: { title: '2027 Volvo XC90' },
    });
    const response = await fetch(`${context.base}/api/seen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dismissAll: true }),
    });
    const result = await response.json();
    assert.equal(result.dismissed, 2);
    assert.equal(result.unseenCount, 0);

    const changes = await (await fetch(`${context.base}/api/changes`)).json();
    assert.equal(changes.items.length, 0);
  } finally {
    await stop(context);
  }
});

test('POST /api/sweep starts a background sweep that outlives the response', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let scheduler;
  const context = await startServer(({ config, db, logger }) => {
    scheduler = new SweepScheduler({
      config,
      logger,
      db,
      sweeper: {
        run: async () => {
          await gate;
          return { ok: true, total: 3, pagesFetched: 1 };
        },
      },
    });
    return scheduler;
  });

  try {
    const first = await fetch(`${context.base}/api/sweep`, { method: 'POST' });
    assert.equal(first.status, 202);
    const started = await first.json();
    assert.equal(started.ok, true);
    assert.equal(started.started, true);
    assert.equal(scheduler.running, true);

    const second = await fetch(`${context.base}/api/sweep`, { method: 'POST' });
    assert.equal(second.status, 409);
    assert.match((await second.json()).error, /already running/i);

    release();
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!scheduler.running) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });
    assert.equal(scheduler.running, false);

    const health = await (await fetch(`${context.base}/api/health`)).json();
    assert.equal(health.scheduler.running, false);

    const getSweep = await fetch(`${context.base}/api/sweep`);
    assert.equal(getSweep.status, 405);
  } finally {
    scheduler?.stop();
    await stop(context);
  }
});

test('unknown API routes and traversal are refused', async () => {
  const context = await startServer();
  try {
    const unknown = await fetch(`${context.base}/api/nope`);
    assert.equal(unknown.status, 404);

    const traversal = await fetch(`${context.base}/../package.json`);
    assert.ok([403, 404].includes(traversal.status));
  } finally {
    await stop(context);
  }
});

test('changes can be read oldest-first for notification catch-up', async () => {
  const context = await startServer();
  try {
    const ids = ['A', 'B', 'C'].map((vin) =>
      context.db.insertEvent({
        vin,
        type: 'NEW_LISTING',
        message: `New listing ${vin}`,
        payload: { title: vin },
      }),
    );
    const changes = await (
      await fetch(`${context.base}/api/changes?since=0&limit=2&ascending=1`)
    ).json();
    assert.deepEqual(
      changes.items.map((item) => item.id),
      ids.slice(0, 2),
    );
    assert.ok(changes.items[0].id < changes.items[1].id);
  } finally {
    await stop(context);
  }
});

test('GET /api/changes?site=giles&type=PRICE_CHANGED returns fields required by Manager view', async () => {
  const context = await startServer();
  try {
    const now = new Date().toISOString();
    const yesterday = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

    // Insert in reverse chronological order (newest first) so IDs match expected sort order
    // The database sorts by id DESC, so newest inserted = highest id = returned first
    context.db.insertEvent({
      vin: 'YV4M22RJ6V1598102',
      type: 'NEW_LISTING',
      priority: 80,
      message: 'New listing: 2027 Volvo S60',
      createdAt: now,
      payload: { title: '2027 Volvo S60' },
    });

    context.db.insertEvent({
      vin: 'YV4M22RJ6V1598101',
      type: 'PRICE_CHANGED',
      priority: 70,
      message: 'Price increased $500',
      createdAt: threeDaysAgo,
      payload: {
        price: { old: 51000, new: 51500, delta: 500 },
        title: '2027 Volvo XC90 B6',
        stock: '55702',
        year: 2027,
        make: 'Volvo',
        model: 'XC90',
        trim: 'B6',
      },
      url: 'https://www.gilesvolvocars.com/new/Volvo/YV4M22RJ6V1598101.htm',
    });

    context.db.insertEvent({
      vin: 'YV4M22RJ6V1598100',
      type: 'PRICE_CHANGED',
      priority: 70,
      message: 'Price dropped $2,000',
      createdAt: yesterday,
      payload: {
        price: { old: 64000, new: 62000, delta: -2000 },
        title: '2027 Volvo XC60 B5 Core',
        stock: '55701',
        year: 2027,
        make: 'Volvo',
        model: 'XC60',
        trim: 'B5 Core',
      },
      url: 'https://www.gilesvolvocars.com/new/Volvo/YV4M22RJ6V1598100.htm',
    });

    const response = await fetch(`${context.base}/api/changes?site=giles&types=PRICE_CHANGED&limit=200`);
    assert.equal(response.status, 200);
    const body = await response.json();

    // Should only return PRICE_CHANGED events
    assert.equal(body.items.length, 2);
    assert.ok(body.items.every((item) => item.type === 'PRICE_CHANGED'));

    // Verify required fields for Manager view are present
    for (const item of body.items) {
      assert.ok(item.id != null, 'item.id should be present');
      assert.ok(item.vin != null, 'item.vin should be present');
      assert.ok(item.createdAt != null, 'item.createdAt should be present');
      assert.ok(item.type === 'PRICE_CHANGED', 'item.type should be PRICE_CHANGED');
      assert.ok(item.payload != null, 'item.payload should be present');
      assert.ok(item.payload.price != null, 'item.payload.price should be present');
      assert.ok(typeof item.payload.price.old === 'number', 'item.payload.price.old should be a number');
      assert.ok(typeof item.payload.price.new === 'number', 'item.payload.price.new should be a number');
      assert.ok(typeof item.payload.price.delta === 'number', 'item.payload.price.delta should be a number');
      // Optional fields that Manager view uses
      assert.ok(item.payload.title != null, 'item.payload.title should be present');
      assert.ok(item.payload.stock != null, 'item.payload.stock should be present');
      assert.ok(item.payload.year != null, 'item.payload.year should be present');
      assert.ok(item.payload.make != null, 'item.payload.make should be present');
      assert.ok(item.payload.model != null, 'item.payload.model should be present');
      assert.ok(item.payload.trim != null, 'item.payload.trim should be present');
      assert.ok(item.url != null, 'item.url should be present for VDP link');
    }

    // Verify sorting: newest first (by createdAt descending)
    // Since we inserted in reverse chronological order, IDs will be in that order
    // and the query sorts by id DESC, so newest createdAt should come first
    assert.ok(
      Date.parse(body.items[0].createdAt) >= Date.parse(body.items[1].createdAt),
      'items should be sorted newest first by createdAt',
    );
  } finally {
    await stop(context);
  }
});

test('GET /api/inventory?site=giles flags price review only when the last recorded price change is 6+ days old', async () => {
  const context = await startServer();
  try {
    const db = context.db;
    const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
    const record = (vin, stock, title) => ({
      vin,
      condition: 'Pre-Owned',
      year: 2022,
      make: 'Volvo',
      model: 'XC40',
      trim: 'T5',
      title,
      stock,
      price: 31000,
      priceText: '$31,000',
      status: 'On The Lot',
      detailUrl: `https://www.gilesvolvocars.com/used/Volvo/${vin}.htm`,
    });
    const pollId = db.startPoll({ trigger: 'test', startedAt: daysAgo(10) });

    // Changed 7 days ago: needs review.
    db.upsertSighting({
      vin: 'YV4M22RJ6V1598200',
      record: record('YV4M22RJ6V1598200', '55710', '2022 Volvo XC40 T5'),
      now: daysAgo(10),
      pollId,
    });
    db.insertEvent({
      pollId,
      vin: 'YV4M22RJ6V1598200',
      type: 'PRICE_CHANGED',
      createdAt: daysAgo(7),
      priority: 70,
      message: 'Price drop $1,000: $32,000 → $31,000',
      payload: { price: { old: 32000, new: 31000, delta: -1000 } },
    });

    // Changed 2 days ago: not due yet.
    db.upsertSighting({
      vin: 'YV4M22RJ6V1598201',
      record: record('YV4M22RJ6V1598201', '55711', '2023 Volvo S60 B5'),
      now: daysAgo(10),
      pollId,
    });
    db.insertEvent({
      pollId,
      vin: 'YV4M22RJ6V1598201',
      type: 'PRICE_CHANGED',
      createdAt: daysAgo(2),
      priority: 70,
      message: 'Price drop $1,000: $32,000 → $31,000',
      payload: { price: { old: 32000, new: 31000, delta: -1000 } },
    });

    // On the lot 10 days with no recorded price change: not enough evidence to flag.
    db.upsertSighting({
      vin: 'YV4M22RJ6V1598202',
      record: record('YV4M22RJ6V1598202', '55712', '2027 Volvo XC60 B5 Core'),
      now: daysAgo(10),
      pollId,
    });

    const response = await fetch(`${context.base}/api/inventory?site=giles`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.counts.preOwned, 3);

    const byStock = new Map(body.preOwned.map((vehicle) => [vehicle.stock, vehicle]));
    const oldChange = byStock.get('55710');
    assert.equal(oldChange.needsPriceReview, true, 'a 7-day-old price change should need review');
    assert.equal(oldChange.daysSincePriceChange, 7);
    assert.equal(oldChange.daysOnLot, 10);
    assert.equal(oldChange.vin, 'YV4M22RJ6V1598200');
    assert.equal(oldChange.price, 31000);
    assert.equal(oldChange.priceText, '$31,000');
    assert.equal(oldChange.condition, 'Pre-Owned');
    assert.ok(oldChange.detailUrl.endsWith('/YV4M22RJ6V1598200.htm'));

    const recentChange = byStock.get('55711');
    assert.equal(recentChange.needsPriceReview, false, 'a 2-day-old price change should not need review');
    assert.equal(recentChange.daysSincePriceChange, 2);

    const noChange = byStock.get('55712');
    assert.equal(noChange.needsPriceReview, false, 'days on the lot alone must not flag a review');
    assert.equal(noChange.daysSincePriceChange, null);
    assert.equal(noChange.daysOnLot, 10);
  } finally {
    await stop(context);
  }
});

test('GET /api/daily flags only pre-owned units whose last price change was 6+ days before that day', async () => {
  const context = await startServer();
  try {
    const db = context.db;
    const record = (vin, stock, title) => ({
      vin,
      condition: 'Used',
      year: 2022,
      make: 'Volvo',
      model: 'XC40',
      trim: 'T5',
      title,
      stock,
      price: 31000,
      priceText: '$31,000',
      status: 'On The Lot',
    });
    const pollId = db.startPoll({ trigger: 'test', startedAt: '2026-11-01T12:00:00.000Z' });
    for (const [vin, stock, title] of [
      ['YV4M22RJ6V1598300', '55710', '2022 Volvo XC40 T5'],
      ['YV4M22RJ6V1598301', '55711', '2023 Volvo S60 B5'],
      ['YV4M22RJ6V1598302', '55712', '2024 Volvo V60 B5'],
    ]) {
      db.upsertSighting({ vin, record: record(vin, stock, title), now: '2026-11-01T12:00:00.000Z', pollId });
    }
    db.insertEvent({
      pollId,
      vin: 'YV4M22RJ6V1598300',
      type: 'PRICE_CHANGED',
      createdAt: '2026-12-01T18:00:00.000Z',
      priority: 70,
      message: 'Price drop $1,000: $32,000 → $31,000',
      payload: { price: { old: 32000, new: 31000, delta: -1000 } },
    });
    db.insertEvent({
      pollId,
      vin: 'YV4M22RJ6V1598301',
      type: 'PRICE_CHANGED',
      createdAt: '2026-12-09T18:00:00.000Z',
      priority: 70,
      message: 'Price drop $1,000: $32,000 → $31,000',
      payload: { price: { old: 32000, new: 31000, delta: -1000 } },
    });

    const daily = await (await fetch(`${context.base}/api/daily?date=2026-12-10`)).json();
    assert.equal(daily.ok, true);
    assert.deepEqual(
      daily.stalePreOwned.map((row) => row.stock),
      ['55710'],
      'only the unit with a 9-day-old price change is due on Dec 10',
    );
    assert.equal(daily.stalePreOwned[0].daysSincePriceChange, 9);
    assert.equal(daily.stalePreOwned[0].lastPriceChangeAt, '2026-12-01T18:00:00.000Z');
  } finally {
    await stop(context);
  }
});

test('price-log, sold-log, vehicle, and changes beforeId pagination work', async () => {
  const context = await startServer();
  try {
    const db = context.db;
    const pollId = db.startPoll({ trigger: 'manual' });
    const vin = 'YV4M22RJ6V1598999';
    db.db
      .prepare(
        'INSERT INTO vehicles (vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json) VALUES (?, ?, ?, ?, 0, ?, ?)',
      )
      .run(
        vin,
        '2026-11-01T10:00:00.000Z',
        '2026-11-05T10:00:00.000Z',
        pollId,
        '2026-11-06T10:00:00.000Z',
        JSON.stringify({
          vin,
          year: 2026,
          make: 'Volvo',
          model: 'XC90',
          trim: 'B6',
          stock: '55999',
          price: 59000,
          msrp: 64000,
        }),
      );
    const id1 = db.insertEvent({
      pollId,
      vin,
      type: 'NEW_LISTING',
      createdAt: '2026-11-01T10:00:00.000Z',
      message: 'New listing',
      payload: { title: '2026 Volvo XC90 B6', stock: '55999' },
    });
    const id2 = db.insertEvent({
      pollId,
      vin,
      type: 'PRICE_CHANGED',
      createdAt: '2026-11-03T10:00:00.000Z',
      message: 'Price dropped $2,000',
      payload: {
        title: '2026 Volvo XC90 B6',
        year: 2026,
        make: 'Volvo',
        model: 'XC90',
        trim: 'B6',
        stock: '55999',
        price: { old: 61000, new: 59000, delta: -2000 },
      },
    });

    const priceLog = await (await fetch(`${context.base}/api/price-log?q=55999`)).json();
    assert.equal(priceLog.ok, true);
    assert.equal(priceLog.items.length, 1);
    assert.equal(priceLog.items[0].oldPrice, 61000);
    assert.equal(priceLog.items[0].newPrice, 59000);
    assert.equal(priceLog.items[0].delta, -2000);

    const soldLog = await (await fetch(`${context.base}/api/sold-log?q=${vin}`)).json();
    assert.equal(soldLog.ok, true);
    assert.equal(soldLog.items.length, 1);
    assert.equal(soldLog.items[0].vin, vin);
    assert.equal(soldLog.items[0].lastPrice, 59000);

    const vehicleRes = await (await fetch(`${context.base}/api/vehicle?vin=${vin}`)).json();
    assert.equal(vehicleRes.ok, true);
    assert.equal(vehicleRes.vin, vin);
    assert.equal(vehicleRes.events.length, 2);

    const older = await (await fetch(`${context.base}/api/changes?beforeId=${id2}&limit=10`)).json();
    assert.equal(older.items.length, 1);
    assert.equal(older.items[0].id, id1);

    // Daily summary
    const daily = await (await fetch(`${context.base}/api/daily?date=2026-11-03`)).json();
    assert.equal(daily.ok, true);
    assert.equal(daily.priceChanges.giles.length, 1);

    // CSV exports
    const priceCsv = await (await fetch(`${context.base}/api/price-log.csv`)).text();
    assert.match(priceCsv, /oldPrice,newPrice/);
    assert.match(priceCsv, /61000,59000/);

    const soldCsv = await (await fetch(`${context.base}/api/sold-log.csv`)).text();
    assert.match(soldCsv, /removedAt,siteId,vin/);
    assert.match(soldCsv, new RegExp(vin));

    // Notes CRUD
    const notePost = await (
      await fetch(`${context.base}/api/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vin, body: 'Check trade-in payoff' }),
      })
    ).json();
    assert.equal(notePost.items.length, 1);
    const noteId = notePost.items[0].id;
    await fetch(`${context.base}/api/notes?id=${noteId}`, { method: 'DELETE' });
    const notesAfter = await (await fetch(`${context.base}/api/notes?vin=${vin}`)).json();
    assert.equal(notesAfter.items.length, 0);

    // Marketplace CRUD
    const mpPost = await (
      await fetch(`${context.base}/api/marketplace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vin, fbPrice: 58500, fbUrl: 'https://facebook.com/marketplace/123' }),
      })
    ).json();
    assert.equal(mpPost.items.length, 1);
    assert.equal(mpPost.items[0].fbPrice, 58500);
    await fetch(`${context.base}/api/marketplace?vin=${vin}`, { method: 'DELETE' });
    const mpAfter = await (await fetch(`${context.base}/api/marketplace`)).json();
    assert.equal(mpAfter.items.length, 0);
  } finally {
    await stop(context);
  }
});

test('in-app vehicle route serves dashboard, resolves stock #, preserves status history, and handles empty timeline', async () => {
  const context = await startServer();
  try {
    // 1. /vehicle and /vehicle/55738 serve dashboard.html
    const routeRes = await fetch(`${context.base}/vehicle?site=giles&vin=YV4L12RK0T1055738`);
    assert.equal(routeRes.status, 200);
    assert.match(routeRes.headers.get('content-type') || '', /text\/html/);
    assert.match(await routeRes.text(), /vehicleDetailView/);

    const stockRouteRes = await fetch(`${context.base}/vehicle/55738`);
    assert.equal(stockRouteRes.status, 200);
    assert.match(await stockRouteRes.text(), /vehicleDetailView/);

    // 2. Seed Demo XC60 stock 55738 losing stock (Dec 6) and regaining stock (Dec 7), never sold
    const demoVin = 'YV4L12RK0T1055738';
    const poll1 = context.db.startPoll({ trigger: 'manual' });
    context.db.finishPoll(poll1, { status: 'ok', vehiclesSeen: 2 });
    const insertVeh = context.db.db.prepare(
      'INSERT INTO vehicles (vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json) VALUES (?, ?, ?, ?, 0, NULL, ?)',
    );
    insertVeh.run(
      demoVin,
      '2026-12-05T12:00:00.000Z',
      '2026-12-07T12:00:00.000Z',
      poll1,
      JSON.stringify({
        vin: demoVin,
        title: '2026 Volvo XC60 Plus',
        year: 2026,
        make: 'Volvo',
        model: 'XC60',
        trim: 'Plus',
        stock: '55738',
        condition: 'Loaner',
        status: 'On The Lot',
        price: 54000,
        msrp: 58000,
        detailUrl: 'https://www.gilesvolvocars.com/demo-55738.htm',
      }),
    );
    insertVeh.run(
      'YV4L12RK0T1099001',
      '2026-12-05T12:00:00.000Z',
      '2026-12-05T12:00:00.000Z',
      poll1,
      JSON.stringify({
        vin: 'YV4L12RK0T1099001',
        title: '2026 Volvo XC90 Core',
        year: 2026,
        make: 'Volvo',
        model: 'XC90',
        trim: 'Core',
        stock: '99001',
        condition: 'New',
        status: 'On The Lot',
        price: 62000,
        msrp: 65000,
      }),
    );

    context.db.insertEvent({
      pollId: poll1,
      vin: demoVin,
      type: 'STATUS_CHANGED',
      priority: 60,
      message: 'Status On The Lot → In Transit — 2026 Volvo XC60 Plus',
      url: 'https://www.gilesvolvocars.com/demo-55738.htm',
      createdAt: '2026-12-06T12:00:00.000Z',
      payload: {
        stock: null,
        status: { old: 'On The Lot', new: 'In Transit', arrivedOnLot: false },
      },
    });
    context.db.insertEvent({
      pollId: poll1,
      vin: demoVin,
      type: 'STATUS_CHANGED',
      priority: 100,
      message: 'Status In Transit → On The Lot (arrived) — 2026 Volvo XC60 Plus',
      url: 'https://www.gilesvolvocars.com/demo-55738.htm',
      createdAt: '2026-12-07T12:00:00.000Z',
      payload: {
        stock: '55738',
        status: { old: 'In Transit', new: 'On The Lot', arrivedOnLot: true },
      },
    });

    const demoRes = await (await fetch(`${context.base}/api/vehicle?stock=55738`)).json();
    assert.equal(demoRes.ok, true);
    assert.equal(demoRes.vin, demoVin);
    assert.equal(demoRes.vehicle.removedAt, null);
    assert.equal(demoRes.timeline.length, 2);
    assert.equal(demoRes.timeline[0].type, 'STATUS_CHANGED');
    assert.equal(demoRes.timeline[0].at, '2026-12-07T12:00:00.000Z');
    assert.equal(demoRes.timeline[1].type, 'STATUS_CHANGED');
    assert.equal(demoRes.timeline[1].at, '2026-12-06T12:00:00.000Z');
    assert.equal(demoRes.timeline.some((e) => e.type === 'REMOVED_OR_SOLD'), false);

    // 3. Vehicle with no history yet shows current details + firstSeenAt and empty timeline
    const noHistRes = await (await fetch(`${context.base}/api/vehicle?vin=YV4L12RK0T1099001`)).json();
    assert.equal(noHistRes.ok, true);
    assert.equal(noHistRes.vehicle.firstSeenAt, '2026-12-05T12:00:00.000Z');
    assert.deepEqual(noHistRes.timeline, []);

    // 4. Per-vehicle notes: isolated per VIN, separate from manager notes, survive status/sweep updates
    const noteA = await (
      await fetch(`${context.base}/api/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vin: demoVin, body: 'Customer test drive scheduled' }),
      })
    ).json();
    assert.equal(noteA.items.length, 1);
    assert.ok(noteA.items[0].createdAt);

    await fetch(`${context.base}/api/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vin: 'YV4L12RK0T1099001', body: 'Second vehicle note' }),
    });

    // Simulate status/sweep update on demoVin
    const poll2 = context.db.startPoll({ trigger: 'scheduled' });
    context.db.finishPoll(poll2, { status: 'ok', vehiclesSeen: 2 });
    context.db.db
      .prepare('UPDATE vehicles SET last_seen_at = ?, last_poll_id = ?, record_json = ? WHERE vin = ?')
      .run(
        '2026-12-07T12:20:00.000Z',
        poll2,
        JSON.stringify({
          vin: demoVin,
          title: '2026 Volvo XC60 Plus',
          year: 2026,
          make: 'Volvo',
          model: 'XC60',
          trim: 'Plus',
          stock: '',
          condition: 'Loaner',
          status: 'In Transit',
          price: 54000,
          msrp: 58000,
        }),
        demoVin,
      );

    const demoAfterSweep = await (await fetch(`${context.base}/api/vehicle?vin=${demoVin}`)).json();
    assert.equal(demoAfterSweep.notes.length, 1);
    assert.equal(demoAfterSweep.notes[0].body, 'Customer test drive scheduled');

    const generalNotes = await (await fetch(`${context.base}/api/notes`)).json();
    assert.equal(generalNotes.items.length, 0);

    // Past-day daily summary & as-of-date inventory on local Node server
    const pastDaily = await (await fetch(`${context.base}/api/daily?date=2026-12-06`)).json();
    assert.equal(pastDaily.ok, true);
    const pastGiles = pastDaily.storeCounts.find((s) => s.siteId === 'giles');
    assert.ok(pastGiles.total >= 1, 'past day should reconstruct non-zero totals');
    const pastInv = await (await fetch(`${context.base}/api/inventory?date=2026-12-06`)).json();
    assert.equal(pastInv.ok, true);
    assert.equal(pastInv.counts.total, pastGiles.total);

    const pastDailyCsv = await (await fetch(`${context.base}/api/daily.csv?date=2026-12-06&site=giles`)).text();
    assert.match(pastDailyCsv, /date,siteId,store,total,new,demo,used,inTransit,arrivals,sold,priceChanges,source/);
    assert.match(pastDailyCsv, new RegExp(`2026-12-06,giles,Giles,${pastGiles.total},`));

    const pastInvCsv = await (await fetch(`${context.base}/api/inventory.csv?date=2026-12-06`)).text();
    assert.match(pastInvCsv, /vin,year,make,model/);
  } finally {
    await stop(context);
  }
});
