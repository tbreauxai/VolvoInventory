import { getSite, json, siteIdFromRequest } from '../../cloudflare/lib.js';
import { ingestCapture, parseCaptureBody } from '../../cloudflare/capture.js';

const MAX_BYTES = 25 * 1024 * 1024;

export async function onRequestPost(context) {
  const { env, request } = context;
  const siteId = siteIdFromRequest(request);
  if (!siteId) return json({ error: 'Unknown site' }, 404);

  const site = getSite(siteId);
  if (site.method !== 'capture') {
    return json(
      {
        error: `${site.label} is crawled server-side; use POST /api/sweep?site=${siteId}`,
        siteId,
        method: site.method,
      },
      409,
    );
  }

  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    return json({ error: 'Capture payload is too large' }, 413);
  }

  const text = await request.text();
  const pageUrl = new URL(request.url).searchParams.get('url') || `${site.baseUrl}/new-inventory/index.htm`;
  const parsed = parseCaptureBody(text, {
    contentType: request.headers.get('content-type') || '',
    fallbackUrl: pageUrl,
  });
  if (parsed.error) return json({ error: parsed.error }, 400);

  // A site that renders its listing with JavaScript cannot prove its own total, so the caller
  // may name it: ?total=<count shown on the page>. Only a capture holding that many VINs
  // becomes complete enough to report removals.
  const totalParam = new URL(request.url).searchParams.get('total');
  let requestedTotal = null;
  if (totalParam != null && totalParam !== '') {
    const total = Number(totalParam);
    if (!Number.isFinite(total) || total <= 0) {
      return json({ error: '`total` must be a positive whole number of vehicles' }, 400);
    }
    requestedTotal = Math.trunc(total);
  }

  const result = await ingestCapture({ db: env.DB, siteId, pages: parsed.pages, requestedTotal });
  return json(result, result.ok ? 200 : 422);
}

export async function onRequest(context) {
  if (context.request.method !== 'POST') {
    return json({ error: 'Use POST with the saved page HTML' }, 405, { Allow: 'POST' });
  }
  return onRequestPost(context);
}
