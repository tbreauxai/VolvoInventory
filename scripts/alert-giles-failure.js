#!/usr/bin/env node
// Opens a GitHub issue assigned to the repository owner when the Giles sweep fails for good.
//
// A scheduled failure at midnight is retried at 01:00 Central Time, so it does not alert.
// A scheduled failure at or after 01:00, a failed 02:00 check for a missing sweep, or a manual
// workflow run that fails opens an issue with the poll error and the failed run link. GitHub
// sends the owner the usual issue notification (email and the GitHub mobile app), so nobody
// has to watch the Actions tab.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  HEALTH_URL,
  TIME_ZONE,
  localDate,
  localHour,
  readHealth,
  sweepSucceededToday,
} from './daily-giles-pull.js';

export const FINAL_ATTEMPT_LOCAL_HOUR = 1;
export const DASHBOARD_URL = 'https://volvo-inventory.pages.dev/';

export function shouldAlert({ eventName = 'schedule', now = new Date(), timeZone = TIME_ZONE } = {}) {
  if (eventName === 'workflow_dispatch') return true;
  return localHour(now, timeZone) >= FINAL_ATTEMPT_LOCAL_HOUR;
}

export function readPullResult(filePath) {
  if (!filePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function cleanText(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

export function buildAlertIssue({
  now = new Date(),
  timeZone = TIME_ZONE,
  eventName = 'schedule',
  owner = '',
  result = null,
  health = null,
  runUrl = null,
} = {}) {
  const date = localDate(now, timeZone);
  const hour = localHour(now, timeZone);
  const poll = result?.poll ?? health?.poll ?? null;
  const error =
    result?.error ?? result?.poll?.error ?? result?.body?.error ?? health?.poll?.error ?? null;

  const lines = [`The automatic Giles inventory sweep failed on **${date}** (Central Time).`, ''];

  if (eventName === 'workflow_dispatch') {
    lines.push('- Attempt: manual workflow run');
  } else if (result?.reason === 'not-pulled-today') {
    lines.push('- Attempt: end-of-window check at 02:00 Central Time');
  } else if (hour === FINAL_ATTEMPT_LOCAL_HOUR) {
    lines.push('- Attempt: final retry at 01:00 Central Time');
  } else {
    lines.push(`- Attempt: scheduled run at ${String(hour).padStart(2, '0')}:00 Central Time`);
  }
  if (error) lines.push(`- Error: ${cleanText(error)}`);
  if (Number.isFinite(result?.status) && result.status >= 400 && result.status !== 409) {
    lines.push(`- Sweep HTTP status: ${result.status}`);
  }
  if (poll && poll.id != null) {
    lines.push(`- Latest Giles poll: #${poll.id} (${poll.status ?? 'unknown'})`);
    if (poll.error && poll.error !== error) {
      lines.push(`- Poll error: ${cleanText(poll.error)}`);
    }
  }
  if (runUrl) lines.push(`- Failed run: ${runUrl}`);
  lines.push(`- Dashboard: ${DASHBOARD_URL}`);
  lines.push('');
  if (eventName === 'workflow_dispatch') {
    lines.push(
      'The manual Giles sweep did not finish. Open the failed run for the log, then check the Giles sweep or the hosted API.',
    );
  } else if (result?.reason === 'not-pulled-today') {
    lines.push(
      "Today's Giles sweep has not succeeded. Open the failed run for the log, then check the Giles sweep or the hosted API.",
    );
  } else {
    lines.push(
      'The midnight pull did not finish. Open the failed run for the log, then check the Giles sweep or the hosted API.',
    );
  }
  if (owner) lines.push('', `@${owner}`);

  return {
    title: `Giles midnight sweep failed — ${date}`,
    body: lines.join('\n'),
    ...(owner ? { assignees: [owner] } : {}),
  };
}

async function githubRequest(fetchImpl, url, { method = 'GET', token, body } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'volvo-inventory-alert',
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    return { ok: false, status: 0, data: null, error: error.message };
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    // GitHub can answer with an empty or non-JSON body on an edge error.
  }
  return { ok: response.ok, status: response.status, data };
}

async function findOpenAlertIssue({ fetchImpl, token, repo, apiUrl, title }) {
  const response = await githubRequest(
    fetchImpl,
    `${apiUrl}/repos/${repo}/issues?state=open&per_page=100`,
    { token },
  );
  if (!response.ok || !Array.isArray(response.data)) return null;
  return response.data.find((issue) => !issue.pull_request && issue.title === title) ?? null;
}

export async function sendFailureAlert({
  fetchImpl,
  token,
  repo,
  owner,
  apiUrl = 'https://api.github.com',
  eventName = 'schedule',
  now = new Date(),
  result = null,
  health = null,
  runUrl = null,
  timeZone = TIME_ZONE,
}) {
  const issue = buildAlertIssue({ now, timeZone, eventName, owner, result, health, runUrl });
  const existing = await findOpenAlertIssue({
    fetchImpl,
    token,
    repo,
    apiUrl,
    title: issue.title,
  });
  if (existing) return { sent: false, reason: 'already-open', issue: existing };

  const response = await githubRequest(fetchImpl, `${apiUrl}/repos/${repo}/issues`, {
    method: 'POST',
    token,
    body: issue,
  });
  if (!response.ok) {
    return {
      sent: false,
      reason: 'github-error',
      status: response.status,
      error: response.error ?? response.data?.message ?? `GitHub API returned ${response.status}`,
    };
  }
  return { sent: true, issue: response.data };
}

export async function runAlert({
  now = new Date(),
  eventName = 'schedule',
  token = '',
  repo = '',
  owner = '',
  apiUrl = 'https://api.github.com',
  runUrl = null,
  resultFile = '',
  healthUrl = HEALTH_URL,
  fetchImpl = (input, init) => fetch(input, init),
  timeZone = TIME_ZONE,
} = {}) {
  if (!shouldAlert({ eventName, now, timeZone })) {
    return { sent: false, reason: 'retry-pending' };
  }
  if (!token) return { sent: false, reason: 'missing-token' };
  if (!repo || !owner) return { sent: false, reason: 'missing-repository' };

  const result = readPullResult(resultFile);
  const health = await readHealth(fetchImpl, healthUrl);
  if (eventName !== 'workflow_dispatch' && sweepSucceededToday(health?.poll, now, timeZone)) {
    return { sent: false, reason: 'already-pulled-today', poll: health.poll };
  }

  return sendFailureAlert({
    fetchImpl,
    token,
    repo,
    owner,
    apiUrl,
    eventName,
    now,
    result,
    health,
    runUrl,
    timeZone,
  });
}

async function main() {
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY || 'tbreauxai/VolvoInventory';
  const [repoOwner] = repo.split('/');
  const runUrl =
    env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL
      ? `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`
      : null;

  const outcome = await runAlert({
    now: new Date(),
    eventName: env.GITHUB_EVENT_NAME || 'schedule',
    token: env.GITHUB_TOKEN,
    repo,
    owner: env.GITHUB_REPOSITORY_OWNER || repoOwner,
    apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
    runUrl,
    resultFile: env.GILES_PULL_RESULT_FILE,
  });

  if (outcome.sent) {
    console.log(
      `[giles-alert] opened issue #${outcome.issue?.number ?? '?'} ${outcome.issue?.html_url ?? ''}`.trim(),
    );
    return;
  }
  if (
    outcome.reason === 'retry-pending' ||
    outcome.reason === 'already-pulled-today' ||
    outcome.reason === 'already-open'
  ) {
    console.log(`[giles-alert] skipped: ${outcome.reason}`);
    return;
  }
  console.error(
    '[giles-alert] alert not sent',
    JSON.stringify({
      reason: outcome.reason,
      status: outcome.status ?? null,
      error: outcome.error ?? null,
    }),
  );
  process.exitCode = 1;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((error) => {
    console.error(`[giles-alert] failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}
