// D1-backed inventory sweep for Cloudflare Pages Functions.
//
// Reuses the watcher's HTTP client, pagination walker, embedded fast-path extractor, and
// change diffing, persisting the read-model directly to Cloudflare D1 without touching disk.
import { siteConfig } from './generated-config.js';
import { computeChanges, scrapeFailedEvent } from '../src/diff.js';
import { extractPageEmbeddedFast } from '../src/extract.js';
import { PoliteClient } from '../src/http.js';
import {
  buildFailureDiagnostics,
  buildFailureMessage,
  dominantLayer,
  formatFailureDiagnostics,
  mergeRecord,
  walkSourcePages,
} from '../src/sweep.js';
import { localDayKey, nowIso } from '../src/util.js';
import { getSite, parseJson } from './lib.js';
import { invalidateSiteReadModels } from './read-model.js';

const STALE_RUNNING_MS = 5 * 60 * 1000;
const D1_BATCH_SIZE = 80;

const NOOP_LOGGER = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

export function buildWorkerConfig(override = null) {
  const config = structuredClone(override || siteConfig);
  config.site.baseUrl = String(config.site.baseUrl || '').replace(/\/+$/, '');
  config.site.userAgent = config.crawl.userAgentTemplate
    .replaceAll('{url}', config.site.baseUrl)
    .replaceAll('{email}', config.site.contactEmail);
  // Keep within Cloudflare Workers Free waitUntil() wall-clock budget (~30s).
  if (!override) {
    config.crawl.minDelayMs = Math.min(Number(config.crawl.minDelayMs) || 500, 500);
    config.crawl.jitterMs = Math.min(Number(config.crawl.jitterMs) || 150, 150);
    config.crawl.timeoutMs = Math.min(Number(config.crawl.timeoutMs) || 8000, 8000);
    config.crawl.maxAttempts = 1;
    config.crawl.maxRateLimitRetries = 0;
    // Keep page retries bounded inside the Workers Free waitUntil wall-clock budget.
    if (config.crawl.pagination) {
      const retries = Number(config.crawl.pagination.pageRetries);
      config.crawl.pagination.pageRetries = Number.isFinite(retries)
        ? Math.min(Math.max(0, Math.floor(retries)), 2)
        : 2;
      const retryDelay = Number(config.crawl.pagination.pageRetryDelayMs);
      config.crawl.pagination.pageRetryDelayMs =
        Number.isFinite(retryDelay) && retryDelay >= 0 ? Math.min(retryDelay, 1000) : 1000;
    }
  }
  return config;
}

export function isRunningPoll(pollRow, nowMs = Date.now()) {
  if (!pollRow || pollRow.status !== 'running') return false;
  const startedMs = Date.parse(pollRow.started_at);
  if (!Number.isFinite(startedMs)) return false;
  return nowMs - startedMs < STALE_RUNNING_MS;
}

export async function getLatestPoll(db, siteId = 'giles') {
  return db
    .prepare('SELECT * FROM polls WHERE site_id = ? ORDER BY id DESC LIMIT 1')
    .bind(siteId)
    .first();
}

export async function startD1Poll(
  db,
  { trigger = 'manual', startedAt = nowIso(), siteId = 'giles' } = {},
) {
  const res = await db
    .prepare("INSERT INTO polls (site_id, trigger, started_at, status) VALUES (?, ?, ?, 'running')")
    .bind(siteId, trigger, startedAt)
    .run();
  return Number(res.meta.last_row_id);
}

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

function extractFastOnly(html, pageUrl, config) {
  return (
    extractPageEmbeddedFast(html, pageUrl, config) || {
      vehicles: [],
      pageInfo: { totalCount: null, pageStart: null, pageSize: null },
      nextUrls: [],
      primaryLayer: null,
      invalidVin: 0,
      layers: {},
      errors: ['no embedded inventory JSON found'],
    }
  );
}

export async function loadPreviousVehicles(db, siteId) {
  const rows = await db
    .prepare(
      'SELECT vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json FROM vehicles WHERE site_id = ?',
    )
    .bind(siteId)
    .all();
  return (rows.results || []).map((row) => ({
    vin: row.vin,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    lastPollId: row.last_poll_id == null ? null : Number(row.last_poll_id),
    missingPolls: Number(row.missing_polls || 0),
    removedAt: row.removed_at || null,
    record: parseJson(row.record_json, {}),
  }));
}

