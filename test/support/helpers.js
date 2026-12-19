import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.js';
import { WatcherDb } from '../../src/db.js';

export const BASE = 'https://www.gilesvolvocars.com';

export function tempDir(prefix = 'giles-watcher-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function testConfig(dir, overrides = {}) {
  const config = loadConfig({
    cwd: process.cwd(),
    env: {
      ...process.env,
      CONTACT_EMAIL: 'tests@example.org',
      DB_PATH: path.join(dir, 'watcher.sqlite'),
      RAW_DIR: path.join(dir, 'raw'),
      RUN_ON_START: 'false',
      SWEEP_INTERVAL_MINUTES: '20',
    },
  });
  config.crawl.sources = [
    {
      id: 'all',
      label: 'All inventory',
      startUrl: `${BASE}/all-inventory/index.htm`,
    },
  ];
  Object.assign(config.crawl, overrides.crawl || {});
  Object.assign(config.changes, overrides.changes || {});
  if (
    config.crawl.pagination &&
    overrides.crawl?.pagination?.pageRetryDelayMs === undefined
  ) {
    config.crawl.pagination.pageRetryDelayMs = 0;
  }
  return config;
}

export function makeVehicle(index, overrides = {}) {
  const vin = `YV4M22RJ6V1598${String(100 + index).slice(-3)}`;
  const stock = `557${String(index).padStart(2, '0')}`;
  const price = 50000 + index * 1000;
  return {
    vin,
    stockNumber: stock,
    year: 2027,
    make: 'Volvo',
    model: 'XC60',
    trim: 'B5 Core',
    title: ['2027 Volvo', 'XC60 B5 Core AWD'],
    bodyStyle: 'SUV',
    condition: 'New',
    status: 'live',
    statusInt: 1,
    attributes: [
      { name: 'normalDriveLine', label: 'Drive Line', value: 'AWD' },
      { name: 'exteriorColor', label: 'Exterior Color', value: 'Crystal White' },
      { name: 'interiorColor', label: 'Interior Color', value: 'Charcoal Nordico' },
      { name: 'stockNumber', label: 'Stock Number', value: stock },
    ],
    trackingAttributes: [
      { name: 'driveLine', value: 'AWD' },
      { name: 'exteriorColor', value: 'Crystal White' },
      { name: 'interiorColor', value: 'Charcoal Nordico' },
    ],
    pricing: {
      retailPrice: `$${price.toLocaleString('en-US')}`,
      dprice: [
        { label: 'MSRP', type: 'MIDDLE', typeClass: 'msrp', value: `$${price.toLocaleString('en-US')}` },
        {
          label: 'Doc & Processing Fees',
          type: 'MIDDLE',
          typeClass: 'totalFees',
          value: '$459',
        },
        {
          label: 'Internet Price',
          type: 'TOTAL',
          typeClass: 'priceAfterFees',
          value: `$${(price + 459).toLocaleString('en-US')}`,
          isFinalPrice: true,
        },
      ],
    },
    trackingPricing: {
      internetPrice: String(price),
      msrp: `$${price.toLocaleString('en-US')}`,
      askingPrice: String(price),
    },
    images: [{ uri: 'https://images.dealer.com/ddc/vehicles/test.jpg' }],
    link: `/new/Volvo/${vin}.htm`,
    ...overrides,
  };
}

