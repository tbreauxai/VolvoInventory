#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

try {
  if (fs.existsSync('.env')) process.loadEnvFile('.env');
} catch {
  // .env is optional
}

const { loadConfig } = await import('./config.js');
const { createLogger } = await import('./logger.js');
const { WatcherDb } = await import('./db.js');
const { PoliteClient } = await import('./http.js');
const { InventorySweeper, verifyPagination } = await import('./sweep.js');
const { SweepScheduler } = await import('./scheduler.js');
const { createHttpServer } = await import('./server.js');
const { diagnosePage } = await import('./extract.js');
const { collectInventory, inventoryCsv } = await import('./inventory.js');
const { pruneStorage } = await import('./prune.js');

function parseArgs(argv) {
  const flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const [key, inline] = arg.slice(2).split('=');
    if (inline !== undefined) {
      flags.set(key, inline);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      flags.set(key, argv[i + 1]);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return flags;
}

function printConfigWarnings(config, logger) {
  for (const warning of config.warnings || []) logger.warn(warning);
}

async function openDb(config, logger) {
  const db = new WatcherDb({ config, logger });
  return db;
}

async function commandServe(config, logger, flags) {
  const db = await openDb(config, logger);
  const client = new PoliteClient({ config, logger });
  const sweeper = new InventorySweeper({ config, logger, client, db });
  const scheduler = new SweepScheduler({ config, logger, sweeper, db });
  const server = createHttpServer({ config, logger, db, scheduler, client });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.server.port, config.server.host, resolve);
  });

  const address = server.address();
  logger.info(`Dashboard ready at http://${config.server.host}:${address.port}`);
  logger.info(`JSON API at http://${config.server.host}:${address.port}/api/changes`);
  logger.info('Scraping scope', {
    sources: config.crawl.sources.map((source) => source.startUrl),
    intervalMinutes: config.schedule.intervalMinutes,
    minDelayMs: config.crawl.minDelayMs,
  });
  if (flags.get('no-sweep')) {
    scheduler.autoSchedule = false;
    logger.info('Automatic sweeps disabled by --no-sweep; manual pulls still work');
  } else {
    scheduler.start();
  }

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; shutting down`);
    scheduler.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => {
      db.close();
      process.exit(1);
    }, 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function commandSweep(config, logger, flags) {
  const db = await openDb(config, logger);
  const client = new PoliteClient({ config, logger });
  const sweeper = new InventorySweeper({ config, logger, client, db });
  const dryRun = Boolean(flags.get('dry-run'));
  const result = await sweeper.run({ trigger: 'cli', dryRun, retryMinutes: null });

  const status = result.ok ? 'OK' : 'FAILED';
  console.log('');
  console.log(
    `Sweep ${status}: ${result.total ?? 0} vehicles, ${result.pagesFetched} pages, ${(
      (result.durationMs || 0) / 1000
    ).toFixed(1)}s${result.previousCount != null ? ` (previous ${result.previousCount})` : ''}`,
  );
  if (result.pagination) {
    console.log(
      `Pagination: pageSize=${result.pagination.pageSize ?? '?'} verified=${String(
        result.pagination.verified,
      )} sources=${result.pagination.sources
        .map((source) => `${source.id}:${source.uniqueVins}/${source.totalCount ?? '?'}`)
        .join(' ')}`,
    );
  }
  if (result.baseline) console.log('First successful sweep: stored as baseline (no NEW_LISTING alerts).');
  if (result.message) console.log(`Reason: ${result.message}`);
  if (result.errors?.length) {
    for (const error of result.errors) console.log(`  ! ${error.kind || 'error'}: ${error.message}`);
  }
  if (result.warnings?.length) {
    for (const warning of result.warnings) {
      console.log(`  ~ ${warning.kind || 'warning'}: ${warning.message}`);
    }
  }
  if (result.events?.length) {
    console.log('');
    console.log(`Events (${result.events.length}):`);
    for (const event of result.events) {
      console.log(`  ${event.type.padEnd(16)} ${event.message}`);
    }
  }
  if (dryRun) console.log('\nDry run: nothing was written to SQLite or disk.');

  db.close();
  process.exit(result.ok ? 0 : 1);
}

async function commandRecover(config, logger, flags) {
  const dryRun = Boolean(flags.get('dry-run'));
  if (!flags.get('confirm') && !dryRun) {
    console.log('Baseline recovery changes what counts as normal inventory.');
    console.log('It only proceeds when the sweep is otherwise complete and the 70% breaker tripped.');
    console.log('Preview it first:  npm run recover -- --dry-run');
    console.log('Apply it with:      npm run recover -- --confirm');
    process.exitCode = 1;
    return;
  }

  const db = await openDb(config, logger);
  const client = new PoliteClient({ config, logger });
  const sweeper = new InventorySweeper({ config, logger, client, db });
  const result = await sweeper.run({ trigger: 'recovery', dryRun, recovery: true });

  console.log('');
  console.log(
    `Recovery sweep ${result.ok ? 'OK' : 'FAILED'}: ${result.total ?? 0} vehicles, ${
      result.pagesFetched
    } pages${result.previousCount != null ? ` (previous ${result.previousCount})` : ''}`,
  );
  if (result.message) console.log(`Reason: ${result.message}`);
  if (result.errors?.length) {
    for (const error of result.errors) console.log(`  ! ${error.kind || 'error'}: ${error.message}`);
  }
  if (result.ok && result.recovery?.applied) {
    console.log(
      `Baseline reset: accepted ${result.total} vehicles; retired ${result.recovery.retired} previous listing(s) without REMOVED_OR_SOLD events.`,
    );
    console.log('The next clean sweep compares against this new baseline.');
  } else if (result.ok) {
    console.log('No baseline reset was needed: the count did not trip the 70% breaker.');
  }
  if (result.events?.length) {
    console.log('');
    console.log(`Events (${result.events.length}):`);
    for (const event of result.events) {
      console.log(`  ${event.type.padEnd(16)} ${event.message}`);
    }
  }
  if (dryRun) console.log('\nDry run: nothing was written to SQLite or disk.');

  db.close();
  process.exit(result.ok ? 0 : 1);
}

async function commandVerify(config, logger, flags) {
  const client = new PoliteClient({ config, logger });
  const result = await verifyPagination({ config, logger, client });

  console.log('');
  console.log('Pagination verification');
  console.log('=======================');
  for (const source of result.results || []) {
    if (!source.pages || source.pages.length === 0) {
      console.log(`- ${source.source}: FAIL ${source.error || 'source could not be read'}`);
      continue;
    }
    const expected =
      source.expectedCount != null
        ? ` expected=${source.expectedCount} drift=${
            source.drift == null ? '?' : `${(source.drift * 100).toFixed(1)}%`
          }`
        : '';
    const details = `${source.pagesFetched} page(s), ${source.uniqueVins} unique vehicles; totalCount=${
      source.totalCount ?? '?'
    } pageSize=${source.pageSize ?? '?'} layer=${source.layer ?? 'null'}${expected}`;
    console.log(`- ${source.source}: ${source.ok ? details : `FAIL ${details} — ${source.error}`}`);
    for (const [index, page] of source.pages.entries()) {
      console.log(
        `    page ${index + 1}: ${page.vehicles} vehicles start=${page.pageStart ?? '?'} overlap=${page.overlap} ${page.url}`,
      );
    }
    if (source.expectedWarning) console.log(`    ! expected: ${source.expectedWarning}`);
  }
  console.log('');
  if (result.sourceFailures?.length) {
    console.log(
      `Source failures: ${result.sourceFailures
        .map((failure) => `${failure.source} (${failure.error})`)
        .join('; ')}`,
    );
  }
  console.log(`Verdict: ${result.verdict || 'unverified'}${result.error ? ` (${result.error})` : ''}`);
  if (flags.get('json')) console.log(JSON.stringify(result, null, 2));

  process.exit(result.ok ? 0 : 1);
}

async function commandList(config, logger, flags) {
  const db = await openDb(config, logger);
  const inventory = collectInventory({ db, config });
  db.close();

  if (flags.get('json')) {
    console.log(JSON.stringify(inventory, null, 2));
    return;
  }
  if (flags.get('csv')) {
    process.stdout.write(inventoryCsv(inventory));
    return;
  }

  const money = (row) =>
    row.priceText || (row.price != null ? `$${row.price.toLocaleString('en-US')}` : '—');
  const miles = (row) => (row.mileage != null ? row.mileage.toLocaleString('en-US') : '—');
  const label = (row) =>
    [row.year, row.make, row.model, row.trim].filter(Boolean).join(' ').slice(0, 38) || '—';
  const change = (row) => {
    if (!row.lastChangeAt) return '—';
    const amount = row.lastPriceDelta;
    const kind =
      row.lastChangeType === 'PRICE_CHANGED'
        ? amount == null
          ? 'Price'
          : `${amount < 0 ? '-' : '+'}$${Math.abs(amount).toLocaleString('en-US')}`
        : row.lastChangeType === 'STATUS_CHANGED'
          ? 'Status'
          : 'Mileage';
    return `${kind} · ${row.daysSinceChange}d`;
  };

  const section = (title, rows) => {
    console.log('');
    console.log(`${title} (${rows.length})`);
    if (!rows.length) {
      console.log('  none');
      return;
    }
    console.log(
      `  ${'VIN'.padEnd(18)}${'Vehicle'.padEnd(40)}${'Miles'.padStart(9)}  ${'Price'.padStart(
        10,
      )}  ${'Last change'.padEnd(20)}Status`,
    );
    for (const row of rows) {
      console.log(
        `  ${row.vin.padEnd(18)}${label(row).padEnd(40)}${miles(row).padStart(9)}  ${money(row).padStart(
          10,
        )}  ${change(row).padEnd(20)}${row.status || '—'}`,
      );
    }
  };

  console.log(`Current inventory — ${inventory.counts.total} vehicle(s)`);
  section('New', inventory.new);
  section('Loaner (likely)', inventory.loaner);
  section('Pre-owned', inventory.preOwned);
  if (inventory.unknown.length) section('Unknown condition', inventory.unknown);
  console.log('');
  console.log(
    `${inventory.counts.new} new, ${inventory.counts.loaner} likely loaner${
      inventory.counts.loaner === 1 ? '' : 's'
    }, ${inventory.counts.preOwned} pre-owned${
      inventory.counts.unknown ? `, ${inventory.counts.unknown} unknown condition` : ''
    }. Use --json or --csv for the app.`,
  );
  if (!inventory.counts.total) console.log('No stored inventory yet: run `npm run sweep` first.');
}

async function commandDiagnose(config, logger, flags) {
  const filePath = flags.get('file');
  const targetUrl =
    flags.get('url') || config.crawl.sources[0].startUrl;
  let html;
  let pageUrl = targetUrl;

  if (filePath) {
    html = fs.readFileSync(path.resolve(String(filePath)), 'utf8');
    pageUrl = targetUrl;
    logger.info('Diagnosing saved HTML', { file: path.resolve(String(filePath)) });
  } else {
    const client = new PoliteClient({ config, logger });
    const res = await client.get(targetUrl, { purpose: 'diagnose' });
    html = res.body;
    pageUrl = res.url;
  }

  const report = diagnosePage(html, pageUrl, config);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.vehicles > 0 ? 0 : 1);
}

async function commandPrune(config, logger) {
  const db = await openDb(config, logger);
  const result = pruneStorage({ config, db, logger });
  console.log(
    `Pruned ${result.snapshotsDeleted} snapshots, ${result.rawRowsDeleted} raw-page rows, ${result.rawFoldersDeleted} raw day folders (raw cutoff ${result.rawCutoff.slice(0, 10)}).`,
  );
  db.close();
}

function usage() {
  console.log(`Giles inventory watcher

