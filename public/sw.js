const CACHE_NAME = 'volvo-inventory-v8';
const SHELL_KEY = '/';
const SHELL_FALLBACK = '/dashboard';
const SHELL_ASSETS = [
  '/dashboard.css',
  '/dashboard.js',
  '/manifest.webmanifest',
  '/icons/icon-180.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

async function openCache() {
  return caches.open(CACHE_NAME);
}

// Chrome refuses to serve a cached response that was itself a redirect to a navigation, and
// Cloudflare Pages redirects '/' to '/dashboard'. Rebuild the saved shell as a plain 200
// response so the offline copy is always usable.
async function buildShell(response) {
  if (!response || !response.ok) return null;
  const body = await response.arrayBuffer();
  const headers = new Headers();
  headers.set('content-type', response.headers.get('content-type') || 'text/html; charset=utf-8');
  return new Response(body, { status: 200, headers });
}

async function saveShell(response) {
  const shell = await buildShell(response);
  if (!shell) return null;
  const cache = await openCache();
  await cache.put(SHELL_KEY, shell.clone());
  return shell;
}

async function saveAsset(request, response) {
  if (!response || !response.ok) return false;
  const cache = await openCache();
  await cache.put(request, response);
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      for (const url of [SHELL_KEY, SHELL_FALLBACK]) {
        try {
          const response = await fetch(new Request(url, { cache: 'no-store' }));
          if (await saveShell(response)) break;
        } catch {
          // Try the fallback page, or leave the shell for the next online visit.
        }
      }
      await Promise.allSettled(
        SHELL_ASSETS.map(async (asset) => {
          const response = await fetch(new Request(asset, { cache: 'no-store' }));
          if (!response.ok) throw new Error(`HTTP ${response.status} for ${asset}`);
          await saveAsset(asset, response);
        }),
      );
    })(),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

function isHtmlNavigation(request, url) {
  return (
    request.mode === 'navigate' ||
    url.pathname === '/' ||
    url.pathname === '/dashboard' ||
    url.pathname === '/vehicle' ||
    url.pathname.startsWith('/vehicle/') ||
    url.pathname.endsWith('.html')
  );
}

async function readCachedShell() {
  try {
    const cache = await openCache();
    return (await cache.match(SHELL_KEY)) || null;
  } catch {
    return null;
  }
}

// Pages are always fetched fresh while online and the copy kept for offline use is replaced
// with that fresh HTML. The saved shell is only served when the network fails.
async function handleNavigation(request) {
  try {
    // A navigation request carries redirect mode "manual". Copying it without overriding
    // that mode makes fetch('/') return an opaqueredirect response for the Pages 308 to
    // /dashboard, so fresh HTML was ignored and the old cached shell was served forever.
    // Force redirects to follow so an online navigation always refreshes the shell.
    const response = await fetch(
      new Request(request, { cache: 'no-store', redirect: 'follow' }),
    );
    if (response.ok) {
      let shell = null;
      try {
        shell = await buildShell(response);
      } catch {
        shell = null;
      }
      if (!shell) return response;
      try {
        const cache = await openCache();
        await cache.put(SHELL_KEY, shell.clone());
      } catch {
        // Serve the fresh network answer even when the cache write fails.
      }
      return shell;
    }
    const cached = await readCachedShell();
    return cached || response;
  } catch {
    const cached = await readCachedShell();
    return cached || Response.error();
  }
}

async function handleAsset(request) {
  try {
    const response = await fetch(new Request(request, { cache: 'no-store' }));
    if (response.ok) {
      try {
        await saveAsset(request, response.clone());
      } catch {
        // Serve the fresh network answer even when the cache write fails.
      }
      return response;
    }
    const cached = await caches.match(request);
    return cached || response;
  } catch {
    return (await caches.match(request)) || Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }

  if (isHtmlNavigation(request, url)) {
    event.respondWith(handleNavigation(request));
    return;
  }
  event.respondWith(handleAsset(request));
});
