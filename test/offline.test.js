import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const swSource = fs.readFileSync(path.resolve('public/sw.js'), 'utf8');
const CACHE_NAME = swSource.match(/const CACHE_NAME = '([^']+)'/)[1];
const ORIGIN = 'https://dash.test';

class FakeRequest {
  constructor(input, init = {}) {
    if (input instanceof FakeRequest) {
      this.url = input.url;
      this.method = input.method;
      this.mode = input.mode;
    } else {
      this.url = new URL(String(input), `${ORIGIN}/`).href;
      this.method = (init.method || 'GET').toUpperCase();
      this.mode = init.mode || 'cors';
    }
    this.cache = init.cache || null;
  }
}

function cacheKey(request) {
  return typeof request === 'string' ? new URL(request, `${ORIGIN}/`).href : request.url;
}

function createCacheStorage() {
  const stores = new Map();
  const storeFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const cacheApi = (name) => ({
    async put(request, response) {
      storeFor(name).set(cacheKey(request), response.clone());
    },
    async match(request) {
      const hit = storeFor(name).get(cacheKey(request));
      return hit ? hit.clone() : undefined;
    },
  });
  return {
    stores,
    async open(name) {
      return cacheApi(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
    async match(request) {
      for (const name of stores.keys()) {
        const hit = storeFor(name).get(cacheKey(request));
        if (hit) return hit.clone();
      }
      return undefined;
    },
  };
}

function createWorker(fetchImpl) {
  const listeners = new Map();
  const calls = { skipWaiting: 0, claim: 0, fetch: 0 };
  const caches = createCacheStorage();
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) || []), fn]);
    },
    skipWaiting() {
      calls.skipWaiting += 1;
    },
    clients: {
      claim() {
        calls.claim += 1;
      },
    },
  };
  vm.runInNewContext(
    swSource,
    {
      self,
      caches,
      fetch: (request, init) => {
        calls.fetch += 1;
        return fetchImpl(new FakeRequest(request, init));
      },
      Request: FakeRequest,
      Response,
      Headers,
      URL,
    },
    { filename: 'public/sw.js' },
  );
  return { listeners, caches, calls };
}

async function dispatchLifecycle(worker, type) {
  let pending = null;
  const event = {
    waitUntil(promise) {
      pending = promise;
    },
  };
  for (const fn of worker.listeners.get(type) || []) fn(event);
  if (pending) await pending;
}

async function dispatchFetch(worker, request) {
  let responded = null;
  const event = {
    request,
    respondWith(promise) {
      responded = promise;
    },
  };
  for (const fn of worker.listeners.get('fetch') || []) fn(event);
  return responded ? await responded : undefined;
}

function navigation(url) {
  return new FakeRequest(url, { mode: 'navigate' });
}

function html(body) {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function redirected(response, url) {
  Object.defineProperty(response, 'redirected', { value: true, configurable: true });
  Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

function assetResponse(url) {
  return new Response(`asset:${url.pathname}`, {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
  });
}

test('service worker installs a complete offline shell including the dashboard page', async () => {
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    return url.pathname === '/' ? html('<body>shell</body>') : assetResponse(url);
  });
  await dispatchLifecycle(worker, 'install');

  assert.equal(worker.calls.skipWaiting, 1);
  assert.deepEqual(await worker.caches.keys(), [CACHE_NAME]);
  const shell = await worker.caches.match(new FakeRequest(`${ORIGIN}/`));
  assert.ok(shell, 'root shell should be cached at install');
  assert.equal(await shell.text(), '<body>shell</body>');
  for (const asset of [
    '/dashboard.css',
    '/dashboard.js',
    '/manifest.webmanifest',
    '/icons/icon-180.png',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
  ]) {
    const cached = await worker.caches.match(new FakeRequest(`${ORIGIN}${asset}`));
    assert.ok(cached, `${asset} should be cached at install`);
    assert.equal(await cached.text(), `asset:${asset}`);
  }
});

