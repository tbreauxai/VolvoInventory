import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  HEALTH_URL,
  SWEEP_URL,
  isLocalMidnight,
  isPullWindow,
  localDate,
  localHour,
  pulledToday,
  runMidnightPull,
} from '../scripts/daily-giles-pull.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const noSleep = async () => {};

test('midnight window follows Central Time in winter and summer', () => {
  assert.equal(isLocalMidnight('2026-01-15T06:00:00Z'), true);
  assert.equal(isLocalMidnight('2026-01-15T05:00:00Z'), false);
  assert.equal(isLocalMidnight('2026-07-15T05:00:00Z'), true);
  assert.equal(isLocalMidnight('2026-07-15T06:00:00Z'), false);
  assert.equal(isLocalMidnight('2026-01-15T12:00:00Z'), false);

  // Winter: 05:00 UTC is 23:00 the day before, 06:00 and 07:00 are 00:00 and 01:00.
  assert.equal(localHour('2026-01-15T05:00:00Z'), 23);
  assert.equal(isPullWindow('2026-01-15T05:00:00Z'), false);
  assert.equal(isPullWindow('2026-01-15T06:00:00Z'), true);
  assert.equal(isPullWindow('2026-01-15T07:00:00Z'), true);
  // Summer: 05:00 and 06:00 UTC are 00:00 and 01:00, 07:00 is 02:00.
  assert.equal(isPullWindow('2026-07-15T05:00:00Z'), true);
  assert.equal(isPullWindow('2026-07-15T06:00:00Z'), true);
  assert.equal(isPullWindow('2026-07-15T07:00:00Z'), false);
});

test('pulledToday stops duplicate sweeps and allows a retry after a failure', () => {
  const now = '2026-01-15T07:00:00Z'; // 01:00 CST on Jan 15
  assert.equal(localDate(now), '2026-01-15');
  assert.equal(
    pulledToday({ status: 'ok', startedAt: '2026-01-15T06:00:00Z' }, now),
    true,
  );
  // 05:50 UTC on Jan 15 is still 23:50 CST on Jan 14, so it does not count as today.
  assert.equal(
    pulledToday({ status: 'ok', startedAt: '2026-01-15T05:50:00Z' }, now),
    false,
  );
  assert.equal(
    pulledToday({ status: 'failed', startedAt: '2026-01-15T06:00:00Z' }, now),
    false,
  );
  assert.equal(
    pulledToday({ status: 'running', startedAt: '2026-01-15T06:50:00Z' }, now),
    true,
  );
  assert.equal(
    pulledToday({ status: 'running', startedAt: '2026-01-15T06:30:00Z' }, now),
    false,
  );
});

test('midnight pull skips outside the window and when a sweep already succeeded today', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({
      poll: { id: 10, status: 'ok', startedAt: '2026-01-15T06:05:00Z', finishedAt: '2026-01-15T06:05:10Z' },
    });
  };

  const outside = await runMidnightPull({
    now: '2026-01-15T12:00:00Z',
    fetchImpl,
    sleepImpl: noSleep,
  });
  assert.equal(outside.ran, false);
  assert.equal(outside.reason, 'outside-midnight-window');
  assert.equal(calls.length, 0);

  const duplicate = await runMidnightPull({
    now: '2026-01-15T07:00:00Z',
    fetchImpl,
    sleepImpl: noSleep,
  });
  assert.equal(duplicate.ran, false);
  assert.equal(duplicate.reason, 'already-pulled-today');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, HEALTH_URL);
});

test('midnight pull starts only the Giles sweep and waits for its result', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init?.method === 'POST') {
      return jsonResponse({ ok: true, started: true, pollId: 55, siteId: 'giles' }, 202);
    }
    if (calls.length === 1) {
      return jsonResponse({ poll: { id: 54, status: 'ok', startedAt: '2026-01-14T06:00:00Z' } });
    }
    return jsonResponse({
      poll: {
        id: 55,
        status: 'ok',
        startedAt: '2026-01-15T06:00:00Z',
        finishedAt: '2026-01-15T06:00:10Z',
        vehiclesSeen: 95,
      },
    });
  };

  const result = await runMidnightPull({
    now: '2026-01-15T06:00:00Z',
    fetchImpl,
    sleepImpl: noSleep,
    timeoutMs: 1000,
  });
  assert.equal(result.ran, true);
  assert.equal(result.ok, true);
  assert.equal(result.poll.status, 'ok');
  assert.equal(result.poll.vehiclesSeen, 95);
  assert.ok(SWEEP_URL.endsWith('/api/sweep?site=giles'));
  assert.ok(HEALTH_URL.endsWith('/api/health?site=giles'));
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, SWEEP_URL);
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[2].url, HEALTH_URL);
});

test('midnight pull retries when today already has a failed poll and reports sweep failure', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init?.method === 'POST') {
      return jsonResponse({ ok: true, started: true, pollId: 56, siteId: 'giles' }, 202);
    }
    if (calls.length === 1) {
      return jsonResponse({
        poll: { id: 55, status: 'failed', startedAt: '2026-01-15T06:00:00Z', error: 'incomplete sweep' },
      });
    }
    return jsonResponse({
      poll: { id: 56, status: 'failed', startedAt: '2026-01-15T07:00:00Z', error: 'Scrape failed: 0 vehicles' },
    });
  };

  const result = await runMidnightPull({
    now: '2026-01-15T07:00:00Z',
    fetchImpl,
    sleepImpl: noSleep,
    timeoutMs: 1000,
  });
  assert.equal(result.ran, true);
  assert.equal(result.ok, false);
  assert.equal(result.poll.status, 'failed');
  assert.equal(calls.filter((call) => call.init?.method === 'POST').length, 1);
});

test('midnight pull handles HTTP errors, conflicts, force, and timeouts', async () => {
  const failed = await runMidnightPull({
    now: '2026-07-15T05:00:00Z',
    force: true,
    fetchImpl: async () => new Response('nope', { status: 500 }),
    sleepImpl: noSleep,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 500);

  const conflict = await runMidnightPull({
    now: '2026-07-15T05:00:00Z',
    force: true,
    waitForResult: false,
    fetchImpl: async () => jsonResponse({ error: 'A sweep is already running', pollId: 60 }, 409),
    sleepImpl: noSleep,
  });
  assert.equal(conflict.ok, true);
  assert.equal(conflict.status, 409);

  const timedOut = await runMidnightPull({
    now: '2026-07-15T05:00:00Z',
    force: true,
    timeoutMs: 0,
    fetchImpl: async (url, init) => {
      if (init?.method === 'POST') {
        return jsonResponse({ ok: true, started: true, pollId: 61, siteId: 'giles' }, 202);
      }
      return jsonResponse({ poll: { id: 61, status: 'running' } });
    },
    sleepImpl: noSleep,
  });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /did not finish/);
});

test('workflow runs the three UTC hours, calls the script, and never touches competitor stores', () => {
  const workflow = fs.readFileSync('.github/workflows/daily-giles-pull.yml', 'utf8');
  const source = fs.readFileSync('scripts/daily-giles-pull.js', 'utf8');
  assert.match(workflow, /cron:\s*'0 5,6,7 \* \* \*'/);
  assert.match(workflow, /node scripts\/daily-giles-pull\.js/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(source, /https:\/\/volvo-inventory\.pages\.dev\/api\/sweep\?site=giles/);
  assert.match(source, /https:\/\/volvo-inventory\.pages\.dev\/api\/health\?site=giles/);
  assert.doesNotMatch(source, /\/api\/capture/);
  assert.doesNotMatch(source, /site=(?!giles\b)/);
});
