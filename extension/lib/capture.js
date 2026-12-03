const SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractNextUrls(html, pageUrl) {
  const base = new URL(pageUrl);
  const currentStart = Number(base.searchParams.get('start') || 0);
  const candidates = [];
  const relNext = /<(?:link|a)\b[^>]*\brel=["']?next["']?[^>]*>/gi;
  for (const match of html.matchAll(relNext)) {
    const href = /\b(?:data-)?href=["']([^"']+)["']/i.exec(match[0]);
    if (href) candidates.push(href[1]);
  }
  const startLinks = /<a\b[^>]*\bhref=["']([^"']*start=[^"']*)["'][^>]*>/gi;
  for (const match of html.matchAll(startLinks)) {
    candidates.push(match[1]);
  }

  const out = [];
  const seen = new Set();
  for (const raw of candidates) {
    let resolved;
    try {
      resolved = new URL(raw, pageUrl).toString();
    } catch {
      continue;
    }
    const u = new URL(resolved);
    if (u.hostname !== base.hostname || u.pathname !== base.pathname) continue;
    const s = u.searchParams.get('start');
    if (s != null && Number(s) <= currentStart) continue;
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

export async function captureBergeron(apiBase, onProgress = () => {}) {
  const startUrl = 'https://www.bergeronvolvocars.com/all-inventory/index.htm';
  const queue = [startUrl];
  const visited = new Set();
  const pages = [];
  const maxPages = 12;

  while (queue.length && pages.length < maxPages) {
    const url = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);
    onProgress(`Bergeron: page ${pages.length + 1}…`);

    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) {
      throw new Error(`Bergeron HTTP ${res.status} on ${url}`);
    }
    const html = await res.text();
    pages.push({ url: res.url || url, html });

    for (const next of extractNextUrls(html, res.url || url)) {
      if (!visited.has(next)) queue.push(next);
    }
    if (queue.length) await SLEEP(450);
  }

  onProgress(`Bergeron: uploading ${pages.length} page(s)…`);
  const post = await fetch(`${apiBase}/api/capture?site=bergeron`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pages }),
  });
  const body = await post.json().catch(() => ({}));
  if (!post.ok) {
    throw new Error(body.error || `Bergeron capture failed (HTTP ${post.status})`);
  }
  return body;
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('Timed out loading competitor page'));
    }, timeoutMs);

    function listener(updatedId, info) {
      if (updatedId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Executed inside the live Baton Rouge browser tab so Akamai cookies and TLS session apply.
async function collectBatonRougeInPage() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pages = [{ url: window.location.href, html: document.documentElement.outerHTML }];
  const seenUrls = new Set([window.location.href]);

  const modelUrls = new Set();
  for (const a of document.querySelectorAll('a[href*="/inventory/new/volvo/"]')) {
    try {
      const u = new URL(a.getAttribute('href'), window.location.origin);
      u.search = '';
      u.hash = '';
      if (/^\/inventory\/new\/volvo\/[a-z0-9-]+$/i.test(u.pathname)) {
        modelUrls.add(u.toString());
      }
    } catch {
      // ignore malformed href
    }
  }

  for (const baseModelUrl of modelUrls) {
    if (seenUrls.has(baseModelUrl)) continue;
    seenUrls.add(baseModelUrl);
    await sleep(350);

    const res = await fetch(baseModelUrl, { credentials: 'include' });
    if (!res.ok) continue;
    const html = await res.text();
    pages.push({ url: baseModelUrl, html });

    // Team Velocity renders 10 vehicles per page; if Results: N Vehicles > 10, fetch page=2..K.
    const countMatch = /Results:\s*(\d+)\s*Vehicles?/i.exec(html);
    const total = countMatch ? Number(countMatch[1]) : 0;
    const totalPages = total > 10 ? Math.min(8, Math.ceil(total / 10)) : 1;
    for (let p = 2; p <= totalPages; p += 1) {
      const pageUrl = `${baseModelUrl}?page=${p}`;
      if (seenUrls.has(pageUrl)) continue;
      seenUrls.add(pageUrl);
      await sleep(350);
      const r2 = await fetch(pageUrl, { credentials: 'include' });
      if (!r2.ok) break;
      pages.push({ url: pageUrl, html: await r2.text() });
    }
  }

  return pages;
}

export async function captureBatonRouge(apiBase, onProgress = () => {}) {
  onProgress('Baton Rouge: opening background tab…');
  const tab = await chrome.tabs.create({
    url: 'https://www.volvocarsbatonrouge.com/inventory/new',
    active: false,
  });

  try {
    await waitForTabComplete(tab.id);
    await SLEEP(1500);
    onProgress('Baton Rouge: collecting model pages…');

    const [{ result: pages }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: collectBatonRougeInPage,
    });

    if (!Array.isArray(pages) || !pages.length) {
      throw new Error('Baton Rouge returned no pages');
    }

    onProgress(`Baton Rouge: uploading ${pages.length} page(s)…`);
    const post = await fetch(`${apiBase}/api/capture?site=baton-rouge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pages }),
    });
    const body = await post.json().catch(() => ({}));
    if (!post.ok) {
      throw new Error(body.error || `Baton Rouge capture failed (HTTP ${post.status})`);
    }
    return body;
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

export async function triggerGilesSweep(apiBase, onProgress = () => {}) {
  onProgress('Giles: starting sweep…');
  const res = await fetch(`${apiBase}/api/sweep?site=giles`, { method: 'POST' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 409) {
    throw new Error(body.error || `Giles sweep failed (HTTP ${res.status})`);
  }
  return body;
}