test('Pages root redirect is stored as a clean shell that offline navigation can serve', async () => {
  let online = true;
  const worker = createWorker(async (request) => {
    if (!online) throw new TypeError('Failed to fetch');
    const url = new URL(request.url);
    if (url.pathname === '/') {
      return redirected(html('<html>redirected shell</html>'), `${ORIGIN}/dashboard`);
    }
    if (url.pathname === '/dashboard') return html('<html>direct shell</html>');
    return assetResponse(url);
  });
  await dispatchLifecycle(worker, 'install');

  const saved = await worker.caches.match(new FakeRequest(`${ORIGIN}/`));
  assert.equal(saved.redirected, false, 'cached shell must not be a redirected response');
  assert.equal(saved.status, 200);
  assert.equal(await saved.text(), '<html>redirected shell</html>');

  online = false;
  for (const request of [
    navigation(`${ORIGIN}/`),
    navigation(`${ORIGIN}/dashboard`),
    navigation(`${ORIGIN}/vehicle?site=giles&vin=YV4M22RJ6V1598211`),
    navigation(`${ORIGIN}/vehicle/55759?site=giles`),
  ]) {
    const response = await dispatchFetch(worker, request);
    assert.equal(response.status, 200);
    assert.equal(response.redirected, false);
    assert.equal(await response.text(), '<html>redirected shell</html>');
  }
});

test('install falls back to /dashboard when / fails, and survives one missing asset', async () => {
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/') return new Response('missing', { status: 404 });
    if (url.pathname === '/dashboard') return html('<html>dashboard fallback</html>');
    if (url.pathname === '/icons/icon-512.png') throw new TypeError('Failed to fetch');
    return assetResponse(url);
  });
  await dispatchLifecycle(worker, 'install');

  const shell = await worker.caches.match(new FakeRequest(`${ORIGIN}/`));
  assert.ok(shell, 'shell should come from the fallback URL');
  assert.equal(await shell.text(), '<html>dashboard fallback</html>');
  assert.ok(await worker.caches.match(new FakeRequest(`${ORIGIN}/dashboard.js`)));
  assert.equal(
    await worker.caches.match(new FakeRequest(`${ORIGIN}/icons/icon-512.png`)),
    undefined,
  );
});

test('online navigation returns fresh HTML and replaces the offline shell', async () => {
  let online = true;
  let shellBody = '<html>shell v1</html>';
  const worker = createWorker(async (request) => {
    if (!online) throw new TypeError('Failed to fetch');
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/dashboard') return html(shellBody);
    return assetResponse(url);
  });
  await dispatchLifecycle(worker, 'install');

  shellBody = '<html>shell v2</html>';
  const fresh = await dispatchFetch(worker, navigation(`${ORIGIN}/dashboard`));
  assert.equal(await fresh.text(), '<html>shell v2</html>');

  online = false;
  const offline = await dispatchFetch(worker, navigation(`${ORIGIN}/`));
  assert.equal(await offline.text(), '<html>shell v2</html>', 'offline shell must not be stale');
});

test('navigation falls back to the saved shell when the server answers with an error', async () => {
  let failing = false;
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/dashboard' && failing) {
      return new Response('server error', { status: 500 });
    }
    if (url.pathname === '/') return html('<html>saved shell</html>');
    return assetResponse(url);
  });
  await dispatchLifecycle(worker, 'install');
  failing = true;

  const response = await dispatchFetch(worker, navigation(`${ORIGIN}/dashboard`));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>saved shell</html>');
});

