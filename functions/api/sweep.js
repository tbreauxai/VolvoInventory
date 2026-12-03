import { json } from '../../cloudflare/lib.js';

// A sweep is a ~1 request/second crawl of the whole inventory (minutes long, with 429
// cooldowns) run by the Node watcher, which owns the SQLite history and the robots/UA checks.
// Nothing on the static dashboard can start one, so say so plainly instead of failing oddly.
const MESSAGE =
  'This dashboard is read-only. Sweeps run on the watcher host; run "npm run sweep" there, or open the local dashboard to use the pull button.';

export async function onRequest({ request }) {
  if (request.method !== 'POST') {
    return json({ error: 'Use POST to start a sweep' }, 405, { Allow: 'POST' });
  }
  return json({ error: MESSAGE, readOnly: true }, 503);
}
