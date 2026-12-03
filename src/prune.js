import { pruneRawDirectories } from './raw.js';

export function pruneStorage({ config, db, logger = null, now = Date.now() }) {
  const snapshotDays = Number(config.storage.snapshotRetentionDays);
  const rawDays = Number(config.storage.rawRetentionDays);
  const cutoff = (days) => new Date(now - days * 86_400_000).toISOString();
  const snapshotCutoff = cutoff(snapshotDays);
  const rawCutoff = cutoff(rawDays);

  const result = db.prune({ snapshotCutoff, rawCutoff });
  const dirs = pruneRawDirectories({ config, cutoffIso: rawCutoff });
  const summary = {
    snapshotsDeleted: result.snapshotsDeleted,
    rawRowsDeleted: result.rawRowsDeleted,
    rawFoldersDeleted: dirs.removed,
    snapshotCutoff,
    rawCutoff,
  };

  logger?.info('Storage pruned', {
    snapshotsDeleted: summary.snapshotsDeleted,
    rawRowsDeleted: summary.rawRowsDeleted,
    rawFoldersDeleted: summary.rawFoldersDeleted,
    snapshotCutoff: snapshotCutoff.slice(0, 10),
    rawCutoff: rawCutoff.slice(0, 10),
  });

  return summary;
}
