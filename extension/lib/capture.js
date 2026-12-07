const SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const JITTER_SLEEP = (minMs = 2000, spreadMs = 1400) =>
  SLEEP(minMs + Math.floor(Math.random() * spreadMs));
const AKAMAI_BLOCK_MSG =
  'Baton Rouge blocked by Akamai (Access Denied). Clear cookies for volvocarsbatonrouge.com (or open it in a normal tab / switch network) and retry.';

function canonicalizePageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const params = new URLSearchParams(u.searchParams);
    const sorted = [...params.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]),
    );
    u.search = '';
    for (const [k, v] of sorted) u.searchParams.append(k, v);
    u.hash = '';
    return u.toString();
  } catch {
    return rawUrl;
  }
}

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
  const seenStarts = new Set();
  for (const raw of candidates) {
    const decoded = String(raw).replace(/&amp;/gi, '&').trim();
    let resolved;
    try {
      resolved = canonicalizePageUrl(new URL(decoded, pageUrl).toString());
    } catch {
      continue;
    }
    const u = new URL(resolved);
    if (u.hostname !== base.hostname || u.pathname !== base.pathname) continue;
    const s = u.searchParams.get('start');
    if (s != null) {
      const startNum = Number(s);
      if (Number.isFinite(startNum) && (startNum <= currentStart || seenStarts.has(startNum))) {
        continue;
      }
      if (Number.isFinite(startNum)) seenStarts.add(startNum);
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

export async function captureBergeron(apiBase, onProgress = () => {}) {
  const startUrl = 'https://www.bergeronvolvocars.com/new-inventory/index.htm';
  const queue = [canonicalizePageUrl(startUrl)];
  const visited = new Set();
  const queued = new Set(queue);
  const seenStarts = new Set([0]);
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
    const finalUrl = canonicalizePageUrl(res.url || url);
    visited.add(finalUrl);
    pages.push({ url: finalUrl, html });

    for (const next of extractNextUrls(html, finalUrl)) {
      const nextStart = new URL(next).searchParams.get('start');
      if (nextStart != null) {
        const num = Number(nextStart);
        if (Number.isFinite(num) && seenStarts.has(num)) continue;
        if (Number.isFinite(num)) seenStarts.add(num);
      }
      if (!visited.has(next) && !queued.has(next)) {
        queued.add(next);
        queue.push(next);
      }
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

function waitForTabComplete(tabId, expectedUrl, timeoutMs = 20000) {
  const target = new URL(expectedUrl);
  return new Promise((resolve, reject) => {
    let sawLoading = false;
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`Timed out loading ${target.pathname}`));
    }, timeoutMs);

    function listener(updatedId, info, tab) {
      if (updatedId !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status !== 'complete') return;
      if (!tab?.url || !tab.url.includes(target.hostname)) return;
      if (!sawLoading && !tab.url.includes(target.pathname)) return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function navigateAndReadTab(tabId, url) {
  const done = waitForTabComplete(tabId, url);
  await chrome.tabs.update(tabId, { url });
  await done;
  const isOverview = /\/inventory\/new\/?$/i.test(url);

  const runRead = async () => {
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId },
      func: async (isOverview) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          if (isOverview) {
            const hasLinks = document.querySelector('a[href*="/inventory/new/volvo/"]');
            if (hasLinks) break;
          } else {
            const hasCards = document.querySelector('div[data-itemid][data-vin]');
            const label = document.querySelector('.vehicle_results_label')?.textContent || '';
            const isZero = /Results:\s*0\s*Vehicles?/i.test(label);
            const hasEmpty = document.querySelector('.no-results, .empty-results, [data-empty]');
            if (hasCards || isZero || hasEmpty) break;
          }
          await sleep(300);
        }
        await sleep(400);
        const modelUrls = [];
        for (const a of document.querySelectorAll('a[href*="/inventory/new/volvo/"]')) {
          try {
            const u = new URL(a.getAttribute('href'), window.location.origin);
            if (/^\/inventory\/new\/volvo\/[a-z0-9-]+$/i.test(u.pathname)) {
              u.search = '?paymenttype=cash&instock=true&intransit=true&inproduction=true';
              u.hash = '';
              if (!modelUrls.includes(u.toString())) modelUrls.push(u.toString());
            }
          } catch {
            // ignore
          }
        }
        const parseResultsCount = () => {
          const el = document.querySelector('.vehicle_results_label');
          const txt = el ? el.textContent.trim() : '';
          const m = /Results:\s*(\d+)\s*Vehicles?/i.exec(txt);
          return { labelText: txt, resultsCount: m ? Number(m[1]) : 0 };
        };
        let { labelText, resultsCount } = parseResultsCount();
        let cardCount = document.querySelectorAll('div[data-itemid]').length;
        if (!isOverview && resultsCount > cardCount) {
          for (let clickIdx = 0; clickIdx < 6 && cardCount < resultsCount; clickIdx += 1) {
            const btn = [...document.querySelectorAll('button, a')].find(
              (el) =>
                el.offsetParent !== null &&
                /^(?:load|show|view)\s+more(?:\s+vehicles?)?$/i.test((el.textContent || '').trim()),
            );
            if (!btn) break;
            const prevCount = cardCount;
            btn.click();
            const growDeadline = Date.now() + 3500;
            while (Date.now() < growDeadline) {
              await sleep(250);
              const nowCount = document.querySelectorAll('div[data-itemid]').length;
              if (nowCount > prevCount) {
                cardCount = nowCount;
                break;
              }
            }
            if (cardCount <= prevCount) break;
          }
          ({ labelText, resultsCount } = parseResultsCount());
        }
        const paginationUrls = [];
        for (const a of document.querySelectorAll(
          '.pagination a[href], a[rel="next"], a[href*="page="i], a[href*="start="i]',
        )) {
          try {
            const u = new URL(a.getAttribute('href'), window.location.origin);
            if (u.origin === window.location.origin && u.pathname === window.location.pathname) {
              const s = u.toString();
              if (s !== window.location.href && !paginationUrls.includes(s)) {
                paginationUrls.push(s);
              }
            }
          } catch {
            // ignore
          }
        }
        const totalMatch = /([\d,]+)\s+total\s+(?:[a-z-]+\s+){0,3}vehicles/i.exec(
          document.body?.innerText || '',
        );
        const storeTotal = totalMatch ? Number(totalMatch[1].replace(/,/g, '')) : 0;

        const srpContainers = [...document.querySelectorAll('.srp-vehicles-container')];
        const cards = srpContainers.length ? srpContainers : [...document.querySelectorAll('div[data-itemid]')];
        const blocks = [
          ...document.querySelectorAll('.vehicle_results_block'),
          ...cards,
          // The advertised price sits in these, and not always inside the card markup.
          ...document.querySelectorAll('[data-cta-params]'),
          ...document.querySelectorAll('script[type="application/ld+json"]'),
        ];
        const bodyText = document.body?.innerText || '';
        const blocked =
          /Access Denied/i.test(document.title) || /errors\.edgesuite\.net/i.test(bodyText);
        const html = blocks.length
          ? blocks.map((el) => el.outerHTML).join('\n')
          : document.documentElement.outerHTML;

        return {
          url: window.location.href,
          html,
          blocked,
          modelUrls,
          resultsCount,
          storeTotal,
          labelText,
          cardCount,
          paginationUrls,
          isOverview,
        };
      },
      args: [isOverview],
    });
    return result;
  };

  let result = await runRead();
  if (!result) {
    await SLEEP(800);
    result = await runRead();
  }
  if (!result) {
    throw new Error(`Could not read Baton Rouge page (${url}) — tab returned no result`);
  }
  if (result.blocked) {
    throw new Error(AKAMAI_BLOCK_MSG);
  }
  return result;
}

