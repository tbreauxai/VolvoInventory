import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  HEALTH_URL,
  SWEEP_URL,
  isLocalMidnight,
  isPullWindow,
  localClock,
  localDate,
  localHour,
  pulledToday,
  runMidnightPull,
  writePullResult,
} from '../scripts/daily-giles-pull.js';
import {
  buildAlertIssue,
  readPullResult,
  resolveRecoveredAlert,
  runAlert,
} from '../scripts/alert-giles-failure.js';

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
  assert.equal(localClock('2026-01-15T07:05:00Z'), '01:05');
  assert.equal(localClock('2026-12-18T10:56:13Z'), '04:56');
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
  // 05:59 UTC is 23:59 CST on Jan 14; midnight starts the new local day.
  assert.equal(
    pulledToday({ status: 'ok', startedAt: '2026-01-15T05:59:00Z' }, '2026-01-15T06:00:00Z'),
    false,
  );
  assert.equal(
    pulledToday({ status: 'ok', startedAt: '2026-01-15T06:00:30Z' }, '2026-01-15T06:00:00Z'),
    true,
  );
});

test('midnight pull skips a day already pulled and verifies a late run without sweeping again', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({
      poll: { id: 10, status: 'ok', startedAt: '2026-01-15T06:05:00Z', finishedAt: '2026-01-15T06:05:10Z' },
    });
  };

  const late = await runMidnightPull({
    now: '2026-01-15T12:00:00Z', // 06:00 CST
    fetchImpl,
    sleepImpl: noSleep,
  });
  assert.equal(late.ran, false);
  assert.equal(late.ok, true);
  assert.equal(late.reason, 'verified-today');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, HEALTH_URL);

  const duplicate = await runMidnightPull({
    now: '2026-01-15T07:00:00Z',
    fetchImpl,
    sleepImpl: noSleep,
  });
  assert.equal(duplicate.ran, false);
  assert.equal(duplicate.reason, 'already-pulled-today');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, HEALTH_URL);
});

test('a delayed scheduled run catches up when today has no successful Giles sweep', async () => {
  const calls = [];
  let healthCalls = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init?.method === 'POST') {
      return jsonResponse({ ok: true, started: true, pollId: 102, siteId: 'giles' }, 202);
    }
    healthCalls += 1;
    if (healthCalls === 1) {
      return jsonResponse({
        poll: {
          id: 101,
          status: 'ok',
          startedAt: '2026-12-17T15:56:26.966Z',
          finishedAt: '2026-12-17T15:56:35.401Z',
        },
      });
    }
    return jsonResponse({
      poll: {
        id: 102,
        status: 'ok',
        startedAt: '2026-12-18T10:56:20.000Z',
        finishedAt: '2026-12-18T10:56:30.000Z',
        vehiclesSeen: 90,
      },
    });
  };

  // Run 50280696953 was delivered at 10:56 UTC (04:56 CST) on 2026-12-18 and used to skip.
  const result = await runMidnightPull({
    now: '2026-12-18T10:56:13Z',
    fetchImpl,
    sleepImpl: noSleep,
    timeoutMs: 1000,
  });
  assert.equal(result.ran, true);
  assert.equal(result.ok, true);
  assert.equal(result.poll.id, 102);
  assert.equal(result.poll.vehiclesSeen, 90);
  assert.equal(calls.filter((call) => call.init?.method === 'POST').length, 1);
  assert.equal(calls.find((call) => call.init?.method === 'POST').url, SWEEP_URL);
});

test('midnight pull waits for a fresh running poll instead of skipping its result', async () => {
  let healthCalls = 0;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === HEALTH_URL) {
      healthCalls += 1;
      if (healthCalls === 1) {
        return jsonResponse({
          poll: { id: 77, status: 'running', startedAt: '2026-01-15T06:50:00Z' },
        });
      }
      return jsonResponse({
        poll: {
          id: 77,
          status: 'failed',
          startedAt: '2026-01-15T06:50:00Z',
          finishedAt: '2026-01-15T06:55:00Z',
          error: 'incomplete sweep',
        },
      });
    }
    throw new Error('should not start a second sweep');
  };

  const result = await runMidnightPull({
    now: '2026-01-15T07:00:00Z',
    fetchImpl,
    sleepImpl: noSleep,
    timeoutMs: 1000,
  });
  assert.equal(result.ran, false);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'already-pulled-today');
  assert.equal(result.poll.id, 77);
  assert.equal(result.poll.status, 'failed');
  assert.equal(healthCalls, 2);
  assert.equal(calls.filter((call) => call.init?.method === 'POST').length, 0);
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

