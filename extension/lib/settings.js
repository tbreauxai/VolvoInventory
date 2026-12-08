export const DEFAULT_SETTINGS = {
  serverUrl: 'http://127.0.0.1:4319',
  fallbackUrl: 'https://volvoinventory.pages.dev',
  pollMinutes: 5,
  notifications: true,
  notifyTypes: {
    NEW_LISTING: true,
    PRICE_CHANGED: true,
    DISCOUNT_CHANGED: true,
    MSRP_CHANGED: false,
    STATUS_CHANGED: true,
    MILEAGE_CHANGED: false,
    REMOVED_OR_SOLD: false,
    SCRAPE_FAILED: false,
    BASELINE_RESET: false,
  },
};

export const EVENT_TYPE_LABELS = {
  NEW_LISTING: 'New listings',
  PRICE_CHANGED: 'Price drops',
  DISCOUNT_CHANGED: 'Discount changes',
  MSRP_CHANGED: 'MSRP changes',
  STATUS_CHANGED: 'In-transit arrivals',
  MILEAGE_CHANGED: 'Mileage changes',
  REMOVED_OR_SOLD: 'Removed or sold',
  SCRAPE_FAILED: 'Watcher failures',
  BASELINE_RESET: 'Baseline resets',
};

export function normalizeServerUrl(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error('Server URL is required');
  const url = new URL(text);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Server URL must start with http:// or https://');
  return `${url.protocol}//${url.host}`;
}

export function normalizeOptionalUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return normalizeServerUrl(text);
}

export function originPattern(serverUrl) {
  const url = new URL(normalizeServerUrl(serverUrl));
  // Chrome match patterns do not accept ports; an optional host pattern covers every port on the host.
  return `${url.protocol}//${url.hostname}/*`;
}

export async function getSettings() {
  const stored = await chrome.storage.sync.get('settings');
  const settings = stored.settings || {};
  return {
    ...DEFAULT_SETTINGS,
    ...settings,
    notifyTypes: {
      ...DEFAULT_SETTINGS.notifyTypes,
      ...(settings.notifyTypes || {}),
    },
  };
}

export async function saveSettings(settings) {
  const normalized = {
    ...DEFAULT_SETTINGS,
    ...settings,
    serverUrl: normalizeServerUrl(settings.serverUrl),
    fallbackUrl: normalizeOptionalUrl(settings.fallbackUrl ?? DEFAULT_SETTINGS.fallbackUrl),
    pollMinutes: Math.max(1, Number(settings.pollMinutes) || 1),
    notifications: Boolean(settings.notifications),
    notifyTypes: {
      ...DEFAULT_SETTINGS.notifyTypes,
      ...(settings.notifyTypes || {}),
    },
  };
  await chrome.storage.sync.set({ settings: normalized });
  return normalized;
}

export async function getLocal(key, fallback) {
  const stored = await chrome.storage.local.get(key);
  return stored[key] ?? fallback;
}

export async function setLocal(key, value) {
  await chrome.storage.local.set({ [key]: value });
}
