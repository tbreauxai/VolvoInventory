#!/usr/bin/env node
// Push browser-saved listing pages into the D1 read model.
//
//   node scripts/capture.js data/raw/captures/bergeron --site bergeron
//   node scripts/capture.js bundle.json --site baton-rouge --api https://volvo-inventory.pages.dev
//   node scripts/capture.js page.html --site baton-rouge --dry-run
//
// Accepts saved .html pages, a directory of them, or a JSON bundle ({pages:[{url,html}]}) that
// the browser can produce in one pass across a site's model pages. Without --api it only
// parses and reports what the ingest would see.
import fs from 'node:fs';
import path from 'node:path';

import siteRegistry from '../config/sites.json' with { type: 'json' };
import siteConfig from '../config/site.json' with { type: 'json' };
import {
  extractPageEmbeddedFast,
  extractPageJsonLdFast,
  extractPageSrpFast,
} from '../src/extract.js';
import { combinePageTotals } from '../cloudflare/capture.js';

const HELP = `Usage: node scripts/capture.js <file-or-dir-or-bundle.json> [options]

  --site <id>     Store id from config/sites.json (inferred from --url when omitted)
  --url <url>     Listing URL the pages came from (default: <site>/new-inventory/index.htm)
  --api <origin>  Deployed dashboard origin; posts to /api/capture
  --total <n>     Vehicle count the whole store shows, for sites that never state one
  --dry-run       Parse only, print what would be posted (default when --api is missing)
`;

function parseArgs(argv) {
  const options = { inputs: [], site: null, url: null, api: null, total: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--site') options.site = argv[++i] || null;
    else if (arg === '--url') options.url = argv[++i] || null;
    else if (arg === '--api') options.api = argv[++i] || null;
    else if (arg === '--total') options.total = Number(argv[++i]);
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`);
    else options.inputs.push(arg);
  }
  return options;
}

function readBundle(file, fallbackUrl) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(parsed) ? parsed : parsed?.pages;
  if (!Array.isArray(list)) throw new Error(`${path.basename(file)} is not a page bundle`);
  return list
    .filter((page) => typeof page?.html === 'string' && page.html.trim())
    .map((page, index) => ({
      name: `${path.basename(file)}#${index + 1}`,
      url: page.url || fallbackUrl,
      html: page.html,
    }));
}

function readSources(inputs, fallbackUrl) {
  const sources = [];
  for (const input of inputs) {
    const stat = fs.statSync(input);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(input).sort()) {
        const file = path.join(input, name);
        if (/\.html?$/i.test(name)) {
          sources.push({ name, url: fallbackUrl, html: fs.readFileSync(file, 'utf8') });
        } else if (/\.json$/i.test(name)) {
          sources.push(...readBundle(file, fallbackUrl));
        }
      }
    } else if (/\.json$/i.test(input)) {
      sources.push(...readBundle(input, fallbackUrl));
    } else {
      sources.push({ name: path.basename(input), url: fallbackUrl, html: fs.readFileSync(input, 'utf8') });
    }
  }
  return sources;
}

