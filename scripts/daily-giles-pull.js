#!/usr/bin/env node
// Starts the daily Giles sweep on the hosted dashboard.
//
// GitHub Actions calls this at 05:00, 06:00, 07:00 and 08:00 UTC. Depending on daylight saving
// time, runs land at 00:00 and 01:00 Central Time: this script pulls during that window, skips
// when a sweep already succeeded today (so the second hour is a no-op unless the midnight run
// failed), and waits for the new poll to finish so a failed sweep fails the Action. The run at
// 02:00 Central Time only checks that today's poll succeeded, so a missed retry still alerts.
// Only the home store is pulled; Baton Rouge and Bergeron remain manual browser captures.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TIME_ZONE = 'America/Chicago';
export const SWEEP_URL = 'https://volvo-inventory.pages.dev/api/sweep?site=giles';
export const HEALTH_URL = 'https://volvo-inventory.pages.dev/api/health?site=giles';
export const RETRY_WINDOW_HOURS = [0, 1];
export const VERIFY_LOCAL_HOUR = 2;
const STALE_RUNNING_MS = 15 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_POLL_INTERVAL_MS = 3000;

export function localParts(now, timeZone = TIME_ZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(now));
  const pick = (type) => parts.find((part) => part.type === type)?.value;
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: Number(pick('hour')),
  };
}

export function localHour(now, timeZone = TIME_ZONE) {
  return localParts(now, timeZone).hour;
}

export function localDate(now, timeZone = TIME_ZONE) {
  const { year, month, day } = localParts(now, timeZone);
  return `${year}-${month}-${day}`;
}

export function isLocalMidnight(now, timeZone = TIME_ZONE) {
  return localHour(now, timeZone) === 0;
}

export function isPullWindow(now, timeZone = TIME_ZONE) {
  return RETRY_WINDOW_HOURS.includes(localHour(now, timeZone));
}

export function pulledToday(poll, now, timeZone = TIME_ZONE) {
  if (!poll?.startedAt) return false;
  const startedMs = Date.parse(poll.startedAt);
  if (!Number.isFinite(startedMs)) return false;
  const nowMs = new Date(now).getTime();
  if (poll.status === 'running') {
    return Number.isFinite(nowMs) && nowMs - startedMs < STALE_RUNNING_MS;
  }
  return poll.status === 'ok' && localDate(startedMs, timeZone) === localDate(now, timeZone);
}

export function sweepSucceededToday(poll, now, timeZone = TIME_ZONE) {
  return poll?.status === 'ok' && pulledToday(poll, now, timeZone);
}

export async function readHealth(fetchImpl, healthUrl) {
  try {
    const response = await fetchImpl(healthUrl, { headers: { Accept: 'application/json' } });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function waitForPoll({ fetchImpl, healthUrl, pollId, sleepImpl, pollIntervalMs, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleepImpl(pollIntervalMs);
    const health = await readHealth(fetchImpl, healthUrl);
    const poll = health?.poll;
    if (poll && Number(poll.id) === pollId && poll.status && poll.status !== 'running') {
      return poll;
    }
  }
  return null;
}

export async function runMidnightPull({
  now = new Date(),
  fetchImpl = (input, init) => fetch(input, init),
  sweepUrl = SWEEP_URL,
  healthUrl = HEALTH_URL,
  timeZone = TIME_ZONE,
  force = false,
  waitForResult = true,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!force && !isPullWindow(now, timeZone)) {
    if (localHour(now, timeZone) === VERIFY_LOCAL_HOUR) {
      const health = await readHealth(fetchImpl, healthUrl);
      if (sweepSucceededToday(health?.poll, now, timeZone)) {
        return { ran: false, ok: true, reason: 'verified-today', poll: health.poll };
      }
      return {
        ran: false,
        ok: false,
        reason: 'not-pulled-today',
        poll: health?.poll ?? null,
        error: health?.poll?.error ?? "today's Giles sweep has not succeeded",
      };
    }
    return { ran: false, reason: 'outside-midnight-window' };
  }

  if (!force) {
    const health = await readHealth(fetchImpl, healthUrl);
    if (pulledToday(health?.poll, now, timeZone)) {
      return { ran: false, reason: 'already-pulled-today', poll: health.poll };
    }
  }

  const response = await fetchImpl(sweepUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    // The sweep endpoint may answer with an empty body on an edge error.
  }
  // 202 started, 200 sync finished, 409 already running: all mean the sweep is handled.
  const ok = response.ok || response.status === 409;
  if (!ok) return { ran: true, ok: false, status: response.status, body };

  const pollId = Number(body?.pollId);
  if (waitForResult && Number.isFinite(pollId) && pollId > 0) {
    const poll = await waitForPoll({
      fetchImpl,
      healthUrl,
      pollId,
      sleepImpl,
      pollIntervalMs,
      timeoutMs,
    });
    if (poll) {
      return { ran: true, ok: poll.status === 'ok', status: response.status, body, poll };
    }
    return {
      ran: true,
      ok: false,
      status: response.status,
      body,
      error: 'sweep did not finish before the timeout',
    };
  }

  return { ran: true, ok: true, status: response.status, body, poll: null };
}

export function writePullResult(result, filePath = process.env.GILES_PULL_RESULT_FILE) {
  if (!filePath) return;
  try {
    fs.writeFileSync(filePath, JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`[daily-giles-pull] could not write result file: ${error.message}`);
  }
}

async function main() {
  const force = process.argv.includes('--force') || process.env.FORCE_PULL === 'true';
  const waitForResult = !process.argv.includes('--no-wait');
  const result = await runMidnightPull({ force, waitForResult });
  writePullResult(result);
  if (!result.ran) {
    if (result.ok === false) {
      console.error(
        '[daily-giles-pull] Giles sweep not confirmed',
        JSON.stringify({
          reason: result.reason,
          error: result.error ?? result.poll?.error ?? null,
          poll: result.poll
            ? { id: result.poll.id, status: result.poll.status, error: result.poll.error }
            : null,
        }),
      );
      process.exitCode = 1;
      return;
    }
    if (result.reason === 'verified-today') {
      console.log("[daily-giles-pull] verified: today's Giles sweep is ok");
      return;
    }
    console.log(`[daily-giles-pull] skipped: ${result.reason}`);
    return;
  }
  if (!result.ok) {
    console.error(
      '[daily-giles-pull] Giles sweep failed',
      JSON.stringify({
        status: result.status,
        error: result.error ?? result.poll?.error ?? result.body?.error ?? null,
        poll: result.poll
          ? { id: result.poll.id, status: result.poll.status, error: result.poll.error }
          : null,
      }),
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    '[daily-giles-pull] Giles sweep ok',
    JSON.stringify({
      pollId: result.poll?.id ?? result.body?.pollId ?? null,
      status: result.poll?.status ?? (result.body?.started ? 'started' : null),
      vehiclesSeen: result.poll?.vehiclesSeen ?? null,
    }),
  );
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((error) => {
    writePullResult({ ran: true, ok: false, error: error.message });
    console.error(`[daily-giles-pull] failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}
