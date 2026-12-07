import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EVENT_TYPES } from './diff.js';
import { collectInventory, inventoryCsv } from './inventory.js';
import {
  addNote,
  buildInventoryAtDate,
  dailySummaryCsv,
  listMarketplace,
  listNotes,
  priceLogCsv,
  queryDailySummary,
  queryPriceLog,
  querySoldLog,
  queryVehicleHistory,
  removeMarketplace,
  removeNote,
  soldLogCsv,
  upsertMarketplace,
} from './history.js';
import { readRawPage } from './raw.js';
import { clamp, nowIso } from './util.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      const error = new Error('Request body too large');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Invalid JSON body');
    error.statusCode = 400;
    throw error;
  }
}

function parseIds(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => Number(item))
    .filter((item) => Number.isInteger(item) && item > 0)
    .slice(0, 500);
}

function politenessSnapshot(client, config) {
  return {
    userAgent: client.userAgent,
    minDelayMs: config.crawl.minDelayMs,
    robotsStatus: client.robots.status,
    robotsUrl: client.robots.url,
    robotsFetchedAt: client.robots.fetchedAt ? new Date(client.robots.fetchedAt).toISOString() : null,
    requestsThisRun: client.requests,
    lastRequest: client.lastRequest,
    cooldownUntil: client.cooldownUntil ? new Date(client.cooldownUntil).toISOString() : null,
    allowedPaths: config.crawl.allowedPathPrefixes,
    deniedPaths: config.crawl.hardDenyPathPrefixes,
  };
}

