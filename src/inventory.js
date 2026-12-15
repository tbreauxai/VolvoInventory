import { nowIso } from './util.js';

const NEW_CONDITION = /^new$/i;
const LOANER_HINT = /(loaner|demo|courtesy)/i;
const PRE_OWNED_CONDITION = /^(pre-?owned|certified|used|cpo)$/i;
const PRE_OWNED_TITLE = /^(pre-?owned|certified|used|cpo)\b/i;

export const GROUPS = ['new', 'loaner', 'pre-owned', 'unknown'];

function listedOnLoanerSource(record) {
  const sources = record.sources;
  if (Array.isArray(sources) && sources.some((source) => LOANER_HINT.test(String(source)))) {
    return true;
  }
  if (LOANER_HINT.test(String(record.condition || ''))) {
    return true;
  }
  return false;
}

// A new-condition vehicle is only "new" if it was listed on the narrower source
// (the new-inventory SRP, i.e. a source declared as `subsetOf` another). New-condition
// vehicles that appear only in all-inventory are most likely loaners: they are stock
// the dealer holds but does not publish as retail new inventory.
function listedOnNewSource(record, newSourceIds) {
  const sources = record.sources;
  if (!Array.isArray(sources) || sources.length === 0) return true;
  // No narrower source configured means we cannot tell a loaner from a retail car,
  // so keep the safe default of calling every new-condition vehicle new.
  if (!newSourceIds || newSourceIds.length === 0) return true;
  return sources.some((source) => newSourceIds.includes(source));
}

// The stored condition comes from the site's own labels, so it is the primary signal.
// A title prefix is the fallback when a layer only supplied the headline.
export function classifyCondition(record = {}, { newSourceIds = ['new'] } = {}) {
  if (listedOnLoanerSource(record)) return 'loaner';
  const condition = String(record.condition || '').trim();
  if (NEW_CONDITION.test(condition)) {
    return listedOnNewSource(record, newSourceIds) ? 'new' : 'loaner';
  }
  if (PRE_OWNED_CONDITION.test(condition)) return 'pre-owned';

  const title = String(record.title || '').trim();
  if (/^new\b/i.test(title)) {
    return listedOnNewSource(record, newSourceIds) ? 'new' : 'loaner';
  }
  if (PRE_OWNED_TITLE.test(title)) return 'pre-owned';
  return 'unknown';
}

function medianOf(sorted) {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeTrimmedMedianDiscount(rows, { allowance = 0 } = {}) {
  const items = [];
  for (const row of rows || []) {
    if (row.group && row.group !== 'new') continue;
    if (row.msrp == null || row.msrp <= 0 || row.price == null) continue;
    const rawDiscount = Number(row.msrp) - Number(row.price);
    const adjusted = rawDiscount - Number(allowance || 0);
    const pct = (adjusted / Number(row.msrp)) * 100;
    items.push({ row, pct });
  }

  if (!items.length) return { medianPct: null, n: 0, outliers: [] };

  let active = items.slice();
  const outliers = [];
  while (active.length > 0) {
    const sorted = active.map((x) => x.pct).sort((a, b) => a - b);
    const med = medianOf(sorted);
    const next = [];
    let dropped = false;
    for (const item of active) {
      if (item.pct > med + 3) {
        outliers.push({
          vin: item.row.vin,
          title: item.row.title,
          stock: item.row.stock,
          pct: Math.round(item.pct * 100) / 100,
        });
        dropped = true;
      } else {
        next.push(item);
      }
    }
    active = next;
    if (!dropped) break;
  }

  const finalSorted = active.map((x) => x.pct).sort((a, b) => a - b);
  const finalMed = medianOf(finalSorted);
  return {
    medianPct: finalMed != null ? Math.round(finalMed * 100) / 100 : null,
    n: active.length,
    outliers,
  };
}

export function computeTrimmedMedianPrice(rows) {
  const items = [];
  for (const row of rows || []) {
    if (row.group && row.group !== 'new') continue;
    if (row.msrp == null || row.msrp <= 0 || row.price == null) continue;
    const pct = ((row.msrp - row.price) / row.msrp) * 100;
    items.push({ row, pct, price: Number(row.price) });
  }
  if (!items.length) return { medianPrice: null, rawMedianPrice: null, n: 0, outliers: [] };

  let active = items.slice();
  const outliers = [];
  while (active.length > 0) {
    const sortedPct = active.map((x) => x.pct).sort((a, b) => a - b);
    const medPct = medianOf(sortedPct);
    const next = [];
    let dropped = false;
    for (const item of active) {
      if (item.pct > medPct + 3) {
        outliers.push({
          vin: item.row.vin,
          title: item.row.title,
          stock: item.row.stock,
          price: item.price,
          msrp: item.row.msrp,
          pct: Math.round(item.pct * 100) / 100,
        });
        dropped = true;
      } else {
        next.push(item);
      }
    }
    active = next;
    if (!dropped) break;
  }

  if (!active.length) return { medianPrice: null, rawMedianPrice: null, n: 0, outliers };
  const sortedPrice = active.map((x) => x.price).sort((a, b) => a - b);
  const rawMedianPrice = medianOf(sortedPrice);
  return {
    medianPrice: rawMedianPrice != null ? Math.round(rawMedianPrice) : null,
    rawMedianPrice,
    n: active.length,
    outliers,
  };
}

export function computePriceComparisonRows(
  storesById,
  { models = ['XC40', 'XC60', 'XC90'], years = [2026, 2027] } = {},
) {
  const rows = [];
  const storeIds = ['giles', 'bergeron', 'baton-rouge'];
  for (const model of models) {
    for (const year of years) {
      const stats = {};
      let anyUnits = false;
      for (const id of storeIds) {
        const pool = (storesById?.[id]?.new || []).filter(
          (r) => Number(r.year) === year && String(r.model || '').trim() === model,
        );
        stats[id] = computeTrimmedMedianPrice(pool);
        if (stats[id].n > 0) anyUnits = true;
      }
      if (!anyUnits) continue;

      const gilesMed = stats.giles.rawMedianPrice;
      const diffPct = (compMed) => {
        if (gilesMed == null || gilesMed <= 0 || compMed == null) return null;
        return Math.round(((compMed - gilesMed) / gilesMed) * 10000) / 100;
      };

      let cheapestStore = null;
      let cheapestPrice = Infinity;
      for (const id of storeIds) {
        const p = stats[id].rawMedianPrice;
        if (p != null && p < cheapestPrice) {
          cheapestPrice = p;
          cheapestStore = id;
        }
      }

      rows.push({
        model,
        year,
        label: `${model} ${year}`,
        giles: stats.giles,
        bergeron: stats.bergeron,
        batonRouge: stats['baton-rouge'],
        bergeronVsGilesPct: diffPct(stats.bergeron.rawMedianPrice),
        batonRougeVsGilesPct: diffPct(stats['baton-rouge'].rawMedianPrice),
        cheapestStore,
      });
    }
  }
  return rows;
}

function numberOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function stringOrNull(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text : null;
}

export function daysSince(iso, nowMs) {
  if (!iso) return null;
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, Math.floor((nowMs - timestamp) / 86_400_000));
}

