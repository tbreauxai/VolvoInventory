const TYPE_META = {
  NEW_LISTING: { label: 'New listing', cls: 'new' },
  STATUS_CHANGED: { label: 'Status', cls: 'status' },
  PRICE_CHANGED: { label: 'Price', cls: 'price' },
  DISCOUNT_CHANGED: { label: 'Discount', cls: 'price' },
  MSRP_CHANGED: { label: 'MSRP', cls: 'price' },
  REMOVED_OR_SOLD: { label: 'Sold / removed', cls: 'removed' },
  MILEAGE_CHANGED: { label: 'Mileage', cls: 'mileage' },
  SCRAPE_FAILED: { label: 'Scrape failure', cls: 'failed' },
  BASELINE_RESET: { label: 'Baseline reset', cls: 'baseline' },
};

const FEED_FILTER_GROUPS = [
  { key: 'ALL', label: 'All', types: null },
  { key: 'PRICE', label: 'Price', types: ['PRICE_CHANGED', 'DISCOUNT_CHANGED', 'MSRP_CHANGED'] },
  { key: 'SOLD', label: 'Sold', types: ['REMOVED_OR_SOLD'] },
  { key: 'ARRIVALS', label: 'Arrivals', types: ['NEW_LISTING'] },
  { key: 'STATUS', label: 'Status', types: ['STATUS_CHANGED', 'MILEAGE_CHANGED'] },
];

const state = {
  items: [],
  unseen: 0,
  filter: 'ALL',
  health: null,
  inventory: null,
  searchQuery: '',
  loading: false,
  error: null,
  cacheUsedAt: null,
  lastApiError: null,
  sitesCacheUsedAt: null,
  sitesError: null,
  pollVersion: null,
  sites: [],
  siteId: 'giles',
  view: 'manager',
  previousView: 'manager',
  vehiclePage: { siteId: 'giles', vin: null, stock: null },
  storeTab: 'overview',
  managerStores: { giles: null, 'baton-rouge': null, bergeron: null },
  managerYear: null,
  managerModel: 'XC90',
  feedHasMore: false,
  inventoryDate: '',
  preOwnedFeeMode: 'inclusive',
  marketplaceByVin: new Map(),
  priceLog: { from: '', to: '', q: '', offset: 0, limit: 100, total: 0, items: [] },
  soldLog: { from: '', to: '', q: '', offset: 0, limit: 100, total: 0, items: [] },
};

const pull = { running: false, message: '', timer: null };

function currentSite() {
  return state.sites.find((site) => site.id === state.siteId) || null;
}

// Every API call carries the store, so one dashboard can hold the home store and its
// competitors without mixing their VINs.
function withSite(path) {
  const url = new URL(path, window.location.origin);
  url.searchParams.set('site', state.siteId);
  return `${url.pathname}${url.search}`;
}

const $ = (id) => document.getElementById(id);
const IS_LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(window.location.hostname);
const FALLBACK_SITES = IS_LOCAL_HOST
  ? [{ id: 'giles', label: 'Giles Volvo Cars', shortLabel: 'Giles', role: 'home', method: 'crawl', status: 'live' }]
  : [
      { id: 'giles', label: 'Giles Volvo Cars Lafayette', shortLabel: 'Giles', role: 'home', method: 'crawl', status: 'live' },
      { id: 'baton-rouge', label: 'Volvo Cars Baton Rouge', shortLabel: 'Baton Rouge', role: 'competitor', method: 'capture', status: 'blocked' },
      { id: 'bergeron', label: 'Bergeron Volvo Cars', shortLabel: 'Bergeron', role: 'competitor', method: 'capture', status: 'blocked' },
    ];

function vehicleRouteUrl(siteId, vin, stock = null) {
  const site = encodeURIComponent(siteId || state.siteId || 'giles');
  if (vin) return `/vehicle?site=${site}&vin=${encodeURIComponent(vin)}`;
  if (stock) return `/vehicle/${encodeURIComponent(stock)}?site=${site}`;
  return '/';
}

function externalWebsiteLink(label, url, { className = '' } = {}) {
  if (!url) return label;
  return el('a', {
    ...(className ? { className } : {}),
    href: url,
    target: '_blank',
    rel: 'noopener noreferrer',
    textContent: label,
  });
}

function vehicleLink(label, siteId, vin, { className = '', stock = null } = {}) {
  if (!vin && !stock) return label;
  const link = el('a', {
    ...(className ? { className } : {}),
    href: vehicleRouteUrl(siteId, vin, stock),
    textContent: label,
  });
  link.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    void openVehiclePage({ siteId: siteId || state.siteId || 'giles', vin, stock, push: true });
  });
  return link;
}
const numberFmt = new Intl.NumberFormat('en-US');
const moneyFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const relativeFmt = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'className') node.className = value;
    else if (key === 'textContent') node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child) node.append(child);
  }
  return node;
}

function relativeTime(iso) {
  if (!iso) return '—';
  const timestamp = new Date(iso).getTime();
  if (!Number.isFinite(timestamp)) return '—';
  const diff = Date.now() - timestamp;
  const abs = Math.abs(diff);
  if (abs < 45_000) return 'just now';
  if (abs < 3_600_000) return relativeFmt.format(-Math.round(diff / 60_000), 'minute');
  if (abs < 86_400_000) return relativeFmt.format(-Math.round(diff / 3_600_000), 'hour');
  if (abs < 2_592_000_000) return relativeFmt.format(-Math.round(diff / 86_400_000), 'day');
  return new Date(iso).toLocaleDateString();
}

function fullTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

const CACHE_DB_NAME = 'watcher-cache';
const CACHE_STORE_NAME = 'apiCache';
const CACHE_PREFIX = 'watcher.cache:';
let cacheDbPromise = null;

function openCacheDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (cacheDbPromise) return cacheDbPromise;
  cacheDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(CACHE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
          db.createObjectStore(CACHE_STORE_NAME, { keyPath: 'path' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return cacheDbPromise;
}

async function saveApiCache(path, data) {
  const entry = { path, savedAt: Date.now(), data };
  const db = await openCacheDb();
  if (db) {
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(CACHE_STORE_NAME, 'readwrite');
        tx.objectStore(CACHE_STORE_NAME).put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return;
    } catch {
      // fall through to localStorage
    }
  }
  try {
    localStorage.setItem(`${CACHE_PREFIX}${path}`, JSON.stringify(entry));
  } catch {
    // ignore storage quota errors
  }
}

async function readApiCache(path) {
  const db = await openCacheDb();
  if (db) {
    try {
      const entry = await new Promise((resolve, reject) => {
        const tx = db.transaction(CACHE_STORE_NAME, 'readonly');
        const req = tx.objectStore(CACHE_STORE_NAME).get(path);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      if (entry && 'data' in entry) return entry;
    } catch {
      // fall through to localStorage
    }
  }
  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${path}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && 'data' in parsed ? parsed : null;
  } catch {
    return null;
  }
}

async function api(path, options = {}) {
  const { trackCache = true, onCache, ...fetchOptions } = options;
  const isGet = !fetchOptions.method || fetchOptions.method.toUpperCase() === 'GET';
  try {
    const response = await fetch(path, {
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      ...fetchOptions,
    });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const body = await response.json();
        if (body.error) message = body.error;
      } catch {
        // keep the status message
      }
      throw new Error(message);
    }
    const data = await response.json();
    if (isGet) void saveApiCache(path, data);
    return data;
  } catch (error) {
    if (isGet) {
      const cached = await readApiCache(path);
      if (cached) {
        const savedAt = cached.savedAt || Date.now();
        if (onCache) onCache(savedAt, error);
        if (trackCache) {
          state.cacheUsedAt = state.cacheUsedAt ? Math.min(state.cacheUsedAt, savedAt) : savedAt;
          state.lastApiError = state.lastApiError || error.message;
        }
        return cached.data;
      }
    }
    if (trackCache) state.lastApiError = state.lastApiError || error.message;
    throw error;
  }
}

function setConnection(kind, text) {
  const dot = $('connectionDot');
  dot.className = `dot ${kind === 'ok' ? 'ok' : kind === 'bad' ? 'bad' : ''}`;
  $('connectionText').textContent = text;
}

function updateConnection(failures = []) {
  if (state.cacheUsedAt) {
    setConnection('bad', `Saved copy · ${relativeTime(new Date(state.cacheUsedAt).toISOString())}`);
  } else if (failures.length || state.lastApiError) {
    setConnection('bad', 'Server unavailable');
  } else {
    setConnection('ok', 'Connected');
  }
}

function metaFor(type) {
  return TYPE_META[type] || { label: type.replaceAll('_', ' ').toLowerCase(), cls: '' };
}

function itemTitle(item) {
  if (item.title) return item.title;
  if (item.type === 'SCRAPE_FAILED') return 'Scrape failed';
  return metaFor(item.type).label;
}

function describeApiError(message) {
  if (/daily row read limit/i.test(message)) {
    return 'The free cloud database has used all its reads for today. The limit resets at 00:00 UTC. Stored data is not lost.';
  }
  return message;
}

function renderDataWarning() {
  const banner = $('dataWarning');
  if (!banner) return;
  const trackedDown = Boolean(state.cacheUsedAt || state.lastApiError);
  if (!trackedDown && !state.sitesCacheUsedAt && !state.sitesError) {
    banner.hidden = true;
    banner.textContent = '';
    return;
  }

  const parts = [];
  if (state.cacheUsedAt) {
    const savedIso = new Date(state.cacheUsedAt).toISOString();
    const where = IS_LOCAL_HOST ? 'local watcher service' : 'shared cloud database';
    const otherComputer = IS_LOCAL_HOST ? '' : ' Changes from another computer are not shown here yet.';
    parts.push(
      `Live data is not available. This page shows a saved copy from ${fullTime(savedIso)} (${relativeTime(savedIso)}). The ${where} did not respond, so this page is out of date.${otherComputer}`,
    );
  } else if (state.lastApiError) {
    parts.push(
      `Live data is not available. The ${IS_LOCAL_HOST ? 'local watcher service' : 'shared cloud database'} did not respond.`,
    );
  }
  if (trackedDown && state.lastApiError) {
    parts.push(`Server said: ${describeApiError(state.lastApiError)}`);
  }
  if (!trackedDown && state.sitesCacheUsedAt) {
    const savedIso = new Date(state.sitesCacheUsedAt).toISOString();
    parts.push(
      `The store list could not refresh. Showing a saved list from ${fullTime(savedIso)} (${relativeTime(savedIso)}).`,
    );
  }
  if (!trackedDown && state.sitesError) {
    parts.push(`Store list: ${describeApiError(state.sitesError)}`);
  }
  banner.textContent = parts.join(' ');
  banner.hidden = false;
}

function renderSummary() {
  const health = state.health;
  const poll = health?.poll;
  $('unseenHeadline').textContent =
    state.unseen === 0
      ? 'All caught up'
      : `${numberFmt.format(state.unseen)} unseen change${state.unseen === 1 ? '' : 's'}`;

  if (poll) {
    const stamp = poll.finishedAt || poll.startedAt;
    const prefix = state.cacheUsedAt ? 'Saved copy · ' : '';
    $('lastSweep').textContent =
      poll.status === 'running'
        ? `${prefix}Sweep started ${relativeTime(poll.startedAt)} · in progress`
        : `${prefix}Last sweep ${relativeTime(stamp)} · ${numberFmt.format(
            poll.vehiclesSeen ?? 0,
          )} vehicles · ${poll.status}${poll.error ? ` · ${poll.error}` : ''}`;
  } else {
    $('lastSweep').textContent = 'No sweep recorded yet. The first sweep becomes the baseline.';
  }

  $('statVehicles').textContent = health ? numberFmt.format(health.stats.vehicles) : '—';
  $('statSnapshots').textContent = health ? numberFmt.format(health.stats.snapshots) : '—';
  $('statPages').textContent = poll?.pagesFetched != null ? `${poll.pagesFetched} pages` : '—';
  $('statStatus').textContent = poll
    ? poll.status === 'ok'
      ? 'Healthy'
      : poll.status === 'running'
        ? 'Running'
        : 'Needs attention'
    : '—';
  $('markAllBtn').disabled = state.unseen === 0;
  $('clearAllBtn').disabled = state.items.length === 0;
  $('footerClock').textContent = new Date().toLocaleString();
}

function renderFilters() {
  const counts = { ALL: state.items.length };
  for (const group of FEED_FILTER_GROUPS) {
    if (!group.types) continue;
    counts[group.key] = state.items.filter((item) => group.types.includes(item.type)).length;
  }

  if (state.filter !== 'ALL' && !FEED_FILTER_GROUPS.some((g) => g.key === state.filter)) {
    state.filter = 'ALL';
  }

  const container = $('filters');
  container.textContent = '';
  for (const group of FEED_FILTER_GROUPS) {
    const button = el('button', {
      type: 'button',
      className: 'chip',
      role: 'tab',
      'aria-selected': String(state.filter === group.key),
      'data-type': group.key,
    });
    button.append(document.createTextNode(group.label));
    button.append(el('span', { className: 'count', textContent: String(counts[group.key] || 0) }));
    button.addEventListener('click', () => {
      state.filter = group.key;
      renderFilters();
      renderFeed();
    });
    container.append(button);
  }
}

