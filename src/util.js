import crypto from 'node:crypto';

export const nowIso = () => new Date().toISOString();

export const STORE_TIMEZONE = 'America/Chicago';

export function localDayKey(dateOrIso = new Date(), timeZone = STORE_TIMEZONE) {
  const date = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
  if (!Number.isFinite(date.getTime())) return String(dateOrIso || '').slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function tzOffsetMsAt(utcMs, timeZone = STORE_TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  const asUtc = Date.UTC(map.year, map.month - 1, map.day, map.hour, map.minute, map.second);
  return utcMs - asUtc;
}

export function localDayRangeUtc(day, timeZone = STORE_TIMEZONE) {
  const [y, m, d] = String(day).split('-').map(Number);
  const midnightUtc = Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  const nextMidnightUtc = Date.UTC(y, m - 1, d + 1, 0, 0, 0, 0);
  const startMs = midnightUtc + tzOffsetMsAt(midnightUtc + 6 * 3600_000, timeZone);
  const endMs = nextMidnightUtc + tzOffsetMsAt(nextMidnightUtc + 6 * 3600_000, timeZone) - 1;
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

export const jitter = (maxMs) => Math.floor(Math.random() * Math.max(0, maxMs));

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function getPath(obj, path) {
  if (obj == null || !path) return undefined;
  return String(path)
    .split('.')
    .reduce((acc, key) => {
      if (acc == null) return undefined;
      return acc[/^\d+$/.test(key) ? Number(key) : key];
    }, obj);
}

export function firstValue(obj, paths) {
  for (const path of paths || []) {
    const value = getPath(obj, path);
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

export function parseMoney(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  const text = String(value).trim();
  if (!text || /call|contact|inquire|tbd|n\/a/i.test(text)) return null;
  const match = text.replace(/[,\s]/g, '').match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const number = Number(match[0]);
  return Number.isFinite(number) ? Math.round(number) : null;
}

export function parseInteger(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  const match = String(value).replace(/[,\s]/g, '').match(/\d+/);
  return match ? Number(match[0]) : null;
}

export function formatMoney(value) {
  if (value === null || value === undefined) return '—';
  return `$${Number(value).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

export function formatMiles(value) {
  if (value === null || value === undefined) return '—';
  return `${Number(value).toLocaleString('en-US')} mi`;
}

export function absoluteUrl(href, base) {
  if (!href) return null;
  try {
    const url = new URL(String(href), base);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function uniqueBy(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function safeFilePart(value) {
  return String(value)
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

export function normalizeWhitespace(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function asArray(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

export function normalizeStatusKey(value) {
  if (!value) return null;
  let key = String(value).trim().toLowerCase();
  const slash = key.lastIndexOf('/');
  if (slash >= 0) key = key.slice(slash + 1);
  key = key.replace(/^#/, '');
  return key;
}