export function embeddedPage(vehicles, options = {}) {
  const {
    totalCount = vehicles.length,
    pageSize = vehicles.length || 24,
    pageStart = 0,
    nextUrl = null,
    withDomCards = false,
  } = options;

  const data = {
    WIS: {
      pageInfo: { totalCount, pageSize, pageStart },
      inventory: vehicles,
    },
  };

  const cards = withDomCards
    ? vehicles
        .map((vehicle) => {
          const stock =
            vehicle.stockNumber ??
            vehicle.attributes?.find((attr) => attr.name === 'stockNumber')?.value ??
            '';
          return `
    <li class="vehicle-card" data-vin="${vehicle.vin}"${stock ? ` data-stock="${stock}"` : ''}>
      <h3 class="vehicle-card-title">${vehicle.title.join(' ')}</h3>
      <span class="vehicle-card-price">${vehicle.pricing.dprice.at(-1).value}</span>
      <span class="mileage">${vehicle.mileage || ''}</span>
      <span class="vehicle-status">${vehicle.status === 'in_transit' ? 'In Transit' : 'On The Lot'}</span>
      <a href="${vehicle.link}">Details</a>
    </li>`;
        })
        .join('\n')
    : '<div class="vehicle-card"><span class="skeleton">Loading</span></div>';

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
${nextUrl ? `<link rel="next" href="${nextUrl}">` : ''}
</head><body>
<script type="text/javascript">
window.DDC = window.DDC || {};
DDC.WS = DDC.WS || {};
DDC.WS.state = DDC.WS.state || {};
DDC.WS.state['ws-inv-data'] = DDC.WS.state['ws-inv-data'] || {};
DDC.WS.state['ws-inv-data']['inventory-data-bus2'] = ${JSON.stringify(data)};
</script>
<div class="srp-wrapper-listing">${cards}</div>
</body></html>`;
}

export function jsonLdPage(vehicles) {
  const items = vehicles.map((vehicle) => {
    const price = vehicle.pricing.dprice.at(-1).value.replace(/[^0-9]/g, '');
    return {
      '@type': ['Product', 'Car'],
      name: `New ${vehicle.year} ${vehicle.make} ${vehicle.model} ${vehicle.trim}`,
      url: `${BASE}${vehicle.link}`,
      offers: {
        '@type': 'Offer',
        priceCurrency: 'USD',
        price,
        availability:
          vehicle.status === 'in_transit'
            ? 'https://schema.org/PreOrder'
            : 'https://schema.org/InStock',
        url: `${BASE}${vehicle.link}`,
      },
      vehicleIdentificationNumber: vehicle.vin,
      vehicleModelDate: vehicle.year,
      brand: { '@type': 'Brand', name: vehicle.make },
      model: vehicle.model,
      bodyType: vehicle.bodyStyle,
      color: 'Crystal White',
      vehicleInteriorColor: 'Charcoal Nordico',
      driveWheelConfiguration: 'https://schema.org/AllWheelDriveConfiguration',
      mileageFromOdometer: vehicle.mileage ? { value: 12340, unitCode: 'SMI' } : undefined,
      itemCondition: 'https://schema.org/NewCondition',
      sku: vehicle.stockNumber,
    };
  });

  const doc = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'Inventory',
    about: { '@type': 'WebPage', offers: { itemOffered: items } },
  };

  return `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="application/ld+json">${JSON.stringify(doc)}</script>
</body></html>`;
}

export function domPage(vehicles) {
  const cards = vehicles
    .map(
      (vehicle) => `
  <li class="vehicle-card">
    <span class="vin">VIN ${vehicle.vin}</span>
    <h3 class="vehicle-card-title">${vehicle.title.join(' ')}</h3>
    <span class="vehicle-card-price">${vehicle.pricing.dprice.at(-1).value}</span>
    <span class="mileage">${
      vehicle.mileage ? `${Number(vehicle.mileage).toLocaleString('en-US')} mi` : '14,250 mi'
    }</span>
    <span class="vehicle-status">${vehicle.status === 'in_transit' ? 'In Transit' : 'On The Lot'}</span>
    <a href="${vehicle.link}">View details</a>
  </li>`,
    )
    .join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"></head><body><ul>${cards}</ul></body></html>`;
}

export class FakeClient {
  constructor(pages = {}) {
    this.pages = pages;
    this.requests = [];
    this.userAgent = 'GilesInventoryWatcher/1.0 (tests@example.org)';
    this.robots = { status: 'ok', url: `${BASE}/robots.txt`, fetchedAt: Date.now() };
    this.lastRequest = null;
    this.cooldownUntil = 0;
  }

  async get(url, { purpose = 'test' } = {}) {
    const page = this.pages[url];
    if (!page) {
      const error = new Error(`No fake page registered for ${url}`);
      error.name = 'HttpError';
      throw error;
    }
    if (page && page.error) {
      const error = new Error(page.error);
      error.name = page.name || 'HttpError';
      throw error;
    }
    const entry = typeof page === 'string' ? { body: page } : page;
    this.requests.push({ url, purpose });
    this.lastRequest = { url, status: 200, at: new Date().toISOString() };
    return {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: entry.body,
      url,
      fetchedAt: new Date().toISOString(),
      contentType: 'text/html',
    };
  }
}

export function openTestDb(config) {
  return new WatcherDb({ config, logger: { info() {}, warn() {}, error() {}, debug() {} } });
}

export function testLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

export function cleanDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
