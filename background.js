/**
 * DocMatica background service worker — injects the MAIN-world canvas hook on demand
 * for tabs that were already open before installing/reloading, or browsers where
 * manifest-declared MAIN-world content scripts didn't run.
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'DOCMATICA_INJECT_MAIN_HOOK') return;
  const tabId = sender && sender.tab && sender.tab.id;
  if (!tabId) {
    sendResponse({ ok: false, reason: 'no-tab-id' });
    return;
  }
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    sendResponse({ ok: false, reason: 'no-scripting-api' });
    return;
  }
  chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['content/canvas-hook.js']
    })
    .then(() => sendResponse({ ok: true }))
    .catch((err) => sendResponse({ ok: false, reason: String(err && err.message ? err.message : err) }));
  return true;
});
