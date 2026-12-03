import { json } from '../../cloudflare/lib.js';
import { getLatestPoll, isRunningPoll, runD1Sweep, startD1Poll } from '../../cloudflare/sweep.js';

export async function onRequestPost(context) {
  const { env, request } = context;
  const db = env.DB;

  const latest = await getLatestPoll(db);
  if (isRunningPoll(latest)) {
    return json(
      { error: 'A sweep is already running', running: true, pollId: Number(latest.id) },
      409,
    );
  }

  const pollId = await startD1Poll(db, { trigger: 'manual' });
  const task = runD1Sweep({
    db,
    pollId,
    fetchImpl: env.__fetchImpl || ((input, init) => globalThis.fetch(input, init)),
  });
  const sync = new URL(request.url).searchParams.get('sync') === '1';

  if (!sync && typeof context.waitUntil === 'function') {
    context.waitUntil(task);
    return json({ ok: true, started: true, pollId }, 202);
  }

  const result = await task;
  return json({ ok: result.ok, started: true, pollId, result }, result.ok ? 200 : 500);
}

export async function onRequest(context) {
  if (context.request.method !== 'POST') {
    return json({ error: 'Use POST to start a sweep' }, 405, { Allow: 'POST' });
  }
  return onRequestPost(context);
}
