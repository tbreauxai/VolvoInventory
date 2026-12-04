document.documentElement.dataset.volvoExtension = '1';
window.postMessage({ type: 'VOLVO_EXTENSION_READY' }, '*');

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data) return;
  if (event.data.type === 'VOLVO_PULL_ALL') {
    chrome.runtime.sendMessage({ type: 'pull-all-stores' }, (res) => {
      window.postMessage({ type: 'VOLVO_PULL_DONE', result: res || null }, '*');
    });
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.pullAllState) {
    window.postMessage({ type: 'VOLVO_PULL_STATE', state: changes.pullAllState.newValue }, '*');
  }
});
