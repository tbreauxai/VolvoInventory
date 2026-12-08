import { classifyCondition } from './inventory.js';
import { formatMiles, formatMoney } from './util.js';

export const EVENT_TYPES = [
  'NEW_LISTING',
  'STATUS_CHANGED',
  'PRICE_CHANGED',
  'DISCOUNT_CHANGED',
  'MSRP_CHANGED',
  'REMOVED_OR_SOLD',
  'MILEAGE_CHANGED',
  'SCRAPE_FAILED',
  'BASELINE_RESET',
];

const PRIORITY = {
  STATUS_CHANGED_ARRIVAL: 100,
  BASELINE_RESET: 95,
  SCRAPE_FAILED: 90,
  NEW_LISTING: 80,
  PRICE_CHANGED_DROP: 70,
  DISCOUNT_CHANGED: 65,
  MSRP_CHANGED: 55,
  PRICE_CHANGED_RISE: 50,
  REMOVED_OR_SOLD: 40,
  MILEAGE_CHANGED: 20,
};

function effectiveDiscount(record = {}) {
  if (typeof record.savings === 'number' && Number.isFinite(record.savings)) return record.savings;
  if (
    typeof record.msrp === 'number' &&
    Number.isFinite(record.msrp) &&
    typeof record.price === 'number' &&
    Number.isFinite(record.price) &&
    record.msrp >= record.price
  ) {
    return record.msrp - record.price;
  }
  return null;
}

function effectiveStatus(record) {
  if (!record?.stock) return 'In Transit';
  return record.status ?? null;
}

function normalizedStock(record) {
  if (!record?.stock) return null;
  const s = String(record.stock).trim();
  return s || null;
}

function basePayload(record) {
  return {
    vin: record.vin,
    title: record.title,
    url: record.detailUrl,
    stock: record.stock,
    condition: record.condition,
    bodyStyle: record.bodyStyle,
    driveline: record.driveline,
    exteriorColor: record.exteriorColor,
    interiorColor: record.interiorColor,
    price: record.price ?? null,
    priceText: record.priceText,
    msrp: record.msrp ?? null,
    msrpText: record.msrpText,
    savings: record.savings ?? null,
    discount: effectiveDiscount(record),
    fees: record.fees ?? null,
    offers: record.offers ?? null,
    conditionalOffers: record.conditionalOffers ?? null,
    status: effectiveStatus(record),
    mileage: record.mileage,
    sources: record.sources || [],
  };
}

function newListingEvent(record, { returning = false } = {}) {
  return {
    vin: record.vin,
    type: 'NEW_LISTING',
    priority: PRIORITY.NEW_LISTING,
    message: `${returning ? 'Listing returned' : 'New listing'}: ${record.title}${
      record.priceText ? ` — ${record.priceText}` : ''
    }`,
    url: record.detailUrl,
    payload: {
      ...basePayload(record),
      price: record.price,
      returning,
    },
  };
}

export function baselineResetEvent({ previousCount, newCount, retiredCount, threshold }) {
  return {
    vin: 'BASELINE',
    type: 'BASELINE_RESET',
    priority: PRIORITY.BASELINE_RESET,
    message: `Baseline reset: accepted ${newCount} vehicles (previous ${
      previousCount ?? 'none'
    }); ${retiredCount} prior listing${retiredCount === 1 ? '' : 's'} retired without sold alerts`,
    url: null,
    payload: { previousCount, newCount, retiredCount, threshold },
  };
}

export function scrapeFailedEvent({ message, previousCount, vehiclesSeen, reason, retryMinutes }) {
  return {
    vin: 'SCRAPE',
    type: 'SCRAPE_FAILED',
    priority: PRIORITY.SCRAPE_FAILED,
    message,
    url: null,
    payload: {
      reason,
      previousCount,
      vehiclesSeen,
      retryMinutes: retryMinutes ?? null,
    },
  };
}