export function createHttpServer({ config, logger, db, scheduler, client }) {
  const startedAt = Date.now();

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const method = req.method || 'GET';
    const isApi = url.pathname.startsWith('/api/');

    if (isApi) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (url.pathname === '/api/changes' && method === 'GET') {
        const sinceRaw = url.searchParams.get('since') ?? url.searchParams.get('sinceId');
        const sinceId = sinceRaw != null && sinceRaw !== '' ? Number(sinceRaw) : null;
        const beforeRaw = url.searchParams.get('beforeId');
        const beforeId = beforeRaw != null && beforeRaw !== '' ? Number(beforeRaw) : null;
        const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
        const types = (url.searchParams.get('types') || '')
          .split(',')
          .map((type) => type.trim().toUpperCase())
          .filter((type) => EVENT_TYPES.includes(type));
        const limit = clamp(Number(url.searchParams.get('limit') || 100), 1, 500);
        const items = db.listEvents({
          sinceId: Number.isFinite(sinceId) ? sinceId : null,
          beforeId: Number.isFinite(beforeId) ? beforeId : null,
          limit,
          offset,
          types: types.length ? types : null,
          includeDismissed: ['1', 'true', 'yes'].includes(url.searchParams.get('includeDismissed')),
          unseenOnly: ['1', 'true', 'yes'].includes(url.searchParams.get('unseenOnly')),
          ascending: ['1', 'true', 'yes'].includes(url.searchParams.get('ascending')),
        });
        sendJson(res, 200, {
          items,
          count: items.length,
          latestId: items.reduce((max, item) => Math.max(max, item.id), sinceId ?? 0),
          unseenCount: db.unseenCount(),
          serverTime: nowIso(),
        });
        return;
      }

      if (url.pathname === '/api/price-log' && method === 'GET') {
        const result = await queryPriceLog(db.db, {
          siteId: url.searchParams.get('site') || 'giles',
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          q: url.searchParams.get('q') || '',
          limit: url.searchParams.get('limit'),
          offset: url.searchParams.get('offset'),
          hasSiteColumn: false,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (url.pathname === '/api/sold-log' && method === 'GET') {
        const result = await querySoldLog(db.db, {
          siteId: url.searchParams.get('site') || 'giles',
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          q: url.searchParams.get('q') || '',
          limit: url.searchParams.get('limit'),
          offset: url.searchParams.get('offset'),
          hasSiteColumn: false,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (url.pathname === '/api/daily' && method === 'GET') {
        const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
        const result = await queryDailySummary(db.db, {
          date,
          sites: [{ id: 'giles', shortLabel: 'Giles', allowanceDeduction: 0 }],
          hasSiteColumn: false,
        });
        sendJson(res, 200, result);
        return;
      }

      if (url.pathname === '/api/daily.csv' && method === 'GET') {
        const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
        const siteId = url.searchParams.get('site') || 'giles';
        const result = await queryDailySummary(db.db, {
          date,
          sites: [{ id: 'giles', shortLabel: 'Giles', allowanceDeduction: 0 }],
          hasSiteColumn: false,
        });
        const csv = dailySummaryCsv(result, { siteId });
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="daily-summary-${siteId}-${result.date}.csv"`,
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(csv),
        });
        res.end(csv);
        return;
      }

      if (url.pathname === '/api/vehicle' && method === 'GET') {
        const vin = url.searchParams.get('vin');
        const stock = url.searchParams.get('stock');
        if (!vin && !stock) {
          sendJson(res, 400, { error: 'vin or stock query parameter is required' });
          return;
        }
        const newSourceIds = (config.crawl?.sources || [])
          .filter((source) => source.subsetOf)
          .map((source) => source.id);
        const result = await queryVehicleHistory(db.db, {
          siteId: url.searchParams.get('site') || 'giles',
          vin,
          stock,
          hasSiteColumn: false,
          newSourceIds,
        });
        if (!result) {
          sendJson(res, 404, { error: 'Vehicle not found' });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (url.pathname === '/api/sweep' && method === 'POST') {
        if (!scheduler || typeof scheduler.trigger !== 'function') {
          sendJson(res, 503, { error: 'The scheduler is not available, so a sweep cannot be started' });
          return;
        }
        const outcome = scheduler.trigger('manual');
        outcome.done?.catch?.((error) =>
          logger.error('Background sweep rejected', { error: error.message }),
        );
        const status = typeof scheduler.status === 'function' ? scheduler.status() : null;
        if (!outcome.started) {
          if (outcome.reason === 'running') {
            sendJson(res, 409, { error: 'A sweep is already running', running: true, scheduler: status });
          } else {
            sendJson(res, 503, {
              error: 'The scheduler is stopped, so a sweep cannot be started',
              scheduler: status,
            });
          }
          return;
        }
        sendJson(res, 202, {
          ok: true,
          started: true,
          message: 'Sweep started. It keeps running on the watcher service if this page is closed.',
          scheduler: status,
        });
        return;
      }

      if (url.pathname === '/api/sweep') {
        sendJson(res, 405, { error: 'Use POST to start a sweep' });
        return;
      }

      if (url.pathname === '/api/inventory' && method === 'GET') {
        const date = url.searchParams.get('date');
        if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
          const newSourceIds = (config.crawl?.sources || []).filter((s) => s.subsetOf).map((s) => s.id);
          const inventory = await buildInventoryAtDate(db.db, {
            siteId: 'giles',
            date,
            newSourceIds,
            hasSiteColumn: false,
          });
          sendJson(res, 200, { ok: true, ...inventory });
          return;
        }
        sendJson(res, 200, { ok: true, ...collectInventory({ db, config }) });
        return;
      }

      if (url.pathname === '/api/inventory.csv' && method === 'GET') {
        const date = url.searchParams.get('date');
        const inventory =
          date && /^\d{4}-\d{2}-\d{2}$/.test(date)
            ? await buildInventoryAtDate(db.db, {
                siteId: 'giles',
                date,
                newSourceIds: (config.crawl?.sources || []).filter((s) => s.subsetOf).map((s) => s.id),
                hasSiteColumn: false,
              })
            : collectInventory({ db, config });
        const csv = inventoryCsv(inventory);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="inventory.csv"',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(csv),
        });
        res.end(csv);
        return;
      }

      if (url.pathname === '/api/price-log.csv' && method === 'GET') {
        const result = await queryPriceLog(db.db, {
          siteId: url.searchParams.get('site') || 'giles',
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          q: url.searchParams.get('q') || '',
          limit: 500,
          offset: 0,
          hasSiteColumn: false,
        });
        const csv = priceLogCsv(result.items);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="price-log.csv"',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(csv),
        });
        res.end(csv);
        return;
      }

      if (url.pathname === '/api/sold-log.csv' && method === 'GET') {
        const result = await querySoldLog(db.db, {
          siteId: url.searchParams.get('site') || 'giles',
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          q: url.searchParams.get('q') || '',
          limit: 500,
          offset: 0,
          hasSiteColumn: false,
        });
        const csv = soldLogCsv(result.items);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="sold-log.csv"',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(csv),
        });
        res.end(csv);
        return;
      }

      if (url.pathname === '/api/notes') {
        const siteId = url.searchParams.get('site') || 'giles';
        if (method === 'GET') {
          const vin = url.searchParams.get('vin') || null;
          sendJson(res, 200, { ok: true, siteId, vin, items: await listNotes(db.db, { siteId, vin }) });
          return;
        }
        if (method === 'POST') {
          const rawBody = await readJsonBody(req);
          if (!rawBody?.body || !String(rawBody.body).trim()) {
            sendJson(res, 400, { error: 'body is required' });
            return;
          }
          const items = await addNote(db.db, { siteId, vin: rawBody.vin || null, body: rawBody.body });
          sendJson(res, 200, { ok: true, siteId, vin: rawBody.vin || null, items });
          return;
        }
        if (method === 'DELETE') {
          const id = url.searchParams.get('id');
          if (!id) {
            sendJson(res, 400, { error: 'id is required' });
            return;
          }
          await removeNote(db.db, { id, siteId });
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      if (url.pathname === '/api/marketplace') {
        const siteId = url.searchParams.get('site') || 'giles';
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, siteId, items: await listMarketplace(db.db, { siteId }) });
          return;
        }
        if (method === 'POST') {
          const rawBody = await readJsonBody(req);
          if (!rawBody?.vin) {
            sendJson(res, 400, { error: 'vin is required' });
            return;
          }
          await upsertMarketplace(db.db, {
            siteId,
            vin: rawBody.vin,
            fbPrice: rawBody.fbPrice ?? null,
            fbUrl: rawBody.fbUrl ?? null,
          });
          sendJson(res, 200, { ok: true, siteId, items: await listMarketplace(db.db, { siteId }) });
          return;
        }
        if (method === 'DELETE') {
          const vin = url.searchParams.get('vin');
          if (!vin) {
            sendJson(res, 400, { error: 'vin is required' });
            return;
          }
          await removeMarketplace(db.db, { siteId, vin });
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      if (url.pathname === '/api/seen' && method === 'GET') {
        const summary = db.summary();
        sendJson(res, 200, {
          ...summary,
          service: 'giles-inventory-watcher',
          serverTime: nowIso(),
        });
        return;
      }

      if (url.pathname === '/api/seen' && method === 'POST') {
        const rawBody = await readJsonBody(req);
        if (rawBody !== null && (typeof rawBody !== 'object' || Array.isArray(rawBody))) {
          sendJson(res, 400, { error: 'JSON body must be an object' });
          return;
        }
        const body = rawBody || {};
        const ids = parseIds(body.ids);
        const dismissIds = parseIds(body.dismiss);
        const markedSeen = db.markSeen({ ids, all: body.all === true });
        const dismissed = db.dismiss({ ids: dismissIds, all: body.dismissAll === true });
        const summary = db.summary();
        sendJson(res, 200, {
          ok: true,
          markedSeen,
          dismissed,
          unseenCount: summary.unseenCount,
          latestEventId: summary.latestEventId,
          serverTime: nowIso(),
        });
        return;
      }

      if (url.pathname === '/api/health' && method === 'GET') {
        const poll = db.latestPoll();
        sendJson(res, 200, {
          ok: true,
          service: 'giles-inventory-watcher',
          site: config.site.name,
          now: nowIso(),
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          poll,
          unseenCount: db.unseenCount(),
          stats: db.stats(),
          politeness: politenessSnapshot(client, config),
          scheduler: scheduler ? scheduler.status() : null,
          recentPolls: db.recentPolls(5),
          rawPages: db.latestRawPages(6).map((page) => ({
            ...page,
            viewUrl: `/api/raw/${page.id}`,
          })),
        });
        return;
      }

      if (url.pathname.startsWith('/api/raw/') && method === 'GET') {
        const id = Number(url.pathname.split('/').pop());
        const page = Number.isInteger(id) ? db.getRawPage(id) : null;
        if (!page) {
          sendJson(res, 404, { error: 'Raw page not found' });
          return;
        }
        const html = readRawPage(config, page.path);
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Raw-Source-Url': page.url,
        });
        res.end(html);
        return;
      }

      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Unknown API route', path: url.pathname });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }

      const isDashboardRoute =
        url.pathname === '/' || url.pathname === '/vehicle' || url.pathname.startsWith('/vehicle/');
      const relative = isDashboardRoute ? 'dashboard.html' : url.pathname.replace(/^\/+/, '');
      const publicRoot = path.resolve(config.paths.public);
      const filePath = path.resolve(publicRoot, relative);
      if (!filePath.startsWith(`${publicRoot}${path.sep}`) && filePath !== publicRoot) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        sendJson(res, 404, { error: 'Not found', path: url.pathname });
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      };
      if (ext === '.html') {
        headers['Content-Security-Policy'] =
          "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'";
      }
      res.writeHead(200, headers);
      if (method === 'HEAD') res.end();
      else fs.createReadStream(filePath).pipe(res);
    } catch (error) {
      logger.error('Request failed', { path: url.pathname, error: error.message });
      if (!res.headersSent) {
        sendJson(res, error.statusCode || 500, { error: error.message });
      } else {
        res.end();
      }
    }
  });
}