test('alert skips a scheduled day that already succeeded', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonResponse({
      poll: {
        id: 10,
        status: 'ok',
        startedAt: '2026-01-15T06:05:00Z',
        finishedAt: '2026-01-15T06:05:10Z',
      },
    });
  };

  const done = await runAlert({
    now: '2026-01-15T07:05:00Z',
    eventName: 'schedule',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl,
  });
  assert.equal(done.sent, false);
  assert.equal(done.reason, 'already-pulled-today');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], HEALTH_URL);
});

test('a failed scheduled sweep alerts immediately, including a delayed or midnight run', async () => {
  const mkFetch = (calls) => async (url, init) => {
    calls.push({ url, init });
    if (url === HEALTH_URL) {
      return jsonResponse({
        poll: {
          id: 102,
          status: 'failed',
          startedAt: '2026-12-18T10:56:20Z',
          error: 'incomplete sweep',
        },
      });
    }
    if (init?.method === 'POST') {
      return jsonResponse(
        { number: 46, html_url: 'https://github.com/tbreauxai/VolvoInventory/issues/46' },
        201,
      );
    }
    return jsonResponse([]);
  };

  const delayedCalls = [];
  const delayed = await runAlert({
    now: '2026-12-18T10:56:30Z', // 04:56 CST
    eventName: 'schedule',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl: mkFetch(delayedCalls),
  });
  assert.equal(delayed.sent, true);
  const delayedIssue = JSON.parse(delayedCalls.at(-1).init.body);
  assert.match(delayedIssue.body, /scheduled run at 04:56 Central Time/);
  assert.match(delayedIssue.body, /incomplete sweep/);
  assert.match(delayedIssue.body, /#102 \(failed\)/);
  assert.match(delayedIssue.body, /Today's Giles sweep failed or did not finish/);

  const midnightCalls = [];
  const midnight = await runAlert({
    now: '2026-01-15T06:30:00Z', // 00:30 CST
    eventName: 'schedule',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl: mkFetch(midnightCalls),
  });
  assert.equal(midnight.sent, true);
  assert.match(
    JSON.parse(midnightCalls.at(-1).init.body).body,
    /scheduled run at 00:30 Central Time/,
  );
});

test('alert still fires when a sweep times out with a fresh running poll', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === HEALTH_URL) {
      return jsonResponse({
        poll: { id: 97, status: 'running', startedAt: '2026-01-15T07:03:00Z' },
      });
    }
    if (init?.method === 'POST') return jsonResponse({ number: 44 }, 201);
    return jsonResponse([]);
  };

  const result = await runAlert({
    now: '2026-01-15T07:05:00Z',
    eventName: 'schedule',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl,
  });
  assert.equal(result.sent, true);
  assert.equal(result.issue.number, 44);
  assert.equal(calls.filter((call) => call.init?.method === 'POST').length, 1);
});

