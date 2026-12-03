import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pruneStorage } from '../src/prune.js';
import { SweepScheduler } from '../src/scheduler.js';
import {
  cleanDir,
  openTestDb,
  tempDir,
  testConfig,
  testLogger,
} from './support/helpers.js';

test('retention pruning removes old snapshots, raw rows and raw day folders', () => {
  const dir = tempDir('giles-prune-test-');
  const config = testConfig(dir);
  const db = openTestDb(config);
  const now = Date.now();
  const old = new Date(now - 90 * 86_400_000).toISOString();
  const recent = new Date(now - 1 * 86_400_000).toISOString();
  const oldDay = old.slice(0, 10);
  const recentDay = recent.slice(0, 10);

  try {
    const pollId = db.startPoll({ trigger: 'test', startedAt: old });
    db.insertSnapshot({
      pollId,
      vin: 'OLDVIN',
      capturedAt: old,
      source: 'all',
      record: { vin: 'OLDVIN' },
    });
    db.insertSnapshot({
      pollId,
      vin: 'NEWVIN',
      capturedAt: recent,
      source: 'all',
      record: { vin: 'NEWVIN' },
    });
    db.insertRawPage({
      pollId,
      url: 'https://www.gilesvolvocars.com/all-inventory/index.htm',
      status: 200,
      fetchedAt: old,
      htmlBytes: 100,
      gzipBytes: 20,
      sha256: 'old',
      path: `data/raw/${oldDay}/poll-1/old.html.gz`,
      layer: 'embedded',
    });
    db.insertRawPage({
      pollId,
      url: 'https://www.gilesvolvocars.com/all-inventory/index.htm',
      status: 200,
      fetchedAt: recent,
      htmlBytes: 100,
      gzipBytes: 20,
      sha256: 'recent',
      path: `data/raw/${recentDay}/poll-1/recent.html.gz`,
      layer: 'embedded',
    });

    const oldFolder = path.join(config.storage.rawDir, oldDay);
    const recentFolder = path.join(config.storage.rawDir, recentDay);
    fs.mkdirSync(oldFolder, { recursive: true });
    fs.mkdirSync(recentFolder, { recursive: true });

    const result = pruneStorage({ config, db, logger: testLogger(), now });

    assert.equal(result.snapshotsDeleted, 1);
    assert.equal(result.rawRowsDeleted, 1);
    assert.equal(result.rawFoldersDeleted, 1);
    assert.equal(fs.existsSync(oldFolder), false);
    assert.equal(fs.existsSync(recentFolder), true);
    assert.equal(db.stats().snapshots, 1);
  } finally {
    db.close();
    cleanDir(dir);
  }
});

test('scheduler runs pruning and exposes the next cleanup time', () => {
  const dir = tempDir('giles-prune-scheduler-test-');
  const config = testConfig(dir);
  config.schedule.pruneEveryHours = 24;
  config.schedule.pruneOnStart = true;
  const db = openTestDb(config);
  const scheduler = new SweepScheduler({
    config,
    logger: testLogger(),
    db,
    sweeper: {},
  });

  try {
    scheduler.start();
    assert.equal(scheduler.lastPruneResult?.ok, true);
    assert.ok(scheduler.lastPruneAt);
    assert.ok(scheduler.nextPruneAt);
    assert.ok(scheduler.status().nextPruneAt);
  } finally {
    scheduler.stop();
    db.close();
    cleanDir(dir);
  }
});
