import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { InventorySweeper, verifyPagination } from '../src/sweep.js';
import {
  BASE,
  FakeClient,
  cleanDir,
  embeddedPage,
  makeVehicle,
  openTestDb,
  tempDir,
  testConfig,
  testLogger,
} from './support/helpers.js';

const START = `${BASE}/all-inventory/index.htm`;
const NEXT = `${START}?start=24`;

function setup(pages) {
  const dir = tempDir();
  const config = testConfig(dir);
  const db = openTestDb(config);
  const client = new FakeClient(pages);
  const sweeper = new InventorySweeper({ config, logger: testLogger(), client, db });
  return { dir, config, db, client, sweeper };
}

function teardown(context) {
  context.db.close();
  cleanDir(context.dir);
}

function withPrice(vehicle, amount) {
  const clone = structuredClone(vehicle);
  clone.pricing.dprice[2].value = `$${amount.toLocaleString('en-US')}`;
  clone.trackingPricing.internetPrice = String(amount);
  return clone;
}

test('first sweep stores a baseline with snapshots, raw HTML and no alerts', async () => {
  const vehicles = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(vehicles, { totalCount: 10, pageSize: 10 }) });
  try {
    const result = await context.sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, true);
    assert.equal(result.total, 10);
    assert.equal(result.baseline, true);
    assert.equal(result.pagination.verified, true);
    assert.equal(context.db.listEvents({ limit: 50 }).length, 0);
    assert.equal(context.db.stats().snapshots, 10);
    assert.equal(context.db.previousVehicleCount(), 10);

    const poll = context.db.latestPoll();
    assert.equal(poll.status, 'ok');
    assert.equal(poll.vehiclesSeen, 10);
    assert.equal(poll.extractionLayer, 'embedded');

    const raw = context.db.latestRawPages(1)[0];
    assert.ok(raw);
    assert.ok(fs.existsSync(path.resolve(context.config.paths.root, raw.path)));
    assert.ok(fs.statSync(path.resolve(context.config.paths.root, raw.path)).size > 100);
  } finally {
    teardown(context);
  }
});

test('second sweep emits new listing, price and status events, then stages a removal', async () => {
  const original = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({});
  try {
    context.client.pages[START] = embeddedPage(original, { totalCount: 10, pageSize: 10 });
    const first = await context.sweeper.run({ trigger: 'test' });
    assert.equal(first.ok, true);

    const changed = original
      .filter((vehicle) => vehicle.vin !== original[3].vin)
      .map((vehicle) => {
        if (vehicle.vin === original[0].vin) return withPrice(vehicle, 52459);
        if (vehicle.vin === original[1].vin) return { ...vehicle, status: 'in_transit', statusInt: 7 };
        return vehicle;
      });
    changed.push(makeVehicle(10));

    context.client.pages[START] = embeddedPage(changed, { totalCount: 10, pageSize: 10 });
    const second = await context.sweeper.run({ trigger: 'test' });
    assert.equal(second.ok, true);

    const types = context.db.listEvents({ limit: 50 }).map((event) => event.type);
    assert.ok(types.includes('NEW_LISTING'));
    assert.ok(types.includes('PRICE_CHANGED'));
    assert.ok(types.includes('STATUS_CHANGED'));
    assert.ok(!types.includes('REMOVED_OR_SOLD'));

    const statusEvent = context.db
      .listEvents({ limit: 50 })
      .find((event) => event.type === 'STATUS_CHANGED');
    assert.equal(statusEvent.payload.status.new, 'In Transit');

    const missingVehicle = context.db
      .getAllVehicles()
      .find((vehicle) => vehicle.vin === original[3].vin);
    assert.equal(missingVehicle.missingPolls, 1);
    assert.equal(missingVehicle.removedAt, null);

    const third = await context.sweeper.run({ trigger: 'test' });
    assert.equal(third.ok, true);
    const removal = context.db
      .listEvents({ limit: 50 })
      .find((event) => event.type === 'REMOVED_OR_SOLD');
    assert.ok(removal);
    assert.equal(removal.vin, original[3].vin);
    const removedVehicle = context.db
      .getAllVehicles()
      .find((vehicle) => vehicle.vin === original[3].vin);
    assert.ok(removedVehicle.removedAt);
  } finally {
    teardown(context);
  }
});

