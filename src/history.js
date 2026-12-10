import { computeTrimmedMedianDiscount, inventoryRow, needsPriceReview } from './inventory.js';
import { localDayKey, localDayRangeUtc } from './util.js';

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function dbAll(db, sql, params = []) {
  const stmt = db.prepare(sql);
  if (typeof stmt.bind === 'function') {
    const res = await stmt.bind(...params).all();
    return res?.results || [];
  }
  return stmt.all(...params);
}

export async function dbFirst(db, sql, params = []) {
  const stmt = db.prepare(sql);
  if (typeof stmt.bind === 'function') {
    return (await stmt.bind(...params).first()) || null;
  }
  return stmt.get(...params) || null;
}

export async function dbRun(db, sql, params = []) {
  const stmt = db.prepare(sql);
  if (typeof stmt.bind === 'function') {
    return stmt.bind(...params).run();
  }
  return stmt.run(...params);
}

function normalizeDateBound(raw, endOfDay = false) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return endOfDay ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
  }
  return s;
}

export async function queryPriceLog(
  db,
  { siteId = 'all', from = null, to = null, q = '', limit = 100, offset = 0, hasSiteColumn = true } = {},
) {
  const clauses = ["type = 'PRICE_CHANGED'"];
  const params = [];

  if (hasSiteColumn && siteId && siteId !== 'all') {
    clauses.push('site_id = ?');
    params.push(siteId);
  }
  const fromIso = normalizeDateBound(from, false);
  if (fromIso) {
    clauses.push('created_at >= ?');
    params.push(fromIso);
  }
  const toIso = normalizeDateBound(to, true);
  if (toIso) {
    clauses.push('created_at <= ?');
    params.push(toIso);
  }
  const needle = String(q || '').trim().toLowerCase();
  if (needle) {
    clauses.push('(LOWER(vin) LIKE ? OR LOWER(message) LIKE ? OR LOWER(COALESCE(payload_json, \'\')) LIKE ?)');
    const like = `%${needle}%`;
    params.push(like, like, like);
  }

  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const where = clauses.join(' AND ');

  const countRow = await dbFirst(db, `SELECT COUNT(*) AS total FROM events WHERE ${where}`, params);
  const rows = await dbAll(
    db,
    `SELECT * FROM events WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, safeLimit, safeOffset],
  );

  const items = rows.map((row) => {
    const payload = parseJson(row.payload_json, {});
    const price = payload.price || {};
    const oldPrice = price.old != null ? Number(price.old) : null;
    const newPrice = price.new != null ? Number(price.new) : null;
    const delta =
      price.delta != null
        ? Number(price.delta)
        : oldPrice != null && newPrice != null
          ? newPrice - oldPrice
          : null;
    const deltaPct =
      oldPrice != null && oldPrice > 0 && delta != null
        ? Math.round((delta / oldPrice) * 1000) / 10
        : null;

    return {
      id: Number(row.id),
      siteId: row.site_id || 'giles',
      vin: row.vin,
      title:
        [payload.year, payload.make, payload.model, payload.trim].filter(Boolean).join(' ') ||
        payload.title ||
        row.vin,
      year: payload.year ?? null,
      make: payload.make ?? null,
      model: payload.model ?? null,
      trim: payload.trim ?? null,
      stock: payload.stock ?? null,
      oldPrice,
      newPrice,
      delta,
      deltaPct,
      createdAt: row.created_at,
      url: row.url || payload.url || null,
    };
  });

  return {
    items,
    total: Number(countRow?.total || 0),
    limit: safeLimit,
    offset: safeOffset,
  };
}

export async function querySoldLog(
  db,
  { siteId = 'all', from = null, to = null, q = '', limit = 100, offset = 0, hasSiteColumn = true } = {},
) {
  const clauses = ['removed_at IS NOT NULL'];
  const params = [];

  if (hasSiteColumn && siteId && siteId !== 'all') {
    clauses.push('site_id = ?');
    params.push(siteId);
  }
  const fromIso = normalizeDateBound(from, false);
  if (fromIso) {
    clauses.push('removed_at >= ?');
    params.push(fromIso);
  }
  const toIso = normalizeDateBound(to, true);
  if (toIso) {
    clauses.push('removed_at <= ?');
    params.push(toIso);
  }
  const needle = String(q || '').trim().toLowerCase();
  if (needle) {
    clauses.push('(LOWER(vin) LIKE ? OR LOWER(record_json) LIKE ?)');
    const like = `%${needle}%`;
    params.push(like, like);
  }

  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const where = clauses.join(' AND ');

  const countRow = await dbFirst(db, `SELECT COUNT(*) AS total FROM vehicles WHERE ${where}`, params);
  const rows = await dbAll(
    db,
    `SELECT * FROM vehicles WHERE ${where} ORDER BY removed_at DESC, vin ASC LIMIT ? OFFSET ?`,
    [...params, safeLimit, safeOffset],
  );

  const items = rows.map((row) => {
    const record = parseJson(row.record_json, {});
    return {
      siteId: row.site_id || 'giles',
      vin: row.vin,
      title:
        [record.year, record.make, record.model, record.trim].filter(Boolean).join(' ') ||
        record.title ||
        row.vin,
      year: record.year ?? null,
      make: record.make ?? null,
      model: record.model ?? null,
      trim: record.trim ?? null,
      stock: record.stock ?? null,
      condition: record.condition ?? null,
      lastPrice: record.price ?? null,
      msrp: record.msrp ?? null,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      removedAt: row.removed_at,
      url: record.detailUrl || null,
    };
  });

  return {
    items,
    total: Number(countRow?.total || 0),
    limit: safeLimit,
    offset: safeOffset,
  };
}

async function resolveVinByStock(db, { siteId, stock, hasSiteColumn }) {
  const cleanStock = String(stock || '').trim().toLowerCase();
  if (!cleanStock) return null;
  const like = `%${cleanStock}%`;
  const vehicleSql = hasSiteColumn
    ? 'SELECT vin, record_json FROM vehicles WHERE site_id = ? AND LOWER(record_json) LIKE ? ORDER BY last_seen_at DESC'
    : 'SELECT vin, record_json FROM vehicles WHERE LOWER(record_json) LIKE ? ORDER BY last_seen_at DESC';
  const vehicleRows = await dbAll(db, vehicleSql, hasSiteColumn ? [siteId, like] : [like]);
  for (const row of vehicleRows) {
    const rec = parseJson(row.record_json, {});
    if (String(rec.stock || '').trim().toLowerCase() === cleanStock) {
      return row.vin;
    }
  }
  const snapSql = hasSiteColumn
    ? 'SELECT vin, stock, record_json FROM snapshots WHERE site_id = ? AND (LOWER(COALESCE(stock, \'\')) = ? OR LOWER(record_json) LIKE ?) ORDER BY captured_at DESC LIMIT 20'
    : 'SELECT vin, stock, record_json FROM snapshots WHERE (LOWER(COALESCE(stock, \'\')) = ? OR LOWER(record_json) LIKE ?) ORDER BY captured_at DESC LIMIT 20';
  const snapRows = await dbAll(db, snapSql, hasSiteColumn ? [siteId, cleanStock, like] : [cleanStock, like]);
  for (const row of snapRows) {
    const rec = parseJson(row.record_json, {});
    const rowStock = String(row.stock || rec.stock || '').trim().toLowerCase();
    if (rowStock === cleanStock) {
      return row.vin;
    }
  }
  return null;
}

export async function queryVehicleHistory(
  db,
  { siteId = 'giles', vin = null, stock = null, hasSiteColumn = true, newSourceIds = ['new'] } = {},
) {
  let cleanVin = String(vin || '').trim().toUpperCase();
  if (!cleanVin && stock) {
    cleanVin = (await resolveVinByStock(db, { siteId, stock, hasSiteColumn })) || '';
  }
  if (!cleanVin) return null;

  const vehicleSql = hasSiteColumn
    ? 'SELECT * FROM vehicles WHERE site_id = ? AND vin = ?'
    : 'SELECT * FROM vehicles WHERE vin = ?';
  const vehicleParams = hasSiteColumn ? [siteId, cleanVin] : [cleanVin];
  const vehicleRow = await dbFirst(db, vehicleSql, vehicleParams);

  const eventsSql = hasSiteColumn
    ? 'SELECT * FROM events WHERE site_id = ? AND vin = ? ORDER BY created_at ASC, id ASC'
    : 'SELECT * FROM events WHERE vin = ? ORDER BY created_at ASC, id ASC';
  const eventRows = await dbAll(db, eventsSql, vehicleParams);

  const snapshotsSql = hasSiteColumn
    ? 'SELECT * FROM snapshots WHERE site_id = ? AND vin = ? ORDER BY captured_at ASC, id ASC'
    : 'SELECT * FROM snapshots WHERE vin = ? ORDER BY captured_at ASC, id ASC';
  const snapshotRows = await dbAll(db, snapshotsSql, vehicleParams);

  const notesRows = await dbAll(
    db,
    'SELECT * FROM notes WHERE site_id = ? AND vin = ? ORDER BY created_at DESC, id DESC',
    [siteId, cleanVin],
  );
  const marketplaceRow = await dbFirst(
    db,
    'SELECT * FROM marketplace_listings WHERE site_id = ? AND vin = ?',
    [siteId, cleanVin],
  );

  const events = eventRows.map((row) => ({
    id: Number(row.id),
    type: row.type,
    createdAt: row.created_at,
    message: row.message,
    url: row.url || null,
    payload: parseJson(row.payload_json, {}),
  }));

  const snapshots = snapshotRows.map((row) => {
    const record = parseJson(row.record_json, {});
    return {
      id: Number(row.id),
      pollId: Number(row.poll_id),
      capturedAt: row.captured_at,
      price: row.price != null ? Number(row.price) : record.price ?? null,
      msrp: row.msrp != null ? Number(row.msrp) : record.msrp ?? null,
      discount: row.discount != null ? Number(row.discount) : record.discount ?? null,
      status: row.status ?? (record.stock ? record.status ?? null : 'In Transit'),
      stock: row.stock ?? record.stock ?? null,
      condition: record.condition ?? null,
    };
  });

  const timeline = [];
  const eventTimestamps = new Set();
  for (const ev of events) {
    eventTimestamps.add(ev.createdAt);
    timeline.push({
      kind: 'event',
      id: ev.id,
      at: ev.createdAt,
      type: ev.type,
      message: ev.message,
      payload: ev.payload,
    });
  }
  let prevSnap = null;
  for (const snap of snapshots) {
    const changed =
      prevSnap &&
      (prevSnap.price !== snap.price ||
        prevSnap.status !== snap.status ||
        prevSnap.stock !== snap.stock ||
        prevSnap.condition !== snap.condition);
    if (changed && !eventTimestamps.has(snap.capturedAt)) {
      timeline.push({
        kind: 'snapshot',
        at: snap.capturedAt,
        price: snap.price,
        msrp: snap.msrp,
        discount: snap.discount,
        status: snap.status,
        stock: snap.stock,
        condition: snap.condition,
        prevPrice: prevSnap.price,
        prevStatus: prevSnap.status,
        prevStock: prevSnap.stock,
        prevCondition: prevSnap.condition,
      });
    }
    prevSnap = snap;
  }
  if (vehicleRow?.removed_at && !events.some((ev) => ev.type === 'REMOVED_OR_SOLD')) {
    timeline.push({
      kind: 'event',
      at: vehicleRow.removed_at,
      type: 'REMOVED_OR_SOLD',
      message: 'Removed or sold',
      payload: {},
    });
  }
  timeline.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  let vehicle = null;
  if (vehicleRow) {
    const shaped = inventoryRow(
      {
        vin: vehicleRow.vin,
        firstSeenAt: vehicleRow.first_seen_at,
        lastSeenAt: vehicleRow.last_seen_at,
        removedAt: vehicleRow.removed_at,
        record: parseJson(vehicleRow.record_json, {}),
      },
      { newSourceIds, changes: events },
    );
    vehicle = { ...shaped, removedAt: vehicleRow.removed_at || null };
  }

  return {
    ok: true,
    siteId,
    vin: cleanVin,
    vehicle,
    events,
    snapshots,
    timeline,
    notes: notesRows.map((n) => ({
      id: Number(n.id),
      siteId: n.site_id,
      vin: n.vin,
      body: n.body,
      createdAt: n.created_at,
      updatedAt: n.updated_at,
    })),
    marketplace: marketplaceRow
      ? {
          siteId: marketplaceRow.site_id,
          vin: marketplaceRow.vin,
          fbPrice: marketplaceRow.fb_price != null ? Number(marketplaceRow.fb_price) : null,
          fbUrl: marketplaceRow.fb_url || null,
          updatedAt: marketplaceRow.updated_at,
        }
      : null,
  };
}

function reversePostDayEvents(record, eventsDesc) {
  if (!eventsDesc || !eventsDesc.length) return record;
  const copy = { ...record };
  for (const ev of eventsDesc) {
    const p = parseJson(ev.payload_json, {});
    if (ev.type === 'PRICE_CHANGED' && p.price && 'old' in p.price) {
      copy.price = p.price.old;
      if (p.price.old != null) copy.priceText = `$${Number(p.price.old).toLocaleString('en-US')}`;
    } else if (ev.type === 'MSRP_CHANGED' && p.msrpChange && 'old' in p.msrpChange) {
      copy.msrp = p.msrpChange.old;
    } else if (ev.type === 'DISCOUNT_CHANGED' && p.discountChange && 'old' in p.discountChange) {
      copy.discount = p.discountChange.old;
    } else if (ev.type === 'STATUS_CHANGED') {
      if (p.status && 'old' in p.status) copy.status = p.status.old;
      if (p.stockChange && 'old' in p.stockChange) copy.stock = p.stockChange.old || null;
      if (p.conditionChange && 'old' in p.conditionChange) copy.condition = p.conditionChange.old;
      if (p.sourcesChange && 'old' in p.sourcesChange) copy.sources = p.sourcesChange.old;
      if (p.groupChange && 'old' in p.groupChange && !p.conditionChange && !p.sourcesChange) {
        if (p.groupChange.old === 'new') {
          copy.condition = 'New';
          copy.sources = ['new'];
        } else if (p.groupChange.old === 'loaner') {
          copy.condition = 'Loaner';
        } else if (p.groupChange.old === 'pre-owned') {
          copy.condition = 'Used';
        }
      }
    } else if (ev.type === 'MILEAGE_CHANGED' && p.mileage && 'old' in p.mileage) {
      copy.mileage = p.mileage.old;
    }
  }
  return copy;
}

async function loadInventoryRowsAsOfDate(
  db,
  { siteId = 'giles', day, newSourceIds = ['new'], hasSiteColumn = true } = {},
) {
  const { startIso, endIso } = localDayRangeUtc(day);
  const nowMs = Date.parse(endIso);
  const today = localDayKey(new Date());

  const snapRows = hasSiteColumn
    ? await dbAll(
        db,
        `SELECT * FROM snapshots WHERE site_id = ? AND captured_at >= ? AND captured_at <= ?
         AND id IN (SELECT MAX(id) FROM snapshots WHERE site_id = ? AND captured_at >= ? AND captured_at <= ? GROUP BY vin)`,
        [siteId, startIso, endIso, siteId, startIso, endIso],
      )
    : await dbAll(
        db,
        `SELECT * FROM snapshots WHERE captured_at >= ? AND captured_at <= ?
         AND id IN (SELECT MAX(id) FROM snapshots WHERE captured_at >= ? AND captured_at <= ? GROUP BY vin)`,
        [startIso, endIso, startIso, endIso],
      );

  if (snapRows.length) {
    return {
      source: 'snapshots',
      rows: snapRows.map((row) =>
        inventoryRow(
          {
            vin: row.vin,
            firstSeenAt: row.captured_at,
            lastSeenAt: row.captured_at,
            record: parseJson(row.record_json, {}),
          },
          { newSourceIds, nowMs },
        ),
      ),
    };
  }

  if (day >= today) {
    const vehRows = hasSiteColumn
      ? await dbAll(db, 'SELECT * FROM vehicles WHERE site_id = ? AND removed_at IS NULL', [siteId])
      : await dbAll(db, 'SELECT * FROM vehicles WHERE removed_at IS NULL', []);
    return {
      source: 'current',
      rows: vehRows.map((row) =>
        inventoryRow(
          {
            vin: row.vin,
            firstSeenAt: row.first_seen_at,
            lastSeenAt: row.last_seen_at,
            record: parseJson(row.record_json, {}),
          },
          { newSourceIds, nowMs },
        ),
      ),
    };
  }

  const vehRows = hasSiteColumn
    ? await dbAll(
        db,
        `SELECT * FROM vehicles
         WHERE site_id = ? AND first_seen_at <= ? AND (removed_at IS NULL OR removed_at > ?)`,
        [siteId, endIso, endIso],
      )
    : await dbAll(
        db,
        `SELECT * FROM vehicles
         WHERE first_seen_at <= ? AND (removed_at IS NULL OR removed_at > ?)`,
        [endIso, endIso],
      );

  if (!vehRows.length) {
    return { source: 'none', rows: [] };
  }

  const lastPollOnDay = hasSiteColumn
    ? await dbFirst(
        db,
        `SELECT started_at, finished_at FROM polls
         WHERE site_id = ? AND status = 'ok' AND finished_at >= ? AND finished_at <= ?
         ORDER BY id DESC LIMIT 1`,
        [siteId, startIso, endIso],
      )
    : await dbFirst(
        db,
        `SELECT started_at, finished_at FROM polls
         WHERE status = 'ok' AND finished_at >= ? AND finished_at <= ?
         ORDER BY id DESC LIMIT 1`,
        [startIso, endIso],
      );

  const priorSnapRows = hasSiteColumn
    ? await dbAll(
        db,
        `SELECT * FROM snapshots WHERE site_id = ? AND captured_at < ?
         AND id IN (SELECT MAX(id) FROM snapshots WHERE site_id = ? AND captured_at < ? GROUP BY vin)`,
        [siteId, startIso, siteId, startIso],
      )
    : await dbAll(
        db,
        `SELECT * FROM snapshots WHERE captured_at < ?
         AND id IN (SELECT MAX(id) FROM snapshots WHERE captured_at < ? GROUP BY vin)`,
        [startIso, startIso],
      );
  const priorSnapByVin = new Map(priorSnapRows.map((r) => [r.vin, r]));

  const postEventRows = hasSiteColumn
    ? await dbAll(
        db,
        `SELECT vin, type, payload_json FROM events
         WHERE site_id = ? AND created_at > ?
           AND type IN ('PRICE_CHANGED', 'MSRP_CHANGED', 'DISCOUNT_CHANGED', 'STATUS_CHANGED', 'MILEAGE_CHANGED')
         ORDER BY created_at DESC, id DESC`,
        [siteId, endIso],
      )
    : await dbAll(
        db,
        `SELECT vin, type, payload_json FROM events
         WHERE created_at > ?
           AND type IN ('PRICE_CHANGED', 'MSRP_CHANGED', 'DISCOUNT_CHANGED', 'STATUS_CHANGED', 'MILEAGE_CHANGED')
         ORDER BY created_at DESC, id DESC`,
        [endIso],
      );
  const postEventsByVin = new Map();
  for (const ev of postEventRows) {
    const list = postEventsByVin.get(ev.vin);
    if (list) list.push(ev);
    else postEventsByVin.set(ev.vin, [ev]);
  }

  const rows = [];
  for (const row of vehRows) {
    if (lastPollOnDay && row.removed_at && row.last_seen_at < startIso) {
      continue;
    }
    const priorSnap = priorSnapByVin.get(row.vin);
    const baseRecord = priorSnap
      ? parseJson(priorSnap.record_json, {})
      : reversePostDayEvents(parseJson(row.record_json, {}), postEventsByVin.get(row.vin));
    rows.push(
      inventoryRow(
        {
          vin: row.vin,
          firstSeenAt: row.first_seen_at,
          lastSeenAt: priorSnap ? priorSnap.captured_at : row.last_seen_at,
          record: baseRecord,
        },
        { newSourceIds, nowMs },
      ),
    );
  }
  return { source: 'reconstructed', rows };
}

function daysBetweenIso(startIso, endMs) {
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, Math.floor((endMs - startMs) / 86_400_000));
}

export async function queryDailySummary(
  db,
  { date, sites = [{ id: 'giles', shortLabel: 'Giles', allowanceDeduction: 0 }], hasSiteColumn = true } = {},
) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
    ? String(date)
    : localDayKey(new Date());
  const { startIso, endIso } = localDayRangeUtc(day);

  const eventRows = await dbAll(
    db,
    'SELECT * FROM events WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC',
    [startIso, endIso],
  );
  const events = eventRows.map((row) => ({
    id: Number(row.id),
    siteId: row.site_id || 'giles',
    vin: row.vin,
    type: row.type,
    createdAt: row.created_at,
    message: row.message,
    url: row.url || null,
    payload: parseJson(row.payload_json, {}),
  }));

  const arrivals = events.filter((e) => e.type === 'NEW_LISTING');
  const sold = events.filter((e) => e.type === 'REMOVED_OR_SOLD');
  const priceChanges = events.filter((e) => e.type === 'PRICE_CHANGED');

  const storeCounts = [];
  const medianDiscounts = [];
  const stalePreOwned = [];

  for (const site of sites) {
    if (!hasSiteColumn && site.id !== 'giles') continue;
    const { rows, source } = await loadInventoryRowsAsOfDate(db, {
      siteId: site.id,
      day,
      newSourceIds: site.newSourceIds || ['new'],
      hasSiteColumn,
    });

    const newRows = rows.filter((r) => r.group === 'new');
    const loanerRows = rows.filter((r) => r.group === 'loaner');
    const preOwnedRows = rows.filter((r) => r.group === 'pre-owned');
    const inTransitCount = rows.filter((r) => r.status === 'In Transit').length;

    storeCounts.push({
      siteId: site.id,
      label: site.shortLabel || site.id,
      total: rows.length,
      new: newRows.filter((r) => r.status !== 'In Transit').length,
      loaner: loanerRows.filter((r) => r.status !== 'In Transit').length,
      preOwned: preOwnedRows.filter((r) => r.status !== 'In Transit').length,
      inTransit: inTransitCount,
      source,
    });

    for (const year of [2026, 2027]) {
      for (const model of ['XC40', 'XC60', 'XC90']) {
        const pool = newRows.filter(
          (r) => Number(r.year) === year && String(r.model || '').toUpperCase().includes(model),
        );
        const stats = computeTrimmedMedianDiscount(pool, { allowance: site.allowanceDeduction || 0 });
        medianDiscounts.push({
          siteId: site.id,
          label: site.shortLabel || site.id,
          year,
          model,
          ...stats,
        });
      }
    }

    if (site.id === 'giles') {
      // Price review follows the last recorded price change, not the first sighting. A used
      // unit is only flagged when its PRICE_CHANGED event is actually 6+ days old on this day.
      const lastPriceChanges = await dbAll(
        db,
        hasSiteColumn
          ? `SELECT vin, MAX(created_at) AS last_at FROM events
             WHERE site_id = ? AND type = 'PRICE_CHANGED' AND created_at <= ?
             GROUP BY vin`
          : `SELECT vin, MAX(created_at) AS last_at FROM events
             WHERE type = 'PRICE_CHANGED' AND created_at <= ?
             GROUP BY vin`,
        hasSiteColumn ? [site.id, endIso] : [endIso],
      );
      const lastPriceChangeByVin = new Map(lastPriceChanges.map((row) => [row.vin, row.last_at]));
      const dayEndMs = Date.parse(endIso);
      for (const r of preOwnedRows) {
        const lastAt = lastPriceChangeByVin.get(r.vin);
        const days = daysBetweenIso(lastAt, dayEndMs);
        if (needsPriceReview({ group: r.group, daysSincePriceChange: days })) {
          stalePreOwned.push({ ...r, lastPriceChangeAt: lastAt, daysSincePriceChange: days });
        }
      }
    }
  }

  return {
    ok: true,
    date: day,
    storeCounts,
    arrivals,
    sold,
    priceChanges: {
      giles: priceChanges.filter((e) => e.siteId === 'giles'),
      competitors: priceChanges.filter((e) => e.siteId !== 'giles'),
    },
    medianDiscounts,
    stalePreOwned,
  };
}

export async function buildInventoryAtDate(
  db,
  { siteId = 'giles', date, newSourceIds = ['new'], hasSiteColumn = true } = {},
) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
    ? String(date)
    : localDayKey(new Date());
  const { rows: shaped, source } = await loadInventoryRowsAsOfDate(db, {
    siteId,
    day,
    newSourceIds,
    hasSiteColumn,
  });

  const newVehicles = shaped.filter((r) => r.group === 'new');
  const loaners = shaped.filter((r) => r.group === 'loaner');
  const preOwned = shaped.filter((r) => r.group === 'pre-owned');
  const unknown = shaped.filter((r) => r.group === 'unknown');

  return {
    siteId,
    date: day,
    source,
    generatedAt: new Date().toISOString(),
    counts: {
      total: shaped.length,
      new: newVehicles.length,
      loaner: loaners.length,
      preOwned: preOwned.length,
      unknown: unknown.length,
      inTransit: shaped.filter((r) => r.status === 'In Transit').length,
    },
    new: newVehicles,
    loaner: loaners,
    preOwned,
    unknown,
  };
}

export async function listNotes(db, { siteId = 'giles', vin = null } = {}) {
  const rows = vin
    ? await dbAll(db, 'SELECT * FROM notes WHERE site_id = ? AND vin = ? ORDER BY created_at DESC, id DESC', [
        siteId,
        String(vin).trim().toUpperCase(),
      ])
    : await dbAll(db, 'SELECT * FROM notes WHERE site_id = ? AND vin IS NULL ORDER BY created_at DESC, id DESC', [
        siteId,
      ]);
  return rows.map((r) => ({
    id: Number(r.id),
    siteId: r.site_id,
    vin: r.vin || null,
    body: r.body,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function addNote(db, { siteId = 'giles', vin = null, body }) {
  const now = new Date().toISOString();
  const cleanVin = vin ? String(vin).trim().toUpperCase() : null;
  await dbRun(
    db,
    'INSERT INTO notes (site_id, vin, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    [siteId, cleanVin, String(body).trim(), now, now],
  );
  return listNotes(db, { siteId, vin: cleanVin });
}

export async function removeNote(db, { id, siteId = 'giles' }) {
  await dbRun(db, 'DELETE FROM notes WHERE id = ? AND site_id = ?', [Number(id), siteId]);
}

export async function listMarketplace(db, { siteId = 'giles' } = {}) {
  const rows = await dbAll(db, 'SELECT * FROM marketplace_listings WHERE site_id = ? ORDER BY updated_at DESC', [
    siteId,
  ]);
  return rows.map((r) => ({
    siteId: r.site_id,
    vin: r.vin,
    fbPrice: r.fb_price != null ? Number(r.fb_price) : null,
    fbUrl: r.fb_url || null,
    updatedAt: r.updated_at,
  }));
}

export async function upsertMarketplace(db, { siteId = 'giles', vin, fbPrice = null, fbUrl = null }) {
  const now = new Date().toISOString();
  const cleanVin = String(vin).trim().toUpperCase();
  await dbRun(
    db,
    `INSERT INTO marketplace_listings (site_id, vin, fb_price, fb_url, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(site_id, vin) DO UPDATE SET
       fb_price = excluded.fb_price,
       fb_url = excluded.fb_url,
       updated_at = excluded.updated_at`,
    [siteId, cleanVin, fbPrice != null ? Number(fbPrice) : null, fbUrl || null, now],
  );
}

export async function removeMarketplace(db, { siteId = 'giles', vin }) {
  await dbRun(db, 'DELETE FROM marketplace_listings WHERE site_id = ? AND vin = ?', [
    siteId,
    String(vin).trim().toUpperCase(),
  ]);
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function priceLogCsv(items) {
  const headers = ['createdAt', 'siteId', 'vin', 'title', 'stock', 'oldPrice', 'newPrice', 'delta', 'deltaPct', 'url'];
  const lines = [headers.join(',')];
  for (const item of items || []) {
    lines.push(headers.map((h) => csvCell(item[h])).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function soldLogCsv(items) {
  const headers = ['removedAt', 'siteId', 'vin', 'title', 'stock', 'condition', 'lastPrice', 'msrp', 'firstSeenAt', 'lastSeenAt', 'url'];
  const lines = [headers.join(',')];
  for (const item of items || []) {
    lines.push(headers.map((h) => csvCell(item[h])).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function dailySummaryCsv(summary, { siteId = null } = {}) {
  const date = summary?.date || '';
  const allPriceChanges = [
    ...(summary?.priceChanges?.giles || []),
    ...(summary?.priceChanges?.competitors || []),
  ];
  const allEvents = [
    ...(summary?.arrivals || []),
    ...(summary?.sold || []),
    ...allPriceChanges,
  ];
  const storeRows = (summary?.storeCounts || []).filter(
    (sc) => !siteId || siteId === 'all' || sc.siteId === siteId,
  );
  const filteredEvents = allEvents
    .filter((e) => !siteId || siteId === 'all' || (e.siteId || 'giles') === siteId)
    .sort((a, b) => {
      const cmp = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
      return cmp !== 0 ? cmp : Number(b.id || 0) - Number(a.id || 0);
    });

  const summaryHeaders = [
    'date',
    'siteId',
    'store',
    'total',
    'new',
    'demo',
    'used',
    'inTransit',
    'arrivals',
    'sold',
    'priceChanges',
    'source',
  ];
  const lines = [summaryHeaders.join(',')];
  for (const sc of storeRows) {
    const arrivalsCount = (summary?.arrivals || []).filter((e) => (e.siteId || 'giles') === sc.siteId).length;
    const soldCount = (summary?.sold || []).filter((e) => (e.siteId || 'giles') === sc.siteId).length;
    const priceChangesCount = allPriceChanges.filter((e) => (e.siteId || 'giles') === sc.siteId).length;
    lines.push(
      [
        date,
        sc.siteId,
        sc.label || sc.siteId,
        sc.total ?? 0,
        sc.new ?? 0,
        sc.loaner ?? 0,
        sc.preOwned ?? 0,
        sc.inTransit ?? 0,
        arrivalsCount,
        soldCount,
        priceChangesCount,
        sc.source || '',
      ]
        .map(csvCell)
        .join(','),
    );
  }

  lines.push('');
  const eventHeaders = ['eventType', 'createdAt', 'siteId', 'vin', 'message', 'url'];
  lines.push(eventHeaders.join(','));
  for (const ev of filteredEvents) {
    lines.push(
      [ev.type, ev.createdAt, ev.siteId || 'giles', ev.vin, ev.message, ev.url || '']
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
