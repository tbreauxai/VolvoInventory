import assert from 'node:assert/strict';
import test from 'node:test';
import { extractPage, extractPageEmbeddedFast, extractPageSrpFast } from '../src/extract.js';
import { classifyCondition } from '../src/inventory.js';
import {
  BASE,
  domPage,
  embeddedPage,
  jsonLdPage,
  makeVehicle,
  testConfig,
} from './support/helpers.js';

const config = testConfig(process.cwd());
const pageUrl = `${BASE}/all-inventory/index.htm`;

test('embedded inventory JSON wins and maps every requested field', () => {
  const vehicles = [
    makeVehicle(1, {
      status: 'in_transit',
      statusInt: 7,
      mileage: 12,
    }),
    makeVehicle(2),
  ];
  const html = embeddedPage(vehicles, { totalCount: 48, pageSize: 24, nextUrl: `${pageUrl}?start=24` });
  const result = extractPage(html, pageUrl, config);

  assert.equal(result.primaryLayer, 'embedded');
  assert.equal(result.vehicles.length, 2);
  assert.deepEqual(result.pageInfo, { totalCount: 48, pageStart: 0, pageSize: 24 });
  assert.deepEqual(result.nextUrls, [`${pageUrl}?start=24`]);

  const first = result.vehicles.find((vehicle) => vehicle.vin === vehicles[0].vin);
  assert.equal(first.title, '2027 Volvo XC60 B5 Core AWD');
  assert.equal(first.stock, '55701');
  assert.equal(first.year, 2027);
  assert.equal(first.make, 'Volvo');
  assert.equal(first.model, 'XC60');
  assert.equal(first.trim, 'B5 Core');
  assert.equal(first.bodyStyle, 'SUV');
  assert.equal(first.driveline, 'AWD');
  assert.equal(first.exteriorColor, 'Crystal White');
  assert.equal(first.interiorColor, 'Charcoal Nordico');
  assert.equal(first.mileage, 12);
  assert.equal(first.msrp, 51000);
  assert.equal(first.price, 51459);
  assert.equal(first.priceText, '$51,459');
  assert.equal(first.status, 'In Transit');
  assert.equal(first.condition, 'New');
  assert.equal(first.detailUrl, `${BASE}${vehicles[0].link}`);
  assert.equal(first.extraction.primary, 'embedded');
});

test('JSON-LD is used when no embedded blob exists, including PreOrder → In Transit', () => {
  const vehicles = [makeVehicle(3, { status: 'in_transit' }), makeVehicle(4)];
  const result = extractPage(jsonLdPage(vehicles), pageUrl, config);

  assert.equal(result.primaryLayer, 'jsonld');
  assert.equal(result.vehicles.length, 2);
  const transit = result.vehicles.find((vehicle) => vehicle.vin === vehicles[0].vin);
  assert.equal(transit.status, 'In Transit');
  assert.equal(transit.driveline, 'AWD');
  assert.equal(transit.trim, 'B5 Core');
  assert.equal(transit.price, 53459);
});

test('data attributes are used before visible DOM text', () => {
  const vehicles = [makeVehicle(5), makeVehicle(6)];
  const result = extractPage(embeddedPage(vehicles, { withDomCards: true }).replace(/<script[\s\S]*?<\/script>/, ''), pageUrl, config);

  assert.equal(result.primaryLayer, 'dataAttributes');
  assert.equal(result.vehicles.length, 2);
  assert.equal(result.vehicles[0].status, 'On The Lot');
  assert.equal(result.vehicles[0].price, 55459);
});

test('missing or empty stock forces In Transit status', () => {
  const vehicles = [makeVehicle(15, { stockNumber: '', attributes: [], status: 'live' })];
  const result = extractPage(embeddedPage(vehicles), pageUrl, config);
  assert.equal(result.vehicles.length, 1);
  assert.equal(result.vehicles[0].status, 'In Transit');
});

test('visible DOM text is the final fallback', () => {
  const vehicles = [makeVehicle(7, { status: 'in_transit', mileage: 14250 })];
  const result = extractPage(domPage(vehicles), pageUrl, config);

  assert.equal(result.primaryLayer, 'dom');
  assert.equal(result.vehicles.length, 1);
  const vehicle = result.vehicles[0];
  assert.equal(vehicle.vin, vehicles[0].vin);
  assert.equal(vehicle.status, 'In Transit');
  assert.equal(vehicle.price, 57459);
  assert.equal(vehicle.mileage, 14250);
  assert.equal(vehicle.make, 'Volvo');
  assert.equal(vehicle.model, 'XC60');
});

test('pagination ignores the current page and earlier start offsets', () => {
  const vehicles = [makeVehicle(8)];
  const html = embeddedPage(vehicles, { totalCount: 48, pageSize: 24 }).replace(
    '</head>',
    '</head><body><a href="?start=0">1</a><a href="?start=24">2</a><a href="?start=48">3</a></body>',
  );
  const result = extractPage(html, pageUrl, config);
  assert.deepEqual(result.nextUrls, [`${pageUrl}?start=24`, `${pageUrl}?start=48`]);
});

