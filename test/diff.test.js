import assert from 'node:assert/strict';
import test from 'node:test';
import { computeChanges } from '../src/diff.js';
import { testConfig } from './support/helpers.js';

const config = testConfig(process.cwd());
const now = new Date().toISOString();

function record(vin, overrides = {}) {
  return {
    vin,
    title: `2027 Volvo XC60 ${vin.slice(-4)}`,
    detailUrl: `https://www.gilesvolvocars.com/new/Volvo/${vin}.htm`,
    stock: '55701',
    condition: 'New',
    price: 50000,
    status: 'On The Lot',
    mileage: null,
    sources: ['all'],
    ...overrides,
  };
}

function prior(vin, overrides = {}) {
  return {
    vin,
    record: record(vin, overrides.record || {}),
    missingPolls: overrides.missingPolls ?? 0,
    removedAt: overrides.removedAt ?? null,
    lastSeenAt: now,
  };
}

test('first successful poll is a silent baseline', () => {
  const current = new Map([
    ['A', record('A')],
    ['B', record('B')],
  ]);
  const result = computeChanges({ current, previous: [], config, now, baseline: true });
  assert.equal(result.events.length, 0);
  assert.equal(result.sightings.length, 2);
});

test('a new VIN becomes NEW_LISTING', () => {
  const current = new Map([
    ['A', record('A')],
    ['B', record('B', { price: 61000 })],
  ]);
  const result = computeChanges({
    current,
    previous: [prior('A')],
    config,
    now,
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].type, 'NEW_LISTING');
  assert.equal(result.events[0].vin, 'B');
  assert.equal(result.events[0].payload.price, 61000);
});

test('price moves under $50 are ignored; $50 and up are events', () => {
  const noisy = computeChanges({
    current: new Map([['A', record('A', { price: 50049 })]]),
    previous: [prior('A')],
    config,
    now,
  });
  assert.equal(noisy.events.filter((event) => event.type === 'PRICE_CHANGED').length, 0);

  const real = computeChanges({
    current: new Map([['A', record('A', { price: 49950 })]]),
    previous: [prior('A')],
    config,
    now,
  });
  const priceEvent = real.events.find((event) => event.type === 'PRICE_CHANGED');
  assert.ok(priceEvent);
  assert.equal(priceEvent.payload.price.old, 50000);
  assert.equal(priceEvent.payload.price.new, 49950);
  assert.equal(priceEvent.payload.price.delta, -50);
  assert.match(priceEvent.message, /Price drop \$50/);
});

test('in-transit → on-the-lot is a high-priority STATUS_CHANGED', () => {
  const result = computeChanges({
    current: new Map([['A', record('A', { status: 'On The Lot' })]]),
    previous: [prior('A', { record: { status: 'In Transit' } })],
    config,
    now,
  });
  const event = result.events.find((item) => item.type === 'STATUS_CHANGED');
  assert.ok(event);
  assert.equal(event.payload.status.old, 'In Transit');
  assert.equal(event.payload.status.new, 'On The Lot');
  assert.equal(event.payload.status.arrivedOnLot, true);
  assert.equal(event.priority, 100);
});

test('mileage changes are reported, missing mileage is not', () => {
  const event = computeChanges({
    current: new Map([['A', record('A', { mileage: 12410 })]]),
    previous: [prior('A', { record: { mileage: 12340 } })],
    config,
    now,
  }).events.find((item) => item.type === 'MILEAGE_CHANGED');
  assert.ok(event);

  const noEvent = computeChanges({
    current: new Map([['A', record('A', { mileage: null })]]),
    previous: [prior('A', { record: { mileage: 12340 } })],
    config,
    now,
  });
  assert.equal(noEvent.events.length, 0);
});

test('a VIN is removed on the first clean miss by default (and supports multi-miss thresholds)', () => {
  const immediate = computeChanges({
    current: new Map([['A', record('A')]]),
    previous: [prior('A'), prior('B')],
    config,
    now,
  });
  const immediateRemoval = immediate.events.find((event) => event.type === 'REMOVED_OR_SOLD');
  assert.ok(immediateRemoval);
  assert.equal(immediateRemoval.vin, 'B');
  assert.equal(immediateRemoval.payload.missingPolls, 1);
  assert.equal(immediate.removals[0].vin, 'B');

  const twoMissConfig = { ...config, changes: { ...config.changes, removalMissedPolls: 2 } };
  const first = computeChanges({
    current: new Map([['A', record('A')]]),
    previous: [prior('A'), prior('B')],
    config: twoMissConfig,
    now,
  });
  assert.equal(first.events.filter((event) => event.type === 'REMOVED_OR_SOLD').length, 0);
  assert.deepEqual(first.missingUpdates, [{ vin: 'B', missingPolls: 1 }]);

  const second = computeChanges({
    current: new Map([['A', record('A')]]),
    previous: [prior('A'), prior('B', { missingPolls: 1 })],
    config: twoMissConfig,
    now,
  });
  const removal = second.events.find((event) => event.type === 'REMOVED_OR_SOLD');
  assert.ok(removal);
  assert.equal(removal.vin, 'B');
  assert.equal(removal.payload.missingPolls, 2);
  assert.equal(second.removals[0].vin, 'B');
});

