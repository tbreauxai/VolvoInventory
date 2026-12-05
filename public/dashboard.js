const TYPE_META = {
  NEW_LISTING: { label: 'New listing', cls: 'new' },
  STATUS_CHANGED: { label: 'Status', cls: 'status' },
  PRICE_CHANGED: { label: 'Price', cls: 'price' },
  REMOVED_OR_SOLD: { label: 'Sold / removed', cls: 'removed' },
  MILEAGE_CHANGED: { label: 'Mileage', cls: 'mileage' },
  SCRAPE_FAILED: { label: 'Scrape failure', cls: 'failed' },
  BASELINE_RESET: { label: 'Baseline reset', cls: 'baseline' },
};

const state = {
  items: [],
  unseen: 0,
  filter: 'ALL',
  health: null,
  inventory: null,
  searchQuery: '',
  loading: false,
  error: null,
  sites: [],
  siteId: 'giles',
  view: 'manager',
  managerStores: { giles: null, 'baton-rouge': null, bergeron: null },
  managerYear: null,
  managerModel: 'XC90',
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

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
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
  return response.json();
}

function setConnection(kind, text) {
  const dot = $('connectionDot');
  dot.className = `dot ${kind === 'ok' ? 'ok' : kind === 'bad' ? 'bad' : ''}`;
  $('connectionText').textContent = text;
}

function metaFor(type) {
  return TYPE_META[type] || { label: type.replaceAll('_', ' ').toLowerCase(), cls: '' };
}

