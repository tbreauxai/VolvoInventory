import { getChanges, getSummary } from './lib/api.js';
import { captureBergeron, captureBatonRouge, captureCurrentTab, triggerGilesSweep } from './lib/capture.js';
import { getLocal, getSettings, setLocal } from './lib/settings.js';
import { formatMoney, typeLabel } from './lib/format.js';

const ALARM = 'giles-inventory-poll';
const NOTIFY_TARGETS_KEY = 'notificationTargets';
const CLOUD_FALLBACK = 'https://volvoinventory.pages.dev';
let refreshing = false;
let pullingAll = false;

function truncate(text, length = 180) {
  const value = String(text || '');
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}

async function setBadge({ count = null, error = null } = {}) {
  if (error) {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#b42318' });
    await chrome.action.setTitle({ title: `Giles inventory watcher — ${error}` });
    return;
  }
  const text = count > 99 ? '99+' : count > 0 ? String(count) : '';
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: '#0a2540' });
  await chrome.action.setTitle({
    title:
      count > 0
        ? `Giles inventory watcher — ${count} unseen change${count === 1 ? '' : 's'}`
        : 'Giles inventory watcher — all caught up',
  });
}

async function ensureAlarm() {
  const settings = await getSettings();
  await chrome.alarms.clear(ALARM);
  chrome.alarms.create(ALARM, {
    delayInMinutes: 0.2,
    periodInMinutes: Math.max(1, Number(settings.pollMinutes) || 1),
  });
}

function notificationFor(event) {
  const payload = event.payload || {};
  const title = payload.title || 'Vehicle';
  switch (event.type) {
    case 'NEW_LISTING':
      return {
        title: 'New listing',
        message: truncate(`${title}${payload.priceText ? ` · ${payload.priceText}` : ''}`),
      };
    case 'PRICE_CHANGED': {
      const oldPrice = Number(payload.price?.old);
      const newPrice = Number(payload.price?.new);
      const changed =
        payload.price?.old != null &&
        payload.price?.new != null &&
        Number.isFinite(oldPrice) &&
        Number.isFinite(newPrice) &&
        newPrice !== oldPrice;
      return {
        title: changed && newPrice < oldPrice ? 'Price drop' : 'Price increase',
        message: truncate(
          `${title}: ${formatMoney(payload.price?.old)} → ${formatMoney(payload.price?.new)}`,
        ),
      };
    }
    case 'DISCOUNT_CHANGED':
      return {
        title: 'Discount changed',
        message: truncate(
          `${title}: ${formatMoney(payload.discountChange?.old)} → ${formatMoney(payload.discountChange?.new)}`,
        ),
      };
    case 'MSRP_CHANGED':
      return {
        title: 'MSRP changed',
        message: truncate(
          `${title}: ${formatMoney(payload.msrpChange?.old)} → ${formatMoney(payload.msrpChange?.new)}`,
        ),
      };
    case 'STATUS_CHANGED':
      return {
        title: 'Arrived on the lot',
        message: truncate(`${title} is now On The Lot`),
      };
    case 'MILEAGE_CHANGED':
      return {
        title: 'Mileage changed',
        message: truncate(`${title}: ${payload.mileage?.old} → ${payload.mileage?.new} mi`),
      };
    case 'REMOVED_OR_SOLD':
      return { title: 'Sold or removed', message: truncate(title) };
    case 'SCRAPE_FAILED':
      return { title: 'Watcher needs attention', message: truncate(event.message) };
    case 'BASELINE_RESET':
      return { title: 'Baseline reset', message: truncate(event.message) };
    default:
      return { title: typeLabel(event.type), message: truncate(event.message) };
  }
}

function shouldNotify(event, settings) {
  if (!settings.notifications) return false;
  if (!settings.notifyTypes?.[event.type]) return false;
  if (event.type === 'PRICE_CHANGED') {
    const price = event.payload?.price;
    if (price?.old == null || price?.new == null) return false;
    const oldPrice = Number(price.old);
    const newPrice = Number(price.new);
    return Boolean(
      Number.isFinite(oldPrice) &&
        Number.isFinite(newPrice) &&
        newPrice < oldPrice,
    );
  }
  if (event.type === 'STATUS_CHANGED') {
    return Boolean(event.payload?.status?.arrivedOnLot);
  }
  return true;
}

async function fetchChangesSince(serverUrl, fallbackUrl, since) {
  const pageSize = 500;
  const maxPages = 20;
  let cursor = since;
  const items = [];

  for (let page = 0; page < maxPages; page += 1) {
    const changes = await getChanges({
      serverUrl,
      fallbackUrl,
      since: cursor,
      limit: pageSize,
      ascending: true,
    });
    const batch = (changes.items || [])
      .filter((item) => item.id > cursor)
      .sort((a, b) => a.id - b.id);
    if (!batch.length) break;
    items.push(...batch);
    cursor = batch[batch.length - 1].id;
    if (batch.length < pageSize) break;
  }

  return items;
}

