import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyCondition,
  collectInventory,
  computePriceComparisonRows,
  computeTrimmedMedianDiscount,
  computeTrimmedMedianPrice,
  inventoryCsv,
} from '../src/inventory.js';
import { createHttpServer } from '../src/server.js';
import {
  FakeClient,
  cleanDir,
  openTestDb,
  tempDir,
  testConfig,
  testLogger,
} from './support/helpers.js';

const NOW = '2026-12-03T12:00:00.000Z';

// The real config has the new-inventory SRP declared as a subset of all inventory;
// that is what lets the listing tell a loaner from a retail new car.
function inventoryConfig(dir) {
  const config = testConfig(dir);
  config.crawl.sources = [
    { id: 'all', label: 'All inventory', startUrl: 'https://www.gilesvolvocars.com/all-inventory/index.htm' },
    {
      id: 'new',
      label: 'New inventory',
      startUrl: 'https://www.gilesvolvocars.com/new-inventory/index.htm',
      subsetOf: 'all',
    },
  ];
  return config;
}

function vehicle(vin, overrides = {}) {
  return {
    vin,
    condition: 'New',
    year: 2027,
    make: 'Volvo',
    model: 'XC60',
    trim: 'B5 Core',
    title: '2027 Volvo XC60 B5 Core AWD',
    stock: '55701',
    mileage: 8,
    price: 51994,
    priceText: '$51,994',
    status: 'On The Lot',
    detailUrl: 'https://www.gilesvolvocars.com/new/Volvo/test.htm',
    sources: ['all', 'new'],
    ...overrides,
  };
}

function seed(db, vin, record, { removedAt = null } = {}) {
  db.upsertSighting({ vin, record, now: NOW, pollId: 1 });
  if (removedAt) db.markRemoved({ vin, now: removedAt });
}

test('condition labels split into new, loaner, pre-owned and unknown', () => {
  assert.equal(classifyCondition({ condition: 'New' }), 'new');
  assert.equal(classifyCondition({ condition: 'New', sources: ['all', 'new'] }), 'new');
  assert.equal(classifyCondition({ condition: 'New', sources: ['all'] }), 'loaner');
  assert.equal(classifyCondition({ condition: 'Pre-Owned' }), 'pre-owned');
  assert.equal(classifyCondition({ condition: 'Certified' }), 'pre-owned');
  assert.equal(classifyCondition({ condition: 'Used', sources: ['all'] }), 'pre-owned');
  assert.equal(classifyCondition({ title: 'New 2027 Volvo XC60' }), 'new');
  assert.equal(classifyCondition({ title: 'New 2027 Volvo XC60', sources: ['all'] }), 'loaner');
  assert.equal(classifyCondition({ title: 'Pre-Owned 2023 Volvo XC40' }), 'pre-owned');
  assert.equal(classifyCondition({ title: '2022 Volvo XC40' }), 'unknown');
  assert.equal(classifyCondition({}), 'unknown');
});