test('alert opens one issue for a failed scheduled run with the poll error and run link', async () => {
  // Same issue body and dedupe path used by every failed scheduled run.
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === HEALTH_URL) {
      return jsonResponse({
        poll: {
          id: 97,
          status: 'failed',
          startedAt: '2026-01-15T07:00:05Z',
          error: 'Scrape failed: 0 vehicles',
        },
      });
    }
    if (init?.method === 'POST') {
      return jsonResponse(
        { number: 42, html_url: 'https://github.com/tbreauxai/VolvoInventory/issues/42' },
        201,
      );
    }
    return jsonResponse([]);
  };

  const result = await runAlert({
    now: '2026-01-15T07:05:00Z',
    eventName: 'schedule',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    runUrl: 'https://github.com/tbreauxai/VolvoInventory/actions/runs/123',
    fetchImpl,
  });
  assert.equal(result.sent, true);
  assert.equal(result.issue.number, 42);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, HEALTH_URL);
  assert.equal(
    calls[1].url,
    'https://api.github.com/repos/tbreauxai/VolvoInventory/issues?state=open&per_page=100',
  );
  assert.equal(calls[1].init.headers.Authorization, 'Bearer test-token');
  assert.equal(calls[2].url, 'https://api.github.com/repos/tbreauxai/VolvoInventory/issues');
  assert.equal(calls[2].init.method, 'POST');
  const issue = JSON.parse(calls[2].init.body);
  assert.equal(issue.title, 'Giles midnight sweep failed — 2026-01-15');
  assert.deepEqual(issue.assignees, ['tbreauxai']);
  assert.match(issue.body, /scheduled run at 01:05 Central Time/);
  assert.match(issue.body, /Scrape failed: 0 vehicles/);
  assert.match(issue.body, /#97 \(failed\)/);
  assert.match(issue.body, /actions\/runs\/123/);
  assert.match(issue.body, /@tbreauxai/);
});

test('alert sends for a manual failure when health is down and skips an open duplicate', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === HEALTH_URL) throw new Error('network down');
    if (init?.method === 'POST') {
      return jsonResponse(
        { number: 43, html_url: 'https://github.com/tbreauxai/VolvoInventory/issues/43' },
        201,
      );
    }
    return jsonResponse([]);
  };

  const sent = await runAlert({
    now: '2026-01-15T18:00:00Z',
    eventName: 'workflow_dispatch',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl,
  });
  assert.equal(sent.sent, true);
  assert.equal(sent.issue.number, 43);
  const issue = JSON.parse(calls.at(-1).init.body);
  assert.match(issue.body, /manual workflow run/);
  assert.match(issue.body, /The manual Giles sweep did not finish/);

  const duplicateCalls = [];
  const duplicateFetch = async (url, init) => {
    duplicateCalls.push({ url, init });
    if (url === HEALTH_URL) {
      return jsonResponse({
        poll: { id: 97, status: 'failed', startedAt: '2026-01-15T18:00:00Z', error: 'boom' },
      });
    }
    return jsonResponse([
      { number: 42, title: 'Giles midnight sweep failed — 2026-01-15' },
    ]);
  };
  const duplicate = await runAlert({
    now: '2026-01-15T18:05:00Z',
    eventName: 'workflow_dispatch',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl: duplicateFetch,
  });
  assert.equal(duplicate.sent, false);
  assert.equal(duplicate.reason, 'already-open');
  assert.equal(duplicateCalls.filter((call) => call.init?.method === 'POST').length, 0);
});

test('a later successful run closes the open alert issue for today', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === HEALTH_URL) {
      return jsonResponse({
        poll: {
          id: 103,
          status: 'ok',
          startedAt: '2026-01-15T07:05:00Z',
          finishedAt: '2026-01-15T07:05:10Z',
        },
      });
    }
    if (init?.method === 'PATCH') {
      return jsonResponse({ number: 46, state: 'closed', state_reason: 'completed' });
    }
    return jsonResponse([
      { number: 46, title: 'Giles midnight sweep failed — 2026-01-15' },
      { number: 45, title: 'Giles midnight sweep failed — 2026-01-14' },
    ]);
  };
  const result = await resolveRecoveredAlert({
    now: '2026-01-15T07:06:00Z',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    fetchImpl,
  });
  assert.equal(result.resolved, true);
  assert.equal(result.issue.number, 46);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, HEALTH_URL);
  assert.equal(
    calls[1].url,
    'https://api.github.com/repos/tbreauxai/VolvoInventory/issues?state=open&per_page=100',
  );
  assert.equal(calls[2].url, 'https://api.github.com/repos/tbreauxai/VolvoInventory/issues/46');
  assert.equal(calls[2].init.method, 'PATCH');
  assert.equal(calls[2].init.headers.Authorization, 'Bearer test-token');
  assert.deepEqual(JSON.parse(calls[2].init.body), {
    state: 'closed',
    state_reason: 'completed',
  });

  const noIssue = await resolveRecoveredAlert({
    now: '2026-01-15T07:06:00Z',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    fetchImpl: async (url) =>
      url === HEALTH_URL
        ? jsonResponse({ poll: { id: 103, status: 'ok', startedAt: '2026-01-15T07:05:00Z' } })
        : jsonResponse([]),
  });
  assert.equal(noIssue.resolved, false);
  assert.equal(noIssue.reason, 'no-open-issue');

  const notRecovered = await resolveRecoveredAlert({
    now: '2026-01-15T07:06:00Z',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    fetchImpl: async () =>
      jsonResponse({ poll: { id: 102, status: 'failed', startedAt: '2026-01-15T07:00:00Z' } }),
  });
  assert.equal(notRecovered.resolved, false);
  assert.equal(notRecovered.reason, 'not-recovered');

  const missing = await resolveRecoveredAlert({ now: '2026-01-15T07:06:00Z' });
  assert.equal(missing.resolved, false);
  assert.equal(missing.reason, 'missing-token');
});