Usage:
  node src/cli.js serve [--no-sweep]
  node src/cli.js sweep [--dry-run]
  node src/cli.js recover [--dry-run] [--confirm]
  node src/cli.js verify-pagination [--json]
  node src/cli.js diagnose [--file path.html] [--url URL]
  node src/cli.js list [--json] [--csv]
  node src/cli.js prune

Environment: CONTACT_EMAIL (required), PORT, HOST, DB_PATH, RAW_DIR,
  SWEEP_INTERVAL_MINUTES, RUN_ON_START, PRUNE_INTERVAL_HOURS, PRUNE_ON_START.
`);
}

async function main() {
  const [command = 'serve', ...rest] = process.argv.slice(2);
  if (['help', '--help', '-h'].includes(command)) {
    usage();
    return;
  }
  const flags = parseArgs(rest);
  const config = loadConfig({ cwd: process.cwd() });
  const logger = createLogger(flags.get('log-level') || process.env.LOG_LEVEL || 'info');
  printConfigWarnings(config, logger);

  switch (command) {
    case 'serve':
      await commandServe(config, logger, flags);
      break;
    case 'sweep':
      await commandSweep(config, logger, flags);
      break;
    case 'recover':
      await commandRecover(config, logger, flags);
      break;
    case 'verify-pagination':
    case 'verify':
      await commandVerify(config, logger, flags);
      break;
    case 'diagnose':
      await commandDiagnose(config, logger, flags);
      break;
    case 'list':
      await commandList(config, logger, flags);
      break;
    case 'prune':
      await commandPrune(config, logger);
      break;
    default:
      usage();
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`Fatal: ${error.stack || error.message}`);
  process.exit(1);
});