test('collectInventory splits current vehicles and keeps VIN, mileage and price', () => {
  const dir = tempDir();
  const config = inventoryConfig(dir);
  const db = openTestDb(config);
  try {
    seed(
      db,
      'YV4M22RJ6V1598101',
      vehicle('YV4M22RJ6V1598101', { year: 2026, mileage: 12, price: 48995, priceText: '$48,995' }),
    );
    seed(
      db,
      'YV4M22RJ6V1598102',
      vehicle('YV4M22RJ6V1598102', {
        condition: 'Pre-Owned',
        year: 2023,
        mileage: 31420,
        price: 38995,
        priceText: '$38,995',
        sources: ['all'],
      }),
    );
    seed(
      db,
      'YV4M22RJ6V1598103',
      vehicle('YV4M22RJ6V1598103', {
        condition: null,
        title: '2022 Volvo XC40',
        year: 2022,
        mileage: 22000,
        price: 29995,
      }),
    );
    seed(db, 'YV4M22RJ6V1598104', vehicle('YV4M22RJ6V1598104'), { removedAt: NOW });
    seed(db, 'YV4M22RJ6V1598105', vehicle('YV4M22RJ6V1598105', { year: 2027, mileage: 3 }));
    seed(
      db,
      'YV4M22RJ6V1598106',
      vehicle('YV4M22RJ6V1598106', {
        year: 2026,
        sources: ['all'],
        mileage: null,
        price: 45319,
        priceText: '$45,319',
      }),
    );

    const inventory = collectInventory({ db, config });
    assert.deepEqual(inventory.counts, { total: 5, new: 2, loaner: 1, preOwned: 1, unknown: 1 });
    assert.deepEqual(
      inventory.new.map((row) => row.vin),
      ['YV4M22RJ6V1598105', 'YV4M22RJ6V1598101'],
    );
    assert.equal(inventory.new[1].mileage, 12);
    assert.equal(inventory.new[1].price, 48995);
    assert.equal(inventory.new[1].priceText, '$48,995');
    assert.equal(inventory.preOwned[0].vin, 'YV4M22RJ6V1598102');
    assert.equal(inventory.preOwned[0].mileage, 31420);
    assert.equal(inventory.loaner[0].vin, 'YV4M22RJ6V1598106');
    assert.equal(inventory.loaner[0].price, 45319);
    assert.equal(inventory.unknown[0].vin, 'YV4M22RJ6V1598103');
    assert.equal(inventory.new[0].priceChangeCount, 0);
    assert.equal(inventory.new[0].lastChangeAt, null);
    assert.equal(inventory.new[0].daysSinceChange, null);
    assert.deepEqual(inventory.new[0].priceChanges, []);
    assert.ok(
      !inventory.new
        .concat(inventory.loaner, inventory.preOwned, inventory.unknown)
        .some((row) => row.vin === 'YV4M22RJ6V1598104'),
    );
  } finally {
    db.close();
    cleanDir(dir);
  }
});

test('price history per VIN drives days since price change', () => {
  const dir = tempDir();
  const config = inventoryConfig(dir);
  const db = openTestDb(config);
  const vin = 'YV4M22RJ6V1598311';
  const fiveDaysAgo = '2026-11-28T12:00:00.000Z';
  try {
    seed(db, vin, vehicle(vin, { price: 50994, priceText: '$50,994' }));
    const firstPoll = db.startPoll({ trigger: 'test', startedAt: '2026-11-27T12:00:00.000Z' });
    const secondPoll = db.startPoll({ trigger: 'test', startedAt: NOW });
    db.insertSnapshot({
      pollId: firstPoll,
      vin,
      capturedAt: '2026-11-27T12:00:00.000Z',
      source: 'all',
      record: vehicle(vin, { price: 51994 }),
    });
    db.insertSnapshot({
      pollId: secondPoll,
      vin,
      capturedAt: NOW,
      source: 'all',
      record: vehicle(vin, { price: 50994 }),
    });
    db.insertEvent({
      pollId: secondPoll,
      vin,
      type: 'PRICE_CHANGED',
      priority: 70,
      createdAt: fiveDaysAgo,
      message: 'Price drop $1,000: $51,994 → $50,994',
      payload: {
        price: { old: 51994, new: 50994, delta: -1000, direction: 'drop' },
        title: '2027 Volvo XC60 B5 Core',
      },
    });

    const inventory = collectInventory({ db, config, now: NOW });
    const [row] = inventory.new;
    assert.equal(row.firstPrice, 51994);
    assert.equal(row.priceChangeCount, 1);
    assert.equal(row.lastPriceDelta, -1000);
    assert.equal(row.lastPriceChangeAt, fiveDaysAgo);
    assert.equal(row.daysSincePriceChange, 5);
    assert.equal(row.lastChangeType, 'PRICE_CHANGED');
    assert.equal(row.daysSinceChange, 5);
    assert.deepEqual(row.priceChanges, [{ at: fiveDaysAgo, old: 51994, new: 50994, delta: -1000 }]);
  } finally {
    db.close();
    cleanDir(dir);
  }
});

