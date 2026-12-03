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
