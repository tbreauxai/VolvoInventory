import { isAllowedByRobots, parseRobots } from './robots.js';
import { jitter, nowIso, sleep } from './util.js';

export class ScrapeError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ScrapeError';
    Object.assign(this, details);
  }
}

export class GuardError extends ScrapeError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'GuardError';
  }
}

export class RateLimitError extends ScrapeError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'RateLimitError';
  }
}

export class HttpError extends ScrapeError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'HttpError';
  }
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function retryAfterMs(headerValue) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(headerValue);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

export class PoliteClient {
  constructor({ config, logger, fetchImpl = globalThis.fetch }) {
    this.config = config;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.userAgent = config.site.userAgent;
    this.lastRequestAt = 0;
    this.cooldownUntil = 0;
    this.robots = { parsed: null, fetchedAt: 0, status: 'unknown', url: null };
    this.blackout = false;
    this.requests = 0;
    this.lastRequest = null;
  }

  get robotsPath() {
    return this.config.crawl.robots.path || '/robots.txt';
  }

  robotsUrl() {
    return new URL(this.robotsPath, this.config.site.baseUrl).toString();
  }

  assertScope(urlString, { forRobots = false } = {}) {
    let url;
    try {
      url = new URL(urlString);
    } catch {
      throw new GuardError(`Invalid URL: ${urlString}`, { url: urlString });
    }

    if (!['https:', 'http:'].includes(url.protocol)) {
      throw new GuardError(`Blocked protocol ${url.protocol}`, { url: urlString });
    }
    if (!this.config.site.hosts.includes(url.hostname.toLowerCase())) {
      throw new GuardError(`Blocked off-site host ${url.hostname}`, { url: urlString });
    }

    const pathname = url.pathname.toLowerCase();
    const denied = this.config.crawl.hardDenyPathPrefixes.find((prefix) =>
      pathname.startsWith(prefix.toLowerCase()),
    );
    if (denied) {
      throw new GuardError(`Blocked path ${url.pathname} (matches ${denied})`, { url: urlString });
    }

    if (forRobots) {
      if (url.pathname !== this.robotsPath) {
        throw new GuardError(`Only ${this.robotsPath} may bypass the inventory scope`, { url: urlString });
      }
      return url;
    }

    const allowed = this.config.crawl.allowedPathPrefixes.some((prefix) =>
      pathname.startsWith(prefix.toLowerCase()),
    );
    if (!allowed) {
      throw new GuardError(
        `Blocked path ${url.pathname}; only ${this.config.crawl.allowedPathPrefixes.join(', ')} may be crawled`,
        { url: urlString },
      );
    }
    return url;
  }

  async ensureRobots() {
    const ttlMs = Number(this.config.crawl.robots.cacheMinutes || 720) * 60 * 1000;
    if (this.robots.parsed && Date.now() - this.robots.fetchedAt < ttlMs) return this.robots;

    const url = this.robotsUrl();
    try {
      const res = await this.fetchOnce(url, { forRobots: true });
      if (res.status === 200) {
        this.robots = {
          parsed: parseRobots(res.body),
          fetchedAt: Date.now(),
          status: 'ok',
          url,
        };
      } else if (res.status === 404) {
        this.robots = { parsed: { groups: [] }, fetchedAt: Date.now(), status: 'missing', url };
      } else if (this.config.crawl.robots.fallbackAllow === false) {
        throw new GuardError(`robots.txt returned HTTP ${res.status}; refusing to crawl`, { url });
      } else {
        this.robots = { parsed: { groups: [] }, fetchedAt: Date.now(), status: `http-${res.status}`, url };
      }
    } catch (error) {
      if (this.config.crawl.robots.fallbackAllow === false) {
        this.robots = { parsed: { groups: [] }, fetchedAt: Date.now(), status: 'error', url, error: error.message };
        if (error instanceof GuardError) throw error;
        throw new GuardError(`robots.txt could not be read: ${error.message}`, { url, cause: error });
      }
      this.logger.warn('robots.txt could not be read; relying on the hard path allowlist', {
        error: error.message,
      });
      this.robots = { parsed: { groups: [] }, fetchedAt: Date.now(), status: 'error', url, error: error.message };
    }
    return this.robots;
  }

  async assertRobotsAllowed(urlString) {
    if (!this.config.crawl.robots.enforce) return;
    const robots = await this.ensureRobots();
    const url = new URL(urlString);
    const verdict = isAllowedByRobots(robots.parsed, this.config.crawl.userAgentToken, url.pathname);
    if (!verdict.allowed) {
      throw new GuardError(
        `robots.txt disallows ${url.pathname} for ${this.config.crawl.userAgentToken}`,
        { url: urlString, rule: verdict.matchedRule },
      );
    }
  }

