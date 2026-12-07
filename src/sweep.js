import { baselineResetEvent, computeChanges, scrapeFailedEvent } from './diff.js';
import { extractPage } from './extract.js';
import { saveRawPage } from './raw.js';
import { nowIso, sha256 } from './util.js';

// Walks a source's pagination front to back, yielding each parsed page or a fetch/extract
// failure. The caller owns storage and the failure policy. The walk stops on an empty page,
// a repeated page, or the page cap, reporting links still waiting in `done.pending`.
export async function* walkSourcePages({ config, client, source, purpose, extractImpl = extractPage }) {
  const limit = config.crawl.pagination.maxPagesPerSource || 12;
  const sourcePath = new URL(source.startUrl).pathname;
  const queue = [source.startUrl];
  const visited = new Set();
  const seenVins = new Set();
  let pageNumber = 0;
  let totalCount = null;
  let pageSize = null;

  const failure = (stage, url, error) => ({
    type: 'error',
    stage,
    url,
    error,
    pageNumber,
    totalCount,
    pageSize,
    uniqueVins: seenVins.size,
  });

  while (queue.length && pageNumber < limit) {
    const url = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);
    pageNumber += 1;

    let res;
    try {
      res = await client.get(url, {
        purpose: typeof purpose === 'function' ? purpose(pageNumber) : purpose,
      });
    } catch (error) {
      yield failure('fetch', url, error);
      return;
    }

    let page;
    try {
      page = extractImpl(res.body, res.url, config);
    } catch (error) {
      yield failure('extract', res.url, error);
      return;
    }

    if (page.pageInfo?.totalCount != null) totalCount ??= page.pageInfo.totalCount;
    if (page.pageInfo?.pageSize != null) pageSize ??= page.pageInfo.pageSize;

    const pageVins = new Set(page.vehicles.map((vehicle) => vehicle.vin));
    const overlap = [...pageVins].filter((vin) => seenVins.has(vin));
    const repeated = pageNumber > 1 && pageVins.size > 0 && overlap.length === pageVins.size;

    yield {
      type: 'page',
      res,
      page,
      pageNumber,
      pageVins,
      overlap,
      repeated,
      totalCount,
      pageSize,
    };

    if (repeated || page.vehicles.length === 0) break;

    for (const vin of pageVins) seenVins.add(vin);
    for (const next of page.nextUrls) {
      let nextPath;
      try {
        nextPath = new URL(next).pathname;
      } catch {
        continue;
      }
      if (nextPath !== sourcePath) continue;
      if (!visited.has(next)) queue.push(next);
    }
  }

  const pending = [...new Set(queue)].filter((url) => !visited.has(url));
  yield {
    type: 'done',
    pages: pageNumber,
    totalCount,
    pageSize,
    uniqueVins: seenVins.size,
    pending,
  };
}

const stockIndexByMap = new WeakMap();

export function normalizeStockKey(stock) {
  if (stock === null || stock === undefined) return '';
  return String(stock).trim().toUpperCase();
}

export function mergeRecord(map, record, sourceId) {
  let stockIndex = stockIndexByMap.get(map);
  if (!stockIndex) {
    stockIndex = new Map();
    for (const [vin, existingItem] of map.entries()) {
      const k = normalizeStockKey(existingItem?.stock);
      if (k && !stockIndex.has(k)) stockIndex.set(k, vin);
    }
    stockIndexByMap.set(map, stockIndex);
  }

  const stockKey = normalizeStockKey(record.stock);
  let existing = map.get(record.vin);
  if (!existing && stockKey) {
    const existingVin = stockIndex.get(stockKey);
    if (existingVin) existing = map.get(existingVin);
  }

  if (!existing) {
    const merged = { ...record, sources: [sourceId] };
    if (!merged.condition && sourceId === 'new') merged.condition = 'New';
    map.set(record.vin, merged);
    if (stockKey && !stockIndex.has(stockKey)) stockIndex.set(stockKey, record.vin);
    return { deduplicatedBy: null };
  }
  const deduplicatedBy = existing.vin === record.vin ? 'vin' : 'stock';
  if (!existing.sources.includes(sourceId)) existing.sources.push(sourceId);
  for (const [field, value] of Object.entries(record)) {
    if (existing[field] === null || existing[field] === undefined || existing[field] === '') {
      if (value !== null && value !== undefined && value !== '') existing[field] = value;
    }
  }
  const mergedStockKey = normalizeStockKey(existing.stock);
  if (mergedStockKey && !stockIndex.has(mergedStockKey)) {
    stockIndex.set(mergedStockKey, existing.vin);
  }
  return { deduplicatedBy };
}

