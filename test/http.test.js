import assert from 'node:assert/strict';
import test from 'node:test';
import { PoliteClient } from '../src/http.js';
import { isAllowedByRobots, parseRobots } from '../src/robots.js';
import { BASE, testConfig, testLogger } from './support/helpers.js';

const config = testConfig(process.cwd());
config.crawl.minDelayMs = 1;
config.crawl.jitterMs = 0;

test('robots parsing uses longest-match rules and wildcards', () => {
  const parsed = parseRobots(`
User-agent: *
Disallow: /api/
Allow: /all-inventory/
Disallow: /*ajax.htm$
`);
  assert.equal(isAllowedByRobots(parsed, 'GilesInventoryWatcher', '/api/inventory').allowed, false);
  assert.equal(isAllowedByRobots(parsed, 'GilesInventoryWatcher', '/all-inventory/index.htm').allowed, true);
  assert.equal(isAllowedByRobots(parsed, 'GilesInventoryWatcher', '/search/ajax.htm').allowed, false);
  assert.equal(isAllowedByRobots(parsed, 'GilesInventoryWatcher', '/new-inventory/index.htm').allowed, true);
});

test('the client refuses /api/, /apis/, detail pages, forms and off-site hosts before any fetch', async () => {
  let calls = 0;
  const client = new PoliteClient({
    config,
    logger: testLogger(),
    fetchImpl: async () => {
      calls += 1;
      throw new Error('fetch must not run for blocked URLs');
    },
  });

  await assert.rejects(client.get(`${BASE}/api/inventory`), /Blocked path/);
  await assert.rejects(client.get(`${BASE}/apis/vehicles`), /Blocked path/);
  await assert.rejects(client.get(`${BASE}/inventory-detail/abc.htm`), /Blocked path/);
  await assert.rejects(client.get(`${BASE}/lead-form.htm`), /Blocked path/);
  await assert.rejects(client.get(`${BASE}/finance/apply.htm`), /Blocked path/);
  await assert.rejects(client.get('https://example.com/all-inventory/index.htm'), /Blocked off-site host/);
  assert.equal(calls, 0);
});

test('allowed pages are fetched with a contact-bearing User-Agent', async () => {
  const calls = [];
  const client = new PoliteClient({
    config,
    logger: testLogger(),
    fetchImpl: async (url, init) => {
      calls.push({ url, userAgent: init.headers['User-Agent'] });
      const isRobots = url.endsWith('/robots.txt');
      return new Response(isRobots ? 'User-agent: *\nDisallow: /api/\n' : '<html>ok</html>', {
        status: 200,
        headers: { 'content-type': isRobots ? 'text/plain' : 'text/html' },
      });
    },
  });

  const response = await client.get(`${BASE}/all-inventory/index.htm`);
  assert.equal(response.status, 200);
  assert.match(calls[0].userAgent, /GilesInventoryWatcher/);
  assert.match(calls[0].userAgent, /tests@example\.org/);
  assert.ok(calls.some((call) => call.url.endsWith('/robots.txt')));
  assert.ok(calls.some((call) => call.url.endsWith('/all-inventory/index.htm')));
});