test('csv export carries the app columns and escapes quotes and commas', () => {
  const csv = inventoryCsv({
    new: [
      {
        group: 'new',
        vin: 'YV4M22RJ6V1598106',
        year: 2027,
        make: 'Volvo',
        model: 'XC60',
        trim: 'B5, "Core"',
        stock: null,
        mileage: 8,
        price: 51994,
        priceText: '$51,994',
        msrp: 54994,
        discount: 3000,
        firstPrice: 49994,
        priceChangeCount: 1,
        lastPriceDelta: -1000,
        lastPriceChangeAt: NOW,
        daysSincePriceChange: 0,
        lastChangeAt: NOW,
        daysSinceChange: 0,
        daysOnLot: 6,
        status: 'On The Lot',
        condition: 'New',
        firstSeenAt: NOW,
        detailUrl: 'https://www.gilesvolvocars.com/new/Volvo/test.htm',
      },
    ],
    loaner: [
      {
        group: 'loaner',
        vin: 'YV4M22RJ6V1598107',
        year: 2026,
        make: 'Volvo',
        model: 'XC40',
        trim: 'B5 Plus',
        stock: '55686',
        mileage: null,
        price: 42319,
        priceText: '$42,319',
        status: 'On The Lot',
        condition: 'New',
        firstSeenAt: NOW,
        detailUrl: 'https://www.gilesvolvocars.com/new/Volvo/test.htm',
      },
    ],
    preOwned: [],
    unknown: [],
  });

  const [header, row, loanerRow] = csv.trim().split('\n');
  assert.equal(
    header,
    'group,vin,year,make,model,trim,exteriorColor,interiorColor,stock,mileage,price,priceText,msrp,discount,fees,offers,conditionalOffers,firstPrice,priceChangeCount,lastPriceDelta,lastPriceChangeAt,daysSincePriceChange,lastChangeAt,daysSinceChange,daysOnLot,status,condition,firstSeenAt,detailUrl',
  );
  assert.match(
    row,
    /^new,YV4M22RJ6V1598106,2027,Volvo,XC60,"B5, ""Core""",,,,8,51994,"\$51,994",54994,3000,,,,49994,1,-1000,/,
  );
  assert.match(loanerRow, /^loaner,YV4M22RJ6V1598107,2026,Volvo,XC40,B5 Plus,,,55686,,42319/);
});

