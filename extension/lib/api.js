import { normalizeOptionalUrl, normalizeServerUrl } from './settings.js';

function isLocalUrl(base) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(base);
}

async function fetchOnce(base, path, { method = 'GET', body, timeoutMs = 10000 } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    let message = `Watcher returned HTTP ${response.status}`;
    try {
      const data = await response.json();
      if (data.error) message = data.error;
    } catch {
      // keep the HTTP message
    }
    const err = new Error(message);
    err.status = response.status;
    throw err;
  }

  return response.json();
}

export async function api(
  path,
  { serverUrl, fallbackUrl = '', method = 'GET', body, timeoutMs = 10000, onServerUsed } = {},
) {
  const primary = normalizeServerUrl(serverUrl);
  const backup = normalizeOptionalUrl(fallbackUrl);
  const hasBackup = Boolean(backup && backup !== primary);
  const primaryTimeout = hasBackup && isLocalUrl(primary) ? Math.min(timeoutMs, 1800) : timeoutMs;

  try {
    const data = await fetchOnce(primary, path, { method, body, timeoutMs: primaryTimeout });
    if (onServerUsed) onServerUsed(primary);
    return data;
  } catch (primaryErr) {
    if (!hasBackup || (primaryErr.status && primaryErr.status < 500)) {
      throw primaryErr;
    }
    try {
      const data = await fetchOnce(backup, path, { method, body, timeoutMs });
      if (onServerUsed) onServerUsed(backup);
      return data;
    } catch (backupErr) {
      throw new Error(`${primaryErr.message}; backup failed: ${backupErr.message}`);
    }
  }
}

export function getChanges({ serverUrl, fallbackUrl = '', since = 0, limit = 50, ascending = false, onServerUsed } = {}) {
  const params = new URLSearchParams({ since: String(since), limit: String(limit) });
  if (ascending) params.set('ascending', '1');
  return api(`/api/changes?${params.toString()}`, { serverUrl, fallbackUrl, onServerUsed });
}

export function getSummary({ serverUrl, fallbackUrl = '', onServerUsed } = {}) {
  return api('/api/seen', { serverUrl, fallbackUrl, onServerUsed });
}

export function markSeen({ serverUrl, fallbackUrl = '', ids = null, all = false, dismiss = [], onServerUsed } = {}) {
  return api('/api/seen', {
    serverUrl,
    fallbackUrl,
    method: 'POST',
    body: { ids, all, dismiss },
    onServerUsed,
  });
}
