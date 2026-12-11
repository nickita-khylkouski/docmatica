/**
 * DocMatica v2.0 — Clean Litematica-Style Schematic Overlay for Google Docs
 *
 * Designed from first principles for effortless human editing:
 *  - Calm, zero-clutter Live Edit directly on your real Google Doc:
 *      • Red strikethrough = delete/replace (coalesced per phrase, zero fragmented boxes)
 *      • Sleek cyan `+` tick = pure insertions only (zero blue needles stabbing red boxes!)
 *      • Passive hover preview over any red/cyan edit without blocking clicks or selection
 *  - Delete any red phrase (or click a cyan `+`) -> pixel-baseline-locked translucent cyan
 *    schematic ghost snaps right to your blinking cursor, shrinks char-by-char as you type,
 *    never chops words mid-letter, never blanks out the page below, and celebrates completion
 *    with a crisp green `✓` pulse!
 *  - `Alt+N` / `↓ Next` jumps smoothly to the next unfinished edit and pulses it.
 *  - `Alt+V` toggles 🎯 Live Edit | ✨ Updated View (clean opaque preview) | 👁 Real.
 *
 * Strictly read-only on Google Docs — never mutates your document.
 */
(function () {
  'use strict';

  if (window.__DOCMATICA_OVERLAY_MOUNTED__) return;
  window.__DOCMATICA_OVERLAY_MOUNTED__ = true;

  const Engine = window.DocMaticaEngine;
  const Defaults = window.DocMaticaDefaults;
  if (!Engine) return;

  function getDocId() {
    const m = /\/document\/d\/([a-zA-Z0-9_-]+)/.exec(location.pathname);
    return m ? m[1] : 'unknown-doc';
  }

  const DOC_ID = getDocId();
  const STORAGE_KEY_BP = `docmatica_bp_${DOC_ID}`;

  const Storage = {
    async get(key) {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          return await new Promise(r => chrome.storage.local.get([key], res => r(res[key])));
        }
      } catch (_) {}
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : undefined;
      } catch (_) { return undefined; }
    },
    async set(key, val) {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          return await new Promise(r => chrome.storage.local.set({ [key]: val }, r));
        }
      } catch (_) {}
      try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
    }
  };

  const state = {
    viewMode: 'live',       // 'live' | 'updated' | 'real'
    showAllTags: false,
    targetText: '',
    modelText: '',
    pages: [],
    hookAlive: false,
    didAutoRepaint: false,
    hookInjectTried: false,
    lastHookErr: '',
    lastHookStats: null,
    fullBlueprint: null,
    liveParaOverrides: new Map(),
    hoverTargets: [],       // passive hover hitboxes in active-layer coords [{ key, left, top, right, bottom, kind, anchored, paraIdx, span }]
    visibleEdits: [],       // ordered visible edit spots for Next Edit compass
    lastGhost: null,        // { paraIdx, rawLen } for completion ✓ pulse
    lastMouse: { x: -9999, y: -9999 },
    isMouseDown: false,
    activeHoverKey: null,
    activeHoverKind: null,
    hoverLeaveTimer: null,
    lastKeystrokeTs: 0,
    cursorCollapseByPointer: false,
    animKey: null,
    animProgress: 0,
    animTarget: 0,
    animStartTs: 0,
    animStartVal: 0,
    animDurationMs: 145,
    animRaf: null,
    activeLayout: null,
    animCanvasEl: null,
    animBindings: []
  };

  function sendToMain(type) {
    try {
      document.dispatchEvent(new CustomEvent('docmatica:cmd', {
        detail: JSON.stringify({ __docmatica: true, type })
      }));
    } catch (_) {}
    try {
      window.postMessage({ __docmatica: true, type }, '*');
    } catch (_) {}
  }
  function requestCanvasSnapshot() {
    sendToMain('DOCMATICA_REQUEST_SNAPSHOT');
  }
  function requestForceRepaint() {
    sendToMain('DOCMATICA_FORCE_REPAINT');
  }

  let injectInFlight = false;
  async function ensureMainHookInjected(force = false) {
    if (state.hookAlive) return true;
    requestCanvasSnapshot();
    if (state.hookAlive) return true;
    if (injectInFlight) return false;
    if (state.hookInjectTried && !force) return false;
    state.hookInjectTried = true;
    injectInFlight = true;
    const errs = [];

    try {
      // Method A: Ask background service worker to executeScript({ world: 'MAIN' }) (bypasses CSP & Trusted Types)
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        const res = await new Promise((resolve) => {
          try {
            chrome.runtime.sendMessage({ type: 'DOCMATICA_INJECT_MAIN_HOOK' }, (r) => {
              if (chrome.runtime.lastError) {
                resolve({ ok: false, reason: chrome.runtime.lastError.message });
              } else {
                resolve(r || { ok: false, reason: 'empty-bg-response' });
              }
            });
          } catch (e) {
            resolve({ ok: false, reason: String(e && e.message ? e.message : e) });
          }
        });
        if (!res.ok && res.reason) errs.push(`bg:${res.reason}`);
        requestCanvasSnapshot();
      }

      // Method B: Fallback <script src="chrome-extension://.../content/canvas-hook.js"> for browsers without scripting/world:MAIN
      if (!state.hookAlive && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
        await new Promise((resolve) => {
          try {
            const s = document.createElement('script');
            s.src = chrome.runtime.getURL('content/canvas-hook.js');
            s.async = false;
            let done = false;
            const finish = (errMsg) => {
              if (done) return;
              done = true;
              if (errMsg) errs.push(`tag:${errMsg}`);
              s.remove();
              resolve();
            };
            s.onload = () => finish('');
            s.onerror = () => finish('script-blocked');
            setTimeout(() => finish('script-timeout'), 1500);
            (document.head || document.documentElement).appendChild(s);
          } catch (e) {
            errs.push(`tag:${e && e.message ? e.message : e}`);
            resolve();
          }
        });
        requestCanvasSnapshot();
      }
    } finally {
      injectInFlight = false;
    }

    if (state.hookAlive) {
      state.lastHookErr = '';
      if (!getLiveFlatLines().flatLines.length) {
        state.didAutoRepaint = true;
        requestForceRepaint();
      }
      return true;
    }

    const domAttr = document.documentElement?.getAttribute('data-docmatica-hook') || 'none';
    const loaderErr = document.documentElement?.getAttribute('data-docmatica-loader-err') || '';
    if (loaderErr) errs.push(`loader:${loaderErr}`);
    state.lastHookErr = `dom=${domAttr}${errs.length ? ' ' + errs.join(', ') : ''}`;
    console.warn('[DocMatica] Main-world hook did not respond:', state.lastHookErr);
    return false;
  }

  const host = document.createElement('div');
  host.id = 'docmatica-shadow-host';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  const CSS = `
    :host {
      all: initial;
      --dm-paper: #ffffff;
      --dm-paper-subtle: #f5f5f3;
      --dm-ink: #000000;
      --dm-graphite: #575754;
      --dm-muted: #8a8a86;
      --dm-rule: #d6d6d2;
      --dm-rule-light: #e7e7e4;
      --dm-proof-red: #b91c1c;
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
    }
    * { box-sizing: border-box; }

    #dm-stage {
      position: fixed;
      overflow: hidden;
      pointer-events: none;
      z-index: 2;
    }
    #dm-live-layer {
      position: fixed;
      inset: 0;
      pointer-events: none;
    }
    #dm-fx-layer {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 26;
    }

    /* Editorial red-pencil strikethrough directly over words to delete */
    .dm-del-box {
      position: fixed;
      background: rgba(220, 38, 38, 0.13);
      border-radius: 2px;
      pointer-events: none;
      z-index: 2;
      transition: background 110ms ease;
    }
    .dm-del-box::after {
      content: '';
      position: absolute;
      left: 0;
      right: 0;
      top: 52%;
      height: 1.75px;
      background: rgba(220, 38, 38, 0.85);
    }
    .dm-del-box.dm-hovered {
      background: rgba(220, 38, 38, 0.22);
    }

    /* Distinct replace styling: red strikethrough + crisp blue right-edge replacement pip (›) */
    .dm-del-box.dm-rep-box {
      background: rgba(220, 38, 38, 0.11);
      border-bottom: 1.5px dotted rgba(37, 99, 235, 0.45);
    }
    .dm-del-box.dm-rep-box.dm-hovered {
      background: rgba(220, 38, 38, 0.17);
      border-bottom-color: rgba(37, 99, 235, 0.85);
    }
    .dm-del-box.dm-rep-end::before {
      content: '›';
      position: absolute;
      top: -9px;
      right: -5px;
      width: 12px;
      height: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
      font-size: 10px;
      font-weight: 700;
      line-height: 1;
      color: #ffffff;
      background: #2563eb;
      border-radius: 2px;
      box-shadow: 0 1px 2px rgba(37, 99, 235, 0.25);
      transition: opacity 100ms ease;
    }
    .dm-del-box.dm-rep-end.dm-expanded::before {
      opacity: 0;
    }

    /* Subtle pure-delete confirmation pill shown only on hover over a pure delete */
    .dm-del-hover-pill {
      position: fixed;
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
      font-size: 9.5px;
      font-weight: 600;
      line-height: 1.15;
      color: #ffffff;
      background: #b91c1c;
      border-radius: 3px;
      padding: 1.5px 5.5px;
      white-space: nowrap;
      pointer-events: none;
      z-index: 8;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16);
    }

    /* Blueprint insertion tick (pure insertions & suffix additions) */
    .dm-ins-tick {
      position: fixed;
      width: 1.5px;
      background: #2563eb;
      pointer-events: none;
      z-index: 3;
      transition: background 110ms ease;
    }
    .dm-ins-tick::before {
      content: '+';
      position: absolute;
      top: -10px;
      left: -5.25px;
      width: 12px;
      height: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 9.5px;
      font-weight: 700;
      line-height: 1;
      color: #ffffff;
      background: #2563eb;
      border-radius: 2px;
      box-shadow: 0 1px 2px rgba(37, 99, 235, 0.25);
    }
    .dm-ins-tick.dm-hovered {
      background: #1d4ed8;
    }
    .dm-ins-tick.dm-hovered::before {
      background: #1d4ed8;
      transform: scale(1.08);
    }

    /* Seamless in-canvas reflow compositor canvas (sits over kixCanvas, below edit marks) */
    .dm-expand-canvas {
      position: fixed;
      pointer-events: none;
      z-index: 1;
    }

    /* Optional paper tags above edits when Tags is ON */
    .dm-interline {
      position: fixed;
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
      font-size: 10px;
      font-weight: 500;
      line-height: 1.2;
      color: var(--dm-ink);
      background: var(--dm-paper);
      border: 1px solid var(--dm-rule);
      border-radius: 3px;
      padding: 1px 5px;
      white-space: nowrap;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      pointer-events: none;
      z-index: 4;
    }

    /* === INLINE GRAPHITE TRACING-PAPER GHOST TEXT AT CURSOR === */
    .dm-ghost-line {
      position: fixed;
      background: #ffffff;
      color: rgba(0, 0, 0, 0.32);
      white-space: pre;
      pointer-events: none;
      z-index: 22;
      overflow: hidden;
      padding-top: 0;
    }
    .dm-ghost-line.dm-ghost-cont {
      background: rgba(255, 255, 255, 0.97);
      border-left: 1.5px solid #000000;
      padding-left: 5px;
    }
    .dm-ghost-line .dm-g-next {
      color: rgba(0, 0, 0, 0.58);
      text-decoration: underline;
      text-decoration-style: dotted;
      text-decoration-color: rgba(0, 0, 0, 0.42);
      text-underline-offset: 2px;
    }

    /* Quiet ink completion confirmation */
    @keyframes dmPopUp {
      0%   { opacity: 0; transform: translateY(3px); }
      20%  { opacity: 1; transform: translateY(-3px); }
      75%  { opacity: 1; transform: translateY(-7px); }
      100% { opacity: 0; transform: translateY(-12px); }
    }
    .dm-done-pop {
      position: fixed;
      background: #000000;
      color: #ffffff;
      font-size: 10px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 3px;
      pointer-events: none;
      animation: dmPopUp 620ms ease-out forwards;
    }

    /* Hairline focus frame when jumping via Next (Alt+N) */
    @keyframes dmFocusPulse {
      0%   { opacity: 0.95; transform: scale(0.98); }
      65%  { opacity: 0.85; transform: scale(1.01); }
      100% { opacity: 0; transform: scale(1.03); }
    }
    .dm-focus-ring {
      position: fixed;
      border: 1.5px solid #000000;
      background: rgba(0, 0, 0, 0.04);
      border-radius: 3px;
      pointer-events: none;
      animation: dmFocusPulse 850ms ease-out forwards;
    }

    /* Quiet monochrome left-margin paragraph badges */
    .dm-p-badge {
      position: fixed;
      font-size: 9.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      padding: 1.5px 5.5px;
      border-radius: 3px;
      white-space: nowrap;
      pointer-events: auto;
      cursor: pointer;
      user-select: none;
      z-index: 6;
      transition: border-color 120ms ease, color 120ms ease;
    }
    .dm-p-badge.ok { color: #000000; background: var(--dm-paper-subtle); border: 1px solid var(--dm-rule-light); }
    .dm-p-badge.wip { color: var(--dm-graphite); background: var(--dm-paper); border: 1px solid var(--dm-rule); }
    .dm-p-badge.wip:hover { border-color: #000000; color: #000000; }
    .dm-p-badge.del { color: var(--dm-proof-red); background: #ffffff; border: 1px solid rgba(185, 28, 28, 0.35); }

    /* === MODE 2: CLEAN PAPER PREVIEW === */
    #dm-updated-sheet {
      position: absolute;
      width: 816px;
      min-height: 1056px;
      padding: 64px 96px 96px;
      background: #ffffff;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.12);
      pointer-events: none;
      font-family: Arial, -apple-system, BlinkMacSystemFont, sans-serif;
      font-size: 15px;
      line-height: 1.95;
      color: #000000;
      display: none;
    }
    #dm-updated-sheet.visible { display: block; }
    .dm-u-banner {
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
      font-size: 11px;
      font-weight: 500;
      color: var(--dm-graphite);
      background: var(--dm-paper-subtle);
      border: 1px solid var(--dm-rule-light);
      border-radius: 4px;
      padding: 7px 12px;
      margin-bottom: 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
    }
    .dm-u-banner strong { color: #000000; font-weight: 600; }
    .dm-u-para { position: relative; margin-bottom: 14px; }
    .dm-u-para.kind-body { text-indent: 48px; }
    .dm-u-para.kind-meta { text-align: center; }
    .dm-u-para.kind-source { font-size: 13.5px; line-height: 1.55; margin-bottom: 7px; padding-left: 24px; text-indent: -24px; }
    .dm-u-tag {
      position: absolute; left: -76px; top: 5px; text-indent: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
      font-size: 9.5px; font-weight: 600; font-variant-numeric: tabular-nums;
      padding: 1.5px 5.5px; border-radius: 3px;
      pointer-events: auto; cursor: pointer;
    }
    .dm-u-tag.ok { color: #000000; background: var(--dm-paper-subtle); border: 1px solid var(--dm-rule-light); }
    .dm-u-tag.wip { color: var(--dm-graphite); background: #ffffff; border: 1px solid var(--dm-rule); }
    .dm-u-tag.wip:hover { border-color: #000000; color: #000000; }
    .dm-u-tag.move { color: #000000; background: #ffffff; border: 1px dashed #000000; }
    .dm-w-matched { color: #000000; }
    .dm-w-ghost {
      color: rgba(0, 0, 0, 0.46);
      background: #f2f2ef;
      border-bottom: 1px solid rgba(0, 0, 0, 0.28);
      border-radius: 2px;
      padding: 0 2px;
    }

    /* === MONOCHROME PAPER DRAFTING BAR === */
    #dm-bar {
      position: fixed;
      top: 10px;
      left: 50%;
      transform: translateX(-50%);
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 8px;
      background: var(--dm-paper);
      color: var(--dm-ink);
      border: 1px solid var(--dm-rule);
      border-radius: 6px;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 8px 24px rgba(0, 0, 0, 0.07);
      pointer-events: auto;
      z-index: 30;
      user-select: none;
    }
    .dm-mark {
      width: 16px;
      height: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      color: #000000;
    }
    .dm-div {
      width: 1px;
      height: 14px;
      background: var(--dm-rule-light);
      flex-shrink: 0;
    }
    .dm-seg {
      display: flex;
      background: var(--dm-paper-subtle);
      border: 1px solid var(--dm-rule-light);
      border-radius: 4px;
      padding: 2px;
      gap: 2px;
    }
    .dm-seg button {
      border: none;
      background: transparent;
      color: var(--dm-graphite);
      font-size: 11.5px;
      font-weight: 500;
      padding: 3px 9px;
      border-radius: 3px;
      cursor: pointer;
      white-space: nowrap;
      transition: background 120ms ease, color 120ms ease;
    }
    .dm-seg button.on {
      background: #000000;
      color: #ffffff;
    }
    .dm-seg button:hover:not(.on) {
      color: #000000;
    }

    .dm-meter {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 0 3px;
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .dm-meter-track {
      width: 44px;
      height: 3px;
      background: var(--dm-rule-light);
      border-radius: 2px;
      overflow: hidden;
    }
    .dm-meter-fill {
      height: 100%;
      background: #000000;
      transition: width 180ms ease;
    }
    .dm-pct {
      color: var(--dm-ink);
      white-space: nowrap;
    }

    .dm-pill-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--dm-graphite);
      font-size: 11.5px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      padding: 3.5px 7px;
      border-radius: 4px;
      cursor: pointer;
      white-space: nowrap;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
    }
    .dm-pill-btn:hover {
      background: var(--dm-paper-subtle);
      border-color: var(--dm-rule-light);
      color: #000000;
    }
    .dm-pill-btn.active {
      background: #000000;
      border-color: #000000;
      color: #ffffff;
    }
    .dm-pill-btn.next-btn {
      border-color: var(--dm-rule);
      color: #000000;
      background: var(--dm-paper);
    }
    .dm-pill-btn.next-btn:hover {
      border-color: #000000;
      background: var(--dm-paper-subtle);
    }
    .dm-pill-btn.move-btn {
      border: 1px dashed var(--dm-graphite);
      color: #000000;
    }

    #dm-moves-pop {
      position: fixed;
      top: 50px;
      left: 50%;
      transform: translateX(-50%);
      width: 440px;
      max-width: 92vw;
      background: var(--dm-paper);
      color: var(--dm-ink);
      border: 1px solid var(--dm-rule);
      border-radius: 6px;
      padding: 14px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.12);
      pointer-events: auto;
      z-index: 36;
      display: none;
    }
    #dm-moves-pop.open { display: block; }
    .dm-move-card {
      background: var(--dm-paper-subtle);
      border: 1px solid var(--dm-rule-light);
      border-radius: 4px;
      padding: 9px 10px;
      margin-top: 8px;
      font-size: 12px;
    }

    /* Paper Blueprint Modal */
    .dm-modal-bg {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.28);
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: auto;
      z-index: 50;
      backdrop-filter: blur(2px);
    }
    .dm-modal {
      width: 560px;
      max-width: 92vw;
      background: #ffffff;
      border: 1px solid var(--dm-rule);
      border-radius: 6px;
      padding: 20px;
      color: #000000;
      box-shadow: 0 16px 44px rgba(0, 0, 0, 0.14);
    }
    .dm-modal h2 {
      font-size: 15px;
      font-weight: 600;
      color: #000000;
      margin: 0 0 4px 0;
      letter-spacing: -0.01em;
    }
    .dm-modal p {
      font-size: 12.5px;
      color: var(--dm-graphite);
      margin: 0 0 12px 0;
      line-height: 1.45;
    }
    .dm-modal textarea {
      width: 100%;
      height: 240px;
      background: var(--dm-paper-subtle);
      color: #000000;
      border: 1px solid var(--dm-rule);
      border-radius: 4px;
      padding: 10px 12px;
      font-family: inherit;
      font-size: 12.5px;
      line-height: 1.5;
      margin-bottom: 12px;
      resize: vertical;
      outline: none;
    }
    .dm-modal textarea:focus {
      background: #ffffff;
      border-color: #000000;
    }
    .dm-modal-btns {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .dm-btn {
      padding: 6px 12px;
      border-radius: 4px;
      border: 1px solid var(--dm-rule);
      background: #ffffff;
      color: #000000;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .dm-btn:hover { background: var(--dm-paper-subtle); border-color: #000000; }
    .dm-btn.primary { background: #000000; color: #ffffff; border-color: #000000; }
    .dm-btn.primary:hover { background: #262626; }

    #dm-toast {
      position: fixed;
      top: 52px;
      left: 50%;
      transform: translateX(-50%);
      background: #000000;
      color: #ffffff;
      padding: 5px 12px;
      border-radius: 4px;
      font-size: 11.5px;
      font-weight: 500;
      opacity: 0;
      transition: opacity 150ms ease;
      pointer-events: none;
      z-index: 60;
    }
    #dm-toast.show { opacity: 1; }
  `;

  shadow.innerHTML = `
    <style>${CSS}</style>
    <div id="dm-stage">
      <div id="dm-live-layer"></div>
      <div id="dm-updated-sheet"></div>
    </div>
    <div id="dm-fx-layer"></div>
    <div id="dm-hover-root"></div>
    <div id="dm-bar">
      <div class="dm-mark" title="DocMatica">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="1" y="1" width="12" height="12" rx="1.5" stroke="currentColor" stroke-width="1.25"/>
          <line x1="1" y1="5.5" x2="13" y2="5.5" stroke="currentColor" stroke-width="1"/>
          <line x1="5.5" y1="5.5" x2="5.5" y2="13" stroke="currentColor" stroke-width="1"/>
        </svg>
      </div>
      <div class="dm-seg" id="dm-view-seg">
        <button data-v="live" class="on" title="Live schematic overlay (Alt+V)">Edit</button>
        <button data-v="updated" title="Clean paper preview of target draft (Alt+V)">Preview</button>
        <button data-v="real" title="Hide overlay (Alt+V)">Off</button>
      </div>
      <div class="dm-div"></div>
      <div class="dm-meter">
        <div class="dm-meter-track"><div class="dm-meter-fill" id="dm-fill" style="width:0%"></div></div>
        <span class="dm-pct" id="dm-pct">0%</span>
      </div>
      <div class="dm-div"></div>
      <button class="dm-pill-btn next-btn" id="dm-next-btn" title="Jump to next edit (Alt+N)">Next</button>
      <button class="dm-pill-btn" id="dm-hints-btn" title="Show inline tags above edits">Tags</button>
      <button class="dm-pill-btn move-btn" id="dm-moves-btn" style="display:none">Moves</button>
      <button class="dm-pill-btn" id="dm-bp-btn">Blueprint</button>
    </div>
    <div id="dm-moves-pop"></div>
    <div id="dm-modal-root"></div>
    <div id="dm-toast"></div>
  `;

  const $stage = shadow.getElementById('dm-stage');
  const $liveLayer = shadow.getElementById('dm-live-layer');
  const $fxLayer = shadow.getElementById('dm-fx-layer');
  const $hoverRoot = shadow.getElementById('dm-hover-root');
  const $updatedSheet = shadow.getElementById('dm-updated-sheet');
  const $fill = shadow.getElementById('dm-fill');
  const $pct = shadow.getElementById('dm-pct');
  const $nextBtn = shadow.getElementById('dm-next-btn');
  const $hintsBtn = shadow.getElementById('dm-hints-btn');
  const $movesBtn = shadow.getElementById('dm-moves-btn');
  const $movesPop = shadow.getElementById('dm-moves-pop');
  const $modalRoot = shadow.getElementById('dm-modal-root');
  const $toast = shadow.getElementById('dm-toast');
  const measureCanvas = document.createElement('canvas');
  measureCanvas.dataset.docmaticaInternal = '1';
  const measureCtx = measureCanvas.getContext('2d');

  // Scroll-anchored Shadow DOM host mounted directly inside `.kix-appview-editor` so overlays
  // scroll on the browser's GPU compositor thread at 120Hz with 0px lag!
  const SCROLL_CSS = CSS
    .replace(/#dm-live-layer\s*\{[\s\S]*?\}/, '#dm-scroll-live { position: absolute; top: 0; left: 0; width: 0; height: 0; overflow: visible; pointer-events: none; }')
    .replace(/#dm-fx-layer\s*\{[\s\S]*?\}/, '#dm-scroll-fx { position: absolute; top: 0; left: 0; width: 0; height: 0; overflow: visible; pointer-events: none; z-index: 26; }')
    .replace(/(\.dm-(?:del-box|del-hover-pill|ins-tick|interline|ghost-line|expand-canvas|done-pop|focus-ring|p-badge)\s*\{[^}]*?)position:\s*fixed;/g, '$1position: absolute;');

  let scrollHost = null;
  let scrollShadow = null;
  let $scrollLive = null;
  let $scrollFx = null;
  let $scrollUpdatedSheet = null;
  let scrollAnchorEd = null;
  let editorResizeObserver = null;
  let lastRenderedLayoutSig = '';

  function ensureScrollAnchor() {
    const ed = document.querySelector('.kix-appview-editor');
    if (!ed) return null;

    if (scrollHost && scrollHost.isConnected && scrollAnchorEd === ed) {
      const op = scrollHost.offsetParent;
      if (op === ed || (op && ed.contains(op))) {
        return { ed, host: scrollHost, liveLayer: $scrollLive, fxLayer: $scrollFx, updatedSheet: $scrollUpdatedSheet };
      }
    }

    const candidates = [];
    if (getComputedStyle(ed).position !== 'static') candidates.push(ed);
    const container = ed.querySelector('.kix-appview-editor-container');
    if (container && getComputedStyle(container).position !== 'static' && !candidates.includes(container)) {
      candidates.push(container);
    }
    if (ed.firstElementChild && getComputedStyle(ed.firstElementChild).position !== 'static' && !candidates.includes(ed.firstElementChild)) {
      candidates.push(ed.firstElementChild);
    }
    if (!candidates.length) return null;

    if (!scrollHost) {
      scrollHost = document.createElement('div');
      scrollHost.id = 'docmatica-scroll-host';
      scrollHost.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:200;';
      scrollShadow = scrollHost.attachShadow({ mode: 'open' });
      scrollShadow.innerHTML = `
        <style>${SCROLL_CSS}</style>
        <div id="dm-scroll-live"></div>
        <div id="dm-updated-sheet"></div>
        <div id="dm-scroll-fx"></div>
      `;
      $scrollLive = scrollShadow.getElementById('dm-scroll-live');
      $scrollUpdatedSheet = scrollShadow.getElementById('dm-updated-sheet');
      $scrollFx = scrollShadow.getElementById('dm-scroll-fx');
    }

    for (const parent of candidates) {
      parent.appendChild(scrollHost);
      const op = scrollHost.offsetParent;
      if (op === ed || (op && ed.contains(op))) {
        scrollAnchorEd = ed;
        $liveLayer.innerHTML = '';
        $updatedSheet.classList.remove('visible');
        if (typeof ResizeObserver !== 'undefined') {
          if (editorResizeObserver) editorResizeObserver.disconnect();
          editorResizeObserver = new ResizeObserver(() => {
            lastRenderedLayoutSig = '';
            scheduleRender();
          });
          editorResizeObserver.observe(ed);
          if (container) editorResizeObserver.observe(container);
        }
        return { ed, host: scrollHost, liveLayer: $scrollLive, fxLayer: $scrollFx, updatedSheet: $scrollUpdatedSheet };
      }
    }

    if (scrollHost.parentElement) scrollHost.remove();
    scrollAnchorEd = null;
    return null;
  }

  function stopExpansionAnim() {
    if (state.animRaf) {
      cancelAnimationFrame(state.animRaf);
      state.animRaf = null;
    }
  }

  function clearLiveLayers() {
    stopExpansionAnim();
    state.activeLayout = null;
    state.animCanvasEl = null;
    state.animBindings = [];
    state.animKey = null;
    state.animProgress = 0;
    state.animTarget = 0;
    $liveLayer.innerHTML = '';
    if ($scrollLive) $scrollLive.innerHTML = '';
    lastRenderedLayoutSig = '';
  }

  function hideUpdatedSheets() {
    $updatedSheet.classList.remove('visible');
    if ($scrollUpdatedSheet) $scrollUpdatedSheet.classList.remove('visible');
  }

  function getMountedCanvasSignature(anchor) {
    if (!anchor || !anchor.host.isConnected) return '';
    const hRect = anchor.host.getBoundingClientRect();
    const parts = [];
    document.querySelectorAll('canvas.kix-canvas-tile-content').forEach(c => {
      const r = c.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return;
      const uid = c.dataset.docmaticaUid || '';
      parts.push(`${uid}:${Math.round((r.top - hRect.top) / 2)}:${Math.round((r.left - hRect.left) / 2)}:${Math.round(r.width)}`);
    });
    return parts.join('|');
  }

  function showToast(msg, durationMs = 1600) {
    $toast.textContent = msg;
    $toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => $toast.classList.remove('show'), durationMs);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function spawnDonePulse(x, y, anchored = false) {
    const anchor = anchored ? ensureScrollAnchor() : null;
    const layer = anchor ? anchor.fxLayer : $fxLayer;
    const el = document.createElement('div');
    el.className = 'dm-done-pop';
    el.textContent = '✓';
    el.style.left = `${anchor ? x - 12 : Math.max(12, x - 12)}px`;
    el.style.top = `${anchor ? y - 22 : Math.max(52, y - 22)}px`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 660);
  }

  function spawnFocusRing(left, top, width, height, anchored = false) {
    const anchor = anchored ? ensureScrollAnchor() : null;
    const layer = anchor ? anchor.fxLayer : $fxLayer;
    const el = document.createElement('div');
    el.className = 'dm-focus-ring';
    el.style.left = `${left - 5}px`;
    el.style.top = `${top - 4}px`;
    el.style.width = `${Math.max(18, width + 10)}px`;
    el.style.height = `${Math.max(18, height + 8)}px`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 950);
  }

  function hasActiveTextSelection() {
    const overlays = document.querySelectorAll('.kix-selection-overlay');
    for (const el of overlays) {
      const r = el.getBoundingClientRect();
      if (r.width > 2 && r.height > 2) return true;
    }
    return false;
  }

  function extractModelChunkFallback() {
    try {
      const scripts = document.querySelectorAll('script');
      const chunks = [];
      for (const sc of scripts) {
        const txt = sc.textContent || '';
        const m = /\bDOCS_modelChunk\s*=\s*\{/.exec(txt);
        if (!m) continue;
        const startBrace = txt.indexOf('{', m.index);
        let endIdx = txt.lastIndexOf('}');
        while (endIdx > startBrace) {
          try {
            const parsed = JSON.parse(txt.slice(startBrace, endIdx + 1));
            if (parsed && Array.isArray(parsed.parts)) {
              for (const part of parsed.parts) {
                for (const cmd of part.commands || []) {
                  if (cmd && cmd.ty === 'is' && typeof cmd.s === 'string' && typeof cmd.ibi === 'number') {
                    chunks.push({ ibi: cmd.ibi, s: cmd.s });
                  }
                }
              }
            }
            break;
          } catch (_) {
            endIdx = txt.lastIndexOf('}', endIdx - 1);
          }
        }
      }
      if (!chunks.length) return '';
      chunks.sort((a, b) => a.ibi - b.ibi);
      let full = '', lastEnd = 1;
      for (const ch of chunks) {
        if (ch.ibi >= lastEnd) { full += ch.s; lastEnd = ch.ibi + ch.s.length; }
      }
      return full;
    } catch (_) { return ''; }
  }

  function syncStageRect() {
    const editor = document.querySelector('.kix-appview-editor');
    const edRect = editor
      ? editor.getBoundingClientRect()
      : { top: 56, left: 0, width: window.innerWidth, height: window.innerHeight - 56, bottom: window.innerHeight };
    $stage.style.top = `${edRect.top}px`;
    $stage.style.left = `${edRect.left}px`;
    $stage.style.width = `${edRect.width}px`;
    $stage.style.height = `${edRect.height}px`;

    const anchor = ensureScrollAnchor();
    const sheet = anchor ? anchor.updatedSheet : $updatedSheet;
    const firstCanvas = document.querySelector('canvas.kix-canvas-tile-content');
    if (anchor) {
      const hRect = anchor.host.getBoundingClientRect();
      if (firstCanvas) {
        const cRect = firstCanvas.getBoundingClientRect();
        sheet.style.left = `${cRect.left - hRect.left}px`;
        sheet.style.width = `${cRect.width}px`;
        sheet.style.top = '14px';
      } else {
        sheet.style.left = `${Math.max(16, (edRect.width - 816) / 2)}px`;
        sheet.style.top = '14px';
      }
    } else if (firstCanvas && editor) {
      const cRect = firstCanvas.getBoundingClientRect();
      sheet.style.left = `${cRect.left - edRect.left}px`;
      sheet.style.width = `${cRect.width}px`;
      sheet.style.top = `${14 - editor.scrollTop}px`;
    } else if (editor) {
      sheet.style.left = `${Math.max(16, (edRect.width - 816) / 2)}px`;
      sheet.style.top = `${14 - editor.scrollTop}px`;
    }
    return edRect;
  }

  function getLiveFlatLines() {
    const domCanvases = new Map();
    document.querySelectorAll('canvas.kix-canvas-tile-content').forEach(c => {
      if (c.dataset.docmaticaUid) domCanvases.set(c.dataset.docmaticaUid, c);
    });

    const validPages = [];
    for (const p of state.pages) {
      const canvasEl = domCanvases.get(p.uid);
      if (!canvasEl) continue;
      const rect = canvasEl.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) continue;
      validPages.push({ page: p, canvasEl, rect });
    }
    validPages.sort((a, b) => a.rect.top - b.rect.top);

    const flatLines = [];
    for (const vp of validPages) {
      for (const line of vp.page.lines) {
        flatLines.push({
          page: vp.page,
          canvasEl: vp.canvasEl,
          rect: vp.rect,
          line,
          screenTop: vp.rect.top + line.y,
          screenBottom: vp.rect.top + line.y + line.h,
          screenLeft: vp.rect.left + line.x,
          screenRight: vp.rect.left + line.x + line.w
        });
      }
    }
    return { flatLines, validPages };
  }

  function formatPreviewSnippet(words, maxWords = 18) {
    if (!words || !words.length) return '';
    if (words.length <= maxWords) return words.join(' ');
    return words.slice(0, maxWords).join(' ') + '…';
  }

  function parseCssFontSize(fontStr) {
    if (!fontStr) return 15;
    const m = /(\d+(?:\.\d+)?)px/i.exec(fontStr);
    return m ? parseFloat(m[1]) : 15;
  }

  function getParagraphBaseFont(canvasPara, fallbackLine) {
    const weights = new Map();
    for (const w of canvasPara.words || []) {
      const f = w.font || w.fl?.line?.font;
      if (!f) continue;
      const isItalic = /\b(?:italic|oblique)\b/i.test(f);
      const sc = Math.max(1, (w.text || '').length) * (isItalic ? 0.5 : 1.0);
      weights.set(f, (weights.get(f) || 0) + sc);
    }
    let best = fallbackLine?.line?.font || '15px Arial';
    let bestSc = -1;
    for (const [f, sc] of weights.entries()) {
      if (sc > bestSc) {
        bestSc = sc;
        best = f;
      }
    }
    return best;
  }

  function makeSpanKey(ap, sp) {
    const pid = ap.targetPara ? `t${ap.targetPara.idx}` : `d${ap.canvasPara.idx}`;
    return `${pid}:${sp.type}:${sp.wordStart}:${sp.wordEnd}:${sp.slot}`;
  }

  function easeOutCubic(t) {
    const c = Math.max(0, Math.min(1, t));
    return c >= 0.999 ? 1 : 1 - Math.pow(1 - c, 3);
  }

  /**
   * Compute exact page-local reflow geometry for expanding `exp.expandedText` inline right in
   * Google Docs' `<canvas>` while pushing every following word (and lower paragraphs) aside!
   */
  function computeExpansionLayout(exp) {
    if (!exp || !exp.ap || !exp.insertLine || !exp.canvasEl || !exp.pageRect) return null;
    const { ap, insertLine, page, canvasEl, pageRect } = exp;
    const pageW = pageRect.width;
    const pageH = pageRect.height;
    if (pageW < 40 || pageH < 40) return null;

    const samePageLines = ap.canvasPara.lines.filter(fl => fl.page.uid === page.uid);
    if (!samePageLines.length) return null;

    const baseFont = getParagraphBaseFont(ap.canvasPara, insertLine);
    const fontSize = parseCssFontSize(baseFont) || insertLine.line.fontSize || 15;
    measureCtx.font = baseFont;
    const spaceW = Math.max(3, measureCtx.measureText(' ').width || fontSize * 0.28);

    // Derive exact paragraph line pitch from its own lines when >= 2 lines exist
    let linePitch = page.linePitch || Math.round(fontSize * 1.85);
    if (samePageLines.length >= 2) {
      const gaps = [];
      for (let i = 1; i < samePageLines.length; i++) {
        const g = samePageLines[i].line.baseY - samePageLines[i - 1].line.baseY;
        if (g >= fontSize * 1.05 && g <= fontSize * 3.0) gaps.push(g);
      }
      if (gaps.length) {
        gaps.sort((a, b) => a - b);
        linePitch = gaps[Math.floor(gaps.length / 2)];
      }
    }

    const ascent = Math.ceil(fontSize * 0.86);
    const descent = Math.ceil(fontSize * 0.30);

    // Flush-left margin for wrapped continuation lines
    let bodyLeftX = ap.canvasPara.bodyLeftX || 96;
    if (samePageLines.length >= 2) {
      const laterXs = samePageLines.slice(1).map(fl => fl.line.x).filter(x => x > 12 && x < pageW * 0.45);
      if (laterXs.length) bodyLeftX = Math.min(...laterXs);
    }
    const maxRightX = Math.min(
      pageW - 22,
      Math.max(pageW - Math.max(72, bodyLeftX), ...samePageLines.map(fl => fl.line.x + fl.line.w))
    );

    const rawText = String(exp.expandedText || '');
    const hasExplicitLeadingSpace = rawText.startsWith(' ');
    const tokens = rawText.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;

    let curBaseY = exp.isTrailingEmptyLine && typeof exp.trailingCaretBaseY === 'number'
      ? exp.trailingCaretBaseY
      : insertLine.line.baseY;
    const eraseStartX = Math.max(0, exp.insertStartX);
    const replaceExtraGap = exp.kind === 'replace' ? 3 : 0;
    let curX = exp.insertStartX + ((exp.noLeadingSpace && !hasExplicitLeadingSpace) ? 0 : spaceW + replaceExtraGap);

    const MAX_EXPAND_LINES = exp.source === 'hover' ? 8 : 6;
    const expandedSegs = [];
    let segText = '';
    let segX = curX;
    let segBaseY = curBaseY;
    let segW = 0;

    function flushSeg() {
      if (!segText) return;
      expandedSegs.push({
        text: segText,
        x: segX,
        baseY: segBaseY,
        w: segW
      });
      segText = '';
      segW = 0;
    }

    for (let ti = 0; ti < tokens.length; ti++) {
      const tok = tokens[ti];
      const tokW = measureCtx.measureText(tok).width;
      const needSpace = segText.length > 0;
      const nextW = segW + (needSpace ? spaceW : 0) + tokW;

      if (segX + nextW > maxRightX && (segText.length > 0 || segX > bodyLeftX + 4)) {
        if (expandedSegs.length >= MAX_EXPAND_LINES - 1 && segText.length > 0) {
          const ell = ' …';
          const ellW = measureCtx.measureText(ell).width;
          segText += ell;
          segW += ellW;
          curX = segX + segW;
          break;
        }
        flushSeg();
        curBaseY += linePitch;
        curX = bodyLeftX;
        segX = curX;
        segBaseY = curBaseY;
        segText = tok;
        segW = tokW;
        curX = segX + segW;
      } else {
        if (segText.length === 0) {
          segX = curX;
          segBaseY = curBaseY;
        }
        segText = needSpace ? `${segText} ${tok}` : tok;
        segW = measureCtx.measureText(segText).width;
        curX = segX + segW;
      }
    }
    flushSeg();

    // Collect real words AFTER `anchorWordIdx` on the same page to reflow right after expandedSegs!
    const words = ap.canvasPara.words;
    const tailItems = [];
    if (exp.splitRightSlice) {
      tailItems.push(exp.splitRightSlice);
    }
    for (let wi = exp.anchorWordIdx + 1; wi < words.length; wi++) {
      const w = words[wi];
      if (w.fl.page.uid !== page.uid) break;
      tailItems.push({
        word: w,
        wordIdx: wi,
        text: w.text,
        srcX: w.x,
        srcY: w.y,
        srcBaseY: w.baseY || w.fl.line.baseY,
        srcW: w.w,
        srcH: w.h,
        fl: w.fl
      });
    }

    if (tailItems.length > 0) {
      const firstTailTxt = tailItems[0].text || '';
      if (!/^[,.;:!?)\]]/.test(firstTailTxt)) {
        curX += spaceW;
      }
    }

    const reflowedTail = [];
    const reflowedWordMap = new Map();
    for (let ti = 0; ti < tailItems.length; ti++) {
      const tw = tailItems[ti];
      const twW = Math.max(1, tw.srcW);
      if (curX + twW > maxRightX + 2 && curX > bodyLeftX + 4) {
        curBaseY += linePitch;
        curX = bodyLeftX;
      }
      const placed = {
        ...tw,
        dstX: curX,
        dstBaseY: curBaseY
      };
      reflowedTail.push(placed);
      if (tw.word) {
        reflowedWordMap.set(tw.word, placed);
      }
      curX += twW + spaceW;
    }

    // Coalesce adjacent reflowed tail words that stay contiguous on the same source & destination line
    // into single horizontal blit strips (preserves native kerning + continuous yellow comment highlights!).
    const blitRuns = [];
    for (const item of reflowedTail) {
      const prev = blitRuns[blitRuns.length - 1];
      const canMerge =
        prev &&
        prev.fl === item.fl &&
        Math.abs(prev.dstBaseY - item.dstBaseY) < 0.5 &&
        item.srcX >= prev.srcEndX - 1 &&
        Math.abs((item.dstX - prev.dstX) - (item.srcX - prev.srcX)) <= 4.0;
      if (canMerge) {
        prev.srcEndX = Math.max(prev.srcEndX, item.srcX + item.srcW);
        prev.srcW = prev.srcEndX - prev.srcX;
      } else {
        blitRuns.push({
          fl: item.fl,
          srcX: item.srcX,
          srcEndX: item.srcX + item.srcW,
          srcW: item.srcW,
          srcBaseY: item.srcBaseY,
          dstX: item.dstX,
          dstBaseY: item.dstBaseY
        });
      }
    }

    const origParaLastBaseY = samePageLines[samePageLines.length - 1].line.baseY;
    const newParaLastBaseY = Math.max(origParaLastBaseY, curBaseY);
    const deltaY = Math.max(0, newParaLastBaseY - origParaLastBaseY);

    let pageLastContentBottom = Math.ceil(origParaLastBaseY + descent + 6);
    if (page.lines && page.lines.length) {
      for (const pl of page.lines) {
        const b = Math.ceil((pl.baseY || (pl.y + pl.h)) + descent + 4);
        if (b > pageLastContentBottom) pageLastContentBottom = b;
      }
    }

    const editLineTop = Math.max(0, Math.floor(insertLine.line.baseY - ascent - 4));
    const editLineBottom = Math.ceil(insertLine.line.baseY + descent + 4);
    const paraOrigBottom = Math.ceil(origParaLastBaseY + descent + 5);

    return {
      key: exp.key,
      source: exp.source,
      kind: exp.kind,
      pageUid: page.uid,
      paraIdx: ap.targetPara ? ap.targetPara.idx : -1,
      canvasParaIdx: ap.canvasPara.idx,
      canvasEl,
      pageRect,
      baseFont,
      fontSize,
      linePitch,
      ascent,
      descent,
      bodyLeftX,
      maxRightX,
      eraseStartX,
      editLineTop,
      editLineBottom,
      origParaLastBaseY,
      paraOrigBottom,
      pageLastContentBottom,
      deltaY,
      expandedSegs,
      blitRuns,
      reflowedWordMap,
      highlightFirstWord: Boolean(exp.highlightFirstWord),
      isTrailingEmptyLine: Boolean(exp.isTrailingEmptyLine)
    };
  }

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  /**
   * Paint the seamless Retina in-canvas reflow expansion onto `canvasOut` at animation `progress` [0..1].
   */
  function paintCanvasExpansion(canvasOut, layout, progress, toX, toY) {
    if (!canvasOut || !layout || !layout.canvasEl || !layout.canvasEl.isConnected) return;
    const kixCanvas = layout.canvasEl;
    if (!kixCanvas.width || !kixCanvas.height) return;

    const ease = easeOutCubic(progress);
    const curDeltaY = layout.deltaY * ease;
    const pageW = layout.pageRect.width;
    const pageH = layout.pageRect.height;
    // Stay strictly inside the page's natural paper boundary when bottom margin absorbs `curDeltaY`;
    // only extend downward past `pageH` if actual lower page lines overflow the page edge!
    const neededBottom = (layout.pageLastContentBottom || pageH) + curDeltaY + 12;
    const extraH = neededBottom > pageH ? Math.min(240, Math.ceil(neededBottom - pageH)) : 0;
    const totalH = pageH + extraH;
    const dpr = Math.min(3, window.devicePixelRatio || 1);

    const targetW = Math.max(1, Math.round(pageW * dpr));
    const targetH = Math.max(1, Math.round(totalH * dpr));
    if (canvasOut.width !== targetW || canvasOut.height !== targetH) {
      canvasOut.width = targetW;
      canvasOut.height = targetH;
    }
    canvasOut.style.left = `${toX(layout.pageRect.left)}px`;
    canvasOut.style.top = `${toY(layout.pageRect.top)}px`;
    canvasOut.style.width = `${pageW}px`;
    canvasOut.style.height = `${totalH}px`;

    const ctx = canvasOut.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, pageW, totalH);
    if (ease <= 0.002) return;

    const srcScaleX = kixCanvas.width / pageW;
    const srcScaleY = kixCanvas.height / pageH;

    // 1. Paint clean opaque paper ONLY over the modified portion of the edit line & paragraph below
    ctx.fillStyle = '#ffffff';
    if (!layout.isTrailingEmptyLine) {
      const clearX = Math.max(0, layout.eraseStartX - 1);
      ctx.fillRect(clearX, layout.editLineTop, Math.max(0, pageW - clearX), Math.max(0, layout.editLineBottom - layout.editLineTop));
    }

    const belowEditTop = layout.isTrailingEmptyLine ? layout.paraOrigBottom : layout.editLineBottom;
    const expandedParaBot = layout.paraOrigBottom + curDeltaY;
    if (expandedParaBot > belowEditTop) {
      const marginL = Math.max(0, layout.bodyLeftX - 24);
      const marginR = Math.min(pageW, layout.maxRightX + 24);
      ctx.fillRect(
        curDeltaY > 0.5 ? 0 : marginL,
        belowEditTop,
        curDeltaY > 0.5 ? pageW : Math.max(0, marginR - marginL),
        expandedParaBot - belowEditTop
      );
    }

    // 2. Shift the entire page bitmap BELOW this paragraph down smoothly by `curDeltaY`
    if (curDeltaY > 0.5 && layout.paraOrigBottom < pageH) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, layout.paraOrigBottom, pageW, totalH - layout.paraOrigBottom);
      const restH = pageH - layout.paraOrigBottom;
      const drawH = Math.min(restH, totalH - expandedParaBot);
      if (drawH > 1) {
        try {
          ctx.drawImage(
            kixCanvas,
            0,
            layout.paraOrigBottom * srcScaleY,
            kixCanvas.width,
            drawH * srcScaleY,
            0,
            expandedParaBot,
            pageW,
            drawH
          );
        } catch (_) {}
      }
      // Subtle paper fold rule if extended past page bottom
      if (extraH > 2) {
        const grad = ctx.createLinearGradient(0, totalH - 12, 0, totalH);
        grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
        grad.addColorStop(1, 'rgba(0, 0, 0, 0.06)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, totalH - 12, pageW, 12);
      }
    }

    // 3. Blit every reflowed tail word run directly from `kixCanvas` (100% native italics/bold/highlights!)
    const padX = 1;
    const padTop = layout.ascent + 3;
    const padBot = layout.descent + 3;
    for (const run of layout.blitRuns) {
      const sameLine = Math.abs(run.dstBaseY - run.srcBaseY) < 1;
      const dx = sameLine ? run.srcX + (run.dstX - run.srcX) * ease : run.dstX;
      const dBaseY = sameLine ? run.srcBaseY : run.srcBaseY + (run.dstBaseY - run.srcBaseY) * ease;
      const alpha = sameLine ? 1 : Math.min(1, ease * 1.35);

      const sx = Math.max(0, run.srcX - padX);
      const sy = Math.max(0, run.srcBaseY - padTop);
      const sw = Math.min(pageW - sx, run.srcW + padX * 2);
      const sh = Math.min(pageH - sy, padTop + padBot);
      if (sw <= 0.5 || sh <= 0.5) continue;
      try {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.drawImage(
          kixCanvas,
          sx * srcScaleX,
          sy * srcScaleY,
          sw * srcScaleX,
          sh * srcScaleY,
          dx - padX,
          dBaseY - padTop,
          sw,
          sh
        );
        ctx.restore();
      } catch (_) {}
    }

    // 4. Draw the expanded blueprint text natively in the document's exact font & baseline
    const isTypingGhost = layout.source === 'cursor';
    ctx.save();
    ctx.globalAlpha = Math.min(1, ease * 1.15);
    ctx.font = layout.baseFont;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    layout.expandedSegs.forEach((seg, si) => {
      const px = seg.x - 2;
      const py = seg.baseY - layout.ascent - 1;
      const pw = seg.w + 4;
      const ph = layout.ascent + layout.descent + 2;

      // Subtle paper highlight behind the expanded inline text
      drawRoundedRectPath(ctx, px, py, pw, ph, 2.5);
      ctx.fillStyle = isTypingGhost ? 'rgba(15, 23, 42, 0.035)' : 'rgba(37, 99, 235, 0.085)';
      ctx.fill();

      if (!isTypingGhost) {
        // Editorial blue bottom rule + delicate left accent on first segment
        ctx.fillStyle = 'rgba(37, 99, 235, 0.34)';
        ctx.fillRect(px + 1, seg.baseY + Math.max(2, layout.descent * 0.45), Math.max(0, pw - 2), 1.25);
        if (si === 0) {
          ctx.fillStyle = 'rgba(37, 99, 235, 0.62)';
          ctx.fillRect(px, py + 1, 1.5, Math.max(0, ph - 2));
        }
        ctx.fillStyle = 'rgba(29, 78, 216, 0.92)';
        ctx.fillText(seg.text, seg.x, seg.baseY);
      } else if (si === 0 && layout.highlightFirstWord) {
        const m = /^(\s*\S+)([\s\S]*)$/.exec(seg.text);
        if (m) {
          const w1 = m[1];
          const rest = m[2];
          const w1Width = ctx.measureText(w1).width;
          ctx.fillStyle = 'rgba(0, 0, 0, 0.64)';
          ctx.fillText(w1, seg.x, seg.baseY);
          // Crisp dotted underline under the next word to type
          ctx.save();
          ctx.strokeStyle = 'rgba(0, 0, 0, 0.40)';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          const uy = seg.baseY + Math.max(2, layout.descent * 0.45);
          ctx.moveTo(seg.x, uy);
          ctx.lineTo(seg.x + w1Width, uy);
          ctx.stroke();
          ctx.restore();
          if (rest) {
            ctx.fillStyle = 'rgba(0, 0, 0, 0.34)';
            ctx.fillText(rest, seg.x + w1Width, seg.baseY);
          }
        } else {
          ctx.fillStyle = 'rgba(0, 0, 0, 0.38)';
          ctx.fillText(seg.text, seg.x, seg.baseY);
        }
      } else {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.34)';
        ctx.fillText(seg.text, seg.x, seg.baseY);
      }
    });
    ctx.restore();
  }

  function applyOverlayBindings(bindings, progress) {
    if (!bindings || !bindings.length) return;
    const ease = easeOutCubic(progress);
    for (const b of bindings) {
      if (!b.el || !b.el.isConnected) continue;
      if (b.mode === 'shift') {
        if (ease <= 0.001) {
          b.el.style.transform = '';
        } else {
          b.el.style.transform = `translate3d(${(b.dx * ease).toFixed(2)}px, ${(b.dy * ease).toFixed(2)}px, 0)`;
        }
      } else if (b.mode === 'fade-in') {
        b.el.style.opacity = String(Math.min(1, ease * 1.35));
        const rem = 1 - ease;
        b.el.style.transform = rem > 0.001
          ? `translate3d(${(b.dx * rem).toFixed(2)}px, ${(b.dy * rem).toFixed(2)}px, 0)`
          : '';
      } else if (b.mode === 'fade-out') {
        b.el.style.opacity = String(Math.max(0, 1 - ease * 1.45));
      }
    }
  }

  function startExpansionAnim(targetVal, durationMs, onDone) {
    stopExpansionAnim();
    if (!state.activeLayout || !state.animCanvasEl) {
      state.animProgress = targetVal;
      state.animTarget = targetVal;
      if (onDone) onDone();
      return;
    }
    state.animTarget = targetVal;
    state.animStartVal = state.animProgress;
    state.animStartTs = performance.now();
    state.animDurationMs = Math.max(1, durationMs);

    const anchor = ensureScrollAnchor();
    const hostRect = anchor ? anchor.host.getBoundingClientRect() : { left: 0, top: 0 };
    const toX = (vx) => vx - hostRect.left;
    const toY = (vy) => vy - hostRect.top;

    function tick(now) {
      if (!state.activeLayout || !state.animCanvasEl || !state.animCanvasEl.isConnected) {
        state.animRaf = null;
        return;
      }
      const raw = Math.min(1, (now - state.animStartTs) / state.animDurationMs);
      state.animProgress = state.animStartVal + (state.animTarget - state.animStartVal) * raw;
      paintCanvasExpansion(state.animCanvasEl, state.activeLayout, state.animProgress, toX, toY);
      applyOverlayBindings(state.animBindings, state.animProgress);
      if (raw < 1) {
        state.animRaf = requestAnimationFrame(tick);
      } else {
        state.animRaf = null;
        state.animProgress = state.animTarget;
        if (onDone) onDone();
      }
    }
    state.animRaf = requestAnimationFrame(tick);
  }

  function collapseHoverExpansionSmoothly() {
    state.activeHoverKey = null;
    state.activeHoverKind = null;
    if (state.activeLayout && state.activeLayout.source === 'hover' && state.animCanvasEl && state.animProgress > 0.01) {
      startExpansionAnim(0, 105, () => {
        state.animKey = null;
        state.activeLayout = null;
        state.animProgress = 0;
        renderLiveEdit();
      });
    } else {
      renderLiveEdit();
    }
  }

  function handleMouseHover() {
    $hoverRoot.innerHTML = '';
    if (state.viewMode !== 'live' || state.isMouseDown || hasActiveTextSelection()) return;
    if (!state.hoverTargets.length && !state.activeLayout) return;

    const anchor = ensureScrollAnchor();
    const hostRect = anchor ? anchor.host.getBoundingClientRect() : { left: 0, top: 0 };
    const mx = state.lastMouse.x - hostRect.left;
    const my = state.lastMouse.y - hostRect.top;

    // Match passive hover hitboxes in scroll-anchored space (with gentle padding on active target to prevent flicker)
    let hit = null;
    for (const ht of state.hoverTargets) {
      const pad = ht.key === state.activeHoverKey ? 6 : 2;
      const left = ht.anchored ? ht.left : ht.left - hostRect.left;
      const top = ht.anchored ? ht.top : ht.top - hostRect.top;
      const right = ht.anchored ? ht.right : ht.right - hostRect.left;
      const bottom = ht.anchored ? ht.bottom : ht.bottom - hostRect.top;
      if (mx >= left - pad && mx <= right + pad && my >= top - pad && my <= bottom + pad) {
        // Prefer expandable edits (insert/suffix/replace) over plain delete if overlapping
        if (!hit || (hit.kind === 'delete' && ht.kind !== 'delete')) {
          hit = ht;
        }
      }
    }

    if (hit) {
      if (state.hoverLeaveTimer) {
        clearTimeout(state.hoverLeaveTimer);
        state.hoverLeaveTimer = null;
      }
      if (hit.key !== state.activeHoverKey) {
        state.activeHoverKey = hit.key;
        state.activeHoverKind = hit.kind;
        state.cursorCollapseByPointer = false;
        renderLiveEdit();
      }
      return;
    }

    // Keep hover open comfortably if mouse glides onto the currently expanded blue preview text itself
    if (state.activeHoverKey && state.activeLayout && state.activeLayout.source === 'hover' && state.activeLayout.expandedSegs?.length) {
      const lay = state.activeLayout;
      const px = state.lastMouse.x - lay.pageRect.left;
      const py = state.lastMouse.y - lay.pageRect.top;
      const onExpandedText = lay.expandedSegs.some(seg =>
        px >= seg.x - 6 &&
        px <= seg.x + seg.w + 6 &&
        py >= seg.baseY - lay.ascent - 5 &&
        py <= seg.baseY + lay.descent + 5
      );
      if (onExpandedText) {
        if (state.hoverLeaveTimer) {
          clearTimeout(state.hoverLeaveTimer);
          state.hoverLeaveTimer = null;
        }
        return;
      }
    }

    // Mouse moved off any hover target
    if (state.activeHoverKey) {
      if (!state.hoverLeaveTimer) {
        state.hoverLeaveTimer = setTimeout(() => {
          state.hoverLeaveTimer = null;
          collapseHoverExpansionSmoothly();
        }, 90);
      }
      return;
    }

    // Pointer-safety for active cursor reflow: if user stops typing (>260ms) and actively moves mouse
    // into the shifted region below/after the cursor expansion to click there, collapse smoothly so
    // clicks always land on 100% real Google Docs pixels!
    if (
      state.activeLayout &&
      (state.activeLayout.source === 'cursor' || state.activeLayout.source === 'cursor-replace') &&
      !state.cursorCollapseByPointer &&
      Date.now() - state.lastKeystrokeTs > 260
    ) {
      const lay = state.activeLayout;
      const px = state.lastMouse.x - lay.pageRect.left;
      const py = state.lastMouse.y - lay.pageRect.top;
      const inPageX = px >= 0 && px <= lay.pageRect.width;
      const inDisplacedSameLine = py >= lay.editLineTop && py <= lay.editLineBottom && px > lay.eraseStartX + 18;
      const inDisplacedBelow = py > lay.editLineBottom && py <= lay.pageRect.height + lay.deltaY;
      if (inPageX && (inDisplacedSameLine || inDisplacedBelow)) {
        state.cursorCollapseByPointer = true;
        startExpansionAnim(0, 95, () => {
          state.animKey = null;
          state.activeLayout = null;
          state.animProgress = 0;
          renderLiveEdit();
        });
      }
    }
  }

  /**
   * Render Mode 1 (Clean, Zero-Clutter Live Edit + Real In-Canvas Reflow Expansion on Hover & Typing).
   */
  function renderLiveEdit() {
    try {
    state.hoverTargets = [];
    state.visibleEdits = [];
    state.animBindings = [];
    if (state.viewMode !== 'live' || !state.targetText) {
      clearLiveLayers();
      $hoverRoot.innerHTML = '';
      return;
    }

    const edRect = syncStageRect();
    const anchor = ensureScrollAnchor();
    const activeLiveLayer = anchor ? anchor.liveLayer : $liveLayer;
    const hostRect = anchor ? anchor.host.getBoundingClientRect() : { left: 0, top: 0 };
    const isAnchored = Boolean(anchor);
    const toX = (vx) => vx - hostRect.left;
    const toY = (vy) => vy - hostRect.top;

    const { flatLines, validPages } = getLiveFlatLines();
    if (!flatLines.length) {
      clearLiveLayers();
      const hasDomCanvas = document.querySelectorAll('canvas.kix-canvas-tile-content').length > 0;
      if (hasDomCanvas) {
        if (state.hookAlive) {
          $nextBtn.textContent = 'Sync';
          if (!state.didAutoRepaint) {
            state.didAutoRepaint = true;
            requestForceRepaint();
          }
        } else {
          $nextBtn.textContent = 'Connect';
          if (!state.hookInjectTried) {
            ensureMainHookInjected();
          } else {
            requestCanvasSnapshot();
          }
        }
      }
      return;
    }

    const frag = document.createDocumentFragment();

    const { alignedParas } = Engine.alignVisibleCanvasToBlueprint(flatLines, state.targetText);
    const firstPageRect = validPages[0]?.rect;
    const pageRight = firstPageRect ? firstPageRect.right - 12 : window.innerWidth - 14;

    for (const ap of alignedParas) {
      if (!ap.isDeleteBlock && ap.targetPara && !ap.canvasPara.isContinuationTop && !ap.canvasPara.isTruncatedBottom) {
        state.liveParaOverrides.set(ap.targetPara.idx, {
          canvasPara: ap.canvasPara,
          alignment: ap.alignment
        });
      }
    }
    updateLiveProgressMeter(alignedParas);

    // Precompute edit spans for every aligned paragraph once
    const paraSpansMap = new Map();
    for (const ap of alignedParas) {
      if (ap.canvasPara.isPageChrome) continue;
      paraSpansMap.set(ap, Engine.getEditSpans(ap.canvasPara, ap.alignment));
    }

    // 1. Compute active cursor ghost / touching-replace state
    const ghostPlan = computeCursorGhost(alignedParas, edRect);

    // Trigger subtle `✓` pulse when user finishes typing a ghost phrase!
    if (ghostPlan && ghostPlan.paraIdx !== undefined) {
      const curLen = ghostPlan.mode === 'inline' ? ghostPlan.rawLen : 0;
      if (
        state.lastGhost &&
        state.lastGhost.paraIdx === ghostPlan.paraIdx &&
        state.lastGhost.rawLen > 0 &&
        curLen === 0 &&
        ghostPlan.mode === 'complete'
      ) {
        spawnDonePulse(toX(ghostPlan.x), toY(ghostPlan.y), isAnchored);
      }
      state.lastGhost = { paraIdx: ghostPlan.paraIdx, rawLen: curLen };
    }

    // 2. Resolve the active in-canvas reflow expansion (hover takes priority, then live cursor typing / cursor-replace!)
    let expansionReq = null;
    if (!state.isMouseDown && !hasActiveTextSelection()) {
      if (state.activeHoverKey) {
        for (const ap of alignedParas) {
          const spans = paraSpansMap.get(ap);
          if (!spans) continue;
          for (const sp of spans) {
            const key = makeSpanKey(ap, sp);
            if (key !== state.activeHoverKey) continue;
            if (sp.type === 'replace' && sp.insertWords.length > 0) {
              const endW = ap.canvasPara.words[sp.wordEnd];
              if (endW) {
                expansionReq = {
                  key,
                  source: 'hover',
                  kind: 'replace',
                  ap,
                  page: endW.fl.page,
                  canvasEl: endW.fl.canvasEl,
                  pageRect: endW.fl.rect,
                  anchorWordIdx: sp.wordEnd,
                  insertLine: endW.fl,
                  insertStartX: endW.x + endW.w,
                  expandedText: sp.insertWords.join(' '),
                  noLeadingSpace: false,
                  highlightFirstWord: false
                };
              }
            } else if (sp.type === 'suffix' && sp.insertWords.length > 0) {
              const w = ap.canvasPara.words[sp.wordStart];
              if (w) {
                const suffixStr = sp.insertWords.length > 1
                  ? `${sp.insertWords[0]} ${sp.insertWords.slice(1).join(' ')}`
                  : sp.insertWords[0];
                expansionReq = {
                  key,
                  source: 'hover',
                  kind: 'suffix',
                  ap,
                  page: w.fl.page,
                  canvasEl: w.fl.canvasEl,
                  pageRect: w.fl.rect,
                  anchorWordIdx: sp.wordStart,
                  insertLine: w.fl,
                  insertStartX: w.x + w.w,
                  expandedText: suffixStr,
                  noLeadingSpace: true,
                  highlightFirstWord: false
                };
              }
            } else if (sp.type === 'insert' && sp.insertWords.length > 0) {
              const words = ap.canvasPara.words;
              if (sp.slot > 0 && words[sp.slot - 1]) {
                const prevW = words[sp.slot - 1];
                expansionReq = {
                  key,
                  source: 'hover',
                  kind: 'insert',
                  ap,
                  page: prevW.fl.page,
                  canvasEl: prevW.fl.canvasEl,
                  pageRect: prevW.fl.rect,
                  anchorWordIdx: sp.slot - 1,
                  insertLine: prevW.fl,
                  insertStartX: prevW.x + prevW.w,
                  expandedText: sp.insertWords.join(' '),
                  noLeadingSpace: false,
                  highlightFirstWord: false
                };
              } else if (words.length > 0) {
                const firstW = words[0];
                expansionReq = {
                  key,
                  source: 'hover',
                  kind: 'insert',
                  ap,
                  page: firstW.fl.page,
                  canvasEl: firstW.fl.canvasEl,
                  pageRect: firstW.fl.rect,
                  anchorWordIdx: -1,
                  insertLine: firstW.fl,
                  insertStartX: firstW.x,
                  expandedText: sp.insertWords.join(' '),
                  noLeadingSpace: true,
                  highlightFirstWord: false
                };
              }
            }
            break;
          }
          if (expansionReq) break;
        }
      }

      if (!expansionReq && !state.cursorCollapseByPointer && ghostPlan && (ghostPlan.mode === 'inline' || ghostPlan.mode === 'touching-replace')) {
        expansionReq = ghostPlan.expansionReq;
      }
    }

    const activeLayout = expansionReq ? computeExpansionLayout(expansionReq) : null;
    state.activeLayout = activeLayout;

    let expandCanvas = null;
    let shouldAnimateOpen = false;
    if (activeLayout) {
      expandCanvas = document.createElement('canvas');
      expandCanvas.className = 'dm-expand-canvas';
      expandCanvas.dataset.docmaticaInternal = '1';
      frag.appendChild(expandCanvas);
      state.animCanvasEl = expandCanvas;

      if (state.animKey !== activeLayout.key) {
        const wasSameSourceCursor =
          activeLayout.source === 'cursor' &&
          state.animKey &&
          state.animKey.startsWith(`cursor:${activeLayout.paraIdx}:`);
        state.animKey = activeLayout.key;
        if (wasSameSourceCursor) {
          // Typing continuously in the same paragraph -> 0ms lag!
          state.animProgress = 1;
          state.animTarget = 1;
        } else {
          state.animProgress = 0;
          state.animTarget = 1;
          shouldAnimateOpen = true;
        }
      } else if (state.animTarget === 0) {
        state.animTarget = 1;
        shouldAnimateOpen = true;
      }
    } else {
      stopExpansionAnim();
      state.animCanvasEl = null;
      state.animKey = null;
      state.animProgress = 0;
      state.animTarget = 0;
    }

    // Helper: compute vertical shift for elements belonging to paragraphs BELOW the expanded paragraph on the same page
    function getLowerParaShiftY(fl) {
      if (!activeLayout || activeLayout.deltaY <= 0.5) return 0;
      if (fl.page.uid !== activeLayout.pageUid) return 0;
      if (fl.line.baseY > activeLayout.origParaLastBaseY + 2) return activeLayout.deltaY;
      return 0;
    }

    const placedTags = [];
    function canPlaceTag(left, top, width) {
      return !placedTags.some(b =>
        Math.abs(b.top - top) < 14 && left < b.left + b.width + 6 && left + width + 6 > b.left
      );
    }

    let visibleEditCount = 0;

    // 3. Render edit marks (distinct delete vs replace vs insert/suffix) + bind smooth lockstep shifts!
    for (const ap of alignedParas) {
      const { canvasPara, targetPara, alignment, isDeleteBlock } = ap;
      if (canvasPara.isPageChrome) continue;
      const words = canvasPara.words;
      const { stats } = alignment;

      // Left-margin paragraph progress badge anchored to line 1 of its paragraph (only shown when edits remain!)
      const isDone = !isDeleteBlock && stats.wrong === 0 && stats.missing === 0;
      const badgeLine = isAnchored
        ? canvasPara.lines[0]
        : canvasPara.lines.find(fl => fl.screenBottom > edRect.top && fl.screenTop < edRect.bottom);
      if (badgeLine && !isDone) {
        const pctBlk = stats.totalTarget > 0 ? Math.round((stats.matched / stats.totalTarget) * 100) : 0;
        const badge = document.createElement('div');
        badge.className = `dm-p-badge ${isDeleteBlock ? 'del' : 'wip'}`;
        badge.textContent = isDeleteBlock ? '− Del' : `${pctBlk}%`;
        badge.title = targetPara ? `${targetPara.label} (${pctBlk}% matched) — click to copy updated paragraph` : 'Remove this block';
        const badgeMarginLeft = badgeLine.rect ? Math.max(8, badgeLine.rect.left + 12) : 14;
        badge.style.left = `${toX(badgeMarginLeft)}px`;
        badge.style.top = `${toY(badgeLine.screenTop)}px`;
        if (targetPara) {
          badge.addEventListener('click', () => {
            navigator.clipboard?.writeText(targetPara.text);
            showToast(`Copied updated ${targetPara.label} ✓`);
          });
        }
        const badgeShiftY = getLowerParaShiftY(badgeLine);
        if (badgeShiftY > 0.5) {
          state.animBindings.push({ el: badge, dx: 0, dy: badgeShiftY, mode: 'shift' });
        }
        frag.appendChild(badge);
      }

      // ONLY hide a prefix-matched word's red box when the blinking cursor is actively typing THAT exact word!
      const isActiveTypingWord = (idx) =>
        ghostPlan &&
        ghostPlan.activeTypingWord &&
        targetPara &&
        ghostPlan.activeTypingWord.paraIdx === targetPara.idx &&
        ghostPlan.activeTypingWord.wordIdx === idx;

      const isSkippedCursorWord = (idx) =>
        ghostPlan &&
        ghostPlan.skipWord &&
        targetPara &&
        ghostPlan.skipWord.paraIdx === targetPara.idx &&
        ghostPlan.skipWord.wordIdx === idx;

      const spans = paraSpansMap.get(ap) || [];
      for (const sp of spans) {
        const spanKey = makeSpanKey(ap, sp);
        const isHovered = state.activeHoverKey === spanKey;

        if (sp.type === 'replace' || sp.type === 'delete') {
          visibleEditCount++;
          const isReplace = sp.type === 'replace';

          // Collect visible words of this span (skipping only actively-typed / virtually-split cursor word)
          const spanWords = [];
          for (let wi = sp.wordStart; wi <= sp.wordEnd; wi++) {
            if (isActiveTypingWord(wi) || isSkippedCursorWord(wi)) continue;
            spanWords.push(words[wi]);
          }
          if (!spanWords.length) continue;

          // Check if any words of this span are inside the active paragraph's reflowed tail!
          const inReflowTail = activeLayout && spanWords.some(w => activeLayout.reflowedWordMap.has(w));

          // Group span words by original canvas line
          const origGroups = [];
          for (const w of spanWords) {
            const last = origGroups[origGroups.length - 1];
            if (last && last.fl === w.fl) last.words.push(w);
            else origGroups.push({ fl: w.fl, words: [w] });
          }

          let firstBoxForSpan = null;
          let lastBoxInfo = null;
          const lowerShiftY = getLowerParaShiftY(origGroups[0].fl);

          // If in reflow tail, check whether words wrapped to a different line in the expanded layout
          let wrappedInReflow = false;
          if (inReflowTail) {
            for (const w of spanWords) {
              const rf = activeLayout.reflowedWordMap.get(w);
              if (rf && Math.abs(rf.dstBaseY - rf.srcBaseY) >= 1) {
                wrappedInReflow = true;
                break;
              }
            }
          }

          origGroups.forEach((grp, gi) => {
            const startW = grp.words[0];
            const endW = grp.words[grp.words.length - 1];
            const rect = grp.fl.rect;
            const fz = grp.fl.line.fontSize || 15;
            const uniformH = Math.max(15, Math.round(fz * 1.18));
            const top = rect.top + grp.fl.line.baseY - Math.round(fz * 0.92);
            const bottom = top + uniformH;
            if (!isAnchored && (bottom <= edRect.top || top >= edRect.bottom)) return;

            const left = rect.left + startW.x - 1;
            const right = rect.left + endW.x + endW.w + 1;
            const wBox = Math.max(4, right - left);
            const hBox = Math.max(12, bottom - top);

            const localLeft = toX(left);
            const localTop = toY(top);
            const box = document.createElement('div');
            const isLastGrp = gi === origGroups.length - 1;
            const isExpandedReplace =
              isReplace &&
              activeLayout &&
              (activeLayout.key === spanKey ||
                (activeLayout.source === 'cursor-replace' &&
                  targetPara &&
                  activeLayout.paraIdx === targetPara.idx &&
                  activeLayout.key === `cursor-rep:${targetPara.idx}:${sp.wordEnd}`));
            box.className = `dm-del-box${isReplace ? ' dm-rep-box' : ''}${isReplace && isLastGrp ? ' dm-rep-end' : ''}${isHovered ? ' dm-hovered' : ''}${isExpandedReplace ? ' dm-expanded' : ''}`;
            box.style.left = `${localLeft}px`;
            box.style.top = `${localTop}px`;
            box.style.width = `${wBox}px`;
            box.style.height = `${hBox}px`;

            if (inReflowTail) {
              if (wrappedInReflow) {
                state.animBindings.push({ el: box, dx: 0, dy: 0, mode: 'fade-out' });
              } else {
                const rfStart = activeLayout.reflowedWordMap.get(startW);
                const dx = rfStart ? rfStart.dstX - rfStart.srcX : 0;
                if (Math.abs(dx) > 0.5) {
                  state.animBindings.push({ el: box, dx, dy: 0, mode: 'shift' });
                }
              }
            } else if (lowerShiftY > 0.5) {
              state.animBindings.push({ el: box, dx: 0, dy: lowerShiftY, mode: 'shift' });
            }
            frag.appendChild(box);

            if (!firstBoxForSpan) {
              firstBoxForSpan = { left, top, width: wBox, height: hBox };
              state.visibleEdits.push({ localLeft, localTop, width: wBox, height: hBox, kind: sp.type, anchored: isAnchored });
            }
            lastBoxInfo = { localLeft, localTop, width: wBox, height: hBox };

            // Register passive hover hitbox in active-layer coords (using shifted coords if in reflow tail)
            if (!inReflowTail) {
              state.hoverTargets.push({
                key: spanKey,
                left: localLeft,
                top: localTop - (isReplace && isLastGrp ? 8 : 0) + lowerShiftY,
                right: localLeft + wBox + (isReplace && isLastGrp ? 6 : 0),
                bottom: localTop + hBox + lowerShiftY,
                kind: sp.type,
                anchored: isAnchored
              });
            } else if (!wrappedInReflow) {
              const rfStart = activeLayout.reflowedWordMap.get(startW);
              const dx = rfStart ? rfStart.dstX - rfStart.srcX : 0;
              state.hoverTargets.push({
                key: spanKey,
                left: localLeft + dx,
                top: localTop - (isReplace && isLastGrp ? 8 : 0),
                right: localLeft + dx + wBox + (isReplace && isLastGrp ? 6 : 0),
                bottom: localTop + hBox,
                kind: sp.type,
                anchored: isAnchored
              });
            }

            if (state.showAllTags && sp.insertWords.length > 0 && gi === 0 && !isHovered) {
              const labelTxt = formatPreviewSnippet(sp.insertWords, 5);
              const estW = Math.min(240, labelTxt.length * 6.2 + 12);
              const hLeft = Math.max(edRect.left + 8, Math.min(pageRight - estW, left));
              const hTop = top - 15;
              if ((isAnchored || hTop > edRect.top + 2) && canPlaceTag(hLeft, hTop, estW)) {
                placedTags.push({ left: hLeft, top: hTop, width: estW });
                const tag = document.createElement('div');
                tag.className = 'dm-interline';
                tag.textContent = labelTxt;
                tag.style.left = `${toX(hLeft)}px`;
                tag.style.top = `${toY(hTop)}px`;
                if (lowerShiftY > 0.5) {
                  state.animBindings.push({ el: tag, dx: 0, dy: lowerShiftY, mode: 'shift' });
                }
                frag.appendChild(tag);
              }
            }
          });

          // If a reflowed tail span wrapped to new line(s), render its crisp reflowed boxes with fade-in!
          if (inReflowTail && wrappedInReflow) {
            const expGroups = [];
            for (const w of spanWords) {
              const rf = activeLayout.reflowedWordMap.get(w);
              if (!rf) continue;
              const last = expGroups[expGroups.length - 1];
              if (last && Math.abs(last.baseY - rf.dstBaseY) < 1) last.items.push(rf);
              else expGroups.push({ baseY: rf.dstBaseY, items: [rf] });
            }
            expGroups.forEach((eg, egi) => {
              const firstRf = eg.items[0];
              const lastRf = eg.items[eg.items.length - 1];
              const fz = activeLayout.fontSize;
              const uniformH = Math.max(15, Math.round(fz * 1.18));
              const screenTop = activeLayout.pageRect.top + eg.baseY - Math.round(fz * 0.92);
              const screenLeft = activeLayout.pageRect.left + firstRf.dstX - 1;
              const screenRight = activeLayout.pageRect.left + lastRf.dstX + lastRf.srcW + 1;
              const box = document.createElement('div');
              const isLastEg = egi === expGroups.length - 1;
              box.className = `dm-del-box${isReplace ? ' dm-rep-box' : ''}${isReplace && isLastEg ? ' dm-rep-end' : ''}`;
              box.style.left = `${toX(screenLeft)}px`;
              box.style.top = `${toY(screenTop)}px`;
              box.style.width = `${Math.max(4, screenRight - screenLeft)}px`;
              box.style.height = `${uniformH}px`;
              box.style.opacity = '0';
              state.animBindings.push({ el: box, dx: 0, dy: -4, mode: 'fade-in' });
              frag.appendChild(box);
              state.hoverTargets.push({
                key: spanKey,
                left: toX(screenLeft),
                top: toY(screenTop) - (isReplace && isLastEg ? 8 : 0),
                right: toX(screenRight) + (isReplace && isLastEg ? 6 : 0),
                bottom: toY(screenTop) + uniformH,
                kind: sp.type,
                anchored: isAnchored
              });
            });
          }

          // On hover over a PURE delete, show a tiny unobtrusive `Delete` confirmation micro-pill
          if (!isReplace && isHovered && lastBoxInfo) {
            const pill = document.createElement('div');
            pill.className = 'dm-del-hover-pill';
            pill.textContent = 'Delete';
            pill.style.left = `${Math.max(8, lastBoxInfo.localLeft + lastBoxInfo.width - 36)}px`;
            pill.style.top = `${lastBoxInfo.localTop - 16}px`;
            frag.appendChild(pill);
          }
        } else if (sp.type === 'insert' || sp.type === 'suffix') {
          visibleEditCount++;
          const slot = sp.slot;
          let cx = 0, cTop = 0, cH = 16;
          let anchorWord = null;
          let anchorFl = null;

          if (sp.type === 'suffix' && words[sp.wordStart]) {
            anchorWord = words[sp.wordStart];
            anchorFl = anchorWord.fl;
            cx = anchorFl.rect.left + anchorWord.x + anchorWord.w + 0.5;
            cTop = anchorFl.rect.top + anchorWord.y - 1;
            cH = anchorWord.h + 2;
          } else if (slot > 0 && words[slot - 1]) {
            anchorWord = words[slot - 1];
            anchorFl = anchorWord.fl;
            cx = anchorFl.rect.left + anchorWord.x + anchorWord.w + 1.5;
            cTop = anchorFl.rect.top + anchorWord.y - 1;
            cH = anchorWord.h + 2;
          } else if (words.length > 0) {
            anchorWord = words[0];
            anchorFl = anchorWord.fl;
            cx = anchorFl.rect.left + anchorWord.x - 3;
            cTop = anchorFl.rect.top + anchorWord.y - 1;
            cH = anchorWord.h + 2;
          } else continue;

          if (!isAnchored && (cTop + cH <= edRect.top || cTop >= edRect.bottom)) continue;
          // Hide `+` tick right under the active blinking caret when cursor ghost is already expanded there
          if (
            activeLayout &&
            activeLayout.source === 'cursor' &&
            ghostPlan?.caretPos &&
            Math.abs(cx - ghostPlan.caretPos.left) < 14 &&
            Math.abs(cTop - ghostPlan.caretPos.top) < 18
          ) continue;

          const localCx = toX(cx);
          const localCTop = toY(cTop);
          const tick = document.createElement('div');
          tick.className = `dm-ins-tick${isHovered ? ' dm-hovered' : ''}`;
          tick.style.left = `${localCx}px`;
          tick.style.top = `${localCTop}px`;
          tick.style.height = `${Math.max(13, cH)}px`;

          const rfTick = activeLayout && anchorWord ? activeLayout.reflowedWordMap.get(anchorWord) : null;
          const tickLowerShiftY = getLowerParaShiftY(anchorFl);
          if (rfTick) {
            const dx = rfTick.dstX - rfTick.srcX;
            const dy = rfTick.dstBaseY - rfTick.srcBaseY;
            state.animBindings.push({ el: tick, dx, dy, mode: 'shift' });
          } else if (tickLowerShiftY > 0.5) {
            state.animBindings.push({ el: tick, dx: 0, dy: tickLowerShiftY, mode: 'shift' });
          }
          frag.appendChild(tick);

          state.visibleEdits.push({ localLeft: localCx - 5, localTop: localCTop, width: 12, height: cH, kind: 'insert', anchored: isAnchored });
          const tickDx = rfTick ? rfTick.dstX - rfTick.srcX : 0;
          const tickDy = rfTick ? rfTick.dstBaseY - rfTick.srcBaseY : tickLowerShiftY;
          state.hoverTargets.push({
            key: spanKey,
            left: localCx + tickDx - 11,
            top: localCTop + tickDy - 12,
            right: localCx + tickDx + 11,
            bottom: localCTop + tickDy + cH + 4,
            kind: sp.type,
            anchored: isAnchored
          });

          if (state.showAllTags && !isHovered) {
            const labelTxt = formatPreviewSnippet(sp.insertWords, 5);
            const estW = Math.min(240, labelTxt.length * 6.2 + 12);
            const hLeft = Math.max(edRect.left + 8, Math.min(pageRight - estW, cx));
            const hTop = cTop - 16;
            if ((isAnchored || hTop > edRect.top + 2) && canPlaceTag(hLeft, hTop, estW)) {
              placedTags.push({ left: hLeft, top: hTop, width: estW });
              const tag = document.createElement('div');
              tag.className = 'dm-interline';
              tag.textContent = labelTxt;
              tag.style.left = `${toX(hLeft)}px`;
              tag.style.top = `${toY(hTop)}px`;
              if (tickLowerShiftY > 0.5) {
                state.animBindings.push({ el: tag, dx: 0, dy: tickLowerShiftY, mode: 'shift' });
              }
              frag.appendChild(tag);
            }
          }
        }
      }

      // Flag accidental double spaces between consecutive matched words on the same line
      for (let wi = 0; wi + 1 < words.length; wi++) {
        if (alignment.wordStates[wi] !== 'matched' || alignment.wordStates[wi + 1] !== 'matched') continue;
        const w1 = words[wi], w2 = words[wi + 1];
        if (w1.fl !== w2.fl) continue;
        const gap = w2.x - (w1.x + w1.w);
        const fz = w1.fl.line.fontSize || 15;
        if (gap >= fz * 0.56 && gap <= fz * 2.2) {
          const rect = w1.fl.rect;
          const left = rect.left + w1.x + w1.w + 1;
          const top = rect.top + w1.fl.line.baseY - Math.round(fz * 0.92);
          const h = Math.max(15, Math.round(fz * 1.18));
          const wBox = Math.max(4, gap - 2);
          if (isAnchored || (top + h > edRect.top && top < edRect.bottom)) {
            const box = document.createElement('div');
            box.className = 'dm-del-box';
            box.style.left = `${toX(left)}px`;
            box.style.top = `${toY(top)}px`;
            box.style.width = `${wBox}px`;
            box.style.height = `${h}px`;
            const rf1 = activeLayout ? activeLayout.reflowedWordMap.get(w1) : null;
            const dsLowerY = getLowerParaShiftY(w1.fl);
            if (rf1) {
              state.animBindings.push({ el: box, dx: rf1.dstX - rf1.srcX, dy: rf1.dstBaseY - rf1.srcBaseY, mode: 'shift' });
            } else if (dsLowerY > 0.5) {
              state.animBindings.push({ el: box, dx: 0, dy: dsLowerY, mode: 'shift' });
            }
            frag.appendChild(box);
          }
        }
      }
    }

    $nextBtn.textContent = visibleEditCount > 0 ? `Next (${visibleEditCount})` : 'Done';

    // Atomic swap — prevents single-frame blank flash when typing!
    activeLiveLayer.replaceChildren(frag);
    if (anchor) {
      $liveLayer.innerHTML = '';
      lastRenderedLayoutSig = getMountedCanvasSignature(anchor);
    } else if ($scrollLive) {
      $scrollLive.innerHTML = '';
    }

    // 4. Paint or smoothly animate the in-canvas reflow compositor!
    if (activeLayout && expandCanvas) {
      if (shouldAnimateOpen) {
        paintCanvasExpansion(expandCanvas, activeLayout, state.animProgress, toX, toY);
        applyOverlayBindings(state.animBindings, state.animProgress);
        startExpansionAnim(1, activeLayout.source === 'hover' ? 145 : 115);
      } else {
        paintCanvasExpansion(expandCanvas, activeLayout, state.animProgress, toX, toY);
        applyOverlayBindings(state.animBindings, state.animProgress);
      }
    }
    } catch (err) {
      console.error('[DocMatica] renderLiveEdit error:', err);
    }
  }

  function updateLiveProgressMeter(alignedParas) {
    if (state.fullBlueprint) {
      let matched = 0, total = 0;
      state.fullBlueprint.blocks.forEach((blk, idx) => {
        const ov = state.liveParaOverrides.get(idx);
        if (ov) {
          matched += ov.alignment.stats.matched;
          total += ov.alignment.stats.totalTarget;
        } else {
          matched += blk.stats.matched;
          total += blk.stats.totalTarget;
        }
      });
      const pct = total > 0 ? Math.round((matched / total) * 100) : 100;
      $fill.style.width = `${pct}%`;
      $pct.textContent = `${pct}%`;
    } else if (alignedParas) {
      let visMatched = 0, visTarget = 0;
      for (const ap of alignedParas) {
        visMatched += ap.alignment.stats.matched;
        visTarget += ap.alignment.stats.totalTarget;
      }
      if (visTarget > 0) {
        const vp = Math.round((visMatched / visTarget) * 100);
        $fill.style.width = `${vp}%`;
        $pct.textContent = `${vp}%`;
      }
    }
  }

  function computeCursorGhost(alignedParas, edRect) {
    // Stay completely out of the way while user is actively drag-selecting text!
    if (hasActiveTextSelection()) return null;

    const caretEl =
      document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') ||
      document.querySelector('.kix-cursor-caret');
    if (!caretEl) return null;

    const cursorWrapper = caretEl.closest('.kix-cursor');
    if (cursorWrapper) {
      const ws = getComputedStyle(cursorWrapper);
      if (ws.display === 'none' || ws.visibility === 'hidden') return null;
    }

    const cRect = caretEl.getBoundingClientRect();
    if (!cRect || cRect.height < 6 || cRect.top < edRect.top || cRect.top > edRect.bottom) return null;

    const cursorMidY = cRect.top + cRect.height / 2;
    let hitAp = null;
    let hitLine = null;
    let bestDy = Infinity;
    let isTrailingEmptyLine = false;

    for (const ap of alignedParas) {
      if (ap.isDeleteBlock || !ap.targetPara) continue;
      for (const fl of ap.canvasPara.lines) {
        const midY = (fl.screenTop + fl.screenBottom) / 2;
        const dy = Math.abs(midY - cursorMidY);
        if (dy < Math.max(12, fl.line.h * 0.85) && dy < bestDy) {
          bestDy = dy;
          hitAp = ap;
          hitLine = fl;
        }
      }
    }

    // Fallback: cursor on a brand-new empty line right below the last line of an unfinished paragraph
    if (!hitAp) {
      for (const ap of alignedParas) {
        if (ap.isDeleteBlock || !ap.targetPara || !ap.canvasPara.lines.length) continue;
        const lastFl = ap.canvasPara.lines[ap.canvasPara.lines.length - 1];
        const pitch = lastFl.page.linePitch || 32;
        const dy = cursorMidY - ((lastFl.screenTop + lastFl.screenBottom) / 2);
        if (dy > pitch * 0.55 && dy < pitch * 1.45 && ap.alignment.slotGhosts[ap.canvasPara.words.length]?.length > 0) {
          hitAp = ap;
          hitLine = lastFl;
          isTrailingEmptyLine = true;
          break;
        }
      }
    }
    if (!hitAp || !hitLine) return null;

    const words = hitAp.canvasPara.words;
    const localCursorX = cRect.left - hitLine.rect.left;
    let cursorSlot = isTrailingEmptyLine ? words.length : 0;
    let touchedWord = false;
    let splitWordIdx = -1;

    if (!isTrailingEmptyLine) {
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w.fl === hitLine) {
          const wLeft = w.x;
          const wRight = w.x + w.w;
          if (localCursorX >= wRight - 1.5) {
            cursorSlot = i + 1;
            touchedWord = (localCursorX - wRight) <= 3.0;
          } else if (localCursorX > wLeft + Math.min(3.5, w.w * 0.3) && localCursorX < wRight - 1.5) {
            // Cursor is inside a glued token (e.g. user typed "cos" directly against "In" -> "cos|In")!
            splitWordIdx = i;
            cursorSlot = i + 1;
            touchedWord = true;
            break;
          } else {
            break;
          }
        } else {
          const lineIdxOfW = hitAp.canvasPara.lines.indexOf(w.fl);
          const curLineIdx = hitAp.canvasPara.lines.indexOf(hitLine);
          if (lineIdxOfW < curLineIdx) cursorSlot = i + 1;
          else break;
        }
      }
    }

    // If cursor sits strictly INSIDE a word token (like "cos|In" or "observatories?|In" when user deleted
    // a phrase's trailing space and is typing right against the next word), virtually split that token at
    // the exact caret pixel X and re-align so prefix trimming works and "In" never leaks into the ghost!
    let evalPara = hitAp.canvasPara;
    let evalAlignment = hitAp.alignment;
    if (splitWordIdx >= 0 && hitAp.alignment.wordStates[splitWordIdx] === 'wrong') {
      const sw = words[splitWordIdx];
      const relX = localCursorX - sw.x;
      measureCtx.font = hitLine.line.font || '15px Arial';
      let bestK = 0, bestDiff = Infinity;
      for (let k = 1; k < sw.text.length; k++) {
        const pw = measureCtx.measureText(sw.text.slice(0, k)).width;
        const d = Math.abs(pw - relX);
        if (d < bestDiff) { bestDiff = d; bestK = k; }
      }
      const leftTxt = sw.text.slice(0, bestK);
      const rightTxt = sw.text.slice(bestK);
      if (leftTxt && rightTxt) {
        const makeVirtWord = (txt) => ({
          ...sw,
          text: txt,
          strict: Engine.normalizeQuotes(txt).trim(),
          loose: Engine.normalizeQuotes(txt).toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
        });
        const vWords = [
          ...words.slice(0, splitWordIdx),
          makeVirtWord(leftTxt),
          makeVirtWord(rightTxt),
          ...words.slice(splitWordIdx + 1)
        ];
        evalPara = { ...hitAp.canvasPara, words: vWords };
        evalAlignment = Engine.alignCanvasWordsToTarget(vWords, hitAp.targetPara.text, {
          isContinuationTop: hitAp.canvasPara.isContinuationTop,
          isTruncatedBottom: hitAp.canvasPara.isTruncatedBottom
        });
        cursorSlot = splitWordIdx + 1;
        touchedWord = true;
      }
    }

    const ghost = Engine.getCursorGhostFromAlignment(evalPara, evalAlignment, cursorSlot, touchedWord);
    // Only hide the glued word's red box while actively typing a non-empty ghost! If both sides match
    // and ONLY the space between them is missing (e.g. "essay,|I" or "historian?|In"), keep it red until Space is pressed!
    const skipWord =
      splitWordIdx >= 0 &&
      ghost &&
      ghost.ghostText &&
      !ghost.hasWrongImmediatelyAhead &&
      (evalAlignment.wordStates[splitWordIdx] === 'matched' || ghost.prefixTrim > 0)
        ? { paraIdx: hitAp.targetPara.idx, wordIdx: splitWordIdx }
        : null;
    const activeTypingWord =
      ghost &&
      ghost.activeTypingWordIdx >= 0 &&
      splitWordIdx < 0 &&
      !ghost.hasWrongImmediatelyAhead
        ? { paraIdx: hitAp.targetPara.idx, wordIdx: ghost.activeTypingWordIdx }
        : null;

    if (!ghost || !ghost.ghostText) {
      return { mode: 'complete', paraIdx: hitAp.targetPara.idx, rawLen: 0, x: cRect.left, y: cRect.top, skipWord: null, activeTypingWord: null };
    }

    const pageRect = hitLine.rect;

    // If cursor is sitting directly next to an undeleted `replace` phrase (e.g. "My examples for art| are"),
    // expand the replacement text cleanly right AFTER the red words so the red words stay unmoved for deletion
    // while you immediately see what replaces them!
    if (ghost.hasWrongImmediatelyAhead) {
      if (
        splitWordIdx < 0 &&
        ghost.replaceEndWordIdx >= 0 &&
        ghost.rawGhostWords &&
        ghost.rawGhostWords.length > 0 &&
        words[ghost.replaceEndWordIdx]
      ) {
        const endW = words[ghost.replaceEndWordIdx];
        return {
          mode: 'touching-replace',
          paraIdx: hitAp.targetPara.idx,
          rawLen: 0,
          caretPos: { left: cRect.left, top: cRect.top },
          skipWord: null,
          activeTypingWord: null,
          expansionReq: {
            key: `cursor-rep:${hitAp.targetPara.idx}:${ghost.replaceEndWordIdx}`,
            source: 'cursor-replace',
            kind: 'replace',
            ap: hitAp,
            page: endW.fl.page,
            canvasEl: endW.fl.canvasEl,
            pageRect: endW.fl.rect,
            anchorWordIdx: ghost.replaceEndWordIdx,
            insertLine: endW.fl,
            insertStartX: endW.x + endW.w,
            expandedText: ghost.rawGhostWords.join(' '),
            noLeadingSpace: false,
            highlightFirstWord: false
          }
        };
      }
      return null;
    }

    // Build real in-canvas reflow expansion descriptor anchored directly to the blinking caret!
    const caretLocalX = cRect.left - pageRect.left;
    const anchorWordIdx = splitWordIdx >= 0 ? splitWordIdx : Math.max(-1, cursorSlot - 1);
    let splitRightSlice = null;
    if (splitWordIdx >= 0 && words[splitWordIdx]) {
      const sw = words[splitWordIdx];
      const remW = (sw.x + sw.w) - caretLocalX;
      if (remW > 2) {
        splitRightSlice = {
          word: null,
          text: sw.text,
          srcX: caretLocalX,
          srcY: sw.y,
          srcBaseY: sw.baseY || sw.fl.line.baseY,
          srcW: remW,
          srcH: sw.h,
          fl: sw.fl
        };
      }
    }

    const trailingCaretBaseY = isTrailingEmptyLine
      ? (cRect.top - pageRect.top + cRect.height * 0.80)
      : undefined;

    return {
      mode: 'inline',
      paraIdx: hitAp.targetPara.idx,
      rawLen: ghost.ghostText.length,
      caretPos: { left: cRect.left, top: cRect.top },
      skipWord,
      activeTypingWord,
      expansionReq: {
        key: `cursor:${hitAp.targetPara.idx}:${anchorWordIdx}`,
        source: 'cursor',
        kind: 'cursor',
        ap: hitAp,
        page: hitLine.page,
        canvasEl: hitLine.canvasEl,
        pageRect,
        anchorWordIdx,
        insertLine: hitLine,
        insertStartX: caretLocalX + 1.5,
        expandedText: ghost.ghostText,
        noLeadingSpace: true,
        highlightFirstWord: true,
        isTrailingEmptyLine,
        trailingCaretBaseY,
        splitRightSlice
      }
    };
  }

  function jumpToNextEdit() {
    if (state.viewMode !== 'live') setViewMode('live');
    if (state.targetText && !getLiveFlatLines().flatLines.length) {
      if (state.hookAlive) {
        const calls = state.lastHookStats?.fillTextCalls ?? 0;
        const patched = state.lastHookStats?.patchedFillText;
        showToast(
          patched === false
            ? 'Canvas hook blocked by browser/extension (fillText read-only)'
            : calls === 0
              ? 'Syncing overlay… scroll page or type 1 char'
              : 'Syncing DocMatica overlay…',
          patched === false || calls === 0 ? 4500 : 1800
        );
        requestForceRepaint();
      } else {
        showToast('Connecting DocMatica hook…');
        ensureMainHookInjected(true).then((ok) => {
          if (!ok) {
            showToast(`Hook blocked (${state.lastHookErr || 'unknown'})`, 6000);
          }
        });
      }
      return;
    }
    const caretEl =
      document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') ||
      document.querySelector('.kix-cursor-caret');
    const cRect = caretEl ? caretEl.getBoundingClientRect() : null;
    const curY = cRect && cRect.height >= 6 ? cRect.top : 0;
    const curX = cRect && cRect.height >= 6 ? cRect.left : 0;

    if (state.visibleEdits.length > 0) {
      const anchor = ensureScrollAnchor();
      const hRect = anchor ? anchor.host.getBoundingClientRect() : { left: 0, top: 0 };
      const edits = state.visibleEdits.map(e => ({
        ...e,
        screenLeft: e.anchored ? hRect.left + e.localLeft : e.localLeft,
        screenTop: e.anchored ? hRect.top + e.localTop : e.localTop
      }));
      // Find first visible edit strictly after cursor (or wrap to first visible edit)
      let target = edits.find(e => e.screenTop > curY + 8 || (Math.abs(e.screenTop - curY) <= 8 && e.screenLeft > curX + 12));
      if (!target) target = edits[0];
      spawnFocusRing(target.localLeft, target.localTop, target.width, target.height, target.anchored);
      const ed = document.querySelector('.kix-appview-editor');
      if (ed) {
        const edRect = ed.getBoundingClientRect();
        if (target.screenTop < edRect.top + 80 || target.screenTop > edRect.bottom - 120) {
          ed.scrollBy({ top: target.screenTop - (edRect.top + edRect.height * 0.35), behavior: 'smooth' });
        }
      }
      showToast(target.kind === 'insert' ? 'Click at + and type!' : 'Select red text and delete!');
    } else {
      const ed = document.querySelector('.kix-appview-editor');
      if (ed) {
        ed.scrollBy({ top: 380, behavior: 'smooth' });
        showToast('Scrolling down for next edit…');
      }
    }
  }

  /**
   * Render Mode 2 (100% Opaque Clean Updated View).
   */
  function renderUpdatedView() {
    if (state.viewMode !== 'updated' || !state.fullBlueprint) {
      hideUpdatedSheets();
      return;
    }
    syncStageRect();
    const anchor = ensureScrollAnchor();
    const sheet = anchor ? anchor.updatedSheet : $updatedSheet;
    if (anchor) $updatedSheet.classList.remove('visible');
    else if ($scrollUpdatedSheet) $scrollUpdatedSheet.classList.remove('visible');
    const htmlParts = [
      `<div class="dm-u-banner"><span><strong>Preview</strong> — solid ink matches your document; shaded text shows remaining edits</span><span>Alt+V to edit</span></div>`
    ];
    state.fullBlueprint.blocks.forEach((blk, idx) => {
      const ov = state.liveParaOverrides.get(idx);
      let stats = blk.stats;
      let tokens = blk.updatedTokens;
      let status = blk.status;
      if (ov) {
        stats = ov.alignment.stats;
        tokens = [];
        const cw = ov.canvasPara.words;
        for (let slot = 0; slot <= cw.length; slot++) {
          for (const gw of ov.alignment.slotGhosts[slot]) tokens.push({ state: 'ghost', text: gw });
          if (slot < cw.length && ov.alignment.wordStates[slot] === 'matched') {
            tokens.push({ state: 'matched', text: cw[slot].text });
          }
        }
        status = stats.wrong === 0 && stats.missing === 0 && !blk.isMoved ? 'complete' : blk.isMoved ? 'moved' : 'active';
      }
      const pctBlk = stats.totalTarget > 0 ? Math.round((stats.matched / stats.totalTarget) * 100) : 0;
      const tagClass = status === 'complete' ? 'ok' : blk.isMoved ? 'move' : 'wip';
      const tagText = status === 'complete' ? '✓' : blk.isMoved ? 'Move' : `${pctBlk}%`;

      const grouped = [];
      for (const t of tokens) {
        const last = grouped[grouped.length - 1];
        if (last && last.state === t.state) last.text += ' ' + t.text;
        else grouped.push({ state: t.state, text: t.text });
      }
      const wordsHtml = grouped
        .map(g => `<span class="dm-w-${g.state}">${escapeHtml(g.text)}</span>`)
        .join(' ');

      const tagHtml = status === 'complete'
        ? ''
        : `<span class="dm-u-tag ${tagClass}" data-copy-blk="${escapeHtml(blk.tgtText)}" title="Click to copy updated ${escapeHtml(blk.label)}">${tagText}</span>`;

      htmlParts.push(`
        <div class="dm-u-para kind-${blk.kind}">
          ${tagHtml}
          ${wordsHtml}
        </div>
      `);
    });
    sheet.innerHTML = htmlParts.join('');
    sheet.querySelectorAll('[data-copy-blk]').forEach(el => {
      el.addEventListener('click', () => {
        navigator.clipboard?.writeText(el.dataset.copyBlk);
        showToast('Copied updated paragraph ✓');
      });
    });
    sheet.classList.add('visible');
  }

  function rebuildFullBlueprint() {
    state.liveParaOverrides.clear();
    const src = state.modelText || extractModelChunkFallback();
    if (!src || !state.targetText) return;
    state.modelText = src;
    state.fullBlueprint = Engine.buildFullDocBlueprint(src, state.targetText);
    const { moves, stats } = state.fullBlueprint;
    $fill.style.width = `${stats.builtPct}%`;
    $pct.textContent = `${stats.builtPct}%`;

    if (moves.length > 0) {
      $movesBtn.style.display = 'inline-block';
      $movesBtn.textContent = `${moves.length} Move${moves.length > 1 ? 's' : ''}`;
      $movesPop.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="color:#000000;font-size:12px;">Moved paragraphs (cut and paste instead of retyping)</strong>
          <button class="dm-pill-btn" id="dm-close-moves">Close</button>
        </div>
        ${moves.map((m, i) => `
          <div class="dm-move-card">
            <div style="color:#000000;font-weight:600;margin-bottom:4px;">Move ${i + 1}: ${escapeHtml(m.fromLabel)} to ${escapeHtml(m.toLabel)}</div>
            <div style="color:#575754;margin-bottom:8px;word-break:break-word;">${escapeHtml(m.targetText)}</div>
            <button class="dm-btn primary" data-copy="${escapeHtml(m.targetText)}">Copy text</button>
          </div>
        `).join('')}
      `;
      $movesPop.querySelector('#dm-close-moves')?.addEventListener('click', () => $movesPop.classList.remove('open'));
      $movesPop.querySelectorAll('[data-copy]').forEach(btn => {
        btn.addEventListener('click', () => {
          navigator.clipboard?.writeText(btn.dataset.copy);
          showToast('Copied moved text ✓');
        });
      });
    } else {
      $movesBtn.style.display = 'none';
      $movesPop.classList.remove('open');
    }
  }

  function renderCurrentMode() {
    if (state.viewMode === 'live') {
      hideUpdatedSheets();
      renderLiveEdit();
    } else if (state.viewMode === 'updated') {
      clearLiveLayers();
      $hoverRoot.innerHTML = '';
      renderUpdatedView();
    } else {
      clearLiveLayers();
      $hoverRoot.innerHTML = '';
      hideUpdatedSheets();
    }
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    shadow.querySelectorAll('#dm-view-seg button').forEach(b => b.classList.toggle('on', b.dataset.v === mode));
    if (mode === 'live') requestCanvasSnapshot();
    renderCurrentMode();
  }

  function openBlueprintModal() {
    $modalRoot.innerHTML = `
      <div class="dm-modal-bg" id="dm-modal-bg">
        <div class="dm-modal">
          <h2>Target blueprint</h2>
          <p>Paste your target draft below to project a live tracing overlay onto this document. Stored locally per document.</p>
          <textarea id="dm-modal-ta" placeholder="Paste your revised draft here...">${escapeHtml(state.targetText)}</textarea>
          <div class="dm-modal-btns">
            <button class="dm-btn" id="dm-m-preset">Load sample</button>
            <button class="dm-btn" id="dm-m-cancel">Cancel</button>
            <button class="dm-btn primary" id="dm-m-apply">Apply blueprint</button>
          </div>
        </div>
      </div>
    `;
    const ta = $modalRoot.querySelector('#dm-modal-ta');
    $modalRoot.querySelector('#dm-m-cancel').addEventListener('click', () => { $modalRoot.innerHTML = ''; });
    $modalRoot.querySelector('#dm-modal-bg').addEventListener('click', (e) => {
      if (e.target.id === 'dm-modal-bg') $modalRoot.innerHTML = '';
    });
    $modalRoot.querySelector('#dm-m-preset').addEventListener('click', () => {
      if (Defaults?.presets?.[0]) ta.value = Defaults.presets[0].text;
    });
    $modalRoot.querySelector('#dm-m-apply').addEventListener('click', async () => {
      const txt = ta.value.trim();
      if (!txt) return;
      state.targetText = txt;
      state.didAutoRepaint = false;
      await Storage.set(STORAGE_KEY_BP, txt);
      $modalRoot.innerHTML = '';
      rebuildFullBlueprint();
      requestCanvasSnapshot();
      renderCurrentMode();
      showToast('Blueprint updated ✓');
    });
  }

  shadow.getElementById('dm-view-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (btn) setViewMode(btn.dataset.v);
  });
  $nextBtn.addEventListener('click', jumpToNextEdit);
  $hintsBtn.addEventListener('click', () => {
    state.showAllTags = !state.showAllTags;
    $hintsBtn.classList.toggle('active', state.showAllTags);
    renderLiveEdit();
  });
  $movesBtn.addEventListener('click', () => $movesPop.classList.toggle('open'));
  shadow.getElementById('dm-bp-btn').addEventListener('click', openBlueprintModal);

  window.addEventListener('keydown', (e) => {
    if (!e.altKey && !e.ctrlKey && !e.metaKey) {
      state.lastKeystrokeTs = Date.now();
      state.cursorCollapseByPointer = false;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (k === 'v' || k === 'h') {
      const order = ['live', 'updated', 'real'];
      const next = order[(order.indexOf(state.viewMode) + 1) % order.length];
      setViewMode(next);
      showToast(next === 'live' ? 'Edit mode' : next === 'updated' ? 'Preview mode' : 'Overlay off');
      e.preventDefault();
    } else if (k === 'n') {
      jumpToNextEdit();
      e.preventDefault();
    }
  });

  // Passive mouse hover tracking for smooth in-canvas reflow expansion (never blocks clicks/selection!)
  let hoverRaf = null;
  document.addEventListener('mousemove', (e) => {
    const movedEnough =
      Math.abs(e.clientX - state.lastMouse.x) > 1.5 ||
      Math.abs(e.clientY - state.lastMouse.y) > 1.5;
    state.lastMouse.x = e.clientX;
    state.lastMouse.y = e.clientY;
    if (!movedEnough || state.viewMode !== 'live' || state.isMouseDown) return;
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = null;
      handleMouseHover();
    });
  }, { passive: true });
  document.addEventListener('mousedown', () => {
    state.isMouseDown = true;
    state.cursorCollapseByPointer = false;
    $hoverRoot.innerHTML = '';
    if (state.hoverLeaveTimer) {
      clearTimeout(state.hoverLeaveTimer);
      state.hoverLeaveTimer = null;
    }
    // Immediately clear any hover/canvas expansion on mousedown so clicks & drag-selections
    // always hit exact real Google Docs coordinates with zero shift!
    if (state.activeHoverKey || state.activeLayout) {
      stopExpansionAnim();
      state.activeHoverKey = null;
      state.activeHoverKind = null;
      state.activeLayout = null;
      state.animKey = null;
      state.animProgress = 0;
      state.animTarget = 0;
      if (state.animCanvasEl && state.animCanvasEl.isConnected) {
        const ctx = state.animCanvasEl.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, state.animCanvasEl.width, state.animCanvasEl.height);
      }
      applyOverlayBindings(state.animBindings, 0);
    }
  }, true);
  document.addEventListener('mouseup', () => {
    state.isMouseDown = false;
    setTimeout(scheduleRender, 25);
  }, true);

  let cursorRaf = null;
  let cursorOnlyTimer = null;
  function scheduleRender() {
    if (cursorOnlyTimer) { clearTimeout(cursorOnlyTimer); cursorOnlyTimer = null; }
    if (cursorRaf) return;
    cursorRaf = requestAnimationFrame(() => {
      cursorRaf = null;
      renderCurrentMode();
    });
  }
  // When ONLY `.kix-cursor` moves (before canvas repaints on a keystroke), wait 24ms so if a fresh
  // `DOCMATICA_CANVAS_SNAPSHOT` arrives from the 0ms microtask, we render ONCE with synchronized state
  // (zero keystroke flash / zero background bleed!), while arrow keys & clicks still update smoothly!
  function scheduleCursorMoveRender() {
    if (cursorOnlyTimer) clearTimeout(cursorOnlyTimer);
    cursorOnlyTimer = setTimeout(() => {
      cursorOnlyTimer = null;
      scheduleRender();
    }, 24);
  }
  document.addEventListener('keyup', scheduleCursorMoveRender, true);

  let observedCaretEl = null;
  let observedCursorWrapper = null;
  let caretObserver = null;
  function bindCaretObserver() {
    const caretEl = document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') || document.querySelector('.kix-cursor-caret');
    const cursorWrapper = (caretEl && caretEl.closest('.kix-cursor')) || document.querySelector('.kix-cursor');
    if ((cursorWrapper || caretEl) && (caretEl !== observedCaretEl || cursorWrapper !== observedCursorWrapper)) {
      if (caretObserver) caretObserver.disconnect();
      observedCaretEl = caretEl;
      observedCursorWrapper = cursorWrapper;
      caretObserver = new MutationObserver(scheduleCursorMoveRender);
      if (cursorWrapper) caretObserver.observe(cursorWrapper, { attributes: true, attributeFilter: ['style', 'class'] });
      if (caretEl && caretEl !== cursorWrapper) caretObserver.observe(caretEl, { attributes: true, attributeFilter: ['style', 'class'] });
    }
  }
  bindCaretObserver();
  setInterval(bindCaretObserver, 1000);

  window.addEventListener('resize', () => {
    lastRenderedLayoutSig = '';
    scheduleRender();
  });
  let scrollSettleTimer = null;
  function onEditorScroll() {
    if (state.activeHoverKey) {
      if (state.hoverLeaveTimer) {
        clearTimeout(state.hoverLeaveTimer);
        state.hoverLeaveTimer = null;
      }
      collapseHoverExpansionSmoothly();
    }
    const anchor = ensureScrollAnchor();
    if (!anchor) {
      scheduleRender();
      return;
    }
    // Overlays inside `scrollHost` already move at 120Hz on the GPU compositor thread!
    // Only re-render if Google Docs mounted/recycled/repositioned a canvas in scroll-content space.
    if (state.viewMode === 'live') {
      const sig = getMountedCanvasSignature(anchor);
      if (sig && sig !== lastRenderedLayoutSig) {
        scheduleRender();
      }
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = setTimeout(() => {
        const curSig = getMountedCanvasSignature(ensureScrollAnchor());
        if (curSig && curSig !== lastRenderedLayoutSig) {
          scheduleRender();
        }
      }, 150);
    }
  }
  function bindEditorScroll() {
    const ed = document.querySelector('.kix-appview-editor');
    if (ed && !ed.dataset.dmScrollBound) {
      ed.dataset.dmScrollBound = '1';
      ed.addEventListener('scroll', onEditorScroll, { passive: true });
    }
  }
  bindEditorScroll();
  setInterval(bindEditorScroll, 1000);

  let lastSnapshotSeq = -1;
  function handleCanvasSnapshot(data) {
    if (!data || data.type !== 'DOCMATICA_CANVAS_SNAPSHOT') return;
    if (typeof data.seq === 'number') {
      if (data.seq <= lastSnapshotSeq) return;
      lastSnapshotSeq = data.seq;
    }
    if (cursorOnlyTimer) { clearTimeout(cursorOnlyTimer); cursorOnlyTimer = null; }
    state.hookAlive = true;
    state.lastHookStats = {
      fillTextCalls: data.fillTextCalls,
      patchedFillText: data.patchedFillText,
      canvasCount: data.canvasCount,
      errors: data.errors
    };
    state.pages = data.pages || [];
    if (data.modelText && !state.modelText) {
      state.modelText = data.modelText;
      rebuildFullBlueprint();
    } else if (!state.fullBlueprint) {
      rebuildFullBlueprint();
    }
    renderCurrentMode();
  }

  document.addEventListener('docmatica:snapshot', (ev) => {
    try {
      const data = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
      handleCanvasSnapshot(data);
    } catch (_) {}
  });

  window.addEventListener('message', (ev) => {
    if (!ev.data || !ev.data.__docmatica) return;
    if (ev.origin && ev.origin !== location.origin) return;
    handleCanvasSnapshot(ev.data);
  });

  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg) return;
        if (msg.type === 'DOCMATICA_TOGGLE') {
          const next = state.viewMode === 'real' ? 'live' : 'real';
          setViewMode(next);
          sendResponse({ visible: next !== 'real' });
        } else if (msg.type === 'DOCMATICA_LOAD_PRESET') {
          const preset = Defaults?.presets?.[0];
          if (preset) {
            state.targetText = preset.text;
            state.didAutoRepaint = false;
            Storage.set(STORAGE_KEY_BP, preset.text);
            rebuildFullBlueprint();
            requestCanvasSnapshot();
            renderCurrentMode();
            sendResponse({ totalSteps: state.fullBlueprint?.stats?.missing || 0 });
          }
        } else if (msg.type === 'DOCMATICA_SET_BLUEPRINT' && msg.text) {
          state.targetText = msg.text;
          state.didAutoRepaint = false;
          Storage.set(STORAGE_KEY_BP, msg.text);
          rebuildFullBlueprint();
          requestCanvasSnapshot();
          renderCurrentMode();
          sendResponse({ totalSteps: state.fullBlueprint?.stats?.missing || 0 });
        }
      });
    }
  } catch (_) {}

  (async function boot() {
    const savedBp = await Storage.get(STORAGE_KEY_BP);
    if (savedBp) state.targetText = savedBp;
    rebuildFullBlueprint();
    renderCurrentMode();

    requestCanvasSnapshot();
    if (!state.hookAlive) {
      ensureMainHookInjected();
    }
    setTimeout(requestCanvasSnapshot, 350);
    setTimeout(requestCanvasSnapshot, 1000);
    setTimeout(requestCanvasSnapshot, 2200);

    // Retry briefly if Google Docs took longer than 2.2s to paint its initial canvases
    let retries = 0;
    const retryTimer = setInterval(() => {
      retries++;
      if (retries > 12 || getLiveFlatLines().flatLines.length > 0) {
        clearInterval(retryTimer);
        return;
      }
      if (!state.hookAlive && retries === 2) {
        ensureMainHookInjected(true);
      } else {
        requestCanvasSnapshot();
      }
    }, 1200);
  })();
})();
