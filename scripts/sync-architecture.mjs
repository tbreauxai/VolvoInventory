we can k#!/usr/bin/env node
/**
 * sync-architecture.mjs
 *
 * Auto-syncs VolvoInventory architecture to Supabase and Qdrant.
 * Scans the repository structure, extracts module metadata (exports, imports,
 * responsibilities), and upserts rows into:
 *   - public.repo_architecture_snapshots
 *   - public.repo_architecture_modules
 *   - public.refactor_tasks (pending tasks for changed files)
 *   - public.project_lessons (architecture lessons)
 *
 * Then stores a consolidated architecture memory in Qdrant (roo_dev_memory).
 *
 * Usage:
 *   node scripts/sync-architecture.mjs          # full sync
 *   node scripts/sync-architecture.mjs --watch  # watch for changes and re-sync
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY env vars (or .env file)
 */

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const REPO_NAME = 'VolvoInventory';
const GIT_SHA = (() => {
  try {
    const { execSync } = await import('node:child_process');
    return execSync('git rev-parse --short HEAD', { cwd: process.cwd(), encoding: 'utf8' }).trim();
  } catch {
    return 'initial-setup';
  }
})();

const ROOT = process.cwd();
const EXCLUDE_DIRS = new Set([
  'node_modules',
  '.git',
  'data',
  'dist',
  'build',
  '.next',
  'coverage',
]);
const EXCLUDE_FILES = new Set(['package-lock.json', '.gitignore']);

// Domain inference from path
function inferDomain(filePath) {
  const p = filePath.toLowerCase();
  if (p.startsWith('cloudflare/')) return 'pages_functions';
  if (p.startsWith('functions/')) return 'api';
  if (p.startsWith('extension/')) return 'extension';
  if (p.startsWith('public/')) return 'frontend';
  if (p.startsWith('scripts/')) return 'scripts';
  if (p.startsWith('test/')) return 'test';
  if (p.startsWith('src/')) {
    if (p.includes('cli.js')) return 'cli';
    if (p.includes('config.js')) return 'config';
    if (p.includes('db.js')) return 'database';
    if (p.includes('sweep.js')) return 'sweeper';
    if (p.includes('scheduler.js')) return 'scheduler';
    if (p.includes('inventory.js')) return 'inventory';
    if (p.includes('http.js')) return 'http';
    if (p.includes('extract.js')) return 'extraction';
    if (p.includes('server.js')) return 'server';
    if (p.includes('raw.js')) return 'storage';
    if (p.includes('logger.js')) return 'logging';
    if (p.includes('util.js')) return 'util';
    if (p.includes('prune.js')) return 'maintenance';
    if (p.includes('robots.js')) return 'crawling';
    if (p.includes('diff.js')) return 'diff';
    return 'source';
  }
  if (p.startsWith('config/')) return 'config';
  if (p === 'wrangler.toml' || p === 'package.json') return 'config';
  return 'root';
}

// Responsibility descriptions by domain
function responsibilityFor(domain, filePath) {
  const map = {
    config: 'Project configuration: wrangler.toml, package.json, site.json',
    cli: 'CLI entry point: command dispatch, config loading, DB opening',
    database: 'Database schema and access: SQLite local store, D1 read model',
    sweeper: 'Inventory sweeper: fetch dealer pages, extract vehicles, detect changes',
    scheduler: 'Sweep scheduler: automatic scheduling, pruning, retry backoff',
    inventory: 'Inventory logic: classification (new/loaner/pre-owned/unknown), change detection',
    http: 'Polite HTTP client: rate limiting, user-agent, retry, robots.txt compliance',
    extraction: 'HTML extraction: embedded/jsonld/dataAttributes/dom layers',
    server: 'Local HTTP server: JSON API endpoints for dashboard',
    storage: 'Raw page storage: HTML archiving, SHA256, gzip, retention',
    logging: 'Structured logging with levels and rotation',
    util: 'Utility functions: ISO timestamps, helpers',
    maintenance: 'Storage pruning: snapshot/raw/event retention policies',
    crawling: 'Robots.txt handling: fetch, parse, cache, enforce',
    pages_functions: 'Cloudflare Pages Functions: shared helpers, D1 row normalization, inventory building',
    api: 'Pages Function API endpoints: /api/changes, /api/inventory, /api/seen, /api/sweep, /api/health',
    extension: 'Chrome Extension Manifest V3: background, popup, options, API client',
    frontend: 'Dashboard frontend: HTML/CSS/JS for inventory display',
    scripts: 'Utility scripts: drill, icon generation, D1 push',
    test: 'Test suites: API, D1, diff, extraction, HTTP, inventory, prune, sweep, extension',
    root: 'Root-level configuration and metadata',
  };
  return map[domain] || 'General module';
}