function siteFromUrl(rawUrl) {
  if (!rawUrl) return null;
  let host;
  try {
    host = new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
  return (
    siteRegistry.sites.find((site) => site.baseUrl.replace(/^https?:\/\/www\./, '').startsWith(host)) || null
  );
}

function money(value) {
  return value == null ? '—' : `$${Number(value).toLocaleString('en-US')}`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!options.inputs.length) {
    process.stderr.write(`${HELP}\nNo saved pages given.\n`);
    process.exitCode = 1;
    return;
  }

  const urlSite = siteFromUrl(options.url);
  const site = siteRegistry.sites.find((entry) => entry.id === (options.site || urlSite?.id));
  if (!site) {
    const ids = siteRegistry.sites.map((entry) => entry.id).join(', ');
    throw new Error(`Unknown or missing --site (known: ${ids})`);
  }
  if (site.method !== 'capture') {
    process.stderr.write(`${site.label} is crawled server-side; a capture would be refused.\n`);
  }

  const pageUrl = options.url || `${site.baseUrl}/new-inventory/index.htm`;
  const sources = readSources(options.inputs, pageUrl);
  if (!sources.length) throw new Error('No pages found to capture');

  const config = { ...siteConfig };
  const pages = [];
  const seen = new Set();
  const pageInfoReports = [];
  let renderTotal = null;
  let pageSize = null;

  for (const source of sources) {
    const parsed =
      extractPageEmbeddedFast(source.html, source.url, config) ||
      extractPageSrpFast(source.html, source.url, config) ||
      extractPageJsonLdFast(source.html, source.url, config);
    if (!parsed) {
      process.stdout.write(`${source.name.padEnd(28)} no inventory data found\n`);
      continue;
    }
    if (parsed.pageInfo?.renderTotal != null) renderTotal = parsed.pageInfo.renderTotal;
    if (parsed.pageInfo?.totalCountTrusted === false && parsed.pageInfo?.totalCount != null) {
      renderTotal = parsed.pageInfo.totalCount;
    }
    if (parsed.pageInfo?.pageSize != null) pageSize = parsed.pageInfo.pageSize;
    pageInfoReports.push({ url: source.url, pageInfo: parsed.pageInfo });
    for (const vehicle of parsed.vehicles) seen.add(vehicle.vin);
  pages.push({ url: source.url, html: source.html });
    const sample = parsed.vehicles[0];
    process.stdout.write(
      `${source.name.padEnd(28)} ${String(parsed.vehicles.length).padStart(3)} ${String(
        parsed.primaryLayer || '?',
      ).padEnd(8)} ${sample ? `${sample.title} ${money(sample.price)}` : `total stated: ${parsed.pageInfo?.totalCount ?? '?'}`}\n`,
    );
  }

  if (!pages.length) throw new Error('None of the pages contained inventory data');

  const requestedTotal =
    Number.isFinite(options.total) && options.total > 0 ? Math.trunc(options.total) : null;
  const totals = combinePageTotals(pageInfoReports);
  const storeWide = Math.max(totals.storeWide ?? 0, requestedTotal ?? 0) || null;
  const threshold = Math.max(storeWide ?? 0, totals.pageTotals ?? 0) || null;
  const totalCount = threshold ?? renderTotal ?? null;
  const complete = storeWide != null && threshold != null && seen.size >= threshold;
  const sourceLabel =
    totals.storeWide != null
      ? ''
      : requestedTotal != null
        ? ' (--total)'
        : totals.pageTotals != null
          ? ' (model pages only)'
          : ' (this page only)';
  process.stdout.write(
    `\nCaptured ${seen.size} unique VIN(s) of ${totalCount ?? 'unknown'} advertised${sourceLabel} (page size ${
      pageSize ?? '?'
    }).\n` +
      `${complete ? 'Complete snapshot' : 'Partial snapshot'}: got ${
        complete
          ? 'removal detection, so a car that disappears can be reported sold'
          : 'sightings and prices only; sold cars are never inferred from a partial page'
      }.\n`,
  );
  if (storeWide == null) {
    process.stdout.write(
      'No store-wide total in these pages: a set of model pages can only ever be partial.\n' +
        'Include the overview page that states the whole inventory, or pass --total <count>.\n',
    );
  }

  if (!options.api || options.dryRun) {
    process.stdout.write('\nDry run only. Add --api <deployed origin> to write this into D1.\n');
    return;
  }

  const endpoint =
    `${options.api.replace(/\/+$/, '')}/api/capture?site=${encodeURIComponent(site.id)}` +
    `&url=${encodeURIComponent(pageUrl)}` +
    (requestedTotal != null ? `&total=${requestedTotal}` : '');
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pages }),
  });
  const text = await response.text();
  process.stdout.write(`\nPOST ${endpoint}\nHTTP ${response.status}\n${text}\n`);
  if (!response.ok) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
