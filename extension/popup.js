import { getChanges, getSummary, markSeen } from './lib/api.js';
import { getLocal, getSettings, setLocal } from './lib/settings.js';
import { relativeTime, typeClass, typeLabel } from './lib/format.js';

const $ = (id) => document.getElementById(id);
const state = { settings: null, activeServerUrl: null, items: [], unseen: 0, loading: false };

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'className') node.className = value;
    else if (key === 'textContent') node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) if (child) node.append(child);
  return node;
}

function setStatus(kind, text) {
  $('statusDot').className = `dot ${kind === 'ok' ? 'ok' : kind === 'bad' ? 'bad' : ''}`;
  $('statusText').textContent = text;
}

function renderItem(item) {
  const li = el('li', { className: `item ${typeClass(item.type)}${item.seen ? '' : ' unseen'}` });
  const top = el('div', { className: 'item-top' });
  top.append(el('span', { className: `pill ${typeClass(item.type)}`, textContent: typeLabel(item.type) }));
  if (!item.seen) top.append(el('span', { className: 'unseen-dot', title: 'Unseen' }));
  top.append(el('span', { className: 'item-time', textContent: relativeTime(item.createdAt) }));

  if (!item.seen) {
    const seenBtn = el('button', {
      type: 'button',
      className: 'seen-btn',
      title: 'Mark as seen',
      'aria-label': 'Mark this change as seen',
      textContent: 'Seen',
    });
    seenBtn.addEventListener('click', () => markOneSeen(item.id));
    top.append(seenBtn);
  }

  const dismiss = el('button', {
    type: 'button',
    className: 'dismiss',
    title: 'Dismiss',
    'aria-label': 'Dismiss this change',
    textContent: '×',
  });
  dismiss.addEventListener('click', () => dismissEvent(item.id));
  top.append(dismiss);

  const title = item.title || (item.type === 'SCRAPE_FAILED' ? 'Scrape failed' : typeLabel(item.type));
  const link = el('a', {
    className: 'item-title',
    href: item.url || '#',
    target: '_blank',
    rel: 'noopener noreferrer',
    textContent: title,
  });
  link.addEventListener('click', (event) => {
    event.preventDefault();
    if (item.url) chrome.tabs.create({ url: item.url });
  });

  const meta = el('div', { className: 'item-meta' });
  if (item.vin && !['SCRAPE', 'BASELINE'].includes(item.vin)) {
    meta.append(el('span', { textContent: `VIN ${item.vin}` }));
  }
  if (item.payload?.priceText && item.type !== 'PRICE_CHANGED') {
    meta.append(el('span', { textContent: item.payload.priceText }));
  }
  if (item.payload?.price) {
    const oldPrice = Number(item.payload.price.old);
    const newPrice = Number(item.payload.price.new);
    if (
      item.payload.price.old != null &&
      item.payload.price.new != null &&
      Number.isFinite(oldPrice) &&
      Number.isFinite(newPrice)
    ) {
      meta.append(
        el('span', {
          textContent: `$${oldPrice.toLocaleString()} → $${newPrice.toLocaleString()}`,
        }),
      );
    }
  }

  li.append(top, link, el('p', { className: 'item-msg', textContent: item.message }));
  if (meta.childElementCount) li.append(meta);
  return li;
}