const FALLBACK_BR_MODELS = [
  'xc90',
  'xc90-plug-in-hybrid',
  'xc60',
  'xc60-plug-in-hybrid',
  'xc40',
  'ex90',
  'ex40',
  'ex30',
  'ec40',
  's60',
  's90',
  'v60',
  'v60-cross-country',
  'v90-cross-country',
  'c40',
];

export async function captureBatonRouge(apiBase, onProgress = () => {}) {
  const [prevTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const existingTabs = await chrome.tabs.query({ url: 'https://www.volvocarsbatonrouge.com/*' });
  const reusableTab = existingTabs.find((t) => t?.id != null);
  const createdTab = !reusableTab;
  onProgress(reusableTab ? 'Baton Rouge: using open tab…' : 'Baton Rouge: opening tab…');
  const tab = reusableTab
    ? await chrome.tabs.update(reusableTab.id, { active: true })
    : await chrome.tabs.create({ active: true });

  try {
    const overview = await navigateAndReadTab(
      tab.id,
      'https://www.volvocarsbatonrouge.com/inventory/new',
    );
    const pages = [];

    const seenPaths = new Set();
    const modelUrls = [];
    const addModelUrl = (raw) => {
      try {
        const u = new URL(raw);
        if (seenPaths.has(u.pathname)) return;
        seenPaths.add(u.pathname);
        modelUrls.push(u.toString());
      } catch {
        // ignore
      }
    };
    for (const u of overview.modelUrls || []) addModelUrl(u);
    for (const slug of FALLBACK_BR_MODELS) {
      addModelUrl(
        `https://www.volvocarsbatonrouge.com/inventory/new/volvo/${slug}?paymenttype=cash&instock=true&intransit=true&inproduction=true`,
      );
    }

    const visited = new Set([overview.url]);
    const storeTotal = overview.storeTotal || 0;
    let collectedResults = 0;
    let blockedError = null;

    try {
      for (let i = 0; i < modelUrls.length; i += 1) {
        if (storeTotal > 0 && collectedResults >= storeTotal) break;
        const baseUrl = modelUrls[i];
        if (visited.has(baseUrl)) continue;
        visited.add(baseUrl);
        await JITTER_SLEEP();
        onProgress(`Baton Rouge: model ${i + 1}/${modelUrls.length}…`);

        const page1 = await navigateAndReadTab(tab.id, baseUrl);
        if (page1.cardCount > 0) pages.push({ url: page1.url, html: page1.html });
        collectedResults += page1.resultsCount || page1.cardCount || 0;

        const cardsPerPage = Math.max(page1.cardCount || 0, 10);
        const explicitNext = (page1.paginationUrls || []).filter((u) => !visited.has(u));
        if (page1.resultsCount > page1.cardCount && explicitNext.length) {
          for (const nextStr of explicitNext.slice(0, 8)) {
            if (visited.has(nextStr)) continue;
            visited.add(nextStr);
            await JITTER_SLEEP();
            onProgress(`Baton Rouge: model ${i + 1}/${modelUrls.length} (next page)…`);
            const nextPage = await navigateAndReadTab(tab.id, nextStr);
            if (nextPage.cardCount > 0) pages.push({ url: nextPage.url, html: nextPage.html });
          }
        } else {
          const totalPages =
            page1.resultsCount > cardsPerPage
              ? Math.min(8, Math.ceil(page1.resultsCount / cardsPerPage))
              : 1;
          for (let p = 2; p <= totalPages; p += 1) {
            const nextUrl = new URL(baseUrl);
            nextUrl.searchParams.set('page', String(p));
            const nextStr = nextUrl.toString();
            if (visited.has(nextStr)) continue;
            visited.add(nextStr);
            await JITTER_SLEEP();
            onProgress(`Baton Rouge: model ${i + 1}/${modelUrls.length} (p.${p})…`);
            const nextPage = await navigateAndReadTab(tab.id, nextStr);
            if (nextPage.cardCount > 0) pages.push({ url: nextPage.url, html: nextPage.html });
            if (nextPage.cardCount < cardsPerPage) break;
          }
        }
      }
    } catch (err) {
      if (!pages.length) throw err;
      blockedError = err;
    }

    // Put overview last so SRP model cards win over overview JSON-LD while keeping the store-wide total.
    if (!blockedError) pages.push({ url: overview.url, html: overview.html });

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
    if (blockedError) {
      throw new Error(`${blockedError.message} (saved ${pages.length} partial page(s))`);
    }
    return body;
  } finally {
    if (createdTab) await chrome.tabs.remove(tab.id).catch(() => {});
    if (prevTab?.id != null && prevTab.id !== tab.id) {
      await chrome.tabs.update(prevTab.id, { active: true }).catch(() => {});
    }
  }
}

export async function captureCurrentTab(apiBase, onProgress = () => {}) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) throw new Error('No active tab found');

  const host = new URL(tab.url).hostname.toLowerCase();
  const siteId = host.includes('volvocarsbatonrouge.com')
    ? 'baton-rouge'
    : host.includes('bergeronvolvocars.com')
      ? 'bergeron'
      : null;
  if (!siteId) {
    throw new Error('Open a Baton Rouge or Bergeron inventory page first');
  }

  onProgress(`Reading ${host}…`);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const bodyText = document.body?.innerText || '';
      const blocked =
        /Access Denied/i.test(document.title) || /errors\.edgesuite\.net/i.test(bodyText);
      return { url: window.location.href, html: document.documentElement.outerHTML, blocked };
    },
  });
  if (result?.blocked) {
    throw new Error(
      siteId === 'baton-rouge'
        ? AKAMAI_BLOCK_MSG
        : `${host} returned Access Denied — clear site cookies and retry`,
    );
  }

  onProgress(`Uploading ${siteId}…`);
  const post = await fetch(`${apiBase}/api/capture?site=${siteId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pages: [result] }),
  });
  const body = await post.json().catch(() => ({}));
  if (!post.ok) {
    throw new Error(body.error || `Capture failed (HTTP ${post.status})`);
  }
  return { siteId, ...body };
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
