import { pruneStorage } from './prune.js';
import { nowIso } from './util.js';

export class SweepScheduler {
  constructor({ config, logger, sweeper, db = null }) {
    this.config = config;
    this.logger = logger;
    this.sweeper = sweeper;
    this.db = db;
    this.timer = null;
    this.pruneTimer = null;
    this.running = false;
    this.stopped = false;
    this.autoSchedule = true;
    this.consecutiveFailures = 0;
    this.lastRunAt = null;
    this.lastResult = null;
    this.nextRunAt = null;
    this.lastPruneAt = null;
    this.lastPruneResult = null;
    this.nextPruneAt = null;
  }

  status() {
    return {
      running: this.running,
      stopped: this.stopped,
      nextRunAt: this.nextRunAt ? new Date(this.nextRunAt).toISOString() : null,
      lastRunAt: this.lastRunAt,
      consecutiveFailures: this.consecutiveFailures,
      lastResult: this.lastResult,
      intervalMinutes: this.config.schedule.intervalMinutes,
      pruneEveryHours: this.config.schedule.pruneEveryHours,
      nextPruneAt: this.nextPruneAt ? new Date(this.nextPruneAt).toISOString() : null,
      lastPruneAt: this.lastPruneAt,
      lastPruneResult: this.lastPruneResult,
    };
  }

  start() {
    this.stopped = false;
    this.startPruning();
    if (this.config.schedule.runOnStart) {
      this.runNow('startup');
    } else {
      this.schedule(this.baseDelayMs());
    }
  }

  baseDelayMs() {
    const minutes = this.config.schedule.intervalMinutes;
    const jitterMinutes = Math.random() * (this.config.schedule.jitterMinutes || 0);
    return Math.round((minutes + jitterMinutes) * 60 * 1000);
  }

  retryDelayMs() {
    const backoff = this.config.schedule.retryBackoffMinutes || [];
    const minutes = backoff[Math.min(this.consecutiveFailures, Math.max(0, backoff.length - 1))] || 5;
    return Math.round(minutes * 60 * 1000);
  }

  retryMinutes() {
    const backoff = this.config.schedule.retryBackoffMinutes || [];
    return backoff[Math.min(this.consecutiveFailures, Math.max(0, backoff.length - 1))] || 5;
  }

  schedule(delayMs) {
    if (this.stopped || !this.autoSchedule) return;
    clearTimeout(this.timer);
    this.nextRunAt = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.runNow('schedule');
    }, delayMs);
  }

  pruneEnabled() {
    return Boolean(this.db) && Number(this.config.schedule.pruneEveryHours) > 0;
  }

  pruneDelayMs() {
    return Math.round(Number(this.config.schedule.pruneEveryHours) * 3_600_000);
  }

  startPruning() {
    if (!this.pruneEnabled()) return;
    if (this.config.schedule.pruneOnStart) this.pruneNow();
    else this.schedulePrune(this.pruneDelayMs());
  }

  schedulePrune(delayMs) {
    if (this.stopped || !this.pruneEnabled()) return;
    clearTimeout(this.pruneTimer);
    this.nextPruneAt = Date.now() + delayMs;
    this.pruneTimer = setTimeout(() => {
      this.pruneNow();
    }, delayMs);
  }

  pruneNow() {
    if (this.stopped || !this.pruneEnabled()) return null;

    this.nextPruneAt = null;
    this.lastPruneAt = nowIso();
    try {
      const result = pruneStorage({ config: this.config, db: this.db, logger: this.logger });
      this.lastPruneResult = { ok: true, ...result, at: nowIso() };
      return result;
    } catch (error) {
      this.lastPruneResult = { ok: false, at: nowIso(), error: error.message };
      this.logger.error('Storage pruning failed', { error: error.message });
      return null;
    } finally {
      this.schedulePrune(this.pruneDelayMs());
    }
  }

  // Starts a sweep without waiting for it. The HTTP caller can answer immediately and the
  // sweep keeps running in this process after the request or dashboard tab is gone. `runNow`
  // sets `running` synchronously before its first await, so two triggers cannot both start.
  trigger(trigger = 'manual') {
    if (this.stopped) return { started: false, reason: 'stopped', done: null };
    if (this.running) return { started: false, reason: 'running', done: null };
    const done = this.runNow(trigger);
    return { started: this.running, reason: this.running ? null : 'not-started', done };
  }

  async runNow(trigger = 'manual') {
    if (this.stopped) return null;
    if (this.running) {
      this.logger.warn('Sweep already running; skipping trigger', { trigger });
      return null;
    }
    this.running = true;
    this.nextRunAt = null;
    const retryMinutes = this.retryMinutes();
    this.lastRunAt = nowIso();
    let result;
    try {
      result = await this.sweeper.run({ trigger, retryMinutes });
      if (result.ok) {
        this.consecutiveFailures = 0;
      } else {
        this.consecutiveFailures += 1;
      }
      this.lastResult = {
        ok: result.ok,
        total: result.total,
        pages: result.pagesFetched,
        at: nowIso(),
        message: result.message || null,
      };
    } catch (error) {
      this.consecutiveFailures += 1;
      this.lastResult = { ok: false, at: nowIso(), error: error.message };
      this.logger.error('Sweep threw', { error: error.message });
    } finally {
      this.running = false;
    }

    if (!this.autoSchedule) return result;

    const delay = result && result.ok ? this.baseDelayMs() : this.retryDelayMs();
    this.logger.info('Next sweep scheduled', {
      inMinutes: Math.round((delay / 60000) * 10) / 10,
      consecutiveFailures: this.consecutiveFailures,
    });
    this.schedule(delay);
    return result;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.pruneTimer);
    this.timer = null;
    this.pruneTimer = null;
    this.nextRunAt = null;
    this.nextPruneAt = null;
  }
}
