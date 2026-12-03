import { InventorySweeper } from '../src/sweep.js';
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
} from '../test/support/helpers.js';

const START = `${BASE}/all-inventory/index.htm`;
const dir = tempDir('giles-drill-');
const config = testConfig(dir);
const db = openTestDb(config);
const client = new FakeClient({});
const logger = testLogger();
const sweeper = new InventorySweeper({ config, logger, client, db });

function setPage(vehicles) {
  client.pages[START] = embeddedPage(vehicles, {
    totalCount: vehicles.length,
    pageSize: Math.max(vehicles.length, 1),
  });
}

function withPrice(vehicle, amount) {
  const clone = structuredClone(vehicle);
  clone.pricing.dprice[2].value = `$${amount.toLocaleString('en-US')}`;
  clone.trackingPricing.internetPrice = String(amount);
  return clone;
}

async function sweep(label, options = {}) {
  const result = await sweeper.run({ trigger: 'drill', retryMinutes: 2, ...options });
  console.log(
    `\n${label}\n${'-'.repeat(label.length)}\n${
      result.ok ? 'sweep ok' : 'SWEEP FAILED'
    } · ${result.total} vehicles · ${result.pagesFetched} page(s) · previous ${
      result.previousCount ?? 'none'
    }${result.pagination?.verified === true ? ' · pagination verified' : ''}`,
  );
  if (result.baseline && !result.recovery?.applied) {
    console.log('baseline stored; no change alerts on first import');
  }
  if (result.recovery?.applied) {
    console.log(
      `recovery baseline stored; ${result.recovery.retired} prior listings retired without sold alerts`,
    );
  }
  if (result.message) console.log(`reason: ${result.message}`);
  if (result.events.length) {
    for (const event of result.events) console.log(`  ${event.type.padEnd(16)} ${event.message}`);
  } else {
    console.log('  (no events)');
  }
  return result;
}

const baseline = Array.from({ length: 12 }, (_, index) => makeVehicle(index));
baseline[2] = { ...baseline[2], status: 'in_transit', statusInt: 7 };
baseline[4] = { ...baseline[4], condition: 'Used', mileage: 12000 };

setPage(baseline);
await sweep('1 · first run (baseline import)');

const arriving = baseline
  .filter((vehicle) => vehicle.vin !== baseline[3].vin)
  .map((vehicle) => {
    if (vehicle.vin === baseline[0].vin) return withPrice(vehicle, 48959);
    if (vehicle.vin === baseline[2].vin) return { ...vehicle, status: 'live', statusInt: 1 };
    if (vehicle.vin === baseline[4].vin) return { ...vehicle, mileage: 12120 };
    return vehicle;
  });
arriving.push(makeVehicle(12));

setPage(arriving);
await sweep('2 · new car, $1,500 price drop, transit → lot, mileage, one car missing');

setPage(arriving);
await sweep('3 · same page: the missing VIN is now sold (second clean miss)');

const tinyMove = arriving.map((vehicle) =>
  vehicle.vin === baseline[0].vin ? withPrice(vehicle, 48929) : vehicle,
);
setPage(tinyMove);
await sweep('4 · $30 price move is ignored');

setPage(arriving.slice(0, 5));
await sweep('5 · 5 of 12 vehicles returned: breaker, no fake sold alerts');

await sweep('6 · accept the deliberate drop as a silent recovery baseline', { recovery: true });
await sweep('7 · next sweep compares against the new baseline');

const counts = {};
for (const event of db.listEvents({ limit: 200 })) counts[event.type] = (counts[event.type] || 0) + 1;
console.log('\nEvent totals');
console.log('============');
for (const [type, count] of Object.entries(counts).sort()) console.log(`${type.padEnd(16)} ${count}`);
console.log(`\nSnapshots stored: ${db.stats().snapshots}`);
console.log(`Raw HTML pages stored: ${db.latestRawPages(50).length} (retained for debugging)`);

db.close();
cleanDir(dir);
