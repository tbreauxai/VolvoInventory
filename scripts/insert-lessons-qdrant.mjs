#!/usr/bin/env node
/**
 * insert-lessons-qdrant.mjs
 *
 * Upserts 7 VolvoInventory project lessons into Qdrant collection `roo_dev_memory`.
 * Follows the same syncToQdrant() pattern from scripts/sync-architecture.mjs.
 *
 * Usage:
 *   node scripts/insert-lessons-qdrant.mjs
 */

import { createHash } from 'node:crypto';

const QDRANT_URL = process.env.QDRANT_URL || 'http://localhost:6333';
const COLLECTION_NAME = 'roo_dev_memory';
const REPO_NAME = 'VolvoInventory';
const APP_ID = 'volvoinventory';
const ORIGIN_APP = 'VolvoInventory';
const GIT_SHA = 'initial-setup';
const UPDATED_AT = new Date().toISOString();

// Deterministic UUID v5 namespace for VolvoInventory lessons
const NAMESPACE_UUID = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'; // DNS namespace

function uuidv5(namespace, name) {
  // Simple UUID v5 implementation using SHA-1
  const nameBytes = new TextEncoder().encode(name);
  const nsBytes = new TextEncoder().encode(namespace);
  const combined = new Uint8Array(nsBytes.length + nameBytes.length);
  combined.set(nsBytes, 0);
  combined.set(nameBytes, nsBytes.length);

  const hash = createHash('sha1').update(combined).digest();
  const bytes = new Uint8Array(16);
  bytes.set(hash.slice(0, 16));

  // Set version (5) and variant bits
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10

  const hex = (b) => b.toString(16).padStart(2, '0');
  return `${hex(bytes[0])}${hex(bytes[1])}${hex(bytes[2])}${hex(bytes[3])}-${hex(bytes[4])}${hex(bytes[5])}-${hex(bytes[6])}${hex(bytes[7])}-${hex(bytes[8])}${hex(bytes[9])}-${hex(bytes[10])}${hex(bytes[11])}${hex(bytes[12])}${hex(bytes[13])}${hex(bytes[14])}${hex(bytes[15])}`;
}

const LESSONS = [
  {
    id: uuidv5(NAMESPACE_UUID, 'volvoinventory:lesson:srp-card-data-vin-location'),
    content: "Team Velocity (Baton Rouge) SRP cards place `data-vin` on a child `em[data-vin]` inside `div[data-itemid]`, not on `div[data-itemid]` itself. Wait/count on `div[data-itemid]` in `extension/lib/capture.js`.",
    file_path: 'extension/lib/capture.js',
    domains: ['scraping', 'chrome-extension'],
    qdrant_topic: 'srp-card-data-vin-location',
  },
  {
    id: uuidv5(NAMESPACE_UUID, 'volvoinventory:lesson:dom-block-trimming-capture-payloads'),
    content: "When trimming DOM blocks for capture payloads in `extension/lib/capture.js`, never select both `.srp-vehicles-container` and child `div[data-itemid]`, and fall back to `document.documentElement.outerHTML` if `blocks.length === 0`.",
    file_path: 'extension/lib/capture.js',
    domains: ['scraping', 'chrome-extension'],
    qdrant_topic: 'dom-block-trimming-capture-payloads',
  },
  {
    id: uuidv5(NAMESPACE_UUID, 'volvoinventory:lesson:volvocarsbatonrouge-inventory-navigation'),
    content: "`volvocarsbatonrouge.com/inventory/new` only links a subset of models; merge `overview.modelUrls` with `FALLBACK_BR_MODELS`, stop once `collectedResults >= storeTotal`, pace requests >=1200ms, and abort immediately on Akamai `Access Denied` / `errors.edgesuite.net`.",
    file_path: 'extension/lib/capture.js',
    domains: ['scraping', 'chrome-extension'],
    qdrant_topic: 'volvocarsbatonrouge-inventory-navigation',
  },
  {
    id: uuidv5(NAMESPACE_UUID, 'volvoinventory:lesson:chrome-mv3-waitfortabcomplete'),
    content: "Chrome MV3 `waitForTabComplete` in `extension/lib/capture.js` must require `loading` (or pathname match) and target hostname before resolving on `complete`, and retry once if `executeScript` returns `null` during a redirect.",
    file_path: 'extension/lib/capture.js',
    domains: ['chrome-extension'],
    qdrant_topic: 'chrome-mv3-waitfortabcomplete',
  },
  {
    id: uuidv5(NAMESPACE_UUID, 'volvoinventory:lesson:combine-page-totals-pagination'),
    content: "In `cloudflare/capture.js`, `combinePageTotals()` must strip `?page=` from `page.url` before summing `results-label` counts so paginated models don't double-count and block `removalsAllowed`.",
    file_path: 'cloudflare/capture.js',
    domains: ['cloudflare-pages', 'scraping'],
    qdrant_topic: 'combine-page-totals-pagination',
  },
  {
    id: uuidv5(NAMESPACE_UUID, 'volvoinventory:lesson:finalizevehicle-price-formatting'),
    content: "In `src/extract.js` `finalizeVehicle()`, bare numeric `priceText` (e.g., from JSON-LD) must still be formatted via `formatMoney(out.price)`.",
    file_path: 'src/extract.js',
    domains: ['scraping'],
    qdrant_topic: 'finalizevehicle-price-formatting',
  },
  {
    id: uuidv5(NAMESPACE_UUID, 'volvoinventory:lesson:dashboard-css-hidden-panel-display'),
    content: "In `public/dashboard.css`, any panel toggled via `el.hidden = true` that defines `display: grid` or `display: flex` must also define `[hidden] { display: none; }` so CSS specificity doesn't keep it visible.",
    file_path: 'public/dashboard.css',
    domains: ['dashboard', 'cloudflare-pages'],
    qdrant_topic: 'dashboard-css-hidden-panel-display',
  },
];

function buildPayload(lesson) {
  return {
    repo: REPO_NAME,
    kind: 'lesson',
    domain: lesson.domains[0],
    memoryType: 'lesson',
    qualityRating: 1,
    verified: true,
    originApp: ORIGIN_APP,
    appId: APP_ID,
    project: 'VolvoInventory',
    gitSha: GIT_SHA,
    summary: lesson.content,
    file_path: lesson.file_path,
    qdrant_topic: lesson.qdrant_topic,
    domains: lesson.domains,
    updatedAt: UPDATED_AT,
  };
}

async function upsertLessons() {
  const points = LESSONS.map((lesson) => ({
    id: lesson.id,
    vector: { dense: Array(768).fill(0) },
    payload: buildPayload(lesson),
  }));

  try {
    const response = await fetch(`${QDRANT_URL}/collections/${COLLECTION_NAME}/points`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ points }),
    });

    if (!response.ok) {
      const body = await response.text();
      console.error(`Qdrant upsert failed: ${response.status} ${body}`);
      process.exit(1);
    }

    const result = await response.json();
    console.log(`Upserted ${points.length} lesson points to Qdrant collection '${COLLECTION_NAME}'`);
    console.log('Result:', JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('Qdrant upsert error:', err.message);
    process.exit(1);
  }
}

upsertLessons();