test('the inventory API returns every list with VIN, mileage and price', async () => {
  const dir = tempDir();
  const config = inventoryConfig(dir);
  const db = openTestDb(config);
  seed(
    db,
    'YV4M22RJ6V1598201',
    vehicle('YV4M22RJ6V1598201', { mileage: 5, price: 51994 }),
  );
  seed(
    db,
    'YV4M22RJ6V1598202',
    vehicle('YV4M22RJ6V1598202', {
      condition: 'Used',
      year: 2022,
      mileage: 41000,
      price: 32995,
      priceText: '$32,995',
      sources: ['all'],
    }),
  );
  seed(
    db,
    'YV4M22RJ6V1598203',
    vehicle('YV4M22RJ6V1598203', {
      year: 2026,
      sources: ['all'],
      mileage: null,
      price: 45319,
      priceText: '$45,319',
    }),
  );
  const server = createHttpServer({
    config,
    logger: testLogger(),
    db,
    scheduler: null,
    client: new FakeClient(),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/api/inventory`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.counts.new, 1);
    assert.equal(body.counts.loaner, 1);
    assert.equal(body.counts.preOwned, 1);
    assert.equal(body.loaner[0].vin, 'YV4M22RJ6V1598203');
    assert.equal(body.loaner[0].price, 45319);
    assert.ok(Array.isArray(body.new[0].priceChanges));
    assert.equal(body.new[0].priceChangeCount, 0);
    assert.equal(body.new[0].daysSinceChange, null);
    assert.equal(body.new[0].vin, 'YV4M22RJ6V1598201');
    assert.equal(body.new[0].mileage, 5);
    assert.equal(body.new[0].price, 51994);
    assert.equal(body.preOwned[0].vin, 'YV4M22RJ6V1598202');
    assert.equal(body.preOwned[0].price, 32995);

    const csvResponse = await fetch(`${base}/api/inventory.csv`);
    assert.equal(csvResponse.status, 200);
    assert.match(csvResponse.headers.get('content-type'), /text\/csv/);
    assert.match(csvResponse.headers.get('content-disposition'), /inventory\.csv/);
    const csv = await csvResponse.text();
    assert.match(csv, /^group,vin,year,make,model,trim,exteriorColor,interiorColor,stock,mileage,price,/);
    assert.match(csv, /YV4M22RJ6V1598201/);
    assert.match(csv, /YV4M22RJ6V1598202/);
    assert.match(csv, /^loaner,YV4M22RJ6V1598203,/m);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    cleanDir(dir);
  }
});

test('inventoryRow prefers explicit savings for discount even when price includes doc fees', () => {
  const dir = tempDir();
  const config = inventoryConfig(dir);
  const db = openTestDb(config);
  const vin = 'YV4K92UC3T2903893';
  try {
    seed(
      db,
      vin,
      vehicle(vin, {
        msrp: 46760,
        price: 45719,
        savings: 1500,
        fees: 459,
        offers: 3500,
        conditionalOffers: 3000,
      }),
    );
    const inventory = collectInventory({ db, config, now: NOW });
    const [row] = inventory.new;
    assert.equal(row.msrp, 46760);
    assert.equal(row.price, 45719);
    assert.equal(row.discount, 1500);
    assert.equal(row.fees, 459);
    assert.equal(row.offers, 3500);
    assert.equal(row.conditionalOffers, 3000);
  } finally {
    db.close();
    cleanDir(dir);
  }
});

test('inventoryRow treats missing or empty stock as In Transit', () => {
  const dir = tempDir();
  const config = inventoryConfig(dir);
  const db = openTestDb(config);
  const vin = 'YV4K92UC3T2903899';
  try {
    seed(
      db,
      vin,
      vehicle(vin, {
        stock: null,
        status: 'On The Lot',
      }),
    );
    const inventory = collectInventory({ db, config, now: NOW });
    const [row] = inventory.new;
    assert.equal(row.status, 'In Transit');
  } finally {
    db.close();
    cleanDir(dir);
  }
});

test('classifyCondition classifies explicit loaner/demo sources directly as loaner', () => {
  assert.equal(
    classifyCondition({ condition: 'New', sources: ['bergeron-loaners'] }, { newSourceIds: [] }),
    'loaner',
  );
  assert.equal(
    classifyCondition({ condition: 'Courtesy Demo', sources: ['all'] }, { newSourceIds: ['new'] }),
    'loaner',
  );
  assert.equal(
    classifyCondition({ condition: 'New', sources: ['new'] }, { newSourceIds: ['new'] }),
    'new',
  );
});

test('computeTrimmedMedianDiscount trims >3pp outliers iteratively and subtracts allowance', () => {
  const rows = [
    { group: 'new', vin: 'V1', msrp: 50000, price: 47500, discount: 2500 },
    { group: 'new', vin: 'V2', msrp: 50000, price: 47000, discount: 3000 },
    { group: 'new', vin: 'V3', msrp: 50000, price: 46500, discount: 3500 },
    { group: 'new', vin: 'V4', msrp: 50000, price: 41000, discount: 9000 },
    { group: 'loaner', vin: 'V5', msrp: 50000, price: 40000, discount: 10000 },
  ];
  const res = computeTrimmedMedianDiscount(rows, { allowance: 1500 });
  assert.equal(res.n, 3);
  assert.equal(res.medianPct, 3);
  assert.equal(res.outliers.length, 1);
  assert.equal(res.outliers[0].vin, 'V4');
});

test('computeTrimmedMedianDiscount computes negative discounts to 2 decimals without clamping to 0', () => {
  // Price above MSRP (no clamping, no null)
  const gilesXc60 = [
    { group: 'new', vin: 'G1', msrp: 58610, price: 59069, discount: null },
  ];
  const gilesRes = computeTrimmedMedianDiscount(gilesXc60, { allowance: 0 });
  assert.equal(gilesRes.n, 1);
  assert.equal(gilesRes.medianPct, -0.78);

  // Price slightly below MSRP, but negative after $1,500 allowance
  const compXc90 = [
    { group: 'new', vin: 'C1', msrp: 72000, price: 70960, discount: 1040 },
  ];
  const compRes = computeTrimmedMedianDiscount(compXc90, { allowance: 1500 });
  assert.equal(compRes.n, 1);
  assert.equal(compRes.medianPct, -0.64);

  // Uses (msrp - price) rather than explicit savings/discount when fees are in price
  const gilesXc40 = [
    { group: 'new', vin: 'X1', msrp: 46760, price: 45719, discount: 1500 },
    { group: 'new', vin: 'X2', msrp: 50710, price: 49669, discount: 1500 },
    { group: 'new', vin: 'X3', msrp: 54310, price: 53269, discount: 1500 },
  ];
  const xc40Res = computeTrimmedMedianDiscount(gilesXc40, { allowance: 0 });
  assert.equal(xc40Res.n, 3);
  assert.equal(xc40Res.medianPct, 2.05);

  // Outlier pct rounded to 2 decimals net of allowance (TT14697 = 13.29% vs 15.30% raw)
  const brXc90 = [
    { group: 'new', vin: 'BR2', stock: 'TT14696', msrp: 67000, price: 61373 },
    { group: 'new', vin: 'BR3', stock: 'TT14697', msrp: 74645, price: 63228 },
  ];
  const brRes = computeTrimmedMedianDiscount(brXc90, { allowance: 1500 });
  assert.equal(brRes.n, 1);
  assert.equal(brRes.outliers.length, 1);
  assert.equal(brRes.outliers[0].stock, 'TT14697');
  assert.equal(brRes.outliers[0].pct, 13.29);
});

test('computeTrimmedMedianPrice and computePriceComparisonRows use raw advertised prices, exact model strings, and 3pt outlier trimming', () => {
  const gilesNew = [
    { group: 'new', year: 2026, model: 'XC40', vin: 'G1', msrp: 52000, price: 49669 },
    { group: 'new', year: 2026, model: 'XC40', vin: 'G2', msrp: 52000, price: 49669 },
    { group: 'new', year: 2026, model: 'XC40', vin: 'G3', msrp: 52000, price: 49669 },
    { group: 'new', year: 2026, model: 'XC90 plug-in hybrid', vin: 'GPHEV', msrp: 92000, price: 89319 },
    { group: 'loaner', year: 2026, model: 'XC40', vin: 'GL', msrp: 52000, price: 42000 },
  ];
  const bergeronNew = [
    { group: 'new', year: 2026, model: 'XC40', vin: 'B1', msrp: 50000, price: 47669 },
    { group: 'new', year: 2026, model: 'XC90', vin: 'B2', msrp: 75000, price: 70754 },
  ];
  const batonRougeNew = [
    { group: 'new', year: 2026, model: 'XC40', vin: 'BR1', msrp: 50710, price: 43688 },
    // 2026 XC90: one normal unit (8.40% off) and one outlier (15.30% off -> >3pt above median 11.85%)
    { group: 'new', year: 2026, model: 'XC90', vin: 'BR2', stock: 'TT14696', msrp: 67000, price: 61373 },
    { group: 'new', year: 2026, model: 'XC90', vin: 'BR3', stock: 'TT14697', msrp: 74645, price: 63228 },
  ];

  const brXc90 = computeTrimmedMedianPrice(batonRougeNew.filter((r) => r.model === 'XC90'));
  assert.equal(brXc90.n, 1);
  assert.equal(brXc90.medianPrice, 61373);
  assert.equal(brXc90.outliers.length, 1);
  assert.equal(brXc90.outliers[0].stock, 'TT14697');

  const rows = computePriceComparisonRows({
    giles: { new: gilesNew },
    bergeron: { new: bergeronNew },
    'baton-rouge': { new: batonRougeNew },
  });
  assert.equal(rows.length, 2);

  const xc40 = rows.find((r) => r.label === 'XC40 2026');
  assert.equal(xc40.giles.medianPrice, 49669);
  assert.equal(xc40.bergeron.medianPrice, 47669);
  assert.equal(xc40.batonRouge.medianPrice, 43688);
  assert.equal(xc40.bergeronVsGilesPct, -4.03);
  assert.equal(xc40.batonRougeVsGilesPct, -12.04);
  assert.equal(xc40.cheapestStore, 'baton-rouge');

  // XC90 2026 has no Giles units (XC90 plug-in hybrid is NOT merged into XC90)
  const xc90 = rows.find((r) => r.label === 'XC90 2026');
  assert.equal(xc90.giles.medianPrice, null);
  assert.equal(xc90.bergeron.medianPrice, 70754);
  assert.equal(xc90.batonRouge.medianPrice, 61373);
  assert.equal(xc90.bergeronVsGilesPct, null);
  assert.equal(xc90.batonRougeVsGilesPct, null);
  assert.equal(xc90.cheapestStore, 'baton-rouge');
});