  async throttle() {
    const now = Date.now();
    const base = this.config.crawl.minDelayMs + jitter(this.config.crawl.jitterMs);
    const waitMs = Math.max(this.cooldownUntil - now, this.lastRequestAt + base - now, 0);
    if (waitMs > 0) await sleep(waitMs);
  }

  async fetchOnce(urlString, { forRobots = false } = {}) {
    let current = this.assertScope(urlString, { forRobots });
    let hops = 0;

    for (;;) {
      await this.throttle();
      let res;
      try {
        res = await this.fetchImpl(current.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent': this.userAgent,
            Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
            'Accept-Language': 'en-US,en;q=0.9',
            'Cache-Control': 'no-cache',
          },
          signal: AbortSignal.timeout(this.config.crawl.timeoutMs),
        });
      } finally {
        this.lastRequestAt = Date.now();
      }

      this.requests += 1;

      if (REDIRECT_CODES.has(res.status)) {
        hops += 1;
        if (hops > 4) throw new HttpError('Too many redirects', { url: current.toString() });
        const location = res.headers.get('location');
        await res.text().catch(() => {});
        if (!location) throw new HttpError(`HTTP ${res.status} without Location`, { url: current.toString() });
        current = this.assertScope(new URL(location, current).toString(), { forRobots });
        continue;
      }

      const contentType = res.headers.get('content-type') || '';
      const body = await res.text();
      this.lastRequest = {
        url: current.toString(),
        status: res.status,
        at: nowIso(),
        bytes: body.length,
        contentType,
      };
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body,
        url: current.toString(),
        fetchedAt: this.lastRequest.at,
        contentType,
      };
    }
  }

  async get(urlString, { purpose = 'inventory' } = {}) {
    this.assertScope(urlString);
    await this.assertRobotsAllowed(urlString);

    const backoff = this.config.crawl.retryBackoffMs || [5000];
    let transientAttempts = 0;
    let rateLimitAttempts = 0;

    for (;;) {
      let res;
      try {
        res = await this.fetchOnce(urlString);
      } catch (error) {
        if (error instanceof ScrapeError) throw error;
        transientAttempts += 1;
        if (transientAttempts >= this.config.crawl.maxAttempts) {
          throw new ScrapeError(`Network error after ${transientAttempts} attempts: ${error.message}`, {
            url: urlString,
            cause: error,
          });
        }
        const wait = backoff[Math.min(transientAttempts - 1, backoff.length - 1)];
        this.logger.warn('Network error; backing off', { url: urlString, wait, error: error.message });
        await sleep(wait);
        continue;
      }

      if (res.status === 200) {
        if (res.contentType && !/html|text\/plain/i.test(res.contentType)) {
          throw new HttpError(`Unexpected content type ${res.contentType}`, {
            url: urlString,
            status: res.status,
          });
        }
        this.logger.info('Fetched page', {
          purpose,
          url: res.url,
          bytes: res.body.length,
          status: res.status,
        });
        return res;
      }

      if (res.status === 429) {
        rateLimitAttempts += 1;
        const hinted = retryAfterMs(res.headers['retry-after']);
        const wait = Math.max(hinted ?? 0, this.config.crawl.rateLimitBackoffMs || 45000);
        this.cooldownUntil = Date.now() + wait;
        if (rateLimitAttempts > this.config.crawl.maxRateLimitRetries) {
          throw new RateLimitError(
            `Rate limited ${rateLimitAttempts} times; pausing the sweep`,
            { url: urlString, status: 429, retryAfterMs: wait },
          );
        }
        this.logger.warn('Rate limited by site; cooling down', { url: urlString, wait, attempt: rateLimitAttempts });
        await sleep(wait);
        continue;
      }

      if (res.status >= 500) {
        transientAttempts += 1;
        if (transientAttempts >= this.config.crawl.maxAttempts) {
          throw new HttpError(`Server error ${res.status} after ${transientAttempts} attempts`, {
            url: urlString,
            status: res.status,
          });
        }
        const wait = backoff[Math.min(transientAttempts - 1, backoff.length - 1)];
        this.logger.warn('Server error; backing off', { url: urlString, status: res.status, wait });
        await sleep(wait);
        continue;
      }

      throw new HttpError(`HTTP ${res.status} for ${urlString}`, {
        url: urlString,
        status: res.status,
        bodyPreview: res.body.slice(0, 300),
      });
    }
  }

  async checkPoliteness() {
    const robots = await this.ensureRobots();
    return {
      userAgent: this.userAgent,
      robotsStatus: robots.status,
      robotsUrl: robots.url,
      robotsCrawlDelay: isAllowedByRobots(robots.parsed, this.config.crawl.userAgentToken, '/').crawlDelaySeconds,
      minDelayMs: this.config.crawl.minDelayMs,
      requestsThisRun: this.requests,
      lastRequest: this.lastRequest,
      cooldownUntil: this.cooldownUntil ? new Date(this.cooldownUntil).toISOString() : null,
    };
  }
}