test('a removed VIN that comes back is a returning NEW_LISTING', () => {
  const result = computeChanges({
    current: new Map([['A', record('A')]]),
    previous: [prior('A', { removedAt: now, missingPolls: 2 })],
    config,
    now,
  });
  assert.equal(result.events[0].type, 'NEW_LISTING');
  assert.equal(result.events[0].payload.returning, true);
});

test('a price becoming known is not a price-change event', () => {
  const result = computeChanges({
    current: new Map([['A', record('A', { price: 50000 })]]),
    previous: [prior('A', { record: { price: null } })],
    config,
    now,
  });
  assert.equal(result.events.filter((event) => event.type === 'PRICE_CHANGED').length, 0);
});

test('discount and MSRP changes emit DISCOUNT_CHANGED and MSRP_CHANGED events', () => {
  const result = computeChanges({
    current: new Map([['A', record('A', { msrp: 52000, price: 49500, savings: 2500 })]]),
    previous: [prior('A', { record: { msrp: 51000, price: 50000, savings: 1000 } })],
    config,
    now,
  });
  const types = result.events.map((event) => event.type);
  assert.ok(types.includes('PRICE_CHANGED'));
  assert.ok(types.includes('DISCOUNT_CHANGED'));
  assert.ok(types.includes('MSRP_CHANGED'));
  const discEvent = result.events.find((e) => e.type === 'DISCOUNT_CHANGED');
  assert.equal(discEvent.payload.discountChange.old, 1000);
  assert.equal(discEvent.payload.discountChange.new, 2500);
  assert.equal(discEvent.payload.discountChange.delta, 1500);
  const msrpEvent = result.events.find((e) => e.type === 'MSRP_CHANGED');
  assert.equal(msrpEvent.payload.msrpChange.old, 51000);
  assert.equal(msrpEvent.payload.msrpChange.new, 52000);
});

test('losing stock number transitions status to In Transit without marking sold', () => {
  const result = computeChanges({
    current: new Map([['A', record('A', { stock: null, status: 'On The Lot' })]]),
    previous: [prior('A', { record: { stock: '55701', status: 'On The Lot' } })],
    config,
    now,
    allowRemovals: true,
  });
  const types = result.events.map((e) => e.type);
  assert.ok(types.includes('STATUS_CHANGED'));
  assert.ok(!types.includes('REMOVED_OR_SOLD'));
  assert.equal(result.removals.length, 0);
  const statusEvent = result.events.find((e) => e.type === 'STATUS_CHANGED');
  assert.equal(statusEvent.payload.status.old, 'On The Lot');
  assert.equal(statusEvent.payload.status.new, 'In Transit');
});

test('stock-number loss and regain emit STATUS_CHANGED even when status was null or stayed In Transit', () => {
  // Loss when previous status was null (only stock was set)
  const loss = computeChanges({
    current: new Map([['A', record('A', { stock: null, status: 'In Transit' })]]),
    previous: [prior('A', { record: { stock: '55738', status: null } })],
    config,
    now,
    allowRemovals: true,
  });
  assert.equal(loss.events.filter((e) => e.type === 'STATUS_CHANGED').length, 1);
  assert.equal(loss.events[0].payload.stockChange.old, '55738');
  assert.equal(loss.events[0].payload.stockChange.new, '');

  // Regain when status stays In Transit
  const regain = computeChanges({
    current: new Map([['A', record('A', { stock: '55738', status: 'In Transit' })]]),
    previous: [prior('A', { record: { stock: null, status: 'In Transit' } })],
    config,
    now,
    allowRemovals: true,
  });
  assert.equal(regain.events.filter((e) => e.type === 'STATUS_CHANGED').length, 1);
  assert.equal(regain.events[0].payload.stockChange.old, '');
  assert.equal(regain.events[0].payload.stockChange.new, '55738');
});

test('group changes (new / loaner / pre-owned) emit STATUS_CHANGED with groupChange and capturedAt', () => {
  const res = computeChanges({
    current: new Map([['A', record('A', { stock: '55738', status: 'On The Lot', condition: 'Loaner', sources: ['all'] })]]),
    previous: [prior('A', { record: { stock: '55738', status: 'On The Lot', condition: 'New', sources: ['all', 'new'] } })],
    config,
    now,
    allowRemovals: true,
    newSourceIds: ['new'],
  });
  assert.equal(res.events.filter((e) => e.type === 'STATUS_CHANGED').length, 1);
  const ev = res.events[0];
  assert.deepEqual(ev.payload.groupChange, { old: 'new', new: 'loaner' });
  assert.deepEqual(ev.payload.stockChange, { old: '55738', new: '55738' });
  assert.equal(ev.payload.capturedAt, now);
});