test('a collapse to 50% of the previous count trips the breaker without fake sales', async () => {
  const vehicles = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(vehicles, { totalCount: 10, pageSize: 10 }) });
  try {
    const first = await context.sweeper.run({ trigger: 'test' });
    assert.equal(first.ok, true);

    const collapse = vehicles.slice(0, 5);
    context.client.pages[START] = embeddedPage(collapse, { totalCount: 5, pageSize: 5 });
    const second = await context.sweeper.run({ trigger: 'test', retryMinutes: 2 });

    assert.equal(second.ok, false);
    assert.match(second.reason, /70%/);
    const events = context.db.listEvents({ limit: 50 });
    assert.equal(events.filter((event) => event.type === 'REMOVED_OR_SOLD').length, 0);
    const failed = events.find((event) => event.type === 'SCRAPE_FAILED');
    assert.ok(failed);
    assert.match(failed.message, /no removals processed/);
    assert.equal(failed.payload.previousCount, 10);
    assert.equal(context.db.latestPoll().status, 'failed');
    assert.equal(
      context.db.getAllVehicles().filter((vehicle) => vehicle.removedAt).length,
      0,
    );
  } finally {
    teardown(context);
  }
});

test('zero vehicles also trips the breaker', async () => {
  const vehicles = Array.from({ length: 4 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(vehicles, { totalCount: 4, pageSize: 4 }) });
  try {
    await context.sweeper.run({ trigger: 'test' });
    context.client.pages[START] = embeddedPage([], { totalCount: 0, pageSize: 0 });
    const second = await context.sweeper.run({ trigger: 'test' });
    assert.equal(second.ok, false);
    assert.match(second.reason, /zero vehicles/);
    assert.ok(
      context.db.listEvents({ limit: 20 }).some((event) => event.type === 'SCRAPE_FAILED'),
    );
  } finally {
    teardown(context);
  }
});

test('pagination follows the site next link and verifies disjoint pages', async () => {
  const firstPage = Array.from({ length: 2 }, (_, index) => makeVehicle(index));
  const secondPage = [makeVehicle(2)];
  const context = setup({
    [START]: embeddedPage(firstPage, {
      totalCount: 3,
      pageSize: 2,
      nextUrl: NEXT,
    }),
    [NEXT]: embeddedPage(secondPage, { totalCount: 3, pageSize: 2, pageStart: 2 }),
  });
  try {
    const result = await context.sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, true);
    assert.equal(result.total, 3);
    assert.equal(result.pagesFetched, 2);
    assert.equal(result.pagination.verified, true);
    assert.equal(context.db.previousVehicleCount(), 3);
  } finally {
    teardown(context);
  }
});

test('verify fails every configured source that is empty or unmeasured', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const newUrl = `${BASE}/new-inventory/index.htm`;
  const usedUrl = `${BASE}/used-inventory/index.htm`;
  const nextUrl = `${allUrl}?start=2`;
  const config = testConfig(dir, {
    crawl: {
      sources: [
        { id: 'all', label: 'All inventory', startUrl: allUrl },
        { id: 'new', label: 'New inventory', startUrl: newUrl },
        { id: 'used', label: 'Used inventory', startUrl: usedUrl },
      ],
    },
  });
  const client = new FakeClient({
    [allUrl]: embeddedPage([makeVehicle(0), makeVehicle(1)], {
      totalCount: 3,
      pageSize: 2,
      nextUrl,
    }),
    [nextUrl]: embeddedPage([makeVehicle(2)], { totalCount: 3, pageSize: 2, pageStart: 2 }),
    [newUrl]: embeddedPage([makeVehicle(3), makeVehicle(4)], { totalCount: null, pageSize: 2 }),
    [usedUrl]: embeddedPage([], { totalCount: null, pageSize: 24 }),
  });

  try {
    const result = await verifyPagination({ config, logger: testLogger(), client });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, 'sources-failed');

    const bySource = Object.fromEntries(result.results.map((entry) => [entry.source, entry]));
    assert.equal(bySource.all.ok, true);
    assert.equal(bySource.all.pagesFetched, 2);
    assert.equal(bySource.all.uniqueVins, 3);
    assert.equal(bySource.new.ok, false);
    assert.match(bySource.new.error, /unmeasured source/);
    assert.equal(bySource.used.ok, false);
    assert.match(bySource.used.error, /empty source/);
    assert.deepEqual(
      result.sourceFailures.map((failure) => failure.source).sort(),
      ['new', 'used'],
    );
  } finally {
    cleanDir(dir);
  }
});

