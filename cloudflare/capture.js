// Browser-captured inventory for stores that refuse datacenter requests.
//
// Baton Rouge and Bergeron answer Cloudflare/Akamai-blocked IPs with 403/429, so their
// listing pages are saved from a real browser and posted here. The pages are Dealer.com
// sites, exactly like the home store, so the shared embedded-JSON extractor reads them.
//
// A capture only earns removal detection when the posted pages account for every vehicle the
// site advertises (`WIS.pageInfo.totalCount`). A single saved page is a partial snapshot: it
// refreshes sightings and prices, but nothing is ever marked sold from it.
import { siteConfig } from './generated-config.js';
import { computeChanges, scrapeFailedEvent } from '../src/diff.js';
import {
  extractPageEmbeddedFast,
  extractPageJsonLdFast,
  extractPageSrpFast,
} from '../src/extract.js';
import { dominantLayer, mergeRecord } from '../src/sweep.js';
import { localDayKey, nowIso } from '../src/util.js';
import { getSite } from './lib.js';
import { invalidateSiteReadModels } from './read-model.js';
import { buildWorkerConfig, loadPreviousVehicles, startD1Poll } from './sweep.js';

const D1_BATCH_SIZE = 80;

async function execBatch(db, statements) {
  if (!statements.length) return;
  for (let i = 0; i < statements.length; i += D1_BATCH_SIZE) {
    const chunk = statements.slice(i, i + D1_BATCH_SIZE);
    if (typeof db.batch === 'function') {
      await db.batch(chunk);
    } else {
      for (const stmt of chunk) await stmt.run();
    }
  }
}

// Always drop the store's cached answers, even when a later chunk of a partial write fails.
async function commitCapture(db, siteId, statements) {
  let batchError = null;
  try {
    await execBatch(db, statements);
  } catch (error) {
    batchError = error;
  }
  try {
    await invalidateSiteReadModels(db, siteId);
  } catch (error) {
    if (!batchError) throw error;
  }
  if (batchError) throw batchError;
}

// Accepts raw HTML (one saved page), a JSON array of pages, or {"pages":[...]}. Each page may
// be a bare HTML string or {url, html}; `url` only matters for resolving relative links.
export function parseCaptureBody(raw, { contentType = '', fallbackUrl = '' } = {}) {
  const text = String(raw ?? '');
  if (!text.trim()) return { pages: [], error: 'Empty capture body' };
  const looksJson = /application\/json/i.test(contentType) || /^\s*[[{]/.test(text);
  if (!looksJson) return { pages: [{ url: fallbackUrl, html: text }] };

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { pages: [], error: `Capture JSON is not valid: ${error.message}` };
  }

  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.pages) ? parsed.pages : null;
  if (!list) return { pages: [], error: 'Send raw HTML, an array of pages, or {"pages":[...]}' };

  const pages = [];
  for (const entry of list) {
    const html = typeof entry === 'string' ? entry : entry?.html;
    if (typeof html !== 'string' || !html.trim()) continue;
    pages.push({ url: (typeof entry === 'object' && entry?.url) || fallbackUrl, html });
  }
  if (!pages.length) return { pages: [], error: 'No page HTML found in the capture payload' };
  return { pages };
}