function eventMetaRow(item) {
  const row = el('div', { className: 'event-meta' });
  if (item.vin && !['SCRAPE', 'BASELINE'].includes(item.vin)) {
    row.append(el('span', { textContent: `VIN ${item.vin}` }));
  }
  const payload = item.payload || {};
  if (payload.stock) row.append(el('span', { textContent: `Stock ${payload.stock}` }));
  if (payload.condition) row.append(el('span', { textContent: payload.condition }));
  if (payload.priceText && item.type !== 'PRICE_CHANGED') {
    row.append(el('span', { textContent: payload.priceText }));
  }
  if (item.type === 'PRICE_CHANGED' && payload.price) {
    const oldPrice = Number(payload.price.old);
    const newPrice = Number(payload.price.new);
    if (
      payload.price.old != null &&
      payload.price.new != null &&
      Number.isFinite(oldPrice) &&
      Number.isFinite(newPrice)
    ) {
      const move = el('span', {
        className: `price-move ${newPrice < oldPrice ? 'price-down' : 'price-up'}`,
        textContent: `${moneyFmt.format(oldPrice)} → ${moneyFmt.format(newPrice)}`,
      });
      row.append(move);
    }
  }
  if (item.type === 'STATUS_CHANGED' && payload.status) {
    row.append(
      el('span', {
        textContent: `${payload.status.old} → ${payload.status.new}${
          payload.status.arrivedOnLot ? ' · arrived' : ''
        }`,
      }),
    );
  }
  if (item.type === 'MILEAGE_CHANGED' && payload.mileage) {
    row.append(
      el('span', {
        textContent: `${numberFmt.format(payload.mileage.old)} → ${numberFmt.format(
          payload.mileage.new,
        )} mi`,
      }),
    );
  }
  if (payload.returning) row.append(el('span', { textContent: 'returned to inventory' }));
  if (item.type === 'BASELINE_RESET' && payload.retiredCount != null) {
    row.append(
      el('span', {
        textContent: `${numberFmt.format(payload.retiredCount)} prior listing${
          payload.retiredCount === 1 ? '' : 's'
        } retired silently`,
      }),
    );
  }
  return row;
}

function createEventItem(item) {
  const meta = metaFor(item.type);
  const li = el('li', { className: `event ${meta.cls}${item.seen ? '' : ' unseen'}` });
  const top = el('div', { className: 'event-top' });
  top.append(el('span', { className: `pill ${meta.cls}`, textContent: meta.label }));
  if (!item.seen) top.append(el('span', { className: 'unseen-dot', title: 'Unseen' }));
  const time = el('span', {
    className: 'event-time',
    textContent: relativeTime(item.createdAt),
    title: fullTime(item.createdAt),
  });
  top.append(time);

  const actions = el('div', { className: 'event-actions' });
  const isVehicleEvent = item.vin && !['SCRAPE_FAILED', 'BASELINE_RESET'].includes(item.type);
  if (isVehicleEvent) {
    actions.append(
      vehicleLink('History', state.siteId, item.vin, { className: 'btn btn-ghost btn-mini' }),
    );
  }
  if (!item.seen) {
    const seenBtn = el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-mini',
      textContent: 'Seen',
    });
    seenBtn.addEventListener('click', () => markSeen([item.id]));
    actions.append(seenBtn);
  }
  const dismissBtn = el('button', {
    type: 'button',
    className: 'btn btn-ghost btn-mini',
    textContent: '×',
    title: 'Dismiss this event',
    'aria-label': 'Dismiss this event',
  });
  dismissBtn.addEventListener('click', () => dismissEvent(item.id));
  actions.append(dismissBtn);
  top.append(actions);

  const headline = el('h3');
  if (item.url) {
    headline.append(externalWebsiteLink(itemTitle(item), item.url));
  } else if (isVehicleEvent) {
    headline.append(vehicleLink(itemTitle(item), state.siteId, item.vin));
  } else {
    headline.textContent = itemTitle(item);
  }

  li.append(top, headline, el('p', { className: 'event-message', textContent: item.message }));
  const metaRow = eventMetaRow(item);
  if (metaRow.childElementCount) li.append(metaRow);
  return li;
}

function renderFeed() {
  const feed = $('feed');
  feed.textContent = '';
  const activeGroup = FEED_FILTER_GROUPS.find((g) => g.key === state.filter);
  const visible =
    !activeGroup || !activeGroup.types
      ? state.items
      : state.items.filter((item) => activeGroup.types.includes(item.type));
  const empty = $('feedState');

  if (state.error) {
    empty.hidden = false;
    empty.textContent = `Could not load the feed: ${state.error}`;
  } else if (!visible.length) {
    empty.hidden = false;
    empty.textContent = state.items.length
      ? 'No events match this filter.'
      : currentSite()?.role === 'competitor'
        ? 'No competitor changes captured yet. This store is collected in the browser, so the feed fills the first time its inventory is captured.'
        : 'No changes recorded yet. New listings, price moves, status changes and sales will appear here after a sweep.';
  } else {
    empty.hidden = true;
  }

  for (const item of visible) feed.append(createEventItem(item));
  const moreWrap = $('feedMoreWrap');
  if (moreWrap) moreWrap.hidden = !state.feedHasMore;
}

function renderHealth() {
  const health = state.health;
  const poll = health?.poll;
  const pill = $('pollPill');
  pill.textContent = poll ? poll.status.toUpperCase() : 'NO SWEEP';
  pill.className = `pill ${poll?.status === 'ok' ? 'ok' : poll?.status === 'running' ? '' : poll ? 'bad' : ''}`;

  const pagination = poll?.pagination;
  $('factPagination').textContent = pagination
    ? pagination.verified === true
      ? 'Verified'
      : pagination.verified === false
        ? 'Not verified — inspect pagination'
        : pagination.removalsAllowed === false
          ? 'No usable total — removals held'
          : 'Not measured'
    : '—';
  $('factPageSize').textContent = pagination?.pageSize ? `${pagination.pageSize} / page` : '—';
  $('factLayer').textContent = poll?.extractionLayer || '—';
  $('factPages').textContent = poll?.pagesFetched != null ? String(poll.pagesFetched) : '—';
  $('factNext').textContent = health?.scheduler?.nextRunAt
    ? relativeTime(health.scheduler.nextRunAt)
    : '—';
  $('factPrune').textContent = health?.scheduler?.nextPruneAt
    ? relativeTime(health.scheduler.nextPruneAt)
    : '—';
  $('factAgent').textContent = health?.politeness?.userAgent || '—';

  const errorLine = $('pollError');
  if (poll?.error) {
    errorLine.hidden = false;
    errorLine.textContent = poll.error;
  } else {
    errorLine.hidden = true;
  }

  const table = $('sourceTable');
  table.textContent = '';
  const sources = pagination?.sources || [];
  if (sources.length) {
    const head = el('tr');
    for (const label of ['Source', 'Collected', 'Expected', 'Pages', 'Status']) {
      head.append(el('th', { textContent: label }));
    }
    const thead = el('thead');
    thead.append(head);
    const tbody = el('tbody');
    for (const source of sources) {
      const row = el('tr');
      row.append(el('td', { textContent: source.id }));
      row.append(
        el('td', {
          className: 'num',
          textContent: `${source.uniqueVins}${source.totalCount != null ? ` / ${source.totalCount}` : ''}`,
        }),
      );
      row.append(
        el('td', {
          className: 'num',
          textContent:
            source.expectedCount == null
              ? '—'
              : `${source.expectedCount}${
                  source.expectedDrift == null
                    ? ''
                    : ` (${(source.expectedDrift * 100).toFixed(0)}%)`
                }`,
        }),
      );
      row.append(el('td', { className: 'num', textContent: String(source.pages) }));
      row.append(
        el('td', {
          textContent: source.shortfall
            ? 'shortfall'
            : source.expectedStale
              ? 'stale expected'
              : source.expectedDrift != null &&
                  source.expectedFloor != null &&
                  source.totalCount < source.expectedFloor
                ? 'below expected'
                : source.pages > 0
                  ? 'ok'
                  : 'missing',
        }),
      );
      tbody.append(row);
    }
    table.append(thead, tbody);
  }

  const rawList = $('rawList');
  rawList.textContent = '';
  for (const page of health?.rawPages || []) {
    const li = el('li');
    li.append(
      el('a', {
        href: page.viewUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        textContent: `${page.url.replace('https://www.gilesvolvocars.com', '')} · ${relativeTime(
          page.fetchedAt,
        )}`,
      }),
    );
    rawList.append(li);
  }
  if (!rawList.childElementCount) {
    rawList.append(el('li', { className: 'muted', textContent: 'No raw pages stored yet.' }));
  }

  const pollList = $('pollList');
  pollList.textContent = '';
  for (const entry of health?.recentPolls || []) {
    const li = el('li');
    li.append(
      el('span', {
        textContent: `${relativeTime(entry.finishedAt || entry.startedAt)} · ${entry.vehiclesSeen ?? 0} vehicles`,
      }),
    );
    li.append(el('span', { className: entry.status === 'ok' ? 'ok' : 'failed', textContent: entry.status }));
    pollList.append(li);
  }
  if (!pollList.childElementCount) {
    pollList.append(el('li', { className: 'muted', textContent: 'No sweeps yet.' }));
  }
}

const GROUP_LABELS = {
  new: 'New',
  loaner: 'Loaner',
  'pre-owned': 'Pre-owned',
  unknown: 'Other',
};

function renderInventoryTable(table, rows, emptyText, { showGroup = false } = {}) {
  table.textContent = '';
  const columns = showGroup
    ? [
        ['Group', ''],
        ['VIN', ''],
        ['Vehicle', ''],
        ['Miles', 'num'],
        ['MSRP', 'num'],
        ['Discount', 'num'],
        ['Listed Price', 'num'],
        ['Changed', ''],
        ['Status', ''],
      ]
    : [
        ['VIN', ''],
        ['Vehicle', ''],
        ['Miles', 'num'],
        ['MSRP', 'num'],
        ['Discount', 'num'],
        ['Listed Price', 'num'],
        ['Changed', ''],
        ['Status', ''],
        ['History', ''],
      ];

  const head = el('tr');
  for (const [label, cls] of columns) {
    head.append(el('th', { className: cls, textContent: label }));
  }
  const thead = el('thead');
  thead.append(head);
  table.append(thead);

  const tbody = el('tbody');
  if (!rows.length) {
    const row = el('tr');
    row.append(el('td', { colSpan: String(columns.length), className: 'muted', textContent: emptyText }));
    tbody.append(row);
  }
  for (const item of rows) {
    const row = el('tr', { className: 'clickable-row' });
    row.addEventListener('click', (event) => {
      if (event.target.closest('a, button')) return;
      void openVehiclePage({ siteId: state.siteId, vin: item.vin, push: true });
    });
    if (showGroup) {
      row.append(el('td', { textContent: GROUP_LABELS[item.group] || item.group || '—' }));
    }
    row.append(el('td', { className: 'vin', textContent: item.vin }));

    const vehicle = el('td');
    const label =
      [item.year, item.make, item.model, item.trim].filter(Boolean).join(' ') || item.title || '—';
    vehicle.append(item.detailUrl ? externalWebsiteLink(label, item.detailUrl) : label);
    const colorSummary = [item.exteriorColor, item.interiorColor].filter(Boolean).join(' / ');
    const subText = [item.stock ? `Stock ${item.stock}` : null, colorSummary].filter(Boolean).join(' · ');
    if (subText) vehicle.append(el('span', { className: 'sub', textContent: subText }));
    row.append(vehicle);

    row.append(
      el('td', {
        className: 'num',
        textContent: item.mileage == null ? '—' : numberFmt.format(item.mileage),
      }),
    );
    const discount =
      item.discount ??
      (item.msrp != null && item.price != null && item.msrp >= item.price
        ? item.msrp - item.price
        : null);
    row.append(
      el('td', {
        className: 'num',
        textContent: item.msrp != null ? moneyFmt.format(item.msrp) : '—',
      }),
    );
    const discountTd = el('td', {
      className: 'num',
      textContent: discount != null ? moneyFmt.format(discount) : '—',
    });
    if (item.offers != null && item.offers > 0) {
      discountTd.append(
        el('span', { className: 'sub', textContent: `+${moneyFmt.format(item.offers)} offers` }),
      );
    }
    row.append(discountTd);
    const fee = item.fees != null && item.fees > 0 ? item.fees : item.group === 'pre-owned' ? 459 : 0;
    const showBase = state.preOwnedFeeMode === 'base' && item.group === 'pre-owned' && item.price != null && fee > 0 && item.price > fee;
    const priceTd = el('td', {
      className: 'num',
      textContent: showBase
        ? moneyFmt.format(item.price - fee)
        : item.price != null
          ? moneyFmt.format(item.price)
          : item.priceText || '—',
    });
    if (showBase) {
      priceTd.append(el('span', { className: 'sub', textContent: `+${moneyFmt.format(fee)} fee` }));
    } else if (item.fees != null && item.fees > 0) {
      priceTd.append(
        el('span', { className: 'sub', textContent: `incl. ${moneyFmt.format(item.fees)} fee` }),
      );
    }
    const fb = state.marketplaceByVin.get(item.vin);
    if (fb) {
      const mismatch = item.price != null && fb.fbPrice != null && Number(item.price) !== Number(fb.fbPrice);
      priceTd.append(
        el('span', {
          className: `sub ${mismatch ? 'price-up' : ''}`,
          textContent: `FB ${fb.fbPrice != null ? moneyFmt.format(fb.fbPrice) : 'Listed'}${mismatch ? ' (mismatch)' : ''}`,
        }),
      );
    }
    row.append(priceTd);

    const change = el('td');
    if (item.lastChangeAt) {
      const amount = item.lastPriceDelta;
      const discountDelta = item.lastDiscountDelta;
      const kind =
        item.lastChangeType === 'PRICE_CHANGED'
          ? amount == null
            ? 'Price'
            : moneyFmt.format(amount)
          : item.lastChangeType === 'DISCOUNT_CHANGED'
            ? discountDelta == null
              ? 'Discount'
              : `Disc ${discountDelta > 0 ? '+' : ''}${moneyFmt.format(discountDelta)}`
            : item.lastChangeType === 'MSRP_CHANGED'
              ? 'MSRP'
              : item.lastChangeType === 'STATUS_CHANGED'
                ? 'Status'
                : 'Mileage';
      change.append(kind);
      change.append(
        el('span', {
          className: 'sub',
          textContent: `${numberFmt.format(item.daysSinceChange)}d ago`,
        }),
      );
    } else {
      change.textContent = '—';
    }
    row.append(change);

    row.append(el('td', { textContent: item.status || '—' }));
    row.append(
      el('td', {}, [
        vehicleLink('History', state.siteId, item.vin, {
          className: 'btn btn-ghost btn-mini',
          stock: item.stock,
        }),
      ]),
    );
    tbody.append(row);
  }
  table.append(tbody);
}