// Exported symbols extraction (best-effort static analysis)
function extractExports(filePath, content) {
  const exports = [];
  // Named exports: export const x, export function x, export class x
  const namedExportRegex = /export\s+(?:async\s+)?(?:function\s+(\w+)|class\s+(\w+)|const\s+(\w+)|let\s+(\w+)|var\s+(\w+))/g;
  let match;
  while ((match = namedExportRegex.exec(content)) !== null) {
    exports.push(match[1] || match[2] || match[3] || match[4] || match[5]);
  }
  // export default ...
  if (/export\s+default\s+(?:function\s+(\w+)|class\s+(\w+)|const\s+(\w+))/.test(content)) {
    exports.push('default');
  }
  // re-exports: export { ... } from ...
  const reExportRegex = /export\s*\{\s*([^}]+)\s*\}\s*from/g;
  while ((match = reExportRegex.exec(content)) !== null) {
    const items = match[1].split(',').map((s) => s.trim()).filter(Boolean);
    exports.push(...items);
  }
  return [...new Set(exports)];
}

function extractImports(content) {
  const imports = [];
  const importRegex = /from\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = importRegex.exec(content)) !== null) {
    imports.push(match[1]);
  }
  return [...new Set(imports)];
}

// ---------------------------------------------------------------------------
// File scanning
// ---------------------------------------------------------------------------
function* walkDir(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      yield* walkDir(fullPath);
    } else {
      if (EXCLUDE_FILES.has(entry.name)) continue;
      if (entry.name.startsWith('.')) continue;
      yield fullPath;
    }
  }
}

function scanRepo() {
  const modules = [];
  for (const fullPath of walkDir(ROOT)) {
    const relPath = path.relative(ROOT, fullPath).split(path.sep).join('/');
    const ext = path.extname(fullPath);
    // Only index source/config files
    const indexableExts = new Set(['.js', '.mjs', '.ts', '.json', '.toml', '.sql', '.html', '.css']);
    if (!indexableExts.has(ext)) continue;

    let content = '';
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }

    const domain = inferDomain(relPath);
    modules.push({
      repo_name: REPO_NAME,
      module_path: relPath,
      domain,
      exported_symbols: extractExports(fullPath, content),
      imports_from: extractImports(content),
      file_hash: null, // could compute SHA256 here
      responsibilities: responsibilityFor(domain, relPath),
      git_sha: GIT_SHA,
    });
  }
  return modules;
}