function syncBadge(count) {
  chrome.action.setBadgeText({ text: count > 99 ? '99+' : count > 0 ? String(count) : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#0a2540' });
}

function render() {
  $('unseenLabel').textContent = state.unseen ? `${state.unseen} unseen` : 'All caught up';
  syncBadge(state.unseen);
  $('markAllBtn').disabled = state.unseen === 0;
  const list = $('list');
  list.textContent = '';
  for (const item of state.items) list.append(renderItem(item));
  $('empty').hidden = state.items.length > 0;
  $('errorBox').hidden = true;
  $('footNote').textContent = `Updates every ${state.settings?.pollMinutes || 1} min`;
}

async function saveCachedFeed() {
  try {
    await setLocal('cachedFeed', {
      unseen: state.unseen,
      items: state.items,
      savedAt: new Date().toISOString(),
      serverUrl: state.activeServerUrl || state.settings?.serverUrl || null,
    });
  } catch {
    // ignore storage quota errors
  }
}

async function load() {
  if (state.loading) return;
  state.loading = true;
  setStatus('', 'Loading…');
  try {
    state.settings = await getSettings();
    let usedServer = state.settings.serverUrl;
    const onServerUsed = (used) => {
      usedServer = used;
    };
    const [summary, changes] = await Promise.all([
      getSummary({ serverUrl: state.settings.serverUrl, fallbackUrl: state.settings.fallbackUrl, onServerUsed }),
      getChanges({
        serverUrl: state.settings.serverUrl,
        fallbackUrl: state.settings.fallbackUrl,
        since: 0,
        limit: 30,
        onServerUsed,
      }),
    ]);
    state.activeServerUrl = usedServer;
    $('serverLabel').textContent = new URL(usedServer).host;
    state.unseen = summary.unseenCount || 0;
    state.items = changes.items || [];
    setStatus('ok', 'Connected');
    render();
    await saveCachedFeed();
  } catch (error) {
    const cached = await getLocal('cachedFeed', null);
    if (cached && Array.isArray(cached.items)) {
      state.unseen = cached.unseen || 0;
      state.items = cached.items;
      render();
      setStatus('bad', `Offline · cached ${relativeTime(cached.savedAt)}`);
      $('errorBox').hidden = false;
      $('errorText').textContent = `${error.message} — showing cached feed.`;
    } else {
      setStatus('bad', 'Server unreachable');
      $('errorBox').hidden = false;
      $('errorText').textContent = error.message;
      $('list').textContent = '';
      $('empty').hidden = true;
      $('markAllBtn').disabled = true;
    }
    if (state.settings) $('serverLabel').textContent = new URL(state.settings.serverUrl).host;
  } finally {
    state.loading = false;
  }
}

async function markOneSeen(id) {
  try {
    const result = await markSeen({
      serverUrl: state.settings.serverUrl,
      fallbackUrl: state.settings.fallbackUrl,
      ids: [id],
    });
    const target = state.items.find((item) => item.id === id);
    if (target) target.seen = true;
    state.unseen =
      typeof result?.unseenCount === 'number'
        ? result.unseenCount
        : Math.max(0, state.unseen - 1);
    render();
    await saveCachedFeed();
  } catch (error) {
    setStatus('bad', error.message);
  }
}

async function markAll() {
  try {
    await markSeen({
      serverUrl: state.settings.serverUrl,
      fallbackUrl: state.settings.fallbackUrl,
      all: true,
    });
    state.unseen = 0;
    for (const item of state.items) item.seen = true;
    render();
    await saveCachedFeed();
  } catch (error) {
    setStatus('bad', error.message);
  }
}

async function dismissEvent(id) {
  try {
    await markSeen({
      serverUrl: state.settings.serverUrl,
      fallbackUrl: state.settings.fallbackUrl,
      dismiss: [id],
    });
    const dismissed = state.items.find((item) => item.id === id);
    if (dismissed && !dismissed.seen) state.unseen = Math.max(0, state.unseen - 1);
    state.items = state.items.filter((item) => item.id !== id);
    render();
    await saveCachedFeed();
  } catch (error) {
    setStatus('bad', error.message);
  }
}

function renderPullState(pullState) {
  const btn = $('pullAllBtn');
  const tabBtn = $('captureTabBtn');
  const banner = $('pullBanner');
  if (!btn || !banner) return;
  if (!pullState) {
    btn.disabled = false;
    btn.textContent = 'Pull all stores';
    if (tabBtn) tabBtn.disabled = false;
    banner.hidden = true;
    return;
  }
  btn.disabled = Boolean(pullState.running);
  btn.textContent = pullState.running ? 'Pulling…' : 'Pull all stores';
  if (tabBtn) tabBtn.disabled = Boolean(pullState.running);
  const text = pullState.running
    ? pullState.step || 'Pulling stores…'
    : [pullState.summary, pullState.error].filter(Boolean).join(' · ');
  banner.hidden = !text;
  banner.className = `pull-banner${pullState.error && !pullState.running ? ' err' : ''}`;
  banner.textContent = text;
}

$('pullAllBtn').addEventListener('click', () => {
  renderPullState({ running: true, step: 'Starting all-store pull…' });
  chrome.runtime.sendMessage({ type: 'pull-all-stores' }, () => {
    void load();
  });
});

$('captureTabBtn').addEventListener('click', () => {
  renderPullState({ running: true, step: 'Capturing current tab…' });
  chrome.runtime.sendMessage({ type: 'capture-current-tab' }, () => {
    void load();
  });
});

$('saveHtmlBtn').addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) throw new Error('No active tab');
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({ url: window.location.href, html: document.documentElement.outerHTML }),
    });
    const host = new URL(result.url).hostname.replace(/^www\./, '');
    const blob = new Blob([JSON.stringify({ pages: [result] }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${host}-capture.json`;
    a.click();
    URL.revokeObjectURL(url);
    renderPullState({ running: false, summary: `Saved ${host}-capture.json (${result.html.length} bytes)` });
  } catch (e) {
    renderPullState({ running: false, error: e.message });
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.pullAllState) {
    renderPullState(changes.pullAllState.newValue);
    if (!changes.pullAllState.newValue?.running) void load();
  }
});

$('refreshBtn').addEventListener('click', () => load());
$('markAllBtn').addEventListener('click', markAll);
$('settingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('errorOptionsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('dashboardBtn').addEventListener('click', () => {
  const target = state.activeServerUrl || state.settings?.serverUrl;
  if (target) chrome.tabs.create({ url: target });
});

getLocal('pullAllState', null).then(renderPullState);
load();