function vehicleSearchText(item) {
  return [
    item.stock,
    item.vin,
    item.year,
    item.make,
    item.model,
    item.trim,
    item.exteriorColor,
    item.interiorColor,
    item.title,
    item.condition,
    item.status,
    GROUP_LABELS[item.group] || item.group,
  ]
    .filter((v) => v != null && v !== '')
    .join(' ')
    .toLowerCase();
}

function renderSearch() {
  const query = state.searchQuery.trim();
  const wrap = $('searchResultsWrap');
  const countEl = $('searchCount');
  const clearBtn = $('searchClearBtn');
  const table = $('searchResultsTable');
  if (!wrap || !table) return;

  clearBtn.hidden = !query;
  if (!query) {
    wrap.hidden = true;
    countEl.hidden = true;
    table.textContent = '';
    return;
  }

  const tokens = query
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  const inventory = state.inventory;
  const all = inventory
    ? [
        ...(inventory.new || []),
        ...(inventory.loaner || []),
        ...(inventory.preOwned || []),
        ...(inventory.unknown || []),
      ]
    : [];
  const matches = all
    .filter((item) => {
      const haystack = vehicleSearchText(item);
      return tokens.every((token) => haystack.includes(token));
    })
    .sort((a, b) => {
      const aHasStock = String(a.stock || '').trim() ? 1 : 0;
      const bHasStock = String(b.stock || '').trim() ? 1 : 0;
      if (aHasStock !== bHasStock) return bHasStock - aHasStock;
      const aPrice = Number.isFinite(a.price) ? a.price : Number.POSITIVE_INFINITY;
      const bPrice = Number.isFinite(b.price) ? b.price : Number.POSITIVE_INFINITY;
      return aPrice - bPrice;
    });

  countEl.hidden = false;
  countEl.textContent = `${numberFmt.format(matches.length)} match${matches.length === 1 ? '' : 'es'}`;
  wrap.hidden = false;
  renderInventoryTable(
    table,
    matches,
    inventory ? `No vehicles matching "${query}".` : 'Inventory is still loading…',
    { showGroup: true },
  );
}

function renderInventory() {
  const inventory = state.inventory;
  const subtitle = $('inventorySubtitle');
  if (!inventory) {
    subtitle.textContent = state.loading
      ? 'Loading latest sweep…'
      : 'Inventory unavailable — the API did not respond.';
    if (state.loading) {
      renderInventoryTable($('inventoryNewTable'), [], 'Loading latest sweep…');
      renderInventoryTable($('inventoryLoanerTable'), [], 'Loading latest sweep…');
      renderInventoryTable($('inventoryPreTable'), [], 'Loading latest sweep…');
    }
    renderSearch();
    return;
  }

  const counts = inventory.counts || {};
  const csvLink = $('inventoryCsv');
  if (csvLink) csvLink.href = withSite('/api/inventory.csv');
  subtitle.textContent =
    counts.total || 0
      ? `As of ${relativeTime(inventory.generatedAt)} · ${numberFmt.format(counts.total)} vehicles`
      : currentSite()?.role === 'competitor'
        ? 'Nothing captured for this store yet.'
        : 'No vehicles stored yet.';
  $('inventoryNewCount').textContent = numberFmt.format(counts.new || 0);
  $('inventoryLoanerCount').textContent = numberFmt.format(counts.loaner || 0);
  $('inventoryPreCount').textContent = numberFmt.format(counts.preOwned || 0);

  renderInventoryTable($('inventoryNewTable'), inventory.new || [], 'No new inventory stored.');
  renderInventoryTable($('inventoryLoanerTable'), inventory.loaner || [], 'No loaners stored.');
  renderInventoryTable($('inventoryPreTable'), inventory.preOwned || [], 'No pre-owned inventory stored.');
  $('inventoryNote').textContent = counts.unknown
    ? `${counts.unknown} vehicle(s) had no published condition, so they are not in either table. Use the JSON or CSV export for those.`
    : '';
  renderSearch();
}

const MANAGER_STORE_DEFS = [
  { id: 'giles', label: 'Giles', badge: 'Home', isHome: true },
  { id: 'baton-rouge', label: 'Baton Rouge', badge: 'Competitor', isHome: false },
  { id: 'bergeron', label: 'Bergeron', badge: 'Competitor', isHome: false },
];

function effectiveDiscount(row) {
  if (row.discount != null && Number.isFinite(Number(row.discount))) {
    return Number(row.discount);
  }
  if (row.msrp != null && row.price != null && Number(row.msrp) >= Number(row.price)) {
    return Number(row.msrp) - Number(row.price);
  }
  return null;
}

function storeNewLoanerPool(inventory) {
  if (!inventory) return [];
  return [...(inventory.new || []), ...(inventory.loaner || [])];
}

function countDiscountedForYear(stores, year) {
  let count = 0;
  for (const def of MANAGER_STORE_DEFS) {
    for (const row of storeNewLoanerPool(stores[def.id])) {
      if (Number(row.year) !== year) continue;
      const d = effectiveDiscount(row);
      if (d != null && d > 0) count += 1;
    }
  }
  return count;
}

function resolveDefaultManagerYear(stores) {
  const count2027 = countDiscountedForYear(stores, 2027);
  const count2026 = countDiscountedForYear(stores, 2026);
  if (count2027 > 0 && count2027 >= count2026) return '2027';
  if (count2026 > 0) return '2026';
  const has2027 = MANAGER_STORE_DEFS.some((def) =>
    storeNewLoanerPool(stores[def.id]).some((row) => Number(row.year) === 2027),
  );
  return has2027 ? '2027' : '2026';
}

function storeLastSweepAt(siteId, inventory) {
  // The site list can be fetched only rarely, so the newest sighting in the inventory is the
  // reliable timestamp. Fall back to the poll only when the store has no rows to read.
  let latestMs = 0;
  let latestIso = null;
  for (const group of [inventory?.new, inventory?.loaner, inventory?.preOwned, inventory?.unknown]) {
    if (!Array.isArray(group)) continue;
    for (const row of group) {
      if (!row.lastSeenAt) continue;
      const ms = Date.parse(row.lastSeenAt);
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms;
        latestIso = row.lastSeenAt;
      }
    }
  }
  if (latestIso) return latestIso;
  const site = state.sites.find((item) => item.id === siteId);
  return site?.poll?.finishedAt || site?.poll?.startedAt || null;
}