export function dominantLayer(pageReports) {
  const counts = {};
  for (const page of pageReports) {
    if (!page.layer) continue;
    counts[page.layer] = (counts[page.layer] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

export function buildFailureMessage({
  total,
  previousCount,
  threshold,
  errors,
  breakerBypassed = false,
  fraction = 0.7,
}) {
  if (total === 0) return 'Scrape failed: 0 vehicles extracted — no removals processed';
  if (!breakerBypassed && previousCount && threshold != null && total < threshold) {
    return `Scrape failed: ${total} vehicles is below ${Math.round(
      fraction * 100,
    )}% of the previous ${previousCount} — no removals processed`;
  }
  const first = errors[0];
  return `Scrape failed: incomplete sweep${first ? ` (${first.kind || 'error'}: ${first.message})` : ''} — no removals processed`;
}

export class InventorySweeper {
  constructor({ config, logger, client, db }) {
    this.config = config;
    this.logger = logger;
    this.client = client;
    this.db = db;
  }

  async run({ trigger = 'manual', dryRun = false, retryMinutes = null, recovery = false } = {}) {
    const startedAt = nowIso();
    const startedMs = Date.now();
    const pollId = dryRun ? null : this.db.startPoll({ trigger, startedAt });
    const current = new Map();
    const sourceReports = [];
    const pageReports = [];
    const errors = [];
    const warnings = [];
    const sourceVinSets = new Map();
    let pagesFetched = 0;
    let rawIndex = 0;
    let repeatedPages = 0;

    try {
      for (const source of this.config.crawl.sources) {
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
          config: this.config,
          client: this.client,
          source,
          purpose: `${source.id} inventory`,
        })) {
          if (step.type !== 'page') {
            uniqueVins = step.uniqueVins;
            sourceTotal = step.totalCount;
            sourcePageSize = step.pageSize;
            if (step.type === 'error') {
              sourceError = {
                source: source.id,
                url: step.url,
                kind: step.stage === 'extract' ? 'ExtractError' : step.error.name || 'FetchError',
                status: step.stage === 'extract' ? null : (step.error.status ?? null),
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
          for (const vin of step.pageVins) sourceVins.add(vin);

          const fetchedAt = res.fetchedAt || nowIso();
          if (!dryRun) {
            const sha = sha256(res.body);
            const saved = saveRawPage({
              config: this.config,
              pollId,
              url: res.url,
              status: res.status,
              body: res.body,
              fetchedAt,
              index: rawIndex,
              sha,
            });
            rawIndex += 1;
            this.db.insertRawPage({
              pollId,
              url: res.url,
              status: res.status,
              fetchedAt,
              htmlBytes: saved.htmlBytes,
              gzipBytes: saved.gzipBytes,
              sha256: sha,
              path: saved.path,
              layer: parsed.primaryLayer,
            });
          }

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
          });

          if (parsed.invalidVin > 0) {
            errors.push({
              source: source.id,
              url: res.url,
              kind: 'InvalidVin',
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
              message: 'Pagination returned a page made only of already-seen VINs',
            });
          } else if (parsed.vehicles.length === 0) {
            errors.push({
              source: source.id,
              url: res.url,
              kind: pageNumber === 1 ? 'EmptyFirstPage' : 'EmptyPage',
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

        // The site's own totalCount is the only oracle for pagination, so a source that
        // under-advertises (stale index, partial render) would otherwise look verified.
        const expected = Number(source.expectedCount) || 0;
        const configuredTolerance = Number(this.config.crawl.expectedCountTolerance);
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
              message: `Site advertises ${sourceTotal} vehicles for ${source.id}, below the configured expectedCount ${expected} floor of ${expectedFloor} (${Math.round(
                tolerance * 100,
              )}% band); confirm the inventory change, then update crawl.sources[].expectedCount in config/site.json`,
            });
          } else if (sourceTotal > expectedCeiling) {
            expectedStale = true;
            warnings.push({
              source: source.id,
              kind: 'ExpectedCountStale',
              message: `Site advertises ${sourceTotal} vehicles for ${source.id}, above the configured expectedCount ${expected} ceiling of ${expectedCeiling}; update config/site.json so the drift check stays meaningful`,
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

      // A declared subset (new inventory inside all inventory) proves completeness across
      // sources: a VIN in the child but not the parent means one of the walks is incomplete.
      for (const source of this.config.crawl.sources) {
        if (!source.subsetOf) continue;
        const childVins = sourceVinSets.get(source.id);
        const parentVins = sourceVinSets.get(source.subsetOf);
        const child = sourceReports.find((report) => report.id === source.id);
        const parent = sourceReports.find((report) => report.id === source.subsetOf);
        if (!childVins || !parentVins || !child || !parent) continue;
        if (child.error || parent.error || parent.repeated || parent.pageLimitReached || parent.shortfall) {
          continue;
        }
        const missing = [...childVins].filter((vin) => !parentVins.has(vin));
        if (!missing.length) continue;
        errors.push({
          source: source.id,
          kind: 'SourceSubsetMismatch',
          message: `${missing.length} VIN(s) from ${source.id} were absent from ${source.subsetOf} in the same sweep; ${source.subsetOf} contains ${source.id}, so one of the walks is incomplete`,
          sampleVins: missing.slice(0, 5),
        });
      }

      const total = current.size;
      const previousCount = this.db.previousVehicleCount();
      const fraction = Number(this.config.changes.breakerMinFraction) || 0.7;
      const threshold = previousCount ? Math.ceil(previousCount * fraction) : null;
      const breakerTripped = Boolean(previousCount && threshold != null && total < threshold);
      const totalsUsable =
        sourceReports.length > 0 && sourceReports.every((source) => source.totalCount > 0);
      const recoveryApplied = Boolean(recovery && breakerTripped && totalsUsable);

      const reasons = [];
      if (total === 0) reasons.push('zero vehicles');
      if (breakerTripped && !recoveryApplied) {
        reasons.push(`below ${Math.round(fraction * 100)}% of previous count`);
      }
      if (recovery && breakerTripped && !totalsUsable) {
        reasons.push('pagination total unavailable for recovery');
      }
      if (errors.length) reasons.push('incomplete sweep');
      if (sourceReports.some((source) => source.shortfall)) reasons.push('pagination shortfall');
      if (sourceReports.some((source) => source.pageLimitReached)) reasons.push('pagination limit');
      if (errors.some((error) => error.kind === 'ExpectedCountDrift')) {
        reasons.push('expected count drift');
      }
      if (errors.some((error) => error.kind === 'SourceSubsetMismatch')) {
        reasons.push('source subset mismatch');
      }

      const pageSize =
        pageReports.find((page) => page.pageInfo?.pageSize != null)?.pageInfo.pageSize ||
        this.config.crawl.pagination.pageSizeFallback ||
        null;
      const paginationVerified =
        repeatedPages > 0 || sourceReports.some((source) => source.pageLimitReached)
          ? false
          : totalsUsable
            ? sourceReports.every((source) => !source.shortfall)
            : null;
      const pagination = {
        pageSize,
        verified: paginationVerified,
        removalsAllowed: paginationVerified === true,
        repeatedPages,
        sources: sourceReports.map((source) => ({
          id: source.id,
          pages: source.pages,
          uniqueVins: source.uniqueVins,
          totalCount: source.totalCount,
          pageSize: source.pageSize,
          expectedCount: source.expectedCount,
          expectedDrift: source.expectedDrift,
          expectedFloor: source.expectedFloor,
          expectedCeiling: source.expectedCeiling,
          expectedStale: source.expectedStale,
          shortfall: source.shortfall,
          pageLimitReached: source.pageLimitReached,
        })),
        warnings,
        pages: pageReports.map((page) => ({
          source: page.source,
          url: page.url,
          count: page.count,
          overlap: page.overlap,
          layer: page.layer,
          invalidVin: page.invalidVin,
        })),
      };
      const extractionLayer = dominantLayer(pageReports);
      const durationMs = Date.now() - startedMs;
      const ok = reasons.length === 0;

      if (!ok) {
        const message = `${buildFailureMessage({
          total,
          previousCount,
          threshold,
          errors,
          breakerBypassed: recoveryApplied,
          fraction,
        })}${retryMinutes ? `; retrying in ${retryMinutes} min` : ''}`;
        const event = scrapeFailedEvent({
          message,
          previousCount,
          vehiclesSeen: total,
          reason: reasons.join('; '),
          retryMinutes,
        });

        let failureRecord = { id: null, coalesced: false, attempts: 1 };
        if (!dryRun) {
          this.db.transaction(() => {
            this.db.finishPoll(pollId, {
              status: 'failed',
              finishedAt: nowIso(),
              vehiclesSeen: total,
              previousCount,
              pagesFetched,
              extractionLayer,
              pagination,
              error: reasons.join('; '),
              notes: { sources: sourceReports, pages: pageReports, errors, warnings, threshold },
              durationMs,
            });
            failureRecord = this.db.recordScrapeFailure({ pollId, event });
          });
        }

        this.logger.error('Sweep failed safely', {
          reasons,
          total,
          previousCount,
          pagesFetched,
          recoveryRequested: recovery,
          attempts: failureRecord.attempts,
          coalesced: failureRecord.coalesced,
        });

        return {
          ok: false,
          pollId,
          reason: reasons.join('; '),
          message,
          total,
          previousCount,
          threshold,
          pagesFetched,
          durationMs,
          pagination,
          sources: sourceReports,
          errors,
          events: [event],
          warnings,
          scrapeFailure: failureRecord,
          recovery: { requested: recovery, applied: false },
          dryRun,
        };
      }

      const previous = this.db.getAllVehicles();
      if (previousCount > 0 && total > previousCount * 1.2) {
        const jumpPct = Math.round(((total - previousCount) / previousCount) * 1000) / 10;
        const jumpWarning = {
          kind: 'CountJump',
          previousCount,
          currentCount: total,
          jumpPct,
          message: `Vehicle count jumped ${jumpPct}% (${previousCount} -> ${total})`,
        };
        warnings.push(jumpWarning);
        this.logger.warn(jumpWarning.message, jumpWarning);
      }
      const baseline =
        recoveryApplied ||
        (previous.length === 0 && Boolean(this.config.changes.baselineOnFirstPoll));
      const retired =
        recoveryApplied
          ? previous.filter((vehicle) => !current.has(vehicle.vin) && !vehicle.removedAt)
          : [];
      const diff = computeChanges({
        current,
        previous,
        config: this.config,
        now: nowIso(),
        baseline,
        allowRemovals: pagination.removalsAllowed,
      });
      const recoveryInfo = {
        requested: recovery,
        applied: recoveryApplied,
        previousCount,
        newCount: total,
        retired: retired.length,
        threshold,
      };
      if (recoveryApplied) {
        diff.events.unshift(
          baselineResetEvent({
            previousCount,
            newCount: total,
            retiredCount: retired.length,
            threshold,
          }),
        );
        diff.stats.baselineReset = 1;
        this.logger.warn('Baseline reset after count recovery', {
          previousCount,
          newCount: total,
          retired: retired.length,
        });
      }

      const finishedAt = nowIso();
      let resolvedFailures = 0;
      if (!dryRun) {
        this.db.transaction(() => {
          resolvedFailures = this.db.resolveScrapeFailures({ pollId, now: finishedAt });
          for (const record of diff.sightings) {
            this.db.insertSnapshot({
              pollId,
              vin: record.vin,
              capturedAt: finishedAt,
              source: (record.sources || []).join(','),
              record,
            });
            this.db.upsertSighting({
              vin: record.vin,
              record,
              now: finishedAt,
              pollId,
            });
          }
          for (const update of diff.missingUpdates) {
            this.db.bumpMissing({ vin: update.vin });
          }
          for (const removal of diff.removals) {
            this.db.markRemoved({ vin: removal.vin, now: finishedAt });
          }
          for (const vehicle of retired) {
            this.db.markRemoved({ vin: vehicle.vin, now: finishedAt });
          }
          for (const event of diff.events) {
            this.db.insertEvent({
              pollId,
              vin: event.vin,
              type: event.type,
              priority: event.priority,
              message: event.message,
              url: event.url,
              payload: event.payload,
            });
          }
          this.db.finishPoll(pollId, {
            status: 'ok',
            finishedAt,
            vehiclesSeen: total,
            previousCount,
            pagesFetched,
            extractionLayer,
            pagination,
            error: null,
            notes: {
              sources: sourceReports,
              pages: pageReports.map((page) => ({
                source: page.source,
                url: page.url,
                count: page.count,
                overlap: page.overlap,
                layer: page.layer,
              })),
              errors,
              warnings,
              stats: diff.stats,
              baseline,
              removalDetection: diff.removalDetection,
              recovery: {
                ...recoveryInfo,
                retiredVins: retired.map((vehicle) => vehicle.vin),
              },
            },
            durationMs,
          });
        });
      }

      this.logger.info('Sweep complete', {
        total,
        new: diff.stats.newListings,
        removed: diff.stats.removals,
        price: diff.stats.priceChanges,
        status: diff.stats.statusChanges,
        pages: pagesFetched,
        baseline,
        recovery: recoveryApplied,
        retired: retired.length,
      });

      return {
        ok: true,
        pollId,
        total,
        previousCount,
        pagesFetched,
        durationMs,
        pagination,
        sources: sourceReports,
        errors,
        stats: diff.stats,
        events: diff.events,
        baseline,
        removalDetection: diff.removalDetection,
        recovery: recoveryInfo,
        extractionLayer,
        warnings,
        failuresResolved: resolvedFailures,
        dryRun,
      };
    } catch (error) {
      this.logger.error('Sweep crashed', { error: error.message });
      if (!dryRun && pollId != null) {
        try {
          this.db.finishPoll(pollId, {
            status: 'failed',
            finishedAt: nowIso(),
            vehiclesSeen: current.size,
            previousCount: this.db.previousVehicleCount(),
            pagesFetched,
            error: error.message,
            notes: { sources: sourceReports, errors, recovery: { requested: recovery, applied: false } },
            durationMs: Date.now() - startedMs,
          });
        } catch {
          // best effort
        }
        try {
          const event = scrapeFailedEvent({
            message: `Scrape failed: ${error.message} — no removals processed`,
            previousCount: this.db.previousVehicleCount(),
            vehiclesSeen: current.size,
            reason: error.message,
            retryMinutes,
          });
          this.db.insertEvent({
            pollId,
            vin: event.vin,
            type: event.type,
            priority: event.priority,
            message: event.message,
            url: event.url,
            payload: event.payload,
          });
        } catch {
          // best effort
        }
      }
      throw error;
    }
  }
}

export async function verifyPagination({ config, logger, client }) {
  const results = [];
  const vinSets = new Map();

  for (const source of config.crawl.sources) {
    const pages = [];
    const vins = new Set();
    vinSets.set(source.id, vins);
    let totalCount = null;
    let pageSize = null;
    let uniqueVins = 0;
    let pending = [];
    let error = null;
    let repeated = false;
    let pageLimitReached = false;

    for await (const step of walkSourcePages({
      config,
      client,
      source,
      purpose: (pageNumber) => `verify ${source.id} page ${pageNumber}`,
    })) {
      if (step.type !== 'page') {
        totalCount = step.totalCount;
        pageSize = step.pageSize;
        uniqueVins = step.uniqueVins;
        if (step.type === 'error') {
          error =
            step.stage === 'extract'
              ? `extraction failed for ${step.url}: ${step.error.message}`
              : `request failed for ${step.url}: ${step.error.message}`;
        } else {
          pending = step.pending;
        }
        break;
      }

      for (const vin of step.pageVins) vins.add(vin);
      pages.push({
        url: step.res.url,
        vehicles: step.page.vehicles.length,
        totalCount: step.page.pageInfo?.totalCount ?? null,
        pageStart: step.page.pageInfo?.pageStart ?? null,
        overlap: step.overlap.length,
        repeated: step.repeated,
        layer: step.page.primaryLayer,
      });

      if (step.repeated) {
        repeated = true;
        error = `repeated page: ${step.res.url} contained only VINs already seen`;
      } else if (step.page.vehicles.length === 0) {
        error =
          step.pageNumber === 1
            ? 'empty source: first page contained no vehicles'
            : `empty page: ${step.res.url} contained no vehicles`;
      }
    }

    if (pending.length > 0 && !error) {
      pageLimitReached = true;
      error = `stopped after ${pages.length} page(s) with ${pending.length} unvisited pagination link(s)`;
    }

    let shortfall = false;
    if (!error && !(totalCount > 0)) {
      error =
        pages.length === 0
          ? 'source could not be read'
          : 'unmeasured source: no page advertised a usable total';
    } else if (!error && uniqueVins < totalCount) {
      shortfall = true;
      error = `collected ${uniqueVins} of ${totalCount} advertised vehicles across ${pages.length} page(s)`;
    }

    // Reported, not fatal: pagination can be correct while the configured expectation is stale.
    const expected = Number(source.expectedCount) || 0;
    const configuredTolerance = Number(config.crawl.expectedCountTolerance);
    const tolerance =
      Number.isFinite(configuredTolerance) && configuredTolerance >= 0 ? configuredTolerance : 0.15;
    let drift = null;
    let expectedWarning = null;
    if (expected > 0 && totalCount > 0) {
      drift = (totalCount - expected) / expected;
      const floor = Math.floor(expected * (1 - tolerance));
      const ceiling = Math.ceil(expected * (1 + tolerance));
      if (totalCount < floor) {
        expectedWarning = `site advertises ${totalCount}, below the configured expectedCount ${expected} floor of ${floor}`;
      } else if (totalCount > ceiling) {
        expectedWarning = `site advertises ${totalCount}, above the configured expectedCount ${expected} ceiling of ${ceiling}`;
      }
    }

    results.push({
      source: source.id,
      label: source.label,
      url: source.startUrl,
      pages,
      pagesFetched: pages.length,
      vehicles: pages[0]?.vehicles ?? null,
      uniqueVins,
      totalCount,
      pageSize,
      layer: pages[0]?.layer ?? null,
      repeated,
      pageLimitReached,
      shortfall,
      expectedCount: expected || null,
      drift,
      expectedWarning,
      ok: error == null,
      error,
    });

    if (error) logger.warn('Source verification failed', { source: source.id, error });
  }

  const resultsById = new Map(results.map((result) => [result.source, result]));
  for (const source of config.crawl.sources) {
    if (!source.subsetOf) continue;
    const child = resultsById.get(source.id);
    const parent = resultsById.get(source.subsetOf);
    const childVins = vinSets.get(source.id);
    const parentVins = vinSets.get(source.subsetOf);
    if (!child || !parent || !childVins || !parentVins) continue;
    if (!child.ok || !parent.ok || parent.shortfall) continue;
    const missing = [...childVins].filter((vin) => !parentVins.has(vin));
    if (!missing.length) continue;
    child.ok = false;
    child.subsetMismatch = missing.length;
    child.error = `${missing.length} VIN(s) listed by ${source.id} were absent from ${source.subsetOf} in the same walk; ${source.subsetOf} contains ${source.id}, so a source walk is incomplete`;
    logger.warn('Source subset mismatch', {
      source: source.id,
      superset: source.subsetOf,
      missing: missing.length,
    });
  }

  const sourceFailures = results
    .filter((result) => !result.ok)
    .map((result) => ({
      source: result.source,
      error: result.error || 'source could not be verified',
    }));
  const verdict =
    results.length === 0
      ? 'no-sources'
      : sourceFailures.length === 0
        ? 'all-pages-ok'
        : 'sources-failed';

  return {
    ok: verdict === 'all-pages-ok',
    verdict,
    results,
    sourceFailures,
    pagesVerified: results.reduce((sum, result) => sum + result.pages.length, 0),
    error:
      verdict === 'all-pages-ok'
        ? null
        : sourceFailures.map((failure) => `${failure.source}: ${failure.error}`).join('; '),
  };
}
