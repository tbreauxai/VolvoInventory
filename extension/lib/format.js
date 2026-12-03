const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
const number = new Intl.NumberFormat('en-US');

export function formatMoney(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  return `$${Number(value).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

export function formatMiles(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  return `${number.format(Number(value))} mi`;
}

export function typeLabel(type) {
  switch (type) {
    case 'NEW_LISTING':
      return 'New listing';
    case 'STATUS_CHANGED':
      return 'Status';
    case 'PRICE_CHANGED':
      return 'Price';
    case 'REMOVED_OR_SOLD':
      return 'Sold / removed';
    case 'MILEAGE_CHANGED':
      return 'Mileage';
    case 'SCRAPE_FAILED':
      return 'Watcher problem';
    case 'BASELINE_RESET':
      return 'Baseline reset';
    default:
      return type.replaceAll('_', ' ').toLowerCase();
  }
}

export function typeClass(type) {
  switch (type) {
    case 'NEW_LISTING':
      return 'new';
    case 'STATUS_CHANGED':
      return 'status';
    case 'PRICE_CHANGED':
      return 'price';
    case 'REMOVED_OR_SOLD':
      return 'removed';
    case 'MILEAGE_CHANGED':
      return 'mileage';
    case 'SCRAPE_FAILED':
      return 'failed';
    case 'BASELINE_RESET':
      return 'baseline';
    default:
      return '';
  }
}

export function relativeTime(iso) {
  if (!iso) return '';
  const timestamp = new Date(iso).getTime();
  if (!Number.isFinite(timestamp)) return '';
  const diff = Date.now() - timestamp;
  const abs = Math.abs(diff);
  if (abs < 45_000) return 'just now';
  if (abs < 3_600_000) return relative.format(-Math.round(diff / 60_000), 'minute');
  if (abs < 86_400_000) return relative.format(-Math.round(diff / 3_600_000), 'hour');
  return relative.format(-Math.round(diff / 86_400_000), 'day');
}