export function computeChanges({
  current,
  previous,
  config,
  now,
  baseline = false,
  allowRemovals = true,
  newSourceIds = null,
}) {
  const events = [];
  const sightings = [];
  const missingUpdates = [];
  const removals = [];
  const previousByVin = new Map(previous.map((vehicle) => [vehicle.vin, vehicle]));
  const minPrice = Number(config.changes.minPriceChange) || 0;
  const minMileage = Number(config.changes.minMileageChange) || 0;
  const resolvedNewSourceIds = Array.isArray(newSourceIds)
    ? newSourceIds
    : Array.isArray(config?.crawl?.sources)
      ? config.crawl.sources.filter((s) => s.subsetOf).map((s) => s.id)
      : ['new'];

  for (const record of current.values()) {
    sightings.push(record);
    const prior = previousByVin.get(record.vin);

    if (!prior) {
      if (!baseline) events.push(newListingEvent(record));
      continue;
    }
    if (baseline) continue;

    if (prior.removedAt) {
      events.push(newListingEvent(record, { returning: true }));
      continue;
    }

    const oldRecord = prior.record || {};

    if (
      typeof oldRecord.price === 'number' &&
      typeof record.price === 'number' &&
      Math.abs(record.price - oldRecord.price) >= minPrice
    ) {
      const delta = record.price - oldRecord.price;
      const direction = delta < 0 ? 'drop' : 'increase';
      events.push({
        vin: record.vin,
        type: 'PRICE_CHANGED',
        priority: delta < 0 ? PRIORITY.PRICE_CHANGED_DROP : PRIORITY.PRICE_CHANGED_RISE,
        message: `Price ${direction} ${formatMoney(Math.abs(delta))}: ${formatMoney(
          oldRecord.price,
        )} → ${formatMoney(record.price)} — ${record.title}`,
        url: record.detailUrl || oldRecord.detailUrl,
        payload: {
          ...basePayload(record),
          price: { old: oldRecord.price, new: record.price, delta, direction },
        },
      });
    }

    const oldDiscount = effectiveDiscount(oldRecord);
    const newDiscount = effectiveDiscount(record);
    if (
      oldDiscount != null &&
      newDiscount != null &&
      Math.abs(newDiscount - oldDiscount) >= minPrice
    ) {
      const delta = newDiscount - oldDiscount;
      const direction = delta > 0 ? 'increase' : 'decrease';
      events.push({
        vin: record.vin,
        type: 'DISCOUNT_CHANGED',
        priority: PRIORITY.DISCOUNT_CHANGED,
        message: `Discount ${direction} ${formatMoney(Math.abs(delta))}: ${formatMoney(
          oldDiscount,
        )} → ${formatMoney(newDiscount)} — ${record.title}`,
        url: record.detailUrl || oldRecord.detailUrl,
        payload: {
          ...basePayload(record),
          discountChange: { old: oldDiscount, new: newDiscount, delta, direction },
        },
      });
    }

    if (
      typeof oldRecord.msrp === 'number' &&
      typeof record.msrp === 'number' &&
      Math.abs(record.msrp - oldRecord.msrp) >= minPrice
    ) {
      const delta = record.msrp - oldRecord.msrp;
      const direction = delta < 0 ? 'drop' : 'increase';
      events.push({
        vin: record.vin,
        type: 'MSRP_CHANGED',
        priority: PRIORITY.MSRP_CHANGED,
        message: `MSRP ${direction} ${formatMoney(Math.abs(delta))}: ${formatMoney(
          oldRecord.msrp,
        )} → ${formatMoney(record.msrp)} — ${record.title}`,
        url: record.detailUrl || oldRecord.detailUrl,
        payload: {
          ...basePayload(record),
          msrpChange: { old: oldRecord.msrp, new: record.msrp, delta, direction },
        },
      });
    }

    const oldStock = normalizedStock(oldRecord);
    const newStock = normalizedStock(record);
    const oldStatus = effectiveStatus(oldRecord);
    const newStatus = effectiveStatus(record);
    const oldGroup = classifyCondition(oldRecord, { newSourceIds: resolvedNewSourceIds });
    const newGroup = classifyCondition(record, { newSourceIds: resolvedNewSourceIds });
    const statusChanged = Boolean(oldStatus !== newStatus && (oldStatus != null || newStatus != null));
    const stockChanged = oldStock !== newStock;
    const groupChanged = oldGroup !== newGroup;
    if (statusChanged || stockChanged || groupChanged) {
      const arrivedOnLot = newStatus === 'On The Lot' && oldStatus !== 'On The Lot';
      const fromStatus = oldStatus || (oldStock ? `Stock #${oldStock}` : 'Unknown');
      const toStatus = newStatus || (newStock ? `Stock #${newStock}` : 'Unknown');
      const details = [];
      if (stockChanged) details.push(`Stock ${oldStock || 'none'} → ${newStock || 'none'}`);
      if (groupChanged) details.push(`Group ${oldGroup} → ${newGroup}`);
      const suffix = details.length ? ` (${details.join(', ')})` : '';
      const message = statusChanged
        ? `Status ${fromStatus} → ${toStatus}${arrivedOnLot ? ' (arrived)' : ''}${suffix} — ${record.title}`
        : groupChanged
          ? `Group ${oldGroup} → ${newGroup}${stockChanged ? ` (Stock ${oldStock || 'none'} → ${newStock || 'none'})` : ''} — ${record.title}`
          : `Stock # ${oldStock || 'none'} → ${newStock || 'none'} — ${record.title}`;
      const oldSources = Array.isArray(oldRecord.sources) ? oldRecord.sources : [];
      const newSources = Array.isArray(record.sources) ? record.sources : [];
      events.push({
        vin: record.vin,
        type: 'STATUS_CHANGED',
        priority: arrivedOnLot ? PRIORITY.STATUS_CHANGED_ARRIVAL : 60,
        message,
        url: record.detailUrl || oldRecord.detailUrl,
        payload: {
          ...basePayload(record),
          capturedAt: now || null,
          status: { old: oldStatus, new: newStatus, arrivedOnLot },
          stockChange: { old: oldStock || '', new: newStock || '' },
          groupChange: { old: oldGroup, new: newGroup },
          ...(oldRecord.condition !== record.condition
            ? { conditionChange: { old: oldRecord.condition ?? null, new: record.condition ?? null } }
            : {}),
          ...(JSON.stringify(oldSources) !== JSON.stringify(newSources)
            ? { sourcesChange: { old: oldSources, new: newSources } }
            : {}),
        },
      });
    }

    if (
      typeof oldRecord.mileage === 'number' &&
      typeof record.mileage === 'number' &&
      Math.abs(record.mileage - oldRecord.mileage) >= minMileage
    ) {
      events.push({
        vin: record.vin,
        type: 'MILEAGE_CHANGED',
        priority: PRIORITY.MILEAGE_CHANGED,
        message: `Mileage ${formatMiles(oldRecord.mileage)} → ${formatMiles(record.mileage)} — ${record.title}`,
        url: record.detailUrl || oldRecord.detailUrl,
        payload: {
          ...basePayload(record),
          mileage: { old: oldRecord.mileage, new: record.mileage },
        },
      });
    }
  }

  if (!baseline && allowRemovals) {
    const requiredMisses = Number(config.changes.removalMissedPolls) || 1;
    for (const prior of previous) {
      if (current.has(prior.vin) || prior.removedAt) continue;
      const missingPolls = (prior.missingPolls || 0) + 1;
      if (missingPolls >= requiredMisses) {
        removals.push({ vin: prior.vin, missingPolls });
        const record = prior.record || {};
        events.push({
          vin: prior.vin,
          type: 'REMOVED_OR_SOLD',
          priority: PRIORITY.REMOVED_OR_SOLD,
          message: `Removed or sold after ${missingPolls} clean ${missingPolls === 1 ? 'poll' : 'polls'}: ${record.title || prior.vin}`,
          url: record.detailUrl || null,
          payload: {
            ...basePayload(record),
            missingPolls,
            lastSeenAt: prior.lastSeenAt,
          },
        });
      } else {
        missingUpdates.push({ vin: prior.vin, missingPolls });
      }
    }
  }

  return {
    events,
    sightings,
    missingUpdates,
    removals,
    baseline,
    removalDetection: {
      allowed: Boolean(allowRemovals),
      reason: allowRemovals ? null : 'pagination totals not verified',
    },
    stats: {
      current: current.size,
      previous: previous.length,
      newListings: events.filter((event) => event.type === 'NEW_LISTING').length,
      removals: removals.length,
      priceChanges: events.filter((event) => event.type === 'PRICE_CHANGED').length,
      statusChanges: events.filter((event) => event.type === 'STATUS_CHANGED').length,
      mileageChanges: events.filter((event) => event.type === 'MILEAGE_CHANGED').length,
    },
  };
}