test('verify walks every page of every configured source', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const newUrl = `${BASE}/new-inventory/index.htm`;
  const all2 = `${allUrl}?start=2`;
  const all3 = `${allUrl}?start=4`;
  const new2 = `${newUrl}?start=2`;
  const vehicles = Array.from({ length: 7 }, (_, index) => makeVehicle(index));
  const config = testConfig(dir, {
    crawl: {
      sources: [
        { id: 'all', label: 'All inventory', startUrl: allUrl },
        { id: 'new', label: 'New inventory', startUrl: newUrl },
      ],
    },
  });
  const client = new FakeClient({
    [allUrl]: embeddedPage(vehicles.slice(0, 2), {
      totalCount: 5,
      pageSize: 2,
      nextUrl: all2,
    }),
    [all2]: embeddedPage(vehicles.slice(2, 4), {
      totalCount: 5,
      pageSize: 2,
      pageStart: 2,
      nextUrl: all3,
    }),
    [all3]: embeddedPage(vehicles.slice(4, 5), { totalCount: 5, pageSize: 2, pageStart: 4 }),
    [newUrl]: embeddedPage(vehicles.slice(5, 6), {
      totalCount: 2,
      pageSize: 1,
      nextUrl: new2,
    }),
    [new2]: embeddedPage(vehicles.slice(6, 7), { totalCount: 2, pageSize: 1, pageStart: 1 }),
  });

  try {
    const result = await verifyPagination({ config, logger: testLogger(), client });
    assert.equal(result.ok, true);
    assert.equal(result.verdict, 'all-pages-ok');
    assert.equal(result.pagesVerified, 5);

    const bySource = Object.fromEntries(result.results.map((entry) => [entry.source, entry]));
    assert.deepEqual(bySource.all.pages.map((page) => page.vehicles), [2, 2, 1]);
    assert.equal(bySource.all.uniqueVins, 5);
    assert.equal(bySource.all.pages[2].pageStart, 4);
    assert.deepEqual(bySource.new.pages.map((page) => page.vehicles), [1, 1]);
    assert.equal(bySource.new.uniqueVins, 2);
    assert.deepEqual(
      client.requests.map((request) => request.url),
      [allUrl, all2, all3, newUrl, new2],
    );
  } finally {
    cleanDir(dir);
  }
});

test('verify fails when the page cap is reached with links still queued', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const page2 = `${allUrl}?start=1`;
  const page3 = `${allUrl}?start=2`;
  const config = testConfig(dir, {
    crawl: { sources: [{ id: 'all', label: 'All inventory', startUrl: allUrl }] },
  });
  config.crawl.pagination.maxPagesPerSource = 2;
  const client = new FakeClient({
    [allUrl]: embeddedPage([makeVehicle(0)], { totalCount: 3, pageSize: 1, nextUrl: page2 }),
    [page2]: embeddedPage([makeVehicle(1)], {
      totalCount: 3,
      pageSize: 1,
      pageStart: 1,
      nextUrl: page3,
    }),
  });

  try {
    const result = await verifyPagination({ config, logger: testLogger(), client });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, 'sources-failed');
    const [source] = result.results;
    assert.equal(source.pageLimitReached, true);
    assert.equal(source.pagesFetched, 2);
    assert.equal(source.uniqueVins, 2);
    assert.match(source.error, /stopped after 2 page\(s\) with 1 unvisited pagination link/);
    assert.equal(client.requests.length, 2);
  } finally {
    cleanDir(dir);
  }
});