function itemTitle(item) {
  if (item.title) return item.title;
  if (item.type === 'SCRAPE_FAILED') return 'Scrape failed';
  return metaFor(item.type).label;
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
    $('lastSweep').textContent =
      poll.status === 'running'
        ? `Sweep started ${relativeTime(poll.startedAt)} · in progress`
        : `Last sweep ${relativeTime(stamp)} · ${numberFmt.format(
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
  for (const item of state.items) counts[item.type] = (counts[item.type] || 0) + 1;

  if (state.filter !== 'ALL' && !counts[state.filter]) state.filter = 'ALL';

  const container = $('filters');
  container.textContent = '';
  const entries = [['ALL', 'All']].concat(
    Object.keys(TYPE_META)
      .filter((type) => counts[type])
      .map((type) => [type, TYPE_META[type].label]),
  );

  for (const [key, label] of entries) {
    const button = el('button', {
      type: 'button',
      className: 'chip',
      role: 'tab',
      'aria-selected': String(state.filter === key),
      'data-type': key,
    });
    button.append(document.createTextNode(label));
    button.append(el('span', { className: 'count', textContent: String(counts[key] || 0) }));
    button.addEventListener('click', () => {
      state.filter = key;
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
  if (item.url) {
    const link = el('a', {
      className: 'btn btn-ghost btn-mini',
      href: item.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      textContent: 'View vehicle',
    });
    link.addEventListener('click', () => markSeen([item.id]));
    actions.append(link);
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
    const link = el('a', {
      href: item.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      textContent: itemTitle(item),
    });
    link.addEventListener('click', () => markSeen([item.id]));
    headline.append(link);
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
  const visible = state.items.filter((item) => state.filter === 'ALL' || item.type === state.filter);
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
    const row = el('tr');
    if (showGroup) {
      row.append(el('td', { textContent: GROUP_LABELS[item.group] || item.group || '—' }));
    }
    row.append(el('td', { className: 'vin', textContent: item.vin }));

    const vehicle = el('td');
    const label =
      [item.year, item.make, item.model, item.trim].filter(Boolean).join(' ') || item.title || '—';
    vehicle.append(
      item.detailUrl
        ? el('a', {
            href: item.detailUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            textContent: label,
          })
        : label,
    );
    if (item.stock) vehicle.append(el('span', { className: 'sub', textContent: `Stock ${item.stock}` }));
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
    const priceTd = el('td', {
      className: 'num',
      textContent:
        item.price != null ? moneyFmt.format(item.price) : item.priceText || '—',
    });
    if (item.fees != null && item.fees > 0) {
      priceTd.append(
        el('span', { className: 'sub', textContent: `incl. ${moneyFmt.format(item.fees)} fee` }),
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
    subtitle.textContent = 'Inventory unavailable — the API did not respond.';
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
  renderInventoryTable($('inventoryLoanerTable'), inventory.loaner || [], 'No likely loaners stored.');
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
  const site = state.sites.find((item) => item.id === siteId);
  const pollTime = site?.poll?.finishedAt || site?.poll?.startedAt;
  if (pollTime) return pollTime;
  let latestMs = 0;
  let latestIso = null;
  for (const group of [inventory?.new, inventory?.loaner, inventory?.preOwned]) {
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
  return latestIso || inventory?.generatedAt || null;
}

async function loadManagerView() {
  const [gilesResult, brResult, bergeronResult, changesResult] = await Promise.allSettled([
    api('/api/inventory?site=giles'),
    api('/api/inventory?site=baton-rouge'),
    api('/api/inventory?site=bergeron'),
    api('/api/changes?site=giles&type=PRICE_CHANGED&limit=200'),
  ]);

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

  // 6-Day Stale Pre-Owned (Giles): preOwned rows with daysSincePriceChange >= 6,
  // or daysSincePriceChange == null and daysOnLot >= 6. Sort descending by stale days.
  const stalePreOwned = [];
  if (gilesInventory?.preOwned) {
    for (const row of gilesInventory.preOwned) {
      const daysSincePriceChange = row.daysSincePriceChange;
      const daysOnLot = row.daysOnLot ?? 0;
      if (daysSincePriceChange != null && daysSincePriceChange >= 6) {
        stalePreOwned.push({ ...row, staleDays: daysSincePriceChange });
      } else if (daysSincePriceChange == null && daysOnLot >= 6) {
        stalePreOwned.push({ ...row, staleDays: daysOnLot });
      }
    }
    stalePreOwned.sort((a, b) => (b.staleDays ?? 0) - (a.staleDays ?? 0));
  }

  renderManagerStoreComparison();
  renderManagerSelectors();
  renderManagerDiscounts();
  renderManagerView(recentChanges, stalePreOwned);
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
    const totalNewLoaner = newCount + loanerCount;

    card.append(
      el('div', { className: 'manager-primary-metric' }, [
        el('span', { className: 'manager-primary-value', textContent: numberFmt.format(totalNewLoaner) }),
        el('span', { className: 'manager-primary-label', textContent: 'Total New + Loaners' }),
      ]),
    );

    const breakdown = el('dl', { className: 'manager-breakdown' });
    for (const [label, value] of [
      ['New', newCount],
      ['Loaner', loanerCount],
      ['Pre-Owned', preOwnedCount],
    ]) {
      breakdown.append(
        el('div', {}, [el('dt', { textContent: label }), el('dd', { textContent: numberFmt.format(value) })]),
      );
    }
    card.append(breakdown);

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
        best.detailUrl
          ? el('a', {
              href: best.detailUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              textContent: titleText,
            })
          : titleText,
      ]),
    );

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
      const row = el('tr');
      const payload = item.payload || {};
      const price = payload.price || {};
      const oldPrice = Number(price.old);
      const newPrice = Number(price.new);
      const delta = newPrice - oldPrice;

      const vehicle = el('td');
      const label =
        [payload.year, payload.make, payload.model, payload.trim].filter(Boolean).join(' ') ||
        payload.title ||
        '—';
      vehicle.append(
        item.url
          ? el('a', {
              href: item.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              textContent: label,
            })
          : label,
      );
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
      if (item.url) {
        vdpCell.append(
          el('a', {
            className: 'btn btn-ghost btn-mini',
            href: item.url,
            target: '_blank',
            rel: 'noopener noreferrer',
            textContent: 'View',
          }),
        );
      } else {
        vdpCell.textContent = '—';
      }
      row.append(vdpCell);

      tbody.append(row);
    }
    priceTable.append(tbody);
  }

  // --- 6-Day Stale Pre-Owned table ---
  staleTable.textContent = '';
  if (stalePreOwned.length === 0) {
    staleEmpty.hidden = false;
  } else {
    staleEmpty.hidden = true;
    const head = el('tr');
    for (const label of ['Vehicle', 'Stock #', 'VIN', 'Current Price', 'Days since change', 'Days on lot', 'VDP']) {
      head.append(el('th', { textContent: label }));
    }
    const thead = el('thead');
    thead.append(head);
    staleTable.append(thead);

    const tbody = el('tbody');
    for (const row of stalePreOwned) {
      const tr = el('tr');

      const vehicle = el('td');
      const label =
        [row.year, row.make, row.model, row.trim].filter(Boolean).join(' ') || row.title || '—';
      vehicle.append(
        row.detailUrl
          ? el('a', {
              href: row.detailUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              textContent: label,
            })
          : label,
      );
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
      if (row.detailUrl) {
        vdpCell.append(
          el('a', {
            className: 'btn btn-ghost btn-mini',
            href: row.detailUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            textContent: 'View',
          }),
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
        : 'Dealer.com inventory · full sweep every 20 minutes';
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
}

function selectView(view) {
  if (!view || view === state.view) return;
  state.view = view;
  try {
    localStorage.setItem('watcher.view', view);
  } catch {
    // private mode: selection just does not persist
  }
  const address = new URL(window.location.href);
  address.searchParams.set('view', view);
  window.history.replaceState({}, '', address);
  renderViewTabs();
  renderAll();
  if (view === 'manager') {
    void loadManagerView();
  }
}

function renderViewTabs() {
  const container = document.querySelector('.view-tabs');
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
    state.sites = [
      {
        id: 'giles',
        label: 'Giles Volvo Cars',
        shortLabel: 'Giles',
        role: 'home',
        method: 'crawl',
        status: 'live',
      },
    ];
    state.siteId = 'giles';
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
  renderViewTabs();
  renderSiteTabs();
  renderSiteHeader();
  renderSummary();
  renderPull();
  renderFilters();
  renderFeed();
  renderInventory();
  renderHealth();

  const managerView = $('managerView');
  const storePanels = document.querySelectorAll('.panel:not(.manager-panel):not(.search-panel)');
  if (state.view === 'manager') {
    managerView.hidden = false;
    for (const panel of storePanels) panel.hidden = true;
  } else {
    managerView.hidden = true;
    for (const panel of storePanels) panel.hidden = false;
  }
}

async function load({ quiet = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  if (!quiet) setConnection('loading', 'Loading…');

  const [changesResult, healthResult, inventoryResult] = await Promise.allSettled([
    api(withSite('/api/changes?limit=150')),
    api(withSite('/api/health')),
    api(withSite('/api/inventory')),
  ]);

  if (changesResult.status === 'fulfilled') {
    state.items = changesResult.value.items;
    state.unseen = changesResult.value.unseenCount;
    state.error = null;
  } else {
    state.error = changesResult.reason.message;
  }
  if (healthResult.status === 'fulfilled') state.health = healthResult.value;
  if (inventoryResult.status === 'fulfilled') state.inventory = inventoryResult.value;

  if (changesResult.status === 'fulfilled') {
    setConnection('ok', 'Connected');
  } else {
    setConnection('bad', 'Server unreachable');
  }

  state.loading = false;
  renderAll();
  if (state.view === 'manager') {
    await loadManagerView();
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

document.querySelectorAll('.view-tab').forEach((btn) => {
  btn.addEventListener('click', () => selectView(btn.dataset.view));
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

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load({ quiet: true });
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

async function init() {
  await loadSites();
  const params = new URL(window.location.href).searchParams;
  const requestedView = params.get('view');
  const requestedSite = params.get('site');
  if (requestedView === 'store' || requestedView === 'manager') {
    state.view = requestedView;
  } else if (requestedSite && requestedSite !== 'giles') {
    state.view = 'store';
  }
  renderViewTabs();
  renderSiteTabs();
  renderSiteHeader();
  await load();
}

init();
setInterval(() => load({ quiet: true }), 20_000);