test('alert reports GitHub API errors and missing credentials', async () => {
  const missing = await runAlert({ now: '2026-01-15T07:05:00Z', eventName: 'schedule' });
  assert.equal(missing.sent, false);
  assert.equal(missing.reason, 'missing-token');

  const fetchImpl = async (url, init) => {
    if (url === HEALTH_URL) {
      return jsonResponse({ poll: { id: 97, status: 'failed', startedAt: '2026-01-15T07:00:00Z' } });
    }
    if (init?.method === 'POST') {
      return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
    }
    return jsonResponse([]);
  };
  const failed = await runAlert({
    now: '2026-01-15T07:05:00Z',
    eventName: 'schedule',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl,
  });
  assert.equal(failed.sent, false);
  assert.equal(failed.reason, 'github-error');
  assert.equal(failed.status, 403);
  assert.match(failed.error, /Resource not accessible/);
});

test('pull result file carries failure details to the alert step', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'giles-pull-'));
  const file = path.join(dir, 'result.json');
  try {
    const result = {
      ran: true,
      ok: false,
      status: 202,
      poll: { id: 97, status: 'failed', error: 'Scrape failed: 0 vehicles' },
    };
    writePullResult(result, file);
    assert.deepEqual(readPullResult(file), result);
    assert.equal(readPullResult(path.join(dir, 'missing.json')), null);
    assert.equal(readPullResult(''), null);
    writePullResult(result, '');

    const issue = buildAlertIssue({
      now: '2026-01-15T07:05:00Z',
      owner: 'tbreauxai',
      result: { status: 500, error: 'sweep did not finish before the timeout' },
    });
    assert.match(issue.body, /sweep did not finish before the timeout/);
    assert.match(issue.body, /Sweep HTTP status: 500/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a late scheduled run retries a failed poll and verifies when today is already ok', async () => {
  const calls = [];
  let healthCalls = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init?.method === 'POST') {
      return jsonResponse({ ok: true, started: true, pollId: 98, siteId: 'giles' }, 202);
    }
    healthCalls += 1;
    if (healthCalls === 1) {
      return jsonResponse({
        poll: {
          id: 97,
          status: 'failed',
          startedAt: '2026-01-15T06:00:00Z',
          error: 'incomplete sweep',
        },
      });
    }
    return jsonResponse({
      poll: {
        id: 98,
        status: 'ok',
        startedAt: '2026-01-15T08:00:10Z',
        finishedAt: '2026-01-15T08:00:20Z',
        vehiclesSeen: 90,
      },
    });
  };
  const retried = await runMidnightPull({
    now: '2026-01-15T08:00:00Z', // 02:00 CST
    fetchImpl,
    sleepImpl: noSleep,
    timeoutMs: 1000,
  });
  assert.equal(retried.ran, true);
  assert.equal(retried.ok, true);
  assert.equal(retried.poll.id, 98);
  assert.equal(calls.filter((call) => call.init?.method === 'POST').length, 1);

  const okCalls = [];
  const ok = await runMidnightPull({
    now: '2026-07-15T07:00:00Z', // 02:00 CDT
    fetchImpl: async (url) => {
      okCalls.push(url);
      return jsonResponse({
        poll: { id: 98, status: 'ok', startedAt: '2026-07-15T05:00:00Z' },
      });
    },
    sleepImpl: noSleep,
  });
  assert.equal(ok.ran, false);
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, 'verified-today');
  assert.equal(okCalls.length, 1);
  assert.equal(okCalls[0], HEALTH_URL);

  const issue = buildAlertIssue({
    now: '2026-01-15T08:05:00Z',
    owner: 'tbreauxai',
    result: { ran: true, ok: false, poll: { id: 98, status: 'failed', error: 'incomplete sweep' } },
  });
  assert.match(issue.body, /scheduled run at 02:05 Central Time/);
  assert.match(issue.body, /#98 \(failed\)/);
});