test('verify fails a source whose pagination page repeats VINs', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const nextUrl = `${allUrl}?start=2`;
  const vehicles = [makeVehicle(0), makeVehicle(1)];
  const config = testConfig(dir, {
    crawl: { sources: [{ id: 'all', label: 'All inventory', startUrl: allUrl }] },
  });
  const client = new FakeClient({
    [allUrl]: embeddedPage(vehicles, { totalCount: 4, pageSize: 2, nextUrl }),
    [nextUrl]: embeddedPage(vehicles, { totalCount: 4, pageSize: 2, pageStart: 2 }),
  });

  try {
    const result = await verifyPagination({ config, logger: testLogger(), client });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, 'sources-failed');
    const [source] = result.results;
    assert.equal(source.repeated, true);
    assert.equal(source.pagesFetched, 2);
    assert.match(source.error, /repeated page/);
    assert.deepEqual(result.sourceFailures.map((failure) => failure.source), ['all']);
  } finally {
    cleanDir(dir);
  }
});

test('verify fails a source that falls short of its advertised total', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const nextUrl = `${allUrl}?start=2`;
  const vehicles = [makeVehicle(0), makeVehicle(1), makeVehicle(2)];
  const config = testConfig(dir, {
    crawl: { sources: [{ id: 'all', label: 'All inventory', startUrl: allUrl }] },
  });
  const client = new FakeClient({
    [allUrl]: embeddedPage(vehicles.slice(0, 2), { totalCount: 4, pageSize: 2, nextUrl }),
    [nextUrl]: embeddedPage(vehicles.slice(2), { totalCount: 4, pageSize: 2, pageStart: 2 }),
  });

  try {
    const result = await verifyPagination({ config, logger: testLogger(), client });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, 'sources-failed');
    const [source] = result.results;
    assert.equal(source.shortfall, true);
    assert.equal(source.uniqueVins, 3);
    assert.equal(source.pagesFetched, 2);
    assert.match(source.error, /collected 3 of 4 advertised vehicles/);
  } finally {
    cleanDir(dir);
  }
});

test('verify fails when a later pagination page cannot be fetched', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const nextUrl = `${allUrl}?start=2`;
  const vehicles = [makeVehicle(0), makeVehicle(1)];
  const config = testConfig(dir, {
    crawl: { sources: [{ id: 'all', label: 'All inventory', startUrl: allUrl }] },
  });
  const client = new FakeClient({
    [allUrl]: embeddedPage(vehicles, { totalCount: 4, pageSize: 2, nextUrl }),
    [nextUrl]: { error: 'connection reset', name: 'HttpError' },
  });

  try {
    const result = await verifyPagination({ config, logger: testLogger(), client });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, 'sources-failed');
    const [source] = result.results;
    assert.equal(source.pagesFetched, 1);
    assert.equal(source.uniqueVins, 2);
    assert.match(source.error, /request failed for .*start=2: connection reset/);
    assert.equal(client.requests.length, 1);
  } finally {
    cleanDir(dir);
  }
});

test('the verify command exits non-zero when a source fails', async () => {
  const dir = tempDir();
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/all-inventory/')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(embeddedPage([], { totalCount: 0, pageSize: 24 }));
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const config = testConfig(dir, {
    crawl: {
      sources: [{ id: 'all', label: 'All inventory', startUrl: `${origin}/all-inventory/index.htm` }],
    },
  });
  config.site.baseUrl = origin;
  config.site.hosts = ['127.0.0.1'];
  config.crawl.robots.enforce = false;
  const configPath = path.join(dir, 'site.json');
  fs.writeFileSync(configPath, JSON.stringify(config));

  try {
    const run = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['src/cli.js', 'verify-pagination'], {
        cwd: process.cwd(),
        env: { ...process.env, CONFIG_PATH: configPath, CONTACT_EMAIL: 'tests@example.org' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    });
    assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /- all: FAIL/);
    assert.match(run.stdout, /Verdict: sources-failed/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanDir(dir);
  }
});

