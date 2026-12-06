import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nowIso } from './util.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS polls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  vehicles_seen INTEGER,
  previous_count INTEGER,
  pages_fetched INTEGER,
  extraction_layer TEXT,
  pagination_json TEXT,
  error TEXT,
  notes_json TEXT,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS polls_status ON polls(status, id);

CREATE TABLE IF NOT EXISTS raw_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  poll_id INTEGER REFERENCES polls(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  status INTEGER,
  fetched_at TEXT NOT NULL,
  html_bytes INTEGER,
  gzip_bytes INTEGER,
  sha256 TEXT,
  path TEXT NOT NULL,
  extraction_layer TEXT
);
CREATE INDEX IF NOT EXISTS raw_pages_poll ON raw_pages(poll_id);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  poll_id INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  vin TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  source TEXT,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS snapshots_vin ON snapshots(vin, captured_at);
CREATE INDEX IF NOT EXISTS snapshots_poll ON snapshots(poll_id);

CREATE TABLE IF NOT EXISTS vehicles (
  vin TEXT PRIMARY KEY,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_poll_id INTEGER,
  missing_polls INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  poll_id INTEGER,
  vin TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL,
  url TEXT,
  payload_json TEXT,
  seen_at TEXT,
  dismissed_at TEXT
);
CREATE INDEX IF NOT EXISTS events_unseen ON events(seen_at, dismissed_at, id);
CREATE INDEX IF NOT EXISTS events_type ON events(type, id);
CREATE INDEX IF NOT EXISTS events_vin ON events(vin, id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id TEXT NOT NULL DEFAULT 'giles',
  vin TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_site_vin ON notes(site_id, vin, created_at);

CREATE TABLE IF NOT EXISTS marketplace_listings (
  site_id TEXT NOT NULL DEFAULT 'giles',
  vin TEXT NOT NULL,
  fb_price REAL,
  fb_url TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, vin)
);
`;

function toNumber(value) {
  if (typeof value === 'bigint') return Number(value);
  return Number(value);
}

function normalizeEvent(row) {
  let payload = {};
  try {
    payload = JSON.parse(row.payload_json || '{}');
  } catch {
    payload = {};
  }
  return {
    id: toNumber(row.id),
    pollId: row.poll_id == null ? null : toNumber(row.poll_id),
    vin: row.vin,
    type: row.type,
    createdAt: row.created_at,
    priority: toNumber(row.priority),
    message: row.message,
    url: row.url,
    title: payload.title || null,
    payload,
    seen: Boolean(row.seen_at),
    dismissed: Boolean(row.dismissed_at),
    seenAt: row.seen_at,
    dismissedAt: row.dismissed_at,
  };
}

function normalizePoll(row) {
  if (!row) return null;
  let pagination = null;
  let notes = null;
  try {
    pagination = row.pagination_json ? JSON.parse(row.pagination_json) : null;
  } catch {
    pagination = null;
  }
  try {
    notes = row.notes_json ? JSON.parse(row.notes_json) : null;
  } catch {
    notes = null;
  }
  return {
    id: toNumber(row.id),
    trigger: row.trigger,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    vehiclesSeen: row.vehicles_seen == null ? null : toNumber(row.vehicles_seen),
    previousCount: row.previous_count == null ? null : toNumber(row.previous_count),
    pagesFetched: row.pages_fetched == null ? null : toNumber(row.pages_fetched),
    extractionLayer: row.extraction_layer,
    pagination,
    error: row.error,
    notes,
    durationMs: row.duration_ms == null ? null : toNumber(row.duration_ms),
  };
}

export class WatcherDb {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    fs.mkdirSync(path.dirname(config.storage.dbPath), { recursive: true });
    this.db = new DatabaseSync(config.storage.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  close() {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  startPoll({ trigger, startedAt = nowIso() }) {
    const result = this.db
      .prepare('INSERT INTO polls (trigger, started_at, status) VALUES (?, ?, ?)')
      .run(trigger, startedAt, 'running');
    return toNumber(result.lastInsertRowid);
  }

  finishPoll(pollId, fields) {
    this.db
      .prepare(
        `UPDATE polls SET
           finished_at = ?, status = ?, vehicles_seen = ?, previous_count = ?,
           pages_fetched = ?, extraction_layer = ?, pagination_json = ?,
           error = ?, notes_json = ?, duration_ms = ?
         WHERE id = ?`,
      )
      .run(
        fields.finishedAt ?? nowIso(),
        fields.status,
        fields.vehiclesSeen ?? null,
        fields.previousCount ?? null,
        fields.pagesFetched ?? null,
        fields.extractionLayer ?? null,
        fields.pagination ? JSON.stringify(fields.pagination) : null,
        fields.error ?? null,
        fields.notes ? JSON.stringify(fields.notes) : null,
        fields.durationMs ?? null,
        pollId,
      );
  }

  getPoll(pollId) {
    return normalizePoll(this.db.prepare('SELECT * FROM polls WHERE id = ?').get(pollId));
  }

  latestPoll() {
    return normalizePoll(this.db.prepare('SELECT * FROM polls ORDER BY id DESC LIMIT 1').get());
  }

  latestSuccessfulPoll() {
    return normalizePoll(
      this.db.prepare("SELECT * FROM polls WHERE status = 'ok' ORDER BY id DESC LIMIT 1").get(),
    );
  }

  previousVehicleCount() {
    const poll = this.latestSuccessfulPoll();
    return poll?.vehiclesSeen ?? null;
  }

  recentPolls(limit = 10) {
    return this.db
      .prepare('SELECT * FROM polls ORDER BY id DESC LIMIT ?')
      .all(limit)
      .map(normalizePoll);
  }

  insertRawPage({ pollId, url, status, fetchedAt, htmlBytes, gzipBytes, sha256, path: filePath, layer }) {
    const result = this.db
      .prepare(
        `INSERT INTO raw_pages
           (poll_id, url, status, fetched_at, html_bytes, gzip_bytes, sha256, path, extraction_layer)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(pollId, url, status, fetchedAt, htmlBytes, gzipBytes, sha256, filePath, layer ?? null);
    return toNumber(result.lastInsertRowid);
  }

  getRawPage(id) {
    const row = this.db.prepare('SELECT * FROM raw_pages WHERE id = ?').get(id);
    if (!row) return null;
    return {
      id: toNumber(row.id),
      pollId: toNumber(row.poll_id),
      url: row.url,
      status: toNumber(row.status),
      fetchedAt: row.fetched_at,
      path: row.path,
      htmlBytes: toNumber(row.html_bytes),
      sha256: row.sha256,
      layer: row.extraction_layer,
    };
  }

  latestRawPages(limit = 20) {
    return this.db
      .prepare('SELECT * FROM raw_pages ORDER BY id DESC LIMIT ?')
      .all(limit)
      .map((row) => ({
        id: toNumber(row.id),
        pollId: toNumber(row.poll_id),
        url: row.url,
        status: toNumber(row.status),
        fetchedAt: row.fetched_at,
        path: row.path,
        htmlBytes: toNumber(row.html_bytes),
        gzipBytes: toNumber(row.gzip_bytes),
        sha256: row.sha256,
        layer: row.extraction_layer,
      }));
  }

  insertSnapshot({ pollId, vin, capturedAt, source, record }) {
    this.db
      .prepare(
        'INSERT INTO snapshots (poll_id, vin, captured_at, source, record_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(pollId, vin, capturedAt, source ?? null, JSON.stringify(record));
  }

  getAllVehicles() {
    return this.db
      .prepare('SELECT * FROM vehicles ORDER BY vin')
      .all()
      .map((row) => ({
        vin: row.vin,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        lastPollId: row.last_poll_id == null ? null : toNumber(row.last_poll_id),
        missingPolls: toNumber(row.missing_polls),
        removedAt: row.removed_at,
        record: JSON.parse(row.record_json),
      }));
  }

  upsertSighting({ vin, record, now, pollId }) {
    this.db
      .prepare(
        `INSERT INTO vehicles (vin, first_seen_at, last_seen_at, last_poll_id, missing_polls, removed_at, record_json)
         VALUES (?, ?, ?, ?, 0, NULL, ?)
         ON CONFLICT(vin) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           last_poll_id = excluded.last_poll_id,
           missing_polls = 0,
           removed_at = NULL,
           record_json = excluded.record_json`,
      )
      .run(vin, now, now, pollId, JSON.stringify(record));
  }

  bumpMissing({ vin }) {
    this.db.prepare('UPDATE vehicles SET missing_polls = missing_polls + 1 WHERE vin = ?').run(vin);
    const row = this.db.prepare('SELECT missing_polls FROM vehicles WHERE vin = ?').get(vin);
    return row ? toNumber(row.missing_polls) : 0;
  }

  markRemoved({ vin, now }) {
    this.db.prepare('UPDATE vehicles SET removed_at = ? WHERE vin = ?').run(now, vin);
  }

  insertEvent({ pollId = null, vin, type, createdAt = nowIso(), priority = 0, message, url = null, payload = {} }) {
    const result = this.db
      .prepare(
        `INSERT INTO events (poll_id, vin, type, created_at, priority, message, url, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(pollId, vin, type, createdAt, priority, message, url, JSON.stringify(payload));
    return toNumber(result.lastInsertRowid);
  }

  // The scheduler retries a failed sweep every 2/5/10 minutes, so a broken selector would
  // otherwise write a SCRAPE_FAILED row (and a desktop notification) on every attempt.
  // While the latest failure is still unresolved, fold the new attempt into it.
  recordScrapeFailure({ pollId = null, event }) {
    const now = nowIso();
    const previous = this.db
      .prepare("SELECT * FROM events WHERE type = 'SCRAPE_FAILED' ORDER BY id DESC LIMIT 1")
      .get();
    if (previous) {
      let payload = {};
      try {
        payload = JSON.parse(previous.payload_json || '{}');
      } catch {
        payload = {};
      }
      if (!payload.resolvedAt) {
        const attempts = (Number(payload.attempts) || 1) + 1;
        const merged = {
          ...payload,
          ...event.payload,
          attempts,
          firstFailedAt: payload.firstFailedAt || previous.created_at,
          firstFailureEventId: payload.firstFailureEventId ?? toNumber(previous.id),
          lastFailedAt: now,
          lastPollId: pollId,
        };
        this.db
          .prepare('UPDATE events SET message = ?, payload_json = ? WHERE id = ?')
          .run(
            `${event.message} (attempt ${attempts} since ${merged.firstFailedAt})`,
            JSON.stringify(merged),
            previous.id,
          );
        return { id: toNumber(previous.id), coalesced: true, attempts };
      }
    }

    const payload = {
      ...event.payload,
      attempts: 1,
      firstFailedAt: now,
      lastFailedAt: now,
      resolvedAt: null,
    };
    const id = this.insertEvent({ ...event, pollId, payload });
    return { id, coalesced: false, attempts: 1 };
  }

  resolveScrapeFailures({ pollId = null, now = nowIso() } = {}) {
    const rows = this.db
      .prepare("SELECT id, message, payload_json FROM events WHERE type = 'SCRAPE_FAILED' ORDER BY id")
      .all();
    let resolved = 0;
    for (const row of rows) {
      let payload = {};
      try {
        payload = JSON.parse(row.payload_json || '{}');
      } catch {
        payload = {};
      }
      if (payload.resolvedAt) continue;
      this.db
        .prepare('UPDATE events SET message = ?, payload_json = ? WHERE id = ?')
        .run(
          `${row.message} — recovered`,
          JSON.stringify({ ...payload, resolvedAt: now, resolvedByPollId: pollId }),
          row.id,
        );
      resolved += 1;
    }
    return resolved;
  }

  listEvents({
    sinceId = null,
    beforeId = null,
    limit = 100,
    offset = 0,
    types = null,
    includeDismissed = false,
    unseenOnly = false,
    ascending = false,
  } = {}) {
    let sql = 'SELECT * FROM events WHERE 1 = 1';
    const params = [];
    if (sinceId != null) {
      sql += ' AND id > ?';
      params.push(sinceId);
    }
    if (beforeId != null) {
      sql += ' AND id < ?';
      params.push(beforeId);
    }
    if (types && types.length) {
      sql += ` AND type IN (${types.map(() => '?').join(', ')})`;
      params.push(...types);
    }
    if (!includeDismissed) sql += ' AND dismissed_at IS NULL';
    if (unseenOnly) sql += ' AND seen_at IS NULL';
    sql += ` ORDER BY id ${ascending ? 'ASC' : 'DESC'} LIMIT ? OFFSET ?`;
    params.push(Math.max(1, Math.min(500, Number(limit) || 100)), Math.max(0, Number(offset) || 0));
    return this.db.prepare(sql).all(...params).map(normalizeEvent);
  }

  // Price/status/mileage events are permanent history (events are never pruned), so the
  // inventory listing can derive price-change history and days-since-change from them.
  inventoryChangeEvents() {
    return this.db
      .prepare(
        "SELECT * FROM events WHERE type IN ('PRICE_CHANGED', 'DISCOUNT_CHANGED', 'MSRP_CHANGED', 'STATUS_CHANGED', 'MILEAGE_CHANGED') ORDER BY id ASC",
      )
      .all()
      .map(normalizeEvent);
  }

  // The oldest retained snapshot per VIN gives the price the watcher first saw.
  firstSnapshotPrices() {
    const rows = this.db
      .prepare(
        `SELECT vin, record_json FROM snapshots
         WHERE id IN (SELECT MIN(id) FROM snapshots GROUP BY vin)`,
      )
      .all();
    const prices = new Map();
    for (const row of rows) {
      try {
        const record = JSON.parse(row.record_json);
        if (Number.isFinite(record.price)) prices.set(row.vin, record.price);
      } catch {
        // ignore unreadable snapshot rows
      }
    }
    return prices;
  }

  getEvent(id) {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id);
    return row ? normalizeEvent(row) : null;
  }

  unseenCount() {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM events WHERE seen_at IS NULL AND dismissed_at IS NULL')
      .get();
    return row ? toNumber(row.count) : 0;
  }

  summary() {
    const latest = this.db.prepare('SELECT id, created_at FROM events ORDER BY id DESC LIMIT 1').get();
    const counts = this.db.prepare('SELECT COUNT(*) AS total FROM events').get();
    return {
      unseenCount: this.unseenCount(),
      totalEvents: counts ? toNumber(counts.total) : 0,
      latestEventId: latest ? toNumber(latest.id) : 0,
      latestEventAt: latest ? latest.created_at : null,
      poll: this.latestPoll(),
    };
  }

  markSeen({ ids = null, all = false, now = nowIso() }) {
    if (all) {
      const result = this.db
        .prepare('UPDATE events SET seen_at = ? WHERE seen_at IS NULL AND dismissed_at IS NULL')
        .run(now);
      return toNumber(result.changes);
    }
    if (!Array.isArray(ids) || !ids.length) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const result = this.db
      .prepare(`UPDATE events SET seen_at = ? WHERE id IN (${placeholders}) AND seen_at IS NULL`)
      .run(now, ...ids.map(Number));
    return toNumber(result.changes);
  }

  dismiss({ ids, all = false, now = nowIso() }) {
    if (all) {
      const result = this.db
        .prepare(
          `UPDATE events SET dismissed_at = ?, seen_at = COALESCE(seen_at, ?)
           WHERE dismissed_at IS NULL`,
        )
        .run(now, now);
      return toNumber(result.changes);
    }
    if (!Array.isArray(ids) || !ids.length) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const result = this.db
      .prepare(
        `UPDATE events SET dismissed_at = ?, seen_at = COALESCE(seen_at, ?)
         WHERE id IN (${placeholders}) AND dismissed_at IS NULL`,
      )
      .run(now, now, ...ids.map(Number));
    return toNumber(result.changes);
  }

  stats() {
    const vehicleRows = this.db
      .prepare('SELECT COUNT(*) AS count FROM vehicles WHERE removed_at IS NULL')
      .get();
    const snapshotRows = this.db.prepare('SELECT COUNT(*) AS count FROM snapshots').get();
    const eventRows = this.db.prepare('SELECT COUNT(*) AS count FROM events').get();
    return {
      vehicles: vehicleRows ? toNumber(vehicleRows.count) : 0,
      snapshots: snapshotRows ? toNumber(snapshotRows.count) : 0,
      events: eventRows ? toNumber(eventRows.count) : 0,
      unseen: this.unseenCount(),
    };
  }

  prune({ snapshotCutoff, rawCutoff }) {
    const snapshots = this.db.prepare('DELETE FROM snapshots WHERE captured_at < ?').run(snapshotCutoff);
    const rawRows = this.db.prepare('SELECT path FROM raw_pages WHERE fetched_at < ?').all(rawCutoff);
    this.db.prepare('DELETE FROM raw_pages WHERE fetched_at < ?').run(rawCutoff);
    return {
      snapshotsDeleted: toNumber(snapshots.changes),
      rawRowsDeleted: rawRows.length,
      rawPaths: rawRows.map((row) => row.path),
    };
  }
}
