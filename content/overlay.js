/**
 * DocMatica v3.2 — Clean Litematica-Style Schematic Overlay, In-Canvas Reflow & Reflective Pacing
 *
 * Designed from first principles for calm, effortless human drafting on Google Docs:
 *  - Zero-regex semi-global stream-DP alignment across pages (`engine/diff-engine.js`)
 *  - True in-canvas reflow expansion on hover & typing:
 *      • Hover over any replace (`›`), insert/suffix (`+`), or missing-paragraph gap — or type
 *        at your blinking cursor — and the target text unfolds directly inside Google Docs'
 *        `<canvas>`, blitting following words (preserving native italics, bold, kerning, and
 *        comment highlights) and shifting lower paragraphs & markers in 60fps lockstep.
 *  - Reflective Pacing (toggleable via `Pace` / `Alt+P`, Natural / Balanced cadence):
 *      • Clause-by-clause reveal horizon (~4-8 words / natural clause) with a subtle inline
 *        circular thinking-pause countdown ring between phrases and sentences (click or `Alt+Space`
 *        to skip early).
 *      • Quiet paragraph reread checkpoint (~8-15s review beat) after completing a paragraph.
 *      • Subtle monochrome cadence indicator dot in the toolbar reflecting your live drafting rhythm.
 *  - Distinct, clutter-free visual grammar:
 *      • Pure delete = red strikethrough (+ hover `Delete` pill)
 *      • Replace     = red strikethrough + dotted blue underline + blue `›` pip
 *      • Insert / suffix / missing paragraph = crisp blue `+` tick
 *      • Already-matched ("keep") paragraphs stay completely clean (no `✓` badge clutter)
 *  - Scroll-anchored at 120Hz inside `.kix-appview-editor` (`#docmatica-scroll-host`)
 *  - `Alt+N` jumps smoothly to the next unfinished edit; `Alt+V` cycles Edit | Preview | Off.
 *
 * Strictly read-only on Google Docs — never mutates your document or hijacks your keyboard.
 */