test('a repeated pagination page fails safely instead of double-counting', async () => {
  const vehicles = Array.from({ length: 3 }, (_, index) => makeVehicle(index));
  const context = setup({
    [START]: embeddedPage(vehicles, { totalCount: 6, pageSize: 3, nextUrl: NEXT }),
    [NEXT]: embeddedPage(vehicles, { totalCount: 6, pageSize: 3, pageStart: 3 }),
  });
  try {
    const result = await context.sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.kind === 'PaginationRepeated'));
    assert.equal(result.pagination.verified, false);
    assert.ok(
      context.db.listEvents({ limit: 20 }).some((event) => event.type === 'SCRAPE_FAILED'),
    );
  } finally {
    teardown(context);
  }
});

test('removal detection waits for a usable pagination total', async () => {
  const original = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(original, { totalCount: 10, pageSize: 10 }) });
  try {
    await context.sweeper.run({ trigger: 'test' });
    const missingVin = original[9].vin;
    const partial = original.slice(0, 9).map((vehicle) =>
      vehicle.vin === original[0].vin ? withPrice(vehicle, 52500) : vehicle,
    );

    context.client.pages[START] = embeddedPage(partial, {
      totalCount: null,
      pageSize: 9,
    });
    const first = await context.sweeper.run({ trigger: 'test' });
    assert.equal(first.ok, true);
    assert.equal(first.pagination.verified, null);
    assert.equal(first.pagination.removalsAllowed, false);
    assert.equal(first.removalDetection.allowed, false);

    const firstEvents = context.db.listEvents({ limit: 50 });
    assert.equal(firstEvents.filter((event) => event.type === 'PRICE_CHANGED').length, 1);
    assert.equal(firstEvents.filter((event) => event.type === 'REMOVED_OR_SOLD').length, 0);
    let missingVehicle = context.db
      .getAllVehicles()
      .find((vehicle) => vehicle.vin === missingVin);
    assert.equal(missingVehicle.missingPolls, 0);

    const second = await context.sweeper.run({ trigger: 'test' });
    assert.equal(second.ok, true);
    assert.equal(second.pagination.removalsAllowed, false);
    missingVehicle = context.db
      .getAllVehicles()
      .find((vehicle) => vehicle.vin === missingVin);
    assert.equal(missingVehicle.missingPolls, 0);
    assert.equal(
      context.db.listEvents({ limit: 50 }).filter((event) => event.type === 'REMOVED_OR_SOLD').length,
      0,
    );

    context.client.pages[START] = embeddedPage(partial, { totalCount: 9, pageSize: 9 });
    const verified = await context.sweeper.run({ trigger: 'test' });
    assert.equal(verified.ok, true);
    assert.equal(verified.pagination.removalsAllowed, true);
    missingVehicle = context.db
      .getAllVehicles()
      .find((vehicle) => vehicle.vin === missingVin);
    assert.equal(missingVehicle.missingPolls, 1);

    const sold = await context.sweeper.run({ trigger: 'test' });
    assert.equal(sold.ok, true);
    const removal = context.db
      .listEvents({ limit: 50 })
      .find((event) => event.type === 'REMOVED_OR_SOLD');
    assert.ok(removal);
    assert.equal(removal.vin, missingVin);
  } finally {
    teardown(context);
  }
});

test('recovery accepts a genuine drop as a silent new baseline', async () => {
  const original = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(original, { totalCount: 10, pageSize: 10 }) });
  try {
    assert.equal((await context.sweeper.run({ trigger: 'test' })).ok, true);

    const collapse = original.slice(0, 5);
    context.client.pages[START] = embeddedPage(collapse, { totalCount: 5, pageSize: 5 });
    const failed = await context.sweeper.run({ trigger: 'test', retryMinutes: 2 });
    assert.equal(failed.ok, false);

    const recovered = await context.sweeper.run({ trigger: 'recovery', recovery: true });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.recovery.applied, true);
    assert.equal(recovered.recovery.previousCount, 10);
    assert.equal(recovered.total, 5);
    assert.equal(recovered.baseline, true);
    assert.equal(context.db.previousVehicleCount(), 5);

    const events = context.db.listEvents({ limit: 50 });
    assert.equal(events.filter((event) => event.type === 'BASELINE_RESET').length, 1);
    assert.equal(events.filter((event) => event.type === 'REMOVED_OR_SOLD').length, 0);
    assert.equal(
      context.db.getAllVehicles().filter((vehicle) => vehicle.removedAt).length,
      5,
    );

    const next = await context.sweeper.run({ trigger: 'test' });
    assert.equal(next.ok, true);
    assert.equal(next.previousCount, 5);
    assert.equal(
      context.db.listEvents({ limit: 50 }).filter((event) => event.type === 'REMOVED_OR_SOLD').length,
      0,
    );
  } finally {
    teardown(context);
  }
});

