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
      this.redirect = init.redirect ?? input.redirect;
      this.cache = init.cache ?? input.cache;
    } else {
      this.url = new URL(String(input), `${ORIGIN}/`).href;
      this.method = (init.method || 'GET').toUpperCase();
      this.mode = init.mode || 'cors';
      this.redirect = init.redirect ?? 'follow';
      this.cache = init.cache ?? null;
    }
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
  const caches = createCacheStorage();
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) || []), fn]);
    },
    skipWaiting() {},
    clients: { claim() {} },
  };
  vm.runInNewContext(
    swSource,
    {
      self,
      caches,
      fetch: (request, init) => fetchImpl(new FakeRequest(request, init)),
      Request: FakeRequest,
      Response,
      Headers,
      URL,
    },
    { filename: 'public/sw.js' },
  );
  return { listeners, caches };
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

test('online root navigation follows the Pages redirect and refreshes a stale cached shell', async () => {
  let shellBody = '<!doctype html><html><body><dd id="statPages">old shell</dd></body></html>';
  const seen = [];
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    seen.push({ pathname: url.pathname, redirect: request.redirect });
    if (url.pathname === '/') {
      // Chrome navigation requests arrive with redirect mode "manual". Fetching a copy that
      // still uses manual returns an opaqueredirect (status 0) for the Pages 308 to
      // /dashboard; forcing follow returns the real redirected HTML instead.
      if (request.redirect !== 'follow') {
        return { ok: false, status: 0, type: 'opaqueredirect', url: `${ORIGIN}/` };
      }
      return redirected(html(shellBody), `${ORIGIN}/dashboard`);
    }
    if (url.pathname === '/dashboard') return html(shellBody);
    return new Response(`asset:${url.pathname}`, { status: 200 });
  });

  await dispatchLifecycle(worker, 'install');
  const initial = await worker.caches.match(new FakeRequest(`${ORIGIN}/`));
  assert.equal(await initial.text(), shellBody);

  shellBody = '<!doctype html><html><body><dd id="statLastSweep">fresh shell</dd></body></html>';
  const navigation = new FakeRequest(`${ORIGIN}/`, { mode: 'navigate', redirect: 'manual' });
  const response = await dispatchFetch(worker, navigation);

  const rootFetch = seen.filter((item) => item.pathname === '/').at(-1);
  assert.equal(rootFetch.redirect, 'follow', 'the root fetch must force redirects to follow');
  assert.equal(response.status, 200);
  assert.equal(response.redirected, false, 'navigation must get a clean non-redirect response');
  assert.equal(await response.text(), shellBody, 'navigation must return fresh HTML');
  const saved = await worker.caches.match(new FakeRequest(`${ORIGIN}/`));
  assert.equal(await saved.text(), shellBody, 'cached shell must be replaced with fresh HTML');
});

test('online navigation to /dashboard still refreshes the shell without a redirect', async () => {
  let shellBody = '<!doctype html><html><body>v1</body></html>';
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/dashboard') return html(shellBody);
    return new Response(`asset:${url.pathname}`, { status: 200 });
  });
  await dispatchLifecycle(worker, 'install');
  shellBody = '<!doctype html><html><body>v2</body></html>';
  const response = await dispatchFetch(
    worker,
    new FakeRequest(`${ORIGIN}/dashboard`, { mode: 'navigate', redirect: 'manual' }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.redirected, false);
  assert.equal(await response.text(), shellBody);
  const saved = await worker.caches.match(new FakeRequest(`${ORIGIN}/`));
  assert.equal(await saved.text(), shellBody);
});

test('dashboard renderSummary tolerates a stale shell without the last-sweep stat element', () => {
  const dashboard = fs.readFileSync(path.resolve('public/dashboard.js'), 'utf8');
  const start = dashboard.indexOf('function renderSummary()');
  const end = dashboard.indexOf('\nfunction ', start + 10);
  const summary = dashboard.slice(start, end);
  assert.match(summary, /const lastSweepStat = \$\('statLastSweep'\);/);
  assert.match(summary, /if \(lastSweepStat\) \{\s*lastSweepStat\.textContent =/);
});
