import fs from 'node:fs';
import path from 'node:path';

const VALID_LAYERS = new Set(['embedded', 'jsonld', 'dataAttributes', 'dom']);

function requireValue(condition, message) {
  if (!condition) throw new Error(`Invalid config: ${message}`);
}

function resolveFromRoot(cwd, value, fallback) {
  return path.resolve(cwd, value || fallback);
}

export function loadConfig({ cwd = process.cwd(), env = process.env } = {}) {
  const configPath = path.resolve(cwd, env.CONFIG_PATH || 'config/site.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read ${configPath}: ${error.message}`);
  }

  const config = structuredClone(raw);

  config.site.baseUrl = (env.BASE_URL || config.site.baseUrl).replace(/\/+$/, '');
  config.site.contactEmail = env.CONTACT_EMAIL || config.site.contactEmail;
  config.site.userAgent = config.crawl.userAgentTemplate
    .replaceAll('{url}', config.site.baseUrl)
    .replaceAll('{email}', config.site.contactEmail);

  config.crawl.minDelayMs = Number(env.SCRAPE_MIN_DELAY_MS || config.crawl.minDelayMs);
  config.crawl.jitterMs = Number(env.SCRAPE_JITTER_MS || config.crawl.jitterMs);
  config.crawl.maxAttempts = Number(env.SCRAPE_MAX_ATTEMPTS || config.crawl.maxAttempts);
  config.crawl.maxRateLimitRetries = Number(
    env.SCRAPE_MAX_RATE_LIMIT_RETRIES || config.crawl.maxRateLimitRetries,
  );

  config.schedule.intervalMinutes = Number(
    env.SWEEP_INTERVAL_MINUTES || config.schedule.intervalMinutes,
  );
  if (env.RUN_ON_START !== undefined) {
    config.schedule.runOnStart = !['false', '0', 'no'].includes(String(env.RUN_ON_START).toLowerCase());
  }
  config.schedule.pruneEveryHours = Number(
    env.PRUNE_INTERVAL_HOURS ?? config.schedule.pruneEveryHours ?? 24,
  );
  if (env.PRUNE_ON_START !== undefined) {
    config.schedule.pruneOnStart = !['false', '0', 'no'].includes(
      String(env.PRUNE_ON_START).toLowerCase(),
    );
  } else if (config.schedule.pruneOnStart === undefined) {
    config.schedule.pruneOnStart = true;
  }

  config.server.host = env.HOST || config.server.host;
  config.server.port = Number(env.PORT || config.server.port);

  config.storage.dbPath = resolveFromRoot(cwd, env.DB_PATH || config.storage.dbPath, 'data/watcher.sqlite');
  config.storage.rawDir = resolveFromRoot(cwd, env.RAW_DIR || config.crawl.raw.dir, 'data/raw');
  config.crawl.raw.dir = config.storage.rawDir;
  config.storage.snapshotRetentionDays = Number(
    env.SNAPSHOT_RETENTION_DAYS ?? config.storage.snapshotRetentionDays ?? 60,
  );
  config.storage.rawRetentionDays = Number(
    env.RAW_RETENTION_DAYS ?? config.storage.rawRetentionDays ?? config.crawl.raw.retentionDays ?? 7,
  );

  config.paths = {
    root: cwd,
    config: configPath,
    db: config.storage.dbPath,
    raw: config.storage.rawDir,
    public: path.resolve(cwd, 'public'),
  };

  requireValue(config.site.baseUrl, 'site.baseUrl is required');
  requireValue(Array.isArray(config.site.hosts) && config.site.hosts.length > 0, 'site.hosts is required');
  requireValue(config.site.contactEmail, 'site.contactEmail is required (or set CONTACT_EMAIL)');
  requireValue(config.crawl.userAgentTemplate.includes('{email}'), 'crawl.userAgentTemplate must contain {email}');
  requireValue(Array.isArray(config.crawl.sources) && config.crawl.sources.length > 0, 'crawl.sources is required');
  if (config.crawl.expectedCountTolerance === undefined) config.crawl.expectedCountTolerance = 0.15;
  config.crawl.expectedCountTolerance = Number(config.crawl.expectedCountTolerance);
  requireValue(
    Number.isFinite(config.crawl.expectedCountTolerance) &&
      config.crawl.expectedCountTolerance >= 0 &&
      config.crawl.expectedCountTolerance < 1,
    'crawl.expectedCountTolerance must be between 0 and 1',
  );
  const sourceIds = new Set(config.crawl.sources.map((source) => source.id));
  for (const source of config.crawl.sources) {
    requireValue(
      typeof source.id === 'string' && source.id.length > 0 && typeof source.startUrl === 'string',
      'every crawl source needs an id and a startUrl',
    );
    if (source.subsetOf) {
      requireValue(
        sourceIds.has(source.subsetOf),
        `crawl source ${source.id} has subsetOf "${source.subsetOf}", which is not a configured source`,
      );
      requireValue(
        source.subsetOf !== source.id,
        `crawl source ${source.id} cannot be a subset of itself`,
      );
    }
    if (source.expectedCount != null) {
      requireValue(
        Number(source.expectedCount) > 0,
        `crawl source ${source.id} expectedCount must be greater than 0`,
      );
    }
  }
  requireValue(
    Number.isFinite(config.crawl.minDelayMs) && config.crawl.minDelayMs >= 1000,
    'crawl.minDelayMs must be at least 1000',
  );
  requireValue(
    Array.isArray(config.crawl.allowedPathPrefixes) && config.crawl.allowedPathPrefixes.length > 0,
    'crawl.allowedPathPrefixes is required',
  );
  requireValue(Array.isArray(config.extraction.order), 'extraction.order is required');
  for (const layer of config.extraction.order) {
    requireValue(VALID_LAYERS.has(layer), `unknown extraction layer "${layer}"`);
    requireValue(config.extraction[layer], `extraction.${layer} config is missing`);
  }
  requireValue(config.extraction.embedded?.markers?.length, 'extraction.embedded.markers is required');
  requireValue(config.extraction.dom?.cardSelectors?.length, 'extraction.dom.cardSelectors is required');
  requireValue(
    Number(config.changes.removalMissedPolls) >= 2,
    'changes.removalMissedPolls must be 2 or more',
  );
  requireValue(
    Number(config.changes.breakerMinFraction) > 0 && Number(config.changes.breakerMinFraction) <= 1,
    'changes.breakerMinFraction must be between 0 and 1',
  );
  requireValue(
    Number.isFinite(config.schedule.pruneEveryHours) && config.schedule.pruneEveryHours >= 0,
    'schedule.pruneEveryHours must be 0 or more',
  );
  requireValue(
    Number(config.storage.snapshotRetentionDays) >= 1,
    'storage.snapshotRetentionDays must be at least 1',
  );
  requireValue(
    Number(config.storage.rawRetentionDays) >= 1,
    'storage.rawRetentionDays must be at least 1',
  );

  if (/example\.(com|org|net)$/i.test(config.site.contactEmail)) {
    config.warnings = [
      ...(config.warnings || []),
      `contactEmail is still the placeholder "${config.site.contactEmail}" — set CONTACT_EMAIL or config.site.contactEmail before running for real.`,
    ];
  }

  return config;
}