test('recovery still refuses an incomplete sweep', async () => {
  const original = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(original, { totalCount: 10, pageSize: 10 }) });
  try {
    await context.sweeper.run({ trigger: 'test' });
    context.client.pages[START] = embeddedPage(original.slice(0, 5), {
      totalCount: 10,
      pageSize: 10,
    });

    const result = await context.sweeper.run({ trigger: 'recovery', recovery: true });
    assert.equal(result.ok, false);
    assert.equal(result.recovery.applied, false);
    assert.ok(result.errors.some((error) => error.kind === 'CountShortfall'));
    assert.equal(
      context.db.listEvents({ limit: 50 }).filter((event) => event.type === 'BASELINE_RESET').length,
      0,
    );
    assert.equal(
      context.db.getAllVehicles().filter((vehicle) => vehicle.removedAt).length,
      0,
    );
    assert.equal(context.db.previousVehicleCount(), 10);
  } finally {
    teardown(context);
  }
});

test('recovery refuses a count without advertised totals', async () => {
  const original = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(original, { totalCount: 10, pageSize: 10 }) });
  try {
    await context.sweeper.run({ trigger: 'test' });
    context.client.pages[START] = embeddedPage(original.slice(0, 5), {
      totalCount: null,
      pageSize: 5,
    });

    const result = await context.sweeper.run({ trigger: 'recovery', recovery: true });
    assert.equal(result.ok, false);
    assert.equal(result.recovery.applied, false);
    assert.match(result.reason, /total unavailable/);
    assert.equal(
      context.db.listEvents({ limit: 50 }).filter((event) => event.type === 'BASELINE_RESET').length,
      0,
    );
    assert.equal(context.db.previousVehicleCount(), 10);
  } finally {
    teardown(context);
  }
});

test('a stale advertised total does not truncate pagination', async () => {
  const firstPage = [makeVehicle(0), makeVehicle(1)];
  const secondPage = [makeVehicle(2)];
  const next = `${START}?start=2`;
  const context = setup({
    [START]: embeddedPage(firstPage, { totalCount: 2, pageSize: 2, nextUrl: next }),
    [next]: embeddedPage(secondPage, { totalCount: 2, pageSize: 2, pageStart: 2 }),
  });
  try {
    const result = await context.sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, true);
    assert.equal(result.total, 3);
    assert.equal(result.pagesFetched, 2);
  } finally {
    teardown(context);
  }
});

test('an invalid VIN row fails the sweep instead of silently dropping a vehicle', async () => {
  const valid = makeVehicle(0);
  const invalid = makeVehicle(1, { vin: 'BADVIN' });
  const context = setup({
    [START]: embeddedPage([valid, invalid], { totalCount: null, pageSize: 1 }),
  });
  try {
    const result = await context.sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.kind === 'InvalidVin'));
    assert.equal(result.total, 1);
    assert.equal(
      context.db.listEvents({ limit: 50 }).filter((event) => event.type === 'REMOVED_OR_SOLD').length,
      0,
    );
  } finally {
    teardown(context);
  }
});

test('hitting the pagination page cap fails instead of producing removals', async () => {
  const next2 = `${START}?start=2`;
  const next3 = `${START}?start=3`;
  const context = setup({
    [START]: embeddedPage([makeVehicle(0)], { totalCount: 3, pageSize: 1, nextUrl: `${START}?start=1` }),
    [`${START}?start=1`]: embeddedPage([makeVehicle(1)], {
      totalCount: 3,
      pageSize: 1,
      pageStart: 1,
      nextUrl: next2,
    }),
    [next2]: embeddedPage([makeVehicle(2)], { totalCount: 3, pageSize: 1, pageStart: 2, nextUrl: next3 }),
  });
  context.config.crawl.pagination.maxPagesPerSource = 2;
  try {
    const result = await context.sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.kind === 'PaginationLimit'));
    assert.equal(result.pagination.verified, false);
    assert.equal(
      context.db.listEvents({ limit: 50 }).filter((event) => event.type === 'REMOVED_OR_SOLD').length,
      0,
    );
  } finally {
    teardown(context);
  }
});