async function previousOkCount(db, siteId) {
  const row = await db
    .prepare("SELECT vehicles_seen FROM polls WHERE site_id = ? AND status = 'ok' ORDER BY id DESC LIMIT 1")
    .bind(siteId)
    .first();
  if (row && row.vehicles_seen != null) return Number(row.vehicles_seen);
  const countRow = await db
    .prepare('SELECT COUNT(*) AS count FROM vehicles WHERE site_id = ? AND removed_at IS NULL')
    .bind(siteId)
    .first();
  return countRow ? Number(countRow.count) : 0;
}

export async function runD1Sweep({
  db,
  pollId,
  siteId = 'giles',
  fetchImpl = (input, init) => globalThis.fetch(input, init),
  configOverride = null,
} = {}) {
  const config = buildWorkerConfig(configOverride);
  const client = new PoliteClient({ config, logger: NOOP_LOGGER, fetchImpl });
  const startedMs = Date.now();

  const current = new Map();
  const sourceReports = [];
  const pageReports = [];
  const errors = [];
  const warnings = [];
  const sourceVinSets = new Map();
  let pagesFetched = 0;
  let repeatedPages = 0;
  let lastPageAttempted = null;

  try {
    for (const source of config.crawl.sources) {
      const sourceVins = new Set();
      sourceVinSets.set(source.id, sourceVins);
      let pageCount = 0;
      let uniqueVins = 0;
      let sourceTotal = null;
      let sourcePageSize = null;
      let sourceError = null;
      let repeated = false;
      let pendingPages = [];

      for await (const step of walkSourcePages({
        config,
        client,
        source,
        purpose: `${source.id} inventory`,
        extractImpl: extractFastOnly,
      })) {
        if (step.type !== 'page') {
          uniqueVins = step.uniqueVins;
          sourceTotal = step.totalCount;
          sourcePageSize = step.pageSize;
          if (step.type === 'error') {
            lastPageAttempted = {
              source: source.id,
              url: step.url,
              status: step.status ?? null,
              count: 0,
              attempts: step.attempts ?? 1,
              error: step.stage,
            };
            sourceError = {
              source: source.id,
              url: step.url,
              kind: step.stage === 'extract' ? 'ExtractError' : step.error.name || 'FetchError',
              status: step.stage === 'extract' ? null : (step.error.status ?? null),
              attempts: step.attempts ?? 1,
              message: step.error.message,
            };
            errors.push(sourceError);
          } else {
            pageCount = step.pages;
            pendingPages = step.pending;
          }
          break;
        }

        const { res, page: parsed, pageNumber } = step;
        pageCount = pageNumber;
        sourceTotal = step.totalCount;
        sourcePageSize = step.pageSize;
        lastPageAttempted = {
          source: source.id,
          url: res.url,
          status: res.status ?? null,
          count: parsed.vehicles.length,
          attempts: step.attempts ?? 1,
        };
        for (const vin of step.pageVins) sourceVins.add(vin);
        pagesFetched += 1;

        pageReports.push({
          source: source.id,
          url: res.url,
          count: parsed.vehicles.length,
          unique: step.pageVins.size,
          overlap: step.overlap.length,
          layer: parsed.primaryLayer,
          invalidVin: parsed.invalidVin || 0,
          pageInfo: parsed.pageInfo,
          nextUrls: parsed.nextUrls,
          repeated: step.repeated,
          status: res.status ?? null,
          attempts: step.attempts ?? 1,
        });

        if (parsed.invalidVin > 0) {
          errors.push({
            source: source.id,
            url: res.url,
            kind: 'InvalidVin',
            status: res.status ?? null,
            message: `${parsed.invalidVin} inventory row(s) had an invalid VIN; refusing to process a partial identity set`,
          });
        }

        if (step.repeated) {
          repeated = true;
          repeatedPages += 1;
          errors.push({
            source: source.id,
            url: res.url,
            kind: 'PaginationRepeated',
            status: res.status ?? null,
            message: 'Pagination returned a page made only of already-seen VINs',
          });
        } else if (parsed.vehicles.length === 0) {
          errors.push({
            source: source.id,
            url: res.url,
            kind: pageNumber === 1 ? 'EmptyFirstPage' : 'EmptyPage',
            status: res.status ?? null,
            message:
              pageNumber === 1
                ? 'Inventory page contained no vehicles; selectors or VIN source may have changed'
                : 'A linked pagination page contained no vehicles; refusing to process removals',
          });
        } else {
          for (const vehicle of parsed.vehicles) {
            mergeRecord(current, vehicle, source.id);
          }
        }
      }

      const pageLimitReached = pendingPages.length > 0 && !sourceError && !repeated;
      if (pageLimitReached) {
        errors.push({
          source: source.id,
          kind: 'PaginationLimit',
          message: `Stopped after ${pageCount} pages with ${pendingPages.length} unvisited pagination link(s); refusing to process removals`,
        });
      }

      const shortfall = sourceTotal != null && uniqueVins < sourceTotal;
      if (shortfall) {
        errors.push({
          source: source.id,
          kind: 'CountShortfall',
          message: `Collected ${uniqueVins} of ${sourceTotal} advertised vehicles`,
        });
      }

      const expected = Number(source.expectedCount) || 0;
      const configuredTolerance = Number(config.crawl.expectedCountTolerance);
      const tolerance =
        Number.isFinite(configuredTolerance) && configuredTolerance >= 0 ? configuredTolerance : 0.15;
      let expectedDrift = null;
      let expectedFloor = null;
      let expectedCeiling = null;
      let expectedStale = false;
      if (expected > 0 && sourceTotal > 0) {
        expectedDrift = (sourceTotal - expected) / expected;
        expectedFloor = Math.floor(expected * (1 - tolerance));
        expectedCeiling = Math.ceil(expected * (1 + tolerance));
        if (sourceTotal < expectedFloor) {
          errors.push({
            source: source.id,
            kind: 'ExpectedCountDrift',
            message: `Site advertises ${sourceTotal} vehicles for ${source.id}, below the configured expectedCount ${expected} floor of ${expectedFloor}`,
          });
        } else if (sourceTotal > expectedCeiling) {
          expectedStale = true;
          warnings.push({
            source: source.id,
            kind: 'ExpectedCountStale',
            message: `Site advertises ${sourceTotal} vehicles for ${source.id}, above the configured expectedCount ${expected} ceiling of ${expectedCeiling}`,
          });
        }
      }

      sourceReports.push({
        id: source.id,
        label: source.label,
        pages: pageCount,
        uniqueVins,
        totalCount: sourceTotal,
        pageSize: sourcePageSize,
        expectedCount: source.expectedCount ?? null,
        expectedDrift,
        expectedFloor,
        expectedCeiling,
        expectedStale,
        repeated,
        shortfall,
        pageLimitReached,
        error: sourceError,
      });
    }

    for (const source of config.crawl.sources) {
      if (!source.subsetOf) continue;
      const childVins = sourceVinSets.get(source.id);
      const parentVins = sourceVinSets.get(source.subsetOf);
      const child = sourceReports.find((r) => r.id === source.id);
      const parent = sourceReports.find((r) => r.id === source.subsetOf);
      if (!childVins || !parentVins || !child || !parent) continue;
      if (child.error || parent.error || parent.repeated || parent.pageLimitReached || parent.shortfall) {
        continue;
      }
      const missing = [...childVins].filter((vin) => !parentVins.has(vin));
      if (!missing.length) continue;
      errors.push({
        source: source.id,
        kind: 'SourceSubsetMismatch',
        message: `${missing.length} VIN(s) from ${source.id} were absent from ${source.subsetOf} in the same sweep`,
        sampleVins: missing.slice(0, 5),
      });
    }

    const total = current.size;
    const previousCount = await previousOkCount(db, siteId);
    const fraction = Number(config.changes.breakerMinFraction) || 0.7;
    const threshold = previousCount ? Math.ceil(previousCount * fraction) : null;
    const breakerTripped = Boolean(previousCount && threshold != null && total < threshold);
    const totalsUsable = sourceReports.length > 0 && sourceReports.every((s) => s.totalCount > 0);

    const reasons = [];
    if (total === 0) reasons.push('zero vehicles');
    if (breakerTripped) reasons.push(`below ${Math.round(fraction * 100)}% of previous count`);
    if (errors.length) reasons.push('incomplete sweep');
    if (sourceReports.some((s) => s.shortfall)) reasons.push('pagination shortfall');
    if (sourceReports.some((s) => s.pageLimitReached)) reasons.push('pagination limit');
    if (errors.some((e) => e.kind === 'ExpectedCountDrift')) reasons.push('expected count drift');
    if (errors.some((e) => e.kind === 'SourceSubsetMismatch')) reasons.push('source subset mismatch');

    const pageSize =
      pageReports.find((p) => p.pageInfo?.pageSize != null)?.pageInfo.pageSize ||
      config.crawl.pagination.pageSizeFallback ||
      null;
    const paginationVerified =
      repeatedPages > 0 || sourceReports.some((s) => s.pageLimitReached)
        ? false
        : totalsUsable
          ? sourceReports.every((s) => !s.shortfall)
          : null;
    const pagination = {
      pageSize,
      verified: paginationVerified,
      removalsAllowed: paginationVerified === true,
      repeatedPages,
      sources: sourceReports.map((s) => ({
        id: s.id,
        pages: s.pages,
        uniqueVins: s.uniqueVins,
        totalCount: s.totalCount,
        pageSize: s.pageSize,
        expectedCount: s.expectedCount,
        expectedDrift: s.expectedDrift,
        expectedFloor: s.expectedFloor,
        expectedCeiling: s.expectedCeiling,
        expectedStale: s.expectedStale,
        shortfall: s.shortfall,
        pageLimitReached: s.pageLimitReached,
      })),
      warnings,
      pages: pageReports.map((p) => ({
        source: p.source,
        url: p.url,
        count: p.count,
        overlap: p.overlap,
        layer: p.layer,
        invalidVin: p.invalidVin,
      })),
    };

    const extractionLayer = dominantLayer(pageReports);
    const durationMs = Date.now() - startedMs;
    const finishedAt = nowIso();
    const diagnostics =
      reasons.length > 0
        ? buildFailureDiagnostics({ sourceReports, pageReports, errors, lastPageAttempted })
        : null;
    const causeText = formatFailureDiagnostics(diagnostics);
    const reasonText = `${reasons.join('; ')}${causeText ? `; cause: ${causeText}` : ''}`;

    if (reasons.length > 0) {
      const message = buildFailureMessage({
        total,
        previousCount,
        threshold,
        errors,
        diagnostics,
        fraction,
      });
      const event = scrapeFailedEvent({
        message,
        previousCount,
        vehiclesSeen: total,
        reason: reasonText,
      });

      const stmts = [
        db
          .prepare(
            `UPDATE polls
             SET status = 'failed', finished_at = ?, vehicles_seen = ?, previous_count = ?,
                 pages_fetched = ?, extraction_layer = ?, pagination_json = ?, error = ?,
                 notes_json = ?, duration_ms = ?
             WHERE id = ?`,
          )
          .bind(
            finishedAt,
            total,
            previousCount,
            pagesFetched,
            extractionLayer,
            JSON.stringify(pagination),
            reasonText,
            JSON.stringify({
              sources: sourceReports,
              pages: pageReports,
              errors,
              warnings,
              threshold,
              diagnostics,
            }),
            durationMs,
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
            finishedAt,
            event.priority ?? 0,
            event.message,
            event.url ?? null,
            JSON.stringify(event.payload || {}),
          ),
      ];
      await execBatch(db, stmts);
      await invalidateSiteReadModels(db, siteId);
      return {
        ok: false,
        pollId,
        reason: reasonText,
        message,
        diagnostics,
        total,
        previousCount,
        threshold,
        pagesFetched,
        durationMs,
      };
    }

    const previous = await loadPreviousVehicles(db, siteId);
    if (previousCount > 0 && total > previousCount * 1.2) {
      const jumpPct = Math.round(((total - previousCount) / previousCount) * 1000) / 10;
      const msg = `[sweep] ${siteId} vehicle count jumped ${jumpPct}% (${previousCount} -> ${total})`;
      console.warn(msg);
      warnings.push({
        kind: 'CountJump',
        previousCount,
        currentCount: total,
        jumpPct,
        message: msg,
      });
    }
    const baseline = previous.length === 0 && Boolean(config.changes.baselineOnFirstPoll);
    const site = getSite(siteId);
    const diff = computeChanges({
      current,
      previous,
      config,
      now: finishedAt,
      baseline,
      allowRemovals: pagination.removalsAllowed,
      newSourceIds: site && Array.isArray(site.newSourceIds) ? site.newSourceIds : undefined,
    });

    const snapshotKey = `snapshot_count:${siteId}`;
    const snapRow = await db.prepare('SELECT value FROM meta WHERE key = ?').bind(snapshotKey).first();
    const dayKey = localDayKey(finishedAt);
    const snapIdRow = await db
      .prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM snapshots WHERE site_id = ?')
      .bind(siteId)
      .first();
    let nextSnapshotId = (snapIdRow ? Number(snapIdRow.max_id) : 0) + 1;
    const existingDaySnapsRes = await db
      .prepare(
        `SELECT id, vin, price, status, condition, stock FROM snapshots
         WHERE site_id = ? AND day_key = ?
         AND id IN (SELECT MAX(id) FROM snapshots WHERE site_id = ? AND day_key = ? GROUP BY vin)`,
      )
      .bind(siteId, dayKey, siteId, dayKey)
      .all();
    const existingDaySnapByVin = new Map(
      (existingDaySnapsRes?.results || []).map((row) => [row.vin, row]),
    );
    let insertedSnapshots = 0;

    const stmts = [];
    for (const record of diff.sightings) {
      const recordJson = JSON.stringify(record);
      const snapStatus = record.stock ? record.status ?? null : 'In Transit';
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
          .bind(siteId, record.vin, finishedAt, finishedAt, pollId, recordJson),
      );
      const prevDaySnap = existingDaySnapByVin.get(record.vin);
      const sameDayState =
        prevDaySnap &&
        (prevDaySnap.price ?? null) === (record.price ?? null) &&
        (prevDaySnap.status ?? null) === snapStatus &&
        (prevDaySnap.condition ?? null) === (record.condition ?? null) &&
        (prevDaySnap.stock ?? null) === (record.stock ?? null);
      if (sameDayState) {
        stmts.push(
          db
            .prepare(
              'UPDATE snapshots SET poll_id = ?, captured_at = ?, record_json = ? WHERE site_id = ? AND id = ?',
            )
            .bind(pollId, finishedAt, recordJson, siteId, prevDaySnap.id),
        );
      } else {
        insertedSnapshots += 1;
        stmts.push(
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
              finishedAt,
              dayKey,
              record.price ?? null,
              record.msrp ?? null,
              effectiveDiscount,
              snapStatus,
              record.condition ?? null,
              record.stock ?? null,
              recordJson,
            ),
        );
      }
      if (record.price != null) {
        stmts.push(
          db
            .prepare('INSERT OR IGNORE INTO first_prices (site_id, vin, price) VALUES (?, ?, ?)')
            .bind(siteId, record.vin, record.price),
        );
      }
    }
    const nextSnapCount = (snapRow ? Number(snapRow.value) || 0 : 0) + insertedSnapshots;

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
          .bind(finishedAt, siteId, removal.vin),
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
            finishedAt,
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
          finishedAt,
          total,
          previousCount,
          pagesFetched,
          extractionLayer,
          JSON.stringify(pagination),
          JSON.stringify({ sources: sourceReports, warnings, baseline, diff: diff.stats }),
          durationMs,
          pollId,
        ),
    );

    await execBatch(db, stmts);
    await invalidateSiteReadModels(db, siteId);
    return { ok: true, pollId, total, pagesFetched, durationMs, diff: diff.stats };
  } catch (error) {
    const finishedAt = nowIso();
    const durationMs = Date.now() - startedMs;
    await db
      .prepare(
        `UPDATE polls
         SET status = 'failed', finished_at = ?, pages_fetched = ?, error = ?, duration_ms = ?
         WHERE id = ?`,
      )
      .bind(finishedAt, pagesFetched, error?.message || String(error), durationMs, pollId)
      .run();
    try {
      await invalidateSiteReadModels(db, siteId);
    } catch {
      // keep returning the sweep error even if the cache cleanup fails
    }
    return { ok: false, pollId, error: error?.message || String(error), durationMs };
  }
}
