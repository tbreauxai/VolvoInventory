import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve('extension');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

function walk(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

test('manifest is MV3 with the required permissions and referenced files exist', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('alarms'));
  assert.ok(manifest.permissions.includes('notifications'));
  assert.equal(manifest.background.type, 'module');
  assert.ok(manifest.host_permissions.some((pattern) => pattern.includes('127.0.0.1')));
  assert.ok(manifest.optional_host_permissions.length > 0);

  const referenced = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_page,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
  ];
  for (const relative of new Set(referenced)) {
    assert.ok(fs.existsSync(path.join(root, relative)), `missing ${relative}`);
  }
});

test('extension never scrapes the dealer site and uses only the watcher API', () => {
  const files = walk(root).filter((file) => /\.(js|html|json)$/.test(file));
  assert.ok(files.length >= 8);

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!content.includes('gilesvolvocars.com'), `${file} references the dealer site`);
    assert.ok(!/<script[^>]+src=["']https?:/i.test(content), `${file} loads remote script code`);
  }

  const api = fs.readFileSync(path.join(root, 'lib/api.js'), 'utf8');
  assert.match(api, /\/api\/changes/);
  assert.match(api, /\/api\/seen/);

  const background = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.match(background, /chrome\.notifications\.create/);
  assert.match(background, /setBadgeText/);
  assert.match(background, /arrivedOnLot/);

  const popup = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  assert.match(popup, /markSeen/);
  assert.match(popup, /dismiss/);
  assert.match(popup, /chrome\.tabs\.create/);
});

test('options page exposes server URL, backup URL, and every event type', () => {
  const html = fs.readFileSync(path.join(root, 'options.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'options.js'), 'utf8');
  const settingsJs = fs.readFileSync(path.join(root, 'lib/settings.js'), 'utf8');
  const apiJs = fs.readFileSync(path.join(root, 'lib/api.js'), 'utf8');
  assert.match(html, /id="serverUrl"/);
  assert.match(html, /id="fallbackUrl"/);
  assert.match(html, /id="typeGrid"/);
  assert.match(js, /EVENT_TYPE_LABELS/);
  assert.match(js, /permissions\.request/);
  assert.match(js, /saveSettings/);
  assert.match(settingsJs, /127\.0\.0\.1:4319/);
  assert.match(settingsJs, /fallbackUrl/);
  assert.match(apiJs, /fallbackUrl/);
});

test('popup external link click never marks seen; only explicit Seen / Mark all seen actions do', () => {
  const popup = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  const linkMatch = popup.match(/link\.addEventListener\('click'[\s\S]*?\}\);/);
  assert.ok(linkMatch, 'external link click handler must exist');
  assert.doesNotMatch(linkMatch[0], /markSeen/, 'opening external link must not call markSeen');
  assert.match(popup, /className:\s*'seen-btn'/);
  assert.match(popup, /markOneSeen\(item\.id\)/);
  assert.match(popup, /markAllBtn.*addEventListener\('click',\s*markAll\)/s);
});

test('dashboard prevents stale prerender and HTTP cache; it does not poll', () => {
  const dashboardJs = fs.readFileSync(path.resolve('public/dashboard.js'), 'utf8');
  const swJs = fs.readFileSync(path.resolve('public/sw.js'), 'utf8');
  const headers = fs.readFileSync(path.resolve('public/_headers'), 'utf8');
  assert.match(dashboardJs, /cache:\s*'no-store'/);
  assert.match(dashboardJs, /document\.prerendering/);
  assert.match(dashboardJs, /prerenderingchange/);
  assert.doesNotMatch(dashboardJs, /setInterval\(/);
  assert.match(swJs, /cache:\s*'no-store'/);
  assert.doesNotMatch(swJs, /'\/dashboard\.html'/);
  assert.match(headers, /\/dashboard\.js[\s\S]*Cache-Control:\s*no-store/);
});
