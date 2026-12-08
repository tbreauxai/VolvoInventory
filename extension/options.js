import { api } from './lib/api.js';
import {
  EVENT_TYPE_LABELS,
  getSettings,
  normalizeOptionalUrl,
  normalizeServerUrl,
  originPattern,
  saveSettings,
} from './lib/settings.js';

const $ = (id) => document.getElementById(id);
let current = null;

function showStatus(message, kind = '') {
  const box = $('status');
  box.hidden = false;
  box.className = `status ${kind}`;
  box.textContent = message;
}

function renderTypes(selected) {
  const grid = $('typeGrid');
  for (const existing of grid.querySelectorAll('label')) existing.remove();
  for (const [type, label] of Object.entries(EVENT_TYPE_LABELS)) {
    const wrapper = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = type;
    input.checked = Boolean(selected[type]);
    input.dataset.type = type;
    const span = document.createElement('span');
    span.textContent = label;
    wrapper.append(input, span);
    grid.append(wrapper);
  }
}

function readForm() {
  const notifyTypes = {};
  for (const input of document.querySelectorAll('#typeGrid input[type="checkbox"]')) {
    notifyTypes[input.dataset.type] = input.checked;
  }
  return {
    serverUrl: normalizeServerUrl($('serverUrl').value),
    fallbackUrl: normalizeOptionalUrl($('fallbackUrl').value),
    pollMinutes: Number($('pollMinutes').value) || 5,
    notifications: $('notifications').checked,
    notifyTypes,
  };
}

async function ensureHostPermission(serverUrl) {
  const url = new URL(serverUrl);
  if (['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) return true;
  try {
    return await chrome.permissions.request({ origins: [originPattern(serverUrl)] });
  } catch {
    return false;
  }
}

async function init() {
  current = await getSettings();
  $('serverUrl').value = current.serverUrl;
  $('fallbackUrl').value = current.fallbackUrl || '';
  $('pollMinutes').value = String(current.pollMinutes || 5);
  $('notifications').checked = Boolean(current.notifications);
  renderTypes(current.notifyTypes || {});
}

$('optionsForm').addEventListener('submit', (event) => {
  event.preventDefault();
  void (async () => {
    try {
      const next = readForm();
      if (!(await ensureHostPermission(next.serverUrl))) {
        showStatus('Chrome did not grant access to that host, so the watcher cannot be reached. Allow the permission and save again.', 'bad');
        return;
      }
      if (next.fallbackUrl && !(await ensureHostPermission(next.fallbackUrl))) {
        showStatus('Chrome did not grant access to the backup host. Allow the permission and save again.', 'bad');
        return;
      }
      current = await saveSettings(next);
      $('serverUrl').value = current.serverUrl;
      $('fallbackUrl').value = current.fallbackUrl || '';
      try {
        await chrome.runtime.sendMessage({ type: 'settings-changed' });
      } catch {
        // The service worker may be asleep; it re-reads settings on its next alarm.
      }
      showStatus(`Saved. The extension will check ${current.serverUrl} every ${current.pollMinutes} minute(s).`, 'ok');
    } catch (error) {
      showStatus(error.message, 'bad');
    }
  })();
});

$('testBtn').addEventListener('click', () => {
  void (async () => {
    try {
      const settings = readForm();
      if (!(await ensureHostPermission(settings.serverUrl))) {
        showStatus('Chrome permission for that host was not granted.', 'bad');
        return;
      }
      let usedServer = settings.serverUrl;
      const summary = await api('/api/seen', {
        serverUrl: settings.serverUrl,
        fallbackUrl: settings.fallbackUrl,
        onServerUsed: (used) => {
          usedServer = used;
        },
      });
      const poll = summary.poll;
      showStatus(
        `Connected via ${new URL(usedServer).host}. ${summary.unseenCount} unseen change(s); latest sweep ${
          poll ? `${poll.status} with ${poll.vehiclesSeen ?? 0} vehicles` : 'not run yet'
        }.`,
        'ok',
      );
    } catch (error) {
      showStatus(`Connection failed: ${error.message}`, 'bad');
    }
  })();
});

$('dashboardBtn').addEventListener('click', async () => {
  try {
    const settings = await getSettings();
    chrome.tabs.create({ url: settings.serverUrl });
  } catch {
    showStatus('Set a valid server URL first.', 'bad');
  }
});

init().catch((error) => showStatus(error.message, 'bad'));