test('a cache write failure never hides a fresh online response', async () => {
  let shellBody = '<html>v1</html>';
  let scriptBody = 'console.log("v1")';
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/dashboard') return html(shellBody);
    if (url.pathname === '/') return html(shellBody);
    if (url.pathname === '/dashboard.js') {
      return new Response(scriptBody, { status: 200, headers: { 'content-type': 'text/javascript' } });
    }
    return assetResponse(url);
  });
  await dispatchLifecycle(worker, 'install');
  worker.caches.open = async () => {
    throw new Error('quota exceeded');
  };

  shellBody = '<html>v2</html>';
  const page = await dispatchFetch(worker, navigation(`${ORIGIN}/dashboard`));
  assert.equal(page.status, 200);
  assert.equal(await page.text(), '<html>v2</html>');

  scriptBody = 'console.log("v2")';
  const script = await dispatchFetch(worker, new FakeRequest(`${ORIGIN}/dashboard.js`));
  assert.equal(script.status, 200);
  assert.equal(await script.text(), 'console.log("v2")');
});

test('static assets refresh online and fall back to the saved copy offline', async () => {
  let online = true;
  let scriptBody = 'console.log("v1")';
  const worker = createWorker(async (request) => {
    if (!online) throw new TypeError('Failed to fetch');
    const url = new URL(request.url);
    if (url.pathname === '/dashboard.js') {
      return new Response(scriptBody, { status: 200, headers: { 'content-type': 'text/javascript' } });
    }
    if (url.pathname === '/') return html('<html>shell</html>');
    return assetResponse(url);
  });
  await dispatchLifecycle(worker, 'install');

  scriptBody = 'console.log("v2")';
  const fresh = await dispatchFetch(worker, new FakeRequest(`${ORIGIN}/dashboard.js`));
  assert.equal(await fresh.text(), 'console.log("v2")');

  online = false;
  const cached = await dispatchFetch(worker, new FakeRequest(`${ORIGIN}/dashboard.js`));
  assert.equal(await cached.text(), 'console.log("v2")');
});

test('API calls, non-GET requests and cross-origin requests bypass the service worker', async () => {
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    return url.pathname === '/' ? html('<html>shell</html>') : assetResponse(url);
  });
  await dispatchLifecycle(worker, 'install');
  const fetchesBefore = worker.calls.fetch;

  assert.equal(
    await dispatchFetch(worker, new FakeRequest(`${ORIGIN}/api/inventory?site=giles`)),
    undefined,
  );
  assert.equal(
    await dispatchFetch(
      worker,
      new FakeRequest(`${ORIGIN}/api/seen?site=giles`, { method: 'POST' }),
    ),
    undefined,
  );
  assert.equal(
    await dispatchFetch(worker, new FakeRequest('https://other.example/dashboard.js')),
    undefined,
  );
  assert.equal(worker.calls.fetch, fetchesBefore, 'bypassed requests must not be fetched by the worker');
});

test('activating a new worker deletes old caches and claims clients', async () => {
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    return url.pathname === '/' ? html('<html>shell</html>') : assetResponse(url);
  });
  await worker.caches
    .open('volvo-inventory-old')
    .then((cache) => cache.put(new FakeRequest(`${ORIGIN}/old.js`), new Response('old')));
  await dispatchLifecycle(worker, 'install');
  await dispatchLifecycle(worker, 'activate');

  assert.equal(worker.calls.claim, 1);
  assert.deepEqual(await worker.caches.keys(), [CACHE_NAME]);
});

test('navigation with no saved shell still fails cleanly when offline', async () => {
  const worker = createWorker(async () => {
    throw new TypeError('Failed to fetch');
  });
  const response = await dispatchFetch(worker, navigation(`${ORIGIN}/`));
  assert.equal(response.type, 'error');
  assert.equal(response.status, 0);
  assert.equal(response.ok, false);
});

test('dashboard registers the service worker, saves API answers and asks for persistent storage', () => {
  const dashboard = fs.readFileSync(path.resolve('public/dashboard.js'), 'utf8');
  assert.match(dashboard, /navigator\.serviceWorker\.register\('\/sw\.js'\)/);
  assert.match(dashboard, /navigator\.storage\?\.persist/);
  assert.match(dashboard, /saveApiCache\(path, data\)/);
  assert.match(dashboard, /readApiCache\(path\)/);
});