async function loadManagerView({ gilesInventory: preloadedGiles = null } = {}) {
  const [gilesResult, brResult, bergeronResult, changesResult] = await Promise.allSettled([
    preloadedGiles ? Promise.resolve(preloadedGiles) : api('/api/inventory?site=giles'),
    api('/api/inventory?site=baton-rouge'),
    api('/api/inventory?site=bergeron'),
    api('/api/changes?site=giles&types=PRICE_CHANGED&limit=200'),
  ]);
  const managerFailures = [gilesResult, brResult, bergeronResult, changesResult].filter(
    (result) => result.status === 'rejected',
  );
  if (managerFailures.length && !state.lastApiError) {
    state.lastApiError = managerFailures[0].reason?.message || 'The server did not respond';
  }
  updateConnection(managerFailures);

  const gilesInventory = gilesResult.status === 'fulfilled' ? gilesResult.value : null;
  state.managerStores = {
    giles: gilesInventory,
    'baton-rouge': brResult.status === 'fulfilled' ? brResult.value : null,
    bergeron: bergeronResult.status === 'fulfilled' ? bergeronResult.value : null,
  };
  if (!state.managerYear) {
    state.managerYear = resolveDefaultManagerYear(state.managerStores);
  }

  let priceChanges = [];
  if (changesResult.status === 'fulfilled') {
    priceChanges = changesResult.value.items || [];
  }

  // 24h Price Changes: filter PRICE_CHANGED events within the last 24 hours, sorted newest first.
  const now = Date.now();
  const twentyFourHours = 24 * 60 * 60 * 1000;
  const recentChanges = priceChanges
    .filter((item) => {
      const createdAt = item.createdAt;
      if (!createdAt) return false;
      return now - Date.parse(createdAt) <= twentyFourHours;
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  // Price review (Giles): the API flags a pre-owned row when its last recorded price change
  // is 6+ days old. Time on the lot is not used.
  const stalePreOwned = [];
  if (gilesInventory?.preOwned) {
    for (const row of gilesInventory.preOwned) {
      if (row.needsPriceReview) {
        stalePreOwned.push({ ...row, staleDays: row.daysSincePriceChange });
      }
    }
    stalePreOwned.sort((a, b) => (b.staleDays ?? 0) - (a.staleDays ?? 0));
  }

  renderManagerStoreComparison();
  renderManagerSelectors();
  renderManagerDiscounts();
  renderManagerMedians();
  renderManagerPriceDiff();
  renderManagerView(recentChanges, stalePreOwned);
  if (preloadedGiles) {
    state.inventory = preloadedGiles;
    renderSearch();
  }
  renderDataWarning();
  void loadManagerNotes();
}

function storeMetric(label, value) {
  return el('div', { className: 'manager-primary-metric' }, [
    el('span', { className: 'manager-primary-value', textContent: numberFmt.format(value) }),
    el('span', { className: 'manager-primary-label', textContent: label }),
  ]);
}

function renderManagerStoreComparison() {
  const container = $('managerStoreCompare');
  if (!container) return;
  container.textContent = '';

  for (const def of MANAGER_STORE_DEFS) {
    const inv = state.managerStores[def.id];
    const card = el('article', {
      className: `manager-store-card${def.isHome ? ' is-home' : ''}`,
    });

    const head = el('div', { className: 'manager-store-head' }, [
      el('span', { className: 'manager-store-name', textContent: def.label }),
      el('span', { className: `pill ${def.isHome ? 'ok' : 'baseline'}`, textContent: def.badge }),
    ]);
    card.append(head);

    if (!inv || !inv.counts) {
      card.append(el('p', { className: 'muted small', textContent: 'Inventory unavailable.' }));
      container.append(card);
      continue;
    }

    const newCount = inv.counts.new ?? 0;
    const loanerCount = inv.counts.loaner ?? 0;
    const preOwnedCount = inv.counts.preOwned ?? 0;
    const unknownCount = inv.counts.unknown ?? 0;
    const totalNewLoaner = newCount + loanerCount;

    // New + Loaners is the common basis. Pre-owned is separate, never added to that total.
    const metrics = el('div', { className: 'manager-primary-metrics' }, [
      storeMetric('New + Loaners', totalNewLoaner),
    ]);
    if (preOwnedCount > 0) metrics.append(storeMetric('Pre-Owned', preOwnedCount));
    card.append(metrics);

    const breakdown = el('dl', { className: 'manager-breakdown' });
    for (const [label, value] of [
      ['New', newCount],
      ['Loaner', loanerCount],
    ]) {
      breakdown.append(
        el('div', {}, [el('dt', { textContent: label }), el('dd', { textContent: numberFmt.format(value) })]),
      );
    }
    card.append(breakdown);

    if (unknownCount > 0) {
      card.append(
        el('p', {
          className: 'muted small',
          textContent: `${numberFmt.format(unknownCount)} vehicle(s) have no published condition and are not in New + Loaners.`,
        }),
      );
    }

    const updatedAt = storeLastSweepAt(def.id, inv);
    card.append(
      el('div', {
        className: 'manager-store-foot',
        textContent: updatedAt ? `Last updated ${relativeTime(updatedAt)}` : 'No sweep timestamp',
      }),
    );

    container.append(card);
  }
}

function formatSignedPct(pct) {
  const rounded = Math.round(pct * 100) / 100;
  const sign = rounded >= 0 ? '+' : '−';
  return `${sign}${Math.abs(rounded).toFixed(2)}%`;
}

function trimmedMedianStats(rows, allowance = 0) {
  const items = [];
  for (const row of rows || []) {
    if (row.msrp == null || row.msrp <= 0 || row.price == null) continue;
    const raw = Number(row.msrp) - Number(row.price);
    const adj = raw - allowance;
    items.push({ row, pct: (adj / Number(row.msrp)) * 100 });
  }
  if (!items.length) return { medianPct: null, n: 0, outliers: [] };
  let active = items.slice();
  const outliers = [];
  while (active.length) {
    const sorted = active.map((x) => x.pct).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const med = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const next = [];
    let dropped = false;
    for (const item of active) {
      if (item.pct > med + 3) {
        outliers.push({ vin: item.row.vin, stock: item.row.stock, pct: Math.round(item.pct * 100) / 100 });
        dropped = true;
      } else {
        next.push(item);
      }
    }
    active = next;
    if (!dropped) break;
  }
  const sorted = active.map((x) => x.pct).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const med = sorted.length ? (sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2) : null;
  return { medianPct: med != null ? Math.round(med * 100) / 100 : null, n: active.length, outliers };
}

function renderManagerMedians() {
  const table = $('managerMedianTable');
  if (!table) return;
  table.textContent = '';

  const thead = el('thead');
  const head = el('tr');
  for (const label of ['Year', 'Model', ...MANAGER_STORE_DEFS.map((d) => d.label)]) {
    head.append(el('th', { textContent: label }));
  }
  thead.append(head);
  table.append(thead);

  const tbody = el('tbody');
  for (const year of [2026, 2027]) {
    for (const model of ['XC40', 'XC60', 'XC90']) {
      const tr = el('tr');
      tr.append(el('td', { className: 'num', textContent: String(year) }));
      tr.append(el('td', { textContent: model }));
      for (const def of MANAGER_STORE_DEFS) {
        const inv = state.managerStores[def.id];
        const siteMeta = state.sites.find((s) => s.id === def.id);
        const allowance = siteMeta?.allowanceDeduction ?? (def.id === 'giles' ? 0 : 1500);
        const pool = (inv?.new || []).filter(
          (r) => Number(r.year) === year && String(r.model || '').toUpperCase().includes(model),
        );
        const stats = trimmedMedianStats(pool, allowance);
        const td = el('td', { className: 'num' });
        if (stats.medianPct == null) {
          td.textContent = '—';
        } else {
          td.append(el('strong', { textContent: formatSignedPct(stats.medianPct) }));
          td.append(
            el('span', {
              className: 'sub',
              textContent: `n=${stats.n}${stats.outliers.length ? ` · ${stats.outliers.length} outlier(s)` : ''}`,
              title: stats.outliers
                .map((o) => `${o.stock || o.vin}: ${formatSignedPct(o.pct)} (net of allowances)`)
                .join(', '),
            }),
          );
        }
        tr.append(td);
      }
      tbody.append(tr);
    }
  }
  table.append(tbody);
}

function trimmedMedianPriceStats(rows) {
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
  while (active.length) {
    const sortedPct = active.map((x) => x.pct).sort((a, b) => a - b);
    const mid = Math.floor(sortedPct.length / 2);
    const medPct = sortedPct.length % 2 === 1 ? sortedPct[mid] : (sortedPct[mid - 1] + sortedPct[mid]) / 2;
    const next = [];
    let dropped = false;
    for (const item of active) {
      if (item.pct > medPct + 3) {
        outliers.push({
          vin: item.row.vin,
          stock: item.row.stock,
          price: item.price,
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
  const mid = Math.floor(sortedPrice.length / 2);
  const rawMedianPrice =
    sortedPrice.length % 2 === 1 ? sortedPrice[mid] : (sortedPrice[mid - 1] + sortedPrice[mid]) / 2;
  return {
    medianPrice: Math.round(rawMedianPrice),
    rawMedianPrice,
    n: active.length,
    outliers,
  };
}

function renderManagerPriceDiff() {
  const table = $('managerPriceDiffTable');
  const outliersNote = $('managerPriceDiffOutliers');
  if (!table) return;
  table.textContent = '';

  const thead = el('thead');
  const head = el('tr');
  for (const label of [
    'Model/Year',
    'Giles median price (n)',
    'Bergeron median price (n)',
    'Baton Rouge median price (n)',
    'Bergeron vs Giles %',
    'Baton Rouge vs Giles %',
  ]) {
    head.append(el('th', { textContent: label }));
  }
  thead.append(head);
  table.append(thead);

  const tbody = el('tbody');
  const allOutliers = [];
  const storeDefs = [
    { id: 'giles', label: 'Giles' },
    { id: 'bergeron', label: 'Bergeron' },
    { id: 'baton-rouge', label: 'Baton Rouge' },
  ];

  for (const model of ['XC40', 'XC60', 'XC90']) {
    for (const year of [2026, 2027]) {
      const stats = {};
      let anyUnits = false;
      for (const def of storeDefs) {
        const pool = (state.managerStores[def.id]?.new || []).filter(
          (r) => Number(r.year) === year && String(r.model || '').trim() === model,
        );
        stats[def.id] = trimmedMedianPriceStats(pool);
        if (stats[def.id].n > 0) anyUnits = true;
        for (const o of stats[def.id].outliers) {
          allOutliers.push(`${def.label} ${model} ${year}: ${o.stock || o.vin} (${o.pct.toFixed(2)}% off MSRP, raw)`);
        }
      }
      if (!anyUnits) continue;

      let cheapestStore = null;
      let cheapestPrice = Infinity;
      for (const def of storeDefs) {
        const p = stats[def.id].rawMedianPrice;
        if (p != null && p < cheapestPrice) {
          cheapestPrice = p;
          cheapestStore = def.id;
        }
      }

      const tr = el('tr');
      tr.append(el('td', { textContent: `${model} ${year}` }));
      for (const def of storeDefs) {
        const s = stats[def.id];
        const isCheapest = cheapestStore === def.id && s.medianPrice != null;
        const td = el('td', { className: `num${isCheapest ? ' is-cheapest' : ''}` });
        if (s.medianPrice == null) {
          td.textContent = '—';
        } else {
          td.append(el('strong', { textContent: moneyFmt.format(s.medianPrice) }));
          if (isCheapest) td.append(el('span', { className: 'cheapest-badge', textContent: 'Cheapest' }));
          td.append(
            el('span', {
              className: 'sub',
              textContent: `n=${s.n}${s.outliers.length ? ` · ${s.outliers.length} outlier(s)` : ''}`,
              title: s.outliers.map((o) => `${o.stock || o.vin}: ${o.pct.toFixed(2)}% off MSRP (raw)`).join(', '),
            }),
          );
        }
        tr.append(td);
      }

      const gilesMed = stats.giles.rawMedianPrice;
      for (const compId of ['bergeron', 'baton-rouge']) {
        const compMed = stats[compId].rawMedianPrice;
        const td = el('td', { className: 'num' });
        if (gilesMed == null || gilesMed <= 0 || compMed == null) {
          td.textContent = '—';
        } else {
          const pct = ((compMed - gilesMed) / gilesMed) * 100;
          const sign = pct >= 0 ? '+' : '−';
          const cls = pct < 0 ? 'price-down' : pct > 0 ? 'price-up' : '';
          td.append(
            el('span', {
              className: `price-move ${cls}`,
              textContent: `${sign}${Math.abs(pct).toFixed(2)}%`,
            }),
          );
        }
        tr.append(td);
      }
      tbody.append(tr);
    }
  }
  table.append(tbody);

  if (outliersNote) {
    if (allOutliers.length) {
      outliersNote.hidden = false;
      outliersNote.textContent = `Trimmed outliers (>3pt above group median discount): ${allOutliers.join(' · ')}`;
    } else {
      outliersNote.hidden = true;
      outliersNote.textContent = '';
    }
  }
}

function renderManagerSelectors() {
  const yearPills = $('managerYearPills');
  if (yearPills) {
    for (const btn of yearPills.querySelectorAll('.seg-pill')) {
      btn.setAttribute('aria-selected', String(btn.dataset.year === state.managerYear));
    }
  }
  const modelPills = $('managerModelPills');
  if (modelPills) {
    for (const btn of modelPills.querySelectorAll('.seg-pill')) {
      btn.setAttribute('aria-selected', String(btn.dataset.model === state.managerModel));
    }
  }
}

function renderManagerDiscounts() {
  const container = $('managerDiscountCompare');
  if (!container) return;
  container.textContent = '';

  const selectedYear = Number(state.managerYear || '2026');
  const selectedModel = String(state.managerModel || 'XC90').toUpperCase();

  for (const def of MANAGER_STORE_DEFS) {
    const inv = state.managerStores[def.id];
    const card = el('article', {
      className: `manager-store-card${def.isHome ? ' is-home' : ''}`,
    });

    const head = el('div', { className: 'manager-store-head' }, [
      el('span', { className: 'manager-store-name', textContent: def.label }),
    ]);

    if (!inv) {
      head.append(el('span', { className: 'pill baseline', textContent: 'Unavailable' }));
      card.append(head, el('p', { className: 'muted small', textContent: 'Inventory unavailable.' }));
      container.append(card);
      continue;
    }

    const candidates = [];
    for (const row of storeNewLoanerPool(inv)) {
      if (Number(row.year) !== selectedYear) continue;
      if (!String(row.model || '').toUpperCase().includes(selectedModel)) continue;
      const discount = effectiveDiscount(row);
      if (discount == null || discount <= 0) continue;
      candidates.push({ row, discount });
    }

    candidates.sort((a, b) => {
      if (b.discount !== a.discount) return b.discount - a.discount;
      const priceA = a.row.price != null ? Number(a.row.price) : Infinity;
      const priceB = b.row.price != null ? Number(b.row.price) : Infinity;
      return priceA - priceB;
    });

    if (candidates.length === 0) {
      head.append(el('span', { className: 'pill baseline', textContent: `${selectedYear} ${selectedModel}` }));
      card.append(
        head,
        el('p', {
          className: 'muted small',
          textContent: `No discounted ${selectedYear} ${selectedModel} units.`,
        }),
      );
      container.append(card);
      continue;
    }

    const { row: best, discount } = candidates[0];
    const groupLabel = best.group === 'loaner' ? 'Loaner' : 'New';
    head.append(
      el('span', {
        className: `pill ${best.group === 'loaner' ? 'mileage' : 'new'}`,
        textContent: groupLabel,
      }),
    );
    card.append(head);

    const titleText =
      [best.year, best.make, best.model, best.trim].filter(Boolean).join(' ') || best.title || '—';
    card.append(
      el('div', { className: 'manager-discount-title' }, [
        best.detailUrl ? externalWebsiteLink(titleText, best.detailUrl) : titleText,
      ]),
    );
    if (best.vin || best.stock) {
      head.append(
        vehicleLink('History', best.siteId || 'giles', best.vin, {
          className: 'btn btn-ghost btn-mini',
          stock: best.stock,
        }),
      );
    }

    const idParts = [best.stock ? `Stock #${best.stock}` : null, best.vin || null].filter(Boolean);
    if (idParts.length) {
      card.append(el('div', { className: 'manager-discount-ids', textContent: idParts.join(' · ') }));
    }

    const hero = el('div', { className: 'manager-discount-hero' }, [
      el('span', { className: 'manager-discount-amount', textContent: `-${moneyFmt.format(discount)}` }),
    ]);
    if (best.offers != null && Number(best.offers) > 0) {
      hero.append(
        el('span', {
          className: 'manager-discount-offers',
          textContent: `+${moneyFmt.format(Number(best.offers))} offers`,
        }),
      );
    }
    card.append(hero);

    const prices = el('dl', { className: 'manager-discount-prices' });
    prices.append(
      el('div', {}, [
        el('dt', { textContent: 'MSRP' }),
        el('dd', { textContent: best.msrp != null ? moneyFmt.format(Number(best.msrp)) : '—' }),
      ]),
    );

    const listedDd = el('dd', {}, [
      best.price != null ? moneyFmt.format(Number(best.price)) : '—',
    ]);
    if (best.fees != null && Number(best.fees) > 0) {
      listedDd.append(
        el('span', {
          className: 'manager-discount-fees',
          textContent: `incl. ${moneyFmt.format(Number(best.fees))} fee`,
        }),
      );
    }
    prices.append(el('div', {}, [el('dt', { textContent: 'Listed Price' }), listedDd]));
    card.append(prices);

    container.append(card);
  }
}

function renderManagerView(priceChanges, stalePreOwned) {
  const priceTable = $('managerPriceTable');
  const staleTable = $('managerStaleTable');
  const priceEmpty = $('managerPriceEmpty');
  const staleEmpty = $('managerStaleEmpty');

  // --- 24h Price Changes table ---
  priceTable.textContent = '';
  if (priceChanges.length === 0) {
    priceEmpty.hidden = false;
  } else {
    priceEmpty.hidden = true;
    const head = el('tr');
    for (const label of ['Vehicle', 'Stock #', 'VIN', 'Old → New', 'Delta', 'Time ago', 'VDP']) {
      head.append(el('th', { textContent: label }));
    }
    const thead = el('thead');
    thead.append(head);
    priceTable.append(thead);

    const tbody = el('tbody');
    for (const item of priceChanges) {
      const row = el('tr', { className: 'clickable-row' });
      const payload = item.payload || {};
      const price = payload.price || {};
      const oldPrice = Number(price.old);
      const newPrice = Number(price.new);
      const delta = newPrice - oldPrice;
      const itemSite = item.siteId || 'giles';
      const itemVin = item.vin || payload.vin || null;
      row.addEventListener('click', (event) => {
        if (event.target.closest('a, button')) return;
        if (itemVin || payload.stock) {
          void openVehiclePage({ siteId: itemSite, vin: itemVin, stock: payload.stock, push: true });
        }
      });

      const vehicle = el('td');
      const label =
        [payload.year, payload.make, payload.model, payload.trim].filter(Boolean).join(' ') ||
        payload.title ||
        '—';
      const extUrl = item.url || payload.url;
      vehicle.append(extUrl ? externalWebsiteLink(label, extUrl) : label);
      if (payload.stock) vehicle.append(el('span', { className: 'sub', textContent: `Stock ${payload.stock}` }));
      row.append(vehicle);

      row.append(el('td', { className: 'num', textContent: payload.stock || '—' }));
      row.append(el('td', { className: 'vin', textContent: item.vin || payload.vin || '—' }));

      const priceCell = el('td', { className: 'num' });
      if (price.old != null && price.new != null) {
        priceCell.append(el('span', { textContent: `${moneyFmt.format(oldPrice)} → ${moneyFmt.format(newPrice)}` }));
      } else {
        priceCell.textContent = '—';
      }
      row.append(priceCell);

      const deltaCell = el('td', { className: 'num' });
      if (Number.isFinite(delta)) {
        const deltaText = delta >= 0 ? `+${moneyFmt.format(delta)}` : moneyFmt.format(delta);
        deltaCell.append(
          el('span', { className: `price-move ${delta < 0 ? 'price-down' : 'price-up'}`, textContent: deltaText }),
        );
      } else {
        deltaCell.textContent = '—';
      }
      row.append(deltaCell);

      row.append(el('td', { className: 'num', textContent: relativeTime(item.createdAt) }));

      const vdpCell = el('td');
      if (itemVin || payload.stock) {
        vdpCell.append(
          vehicleLink('History', itemSite, itemVin, { className: 'btn btn-ghost btn-mini', stock: payload.stock }),
        );
      } else {
        vdpCell.textContent = '—';
      }
      row.append(vdpCell);

      tbody.append(row);
    }
    priceTable.append(tbody);
  }

  // --- Pre-owned price review table ---
  staleTable.textContent = '';
  if (stalePreOwned.length === 0) {
    staleEmpty.hidden = false;
  } else {
    staleEmpty.hidden = true;
    const head = el('tr');
    for (const label of ['Vehicle', 'Stock #', 'VIN', 'Current Price', 'Days since price change', 'Days tracked', 'VDP']) {
      head.append(el('th', { textContent: label }));
    }
    const thead = el('thead');
    thead.append(head);
    staleTable.append(thead);

    const tbody = el('tbody');
    for (const row of stalePreOwned) {
      const tr = el('tr', { className: 'clickable-row' });
      tr.addEventListener('click', (event) => {
        if (event.target.closest('a, button')) return;
        if (row.vin || row.stock) {
          void openVehiclePage({ siteId: row.siteId || 'giles', vin: row.vin, stock: row.stock, push: true });
        }
      });

      const vehicle = el('td');
      const label =
        [row.year, row.make, row.model, row.trim].filter(Boolean).join(' ') || row.title || '—';
      vehicle.append(row.detailUrl ? externalWebsiteLink(label, row.detailUrl) : label);
      if (row.stock) vehicle.append(el('span', { className: 'sub', textContent: `Stock ${row.stock}` }));
      tr.append(vehicle);

      tr.append(el('td', { className: 'num', textContent: row.stock || '—' }));
      tr.append(el('td', { className: 'vin', textContent: row.vin || '—' }));
      tr.append(
        el('td', {
          className: 'num',
          textContent: row.priceText || (row.price != null ? moneyFmt.format(row.price) : '—'),
        }),
      );

      const daysSinceChange = row.daysSincePriceChange != null ? row.daysSincePriceChange : '—';
      tr.append(el('td', { className: 'num', textContent: daysSinceChange === '—' ? '—' : `${daysSinceChange}d` }));
      tr.append(el('td', { className: 'num', textContent: row.daysOnLot != null ? `${row.daysOnLot}d` : '—' }));

      const vdpCell = el('td');
      if (row.vin || row.stock) {
        vdpCell.append(
          vehicleLink('History', row.siteId || 'giles', row.vin, { className: 'btn btn-ghost btn-mini', stock: row.stock }),
        );
      } else {
        vdpCell.textContent = '—';
      }
      tr.append(vdpCell);

      tbody.append(tr);
    }
    staleTable.append(tbody);
  }
}

function hasExtensionBridge() {
  return document.documentElement.dataset.volvoExtension === '1';
}

function renderPull() {
  const button = $('pullBtn');
  if (!button) return;
  const site = currentSite();
  if (hasExtensionBridge()) {
    button.disabled = pull.running;
    button.textContent = pull.running ? 'Pulling all stores…' : 'Pull all stores';
    const captureHint = $('pullHint');
    if (captureHint) {
      captureHint.textContent =
        pull.message ||
        'Runs Giles, Bergeron, and Baton Rouge in the background via your browser extension.';
    }
    return;
  }
  if (site && site.method !== 'crawl') {
    button.disabled = true;
    button.textContent = 'Browser capture';
    const captureHint = $('pullHint');
    if (captureHint) {
      captureHint.textContent =
        site.note ||
        'This store is collected in the browser, not by a server-side crawl. Its data appears here after the first capture.';
    }
    return;
  }
  const scheduler = state.health?.scheduler;
  const running = pull.running || Boolean(scheduler?.running);
  button.disabled = running;
  button.textContent = running ? 'Pulling…' : 'Pull fresh data';

  const hint = $('pullHint');
  if (pull.message) hint.textContent = pull.message;
  else if (running) hint.textContent = 'A sweep is running on the watcher service — safe to close this page.';
  else if (scheduler?.nextRunAt) hint.textContent = `Next automatic sweep ${relativeTime(scheduler.nextRunAt)}.`;
  else hint.textContent = 'Starts a full sweep on the watcher service. It keeps running if you close this page.';
}

async function checkSweep() {
  pull.timer = null;
  let health;
  try {
    health = await api(withSite('/api/health'));
  } catch (error) {
    pull.running = false;
    pull.message = `Lost contact with the watcher: ${error.message}`;
    renderPull();
    return;
  }

  state.health = health;
  if (health.scheduler?.running) {
    pull.message = 'Sweep running — it continues if you close this page.';
    renderPull();
    watchSweep();
    return;
  }

  pull.running = false;
  const poll = health.poll;
  pull.message = poll
    ? `Sweep ${poll.status === 'ok' ? 'finished' : 'failed'} · ${numberFmt.format(
        poll.vehiclesSeen ?? 0,
      )} vehicles seen.`
    : 'Sweep finished.';
  renderPull();
  await load({ quiet: true });
}

function watchSweep() {
  clearTimeout(pull.timer);
  pull.timer = setTimeout(checkSweep, 3000);
}

async function startPull() {
  if (pull.running) return;
  if (hasExtensionBridge()) {
    pull.running = true;
    pull.message = 'Starting all-store pull via extension…';
    renderPull();
    window.postMessage({ type: 'VOLVO_PULL_ALL' }, '*');
    return;
  }
  pull.running = true;
  pull.message = 'Starting a sweep…';
  renderPull();

  try {
    await api(withSite('/api/sweep'), { method: 'POST' });
    pull.message = 'Sweep running — it continues if you close this page.';
  } catch (error) {
    if (/already running/i.test(error.message)) {
      pull.message = 'A sweep is already running — it continues if you close this page.';
    } else {
      pull.running = false;
      pull.message = `Could not start a sweep: ${error.message}`;
      renderPull();
      return;
    }
  }

  renderPull();
  watchSweep();
}

function renderSiteTabs() {
  const container = $('siteTabs');
  if (!container) return;
  container.textContent = '';

  for (const site of state.sites) {
    const button = el('button', {
      type: 'button',
      className: 'chip',
      role: 'tab',
      'aria-selected': String(site.id === state.siteId),
      title: site.note || site.label,
    });
    button.append(document.createTextNode(site.shortLabel || site.label));
    const badge = site.stats?.unseen
      ? String(site.stats.unseen)
      : site.role === 'competitor' && !site.hasData
        ? 'new'
        : '';
    if (badge) button.append(el('span', { className: 'count', textContent: badge }));
    button.addEventListener('click', () => selectSite(site.id));
    container.append(button);
  }
}

function renderSiteHeader() {
  const site = currentSite();
  const name = $('brandName');
  if (name) name.textContent = site ? site.label : 'Giles Volvo Cars';
  const sub = $('brandSub');
  if (sub) {
    sub.textContent =
      site && site.role === 'competitor' ? 'Competitor tracker' : 'Inventory change monitor';
  }
  const eyebrow = $('heroEyebrow');
  if (eyebrow) {
    eyebrow.textContent =
      site && site.role === 'competitor'
        ? `Competitor · ${site.method === 'capture' ? 'browser capture' : site.method}`
        : 'Dealer.com inventory';
  }
}

function resetView() {
  state.items = [];
  state.unseen = 0;
  state.filter = 'ALL';
  state.health = null;
  state.inventory = null;
  state.error = null;
  state.searchQuery = '';
  const input = $('searchInput');
  if (input) input.value = '';
}

function selectSite(siteId) {
  if (!siteId || siteId === state.siteId) return;
  state.siteId = siteId;
  state.priceLog.offset = 0;
  state.soldLog.offset = 0;
  try {
    localStorage.setItem('watcher.site', siteId);
  } catch {
    // private mode: selection just does not persist
  }
  const address = new URL(window.location.href);
  address.searchParams.set('site', siteId);
  window.history.replaceState({}, '', address);
  resetView();
  renderSiteTabs();
  renderSiteHeader();
  renderAll();
  load();
  if (state.view === 'store') {
    if (state.storeTab === 'price-log') void loadPriceLog();
    else if (state.storeTab === 'sold-log') void loadSoldLog();
    else if (state.storeTab === 'daily') void loadDailyView();
  }
}

function selectView(view) {
  if (!view || (view === state.view && window.location.pathname === '/')) return;
  state.view = view;
  try {
    localStorage.setItem('watcher.view', view);
  } catch {
    // private mode: selection just does not persist
  }
  const address = new URL('/', window.location.origin);
  if (state.siteId) address.searchParams.set('site', state.siteId);
  address.searchParams.set('view', view);
  if (view === 'store' && state.storeTab) address.searchParams.set('tab', state.storeTab);
  window.history.pushState({ view, siteId: state.siteId, storeTab: state.storeTab }, '', address);
  renderViewTabs();
  renderAll();
  if (view === 'manager') {
    void loadManagerView();
  } else if (view === 'store') {
    if (state.storeTab === 'price-log') void loadPriceLog();
    else if (state.storeTab === 'sold-log') void loadSoldLog();
    else if (state.storeTab === 'daily') void loadDailyView();
  }
}

function selectStoreTab(tab) {
  if (!tab || tab === state.storeTab) return;
  state.storeTab = tab;
  try {
    localStorage.setItem('watcher.storeTab', tab);
  } catch {
    // private mode: selection just does not persist
  }
  const address = new URL(window.location.href);
  address.searchParams.set('tab', tab);
  window.history.replaceState({}, '', address);
  renderStoreSubtabs();
  renderAll();
  if (tab === 'price-log') void loadPriceLog();
  else if (tab === 'sold-log') void loadSoldLog();
  else if (tab === 'daily') void loadDailyView();
}

function renderStoreSubtabs() {
  const container = $('storeSubtabs');
  if (!container) return;
  for (const btn of container.querySelectorAll('.view-tab[data-store-tab]')) {
    const active = btn.dataset.storeTab === state.storeTab;
    btn.setAttribute('aria-selected', String(active));
    btn.classList.toggle('active', active);
  }
}

function renderViewTabs() {
  const container = document.querySelector('.view-tabs:not(.store-subtabs)');
  if (!container) return;
  for (const btn of container.querySelectorAll('.view-tab')) {
    const active = btn.dataset.view === state.view;
    btn.setAttribute('aria-selected', String(active));
    btn.classList.toggle('active', active);
  }
}

// The local Node server serves a single store and has no /api/sites, so a failed lookup falls
// back to one implicit site instead of breaking the page.
async function loadSites() {
  try {
    const result = await api('/api/sites');
    state.sites = Array.isArray(result.sites) ? result.sites : [];
    if (result.defaultSiteId) state.siteId = result.defaultSiteId;
  } catch {
    state.sites = [];
  }

  if (!state.sites.length) {
    state.sites = FALLBACK_SITES.map((site) => ({ ...site }));
    if (!state.sites.some((site) => site.id === state.siteId)) state.siteId = state.sites[0].id;
    return;
  }

  const ids = state.sites.map((site) => site.id);
  let stored = null;
  try {
    stored = localStorage.getItem('watcher.site');
  } catch {
    stored = null;
  }
  const requested = new URL(window.location.href).searchParams.get('site');
  state.siteId = [requested, stored].find((id) => id && ids.includes(id)) || state.siteId;
  if (!ids.includes(state.siteId)) state.siteId = ids[0];
}

function renderAll() {
  renderDataWarning();
  renderViewTabs();
  renderStoreSubtabs();
  renderSiteTabs();
  renderSiteHeader();
  renderSummary();
  renderPull();
  renderFilters();
  renderFeed();
  renderInventory();
  renderHealth();

  const managerView = $('managerView');
  const storeSubtabs = $('storeSubtabs');
  const priceLogView = $('priceLogView');
  const soldLogView = $('soldLogView');
  const dailyView = $('dailyView');
  const vehicleDetailView = $('vehicleDetailView');
  const hero = document.querySelector('.hero');
  const searchPanel = document.querySelector('.search-panel');
  const storePanels = document.querySelectorAll('.panel:not(.manager-panel):not(.search-panel):not(.history-panel):not(.vehicle-detail-panel)');
  const inStore = state.view === 'store';
  const tab = state.storeTab || 'overview';

  if (managerView) managerView.hidden = state.view !== 'manager';
  if (storeSubtabs) storeSubtabs.hidden = !inStore;
  if (priceLogView) priceLogView.hidden = !(inStore && tab === 'price-log');
  if (soldLogView) soldLogView.hidden = !(inStore && tab === 'sold-log');
  if (dailyView) dailyView.hidden = !(inStore && tab === 'daily');
  if (vehicleDetailView) vehicleDetailView.hidden = state.view !== 'vehicle';
  if (hero) hero.hidden = state.view !== 'manager' && !inStore;
  if (searchPanel) searchPanel.hidden = !(state.view === 'manager' || (inStore && tab === 'overview'));
  for (const panel of storePanels) panel.hidden = !(inStore && tab === 'overview');
}

async function readPollVersion() {
  try {
    const response = await fetch('/api/version', { cache: 'no-store' });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.polls ? JSON.stringify(body.polls) : null;
  } catch {
    return null;
  }
}

async function autoRefresh() {
  if (document.prerendering || document.hidden || state.loading) return;
  const version = await readPollVersion();
  if (
    version &&
    version === state.pollVersion &&
    state.inventory &&
    !state.cacheUsedAt &&
    !state.lastApiError &&
    !state.sitesCacheUsedAt &&
    !state.sitesError
  ) {
    $('footerClock').textContent = new Date().toLocaleString();
    return;
  }
  await load({ quiet: true, version });
}

async function load({ quiet = false, version } = {}) {
  if (state.loading) return;
  state.loading = true;
  state.cacheUsedAt = null;
  state.lastApiError = null;
  state.sitesCacheUsedAt = null;
  state.sitesError = null;
  if (!quiet) setConnection('loading', 'Loading…');
  const versionAtStart = version === undefined ? await readPollVersion() : version;

  const invPath = state.inventoryDate
    ? withSite(`/api/inventory?date=${encodeURIComponent(state.inventoryDate)}`)
    : withSite('/api/inventory');
  const csvBtn = $('inventoryCsv');
  if (csvBtn) {
    csvBtn.href = state.inventoryDate
      ? withSite(`/api/inventory.csv?date=${encodeURIComponent(state.inventoryDate)}`)
      : withSite('/api/inventory.csv');
  }

  const sitesRequest = IS_LOCAL_HOST
    ? Promise.resolve(null)
    : api('/api/sites', {
        trackCache: false,
        onCache: (savedAt) => {
          state.sitesCacheUsedAt = state.sitesCacheUsedAt
            ? Math.min(state.sitesCacheUsedAt, savedAt)
            : savedAt;
        },
      });
  const [changesResult, healthResult, inventoryResult, mpResult, sitesResult] =
    await Promise.allSettled([
      api(withSite('/api/changes?limit=150')),
      api(withSite('/api/health')),
      api(invPath),
      api(withSite('/api/marketplace')),
      sitesRequest,
    ]);
  if (mpResult.status === 'fulfilled') {
    state.marketplaceByVin = new Map((mpResult.value?.items || []).map((item) => [item.vin, item]));
  }
  if (sitesResult.status === 'fulfilled' && sitesResult.value?.sites?.length) {
    state.sites = sitesResult.value.sites;
    if (!state.sites.some((site) => site.id === state.siteId)) state.siteId = state.sites[0].id;
  } else if (sitesResult.status === 'rejected') {
    state.sitesError = sitesResult.reason?.message || 'The store list did not refresh.';
  }

  if (changesResult.status === 'fulfilled') {
    state.items = changesResult.value.items;
    state.unseen = changesResult.value.unseenCount;
    state.feedHasMore = changesResult.value.items.length >= 150;
    state.error = null;
  } else {
    state.error = changesResult.reason.message;
  }
  if (healthResult.status === 'fulfilled') state.health = healthResult.value;
  if (inventoryResult.status === 'fulfilled') state.inventory = inventoryResult.value;

  const failures = [changesResult, healthResult, inventoryResult, mpResult].filter(
    (result) => result.status === 'rejected',
  );
  if (failures.length && !state.lastApiError) {
    state.lastApiError = failures[0].reason?.message || 'The server did not respond';
  }
  updateConnection(failures);
  state.pollVersion = failures.length ? null : versionAtStart;

  state.loading = false;
  renderAll();
  if (state.view === 'manager') {
    await loadManagerView({
      gilesInventory:
        !state.inventoryDate && state.siteId === 'giles' ? state.inventory : null,
    });
  }
}

async function markSeen(ids) {
  try {
    await api(withSite('/api/seen'), { method: 'POST', body: JSON.stringify({ ids }) });
    for (const item of state.items) {
      if (ids.includes(item.id)) item.seen = true;
    }
    state.unseen = Math.max(0, state.unseen - ids.length);
    renderSummary();
    renderFilters();
    renderFeed();
  } catch (error) {
    setConnection('bad', error.message);
  }
}

async function markAllSeen() {
  try {
    const result = await api(withSite('/api/seen'), {
      method: 'POST',
      body: JSON.stringify({ all: true }),
    });
    state.unseen = result.unseenCount ?? 0;
    for (const item of state.items) item.seen = true;
    renderSummary();
    renderFilters();
    renderFeed();
  } catch (error) {
    setConnection('bad', error.message);
  }
}

async function dismissEvent(id) {
  try {
    await api(withSite('/api/seen'), { method: 'POST', body: JSON.stringify({ dismiss: [id] }) });
    const dismissed = state.items.find((item) => item.id === id);
    if (dismissed && !dismissed.seen) state.unseen = Math.max(0, state.unseen - 1);
    state.items = state.items.filter((item) => item.id !== id);
    renderFilters();
    renderFeed();
    renderSummary();
  } catch (error) {
    setConnection('bad', error.message);
  }
}

async function clearAllEvents() {
  try {
    const result = await api(withSite('/api/seen'), {
      method: 'POST',
      body: JSON.stringify({ dismissAll: true }),
    });
    state.items = [];
    state.feedHasMore = false;
    state.unseen = result.unseenCount ?? 0;
    renderFilters();
    renderFeed();
    renderSummary();
  } catch (error) {
    setConnection('bad', error.message);
  }
}

$('pullBtn').addEventListener('click', startPull);
$('refreshBtn').addEventListener('click', () => load());
$('clearAllBtn').addEventListener('click', clearAllEvents);
$('markAllBtn').addEventListener('click', markAllSeen);
$('reloadBtn').addEventListener('click', () => load());
$('searchInput').addEventListener('input', (event) => {
  state.searchQuery = event.target.value;
  renderSearch();
});
$('searchClearBtn').addEventListener('click', () => {
  state.searchQuery = '';
  $('searchInput').value = '';
  renderSearch();
  $('searchInput').focus();
});

document.querySelectorAll('.view-tabs:not(.store-subtabs) .view-tab').forEach((btn) => {
  btn.addEventListener('click', () => selectView(btn.dataset.view));
});

$('storeSubtabs')?.addEventListener('click', (event) => {
  const btn = event.target.closest('.view-tab[data-store-tab]');
  if (btn) selectStoreTab(btn.dataset.storeTab);
});

$('managerYearPills')?.addEventListener('click', (event) => {
  const btn = event.target.closest('.seg-pill[data-year]');
  if (!btn || btn.dataset.year === state.managerYear) return;
  state.managerYear = btn.dataset.year;
  renderManagerSelectors();
  renderManagerDiscounts();
});

$('managerModelPills')?.addEventListener('click', (event) => {
  const btn = event.target.closest('.seg-pill[data-model]');
  if (!btn || btn.dataset.model === state.managerModel) return;
  state.managerModel = btn.dataset.model;
  renderManagerSelectors();
  renderManagerDiscounts();
});

async function loadMoreFeed() {
  if (!state.items.length) return;
  const oldestId = state.items.reduce((min, item) => Math.min(min, item.id), Infinity);
  if (!Number.isFinite(oldestId)) return;
  try {
    const result = await api(withSite(`/api/changes?beforeId=${oldestId}&limit=150`));
    const older = result.items || [];
    const seenIds = new Set(state.items.map((item) => item.id));
    for (const item of older) {
      if (!seenIds.has(item.id)) state.items.push(item);
    }
    state.feedHasMore = older.length >= 150;
    renderFilters();
    renderFeed();
  } catch (error) {
    setConnection('bad', error.message);
  }
}

function storeLabel(siteId) {
  return state.sites.find((s) => s.id === siteId)?.shortLabel || siteId || 'giles';
}

async function loadPriceLog() {
  const s = state.priceLog;
  const siteId = state.siteId || 'giles';
  const title = $('priceLogTitle');
  if (title) title.textContent = `${storeLabel(siteId)} — Price Log`;
  const params = new URLSearchParams({
    site: siteId,
    limit: String(s.limit),
    offset: String(s.offset),
  });
  if (s.from) params.set('from', s.from);
  if (s.to) params.set('to', s.to);
  if (s.q) params.set('q', s.q);
  const csvBtn = $('priceLogCsvBtn');
  if (csvBtn) csvBtn.href = `/api/price-log.csv?${params.toString()}`;
  try {
    const result = await api(`/api/price-log?${params.toString()}`);
    s.items = result.items || [];
    s.total = result.total ?? s.items.length;
    renderPriceLog();
  } catch (error) {
    setConnection('bad', error.message);
  }
}

function renderPriceLog() {
  const s = state.priceLog;
  const table = $('priceLogTable');
  const empty = $('priceLogEmpty');
  const info = $('priceLogPageInfo');
  const prev = $('priceLogPrev');
  const next = $('priceLogNext');
  if (!table) return;
  table.textContent = '';

  if (!s.items.length) {
    if (empty) empty.hidden = false;
  } else {
    if (empty) empty.hidden = true;
    const thead = el('thead');
    const headRow = el('tr');
    for (const label of ['Date', 'Store', 'Vehicle', 'Stock #', 'VIN', 'Old → New', 'Delta', 'VDP']) {
      headRow.append(el('th', { textContent: label }));
    }
    thead.append(headRow);
    table.append(thead);

    const tbody = el('tbody');
    for (const item of s.items) {
      const tr = el('tr', { className: 'clickable-row' });
      const itemSite = item.siteId || 'giles';
      tr.addEventListener('click', (event) => {
        if (event.target.closest('a, button')) return;
        void openVehiclePage({ siteId: itemSite, vin: item.vin, stock: item.stock, push: true });
      });
      tr.append(el('td', { textContent: relativeTime(item.createdAt), title: fullTime(item.createdAt) }));
      tr.append(el('td', { textContent: storeLabel(item.siteId) }));
      const extUrl = item.url || item.detailUrl;
      tr.append(el('td', {}, [extUrl ? externalWebsiteLink(item.title || item.vin, extUrl) : (item.title || item.vin)]));
      tr.append(el('td', { className: 'num', textContent: item.stock || '—' }));
      tr.append(el('td', { className: 'vin', textContent: item.vin }));
      tr.append(
        el('td', {
          className: 'num',
          textContent:
            item.oldPrice != null && item.newPrice != null
              ? `${moneyFmt.format(item.oldPrice)} → ${moneyFmt.format(item.newPrice)}`
              : '—',
        }),
      );
      const deltaTd = el('td', { className: 'num' });
      if (item.delta != null) {
        const sign = item.delta >= 0 ? '+' : '';
        const pct = item.deltaPct != null ? ` (${sign}${item.deltaPct}%)` : '';
        deltaTd.append(
          el('span', {
            className: `price-move ${item.delta < 0 ? 'price-down' : 'price-up'}`,
            textContent: `${sign}${moneyFmt.format(item.delta)}${pct}`,
          }),
        );
      } else {
        deltaTd.textContent = '—';
      }
      tr.append(deltaTd);
      const vdp = el('td');
      vdp.append(
        item.vin || item.stock
          ? vehicleLink('History', itemSite, item.vin, { className: 'btn btn-ghost btn-mini', stock: item.stock })
          : '—',
      );
      tr.append(vdp);
      tbody.append(tr);
    }
    table.append(tbody);
  }

  const start = s.total ? s.offset + 1 : 0;
  const end = Math.min(s.total, s.offset + s.items.length);
  if (info) info.textContent = `${start}–${end} of ${numberFmt.format(s.total)}`;
  if (prev) prev.disabled = s.offset <= 0;
  if (next) next.disabled = s.offset + s.limit >= s.total;
}

async function loadSoldLog() {
  const s = state.soldLog;
  const siteId = state.siteId || 'giles';
  const title = $('soldLogTitle');
  if (title) title.textContent = `${storeLabel(siteId)} — Sold Log`;
  const params = new URLSearchParams({
    site: siteId,
    limit: String(s.limit),
    offset: String(s.offset),
  });
  if (s.from) params.set('from', s.from);
  if (s.to) params.set('to', s.to);
  if (s.q) params.set('q', s.q);
  const csvBtn = $('soldLogCsvBtn');
  if (csvBtn) csvBtn.href = `/api/sold-log.csv?${params.toString()}`;
  try {
    const result = await api(`/api/sold-log?${params.toString()}`);
    s.items = result.items || [];
    s.total = result.total ?? s.items.length;
    renderSoldLog();
  } catch (error) {
    setConnection('bad', error.message);
  }
}

function renderSoldLog() {
  const s = state.soldLog;
  const table = $('soldLogTable');
  const empty = $('soldLogEmpty');
  const info = $('soldLogPageInfo');
  const prev = $('soldLogPrev');
  const next = $('soldLogNext');
  if (!table) return;
  table.textContent = '';

  if (!s.items.length) {
    if (empty) empty.hidden = false;
  } else {
    if (empty) empty.hidden = true;
    const thead = el('thead');
    const headRow = el('tr');
    for (const label of ['Removed / Sold', 'Store', 'Vehicle', 'Stock #', 'VIN', 'Last Price', 'First Seen', 'VDP']) {
      headRow.append(el('th', { textContent: label }));
    }
    thead.append(headRow);
    table.append(thead);

    const tbody = el('tbody');
    for (const item of s.items) {
      const tr = el('tr', { className: 'clickable-row' });
      const itemSite = item.siteId || 'giles';
      tr.addEventListener('click', (event) => {
        if (event.target.closest('a, button')) return;
        void openVehiclePage({ siteId: itemSite, vin: item.vin, stock: item.stock, push: true });
      });
      tr.append(el('td', { textContent: relativeTime(item.removedAt), title: fullTime(item.removedAt) }));
      tr.append(el('td', { textContent: storeLabel(item.siteId) }));
      const extUrl = item.url || item.detailUrl;
      tr.append(el('td', {}, [extUrl ? externalWebsiteLink(item.title || item.vin, extUrl) : (item.title || item.vin)]));
      tr.append(el('td', { className: 'num', textContent: item.stock || '—' }));
      tr.append(el('td', { className: 'vin', textContent: item.vin }));
      tr.append(el('td', { className: 'num', textContent: item.lastPrice != null ? moneyFmt.format(item.lastPrice) : '—' }));
      tr.append(el('td', { textContent: item.firstSeenAt ? relativeTime(item.firstSeenAt) : '—' }));
      const vdp = el('td');
      vdp.append(
        item.vin || item.stock
          ? vehicleLink('History', itemSite, item.vin, { className: 'btn btn-ghost btn-mini', stock: item.stock })
          : '—',
      );
      tr.append(vdp);
      tbody.append(tr);
    }
    table.append(tbody);
  }

  const start = s.total ? s.offset + 1 : 0;
  const end = Math.min(s.total, s.offset + s.items.length);
  if (info) info.textContent = `${start}–${end} of ${numberFmt.format(s.total)}`;
  if (prev) prev.disabled = s.offset <= 0;
  if (next) next.disabled = s.offset + s.limit >= s.total;
}

function timelineEntryText(entry) {
  if (entry.kind === 'event') {
    const p = entry.payload || {};
    if (entry.type === 'PRICE_CHANGED' && p.price) {
      const oldP = p.price.old != null ? Number(p.price.old) : null;
      const newP = p.price.new != null ? Number(p.price.new) : null;
      const delta = p.price.delta != null ? Number(p.price.delta) : oldP != null && newP != null ? newP - oldP : null;
      if (oldP != null && newP != null) {
        const sign = delta != null && delta >= 0 ? '+' : '';
        const pct = oldP > 0 && delta != null ? ` (${sign}${Math.round((delta / oldP) * 1000) / 10}%)` : '';
        const deltaStr = delta != null ? ` · ${sign}${moneyFmt.format(delta)}${pct}` : '';
        return `${moneyFmt.format(oldP)} → ${moneyFmt.format(newP)}${deltaStr}`;
      }
    }
    if (entry.type === 'STATUS_CHANGED' && p.status) {
      const base = `${p.status.old || '—'} → ${p.status.new || '—'}`;
      const parts = [base];
      if (p.stockChange && p.stockChange.old !== p.stockChange.new) {
        parts.push(`Stock ${p.stockChange.old || 'none'} → ${p.stockChange.new || 'none'}`);
      } else if (p.stock) {
        parts.push(`Stock #${p.stock}`);
      }
      if (p.groupChange && p.groupChange.old !== p.groupChange.new) {
        parts.push(`${GROUP_LABELS[p.groupChange.old] || p.groupChange.old} → ${GROUP_LABELS[p.groupChange.new] || p.groupChange.new}`);
      }
      return parts.join(' · ');
    }
    return entry.message || entry.type;
  }
  const parts = [];
  if (entry.prevCondition !== entry.condition) {
    parts.push(
      `Group ${GROUP_LABELS[entry.prevCondition] || entry.prevCondition || '—'} → ${
        GROUP_LABELS[entry.condition] || entry.condition || '—'
      }`,
    );
  }
  if (entry.prevStatus !== entry.status) {
    parts.push(`Status ${entry.prevStatus || '—'} → ${entry.status || '—'}`);
  }
  if (entry.prevStock !== entry.stock) {
    parts.push(`Stock ${entry.prevStock || 'none'} → ${entry.stock || 'none'}`);
  }
  if (entry.prevPrice !== entry.price) {
    parts.push(
      `Price ${entry.prevPrice != null ? moneyFmt.format(entry.prevPrice) : '—'} → ${
        entry.price != null ? moneyFmt.format(entry.price) : '—'
      }`,
    );
  }
  return (
    parts.join(' · ') ||
    [entry.price != null ? moneyFmt.format(entry.price) : 'No price', entry.status, entry.stock ? `Stock ${entry.stock}` : null]
      .filter(Boolean)
      .join(' · ')
  );
}

function renderVehicleDetailBody(body, data, siteId, vin) {
  const v = data.vehicle;
  const resolvedVin = v?.vin || data.vin || vin || '—';

  const specs = [
    ['Store', storeLabel(siteId)],
    ['Year', v?.year ?? '—'],
    ['Model', v?.model ?? '—'],
    ['Trim', v?.trim ?? '—'],
    ['Exterior Color', v?.exteriorColor || '—'],
    ['Interior Color', v?.interiorColor || '—'],
    ['Stock #', v?.stock || '—'],
    ['VIN', resolvedVin, 'vin'],
    ['MSRP', v?.msrp != null ? moneyFmt.format(v.msrp) : '—'],
    ['Advertised Price', v?.price != null ? moneyFmt.format(v.price) : '—'],
    ['Group', v?.group ? GROUP_LABELS[v.group] || v.group : '—'],
    ['Status', v?.removedAt ? 'Removed / Sold' : v?.status || '—'],
    ['First Seen', v?.firstSeenAt ? fullTime(v.firstSeenAt) : '—'],
    ['Last Seen', v?.lastSeenAt ? fullTime(v.lastSeenAt) : '—'],
  ];
  if (v?.removedAt) {
    specs.push(['Removed / Sold', fullTime(v.removedAt)]);
  }

  const dl = el('dl', { className: 'vehicle-spec-grid' });
  for (const [label, value, cls] of specs) {
    dl.append(
      el('div', {}, [
        el('dt', { textContent: label }),
        el('dd', { ...(cls ? { className: cls } : {}), textContent: String(value) }),
      ]),
    );
  }
  body.append(dl);

  const timeline = data.timeline || [];
  const timelineSec = el('div', { className: 'drawer-section' }, [
    el('h3', { textContent: `Timeline (${timeline.length})` }),
  ]);
  const list = el('ul', { className: 'timeline-list' });
  if (!timeline.length) {
    list.append(el('li', { className: 'muted small', textContent: 'No changes recorded yet.' }));
  } else {
    for (const entry of timeline) {
      const meta = entry.kind === 'event' ? metaFor(entry.type) : { label: 'Snapshot', cls: 'status' };
      const li = el('li', { className: 'timeline-item' });
      li.append(
        el('div', { className: 'timeline-item-head' }, [
          el('span', { className: `pill ${meta.cls}`, textContent: meta.label }),
          el('span', { textContent: fullTime(entry.at) }),
        ]),
      );
      li.append(el('div', { textContent: timelineEntryText(entry) }));
      list.append(li);
    }
  }
  timelineSec.append(list);
  body.append(timelineSec);

  // Per-VIN Notes
  const noteKey = v?.vin || data.vin || vin || (v?.stock ? `STOCK:${v.stock}` : null);
  const notesSec = el('div', { className: 'drawer-section' }, [el('h3', { textContent: 'Vehicle Notes' })]);
  const noteRow = el('div', { className: 'history-controls' });
  const noteInput = el('input', {
    type: 'text',
    className: 'search-input',
    placeholder: 'Add note for this vehicle…',
    'aria-label': 'Add note for this vehicle',
  });
  const noteBtn = el('button', { type: 'button', className: 'btn btn-primary btn-mini', textContent: 'Add note' });
  const noteErr = el('p', { className: 'muted small', hidden: true });
  const notesUl = el('ul', { className: 'timeline-list' });
  const renderNotesUl = (items) => {
    notesUl.textContent = '';
    if (!items || !items.length) {
      notesUl.append(el('li', { className: 'muted small', textContent: 'No notes for this vehicle yet.' }));
      return;
    }
    for (const n of items) {
      const del = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-mini',
        textContent: '×',
        title: 'Delete note',
        'aria-label': 'Delete note',
      });
      del.addEventListener('click', async () => {
        await api(`/api/notes?site=${encodeURIComponent(siteId)}&id=${n.id}`, { method: 'DELETE' });
        const next = await api(`/api/notes?site=${encodeURIComponent(siteId)}&vin=${encodeURIComponent(noteKey)}`);
        renderNotesUl(next.items);
      });
      notesUl.append(
        el('li', { className: 'timeline-item' }, [
          el('div', { className: 'timeline-item-head' }, [el('span', { textContent: fullTime(n.createdAt) }), del]),
          el('div', { textContent: n.body }),
        ]),
      );
    }
  };
  renderNotesUl(data.notes || []);
  const submitNote = async () => {
    const text = noteInput.value.trim();
    if (!text || !noteKey) return;
    noteBtn.disabled = true;
    noteErr.hidden = true;
    try {
      const res = await api(`/api/notes?site=${encodeURIComponent(siteId)}`, {
        method: 'POST',
        body: JSON.stringify({ vin: noteKey, body: text }),
      });
      noteInput.value = '';
      renderNotesUl(res.items);
    } catch (err) {
      noteErr.textContent = `Could not save note: ${err.message}`;
      noteErr.hidden = false;
    } finally {
      noteBtn.disabled = false;
    }
  };
  noteBtn.addEventListener('click', () => void submitNote());
  noteInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void submitNote();
    }
  });
  if (!noteKey) {
    noteInput.disabled = true;
    noteBtn.disabled = true;
  }
  noteRow.append(noteInput, noteBtn);
  notesSec.append(noteRow, noteErr, notesUl);
  body.append(notesSec);

  // Facebook Marketplace Flag & Price
  const mpSec = el('div', { className: 'drawer-section' }, [el('h3', { textContent: 'Facebook Marketplace' })]);
  const mpRow = el('div', { className: 'history-controls' });
  const fbPriceIn = el('input', {
    type: 'number',
    placeholder: 'FB Price ($)',
    value: data.marketplace?.fbPrice != null ? String(data.marketplace.fbPrice) : '',
  });
  const fbUrlIn = el('input', {
    type: 'url',
    className: 'search-input',
    placeholder: 'FB listing URL (optional)',
    value: data.marketplace?.fbUrl || '',
  });
  const fbSave = el('button', { type: 'button', className: 'btn btn-primary btn-mini', textContent: 'Save FB' });
  const fbClear = el('button', { type: 'button', className: 'btn btn-ghost btn-mini', textContent: 'Remove' });
  fbSave.addEventListener('click', async () => {
    await api(`/api/marketplace?site=${encodeURIComponent(siteId)}`, {
      method: 'POST',
      body: JSON.stringify({
        vin: resolvedVin,
        fbPrice: fbPriceIn.value ? Number(fbPriceIn.value) : null,
        fbUrl: fbUrlIn.value.trim() || null,
      }),
    });
    void load({ quiet: true });
  });
  fbClear.addEventListener('click', async () => {
    await api(`/api/marketplace?site=${encodeURIComponent(siteId)}&vin=${encodeURIComponent(resolvedVin)}`, {
      method: 'DELETE',
    });
    fbPriceIn.value = '';
    fbUrlIn.value = '';
    void load({ quiet: true });
  });
  mpRow.append(fbPriceIn, fbUrlIn, fbSave, fbClear);
  mpSec.append(mpRow);
  body.append(mpSec);
}

async function openVehiclePage({ siteId = state.siteId || 'giles', vin = null, stock = null, push = true } = {}) {
  const title = $('vehicleDetailTitle');
  const subtitle = $('vehicleDetailSubtitle');
  const breadcrumb = $('vehicleDetailBreadcrumb');
  const actions = $('vehicleDetailActions');
  const body = $('vehicleDetailBody');
  if (!body) return;

  if (state.view !== 'vehicle') state.previousView = state.view;
  state.view = 'vehicle';
  state.siteId = siteId || state.siteId || 'giles';
  state.vehiclePage = { siteId: state.siteId, vin, stock };

  if (push) {
    state.hasPushedVehicle = true;
    window.history.pushState(
      { view: 'vehicle', siteId: state.siteId, vin, stock },
      '',
      vehicleRouteUrl(state.siteId, vin, stock),
    );
  }

  closeVehicleDrawer();
  renderAll();
  window.scrollTo({ top: 0, behavior: 'instant' });

  const labelId = vin || (stock ? `Stock #${stock}` : 'Vehicle');
  if (breadcrumb) breadcrumb.textContent = `${storeLabel(state.siteId)} · ${labelId}`;
  if (title) title.textContent = labelId;
  if (subtitle) subtitle.textContent = 'Loading vehicle history…';
  if (actions) actions.textContent = '';
  body.textContent = '';

  try {
    const query = new URLSearchParams({ site: state.siteId });
    if (vin) query.set('vin', vin);
    else if (stock) query.set('stock', stock);
    const data = await api(`/api/vehicle?${query.toString()}`);
    const v = data.vehicle;
    const resolvedVin = v?.vin || data.vin || vin;
    state.vehiclePage.vin = resolvedVin;

    if (breadcrumb) breadcrumb.textContent = `${storeLabel(state.siteId)} · ${resolvedVin}`;
    if (title) title.textContent = v?.title || resolvedVin;
    if (subtitle) {
      subtitle.textContent = [
        storeLabel(state.siteId),
        resolvedVin,
        v?.stock ? `Stock #${v.stock}` : null,
        v?.removedAt ? 'Removed / Sold' : v?.status || null,
      ]
        .filter(Boolean)
        .join(' · ');
    }
    if (actions && v?.detailUrl) {
      actions.append(
        el('a', {
          className: 'btn btn-ghost',
          href: v.detailUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          textContent: 'View on dealer site',
        }),
      );
    }
    renderVehicleDetailBody(body, data, state.siteId, resolvedVin);
  } catch (error) {
    if (subtitle) subtitle.textContent = storeLabel(state.siteId);
    body.append(el('p', { className: 'muted small', textContent: `Failed to load vehicle history: ${error.message}` }));
  }
}

function closeVehicleDrawer() {
  const backdrop = $('vehicleDrawerBackdrop');
  if (backdrop) backdrop.hidden = true;
}

async function openVehicleDrawer(siteId, vin) {
  await openVehiclePage({ siteId, vin, push: true });
}

async function loadDailyView() {
  const input = $('dailyDateInput');
  const container = $('dailyContent');
  const title = $('dailyTitle');
  if (!container) return;
  const siteId = state.siteId || 'giles';
  if (title) title.textContent = `${storeLabel(siteId)} — Daily Summary`;
  const date =
    input?.value || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  if (input && !input.value) input.value = date;
  const csvBtn = $('dailyCsvBtn');
  if (csvBtn) csvBtn.href = withSite(`/api/daily.csv?date=${encodeURIComponent(date)}`);
  container.textContent = 'Loading daily summary…';
  try {
    const [data, invData] = await Promise.all([
      api(`/api/daily?date=${encodeURIComponent(date)}`),
      api(withSite(`/api/inventory?date=${encodeURIComponent(date)}`)),
    ]);
    container.textContent = '';

    const sc = (data.storeCounts || []).find((row) => row.siteId === siteId);
    if (sc) {
      const card = el('article', { className: `manager-store-card${sc.siteId === 'giles' ? ' is-home' : ''}` }, [
        el('div', { className: 'manager-store-head' }, [
          el('span', { className: 'manager-store-name', textContent: sc.label }),
          el('span', { className: 'pill baseline', textContent: `${sc.total} total` }),
        ]),
        el('p', {
          className: 'small',
          textContent: `New ${sc.new} · Demo ${sc.loaner} · Used ${sc.preOwned} · In Transit ${sc.inTransit}`,
        }),
      ]);
      container.append(el('div', { className: 'manager-compare-grid' }, [card]));
    }

    const arrivals = (data.arrivals || []).filter((e) => (e.siteId || 'giles') === siteId);
    const sold = (data.sold || []).filter((e) => (e.siteId || 'giles') === siteId);
    const allPriceChanges = [
      ...(data.priceChanges?.giles || []),
      ...(data.priceChanges?.competitors || []),
    ].filter((e) => (e.siteId || 'giles') === siteId);
    const stale = siteId === 'giles' ? (data.stalePreOwned || []) : [];

    const summaryParts = [
      `Arrivals: ${arrivals.length}`,
      `Sold: ${sold.length}`,
      `Price Changes: ${allPriceChanges.length}`,
    ];
    if (siteId === 'giles') summaryParts.push(`Pre-Owned, Last Price Change 6+d Ago: ${stale.length}`);

    container.append(
      el('div', { className: 'manager-block' }, [
        el('h3', { textContent: `Activity on ${data.date}` }),
        el('p', {
          className: 'small',
          textContent: summaryParts.join(' · '),
        }),
      ]),
    );

    const invCounts = invData?.counts || {};
    const sourceLabel =
      invData?.source === 'reconstructed'
        ? 'Reconstructed from vehicle & event history'
        : invData?.source === 'snapshots'
          ? 'From stored daily snapshots'
          : 'Current inventory';
    const invHead = el('div', { className: 'panel-head' }, [
      el('div', {}, [
        el('h3', { textContent: `Inventory as of ${data.date}` }),
        el('p', {
          className: 'muted small',
          textContent: `${numberFmt.format(invCounts.total || 0)} vehicles · ${sourceLabel}`,
        }),
      ]),
      el('div', { className: 'panel-actions' }, [
        el('a', {
          className: 'btn btn-ghost',
          href: withSite(`/api/inventory.csv?date=${encodeURIComponent(date)}`),
          textContent: 'Download CSV',
        }),
      ]),
    ]);

    const groupsWrap = el('div', { className: 'inventory-groups' });
    const groups = [
      ['New', invData?.new || [], invCounts.new || 0, 'No new inventory on this date.'],
      ['Loaner', invData?.loaner || [], invCounts.loaner || 0, 'No loaners on this date.'],
      ['Pre-Owned', invData?.preOwned || [], invCounts.preOwned || 0, 'No pre-owned inventory on this date.'],
    ];
    for (const [label, rows, count, emptyText] of groups) {
      const table = el('table', { className: 'inventory-table', ariaLabel: `${label} inventory as of ${data.date}` });
      renderInventoryTable(table, rows, emptyText);
      groupsWrap.append(
        el('div', {}, [
          el('h4', { className: 'inventory-heading' }, [
            document.createTextNode(`${label} `),
            el('span', { className: 'inventory-count', textContent: numberFmt.format(count) }),
          ]),
          el('div', { className: 'table-scroll' }, [table]),
        ]),
      );
    }

    container.append(el('div', { className: 'manager-block' }, [invHead, groupsWrap]));
  } catch (error) {
    container.textContent = `Could not load daily summary: ${error.message}`;
  }
}

$('dailyDateInput')?.addEventListener('change', () => void loadDailyView());

$('inventoryDateInput')?.addEventListener('change', (e) => {
  state.inventoryDate = e.target.value;
  void load();
});

$('feeToggleBtn')?.addEventListener('click', () => {
  state.preOwnedFeeMode = state.preOwnedFeeMode === 'inclusive' ? 'base' : 'inclusive';
  $('feeToggleBtn').textContent =
    state.preOwnedFeeMode === 'inclusive' ? 'Used price: Fee-inclusive' : 'Used price: Base (+fee)';
  renderInventory();
});

async function loadManagerNotes() {
  const list = $('managerNotesList');
  if (!list) return;
  try {
    const res = await api('/api/notes?site=giles');
    list.textContent = '';
    for (const n of res.items || []) {
      const del = el('button', { type: 'button', className: 'btn btn-ghost btn-mini', textContent: '×' });
      del.addEventListener('click', async () => {
        await api(`/api/notes?site=giles&id=${n.id}`, { method: 'DELETE' });
        void loadManagerNotes();
      });
      list.append(
        el('li', { className: 'timeline-item' }, [
          el('div', { className: 'timeline-item-head' }, [el('span', { textContent: fullTime(n.createdAt) }), del]),
          el('div', { textContent: n.body }),
        ]),
      );
    }
  } catch {
    // ignore if notes endpoint unavailable
  }
}

$('managerNoteAddBtn')?.addEventListener('click', async () => {
  const input = $('managerNoteInput');
  if (!input || !input.value.trim()) return;
  await api('/api/notes?site=giles', {
    method: 'POST',
    body: JSON.stringify({ body: input.value.trim() }),
  });
  input.value = '';
  void loadManagerNotes();
});

$('feedLoadMoreBtn')?.addEventListener('click', () => void loadMoreFeed());
$('vehicleBackBtn')?.addEventListener('click', () => {
  if (state.hasPushedVehicle) {
    state.hasPushedVehicle = false;
    window.history.back();
  } else {
    selectView(state.previousView || 'manager');
  }
});
$('drawerCloseBtn')?.addEventListener('click', closeVehicleDrawer);
$('vehicleDrawerBackdrop')?.addEventListener('click', (event) => {
  if (event.target === $('vehicleDrawerBackdrop')) closeVehicleDrawer();
});

$('priceLogFrom')?.addEventListener('change', (e) => {
  state.priceLog.from = e.target.value;
  state.priceLog.offset = 0;
  void loadPriceLog();
});
$('priceLogTo')?.addEventListener('change', (e) => {
  state.priceLog.to = e.target.value;
  state.priceLog.offset = 0;
  void loadPriceLog();
});
$('priceLogSearch')?.addEventListener('input', (e) => {
  state.priceLog.q = e.target.value;
  state.priceLog.offset = 0;
  void loadPriceLog();
});
$('priceLogPrev')?.addEventListener('click', () => {
  state.priceLog.offset = Math.max(0, state.priceLog.offset - state.priceLog.limit);
  void loadPriceLog();
});
$('priceLogNext')?.addEventListener('click', () => {
  state.priceLog.offset += state.priceLog.limit;
  void loadPriceLog();
});

$('soldLogFrom')?.addEventListener('change', (e) => {
  state.soldLog.from = e.target.value;
  state.soldLog.offset = 0;
  void loadSoldLog();
});
$('soldLogTo')?.addEventListener('change', (e) => {
  state.soldLog.to = e.target.value;
  state.soldLog.offset = 0;
  void loadSoldLog();
});
$('soldLogSearch')?.addEventListener('input', (e) => {
  state.soldLog.q = e.target.value;
  state.soldLog.offset = 0;
  void loadSoldLog();
});
$('soldLogPrev')?.addEventListener('click', () => {
  state.soldLog.offset = Math.max(0, state.soldLog.offset - state.soldLog.limit);
  void loadSoldLog();
});
$('soldLogNext')?.addEventListener('click', () => {
  state.soldLog.offset += state.soldLog.limit;
  void loadSoldLog();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void autoRefresh();
});

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data) return;
  if (event.data.type === 'VOLVO_EXTENSION_READY') {
    renderPull();
  } else if (event.data.type === 'VOLVO_PULL_STATE' && event.data.state) {
    const s = event.data.state;
    pull.running = Boolean(s.running);
    pull.message = s.running
      ? s.step || 'Pulling all stores…'
      : [s.summary, s.error].filter(Boolean).join(' · ');
    renderPull();
    if (!s.running) void load({ quiet: true });
  }
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

function parseVehicleRoute(locationHref = window.location.href) {
  const url = new URL(locationHref);
  const params = url.searchParams;
  const vinParam = params.get('vin');
  const stockParam = params.get('stock');
  const siteParam = params.get('site');
  if (url.pathname === '/vehicle' || url.pathname.startsWith('/vehicle/') || vinParam || stockParam) {
    let vin = vinParam || null;
    let stock = stockParam || null;
    if (!vin && !stock && url.pathname.startsWith('/vehicle/')) {
      const slug = decodeURIComponent(url.pathname.slice('/vehicle/'.length).replace(/\/+$/, ''));
      if (slug) {
        if (/^[A-HJ-NPR-Z0-9]{17}$/i.test(slug)) vin = slug.toUpperCase();
        else stock = slug;
      }
    }
    if (vin || stock) return { siteId: siteParam || null, vin, stock };
  }
  return null;
}

window.addEventListener('popstate', () => {
  const route = parseVehicleRoute();
  if (route) {
    void openVehiclePage({
      siteId: route.siteId || state.siteId || 'giles',
      vin: route.vin,
      stock: route.stock,
      push: false,
    });
    return;
  }
  const params = new URL(window.location.href).searchParams;
  const requestedView = params.get('view');
  const requestedTab = params.get('tab');
  const requestedSite = params.get('site');
  if (requestedSite) state.siteId = requestedSite;
  state.view = ['store', 'manager'].includes(requestedView) ? requestedView : 'manager';
  if (['overview', 'price-log', 'sold-log', 'daily'].includes(requestedTab)) {
    state.storeTab = requestedTab;
  }
  renderAll();
  if (state.view === 'manager') void loadManagerView();
  else if (state.view === 'store') {
    if (state.storeTab === 'price-log') void loadPriceLog();
    else if (state.storeTab === 'sold-log') void loadSoldLog();
    else if (state.storeTab === 'daily') void loadDailyView();
  }
});

async function init() {
  await loadSites();
  const params = new URL(window.location.href).searchParams;
  const requestedView = params.get('view');
  const requestedTab = params.get('tab');
  const requestedSite = params.get('site');
  const validTabs = ['overview', 'price-log', 'sold-log', 'daily'];
  if (['price-log', 'sold-log', 'daily'].includes(requestedView)) {
    state.view = 'store';
    state.storeTab = requestedView;
  } else if (['store', 'manager'].includes(requestedView)) {
    state.view = requestedView;
  } else if (requestedSite && requestedSite !== 'giles') {
    state.view = 'store';
  }
  if (validTabs.includes(requestedTab)) {
    state.storeTab = requestedTab;
  } else if (!['price-log', 'sold-log', 'daily'].includes(requestedView)) {
    try {
      const savedTab = localStorage.getItem('watcher.storeTab');
      if (validTabs.includes(savedTab)) state.storeTab = savedTab;
    } catch {
      // private mode
    }
  }
  const vehicleRoute = parseVehicleRoute();
  renderViewTabs();
  renderStoreSubtabs();
  renderSiteTabs();
  renderSiteHeader();
  if (vehicleRoute) {
    await openVehiclePage({
      siteId: vehicleRoute.siteId || state.siteId,
      vin: vehicleRoute.vin,
      stock: vehicleRoute.stock,
      push: false,
    });
    void load({ quiet: true });
    return;
  }
  await load();
  if (state.view === 'store') {
    if (state.storeTab === 'price-log') void loadPriceLog();
    else if (state.storeTab === 'sold-log') void loadSoldLog();
    else if (state.storeTab === 'daily') void loadDailyView();
  }
}

let initialized = false;
function startApp() {
  if (initialized) return;
  initialized = true;
  void init();
}

if (document.prerendering) {
  document.addEventListener('prerenderingchange', startApp, { once: true });
} else {
  startApp();
}

window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  state.inventory = null;
  state.items = [];
  state.managerStores = { giles: null, 'baton-rouge': null, bergeron: null };
  renderAll();
  void load();
});

// D1's free tier bills row reads, and one full dashboard load reads the inventory and its
// change events. Every minute, ask for the cheap poll version first; read the full data only
// when a store has a new poll. Hidden tabs do not poll.
setInterval(() => {
  void autoRefresh();
}, 60_000);