test('skeleton cards without a VIN are ignored, not counted as broken rows', () => {
  const result = extractPage(
    '<!doctype html><ul><li class="vehicle-card"><span class="skeleton"></span></li></ul>',
    pageUrl,
    config,
  );
  assert.equal(result.vehicles.length, 0);
  assert.equal(result.layers.dom.invalidVin, 0);
  assert.equal(result.layers.dom.missingVin, 1);
});

test('extractPriceFields captures Giles savings, doc fees, SICI offers, and SICCI conditional offers', () => {
  const vehicle = makeVehicle(9);
  vehicle.pricing = {
    retailPrice: '$46,760',
    dprice: [
      { label: 'MSRP', type: 'MIDDLE', typeClass: 'msrp', value: '$46,760' },
      { label: 'Savings', type: '-', typeClass: 'AsubBRule', value: '$1,500', isDiscount: true },
      { label: 'Doc & Processing Fees', type: 'MIDDLE', typeClass: 'totalFees', value: '$459' },
      { label: 'Giles Price', type: 'TOTAL', typeClass: 'priceAfterFees', value: '$45,719', isFinalPrice: true },
      { label: 'Offers', type: 'SICI', typeClass: 'SICRule', value: '$1,500' },
      { label: 'Offers', type: 'SICI', typeClass: 'SICRule', value: '$2,000' },
      { label: 'Conditional Offers', type: 'SICCI', typeClass: 'SICCRule', value: '$2,000' },
      { label: 'Conditional Offers', type: 'SICCI', typeClass: 'SICCRule', value: '$1,000' },
    ],
  };
  const result = extractPage(embeddedPage([vehicle]), pageUrl, config);
  assert.equal(result.vehicles.length, 1);
  const [v] = result.vehicles;
  assert.equal(v.msrp, 46760);
  assert.equal(v.price, 45719);
  assert.equal(v.savings, 1500);
  assert.equal(v.fees, 459);
  assert.equal(v.offers, 3500);
  assert.equal(v.conditionalOffers, 3000);
});

test('extractPageSrpFast detects Demo/Loaner badges on Baton Rouge cards into Loaner condition', () => {
  const html = `
    <span class="vehicle_results_label">Results: 2 Vehicles</span>
    <div class="vehicle-card" data-itemid="card-YV4062RK9T1000001">
      <div class="vehiclebox-title-main">2026 Volvo XC90 Plus</div>
      <span class="vehicle-badge">Demo / Loaner</span>
      <a href="/viewdetails/new/YV4062RK9T1000001/2026-volvo-xc90">View</a>
      <span class="x-price-summary-value">$58,000</span>
    </div>
    <div class="vehicle-card" data-itemid="card-YV4062RK9T1000002">
      <div class="vehiclebox-title-main">2026 Volvo XC60 Core</div>
      <a href="/viewdetails/new/YV4062RK9T1000002/2026-volvo-xc60">View</a>
      <span class="x-price-summary-value">$49,000</span>
    </div>
  `;
  const result = extractPageSrpFast(
    html,
    'https://www.volvocarsbatonrouge.com/inventory/new/volvo/xc90',
    config,
  );
  assert.equal(result.vehicles.length, 2);
  assert.equal(result.vehicles[0].condition, 'Loaner');
  assert.equal(classifyCondition(result.vehicles[0], { newSourceIds: [] }), 'loaner');
  assert.equal(result.vehicles[1].condition, 'New');
  assert.equal(classifyCondition(result.vehicles[1], { newSourceIds: [] }), 'new');
});

test('extractPageEmbeddedFast detects Demo/Loaner badges from JSON fields or card DOM on Bergeron', () => {
  const retail = makeVehicle(1, { condition: 'New' });
  const jsonLoaner = { ...makeVehicle(2, { condition: 'New' }), badge: ['Courtesy Loaner'] };
  const domLoaner = makeVehicle(3, { condition: 'New' });

  const baseHtml = embeddedPage([retail, jsonLoaner, domLoaner]);
  const withDomCard = baseHtml.replace(
    '</body>',
    `<li class="vehicle-card" data-vin="${domLoaner.vin}"><span class="badge">Demo</span></li></body>`,
  );

  const result = extractPageEmbeddedFast(
    withDomCard,
    'https://www.bergeronvolvocars.com/new-inventory/index.htm',
    config,
  );
  assert.equal(result.vehicles.length, 3);
  const byVin = new Map(result.vehicles.map((v) => [v.vin, v]));
  assert.equal(byVin.get(retail.vin).condition, 'New');
  assert.equal(classifyCondition(byVin.get(retail.vin), { newSourceIds: [] }), 'new');
  assert.equal(byVin.get(jsonLoaner.vin).condition, 'Loaner');
  assert.equal(classifyCondition(byVin.get(jsonLoaner.vin), { newSourceIds: [] }), 'loaner');
  assert.equal(byVin.get(domLoaner.vin).condition, 'Loaner');
  assert.equal(classifyCondition(byVin.get(domLoaner.vin), { newSourceIds: [] }), 'loaner');
});
