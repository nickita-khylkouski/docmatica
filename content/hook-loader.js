/**
 * DocMatica fallback MAIN-world loader.
 * Runs in ISOLATED world at document_start. If the native manifest `world: "MAIN"`
 * content script did not execute (e.g., browser ignores `world: "MAIN"` in manifest),
 * injects `content/canvas-hook.js` into the page via a <script> tag before Google Docs renders.
 */
(function () {
  'use strict';
  if (window.__DOCMATICA_LOADER_RAN__) return;
  window.__DOCMATICA_LOADER_RAN__ = true;

  function isHookReady() {
    try {
      return Boolean(document.documentElement && document.documentElement.getAttribute('data-docmatica-hook') === '3.6.10');
    } catch (_) {
      return false;
    }
  }

  function injectViaScriptTag() {
    if (isHookReady()) return;
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.getURL) return;
      const url = chrome.runtime.getURL('content/canvas-hook.js');
      const parent = document.head || document.documentElement;
      if (!parent) return;
      const s = document.createElement('script');
      s.src = url;
      s.async = false;
      s.dataset.docmaticaInjected = '1';
      s.onload = () => s.remove();
      s.onerror = () => {
        try {
          document.documentElement && document.documentElement.setAttribute('data-docmatica-loader-err', 'script-error');
        } catch (_) {}
        s.remove();
      };
      parent.appendChild(s);
    } catch (err) {
      try {
        document.documentElement &&
          document.documentElement.setAttribute('data-docmatica-loader-err', String(err && err.message ? err.message : err));
      } catch (_) {}
    }
  }

  if (document.documentElement) {
    injectViaScriptTag();
  } else {
    document.addEventListener('DOMContentLoaded', injectViaScriptTag, { once: true });
  }
})();