test('consecutive failures coalesce into one event with an attempt count', async () => {
  const vehicles = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(vehicles, { totalCount: 10, pageSize: 10 }) });
  try {
    assert.equal((await context.sweeper.run({ trigger: 'test' })).ok, true);
    context.client.pages[START] = embeddedPage(vehicles.slice(0, 5), {
      totalCount: 5,
      pageSize: 5,
    });

    const first = await context.sweeper.run({ trigger: 'test', retryMinutes: 2 });
    const second = await context.sweeper.run({ trigger: 'test', retryMinutes: 5 });
    const third = await context.sweeper.run({ trigger: 'test', retryMinutes: 10 });
    assert.equal(first.ok, false);
    assert.equal(second.ok, false);
    assert.equal(third.ok, false);
    assert.equal(first.scrapeFailure.coalesced, false);
    assert.equal(second.scrapeFailure.coalesced, true);
    assert.equal(third.scrapeFailure.attempts, 3);

    const failures = context.db
      .listEvents({ limit: 50 })
      .filter((event) => event.type === 'SCRAPE_FAILED');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].payload.attempts, 3);
    assert.equal(failures[0].payload.resolvedAt, null);
    assert.match(failures[0].message, /attempt 3 since/);
    assert.match(failures[0].message, /no removals processed/);
  } finally {
    teardown(context);
  }
});

test('a clean sweep marks the open failure as recovered once', async () => {
  const vehicles = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(vehicles, { totalCount: 10, pageSize: 10 }) });
  try {
    assert.equal((await context.sweeper.run({ trigger: 'test' })).ok, true);
    context.client.pages[START] = embeddedPage(vehicles.slice(0, 5), {
      totalCount: 5,
      pageSize: 5,
    });
    assert.equal((await context.sweeper.run({ trigger: 'test' })).ok, false);

    context.client.pages[START] = embeddedPage(vehicles, { totalCount: 10, pageSize: 10 });
    const recovered = await context.sweeper.run({ trigger: 'test' });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.failuresResolved, 1);

    const [failure] = context.db
      .listEvents({ limit: 50 })
      .filter((event) => event.type === 'SCRAPE_FAILED');
    assert.ok(failure.payload.resolvedAt);
    assert.match(failure.message, /recovered/);

    const next = await context.sweeper.run({ trigger: 'test' });
    assert.equal(next.failuresResolved, 0);
  } finally {
    teardown(context);
  }
});

test('an advertised total below the expectedCount floor fails the sweep', async () => {
  const vehicles = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(vehicles, { totalCount: 10, pageSize: 10 }) });
  try {
    assert.equal((await context.sweeper.run({ trigger: 'test' })).ok, true);

    context.config.crawl.sources[0].expectedCount = 13;
    const result = await context.sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, false);
    const driftError = result.errors.find((error) => error.kind === 'ExpectedCountDrift');
    assert.ok(driftError);
    assert.match(driftError.message, /below the configured expectedCount 13 floor of 11/);
    assert.match(result.reason, /expected count drift/);
    assert.equal(result.sources[0].expectedDrift, (10 - 13) / 13);
    assert.equal(result.sources[0].expectedFloor, 11);
    assert.equal(context.db.latestPoll().status, 'failed');
    assert.equal(
      context.db.listEvents({ limit: 50 }).filter((event) => event.type === 'REMOVED_OR_SOLD').length,
      0,
    );
  } finally {
    teardown(context);
  }
});

test('an advertised total above the expectedCount band warns without failing', async () => {
  const vehicles = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const context = setup({ [START]: embeddedPage(vehicles, { totalCount: 10, pageSize: 10 }) });
  try {
    assert.equal((await context.sweeper.run({ trigger: 'test' })).ok, true);

    context.config.crawl.sources[0].expectedCount = 7;
    const result = await context.sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, true);
    assert.equal(result.warnings.length, 1);
    assert.equal(result.warnings[0].kind, 'ExpectedCountStale');
    assert.equal(result.pagination.warnings.length, 1);
    assert.equal(result.pagination.sources[0].expectedStale, true);
    assert.equal(result.pagination.verified, true);
  } finally {
    teardown(context);
  }
});

