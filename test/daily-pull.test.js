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
  localDate,
  localHour,
  pulledToday,
  runMidnightPull,
  writePullResult,
} from '../scripts/daily-giles-pull.js';
import {
  buildAlertIssue,
  readPullResult,
  runAlert,
  shouldAlert,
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

test('alert waits for the final retry and skips a day that already succeeded', async () => {
  assert.equal(shouldAlert({ eventName: 'schedule', now: '2026-01-15T06:30:00Z' }), false);
  assert.equal(shouldAlert({ eventName: 'schedule', now: '2026-01-15T07:05:00Z' }), true);
  assert.equal(shouldAlert({ eventName: 'schedule', now: '2026-01-15T08:05:00Z' }), true);
  assert.equal(shouldAlert({ eventName: 'workflow_dispatch', now: '2026-01-15T18:00:00Z' }), true);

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

  const pending = await runAlert({
    now: '2026-01-15T06:30:00Z',
    eventName: 'schedule',
    token: 'test-token',
    repo: 'tbreauxai/VolvoInventory',
    owner: 'tbreauxai',
    fetchImpl,
  });
  assert.equal(pending.sent, false);
  assert.equal(pending.reason, 'retry-pending');
  assert.equal(calls.length, 0);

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

test('alert still fires when the final sweep timed out with a fresh running poll', async () => {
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

test('alert opens one issue for a final scheduled failure with the poll error and run link', async () => {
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
  assert.match(issue.body, /final retry at 01:00 Central Time/);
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

test('end-of-window check fails today without a successful sweep and passes when it is ok', async () => {
  const failedCalls = [];
  const failed = await runMidnightPull({
    now: '2026-01-15T08:00:00Z', // 02:00 CST
    fetchImpl: async (url) => {
      failedCalls.push(url);
      return jsonResponse({
        poll: {
          id: 97,
          status: 'failed',
          startedAt: '2026-01-15T06:00:00Z',
          error: 'incomplete sweep',
        },
      });
    },
    sleepImpl: noSleep,
  });
  assert.equal(failed.ran, false);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'not-pulled-today');
  assert.equal(failed.poll.id, 97);
  assert.equal(failedCalls.length, 1);
  assert.equal(failedCalls[0], HEALTH_URL);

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

  const issue = buildAlertIssue({ now: '2026-01-15T08:00:00Z', owner: 'tbreauxai', result: failed });
  assert.match(issue.body, /end-of-window check at 02:00 Central Time/);
  assert.match(issue.body, /Today's Giles sweep has not succeeded/);
  assert.match(issue.body, /#97 \(failed\)/);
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
  assert.match(workflow, /cron:\s*'0 5,6,7,8 \* \* \*'/);
  assert.match(workflow, /node scripts\/daily-giles-pull\.js/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /issues:\s*write/);
  assert.match(workflow, /if:\s*failure\(\)/);
  assert.match(workflow, /node scripts\/alert-giles-failure\.js/);
  assert.match(workflow, /GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
  assert.match(workflow, /GILES_PULL_RESULT_FILE:/);
  assert.match(source, /https:\/\/volvo-inventory\.pages\.dev\/api\/sweep\?site=giles/);
  assert.match(source, /https:\/\/volvo-inventory\.pages\.dev\/api\/health\?site=giles/);
  assert.doesNotMatch(source, /\/api\/capture/);
  assert.doesNotMatch(source, /site=(?!giles\b)/);
  assert.doesNotMatch(alertSource, /baton|bergeron/i);
});