(function () {
  'use strict';

  if (window.__DOCMATICA_OVERLAY_MOUNTED__) return;
  window.__DOCMATICA_OVERLAY_MOUNTED__ = true;

  const Engine = window.DocMaticaEngine;
  const Defaults = window.DocMaticaDefaults;
  if (!Engine) return;

  function getDocId() {
    const m = /\/document\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)/.exec(location.pathname);
    return m ? m[1] : 'unknown-doc';
  }

  const DOC_ID = getDocId();
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STORAGE_KEY_BP = `docmatica_bp_${DOC_ID}`;
  const STORAGE_KEY_HIDDEN = `docmatica_hidden_${DOC_ID}`;
  const STORAGE_KEY_PACE = `docmatica_pace_${DOC_ID}`;
  const STORAGE_KEY_SEMANTIC = `docmatica_semantic_${DOC_ID}`;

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
    lastActiveViewMode: 'live',
    isHidden: false,
    showAllTags: false,
    semanticLenient: true,
    targetText: '',
    modelText: '',
    pages: [],
    hookAlive: false,
    didAutoRepaint: false,
    hookInjectTried: false,
    lastHookErr: '',
    lastHookStats: null,
    lastDiag: null,
    fullBlueprint: null,
    liveParaOverrides: new Map(),
    hoverTargets: [],       // passive hover hitboxes in active-layer coords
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
    animBindings: [],
    pace: {
      enabled: true,
      horizonParaIdx: -1,
      horizonStartTokenIdx: -1,
      horizonEndTokenIdx: -1,
      horizonBoundaryKind: 'clause',
      pauseUntilTs: 0,
      pauseDurationMs: 0,
      pauseKind: '',
      pauseLabel: '',
      pauseFromTokenIdx: -1,
      pauseTimer: null,
      pauseRaf: null,
      rereadParaIdx: -1,
      rereadParaLabel: '',
      rereadUntilTs: 0,
      rereadDurationMs: 0,
      rereadTimer: null,
      prevParaDoneSet: new Set(),
      paraWasIncompleteSet: new Set(),
      keystrokeTimes: [],
      burstStartTs: 0,
      lastTypingTs: 0,
      cadenceState: 'idle',
      activeRingProgress: null,
      activeRingSec: null,
      activeBeat: null
    }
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

      // Method B: Fallback <script src="chrome-extension://.../content/canvas-hook.js">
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

    /* Distinct replace styling: ORANGE highlight + orange strike + dotted orange underline + orange › pip */
    .dm-del-box.dm-rep-box {
      background: rgba(234, 88, 12, 0.13);
      border-bottom: 1.5px dotted rgba(234, 88, 12, 0.55);
    }
    .dm-del-box.dm-rep-box::after {
      background: rgba(234, 88, 12, 0.85);
    }
    .dm-del-box.dm-rep-box.dm-hovered {
      background: rgba(234, 88, 12, 0.21);
      border-bottom-color: rgba(234, 88, 12, 0.92);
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
      background: #ea580c;
      border-radius: 2px;
      box-shadow: 0 1px 2px rgba(234, 88, 12, 0.28);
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

    /* Blueprint insertion tick: GREEN for additions & missing-paragraph gaps */
    .dm-ins-tick {
      position: fixed;
      width: 1.5px;
      background: #16a34a;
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
      background: #16a34a;
      border-radius: 2px;
      box-shadow: 0 1px 2px rgba(22, 163, 74, 0.28);
    }
    .dm-ins-tick.dm-hovered {
      background: #15803d;
    }
    .dm-ins-tick.dm-hovered::before {
      background: #15803d;
      transform: scale(1.08);
    }
    .dm-ins-tick.dm-expanded {
      opacity: 0;
    }

    /* Direct inline GREEN character badge for missing hyphens ("-") & punctuation (",", ".") */
    .dm-ins-char {
      position: fixed;
      display: inline-flex;
      align-items: flex-end;
      justify-content: center;
      font-weight: 700;
      line-height: 1.08;
      color: #15803d;
      background: rgba(22, 163, 74, 0.16);
      border-bottom: 1.5px solid rgba(22, 163, 74, 0.65);
      border-radius: 2px;
      padding: 0 2px 1px;
      min-width: 7px;
      pointer-events: none;
      z-index: 4;
      transition: background 100ms ease, transform 100ms ease;
    }
    .dm-ins-char.dm-hovered {
      background: rgba(22, 163, 74, 0.24);
      color: #166534;
    }
    .dm-ins-char.dm-expanded {
      opacity: 0;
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

    /* Quiet monochrome left-margin paragraph badges (only on paragraphs with remaining edits) */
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
    #dm-bar.dm-hidden {
      display: none;
    }
    .dm-hide-btn {
      width: 22px;
      height: 22px;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      border: 1px solid transparent;
      border-radius: 4px;
      color: var(--dm-muted);
      font-size: 14px;
      line-height: 1;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    .dm-hide-btn:hover {
      background: var(--dm-paper-subtle);
      border-color: var(--dm-rule-light);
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

    /* === REFLECTIVE PACING: CADENCE DOT, INLINE THINKING RING & REREAD CHECKPOINT === */
    @keyframes dm-breathe {
      0%, 100% { transform: scale(0.90); opacity: 0.72; }
      50%      { transform: scale(1.12); opacity: 1; }
    }
    .dm-pill-btn.pace-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px 3px 6px;
    }
    .dm-cadence-dot {
      width: 6.5px;
      height: 6.5px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #737370;
      transition: background 240ms ease, box-shadow 240ms ease, opacity 240ms ease;
    }
    .dm-cadence-dot.off {
      background: #c4c4be;
      opacity: 0.7;
      animation: none;
    }
    .dm-cadence-dot.idle {
      background: #737370;
      animation: dm-breathe 3.8s ease-in-out infinite;
    }
    .dm-cadence-dot.steady {
      background: #16a34a;
      box-shadow: 0 0 0 2px rgba(22, 163, 74, 0.14);
      animation: dm-breathe 2.4s ease-in-out infinite;
    }
    .dm-cadence-dot.pause {
      background: #2563eb;
      box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.16);
      animation: dm-breathe 1.8s ease-in-out infinite;
    }
    .dm-cadence-dot.fast {
      background: #d97706;
      box-shadow: 0 0 0 2.5px rgba(217, 119, 6, 0.20);
      animation: dm-breathe 1.4s ease-in-out infinite;
    }
    .dm-pill-btn.pace-btn.active .dm-cadence-dot.idle {
      background: #d4d4d0;
    }
    .dm-pill-btn.pace-btn.active .dm-cadence-dot.steady {
      background: #4ade80;
      box-shadow: 0 0 0 2px rgba(74, 222, 128, 0.22);
    }
    .dm-pill-btn.pace-btn.active .dm-cadence-dot.pause {
      background: #60a5fa;
      box-shadow: 0 0 0 2px rgba(96, 165, 250, 0.24);
    }
    .dm-pill-btn.pace-btn.active .dm-cadence-dot.fast {
      background: #fbbf24;
      box-shadow: 0 0 0 2.5px rgba(251, 191, 36, 0.28);
    }

    .dm-pace-ring {
      position: fixed;
      height: 22px;
      padding: 0 8px 0 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.96);
      border: 1px solid var(--dm-rule);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05), 0 4px 12px rgba(0, 0, 0, 0.08);
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-weight: 500;
      line-height: 1;
      color: var(--dm-graphite);
      font-variant-numeric: tabular-nums;
      pointer-events: auto;
      cursor: pointer;
      user-select: none;
      white-space: nowrap;
      z-index: 25;
      transition: border-color 120ms ease, background 120ms ease, color 120ms ease;
    }
    .dm-pace-ring:hover {
      border-color: #a8a8a3;
      background: #ffffff;
      color: #000000;
    }
    .dm-pace-ring svg {
      width: 14px;
      height: 14px;
      transform: rotate(-90deg);
      flex-shrink: 0;
    }
    .dm-pace-ring .dm-ring-track {
      fill: none;
      stroke: #e4e4df;
      stroke-width: 2;
    }
    .dm-pace-ring .dm-ring-arc {
      fill: none;
      stroke: #18181b;
      stroke-width: 2;
      stroke-linecap: round;
    }
    .dm-pace-ring.is-reread .dm-ring-arc {
      stroke: #2563eb;
    }
    .dm-pace-ring-sec {
      color: var(--dm-ink);
      font-weight: 600;
      min-width: 16px;
      text-align: right;
    }

    #dm-reread-pill {
      position: fixed;
      top: 48px;
      left: 50%;
      transform: translateX(-50%) translateY(-4px);
      display: none;
      align-items: center;
      gap: 7px;
      padding: 4px 6px 4px 8px;
      background: rgba(255, 255, 255, 0.97);
      color: var(--dm-ink);
      border: 1px solid var(--dm-rule);
      border-radius: 999px;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 8px 20px rgba(0, 0, 0, 0.08);
      font-size: 11.5px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      pointer-events: auto;
      user-select: none;
      z-index: 29;
      opacity: 0;
      transition: opacity 160ms ease, transform 160ms ease;
    }
    #dm-reread-pill.show {
      display: inline-flex;
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
    #dm-reread-pill svg {
      width: 15px;
      height: 15px;
      transform: rotate(-90deg);
      flex-shrink: 0;
    }
    #dm-reread-pill .dm-ring-track {
      fill: none;
      stroke: #e4e4df;
      stroke-width: 2;
    }
    #dm-reread-pill .dm-ring-arc {
      fill: none;
      stroke: #2563eb;
      stroke-width: 2;
      stroke-linecap: round;
    }
    .dm-reread-text {
      color: var(--dm-graphite);
      white-space: nowrap;
    }
    .dm-reread-sec {
      color: var(--dm-ink);
      font-weight: 600;
      min-width: 20px;
      text-align: right;
    }
    .dm-reread-skip {
      border: 1px solid var(--dm-rule-light);
      background: var(--dm-paper-subtle);
      color: var(--dm-graphite);
      font-size: 10.5px;
      font-weight: 500;
      padding: 2px 7px;
      border-radius: 999px;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    .dm-reread-skip:hover {
      background: var(--dm-ink);
      color: var(--dm-paper);
      border-color: var(--dm-ink);
    }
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
      <button class="dm-pill-btn pace-btn active" id="dm-pace-btn" title="Reflective pacing ON — Natural cadence (Alt+P)">
        <span class="dm-cadence-dot idle" id="dm-cadence-dot"></span>
        <span>Pace</span>
      </button>
      <button class="dm-pill-btn active" id="dm-flex-btn" title="Semantic leniency ON — allow synonyms like fields ≈ dimensions (Alt+L)">Flex</button>
      <button class="dm-pill-btn move-btn" id="dm-moves-btn" style="display:none">Moves</button>
      <button class="dm-pill-btn" id="dm-bp-btn">Blueprint</button>
      <div class="dm-div"></div>
      <button class="dm-hide-btn" id="dm-hide-btn" title="Hide toolbar &amp; overlay (reopen via Tools → Diagram)" aria-label="Hide">&times;</button>
    </div>
    <div id="dm-reread-pill" role="status" aria-live="polite">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle class="dm-ring-track" cx="8" cy="8" r="5.5"></circle>
        <circle class="dm-ring-arc" id="dm-reread-arc" cx="8" cy="8" r="5.5" stroke-dasharray="34.558" stroke-dashoffset="0"></circle>
      </svg>
      <span class="dm-reread-text" id="dm-reread-text">Reread paragraph · check flow</span>
      <span class="dm-reread-sec" id="dm-reread-sec">12s</span>
      <button class="dm-reread-skip" id="dm-reread-skip" title="Continue now (Alt+Space)">Skip</button>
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
  const $paceBtn = shadow.getElementById('dm-pace-btn');
  const $flexBtn = shadow.getElementById('dm-flex-btn');
  const $cadenceDot = shadow.getElementById('dm-cadence-dot');
  const $rereadPill = shadow.getElementById('dm-reread-pill');
  const $rereadArc = shadow.getElementById('dm-reread-arc');
  const $rereadText = shadow.getElementById('dm-reread-text');
  const $rereadSec = shadow.getElementById('dm-reread-sec');
  const $rereadSkip = shadow.getElementById('dm-reread-skip');
  const $movesBtn = shadow.getElementById('dm-moves-btn');
  const $movesPop = shadow.getElementById('dm-moves-pop');
  const $modalRoot = shadow.getElementById('dm-modal-root');
  const $toast = shadow.getElementById('dm-toast');
  const $bar = shadow.getElementById('dm-bar');
  const $hideBtn = shadow.getElementById('dm-hide-btn');
  const measureCanvas = document.createElement('canvas');
  measureCanvas.dataset.docmaticaInternal = '1';
  const measureCtx = measureCanvas.getContext('2d');
  const overlayMeasureCache = new Map();
  function measureTextCached(font, str) {
    const key = font + '\0' + str;
    let w = overlayMeasureCache.get(key);
    if (w !== undefined) return w;
    if (measureCtx.font !== font) measureCtx.font = font;
    w = measureCtx.measureText(str).width;
    if (overlayMeasureCache.size > 6000) overlayMeasureCache.clear();
    overlayMeasureCache.set(key, w);
    return w;
  }

  // Persistent GPU-backed compositor canvas (reused across frames & cropped to dirty vertical band!)
  const persistentExpandCanvas = document.createElement('canvas');
  persistentExpandCanvas.className = 'dm-expand-canvas';
  persistentExpandCanvas.dataset.docmaticaInternal = '1';

  // Stream-DP alignment cache (0.00ms DP on hover, cursor moves, arrow keys, and UI toggles!)
  let cachedStreamSig = '';
  let cachedStreamObj = null;
  function invalidateStreamCache() {
    cachedStreamSig = '';
    cachedStreamObj = null;
  }

  // Scroll-anchored Shadow DOM host mounted directly inside `.kix-appview-editor` so overlays
  // scroll on the browser's GPU compositor thread at 120Hz with 0px lag!
  const SCROLL_CSS = CSS
    .replace(/#dm-live-layer\s*\{[\s\S]*?\}/, '#dm-scroll-live { position: absolute; top: 0; left: 0; width: 0; height: 0; overflow: visible; pointer-events: none; }')
    .replace(/#dm-fx-layer\s*\{[\s\S]*?\}/, '#dm-scroll-fx { position: absolute; top: 0; left: 0; width: 0; height: 0; overflow: visible; pointer-events: none; z-index: 26; }')
    .replace(/(\.dm-(?:del-box|del-hover-pill|ins-tick|ins-char|interline|expand-canvas|done-pop|focus-ring|p-badge|pace-ring)\s*\{[^}]*?)position:\s*fixed;/g, '$1position: absolute;');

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

  function easeOutCubic(t) {
    const c = Math.max(0, Math.min(1, t));
    return c >= 0.999 ? 1 : 1 - Math.pow(1 - c, 3);
  }

  function makeSpanKey(sp) {
    return `span:${sp.type}:${sp.wordStart}:${sp.wordEnd}:${sp.slot}`;
  }

  function makeGapKey(gap) {
    return `gap:${gap.targetPara.idx}:${gap.slot}`;
  }

  /**
   * Determine which visible lines on the same page belong to the paragraph being edited,
   * combining stream-DP `paraIdx` metadata with vertical spacing & first-line indent geometry.
   */
  function collectParaLinesOnPage(stream, insertLine, editParaIdx) {
    const { words, bodyLines, bodyLeftX, targetTokens, alignment } = stream;
    const pageUid = insertLine.page.uid;
    const linePitch = insertLine.page.linePitch || 28;
    const insertIdx = bodyLines.indexOf(insertLine);
    if (insertIdx < 0) return { samePageLines: [insertLine], lineSet: new Set([insertLine]), paraWords: [] };

    // Map each bodyLineIdx to its dominant aligned target paraIdx (if any)
    const lineWordsMap = new Map();
    const lineParaMap = new Map();
    for (let wi = 0; wi < words.length; wi++) {
      const w = words[wi];
      let arr = lineWordsMap.get(w.bodyLineIdx);
      if (!arr) { arr = []; lineWordsMap.set(w.bodyLineIdx, arr); }
      arr.push(w);
      if (!lineParaMap.has(w.bodyLineIdx)) {
        const tIdx = alignment.wordTargetIdx[wi];
        if (tIdx >= 0 && targetTokens[tIdx]) {
          lineParaMap.set(w.bodyLineIdx, targetTokens[tIdx].paraIdx);
        }
      }
    }

    const resolvedParaIdx = editParaIdx >= 0 ? editParaIdx : (lineParaMap.get(insertIdx) ?? -1);
    const leftBase = bodyLeftX || 96;

    // Walk backward to start of this paragraph on the same page
    let startIdx = insertIdx;
    while (startIdx > 0) {
      const curFl = bodyLines[startIdx];
      const prevFl = bodyLines[startIdx - 1];
      if (prevFl.page.uid !== pageUid) break;
      const vGap = curFl.line.baseY - prevFl.line.baseY;
      if (vGap > linePitch * 1.38) break;
      const prevPara = lineParaMap.get(startIdx - 1);
      if (resolvedParaIdx >= 0 && prevPara !== undefined && prevPara !== resolvedParaIdx) break;
      // Stop if `curFl` itself is a clearly indented first line of a paragraph
      const curIndented = curFl.line.x >= leftBase + 20 && curFl.line.x <= leftBase + 80 && Math.abs(prevFl.line.x - leftBase) <= 18;
      if (curIndented && (resolvedParaIdx < 0 || prevPara !== resolvedParaIdx)) break;
      startIdx--;
    }

    // Walk forward to end of this paragraph on the same page
    let endIdx = insertIdx;
    while (endIdx + 1 < bodyLines.length) {
      const curFl = bodyLines[endIdx];
      const nextFl = bodyLines[endIdx + 1];
      if (nextFl.page.uid !== pageUid) break;
      const vGap = nextFl.line.baseY - curFl.line.baseY;
      if (vGap > linePitch * 1.38) break;
      const nextPara = lineParaMap.get(endIdx + 1);
      if (resolvedParaIdx >= 0 && nextPara !== undefined && nextPara !== resolvedParaIdx) break;
      const nextIndented = nextFl.line.x >= leftBase + 20 && nextFl.line.x <= leftBase + 80 && nextFl.line.x > curFl.line.x + 16;
      if (nextIndented && (resolvedParaIdx < 0 || nextPara !== resolvedParaIdx)) break;
      endIdx++;
    }

    const samePageLines = [];
    const lineSet = new Set();
    const paraWords = [];
    for (let li = startIdx; li <= endIdx; li++) {
      const fl = bodyLines[li];
      samePageLines.push(fl);
      lineSet.add(fl);
      const lw = lineWordsMap.get(li);
      if (lw) paraWords.push(...lw);
    }
    return { samePageLines, lineSet, paraWords };
  }

  function getDominantBaseFont(paraWords, fallbackLine) {
    const weights = new Map();
    for (const w of paraWords || []) {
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

  // =========================================================================
  // REFLECTIVE PACING ENGINE (Natural / Balanced Cadence)
  //   1. Clause-by-clause reveal horizon (~4-8 words / natural clause)
  //   2. Subtle inline circular thinking-pause countdown ring between phrases
  //   3. Quiet paragraph reread checkpoint (~8-15s) after finishing a paragraph
  //   4. Subtle breathing cadence dot in the toolbar reflecting live rhythm
  // =========================================================================

  const PACE_RING_CIRCUMFERENCE = 2 * Math.PI * 5.5; // ~34.558
  const CLAUSE_BREAK_BEFORE = new Set([
    'and', 'or', 'but', 'because', 'which', 'that', 'while', 'where', 'when',
    'since', 'although', 'though', 'whereas', 'so', 'yet', 'however', 'therefore',
    'in', 'for', 'with', 'from', 'by', 'through', 'as', 'than', 'like', 'into',
    'without', 'despite', 'unlike', 'before', 'after', 'during', 'between'
  ]);
  const DANGLING_END_WORDS = new Set([
    'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from',
    'my', 'its', 'our', 'your', 'their', 'his', 'her', 'this', 'that', 'these',
    'those', 'and', 'or', 'but', 'as', 'is', 'are', 'was', 'were', 'be'
  ]);

  function pickClauseHorizon(tokens) {
    const n = tokens ? tokens.length : 0;
    if (n <= 0) return { endPos: -1, boundaryKind: 'phrase' };
    if (n <= 5) {
      const last = tokens[n - 1];
      const lastRaw = typeof last === 'string' ? last : (last.raw || '');
      const isSent = (typeof last === 'object' && last.endsSent) || /[.!?]["')\]]*$/.test(lastRaw);
      return { endPos: n - 1, boundaryKind: isSent ? 'sentence' : 'clause' };
    }

    const maxScan = Math.min(n - 1, 9);
    for (let i = 0; i <= maxScan; i++) {
      const tk = tokens[i];
      const raw = typeof tk === 'string' ? tk : (tk.raw || '');
      const isSent = (typeof tk === 'object' && tk.endsSent) || /[.!?]["')\]]*$/.test(raw);
      if (isSent && (i >= 1 || n === 1)) {
        return { endPos: i, boundaryKind: 'sentence' };
      }
      if (/[,;:]["')\]]*$/.test(raw) && i >= 2) {
        if (n - 1 - i <= 2) {
          const tailRaw = typeof tokens[n - 1] === 'string' ? tokens[n - 1] : (tokens[n - 1].raw || '');
          return { endPos: n - 1, boundaryKind: /[.!?]["')\]]*$/.test(tailRaw) ? 'sentence' : 'clause' };
        }
        return { endPos: i, boundaryKind: 'clause' };
      }
    }

    // No explicit punctuation within 10 words: break cleanly before a natural connector (words 4..8)
    for (let i = 4; i <= Math.min(n - 2, 8); i++) {
      const tk = tokens[i];
      const loose = typeof tk === 'object' && tk.loose
        ? tk.loose
        : String(tk || '').toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
      if (CLAUSE_BREAK_BEFORE.has(loose)) {
        let endPos = i - 1;
        if (n - 1 - endPos <= 2) endPos = n - 1;
        return { endPos, boundaryKind: 'phrase' };
      }
    }

    // Deterministic gentle variance (5..7 words) anchored on first token idx so re-renders never jitter
    const seed = typeof tokens[0] === 'object' && typeof tokens[0].idx === 'number' ? tokens[0].idx : 0;
    let endPos = Math.min(n - 1, 5 + (Math.abs(seed * 7 + 3) % 3));
    const endLoose = typeof tokens[endPos] === 'object' && tokens[endPos].loose
      ? tokens[endPos].loose
      : String(tokens[endPos] || '').toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
    if (DANGLING_END_WORDS.has(endLoose) && endPos + 1 < n) {
      endPos += 1;
    }
    if (n - 1 - endPos <= 2) endPos = n - 1;
    const endRaw = typeof tokens[endPos] === 'string' ? tokens[endPos] : (tokens[endPos].raw || '');
    return { endPos, boundaryKind: /[.!?]["')\]]*$/.test(endRaw) ? 'sentence' : 'phrase' };
  }

  function computePauseDurationMs(boundaryKind, cadenceState) {
    let base, jitter;
    if (boundaryKind === 'sentence') {
      base = 4600;
      jitter = 1900; // ~4.6-6.5s natural breath between sentences
    } else if (boundaryKind === 'clause') {
      base = 3400;
      jitter = 1700; // ~3.4-5.1s at commas/clauses
    } else {
      base = 2800;
      jitter = 1400; // ~2.8-4.2s between longer phrases
    }
    if (cadenceState === 'fast') base += 650;
    return Math.round(base + Math.random() * jitter);
  }

  function computeRereadDurationMs(wordCount) {
    const scaled = 8500 + Math.min(4000, Math.max(0, (wordCount || 40) * 28));
    return Math.round(scaled + Math.random() * 2000); // ~8.5-14.5s natural reread beat
  }

  function clearClausePause(preserveFromIdx = false) {
    const p = state.pace;
    if (p.pauseTimer) {
      clearTimeout(p.pauseTimer);
      p.pauseTimer = null;
    }
    p.pauseUntilTs = 0;
    p.pauseDurationMs = 0;
    p.pauseKind = '';
    p.pauseLabel = '';
    if (!preserveFromIdx) p.pauseFromTokenIdx = -1;
    p.activeBeat = null;
    p.activeRingProgress = null;
    p.activeRingSec = null;
    stopPaceAnimationLoopIfIdle();
  }

  function clearRereadBeat() {
    const p = state.pace;
    if (p.rereadTimer) {
      clearTimeout(p.rereadTimer);
      p.rereadTimer = null;
    }
    p.rereadParaIdx = -1;
    p.rereadParaLabel = '';
    p.rereadUntilTs = 0;
    p.rereadDurationMs = 0;
    if ($rereadPill) $rereadPill.classList.remove('show');
    stopPaceAnimationLoopIfIdle();
  }

  function stopPaceAnimationLoopIfIdle() {
    const p = state.pace;
    const now = Date.now();
    const hasClause = p.pauseUntilTs > now;
    const hasReread = p.rereadUntilTs > now;
    if (!hasClause && !hasReread && p.pauseRaf) {
      cancelAnimationFrame(p.pauseRaf);
      p.pauseRaf = null;
    }
  }

  function tickPaceRings() {
    const p = state.pace;
    const now = Date.now();
    if (state.isHidden || state.viewMode !== 'live' || !p.enabled) {
      p.pauseRaf = null;
      if ($rereadPill) $rereadPill.classList.remove('show');
      return;
    }

    let keepRunning = false;

    // 1. Update floating paragraph reread checkpoint pill
    if (p.rereadUntilTs > now && p.rereadDurationMs > 0) {
      keepRunning = true;
      const remMs = Math.max(0, p.rereadUntilTs - now);
      const frac = Math.min(1, remMs / p.rereadDurationMs);
      if ($rereadArc) {
        $rereadArc.setAttribute('stroke-dashoffset', (PACE_RING_CIRCUMFERENCE * (1 - frac)).toFixed(2));
      }
      if ($rereadSec) {
        $rereadSec.textContent = `${Math.max(1, Math.ceil(remMs / 1000))}s`;
      }
      if ($rereadPill && !$rereadPill.classList.contains('show')) {
        $rereadPill.classList.add('show');
      }
    } else if ($rereadPill && $rereadPill.classList.contains('show')) {
      $rereadPill.classList.remove('show');
    }

    // 2. Update active inline thinking/reread countdown ring beside caret
    if (p.activeBeat && p.activeBeat.untilTs > now && p.activeBeat.durationMs > 0) {
      keepRunning = true;
      const remMs = Math.max(0, p.activeBeat.untilTs - now);
      const frac = Math.min(1, remMs / p.activeBeat.durationMs);
      if (p.activeRingProgress && p.activeRingProgress.isConnected) {
        p.activeRingProgress.setAttribute('stroke-dashoffset', (PACE_RING_CIRCUMFERENCE * (1 - frac)).toFixed(2));
      }
      if (p.activeRingSec && p.activeRingSec.isConnected) {
        p.activeRingSec.textContent = `${Math.max(1, Math.ceil(remMs / 1000))}s`;
      }
    }

    if (keepRunning) {
      p.pauseRaf = requestAnimationFrame(tickPaceRings);
    } else {
      p.pauseRaf = null;
    }
  }

  function ensurePaceAnimationLoop() {
    if (!state.pace.pauseRaf && !state.isHidden && state.viewMode === 'live' && state.pace.enabled) {
      state.pace.pauseRaf = requestAnimationFrame(tickPaceRings);
    }
  }

  function startClausePause(boundaryKind, fromTokenIdx) {
    const p = state.pace;
    if (p.pauseTimer) clearTimeout(p.pauseTimer);
    const dur = computePauseDurationMs(boundaryKind, p.cadenceState);
    p.pauseDurationMs = dur;
    p.pauseUntilTs = Date.now() + dur;
    p.pauseKind = boundaryKind === 'sentence' ? 'sentence' : 'clause';
    p.pauseLabel = boundaryKind === 'sentence' ? 'Pause' : 'Think';
    p.pauseFromTokenIdx = fromTokenIdx;
    p.pauseTimer = setTimeout(() => {
      p.pauseTimer = null;
      p.pauseUntilTs = 0;
      p.pauseDurationMs = 0;
      p.pauseKind = '';
      p.pauseLabel = '';
      p.activeBeat = null;
      updateCadenceIndicator();
      if (!state.isHidden && state.viewMode === 'live') {
        scheduleRender();
      }
    }, dur + 20);
    updateCadenceIndicator();
    ensurePaceAnimationLoop();
  }

  function startParagraphRereadBeat(targetPara) {
    const p = state.pace;
    if (!p.enabled || !targetPara) return;
    if (p.rereadTimer) clearTimeout(p.rereadTimer);
    const dur = computeRereadDurationMs(targetPara.tokenCount);
    p.rereadParaIdx = targetPara.idx;
    p.rereadParaLabel = targetPara.label || 'paragraph';
    p.rereadDurationMs = dur;
    p.rereadUntilTs = Date.now() + dur;
    if ($rereadText) {
      $rereadText.textContent = `Reread ${p.rereadParaLabel} · check flow`;
    }
    if ($rereadSec) {
      $rereadSec.textContent = `${Math.ceil(dur / 1000)}s`;
    }
    if ($rereadArc) {
      $rereadArc.setAttribute('stroke-dashoffset', '0');
    }
    if ($rereadPill && !state.isHidden && state.viewMode === 'live') {
      $rereadPill.classList.add('show');
    }
    p.rereadTimer = setTimeout(() => {
      clearRereadBeat();
      updateCadenceIndicator();
      if (!state.isHidden && state.viewMode === 'live') {
        scheduleRender();
      }
    }, dur + 20);
    updateCadenceIndicator();
    ensurePaceAnimationLoop();
  }

  function skipActivePaceBeat(silent = false) {
    const p = state.pace;
    const now = Date.now();
    const hadAny = p.pauseUntilTs > now || p.rereadUntilTs > now;
    if (!hadAny) return false;
    clearClausePause(true);
    clearRereadBeat();
    updateCadenceIndicator();
    if (!silent && !state.isHidden && state.viewMode === 'live') {
      scheduleRender();
    }
    return true;
  }

  function setPaceEnabled(enabled, persist = true) {
    const next = Boolean(enabled);
    state.pace.enabled = next;
    if (!next) {
      clearClausePause();
      clearRereadBeat();
      state.pace.horizonParaIdx = -1;
      state.pace.horizonStartTokenIdx = -1;
      state.pace.horizonEndTokenIdx = -1;
    }
    if ($paceBtn) {
      $paceBtn.classList.toggle('active', next);
    }
    updateCadenceIndicator();
    if (persist) {
      Storage.set(STORAGE_KEY_PACE, next);
    }
    if (!state.isHidden && state.viewMode === 'live') {
      renderLiveEdit();
    }
  }

  function recordTypingKeystroke(e) {
    if (!e || e.altKey || e.ctrlKey || e.metaKey) return;
    const isTypingKey =
      (e.key && e.key.length === 1) ||
      e.key === 'Backspace' ||
      e.key === 'Delete' ||
      e.key === 'Enter';
    if (!isTypingKey) return;
    const p = state.pace;
    const now = Date.now();
    if (!p.lastTypingTs || now - p.lastTypingTs >= 3200) {
      p.burstStartTs = now;
    }
    p.lastTypingTs = now;
    p.keystrokeTimes.push(now);
    const cutoff = now - 15000;
    while (p.keystrokeTimes.length > 0 && p.keystrokeTimes[0] < cutoff) {
      p.keystrokeTimes.shift();
    }
    updateCadenceIndicator();
  }

  function updateCadenceIndicator() {
    if (!$cadenceDot || !$paceBtn) return;
    const p = state.pace;
    const now = Date.now();
    const cutoff = now - 15000;
    while (p.keystrokeTimes.length > 0 && p.keystrokeTimes[0] < cutoff) {
      p.keystrokeTimes.shift();
    }

    let nextState = 'idle';
    let title = 'Reflective pacing ON — Natural cadence (Alt+P)';
    if (!p.enabled) {
      nextState = 'off';
      title = 'Reflective pacing OFF — click or press Alt+P to enable';
    } else if (p.rereadUntilTs > now) {
      nextState = 'pause';
      const sec = Math.max(1, Math.ceil((p.rereadUntilTs - now) / 1000));
      title = `Reread checkpoint (${sec}s) — click Pace to toggle (Alt+P)`;
    } else if (p.pauseUntilTs > now) {
      nextState = 'pause';
      const sec = Math.max(1, Math.ceil((p.pauseUntilTs - now) / 1000));
      title = `Thinking beat (${sec}s) — click Pace to toggle (Alt+P)`;
    } else if (p.lastTypingTs && now - p.lastTypingTs < 3200) {
      const burstMs = p.burstStartTs ? (now - p.burstStartTs) : 0;
      const windowSpanSec = p.keystrokeTimes.length >= 2
        ? Math.max(4, (now - p.keystrokeTimes[0]) / 1000)
        : 15;
      const charsPerSec = p.keystrokeTimes.length / windowSpanSec;
      const approxWpm = (charsPerSec * 60) / 5;
      if (burstMs >= 22000 || (burstMs >= 12000 && approxWpm >= 105)) {
        nextState = 'fast';
        title = 'Long uninterrupted burst — take a brief thinking pause (Alt+P to toggle)';
      } else {
        nextState = 'steady';
        title = 'Reflective pacing ON — steady drafting rhythm (Alt+P)';
      }
    } else {
      nextState = 'idle';
      p.burstStartTs = 0;
      title = 'Reflective pacing ON — resting / thinking beat (Alt+P)';
    }

    p.cadenceState = nextState;
    $cadenceDot.className = `dm-cadence-dot ${nextState}`;
    $paceBtn.title = title;
  }

  function trackParagraphCompletionsForReread(stream) {
    const p = state.pace;
    const now = Date.now();
    for (const gap of (stream.missingGaps || [])) {
      if (gap.targetPara && gap.targetPara.tokenCount >= 4) {
        p.paraWasIncompleteSet.add(gap.targetPara.idx);
        p.prevParaDoneSet.delete(gap.targetPara.idx);
      }
    }
    for (const ps of (stream.paraStatuses || [])) {
      const tp = ps.targetPara;
      if (!tp || tp.tokenCount < 4) continue;
      if (!ps.isDone) {
        p.paraWasIncompleteSet.add(tp.idx);
        p.prevParaDoneSet.delete(tp.idx);
      } else {
        const justFinished =
          p.enabled &&
          p.paraWasIncompleteSet.has(tp.idx) &&
          !p.prevParaDoneSet.has(tp.idx) &&
          p.lastTypingTs > 0 &&
          now - p.lastTypingTs < 12000;
        p.prevParaDoneSet.add(tp.idx);
        p.paraWasIncompleteSet.delete(tp.idx);
        if (justFinished) {
          clearClausePause();
          startParagraphRereadBeat(tp);
        }
      }
    }
  }

  function buildSlicedGhostText(tokens, cutIdx, prefixTrim, needsLeadingSpace) {
    const slice = tokens.slice(0, cutIdx + 1);
    const words = slice.map(t => typeof t === 'string' ? t : t.raw);
    let txt = words.join(' ');
    if (prefixTrim > 0) txt = txt.slice(prefixTrim);
    if (needsLeadingSpace && txt && !txt.startsWith(' ')) txt = ' ' + txt;
    return txt;
  }

  function applyReflectivePacing(ghostPlan) {
    const p = state.pace;
    if (!p.enabled || !ghostPlan || ghostPlan.mode !== 'inline' || !ghostPlan.expansionReq) {
      p.activeBeat = null;
      return null;
    }
    const tokens = ghostPlan.ghostTokens;
    if (!tokens || !tokens.length) {
      p.activeBeat = null;
      return null;
    }

    const now = Date.now();
    const paraIdx = ghostPlan.paraIdx;
    const firstTok = tokens[0];
    const firstIdx = typeof firstTok === 'object' && typeof firstTok.idx === 'number' ? firstTok.idx : -1;
    if (firstIdx < 0) {
      p.activeBeat = null;
      return null;
    }

    // 1. If a paragraph reread checkpoint is active and user moved to a different paragraph,
    //    gently hold back the next paragraph behind a clickable inline reread ring!
    if (p.rereadUntilTs > now && paraIdx !== p.rereadParaIdx) {
      const beat = {
        kind: 'reread',
        label: 'Reread',
        untilTs: p.rereadUntilTs,
        durationMs: p.rereadDurationMs,
        caretPos: ghostPlan.caretPos
      };
      p.activeBeat = beat;
      ensurePaceAnimationLoop();
      return beat;
    }

    // 2. Moved cursor to a new paragraph or jumped outside current clause window -> reveal fresh first clause immediately
    const movedElsewhere =
      p.horizonParaIdx !== paraIdx ||
      p.horizonEndTokenIdx < 0 ||
      firstIdx < p.horizonStartTokenIdx - 2 ||
      firstIdx > p.horizonEndTokenIdx + 4;

    if (movedElsewhere) {
      clearClausePause();
      const { endPos, boundaryKind } = pickClauseHorizon(tokens);
      const endTok = tokens[Math.max(0, endPos)];
      p.horizonParaIdx = paraIdx;
      p.horizonStartTokenIdx = firstIdx;
      p.horizonEndTokenIdx = endTok.idx;
      p.horizonBoundaryKind = boundaryKind;
      ghostPlan.expansionReq.expandedText = buildSlicedGhostText(
        tokens,
        endPos,
        ghostPlan.prefixTrim || 0,
        Boolean(ghostPlan.needsLeadingSpace)
      );
      ghostPlan.expansionReq.hasMoreAfterHorizon = endPos < tokens.length - 1;
      return null;
    }

    // 3. Currently inside a thinking pause beat between clauses
    if (p.pauseUntilTs > now) {
      // If the user kept typing ahead on their own (>= 2 words past pause anchor), unlock seamlessly
      if (p.pauseFromTokenIdx >= 0 && firstIdx >= p.pauseFromTokenIdx + 2) {
        clearClausePause();
        const { endPos, boundaryKind } = pickClauseHorizon(tokens);
        p.horizonStartTokenIdx = firstIdx;
        p.horizonEndTokenIdx = tokens[Math.max(0, endPos)].idx;
        p.horizonBoundaryKind = boundaryKind;
        ghostPlan.expansionReq.expandedText = buildSlicedGhostText(
          tokens,
          endPos,
          ghostPlan.prefixTrim || 0,
          Boolean(ghostPlan.needsLeadingSpace)
        );
        ghostPlan.expansionReq.hasMoreAfterHorizon = endPos < tokens.length - 1;
        return null;
      }
      const beat = {
        kind: p.pauseKind || 'clause',
        label: p.pauseLabel || 'Think',
        untilTs: p.pauseUntilTs,
        durationMs: p.pauseDurationMs,
        caretPos: ghostPlan.caretPos
      };
      p.activeBeat = beat;
      ensurePaceAnimationLoop();
      return beat;
    }

    // 4. User just finished typing the last word of the revealed clause and more tokens follow in this paragraph
    if (firstIdx > p.horizonEndTokenIdx) {
      const typedEnough = (p.horizonEndTokenIdx - p.horizonStartTokenIdx) >= 1 || p.horizonBoundaryKind === 'sentence';
      const typedRecently = p.lastTypingTs > 0 && (now - p.lastTypingTs) < 10000;
      const wasJustPausedHere = p.pauseFromTokenIdx === firstIdx;

      if (typedEnough && typedRecently && !wasJustPausedHere) {
        startClausePause(p.horizonBoundaryKind, firstIdx);
        const beat = {
          kind: p.pauseKind || 'clause',
          label: p.pauseLabel || 'Think',
          untilTs: p.pauseUntilTs,
          durationMs: p.pauseDurationMs,
          caretPos: ghostPlan.caretPos
        };
        p.activeBeat = beat;
        return beat;
      }

      // Pause completed (or user navigated here cleanly): advance horizon to the next clause!
      p.pauseFromTokenIdx = -1;
      const { endPos, boundaryKind } = pickClauseHorizon(tokens);
      p.horizonStartTokenIdx = firstIdx;
      p.horizonEndTokenIdx = tokens[Math.max(0, endPos)].idx;
      p.horizonBoundaryKind = boundaryKind;
      ghostPlan.expansionReq.expandedText = buildSlicedGhostText(
        tokens,
        endPos,
        ghostPlan.prefixTrim || 0,
        Boolean(ghostPlan.needsLeadingSpace)
      );
      ghostPlan.expansionReq.hasMoreAfterHorizon = endPos < tokens.length - 1;
      p.activeBeat = null;
      return null;
    }

    // 5. Still typing inside the active revealed clause -> slice strictly up to `horizonEndTokenIdx`
    let cutIdx = 0;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].idx <= p.horizonEndTokenIdx) cutIdx = i;
      else break;
    }
    ghostPlan.expansionReq.expandedText = buildSlicedGhostText(
      tokens,
      cutIdx,
      ghostPlan.prefixTrim || 0,
      Boolean(ghostPlan.needsLeadingSpace)
    );
    ghostPlan.expansionReq.hasMoreAfterHorizon = cutIdx < tokens.length - 1;
    p.activeBeat = null;
    return null;
  }

  function createInlinePaceRingEl(paceBeat, localLeft, localTop) {
    const remMs = Math.max(0, paceBeat.untilTs - Date.now());
    const frac = paceBeat.durationMs > 0 ? Math.min(1, remMs / paceBeat.durationMs) : 0;
    const secText = `${Math.max(1, Math.ceil(remMs / 1000))}s`;

    const el = document.createElement('div');
    el.className = `dm-pace-ring${paceBeat.kind === 'reread' ? ' is-reread' : ''}`;
    el.style.left = `${localLeft}px`;
    el.style.top = `${localTop}px`;
    el.title = 'Thinking beat — click or press Alt+Space to reveal next phrase early';

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('class', 'dm-ring-track');
    track.setAttribute('cx', '8');
    track.setAttribute('cy', '8');
    track.setAttribute('r', '5.5');
    const arc = document.createElementNS(SVG_NS, 'circle');
    arc.setAttribute('class', 'dm-ring-arc');
    arc.setAttribute('cx', '8');
    arc.setAttribute('cy', '8');
    arc.setAttribute('r', '5.5');
    arc.setAttribute('stroke-dasharray', PACE_RING_CIRCUMFERENCE.toFixed(3));
    arc.setAttribute('stroke-dashoffset', (PACE_RING_CIRCUMFERENCE * (1 - frac)).toFixed(2));
    svg.appendChild(track);
    svg.appendChild(arc);

    const lbl = document.createElement('span');
    lbl.textContent = paceBeat.label || 'Think';
    const dot = document.createElement('span');
    dot.textContent = '·';
    dot.style.opacity = '0.45';
    const sec = document.createElement('span');
    sec.className = 'dm-pace-ring-sec';
    sec.textContent = secText;

    el.appendChild(svg);
    el.appendChild(lbl);
    el.appendChild(dot);
    el.appendChild(sec);

    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      skipActivePaceBeat();
    });

    state.pace.activeRingProgress = arc;
    state.pace.activeRingSec = sec;
    ensurePaceAnimationLoop();
    return el;
  }

  /**
   * Compute exact page-local reflow geometry for expanding `exp.expandedText` inline right in
   * Google Docs' `<canvas>` — handles BOTH inline edits AND missing-paragraph gap expansions!
   */
  function computeExpansionLayout(stream, exp) {
    if (!exp || !exp.insertLine || !exp.canvasEl || !exp.pageRect) return null;
    const { insertLine, page, canvasEl, pageRect } = exp;
    const pageW = pageRect.width;
    const pageH = pageRect.height;
    if (pageW < 40 || pageH < 40) return null;

    const isMissingGap = Boolean(exp.isMissingGap);
    const { samePageLines, lineSet, paraWords } = isMissingGap
      ? { samePageLines: [insertLine], lineSet: new Set(), paraWords: [] }
      : collectParaLinesOnPage(stream, insertLine, exp.paraIdx ?? -1);

    const baseFont = getDominantBaseFont(paraWords, insertLine);
    const fontSize = parseCssFontSize(baseFont) || insertLine.line.fontSize || 15;
    const spaceW = Math.max(3, measureTextCached(baseFont, ' ') || fontSize * 0.28);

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
    let bodyLeftX = stream.bodyLeftX || 96;
    if (!isMissingGap && samePageLines.length >= 2) {
      const laterXs = samePageLines.slice(1).map(fl => fl.line.x).filter(x => x > 12 && x < pageW * 0.45);
      if (laterXs.length) bodyLeftX = Math.min(...laterXs);
    }
    const pageLines = page.lines || [];
    const maxRightX = Math.min(
      pageW - 22,
      Math.max(
        pageW - Math.max(72, bodyLeftX),
        ...(isMissingGap ? pageLines.slice(0, 40).map(l => l.x + l.w) : samePageLines.map(fl => fl.line.x + fl.line.w))
      )
    );

    const rawText = String(exp.expandedText || '');
    const hasExplicitLeadingSpace = rawText.startsWith(' ');
    const tokens = rawText.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;

    let curBaseY = isMissingGap && typeof exp.gapBaseY === 'number'
      ? exp.gapBaseY
      : (exp.isTrailingEmptyLine && typeof exp.trailingCaretBaseY === 'number'
        ? exp.trailingCaretBaseY
        : insertLine.line.baseY);
    const eraseStartX = isMissingGap ? 0 : Math.max(0, exp.insertStartX);
    const replaceExtraGap = exp.kind === 'replace' ? 4 : 0;
    let curX = exp.insertStartX + ((exp.noLeadingSpace && !hasExplicitLeadingSpace) ? 0 : spaceW + replaceExtraGap);
    if (typeof exp.caretLocalX === 'number' && Math.abs(exp.caretLocalX - exp.insertStartX) <= 6) {
      curX = Math.max(curX, exp.caretLocalX + 6);
    }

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
      const tokW = measureTextCached(baseFont, tok);
      const needSpace = segText.length > 0;
      const nextW = segW + (needSpace ? spaceW : 0) + tokW;

      if (segX + nextW > maxRightX && (segText.length > 0 || segX > bodyLeftX + 4)) {
        if (expandedSegs.length >= MAX_EXPAND_LINES - 1 && segText.length > 0) {
          const ell = ' …';
          const ellW = measureTextCached(baseFont, ell);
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
        segW = nextW;
        curX = segX + segW;
      }
    }
    flushSeg();

    // Collect real tail words strictly inside THIS paragraph on THIS page after `anchorWordIdx`
    const tailItems = [];
    if (!isMissingGap) {
      if (exp.splitRightSlice) {
        tailItems.push(exp.splitRightSlice);
      }
      const words = stream.words;
      for (let wi = exp.anchorWordIdx + 1; wi < words.length; wi++) {
        const w = words[wi];
        if (!lineSet.has(w.fl)) break;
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

    let origParaLastBaseY;
    let paraOrigBottom;
    let deltaY;
    let editLineTop;
    let editLineBottom;

    if (isMissingGap) {
      const gapStartBaseY = typeof exp.gapBaseY === 'number' ? exp.gapBaseY : insertLine.line.baseY;
      editLineTop = Math.max(0, Math.floor(gapStartBaseY - ascent - 4));
      editLineBottom = Math.ceil(gapStartBaseY + descent + 4);
      const hasBeforeSamePage = exp.beforeLine && exp.beforeLine.page.uid === page.uid;
      const shiftStartY = hasBeforeSamePage
        ? Math.max(editLineTop, Math.floor(exp.beforeLine.line.baseY - ascent - 4))
        : Math.ceil(gapStartBaseY + descent + 6);
      const neededBottom = Math.ceil(curBaseY + descent + 8);
      paraOrigBottom = shiftStartY;
      origParaLastBaseY = shiftStartY - descent - 4;
      deltaY = hasBeforeSamePage ? Math.max(0, neededBottom - shiftStartY) : 0;
    } else {
      origParaLastBaseY = samePageLines[samePageLines.length - 1].line.baseY;
      const newParaLastBaseY = Math.max(origParaLastBaseY, curBaseY);
      deltaY = Math.max(0, newParaLastBaseY - origParaLastBaseY);
      editLineTop = Math.max(0, Math.floor(insertLine.line.baseY - ascent - 4));
      editLineBottom = Math.ceil(insertLine.line.baseY + descent + 4);
      paraOrigBottom = Math.ceil(origParaLastBaseY + descent + 5);
    }

    let pageLastContentBottom = Math.ceil(Math.max(origParaLastBaseY, curBaseY) + descent + 6);
    if (pageLines.length) {
      for (const pl of pageLines) {
        const b = Math.ceil((pl.baseY || (pl.y + pl.h)) + descent + 4);
        if (b > pageLastContentBottom) pageLastContentBottom = b;
      }
    }

    return {
      key: exp.key,
      source: exp.source,
      kind: exp.kind,
      isMissingGap,
      pageUid: page.uid,
      paraIdx: exp.paraIdx ?? -1,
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
      expandedContentBottom: Math.ceil(curBaseY + descent + 6),
      pageLastContentBottom,
      deltaY,
      expandedSegs,
      blitRuns,
      reflowedWordMap,
      highlightFirstWord: Boolean(exp.highlightFirstWord),
      isTrailingEmptyLine: Boolean(exp.isTrailingEmptyLine),
      hasMoreAfterHorizon: Boolean(exp.hasMoreAfterHorizon),
      caretLocalX: typeof exp.caretLocalX === 'number' ? exp.caretLocalX : null,
      caretLocalTop: typeof exp.caretLocalTop === 'number' ? exp.caretLocalTop : null,
      caretLocalH: typeof exp.caretLocalH === 'number' ? exp.caretLocalH : null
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
    const neededBottom = Math.max(
      (layout.pageLastContentBottom || pageH) + curDeltaY + 12,
      (layout.expandedContentBottom || 0) + 12
    );
    const extraH = neededBottom > pageH ? Math.min(260, Math.ceil(neededBottom - pageH)) : 0;
    const totalH = pageH + extraH;
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    // Crop compositor canvas strictly to the dirty vertical band (10x-20x fewer GPU pixels!)
    const bandTop = Math.max(0, Math.floor(layout.editLineTop - 4));
    const bandBottom = curDeltaY > 0.5
      ? totalH
      : Math.min(totalH, Math.max(layout.paraOrigBottom, layout.expandedContentBottom) + 8);
    const bandH = Math.max(16, Math.ceil(bandBottom - bandTop));

    const targetW = Math.max(1, Math.round(pageW * dpr));
    const targetH = Math.max(1, Math.round(bandH * dpr));
    if (canvasOut.width !== targetW || canvasOut.height !== targetH) {
      canvasOut.width = targetW;
      canvasOut.height = targetH;
    }
    canvasOut.style.left = `${toX(layout.pageRect.left)}px`;
    canvasOut.style.top = `${toY(layout.pageRect.top + bandTop)}px`;
    canvasOut.style.width = `${pageW}px`;
    canvasOut.style.height = `${bandH}px`;

    const ctx = canvasOut.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, -bandTop * dpr);
    ctx.clearRect(0, bandTop, pageW, bandH);
    if (ease <= 0.002) return;

    const srcScaleX = kixCanvas.width / pageW;
    const srcScaleY = kixCanvas.height / pageH;

    // 1. Paint clean opaque paper ONLY over the modified portion of the edit line / gap & paragraph below
    //    (Always start AFTER the live blinking caret so the cursor is NEVER hidden!)
    let editClearX = layout.kind === 'replace'
      ? Math.min(pageW, layout.eraseStartX + 3.5)
      : Math.max(0, layout.eraseStartX + 1.5);
    if (typeof layout.caretLocalX === 'number' && Math.abs(layout.caretLocalX - layout.eraseStartX) <= 6) {
      editClearX = Math.max(editClearX, layout.caretLocalX + 3.5);
    }

    ctx.fillStyle = '#ffffff';
    if (layout.isMissingGap) {
      const clearTop = layout.editLineTop;
      const clearBot = Math.max(layout.paraOrigBottom + curDeltaY, layout.expandedContentBottom);
      const marginL = Math.max(0, layout.bodyLeftX - 24);
      const marginR = Math.min(pageW, layout.maxRightX + 24);
      if (clearBot > clearTop) {
        ctx.fillRect(
          curDeltaY > 0.5 ? 0 : marginL,
          clearTop,
          curDeltaY > 0.5 ? pageW : Math.max(0, marginR - marginL),
          clearBot - clearTop
        );
      }
    } else {
      if (!layout.isTrailingEmptyLine) {
        ctx.fillRect(editClearX, layout.editLineTop, Math.max(0, pageW - editClearX), Math.max(0, layout.editLineBottom - layout.editLineTop));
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
    }

    // 2. Shift the entire page bitmap BELOW this paragraph/gap down smoothly by `curDeltaY`
    const expandedParaBot = layout.paraOrigBottom + curDeltaY;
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
    //    Traffic-light palette: ORANGE for replace, GREEN for add/insert/suffix/missing-gap, monochrome ink for live typing ghost!
    const isTypingGhost = layout.source === 'cursor';
    const isReplaceExpand = !isTypingGhost && layout.kind === 'replace';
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

      drawRoundedRectPath(ctx, px, py, pw, ph, 2.5);
      ctx.fillStyle = isTypingGhost
        ? 'rgba(15, 23, 42, 0.035)'
        : isReplaceExpand
          ? 'rgba(234, 88, 12, 0.095)'
          : 'rgba(22, 163, 74, 0.095)';
      ctx.fill();

      if (!isTypingGhost) {
        ctx.fillStyle = isReplaceExpand ? 'rgba(234, 88, 12, 0.42)' : 'rgba(22, 163, 74, 0.42)';
        ctx.fillRect(px + 1, seg.baseY + Math.max(2, layout.descent * 0.45), Math.max(0, pw - 2), 1.25);
        if (si === 0) {
          ctx.fillStyle = isReplaceExpand ? 'rgba(234, 88, 12, 0.72)' : 'rgba(22, 163, 74, 0.72)';
          ctx.fillRect(px, py + 1, 1.5, Math.max(0, ph - 2));
        }
        ctx.fillStyle = isReplaceExpand ? 'rgba(194, 65, 12, 0.94)' : 'rgba(21, 128, 61, 0.94)';
        ctx.fillText(seg.text, seg.x, seg.baseY);
      } else if (si === 0 && layout.highlightFirstWord) {
        const m = /^(\s*\S+)([\s\S]*)$/.exec(seg.text);
        if (m) {
          const w1 = m[1];
          const rest = m[2];
          const w1Width = measureTextCached(layout.baseFont, w1);
          ctx.fillStyle = 'rgba(0, 0, 0, 0.64)';
          ctx.fillText(w1, seg.x, seg.baseY);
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
    if (isTypingGhost && layout.hasMoreAfterHorizon && layout.expandedSegs.length > 0) {
      const lastSeg = layout.expandedSegs[layout.expandedSegs.length - 1];
      const dotsX = lastSeg.x + lastSeg.w + 5;
      if (dotsX + 18 <= layout.maxRightX + 14) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.24)';
        ctx.fillText('···', dotsX, lastSeg.baseY);
      }
    }
    ctx.restore();

    // 5. Fail-safe transparent caret punch-through corridor so Google Docs' live blinking caret is NEVER hidden!
    if (
      typeof layout.caretLocalX === 'number' &&
      typeof layout.caretLocalTop === 'number' &&
      layout.caretLocalX <= editClearX + 2
    ) {
      ctx.clearRect(
        layout.caretLocalX - 1.5,
        layout.caretLocalTop - 1,
        4.5,
        (layout.caretLocalH || 19) + 2
      );
    }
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
    if (state.isHidden || state.viewMode !== 'live' || state.isMouseDown || hasActiveTextSelection()) return;
    if (!state.hoverTargets.length && !state.activeLayout) return;

    const anchor = ensureScrollAnchor();
    const hostRect = anchor ? anchor.host.getBoundingClientRect() : { left: 0, top: 0 };
    const mx = state.lastMouse.x - hostRect.left;
    const my = state.lastMouse.y - hostRect.top;

    let hit = null;
    for (const ht of state.hoverTargets) {
      const pad = ht.key === state.activeHoverKey ? 6 : 2;
      const left = ht.anchored ? ht.left : ht.left - hostRect.left;
      const top = ht.anchored ? ht.top : ht.top - hostRect.top;
      const right = ht.anchored ? ht.right : ht.right - hostRect.left;
      const bottom = ht.anchored ? ht.bottom : ht.bottom - hostRect.top;
      if (mx >= left - pad && mx <= right + pad && my >= top - pad && my <= bottom + pad) {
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

    if (state.activeHoverKey) {
      if (!state.hoverLeaveTimer) {
        state.hoverLeaveTimer = setTimeout(() => {
          state.hoverLeaveTimer = null;
          collapseHoverExpansionSmoothly();
        }, 90);
      }
      return;
    }

    // Pointer-safety for active cursor reflow: if user stops typing (>260ms) and moves mouse
    // into the displaced region to click there, collapse smoothly so clicks land on 100% real pixels!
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
   * Compute geometry for a missing-paragraph gap marker (`tickX`, `gapTop`, `refFl`, `gapBaseY`).
   */
  function resolveMissingGapPosition(gap, bodyLeftX, bodyFirstIndent) {
    const afterFl = gap.afterLine;
    const beforeFl = gap.beforeLine;
    const refFl = afterFl || beforeFl;
    if (!refFl) return null;
    const pitch = refFl.page.linePitch || 32;
    const bodyLeftScreenX = refFl.rect.left + (bodyLeftX || 96);
    const tickX = gap.targetPara.kind === 'body' ? bodyLeftScreenX + bodyFirstIndent : bodyLeftScreenX;

    let gapTop;
    let anchorPageFl = refFl;
    if (afterFl && beforeFl && beforeFl.page.uid === afterFl.page.uid) {
      const availGap = beforeFl.screenTop - afterFl.screenBottom;
      if (availGap >= pitch * 2.2) {
        gapTop = Math.round(afterFl.screenTop + pitch * (1.5 + gap.orderInGap));
      } else {
        gapTop = Math.max(afterFl.screenBottom + 4, Math.round((afterFl.screenBottom + beforeFl.screenTop) / 2 - 8));
      }
      gapTop = Math.min(gapTop, beforeFl.screenTop - 20);
      anchorPageFl = afterFl;
    } else if (afterFl) {
      gapTop = afterFl.screenTop + pitch * (1.5 + gap.orderInGap);
      if (gapTop > afterFl.rect.bottom - 50 && beforeFl) {
        gapTop = Math.max(beforeFl.rect.top + 36, beforeFl.screenTop - pitch);
        anchorPageFl = beforeFl;
      } else {
        anchorPageFl = afterFl;
      }
    } else {
      gapTop = Math.max(beforeFl.rect.top + 36, beforeFl.screenTop - pitch * (1 + gap.orderInGap));
      anchorPageFl = beforeFl;
    }

    const fz = anchorPageFl.line.fontSize || 15;
    const cH = Math.max(15, Math.round(fz * 1.15));
    const gapBaseY = (gapTop - anchorPageFl.rect.top) + Math.round(fz * 0.90);
    return {
      refFl: anchorPageFl,
      tickX,
      tickLocalX: tickX - anchorPageFl.rect.left,
      gapTop,
      gapBaseY,
      cH
    };
  }

  function renderLiveEdit() {
    try {
      renderLiveEditInner();
    } catch (err) {
      console.error('[DocMatica] renderLiveEdit error:', err);
      $nextBtn.textContent = 'Error';
      $nextBtn.title = String(err && err.message ? err.message : err);
    }
  }

  function renderLiveEditInner() {
    state.hoverTargets = [];
    state.visibleEdits = [];
    state.animBindings = [];
    if (state.isHidden || state.viewMode !== 'live' || !state.targetText) {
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
          if (state.lastDiag) {
            $nextBtn.title = `Waiting for canvas text (v${state.lastDiag.hookVersion}, canvases=${state.lastDiag.canvases}, fillText=${state.lastDiag.fillTextCalls}, clipped=${state.lastDiag.clippedOut})`;
          }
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
    const streamSig = `${lastSnapshotSeq}|${state.semanticLenient ? 1 : 0}|${state.targetText.length}|${state.targetText.slice(0, 32)}|${state.targetText.slice(-32)}`;
    let stream;
    if (cachedStreamObj && cachedStreamSig === streamSig && cachedStreamObj.flatLinesLen === flatLines.length) {
      // O(1) DP cache hit! Refresh live page rects in case editor scrolled slightly
      const rectByUid = new Map();
      for (const vp of validPages) rectByUid.set(vp.page.uid, vp);
      for (const fl of cachedStreamObj.bodyLines) {
        const vp = rectByUid.get(fl.page.uid);
        if (vp) {
          fl.rect = vp.rect;
          fl.canvasEl = vp.canvasEl;
          fl.screenTop = vp.rect.top + fl.line.y;
          fl.screenBottom = vp.rect.top + fl.line.y + fl.line.h;
        }
      }
      stream = cachedStreamObj;
    } else {
      stream = Engine.alignVisibleCanvasToBlueprint(flatLines, state.targetText, {
        semanticLenient: state.semanticLenient
      });
      stream.flatLinesLen = flatLines.length;
      cachedStreamSig = streamSig;
      cachedStreamObj = stream;
    }
    const {
      words,
      bodyLines,
      bodyLeftX,
      targetTokens,
      alignment,
      spans,
      paraStatuses,
      missingGaps,
      deleteBlockBadges
    } = stream;
    const { wordStates, wordTargetIdx } = alignment;

    const firstPageRect = validPages[0]?.rect;
    const pageRight = firstPageRect ? firstPageRect.right - 12 : window.innerWidth - 14;

    // Update live per-paragraph overrides for Preview & progress meter
    const liveMatchedTargets = new Set();
    for (let i = 0; i < words.length; i++) {
      if (wordStates[i] === 'matched' && wordTargetIdx[i] >= 0) {
        liveMatchedTargets.add(wordTargetIdx[i]);
      }
    }
    for (const ps of paraStatuses) {
      if (ps.isCompleteVisible) {
        const tp = ps.targetPara;
        const updatedTokens = [];
        for (let tj = tp.tokenStart; tj < tp.tokenEnd; tj++) {
          updatedTokens.push({
            state: liveMatchedTargets.has(tj) ? 'matched' : 'ghost',
            text: targetTokens[tj].raw
          });
        }
        state.liveParaOverrides.set(tp.idx, {
          stats: { matched: ps.matched, wrong: ps.wrong, missing: ps.missing, totalTarget: ps.totalTarget },
          updatedTokens
        });
      }
    }
    for (const gap of missingGaps) {
      const tp = gap.targetPara;
      const updatedTokens = [];
      for (let tj = tp.tokenStart; tj < tp.tokenEnd; tj++) {
        updatedTokens.push({ state: 'ghost', text: targetTokens[tj].raw });
      }
      state.liveParaOverrides.set(tp.idx, {
        stats: { matched: 0, wrong: 0, missing: tp.tokenCount, totalTarget: tp.tokenCount },
        updatedTokens
      });
    }
    updateLiveProgressMeter(stream);

    // Estimate document's actual body first-line indent purely geometrically from visible body paragraphs
    const bodyIndents = paraStatuses
      .filter(ps => ps.targetPara.kind === 'body' && ps.firstLine)
      .map(ps => Math.max(0, ps.firstLine.line.x - (bodyLeftX || 96)))
      .filter(dx => dx < 90)
      .sort((a, b) => a - b);
    const bodyFirstIndent = bodyIndents.length
      ? (bodyIndents[Math.floor(bodyIndents.length / 2)] >= 20 ? bodyIndents[Math.floor(bodyIndents.length / 2)] : 0)
      : 0;

    // 1. Track paragraph completions for quiet reread checkpoints & compute active cursor ghost
    trackParagraphCompletionsForReread(stream);
    const ghostPlan = computeCursorGhost(stream, edRect);
    const paceBeat = applyReflectivePacing(ghostPlan);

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

    // Helper: pick single-paragraph subset of insertTokens for clean expansion (never spill next para)
    function scopeInsertWordsForPreview(sp) {
      if (!sp.insertTokens || !sp.insertTokens.length) return sp.insertWords || [];
      const firstPara = typeof sp.insertTokens[0] === 'object' ? sp.insertTokens[0].paraIdx : -1;
      const out = [];
      for (let k = 0; k < sp.insertTokens.length; k++) {
        const tk = sp.insertTokens[k];
        if (k > 0 && typeof tk === 'object' && tk.isParaStart && tk.paraIdx !== firstPara) break;
        out.push(typeof tk === 'string' ? tk : tk.raw);
      }
      return out.length ? out : sp.insertWords;
    }

    // 2. Resolve the active in-canvas reflow expansion (hover takes priority, then live cursor typing / cursor-replace!)
    let expansionReq = null;
    if (!state.isMouseDown && !hasActiveTextSelection()) {
      if (state.activeHoverKey) {
        // Check regular spans first
        for (const sp of spans) {
          const key = makeSpanKey(sp);
          if (key !== state.activeHoverKey) continue;
          const editParaIdx = sp.insertTokens?.[0]?.paraIdx ?? -1;
          if (sp.type === 'replace' && sp.insertWords.length > 0) {
            const endW = words[sp.wordEnd];
            const previewWords = scopeInsertWordsForPreview(sp);
            if (endW && previewWords.length) {
              expansionReq = {
                key,
                source: 'hover',
                kind: 'replace',
                paraIdx: editParaIdx,
                page: endW.fl.page,
                canvasEl: endW.fl.canvasEl,
                pageRect: endW.fl.rect,
                anchorWordIdx: sp.wordEnd,
                insertLine: endW.fl,
                insertStartX: endW.x + endW.w,
                expandedText: previewWords.join(' '),
                noLeadingSpace: false,
                highlightFirstWord: false
              };
            }
          } else if (sp.type === 'suffix' && sp.insertWords.length > 0) {
            const w = words[sp.wordStart];
            if (w) {
              const suffixStr = sp.insertWords.length > 1
                ? `${sp.insertWords[0]} ${sp.insertWords.slice(1).join(' ')}`
                : sp.insertWords[0];
              expansionReq = {
                key,
                source: 'hover',
                kind: 'suffix',
                paraIdx: editParaIdx,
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
            const previewWords = scopeInsertWordsForPreview(sp);
            if (previewWords.length) {
              const firstInsPara = sp.insertTokens?.[0]?.paraIdx;
              const prevPara = sp.slot > 0 && wordTargetIdx[sp.slot - 1] >= 0 ? targetTokens[wordTargetIdx[sp.slot - 1]].paraIdx : -1;
              const nextPara = sp.slot < words.length && wordTargetIdx[sp.slot] >= 0 ? targetTokens[wordTargetIdx[sp.slot]].paraIdx : -1;
              const anchorBeforeNext =
                sp.slot < words.length &&
                words[sp.slot] &&
                (sp.slot === 0 ||
                  (firstInsPara !== undefined &&
                    nextPara === firstInsPara &&
                    (prevPara !== firstInsPara || words[sp.slot - 1].fl !== words[sp.slot].fl)));

              if (anchorBeforeNext) {
                const nextW = words[sp.slot];
                expansionReq = {
                  key,
                  source: 'hover',
                  kind: 'insert',
                  paraIdx: editParaIdx,
                  page: nextW.fl.page,
                  canvasEl: nextW.fl.canvasEl,
                  pageRect: nextW.fl.rect,
                  anchorWordIdx: sp.slot - 1,
                  insertLine: nextW.fl,
                  insertStartX: nextW.x,
                  expandedText: previewWords.join(' '),
                  noLeadingSpace: true,
                  highlightFirstWord: false
                };
              } else if (sp.slot > 0 && words[sp.slot - 1]) {
                const prevW = words[sp.slot - 1];
                expansionReq = {
                  key,
                  source: 'hover',
                  kind: 'insert',
                  paraIdx: editParaIdx,
                  page: prevW.fl.page,
                  canvasEl: prevW.fl.canvasEl,
                  pageRect: prevW.fl.rect,
                  anchorWordIdx: sp.slot - 1,
                  insertLine: prevW.fl,
                  insertStartX: prevW.x + prevW.w,
                  expandedText: previewWords.join(' '),
                  noLeadingSpace: false,
                  highlightFirstWord: false
                };
              } else if (words.length > 0) {
                const firstW = words[0];
                expansionReq = {
                  key,
                  source: 'hover',
                  kind: 'insert',
                  paraIdx: editParaIdx,
                  page: firstW.fl.page,
                  canvasEl: firstW.fl.canvasEl,
                  pageRect: firstW.fl.rect,
                  anchorWordIdx: -1,
                  insertLine: firstW.fl,
                  insertStartX: firstW.x,
                  expandedText: previewWords.join(' '),
                  noLeadingSpace: true,
                  highlightFirstWord: false
                };
              }
            }
          }
          break;
        }

        // Check missing-paragraph gap hover targets!
        if (!expansionReq) {
          for (const gap of missingGaps) {
            const gKey = makeGapKey(gap);
            if (gKey !== state.activeHoverKey) continue;
            const pos = resolveMissingGapPosition(gap, bodyLeftX, bodyFirstIndent);
            if (pos) {
              expansionReq = {
                key: gKey,
                source: 'hover',
                kind: 'missing-gap',
                isMissingGap: true,
                paraIdx: gap.targetPara.idx,
                page: pos.refFl.page,
                canvasEl: pos.refFl.canvasEl,
                pageRect: pos.refFl.rect,
                anchorWordIdx: gap.slot - 1,
                insertLine: pos.refFl,
                insertStartX: pos.tickLocalX,
                gapBaseY: pos.gapBaseY,
                beforeLine: gap.beforeLine,
                expandedText: gap.targetPara.text,
                noLeadingSpace: true,
                highlightFirstWord: false
              };
            }
            break;
          }
        }
      }

      if (!expansionReq && !paceBeat && !state.cursorCollapseByPointer && ghostPlan && (ghostPlan.mode === 'inline' || ghostPlan.mode === 'touching-replace')) {
        expansionReq = ghostPlan.expansionReq;
      }
    }

    const activeLayout = expansionReq ? computeExpansionLayout(stream, expansionReq) : null;
    state.activeLayout = activeLayout;

    // If a thinking/reread beat is holding back the next clause at the cursor, show the subtle inline ring!
    if (paceBeat && !activeLayout && paceBeat.caretPos) {
      const ringW = 78;
      const rawLeft = paceBeat.caretPos.left + 10;
      const clampedLeft = Math.max(edRect.left + 8, Math.min(pageRight - ringW, rawLeft));
      const caretH = paceBeat.caretPos.height || 18;
      const rawTop = paceBeat.caretPos.top + Math.round((caretH - 22) / 2);
      const ringEl = createInlinePaceRingEl(paceBeat, toX(clampedLeft), toY(rawTop));
      frag.appendChild(ringEl);
    } else {
      state.pace.activeRingProgress = null;
      state.pace.activeRingSec = null;
    }

    let expandCanvas = null;
    let shouldAnimateOpen = false;
    if (activeLayout) {
      // Reuse single persistent dirty-band GPU canvas (zero 14MB GPU allocation per keystroke!)
      expandCanvas = persistentExpandCanvas;
      frag.appendChild(expandCanvas);
      state.animCanvasEl = expandCanvas;

      const isInstantCursor = activeLayout.source === 'cursor' || activeLayout.source === 'cursor-replace';
      if (isInstantCursor) {
        stopExpansionAnim();
        state.animKey = activeLayout.key;
        state.animProgress = 1;
        state.animTarget = 1;
      } else if (state.animKey !== activeLayout.key) {
        state.animKey = activeLayout.key;
        state.animProgress = 0;
        state.animTarget = 1;
        shouldAnimateOpen = true;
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

    // Helper: compute vertical shift for elements belonging to paragraphs BELOW the expanded paragraph/gap on the same page
    function getLowerParaShiftY(fl) {
      if (!activeLayout || activeLayout.deltaY <= 0.5 || !fl) return 0;
      if (fl.page.uid !== activeLayout.pageUid) return 0;
      if (activeLayout.isMissingGap) {
        return fl.line.baseY >= activeLayout.paraOrigBottom ? activeLayout.deltaY : 0;
      }
      return fl.line.baseY > activeLayout.origParaLastBaseY + 2 ? activeLayout.deltaY : 0;
    }

    function getLowerBaseYShiftY(pageUid, localBaseY) {
      if (!activeLayout || activeLayout.deltaY <= 0.5) return 0;
      if (pageUid !== activeLayout.pageUid) return 0;
      if (activeLayout.isMissingGap) {
        return localBaseY >= activeLayout.paraOrigBottom ? activeLayout.deltaY : 0;
      }
      return localBaseY > activeLayout.origParaLastBaseY + 2 ? activeLayout.deltaY : 0;
    }

    const placedTags = [];
    function canPlaceTag(left, top, width) {
      return !placedTags.some(b =>
        Math.abs(b.top - top) < 14 && left < b.left + b.width + 6 && left + width + 6 > b.left
      );
    }

    let visibleEditCount = 0;

    // 3a. Left-margin per-paragraph progress badges (ONLY for paragraphs with remaining edits — no `✓` keeps!)
    const placedBadgeTops = [];
    const canPlaceBadge = (top) => !placedBadgeTops.some(t => Math.abs(t - top) < 16);

    for (const ps of paraStatuses) {
      if (ps.isDone) continue;
      const fl = ps.firstLine;
      if (!fl) continue;
      if (!isAnchored && (fl.screenBottom <= edRect.top || fl.screenTop >= edRect.bottom)) continue;
      const localTop = toY(fl.screenTop);
      if (!canPlaceBadge(localTop)) continue;
      placedBadgeTops.push(localTop);

      const badge = document.createElement('div');
      badge.className = 'dm-p-badge wip';
      badge.textContent = `${ps.pct}%`;
      badge.title = `${ps.targetPara.label} (${ps.pct}% matched) — click to copy updated paragraph`;
      const badgeMarginLeft = fl.rect ? Math.max(8, fl.rect.left + 12) : 14;
      badge.style.left = `${toX(badgeMarginLeft)}px`;
      badge.style.top = `${localTop}px`;
      badge.addEventListener('click', () => {
        navigator.clipboard?.writeText(ps.targetPara.text);
        showToast(`Copied updated ${ps.targetPara.label} ✓`);
      });
      const badgeShiftY = getLowerParaShiftY(fl);
      if (badgeShiftY > 0.5) {
        state.animBindings.push({ el: badge, dx: 0, dy: badgeShiftY, mode: 'shift' });
      }
      frag.appendChild(badge);
    }

    for (const db of deleteBlockBadges) {
      const fl = db.line;
      if (!fl) continue;
      if (!isAnchored && (fl.screenBottom <= edRect.top || fl.screenTop >= edRect.bottom)) continue;
      const localTop = toY(fl.screenTop);
      if (!canPlaceBadge(localTop)) continue;
      placedBadgeTops.push(localTop);

      const badge = document.createElement('div');
      badge.className = 'dm-p-badge del';
      badge.textContent = '− Del';
      badge.title = 'Remove this block';
      const badgeMarginLeft = fl.rect ? Math.max(8, fl.rect.left + 12) : 14;
      badge.style.left = `${toX(badgeMarginLeft)}px`;
      badge.style.top = `${localTop}px`;
      const badgeShiftY = getLowerParaShiftY(fl);
      if (badgeShiftY > 0.5) {
        state.animBindings.push({ el: badge, dx: 0, dy: badgeShiftY, mode: 'shift' });
      }
      frag.appendChild(badge);
    }

    // ONLY suppress a wrong word's red box for the exact word actively being typed or virtually split at the caret!
    const isActiveTypingWord = (idx) =>
      ghostPlan && ghostPlan.activeTypingWordIdx === idx;
    const isSkippedCursorWord = (idx) =>
      ghostPlan && ghostPlan.skipWordIdx === idx;

    const missingGapSlots = new Set(missingGaps.map(g => g.slot));

    // 3b. Render edit marks (distinct delete vs replace vs insert/suffix) + bind smooth lockstep shifts!
    for (const sp of spans) {
      const spanKey = makeSpanKey(sp);
      const isHovered = state.activeHoverKey === spanKey;

      if (sp.type === 'replace' || sp.type === 'delete') {
        visibleEditCount++;
        const isReplace = sp.type === 'replace';

        const spanWords = [];
        for (let wi = sp.wordStart; wi <= sp.wordEnd; wi++) {
          if (isActiveTypingWord(wi) || isSkippedCursorWord(wi)) continue;
          spanWords.push(words[wi]);
        }
        if (!spanWords.length) continue;

        const inReflowTail = activeLayout && spanWords.some(w => activeLayout.reflowedWordMap.has(w));

        const origGroups = [];
        for (const w of spanWords) {
          const last = origGroups[origGroups.length - 1];
          if (last && last.fl === w.fl) last.words.push(w);
          else origGroups.push({ fl: w.fl, words: [w] });
        }

        let firstBoxForSpan = null;
        let lastBoxInfo = null;
        const lowerShiftY = getLowerParaShiftY(origGroups[0].fl);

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
                activeLayout.key === `cursor-rep:${sp.wordEnd}`));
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
            const labelTxt = formatPreviewSnippet(scopeInsertWordsForPreview(sp), 5);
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
      } else if (sp.type === 'insert' || sp.type === 'suffix' || sp.type === 'join') {
        const slot = sp.slot;
        // If this entire insert slot is ONLY whole missing paragraph(s), let the missing-gap renderer place '+' cleanly!
        if (sp.type === 'insert' && missingGapSlots.has(slot)) {
          const prevTargetIdx = slot > 0 ? wordTargetIdx[slot - 1] : -1;
          const prevParaIdx = prevTargetIdx >= 0 ? targetTokens[prevTargetIdx].paraIdx : -1;
          const hasSameParaTokens = sp.insertTokens.some(tk => tk.paraIdx === prevParaIdx);
          if (!hasSameParaTokens) continue;
        }

        visibleEditCount++;
        let cx = 0, cTop = 0, cH = 16;
        let anchorWord = null;
        let anchorFl = null;
        let inlineCharText = '';

        if (sp.type === 'join' && words[sp.wordStart] && words[sp.wordEnd]) {
          const lw = words[sp.wordStart];
          const rw = words[sp.wordEnd];
          anchorWord = lw;
          anchorFl = lw.fl;
          const sameLine = lw.fl === rw.fl;
          cx = sameLine
            ? lw.fl.rect.left + (lw.x + lw.w + rw.x) / 2 - 3
            : lw.fl.rect.left + lw.x + lw.w + 0.5;
          cTop = lw.fl.rect.top + lw.y - 1;
          cH = lw.h + 2;
          inlineCharText = '-';
        } else if (sp.type === 'suffix' && words[sp.wordStart]) {
          anchorWord = words[sp.wordStart];
          anchorFl = anchorWord.fl;
          cx = anchorFl.rect.left + anchorWord.x + anchorWord.w + 0.5;
          cTop = anchorFl.rect.top + anchorWord.y - 1;
          cH = anchorWord.h + 2;
          if (sp.insertWords.length === 1 && sp.insertWords[0].length <= 2) {
            inlineCharText = sp.insertWords[0];
          }
        } else {
          const firstInsPara = sp.insertTokens?.[0]?.paraIdx;
          const prevPara = slot > 0 && wordTargetIdx[slot - 1] >= 0 ? targetTokens[wordTargetIdx[slot - 1]].paraIdx : -1;
          const nextPara = slot < words.length && wordTargetIdx[slot] >= 0 ? targetTokens[wordTargetIdx[slot]].paraIdx : -1;
          const anchorBeforeNext =
            slot < words.length &&
            words[slot] &&
            (slot === 0 ||
              (firstInsPara !== undefined &&
                nextPara === firstInsPara &&
                (prevPara !== firstInsPara || words[slot - 1].fl !== words[slot].fl)));

          if (anchorBeforeNext) {
            anchorWord = words[slot];
            anchorFl = anchorWord.fl;
            cx = anchorFl.rect.left + anchorWord.x - 3;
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
        }

        if (!isAnchored && (cTop + cH <= edRect.top || cTop >= edRect.bottom)) continue;
        if (
          ((activeLayout && activeLayout.source === 'cursor') || paceBeat) &&
          ghostPlan?.caretPos &&
          Math.abs(cx - ghostPlan.caretPos.left) < 14 &&
          Math.abs(cTop - ghostPlan.caretPos.top) < 18
        ) continue;

        const localCx = toX(cx);
        const localCTop = toY(cTop);
        const isSpanExpanded = activeLayout && activeLayout.key === spanKey;
        let markEl;
        if (inlineCharText) {
          markEl = document.createElement('div');
          markEl.className = `dm-ins-char${isHovered ? ' dm-hovered' : ''}${isSpanExpanded ? ' dm-expanded' : ''}`;
          markEl.textContent = inlineCharText;
          markEl.style.left = `${localCx}px`;
          markEl.style.top = `${localCTop}px`;
          markEl.style.height = `${Math.max(14, cH)}px`;
          markEl.style.fontFamily = anchorWord?.font ? anchorWord.font.replace(/^[\d.]+px\s*/, '') : 'inherit';
          markEl.style.fontSize = `${Math.max(12, Math.round(anchorWord?.fontSize || anchorFl?.line?.fontSize || 15))}px`;
        } else {
          markEl = document.createElement('div');
          markEl.className = `dm-ins-tick${isHovered ? ' dm-hovered' : ''}${isSpanExpanded ? ' dm-expanded' : ''}`;
          markEl.style.left = `${localCx}px`;
          markEl.style.top = `${localCTop}px`;
          markEl.style.height = `${Math.max(13, cH)}px`;
        }

        const rfTick = activeLayout && anchorWord ? activeLayout.reflowedWordMap.get(anchorWord) : null;
        const tickLowerShiftY = getLowerParaShiftY(anchorFl);
        if (rfTick) {
          state.animBindings.push({ el: markEl, dx: rfTick.dstX - rfTick.srcX, dy: rfTick.dstBaseY - rfTick.srcBaseY, mode: 'shift' });
        } else if (tickLowerShiftY > 0.5) {
          state.animBindings.push({ el: markEl, dx: 0, dy: tickLowerShiftY, mode: 'shift' });
        }
        frag.appendChild(markEl);

        state.visibleEdits.push({ localLeft: localCx - 5, localTop: localCTop, width: 12, height: cH, kind: 'insert', anchored: isAnchored });
        const tickDx = rfTick ? rfTick.dstX - rfTick.srcX : 0;
        const tickDy = rfTick ? rfTick.dstBaseY - rfTick.srcBaseY : tickLowerShiftY;
        if (!inlineCharText) {
          state.hoverTargets.push({
            key: spanKey,
            left: localCx + tickDx - 11,
            top: localCTop + tickDy - 12,
            right: localCx + tickDx + 11,
            bottom: localCTop + tickDy + cH + 4,
            kind: sp.type,
            anchored: isAnchored
          });
        }

        if (state.showAllTags && !isHovered) {
          const labelTxt = formatPreviewSnippet(sp.type === 'suffix' ? sp.insertWords : scopeInsertWordsForPreview(sp), 5);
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

    // 3c. Flag accidental double spaces between consecutive matched words on the same line
    for (let wi = 0; wi + 1 < words.length; wi++) {
      if (wordStates[wi] !== 'matched' || wordStates[wi + 1] !== 'matched') continue;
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

    // 3d. Render missing-paragraph insertion markers cleanly in the blank gap (with hover reflow preview!)
    for (const gap of missingGaps) {
      const pos = resolveMissingGapPosition(gap, bodyLeftX, bodyFirstIndent);
      if (!pos) continue;
      const { refFl, tickX, gapTop, gapBaseY, cH } = pos;
      if (!isAnchored && (gapTop + 18 <= edRect.top || gapTop >= edRect.bottom)) continue;

      visibleEditCount++;
      const gKey = makeGapKey(gap);
      const isHovered = state.activeHoverKey === gKey;
      const gapShiftY = (activeLayout && activeLayout.key === gKey) ? 0 : getLowerBaseYShiftY(refFl.page.uid, gapBaseY);

      const localGapTop = toY(gapTop);
      if (canPlaceBadge(localGapTop)) {
        placedBadgeTops.push(localGapTop);
        const badge = document.createElement('div');
        badge.className = 'dm-p-badge wip';
        badge.textContent = '0%';
        badge.title = `Missing ${gap.targetPara.label} — hover + to preview, click blank space to type, or click badge to copy`;
        const badgeMarginLeft = refFl.rect ? Math.max(8, refFl.rect.left + 12) : 14;
        badge.style.left = `${toX(badgeMarginLeft)}px`;
        badge.style.top = `${localGapTop}px`;
        badge.addEventListener('click', () => {
          navigator.clipboard?.writeText(gap.targetPara.text);
          showToast(`Copied ${gap.targetPara.label} ✓`);
        });
        if (gapShiftY > 0.5) {
          state.animBindings.push({ el: badge, dx: 0, dy: gapShiftY, mode: 'shift' });
        }
        frag.appendChild(badge);
      }

      const hideTick =
        (activeLayout &&
          activeLayout.source === 'cursor' &&
          activeLayout.isMissingGap &&
          activeLayout.paraIdx === gap.targetPara.idx) ||
        (paceBeat && ghostPlan?.paraIdx === gap.targetPara.idx);

      const localTickX = toX(tickX);
      if (!hideTick) {
        const isGapExpanded = activeLayout && activeLayout.key === gKey;
        const tick = document.createElement('div');
        tick.className = `dm-ins-tick${isHovered ? ' dm-hovered' : ''}${isGapExpanded ? ' dm-expanded' : ''}`;
        tick.style.left = `${localTickX}px`;
        tick.style.top = `${localGapTop}px`;
        tick.style.height = `${cH}px`;
        if (gapShiftY > 0.5) {
          state.animBindings.push({ el: tick, dx: 0, dy: gapShiftY, mode: 'shift' });
        }
        frag.appendChild(tick);

        state.hoverTargets.push({
          key: gKey,
          left: localTickX - 12,
          top: localGapTop + gapShiftY - 12,
          right: localTickX + 12,
          bottom: localGapTop + gapShiftY + cH + 4,
          kind: 'missing-gap',
          anchored: isAnchored
        });
      }

      state.visibleEdits.push({ localLeft: localTickX - 5, localTop: localGapTop, width: 12, height: cH, kind: 'insert', anchored: isAnchored });
      if (state.showAllTags && !hideTick && !isHovered) {
        const wordsPreview = Engine.tokenizeWords(gap.targetPara.text).map(w => w.raw);
        const labelTxt = `Add ${gap.targetPara.label}: ${formatPreviewSnippet(wordsPreview, 5)}`;
        const estW = Math.min(280, labelTxt.length * 6.2 + 12);
        const hLeft = Math.max(edRect.left + 8, Math.min(pageRight - estW, tickX));
        const hTop = gapTop - 16;
        if ((isAnchored || hTop > edRect.top + 2) && canPlaceTag(hLeft, hTop, estW)) {
          placedTags.push({ left: hLeft, top: hTop, width: estW });
          const tag = document.createElement('div');
          tag.className = 'dm-interline';
          tag.textContent = labelTxt;
          tag.style.left = `${toX(hLeft)}px`;
          tag.style.top = `${toY(hTop)}px`;
          if (gapShiftY > 0.5) {
            state.animBindings.push({ el: tag, dx: 0, dy: gapShiftY, mode: 'shift' });
          }
          frag.appendChild(tag);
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
  }

  function updateLiveProgressMeter(stream) {
    if (state.fullBlueprint) {
      let matched = 0, total = 0;
      state.fullBlueprint.blocks.forEach((blk, idx) => {
        const ov = state.liveParaOverrides.get(idx);
        if (ov && ov.stats) {
          matched += ov.stats.matched;
          total += ov.stats.totalTarget;
        } else {
          matched += blk.stats.matched;
          total += blk.stats.totalTarget;
        }
      });
      const pct = total > 0 ? Math.min(100, Math.round((matched / total) * 100)) : 100;
      $fill.style.width = `${pct}%`;
      $pct.textContent = `${pct}%`;
    } else if (stream && stream.alignment) {
      const st = stream.alignment.stats;
      if (st.totalTarget > 0) {
        const vp = Math.min(100, Math.round((st.matched / st.totalTarget) * 100));
        $fill.style.width = `${vp}%`;
        $pct.textContent = `${vp}%`;
      }
    }
  }

  function computeCursorGhost(stream, edRect) {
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

    const { words, bodyLines, targetTokens, alignment, missingGaps, allowLeadSkip, allowTrailSkip } = stream;
    const cursorMidY = cRect.top + cRect.height / 2;

    // 1. Find the visible text line matching the caret's vertical center
    let hitLine = null;
    let bestDy = Infinity;
    for (const fl of bodyLines) {
      const midY = (fl.screenTop + fl.screenBottom) / 2;
      const dy = Math.abs(midY - cursorMidY);
      if (dy < Math.max(12, fl.line.h * 0.85) && dy < bestDy) {
        bestDy = dy;
        hitLine = fl;
      }
    }

    // 2. If caret is on a BLANK LINE, check missing-paragraph gaps FIRST, then trailing blank line!
    if (!hitLine) {
      for (const gap of missingGaps) {
        const afterFl = gap.afterLine;
        const beforeFl = gap.beforeLine;
        const refFl = afterFl || beforeFl;
        if (!refFl) continue;
        const pitch = refFl.page.linePitch || 32;
        const minY = afterFl ? (afterFl.screenBottom - 2) : (beforeFl.screenTop - pitch * 4.5);
        const maxY = beforeFl ? (beforeFl.screenTop + 4) : (afterFl.screenBottom + pitch * 4.5);
        if (cursorMidY >= minY && cursorMidY <= maxY) {
          const pageRect = refFl.rect;
          const caretLocalX = cRect.left - pageRect.left;
          const gapBaseY = (cRect.top - pageRect.top) + cRect.height * 0.80;
          const gapTokens = targetTokens.slice(gap.targetPara.tokenStart, gap.targetPara.tokenEnd);
          return {
            mode: 'inline',
            paraIdx: gap.targetPara.idx,
            rawLen: gap.targetPara.text.length,
            ghostTokens: gapTokens,
            prefixTrim: 0,
            needsLeadingSpace: false,
            caretPos: { left: cRect.left, top: cRect.top, height: cRect.height },
            skipWordIdx: -1,
            activeTypingWordIdx: -1,
            expansionReq: {
              key: `cursor:${gap.targetPara.idx}:gap`,
              source: 'cursor',
              kind: 'missing-gap',
              isMissingGap: true,
              paraIdx: gap.targetPara.idx,
              page: refFl.page,
              canvasEl: refFl.canvasEl,
              pageRect,
              anchorWordIdx: gap.slot - 1,
              insertLine: refFl,
              insertStartX: caretLocalX + 1.5,
              gapBaseY,
              beforeLine: beforeFl,
              expandedText: gap.targetPara.text,
              noLeadingSpace: true,
              highlightFirstWord: true
            }
          };
        }
      }

      // Check if caret is on a blank line right below a line whose slot has missing tokens
      let prevLine = null;
      for (const fl of bodyLines) {
        if (fl.screenBottom <= cursorMidY + 4) prevLine = fl;
        else break;
      }
      if (prevLine) {
        const pitch = prevLine.page.linePitch || 32;
        const dy = cursorMidY - ((prevLine.screenTop + prevLine.screenBottom) / 2);
        if (dy > pitch * 0.45 && dy < pitch * 2.4) {
          const prevLineIdx = bodyLines.indexOf(prevLine);
          let endSlot = 0;
          for (let i = 0; i < words.length; i++) {
            if (words[i].bodyLineIdx <= prevLineIdx) endSlot = i + 1;
          }
          const ghost = Engine.getCursorGhostFromAlignment(words, alignment, endSlot, false, {
            onBlankLine: true,
            targetTokens
          });
          if (ghost && ghost.ghostText && !ghost.hasWrongImmediatelyAhead) {
            const pageRect = prevLine.rect;
            const caretLocalX = cRect.left - pageRect.left;
            const trailingCaretBaseY = (cRect.top - pageRect.top) + cRect.height * 0.80;
            const nextFl = prevLineIdx + 1 < bodyLines.length ? bodyLines[prevLineIdx + 1] : null;
            const isSeparatePara =
              ghost.ghostParaIdx >= 0 &&
              endSlot > 0 &&
              alignment.wordTargetIdx[endSlot - 1] >= 0 &&
              targetTokens[alignment.wordTargetIdx[endSlot - 1]]?.paraIdx !== ghost.ghostParaIdx;
            return {
              mode: 'inline',
              paraIdx: ghost.ghostParaIdx,
              rawLen: ghost.ghostText.length,
              ghostTokens: ghost.ghostTokens || [],
              prefixTrim: ghost.prefixTrim || 0,
              needsLeadingSpace: !ghost.noLeadingSpace,
              caretPos: { left: cRect.left, top: cRect.top, height: cRect.height },
              skipWordIdx: -1,
              activeTypingWordIdx: -1,
              expansionReq: {
                key: `cursor:${ghost.ghostParaIdx}:blank:${endSlot}`,
                source: 'cursor',
                kind: isSeparatePara ? 'missing-gap' : 'cursor',
                isMissingGap: isSeparatePara,
                paraIdx: ghost.ghostParaIdx,
                page: prevLine.page,
                canvasEl: prevLine.canvasEl,
                pageRect,
                anchorWordIdx: endSlot - 1,
                insertLine: prevLine,
                insertStartX: caretLocalX + 1.5,
                gapBaseY: trailingCaretBaseY,
                beforeLine: isSeparatePara ? nextFl : null,
                expandedText: ghost.ghostText,
                noLeadingSpace: true,
                highlightFirstWord: true,
                isTrailingEmptyLine: !isSeparatePara,
                trailingCaretBaseY
              }
            };
          }
        }
      }
      return null;
    }

    // 3. Caret is on an existing text line `hitLine` — locate exact `cursorSlot` in the flat word stream!
    const localCursorX = cRect.left - hitLine.rect.left;
    const hitBodyLineIdx = bodyLines.indexOf(hitLine);
    let cursorSlot = 0;
    let touchedWord = false;
    let splitWordIdx = -1;

    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w.bodyLineIdx < hitBodyLineIdx) {
        cursorSlot = i + 1;
      } else if (w.bodyLineIdx === hitBodyLineIdx) {
        const wLeft = w.x;
        const wRight = w.x + w.w;
        if (localCursorX >= wRight - 1.5) {
          cursorSlot = i + 1;
          touchedWord = (localCursorX - wRight) <= 3.0;
        } else if (localCursorX > wLeft + Math.min(3.5, w.w * 0.3) && localCursorX < wRight - 1.5) {
          splitWordIdx = i;
          cursorSlot = i + 1;
          touchedWord = true;
          break;
        } else {
          break;
        }
      } else {
        break;
      }
    }

    // Virtual cursor-split when caret sits strictly inside a glued word (e.g. "cos|In" or "essay,|I")
    let evalWords = words;
    let evalAlignment = alignment;
    if (splitWordIdx >= 0 && alignment.wordStates[splitWordIdx] === 'wrong') {
      const sw = words[splitWordIdx];
      const relX = localCursorX - sw.x;
      measureCtx.font = sw.font || hitLine.line.font || '15px Arial';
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
        evalWords = [
          ...words.slice(0, splitWordIdx),
          makeVirtWord(leftTxt),
          makeVirtWord(rightTxt),
          ...words.slice(splitWordIdx + 1)
        ];
        evalAlignment = Engine.alignWordStreamAffine(evalWords, targetTokens, {
          allowLeadSkip,
          allowTrailSkip
        });
        cursorSlot = splitWordIdx + 1;
        touchedWord = true;
      }
    }

    const beforeNextParaWord =
      cursorSlot < evalWords.length &&
      evalWords[cursorSlot].fl === hitLine &&
      (cursorSlot === 0 || evalWords[cursorSlot - 1].fl !== hitLine);

    const ghost = Engine.getCursorGhostFromAlignment(evalWords, evalAlignment, cursorSlot, touchedWord, {
      onBlankLine: false,
      beforeNextParaWord,
      targetTokens
    });

    const skipWordIdx =
      splitWordIdx >= 0 &&
      ghost &&
      ghost.ghostText &&
      !ghost.hasWrongImmediatelyAhead &&
      (evalAlignment.wordStates[splitWordIdx] === 'matched' || ghost.prefixTrim > 0)
        ? splitWordIdx
        : -1;
    const activeTypingWordIdx =
      ghost &&
      ghost.activeTypingWordIdx >= 0 &&
      splitWordIdx < 0 &&
      !ghost.hasWrongImmediatelyAhead
        ? ghost.activeTypingWordIdx
        : -1;

    if (!ghost || !ghost.ghostText) {
      return {
        mode: 'complete',
        paraIdx: ghost?.ghostParaIdx ?? -1,
        rawLen: 0,
        x: cRect.left,
        y: cRect.top,
        skipWordIdx: -1,
        activeTypingWordIdx: -1
      };
    }

    const pageRect = hitLine.rect;

    // If cursor is sitting directly next to an undeleted `replace` phrase (e.g. "both artists and histori|" or "or|"),
    // expand ONLY that compact replace span cleanly right AFTER the orange words, leaving a clear transparent corridor
    // over the blinking caret so it is NEVER hidden!
    if (ghost.hasWrongImmediatelyAhead) {
      const touchingReplaceSpan = (stream.spans || []).find(
        sp => sp.type === 'replace' && sp.insertWords.length > 0 && cursorSlot >= sp.wordStart && cursorSlot <= sp.wordEnd + 1
      );
      if (touchingReplaceSpan && words[touchingReplaceSpan.wordEnd]) {
        const endW = words[touchingReplaceSpan.wordEnd];
        const repPara = touchingReplaceSpan.insertTokens?.[0]?.paraIdx ?? ghost.ghostParaIdx;
        const caretOnSamePage = endW.fl.page.uid === hitLine.page.uid;
        return {
          mode: 'touching-replace',
          paraIdx: repPara,
          rawLen: 0,
          caretPos: { left: cRect.left, top: cRect.top, height: cRect.height },
          skipWordIdx: -1,
          activeTypingWordIdx: -1,
          expansionReq: {
            key: `cursor-rep:${touchingReplaceSpan.wordEnd}`,
            source: 'cursor-replace',
            kind: 'replace',
            paraIdx: repPara,
            page: endW.fl.page,
            canvasEl: endW.fl.canvasEl,
            pageRect: endW.fl.rect,
            anchorWordIdx: touchingReplaceSpan.wordEnd,
            insertLine: endW.fl,
            insertStartX: endW.x + endW.w,
            expandedText: touchingReplaceSpan.insertWords.join(' '),
            noLeadingSpace: false,
            highlightFirstWord: false,
            caretLocalX: caretOnSamePage ? (cRect.left - endW.fl.rect.left) : null,
            caretLocalTop: caretOnSamePage ? (cRect.top - endW.fl.rect.top) : null,
            caretLocalH: caretOnSamePage ? cRect.height : null
          }
        };
      }
      if (
        splitWordIdx < 0 &&
        ghost.replaceEndWordIdx >= 0 &&
        ghost.rawGhostWords &&
        ghost.rawGhostWords.length > 0 &&
        words[ghost.replaceEndWordIdx]
      ) {
        const endW = words[ghost.replaceEndWordIdx];
        const caretOnSamePage = endW.fl.page.uid === hitLine.page.uid;
        return {
          mode: 'touching-replace',
          paraIdx: ghost.ghostParaIdx,
          rawLen: 0,
          caretPos: { left: cRect.left, top: cRect.top, height: cRect.height },
          skipWordIdx: -1,
          activeTypingWordIdx: -1,
          expansionReq: {
            key: `cursor-rep:${ghost.replaceEndWordIdx}`,
            source: 'cursor-replace',
            kind: 'replace',
            paraIdx: ghost.ghostParaIdx,
            page: endW.fl.page,
            canvasEl: endW.fl.canvasEl,
            pageRect: endW.fl.rect,
            anchorWordIdx: ghost.replaceEndWordIdx,
            insertLine: endW.fl,
            insertStartX: endW.x + endW.w,
            expandedText: ghost.rawGhostWords.join(' '),
            noLeadingSpace: false,
            highlightFirstWord: false,
            caretLocalX: caretOnSamePage ? (cRect.left - endW.fl.rect.left) : null,
            caretLocalTop: caretOnSamePage ? (cRect.top - endW.fl.rect.top) : null,
            caretLocalH: caretOnSamePage ? cRect.height : null
          }
        };
      }
      return null;
    }

    // Build real in-canvas reflow expansion descriptor anchored directly to the blinking caret!
    const caretLocalX = cRect.left - pageRect.left;
    const caretLocalTop = cRect.top - pageRect.top;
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

    return {
      mode: 'inline',
      paraIdx: ghost.ghostParaIdx,
      rawLen: ghost.ghostText.length,
      ghostTokens: ghost.ghostTokens || [],
      prefixTrim: ghost.prefixTrim || 0,
      needsLeadingSpace: !ghost.noLeadingSpace,
      caretPos: { left: cRect.left, top: cRect.top, height: cRect.height },
      skipWordIdx,
      activeTypingWordIdx,
      expansionReq: {
        key: `cursor:${ghost.ghostParaIdx}:${anchorWordIdx}`,
        source: 'cursor',
        kind: 'cursor',
        paraIdx: ghost.ghostParaIdx,
        page: hitLine.page,
        canvasEl: hitLine.canvasEl,
        pageRect,
        anchorWordIdx,
        insertLine: hitLine,
        insertStartX: caretLocalX + 1.5,
        expandedText: ghost.ghostText,
        noLeadingSpace: true,
        highlightFirstWord: true,
        splitRightSlice,
        caretLocalX,
        caretLocalTop,
        caretLocalH: cRect.height
      }
    };
  }

  function jumpToNextEdit() {
    skipActivePaceBeat(true);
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
      showToast(target.kind === 'insert' ? 'Click at + and type' : 'Select red text and delete');
    } else {
      const ed = document.querySelector('.kix-appview-editor');
      if (ed) {
        ed.scrollBy({ top: 380, behavior: 'smooth' });
        showToast('Scrolling down for next edit…');
      }
    }
  }

  /**
   * Render Mode 2 (100% Opaque Clean Updated View — hides `✓` tags on completed paragraphs).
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
      if (ov && ov.stats && ov.updatedTokens) {
        stats = ov.stats;
        tokens = ov.updatedTokens;
        status = stats.wrong === 0 && stats.missing === 0 && !blk.isMoved ? 'complete' : blk.isMoved ? 'moved' : 'active';
      }
      const pctBlk = stats.totalTarget > 0 ? Math.round((stats.matched / stats.totalTarget) * 100) : 0;
      const tagClass = blk.isMoved ? 'move' : 'wip';
      const tagText = blk.isMoved ? 'Move' : `${pctBlk}%`;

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
    invalidateStreamCache();
    state.liveParaOverrides.clear();
    const src = state.modelText || extractModelChunkFallback();
    if (!src || !state.targetText) return;
    state.modelText = src;
    state.fullBlueprint = Engine.buildFullDocBlueprint(src, state.targetText, {
      semanticLenient: state.semanticLenient
    });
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
    if (state.isHidden) {
      clearLiveLayers();
      $hoverRoot.innerHTML = '';
      hideUpdatedSheets();
      return;
    }
    if (state.viewMode === 'live') {
      hideUpdatedSheets();
      renderLiveEdit();
    } else if (state.viewMode === 'updated') {
      clearLiveLayers();
      $hoverRoot.innerHTML = '';
      if ($rereadPill) $rereadPill.classList.remove('show');
      renderUpdatedView();
    } else {
      clearLiveLayers();
      $hoverRoot.innerHTML = '';
      if ($rereadPill) $rereadPill.classList.remove('show');
      hideUpdatedSheets();
    }
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    if (mode !== 'real') state.lastActiveViewMode = mode;
    shadow.querySelectorAll('#dm-view-seg button').forEach(b => b.classList.toggle('on', b.dataset.v === mode));
    if (!state.isHidden && mode === 'live') requestCanvasSnapshot();
    renderCurrentMode();
  }

  function setHidden(hidden, persist = true) {
    const nextHidden = Boolean(hidden);
    if (nextHidden && !state.isHidden && state.viewMode !== 'real') {
      state.lastActiveViewMode = state.viewMode;
    }
    state.isHidden = nextHidden;
    if ($bar) $bar.classList.toggle('dm-hidden', nextHidden);
    if (nextHidden) {
      $movesPop.classList.remove('open');
      $modalRoot.innerHTML = '';
      $toast.classList.remove('show');
      if ($rereadPill) $rereadPill.classList.remove('show');
      clearClausePause();
      clearRereadBeat();
      state.activeHoverKey = null;
      state.activeHoverKind = null;
      if (state.hoverLeaveTimer) {
        clearTimeout(state.hoverLeaveTimer);
        state.hoverLeaveTimer = null;
      }
      clearLiveLayers();
      $hoverRoot.innerHTML = '';
      hideUpdatedSheets();
    } else {
      const restoreMode = state.viewMode === 'real' ? (state.lastActiveViewMode || 'live') : state.viewMode;
      setViewMode(restoreMode);
      updateCadenceIndicator();
    }
    if (persist) {
      Storage.set(STORAGE_KEY_HIDDEN, nextHidden);
    }
  }

  /**
   * Inject a native-styled "Diagram" item directly under "Linked objects" inside Google Docs'
   * Tools dropdown menu so the user can hide the floating toolbar (`×`) and reopen it cleanly.
   */
  const MENU_LABEL_SKIP_SEL =
    '.goog-menuitem-mnemonic-separator, .goog-menuitem-accel, .goog-submenu-arrow, .goog-menuitem-icon, .docs-icon, .docs-new-badge, .docs-action-badge, svg';

  function createDiagramIconSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.opacity = '0.92';
    svg.style.verticalAlign = 'middle';
    const rects = [
      { x: '3.5', y: '3.5', width: '7', height: '5.5', rx: '1' },
      { x: '13.5', y: '15', width: '7', height: '5.5', rx: '1' },
      { x: '3.5', y: '15', width: '7', height: '5.5', rx: '1' }
    ];
    for (const r of rects) {
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', r.x);
      rect.setAttribute('y', r.y);
      rect.setAttribute('width', r.width);
      rect.setAttribute('height', r.height);
      rect.setAttribute('rx', r.rx);
      svg.appendChild(rect);
    }
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M7 9v6M7 12h10v3');
    svg.appendChild(path);
    return svg;
  }

  function extractCleanText(node, skipSel) {
    let out = '';
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.textContent || '';
      } else if (child.nodeType === Node.ELEMENT_NODE && !child.matches(skipSel)) {
        out += extractCleanText(child, skipSel);
      }
    }
    return out;
  }

  function getMenuItemCleanLabel(el) {
    const labelEl = el.querySelector('.goog-menuitem-label') || el.querySelector('.goog-menuitem-content') || el;
    return extractCleanText(labelEl, MENU_LABEL_SKIP_SEL)
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s*\([a-z0-9]+\)\s*$/i, '')
      .trim();
  }

  function matchesMenuItemName(el, nameRegex) {
    const clean = getMenuItemCleanLabel(el);
    if (nameRegex.test(clean)) return true;
    const labelEl = el.querySelector('.goog-menuitem-label');
    const aria = ((labelEl && labelEl.getAttribute('aria-label')) || el.getAttribute('aria-label') || '')
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!aria) return false;
    const strippedAria = aria.replace(/\s+[a-z0-9]$/i, '').trim();
    return nameRegex.test(aria) || nameRegex.test(strippedAria);
  }

  function closeDocsToolsMenu(menuEl) {
    try {
      const fireEsc = (target) => {
        if (!target) return;
        target.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          keyCode: 27,
          which: 27,
          bubbles: true,
          cancelable: true
        }));
      };
      fireEsc(menuEl);
      fireEsc(document.activeElement);
      fireEsc(document);
    } catch (_) {}
    setTimeout(() => {
      try {
        if (menuEl && getComputedStyle(menuEl).display !== 'none') {
          const backdrop = document.getElementById('docs-editor') || document.body;
          if (backdrop) {
            backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
          }
        }
      } catch (_) {}
      setTimeout(() => {
        try {
          if (menuEl && getComputedStyle(menuEl).display !== 'none') {
            menuEl.style.display = 'none';
            const toolsBtn = document.getElementById('docs-tools-menu');
            if (toolsBtn) {
              toolsBtn.classList.remove('goog-control-open', 'goog-control-hover', 'goog-control-active', 'docs-menu-button-open-below');
              toolsBtn.setAttribute('aria-expanded', 'false');
            }
          }
        } catch (_) {}
      }, 25);
    }, 30);
  }

  function findToolsAnchorInMenu(menuEl) {
    const items = [...menuEl.querySelectorAll(':scope > [role="menuitem"], :scope > .goog-menuitem')].filter(
      el => !(el.dataset && el.dataset.docmaticaToolsEntry === '1')
    );
    if (!items.length) return null;

    // Prefer inserting right after "Linked objects"
    for (const el of items) {
      if (matchesMenuItemName(el, /^linked objects$/i)) {
        return { anchor: el, position: 'afterend' };
      }
    }

    // Confirm this really is the Tools menu before using fallback anchors
    let toolsSignatureHits = 0;
    let lineNumbersEl = null;
    let dictionaryEl = null;
    let wordCountEl = null;
    for (const el of items) {
      if (matchesMenuItemName(el, /^line numbers$/i)) { lineNumbersEl = el; toolsSignatureHits++; }
      else if (matchesMenuItemName(el, /^dictionary$/i)) { dictionaryEl = el; toolsSignatureHits++; }
      else if (matchesMenuItemName(el, /^word count$/i)) { wordCountEl = el; toolsSignatureHits++; }
      else if (matchesMenuItemName(el, /^(spelling and grammar|translate document|voice typing|preferences|compare documents)$/i)) {
        toolsSignatureHits++;
      }
    }
    const toolsBtn = document.getElementById('docs-tools-menu');
    const isActiveToolsPrimary =
      menuEl.classList.contains('shell-primary-menu') &&
      getComputedStyle(menuEl).display !== 'none' &&
      toolsBtn &&
      (toolsBtn.getAttribute('aria-expanded') === 'true' || toolsBtn.classList.contains('goog-control-open'));

    if (toolsSignatureHits >= 2 || isActiveToolsPrimary) {
      if (lineNumbersEl) return { anchor: lineNumbersEl, position: 'afterend' };
      if (dictionaryEl) return { anchor: dictionaryEl, position: 'beforebegin' };
      if (wordCountEl) return { anchor: wordCountEl, position: 'afterend' };
    }
    return null;
  }

  function enforceDiagramItemVisible(item) {
    if (!item) return;
    item.style.removeProperty('display');
    item.style.removeProperty('visibility');
    item.setAttribute('aria-hidden', 'false');
    item.setAttribute('aria-disabled', 'false');
    item.classList.remove('goog-menuitem-disabled');
  }

  function ensureDiagramInMenu(menuEl) {
    if (!menuEl) return false;
    const found = findToolsAnchorInMenu(menuEl);
    if (!found) return false;
    const { anchor, position } = found;

    const existing = menuEl.querySelector('[data-docmatica-tools-entry="1"]');
    if (existing) {
      enforceDiagramItemVisible(existing);
      if (position === 'afterend' && anchor.nextElementSibling !== existing) {
        anchor.insertAdjacentElement('afterend', existing);
      } else if (position === 'beforebegin' && anchor.previousElementSibling !== existing) {
        anchor.insertAdjacentElement('beforebegin', existing);
      }
      return true;
    }

    const item = anchor.cloneNode(true);
    item.removeAttribute('id');
    item.removeAttribute('aria-activedescendant');
    item.removeAttribute('aria-selected');
    item.classList.remove(
      'goog-menuitem-highlight',
      'goog-menuitem-hover',
      'goog-menuitem-disabled',
      'goog-menuitem-selected',
      'goog-option-selected'
    );
    enforceDiagramItemVisible(item);
    item.dataset.docmaticaToolsEntry = '1';
    item.setAttribute('role', 'menuitem');
    item.setAttribute('aria-label', 'Diagram');

    item.querySelectorAll('.goog-menuitem-accel, .docs-new-badge, .docs-action-badge, .goog-submenu-arrow').forEach(el => el.remove());

    const labelEl = item.querySelector('.goog-menuitem-label');
    if (labelEl) {
      labelEl.textContent = 'Diagram';
      labelEl.setAttribute('aria-label', 'Diagram');
    } else {
      const contentEl = item.querySelector('.goog-menuitem-content') || item;
      const preservedIcon = contentEl.querySelector('.goog-menuitem-icon, .docs-icon, [class*="menuitem-icon"]');
      const newLabel = document.createElement('span');
      newLabel.className = 'goog-menuitem-label';
      newLabel.setAttribute('aria-label', 'Diagram');
      newLabel.textContent = 'Diagram';
      if (preservedIcon) {
        contentEl.replaceChildren(preservedIcon, newLabel);
      } else {
        contentEl.replaceChildren(newLabel);
      }
    }

    const iconWrap = item.querySelector('.goog-menuitem-icon, .docs-icon, [class*="menuitem-icon"]');
    if (iconWrap) {
      const activeLabel = item.querySelector('.goog-menuitem-label');
      const rawInk = activeLabel ? getComputedStyle(activeLabel).color : '';
      const inkColor = rawInk && rawInk !== 'rgba(0, 0, 0, 0)' ? rawInk : '#444746';
      iconWrap.replaceChildren(createDiagramIconSvg());
      iconWrap.style.backgroundImage = 'none';
      iconWrap.style.display = 'inline-flex';
      iconWrap.style.alignItems = 'center';
      iconWrap.style.justifyContent = 'center';
      iconWrap.style.overflow = 'visible';
      iconWrap.style.color = inkColor;
    }

    const highlight = () => {
      menuEl.querySelectorAll('.goog-menuitem-highlight').forEach(el => {
        if (el !== item) el.classList.remove('goog-menuitem-highlight');
      });
      item.classList.add('goog-menuitem-highlight');
    };
    item.addEventListener('mouseenter', highlight);
    item.addEventListener('mousemove', highlight);
    item.addEventListener('mouseleave', () => {
      item.classList.remove('goog-menuitem-highlight');
    });

    let lastTriggerTs = 0;
    const activate = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const now = Date.now();
      if (now - lastTriggerTs < 250) return;
      lastTriggerTs = now;
      item.classList.remove('goog-menuitem-highlight');
      closeDocsToolsMenu(menuEl);
      setHidden(!state.isHidden);
    };
    item.addEventListener('mouseup', activate);
    item.addEventListener('click', activate);
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    anchor.insertAdjacentElement(position, item);
    return true;
  }

  const watchedMenus = new WeakSet();
  let menuObserver = null;

  function watchMenuElement(menuEl) {
    if (!menuEl || watchedMenus.has(menuEl) || typeof MutationObserver === 'undefined') return;
    watchedMenus.add(menuEl);
    if (!menuObserver) {
      menuObserver = new MutationObserver((records) => {
        const touched = new Set();
        for (const r of records) {
          const target = r.target && r.target.nodeType === Node.ELEMENT_NODE ? r.target : null;
          if (target) touched.add(target);
        }
        for (const m of touched) {
          ensureDiagramInMenu(m);
        }
      });
    }
    menuObserver.observe(menuEl, {
      attributes: true,
      attributeFilter: ['style', 'class', 'aria-hidden'],
      childList: true
    });
  }

  function ensureToolsDiagramMenuItem() {
    let injectedAny = false;
    const menus = document.querySelectorAll('.goog-menu, [role="menu"]');
    for (const menuEl of menus) {
      watchMenuElement(menuEl);
      if (ensureDiagramInMenu(menuEl)) injectedAny = true;
    }
    return injectedAny;
  }

  function bindToolsMenuObserver() {
    const scheduleInject = () => {
      ensureToolsDiagramMenuItem();
      requestAnimationFrame(ensureToolsDiagramMenuItem);
      setTimeout(ensureToolsDiagramMenuItem, 50);
      setTimeout(ensureToolsDiagramMenuItem, 180);
      setTimeout(ensureToolsDiagramMenuItem, 420);
    };
    scheduleInject();

    const bindToolsBtn = () => {
      ensureToolsDiagramMenuItem();
      const toolsBtn = document.getElementById('docs-tools-menu');
      if (toolsBtn && !toolsBtn.dataset.dmToolsBound) {
        toolsBtn.dataset.dmToolsBound = '1';
        toolsBtn.addEventListener('pointerdown', scheduleInject, true);
        toolsBtn.addEventListener('mousedown', scheduleInject, true);
        toolsBtn.addEventListener('mouseover', scheduleInject, true);
        toolsBtn.addEventListener('click', scheduleInject, true);
        if (typeof MutationObserver !== 'undefined') {
          new MutationObserver(scheduleInject).observe(toolsBtn, {
            attributes: true,
            attributeFilter: ['aria-expanded', 'class']
          });
        }
      }
      const menubar = document.getElementById('docs-menubar');
      if (menubar && !menubar.dataset.dmMenubarBound) {
        menubar.dataset.dmMenubarBound = '1';
        menubar.addEventListener('pointerdown', scheduleInject, true);
        menubar.addEventListener('mousedown', scheduleInject, true);
        menubar.addEventListener('click', scheduleInject, true);
      }
    };
    bindToolsBtn();
    setInterval(bindToolsBtn, 1500);

    if (typeof MutationObserver !== 'undefined' && document.body) {
      let pending = false;
      new MutationObserver((records) => {
        let sawMenu = false;
        for (const r of records) {
          for (const n of r.addedNodes) {
            if (n.nodeType === Node.ELEMENT_NODE && (n.matches('.goog-menu, [role="menu"]') || (n.querySelector && n.querySelector('.goog-menu, [role="menu"]')))) {
              sawMenu = true;
              break;
            }
          }
          if (sawMenu) break;
        }
        if (!sawMenu || pending) return;
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          ensureToolsDiagramMenuItem();
        });
      }).observe(document.body, { childList: true });
    }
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
  function setSemanticLenient(enabled, persist = true) {
    const next = Boolean(enabled);
    state.semanticLenient = next;
    invalidateStreamCache();
    if ($flexBtn) {
      $flexBtn.classList.toggle('active', next);
      $flexBtn.title = next
        ? 'Semantic leniency ON — allow synonyms like fields ≈ dimensions (Alt+L)'
        : 'Semantic leniency OFF — exact word matching (Alt+L)';
    }
    if (persist) {
      Storage.set(STORAGE_KEY_SEMANTIC, next);
    }
    rebuildFullBlueprint();
    if (!state.isHidden) renderCurrentMode();
  }

  $paceBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
  $paceBtn.addEventListener('click', () => {
    setPaceEnabled(!state.pace.enabled);
    showToast(state.pace.enabled ? 'Reflective pacing on (Natural)' : 'Reflective pacing off');
  });
  $flexBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
  $flexBtn.addEventListener('click', () => {
    setSemanticLenient(!state.semanticLenient);
    showToast(state.semanticLenient ? 'Semantic leniency on (Flex)' : 'Exact wording mode');
  });
  $rereadSkip.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  $rereadSkip.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    skipActivePaceBeat();
  });
  setInterval(() => {
    if (!state.isHidden) updateCadenceIndicator();
  }, 1000);
  $movesBtn.addEventListener('click', () => $movesPop.classList.toggle('open'));
  shadow.getElementById('dm-bp-btn').addEventListener('click', openBlueprintModal);
  $hideBtn.addEventListener('click', () => setHidden(true));

  window.addEventListener('keydown', (e) => {
    if (state.isHidden) return;
    if (!e.altKey && !e.ctrlKey && !e.metaKey) {
      state.lastKeystrokeTs = Date.now();
      state.cursorCollapseByPointer = false;
      recordTypingKeystroke(e);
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
    } else if (k === 'p') {
      setPaceEnabled(!state.pace.enabled);
      showToast(state.pace.enabled ? 'Reflective pacing on (Natural)' : 'Reflective pacing off');
      e.preventDefault();
    } else if (k === 'l') {
      setSemanticLenient(!state.semanticLenient);
      showToast(state.semanticLenient ? 'Semantic leniency on (Flex)' : 'Exact wording mode');
      e.preventDefault();
    } else if (e.code === 'Space' || k === ' ') {
      if (skipActivePaceBeat()) e.preventDefault();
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
  let lastObservedCaretPosKey = '';
  function onCaretMutation() {
    if (state.isHidden || state.viewMode !== 'live') return;
    const el = observedCaretEl || document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') || document.querySelector('.kix-cursor-caret');
    if (!el) return;
    const r = el.getBoundingClientRect();
    // Ignore 500ms opacity blink toggles when the caret has NOT moved at all!
    const posKey = `${Math.round(r.left)}:${Math.round(r.top)}:${Math.round(r.height)}`;
    if (posKey === lastObservedCaretPosKey) return;
    lastObservedCaretPosKey = posKey;
    scheduleRender();
  }
  function bindCaretObserver() {
    const caretEl = document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') || document.querySelector('.kix-cursor-caret');
    const cursorWrapper = (caretEl && caretEl.closest('.kix-cursor')) || document.querySelector('.kix-cursor');
    if ((cursorWrapper || caretEl) && (caretEl !== observedCaretEl || cursorWrapper !== observedCursorWrapper)) {
      if (caretObserver) caretObserver.disconnect();
      observedCaretEl = caretEl;
      observedCursorWrapper = cursorWrapper;
      caretObserver = new MutationObserver(onCaretMutation);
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
    if (state.isHidden) return;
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
    if (data.diag) state.lastDiag = data.diag;
    state.lastHookStats = {
      fillTextCalls: data.fillTextCalls ?? data.diag?.fillTextCalls,
      patchedFillText: data.patchedFillText ?? data.diag?.patchedFillText,
      canvasCount: data.canvasCount ?? data.diag?.canvases,
      errors: data.errors ?? data.diag?.errors
    };
    state.pages = data.pages || [];
    invalidateStreamCache();
    if (data.modelText && !state.modelText) {
      state.modelText = data.modelText;
      rebuildFullBlueprint();
    } else if (!state.fullBlueprint) {
      rebuildFullBlueprint();
    }
    scheduleRender();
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
          if (state.isHidden) {
            setHidden(false);
            sendResponse({ visible: true });
          } else {
            const next = state.viewMode === 'real' ? 'live' : 'real';
            setViewMode(next);
            sendResponse({ visible: next !== 'real' });
          }
        } else if (msg.type === 'DOCMATICA_LOAD_PRESET') {
          const preset = Defaults?.presets?.[0];
          if (preset) {
            state.targetText = preset.text;
            state.didAutoRepaint = false;
            Storage.set(STORAGE_KEY_BP, preset.text);
            rebuildFullBlueprint();
            if (state.isHidden) setHidden(false);
            requestCanvasSnapshot();
            renderCurrentMode();
            sendResponse({ totalSteps: state.fullBlueprint?.stats?.missing || 0 });
          }
        } else if (msg.type === 'DOCMATICA_SET_BLUEPRINT' && msg.text) {
          state.targetText = msg.text;
          state.didAutoRepaint = false;
          Storage.set(STORAGE_KEY_BP, msg.text);
          rebuildFullBlueprint();
          if (state.isHidden) setHidden(false);
          requestCanvasSnapshot();
          renderCurrentMode();
          sendResponse({ totalSteps: state.fullBlueprint?.stats?.missing || 0 });
        }
      });
    }
  } catch (_) {}

  (async function boot() {
    bindToolsMenuObserver();
    const [savedBp, savedHidden, savedPace, savedSemantic] = await Promise.all([
      Storage.get(STORAGE_KEY_BP),
      Storage.get(STORAGE_KEY_HIDDEN),
      Storage.get(STORAGE_KEY_PACE),
      Storage.get(STORAGE_KEY_SEMANTIC)
    ]);
    if (savedBp) state.targetText = savedBp;
    if (typeof savedSemantic === 'boolean') {
      setSemanticLenient(savedSemantic, false);
    }
    if (typeof savedPace === 'boolean') {
      setPaceEnabled(savedPace, false);
    } else {
      updateCadenceIndicator();
    }
    if (savedHidden === true) {
      setHidden(true, false);
    }
    rebuildFullBlueprint();
    renderCurrentMode();

    const hasLiveLines = () => state.pages.some(p => p.lines && p.lines.length > 0);
    requestCanvasSnapshot();
    if (!state.hookAlive) {
      ensureMainHookInjected();
    }
    setTimeout(requestCanvasSnapshot, 350);
    setTimeout(requestCanvasSnapshot, 1000);

    // Keep polling until the first non-empty canvas snapshot arrives (covers slow/large Google Docs loads)
    let pollTicks = 0;
    const bootPoll = setInterval(() => {
      pollTicks++;
      if (hasLiveLines()) {
        clearInterval(bootPoll);
        return;
      }
      if (!state.hookAlive && pollTicks === 3) {
        ensureMainHookInjected(true);
      } else {
        requestCanvasSnapshot();
      }
    }, 650);
    setTimeout(() => clearInterval(bootPoll), 30000);
    window.addEventListener('focus', () => { if (!hasLiveLines()) requestCanvasSnapshot(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !hasLiveLines()) requestCanvasSnapshot(); });
  })();
})();