// A store may be captured as several pages: one per model on Baton Rouge, or a set of paginated
// Dealer.com pages that all advertise the same store total. "Results: N Vehicles" pages are
// distinct listings, so their counts add up; any other declared total is one store-wide number.
function normalizePageUrl(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('page');
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

export function combinePageTotals(pageReports) {
  const labelTotals = new Map();
  let storeWide = null;
  for (const page of pageReports || []) {
    const info = page.pageInfo;
    if (!info || info.totalCount == null || info.totalCountTrusted === false) continue;
    if (info.totalCountSource === 'results-label') {
      const key = normalizePageUrl(page.url);
      labelTotals.set(key, info.totalCount);
    } else storeWide = Math.max(storeWide ?? 0, info.totalCount);
  }
  const pageTotals = labelTotals.size
    ? [...labelTotals.values()].reduce((a, b) => a + b, 0)
    : null;
  return { storeWide, pageTotals };
}

export async function ingestCapture({
  db,
  siteId,
  pages,
  trigger = 'capture',
  now = nowIso(),
  requestedTotal = null,
} = {}) {
  const startedMs = Date.now();
  const config = buildWorkerConfig();
  const current = new Map();
  const pageReports = [];
  const errors = [];
  const seenPageUrls = new Set();
  let duplicatePages = 0;
  let duplicateVins = 0;
  let duplicateStocks = 0;
  let rawParsedCount = 0;
  // Dealer.com publishes a real store total (`WIS.pageInfo.totalCount`). A schema.org ItemList
  // only counts what that render happened to include: Baton Rouge serves 7 rows but advertises
  // 80 new cars, so its count can never authorize removals.
  let renderTotal = null;
  let pageSize = null;
  let invalidVin = 0;

  for (const page of pages || []) {
    const rawPageUrl = String(page.url || siteConfig.site.baseUrl).replace(/&amp;/gi, '&');
    let pageUrl = rawPageUrl;
    try {
      const u = new URL(rawPageUrl);
      const sorted = [...u.searchParams.entries()].sort((a, b) =>
        a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]),
      );
      u.search = '';
      for (const [k, v] of sorted) u.searchParams.append(k, v);
      u.hash = '';
      pageUrl = u.toString();
    } catch {
      pageUrl = rawPageUrl;
    }
    if (seenPageUrls.has(pageUrl)) {
      duplicatePages += 1;
      continue;
    }
    seenPageUrls.add(pageUrl);
    // Dealer.com stores ship the listing as an embedded payload (Bergeron); other platforms
    // publish schema.org Vehicle JSON-LD instead (Baton Rouge, on Team Velocity).
    const parsed =
      extractPageEmbeddedFast(page.html, pageUrl, config) ||
      extractPageSrpFast(page.html, pageUrl, config) ||
      extractPageJsonLdFast(page.html, pageUrl, config);
    if (!parsed) {
      errors.push({
        url: pageUrl,
        kind: 'NoInventoryData',
        message: 'No Dealer.com inventory JSON or schema.org Vehicle data found in the captured page',
      });
      continue;
    }
    if (parsed.pageInfo?.renderTotal != null) renderTotal = parsed.pageInfo.renderTotal;
    if (parsed.pageInfo?.totalCountTrusted === false && parsed.pageInfo?.totalCount != null) {
      renderTotal = parsed.pageInfo.totalCount;
    }
    if (parsed.pageInfo?.pageSize != null) pageSize = parsed.pageInfo.pageSize;
    invalidVin += parsed.invalidVin || 0;
    // Recorded even when empty: a model overview page carries the store total but no cars.
    pageReports.push({
      url: pageUrl,
      count: parsed.vehicles.length,
      layer: parsed.primaryLayer,
      pageInfo: parsed.pageInfo,
    });
    if (parsed.vehicles.length === 0) {
      errors.push({ url: pageUrl, kind: 'EmptyPage', message: 'Captured page contained no vehicles' });
      continue;
    }
    rawParsedCount += parsed.vehicles.length;
    for (const vehicle of parsed.vehicles) {
      const merged = mergeRecord(current, vehicle, 'capture');
      if (merged?.deduplicatedBy === 'vin') duplicateVins += 1;
      else if (merged?.deduplicatedBy === 'stock') duplicateStocks += 1;
    }
  }

  const totals = combinePageTotals(pageReports);
  const pollId = await startD1Poll(db, { trigger, siteId, startedAt: now });
  const requested = Number(requestedTotal);
  const namedTotal = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : null;
  // Only a store-wide number (Dealer.com's own total, the model overview's "80 total vehicles",
  // or one the caller names) can authorize removals. A set of model pages is never store-wide:
  // capturing just the XC60 page must not retire every other model's cars.
  const storeWide = Math.max(totals.storeWide ?? 0, namedTotal ?? 0) || null;
  const threshold = Math.max(storeWide ?? 0, totals.pageTotals ?? 0) || null;
  const totalCount = threshold ?? renderTotal ?? null;
  const totalSource =
    storeWide == null
      ? renderTotal != null
        ? 'page-render'
        : null
      : namedTotal != null && namedTotal >= (totals.storeWide ?? 0)
        ? 'requested'
        : 'page-declared';
  const previous = await loadPreviousVehicles(db, siteId);
  const previousCount = previous.length;
  const dedupe = {
    rawParsedCount,
    uniqueVins: current.size,
    duplicateVins,
    duplicateStocks,
    duplicatePages,
  };
  const warnings = [];
  if (rawParsedCount > current.size) {
    const msg = `[capture] ${siteId} deduplicated ${rawParsedCount} parsed rows to ${current.size} unique vehicles (duplicateVins=${duplicateVins}, duplicateStocks=${duplicateStocks})`;
    console.warn(msg);
    warnings.push({ kind: 'Deduplicated', message: msg, ...dedupe });
  }
  let anomaly = null;
  if (previousCount > 0 && current.size > previousCount * 1.2) {
    const jumpPct = Math.round(((current.size - previousCount) / previousCount) * 1000) / 10;
    const msg = `[capture] ${siteId} count jumped ${jumpPct}% vs previous sweep (${previousCount} -> ${current.size})`;
    console.warn(msg);
    warnings.push({ kind: 'CountJump', message: msg, previousCount, currentCount: current.size, jumpPct });
    anomaly = {
      reason: 'count-jump',
      current: current.size,
      previousCount,
      jumpPct,
      declaredTotal: totalCount,
    };
  } else if (totalCount != null && current.size > totalCount * 1.25) {
    const msg = `[capture] ${siteId} count spike vs declared total (${current.size} vs ${totalCount})`;
    console.warn(msg);
    warnings.push({ kind: 'CountSpike', message: msg, currentCount: current.size, declaredTotal: totalCount });
    anomaly = { reason: 'count-spike', current: current.size, declaredTotal: totalCount };
  }
  const notes = {
    capture: {
      pages: pageReports,
      errors,
      totalCount,
      totalSource,
      pageSize,
      dedupe,
      ...(warnings.length ? { warnings } : {}),
      ...(anomaly ? { anomaly } : {}),
    },
  };

  if (current.size === 0 || invalidVin > 0) {
    const reasons = [];
    if (current.size === 0) reasons.push('zero vehicles');
    if (invalidVin > 0) reasons.push(`${invalidVin} invalid VIN(s)`);
    const event = scrapeFailedEvent({
      message: `Capture failed: ${reasons.join('; ')} — no inventory written for this store`,
      previousCount: null,
      vehiclesSeen: current.size,
      reason: reasons.join('; '),
    });
    await commitCapture(db, siteId, [
      db
        .prepare(
          `UPDATE polls
           SET status = 'failed', finished_at = ?, vehicles_seen = ?, pages_fetched = ?,
               error = ?, notes_json = ?, duration_ms = ?
           WHERE id = ?`,
        )
        .bind(
          now,
          current.size,
          pageReports.length,
          reasons.join('; '),
          JSON.stringify(notes),
          Date.now() - startedMs,
          pollId,
        ),
      db
        .prepare(
          `INSERT INTO events (site_id, id, poll_id, vin, type, created_at, priority, message, url, payload_json)
           VALUES (?, (SELECT COALESCE(MAX(id), 0) + 1 FROM events WHERE site_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          siteId,
          siteId,
          pollId,
          event.vin,
          event.type,
          now,
          event.priority ?? 0,
          event.message,
          event.url ?? null,
          JSON.stringify(event.payload || {}),
        ),
    ]);
    return {
      ok: false,
      siteId,
      pollId,
      total: current.size,
      totalCount,
      complete: false,
      removalsAllowed: false,
      errors,
    };
  }

  // Every advertised vehicle is present only when the pages add up to a total this store
  // actually declares (or one the capture names explicitly). Anything less stays a
  // sighting-only update, so a partial page cannot fake a sold car.
  const complete = storeWide != null && threshold != null && current.size >= threshold;
  const baseline = previous.length === 0 && Boolean(config.changes.baselineOnFirstPoll);
  const site = getSite(siteId);
  const diff = computeChanges({
    current,
    previous,
    config,
    now,
    baseline,
    allowRemovals: complete,
    newSourceIds: site && Array.isArray(site.newSourceIds) ? site.newSourceIds : undefined,
  });

  const extractionLayer = dominantLayer(pageReports);
  const pagination = {
    source: 'capture',
    layer: extractionLayer,
    pageSize,
    totalCount,
    totalSource,
    storeWide,
    pageTotals: totals.pageTotals,
    renderTotal,
    uniqueVins: current.size,
    capturedPages: pageReports.length,
    verified: complete,
    removalsAllowed: complete,
    errors,
  };

  const snapshotKey = `snapshot_count:${siteId}`;
  const snapRow = await db.prepare('SELECT value FROM meta WHERE key = ?').bind(snapshotKey).first();
  const nextSnapCount = (snapRow ? Number(snapRow.value) || 0 : 0) + diff.sightings.length;

  const snapIdRow = await db
    .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM snapshots WHERE site_id = ?')
    .bind(siteId)
    .first();
  let nextSnapshotId = (snapIdRow ? Number(snapIdRow.max_id) : 0) + 1;
  const dayKey = localDayKey(now);

  const stmts = [];
  for (const record of diff.sightings) {
    const recordJson = JSON.stringify(record);
    const effectiveDiscount =
      record.discount ??
      (record.msrp != null && record.price != null && record.msrp >= record.price
        ? record.msrp - record.price
        : null);
    stmts.push(
      db
        .prepare(
          `INSERT INTO vehicles (site_id, vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json)
           VALUES (?, ?, ?, ?, ?, 0, NULL, ?)
           ON CONFLICT(site_id, vin) DO UPDATE SET
             last_seen_at = excluded.last_seen_at,
             last_poll_id = excluded.last_poll_id,
             missing_polls = 0,
             removed_at = NULL,
             record_json = excluded.record_json`,
        )
        .bind(siteId, record.vin, now, now, pollId, recordJson),
      db
        .prepare(
          `INSERT INTO snapshots (site_id, id, poll_id, vin, captured_at, day_key, price, msrp, discount, status, condition, stock, record_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          siteId,
          nextSnapshotId++,
          pollId,
          record.vin,
          now,
          dayKey,
          record.price ?? null,
          record.msrp ?? null,
          effectiveDiscount,
          record.stock ? record.status ?? null : 'In Transit',
          record.condition ?? null,
          record.stock ?? null,
          recordJson,
        ),
    );
    if (record.price != null) {
      stmts.push(
        db
          .prepare('INSERT OR IGNORE INTO first_prices (site_id, vin, price) VALUES (?, ?, ?)')
          .bind(siteId, record.vin, record.price),
      );
    }
  }

  for (const update of diff.missingUpdates) {
    stmts.push(
      db
        .prepare('UPDATE vehicles SET missing_polls = missing_polls + 1 WHERE site_id = ? AND vin = ?')
        .bind(siteId, update.vin),
    );
  }

  for (const removal of diff.removals) {
    stmts.push(
      db
        .prepare('UPDATE vehicles SET removed_at = ? WHERE site_id = ? AND vin = ?')
        .bind(now, siteId, removal.vin),
    );
  }

  for (const event of diff.events) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO events (site_id, id, poll_id, vin, type, created_at, priority, message, url, payload_json)
           VALUES (?, (SELECT COALESCE(MAX(id), 0) + 1 FROM events WHERE site_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          siteId,
          siteId,
          pollId,
          event.vin,
          event.type,
          now,
          event.priority ?? 0,
          event.message,
          event.url ?? null,
          JSON.stringify(event.payload || {}),
        ),
    );
  }

  stmts.push(
    db
      .prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      .bind(snapshotKey, String(nextSnapCount)),
    db
      .prepare(
        `UPDATE polls
         SET status = 'ok', finished_at = ?, vehicles_seen = ?, previous_count = ?,
             pages_fetched = ?, extraction_layer = ?, pagination_json = ?, error = NULL,
             notes_json = ?, duration_ms = ?
         WHERE id = ?`,
      )
      .bind(
        now,
        current.size,
        previous.length,
        pageReports.length,
        extractionLayer,
        JSON.stringify(pagination),
        JSON.stringify({ ...notes, baseline, diff: diff.stats }),
        Date.now() - startedMs,
        pollId,
      ),
  );

  await commitCapture(db, siteId, stmts);

  return {
    ok: true,
    siteId,
    pollId,
    total: current.size,
    totalCount,
    complete,
    removalsAllowed: complete,
    totalSource,
    baseline,
    pages: pageReports.length,
    diff: diff.stats,
    dedupe,
    warnings,
    errors,
  };
}