test('manual failure alerts even when today already had a successful sweep', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === HEALTH_URL) {
      return jsonResponse({
        poll: { id: 10, status: 'ok', startedAt: '2026-01-15T06:05:00Z' },
      });
    }
    if (init?.method === 'POST') return jsonResponse({ number: 45 }, 201);
    return jsonResponse([]);
  };
  const result = await runAlert({
    now: '2026-01-15T18:05:00Z',
    eventName: 'workflow_dispatch',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl,
  });
  assert.equal(result.sent, true);
  assert.equal(result.issue.number, 45);
  assert.equal(calls.filter((call) => call.init?.method === 'POST').length, 1);
});

test('workflow runs the four UTC hours, calls the script, and never touches competitor stores', () => {
  const workflow = fs.readFileSync('.github/workflows/daily-giles-pull.yml', 'utf8');
  const source = fs.readFileSync('scripts/daily-giles-pull.js', 'utf8');
  const alertSource = fs.readFileSync('scripts/alert-giles-failure.js', 'utf8');
  assert.match(workflow, /cron:\s*'17 5,6,7,8 \* \* \*'/);
  assert.match(workflow, /node scripts\/daily-giles-pull\.js/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /issues:\s*write/);
  assert.match(workflow, /if:\s*failure\(\)/);
  assert.match(workflow, /node scripts\/alert-giles-failure\.js/);
  assert.match(workflow, /if: success\(\)/);
  assert.match(workflow, /node scripts\/alert-giles-failure\.js --resolve/);
  assert.match(workflow, /GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
  assert.match(workflow, /GILES_PULL_RESULT_FILE:/);
  assert.match(source, /https:\/\/volvo-inventory\.pages\.dev\/api\/sweep\?site=giles/);
  assert.match(source, /https:\/\/volvo-inventory\.pages\.dev\/api\/health\?site=giles/);
  assert.doesNotMatch(source, /\/api\/capture/);
  assert.doesNotMatch(source, /site=(?!giles\b)/);
  assert.doesNotMatch(alertSource, /baton|bergeron/i);
});

test('dashboard shows the last sweep time in the Last sweep stat, not the page count', () => {
  const html = fs.readFileSync('public/dashboard.html', 'utf8');
  const js = fs.readFileSync('public/dashboard.js', 'utf8');
  assert.match(html, /<dt>Last sweep<\/dt>\s*<dd id="statLastSweep">/);
  assert.doesNotMatch(html, /id="statPages"/);
  assert.match(js, /api\(withSite\('\/api\/health'\)\)/);
  assert.match(js, /const stamp = poll\.finishedAt \|\| poll\.startedAt;/);
  assert.match(js, /const lastSweepStat = \$\('statLastSweep'\);/);
  assert.match(js, /if \(lastSweepStat\) \{\s*lastSweepStat\.textContent = poll\s*\?/);
  assert.match(js, /fullTime\(poll\.status === 'running' \? poll\.startedAt : poll\.finishedAt \|\| poll\.startedAt\)/);
  assert.doesNotMatch(js, /\$\('statPages'\)/);
});