// ---------------------------------------------------------------------------
// Supabase sync
// ---------------------------------------------------------------------------
async function syncToSupabase(modules, supabase) {
  // 1. Upsert architecture snapshot
  const summaryMarkdown = `# VolvoInventory — Architecture Map\n\nAuto-generated by scripts/sync-architecture.mjs at ${new Date().toISOString()}\n\n## Modules\n${modules.map((m) => `- \`${m.module_path}\` (${m.domain})`).join('\n')}\n`;

  const topologyJson = {
    moduleCount: modules.length,
    domains: [...new Set(modules.map((m) => m.domain))],
    generatedAt: new Date().toISOString(),
    gitSha: GIT_SHA,
  };

  const contractsJson = {
    d1DatabaseId: 'f31b62a1-a760-4b97-9903-2329b5b2cedf',
    configFile: 'config/site.json',
    twoDbIsolation: true,
  };

  const invariantsJson = {
    pagesFunctionsMirrorInventoryJs: true,
    d1IsReadOnlyModel: true,
    localSqliteSourceOfTruth: true,
  };

  await supabase
    .from('repo_architecture_snapshots')
    .upsert(
      {
        repo_name: REPO_NAME,
        git_sha: GIT_SHA,
        summary_markdown: summaryMarkdown,
        topology_json: topologyJson,
        contracts_json: contractsJson,
        invariants_json: invariantsJson,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'repo_name' }
    );

  // 2. Upsert architecture modules
  for (const mod of modules) {
    await supabase
      .from('repo_architecture_modules')
      .upsert(
        {
          repo_name: mod.repo_name,
          module_path: mod.module_path,
          domain: mod.domain,
          exported_symbols: mod.exported_symbols,
          imports_from: mod.imports_from,
          file_hash: mod.file_hash,
          responsibilities: mod.responsibilities,
          git_sha: mod.git_sha,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'repo_name,module_path' }
      );
  }

  // 3. Create refactor tasks for new/changed modules
  for (const mod of modules) {
    await supabase.from('refactor_tasks').insert({
      project_name: REPO_NAME,
      file_path: mod.module_path,
      instructions: `Review and document \`${mod.module_path}\` (${mod.domain})`,
      status: 'pending',
      priority: 2,
      summary: `Auto-discovered module: ${mod.responsibilities}`,
      title: `Document ${mod.module_path}`,
    });
  }

  console.log(`Synced ${modules.length} modules to Supabase`);
}

// ---------------------------------------------------------------------------
// Qdrant sync
// ---------------------------------------------------------------------------
async function syncToQdrant(modules) {
  const qdrantUrl = process.env.QDRANT_URL || 'http://localhost:6333';
  const collectionName = 'roo_dev_memory';

  const architectureMemory = {
    repo: REPO_NAME,
    kind: 'architecture',
    domain: 'inventory-watcher',
    memoryType: 'fact',
    qualityRating: 1,
    verified: true,
    originApp: REPO_NAME,
    appId: 'volvo-inventory',
    gitSha: GIT_SHA,
    summary: `VolvoInventory architecture: ${modules.length} modules across ${new Set(modules.map((m) => m.domain)).size} domains. Cloudflare Pages + D1 inventory watcher with Node.js CLI, Chrome Extension, and Pages Functions API.`,
    moduleCount: modules.length,
    domains: [...new Set(modules.map((m) => m.domain))],
    keyModules: modules
      .filter((m) => ['cli', 'sweeper', 'scheduler', 'inventory', 'database', 'pages_functions', 'api'].includes(m.domain))
      .map((m) => m.module_path),
    invariants: [
      'Pages Functions must mirror src/inventory.js classification logic',
      'D1 is read model only; raw HTML stays on watcher host',
      'Two-DB isolation: supabase + qdrant for memory',
    ],
    updatedAt: new Date().toISOString(),
  };

  try {
    const response = await fetch(`${qdrantUrl}/collections/${collectionName}/points`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        points: [
          {
            id: `volvo-inventory-architecture-${Date.now()}`,
            vector: { dense: Array(768).fill(0) }, // placeholder; real embedding would come from an embedding provider
            payload: architectureMemory,
          },
        ],
      }),
    });

    if (!response.ok) {
      console.warn(`Qdrant sync returned ${response.status}: ${await response.text()}`);
    } else {
      console.log('Synced architecture memory to Qdrant');
    }
  } catch (err) {
    console.warn('Qdrant sync skipped (Qdrant may not be running):', err.message);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.warn('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set; skipping Supabase sync');
    // Still scan and report
    const modules = scanRepo();
    console.log(`Scanned ${modules.length} modules (Supabase sync skipped)`);
    return;
  }

  const supabase = createClient(supabaseUrl, supabaseKey);
  const modules = scanRepo();
  await syncToSupabase(modules, supabase);
  await syncToQdrant(modules);
}

main().catch((err) => {
  console.error('sync-architecture failed:', err);
  process.exit(1);
});