export const PRICE_REVIEW_DAYS = 6;

// A pre-owned unit is due for a price review only when a recorded price change is 6+ days
// old. Days on the lot do not count: a unit with no price change on record has no
// adjustment date to review.
export function needsPriceReview(row, { minDays = PRICE_REVIEW_DAYS } = {}) {
  if (!row || row.group !== 'pre-owned') return false;
  const days = row.daysSincePriceChange;
  return Number.isFinite(days) && days >= minDays;
}

function changeIndex(db) {
  const byVin = new Map();
  for (const event of db.inventoryChangeEvents()) {
    if (!byVin.has(event.vin)) byVin.set(event.vin, []);
    byVin.get(event.vin).push(event);
  }
  return byVin;
}

export function inventoryRow(
  vehicle,
  { newSourceIds = ['new'], changes = [], firstPrice = null, nowMs = Date.now() } = {},
) {
  const record = vehicle.record || {};
  const priceChanges = changes
    .filter((event) => event.type === 'PRICE_CHANGED')
    .map((event) => ({
      at: event.createdAt,
      old: numberOrNull(event.payload?.price?.old),
      new: numberOrNull(event.payload?.price?.new),
      delta: numberOrNull(event.payload?.price?.delta),
    }));
  const discountChanges = changes
    .filter((event) => event.type === 'DISCOUNT_CHANGED')
    .map((event) => ({
      at: event.createdAt,
      old: numberOrNull(event.payload?.discountChange?.old),
      new: numberOrNull(event.payload?.discountChange?.new),
      delta: numberOrNull(event.payload?.discountChange?.delta),
    }));
  const msrpChanges = changes
    .filter((event) => event.type === 'MSRP_CHANGED')
    .map((event) => ({
      at: event.createdAt,
      old: numberOrNull(event.payload?.msrpChange?.old),
      new: numberOrNull(event.payload?.msrpChange?.new),
      delta: numberOrNull(event.payload?.msrpChange?.delta),
    }));
  const lastChange = changes.length ? changes[changes.length - 1] : null;
  const lastPriceChange = priceChanges.length ? priceChanges[priceChanges.length - 1] : null;
  const lastDiscountChange = discountChanges.length ? discountChanges[discountChanges.length - 1] : null;

  const group = classifyCondition(record, { newSourceIds });
  const daysSincePriceChange = daysSince(lastPriceChange?.at, nowMs);

  const price = numberOrNull(record.price);
  const msrp = numberOrNull(record.msrp);
  const savings = numberOrNull(record.savings);
  const fees = numberOrNull(record.fees);
  const offers = numberOrNull(record.offers);
  const conditionalOffers = numberOrNull(record.conditionalOffers);
  const discount =
    savings ?? (msrp != null && price != null && msrp >= price ? msrp - price : null);

  return {
    vin: vehicle.vin,
    group,
    condition: stringOrNull(record.condition),
    year: numberOrNull(record.year),
    make: stringOrNull(record.make),
    model: stringOrNull(record.model),
    trim: stringOrNull(record.trim),
    exteriorColor: stringOrNull(record.exteriorColor),
    interiorColor: stringOrNull(record.interiorColor),
    title: stringOrNull(record.title),
    stock: stringOrNull(record.stock),
    mileage: numberOrNull(record.mileage),
    price,
    priceText: stringOrNull(record.priceText),
    msrp,
    savings,
    discount,
    fees,
    offers,
    conditionalOffers,
    status: stringOrNull(record.stock) ? stringOrNull(record.status) : 'In Transit',
    detailUrl: stringOrNull(record.detailUrl),
    sources: Array.isArray(record.sources) ? record.sources : [],
    firstSeenAt: vehicle.firstSeenAt || null,
    lastSeenAt: vehicle.lastSeenAt || null,
    firstPrice: numberOrNull(firstPrice),
    priceChanges,
    priceChangeCount: priceChanges.length,
    lastPriceChangeAt: lastPriceChange?.at ?? null,
    daysSincePriceChange,
    needsPriceReview: needsPriceReview({ group, daysSincePriceChange }),
    lastPriceDelta: lastPriceChange?.delta ?? null,
    discountChanges,
    discountChangeCount: discountChanges.length,
    lastDiscountChangeAt: lastDiscountChange?.at ?? null,
    lastDiscountDelta: lastDiscountChange?.delta ?? null,
    msrpChanges,
    msrpChangeCount: msrpChanges.length,
    lastChangeAt: lastChange?.createdAt ?? null,
    lastChangeType: lastChange?.type ?? null,
    daysSinceChange: daysSince(lastChange?.createdAt, nowMs),
    daysOnLot: daysSince(vehicle.firstSeenAt, nowMs),
  };
}