test('a source listing a VIN its declared superset lacks fails the sweep', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const newUrl = `${BASE}/new-inventory/index.htm`;
  const config = testConfig(dir, {
    crawl: {
      sources: [
        { id: 'all', label: 'All inventory', startUrl: allUrl },
        { id: 'new', label: 'New inventory', startUrl: newUrl, subsetOf: 'all' },
      ],
    },
  });
  const allVehicles = Array.from({ length: 4 }, (_, index) => makeVehicle(index));
  const client = new FakeClient({
    [allUrl]: embeddedPage(allVehicles, { totalCount: 4, pageSize: 4 }),
    [newUrl]: embeddedPage([makeVehicle(0), makeVehicle(9)], { totalCount: 2, pageSize: 2 }),
  });
  const db = openTestDb(config);
  const sweeper = new InventorySweeper({ config, logger: testLogger(), client, db });
  try {
    const result = await sweeper.run({ trigger: 'test' });
    assert.equal(result.ok, false);
    const mismatch = result.errors.find((error) => error.kind === 'SourceSubsetMismatch');
    assert.ok(mismatch);
    assert.match(mismatch.message, /absent from all in the same sweep/);
    assert.match(result.reason, /source subset mismatch/);
    assert.equal(db.listEvents({ limit: 50 }).filter((event) => event.type === 'REMOVED_OR_SOLD').length, 0);
  } finally {
    db.close();
    cleanDir(dir);
  }
});

test('verify fails a source that lists a VIN its declared superset lacks', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const newUrl = `${BASE}/new-inventory/index.htm`;
  const config = testConfig(dir, {
    crawl: {
      sources: [
        { id: 'all', label: 'All inventory', startUrl: allUrl },
        { id: 'new', label: 'New inventory', startUrl: newUrl, subsetOf: 'all' },
      ],
    },
  });
  const client = new FakeClient({
    [allUrl]: embeddedPage([makeVehicle(0), makeVehicle(1)], { totalCount: 2, pageSize: 2 }),
    [newUrl]: embeddedPage([makeVehicle(1), makeVehicle(9)], { totalCount: 2, pageSize: 2 }),
  });

  try {
    const result = await verifyPagination({ config, logger: testLogger(), client });
    assert.equal(result.ok, false);
    assert.equal(result.verdict, 'sources-failed');
    const bySource = Object.fromEntries(result.results.map((entry) => [entry.source, entry]));
    assert.equal(bySource.all.ok, true);
    assert.equal(bySource.new.ok, false);
    assert.equal(bySource.new.subsetMismatch, 1);
    assert.match(bySource.new.error, /absent from all in the same walk/);
    assert.deepEqual(result.sourceFailures.map((failure) => failure.source), ['new']);
  } finally {
    cleanDir(dir);
  }
});

test('verify reports expectedCount drift without failing valid pagination', async () => {
  const dir = tempDir();
  const allUrl = `${BASE}/all-inventory/index.htm`;
  const vehicles = Array.from({ length: 10 }, (_, index) => makeVehicle(index));
  const config = testConfig(dir, {
    crawl: {
      sources: [
        { id: 'all', label: 'All inventory', startUrl: allUrl, expectedCount: 13 },
      ],
    },
  });
  const client = new FakeClient({
    [allUrl]: embeddedPage(vehicles, { totalCount: 10, pageSize: 10 }),
  });

  try {
    const result = await verifyPagination({ config, logger: testLogger(), client });
    assert.equal(result.ok, true);
    assert.equal(result.verdict, 'all-pages-ok');
    const [source] = result.results;
    assert.equal(source.expectedCount, 13);
    assert.ok(Math.abs(source.drift - (10 - 13) / 13) < 1e-9);
    assert.match(source.expectedWarning, /below the configured expectedCount 13 floor of 11/);
  } finally {
    cleanDir(dir);
  }
});
