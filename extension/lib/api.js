import { normalizeServerUrl } from './settings.js';

export async function api(path, { serverUrl, method = 'GET', body, timeoutMs = 10000 } = {}) {
  const base = normalizeServerUrl(serverUrl);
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
    throw new Error(message);
  }

  return response.json();
}

export function getChanges({ serverUrl, since = 0, limit = 50, ascending = false } = {}) {
  const params = new URLSearchParams({ since: String(since), limit: String(limit) });
  if (ascending) params.set('ascending', '1');
  return api(`/api/changes?${params.toString()}`, { serverUrl });
}

export function getSummary({ serverUrl } = {}) {
  return api('/api/seen', { serverUrl });
}

export function markSeen({ serverUrl, ids = null, all = false, dismiss = [] } = {}) {
  return api('/api/seen', {
    serverUrl,
    method: 'POST',
    body: { ids, all, dismiss },
  });
}