async function maybeNotify(settings, activeServerUrl) {
  const lastNotifiedId = Number(await getLocal('lastNotifiedId', 0)) || 0;
  const items = await fetchChangesSince(settings.serverUrl, settings.fallbackUrl, lastNotifiedId);
  if (!items.length) return;

  // Items are ascending, so this is the newest event actually inspected. If a very
  // large backlog exceeds the page cap, the next alarm continues from here.
  const newestId = items[items.length - 1].id;
  const eligible = items
    .filter((item) => !item.seen && shouldNotify(item, settings))
    .sort((a, b) => a.id - b.id);

  const targets = await getLocal(NOTIFY_TARGETS_KEY, {});
  const individual = eligible.slice(-4);
  let sent = 0;

  for (const event of individual) {
    const id = `giles-${event.id}`;
    const { title, message } = notificationFor(event);
    const url = event.url || event.payload?.url || null;
    targets[id] = url ? { url, eventId: event.id } : { url: activeServerUrl, eventId: event.id };
    chrome.notifications.create(
      id,
      {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title,
        message,
        contextMessage: 'Giles Volvo Cars',
        priority: event.priority >= 80 ? 2 : 1,
      },
      () => {
        if (chrome.runtime.lastError) {
          console.warn('Notification failed', chrome.runtime.lastError.message);
        }
      },
    );
    sent += 1;
  }

  if (eligible.length > individual.length) {
    const id = `giles-batch-${newestId}`;
    targets[id] = { url: activeServerUrl, eventId: newestId };
    chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Inventory changes',
      message: `${eligible.length - individual.length} more changes are waiting in the watcher dashboard.`,
      contextMessage: 'Giles Volvo Cars',
    });
    sent += 1;
  }

  await setLocal(NOTIFY_TARGETS_KEY, targets);
  await setLocal('lastNotifiedId', newestId);
}

async function refresh() {
  if (refreshing) return { ok: true, skipped: true };
  refreshing = true;
  try {
    const settings = await getSettings();
    let activeUrl = settings.serverUrl;
    const summary = await getSummary({
      serverUrl: settings.serverUrl,
      fallbackUrl: settings.fallbackUrl,
      onServerUsed: (used) => {
        activeUrl = used;
      },
    });
    await setBadge({ count: summary.unseenCount || 0 });
    await maybeNotify(settings, activeUrl);
    return { ok: true, unseenCount: summary.unseenCount || 0 };
  } catch (error) {
    await setBadge({ error: error.message });
    return { ok: false, error: error.message };
  } finally {
    refreshing = false;
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    await ensureAlarm();
    if (details.reason === 'install') {
      try {
        const settings = await getSettings();
        const summary = await getSummary({
          serverUrl: settings.serverUrl,
          fallbackUrl: settings.fallbackUrl,
        });
        await setLocal('lastNotifiedId', summary.latestEventId || 0);
      } catch {
        // The server may not be running yet; the first successful poll sets the baseline.
      }
    }
    await refresh();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    const stale = await getLocal('pullAllState', null);
    if (stale?.running) {
      await setLocal('pullAllState', { ...stale, running: false, step: null, error: 'Interrupted by browser restart' });
    }
    await ensureAlarm();
    await refresh();
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void refresh();
});

chrome.notifications.onClicked.addListener((notificationId) => {
  void (async () => {
    const targets = await getLocal(NOTIFY_TARGETS_KEY, {});
    const target = targets[notificationId];
    const url = target?.url;
    if (url) chrome.tabs.create({ url });
    chrome.notifications.clear(notificationId);
  })();
});

async function pullAllStores() {
  if (pullingAll) return { ok: false, error: 'Already running' };
  pullingAll = true;
  const settings = await getSettings();
  const apiBase = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(settings.serverUrl)
    ? CLOUD_FALLBACK
    : settings.serverUrl;

  const setStep = (step) => setLocal('pullAllState', { running: true, step, error: null, summary: null });
  await setStep('Starting all-store pull…');

  const summary = [];
  const errors = [];

  try {
    try {
      await triggerGilesSweep(apiBase, setStep);
      summary.push('Giles: sweep started');
    } catch (e) {
      errors.push(`Giles: ${e.message}`);
    }

    try {
      const berg = await captureBergeron(apiBase, setStep);
      summary.push(`Bergeron: ${berg.total ?? 0} VINs`);
    } catch (e) {
      errors.push(`Bergeron: ${e.message}`);
    }

    try {
      const br = await captureBatonRouge(apiBase, setStep);
      const countText =
        br.totalCount && br.total < br.totalCount
          ? `${br.total ?? 0}/${br.totalCount}`
          : `${br.total ?? 0}`;
      summary.push(`Baton Rouge: ${countText} VINs`);
    } catch (e) {
      errors.push(`Baton Rouge: ${e.message}`);
    }

    await setLocal('pullAllState', {
      running: false,
      step: null,
      summary: summary.join(' · '),
      error: errors.length ? errors.join(' | ') : null,
      finishedAt: new Date().toISOString(),
    });
    await refresh();
    return { ok: errors.length === 0, summary, errors };
  } finally {
    pullingAll = false;
  }
}

async function captureActiveTab() {
  const settings = await getSettings();
  const apiBase = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(settings.serverUrl)
    ? CLOUD_FALLBACK
    : settings.serverUrl;
  const setStep = (step) => setLocal('pullAllState', { running: true, step, error: null, summary: null });
  try {
    const res = await captureCurrentTab(apiBase, setStep);
    await setLocal('pullAllState', {
      running: false,
      step: null,
      summary: `${res.siteId}: captured ${res.total ?? 0} VINs`,
      error: null,
      finishedAt: new Date().toISOString(),
    });
    await refresh();
    return { ok: true, ...res };
  } catch (e) {
    await setLocal('pullAllState', {
      running: false,
      step: null,
      summary: null,
      error: e.message,
      finishedAt: new Date().toISOString(),
    });
    return { ok: false, error: e.message };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'pull-all-stores') {
    pullAllStores().then(sendResponse);
    return true;
  }
  if (message?.type === 'capture-current-tab') {
    captureActiveTab().then(sendResponse);
    return true;
  }
  if (message?.type === 'refresh') {
    refresh().then(sendResponse);
    return true;
  }
  if (message?.type === 'settings-changed') {
    ensureAlarm()
      .then(() => refresh())
      .then(sendResponse);
    return true;
  }
  return false;
});