function compareRows(a, b) {
  return (
    (b.year ?? 0) - (a.year ?? 0) ||
    String(a.make || '').localeCompare(String(b.make || '')) ||
    String(a.model || '').localeCompare(String(b.model || '')) ||
    a.vin.localeCompare(b.vin)
  );
}

// The whole current inventory (everything not retired). New-condition units are split by
// where they were listed: the new-inventory SRP, or all-inventory only (likely loaners).
export function collectInventory({ db, config = null, now = nowIso() }) {
  const childIds = (config?.crawl?.sources || [])
    .filter((source) => source.subsetOf)
    .map((source) => source.id);
  const newSourceIds = childIds.length ? childIds : null;
  const changes = changeIndex(db);
  const firstPrices = db.firstSnapshotPrices();
  const nowMs = Date.parse(now);

  const rows = db
    .getAllVehicles()
    .filter((vehicle) => !vehicle.removedAt)
    .map((vehicle) =>
      inventoryRow(vehicle, {
        newSourceIds,
        changes: changes.get(vehicle.vin) || [],
        firstPrice: firstPrices.get(vehicle.vin) ?? null,
        nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
      }),
    )
    .sort(compareRows);

  const newVehicles = rows.filter((row) => row.group === 'new');
  const loaners = rows.filter((row) => row.group === 'loaner');
  const preOwned = rows.filter((row) => row.group === 'pre-owned');
  const unknown = rows.filter((row) => row.group === 'unknown');

  return {
    generatedAt: nowIso(),
    counts: {
      total: rows.length,
      new: newVehicles.length,
      loaner: loaners.length,
      preOwned: preOwned.length,
      unknown: unknown.length,
    },
    new: newVehicles,
    loaner: loaners,
    preOwned,
    unknown,
  };
}

export const CSV_COLUMNS = [
  'group',
  'vin',
  'year',
  'make',
  'model',
  'trim',
  'exteriorColor',
  'interiorColor',
  'stock',
  'mileage',
  'price',
  'priceText',
  'msrp',
  'discount',
  'fees',
  'offers',
  'conditionalOffers',
  'firstPrice',
  'priceChangeCount',
  'lastPriceDelta',
  'lastPriceChangeAt',
  'daysSincePriceChange',
  'lastChangeAt',
  'daysSinceChange',
  'daysOnLot',
  'status',
  'condition',
  'firstSeenAt',
  'detailUrl',
];

function csvValue(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function inventoryCsv(inventory) {
  const lines = [CSV_COLUMNS.join(',')];
  const rows = [...inventory.new, ...inventory.loaner, ...inventory.preOwned, ...inventory.unknown];
  for (const row of rows) {
    lines.push(CSV_COLUMNS.map((column) => csvValue(row[column])).join(','));
  }
  return `${lines.join('\n')}\n`;
}
